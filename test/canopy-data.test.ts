// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { type Building, describeBuilding, buildingForm, mergeSameName, type Plan, regionId, scopeLabel, standing, toCanopy } from "../web/src/canopyData";
import { toCanopy as toCanopyOnMain } from "./support/canopy-main";
import { flatTopic, largeMemory, node, smallGraph, T0, topicWithSubtopics } from "./support/memory-graph";

describe("toCanopy", () => {
  const data = toCanopy(smallGraph());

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

  it("finds the note that stands in a replaced note's place", () => {
    const old = (id: string) => ({ ...node(id), id, status: "superseded" as const });
    const edge = (source: string, target: string, kind: string) => ({ source, target, kind, weight: 1 });
    const now = { ...node("c"), id: "c" };
    // b took the place of a, and was merged into c.
    const edges = [edge("b", "a", "supersedes"), edge("b", "c", "merged_into")];
    expect(standing({ nodes: [old("a"), old("b"), now], edges }, "a")).toBe("c");
    expect(standing({ nodes: [old("a"), old("b"), now], edges }, "c")).toBe("c");
    expect(standing({ nodes: [old("a"), old("b")], edges }, "a")).toBeNull();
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

describe("toCanopy on a small memory", () => {
  // Below 12 notes and conversations in every topic nothing may change against origin/main's toCanopy
  // (test/support/canopy-main.ts): the same regions, and every node in the same region.
  const small = {
    "two scopes": smallGraph(),
    "eleven notes of three kinds": flatTopic(["decision", "decision", "decision", "fact", "fact", "fact", "fact", "preference", "preference", "preference", "agent:codex"]),
    "two sub-topics of five": topicWithSubtopics(["stripe", "invoices"], 5, 30),
  };

  for (const [name, graph] of Object.entries(small)) {
    it(`has no buildings and places every region and node as before: ${name}`, () => {
      const now = toCanopy(graph);
      const before = toCanopyOnMain(graph);
      expect(now.buildings.size).toBe(0);
      expect(now.regions.filter((r) => levelOf(now, r.id) > 2)).toEqual([]);
      expect(now.regions).toEqual(before.regions);
      expect(new Map(now.nodes.map((n) => [n.id, n.region]))).toEqual(new Map(before.nodes.map((n) => [n.id, n.region])));
      expect(now.hubs.map((h) => h.id)).toEqual(before.hubs.map((h) => h.id));
    });
  }
});

type Data = ReturnType<typeof toCanopy>;
const levelOf = (data: Data, id: string): number => {
  const parent = data.regions.find((r) => r.id === id)?.parent;
  return parent ? 1 + levelOf(data, parent) : 1;
};
const buildingsIn = (data: Data) => data.regions.filter((r) => levelOf(data, r.id) === 3);
/** Building label -> ids of the notes and conversations on it, sorted. */
function city(data: Data): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const b of buildingsIn(data)) out[b.label] = data.nodes.filter((n) => n.region === b.id && n.shape !== "seed").map((n) => n.id).sort();
  return out;
}
const kinds = (spec: Record<string, number>) => Object.entries(spec).flatMap(([k, n]) => Array<string>(n).fill(k));

describe("toCanopy buildings", () => {
  it("splits a large topic into sub-topics named after the entity they share most", () => {
    const data = toCanopy(topicWithSubtopics());
    const got = city(data);
    expect(Object.keys(got).sort()).toEqual(["invoices", "refunds", "stripe"]);
    for (const s of ["invoices", "refunds", "stripe"]) expect(got[s]).toEqual(Array.from({ length: 8 }, (_, i) => `atlas/${s}/${i}`).sort());
    const topic = data.regions.find((r) => r.id === buildingsIn(data)[0]!.parent)!;
    expect(topic.parent).toBe(regionId("project:atlas"));
    expect(data.buildings.get(buildingsIn(data)[0]!.id)).toMatchObject({ by: "topic", notes: 8, conversations: 0 });
  });

  it("puts a topic's entity into the building most of its mentions sit in, and a shared one on the topic", () => {
    const data = toCanopy(topicWithSubtopics());
    const region = (id: string) => data.regions.find((r) => r.id === data.nodes.find((n) => n.id === id)?.region);
    expect(region("ent:stripe")?.label).toBe("stripe");
    expect(region("ent:refunds")?.label).toBe("refunds");
    // billing is mentioned by every sub-topic alike.
    expect(levelOf(data, region("ent:billing")!.id)).toBe(2);
  });

  it("groups a topic without inner structure by kind, and conversations by agent", () => {
    const data = toCanopy(flatTopic(kinds({ decision: 6, fact: 5, preference: 3, learning: 2, "agent:codex": 3 })));
    const got = city(data);
    expect(Object.keys(got).sort()).toEqual(["codex", "decision", "fact", "preference"]);
    expect(got.codex).toEqual(["flat/16", "flat/17", "flat/18"]);
    // Two learnings are too few for a building: they stay on the topic.
    const topic = buildingsIn(data)[0]!.parent;
    expect(data.nodes.filter((n) => n.region === topic && n.shape === "leaf").map((n) => n.id)).toEqual(["flat/14", "flat/15"]);
    expect(data.buildings.get(buildingsIn(data).find((b) => b.label === "codex")!.id)).toMatchObject({ by: "agent", notes: 0, conversations: 3 });
    expect(data.buildings.get(buildingsIn(data).find((b) => b.label === "fact")!.id)).toMatchObject({ by: "kind", notes: 5 });
  });

  it("builds from 12 notes and conversations in a topic on, not below", () => {
    expect(buildingsIn(toCanopy(flatTopic(kinds({ decision: 6, fact: 5, "agent:codex": 1 }))))).toHaveLength(2);
    expect(buildingsIn(toCanopy(flatTopic(kinds({ decision: 6, fact: 5 }))))).toHaveLength(0);
  });

  it("keeps at most nine buildings per topic, the largest, and leaves the rest on the topic", () => {
    const spec = Object.fromEntries("abcdefghijk".split("").map((k, i) => [`kind-${k}`, i < 2 ? 4 : 3]));
    const data = toCanopy(flatTopic(kinds(spec)));
    const names = Object.keys(city(data)).sort();
    expect(names).toEqual(["kind-a", "kind-b", "kind-c", "kind-d", "kind-e", "kind-f", "kind-g", "kind-h", "kind-i"]);
    const topic = buildingsIn(data)[0]!.parent;
    expect(data.nodes.filter((n) => n.region === topic && n.shape === "leaf")).toHaveLength(6);
  });

  it("builds nothing when one building would hold the whole topic", () => {
    expect(buildingsIn(toCanopy(flatTopic(kinds({ fact: 14 }))))).toHaveLength(0);
  });

  it("never names a building like its topic or scope, and never twice in a topic", () => {
    const data = toCanopy(flatTopic(kinds({ billing: 4, atlas: 4, "project:atlas": 4, fact: 4 })));
    const names = buildingsIn(data).map((b) => b.label);
    expect(names.sort()).toEqual(["atlas 2", "billing 2", "fact", "project:atlas 2"]);
  });

  it("names a building after something other than its topic's own names when it can", () => {
    const data = toCanopy(topicWithSubtopics(undefined, 8, 200, { stripe: "webhooks", invoices: "pdf", refunds: "chargebacks" }));
    const topic = data.regions.find((r) => r.id === buildingsIn(data)[0]!.parent)!;
    const parts = topic.label.split(" · ");
    expect(parts.length).toBe(2);
    const names = buildingsIn(data).map((b) => b.label);
    expect(names.length).toBeGreaterThanOrEqual(2);
    for (const p of parts) expect(names).not.toContain(p);
  });

  it("makes sibling sub-topics with the same name one building instead of numbering them", () => {
    const plan = (key: string, names: string[], size: number): Plan => ({ key, names, by: "topic", members: Array.from({ length: size }, (_, i) => node(`${key}/${i}`)) });
    const naming = { taken: new Set(["cloudflare · dns", "project:atlas", "atlas"]), echoes: new Set(["cloudflare", "dns"]) };
    const merged = mergeSameName([plan("0", ["cloudflare", "dns"], 5), plan("1", ["tls", "cloudflare"], 4), plan("2", ["cloudflare", "dns"], 3), plan("3", ["cloudflare"], 3), plan("4", ["dns"], 3)], naming, 23);
    // 0, 2 and 3 have only the topic's own names and would all be called "cloudflare"; 1 avoids them with "tls".
    expect(merged.map((p) => [p.key, p.names[0], p.members.length])).toEqual([
      ["0", "cloudflare", 11],
      ["1", "tls", 4],
      ["4", "dns", 3],
    ]);
    // Merged into one building of the whole topic, the siblings say nothing: the topic has no sub-topics.
    expect(mergeSameName([plan("0", ["cloudflare"], 6), plan("1", ["cloudflare", "dns"], 6)], naming, 12)).toEqual([]);
    expect(mergeSameName([plan("0", ["cloudflare"], 6), plan("1", ["cloudflare", "dns"], 6)], naming, 14)).toHaveLength(1);
  });

  it("numbers no building whose siblings share its name", () => {
    // Two sub-topics that mention the same entity: one name, so no "billing 2"; all facts, so no kind buildings either.
    const same = toCanopy(topicWithSubtopics(["stripe", "stripe2"], 8, 200, {}, { stripe2: "stripe" }));
    expect(buildingsIn(same).filter((b) => b.parent?.startsWith(regionId("project:atlas")))).toEqual([]);
    // And as an invariant on the large memory (whose sub-topics have names of their own, so it held before too).
    const data = toCanopy(largeMemory());
    for (const b of buildingsIn(data)) {
      const base = b.label.replace(/ \d+$/, "");
      if (base !== b.label) expect(buildingsIn(data).some((o) => o.parent === b.parent && o.label === base)).toBe(false);
    }
  });

  it("gives a building a form where its content says something, and leaves the rest to its size", () => {
    const b = (over: Partial<Building>): Building => ({ topic: "t", by: "kind", notes: 4, conversations: 0, ...over });
    expect(buildingForm(b({ specific: "decision" }))).toBe("tower");
    expect(buildingForm(b({ specific: "preference" }))).toBe("house");
    expect(buildingForm(b({ by: "agent", specific: "codex", notes: 0, conversations: 8 }))).toBe("hall");
    expect(buildingForm(b({ by: "agent", specific: "codex", notes: 0, conversations: 5 }))).toBeUndefined();
    expect(buildingForm(b({ specific: "fact" }))).toBeUndefined();
    expect(buildingForm(b({ by: "topic", notes: 40 }))).toBeUndefined();
    const data = toCanopy(flatTopic(kinds({ decision: 6, fact: 5, preference: 3 })));
    const form = (label: string) => buildingsIn(data).find((r) => r.label === label)?.form;
    expect([form("decision"), form("preference"), form("fact")]).toEqual(["tower", "house", undefined]);
    expect(buildingsIn(data).find((r) => r.label === "fact")).not.toHaveProperty("form");
  });

  it("describes a building for its tooltip", () => {
    expect(describeBuilding({ topic: "t", by: "topic", notes: 8, conversations: 0 })).toEqual({ what: "sub-topic", count: "8 notes" });
    expect(describeBuilding({ topic: "t", by: "kind", notes: 1, conversations: 0 })).toEqual({ what: "notes of one kind", count: "1 note" });
    expect(describeBuilding({ topic: "t", by: "agent", notes: 0, conversations: 3 })).toEqual({ what: "conversations of one agent", count: "3 conversations" });
    expect(describeBuilding({ topic: "t", by: "topic", notes: 5, conversations: 1 }).count).toBe("5 notes, 1 conversation");
  });
});

describe("toCanopy on a large memory", () => {
  const graph = largeMemory();
  const started = performance.now();
  const data = toCanopy(graph);
  const took = performance.now() - started;

  // The bound guards against a blow-up on slow CI machines, not the budget: about 0.3 s on a desktop.
  it("builds the city of 5000 notes, 800 entities and 20 scopes in under 3 seconds", () => {
    console.info(`toCanopy on ${graph.nodes.length} nodes and ${graph.edges.length} edges: ${took.toFixed(0)} ms, ${buildingsIn(data).length} buildings`);
    expect(buildingsIn(data).length).toBeGreaterThan(20);
    expect(took).toBeLessThan(3000);
  });

  it("puts every node inside a known region and keeps the building limits", () => {
    const ids = new Set(data.regions.map((r) => r.id));
    expect(ids.size).toBe(data.regions.length);
    for (const n of data.nodes) expect(ids.has(n.region)).toBe(true);
    const byTopic = Map.groupBy(buildingsIn(data), (b) => b.parent!);
    for (const [topicId, list] of byTopic) {
      const topic = data.regions.find((r) => r.id === topicId)!;
      const scope = data.regions.find((r) => r.id === topic.parent)!;
      expect(list.length).toBeLessThanOrEqual(9);
      const names = list.map((b) => b.label);
      expect(new Set(names).size).toBe(names.length);
      expect(names).not.toContain(topic.label);
      expect(names).not.toContain(scope.label);
      const members = data.nodes.filter((n) => n.region === topicId || list.some((b) => b.id === n.region)).filter((n) => n.shape !== "seed");
      expect(members.length).toBeGreaterThanOrEqual(12);
      for (const b of list) expect(data.nodes.filter((n) => n.region === b.id && n.shape !== "seed").length).toBeGreaterThanOrEqual(3);
    }
  });

  it("gives the same city for the same graph", () => {
    expect(toCanopy(largeMemory())).toEqual(data);
  });

  it("does not need Map.groupBy, which older Safari lacks, and gives the same city without it", () => {
    const graph = largeMemory({ notes: 1500, entities: 300, scopes: 6 });
    const withIt = toCanopy(graph);
    const groupBy = Map.groupBy;
    try {
      // @ts-expect-error: removed for this test, as on Safari before 17.4
      delete Map.groupBy;
      expect(toCanopy(graph)).toEqual(withIt);
    } finally {
      Map.groupBy = groupBy;
    }
  });
});
