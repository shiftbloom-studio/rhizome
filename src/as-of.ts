// SPDX-License-Identifier: MIT
//
// The map as of any day, on two clocks:
//   known: what rhizome held on that day, in the wording it had then (created_at/known_from to expired_at)
//   true:  what held in the world on that day, by all that is known now (valid_from to valid_to)
//
// The counts come from `map_spans` (schema.ts, migration 23): per building, clock and source, how many
// notes start in which bucket of 2^31 ms (24.9 days) and end in which. A day inside a bucket is exact:
// the notes that start or end in that one bucket are looked up by index. So the cost follows the
// number of buildings and the notes of one bucket, not the size of the memory.
//
// A forgotten note is gone from past days too: its row is deleted, and the triggers take it out of the
// counts. Topics are today's: a note stands where it stands now, so places do not move with the day.
import { parseRangeBound } from "./timewindow";
import { buildingCell, inOrder, type MapCell, readCells, scopeCell, topicCell } from "./map";

export type Clock = "known" | "true";
export interface AsOf {
  /** The last moment that counts, in milliseconds. */
  at: number;
  clock: Clock;
}
/** What a map question may say about time: a day to look at, or a time to compare the present with. */
export interface MapTime {
  asOf?: AsOf;
  since?: number;
}

/** Reads the query parameters; a plain date as `asOf` means the end of that day (UTC). Returns the complaint when they are wrong. */
export function mapTime(asOf: string | undefined, clock: string | undefined, since: string | undefined): MapTime | string {
  if (clock && clock !== "known" && clock !== "true") return "clock must be known or true";
  if (asOf && since) return "use asOf or since, not both";
  try {
    const at = parseRangeBound(asOf, true);
    if (at !== undefined) return { asOf: { at: /^\d{4}-\d{2}-\d{2}$/.test(asOf!.trim()) ? at - 1 : at, clock: clock === "true" ? "true" : "known" } };
    const from = parseRangeBound(since, false);
    return from === undefined ? {} : { since: from };
  } catch {
    return "asOf and since must be ISO 8601 dates or times";
  }
}

const BUCKET = 2 ** 31;
export const bucketOf = (t: number) => Math.floor(t / BUCKET);
const NO_END = 2 ** 30;
const DAY = 86_400_000;
/** The bucket that many days before a time. */
export const daysBack = (at: number, days: number) => bucketOf(at - days * DAY);
/** A bucket is read from its other side when fewer notes than this stand there (an import puts very many into one). */
const PROBE = 5000;

/** NULL = unknown, so before every day. */
export const START = {
  known: (t: string) => `COALESCE(${t}.known_from, ${t}.created_at)`,
  true: (t: string) => `COALESCE(${t}.valid_from, CASE WHEN ${t}.valid_to IS NULL THEN ${t}.t_event END)`,
};
/**
 * Notes that start in [?1, ?2), each part with its index. The index is named because the planner, which
 * has no statistics here, otherwise walks every note over items_valid.
 */
const STARTS_IN = {
  known: ["items INDEXED BY items_known WHERE kind = 'note' AND COALESCE(known_from, created_at) >= ?1 AND COALESCE(known_from, created_at) < ?2"],
  true: [
    "items INDEXED BY items_valid WHERE kind = 'note' AND valid_from >= ?1 AND valid_from < ?2",
    "items INDEXED BY items_valid WHERE kind = 'note' AND valid_from IS NULL AND valid_to IS NULL AND t_event >= ?1 AND t_event < ?2",
  ],
};
const COUNTS = {
  known: (t: string) => `${t}.status != 'archived' AND (${t}.status != 'superseded' OR ${t}.expired_at IS NOT NULL)`,
  true: (t: string) => `${t}.status != 'archived' AND (${t}.status != 'superseded' OR ${t}.valid_to IS NOT NULL)`,
};
/** NULL = no end. */
const END = {
  known: (t: string) => `CASE WHEN ${t}.status = 'superseded' THEN ${t}.expired_at END`,
  true: (t: string) => `${t}.valid_to`,
};

/** SQL: the note `t` stood on the map at `at`. */
export function isLive(clock: Clock, t: string, at: string): string {
  const start = START[clock](t);
  return `(${COUNTS[clock](t)} AND (${start} IS NULL OR ${start} <= ${at}) AND COALESCE(${END[clock](t)} > ${at}, 1))`;
}

/** SQL: at `at` the note `t` contradicted another note that stood on the map then. */
export function disputedAt(clock: Clock, t: string, at: string): string {
  const side = (mine: string, other: string) =>
    `EXISTS (SELECT 1 FROM links l JOIN items o ON o.id = l.${other} WHERE l.${mine} = ${t}.id AND l.kind = 'contradicts'
       ${clock === "known" ? `AND l.created_at <= ${at}` : ""} AND ${isLive(clock, "o", at)})`;
  return `(${side("src", "dst")} OR ${side("dst", "src")})`;
}

