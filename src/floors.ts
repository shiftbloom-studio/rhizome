// SPDX-License-Identifier: MIT
//
// The floors of the map: how condensed a note is. The ground floor holds single notes, the floor above it the
// summaries dreaming wrote from several notes (origin 'reflection' with `rolls_up` links to them), and the top
// floor the key statement of every topic: of its current summaries the one that rests on the most notes. No model
// is asked and nothing is stored: the floors follow from the summaries as they are, today or on a past day.
//
// And the lines below ground: a thing (an entity) that notes on several topics mention, with how many of them
// mention it on each topic. Names and counts come only from notes in the scopes asked for that stand on the map
// at the time asked for, so a line says nothing its reader could not read in a note.

import { bucketOf, daysBack, isLive, START, type MapTime } from "./as-of";
import { buildingCell, FOLLOWS, type MapCell, monthOf, onMap, OTHER, stateThen, timeArg } from "./map";

export type Floor = "summary" | "statement";

/** What a building holds on one floor above the ground, counted like the building itself (these notes are in its counts too). */
export interface FloorPart {
  notes: number;
  states: Record<string, number>;
  sources: Record<string, number>;
  ages: MapCell["ages"];
  from: string;
  to: string;
  changed?: number;
}

/** From this many current summaries on, a topic has a key statement: with one there is nothing to choose. */
const MIN_SUMMARIES = 2;
/** Most key statements the map answer names, those that rest on the most notes first. The others are only counted. */
export const MAX_STATEMENTS = 600;
/** Lines below ground: the things most notes mention. */
export const MAX_LINES = 60;
/** Mentions read for the lines. A memory with more reads every second, third, ... one and scales the counts up. */
const MENTIONS = 100_000;
/** Mentions read in one go: about 40 ms. Between two parts the memory answers whoever else is waiting. */
const PART = 10_000;
/**
 * SQL: the row is one of the sample, every `step`-th on average. The row number is scrambled first: notes written by
 * the same routine name the same things in the same order, so counting off plain row numbers would hit one thing
 * always and another never.
 */
const sampled = (row: string, step: string) => `(((${row} * 2654435761) & 4294967295) >> 12) % ${step} = 0`;

interface Summary {
  id: string;
  building: string;
  topic: string;
  state: string;
  source: string;
  /** Start on the clock asked for; null when it is unknown. */
  start: number | null;
  t: number;
  /** Notes it rests on. */
  of: number;
  changed: boolean;
  floor: Floor;
}

/** Every summary of the scopes on the map, each with its floor. `topics` narrows it to some topics. */
function summaries(sql: SqlStorage, scopes: string[], time: MapTime, topics?: string[]): Summary[] {
  const start = time.asOf ? START[time.asOf.clock]("items") : "t_event";
  const rows = sql
    .exec(
      `SELECT id, scope, topic, COALESCE(note_kind, 'note') AS kind, trust, ${stateThen(time, "?3")}, ${start} AS start, t_event,
              (SELECT COUNT(*) FROM links l WHERE l.src = items.id AND l.kind = 'rolls_up') AS notes
       FROM items INDEXED BY items_rollups
       WHERE kind = 'note' AND origin = 'reflection' AND scope IN (SELECT value FROM json_each(?1))
         AND (?2 IS NULL OR topic IN (SELECT value FROM json_each(?2))) AND ${onMap(time, "?3")}`,
      JSON.stringify(scopes), topics ? JSON.stringify(topics) : null, ...timeArg(time),
    )
    .toArray();
  const out: Summary[] = [];
  const onTopic = new Map<string, Summary[]>();
  for (const r of rows) {
    if (Number(r.notes) === 0) continue;
    const scope = String(r.scope), topic = String(r.topic);
    const s: Summary = {
      id: String(r.id), building: buildingCell(scope, topic, String(r.kind)), topic, state: String(r.status), source: String(r.trust),
      start: r.start == null ? null : Number(r.start), t: Number(r.t_event), of: Number(r.notes), changed: Number(r.changed) === 1, floor: "summary",
    };
    out.push(s);
    // "Other" is no topic, so nothing sums it up.
    if (topic === OTHER || s.state !== "active") continue;
    const key = `${scope}\n${topic}`;
    (onTopic.get(key) ?? onTopic.set(key, []).get(key)!).push(s);
  }
  for (const all of onTopic.values()) {
    if (all.length < MIN_SUMMARIES) continue;
    all.reduce((a, b) => (b.of - a.of || b.t - a.t || (b.id > a.id ? 1 : -1)) > 0 ? b : a).floor = "statement";
  }
  return out;
}

