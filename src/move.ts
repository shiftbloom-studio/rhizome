// SPDX-License-Identifier: MIT
//
// Moving a note out of a project into the person's profile, so that nothing of it can be read in the
// project any more. Here is what belongs to such a move; MemoryObject.relocate carries it out.
//
//   the note         with its duplicates, earlier wordings and whole version history: moves
//   conversations    it was taken from, or that say it word for word: leave the project for the
//                    scope of the explorer (agent:web), which no other agent reads by default. The profile
//                    would be wrong for them: every agent reads it, and a conversation holds far more
//                    than the note.
//   derived texts    summaries of dreaming, the project digest and journal rows that name the note next
//                    to notes that stay: deleted, because they quote it
//   what is alike    other notes, atoms, blocks, loops and orders of the project that say the same: they were
//                    written on their own, so they stay and are listed for the person to decide

/** Fewer words than this are no quote: they turn up everywhere. */
const MIN_QUOTE_WORDS = 4;
const MAX_ALIKE = 20;

const ids = (rows: Record<string, unknown>[]) => rows.map((r) => String(r.id));

export interface MovePlan {
  /** The note and every other version of it, in the scope it leaves. */
  notes: string[];
  /** Conversations that hold it, with the scope each one came from. */
  conversations: { id: string; home: string }[];
  /** Summaries of dreaming in the same scope that list one of the notes. */
  rollups: string[];
  /** Atoms of the same scope that were made from the note or claim the same. */
  atoms: string[];
}

export interface Alike {
  id: string;
  type: "note" | "block" | "loop" | "order" | "atom";
  label: string;
}

/** The note with its duplicates, earlier wordings, and every version before and after it, inside one scope. */
export function versionsOf(sql: SqlStorage, id: string, scope: string): string[] {
  const all = new Set([id]);
  for (const at of all) {
    // Every step of a history has a link, so this reads two index ranges and not the whole table.
    const next = sql
      .exec(
        `SELECT i.id FROM links l JOIN items i ON i.id = CASE WHEN l.src = ?1 THEN l.dst ELSE l.src END JOIN items c ON c.id = ?1
         WHERE (l.src = ?1 OR l.dst = ?1) AND l.kind IN ('supersedes', 'merged_into', 'reworded_from')
           AND (i.superseded_by = c.id OR c.superseded_by = i.id) AND i.kind = 'note' AND i.scope = ?2`,
        at, scope,
      )
      .toArray();
    for (const n of ids(next)) all.add(n);
  }
  return [...all];
}

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const flat = (text: unknown) => wordsOf(String(text ?? "")).join(" ");
/** A full-text query for these words in this order. */
const inOrder = (text: string) => `"${text.replace(/["\0]/g, " ")}"`;

/** A query for a text said word for word, or null when it is too short to be recognised. */
const phrase = (text: string): string | null => (wordsOf(text).length < MIN_QUOTE_WORDS ? null : inOrder(text));

