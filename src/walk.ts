// SPDX-License-Identifier: MIT
//
// The handover walk (docs/sharing.md): a colleague goes through a shared project note by note, marks each one
// as read or skipped and can ask about it. This is the only thing a guest writes into somebody else's memory,
// and all of it is in two tables of its own (migration 28): a mark per share and note, and a question with
// its answer. Nothing else reads them, so recall, dreaming, summaries, the map and every agent stay unaware
// of what a guest wrote. A question is shown as the colleague's words, never as a note of the holder.
//
// What a stop is and where it stands is worked out from the notes on every call, so the counts are right after
// a note was added, replaced or forgotten.

import type { View } from "./guest";

/** What a guest may ask this memory to write. There is no other kind. */
export type GuestWrite =
  | { kind: "mark"; id: string; mark: Mark | null }
  | { kind: "ask"; id: string; question: string }
  /** `id` is the question here: the colleague takes back what they asked, and the answer goes with it. */
  | { kind: "withdraw"; id: string };

export const MARKS = ["read", "skipped"] as const;
export type Mark = (typeof MARKS)[number];

export const MAX_QUESTION = 1000;
export const MAX_ANSWER = 4000;
/** Questions of one share: asked in an hour, also when taken back since, and kept altogether. */
export const QUESTIONS_AN_HOUR = 20;
export const MAX_QUESTIONS = 200;

/**
 * Where a stop stands for the colleague. `changed`: they read an earlier version of this note.
 * `asked`: a question of theirs waits. `answered`: there is an answer they have not marked as read yet.
 */
export type StopState = "open" | "changed" | "read" | "skipped" | "asked" | "answered";

/** `handedOver` = `takenIn` + `open`. The other three say why a stop is still open. */
export interface WalkCounts {
  handedOver: number;
  takenIn: number;
  open: number;
  skipped: number;
  asked: number;
  answered: number;
}

export interface WalkQuestion {
  id: string;
  /** The note as it is now: a question follows its note to the version that replaced it. */
  note: string;
  question: string;
  askedAt: string;
  answer: string | null;
  answeredAt: string | null;
}

const LABEL = 220;
const PAGE = 500;
const iso = (t: unknown) => new Date(Number(t)).toISOString();

/** The stops: current notes a guest may see. Roundups are left out, they only repeat the notes. */
const STOPS = `FROM items i WHERE i.kind = 'note' AND i.scope = ?1 AND i.status IN ('active', 'disputed')
  AND COALESCE(i.origin, '') != 'reflection' AND i.id NOT IN (SELECT value FROM json_each(?2))`;

/** Text a person typed: no control characters and nothing that turns the reading direction around. Null when empty or too long. */
export function cleanWords(v: unknown, max: number): string | null {
  if (typeof v !== "string" || v.length > max * 4) return null;
  const text = v.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n\t]|[\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu, "").replace(/\n{3,}/g, "\n\n").trim();
  return text && text.length <= max ? text : null;
}

interface Asked extends WalkQuestion {
  /** The last answer in milliseconds, 0 while it waits. */
  at: number;
}
interface Place {
  state(id: string): StopState;
  counts: WalkCounts;
  questions: WalkQuestion[];
}

const isStop = (sql: SqlStorage, view: View, id: string) =>
  sql.exec(`SELECT 1 ${STOPS} AND i.id = ?3`, view.scope, JSON.stringify(view.hidden), id).toArray().length > 0;

/** For each of these notes the one that stands in its place today: itself, or the end of its replacements. */
function heads(sql: SqlStorage, ids: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of sql
    .exec(
      `WITH RECURSIVE h(start, id, n) AS (
         SELECT value, value, 0 FROM json_each(?)
         UNION SELECT h.start, i.superseded_by, h.n + 1 FROM h JOIN items i ON i.id = h.id WHERE i.status = 'superseded' AND i.superseded_by IS NOT NULL AND h.n < 100)
       SELECT start, id FROM h ORDER BY n`,
      JSON.stringify([...new Set(ids)]),
    )
    .toArray()) out.set(String(r.start), String(r.id));
  return out;
}

