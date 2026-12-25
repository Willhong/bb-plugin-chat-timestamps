import assert from "node:assert/strict";
import test from "node:test";
import { planBackfill, splitUnknownRows } from "./backfill.ts";
import plugin from "./server.ts";

/** A thread with `pages` timeline pages of one row each; page 0 is the newest. */
function fakeBb(pages: number) {
  const reads: number[] = [];
  let handlers: Record<string, (input: unknown) => Promise<any>> = {};
  const bb = {
    settings: { define() {} },
    onDispose() {},
    log: { info() {} },
    rpc: { register: (_contract: unknown, registered: typeof handlers) => (handlers = registered) },
    sdk: {
      threads: {
        async timeline({ beforeAnchorSeq }: { beforeAnchorSeq?: string }) {
          const page = beforeAnchorSeq === undefined ? 0 : Number(beforeAnchorSeq);
          reads.push(page);
          const older = page + 1 < pages;
          return {
            rows: [{ id: `row-${page}`, kind: "conversation", role: "user", createdAt: page }],
            timelinePage: {
              hasOlderRows: older,
              olderCursor: older ? { anchorSeq: page + 1, anchorId: `anchor-${page + 1}` } : null,
            },
          };
        },
      },
    },
  };
  return { bb, reads, call: (input: object) => handlers.timestamps!({ threadId: "thr_a", ...input }) };
}

test("older history continues from the cursor instead of rereading newer pages", async () => {
  const { bb, reads, call } = fakeBb(6);
  await plugin(bb as never);
  let result = await call({});
  assert.deepEqual(result.rows.map((row: { id: string }) => row.id), ["row-0"]);
  result = await call({ before: result.olderCursor, pages: 2 });
  assert.deepEqual(result.rows.map((row: { id: string }) => row.id), ["row-1", "row-2"]);
  result = await call({ before: result.olderCursor, pages: 5 });
  assert.equal(result.olderCursor, null);
  assert.deepEqual(reads, [0, 1, 2, 3, 4, 5]);
});

const split = (rows: string[], known: string[], givenUp: string[] = []) =>
  splitUnknownRows(rows, (id) => known.includes(id), (id) => givenUp.includes(id));
const state = { hasOlder: true, olderPagesRead: 0, maxOlderPages: 10 };

test("rows a running turn adds reread only the newest page", () => {
  const unknown = split(["a", "b", "new"], ["a", "b"]);
  assert.deepEqual(unknown, { older: [], newer: ["new"] });
  assert.equal(planBackfill(unknown, state), "newest");
});

test("rows above the stamped ones page further back until nothing is left", () => {
  const unknown = split(["old", "a"], ["a"]);
  assert.deepEqual(unknown, { older: ["old"], newer: [] });
  assert.equal(planBackfill(unknown, state), "older");
  assert.equal(planBackfill(unknown, { ...state, hasOlder: false }), "none");
  assert.equal(planBackfill(unknown, { ...state, olderPagesRead: 10 }), "none");
});

test("rows given up on ask for nothing", () => {
  assert.equal(planBackfill(split(["a", "x"], ["a"], ["x"]), state), "none");
});
