// SPDX-License-Identifier: MIT
//
// The handover walk (docs/sharing.md): a colleague goes through a shared project note by note and marks each one
// as read or skipped. These marks are the only thing a guest writes into somebody else's memory, one per share
// and note, in a table of their own (migration 28). A mark holds no words. Recall, dreaming, summaries and the
// map do not read them.
//
// What a stop is and where it stands is worked out from the notes on every call, so the counts are right after
// a note was added, replaced or forgotten. Once the share is over, the holder keeps a record of it (walkRecord): the
// same counts, worked out as of the time it ended.

import type { View } from "./guest";

export const MARKS = ["read", "skipped"] as const;
export type Mark = (typeof MARKS)[number];

/** What a guest may ask this memory to write: a mark on a note, or null to take it off. There is no other kind. */
export interface GuestWrite {
  id: string;
  mark: Mark | null;
}

/** Where a stop stands for the colleague. `changed`: they read an earlier version of this note. */
export type StopState = "open" | "changed" | "read" | "skipped";

/** `handedOver` = `takenIn` + `open`; `skipped` is part of `open`. */
export interface WalkCounts {
  handedOver: number;
  takenIn: number;
  open: number;
  skipped: number;
}

const LABEL = 220;
const PAGE = 500;

/** The stops: current notes a guest may see. Roundups are left out, they only repeat the notes, and so are interim notes. */
const STOPS = `FROM items i WHERE i.kind = 'note' AND i.scope = ?1 AND i.status IN ('active', 'disputed') AND i.fades_at IS NULL
  AND COALESCE(i.origin, '') != 'reflection' AND i.id NOT IN (SELECT value FROM json_each(?2))`;

/** For each of these notes the one that stands in its place today, or stood there at `at`: itself, or the end of its replacements. */
function heads(sql: SqlStorage, ids: string[], at = Number.MAX_SAFE_INTEGER): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of sql
    .exec(
      `WITH RECURSIVE h(start, id, n) AS (
         SELECT value, value, 0 FROM json_each(?1)
         UNION SELECT h.start, i.superseded_by, h.n + 1 FROM h JOIN items i ON i.id = h.id WHERE i.status = 'superseded' AND i.superseded_by IS NOT NULL AND COALESCE(i.expired_at, 0) <= ?2 AND h.n < 100)
       SELECT start, id FROM h ORDER BY n`,
      JSON.stringify(ids), at,
    )
    .toArray()) out.set(String(r.start), String(r.id));
  return out;
}

/** Where every stop of a share stands. Reads the marks of the share and counts the notes once. */
function place(sql: SqlStorage, view: View, share: string): { state(id: string): StopState; counts: WalkCounts } {
  const marks = sql.exec("SELECT item_id, mark FROM walk_marks WHERE share = ?", share).toArray();
  const head = heads(sql, marks.map((r) => String(r.item_id)));
  const own = new Map<string, Mark>();
  const before = new Set<string>();
  for (const m of marks) {
    const id = String(m.item_id), now = head.get(id)!;
    if (id === now) own.set(id, String(m.mark) as Mark);
    else if (m.mark === "read") before.add(now);
  }
  const state = (id: string): StopState => own.get(id) ?? (before.has(id) ? "changed" : "open");
  const handedOver = Number(sql.exec(`SELECT COUNT(*) AS n ${STOPS}`, view.scope, JSON.stringify(view.hidden)).one().n);
  // A mark on a note that was moved away or closed to guests since does not count.
  const marked = sql
    .exec(`SELECT i.id ${STOPS} AND i.id IN (SELECT value FROM json_each(?3))`, view.scope, JSON.stringify(view.hidden), JSON.stringify([...own.keys()]))
    .toArray()
    .map((r) => own.get(String(r.id)));
  const takenIn = marked.filter((m) => m === "read").length;
  return { state, counts: { handedOver, takenIn, open: handedOver - takenIn, skipped: marked.length - takenIn } };
}

export const walkCounts = (sql: SqlStorage, view: View, share: string): WalkCounts => place(sql, view, share).counts;

/**
 * The walk in its order: topic by topic, the topic with the oldest note first and notes without a topic last, and
 * inside a topic from the oldest note to the newest. A new note joins the end of its topic, so what was walked keeps
 * its place. For the holder (`own`) every stop is open: how much was read is in the counts, not which notes.
 */
export function guestWalk(sql: SqlStorage, view: View, share: string, req: { cursor?: string }, own = false) {
  const from = /^\d{1,9}$/.test(req.cursor ?? "") ? Number(req.cursor) : 0;
  const at = place(sql, view, share);
  const rows = sql
    .exec(
      `SELECT i.id, i.content, i.topic, COALESCE(i.note_kind, 'note') AS kind, MIN(i.t_event) OVER (PARTITION BY i.topic) AS first ${STOPS}
       ORDER BY i.topic = '~', first, i.topic, i.t_event, i.id LIMIT ?3 OFFSET ?4`,
      view.scope, JSON.stringify(view.hidden), PAGE + 1, from,
    )
    .toArray();
  return {
    stops: rows.slice(0, PAGE).map((r) => ({
      id: String(r.id), label: String(r.content).slice(0, LABEL), kind: String(r.kind), topic: String(r.topic), state: own ? ("open" as const) : at.state(String(r.id)),
    })),
    next: rows.length > PAGE ? String(from + PAGE) : null,
    counts: at.counts,
  };
}

