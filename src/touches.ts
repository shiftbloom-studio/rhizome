// SPDX-License-Identifier: MIT
//
// Touch log: the order in which notes were read and written, and in which context.
//
// The ledger (ledger.ts) keeps only the first and last time a connector was given
// a note and how often. That is enough to send corrections, but the path is lost:
// which notes an agent was given, in which order, before it wrote the next one.
// That order cannot be rebuilt later, so it is recorded.
//
// One row per touch, append-only, ordered by `seq`:
// - read: a note was handed to a connector by get_context, recall, or a ledger
//   correction (`via` says which), with the conversation handle when there is one.
// Atoms (docs/atoms.md) are logged like notes, by triggers of their own.
//
// - write: a note was created (trigger on items; `via` is the note's origin).
// - update: a note's text, status, scope or validity changed (trigger on items;
//   `via` is the status after the change). The actor is not known here; dreaming's
//   own journal says why it changed a note.
// Deleting a note deletes its touches (trigger), so forget and the whole-memory
// delete take them along. Bounded by age and by count, pruned with the daily upkeep.

/** Touches older than this are dropped. */
export const TOUCH_TTL_MS = 400 * 86_400_000;
/** At most this many touches are kept per memory; the oldest go first. */
export const TOUCH_MAX_ROWS = 500_000;

export type ReadVia = "context" | "recall" | "correction";

export interface ReadTouch {
  id: string;
  scope: string;
  kind?: string;
}

/** Logs reads of notes in the order they were given. Chunks of conversations are not logged. */
export function logReads(
  sql: SqlStorage,
  client: { id: string; agent: string; provider: string },
  items: ReadTouch[],
  via: ReadVia,
  session: string | undefined,
  now: number,
): void {
  const seen = new Set<string>();
  for (const i of items) {
    if (i.kind === "chunk" || seen.has(i.id)) continue;
    seen.add(i.id);
    sql.exec(
      "INSERT INTO touches (at, item_id, kind, scope, client_id, agent, provider, session, via) VALUES (?, ?, 'read', ?, ?, ?, ?, ?, ?)",
      now, i.id, i.scope, client.id, client.agent, client.provider, session ?? null, via,
    );
  }
}

/** Drops touches past their age and beyond the row cap. */
export function pruneTouches(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM touches WHERE at < ?", now - TOUCH_TTL_MS);
  sql.exec("DELETE FROM touches WHERE seq <= (SELECT MAX(seq) FROM touches) - ?", TOUCH_MAX_ROWS);
}

/** At most this many rows of the log are looked through for one list of starts, and at most this many starts are listed. */
const START_ROWS = 50_000;
const START_LIMIT = 500;

/** One get_context call that was given notes: when, by which connector, and how many of those notes still exist. */
export interface Start {
  at: number;
  client: string;
  notes: number;
}

/**
 * The get_context calls since `from`, newest first. A call that was given no note left no row, and forgetting a note
 * takes its rows along. `back`: the list reaches back only to this time; null when it holds all of them since `from`.
 */
export function starts(sql: SqlStorage, from: number, maxRows = START_ROWS): { starts: Start[]; back: number | null } {
  const edge = sql.exec("SELECT at FROM touches WHERE at >= ? ORDER BY at DESC LIMIT 1 OFFSET ?", from, maxRows).toArray()[0];
  // Rows of one call share their time, so a call at the edge is left out rather than counted in part.
  const after = edge ? Number(edge.at) + 1 : from;
  const found = sql
    .exec(
      `SELECT at, client_id, COUNT(*) AS n FROM touches WHERE at >= ? AND kind = 'read' AND via = 'context' AND client_id IS NOT NULL
       GROUP BY at, client_id ORDER BY at DESC, client_id LIMIT ?`,
      after, START_LIMIT + 1,
    )
    .toArray()
    .map((r) => ({ at: Number(r.at), client: String(r.client_id), notes: Number(r.n) }));
  const list = found.slice(0, START_LIMIT);
  return { starts: list, back: found.length > START_LIMIT ? list.at(-1)!.at : edge ? after : null };
}

export interface GivenNote {
  id: string;
  /** The words of today, not of then. */
  text: string;
  scope: string;
  /** It no longer holds: replaced or archived since. */
  past: boolean;
}

/** The notes one get_context call was given, in the order they were given. Only those that still exist and that `mayRead` admits. */
export function givenAt(sql: SqlStorage, client: string, at: number, mayRead: (scope: string) => boolean): GivenNote[] {
  return sql
    .exec(
      `SELECT t.item_id AS id, COALESCE(i.content, a.claim) AS text, COALESCE(i.scope, a.scope) AS scope, COALESCE(i.status, a.state) AS status
       FROM touches t LEFT JOIN items i ON i.id = t.item_id LEFT JOIN atoms a ON a.id = t.item_id
       WHERE t.at = ? AND t.client_id = ? AND t.kind = 'read' AND t.via = 'context' ORDER BY t.seq`,
      at, client,
    )
    .toArray()
    .filter((r) => r.text !== null && mayRead(String(r.scope)))
    .map((r) => ({ id: String(r.id), text: String(r.text), scope: String(r.scope), past: r.status === "superseded" || r.status === "archived" }));
}
