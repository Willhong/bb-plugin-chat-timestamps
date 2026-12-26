// bb-plugin-chat-timestamps — frontend entry.
//
// BB's timeline does not print when a message was sent or received. Every row
// wrapper does carry `data-timeline-row-id`, so this plugin pairs those ids
// with the `createdAt` the backend reads from the thread timeline and portals a
// small `<time>` above each message.
//
// It registers one `experimental_appOverlay`: an app-wide React owner that can
// call `useBbContext()` / `useRpc()` (a content script has neither) and render
// React into DOM containers it owns. The overlay itself paints nothing — all of
// its output goes through portals into containers it creates and removes.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  useBbContext,
  useRpc,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import { planBackfill, splitUnknownRows, type UnknownRows } from "./backfill";
import type { OlderCursor, RowStamp, rpcContract } from "./server";

/** Wrapper BB puts around every timeline row. */
const ROW_SELECTOR = "[data-timeline-row-id]";
/** Column BB puts around a conversation message's content. */
const MESSAGE_COLUMN_SELECTOR = "[data-message-column]";
/** Marks the containers this plugin owns, so cleanup can find all of them. */
const CONTAINER_ATTRIBUTE = "data-chat-timestamps-slot";
const CONTAINER_SELECTOR = `[${CONTAINER_ATTRIBUTE}]`;
/**
 * `bb plugin build` scopes every utility class to
 * `[data-bb-plugin="<id>"]` / `[data-bb-plugin-root]`. The host sets those on
 * the roots it renders; a container this plugin creates inside host DOM has to
 * carry them itself or none of its classes apply.
 */
const PLUGIN_ID = "chat-timestamps";

/** DOM churn is heavy while a turn streams; coalesce before touching it. */
const SYNC_DEBOUNCE_MS = 150;
/** Rows can appear before their fetch lands; wait before paging further back. */
const BACKFILL_DEBOUNCE_MS = 400;
/** A streaming turn keeps adding rows; reread the newest page at most this often. */
const NEWEST_REREAD_MS = 2_000;
/** BB can draw a row a moment before it persists it; give up on it after this many rereads. */
const MAX_NEWEST_REREADS = 3;
const OLDER_PAGES_PER_BACKFILL = 2;
const MAX_OLDER_PAGES = 10;
const RELATIVE_TICK_MS = 30_000;

type Format = "time" | "time-with-seconds" | "date-and-time" | "relative";
type Scope = "messages" | "all-rows";

const FORMATS: readonly Format[] = [
  "time",
  "time-with-seconds",
  "date-and-time",
  "relative",
];
const SCOPES: readonly Scope[] = ["messages", "all-rows"];

/** Settings values arrive as plain JSON; narrow them before use. */
function readFormat(value: unknown): Format {
  return FORMATS.includes(value as Format) ? (value as Format) : "time";
}
function readScope(value: unknown): Scope {
  return SCOPES.includes(value as Scope) ? (value as Scope) : "messages";
}

function formatRelative(from: number, now: number): string {
  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const seconds = Math.round((from - now) / 1000);
  const magnitude = Math.abs(seconds);
  if (magnitude < 60) return relative.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return relative.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return relative.format(hours, "hour");
  return relative.format(Math.round(hours / 24), "day");
}

function formatStamp(at: number, format: Format, now: number): string {
  const date = new Date(at);
  switch (format) {
    case "relative":
      return formatRelative(at, now);
    case "time-with-seconds":
      return date.toLocaleTimeString(undefined, {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    case "date-and-time":
      return date.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    case "time":
      return date.toLocaleTimeString(undefined, {
        hour: "2-digit",
        minute: "2-digit",
      });
  }
}

/**
 * The message column of `row` itself — not one belonging to a nested row such
 * as a delegation's child message.
 */
function messageColumnOf(row: HTMLElement): HTMLElement | null {
  for (const column of row.querySelectorAll<HTMLElement>(
    MESSAGE_COLUMN_SELECTOR,
  )) {
    if (column.closest(ROW_SELECTOR) === row) return column;
  }
  return null;
}

interface Slot {
  key: string;
  container: HTMLElement;
  stamp: RowStamp;
}

function TimestampLabel({
  stamp,
  format,
  now,
}: {
  stamp: RowStamp;
  format: Format;
  now: number;
}) {
  const date = new Date(stamp.createdAt);
  return (
    <div
      className={
        stamp.role === "user"
          ? "mb-1 text-right leading-none"
          : "mb-1 leading-none"
      }
    >
      <time
        dateTime={date.toISOString()}
        title={date.toLocaleString()}
        className="text-[11px] tabular-nums text-muted-foreground"
      >
        {formatStamp(stamp.createdAt, format, now)}
      </time>
    </div>
  );
}

/** A clock that only ticks when a relative format needs one. */
function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), RELATIVE_TICK_MS);
    return () => clearInterval(timer);
  }, [enabled]);
  return now;
}