const texts = (sql: SqlStorage, notes: string[]) =>
  [...new Set(sql.exec("SELECT content FROM items WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(notes)).toArray().map((r) => String(r.content)))];

/** Summaries of dreaming in this scope that list one of the notes, without the notes themselves. */
export function rollupsOf(sql: SqlStorage, notes: string[], scope: string): string[] {
  return ids(
    sql
      .exec(
        `SELECT DISTINCT i.id FROM links l JOIN items i ON i.id = l.src
         WHERE l.kind = 'rolls_up' AND l.dst IN (SELECT value FROM json_each(?1)) AND i.scope = ?2 AND i.id NOT IN (SELECT value FROM json_each(?1))`,
        JSON.stringify(notes), scope,
      )
      .toArray(),
  );
}

/** What moves and what is deleted when this note leaves `scope`. `shelf` is where conversations go. */
export function planMove(sql: SqlStorage, id: string, scope: string, shelf: string): MovePlan {
  const notes = versionsOf(sql, id, scope);
  const list = JSON.stringify(notes);
  const wordings = texts(sql, notes);
  const conversations = new Map<string, string>();
  const found = (rows: Record<string, unknown>[]) => rows.forEach((r) => conversations.set(String(r.id), String(r.scope)));
  found(
    sql
      .exec(
        `SELECT DISTINCT e.id, e.scope FROM links l JOIN episodes e ON e.id = l.dst
         WHERE l.kind = 'derived_from' AND l.src IN (SELECT value FROM json_each(?1)) AND e.scope IN (?2, ?3)`,
        list, scope, shelf,
      )
      .toArray(),
  );
  const atoms = new Set(
    ids(
      sql
        .exec(
          `SELECT a.id FROM atoms a WHERE a.scope = ?2 AND a.id IN (
             SELECT src FROM atom_links WHERE dst IN (SELECT value FROM json_each(?1)) UNION SELECT dst FROM atom_links WHERE src IN (SELECT value FROM json_each(?1)))`,
          list, scope,
        )
        .toArray(),
    ),
  );
  for (const text of wordings) {
    const words = phrase(text);
    if (words) {
      found(
        sql
          .exec(
            `SELECT DISTINCT e.id, e.scope FROM items_fts JOIN items i ON i.rowid = items_fts.rowid JOIN episodes e ON e.id = i.episode_id
             WHERE items_fts MATCH ? AND i.kind = 'chunk' AND e.scope IN (?, ?)`,
            words, scope, shelf,
          )
          .toArray(),
      );
    }
    if (!flat(text)) continue;
    for (const a of sql.exec("SELECT a.id, a.claim FROM atoms_fts JOIN atoms a ON a.seq = atoms_fts.rowid WHERE atoms_fts MATCH ? AND a.scope = ?", inOrder(text), scope).toArray()) {
      if (flat(a.claim) === flat(text)) atoms.add(String(a.id));
    }
  }
  // An atom's history holds its earlier claims, like a note's.
  for (const a of atoms) {
    for (const n of ids(sql.exec("SELECT id FROM atoms WHERE scope = ?2 AND (superseded_by = ?1 OR id = (SELECT superseded_by FROM atoms WHERE id = ?1))", a, scope).toArray())) atoms.add(n);
  }
  // A conversation an earlier move took out goes home to where that move found it.
  const homes = new Map(liveMoves(sql).flatMap((m) => m.conversations.map((c) => [c.id, c.home] as const)));
  return {
    notes,
    conversations: [...conversations].flatMap(([cid, at]) => (at === scope ? [{ id: cid, home: scope }] : homes.has(cid) ? [{ id: cid, home: homes.get(cid)! }] : [])),
    rollups: rollupsOf(sql, notes, scope),
    atoms: [...atoms],
  };
}

export interface MoveDetail {
  from: string;
  conversations: { id: string; home: string }[];
  atoms: string[];
  /** Held notes this move settled (promotions.seq). */
  held: number[];
}

/** The moves that were not taken back, except one. */
export function liveMoves(sql: SqlStorage, except = -1): MoveDetail[] {
  return sql
    .exec("SELECT detail FROM dream_changes WHERE action = 'move' AND undone_at IS NULL AND seq != ?", except)
    .toArray()
    .map((r) => (JSON.parse(String(r.detail)) as { move: MoveDetail }).move);
}

/** What stays in the scope and says the same, near enough that the person should look at it. */
export function alikeIn(sql: SqlStorage, plan: MovePlan, scope: string, similarity: number): Alike[] {
  const list = JSON.stringify([...plan.notes, ...plan.rollups]);
  const out = new Map<string, Alike>();
  const add = (type: Alike["type"], rows: Record<string, unknown>[]) => {
    for (const r of rows) if (out.size < MAX_ALIKE && !out.has(String(r.id))) out.set(String(r.id), { id: String(r.id), type, label: String(r.label).slice(0, 160) });
  };
  add(
    "note",
    sql
      .exec(
        `SELECT DISTINCT i.id, i.content AS label FROM links l JOIN items i ON i.id = CASE WHEN l.src IN (SELECT value FROM json_each(?1)) THEN l.dst ELSE l.src END
         WHERE (l.src IN (SELECT value FROM json_each(?1)) OR l.dst IN (SELECT value FROM json_each(?1)))
           AND (l.kind = 'contradicts' OR (l.kind = 'similar' AND l.weight >= ?3))
           AND i.kind = 'note' AND i.scope = ?2 AND i.id NOT IN (SELECT value FROM json_each(?1)) LIMIT ?4`,
        list, scope, similarity, MAX_ALIKE,
      )
      .toArray(),
  );
  for (const text of texts(sql, plan.notes)) {
    const words = phrase(text);
    if (!words) continue;
    add(
      "note",
      sql
        .exec(
          `SELECT i.id, i.content AS label FROM items_fts JOIN items i ON i.rowid = items_fts.rowid
           WHERE items_fts MATCH ?1 AND i.kind = 'note' AND i.scope = ?2 AND i.id NOT IN (SELECT value FROM json_each(?3)) LIMIT ?4`,
          words, scope, list, MAX_ALIKE,
        )
        .toArray(),
    );
    // Atoms that say more than the note were made on their own; those that say just this went along.
    add(
      "atom",
      sql
        .exec(
          `SELECT a.id, a.claim AS label FROM atoms_fts JOIN atoms a ON a.seq = atoms_fts.rowid
           WHERE atoms_fts MATCH ?1 AND a.scope = ?2 AND a.id NOT IN (SELECT value FROM json_each(?3)) LIMIT ?4`,
          words, scope, JSON.stringify(plan.atoms), MAX_ALIKE,
        )
        .toArray(),
    );
    const has = (type: Alike["type"], query: string) =>
      add(type, sql.exec(query, scope).toArray().filter((r) => ` ${flat(r.text)} `.includes(` ${flat(text)} `)));
    // The digest of reflection goes with the move; blocks somebody wrote stay.
    has("block", "SELECT label AS id, label, value AS text FROM blocks WHERE scope = ? AND updated_by NOT LIKE 'system:%'");
    has("loop", "SELECT id, content AS label, content AS text FROM loops WHERE scope = ?");
    has("order", "SELECT id, says AS label, says AS text FROM orders WHERE scope = ?");
  }
  return [...out.values()];
}
