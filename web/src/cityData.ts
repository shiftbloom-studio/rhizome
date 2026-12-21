// SPDX-License-Identifier: MIT
//
// The map of a memory that is too large to draw note by note. The server counts the notes per cell
// (src/map.ts: scope, topic, kind), and the overview is drawn from those counts: every leaf is a mark that
// stands for about `unitOf` notes and carries their state, source and age in the right proportions. A district
// that is opened gets its own notes; the others keep their marks. Cells keep their id and their place, so the
// map someone learnt is the map they find again.

import { type Building, type CanopyData, buildingForm, leafOf, plural, regionId, scopeLabel, type SitedRegion } from "./canopyData";
import { GRAPH_LIMIT } from "./graphPath";
import type { Graph, GraphNode, MapCell } from "./types";
import type { HubInput, LinkInput, NodeInput } from "@shiftbloom-studio/webgl-voronoi3d";

/** The overview draws about this many marks, however many notes there are. */
const MARKS = 1200;
/** From this many notes on a topic shows its kinds as buildings (as on the map of a small memory). */
const MIN_CITY = 12;
/** Things that are a topic in several scopes run below ground; the map names this many, the largest. */
const MAX_HUBS = 60;
const OTHER = "~";

export const topicRegion = (scope: string, topic: string) => `${regionId(scope)}/${topic}`;
const buildingRegion = (scope: string, topic: string, kind: string) => `${topicRegion(scope, topic)}#${kind}`;
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);

/** 164K: a short count leaves room for more names on the map. The card of an opened district has the exact one. */
const short = (n: number) => n.toLocaleString("en", { notation: "compact" });

export const notesIn = (cells: readonly MapCell[]) => cells.reduce((s, c) => s + (c.level === "scope" ? c.notes : 0), 0);
/** Whether the map is drawn from cells: the graph answer would leave notes out. */
export const isCity = (cells: readonly MapCell[]) => notesIn(cells) > GRAPH_LIMIT;

/** Notes one mark stands for: 2, 5, 10, 20, 50, ... An early day may hold few enough for a mark each. */
export function unitOf(notes: number): number {
  if (notes <= MARKS) return 1;
  for (let ten = 1; ; ten *= 10) for (const k of [2, 5, 10]) if (notes <= k * ten * MARKS) return k * ten;
}

/** `m` places dealt out in proportion to the counts, largest remainders first. A count named in `least` gets one place if it can. */
export function deal(counts: readonly (readonly [string, number])[], m: number, least?: string): string[] {
  const held = counts.filter(([, n]) => n > 0);
  const total = held.reduce((s, [, n]) => s + n, 0);
  if (total === 0) return [];
  const got = held.map(([key, n]) => ({ key, n: Math.floor((m * n) / total), rest: ((m * n) / total) % 1 }));
  let left = m - got.reduce((s, g) => s + g.n, 0);
  for (const g of [...got].sort((a, b) => b.rest - a.rest || byCodeUnit(a.key, b.key))) if (left-- > 0) g.n++;
  const wanted = got.find((g) => g.key === least && g.n === 0);
  const largest = [...got].sort((a, b) => b.n - a.n)[0]!;
  if (wanted && largest.n > 1) {
    wanted.n++;
    largest.n--;
  }
  return got.flatMap((g) => Array.from({ length: g.n }, () => g.key));
}

