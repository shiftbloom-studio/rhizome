// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { STORY_KINDS, storyOf } from "../web/src/story";
import type { Detail, Neighbour } from "../web/src/types";

const link = (id: string, kind: string, direction: "in" | "out"): Neighbour => ({ id, kind, direction, weight: 1, type: "note", label: `text of ${id}`, scope: "profile", status: null, trust: null });

describe("the story of a memory", () => {
  it("tells where it came from first, who was given it next, and what ended it last", () => {
    const detail: Extract<Detail, { type: "note" | "chunk" }> = {
      type: "note",
      item: { id: "n1", kind: "note", scope: "profile", content: "x", noteKind: "fact", trust: "agent_inference", agent: "scout", provider: "anthropic", episodeId: null, tEvent: "2026-06-01T00:00:00Z", status: "superseded", origin: "extracted", importance: 0.5, confirmations: 3, supersededBy: "n9" },
      neighbours: [link("n9", "supersedes", "in"), link("n0", "supersedes", "out"), link("ep1", "derived_from", "out"), link("n5", "similar", "out")],
      entities: [],
      accessCount: 0,
      deliveredTo: [{ agent: "cursor", provider: "openai", firstAt: "2026-06-02T00:00:00Z", lastAt: "2026-06-03T00:00:00Z", times: 2, correctedAt: null }],
    };
    const steps = storyOf(detail);
    expect(steps.map((s) => s.ref?.id ?? s.what)).toEqual(["ep1", "written down by scout (anthropic)", "n0", "said or confirmed again", "given to cursor (openai)", "n9"]);
    expect(steps.at(-1)).toMatchObject({ what: "replaced by", ended: true });
    expect(detail.neighbours.filter((n) => !STORY_KINDS.has(n.kind)).map((n) => n.id)).toEqual(["n5"]);
  });

  it("names the day and the cause when a decision was replaced", () => {
    const at = "2026-11-02T10:00:00Z";
    const steps = storyOf({
      type: "note",
      item: { id: "d1", kind: "note", scope: "profile", content: "x", noteKind: "decision", trust: "user_explicit", agent: "web", provider: "rhizome", episodeId: null, tEvent: "2026-09-14T00:00:00Z", status: "superseded", origin: "user", importance: 0.5, confirmations: 1, supersededBy: "d2" },
      neighbours: [{ ...link("d2", "supersedes", "in"), at }],
      entities: [],
      accessCount: 0,
      trail: [{ seq: 1, at, run: null, action: "reason", note: "d1", other: "r2", scope: "profile", reason: null, model: null, before: "old reason", after: "new reason", made: "d2", state: "accepted", undone_at: null, can_undo: false }],
    });
    expect(steps.slice(-2)).toMatchObject([
      { what: "a reason changed", when: at, ref: { id: "r2" } },
      { what: "replaced by", when: at, ref: { id: "d2" }, note: "you decided again after a reason changed" },
    ]);
  });
});
