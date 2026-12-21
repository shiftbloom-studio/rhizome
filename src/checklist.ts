// SPDX-License-Identifier: MIT
//
// The holder's checklist: what somebody else would find in one project, and what they would miss.
// It is for the person whose memory it is, before they hand anything over: only the explorer asks for
// it, nothing is shared, and there is no score. Four lists, from the notes alone, without a model:
//
//   names     named in several notes, and no note says what it is
//   source    rests on one source: a decision without a reason, or a claim only an agent reported
//   open      open loops, a decision whose reason changed, a project nobody wrote about for a while
//   conflict  two notes that contradict each other
//
// Most findings go away by themselves once their cause does (the loop is closed, the claim is confirmed).
// What the person decided otherwise is a row of the dream journal's table with action 'missing', so
// forgetting a note takes the row along; `note` is the id or name it is about, `reason` the person's words.

import { mapCells } from "./map";

export const CHECKLIST = "missing";
/** The newest notes of a project the lists are made from. */
export const CHECKLIST_NOTES = 5_000;
/** Findings per list the explorer asks for first, and at most. */
export const FINDINGS = 3;
export const MAX_FINDINGS = 50;
/** A name counts from this many notes that use it. */
export const MIN_NAMED = 5;
/** Names looked up in the notes, the most used first. */
const MAX_NAMES = 60;
/** Characters of a note that are read for names. */
const READ_CHARS = 2_000;
/** A project without a new note for this long is asked about, once it holds a few notes. */
export const QUIET_MS = 60 * 86_400_000;
const QUIET_NOTES = 3;
/** Read this often by agents, a claim is worth a look even when no decision rests on it. */
const OFTEN_READ = 5;

export type FindingKind = "name" | "why" | "reported" | "loop" | "reason" | "quiet" | "conflict";
/** answered: the person wrote what was missing. handed: the next person should know it is open. dismissed: not needed, with a reason. */
export type SettledAs = "answered" | "handed" | "dismissed";

export interface Finding {
  kind: FindingKind;
  /** The id of the note or loop it is about, or the name in small letters. */
  ref: string;
  text: string;
  /** Names: how many notes use it. */
  notes?: number;
  /** The newest note of a quiet project: its date. */
  at?: string;
  /** Contradictions: the other note. */
  other?: { id: string; text: string };
}

export interface Settled {
  kind: FindingKind;
  ref: string;
  text: string;
  as: "handed" | "dismissed";
  why: string | null;
  at: string;
}

const KINDS: readonly FindingKind[] = ["name", "why", "reported", "loop", "reason", "quiet", "conflict"];
export const isFindingKind = (v: unknown): v is FindingKind => KINDS.includes(v as FindingKind);

/** What the person settled stays settled for the same thing: a decision they gave a reason for is not asked about as "only reported" next. */
export const settledKey = (kind: FindingKind, ref: string) => `${kind === "why" || kind === "reported" ? "source" : kind}/${ref}`;

interface NoteRow {
  id: string;
  text: string;
  kind: string;
  trust: string;
  origin: string;
  status: string;
  confirmations: number;
  importance: number;
  reads: number;
  at: number;
}

/** Abbreviations that need no explaining in any project. */
const COMMON = new Set(
  ("api apis app aws cdn cet cli cpu cors crud csp css csv dns dom eur faq ftp gdpr git gpu gui html http https ide imap ios ip iso jpeg jpg json jwt kpi lan llm mcp mit " +
    "nda npm oauth ocr oom orm oss pdf php png ram rest rfc rss saas sdk seo sla smtp sql sqlite ssd ssh ssl sso svg tcp tls todo tsv ttl tui udp uri url urls usb usd utc uuid ux vat vpn www xml yaml zip asap eta fyi tba tbd").split(" "),
);

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** The form a name is kept and compared in. */
export const nameKey = (name: string) => name.normalize("NFC").trim().toLowerCase();