export type Written = { counts: WalkCounts; stop: { id: string; state: StopState } };

/** Sets a mark or takes it off. Null when the note is no stop of this walk. Inside the caller's transaction. */
export function writeAsGuest(sql: SqlStorage, view: View, share: string, req: GuestWrite, now: number): Written | null {
  if (req.mark !== null && !MARKS.includes(req.mark)) return null;
  if (!sql.exec(`SELECT 1 ${STOPS} AND i.id = ?3`, view.scope, JSON.stringify(view.hidden), req.id).toArray().length) return null;
  if (req.mark === null) sql.exec("DELETE FROM walk_marks WHERE share = ? AND item_id = ?", share, req.id);
  else sql.exec("INSERT INTO walk_marks (share, item_id, mark, at) VALUES (?, ?, ?, ?) ON CONFLICT (share, item_id) DO UPDATE SET mark = excluded.mark, at = excluded.at", share, req.id, req.mark, now);
  const at = place(sql, view, share);
  return { counts: at.counts, stop: { id: req.id, state: at.state(req.id) } };
}

/** What is left of a handover once it is over. `open` splits into `skipped`, `changed` (replaced after they were read) and the rest, never marked. */
export interface WalkRecord {
  counts: WalkCounts & { changed: number };
  /** The notes as they stood on the last day, a page at a time. `id` is the note that carries them on today. */
  notes: { id: string; text: string; kind: string; t: string }[];
  next: string | null;
}

/**
 * The stops as they stood at ?2, so nothing written later changes them. A note reworded by dreaming keeps its id and
 * leaves its earlier wording as a row of its own, replaced by it: `stop` is the id the marks are on. The touch log
 * says where a note stood and whether it held at that time, for notes that were moved, archived or taken back since.
 */
const STOPS_AT = `SELECT i.id, i.content, COALESCE(i.note_kind, 'note') AS kind, i.topic, i.t_event,
    CASE WHEN i.status = 'superseded' AND EXISTS (SELECT 1 FROM links l WHERE l.src = i.superseded_by AND l.dst = i.id AND l.kind = 'reworded_from') THEN i.superseded_by ELSE i.id END AS stop
  FROM items i LEFT JOIN touches t ON t.seq = (SELECT MAX(x.seq) FROM touches x WHERE x.item_id = i.id AND x.kind IN ('write', 'update') AND x.at <= ?2)
  WHERE i.kind = 'note' AND i.scope = ?1 AND i.fades_at IS NULL AND COALESCE(i.origin, '') != 'reflection' AND i.created_at <= ?2 AND COALESCE(i.known_from, i.created_at) <= ?2
    AND (i.status != 'superseded' OR i.expired_at > ?2)
    AND (i.status != 'archived' OR EXISTS (SELECT 1 FROM touches x WHERE x.item_id = i.id AND x.kind = 'update' AND x.via = 'archived' AND x.at > ?2))
    AND COALESCE(t.scope, ?1) = ?1 AND (t.kind IS NULL OR t.kind = 'write' OR t.via NOT IN ('superseded', 'archived'))`;

/** The record of a share that ended at `end`, for the holder. `view` is what the colleague could see then (guestView with that time). */
export function walkRecord(sql: SqlStorage, view: View, share: string, end: number, cursor?: string): WalkRecord {
  const hidden = new Set(view.hidden);
  const rows = sql.exec(`${STOPS_AT} ORDER BY i.t_event, i.id`, view.scope, end).toArray().filter((r) => !hidden.has(String(r.id)) && !hidden.has(String(r.stop)));
  const marks = new Map(sql.exec("SELECT item_id, mark FROM walk_marks WHERE share = ? AND at <= ?", share, end).toArray().map((r) => [String(r.item_id), String(r.mark)]));
  const before = new Set<string>();
  for (const [id, now] of heads(sql, [...marks.keys()], end)) if (id !== now && marks.get(id) === "read") before.add(now);
  let takenIn = 0, skipped = 0, changed = 0;
  for (const r of rows) {
    const id = String(r.stop), mark = marks.get(id);
    if (mark === "read") takenIn++;
    else if (mark === "skipped") skipped++;
    else if (before.has(id)) changed++;
  }
  const from = /^\d{1,9}$/.test(cursor ?? "") ? Number(cursor) : 0;
  return {
    counts: { handedOver: rows.length, takenIn, open: rows.length - takenIn, skipped, changed },
    notes: rows.slice(from, from + PAGE).map((r) => ({ id: String(r.stop), text: String(r.content), kind: String(r.kind), t: new Date(Number(r.t_event)).toISOString() })),
    next: rows.length > from + PAGE ? String(from + PAGE) : null,
  };
}
