// SPDX-License-Identifier: MIT
//
// The force-graph view settles its layout with 80 synchronous ticks on load, which grows with the node count. The
// explorer fetches up to 2000 notes for the grove; the force graph keeps what it was drawn with before: the 900
// most important notes, the 300 newest conversations, the entities those mention and the links among them.

import type { Graph, GraphNode } from "./types";

export const FORCE_NOTES = 900;

const newestFirst = (a: GraphNode, b: GraphNode) => (b.t ?? "").localeCompare(a.t ?? "");

/** The part of a graph the force-graph view draws; a graph within the limits comes back as it is. */
export function forceGraphSlice(graph: Graph, notes = FORCE_NOTES, conversations = Math.round(notes / 3)): Graph {
  const all = graph.nodes.filter((n) => n.type === "note");
  const episodes = graph.nodes.filter((n) => n.type === "episode");
  if (all.length <= notes && episodes.length <= conversations) return graph;
  // As the server orders them: importance, then the newest first.
  const kept = new Set([
    ...[...all].sort((a, b) => b.importance - a.importance || newestFirst(a, b)).slice(0, notes),
    ...[...episodes].sort(newestFirst).slice(0, conversations),
  ].map((n) => n.id));
  const mentioned = new Set<string>();
  for (const e of graph.edges) {
    if (kept.has(e.source)) mentioned.add(e.target);
    if (kept.has(e.target)) mentioned.add(e.source);
  }
  for (const n of graph.nodes) if (n.type === "entity" && mentioned.has(n.id)) kept.add(n.id);
  return {
    nodes: graph.nodes.filter((n) => kept.has(n.id)),
    edges: graph.edges.filter((e) => kept.has(e.source) && kept.has(e.target)),
    truncated: true,
  };
}
