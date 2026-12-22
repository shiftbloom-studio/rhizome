// SPDX-License-Identifier: MIT
//
// Readings of the grove: what the colour of a leaf says. Each reading sorts every note, conversation and
// entity into a few classes, and the legend lists them with their counts. A class picked in the legend
// stays lit while the others dim and every region says how many of them it holds, so the map keeps its
// shape while someone asks it a question.

import type { NodeInput } from "@shiftbloom-studio/webgl-voronoi3d";
import { ENTITY_COLOR, EPISODE_COLOR, TRUST_COLOR } from "./colors";
import type { Graph, GraphNode, MapCell } from "./types";

export type ReadingId = "glance" | "source" | "said" | "author" | "kind" | "age" | "care" | "state" | "wall";

export const READINGS: { id: ReadingId; name: string; says: string }[] = [
  { id: "glance", name: "at a glance", says: "Ordinary memories stay pale. New ones are red, ones that contradict another are amber, replaced and old ones grey. Conversations and entities stay off the map." },
  { id: "source", name: "source", says: "Colour shows where a memory comes from: what you said, what you confirmed, what an agent concluded." },
  { id: "said", name: "typed or reported", says: "Colour shows whose hand a memory is in: what you typed here yourself, what you kept from a website, and what an agent reported. What an agent files as your words is still its report." },
  { id: "author", name: "author", says: "Colour shows which agent wrote a memory or held a conversation." },
  { id: "kind", name: "kind", says: "Colour shows what a memory is: a decision, a preference, a fact, something learned." },
  { id: "age", name: "age", says: "Colour shows how old a memory is. Fresh ones are bright." },
  { id: "care", name: "care", says: "Colour shows when dreaming last read a memory to check it against its neighbours. Bright ones were looked after recently." },
  { id: "wall", name: "walls", says: "Colour shows which wall a memory stands behind. Walled projects are kept apart: an agent only gets them when it names the project, and nothing crosses from one wall to another." },
  { id: "state", name: "state", says: "Colour shows what needs a look: memories that contradict another one, and those a newer one replaced." },
];

export interface Swatch {
  key: string;
  label: string;
  color: string;
  count: number;
  /** Large memories only: the count is worked out from the marks, not counted note by note. */
  about?: boolean;
  shape: "leaf" | "diamond" | "seed";
}

export interface Reading {
  id: ReadingId;
  /** Classes that hold at least one node, in the order of the legend. */
  swatches: Swatch[];
  /** Node id -> key of its class. */
  keyOf: Map<string, string>;
}

type Class = Omit<Swatch, "count" | "about">;

const OTHER = "#B9AEB2";
const CONVERSATION: Class = { key: "conversation", label: "conversation", color: EPISODE_COLOR, shape: "diamond" };
const ENTITY: Class = { key: "entity", label: "person, project or tool", color: ENTITY_COLOR, shape: "seed" };

const SOURCE: Class[] = [
  { key: "user_explicit", label: "you said it", color: TRUST_COLOR.user_explicit!, shape: "leaf" },
  { key: "user_confirmed", label: "you confirmed it", color: TRUST_COLOR.user_confirmed!, shape: "leaf" },
  { key: "agent_inference", label: "an agent concluded it", color: TRUST_COLOR.agent_inference!, shape: "leaf" },
  { key: "tool", label: "from a tool or a website", color: TRUST_COLOR.tool!, shape: "leaf" },
];

const SAID: Class[] = [
  { key: "said-user", label: "you typed it", color: "#C81040", shape: "leaf" },
  { key: "said-file", label: "from a folder you brought in", color: "#6E2A3F", shape: "leaf" },
  { key: "said-website", label: "you kept it from a website", color: "#B9826A", shape: "leaf" },
  { key: "said-agent", label: "an agent reported it", color: "#FFB3C6", shape: "leaf" },
];

const KIND: Class[] = [
  { key: "decision", label: "decision", color: "#C81040", shape: "leaf" },
  { key: "preference", label: "preference", color: "#FF2E52", shape: "leaf" },
  { key: "fact", label: "fact", color: "#6E2A3F", shape: "leaf" },
  { key: "learning", label: "learning", color: "#FF8FAB", shape: "leaf" },
  { key: "note", label: "note", color: "#FFC2D3", shape: "leaf" },
];

