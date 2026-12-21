// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { toCanopy } from "../web/src/canopyData";
import { lit, paint, READINGS, readGraph } from "../web/src/readings";
import { node, smallGraph, T0 } from "./support/memory-graph";

describe("readings of the grove", () => {
  const graph = smallGraph();
  graph.nodes.push(node("project:atlas/x", { scope: "project:atlas", status: "disputed", kind: "decision", agent: "scout", trust: "agent_inference", t: new Date(T0).toISOString() }));
  const now = T0 + 3 * 864e5;

  it("puts every node into exactly one class of every reading, and the legend counts them all", () => {
    for (const { id } of READINGS) {
      const r = readGraph(graph, id, now);
      // At a glance reads notes only.
      const count = id === "glance" ? graph.nodes.filter((n) => n.type === "note").length : graph.nodes.length;
      expect(r.keyOf.size).toBe(count);
      expect(r.swatches.reduce((sum, s) => sum + s.count, 0)).toBe(count);
      for (const key of r.keyOf.values()) expect(r.swatches.some((s) => s.key === key)).toBe(true);
    }
  });

  it("tells what the person typed from what an agent reported", () => {
    const notes = [node("typed", { said_by: "user" }), node("reported", { said_by: "agent", trust: "user_explicit" })];
    const r = readGraph({ ...graph, nodes: notes }, "said", now);
    expect(r.swatches.map((s) => s.label)).toEqual(["you typed it", "an agent reported it"]);
  });

  it("shows what needs a look at a glance: disputed first, conversations and entities left out", () => {
    const r = readGraph(graph, "glance", now);
    expect(r.swatches[0]).toMatchObject({ key: "disputed", count: 1 });
    expect(r.keyOf.get("project:atlas/5")).toBe("superseded");
    expect(graph.nodes.filter((n) => n.type !== "note").every((n) => !r.keyOf.has(n.id))).toBe(true);
  });

  it("names what needs a look first in the state reading", () => {
    const r = readGraph(graph, "state", now);
    expect(r.swatches[0]).toMatchObject({ key: "disputed", count: 1 });
    expect(r.keyOf.get("project:atlas/5")).toBe("superseded");
  });

  it("recolours without moving a node, and lights only what the legend and the search both pick", () => {
    const data = toCanopy(graph);
    const r = readGraph(graph, "author", now);
    const painted = paint(data.nodes, r);
    expect(painted.map((n) => [n.id, n.region, n.state])).toEqual(data.nodes.map((n) => [n.id, n.region, n.state]));
    const scout = new Set(["agent:scout"]);
    expect(lit(r, new Set(), null)).toBeNull();
    expect(lit(r, scout, null)).toEqual(new Set(["project:atlas/x"]));
    const hits = new Map([["project:atlas/x", 0.9], ["project:atlas/1", 0.4]]);
    expect(lit(r, new Set(), hits)).toBe(hits);
    expect(lit(r, scout, hits)).toEqual(new Map([["project:atlas/x", 0.9]]));
  });
});
