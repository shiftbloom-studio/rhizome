// SPDX-License-Identifier: MIT
//
// Deletion runs (docs/deletion.md): "delete everything about X" for the person or an admin. A selection
// finds what it is about, a dry run answers what would go and what would stay, and the run deletes
// exactly that list. This file reads and checks; the deleting is in the memory object.
import { sha256 } from "./chain";
import { entityKey } from "./intel";
import { type ForgetEqual, isForgetEqual } from "./forget";
import { isValidScope } from "./scopes";

type Row = Record<string, SqlStorageValue>;

/** What one run takes at most. A larger selection goes in several, each with a dry run of its own. */
export const RUN_TARGETS = 200;
export const RUN_ROWS = 4_000;
/** Matches by meaning that a dry run offers. */
export const SIMILAR_SHOWN = 30;
/** How much of a text a dry run shows. */
const SHOWN = 240;

export type TargetKind = "conversation" | "note" | "claim" | "loop" | "summary" | "order";
const KINDS: readonly TargetKind[] = ["conversation", "note", "claim", "loop", "summary", "order"];

/** A summary has no id of its own: it is `<scope>\n<label>`. */
export interface Target {
  kind: TargetKind;
  id: string;
}

/** Every filter that is given has to match. `ids` are added to what they find. */
export interface Selection {
  conversations?: string[];
  agent?: string;
  provider?: string;
  /** Id of the agent's connection. */
  connection?: string;
  /** `project:<slug>`, `profile` or `agent:<slug>`. */
  scope?: string;
  /** From this moment, up to and without the other one. */
  from?: number;
  to?: number;
  /** Words as they stand, in this order. */
  text?: string;
  /** A name: the words, and everything the memory links to it. */
  name?: string;
  /** Conversations that match by their words stay and are listed. */
  keepConversations?: boolean;
  /** Notes, claims and conversations picked by hand, such as matches by meaning. */
  ids?: string[];
}

export interface Listed extends Target {
  scope: string;
  /** When it happened. */
  at: string | null;
  why: Why;
  /** Start of its text. Left out for an admin, who sees no memory. */
  text?: string;
  /** Excerpts of a conversation, which go with it. */
  excerpts?: number;
}

export type Why =
  /** Goes: the selection matches it; it came from what goes, or repeats it; it has the same words. */
  | "selected"
  | "goes_along"
  | "same_words"
  /** Stays: the same words from another source; also taken from a conversation that stays; other words for a note that goes. */
  | "same_words_elsewhere"
  | "also_from_elsewhere"
  | "other_words"
  /** Stays although the words match: conversations were to be kept; the person changes it by hand. */
  | "conversation_kept"
  | "edit_by_hand"
  /** Not part of the run: looks related. */
  | "similar"
  | "longer_word";

export interface DryRun {
  /** Names exactly this outcome. The run refuses when it would delete anything else, or something that reads differently by now. */
  hash: string;
  equal: ForgetEqual;
  targets: Target[];
  goes: Listed[];
  stays: Listed[];
  /** Offered for `select.ids`, never deleted by themselves. */
  similar: Listed[];
  /** False when the search by meaning did not answer, so `similar` holds longer forms of the words alone. */
  byMeaning: boolean;
  /** Matches that did not fit in this run. */
  left: number;
  counts: Partial<Record<TargetKind | "excerpts", number>>;
  /** Merged notes without a conversation of their own, from forgets of an earlier version (GET /v1/memory/forget/leftovers). */
  leftovers: { merged: number; current: number; unknown: number };
}

export interface RunResult {
  hash: string;
  /** This list was deleted before, at `deletedAt`: nothing was deleted now. */
  repeated: boolean;
  deletedAt: string;
  counts: Partial<Record<TargetKind | "excerpts", number>>;
  recoveryDays: number;
  recoveryEnds: string | null;
  /** Whether the write chain holds a receipt for it. Loops, summaries and orders alone have none. */
  receipt: boolean;
  /** Raw copies and search vectors that are still being deleted. Repeat the call to see it reach 0. */
  pending: { raw: number; vectors: number };
}

/** A selection or list that cannot be read. */
export class DeletionError extends Error {}

