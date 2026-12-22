// SPDX-License-Identifier: MIT
// What changed since a day: each change stands in one place, and nothing is called new because of a new wording.
import { expect, it } from "vitest";
import type { PaperData, PaperNote } from "../web/src/paper";
import { askAbout, changesIn, changesOf } from "../web/src/since";

const DAY = Date.parse("2026-12-10T23:59:59.999Z"), NOW = Date.parse("2026-12-22T00:00:00.000Z"), LATER = "2026-12-15T00:00:00.000Z";
const note = (id: string, more: Partial<PaperNote> = {}): PaperNote => ({
  id, kind: "note", scope: "project:a", content: id, noteKind: "fact", trust: "user_explicit", agent: "x", tEvent: "2026-12-01T00:00:00.000Z",
  status: "active", author: null, saidBy: "user", supersededBy: null, validFrom: null, validTo: null, expiredAt: null, ...more,
});
const gone = (id: string, by: string, more: Partial<PaperNote> = {}) => note(id, { status: "superseded", supersededBy: by, expiredAt: LATER, ...more });
const link = (src: string, kind: string, dst: string, at = LATER) => ({ src, dst, kind, at });
const data: PaperData = {
  items: [
    note("same"), note("new"), note("archived", { status: "archived" }), note("ran out", { validTo: "2026-12-12T00:00:00.000Z" }),
    gone("old", "now"), note("now"), gone("came and went", "now"),
    gone("old plan", "plan", { noteKind: "decision" }), note("plan", { noteKind: "decision" }), note("why"),
    // Reworded: the note keeps its id, the earlier wording is a row of its own. Then one that was reworded and replaced.
    gone("first words", "reworded"), note("reworded"), gone("words", "said"), gone("said", "final"), note("final"),
    gone("twin", "same"), gone("to profile", "private"), note("private", { scope: "profile" }),
    ...["a", "b", "c", "d"].map((id) => note(id, { status: "disputed" })),
    gone("long gone", "same", { expiredAt: "2026-12-05T00:00:00.000Z" }),
  ],
  links: [
    link("why", "supports", "plan"), link("reworded", "reworded_from", "first words"), link("said", "reworded_from", "words"), link("twin", "merged_into", "same"),
    link("a", "contradicts", "b"), link("c", "contradicts", "d", "2026-12-02T00:00:00.000Z"),
  ],
  loops: [
    { id: "l1", scope: "project:a", content: "", agent: "x", createdAt: LATER, dueAt: null, closedAt: null },
    { id: "l2", scope: "project:a", content: "", agent: "x", createdAt: "2026-12-01T00:00:00.000Z", dueAt: null, closedAt: LATER },
    { id: "l3", scope: "project:a", content: "", agent: "x", createdAt: "2026-12-01T00:00:00.000Z", dueAt: null, closedAt: null },
  ],
  questions: [], walls: [],
};
const then = new Set(["same", "ran out", "old", "old plan", "first words", "words", "twin", "to profile", "a", "b", "c", "d"]);

it("sorts every change into one place", () => {
  const c = changesOf(data, then, "project:a", false, DAY, NOW);
  expect(c.decided.map((d) => [d.note.id, d.before.map((n) => n.id), d.reasons.map((r) => r.note.id)])).toEqual([["plan", ["old plan"], ["why"]]]);
  expect(c.replaced.map((r) => [r.note.id, r.now?.id, r.leftOut]).sort()).toEqual([["old", "now", false], ["to profile", undefined, true], ["words", "final", false]]);
  expect(c.reworded.map((r) => [r.note.id, r.now.id])).toEqual([["first words", "reworded"]]);
  expect(c.added.flatMap((g) => g.notes.map((n) => n.id))).toEqual(["new"]);
  expect(c.ended.map((n) => n.id)).toEqual(["ran out"]);
  expect(c.disputes.map((d) => [d.note.id, d.others.map((o) => o.id)])).toEqual([["a", ["b"]]]);
  expect([c.opened, c.closed].map((l) => l.map((x) => x.id))).toEqual([["l1"], ["l2"]]);
  expect(c).toMatchObject({ merged: 1, asked: [] });
  expect(JSON.stringify(c)).not.toContain('"content":"private"');
  expect(changesOf(data, then, "project:a", true, DAY, NOW).replaced.find((r) => r.note.id === "to profile")!.now?.id).toBe("private");
});

it("asks the server about every note that may have stood on the day, and reads its address", () => {
  const asked = askAbout(data.items, "project:a", DAY);
  expect([...then].every((id) => asked.includes(id))).toBe(true);
  expect(asked).not.toContain("long gone");
  expect(changesIn("#changes=project%3Aa&since=2026-12-10")).toEqual({ scope: "project:a", day: "2026-12-10" });
  expect(changesIn("#changes=project%3Aa&since=nonsense")).toEqual({ scope: "project:a", day: null });
  expect(changesIn("#paper=project%3Aa")).toBeNull();
});
