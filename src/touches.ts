// SPDX-License-Identifier: MIT
//
// Touch log: the order in which notes were read and written, and in which context.
//
// The ledger (ledger.ts) keeps only the first and last time a connector was given
// a note and how often. That is enough to send corrections, but the path is lost:
// which notes an agent was given, in which order, before it wrote the next one.
// That order cannot be rebuilt later, so it is recorded from now on and analysed
// later (nothing reads it yet).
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
    if ((i.kind && i.kind !== "note") || seen.has(i.id)) continue;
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
