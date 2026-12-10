// SPDX-License-Identifier: MIT
// Memory graphs for the explorer tests: a small one, topics with and without inner structure,
// and a large synthetic memory for timing.
import type { Graph, GraphEdge, GraphNode } from "../../web/src/types";

export const T0 = Date.parse("2026-06-01T00:00:00Z");

export function node(id: string, over: Partial<GraphNode> = {}): GraphNode {
  return { id, type: "note", label: id, scope: null, kind: "fact", trust: "user_explicit", status: "active", importance: 0.5, agent: null, provider: null, t: null, weight: 1, ...over };
}

export const entity = (name: string): GraphNode => node(`ent:${name}`, { type: "entity", label: name, kind: "tool", trust: null, status: null, weight: 4 });
const mention = (source: string, name: string): GraphEdge => ({ source, target: `ent:${name}`, kind: "mentions", weight: 1 });
const similar = (source: string, target: string): GraphEdge => ({ source, target, kind: "similar", weight: 0.8 });

/** Two scopes with a cluster each around an entity, plus one entity both scopes mention. */
export function smallGraph(): Graph {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  for (const [scope, topic] of [
    ["project:atlas", "billing"],
    ["agent:scout", "research"],
  ] as const) {
    for (let i = 0; i < 6; i++) {
      const id = `${scope}/${i}`;
      nodes.push(node(id, { scope, t: new Date(T0 + i * 864e5).toISOString(), status: i === 5 ? "superseded" : "active", importance: i / 5 }));
      edges.push(mention(id, topic));
      if (i > 0) edges.push(similar(id, `${scope}/${i - 1}`));
    }
    edges.push(mention(`${scope}/0`, "postgres"));
  }
  nodes.push(node("project:atlas/conv", { type: "episode", scope: "project:atlas", trust: null }));
  for (const e of ["billing", "research", "postgres"]) nodes.push(entity(e));
  return { nodes, edges, truncated: false };
}

/**
 * One topic in `project:atlas` without inner structure: every note is like every other and all mention
 * `billing`. `kinds` gives the kind of each note; an entry `agent:<name>` makes a conversation of that agent.
 */
export function flatTopic(kinds: string[], scope = "project:atlas"): Graph {
  const nodes: GraphNode[] = [entity("billing")];
  const edges: GraphEdge[] = [];
  kinds.forEach((kind, i) => {
    const id = `flat/${i}`;
    const agent = kind.startsWith("agent:") ? kind.slice(6) : null;
    nodes.push(agent ? node(id, { type: "episode", scope, kind: null, trust: null, agent, provider: "anthropic" }) : node(id, { scope, kind }));
    edges.push(mention(id, "billing"));
    for (let j = 0; j < i; j++) edges.push(similar(id, `flat/${j}`));
  });
  return { nodes, edges, truncated: false };
}

/**
 * A `billing` topic in `project:atlas` made of sub-topics (8 notes each, around their own entity, loosely tied
 * to the others), next to a larger memory in other scopes, so the topic stays one tuft on the grove. `second`
 * names an entity that all but one note of a sub-topic mention as well; `alias` lets a sub-topic mention another
 * entity instead of its own, so two sub-topics can share their best name.
 */
export function topicWithSubtopics(subs = ["stripe", "invoices", "refunds"], size = 8, background = 200, second: Record<string, string> = {}, alias: Record<string, string> = {}): Graph {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  subs.forEach((s, gi) => {
    for (let i = 0; i < size; i++) {
      const id = `atlas/${s}/${i}`;
      nodes.push(node(id, { scope: "project:atlas", t: new Date(T0 + (gi * size + i) * 36e5).toISOString() }));
      edges.push(mention(id, alias[s] ?? s), mention(id, "billing"));
      if (second[s] && i > 0) edges.push(mention(id, second[s]));
      if (i > 0) edges.push(similar(id, `atlas/${s}/${i - 1}`));
      if (i > 1) edges.push(similar(id, `atlas/${s}/${i - 2}`));
    }
    for (let k = 0; k < 2; k++) edges.push(similar(`atlas/${s}/${k}`, `atlas/${subs[(gi + 1) % subs.length]}/${(k * 3) % size}`));
  });
  for (const e of new Set([...subs.map((s) => alias[s] ?? s), ...Object.values(second), "billing"])) nodes.push(entity(e));
  for (let b = 0; b < background; b++) {
    const id = `bg/${b}`;
    nodes.push(node(id, { scope: `project:bg${b % 5}` }));
    edges.push(similar(id, `bg/${(b + 1) % background}`), similar(id, `bg/${(b + 7) % background}`));
  }
  return { nodes, edges, truncated: false };
}

/** Deterministic random numbers (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A large memory: `notes` notes and conversations over `scopes` scopes and `entities` entities. Each scope has
 * a few topics, each topic a few sub-topics around their own entities; some entities are shared across scopes.
 */
export function largeMemory({ notes = 5000, entities = 800, scopes = 20, seed = 7 } = {}): Graph {
  const rnd = random(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const kinds = ["decision", "preference", "fact", "learning", "note"];
  const agents = ["claude-code", "codex", "cursor"];
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const ents = Array.from({ length: entities }, (_, i) => `e${i}`);
  for (const e of ents) nodes.push(entity(e));
  // Each sub-topic owns a few entities; topics are groups of sub-topics.
  const subsPerScope = 12;
  const subtopics = scopes * subsPerScope;
  const own = (s: number) => [ents[(s * 3) % entities]!, ents[(s * 3 + 1) % entities]!, ents[(s * 3 + 2) % entities]!];
  const recent: string[][] = Array.from({ length: subtopics }, () => []);
  for (let i = 0; i < notes; i++) {
    const scope = Math.floor(rnd() * scopes);
    const sub = scope * subsPerScope + Math.floor(rnd() * subsPerScope);
    const topic = Math.floor((sub % subsPerScope) / 3);
    const id = `n${i}`;
    const episode = rnd() < 0.15;
    const t = new Date(T0 + Math.floor(rnd() * 400) * 864e5).toISOString();
    nodes.push(
      episode
        ? node(id, { type: "episode", scope: `project:p${scope}`, kind: null, trust: null, agent: pick(agents), provider: "anthropic", t })
        : node(id, { scope: `project:p${scope}`, kind: pick(kinds), importance: rnd(), t, status: rnd() < 0.05 ? "superseded" : "active" }),
    );
    for (const e of own(sub).filter(() => rnd() < 0.6)) edges.push(mention(id, e));
    // A topic-wide entity, and now and then one shared across the whole memory.
    if (rnd() < 0.5) edges.push(mention(id, ents[(scope * subsPerScope * 3 + topic * 7 + 1) % entities]!));
    if (rnd() < 0.05) edges.push(mention(id, pick(ents)));
    const near = recent[sub]!;
    for (const other of near.slice(-3)) if (rnd() < 0.7) edges.push(similar(id, other));
    const sibling = recent[scope * subsPerScope + topic * 3 + Math.floor(rnd() * 3)]!;
    if (sibling.length && rnd() < 0.3) edges.push(similar(id, pick(sibling)));
    near.push(id);
  }
  return { nodes, edges, truncated: false };
}
