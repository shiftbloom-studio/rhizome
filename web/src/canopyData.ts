// SPDX-License-Identifier: MIT
//
// The memory graph as a grove: each scope is a region, its topic clusters are tufts, notes and
// conversations are leaves, and the people, projects and tools that several scopes share are hubs
// of the rhizome below ground. Replaced notes lie on the ground; the time dial uses t_event.
// A large topic grows a city: its sub-topics (or, without inner structure, its kinds of note and the
// agents of its conversations) are buildings on the tuft.

import { type BuildingForm, findTerritories, type HubInput, type LinkInput, type NodeInput, type RegionInput } from "@shiftbloom-studio/webgl-voronoi3d";
import { ENTITY_COLOR, EPISODE_COLOR, TRUST_COLOR } from "./colors";
import type { Graph, GraphEdge, GraphNode } from "./types";

/** A building on a topic: a sub-topic, the notes of one kind, or the conversations of one agent. */
export interface Building {
  /** The topic region it stands on. */
  topic: string;
  by: "topic" | "kind" | "agent";
  /** The kind of its notes or the agent of its conversations; absent on a sub-topic. */
  specific?: string;
  notes: number;
  conversations: number;
}

export interface CanopyData {
  regions: RegionInput[];
  nodes: NodeInput[];
  hubs: HubInput[];
  links: LinkInput[];
  /** Earliest and latest t of the nodes (ms), for the time dial; null when no node has a time. */
  range: [number, number] | null;
  /** Building region id -> what it holds. Empty when no topic is large enough for a city. */
  buildings: Map<string, Building>;
}

/** At most this many named topics per scope; smaller clusters stay on the scope itself. */
const MAX_TOPICS = 7;
const MIN_TOPIC = 4;
/** From this many notes and conversations on, a topic gets buildings. */
const MIN_CITY = 12;
/** A building holds at least this many notes and conversations; a topic has at most MAX_BUILDINGS. */
const MIN_BUILDING = 3;
const MAX_BUILDINGS = 9;
const UNSCOPED = "unscoped";

const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);

/** Items by key, in order of first appearance; as `Map.groupBy`, which Safari has only from 17.4 on. */
function groupBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = out.get(key);
    if (list) list.push(item);
    else out.set(key, [item]);
  }
  return out;
}

/** Scope name as shown on its region: without the `project:` / `agent:` prefix. */
export function scopeLabel(scope: string): string {
  return scope.replace(/^(project|agent):/, "");
}

export const regionId = (scope: string) => `scope:${scope}`;

function time(n: GraphNode): number | undefined {
  if (!n.t) return undefined;
  const t = Date.parse(n.t);
  return Number.isFinite(t) ? t : undefined;
}

const otherEnd = (e: GraphEdge, id: string) => (e.source === id ? e.target : e.source);

export const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Conversations of one agent that make a busy thread: they meet in a hall. */
const BUSY_THREAD = 8;

/**
 * The form a building gets for what it holds, where that says something: decisions stand tall, preferences
 * are homely, a busy run of conversations meets in a hall. Everything else is sized by its node count.
 */
export function buildingForm(b: Building): BuildingForm | undefined {
  if (b.by === "kind" && b.specific === "decision") return "tower";
  if (b.by === "kind" && b.specific === "preference") return "house";
  if (b.by === "agent" && b.conversations >= BUSY_THREAD) return "hall";
  return undefined;
}

/** What a building is and holds, in words for its tooltip. */
export function describeBuilding(b: Building): { what: string; count: string } {
  const what = b.by === "topic" ? "sub-topic" : b.by === "kind" ? "notes of one kind" : "conversations of one agent";
  const parts = [b.notes ? plural(b.notes, "note", "notes") : "", b.conversations ? plural(b.conversations, "conversation", "conversations") : ""].filter(Boolean);
  return { what, count: parts.join(", ") || "empty" };
}

/** A building to be: its members and the names it could carry, best first. */
export interface Plan {
  key: string;
  names: string[];
  by: Building["by"];
  specific?: string;
  members: GraphNode[];
}

/**
 * Sub-topics of a topic: clusters of its own subgraph (members, their links, the entities they mention),
 * each named after the entity its members mention most and the other clusters least.
 */
