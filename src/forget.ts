// SPDX-License-Identifier: MIT
//
// What a forget has to look at besides the row it was asked for. Reads only.
//
// When Dreaming merges a note into another one, the sources of the merged note move to the note that
// stays, and the merged wording is kept so the merge can be undone. So the links alone no longer say
// which conversation a wording came from. The dream journal does: a merge row lists what it moved.

type Row = Record<string, SqlStorageValue>;

/**
 * How far a forget goes for the same words from another source: they stay and the answer names them, or
 * they go too. FORGET_EQUAL sets it for the instance, `equal` for one request.
 */
export type ForgetEqual = "keep" | "delete";

export const isForgetEqual = (v: unknown): v is ForgetEqual => v === "keep" || v === "delete";

/** What is not spelled right keeps: a typing mistake in a setting must not delete more. */
export const forgetEqual = (setting: string | undefined): ForgetEqual => (setting?.trim().toLowerCase() === "delete" ? "delete" : "keep");

export type MergeRow = Row;

/** One note among those merged with it, directly or over others. */
interface Merged {
  id: string;
  parent: Merged | null;
  /** The journal row of the merge into `parent`. Null at the top, and for a merge nobody journalled: those join equal wording. */
  row: MergeRow | null;
  children: Merged[];
  origin: string;
  scope: string;
  content: string;
  /** The conversations its own wording came from, as far as they are still stored. */
  own: Set<string>;
}

/** Dreaming's merge of `child`, to be taken apart because only one of the two notes goes. */
export interface Split {
  row: MergeRow;
  child: string;
  /** The current note at the top, which holds what the merges moved. */
  top: string;
  /** The merged note is the one that stays. */
  stays: boolean;
  /** Then the notes above it, when all of them go: what they had replaced stays replaced by this one. */
  gone: string[];
}

const rows = (sql: SqlStorage, query: string, ...args: SqlStorageValue[]) => sql.exec(query, ...args).toArray() as Row[];

const MERGED = "l.kind = 'merged_into' AND i.status = 'superseded' AND i.superseded_by = l.dst";

/** The note a merged one lives on in, over any number of merges. */
export function topOf(sql: SqlStorage, id: string): string {
  const seen = new Set([id]);
  for (let at = id; ; ) {
    const up = rows(sql, `SELECT l.dst FROM links l JOIN items i ON i.id = l.src WHERE l.src = ? AND ${MERGED}`, at)[0];
    if (!up || seen.has(String(up.dst))) return at;
    seen.add((at = String(up.dst)));
  }
}

function movedBy(row: MergeRow): string[] | null {
  const { links } = JSON.parse(String(row.detail)) as { links?: [string, string][] };
  return links ? links.filter(([, kind]) => kind === "derived_from").map(([dst]) => dst) : null;
}

/** The note `top` with everything merged into it, children before their parent. */
function mergedInto(sql: SqlStorage, top: string): Merged[] {
  const out: Merged[] = [];
  const seen = new Set<string>();
  /** Adds the note and answers which conversations reached its parent through it by a journalled merge. */
  const walk = (id: string, parent: Merged | null, row: MergeRow | null): { node: Merged; through: Set<string> } | null => {
    if (seen.has(id)) return null;
    seen.add(id);
    const item = rows(sql, "SELECT origin, scope, content FROM items WHERE id = ? AND kind = 'note'", id)[0];
    if (!item) return null;
    const node: Merged = { id, parent, row, children: [], origin: String(item.origin), scope: String(item.scope), content: String(item.content), own: new Set() };
    const through = new Set<string>();
    for (const c of rows(sql, `SELECT i.id FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND ${MERGED}`, id)) {
      const merge = rows(sql, "SELECT * FROM dream_changes WHERE note = ? AND other = ? AND action = 'merge' AND state = 'done' AND undone_at IS NULL ORDER BY seq DESC LIMIT 1", String(c.id), id)[0];
      const moved = merge ? movedBy(merge) : null;
      const child = walk(String(c.id), node, moved ? merge! : null);
      if (!child) continue;
      node.children.push(child.node);
      for (const e of moved ?? child.through) through.add(e);
    }
    const all = rows(
      sql,
      "SELECT id FROM episodes WHERE id IN (SELECT dst FROM links WHERE src = ? AND kind = 'derived_from' UNION SELECT value FROM json_each(?))",
      id, JSON.stringify(row ? movedBy(row) : []),
    );
    for (const e of all) if (!through.has(String(e.id))) node.own.add(String(e.id));
    out.push(node);
    return { node, through };
  };
  walk(top, null, null);
  return out;
}

/** Whether a note of the person or an agent was joined to it for its equal wording: then they say it too. */
const saidDirectly = (n: Merged): boolean => n.children.some((c) => c.row === null && (c.origin !== "extracted" || saidDirectly(c)));

/** Whether the journal, or being current, tells where its wording came from. */
const known = (n: Merged): boolean => n.origin === "extracted" && (n.parent === null || n.row !== null) && !saidDirectly(n);

/** What a current note says its present words from: its own conversations, and whether the person or an agent wrote them too. */
export interface WordedFrom {
  from: string[];
  direct: boolean;
}

export function wordedFrom(sql: SqlStorage, note: string): WordedFrom {
  const n = mergedInto(sql, note).at(-1);
  return n ? { from: [...n.own], direct: n.origin !== "extracted" || saidDirectly(n) } : { from: [], direct: false };
}

/** An earlier wording of a note, kept as a row of its own, and when Dreaming replaced it. */
export interface Wording {
  id: string;
  note: string;
  until: number;
}