/** The floor of every note above the ground, by id. */
export function floorsOf(sql: SqlStorage, scopes: string[], time: MapTime = {}, topics?: string[]): Map<string, Floor> {
  return new Map(summaries(sql, scopes, time, topics).map((s) => [s.id, s.floor]));
}

/** The notes of a scope above the ground, key statements first, then the summaries that rest on the most notes. */
export function raised(sql: SqlStorage, scope: string, limit: number, time: MapTime = {}): string[] {
  return summaries(sql, [scope], time)
    .sort((a, b) => Number(b.floor === "statement") - Number(a.floor === "statement") || b.of - a.of || (a.id < b.id ? -1 : 1))
    .slice(0, limit)
    .map((s) => s.id);
}

/** Says on every building what it holds above the ground, and returns the ids of the key statements to name. */
export function addFloors(sql: SqlStorage, cells: MapCell[], scopes: string[], time: MapTime = {}, now = Date.now()): string[] {
  const byId = new Map(cells.map((c) => [c.id, c]));
  const { asOf, since } = time;
  // The same edges as the counts of the cell itself, so what is left for the ground floor is exact.
  const [month, half, year] = asOf ? [30, 182, 365].map((d) => daysBack(asOf.at, d)) as [number, number, number] : [monthOf(now), monthOf(now) - 5, monthOf(now) - 11];
  const all = summaries(sql, scopes, time);
  const span = new Map<FloorPart, [number, number]>();
  for (const s of all) {
    const c = byId.get(s.building);
    if (!c) continue;
    const floors = (c.floors ??= {});
    const part = (floors[s.floor] ??= { notes: 0, states: {}, sources: {}, ages: { month: 0, half: 0, year: 0, older: 0 }, from: "", to: "", ...(since === undefined ? {} : { changed: 0 }) });
    part.notes++;
    part.states[s.state] = (part.states[s.state] ?? 0) + 1;
    part.sources[s.source] = (part.sources[s.source] ?? 0) + 1;
    const at = s.start === null ? Number.NEGATIVE_INFINITY : asOf ? bucketOf(s.start) : monthOf(s.start);
    part.ages[at >= month ? "month" : at >= half ? "half" : at >= year ? "year" : "older"]++;
    if (s.changed) part.changed = (part.changed ?? 0) + 1;
    const t = s.start ?? s.t;
    const [lo, hi] = span.get(part) ?? [t, t];
    span.set(part, [Math.min(lo, t), Math.max(hi, t)]);
  }
  for (const [part, [lo, hi]] of span) {
    part.from = new Date(lo).toISOString();
    part.to = new Date(hi).toISOString();
  }
  return all.filter((s) => s.floor === "statement").sort((a, b) => b.of - a.of || (a.id < b.id ? -1 : 1)).slice(0, MAX_STATEMENTS).map((s) => s.id);
}

export interface MapLine {
  /** Entity id. */
  id: string;
  label: string;
  /** Notes that mention it: exact, or about as many when the answer says so. */
  notes: number;
  /** The topics those notes stand on. At least two: one stop is no line. */
  stops: { scope: string; topic: string; notes: number }[];
}

