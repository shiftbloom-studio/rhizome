// SPDX-License-Identifier: MIT
//
// Reads atoms for recall and get_context (docs/atoms.md). Every query here takes the scopes the call may
// read and checks them on the atom itself. Cores are never read: they span scopes.

import { fold } from "./atoms";
import { REASONS_BY, stands, telling } from "./atom-store";
import { cosine } from "./intel";
import { SIMILARITY_FLOOR } from "./recall";
import { ftsQuery } from "./text";
import type { MemoryItem, SaidBy } from "./memory-object";

type Row = Record<string, SqlStorageValue>;
export interface AtomFilter {
  scopes: string[];
  /** Limits by when it happened or was said. */
  window?: { from: number; to: number };
  /** Atoms that held at this time, also ones replaced since. */
  asOf?: number;
  /** Interim atoms that have faded too (src/interim.ts). */
  faded?: boolean;
}

/** Atoms that join a recall beside its notes and excerpts, which keep all their places. */
export const ATOM_CANDIDATES = 12;
/** Vectors compared per recall, latest first. Older atoms are still found by their words and names. */
const MAX_VECTORS = 5000;
const PER_LIST = 50;
/** Names a query may ask by. `user` and `agent` are in nearly every atom and tell nothing apart. */
const NAME_KINDS = ["entity", "project", "repo", "tool", "place", "person", "org", "topic", "machine"];
const COMMON_NAMES = new Set(["user", "agent", "the user"]);
const MAX_NAME_WORDS = 3;

/** Modes get_context hands out unasked: how things stand and what to do, not what happened on some day. */
const STANDING = ["preference", "rule", "decision", "fact", "opinion", "plan", "procedure", "learning", "insight"];
const OVER = ["done", "failed", "dropped"];

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const iso = (v: SqlStorageValue | undefined) => (v === null || v === undefined ? null : new Date(Number(v)).toISOString());

/** SQL condition on `a` (atoms) with its parameters: the scopes, and the same time rules as recallCondition has for notes. */
function condition(f: AtomFilter, t = "a"): { sql: string; args: SqlStorageValue[] } {
  const parts = [`${t}.scope IN (SELECT value FROM json_each(?))`];
  const args: SqlStorageValue[] = [JSON.stringify(f.scopes)];
  if (f.asOf === undefined) parts.push(`${t}.state = 'active'`);
  else {
    // A repeat that was folded into another atom has no end of its own and stays out.
    parts.push(`(${t}.state = 'active' OR (${t}.state = 'superseded' AND ${t}.valid_to IS NOT NULL))`);
    parts.push(`COALESCE(${t}.valid_from, ${t}.occurred_at) <= ? AND (${t}.valid_to IS NULL OR ${t}.valid_to > ?)`);
    args.push(f.asOf, f.asOf);
  }
  parts.push(telling(t), stands(t, f.asOf !== undefined));
  if (f.asOf !== undefined) args.push(f.asOf);
  // What was only so for a while is found by asking about its time.
  if (f.asOf === undefined && !f.window && !f.faded) {
    parts.push(`(${t}.fades_at IS NULL OR ${t}.fades_at > ?)`);
    args.push(Date.now());
  }
  if (f.window) {
    parts.push(`${t}.occurred_at >= ? AND ${t}.occurred_at < ?`);
    args.push(f.window.from, f.window.to);
  }
  return { sql: parts.join(" AND "), args };
}

/** The runs of one to three words in a query, in the comparison form of names, also without a plural s. */
export function namesIn(query: string): string[] {
  const words = fold(query).split(" ").map((w) => /^.*[\p{L}\p{N}]/su.exec(w.replace(/^[^\p{L}\p{N}@]+/u, ""))?.[0] ?? "").filter(Boolean).slice(0, 40);
  const out = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= MAX_NAME_WORDS && i + n <= words.length; n++) {
      const run = words.slice(i, i + n).join(" ");
      if (run.length < 2) continue;
      out.add(run);
      if (run.length > 3 && run.endsWith("s")) out.add(run.slice(0, -1));
    }
  }
  return [...out].filter((n) => !COMMON_NAMES.has(n));
}

export class AtomReader {
  constructor(private sql: SqlStorage) {}

