// Decides which timeline page explains rows that are on screen without a stamp.
//
// Pure, so the paging rules can be tested without a browser or a bb server.

export type Backfill = "newest" | "older" | "none";

/** Rows on screen, top to bottom, that no loaded page explains. */
export interface UnknownRows {
  /** Above every stamped row: scrolled into older history. */
  older: readonly string[];
  /** Below at least one stamped row: added since the newest page was read. */
  newer: readonly string[];
}

export function splitUnknownRows(
  rowIds: readonly string[],
  isKnown: (rowId: string) => boolean,
  isGivenUp: (rowId: string) => boolean,
): UnknownRows {
  const older: string[] = [];
  const newer: string[] = [];
  let seenKnown = false;
  for (const rowId of rowIds) {
    if (isKnown(rowId)) seenKnown = true;
    else if (!isGivenUp(rowId)) (seenKnown ? newer : older).push(rowId);
  }
  return { older, newer };
}

/**
 * A streaming turn adds rows at the end, so those need only the newest page
 * again. Older history is read forward from the cursor, never from the start.
 */
export function planBackfill(
  unknown: UnknownRows,
  state: { hasOlder: boolean; olderPagesRead: number; maxOlderPages: number },
): Backfill {
  if (unknown.newer.length > 0) return "newest";
  if (unknown.older.length > 0 && state.hasOlder && state.olderPagesRead < state.maxOlderPages) return "older";
  return "none";
}