/** Where every stop of a share stands. Reads the marks and questions of the share and counts the notes once. */
function place(sql: SqlStorage, view: View, share: string): Place {
  const marks = sql.exec("SELECT item_id, mark, at FROM walk_marks WHERE share = ?", share).toArray();
  const rows = sql.exec("SELECT * FROM walk_questions WHERE share = ? ORDER BY asked_at, id", share).toArray();
  const head = heads(sql, [...marks, ...rows].map((r) => String(r.item_id)));
  const known = new Set(
    sql
      .exec(`SELECT i.id ${STOPS} AND i.id IN (SELECT value FROM json_each(?3))`, view.scope, JSON.stringify(view.hidden), JSON.stringify([...new Set(head.values())]))
      .toArray()
      .map((r) => String(r.id)),
  );
  const own = new Map<string, { mark: Mark; at: number }>();
  const before = new Set<string>();
  for (const m of marks) {
    const id = String(m.item_id), now = head.get(id)!;
    if (id === now) own.set(id, { mark: String(m.mark) as Mark, at: Number(m.at) });
    else if (m.mark === "read") before.add(now);
  }
  const questions = new Map<string, Asked[]>();
  for (const r of rows) {
    const note = head.get(String(r.item_id))!;
    // The note was forgotten, moved away or closed to guests: the question goes with it.
    if (!known.has(note)) continue;
    const q = {
      id: String(r.id), note, question: String(r.question), askedAt: iso(r.asked_at),
      answer: r.answer == null ? null : String(r.answer), answeredAt: r.answered_at == null ? null : iso(r.answered_at), at: Number(r.answered_at ?? 0),
    };
    questions.set(note, [...(questions.get(note) ?? []), q]);
  }
  const state = (id: string): StopState => {
    const asked = questions.get(id) ?? [];
    if (asked.some((q) => q.answer === null)) return "asked";
    const mark = own.get(id);
    if (Math.max(0, ...asked.map((q) => q.at)) > (mark?.at ?? 0)) return "answered";
    return mark?.mark ?? (before.has(id) ? "changed" : "open");
  };
  const handedOver = Number(sql.exec(`SELECT COUNT(*) AS n ${STOPS}`, view.scope, JSON.stringify(view.hidden)).one().n);
  const n = { read: 0, skipped: 0, asked: 0, answered: 0, open: 0, changed: 0 };
  for (const id of known) n[state(id)]++;
  return {
    state,
    counts: { handedOver, takenIn: n.read, open: handedOver - n.read, skipped: n.skipped, asked: n.asked, answered: n.answered },
    questions: [...questions.values()].flat().map(({ at: _at, ...q }) => q),
  };
}

export const walkCounts = (sql: SqlStorage, view: View, share: string): WalkCounts => place(sql, view, share).counts;

/**
 * The walk in its order: topic by topic, the topic with the oldest note first and notes without a topic last, and
 * inside a topic from the oldest note to the newest. For the holder (`own`) a stop only says what was asked: how much
 * was read is in the counts, and which notes is the colleague's business. A new note joins the end of its topic, so what was walked keeps its place.
 */
export function guestWalk(sql: SqlStorage, view: View, share: string, req: { cursor?: string }, own = false) {
  const from = /^\d{1,9}$/.test(req.cursor ?? "") ? Number(req.cursor) : 0;
  const at = place(sql, view, share);
  const stateOf = (id: string): StopState => {
    const state = at.state(id);
    return own && state !== "asked" && state !== "answered" ? "open" : state;
  };
  const rows = sql
    .exec(
      `SELECT i.id, i.content, i.topic, COALESCE(i.note_kind, 'note') AS kind, MIN(i.t_event) OVER (PARTITION BY i.topic) AS first ${STOPS}
       ORDER BY i.topic = '~', first, i.topic, i.t_event, i.id LIMIT ?3 OFFSET ?4`,
      view.scope, JSON.stringify(view.hidden), PAGE + 1, from,
    )
    .toArray();
  return {
    stops: rows.slice(0, PAGE).map((r) => ({ id: String(r.id), label: String(r.content).slice(0, LABEL), kind: String(r.kind), topic: String(r.topic), state: stateOf(String(r.id)) })),
    next: rows.length > PAGE ? String(from + PAGE) : null,
    counts: at.counts,
    questions: at.questions,
  };
}

export type Written = { counts: WalkCounts; stop: { id: string; state: StopState }; question?: WalkQuestion };

