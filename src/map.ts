// SPDX-License-Identifier: MIT
//
// The map of a memory, kept on the server so the explorer never needs every note.
//
// Every note has an address: scope -> topic -> building. A topic is a thing many notes of the scope
// mention (an entity), or "other"; a building is the notes of one kind on a topic. The cells live in
// `map_cells`; counts per cell, state, source and month live in `map_counts`. SQLite triggers keep the
// counts on every write (schema.ts, migration 18), whichever code path writes, so a note write costs
// one counter row more. Reflection places notes on topics (`rebuildMap`).
//
// Places do not move: a cell gets its id and its site once, when it first holds a note, and keeps
// both, also while it is empty. The hierarchy is a parent chain with a level, so deeper levels (floors,
// sub-topics) can be added without changing the answer's shape.

import { type Floor, type FloorPart, raised } from "./floors";
import { disputedAt, isLive, knownSince, mapCellsAsOf, type MapTime } from "./as-of";

/** A thing becomes a topic of a scope from this many notes that mention it. */
export const MIN_TOPIC = 4;
/** At most this many topics per scope; the rest of its notes stand on "other". */
export const MAX_TOPICS = 24;
/** The topic key of notes on no topic. */
export const OTHER = "~";
/** Largest page of notes of one cell. */
export const MAX_PAGE = 500;

const LEVELS = ["scope", "topic", "building"] as const;
export type Level = (typeof LEVELS)[number];

export const scopeCell = (scope: string) => `s/${scope}`;
export const topicCell = (scope: string, topic: string) => `t/${scope}/${topic}`;
export const buildingCell = (scope: string, topic: string, kind: string) => `b/${scope}/${topic}/${kind}`;

/** Sunflower position of the n-th child: siblings created later sit further out, earlier ones never move. */
export function siteOf(ord: number): [number, number] {
  const r = Math.sqrt(ord + 0.5);
  const a = ord * 2.399963229728653; // golden angle
  return [round(r * Math.cos(a)), round(r * Math.sin(a))];
}
const round = (x: number) => Math.round(x * 1e4) / 1e4;

/** Month number (months since January 1970, UTC) of a time in milliseconds; the same as the triggers' SQL. */
export const monthOf = (t: number) => {
  const d = new Date(t);
  return (d.getUTCFullYear() - 1970) * 12 + d.getUTCMonth();
};

export interface MapCell {
  id: string;
  parent: string | null;
  level: Level;
  scope: string;
  /** Topic key (entity id or "~"); absent on a scope. */
  topic?: string;
  /** Kind of note; only on a building. */
  kind?: string;
  label: string;
  /** Position among its siblings, in order of creation. */
  ord: number;
  /** Stored place in the parent's frame. It stays, except that `placeScopes` replaces a scope's first one once. */
  site: [number, number];
  /** Only on scopes: the site is where the explorer drew it, in the units of its bed, and no longer the first one. */
  placed?: boolean;
  /** Notes that are not archived. */
  notes: number;
  states: Record<string, number>;
  sources: Record<string, number>;
  /** Only on scopes and topics: a building holds one kind. */
  kinds?: Record<string, number>;
  /** Notes by whose hand they are in (saidBy in memory-object.ts). Absent as of a past day and in a guest's view. */
  said?: { user: number; file: number; website: number; agent: number };
  /**
   * Notes by age: this month, up to half a year, up to a year, and before. Counted by
   * calendar month, so a note may stand on the other side of an edge by up to a month.
   */
  ages: { month: number; half: number; year: number; older: number };
  /** Earliest and latest event time, ISO. Kept on write; after a delete it is right to the month. */
  from: string;
  to: string;
  /** Only when asked for changes since a time: current notes that are new or reworded since then. */
  changed?: number;
  /** Only on buildings with summaries: what of it stands above the ground floor (src/floors.ts). Absent in a guest's view. */
  floors?: Partial<Record<Floor, FloorPart>>;
  /** Up to three names the newest notes of the cell mention most, set by reflection. */
  top: string[];
}

