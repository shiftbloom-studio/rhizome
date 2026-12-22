// SPDX-License-Identifier: MIT
// The map of a large memory drawn from cells (web/src/cityData.ts): the marks add up to the notes, and
// opening a district neither loses a note someone asked for nor moves a scope or a topic.
import { describe, expect, it } from "vitest";
import { cityGraph, isCity, toCity, unitOf } from "../web/src/cityData";
import { readCity } from "../web/src/readings";
import type { GraphNode, MapCell } from "../web/src/types";

const NOW = Date.UTC(2026, 11, 17);

function cells(): MapCell[] {
  const out: MapCell[] = [];
  const cell = (over: Partial<MapCell>, notes: number, disputed: number): MapCell => ({
    id: "", parent: null, level: "scope", scope: "", label: "", ord: 0, site: [0, 0], notes, states: { active: notes - disputed, disputed }, sources: { tool: notes },
    ages: { month: 1, half: 9, year: 0, older: notes - 10 }, from: "2024-01-01T00:00:00.000Z", to: "2026-12-10T00:00:00.000Z", top: [], ...over,
  });
  for (const [i, scope] of ["project:a", "project:b"].entries()) {
    const n = i === 0 ? 900_000 : 100_000;
    out.push(cell({ id: `s/${scope}`, scope, label: scope, site: [i, 1], kinds: { fact: n } }, 2 * n, 4));
    for (const topic of ["e1", "~"]) {
      out.push(cell({ id: `t/${scope}/${topic}`, parent: `s/${scope}`, level: "topic", scope, topic, label: topic, kinds: { fact: n } }, n, 2));
      for (const kind of ["fact", "decision"]) out.push(cell({ id: `b/${scope}/${topic}/${kind}`, parent: `t/${scope}/${topic}`, level: "building", scope, topic, kind, label: kind }, n / 2, 1));
    }
  }
  return out;
}
const note = (id: string, scope: string, topic: string): GraphNode => ({
  id, type: "note", label: id, scope, topic, kind: "fact", trust: "tool", status: "active", importance: 0.5, agent: null, provider: null, t: "2026-12-01T00:00:00.000Z", weight: 1,
});

describe("a large memory's map", () => {
  it("draws marks that add up to every note and show a contradiction among half a million", () => {
    const all = cells();
    expect(isCity(all)).toBe(true);
    const marks = cityGraph(all, null, [], NOW).nodes;
    expect(marks.reduce((s, n) => s + n.stands!, 0)).toBe(2_000_000);
    expect(marks.length).toBeLessThanOrEqual(1.1 * (2_000_000 / unitOf(2_000_000)));
    expect(marks.filter((n) => n.status === "disputed")).toHaveLength(8);
  });

  it("keeps scopes and topics as they are when a district opens, and shows an asked-for note anywhere", () => {
    const all = cells();
    const asked = note("needle", "project:b", "e1");
    const closed = toCity(all, cityGraph(all, null, [], NOW), null);
    const graph = cityGraph(all, { scope: "project:a", graph: { nodes: [note("n1", "project:a", "e1")], edges: [], truncated: true } }, [asked], NOW);
    const open = toCity(all, graph, "project:a");
    expect(open.regions.filter((r) => !open.buildings.has(r.id))).toEqual(closed.regions);
    expect(open.nodes.find((n) => n.id === "needle")?.region).toBe("scope:project:b/e1");
    expect(open.nodes.find((n) => n.id === "n1")?.region).toBe("scope:project:a/e1#fact");
  });

  it("draws summaries on their own floor, and floors and ground together still add up", () => {
    const part = (notes: number) => ({ notes, states: { active: notes }, sources: { agent_inference: notes }, ages: { month: notes, half: 0, year: 0, older: 0 }, from: "2026-12-01T00:00:00.000Z", to: "2026-12-10T00:00:00.000Z" });
    const all = cells().map((c) => (c.level === "building" && c.scope === "project:a" ? { ...c, floors: { summary: part(30_000), statement: part(1) } } : c));
    const marks = cityGraph(all, null, [], NOW).nodes;
    const on = (floor?: string) => marks.filter((n) => n.floor === floor).reduce((s, n) => s + n.stands!, 0);
    expect(on("summary")).toBe(120_000);
    expect(on() + on("summary") + on("statement")).toBe(2_000_000);
  });

  it("names the few notes the person typed, also where they are too few for a mark", () => {
    const all = cells().map((c) => ({ ...c, said: { user: c.level === "scope" ? 3 : 0, file: 0, agent: c.notes - (c.level === "scope" ? 3 : 0) } }));
    const marks = cityGraph(all, null, [], NOW);
    const legend = readCity(marks, marks, all, "said", NOW).swatches.map((s) => [s.key, s.count, Boolean(s.about)]);
    expect(legend).toEqual([["said-user", 6, false], ["said-agent", 1_999_994, false]]);
  });
});