function ChatTimestampsOverlay() {
  const { threadId } = useBbContext();
  const rpc = useRpc<typeof rpcContract>();
  const { values } = useSettings();
  const format = readFormat(values?.format);
  const scope = readScope(values?.scope);
  const now = useNow(format === "relative");

  const [stamps, setStamps] = useState<ReadonlyMap<string, RowStamp>>(
    () => new Map(),
  );
  const [slots, setSlots] = useState<readonly Slot[]>([]);

  // Refs the DOM sync reads without re-subscribing its observer.
  const stampsRef = useRef(stamps);
  stampsRef.current = stamps;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;

  /** Ids already looked up and still unknown — e.g. rows of another thread. */
  const unresolvedRef = useRef(new Set<string>());
  const rereadsRef = useRef(new Map<string, number>());
  const olderPagesRef = useRef(0);
  const olderCursorRef = useRef<OlderCursor | null>(null);
  const loadedRef = useRef(false);
  const loadingRef = useRef(false);
  const newestReadAtRef = useRef(0);

  /** Reads the newest page again, or continues into older history. */
  const load = useCallback(
    (which: "newest" | "older", lookedFor: readonly string[]) => {
      const requestedThreadId = threadIdRef.current;
      if (requestedThreadId === null) return;
      const before = which === "older" ? olderCursorRef.current : null;
      const first = !loadedRef.current;
      loadingRef.current = true;
      if (which === "newest") newestReadAtRef.current = Date.now();
      rpc
        .call("timestamps", {
          threadId: requestedThreadId,
          ...(before === null ? {} : { before, pages: OLDER_PAGES_PER_BACKFILL }),
        })
        .then(
          (result) => {
            // A thread switch while the request was in flight wins.
            if (threadIdRef.current !== requestedThreadId) return;
            loadingRef.current = false;
            loadedRef.current = true;
            if (first || which === "older") olderCursorRef.current = result.olderCursor;
            if (which === "older") olderPagesRef.current += OLDER_PAGES_PER_BACKFILL;
            const next = new Map(stampsRef.current);
            for (const row of result.rows) next.set(row.id, row);
            // Only the newest page can hold a new row, so one it keeps lacking
            // is not ours to stamp. Older rows may be further back.
            if (which === "newest") {
              for (const id of lookedFor) {
                const rereads = (rereadsRef.current.get(id) ?? 0) + 1;
                rereadsRef.current.set(id, rereads);
                if (!next.has(id) && rereads >= MAX_NEWEST_REREADS) unresolvedRef.current.add(id);
              }
            }
            setStamps(next);
          },
          () => {
            // A failed read just leaves the timeline unstamped.
            if (threadIdRef.current !== requestedThreadId) return;
            loadingRef.current = false;
            loadedRef.current = true;
          },
        );
    },
    [rpc],
  );

  // Reset and load whenever the visible thread changes.
  useEffect(() => {
    unresolvedRef.current = new Set();
    rereadsRef.current = new Map();
    olderPagesRef.current = 0;
    olderCursorRef.current = null;
    loadedRef.current = false;
    loadingRef.current = false;
    setStamps(new Map());
    if (threadId === null) {
      setSlots([]);
      return;
    }
    load("newest", []);
  }, [threadId, load]);

  // Own the containers: create one per stampable row on screen, drop the rest.
  useEffect(() => {
    if (threadId === null) return;

    let syncTimer: ReturnType<typeof setTimeout> | undefined;
    let backfillTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    /** Rows on screen that the loaded pages do not explain. */
    let unknown: UnknownRows = { older: [], newer: [] };

    const requestBackfill = () => {
      if (backfillTimer !== undefined) return;
      const wait =
        unknown.newer.length > 0
          ? Math.max(BACKFILL_DEBOUNCE_MS, newestReadAtRef.current + NEWEST_REREAD_MS - Date.now())
          : BACKFILL_DEBOUNCE_MS;
      backfillTimer = setTimeout(() => {
        backfillTimer = undefined;
        if (disposed) return;
        if (loadingRef.current) {
          requestBackfill();
          return;
        }
        const plan = planBackfill(unknown, {
          hasOlder: olderCursorRef.current !== null,
          olderPagesRead: olderPagesRef.current,
          maxOlderPages: MAX_OLDER_PAGES,
        });
        if (plan !== "none") {
          load(plan, plan === "newest" ? unknown.newer : unknown.older);
          return;
        }
        // Nothing older left to read: these rows are not ours to stamp
        // (another thread's side chat, a row BB has not persisted yet).
        for (const id of unknown.older) unresolvedRef.current.add(id);
      }, wait);
    };

    const sync = () => {
      if (disposed) return;
      const known = stampsRef.current;
      const currentScope = scopeRef.current;
      const next: Slot[] = [];
      const live = new Set<HTMLElement>();
      const rowIds: string[] = [];
      let index = 0;

      for (const row of document.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
        const rowId = row.dataset.timelineRowId;
        if (rowId === undefined || rowId === "") continue;
        index += 1;
        rowIds.push(rowId);
        const stamp = known.get(rowId);
        if (stamp === undefined) continue;
        if (currentScope === "messages" && stamp.kind !== "conversation") {
          continue;
        }
        const column = messageColumnOf(row);
        const host = column ?? (currentScope === "all-rows" ? row : null);
        if (host === null) continue;

        let container = host.querySelector<HTMLElement>(
          `:scope > ${CONTAINER_SELECTOR}`,
        );
        if (container === null) {
          container = document.createElement("div");
          container.setAttribute(CONTAINER_ATTRIBUTE, "");
          container.setAttribute("data-bb-plugin-root", "");
          container.setAttribute("data-bb-plugin", PLUGIN_ID);
        }
        // Above the message, not below it: BB reserves an (empty until hover)
        // action-bar strip at the bottom of every message column, so a stamp
        // appended last ends up further from its own message than from the
        // next row's. A stamp that leads the column reads unambiguously.
        if (container !== host.firstChild) {
          host.insertBefore(container, host.firstChild);
        }
        live.add(container);
        next.push({ key: `${rowId}:${index}`, container, stamp });
      }

      for (const stale of document.querySelectorAll<HTMLElement>(
        CONTAINER_SELECTOR,
      )) {
        if (!live.has(stale)) stale.remove();
      }

      if (loadedRef.current) {
        unknown = splitUnknownRows(
          rowIds,
          (id) => known.has(id),
          (id) => unresolvedRef.current.has(id),
        );
        if (unknown.older.length + unknown.newer.length > 0) requestBackfill();
      }

      setSlots((previous) =>
        previous.length === next.length &&
        previous.every(
          (slot, at) =>
            slot.container === next[at]?.container &&
            slot.stamp === next[at]?.stamp,
        )
          ? previous
          : next,
      );
    };

    const scheduleSync = () => {
      if (syncTimer !== undefined) return;
      syncTimer = setTimeout(() => {
        syncTimer = undefined;
        sync();
      }, SYNC_DEBOUNCE_MS);
    };

    sync();
    const observer = new MutationObserver(scheduleSync);
    observer.observe(document.body, { childList: true, subtree: true });

    return () => {
      disposed = true;
      observer.disconnect();
      if (syncTimer !== undefined) clearTimeout(syncTimer);
      if (backfillTimer !== undefined) clearTimeout(backfillTimer);
      for (const container of document.querySelectorAll<HTMLElement>(
        CONTAINER_SELECTOR,
      )) {
        container.remove();
      }
    };
    // `stamps` and `scope` are read through refs, but a change to either has to
    // re-run the sync, so they stay in the dependency list.
  }, [threadId, stamps, scope, load]);

  const portals = useMemo(
    () =>
      slots.map((slot) =>
        createPortal(
          <TimestampLabel stamp={slot.stamp} format={format} now={now} />,
          slot.container,
          slot.key,
        ),
      ),
    [slots, format, now],
  );

  return <>{portals}</>;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({
    id: "chat-timestamps",
    component: ChatTimestampsOverlay,
  });
});