const STATE: Class[] = [
  { key: "disputed", label: "contradicts another memory", color: "#FF2E52", shape: "leaf" },
  { key: "superseded", label: "replaced by a newer one", color: "#8A7D82", shape: "leaf" },
  { key: "active", label: "in use", color: "#F2B8C6", shape: "leaf" },
];

const DAY = 86_400_000;
/** The calm default: only what needs a look stands out, everything ordinary stays pale. Notes only. */
const GLANCE: (Class & { within?: number })[] = [
  { key: "disputed", label: "contradicts another memory", color: "#F0A30A", shape: "leaf" },
  { key: "new", label: "new this month", color: "#FF2E52", shape: "leaf", within: 31 * DAY },
  { key: "ordinary", label: "in use", color: "#F4D3DB", shape: "leaf" },
  { key: "superseded", label: "replaced by a newer one", color: "#A79CA0", shape: "leaf" },
  { key: "old", label: "older than half a year", color: "#CFC6C9", shape: "leaf", within: 183 * DAY },
];
const glance = (key: string): Class => GLANCE.find((c) => c.key === key)!;

const AGE: (Class & { within: number })[] = [
  { key: "week", label: "this week", color: "#FF2E52", shape: "leaf", within: 7 * DAY },
  { key: "month", label: "this month", color: "#FF8FAB", shape: "leaf", within: 31 * DAY },
  { key: "year", label: "this year", color: "#E3BFC8", shape: "leaf", within: 366 * DAY },
  { key: "older", label: "older", color: "#D8CDD0", shape: "leaf", within: Number.POSITIVE_INFINITY },
];
/** When dreaming last read a note. A note it never read is not wrong, only unchecked. */
const CARE: (Class & { within: number })[] = [
  { key: "care-week", label: "looked after this week", color: "#FF2E52", shape: "leaf", within: 7 * DAY },
  { key: "care-month", label: "looked after this month", color: "#FF8FAB", shape: "leaf", within: 31 * DAY },
  { key: "care-older", label: "looked after longer ago", color: "#E3BFC8", shape: "leaf", within: Number.POSITIVE_INFINITY },
];
const UNREAD: Class = { key: "care-never", label: "not read by dreaming yet", color: OTHER, shape: "leaf" };
/** The overview of a large memory counts notes by source, kind, state, age and whose hand they are in; which agent wrote them shows in an opened district. */
const UNOPENED: Class = { key: "unopened", label: "open a district to see", color: "#E4DADD", shape: "leaf" };
const UNDATED: Class = { key: "undated", label: "no date", color: OTHER, shape: "leaf" };

/** Authors beyond these share one class: a legend of twenty near-alike colours answers nothing. */
const AUTHOR_COLORS = ["#C81040", "#FF8FAB", "#6E2A3F", "#FF2E52", "#D9A5B3"];

const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);

const OPEN: Class = { key: "open", label: "behind no wall", color: "#EBDDE1", shape: "leaf" };
/** Wall name -> its scopes, as the explorer's walls list gives them. */
export type WallList = readonly { name: string; scopes: readonly string[] }[];

