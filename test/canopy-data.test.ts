// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { regionId, scopeLabel, toCanopy } from "../web/src/canopyData";
import { flatTopic, smallGraph, T0, topicWithSubtopics } from "./support/memory-graph";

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
  // The snapshots were taken before buildings existed: below 12 notes in a topic nothing may change.
  const grove = ({ regions, nodes, hubs, links, range }: ReturnType<typeof toCanopy>) => ({ regions, nodes, hubs, links, range });

  it("draws the grove exactly as before when no topic reaches 12 notes", () => {
    expect(grove(toCanopy(smallGraph()))).toMatchSnapshot();
    expect(grove(toCanopy(flatTopic(["decision", "decision", "decision", "fact", "fact", "fact", "fact", "preference", "preference", "preference", "agent:codex"])))).toMatchSnapshot();
    expect(grove(toCanopy(topicWithSubtopics(["stripe", "invoices"], 5, 30)))).toMatchSnapshot();
  });
});