/** Whether a text says what a name is: "X is a …", "X means …", "X: …", "X (…)", "… (X)", in English or German. */
export function explains(text: string, name: string): boolean {
  const n = escape(name);
  const article = "(?:a|an|the|our|my|ein|eine|einen|der|die|das|unser|unsere|mein|meine)";
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${n}["'\`*]{0,3}(?:\\s?\\([^)]{6,}\\)|\\s?[:=–—]\\s|\\s-\\s|,\\s${article}\\s|\\s(?:is|are|was|ist|sind|war)\\s${article}\\s|\\s(?:means|stands for|refers to|bedeutet|steht für|heißt)\\s)|\\(["'\`*]?${n}["'\`*]?\\)`,
    "iu",
  ).test(text);
}

/**
 * Abbreviations used in at least MIN_NAMED notes. A word that also occurs in small letters is only
 * stressed ("NEVER"), not an abbreviation.
 */
export function abbreviations(texts: string[]): Map<string, { name: string; notes: number }> {
  const seen = new Map<string, { name: string; notes: number }>();
  const plain = new Set<string>();
  for (const text of texts) {
    const here = new Set<string>();
    for (const [word] of text.replace(/https?:\/\/\S+/g, " ").matchAll(/[\p{L}\p{N}]+/gu)) {
      if (word.length < 3 || word.length > 6) continue;
      if (/^\p{Lu}[\p{Lu}\p{N}]+$/u.test(word) && /\p{Lu}.*\p{Lu}/u.test(word)) here.add(word);
      else plain.add(word.toLowerCase());
    }
    for (const word of here) {
      const key = nameKey(word);
      const was = seen.get(key);
      if (was) was.notes++;
      else seen.set(key, { name: word, notes: 1 });
    }
  }
  for (const [key, v] of seen) if (v.notes < MIN_NAMED || plain.has(key) || COMMON.has(key)) seen.delete(key);
  return seen;
}

/** Whether the words of a decision already say why it was taken. */
const saysWhy = (text: string) => /\b(because|so that|due to|in order to|the reason|weil|damit|wegen|aufgrund)\b/i.test(text);

/** Takes one of each in turn, so one long list does not hide the other. */
function inTurn<T>(a: T[], b: T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i]!);
    if (i < b.length) out.push(b[i]!);
  }
  return out;
}

/** Whether any item of the scope still uses a name. */
export function isNamed(sql: SqlStorage, scope: string, name: string): boolean {
  return sql.exec("SELECT 1 FROM items_fts f JOIN items i ON i.rowid = f.rowid WHERE items_fts MATCH ? AND i.scope = ? LIMIT 1", `"${name.replaceAll('"', '""')}"`, scope).toArray().length > 0;
}

/** The text a finding is about, or null once nothing is open about it any more. */
export function findingText(sql: SqlStorage, scope: string, kind: FindingKind, ref: string): string | null {
  if (kind === "name") return isNamed(sql, scope, ref) ? ref : null;
  if (kind === "loop") {
    const l = sql.exec("SELECT content FROM loops WHERE id = ? AND scope = ? AND closed_at IS NULL", ref, scope).toArray()[0];
    return l ? String(l.content) : null;
  }
  const n = sql.exec("SELECT content, status, trust, note_kind FROM items WHERE id = ? AND scope = ? AND kind = 'note' AND status IN ('active', 'disputed')", ref, scope).toArray()[0];
  if (!n) return null;
  if (kind === "conflict" && n.status !== "disputed") return null;
  if (kind === "reported" && n.trust !== "agent_inference") return null;
  if (kind === "why" && (n.note_kind !== "decision" || sql.exec("SELECT 1 FROM links WHERE dst = ? AND kind = 'supports' LIMIT 1", ref).toArray().length)) return null;
  if (kind === "reason" && !sql.exec("SELECT 1 FROM dream_changes WHERE note = ? AND action = 'reason' AND state = 'asked' LIMIT 1", ref).toArray().length) return null;
  if (kind === "quiet" && sql.exec("SELECT 1 FROM items WHERE scope = ? AND kind = 'note' AND t_event > (SELECT t_event FROM items WHERE id = ?) LIMIT 1", scope, ref).toArray().length) return null;
  return String(n.content);
}