type Value = ArrayBuffer | string | number | null;
type Row = Record<string, Value>;

/** Every cell of the scopes with its place and names, and no notes counted yet. With `write` false nothing is stored. */
export function readCells(sql: SqlStorage, scopes: string[], write = true): Map<string, MapCell> {
  const scopeJson = JSON.stringify(scopes);
  const sites = new Map<string, [number, number]>();
  // Sites are stored the first time a cell is shown (the triggers that create cells cannot do trigonometry).
  for (const r of sql.exec("SELECT id, ord FROM map_cells WHERE site_x IS NULL AND scope IN (SELECT value FROM json_each(?))", scopeJson).toArray()) {
    const [x, y] = siteOf(Number(r.ord));
    if (!write) sites.set(String(r.id), [x, y]);
    else sql.exec("UPDATE map_cells SET site_x = ?, site_y = ? WHERE id = ?", x, y, r.id);
  }
  const cells = new Map<string, MapCell>();
  for (const r of sql
    .exec("SELECT id, parent, level, scope, topic, kind, label, ord, site_x, site_y, top FROM map_cells WHERE scope IN (SELECT value FROM json_each(?))", scopeJson)
    .toArray()) {
    const level = LEVELS[Number(r.level)] ?? "building";
    const site: [number, number] = [Number(r.site_x), Number(r.site_y)];
    const first = siteOf(Number(r.ord));
    const written = sites.get(String(r.id));
    cells.set(String(r.id), {
      id: String(r.id), parent: r.parent == null ? null : String(r.parent), level, scope: String(r.scope),
      ...(r.topic == null ? {} : { topic: String(r.topic) }), ...(r.kind == null ? {} : { kind: String(r.kind) }),
      label: String(r.label), ord: Number(r.ord), site: written ?? site, ...(level === "scope" && !written && (site[0] !== first[0] || site[1] !== first[1]) ? { placed: true } : {}),
      notes: 0, states: {}, sources: {}, ...(level === "building" ? {} : { kinds: {} }), ages: { month: 0, half: 0, year: 0, older: 0 },
      from: "", to: "", top: parseTop(r.top),
    });
  }
  return cells;
}

/** The rows of map_counts, counted from the notes themselves and without those in ?3. */
const COUNTS_WITHOUT = `(
         SELECT scope, topic, COALESCE(note_kind, 'note') AS kind, status AS state, trust AS source,
                (CAST(strftime('%Y', t_event / 1000, 'unixepoch') AS INTEGER) - 1970) * 12 + CAST(strftime('%m', t_event / 1000, 'unixepoch') AS INTEGER) - 1 AS month,
                1 AS n, t_event AS t_min, t_event AS t_max FROM items
         WHERE kind = 'note' AND scope IN (SELECT value FROM json_each(?1)) AND id NOT IN (SELECT value FROM json_each(?3)))`;

/**
 * The cells of the given scopes with their counts. The answer grows with the number of cells, not
 * with the number of notes. Empty cells are left out but keep their place for when they fill again.
 *
 * With `hidden` (a guest's view, src/guest.ts) the counts leave these notes out and nothing is written:
 * they are counted from the notes themselves, since the kept counters know no single note.
 */
