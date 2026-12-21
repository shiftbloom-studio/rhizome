// SPDX-License-Identifier: MIT
// Reasons of decisions: one question when a reason is replaced or forgotten, Keep and Revise, and
// nothing left of a forgotten reason. No model answers anything here.
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const me: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };

let mo: MemoryObject;
let db: ReturnType<typeof fakeState>["db"];

beforeEach(async () => {
  const { state, db: d } = fakeState();
  db = d;
  mo = new MemoryObject(state as never, { ...fakeEnv(() => { throw new Error("no model may be called"); }).env, MODELS: "off" } as never);
  await mo.provision("u1");
});

const add = async (content: string, reasons?: string[], scope = "project:shop") =>
  (await mo.addNote(me, { scope, content, kind: reasons ? "decision" : "fact", trust: "user_explicit", ...(reasons ? { reasons } : {}) })).id;
type Inner = { supersede(a: string, b: string, now: number): void; merge(a: string, b: string, now: number): void };
const replace = (old: string, by: string) => (mo as unknown as Inner).supersede(old, by, Date.now());
const open = () => mo.dreams(me).filter((c) => c.state === "asked");
const links = (decision: string) => (db.prepare("SELECT src FROM links WHERE dst = ? AND kind = 'supports' ORDER BY rowid").all(decision) as { src: string }[]).map((r) => r.src);

describe("reasons of decisions", () => {
  it("asks once when a reason is replaced, also through several versions, and Keep settles it", async () => {
    const a = await add("The host costs 20 euros a month.");
    const d = await add("We stay with this host.", [a]);
    expect(open()).toEqual([]);
    const b = await add("The host costs 90 euros a month.");
    replace(a, b);
    expect(open()).toMatchObject([{ action: "reason", note: d, was: a, other: b, decision: "We stay with this host.", before: "The host costs 20 euros a month.", after: "The host costs 90 euros a month.", can_answer: true }]);
    const c = await add("The host costs 95 euros a month.");
    replace(b, c);
    expect(open()).toMatchObject([{ was: a, other: c }]);
    expect(mo.stats(me).questions).toBe(1);
    expect(await mo.answerReason(me, open()[0]!.seq, { answer: "keep" })).toEqual({ answered: true, note: d });
    expect(open()).toEqual([]);
    expect(links(d)).toEqual([a, c]);
    // The earlier version may go without a question: the decision was kept with the current one.
    await mo.forget(me, a);
    expect(open()).toEqual([]);
    // The next change of the reason asks again.
    replace(c, await add("The host closes in March."));
    expect(open()).toHaveLength(1);
  });

  it("forgetting a reason asks once and leaves none of its text, also in an open question", async () => {
    const a = await add("Zanzibar pricing is cheapest.");
    const b = await add("Our contract ends in May.");
    const d = await add("We sign for a year.", [a, b]);
    replace(a, await add("Another offer is cheapest."));
    expect(open()).toHaveLength(1);
    await mo.forget(me, a);
    await mo.forget(me, b);
    expect(open()).toMatchObject([{ note: d, other: null, before: null, after: null }]);
    const all = JSON.stringify([db.prepare("SELECT * FROM dream_changes").all(), db.prepare("SELECT * FROM audit").all(), db.prepare("SELECT content FROM items").all()]);
    expect(all).not.toContain("Zanzibar");
    expect(links(d)).toEqual([]);
    // Forgetting the decision takes the question along.
    await mo.forget(me, d);
    expect(db.prepare("SELECT COUNT(*) AS n FROM dream_changes").get()).toEqual({ n: 0 });
  });

  it("Revise puts new words in the decision's place, carries the reasons and asks what rests on it", async () => {
    const a = await add("The team is two people.");
    const d = await add("We work without tickets.", [a]);
    const e = await add("We need no board.", [d]);
    const b = await add("The team is nine people.");
    replace(a, b);
    const res = await mo.answerReason(me, open()[0]!.seq, { answer: "revise", content: "We use tickets." });
    const made = (res as { note: string }).note;
    expect(links(made)).toEqual([b]);
    expect(db.prepare("SELECT status, superseded_by FROM items WHERE id = ?").get(d)).toEqual({ status: "superseded", superseded_by: made });
    expect(db.prepare("SELECT note_kind, trust, scope FROM items WHERE id = ?").get(made)).toEqual({ note_kind: "decision", trust: "user_explicit", scope: "project:shop" });
    expect(open()).toMatchObject([{ note: e, was: d, other: made }]);
  });

  it("closes the question when the reason comes back, and merging equal notes asks nothing", async () => {
    const a = await add("Release on Fridays works.");
    const d = await add("We release on Fridays.", [a]);
    const b = await add("Release on Fridays fails.");
    replace(a, b);
    expect(open()).toHaveLength(1);
    await mo.forget(me, b);
    expect(open()).toEqual([]);
    const same = await add("Release on Fridays works!");
    (mo as unknown as Inner).merge(same, a, Date.now());
    expect(open()).toEqual([]);
    expect(links(d)).toEqual([same]);
    // Forgetting the note it lives on in is forgetting the reason.
    await mo.forget(me, a);
    expect(open()).toMatchObject([{ note: d, other: null }]);
  });

  it("proposes the notes an agent was given, and takes the reasons in a second call", async () => {
    const agent: Client = { ...me, id: "c1", agent: "claude", provider: "anthropic" };
    const price = await add("The Hetzner host costs 20 euros a month.");
    await add("Lunch is at noon.");
    const track = { conversation: "s1" };
    expect((await mo.addNote(agent, { scope: "project:shop", content: "Unrelated to anything given.", kind: "decision", track })).given).toBeUndefined();
    await mo.recall(agent, { query: "Hetzner host costs, lunch noon", scopes: ["project:shop"], track });
    const content = "We stay with the Hetzner host.";
    const first = await mo.addNote(agent, { scope: "project:shop", content, kind: "decision", track });
    expect(first.given).toEqual([{ id: price, content: "The Hetzner host costs 20 euros a month." }]);
    const second = await mo.addNote(agent, { scope: "project:shop", content, kind: "decision", track, reasons: [price] });
    expect(second.id).toBe(first.id);
    expect(links(first.id)).toEqual([price]);
  });

  it("keeps reasons a client may not read to itself", async () => {
    const secret = await add("The salary budget is 1.", undefined, "agent:hr");
    const d = await add("We hire one person.", [secret]);
    const shop: Client = { ...me, id: "c2", agent: "codex", grants: { read: ["project:*"], write: ["project:*"] } };
    replace(secret, await add("The salary budget is 2.", undefined, "agent:hr"));
    expect(mo.dreams(me).filter((c) => c.state === "asked")).toHaveLength(1);
    expect(mo.dreams(shop)).toEqual([]);
    expect(await mo.answerReason(shop, open()[0]!.seq, { answer: "keep" })).toBeNull();
    await expect(mo.addNote(shop, { scope: "project:shop", content: "x", kind: "decision", reasons: [secret] })).rejects.toThrow("reasons must be ids of notes");
    expect(((await mo.exportSection(shop, "dreams")) as { dreams: unknown[] }).dreams).toEqual([]);
    const mine = (await mo.exportSection(me, "links")) as { links: { src: string; dst: string; kind: string }[] };
    expect(mine.links).toContainEqual(expect.objectContaining({ src: secret, dst: d, kind: "supports" }));
    // Taking a reason out closes its question.
    expect(mo.setReasons(me, d, [])).toEqual({ id: d, reasons: [] });
    expect(open()).toEqual([]);
  });
});
