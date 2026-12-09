// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { regionId, scopeLabel, toCanopy } from "../web/src/canopyData";
import type { Graph, GraphNode } from "../web/src/types";

const T0 = Date.parse("2026-06-01T00:00:00Z");

function node(id: string, over: Partial<GraphNode> = {}): GraphNode {
  return { id, type: "note", label: id, scope: null, kind: "fact", trust: "user_explicit", status: "active", importance: 0.5, agent: null, provider: null, t: null, weight: 1, ...over };
}

/** Two scopes with a cluster each around an entity, plus one entity both scopes mention. */
function graph(): Graph {
  const nodes: GraphNode[] = [];
  const edges: Graph["edges"] = [];
  for (const [scope, topic] of [
    ["project:atlas", "billing"],
    ["agent:scout", "research"],
  ] as const) {
    for (let i = 0; i < 6; i++) {
      const id = `${scope}/${i}`;
      nodes.push(node(id, { scope, t: new Date(T0 + i * 864e5).toISOString(), status: i === 5 ? "superseded" : "active", importance: i / 5 }));
      edges.push({ source: id, target: `ent:${topic}`, kind: "mentions", weight: 1 });
      if (i > 0) edges.push({ source: id, target: `${scope}/${i - 1}`, kind: "similar", weight: 0.8 });
    }
    edges.push({ source: `${scope}/0`, target: "ent:postgres", kind: "mentions", weight: 1 });
  }
  nodes.push(node("project:atlas/conv", { type: "episode", scope: "project:atlas", trust: null }));
  for (const e of ["billing", "research", "postgres"]) nodes.push(node(`ent:${e}`, { type: "entity", label: e, kind: "tool", trust: null, status: null, weight: 4 }));
  return { nodes, edges, truncated: false };
}

describe("toCanopy", () => {
  const data = toCanopy(graph());

  it("makes one region per scope, without the prefix and with its note count", () => {
    const tops = data.regions.filter((r) => !r.parent);
    expect(tops.map((r) => r.id)).toEqual([regionId("agent:scout"), regionId("project:atlas")]);
    expect(tops.map((r) => r.label)).toEqual(["scout", "atlas"]);
    expect(tops.find((r) => r.label === "atlas")?.caption).toBe("6 notes");
    expect(scopeLabel("profile")).toBe("profile");
  });

  it("keeps every region id unique and every node inside a known region", () => {
    const ids = data.regions.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const n of data.nodes) expect(ids).toContain(n.region);
  });

  it("turns notes into leaves, conversations into diamonds and replaced notes into fallen leaves", () => {
    const by = new Map(data.nodes.map((n) => [n.id, n]));
    expect(by.get("project:atlas/0")?.shape).toBe("leaf");
    expect(by.get("project:atlas/conv")?.shape).toBe("diamond");
    expect(by.get("project:atlas/5")?.state).toBe("fallen");
    expect(by.get("project:atlas/1")?.state).toBe("normal");
  });

  it("puts an entity several scopes share below ground and one scope's entity into its tuft", () => {
    expect(data.hubs.map((h) => h.id)).toEqual(["ent:postgres"]);
    expect(data.hubs[0]?.regions).toEqual([regionId("agent:scout"), regionId("project:atlas")]);
    expect(data.nodes.find((n) => n.id === "ent:billing")?.shape).toBe("seed");
  });

  it("keeps only links between things on the map and spans the time dial over the notes", () => {
    const known = new Set([...data.nodes.map((n) => n.id), ...data.hubs.map((h) => h.id)]);
    for (const l of data.links) expect(known.has(l.source) && known.has(l.target)).toBe(true);
    expect(data.range).toEqual([T0, T0 + 5 * 864e5]);
  });
});