/**
 * The lines below ground, busiest first. Only things that are a topic somewhere can be one (at least MIN_TOPIC
 * notes of a scope mention them), so the choice reads a few hundred rows; the stops read the mentions of those,
 * at most about `budget` of them. With `about` the counts are scaled up from such a sample.
 *
 * It yields between its parts, so that the caller can let other requests to the same memory through.
 */
export function* mapLines(sql: SqlStorage, scopes: string[], time: MapTime = {}, budget = MENTIONS): Generator<undefined, { lines: MapLine[]; about: boolean }> {
  const scopeJson = JSON.stringify(scopes);
  const chosen = sql
    .exec("SELECT topic, SUM(n) AS n FROM map_topics WHERE scope IN (SELECT value FROM json_each(?)) GROUP BY topic ORDER BY n DESC, topic LIMIT ?", scopeJson, MAX_LINES)
    .toArray();
  if (chosen.length === 0) return { lines: [], about: false };
  const things = JSON.stringify(chosen.map((r) => String(r.topic)));
  // One mention in `step`, told by its row number: the index alone skips the others.
  const step = Math.max(1, Math.ceil(chosen.reduce((s, r) => s + Number(r.n), 0) / budget));
  const lines = new Map<string, MapLine>();
  const add = (rows: Record<string, unknown>[]) => {
    for (const r of rows) {
      const id = String(r.entity_id), scope = String(r.scope), topic = String(r.topic), n = Number(r.n) * step;
      const line = lines.get(id) ?? lines.set(id, { id, label: String(r.name), notes: 0, stops: [] }).get(id)!;
      line.notes += n;
      const stop = line.stops.find((s) => s.scope === scope && s.topic === topic);
      if (stop) stop.notes += n;
      else line.stops.push({ scope, topic, notes: n });
    }
  };
  // The things read together: as many as make up a part.
  const parts: string[][] = [];
  let size = PART;
  for (const r of chosen) {
    if (size >= PART) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1)!.push(String(r.topic));
    size += Number(r.n) / step;
  }
  // The joins are in this order so that both queries read by id.
  for (const part of parts) {
    add(
      sql
        .exec(
          `SELECT m.entity_id, (SELECT name FROM entities WHERE id = m.entity_id) AS name, i.scope, i.topic, COUNT(*) AS n
           FROM json_each(?1) j CROSS JOIN mentions m ON m.entity_id = j.value CROSS JOIN items i ON i.id = m.ref
           WHERE ${sampled("m.rowid", "?3")} AND i.kind = 'note' AND +i.scope IN (SELECT value FROM json_each(?2)) AND ${time.asOf ? isLive(time.asOf.clock, "i", "?4") : "i.status != 'archived'"}
           GROUP BY m.entity_id, i.scope, i.topic`,
          JSON.stringify(part), scopeJson, step, ...(time.asOf ? [time.asOf.at] : []),
        )
        .toArray(),
    );
    yield;
  }
  // On a past day an earlier wording mentions what the note that took its place mentions.
  if (time.asOf)
    add(
      sql
        .exec(
          `SELECT m.entity_id, (SELECT name FROM entities WHERE id = m.entity_id) AS name, i.scope, i.topic, COUNT(*) AS n
           FROM items i INDEXED BY items_status CROSS JOIN mentions m ON m.ref = i.superseded_by
           WHERE ${sampled("i.rowid", "?3")} AND i.status = 'superseded' AND i.kind = 'note' AND i.scope IN (SELECT value FROM json_each(?2))
             AND ${isLive(time.asOf.clock, "i", "?4")} AND ${FOLLOWS("i")} AND NOT EXISTS (SELECT 1 FROM mentions o WHERE o.ref = i.id)
             AND +m.entity_id IN (SELECT value FROM json_each(?1))
           GROUP BY m.entity_id, i.scope, i.topic`,
          things, scopeJson, step, time.asOf.at,
        )
        .toArray(),
    );
  return { lines: [...lines.values()].filter((l) => l.stops.length >= 2).sort((a, b) => b.notes - a.notes || (a.id < b.id ? -1 : 1)), about: step > 1 };
}