  private rows(query: string, ...args: SqlStorageValue[]): Row[] {
    return this.sql.exec(query, ...args).toArray() as Row[];
  }

  /** Ranked lists of atom ids for a query and its other wordings: by words, by names and by meaning. */
  search(queries: string[], vectors: number[][], model: string, filter: AtomFilter): string[][] {
    const cond = condition(filter);
    const lists: string[][] = [];
    const ids = (rows: Row[]) => void (rows.length && lists.push(rows.map((r) => String(r.id))));
    for (const q of queries) {
      const match = ftsQuery(q);
      if (match) ids(this.rows(`SELECT a.id FROM atoms_fts JOIN atoms a ON a.seq = atoms_fts.rowid WHERE atoms_fts MATCH ? AND ${cond.sql} ORDER BY bm25(atoms_fts) LIMIT ${PER_LIST}`, match, ...cond.args));
      // What an atom is about is in its fields, also when the claim does not say it: the machine, the tool, the topic.
      const names = this.vocabulary(q);
      if (names.length) {
        ids(this.rows(
          `SELECT a.id FROM atom_values x JOIN atoms a ON a.id = x.atom_id
           WHERE x.vocab_id IN (SELECT value FROM json_each(?)) AND ${cond.sql}
           GROUP BY a.id ORDER BY COUNT(DISTINCT x.vocab_id) DESC, a.importance DESC, a.occurred_at DESC LIMIT ${PER_LIST}`,
          JSON.stringify(names), ...cond.args,
        ));
      }
    }
    if (vectors.length) {
      const stored = this.rows(`SELECT a.id, v.claim FROM atoms a JOIN atom_vectors v ON v.atom_id = a.id AND v.model = ? WHERE ${cond.sql} ORDER BY a.occurred_at DESC LIMIT ${MAX_VECTORS}`, model, ...cond.args)
        .map((r) => ({ id: String(r.id), vec: new Int8Array(r.claim as ArrayBuffer) }));
      for (const q of vectors) {
        const near = stored.map((s) => ({ id: s.id, sim: cosine(q, s.vec) })).filter((s) => s.sim >= SIMILARITY_FLOOR);
        if (near.length) lists.push(near.sort((x, y) => y.sim - x.sim).slice(0, PER_LIST).map((s) => s.id));
      }
    }
    return lists;
  }

  /** Vocabulary entries a query names, with every spelling folded together with them. */
  private vocabulary(query: string): number[] {
    const names = namesIn(query);
    if (!names.length) return [];
    return this.rows(
      `WITH hit AS (SELECT COALESCE(canonical, id) AS id FROM vocab WHERE kind IN (SELECT value FROM json_each(?1)) AND key IN (SELECT value FROM json_each(?2)))
       SELECT id FROM hit UNION SELECT id FROM vocab WHERE canonical IN (SELECT id FROM hit)`,
      JSON.stringify(NAME_KINDS), JSON.stringify(names),
    ).map((r) => Number(r.id));
  }

  /** Claim vectors of these atoms, for the current embedding model. */
  vectors(ids: string[], model: string): Map<string, Int8Array> {
    return new Map(
      this.rows("SELECT atom_id, claim FROM atom_vectors WHERE model = ? AND atom_id IN (SELECT value FROM json_each(?))", model, JSON.stringify(ids))
        .map((r) => [String(r.atom_id), new Int8Array(r.claim as ArrayBuffer)] as const),
    );
  }