export function mapCells(sql: SqlStorage, scopes: string[], now = Date.now(), hidden?: string[]): MapCell[] {
  if (scopes.length === 0) return [];
  const cells = readCells(sql, scopes, !hidden);
  const scopeJson = JSON.stringify(scopes);
  const thisMonth = monthOf(now);
  const t = new Map<string, [number, number]>();
  for (const r of sql
    .exec(
      // The age is summed here and not below: a memory of many years has a row for every month of every building.
      `SELECT scope, topic, kind, state, source,
              CASE WHEN month >= ?2 THEN 'month' WHEN month > ?2 - 6 THEN 'half' WHEN month > ?2 - 12 THEN 'year' ELSE 'older' END AS age,
              SUM(n) AS n, MIN(t_min) AS t_min, MAX(t_max) AS t_max FROM ${hidden ? COUNTS_WITHOUT : "map_counts"}
       WHERE scope IN (SELECT value FROM json_each(?1)) GROUP BY scope, topic, kind, state, source, age`,
      scopeJson, thisMonth, ...(hidden ? [JSON.stringify(hidden)] : []),
    )
    .toArray()) {
    const scope = String(r.scope), topic = String(r.topic), kind = String(r.kind), state = String(r.state), source = String(r.source);
    const n = Number(r.n);
    const age = String(r.age) as keyof MapCell["ages"];
    for (const id of [scopeCell(scope), topicCell(scope, topic), buildingCell(scope, topic, kind)]) {
      const c = cells.get(id);
      if (!c) continue;
      c.states[state] = (c.states[state] ?? 0) + n;
      if (state === "archived") continue;
      c.notes += n;
      c.sources[source] = (c.sources[source] ?? 0) + n;
      if (c.kinds) c.kinds[kind] = (c.kinds[kind] ?? 0) + n;
      c.ages[age] += n;
      const span = t.get(id);
      const lo = Number(r.t_min), hi = Number(r.t_max);
      t.set(id, span ? [Math.min(span[0], lo), Math.max(span[1], hi)] : [lo, hi]);
    }
  }
  if (!hidden) countSaid(sql, cells, scopeJson);
  const out: MapCell[] = [];
  for (const c of cells.values()) {
    const span = t.get(c.id);
    if (!span || c.notes === 0) continue;
    c.from = new Date(span[0]).toISOString();
    c.to = new Date(span[1]).toISOString();
    out.push(c);
  }
  return inOrder(out);
}

/** Only the person's own notes are read, from an index that holds nothing else (migration 25); the rest are the agents'. Notes kept from websites are not in that index and are looked for among all notes (4 ms for 20,000). */
function countSaid(sql: SqlStorage, cells: Map<string, MapCell>, scopeJson: string) {
  for (const c of cells.values()) c.said = { user: 0, file: 0, website: 0, agent: c.notes };
  for (const r of sql
    .exec(
      `SELECT scope, topic, COALESCE(note_kind, 'note') AS kind, origin, COUNT(*) AS n FROM items INDEXED BY items_said
       WHERE kind = 'note' AND status != 'archived' AND origin IN ('user', 'import') AND client_id GLOB 'web:*'
         AND scope IN (SELECT value FROM json_each(?1)) GROUP BY 1, 2, 3, 4
       UNION ALL
       SELECT scope, topic, COALESCE(note_kind, 'note'), 'website', COUNT(*) FROM items
       WHERE kind = 'note' AND status != 'archived' AND origin = 'website' AND client_id GLOB 'web:*'
         AND scope IN (SELECT value FROM json_each(?1)) GROUP BY 1, 2, 3`,
      scopeJson,
    )
    .toArray()) {
    const scope = String(r.scope), topic = String(r.topic);
    for (const id of [scopeCell(scope), topicCell(scope, topic), buildingCell(scope, topic, String(r.kind))]) {
      const said = cells.get(id)?.said;
      if (!said) continue;
      said[r.origin === "user" || r.origin === "website" ? r.origin : "file"] += Number(r.n);
      said.agent -= Number(r.n);
    }
  }
}

/** Parents first, then siblings in their stable order. */
export function inOrder(cells: MapCell[]): MapCell[] {
  return cells.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || a.ord - b.ord || (a.id < b.id ? -1 : 1));
}