/** SQL: the current note `t` is new, or has new wording, since `at`. */
export const knownSince = (t: string, at: string) => `(${isLive("known", t, "9e15")} AND ${START.known(t)} > ${at})`;

type Row = Record<string, ArrayBuffer | string | number | null>;
const PLACE = "scope, topic, COALESCE(note_kind, 'note') AS kind, trust AS source";

/**
 * Notes that start in the bucket of `at`, on one side of it, and end after bucket `endAfter`.
 * Reads the side that holds fewer notes; from the other side it subtracts them from the bucket's counts.
 */
function startedInBucket(sql: SqlStorage, scopeJson: string, clock: Clock, at: number, side: "upTo" | "after", endAfter: number): Row[] {
  const b = bucketOf(at);
  const start = START[clock]("items");
  const upTo = [b * BUCKET, at + 1], after = [at + 1, (b + 1) * BUCKET];
  const [mine, other] = side === "upTo" ? [upTo, after] : [after, upTo];
  const scan = (range: number[], sign: number) =>
    STARTS_IN[clock].flatMap((notes) => sql
      .exec(
        `SELECT ${PLACE}, ${sign} * COUNT(*) AS n, MIN(${start}) AS t_min, MAX(${start}) AS t_max FROM ${notes} AND scope IN (SELECT value FROM json_each(?3)) AND ${COUNTS[clock]("items")}
           AND COALESCE(MAX(${start}, ${END[clock]("items")}) >> 31, ${NO_END}) > ?4 GROUP BY 1, 2, 3, 4`,
        range[0]!, range[1]!, scopeJson, endAfter,
      )
      .toArray());
  const few = (range: number[]) =>
    Number(
      sql.exec(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${STARTS_IN[clock][0]} LIMIT ${PROBE})`, range[0]!, range[1]!).toArray()[0]!.n,
    ) < PROBE;
  if (few(mine) || !few(other)) return scan(mine, 1);
  const whole = sql
    .exec(
      `SELECT scope, topic, kind, source, SUM(n) AS n, MIN(t_min) AS t_min, MAX(t_max) AS t_max FROM map_spans
       WHERE clock = ? AND scope IN (SELECT value FROM json_each(?)) AND b_from = ? AND b_to > ? GROUP BY 1, 2, 3, 4`,
      clock, scopeJson, b, endAfter,
    )
    .toArray();
  return [...whole, ...scan(other, -1)];
}

/**
 * The cells of the scopes with the notes that stood on them at a time. `from` and `to` span the
 * clock's start times, `ages` count back from that time (both right to one bucket). `top` stays
 * empty: those names come from today's notes.
 */
export function mapCellsAsOf(sql: SqlStorage, scopes: string[], { at, clock }: AsOf): MapCell[] {
  if (scopes.length === 0) return [];
  const scopeJson = JSON.stringify(scopes);
  const cells = readCells(sql, scopes);
  const b = bucketOf(at);
  const month = daysBack(at, 30), half = daysBack(at, 182), year = daysBack(at, 365);
  const spans = new Map<string, [number, number]>();
  for (const c of cells.values()) c.top = [];

  const add = (r: Row, age?: keyof MapCell["ages"]) => {
    const scope = String(r.scope), topic = String(r.topic), kind = String(r.kind), source = String(r.source), n = Number(r.n);
    for (const id of [scopeCell(scope), topicCell(scope, topic), buildingCell(scope, topic, kind)]) {
      const c = cells.get(id);
      if (!c) continue;
      c.notes += n;
      c.sources[source] = (c.sources[source] ?? 0) + n;
      if (c.kinds) c.kinds[kind] = (c.kinds[kind] ?? 0) + n;
      if (age) c.ages[age] += n;
      else {
        c.ages.month += Number(r.month);
        c.ages.half += Number(r.half);
        c.ages.year += Number(r.year);
        c.ages.older += n - Number(r.month) - Number(r.half) - Number(r.year);
      }
      if (n <= 0) continue;
      const lo = Math.min(Number(r.t_min), at), hi = Math.min(Number(r.t_max), at);
      const s = spans.get(id);
      spans.set(id, s ? [Math.min(s[0], lo), Math.max(s[1], hi)] : [lo, hi]);
    }
  };
  // Started in an earlier bucket and ends in a later one, or not at all.
  for (const r of sql
    .exec(
      `SELECT scope, topic, kind, source, SUM(n) AS n, SUM(CASE WHEN b_from >= ?4 THEN n ELSE 0 END) AS month,
              SUM(CASE WHEN b_from >= ?5 AND b_from < ?4 THEN n ELSE 0 END) AS half,
              SUM(CASE WHEN b_from >= ?6 AND b_from < ?5 THEN n ELSE 0 END) AS year, MIN(t_min) AS t_min, MAX(t_max) AS t_max
       FROM map_spans WHERE clock = ?1 AND scope IN (SELECT value FROM json_each(?2)) AND b_from < ?3 AND b_to > ?3 GROUP BY 1, 2, 3, 4`,
      clock, scopeJson, b, month, half, year,
    )
    .toArray()) add(r);
  // Ends later in this bucket.
  const [end, byEnd] = clock === "known" ? ["expired_at", "items_expired"] : ["valid_to", "items_valid_to"];
  const start = START[clock]("items");
  for (const r of sql
    .exec(
      `SELECT ${PLACE}, COUNT(*) AS n, SUM(COALESCE(${start} >> 31, -${NO_END}) >= ?4) AS month,
              SUM(COALESCE(${start} >> 31, -${NO_END}) >= ?5 AND ${start} >> 31 < ?4) AS half,
              SUM(COALESCE(${start} >> 31, -${NO_END}) >= ?6 AND ${start} >> 31 < ?5) AS year,
              MIN(COALESCE(${start}, t_event)) AS t_min, MAX(COALESCE(${start}, t_event)) AS t_max
       FROM items INDEXED BY ${byEnd} WHERE kind = 'note' AND ${end} > ?1 AND ${end} < ?2 AND scope IN (SELECT value FROM json_each(?3))
         AND ${END[clock]("items")} IS NOT NULL AND ${isLive(clock, "items", "?1")} GROUP BY 1, 2, 3, 4`,
      at, (b + 1) * BUCKET, scopeJson, month, half, year,
    )
    .toArray()) add(r);
  // Started earlier in this bucket and ends in a later one.
  for (const r of startedInBucket(sql, scopeJson, clock, at, "upTo", b)) add(r, "month");

  const disputed = new Map<string, number>();
  for (const r of sql
    .exec(
      `WITH pairs AS MATERIALIZED (
         SELECT l.src, l.dst FROM links l INDEXED BY links_contradicts CROSS JOIN items a ON a.id = l.src CROSS JOIN items b ON b.id = l.dst
         WHERE l.kind = 'contradicts' ${clock === "known" ? "AND l.created_at <= ?1" : ""} AND ${isLive(clock, "a", "?1")} AND ${isLive(clock, "b", "?1")}),
       sides AS (SELECT src AS id FROM pairs UNION SELECT dst FROM pairs)
       SELECT ${PLACE}, COUNT(*) AS n FROM sides CROSS JOIN items ON items.id = sides.id
       WHERE kind = 'note' AND scope IN (SELECT value FROM json_each(?2)) GROUP BY 1, 2, 3, 4`,
      at, scopeJson,
    )
    .toArray()) {
    for (const id of [scopeCell(String(r.scope)), topicCell(String(r.scope), String(r.topic)), buildingCell(String(r.scope), String(r.topic), String(r.kind))])
      disputed.set(id, (disputed.get(id) ?? 0) + Number(r.n));
  }

  const out: MapCell[] = [];
  for (const c of cells.values()) {
    if (c.notes <= 0) continue;
    const d = disputed.get(c.id) ?? 0;
    if (c.notes > d) c.states.active = c.notes - d;
    if (d) c.states.disputed = d;
    for (const counts of [c.sources, c.kinds ?? {}]) for (const k of Object.keys(counts)) if (!counts[k]) delete counts[k];
    const s = spans.get(c.id) ?? [at, at];
    c.from = new Date(s[0]).toISOString();
    c.to = new Date(s[1]).toISOString();
    out.push(c);
  }
  return inOrder(out);
}

/** The first moment anything stood on the map of these scopes, where a dial can start. Null for an empty memory. */
export function firstDay(sql: SqlStorage, scopes: string[], clock: Clock): string | null {
  const t = sql.exec("SELECT MIN(t_min) AS t FROM map_spans WHERE clock = ? AND scope IN (SELECT value FROM json_each(?))", clock, JSON.stringify(scopes)).toArray()[0]?.t;
  return t == null ? null : new Date(Number(t)).toISOString();
}

/** Sets `changed` on today's cells: their current notes that are new, or have new wording, since a time. */
export function markChanged(sql: SqlStorage, cells: MapCell[], scopes: string[], since: number): void {
  const scopeJson = JSON.stringify(scopes);
  const changed = new Map<string, number>();
  const later = sql
    .exec(
      `SELECT scope, topic, kind, SUM(n) AS n FROM map_spans
       WHERE clock = 'known' AND scope IN (SELECT value FROM json_each(?)) AND b_from > ? AND b_to = ${NO_END} GROUP BY 1, 2, 3`,
      scopeJson, bucketOf(since),
    )
    .toArray();
  for (const r of [...later, ...startedInBucket(sql, scopeJson, "known", since, "after", NO_END - 1)]) {
    for (const id of [scopeCell(String(r.scope)), topicCell(String(r.scope), String(r.topic)), buildingCell(String(r.scope), String(r.topic), String(r.kind))])
      changed.set(id, (changed.get(id) ?? 0) + Number(r.n));
  }
  for (const c of cells) c.changed = changed.get(c.id) ?? 0;
}
