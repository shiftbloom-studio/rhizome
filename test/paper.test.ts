// SPDX-License-Identifier: MIT
// A project as a page: what was replaced never stands among what holds, and nothing from outside the project slips in.
import { expect, it } from "vitest";
import { type PaperData, type PaperNote, paperOf } from "../web/src/paper";

const NOW = Date.parse("2026-12-22T00:00:00.000Z");
const note = (id: string, more: Partial<PaperNote> = {}): PaperNote => ({
  id, kind: "note", scope: "project:a", content: id, noteKind: "fact", trust: "user_explicit", agent: "x", tEvent: "2026-12-01T00:00:00.000Z",
  status: "active", author: null, saidBy: "user", supersededBy: null, validFrom: null, validTo: null, ...more,
});
const link = (src: string, kind: string, dst: string) => ({ src, dst, kind, at: "2026-12-10T00:00:00.000Z" });
const data: PaperData = {
  items: [
    note("decision", { noteKind: "decision" }),
    note("old decision", { noteKind: "decision", status: "superseded", supersededBy: "decision" }),
    note("ran out", { validTo: "2026-12-05T00:00:00.000Z" }),
    // Kept with both versions: only the current one is a reason. The other reason changed and was not looked at yet.
    note("kept v1", { status: "superseded", supersededBy: "kept v2" }), note("kept v2"),
    note("changed v1", { status: "superseded", supersededBy: "changed v2" }), note("changed v2"),
    note("secret", { scope: "profile" }), note("secret side", { scope: "project:b", status: "disputed" }), note("secret now", { scope: "profile" }),
    note("behind a wall", { scope: "project:walled" }),
    note("side", { status: "disputed" }), note("moved on", { status: "superseded", supersededBy: "secret now" }),
    note("wording", { status: "superseded", supersededBy: "kept v2" }),
    note("loop 1", { status: "superseded", supersededBy: "loop 2" }), note("loop 2", { status: "superseded", supersededBy: "loop 1" }),
  ],
  links: [
    link("kept v1", "supports", "decision"), link("kept v2", "supports", "decision"), link("changed v1", "supports", "decision"), link("secret", "supports", "decision"), link("ran out", "supports", "decision"), link("behind a wall", "supports", "decision"),
    link("side", "contradicts", "secret side"), link("kept v2", "reworded_from", "wording"),
  ],
  loops: [], questions: [], walls: [{ name: "w", scopes: ["project:walled"] }],
};

it("keeps what was replaced out of what holds, and other scopes out when asked", () => {
  const all = paperOf(data, "project:a", true, NOW);
  expect(all.decisions.map((d) => [d.note.id, d.reasons.map((r) => [r.note.id, r.holds, r.now?.id]), d.leftOut])).toEqual([
    ["decision", [["kept v2", true, undefined], ["changed v1", false, "changed v2"], ["secret", true, undefined], ["ran out", false, undefined]], 1],
  ]);
  expect(all.disputes.map((d) => [d.note.id, d.others.map((o) => o.id)])).toEqual([["side", ["secret side"]]]);
  expect(all.rest.flatMap((g) => g.notes.map((n) => n.id))).toEqual(["changed v2"]);
  expect(all.past.map((p) => [p.note.id, p.now?.id])).toEqual([["changed v1", "changed v2"], ["kept v1", "kept v2"], ["loop 1", undefined], ["loop 2", undefined], ["moved on", "secret now"], ["old decision", "decision"], ["ran out", undefined]]);
  expect(all).toMatchObject({ wordings: 1, current: 4, outside: 3 });

  const own = paperOf(data, "project:a", false, NOW);
  expect(JSON.stringify(own)).not.toContain('"content":"secret');
  expect(own.decisions[0]!.leftOut).toBe(2);
  expect(own.disputes[0]!.leftOut).toBe(1);
  expect(own.outside).toBe(3);
});