function parseTop(raw: unknown): string[] {
  try {
    const v = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** The cell a note stands in and its parents, scope first. Undefined when the note is not on the map. */
export function locate(sql: SqlStorage, id: string): { scope: string; path: { id: string; level: Level; label: string }[] } | undefined {
  const n = sql.exec("SELECT scope, topic, COALESCE(note_kind, 'note') AS kind FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
  if (!n) return undefined;
  const scope = String(n.scope), topic = String(n.topic), kind = String(n.kind);
  const ids = [scopeCell(scope), topicCell(scope, topic), buildingCell(scope, topic, kind)];
  const labels = new Map(
    sql.exec("SELECT id, label FROM map_cells WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)).toArray().map((r) => [String(r.id), String(r.label)]),
  );
  return { scope, path: ids.map((cid, i) => ({ id: cid, level: LEVELS[i]!, label: labels.get(cid) ?? "" })) };
}

/** Where a page of notes ends: the next page starts after it. */
interface Cursor { t: number; id: string }
export const encodeCursor = (c: Cursor) => btoa(JSON.stringify([c.t, c.id])).replace(/=+$/, "");
export function decodeCursor(raw: string | undefined): Cursor | undefined {
  if (!raw) return undefined;
  try {
    const [t, id] = JSON.parse(atob(raw)) as [unknown, unknown];
    return typeof t === "number" && typeof id === "string" ? { t, id } : undefined;
  } catch {
    return undefined;
  }
}

export interface MapNote {
  id: string;
  label: string;
  kind: string;
  trust: string;
  status: string;
  importance: number;
  agent: string;
  provider: string;
  t: string;
  weight: number;
  dreamed_at: string | null;
  /** Only when asked for changes since a time: the note is new or reworded since then. */
  changed?: boolean;
}

/** SQL: the note stands on the map, today or at the time asked for (parameter `at`, see timeArg). */
export const onMap = ({ asOf }: MapTime, at: string) => (asOf ? isLive(asOf.clock, "items", at) : "status != 'archived'");
/** SQL columns `status`, as it was at that time, and `changed`: new or reworded since then. */
export const stateThen = ({ asOf, since }: MapTime, at: string) =>
  `${asOf ? `CASE WHEN ${disputedAt(asOf.clock, "items", at)} THEN 'disputed' ELSE 'active' END AS status` : "status"}, ${since === undefined ? "NULL" : knownSince("items", at)} AS changed`;
/** SQL: the conversation had been held then; on the clock of what was known, also saved. */
export const heldThen = ({ asOf }: MapTime, at: string) => (asOf ? `${asOf.clock === "known" ? "MAX(t_event, created_at)" : "t_event"} <= ${at}` : "1");
/** The value of the parameter those three share. None when the question names no time: then none of them uses it. */
export const timeArg = ({ asOf, since }: MapTime): number[] => (asOf ? [asOf.at] : since === undefined ? [] : [since]);

/**
 * One page of the notes of a topic or building, newest first (event time), archived notes left out.
 * The order is the index order, so a page reads only the rows it returns, also in a cell of 100,000.
 * As of a day it holds only the notes that stood on the map that day, and skips over the others.
 */
export function cellNotes(
  sql: SqlStorage,
  cellId: string,
  scopes: string[],
  opts: { cursor?: string; limit?: number; hidden?: string[] } & MapTime = {},
): { cell: string; notes: MapNote[]; next: string | null } | undefined {
  const cell = sql.exec("SELECT scope, topic, kind, level FROM map_cells WHERE id = ?", cellId).toArray()[0];
  if (!cell || Number(cell.level) < 1 || !scopes.includes(String(cell.scope))) return undefined;
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 200), 1), MAX_PAGE);
  const after = decodeCursor(opts.cursor);
  const byKind = cell.kind != null;
  const { asOf, since } = opts;
  const rows = sql
    .exec(
      `SELECT id, content, note_kind, trust, ${stateThen(opts, "?8")}, importance, confirmations, agent, provider, t_event, dreamed_at FROM items
       WHERE kind = 'note' AND scope = ?1 AND topic = ?2 ${byKind ? "AND COALESCE(note_kind, 'note') = ?3" : ""}
         AND ${onMap(opts, "?8")}
         AND id NOT IN (SELECT value FROM json_each(?7))
         AND (?4 IS NULL OR t_event < ?4 OR (t_event = ?4 AND id < ?5))
       ORDER BY t_event DESC, id DESC LIMIT ?6`,
      cell.scope, cell.topic, byKind ? cell.kind : null, after?.t ?? null, after?.id ?? "", limit + 1, JSON.stringify(opts.hidden ?? []), ...timeArg(opts),
    )
    .toArray();
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    cell: cellId,
    notes: page.map((n: Row) => ({
      id: String(n.id), label: String(n.content).slice(0, 220), kind: String(n.note_kind ?? "note"), trust: String(n.trust), status: String(n.status),
      importance: Number(n.importance), agent: String(n.agent), provider: String(n.provider), t: new Date(Number(n.t_event)).toISOString(),
      weight: Number(n.confirmations), dreamed_at: n.dreamed_at == null || (asOf && Number(n.dreamed_at) > asOf.at) ? null : new Date(Number(n.dreamed_at)).toISOString(),
      ...(since === undefined ? {} : { changed: Number(n.changed) === 1 }),
    })),
    next: rows.length > limit && last ? encodeCursor({ t: Number(last.t_event), id: String(last.id) }) : null,
  };
}