function subTopics(members: GraphNode[], adj: Map<string, GraphEdge[]>, byId: Map<string, GraphNode>): Plan[] {
  const inside = new Set(members.map((m) => m.id));
  const ents = new Set<string>();
  const edges: GraphEdge[] = [];
  for (const m of members) {
    for (const e of adj.get(m.id) ?? []) {
      const o = otherEnd(e, m.id);
      if (o === m.id) continue;
      if (inside.has(o)) {
        // Each link between two members is listed at both ends; keep it once.
        if (e.source === m.id) edges.push(e);
      } else if (byId.get(o)?.type === "entity") {
        ents.add(o);
        edges.push(e);
      }
    }
  }
  const nodes = [...members.map((m) => ({ id: m.id, kind: m.type })), ...[...ents].sort(byCodeUnit).map((id) => ({ id, kind: "entity" }))];
  const { territories } = findTerritories(nodes, edges, { minSize: MIN_BUILDING, maxTerritories: 16 });
  const clusters = territories.map((t) => t.members.filter((id) => inside.has(id))).filter((ids) => ids.length > 0);
  const clusterOf = new Map<string, number>();
  clusters.forEach((ids, i) => ids.forEach((id) => clusterOf.set(id, i)));
  // How often each cluster mentions each entity, and in how many clusters an entity turns up.
  const counts = clusters.map(() => new Map<string, number>());
  for (const m of members) {
    const c = counts[clusterOf.get(m.id)!]!;
    for (const e of adj.get(m.id) ?? []) {
      const o = otherEnd(e, m.id);
      if (ents.has(o)) c.set(o, (c.get(o) ?? 0) + 1);
    }
  }
  const spread = new Map<string, number>();
  for (const c of counts) for (const id of c.keys()) spread.set(id, (spread.get(id) ?? 0) + 1);
  return clusters
    .map((ids, i): Plan => {
      const names = [...counts[i]!]
        .map(([id, c]) => ({ id, score: c * Math.log(1 + clusters.length / spread.get(id)!) }))
        .sort((a, b) => b.score - a.score || byCodeUnit(a.id, b.id))
        .map((x) => byId.get(x.id)!.label);
      return { key: String(i), names, by: "topic", members: ids.map((id) => byId.get(id)!) };
    })
    .filter((p) => p.names.length > 0);
}

/** The specifics of a topic: its notes by kind, its conversations by agent (or provider). */
function specifics(members: GraphNode[]): Plan[] {
  const groups = new Map<string, Plan>();
  for (const m of members) {
    const by = m.type === "episode" ? "agent" : "kind";
    const name = m.type === "episode" ? (m.agent ?? m.provider ?? "conversations") : (m.kind ?? "note");
    const key = `${by}:${name}`;
    const g = groups.get(key) ?? groups.set(key, { key, names: [name], by, specific: name, members: [] }).get(key)!;
    g.members.push(m);
  }
  return [...groups.values()];
}

const largestFirst = (a: Plan, b: Plan) => b.members.length - a.members.length || byCodeUnit(a.key, b.key);

/** Names a building may not carry, and names it avoids where it has another: those of its topic and scope. */
interface Naming {
  taken: Set<string>;
  echoes: Set<string>;
}

/** The name a building takes when nothing else on its topic is named yet. */
function preferredName(names: string[], { taken, echoes }: Naming): string {
  return names.find((n) => !taken.has(n) && !echoes.has(n)) ?? names.find((n) => !taken.has(n)) ?? names[0]!;
}

/**
 * Sibling sub-topics that would carry the same name are one building, not "x" and "x 2". When that would make
 * one building of the whole topic (all `total` notes), the topic has no inner structure: no sub-topics at all.
 */
export function mergeSameName(plans: Plan[], naming: Naming, total: number): Plan[] {
  const out: Plan[] = [];
  for (const [name, group] of groupBy(plans, (p) => preferredName(p.names, naming))) {
    const first = group[0]!;
    out.push(group.length === 1 ? first : { ...first, names: [name, ...first.names.filter((n) => n !== name)], members: group.flatMap((p) => p.members) });
  }
  return out.length === 1 && out[0]!.members.length >= total ? [] : out;
}

/** The buildings of one topic: at least two sub-topics, else its specifics, else none. */
function cityOf(members: GraphNode[], adj: Map<string, GraphEdge[]>, byId: Map<string, GraphNode>, naming: Naming): Plan[] {
  if (members.length < MIN_CITY) return [];
  const big = (plans: Plan[]) => plans.filter((p) => p.members.length >= MIN_BUILDING).sort(largestFirst).slice(0, MAX_BUILDINGS);
  const topics = big(mergeSameName(subTopics(members, adj, byId), naming, members.length));
  if (topics.length >= 2) return topics;
  const kinds = big(specifics(members));
  // One building that holds the whole topic says nothing the topic does not.
  return kinds.length === 1 && kinds[0]!.members.length === members.length ? [] : kinds;
}