/** The marks of one building: together they stand for its notes. */
function marksOf(c: MapCell, unit: number, now: number): GraphNode[] {
  const m = Math.max(1, Math.round(c.notes / unit));
  const states = deal(["active", "disputed", "superseded", ...Object.keys(c.states)].filter((k, i, all) => k !== "archived" && all.indexOf(k) === i).map((k) => [k, c.states[k] ?? 0] as const), m, "disputed");
  const sources = deal(Object.entries(c.sources), m);
  const said = c.said ? deal(Object.entries(c.said), m, "user") : [];
  const ages = deal([["month", c.ages.month], ["half", c.ages.half], ["year", c.ages.year], ["older", c.ages.older]], m);
  const from = Date.parse(c.from), to = Date.parse(c.to);
  const d = new Date(now);
  const month = (back: number) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1);
  const span: Record<string, [number, number]> = { month: [month(0), to], half: [month(5), month(0)], year: [month(11), month(5)], older: [from, month(11)] };
  // What changed is recent, so the newest marks carry it, and a building where anything changed shows at least one.
  const changed = c.changed ? Math.max(1, Math.round((m * c.changed) / c.notes)) : 0;
  const at = new Map<string, number>();
  return Array.from({ length: m }, (_, i) => {
    const age = ages[i]!;
    const k = at.get(age) ?? 0;
    at.set(age, k + 1);
    // Marks of one age are spread evenly over it, within the time the cell's notes span.
    const [lo, hi] = span[age]!.map((t) => Math.min(to, Math.max(from, t))) as [number, number];
    const t = hi - ((hi - lo) * (k + 0.5)) / ages.filter((a) => a === age).length;
    const stands = Math.floor(c.notes / m) + Number(i < c.notes % m);
    return {
      id: `mark:${c.id}:${i}`, type: "note", label: `${plural(stands, "note", "notes")} · ${c.kind}`, scope: c.scope, topic: c.topic, kind: c.kind ?? "note",
      trust: sources[i] ?? null, status: states[i] ?? "active", importance: 0.5, agent: null, provider: null, t: new Date(t).toISOString(), weight: 1, stands,
      ...(i < changed ? { changed: true } : {}),
      ...(said[i] ? { said_by: said[i] as GraphNode["said_by"] } : {}),
    };
  });
}

/** What is drawn: marks everywhere, but in the opened district its own notes; and the notes someone asked for, wherever they lie. */
export function cityGraph(cells: readonly MapCell[], opened: { scope: string; graph: Graph } | null, asked: readonly GraphNode[], now: number): Graph {
  const unit = unitOf(notesIn(cells));
  const nodes = new Map<string, GraphNode>();
  const own = new Set<string>();
  for (const n of opened?.graph.nodes ?? []) {
    nodes.set(n.id, n);
    if (n.type === "note") own.add(`${n.topic ?? OTHER}\n${n.kind}`);
  }
  for (const c of cells) {
    // A kind of which the opened district holds no note among those it loaded keeps its marks, so its building stays.
    if (c.level !== "building" || (c.scope === opened?.scope && own.has(`${c.topic}\n${c.kind}`))) continue;
    for (const n of marksOf(c, unit, now)) nodes.set(n.id, n);
  }
  for (const n of asked) if (!nodes.has(n.id)) nodes.set(n.id, n);
  return { nodes: [...nodes.values()], edges: opened?.graph.edges ?? [], truncated: opened?.graph.truncated ?? false };
}

/**
 * Regions, leaves, hubs and links of a city graph. Scopes and topics come from the cells alone, so they do not
 * depend on what is loaded. Buildings rise in the opened district only: on the overview their roofs would take
 * the room the marks need to be read at a glance.
 */
