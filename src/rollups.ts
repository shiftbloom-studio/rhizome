// SPDX-License-Identifier: MIT
//
// Rollups are the lists dreaming writes from several notes ("Bikes owned: ..."). A list quotes its
// notes, so when one of them is replaced (the bike was sold) the list says something that is no
// longer true, and no later list could leave the old entry out: a new one must keep every entry of
// the one it replaces. Such a list is taken out of use, without a model, and dreaming reads its notes
// again and writes a new one. Nothing is deleted: the list keeps the time in which it was true, and it
// comes back when the replacement is undone. A merged note is no reason, its text says the same.
import { keepsEntries } from "./dreaming";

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

/**
 * Which of these notes were replaced, for a list written from them and from the lists in `from`. What
 * a list names that the person confirmed after the replacement does not count: it stands, by their word.
 */
export function replacedNotes(sql: SqlStorage, members: string[], from: string[]): string[] {
  const fate = fates(sql, members);
  const gone = members.filter((m) => fate.get(m)?.replaced);
  if (!gone.length) return [];
  const stands = sql
    .exec(
      `SELECT l.dst, i.updated_at AS at FROM items i JOIN links l ON l.src = i.id AND l.kind = 'rolls_up'
       WHERE i.trust = 'user_confirmed' AND i.id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(from),
    )
    .toArray();
  return gone.filter((m) => !stands.some((s) => s.dst === m && Number(s.at) > fate.get(m)!.replaced!.at));
}

export interface RollupChanges {
  /** Lists to take out of use: when they stopped being true (null: they never were), the replaced notes, and the notes to read again. */
  retire: { id: string; ended: number | null; replaced: string[]; again: string[] }[];
  /**
   * Lists that were taken out of use and are right again, with the shorter ones they stand in for, and
   * their notes to read again when another list names some of them too and neither covers the other.
   */
  restore: { id: string; instead: string[]; again: string[] }[];
}

interface List {
  active: boolean;
  /** Its notes when it was written. */
  members: string[];
  /** Every note its text quotes. A replacement before `since` does not make the text outdated: the person confirmed it after that. */
  quotes: { note: string; since: number }[];
  /** When the person confirmed it, 0 when they did not. */
  confirmed: number;
}

/** The lists that are in use or were taken out of use, newest first, with what they quote. */
function readLists(sql: SqlStorage): Map<string, List> {
  const lists = new Map<string, List>();
  // A list links to notes that were current when it was written, so any replacement came later. Its
  // own time says nothing about that: a job that waited for a dreamer replaces with the time it was asked.
  for (const r of sql
    .exec(
      `SELECT i.id, i.status, l.dst, CASE WHEN i.status = 'active' AND i.trust = 'user_confirmed' THEN i.updated_at END AS confirmed
       FROM items i INDEXED BY items_rollups JOIN links l ON l.src = i.id AND l.kind = 'rolls_up'
       WHERE i.kind = 'note' AND i.origin = 'reflection' AND (i.status = 'active' OR (i.status = 'superseded' AND i.superseded_by IS NULL))
       ORDER BY i.id DESC`,
    )
    .toArray()) {
    const id = String(r.id);
    const list = lists.get(id) ?? { active: r.status === "active", members: [], quotes: [], confirmed: Number(r.confirmed ?? 0) };
    list.members.push(String(r.dst));
    list.quotes.push({ note: String(r.dst), since: list.confirmed });
    lists.set(id, list);
  }
  // A list kept every entry of the ones it took the place of, also of a note that was replaced by
  // then: it links to the newer note, and its text still quotes the older one. A merged list is
  // different, its text went. What the person confirmed in an earlier list stands in the later ones:
  // updated_at is when it was replaced, and what was replaced after the confirmation had taken it out
  // of use before that.
  const next = new Map<string, { id: string; confirmed: number }>();
  const earlier: { id: string; note: string }[] = [];
  for (const r of sql
    .exec(
      `SELECT i.id, i.superseded_by AS next, l.dst, CASE WHEN i.trust = 'user_confirmed' THEN i.updated_at END AS confirmed
       FROM items i INDEXED BY items_rollups LEFT JOIN links l ON l.src = i.id AND l.kind = 'rolls_up'
         AND EXISTS (SELECT 1 FROM items m WHERE m.id = l.dst AND m.status = 'superseded')
       WHERE i.kind = 'note' AND i.origin = 'reflection' AND i.status = 'superseded' AND i.superseded_by IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM links g WHERE g.src = i.id AND g.dst = i.superseded_by AND g.kind = 'merged_into')`,
    )
    .toArray()) {
    next.set(String(r.id), { id: String(r.next), confirmed: Number(r.confirmed ?? 0) });
    if (r.dst != null) earlier.push({ id: String(r.id), note: String(r.dst) });
  }
  for (const e of earlier) {
    let id = e.id;
    let since = 0;
    const seen = new Set<string>();
    for (let step = next.get(id); step && !seen.has(id); step = next.get(id)) {
      seen.add(id);
      since = Math.max(since, step.confirmed);
      id = step.id;
    }
    const list = lists.get(id);
    list?.quotes.push({ note: e.note, since: Math.max(since, list.confirmed) });
  }
  return lists;
}

/** Compares every rollup that is in use, or was taken out of use, with the notes it quotes. Changes nothing. */
export function rollupChanges(sql: SqlStorage): RollupChanges {
  const lists = readLists(sql);
  const fate = fates(sql, [...lists.values()].flatMap((l) => l.quotes.map((q) => q.note)));
  const current = (members: string[]) => [...new Set(members.map((m) => fate.get(m)?.current ?? m))];
  const outdated = (l: List) => [...new Set(l.quotes.filter((q) => (fate.get(q.note)?.replaced?.at ?? -1) >= q.since).map((q) => q.note))];
  const out: RollupChanges = { retire: [], restore: [] };
  const inUse = new Map<string, Set<string>>();
  for (const [id, l] of lists) {
    if (!l.active) continue;
    const gone = outdated(l);
    if (!gone.length) {
      inUse.set(id, new Set(current(l.members)));
      continue;
    }
    const ends = gone.map((m) => fate.get(m)!.replaced!.ended);
    out.retire.push({ id, ended: ends.includes(null) ? null : Math.min(...(ends as number[])), replaced: gone, again: current([...l.members, ...gone]) });
  }
  const text = (id: string) => String(sql.exec("SELECT content FROM items WHERE id = ?", id).toArray()[0]?.content ?? "");
  // One list covers another when it names all of its notes and keeps all of its entries, as when
  // dreaming writes one. Notes in common alone say nothing: a wedding can be on two lists.
  const covers = (a: string, of: Set<string>, b: string, these: Set<string>) => [...these].every((m) => of.has(m)) && keepsEntries(text(b), text(a));
  for (const [id, l] of lists) {
    if (l.active || outdated(l).length) continue;
    const members = new Set(current(l.members));
    const near = [...inUse].filter(([, s]) => [...s].some((m) => members.has(m)));
    if (near.some(([other, s]) => covers(other, s, id, members))) continue;
    const instead = near.filter(([other, s]) => covers(id, members, other, s)).map(([other]) => other);
    for (const other of instead) inUse.delete(other);
    inUse.set(id, members);
    out.restore.push({ id, instead, again: near.length > instead.length ? [...members] : [] });
  }
  return out;
}
