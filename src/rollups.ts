// SPDX-License-Identifier: MIT
//
// Rollups are the lists dreaming writes from several notes ("Bikes owned: ..."). A list quotes its
// notes, so when one of them is replaced (the bike was sold) the list says something that is no
// longer true, and no later list could leave the old entry out: a new one must keep every entry of
// the one it replaces. Such a list is taken out of use, without a model, and dreaming reads its notes
// again and writes a new one. Nothing is deleted: the list keeps the time in which it was true, and it
// comes back when the replacement is undone. A merged note is no reason, its text says the same.

/** What became of a note a rollup lists. */
interface Fate {
  /** The note that stands for it now, itself when nothing happened to it. */
  current: string;
  /** Set when it was replaced: the end of its validity (null when it was wrong, not outdated) and when that last happened. */
  replaced?: { ended: number | null; at: number };
}

function fates(sql: SqlStorage, ids: string[]): Map<string, Fate> {
  const out = new Map<string, Fate>();
  for (const r of sql
    .exec(
      `WITH RECURSIVE step (start, id, n) AS (
         SELECT value, value, 0 FROM json_each(?)
         UNION ALL
         SELECT s.start, i.superseded_by, s.n + 1 FROM step s JOIN items i ON i.id = s.id
         WHERE i.status = 'superseded' AND i.superseded_by IS NOT NULL AND s.n < 8
       )
       SELECT s.start, i.id, i.valid_to, COALESCE(i.expired_at, i.updated_at) AS at,
              i.status = 'superseded' AND i.superseded_by IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.dst = i.superseded_by AND l.kind = 'merged_into') AS replaced
       FROM step s JOIN items i ON i.id = s.id ORDER BY s.start, s.n`,
      JSON.stringify([...new Set(ids)]),
    )
    .toArray()) {
    const start = String(r.start);
    const f: Fate = out.get(start) ?? { current: start };
    f.current = String(r.id);
    if (Number(r.replaced)) {
      // The first replacement ends what the list says, the last one says how fresh the news is.
      f.replaced = { ended: f.replaced ? f.replaced.ended : r.valid_to == null ? null : Number(r.valid_to), at: Math.max(f.replaced?.at ?? 0, Number(r.at)) };
    }
    out.set(start, f);
  }
  return out;
}

export interface RollupChanges {
  /** Lists to take out of use: when they stopped being true (null: they never were), the replaced notes, and the notes to read again. */
  retire: { id: string; ended: number | null; replaced: string[]; again: string[] }[];
  /** Lists that were taken out of use and are right again, with the shorter ones written since that they stand in for. */
  restore: { id: string; instead: string[] }[];
}

/** Compares every rollup that is in use, or was taken out of use, with the notes it lists. Changes nothing. */
export function rollupChanges(sql: SqlStorage): RollupChanges {
  const lists = new Map<string, { active: boolean; updated: number; members: string[] }>();
  for (const r of sql
    .exec(
      `SELECT i.id, i.status, i.updated_at, l.dst FROM items i INDEXED BY items_rollups JOIN links l ON l.src = i.id AND l.kind = 'rolls_up'
       WHERE i.kind = 'note' AND i.origin = 'reflection' AND (i.status = 'active' OR (i.status = 'superseded' AND i.superseded_by IS NULL))
       ORDER BY i.id DESC`,
    )
    .toArray()) {
    const id = String(r.id);
    const list = lists.get(id) ?? { active: r.status === "active", updated: Number(r.updated_at ?? 0), members: [] };
    list.members.push(String(r.dst));
    lists.set(id, list);
  }
  const fate = fates(sql, [...lists.values()].flatMap((l) => l.members));
  const current = (members: string[]) => [...new Set(members.map((m) => fate.get(m)?.current ?? m))];
  const out: RollupChanges = { retire: [], restore: [] };
  const inUse = new Map<string, Set<string>>();
  for (const [id, l] of lists) {
    if (!l.active) continue;
    // A list the person confirmed after the replacement stands, by their word.
    const gone = l.members.filter((m) => (fate.get(m)?.replaced?.at ?? -1) >= l.updated);
    if (!gone.length) {
      inUse.set(id, new Set(current(l.members)));
      continue;
    }
    const ends = gone.map((m) => fate.get(m)!.replaced!.ended);
    out.retire.push({ id, ended: ends.includes(null) ? null : Math.min(...(ends as number[])), replaced: gone, again: current(l.members) });
  }
  // The newest first. Two lists with two notes in common are the same list: the one that names more stays.
  for (const [id, l] of lists) {
    if (l.active || l.members.some((m) => fate.get(m)?.replaced)) continue;
    const members = new Set(current(l.members));
    const same = [...inUse].filter(([, s]) => [...members].filter((m) => s.has(m)).length >= 2);
    if (same.some(([, s]) => s.size >= members.size || [...s].some((m) => !members.has(m)))) continue;
    for (const [other] of same) inUse.delete(other);
    inUse.set(id, members);
    out.restore.push({ id, instead: same.map(([other]) => other) });
  }
  return out;
}
