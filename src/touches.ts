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
// - write: a note was created (trigger on items; `via` is the note's origin).
// - update: a note's text, status, scope or validity changed (trigger on items;
//   `via` is the status after the change). The actor is not known here; dreaming's
//   own journal says why it changed a note.
// Each touch points at its context in `contexts`: the context slots of the atom
// format (sphere, project, repo, machine, agent, client, extracting model and its
// prompt version), stored once per distinct combination. Today rhizome knows the
// project (from the scope), the agent, the client and, for extracted notes, the
// model; the other slots stay '' until connectors send them.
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

/** The known slots of a context; the others are ''. */
export interface ContextSlots {
  project?: string;
  agent?: string;
  client?: string;
  model?: string;
}

/** The project slot of a scope: the slug of project:<slug>, else ''. */
export function projectOf(scope: string): string {
  return scope.startsWith("project:") ? scope.slice(8) : "";
}

/** Interns a context tuple and answers its id. */
export function contextId(sql: SqlStorage, slots: ContextSlots, now: number): number {
  const project = slots.project ?? "";
  const agent = slots.agent ?? "";
  const client = slots.client ?? "";
  const model = slots.model ?? "";
  sql.exec(
    "INSERT OR IGNORE INTO contexts (project, agent, client, model, coarse, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    project, agent, client, model, `${project}|${agent}`, now,
  );
  const row = sql
    .exec(
      `SELECT id FROM contexts WHERE sphere = '' AND project = ? AND repo = '' AND machine = '' AND agent = ? AND client = ? AND model = ? AND prompt_version = ''`,
      project, agent, client, model,
    )
    .toArray()[0]!;
  return Number(row.id);
}

/** Logs reads of notes in the order they were given. Chunks of conversations are not logged. */
export function logReads(
  sql: SqlStorage,
  client: { id: string; agent: string },
  items: ReadTouch[],
  via: ReadVia,
  session: string | undefined,
  now: number,
): void {
  const seen = new Set<string>();
  const contexts = new Map<string, number>();
  for (const i of items) {
    if ((i.kind && i.kind !== "note") || seen.has(i.id)) continue;
    seen.add(i.id);
    const project = projectOf(i.scope);
    let ctx = contexts.get(project);
    if (ctx === undefined) contexts.set(project, (ctx = contextId(sql, { project, agent: client.agent, client: client.id }, now)));
    sql.exec(
      "INSERT INTO touches (at, item_id, kind, scope, context_id, session, via) VALUES (?, ?, 'read', ?, ?, ?, ?)",
      now, i.id, i.scope, ctx, session ?? null, via,
    );
  }
}

/** Drops touches past their age and beyond the row cap. */
export function pruneTouches(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM touches WHERE at < ?", now - TOUCH_TTL_MS);
  sql.exec("DELETE FROM touches WHERE seq <= (SELECT MAX(seq) FROM touches) - ?", TOUCH_MAX_ROWS);
}