export function toCity(cells: readonly MapCell[], graph: Graph, opened: string | null, review = false): CanopyData {
  const regions: SitedRegion[] = [];
  const buildings = new Map<string, Building>();
  const known = new Set<string>();
  const topics = new Map(cells.filter((c) => c.level === "topic").map((c) => [c.id, c]));
  const hubsAt = new Map<string, { label: string; notes: number; scopes: string[] }>();
  for (const c of cells) {
    let region: SitedRegion;
    if (c.level === "scope") {
      const caption = review ? `${short(c.states.disputed ?? 0)} to review` : c.notes === 1 ? "1 note" : `${short(c.notes)} notes`;
      // The square root keeps small projects on the map next to very large ones.
      region = { id: regionId(c.scope), parent: null, label: scopeLabel(c.scope), caption, pin: c.scope === "profile", weight: Math.sqrt(c.notes), site: c.site };
    } else if (c.level === "topic") {
      // A topic named like its scope says nothing inside it.
      const label = c.label === c.scope || c.label === scopeLabel(c.scope) ? "general" : c.label;
      region = { id: topicRegion(c.scope, c.topic!), parent: regionId(c.scope), label, site: c.site };
      if (c.topic !== OTHER) {
        const h = hubsAt.get(c.topic!) ?? hubsAt.set(c.topic!, { label: c.label, notes: 0, scopes: [] }).get(c.topic!)!;
        h.notes += c.notes;
        h.scopes.push(c.scope);
      }
    } else {
      const topic = topics.get(c.parent ?? "");
      // One building that holds the whole topic says nothing the topic does not.
      if (c.scope !== opened || !topic || topic.notes < MIN_CITY || c.notes === topic.notes) continue;
      const about: Building = { topic: topicRegion(c.scope, c.topic!), by: "kind", specific: c.kind!, notes: c.notes, conversations: 0 };
      const form = buildingForm(about);
      region = { id: buildingRegion(c.scope, c.topic!, c.kind!), parent: about.topic, label: c.label, site: c.site, ...(form ? { form } : {}) };
      buildings.set(region.id, about);
    }
    regions.push(region);
    known.add(region.id);
  }

  const hubs: HubInput[] = [...hubsAt]
    .filter(([, h]) => h.scopes.length >= 2)
    .sort((a, b) => b[1].notes - a[1].notes || byCodeUnit(a[0], b[0]))
    .slice(0, MAX_HUBS)
    .map(([id, h]) => ({ id, label: h.label, weight: Math.sqrt(h.notes), regions: h.scopes.map(regionId) }));
  const hubIds = new Set(hubs.map((h) => h.id));

  const place = (n: GraphNode): string | null => {
    const scope = n.scope ?? "";
    const at = [buildingRegion(scope, n.topic ?? OTHER, n.kind ?? "note"), topicRegion(scope, n.topic ?? OTHER), regionId(scope)];
    return at.find((id) => known.has(id)) ?? null;
  };
  const nodes: NodeInput[] = [];
  const topicOf = new Map<string, string>();
  for (const n of graph.nodes) {
    if (n.type === "entity") continue;
    const region = place(n);
    if (!region) continue;
    nodes.push(leafOf(n, region));
    topicOf.set(n.id, topicRegion(n.scope!, n.topic ?? OTHER));
  }
  // The things an opened district mentions stand on the topic that mentions them most.
  const entities = graph.nodes.filter((n) => n.type === "entity" && !hubIds.has(n.id));
  const mentions = new Map(entities.map((n) => [n.id, new Map<string, number>()]));
  for (const e of graph.edges) {
    for (const [ent, other] of [[e.source, e.target], [e.target, e.source]] as const) {
      const region = topicOf.get(other);
      const m = mentions.get(ent);
      if (m && region && known.has(region)) m.set(region, (m.get(region) ?? 0) + 1);
    }
  }
  for (const n of entities) {
    const [first] = [...mentions.get(n.id)!].sort((a, b) => b[1] - a[1] || byCodeUnit(a[0], b[0]));
    if (first) nodes.push(leafOf(n, first[0]));
  }

  const drawn = new Set([...nodes.map((n) => n.id), ...hubIds]);
  const links: LinkInput[] = graph.edges.filter((e) => drawn.has(e.source) && drawn.has(e.target)).map((e) => ({ source: e.source, target: e.target, kind: e.kind, weight: e.weight }));
  return { regions, nodes, hubs, links, range: spanOf(cells), buildings };
}

/** The time the notes of the map span, ms; null for an empty map. */
export function spanOf(cells: readonly MapCell[]): [number, number] | null {
  let lo = Number.POSITIVE_INFINITY, hi = Number.NEGATIVE_INFINITY;
  for (const c of cells) {
    if (c.level !== "scope") continue;
    lo = Math.min(lo, Date.parse(c.from));
    hi = Math.max(hi, Date.parse(c.to));
  }
  return lo <= hi ? [lo, hi] : null;
}