const bad = (message: string): never => {
  throw new DeletionError(message);
};

function time(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  const at = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(at) ? at : bad(`${name} must be a time such as 2026-03-01 or 2026-03-01T12:00:00Z`);
}

function word(v: unknown, name: string, max = 200): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !v.trim() || v.length > max) return bad(`${name} must be a text of up to ${max} characters`);
  return v.trim();
}

function idList(v: unknown, name: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.length || v.length > 500 || v.some((x) => typeof x !== "string" || !x || x.length > 64)) return bad(`${name} must be a list of 1 to 500 ids`);
  return [...new Set(v as string[])];
}

const FILTERS = ["conversations", "agent", "provider", "connection", "scope", "from", "to", "text", "name", "keepConversations", "ids"];

/** Reads a selection from a request. An unknown filter is refused: left out silently, it would select more. */
export function parseSelection(v: unknown): Selection {
  if (!v || typeof v !== "object" || Array.isArray(v)) return bad("select must be an object with at least one filter");
  const b = v as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => !FILTERS.includes(k));
  if (unknown.length) bad(`unknown filter: ${unknown.join(", ")}. There are ${FILTERS.join(", ")}`);
  if (b.keepConversations !== undefined && typeof b.keepConversations !== "boolean") bad("keepConversations must be true or false");
  const s: Selection = {
    conversations: idList(b.conversations, "conversations"),
    agent: word(b.agent, "agent"),
    provider: word(b.provider, "provider"),
    connection: word(b.connection, "connection"),
    scope: word(b.scope, "scope"),
    from: time(b.from, "from"),
    to: time(b.to, "to"),
    text: word(b.text, "text"),
    name: word(b.name, "name"),
    ids: idList(b.ids, "ids"),
    ...(b.keepConversations ? { keepConversations: true } : {}),
  };
  for (const k of ["text", "name"] as const) if (s[k] !== undefined && phrase(s[k]!).replace(/ /g, "").length < 2) bad(`${k} needs at least two letters or digits`);
  if (s.scope !== undefined && !isValidScope(s.scope)) bad("scope must be profile, project:<slug> or agent:<slug>");
  if (s.from !== undefined && s.to !== undefined && s.from >= s.to) bad("from must be before to");
  if (!filtered(s) && !s.ids) bad("select needs at least one filter");
  return s;
}

export function parseTargets(v: unknown): Target[] {
  if (!Array.isArray(v) || !v.length || v.length > RUN_TARGETS) return bad(`targets must be the list of a dry run, 1 to ${RUN_TARGETS} entries`);
  return v.map((t) => {
    const { kind, id } = (t ?? {}) as Partial<Target>;
    if (!KINDS.includes(kind!) || typeof id !== "string" || !id || id.length > 200) return bad("targets must be the list of a dry run");
    return { kind: kind!, id };
  });
}

const equalOf = (v: unknown): ForgetEqual | undefined => (v === undefined || isForgetEqual(v) ? v : bad("equal must be keep or delete"));

/** The body of a dry run: `{select, equal?, limit?}`. A smaller `limit` makes a run lighter for the server. */
export function previewInput(v: unknown): { select: Selection; equal?: ForgetEqual; limit?: number } {
  const b = (v ?? {}) as { select?: unknown; equal?: unknown; limit?: unknown };
  const limit = b.limit;
  if (limit !== undefined && !(Number.isInteger(limit) && Number(limit) >= 1 && Number(limit) <= RUN_TARGETS)) return bad(`limit must be a whole number from 1 to ${RUN_TARGETS}`);
  return { select: parseSelection(b.select), equal: equalOf(b.equal), limit: limit as number | undefined };
}

/** The body of a run, all three from the dry run: `{targets, equal, hash}`. */
export function runInput(v: unknown): { targets: Target[]; equal: ForgetEqual; hash: string } {
  const b = (v ?? {}) as { targets?: unknown; equal?: unknown; hash?: unknown };
  if (typeof b.hash !== "string" || !/^[0-9a-f]{64}$/.test(b.hash)) return bad("hash must be the one of a dry run");
  return { targets: parseTargets(b.targets), equal: equalOf(b.equal) ?? bad("equal must be the one of the dry run"), hash: b.hash };
}