/** Most notes one opened scope draws, and most ids `nodeRows` answers. */
export const MAX_DISTRICT = 2000;
export const MAX_NODES = 100;
/** Disputed notes an opened scope draws before the others: they are what needs a look. */
const DISPUTED_FIRST = 100;
/** Summaries and key statements an opened scope draws besides: the floors above the ground (src/floors.ts). */
const RAISED_FIRST = 200;
export const noteColumns = (time: MapTime, at: string) =>
  `id, scope, topic, content, note_kind, trust, ${stateThen(time, at)}, importance, confirmations, agent, provider, t_event, dreamed_at, origin, client_id`;
/** The largest kept topic a conversation mentions, or null: it stands on the scope itself. */
const EPISODE_COLUMNS = `id, scope, agent, provider, t_event, preview, chars,
  (SELECT k.topic FROM mentions m JOIN map_topics k ON k.scope = episodes.scope AND k.topic = m.entity_id
   WHERE m.ref = episodes.id ORDER BY k.n DESC, k.topic LIMIT 1) AS topic`;

/**
 * The notes an opened scope draws: disputed ones and summaries first, then the newest of every topic, each topic with its
 * share of the scope, so the district keeps the proportions it has on the overview. A topic is read in index
 * order, so this costs about the rows it returns, whatever the scope holds; for a past day it skips over the
 * notes that came later. Conversations: the newest third as many.
 */
export function districtRows(sql: SqlStorage, scope: string, wanted = 1200, time: MapTime = {}): { notes: Row[]; episodes: Row[]; truncated: boolean } {
  const limit = Math.min(Math.max(Math.floor(wanted), 50), MAX_DISTRICT);
  const { asOf } = time;
  const topics: { topic: string; n: number }[] = asOf
    ? mapCellsAsOf(sql, [scope], asOf).flatMap((c) => (c.level === "topic" ? [{ topic: c.topic!, n: c.notes }] : []))
    : sql.exec("SELECT topic, SUM(n) AS n FROM map_counts WHERE scope = ? AND state != 'archived' GROUP BY topic ORDER BY topic", scope).toArray().map((r) => ({ topic: String(r.topic), n: Number(r.n) }));
  const total = topics.reduce((s, r) => s + r.n, 0);
  const notes = new Map<string, Row>();
  const take = (rows: Row[]) => {
    for (const r of rows) notes.set(String(r.id), r);
  };
  if (total > limit) {
    // On a past day: the notes that contradicted another one then, found by their links.
    const from = asOf
      ? `(SELECT src AS side FROM links INDEXED BY links_contradicts WHERE kind = 'contradicts' UNION SELECT dst FROM links INDEXED BY links_contradicts WHERE kind = 'contradicts')
         CROSS JOIN items ON items.id = side WHERE kind = 'note' AND ${onMap(time, "?3")} AND ${disputedAt(asOf.clock, "items", "?3")}`
      : "items WHERE status = 'disputed' AND kind = 'note'";
    take(sql.exec(`SELECT ${noteColumns(time, "?3")} FROM ${from} AND scope = ?1 ORDER BY t_event DESC LIMIT ?2`, scope, DISPUTED_FIRST, ...timeArg(time)).toArray());
  }
  if (total > limit) take(sql.exec(`SELECT ${noteColumns(time, "?2")} FROM items WHERE id IN (SELECT value FROM json_each(?1))`, JSON.stringify(raised(sql, scope, Math.min(RAISED_FIRST, limit), time)), ...timeArg(time)).toArray());
  for (const r of topics) {
    const share = total <= limit ? r.n : Math.max(1, Math.floor((limit * r.n) / total));
    take(
      sql
        .exec(`SELECT ${noteColumns(time, "?4")} FROM items WHERE kind = 'note' AND scope = ?1 AND topic = ?2 AND ${onMap(time, "?4")} ORDER BY t_event DESC, id DESC LIMIT ?3`, scope, r.topic, share, ...timeArg(time))
        .toArray(),
    );
  }
  const episodes = sql
    .exec(`SELECT ${EPISODE_COLUMNS} FROM episodes WHERE scope = ?1 AND ${heldThen(time, "?3")} ORDER BY t_event DESC LIMIT ?2`, scope, Math.round(limit / 3), ...(asOf ? [asOf.at] : []))
    .toArray();
  return { notes: [...notes.values()], episodes, truncated: total > notes.size };
}