  /**
   * These atoms as recall hands them out, without the ones the filter keeps out. `content` is the claim,
   * followed by what its fields add to it; `query` decides which names are worth saying.
   */
  items(ids: string[], filter: AtomFilter, now: number, query = ""): Map<string, MemoryItem> {
    if (!ids.length) return new Map();
    const cond = condition(filter);
    const list = JSON.stringify(ids);
    const rows = this.rows(`SELECT a.* FROM atoms a WHERE a.id IN (SELECT value FROM json_each(?)) AND ${cond.sql}`, list, ...cond.args);
    const values = new Map<string, Row[]>();
    for (const v of this.rows(
      `SELECT x.atom_id, x.field, x.num, x.text, COALESCE(c.text, v.text) AS name FROM atom_values x
       LEFT JOIN vocab v ON v.id = x.vocab_id LEFT JOIN vocab c ON c.id = v.canonical
       WHERE x.atom_id IN (SELECT value FROM json_each(?)) ORDER BY x.atom_id, x.field, x.pos`,
      list,
    )) values.set(String(v.atom_id), [...(values.get(String(v.atom_id)) ?? []), v]);
    // Disputed as far as this call may see: the other side has to be readable and to hold as well.
    const other = condition(filter, "o");
    // Text a tool returned puts nothing in dispute that a person or an agent said: a web page could take a claim out of get_context.
    const counts = "(o.trust != 'tool' OR s.trust = 'tool')";
    const disputed = new Set(
      this.rows(
        `SELECT l.src AS id FROM atom_links l JOIN atoms o ON o.id = l.dst JOIN atoms s ON s.id = l.src WHERE l.rel = 'contradicts' AND l.src IN (SELECT value FROM json_each(?)) AND ${counts} AND ${other.sql}
         UNION SELECT l.dst FROM atom_links l JOIN atoms o ON o.id = l.src JOIN atoms s ON s.id = l.dst WHERE l.rel = 'contradicts' AND l.dst IN (SELECT value FROM json_each(?)) AND ${counts} AND ${other.sql}`,
        list, ...other.args, list, ...other.args,
      ).map((r) => String(r.id)),
    );
    // An atom that speaks for a note is as disputed, or as replaced, as that note.
    const notes = new Map(
      this.rows(
        `SELECT a.id, i.status, i.superseded_by, i.valid_to, i.expired_at FROM atoms a JOIN atom_links l ON l.src = a.id AND l.rel = 'source' AND l.set_by = 'server' JOIN items i ON i.id = l.dst
         WHERE a.id IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (SELECT 1 FROM atom_links o JOIN episodes e ON e.id = o.dst WHERE o.src = a.id AND o.rel = 'source' AND o.set_by = 'server')
         ORDER BY i.status = 'active', i.status = 'disputed'`,
        list,
      ).map((r) => [String(r.id), r] as const),
    );
    for (const [id, n] of notes) if (n.status === "disputed") disputed.add(id);
    const asked = new Set(namesIn(query));
    return new Map(rows.map((row) => {
      const id = String(row.id);
      const note = notes.get(id);
      const a = row.state === "active" && note?.status === "superseded" ? { ...row, state: "superseded", superseded_by: note.superseded_by!, valid_to: note.valid_to!, expired_at: note.expired_at! } : row;
      const said = details(a, values.get(id) ?? [], filter.asOf ?? now, asked);
      const item: MemoryItem = {
        id, kind: "atom", scope: String(a.scope), content: said.length ? `${String(a.claim)} (${said.join("; ")})` : String(a.claim), claim: String(a.claim), noteKind: String(a.mode), trust: String(a.trust),
        agent: String(a.agent), provider: String(a.provider), episodeId: a.episode_id === null ? null : String(a.episode_id), tEvent: iso(a.occurred_at)!,
        status: a.state === "active" && disputed.has(id) ? "disputed" : String(a.state), origin: String(a.producer), author: null, saidBy: String(a.said_by) as SaidBy,
        importance: Number(a.importance), confirmations: Number(a.confirmations), supersededBy: a.superseded_by === null ? null : String(a.superseded_by),
        validFrom: iso(a.valid_from), validTo: iso(a.valid_to), expiredAt: iso(a.expired_at),
      };
      return [id, item] as const;
    }));
  }

  /** What get_context hands out unasked, best first: nothing that is over, disputed, marked confidential or said by a tool. */
  standing(scopes: string[], now: number, limit: number): MemoryItem[] {
    const cond = condition({ scopes, asOf: now });
    const ids = this.rows(
      `SELECT a.id FROM atoms a WHERE ${cond.sql} AND a.state = 'active' AND (a.fades_at IS NULL OR a.fades_at > ?) AND a.mode IN (SELECT value FROM json_each(?)) AND a.sensitivity IN ('public', 'general') AND a.trust != 'tool'
         AND NOT EXISTS (SELECT 1 FROM atom_values x JOIN vocab v ON v.id = x.vocab_id WHERE x.atom_id = a.id AND x.field = 'status' AND v.key IN (SELECT value FROM json_each(?)))
       ORDER BY CASE a.trust WHEN 'user_explicit' THEN 0 WHEN 'user_confirmed' THEN 1 WHEN 'agent_inference' THEN 2 ELSE 3 END, a.importance DESC, a.occurred_at DESC LIMIT ?`,
      ...cond.args, now, JSON.stringify(STANDING), JSON.stringify(OVER), limit,
    ).map((r) => String(r.id));
    const items = this.items(ids, { scopes }, now);
    return ids.flatMap((id) => items.get(id) ?? []).filter((i) => i.status === "active");
  }