/** The answer of the memory as a response: a receipt alone, a refusal with its status. */
export function deletionAnswer(res: object): Response {
  if ("error" in res) return Response.json({ error: res.error }, { status: (res as unknown as { status: number }).status, headers: { "cache-control": "no-store" } });
  return Response.json("receipt" in res && typeof res.receipt === "object" ? res.receipt : res, { headers: { "cache-control": "no-store" } });
}

const filtered = (s: Selection) => [s.conversations, s.agent, s.provider, s.connection, s.scope, s.from, s.to, s.text, s.name].some((x) => x !== undefined);

/** Words as the search index compares them: no case, no accents, no punctuation. */
export function phrase(text: string): string {
  return (text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

const says = (text: SqlStorageValue | undefined, words: string) => text !== null && text !== undefined && ` ${phrase(String(text))} `.includes(` ${words} `);

/** A phrase for FTS5. The words are quoted, so nothing in them is read as an operator. */
const quoted = (text: string) => `"${text.replaceAll('"', " ")}"`;

const rows = (sql: SqlStorage, query: string, ...args: SqlStorageValue[]) => sql.exec(query, ...args).toArray() as Row[];

export interface Found {
  targets: Target[];
  /** Matches that stay because of what they are. */
  kept: { target: Target; why: Why }[];
}

/** Everything a selection matches, conversations first. Reads only. */
export function find(sql: SqlStorage, s: Selection): Found {
  const targets: Target[] = [];
  const kept: Found["kept"] = [];
  const words = [s.text, s.name].filter((x) => x !== undefined);
  if (filtered(s)) {
    const cond = (own: { at: string; id?: string }, extra: string[] = [], args: SqlStorageValue[] = []) => {
      const where = [...extra];
      const all = [...args];
      const eq = (column: string, v: SqlStorageValue | undefined) => {
        if (v === undefined) return;
        where.push(`${column} = ?`);
        all.push(v);
      };
      eq("x.scope", s.scope);
      eq("x.agent", s.agent);
      eq("x.provider", s.provider);
      eq("x.client_id", s.connection);
      if (s.from !== undefined) { where.push(`x.${own.at} >= ?`); all.push(s.from); }
      if (s.to !== undefined) { where.push(`x.${own.at} < ?`); all.push(s.to); }
      return { sql: where.length ? where.join(" AND ") : "1", args: all };
    };
    const named = s.name === undefined ? null : rows(sql, "SELECT ref FROM mentions WHERE entity_id IN (SELECT id FROM entities WHERE key = ?)", entityKey(s.name)).map((r) => String(r.ref));
    /** One set of ids per text filter, from the search index and, for a name, from what is linked to it. */
    const matching = (query: string) => {
      const sets: Set<string>[] = [];
      for (const [k, w] of [["text", s.text], ["name", s.name]] as const) {
        if (w === undefined) continue;
        sets.push(new Set([...rows(sql, query, quoted(w)).map((r) => String(r.id)), ...(k === "name" ? named! : [])]));
      }
      return (id: string) => sets.every((x) => x.has(id));
    };

    const inConversation = matching("SELECT DISTINCT i.episode_id AS id FROM items_fts JOIN items i ON i.rowid = items_fts.rowid WHERE items_fts MATCH ? AND i.kind = 'chunk'");
    const c = cond({ at: "t_event" }, s.conversations ? ["x.id IN (SELECT value FROM json_each(?))"] : [], s.conversations ? [JSON.stringify(s.conversations)] : []);
    for (const r of rows(sql, `SELECT x.id FROM episodes x WHERE ${c.sql} ORDER BY x.t_event, x.id`, ...c.args)) {
      const target: Target = { kind: "conversation", id: String(r.id) };
      if (!inConversation(target.id)) continue;
      if (s.keepConversations) kept.push({ target, why: "conversation_kept" });
      else targets.push(target);
    }

    // A list of conversations is about those alone.
    if (!s.conversations) {
      const direct = s.scope === undefined && !words.length;
      // By agent or time alone, a note taken from a conversation goes the way of that conversation. Told by its
      // origin: one that stays because it was said elsewhere too must not match in the next round, when the conversation is gone.
      const n = cond({ at: "t_event" }, ["x.kind = 'note'", ...(direct ? ["x.origin != 'extracted'"] : [])]);
      const inNote = matching("SELECT i.id FROM items_fts JOIN items i ON i.rowid = items_fts.rowid WHERE items_fts MATCH ? AND i.kind = 'note'");
      for (const r of rows(sql, `SELECT x.id FROM items x WHERE ${n.sql} ORDER BY x.t_event, x.id`, ...n.args)) if (inNote(String(r.id))) targets.push({ kind: "note", id: String(r.id) });

      const a = cond({ at: "occurred_at" }, direct ? ["x.producer = 'agent' AND x.episode_id IS NULL AND NOT EXISTS (SELECT 1 FROM atom_links l WHERE l.src = x.id AND l.rel = 'source')"] : []);
      const inClaim = matching("SELECT a.id FROM atoms_fts JOIN atoms a ON a.seq = atoms_fts.rowid WHERE atoms_fts MATCH ?");
      const inField = words.map((w) => fieldsSaying(sql, phrase(w)));
      for (const r of rows(sql, `SELECT x.id FROM atoms x WHERE ${a.sql} ORDER BY x.occurred_at, x.id`, ...a.args)) {
        const id = String(r.id);
        if (inClaim(id) || (inField.length > 0 && inField.every((f) => f.has(id)))) targets.push({ kind: "claim", id });
      }

      const forms = words.map(phrase);
      const saysAll = (...texts: (SqlStorageValue | undefined)[]) => forms.every((f) => texts.some((t) => says(t, f)));
      const l = cond({ at: "created_at" });
      for (const r of rows(sql, `SELECT x.id, x.content, x.outcome FROM loops x WHERE ${l.sql} ORDER BY x.created_at, x.id`, ...l.args)) if (saysAll(r.content, r.outcome)) targets.push({ kind: "loop", id: String(r.id) });

      // Summaries and standing orders are about many things at once. They go when a whole
      // project goes; otherwise the ones that hold the words are named, for the person to edit.
      const whole = s.scope !== undefined && !words.length && [s.agent, s.provider, s.connection, s.from, s.to].every((x) => x === undefined);
      if (whole || words.length) {
        const add = (target: Target) => (whole ? targets.push(target) : kept.push({ target, why: "edit_by_hand" }));
        const scope = s.scope ?? null;
        for (const b of rows(sql, "SELECT scope, label, value, description FROM blocks WHERE ?1 IS NULL OR scope = ?1 ORDER BY scope, label", scope)) {
          const earlier = whole ? [] : rows(sql, "SELECT value FROM block_versions WHERE scope = ? AND label = ?", b.scope!, b.label!).map((v) => v.value);
          if (saysAll(b.value, b.description, ...earlier)) add({ kind: "summary", id: `${b.scope}\n${b.label}` });
        }
        for (const o of rows(sql, "SELECT id, says, rule FROM orders WHERE ?1 IS NULL OR scope = ?1 ORDER BY created_at, id", scope)) if (saysAll(o.says, o.rule)) add({ kind: "order", id: String(o.id) });
      }
    }
  }
  const have = new Set(targets.map((t) => t.id));
  for (const id of s.ids ?? []) {
    if (have.has(id)) continue;
    const kind = kindOf(sql, id);
    if (kind) targets.push({ kind, id });
  }
  const chosen = new Set(s.ids ?? []);
  return { targets, kept: kept.filter((k) => !chosen.has(k.target.id)) };
}

/** Atoms with a field that holds these words. */
function fieldsSaying(sql: SqlStorage, words: string): Set<string> {
  const names = rows(sql, "SELECT id, text FROM vocab").filter((v) => says(v.text, words)).map((v) => Number(v.id));
  const out = new Set(rows(sql, "SELECT DISTINCT atom_id FROM atom_values WHERE vocab_id IN (SELECT value FROM json_each(?))", JSON.stringify(names)).map((r) => String(r.atom_id)));
  for (const r of rows(sql, "SELECT atom_id, text FROM atom_values WHERE text IS NOT NULL")) if (says(r.text, words)) out.add(String(r.atom_id));
  return out;
}

function kindOf(sql: SqlStorage, id: string): TargetKind | null {
  const r = rows(
    sql,
    `SELECT 'conversation' AS kind FROM episodes WHERE id = ?1 UNION ALL SELECT 'note' FROM items WHERE id = ?1 AND kind = 'note'
     UNION ALL SELECT 'claim' FROM atoms WHERE id = ?1 UNION ALL SELECT 'loop' FROM loops WHERE id = ?1`,
    id,
  )[0];
  return r ? (String(r.kind) as TargetKind) : null;
}

/** As many targets as one run takes, always at least one. */
export function batch(sql: SqlStorage, targets: Target[], limit = RUN_TARGETS): Target[] {
  let size = 0;
  let n = 0;
  for (const t of targets.slice(0, limit)) {
    size += t.kind === "conversation" ? 1 + Number(rows(sql, "SELECT COUNT(*) AS n FROM items WHERE episode_id = ?", t.id)[0]!.n) : 1;
    if (n > 0 && size > RUN_ROWS) break;
    n++;
  }
  return targets.slice(0, n);
}

/** Notes and conversations with a longer form of the word, such as "Webers" for "Weber". */
export function longerWords(sql: SqlStorage, text: string): string[] {
  return rows(sql, "SELECT CASE WHEN i.kind = 'chunk' THEN i.episode_id ELSE i.id END AS id FROM items_fts JOIN items i ON i.rowid = items_fts.rowid WHERE items_fts MATCH ? LIMIT 200", `${quoted(text)}*`).map((r) => String(r.id));
}

/** How a dry run shows one thing, or null when it is not there. */
export function describe(sql: SqlStorage, target: Target, why: Why): Listed | null {
  const { kind, id } = target;
  const [scope, label] = id.split("\n");
  const r = {
    conversation: () => rows(sql, "SELECT scope, t_event AS at, preview AS text, (SELECT COUNT(*) FROM items WHERE episode_id = ?1) AS excerpts FROM episodes WHERE id = ?1", id),
    note: () => rows(sql, "SELECT scope, t_event AS at, content AS text FROM items WHERE id = ? AND kind = 'note'", id),
    claim: () => rows(sql, "SELECT scope, occurred_at AS at, claim AS text FROM atoms WHERE id = ?", id),
    loop: () => rows(sql, "SELECT scope, created_at AS at, content AS text FROM loops WHERE id = ?", id),
    summary: () => rows(sql, "SELECT scope, updated_at AS at, value AS text FROM blocks WHERE scope = ? AND label = ?", scope!, label ?? ""),
    order: () => rows(sql, "SELECT scope, created_at AS at, says AS text FROM orders WHERE id = ?", id),
  }[kind]()[0];
  if (!r) return null;
  const text = String(r.text);
  return {
    kind, id, scope: String(r.scope), at: r.at === null ? null : new Date(Number(r.at)).toISOString(), why,
    text: text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text,
    ...(r.excerpts === undefined ? {} : { excerpts: Number(r.excerpts) }),
  };
}

/** How a loop, a summary or an order reads, as a hash. The other kinds have their entry in the write chain. */
export function stateOf(sql: SqlStorage, { kind, id }: Target): string {
  const [scope, label] = id.split("\n");
  const r =
    kind === "loop" ? rows(sql, "SELECT scope, content, outcome, closed_at FROM loops WHERE id = ?", id)[0]
    // With its time: a summary written again under the same label is another one, also with the same words.
    : kind === "summary" ? rows(sql, "SELECT value, description, version, updated_at FROM blocks WHERE scope = ? AND label = ?", scope!, label ?? "")[0]
    : kind === "order" ? rows(sql, "SELECT scope, says, rule, updated_at FROM orders WHERE id = ?", id)[0]
    : undefined;
  return r ? sha256(JSON.stringify(Object.values(r))) : "";
}

/** Names one outcome: what was asked for, what goes as it reads, and what stays. */
export function outcomeHash(targets: Target[], equal: ForgetEqual, goes: string[], stays: string[]): string {
  return sha256(JSON.stringify(["rhizome.deletion.v1", equal, targets.map((t) => `${t.kind}:${t.id}`).sort(), [...goes].sort(), [...stays].sort()]));
}