/** A note, conversation or entity as a leaf of the region it stands in. */
export function leafOf(n: GraphNode, region: string): NodeInput {
  if (n.type === "episode") return { id: n.id, region, label: n.label, shape: "diamond", color: EPISODE_COLOR, rank: 0.1, t: time(n) };
  const rank = Math.min(1, Math.max(0, n.importance));
  if (n.type === "entity") return { id: n.id, region, label: n.label, shape: "seed", color: ENTITY_COLOR, rank, t: time(n) };
  return {
    id: n.id,
    region,
    label: n.label,
    shape: "leaf",
    color: TRUST_COLOR[n.trust ?? ""] ?? TRUST_COLOR.agent_inference,
    rank,
    t: time(n),
    state: n.status === "superseded" ? "fallen" : "normal",
    ...(n.floor ? { floor: n.floor } : {}),
  };
}

/**
 * The note that stands where a replaced one stood: the newest version on the map. A note nothing took the
 * place of stands for itself; null when what took its place is not drawn.
 */
export function standing(graph: Pick<Graph, "nodes" | "edges">, id: string): string | null {
  const byId = new Map(graph.nodes.map((n) => [n.id, n] as const));
  const seen = new Set<string>();
  for (let at = id; !seen.has(at); ) {
    if (byId.get(at)?.status !== "superseded") return at;
    seen.add(at);
    const next = graph.edges.flatMap((e) => (e.kind === "supersedes" && e.target === at ? [e.source] : e.kind === "merged_into" && e.source === at ? [e.target] : [])).find((n) => byId.has(n) && !seen.has(n));
    if (!next) return null;
    at = next;
  }
  return null;
}