/** What somebody else would find in a project, what they would miss, and what the person already set aside. */
export function checklist(sql: SqlStorage, scope: string, opts: { limit: number; loops: boolean; /** Decisions with an open question about a reason. */ asked: string[]; now: number }) {
  const { now } = opts;
  const rows: NoteRow[] = sql
    .exec(
      `SELECT id, substr(content, 1, ?) AS text, COALESCE(note_kind, 'note') AS kind, trust, origin, status, confirmations, importance, access_count, t_event FROM items
       WHERE scope = ? AND kind = 'note' AND status IN ('active', 'disputed') AND (valid_to IS NULL OR valid_to > ?) ORDER BY t_event DESC LIMIT ?`,
      READ_CHARS, scope, now, CHECKLIST_NOTES,
    )
    .toArray()
    .map((r) => ({
      id: String(r.id), text: String(r.text), kind: String(r.kind), trust: String(r.trust), origin: String(r.origin), status: String(r.status),
      confirmations: Number(r.confirmations), importance: Number(r.importance), reads: Number(r.access_count), at: Number(r.t_event),
    }));
  const byId = new Map(rows.map((r) => [r.id, r]));

  const settled = new Map<string, { kind: FindingKind; ref: string; as: SettledAs; why: string | null; at: number }>();
  for (const r of sql.exec("SELECT at, note, reason, state, detail FROM dream_changes WHERE action = ? AND scope = ? ORDER BY seq", CHECKLIST, scope).toArray()) {
    const { kind } = JSON.parse(String(r.detail)) as { kind: FindingKind };
    settled.set(settledKey(kind, String(r.note)), { kind, ref: String(r.note), as: String(r.state) as SettledAs, why: r.reason == null ? null : String(r.reason), at: Number(r.at) });
  }
  const free = (f: Finding) => !settled.has(settledKey(f.kind, f.ref));

  // What rests on what: the reasons of every decision among these notes.
  const decisions = rows.filter((r) => r.kind === "decision");
  const withReasons = new Set(decisions.filter((d) => saysWhy(d.text)).map((d) => d.id));
  const isReason = new Set<string>();
  for (const l of sql.exec("SELECT l.src, l.dst FROM json_each(?) j JOIN links l ON l.dst = j.value AND l.kind = 'supports'", JSON.stringify(decisions.map((d) => d.id))).toArray()) {
    withReasons.add(String(l.dst));
    isReason.add(String(l.src));
  }

  // Names: what the entity tags know, and abbreviations, which need no model.
  const names = abbreviations(rows.map((r) => r.text));
  for (const e of sql
    .exec(
      `SELECT e.name, COUNT(*) AS n FROM json_each(?) j JOIN mentions m ON m.ref = j.value JOIN entities e ON e.id = m.entity_id
       WHERE e.type IN ('project', 'org', 'concept') GROUP BY e.id HAVING n >= ?`,
      JSON.stringify(rows.map((r) => r.id)), MIN_NAMED,
    )
    .toArray()) {
    const name = String(e.name).trim();
    const key = nameKey(name);
    // A single word in small letters is a word, not a name. A name longer than a line is a sentence.
    if (key.length < 2 || key.length > 80 || COMMON.has(key) || /^\p{Ll}+$/u.test(name)) continue;
    names.set(key, { name, notes: Math.max(Number(e.n), names.get(key)?.notes ?? 0) });
  }
  const small = rows.map((r) => r.text.normalize("NFC").toLowerCase());
  const unexplained = [...names]
    .sort((a, b) => b[1].notes - a[1].notes || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_NAMES)
    .filter(([key]) => !small.some((t) => t.includes(key) && explains(t, key)))
    .map(([key, v]): Finding => ({ kind: "name", ref: key, text: v.name, notes: v.notes }));

  const weighty = (a: NoteRow, b: NoteRow) => b.importance - a.importance || b.at - a.at;
  const why = decisions.filter((d) => d.status === "active" && !withReasons.has(d.id)).sort(weighty).map((d): Finding => ({ kind: "why", ref: d.id, text: d.text }));
  const asksWhy = new Set(why.map((f) => f.ref));
  const reported = rows
    .filter((r) => r.status === "active" && r.trust === "agent_inference" && r.origin !== "reflection" && r.confirmations <= 1 && !asksWhy.has(r.id) && (r.kind === "decision" || isReason.has(r.id) || r.reads >= OFTEN_READ))
    .sort((a, b) => Number(isReason.has(b.id)) - Number(isReason.has(a.id)) || weighty(a, b))
    .map((r): Finding => ({ kind: "reported", ref: r.id, text: r.text }));

  const open: Finding[] = opts.asked.flatMap((id) => (byId.has(id) ? [{ kind: "reason" as const, ref: id, text: byId.get(id)!.text }] : []));
  if (opts.loops) {
    for (const l of sql.exec("SELECT id, content FROM loops WHERE scope = ? AND closed_at IS NULL ORDER BY COALESCE(due_at, created_at), id", scope).toArray()) open.push({ kind: "loop", ref: String(l.id), text: String(l.content) });
  }
  const newest = rows.find((r) => r.origin !== "reflection");
  if (newest && rows.length >= QUIET_NOTES && now - newest.at > QUIET_MS) open.unshift({ kind: "quiet", ref: newest.id, text: newest.text, at: new Date(newest.at).toISOString() });

  const conflicts: Finding[] = [];
  const paired = new Set<string>();
  for (const r of rows) {
    if (r.status !== "disputed" || paired.has(r.id)) continue;
    const other = sql
      .exec("SELECT dst AS id FROM links WHERE src = ?1 AND kind = 'contradicts' UNION SELECT src FROM links WHERE dst = ?1 AND kind = 'contradicts'", r.id)
      .toArray()
      .map((l) => byId.get(String(l.id)))
      .find((o) => o && !paired.has(o.id));
    paired.add(r.id);
    if (other) paired.add(other.id);
    conflicts.push({ kind: "conflict", ref: r.id, text: r.text, ...(other ? { other: { id: other.id, text: other.text } } : {}) });
  }

  const page = (all: Finding[]) => {
    const left = all.filter(free);
    return { items: left.slice(0, opts.limit), more: left.length > opts.limit };
  };
  const cells = mapCells(sql, [scope], now);
  const whole = cells.find((c) => c.level === "scope");
  const notes = (whole?.states.active ?? 0) + (whole?.states.disputed ?? 0);
  return {
    scope,
    finds: {
      notes,
      decisions: decisions.length,
      withReasons: decisions.filter((d) => withReasons.has(d.id)).length,
      topics: cells.filter((c) => c.level === "topic" && c.topic !== "~").sort((a, b) => b.notes - a.notes).slice(0, 5).map((c) => c.label),
      from: rows.length ? new Date(rows.at(-1)!.at).toISOString() : null,
      to: rows.length ? new Date(rows[0]!.at).toISOString() : null,
    },
    /** Set when the project holds more notes than the lists were made from. */
    ...(rows.length === CHECKLIST_NOTES ? { newest: CHECKLIST_NOTES } : {}),
    lists: { names: page(unexplained), source: page(inTurn(why, reported)), open: page(open), conflict: page(conflicts) },
    settled: [...settled.values()].flatMap((s): Settled[] => {
      if (s.as === "answered") return [];
      const text = findingText(sql, scope, s.kind, s.ref);
      return text === null ? [] : [{ kind: s.kind, ref: s.ref, text: s.kind === "name" ? (names.get(s.ref)?.name ?? text) : text, as: s.as, why: s.why, at: new Date(s.at).toISOString() }];
    }),
  };
}

export type Checklist = ReturnType<typeof checklist>;