/** Writes a mark or a question, or takes a question back. Null when the note is no stop of this walk; `refused` says why a question was not taken. Inside the caller's transaction. */
export function writeAsGuest(sql: SqlStorage, view: View, who: { share: string; guest: string }, req: GuestWrite, id: string, now: number): Written | { refused: string } | null {
  let note = req.id;
  if (req.kind === "withdraw") {
    const q = sql.exec("SELECT item_id FROM walk_questions WHERE id = ? AND share = ? AND guest = ?", req.id, who.share, who.guest).toArray()[0];
    if (!q) return null;
    note = heads(sql, [String(q.item_id)]).get(String(q.item_id))!;
  }
  if (!isStop(sql, view, note)) return null;
  if (req.kind === "withdraw") {
    sql.exec("DELETE FROM walk_questions WHERE id = ?", req.id);
  } else if (req.kind === "mark") {
    if (req.mark === null) sql.exec("DELETE FROM walk_marks WHERE share = ? AND item_id = ?", who.share, req.id);
    else if (!MARKS.includes(req.mark)) return null;
    else sql.exec("INSERT INTO walk_marks (share, item_id, mark, at) VALUES (?, ?, ?, ?) ON CONFLICT (share, item_id) DO UPDATE SET mark = excluded.mark, at = excluded.at", who.share, req.id, req.mark, now);
  } else {
    const question = cleanWords(req.question, MAX_QUESTION);
    if (question === null) return { refused: `a question needs 1 to ${MAX_QUESTION} characters` };
    if (place(sql, view, who.share).state(req.id) === "asked") return { refused: "your earlier question about this note still waits for its answer" };
    // Counted in the log: a question that was taken back or removed has still been asked.
    const lately = sql
      .exec("SELECT COUNT(*) AS n FROM audit WHERE at > ? AND substr(client_id, 1, 6) = 'guest:' AND action = 'walk.ask' AND json_extract(detail, '$.share') = ?", now - 3_600_000, who.share)
      .one();
    if (Number(lately.n) >= QUESTIONS_AN_HOUR) return { refused: `${QUESTIONS_AN_HOUR} questions an hour is the limit; ask again later` };
    if (Number(sql.exec("SELECT COUNT(*) AS n FROM walk_questions WHERE share = ?", who.share).one().n) >= MAX_QUESTIONS) return { refused: `a walk has room for ${MAX_QUESTIONS} questions, and they are used up` };
    sql.exec("INSERT INTO walk_questions (id, share, guest, item_id, question, asked_at) VALUES (?, ?, ?, ?, ?, ?)", id, who.share, who.guest, req.id, question, now);
  }
  const at = place(sql, view, who.share);
  const question = req.kind === "ask" ? at.questions.find((q) => q.id === id) : undefined;
  return { counts: at.counts, stop: { id: note, state: at.state(note) }, ...(question ? { question } : {}) };
}

/** A question as the holder sees it, with the note as it reads now. */
export interface AskedOfHolder extends WalkQuestion {
  share: string;
  guest: string;
  scope: string;
  noteText: string;
}

/** Everything colleagues asked: what waits first, then the latest answers. */
export function questionsForHolder(sql: SqlStorage, limit = 500): AskedOfHolder[] {
  const rows = sql
    .exec(
      `SELECT q.*, g.scope FROM walk_questions q JOIN guests g ON g.share = q.share
       ORDER BY q.answer IS NOT NULL, COALESCE(q.answered_at, q.asked_at) DESC, q.id DESC LIMIT ?`,
      limit,
    )
    .toArray();
  const head = heads(sql, rows.map((r) => String(r.item_id)));
  const texts = new Map(
    sql.exec("SELECT id, content FROM items WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify([...new Set(head.values())])).toArray().map((r) => [String(r.id), String(r.content)] as const),
  );
  return rows.map((r) => {
    const note = head.get(String(r.item_id))!;
    return {
      id: String(r.id), share: String(r.share), guest: String(r.guest), scope: String(r.scope), note, noteText: (texts.get(note) ?? "").slice(0, LABEL),
      question: String(r.question), askedAt: iso(r.asked_at), answer: r.answer == null ? null : String(r.answer), answeredAt: r.answered_at == null ? null : iso(r.answered_at),
    };
  });
}

/** The note a question stands on now, if the colleague would get to see an answer there: it is still a stop of their walk. */
export function reaches(sql: SqlStorage, view: View, item: string): string | null {
  const note = heads(sql, [item]).get(item)!;
  return isStop(sql, view, note) ? note : null;
}
