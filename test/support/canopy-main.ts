// SPDX-License-Identifier: MIT
// origin/main's toCanopy (8c7d4ab, before the memory city), kept as the reference for "a small memory looks
// exactly as before". Only the import paths differ from the original.
//
// The memory graph as a grove: each scope is a region, its topic clusters are tufts, notes and
// conversations are leaves, and the people, projects and tools that several scopes share are hubs
// of the rhizome below ground. Replaced notes lie on the ground; the time dial uses t_event.

import { findTerritories, type HubInput, type LinkInput, type NodeInput, type RegionInput } from "../../web/node_modules/@shiftbloom-studio/webgl-voronoi3d/dist/index.js";
import { ENTITY_COLOR, EPISODE_COLOR, TRUST_COLOR } from "../../web/src/colors";
import type { Graph, GraphNode } from "../../web/src/types";

export interface CanopyData {
  regions: RegionInput[];
  nodes: NodeInput[];
  hubs: HubInput[];
  links: LinkInput[];
  /** Earliest and latest t of the nodes (ms), for the time dial; null when no node has a time. */
  range: [number, number] | null;
}

/** At most this many named topics per scope; smaller clusters stay on the scope itself. */
const MAX_TOPICS = 7;
const MIN_TOPIC = 4;
const UNSCOPED = "unscoped";

const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);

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

export function toCanopy(graph: Graph): CanopyData {
  const notes = graph.nodes.filter((n) => n.type !== "entity");
  const entities = graph.nodes.filter((n) => n.type === "entity");
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const scopeOf = (n: GraphNode) => n.scope ?? UNSCOPED;

  // Topic clusters over the whole graph; entities may name them. Each scope then keeps its share of a cluster.
  const { territories, territoryOf } = findTerritories(
    graph.nodes.map((n) => ({ id: n.id, label: n.label, group: n.type === "entity" ? null : scopeOf(n), kind: n.type })),
    graph.edges.map((e) => ({ source: e.source, target: e.target, kind: e.kind, weight: e.weight })),
    { namesFrom: (n) => n.kind === "entity" },
  );
  const territoryName = new Map(territories.map((t) => [t.id, t.name]));

  const scopes = [...new Set(notes.map(scopeOf))].sort(byCodeUnit);
  const regions: RegionInput[] = [];
  /** scope -> territory id -> child region id */
  const topicOf = new Map<string, Map<number, string>>();
  for (const scope of scopes) {
    const mine = notes.filter((n) => scopeOf(n) === scope);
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
    }
    topicOf.set(scope, topics);
  }
  const place = (scope: string, id: string) => topicOf.get(scope)?.get(territoryOf.get(id) ?? -1) ?? regionId(scope);

  const nodes: NodeInput[] = notes.map((n) => {
    const region = place(scopeOf(n), n.id);
    if (n.type === "episode") return { id: n.id, region, label: n.label, shape: "diamond", color: EPISODE_COLOR, rank: 0.1, t: time(n) };
    return {
      id: n.id,
      region,
      label: n.label,
      shape: "leaf",
      color: TRUST_COLOR[n.trust ?? ""] ?? TRUST_COLOR.agent_inference,
      rank: Math.min(1, Math.max(0, n.importance)),
      t: time(n),
      state: n.status === "superseded" ? "fallen" : "normal",
    };
  });

  // Entities: shared by several scopes, a hub below ground; mentioned in one, a seed in its tuft.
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
    }
  }
  const hubs: HubInput[] = [];
  for (const n of entities) {
    const m = mentions.get(n.id);
    if (!m?.size) continue;
    const inScopes = [...m.keys()].sort(byCodeUnit);
    if (inScopes.length >= 2) hubs.push({ id: n.id, label: n.label, weight: Math.max(1, n.weight), regions: inScopes.map(regionId) });
    else nodes.push({ id: n.id, region: place(inScopes[0]!, n.id), label: n.label, shape: "seed", color: ENTITY_COLOR, rank: Math.min(1, Math.max(0, n.importance)), t: time(n) });
  }

  const known = new Set([...nodes.map((n) => n.id), ...hubs.map((h) => h.id)]);
  const links: LinkInput[] = graph.edges.filter((e) => known.has(e.source) && known.has(e.target)).map((e) => ({ source: e.source, target: e.target, kind: e.kind, weight: e.weight }));

  const times = nodes.map((n) => n.t).filter((t): t is number => t !== undefined);
  const range: [number, number] | null = times.length ? [Math.min(...times), Math.max(...times)] : null;
  return { regions, nodes, hubs, links, range };
}