export function toCanopy(graph: Graph): CanopyData {
  const notes = graph.nodes.filter((n) => n.type !== "entity");
  const entities = graph.nodes.filter((n) => n.type === "entity");
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const scopeOf = (n: GraphNode) => n.scope ?? UNSCOPED;
  const adj = new Map<string, GraphEdge[]>();
  for (const e of graph.edges) for (const id of [e.source, e.target]) (adj.get(id) ?? adj.set(id, []).get(id)!).push(e);

  // Topic clusters over the whole graph; entities may name them. Each scope then keeps its share of a cluster.
  const { territories, territoryOf } = findTerritories(
    graph.nodes.map((n) => ({ id: n.id, label: n.label, group: n.type === "entity" ? null : scopeOf(n), kind: n.type })),
    graph.edges.map((e) => ({ source: e.source, target: e.target, kind: e.kind, weight: e.weight })),
    { namesFrom: (n) => n.kind === "entity" },
  );
  const territoryName = new Map(territories.map((t) => [t.id, t.name]));

  const byScope = groupBy(notes, scopeOf);
  const scopes = [...byScope.keys()].sort(byCodeUnit);
  const regions: RegionInput[] = [];
  const buildings = new Map<string, Building>();
  /** scope -> territory id -> child region id */
  const topicOf = new Map<string, Map<number, string>>();
  /** note or conversation -> its building */
  const buildingOf = new Map<string, string>();
  /** topic region -> its buildings */
  const cityAt = new Map<string, string[]>();
  for (const scope of scopes) {
    const mine = byScope.get(scope)!;
    const count = mine.filter((n) => n.type === "note").length;
    const label = scopeLabel(scope);
    regions.push({ id: regionId(scope), parent: null, label, caption: `${count} ${count === 1 ? "note" : "notes"}`, pin: scope === "profile" });
    const sizes = new Map<number, number>();
    for (const n of mine) {
      const t = territoryOf.get(n.id);
      if (t !== undefined) sizes.set(t, (sizes.get(t) ?? 0) + 1);
    }
    const kept = [...sizes]
      .filter(([, k]) => k >= MIN_TOPIC)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, MAX_TOPICS);
    const topics = new Map<number, string>();
    const used = new Set<string>();
    const membersOf = groupBy(mine, (n) => territoryOf.get(n.id) ?? -1);
    for (const [t] of kept) {
      let name = territoryName.get(t) ?? "";
      // A cluster without a naming entity is named after its scope; inside the scope that says nothing.
      if (!name || name === scope || name === label) name = "other";
      let shown = name;
      for (let k = 2; used.has(shown); k++) shown = `${name} ${k}`;
      used.add(shown);
      const id = `${regionId(scope)}/${t}`;
      regions.push({ id, parent: regionId(scope), label: shown });
      topics.set(t, id);

      // Buildings on the topic, named apart from each other, the topic and the scope, and where another name
      // is at hand, not after an entity the topic is already named after.
      const taken = new Set([shown, scope, label]);
      const echoes = new Set(shown.split(" · "));
      const city: string[] = [];
      for (const plan of cityOf(membersOf.get(t) ?? [], adj, byId, { taken: new Set(taken), echoes })) {
        const base = preferredName(plan.names, { taken, echoes });
        let building = base;
        for (let k = 2; taken.has(building); k++) building = `${base} ${k}`;
        taken.add(building);
        const bid = `${id}#${plan.key}`;
        const conversations = plan.members.filter((m) => m.type === "episode").length;
        const about: Building = { topic: id, by: plan.by, ...(plan.specific ? { specific: plan.specific } : {}), notes: plan.members.length - conversations, conversations };
        const form = buildingForm(about);
        regions.push({ id: bid, parent: id, label: building, ...(form ? { form } : {}) });
        buildings.set(bid, about);
        for (const m of plan.members) buildingOf.set(m.id, bid);
        city.push(bid);
      }
      if (city.length) cityAt.set(id, city);
    }
    topicOf.set(scope, topics);
  }
  const place = (scope: string, id: string) => buildingOf.get(id) ?? topicOf.get(scope)?.get(territoryOf.get(id) ?? -1) ?? regionId(scope);

  /** A scope's own entity: in its topic, and there in the building most of its mentions sit in (a tie stays on the topic). */
  const placeSeed = (scope: string, id: string) => {
    const topic = place(scope, id);
    const city = cityAt.get(topic);
    if (!city) return topic;
    const counts = new Map<string, number>();
    for (const e of adj.get(id) ?? []) {
      const o = otherEnd(e, id);
      if (!byId.has(o) || byId.get(o)!.type === "entity") continue;
      const at = place(scope, o);
      if (at === topic || city.includes(at)) counts.set(at, (counts.get(at) ?? 0) + 1);
    }
    const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
    return first && first[1] !== second?.[1] ? first[0] : topic;
  };

  const nodes: NodeInput[] = notes.map((n) => leafOf(n, place(scopeOf(n), n.id)));

  // Entities: mentioned on several topics, a line below ground; on one, a seed in its tuft.
  const topicAt = (scope: string, id: string) => topicOf.get(scope)?.get(territoryOf.get(id) ?? -1) ?? regionId(scope);
  const stops = new Map<string, Set<string>>();
  const mentions = new Map<string, Map<string, number>>();
  for (const e of graph.edges) {
    for (const [ent, other] of [
      [e.source, e.target],
      [e.target, e.source],
    ] as const) {
      const a = byId.get(ent);
      const b = byId.get(other);
      if (a?.type !== "entity" || !b || b.type === "entity") continue;
      const m = mentions.get(ent) ?? mentions.set(ent, new Map()).get(ent)!;
      m.set(scopeOf(b), (m.get(scopeOf(b)) ?? 0) + 1);
      (stops.get(ent) ?? stops.set(ent, new Set()).get(ent)!).add(topicAt(scopeOf(b), b.id));
    }
  }
  const hubs: HubInput[] = [];
  for (const n of entities) {
    const m = mentions.get(n.id);
    if (!m?.size) continue;
    const inScopes = [...m.keys()].sort(byCodeUnit);
    // In a single scope its own loose notes are no stop: a line needs two topics.
    const at = [...stops.get(n.id)!].filter((id) => inScopes.length >= 2 || id !== regionId(inScopes[0]!)).sort(byCodeUnit);
    if (at.length >= 2) hubs.push({ id: n.id, label: n.label, weight: Math.max(1, n.weight), regions: inScopes.length >= 2 ? inScopes.map(regionId) : at });
    else nodes.push(leafOf(n, placeSeed(inScopes[0]!, n.id)));
  }

  const known = new Set([...nodes.map((n) => n.id), ...hubs.map((h) => h.id)]);
  const links: LinkInput[] = graph.edges.filter((e) => known.has(e.source) && known.has(e.target)).map((e) => ({ source: e.source, target: e.target, kind: e.kind, weight: e.weight }));

  const times = nodes.map((n) => n.t).filter((t): t is number => t !== undefined);
  const range: [number, number] | null = times.length ? [Math.min(...times), Math.max(...times)] : null;
  return { regions, nodes, hubs, links, range, buildings };
}
