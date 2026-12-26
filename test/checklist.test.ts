// SPDX-License-Identifier: MIT
// The holder's checklist: the four lists without a model, what settles a finding, and that nothing of
// it is left after forgetting or reaches an agent.
import { beforeEach, describe, expect, it } from "vitest";
import { abbreviations, explains, QUIET_MS } from "../src/checklist";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const all = { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] };
const me: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants: all };
const agent: Client = { id: "c1", userId: "u1", name: "claude", agent: "claude-code", provider: "anthropic", grants: all };
const shop = "project:shop";

let mo: MemoryObject;
let db: ReturnType<typeof fakeState>["db"];

beforeEach(async () => {
  const { state, db: d } = fakeState();
  db = d;
  mo = new MemoryObject(state as never, { ...fakeEnv(() => { throw new Error("no model may be called"); }).env, MODELS: "off", OPEN_LOOPS: "on" } as never);
  await mo.provision("u1");
});

const add = async (content: string, more: { kind?: "decision" | "fact"; by?: Client; tEvent?: number } = {}) =>
  (await mo.addNote(more.by ?? me, { scope: shop, content, kind: more.kind ?? "fact", trust: more.by ? "agent_inference" : "user_explicit", ...(more.tEvent ? { tEvent: more.tEvent } : {}) })).id;
const look = () => mo.checklist(me, shop)!.project!;
const refs = (list: "names" | "source" | "open" | "conflict") => look().lists[list].items.map((f) => `${f.kind}:${f.ref}`);