  /** Conversations these atoms were taken from, in the order of the atoms. */
  conversations(id: string, limit: number): string[] {
    return this.rows(
      `SELECT episode_id AS ep, 0 AS at FROM atoms WHERE id = ?1 AND episode_id IS NOT NULL
       UNION SELECT l.dst, l.created_at FROM atom_links l JOIN episodes e ON e.id = l.dst WHERE l.src = ?1 AND l.rel = 'source'
       UNION SELECT d.dst, d.created_at FROM atoms a JOIN atom_links l ON l.src = a.id AND l.rel = 'source' AND l.set_by = 'server'
         JOIN links d ON d.src = l.dst AND d.kind = 'derived_from' WHERE a.id = ?1 ORDER BY at LIMIT ?2`,
      id, limit,
    ).map((r) => String(r.ep));
  }

  /**
   * Notes among `ids` that rhizome split into atoms this call may read, each with those atoms. An agent's own
   * `source` link does not count: it may have taken only a part of the note.
   */
  splits(ids: string[], filter: AtomFilter): Map<string, string[]> {
    const cond = condition(filter);
    const out = new Map<string, string[]>();
    for (const r of this.rows(
      `SELECT l.dst AS note, a.id FROM atom_links l JOIN atoms a ON a.id = l.src
       WHERE l.rel = 'source' AND l.set_by = 'server' AND l.dst IN (SELECT value FROM json_each(?)) AND ${cond.sql} ORDER BY a.seq`,
      JSON.stringify(ids), ...cond.args,
    )) out.set(String(r.note), [...(out.get(String(r.note)) ?? []), String(r.id)]);
    return out;
  }

  /** Counts a recall. Like the counts of notes, it feeds importance and is no change of the atom. */
  used(ids: string[], now: number): void {
    this.sql.exec("UPDATE atoms SET access_count = access_count + 1, last_accessed = ? WHERE id IN (SELECT value FROM json_each(?))", now, JSON.stringify(ids));
  }
}

/** What the fields say that the claim does not, short. `at` is the moment the answer is about. */
function details(a: Row, values: Row[], at: number, asked: ReadonlySet<string>): string[] {
  const claim = fold(String(a.claim));
  const named = (field: string) => values.filter((v) => v.field === field).map((v) => String(v.name ?? v.text ?? v.num));
  const out: string[] = [];
  const add = (label: string, value: string | undefined) => {
    if (value !== undefined && !claim.includes(fold(value))) out.push(`${label}${value}`);
  };
  add("outcome: ", named("outcome").find((v) => v !== "unknown"));
  add("status: ", named("status")[0]);
  add("", named("certainty").find((v) => v !== "sure"));
  if (a.valid_from !== null && Number(a.valid_from) > at) out.push(`from ${day(Number(a.valid_from))}`);
  if (a.valid_to !== null && Number(a.valid_to) <= at) out.push(`until ${day(Number(a.valid_to))}`);
  const due = values.find((v) => v.field === "due");
  if (due) out.push(`due ${day(Number(due.num))}`);
  add("owed by ", named("owed_by")[0]);
  add("owed to ", named("owed_to")[0]);
  const whose = named(REASONS_BY).length ? ", says an agent" : "";
  add(`why${whose}: `, named("rationale")[0]);
  add(`blocked by${whose}: `, named("blocked_by")[0]);
  for (const field of ["project", "repo", "tool", "machine", "place", "people", "org"]) {
    for (const name of named(field)) if (asked.has(fold(name))) add(`${field}: `, name);
  }
  if (a.sensitivity === "confidential" || a.sensitivity === "highly_confidential") out.push(String(a.sensitivity).replace("_", " "));
  return out;
}
