// bb-plugin-chat-timestamps — backend entry.
//
// The frontend knows which timeline rows are on screen (every row wrapper
// carries `data-timeline-row-id`) but not when they happened. This backend
// answers exactly that: given a thread id, return `{ rowId -> createdAt }` for
// the timeline rows BB has persisted, including rows nested inside turns and
// delegations.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** The timeline row union as the installed SDK returns it. */
type TimelineRows = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["timeline"]>
>["rows"];
type TimelineRow = TimelineRows[number];

const rowStampSchema = z.object({
  id: z.string(),
  kind: z.string(),
  /** "user" / "assistant" for conversation rows, null for work and system rows. */
  role: z.string().nullable(),
  createdAt: z.number(),
  completedAt: z.number().nullable(),
});
export type RowStamp = z.infer<typeof rowStampSchema>;

/**
 * One extra page is ~1 segment of older history. The frontend asks for more
 * only when it actually sees rows it cannot place, so the common case is a
 * single page.
 */
const MAX_OLDER_PAGES = 10;

export const rpcContract = defineRpcContract({
  timestamps: {
    input: z
      .object({
        threadId: z.string().min(1),
        olderPages: z.number().int().min(0).max(MAX_OLDER_PAGES).optional(),
      })
      .strict(),
    output: z.object({
      threadId: z.string(),
      rows: z.array(rowStampSchema),
      hasOlderRows: z.boolean(),
    }),
  },
});

function collectRows(rows: readonly TimelineRow[], into: RowStamp[]): void {
  for (const row of rows) {
    const createdAt =
      typeof row.createdAt === "number" ? row.createdAt : row.startedAt;
    if (typeof createdAt === "number") {
      into.push({
        id: row.id,
        kind: row.kind,
        role: "role" in row && typeof row.role === "string" ? row.role : null,
        createdAt,
        completedAt:
          "completedAt" in row && typeof row.completedAt === "number"
            ? row.completedAt
            : null,
      });
    }
    // Turns carry `children`; delegations carry `childRows`. Both render as
    // their own `data-timeline-row-id` wrappers when expanded.
    if ("children" in row && Array.isArray(row.children)) {
      collectRows(row.children, into);
    }
    if ("childRows" in row && Array.isArray(row.childRows)) {
      collectRows(row.childRows, into);
    }
  }
}

export default async function plugin(bb: BbPluginApi) {
  // Read once per load like every other declarative setting; the frontend
  // reads the same effective values through `useSettings()`.
  bb.settings.define({
    format: {
      type: "select",
      label: "Time format",
      description:
        "How each message's time is written. 'relative' shows an age such as 5m ago.",
      options: ["time", "time-with-seconds", "date-and-time", "relative"],
      default: "time",
    },
    scope: {
      type: "select",
      label: "Show timestamps on",
      description:
        "'messages' stamps only chat messages; 'all-rows' also stamps tool, command and file rows.",
      options: ["messages", "all-rows"],
      default: "messages",
    },
  });

  async function readTimestamps(
    threadId: string,
    olderPages: number,
  ): Promise<{ rows: RowStamp[]; hasOlderRows: boolean }> {
    const collected: RowStamp[] = [];
    let cursor: { anchorSeq: number; anchorId: string } | null = null;
    let hasOlderRows = false;

    for (let page = 0; page <= olderPages; page += 1) {
      const timeline = await bb.sdk.threads.timeline({
        threadId,
        includeNestedRows: "true",
        ...(cursor === null
          ? {}
          : {
              beforeAnchorSeq: String(cursor.anchorSeq),
              beforeAnchorId: cursor.anchorId,
            }),
      });
      collectRows(timeline.rows, collected);
      hasOlderRows = timeline.timelinePage.hasOlderRows;
      cursor = timeline.timelinePage.olderCursor;
      if (!hasOlderRows || cursor === null) break;
    }

    // Older pages can repeat a boundary row; keep the first stamp per id.
    const byId = new Map<string, RowStamp>();
    for (const row of collected) {
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
    return { rows: [...byId.values()], hasOlderRows };
  }

  bb.rpc.register(rpcContract, {
    timestamps: async ({ threadId, olderPages }) => {
      const { rows, hasOlderRows } = await readTimestamps(
        threadId,
        olderPages ?? 0,
      );
      return { threadId, rows, hasOlderRows };
    },
  });

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