/**
 * Notes and conversations by id, those in the given scopes only, and those on the map: no archived notes,
 * for a past day only what stood on it then.
 * The `+` keeps SQLite on the id: by the index on kind or scope it would read every note of the memory.
 */
export function nodeRows(sql: SqlStorage, scopes: string[], ids: string[], time: MapTime = {}): { notes: Row[]; episodes: Row[] } {
  const wanted = JSON.stringify(ids.slice(0, MAX_NODES));
  const inside = JSON.stringify(scopes);
  return {
    notes: sql
      .exec(`SELECT ${noteColumns(time, "?3")} FROM items WHERE +kind = 'note' AND ${onMap(time, "?3")} AND id IN (SELECT value FROM json_each(?1)) AND +scope IN (SELECT value FROM json_each(?2))`, wanted, inside, ...timeArg(time))
      .toArray(),
    episodes: sql
      .exec(`SELECT ${EPISODE_COLUMNS} FROM episodes WHERE id IN (SELECT value FROM json_each(?1)) AND ${heldThen(time, "?3")} AND +scope IN (SELECT value FROM json_each(?2))`, wanted, inside, ...(time.asOf ? [time.asOf.at] : []))
      .toArray(),
  };
}

/** Further out than any bed the explorer draws: such a place is not one it sent. */
const MAX_SITE = 1000;

/**
 * Keeps where the explorer drew each scope, so the next visit starts from the map someone learnt, on any
 * device. The first place wins and stays: later drawings start from it and must not let it drift.
 */
export function placeScopes(sql: SqlStorage, scopes: string[], sites: Record<string, unknown>): number {
  let placed = 0;
  for (const scope of scopes) {
    const at = Object.hasOwn(sites, scope) ? sites[scope] : undefined;
    if (!Array.isArray(at) || at.length !== 2 || !at.every((v) => typeof v === "number" && Math.abs(v) <= MAX_SITE)) continue;
    const cell = sql.exec("SELECT ord, site_x, site_y FROM map_cells WHERE id = ?", scopeCell(scope)).toArray()[0];
    if (!cell) continue;
    const [x, y] = siteOf(Number(cell.ord));
    if (cell.site_x != null && (Number(cell.site_x) !== x || Number(cell.site_y) !== y)) continue;
    sql.exec("UPDATE map_cells SET site_x = ?, site_y = ? WHERE id = ?", round(at[0]), round(at[1]), scopeCell(scope));
    placed++;
  }
  return placed;
}

/** Cells whose names reflection refreshes per run, those refreshed longest ago first. */
export const TOP_PER_RUN = 200;
/** Names are counted over this many of a cell's newest notes. */
const TOP_SAMPLE = 500;

/**
 * SQL: the note `t` is an earlier wording or a merged duplicate of the note that replaced it. The
 * mentions are with that note, so `t` stands where it stands, and past days keep it in its district.
 */