/**
 * The earlier wordings of a note that stays, which came from this conversation alone. The note then has
 * other sources only because they said its newer wording. What a rewrite was made from is in its journal
 * row; for one from before that was written down, it is what the note has from conversations as old as it.
 */
function earlierOnlyIn(sql: SqlStorage, n: Merged, episode: string): Wording[] {
  if (n.origin !== "extracted") return [];
  let holder = n;
  while (holder.parent && !holder.row) holder = holder.parent;
  const own = JSON.stringify([...n.own, ...holder.own]);
  return rows(sql, "SELECT at, other, detail FROM dream_changes WHERE note = ? AND action = 'rewrite' AND state = 'done' AND undone_at IS NULL", n.id)
    .filter((c) => {
      const was = JSON.parse(String(c.detail)) as Partial<WordedFrom>;
      if (was.from ? was.direct : saidDirectly(n)) return false;
      const from = was.from
        ? rows(sql, "SELECT id FROM episodes WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(was.from))
        : rows(sql, "SELECT id FROM episodes WHERE id IN (SELECT value FROM json_each(?)) AND created_at <= ?", own, c.at!);
      return from.length === 1 && from[0]!.id === episode;
    })
    .map((c) => ({ id: String(c.other), note: n.id, until: Number(c.at) }));
}

/** What goes with a forget: notes, earlier wordings of notes that stay, and merges to take apart first. */
export interface Worded {
  notes: string[];
  wordings: Wording[];
  splits: Split[];
}

/**
 * The extracted notes whose wording came from this conversation alone, also when Dreaming merged them
 * into another note or another one into them, earlier wordings of notes that stay, and the merges to take apart so that the rest stays.
 */
export function wordedOnlyIn(sql: SqlStorage, episode: string, mayWrite: (scope: string) => boolean): Worded {
  const tops = new Set(rows(sql, "SELECT l.src FROM links l JOIN items n ON n.id = l.src AND +n.kind = 'note' WHERE l.dst = ? AND l.kind = 'derived_from'", episode).map((r) => topOf(sql, String(r.src))));
  const notes: string[] = [];
  const wordings: Wording[] = [];
  const splits: Split[] = [];
  for (const top of tops) {
    const tree = mergedInto(sql, top);
    const goes = new Set(tree.filter((n) => known(n) && n.own.size === 1 && n.own.has(episode) && mayWrite(n.scope)));
    // From the top down, so that a note takes what was merged into it along.
    for (const n of tree.toReversed()) if (goes.has(n)) notes.push(n.id);
    for (const n of tree) if (!goes.has(n) && mayWrite(n.scope)) wordings.push(...earlierOnlyIn(sql, n, episode));
    splits.push(...splitsOf(tree, goes, top));
  }
  return { notes, wordings, splits };
}

/** The merges to take apart when these notes of a tree go and the others stay. */
function splitsOf(tree: Merged[], goes: Set<Merged>, top: string): Split[] {
  const splits: Split[] = [];
  for (const n of tree) {
    if (!n.row || goes.has(n) === goes.has(n.parent!)) continue;
    const above: Merged[] = [];
    for (let p = n.parent; p; p = p.parent) above.push(p);
    const stays = !goes.has(n);
    splits.push({ row: n.row, child: n.id, top, stays, gone: stays && above.every((p) => goes.has(p)) ? above.map((p) => p.id) : [] });
  }
  return splits;
}

/** Exactly these notes, whatever they were taken from: what they were merged with in other words stays. */
export function wordedAs(sql: SqlStorage, ids: string[]): Worded {
  const wanted = new Set(ids);
  const out: Worded = { notes: [], wordings: [], splits: [] };
  for (const top of new Set(ids.map((id) => topOf(sql, id)))) {
    const tree = mergedInto(sql, top);
    const goes = new Set(tree.filter((n) => wanted.has(n.id)));
    for (const n of tree.toReversed()) if (goes.has(n)) out.notes.push(n.id);
    out.splits.push(...splitsOf(tree, goes, top));
  }
  // An earlier wording is a row of its own. What quoted it goes with it, and the note stays for its newer words.
  for (const c of rows(sql, "SELECT note, other, at FROM dream_changes WHERE action = 'rewrite' AND state = 'done' AND undone_at IS NULL AND other IN (SELECT value FROM json_each(?))", JSON.stringify(ids))) {
    if (!wanted.has(String(c.note))) out.wordings.push({ id: String(c.other), note: String(c.note), until: Number(c.at) });
  }
  const reworded = new Set(out.wordings.map((w) => w.id));
  out.notes = out.notes.filter((id) => !reworded.has(id));
  return out;
}

/** Merged notes that have no conversation of their own any more. Ids only, nothing is changed. */
export interface Leftovers {
  /** Merged into another note, which has conversations of its own or not. */
  merged: string[];
  /** Current, with another note merged into them. */
  current: string[];
  /** Merged notes in other words than the note they went into, from before the journal: where they came from is not known. */
  unknown: string[];
}

export function leftovers(sql: SqlStorage): Leftovers {
  const out: Leftovers = { merged: [], current: [], unknown: [] };
  const tops = new Set(rows(sql, `SELECT i.id FROM links l JOIN items i ON i.id = l.src WHERE ${MERGED} ORDER BY i.id`).map((r) => topOf(sql, String(r.id))));
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  for (const top of tops) {
    for (const n of mergedInto(sql, top)) {
      if (known(n) && n.own.size === 0) (n.parent ? out.merged : out.current).push(n.id);
      else if (n.parent && !n.row && n.origin === "extracted" && norm(n.content) !== norm(n.parent.content)) out.unknown.push(n.id);
    }
  }
  return out;
}