function classify(graph: Graph, id: ReadingId, now: number, walls: WallList): (n: GraphNode) => Class {
  const pick = (list: Class[], key: string | null, rest: string): Class => list.find((c) => c.key === key) ?? { key: "other", label: rest, color: OTHER, shape: "leaf" };
  if (id === "source") return (n) => (n.type === "episode" ? CONVERSATION : n.type === "entity" ? ENTITY : pick(SOURCE, n.trust, "another source"));
  if (id === "said") return (n) => (n.type === "episode" ? CONVERSATION : n.type === "entity" ? ENTITY : n.stands && !n.said_by ? UNOPENED : pick(SAID, n.said_by ? `said-${n.said_by}` : null, "not known"));
  if (id === "kind") return (n) => (n.type === "episode" ? CONVERSATION : n.type === "entity" ? ENTITY : pick(KIND, n.kind, "another kind"));
  if (id === "state") return (n) => (n.type === "episode" ? CONVERSATION : n.type === "entity" ? ENTITY : pick(STATE, n.status, "another state"));
  if (id === "glance") {
    return (n) => {
      if (n.status === "disputed") return glance("disputed");
      if (n.status === "superseded") return glance("superseded");
      const t = n.t ? Date.parse(n.t) : Number.NaN;
      if (Number.isFinite(t) && now - t <= GLANCE[1]!.within!) return glance("new");
      if (Number.isFinite(t) && now - t > GLANCE[4]!.within!) return glance("old");
      return glance("ordinary");
    };
  }
  if (id === "age") {
    return (n) => {
      const t = n.t ? Date.parse(n.t) : Number.NaN;
      if (!Number.isFinite(t)) return UNDATED;
      return AGE.find((c) => now - t <= c.within)!;
    };
  }
  if (id === "wall") {
    // Walls in the order of their names; the first ones get a colour of their own, like authors.
    const named = [...walls].sort((a, b) => byCodeUnit(a.name, b.name));
    const wallOf = new Map(named.flatMap((w, i) => w.scopes.map((s) => [s, { name: w.name, color: AUTHOR_COLORS[i] }] as const)));
    return (n) => {
      if (n.type === "entity") return ENTITY;
      const wall = n.scope ? wallOf.get(n.scope) : undefined;
      if (!wall) return OPEN;
      return wall.color ? { key: `wall:${wall.name}`, label: `behind wall ${wall.name}`, color: wall.color, shape: "leaf" } : { key: "other", label: "behind another wall", color: OTHER, shape: "leaf" };
    };
  }
  if (id === "care") {
    return (n) => {
      if (n.type === "episode") return CONVERSATION;
      if (n.type === "entity") return ENTITY;
      if (n.stands) return UNOPENED;
      const t = n.dreamed_at ? Date.parse(n.dreamed_at) : Number.NaN;
      if (!Number.isFinite(t)) return UNREAD;
      return CARE.find((c) => now - t <= c.within)!;
    };
  }
  // author: the busiest agents get a colour of their own, most notes first.
  const counts = new Map<string, number>();
  for (const n of graph.nodes) if (n.type !== "entity" && n.agent) counts.set(n.agent, (counts.get(n.agent) ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || byCodeUnit(a[0], b[0])).map(([agent]) => agent);
  const colorOf = new Map(ranked.slice(0, AUTHOR_COLORS.length).map((agent, i) => [agent, AUTHOR_COLORS[i]!]));
  return (n) => {
    if (n.type === "entity") return ENTITY;
    if (n.stands) return UNOPENED;
    const color = n.agent ? colorOf.get(n.agent) : undefined;
    if (n.agent && color) return { key: `agent:${n.agent}`, label: n.agent, color, shape: "leaf" };
    return n.agent ? { key: "other", label: "other agents", color: OTHER, shape: "leaf" } : { key: "unknown", label: "unknown author", color: OTHER, shape: "leaf" };
  };
}

/** The classes a reading always has, in the order of its legend. */
function classesOf(id: ReadingId): readonly Class[] {
  return id === "glance" ? GLANCE : id === "source" ? SOURCE : id === "said" ? SAID : id === "kind" ? KIND : id === "state" ? STATE : id === "age" ? AGE : id === "care" ? CARE : [];
}

/** Legend order: a reading's own classes as listed, then the busiest first, conversations and entities last. */
function order(id: ReadingId): (a: Swatch, b: Swatch) => number {
  const fixed = classesOf(id);
  const rank = (s: Swatch) => {
    const i = fixed.findIndex((c) => c.key === s.key);
    if (i >= 0) return i;
    if (s.key === CONVERSATION.key) return 1001;
    if (s.key === ENTITY.key) return 1002;
    if (s.key === OPEN.key) return 1000.5;
    return s.key === "other" || s.key === "unknown" || s.key === UNDATED.key || s.key === UNREAD.key || s.key === UNOPENED.key ? 1000 : 500;
  };
  // Walls keep the order of their names, so a wall has the same place in the legend as its colour says.
  return (a, b) => rank(a) - rank(b) || (id === "wall" ? 0 : b.count - a.count) || byCodeUnit(a.key, b.key);
}

export function readGraph(graph: Graph, id: ReadingId, now: number, walls: WallList = []): Reading {
  const classOf = classify(graph, id, now, walls);
  const swatches = new Map<string, Swatch>();
  const keyOf = new Map<string, string>();
  for (const n of graph.nodes) {
    // At a glance reads notes only: conversations and entities get no class and stay off the map.
    if (id === "glance" && n.type !== "note") continue;
    const c = classOf(n);
    keyOf.set(n.id, c.key);
    const s = swatches.get(c.key);
    if (s) s.count += n.stands ?? 1;
    else swatches.set(c.key, { ...c, count: n.stands ?? 1 });
  }
  return { id, swatches: [...swatches.values()].sort(order(id)), keyOf };
}

/**
 * The reading of a large memory: the leaves of `drawn` get their classes, but the legend counts every note of
 * the memory. `marks` is the overview without an opened district. Sources, kinds, states and whose hand a note is in
 * are counted on the server and exact, also where they are too few for a mark; the rest follows from the marks and says so.
 */
export function readCity(drawn: Graph, marks: Graph, cells: readonly MapCell[], id: ReadingId, now: number, walls: WallList = []): Reading {
  const here = readGraph(drawn, id, now, walls);
  const all = readGraph(marks, id, now, walls);
  const exact = new Map<string, number>();
  for (const c of cells) {
    if (c.level !== "scope") continue;
    const counts = id === "source" ? c.sources : id === "kind" ? c.kinds : id === "state" ? c.states : id === "said" ? Object.fromEntries(Object.entries(c.said ?? {}).map(([k, n]) => [`said-${k}`, n])) : id === "glance" ? { disputed: c.states.disputed ?? 0, superseded: c.states.superseded ?? 0 } : {};
    for (const [key, n] of Object.entries(counts ?? {})) exact.set(key, (exact.get(key) ?? 0) + n);
  }
  const swatches = new Map(here.swatches.map((s) => [s.key, s]));
  for (const s of all.swatches) swatches.set(s.key, { ...s, about: true });
  for (const [key, count] of exact) {
    const s = swatches.get(key) ?? classesOf(id).find((c) => c.key === key);
    if (s && count > 0) swatches.set(key, { ...s, count, about: false });
  }
  return { id, swatches: [...swatches.values()].sort(order(id)), keyOf: here.keyOf };
}

/** Marks stand for many notes, so a legend pick cannot be counted leaf by leaf: what is not picked fades, and the legend has the numbers. */
export function fade(nodes: NodeInput[], reading: Reading, only: ReadonlySet<string>): NodeInput[] {
  if (only.size === 0) return nodes;
  return nodes.map((n) => (only.has(reading.keyOf.get(n.id) ?? "") ? n : n.state === "fallen" ? { ...n, color: "#EFE9EA" } : { ...n, state: "muted" }));
}

/** The grove's nodes in the colours of a reading. Only the colour changes: every node keeps its place. */
export function paint(nodes: NodeInput[], reading: Reading): NodeInput[] {
  const colors = new Map(reading.swatches.map((s) => [s.key, s.color]));
  return nodes.map((n) => {
    const key = reading.keyOf.get(n.id);
    return key === undefined ? n : { ...n, color: colors.get(key) ?? n.color };
  });
}

/**
 * What stays lit: the classes picked in the legend (`only`), and of those the search hits when a search is
 * on. Null lights everything. A set only dims the rest and puts a count on each region's title; search hits
 * keep their scores, so the regions with hits still grow.
 */
export function lit(reading: Reading, only: ReadonlySet<string>, hits: Map<string, number> | null): Map<string, number> | Set<string> | null {
  if (only.size === 0) return hits;
  const picked = (id: string) => only.has(reading.keyOf.get(id) ?? "");
  if (hits) return new Map([...hits].filter(([id]) => picked(id)));
  return new Set([...reading.keyOf.keys()].filter(picked));
}