export const FOLLOWS = (t: string) => `(${t}.status = 'superseded' AND EXISTS (SELECT 1 FROM items n WHERE n.id = ${t}.superseded_by AND n.scope = ${t}.scope
  AND (EXISTS (SELECT 1 FROM links l WHERE l.src = n.id AND l.dst = ${t}.id AND l.kind = 'reworded_from')
    OR EXISTS (SELECT 1 FROM links l WHERE l.src = ${t}.id AND l.dst = n.id AND l.kind = 'merged_into'))))`;

/** SQL: the note `t` is a summary of dreaming, written from other notes. */
const ROLLED = (t: string) => `(${t}.origin = 'reflection' AND EXISTS (SELECT 1 FROM links l WHERE l.src = ${t}.id AND l.kind = 'rolls_up'))`;

/** Puts summaries on the topic most of their notes stand on: all of them, or one. Returns how many moved. */
export function placeSummaries(sql: SqlStorage, id?: string): number {
  sql.exec(
    `UPDATE items SET topic = placed.topic FROM (
       SELECT i.id, (SELECT n.topic FROM links l JOIN items n ON n.id = l.dst WHERE l.src = i.id AND l.kind = 'rolls_up' AND n.scope = i.scope
                     GROUP BY n.topic ORDER BY COUNT(*) DESC, n.topic = ?1, n.topic LIMIT 1) AS topic
       FROM items i ${id === undefined ? "INDEXED BY items_rollups" : ""} WHERE i.kind = 'note' AND i.origin = 'reflection' ${id === undefined ? "" : "AND i.id = ?2"} AND NOT ${FOLLOWS("i")}
     ) AS placed WHERE items.id = placed.id AND placed.topic IS NOT NULL AND items.topic != placed.topic`,
    OTHER, ...(id === undefined ? [] : [id]),
  );
  return Number(sql.exec("SELECT changes() AS n").toArray()[0]?.n ?? 0);
}

/**
 * Reflection's part: choose each scope's topics and place the notes on them.
 *
 * A topic stays while enough notes mention it, so districts do not change from one night to the
 * next; new topics join by size up to MAX_TOPICS. A note keeps its topic while it still mentions it
 * and the topic stays, else it moves to the largest topic it mentions, else to "other". Only notes
 * whose topic changes are written; the triggers move their counts. Returns how many notes moved.
 */