describe("the holder's checklist", () => {
  it("fills the four lists without a model", async () => {
    for (let i = 0; i < 5; i++) await add(`Order ${i} went through the ZKB export, NEVER by hand and never late, as JSON.`);
    const bare = await add("We ship on Tuesdays.", { kind: "decision" });
    await add("We use one warehouse because the second was half empty.", { kind: "decision" });
    const claim = await add("The carrier gives 12 percent off.", { by: agent });
    await mo.setReasons(me, await add("We stay with the carrier.", { kind: "decision" }), [claim]);
    const loop = mo.openLoop(agent, { scope: shop, content: "Ask the carrier about March." }).id;
    const a = await add("Returns are free."), b = await add("Returns cost 4 euros.");
    db.prepare("UPDATE items SET status = 'disputed' WHERE id IN (?, ?)").run(a, b);
    db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, 'contradicts', 1, 0)").run(a, b);

    expect(refs("names")).toEqual(["name:zkb"]);
    expect(refs("source")).toEqual([`why:${bare}`, `reported:${claim}`]);
    expect(refs("open")).toEqual([`loop:${loop}`]);
    expect(look().lists.conflict.items).toHaveLength(1);
    expect(look().finds).toMatchObject({ notes: 11, decisions: 3 });

    await mo.confirm(me, claim);
    await mo.confirm(me, a);
    expect(refs("source")).toEqual([`why:${bare}`]);
    expect(refs("conflict")).toEqual([]);
  });

  it("an answer becomes a typed note and settles the finding, until that note is forgotten", async () => {
    for (let i = 0; i < 5; i++) await add(`Order ${i} went through the ZKB export.`);
    const d = await add("We ship on Tuesdays.", { kind: "decision", by: agent });
    const loop = mo.openLoop(agent, { scope: shop, content: "Ask the carrier about March." }).id;
    const text = (r: unknown) => db.prepare("SELECT content, trust, origin FROM items WHERE id = ?").get((r as { note: string }).note);

    const named = await mo.settleFinding(me, shop, "name", "ZKB", { do: "answer", text: "the file our bank takes" });
    expect(text(named)).toEqual({ content: "ZKB: the file our bank takes", trust: "user_explicit", origin: "user" });
    const reason = await mo.settleFinding(me, shop, "why", d, { do: "answer", text: "The carrier picks up on Wednesdays." });
    const closed = await mo.settleFinding(me, shop, "loop", loop, { do: "answer", text: "They said yes." });
    expect(text(closed)).toMatchObject({ content: "Ask the carrier about March.\n\nThey said yes." });
    expect([...refs("names"), ...refs("source"), ...refs("open")]).toEqual([]);
    expect(await mo.settleFinding(me, shop, "loop", loop, { do: "hand" })).toMatchObject({ settled: false });

    await mo.forget(me, (named as { note: string }).note);
    await mo.forget(me, (reason as { note: string }).note);
    expect(refs("names")).toEqual(["name:zkb"]);
    expect(refs("source")).toEqual([`why:${d}`]);
  });

  it("set aside: listed for the person only, taken back, and gone with what it is about", async () => {
    const notes: string[] = [];
    for (let i = 0; i < 5; i++) notes.push(await add(`Order ${i} went through the ZKB export.`));
    const d = await add("We ship on Tuesdays.", { kind: "decision" });
    await mo.settleFinding(me, shop, "name", "zkb", { do: "dismiss", why: "Everyone in the shop knows" });
    await mo.settleFinding(me, shop, "why", d, { do: "hand" });
    expect([...refs("names"), ...refs("source")]).toEqual([]);
    expect(look().settled).toMatchObject([{ kind: "name", text: "ZKB", as: "dismissed", why: "Everyone in the shop knows" }, { kind: "why", ref: d, as: "handed" }]);

    // Not in the journal, not in an agent's export, and the activity log says nothing of it.
    expect(mo.dreams(me)).toEqual([]);
    expect(await mo.exportSection(agent, "dreams")).toMatchObject({ dreams: [] });
    expect((await mo.exportSection(me, "dreams") as { dreams: unknown[] }).dreams).toHaveLength(2);
    expect(JSON.stringify(await mo.exportSection(agent, "audit")).toLowerCase()).not.toMatch(/zkb|checklist|dismiss|"hand/);

    await mo.settleFinding(me, shop, "why", d, { do: "reopen" });
    expect(refs("source")).toEqual([`why:${d}`]);
    await mo.settleFinding(me, shop, "why", d, { do: "hand" });
    for (const id of [...notes, d]) await mo.forget(me, id);
    expect(db.prepare("SELECT COUNT(*) AS n FROM dream_changes").get()).toEqual({ n: 0 });
  });

  it("asks about a project nobody wrote about for a while, and only about projects", async () => {
    for (let i = 0; i < 3; i++) await add(`Old note ${i}.`, { tEvent: Date.now() - QUIET_MS - (i + 1) * 86_400_000 });
    expect(look().lists.open.items).toMatchObject([{ kind: "quiet", text: "Old note 0." }]);
    await mo.settleFinding(me, shop, "quiet", look().lists.open.items[0]!.ref, { do: "answer", text: "The shop is closed for the winter." });
    expect(refs("open")).toEqual([]);
    await mo.addNote(me, { scope: "profile", content: "I like tea.", kind: "fact", trust: "user_explicit" });
    expect(mo.checklist(me)!.projects).toEqual([shop]);
    expect(mo.checklist(me, "profile")).toBeNull();
    expect(await mo.settleFinding(me, "profile", "why", "x", { do: "hand" })).toBeNull();
  });

  it("a name whose last notes move to the profile leaves nothing on the project's checklist", async () => {
    const notes: string[] = [];
    for (let i = 0; i < 5; i++) notes.push(await add(`Order ${i} went through the ZKB export.`));
    await mo.settleFinding(me, shop, "name", "zkb", { do: "dismiss", why: "Everyone knows" });
    for (const id of notes) expect(await mo.moveToProfile(me, id)).toBeTruthy();
    expect(db.prepare("SELECT COUNT(*) AS n FROM dream_changes WHERE action = 'missing'").get()).toEqual({ n: 0 });
  });
});

describe("names", () => {
  it("tells an explanation from a mention", () => {
    for (const t of ["ZKB is the export for the bank", "ZKB (the bank's export)", "we call the export (ZKB) that", "ZKB: the export", "ZKB steht für Zahlungsdatei", "Die ZKB ist unsere Bankdatei"]) expect(explains(t, "zkb"), t).toBe(true);
    for (const t of ["ZKB is down again", "send it by ZKB", "the AZKB (old one)", "ZKB-Datei schicken"]) expect(explains(t, "zkb"), t).toBe(false);
    expect([...abbreviations(Array(5).fill("ZKB via https://x.test/QRS as PDF, NOT not")).keys()]).toEqual(["zkb"]);
  });
});
