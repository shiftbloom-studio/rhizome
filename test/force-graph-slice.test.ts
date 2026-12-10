// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { forceGraphSlice } from "../web/src/forceGraphSlice";
import type { Graph, GraphNode } from "../web/src/types";
import { entity, node } from "./support/memory-graph";

/** `notes` notes of rising importance, `episodes` conversations a day apart, each note mentioning one of two entities. */
function graph(notes: number, episodes: number): Graph {
  const nodes: GraphNode[] = [entity("kept"), entity("dropped")];
  const edges: Graph["edges"] = [];
  for (let i = 0; i < notes; i++) {
    nodes.push(node(`n${i}`, { importance: i / notes, t: new Date(Date.UTC(2026, 0, 1) + i * 6e4).toISOString() }));
    // Only the least important note mentions "dropped".
    edges.push({ source: `n${i}`, target: i === 0 ? "ent:dropped" : "ent:kept", kind: "mentions", weight: 0.5 });
    if (i > 0) edges.push({ source: `n${i}`, target: `n${i - 1}`, kind: "similar", weight: 0.8 });
  }
  for (let i = 0; i < episodes; i++) nodes.push(node(`e${i}`, { type: "episode", kind: "episode", trust: null, t: new Date(Date.UTC(2026, 0, 1) + i * 864e5).toISOString() }));
  return { nodes, edges, truncated: false };
}

describe("forceGraphSlice", () => {
  it("leaves a graph within 900 notes and 300 conversations as it is", () => {
    const g = graph(900, 300);
    expect(forceGraphSlice(g)).toBe(g);
  });

  it("keeps the 900 most important notes, the 300 newest conversations, the entities they mention and their links", () => {
    const g = graph(2000, 667);
    const s = forceGraphSlice(g);
    const ids = new Set(s.nodes.map((n) => n.id));
    const notes = s.nodes.filter((n) => n.type === "note");
    expect(notes).toHaveLength(900);
    expect(Math.min(...notes.map((n) => Number(n.id.slice(1))))).toBe(1100);
    const episodes = s.nodes.filter((n) => n.type === "episode").map((n) => Number(n.id.slice(1)));
    expect(episodes).toHaveLength(300);
    expect(Math.min(...episodes)).toBe(367);
    expect(ids.has("ent:kept")).toBe(true);
    expect(ids.has("ent:dropped")).toBe(false);
    for (const e of s.edges) expect(ids.has(e.source) && ids.has(e.target)).toBe(true);
    expect(s.edges).toHaveLength(900 + 899);
    expect(s.truncated).toBe(true);
  });
});