export function rebuildMap(sql: SqlStorage, now = Date.now()): number {
  // Candidates: things that at least MIN_TOPIC notes of a scope mention.
  const counts = sql
    .exec(
      `SELECT i.scope, m.entity_id AS topic, COUNT(*) AS n FROM mentions m JOIN items i ON i.id = m.ref
       WHERE i.kind = 'note' AND i.status != 'archived' GROUP BY i.scope, m.entity_id HAVING n >= ?`,
      MIN_TOPIC,
    )
    .toArray();
  const held = new Map(sql.exec("SELECT scope, topic, n FROM map_topics").toArray().map((r) => [`${r.scope}\n${r.topic}`, Number(r.n)]));
  const byScope = new Map<string, { topic: string; n: number; held: boolean }[]>();
  for (const r of counts) {
    const scope = String(r.scope), topic = String(r.topic);
    const list = byScope.get(scope) ?? byScope.set(scope, []).get(scope)!;
    list.push({ topic, n: Number(r.n), held: held.has(`${scope}\n${topic}`) });
  }
  const kept = new Map<string, number>();
  for (const [scope, list] of byScope) {
    // Topics the scope already has come first, then the largest; ties by id so a rerun picks the same.
    list.sort((a, b) => Number(b.held) - Number(a.held) || b.n - a.n || (a.topic < b.topic ? -1 : 1));
    for (const c of list.slice(0, MAX_TOPICS)) kept.set(`${scope}\n${c.topic}`, c.n);
  }
  // Write only what changed: a few rows a night.
  for (const key of held.keys()) {
    if (kept.has(key)) continue;
    const [scope, topic] = key.split("\n");
    sql.exec("DELETE FROM map_topics WHERE scope = ? AND topic = ?", scope, topic);
  }
  for (const [key, n] of kept) {
    if (held.get(key) === n) continue;
    const [scope, topic] = key.split("\n");
    sql.exec("INSERT INTO map_topics (scope, topic, n) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET n = excluded.n", scope, topic, n);
  }
  // Every note is looked at with two key lookups; only the ones without a kept topic they mention are placed again.
  sql.exec(
    `UPDATE items SET topic = placed.topic FROM (
       SELECT i.id, COALESCE(
         (SELECT k.topic FROM mentions m JOIN map_topics k ON k.scope = i.scope AND k.topic = m.entity_id
          WHERE m.ref = i.id ORDER BY k.n DESC, k.topic LIMIT 1), ?1) AS topic
       FROM items i
       WHERE i.kind = 'note' AND (i.topic = ?1
         OR NOT EXISTS (SELECT 1 FROM map_topics k WHERE k.scope = i.scope AND k.topic = i.topic)
         OR NOT EXISTS (SELECT 1 FROM mentions m WHERE m.ref = i.id AND m.entity_id = i.topic))
         AND NOT ${FOLLOWS("i")} AND NOT ${ROLLED("i")}
     ) AS placed
     WHERE items.id = placed.id AND items.topic != placed.topic`,
    OTHER,
  );
  let moved = Number(sql.exec("SELECT changes() AS n").toArray()[0]?.n ?? 0);
  sql.exec(
    `UPDATE items SET topic = s.topic FROM (
       SELECT i.id, n.topic FROM items i JOIN items n ON n.id = i.superseded_by WHERE i.kind = 'note' AND ${FOLLOWS("i")}
     ) AS s WHERE items.id = s.id AND items.topic != s.topic`,
  );
  moved += Number(sql.exec("SELECT changes() AS n").toArray()[0]?.n ?? 0);
  // A summary stands where its notes stand.
  moved += placeSummaries(sql);
  // A renamed thing renames its topic.
  sql.exec("UPDATE map_cells SET label = e.name FROM entities e WHERE map_cells.level = 1 AND map_cells.topic = e.id AND map_cells.label != e.name");
  // Names on topics and buildings: what their newest notes mention most, a bounded number of cells per run.
  nameCells(sql, sql.exec("SELECT id, scope, topic, kind, top FROM map_cells WHERE level >= 1 ORDER BY COALESCE(top_at, 0), id LIMIT ?", TOP_PER_RUN).toArray(), now);
  return moved;
}

/** Names the cells of these topics again from the notes that stand on them now. */
export function renameTopics(sql: SqlStorage, scope: string, topics: string[], now: number): void {
  nameCells(sql, sql.exec("SELECT id, scope, topic, kind, top FROM map_cells WHERE level >= 1 AND scope = ? AND topic IN (SELECT value FROM json_each(?))", scope, JSON.stringify(topics)).toArray(), now);
}

function nameCells(sql: SqlStorage, cells: Row[], now: number): void {
  for (const c of cells) {
    const names = sql
      .exec(
        `SELECT e.name, COUNT(*) AS n FROM (
           SELECT id FROM items WHERE kind = 'note' AND scope = ?1 AND topic = ?2 AND status != 'archived'
             AND (?3 IS NULL OR COALESCE(note_kind, 'note') = ?3)
           ORDER BY t_event DESC LIMIT ?4) i
         JOIN mentions m ON m.ref = i.id JOIN entities e ON e.id = m.entity_id
         WHERE e.id != ?2 GROUP BY e.id ORDER BY n DESC, e.name LIMIT 3`,
        c.scope, c.topic, c.kind, TOP_SAMPLE,
      )
      .toArray()
      .map((r) => String(r.name));
    const top = JSON.stringify(names);
    if (top !== c.top) sql.exec("UPDATE map_cells SET top = ?, top_at = ? WHERE id = ?", top, now, c.id);
    else sql.exec("UPDATE map_cells SET top_at = ? WHERE id = ?", now, c.id);
  }
}
