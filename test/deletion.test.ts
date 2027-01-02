// SPDX-License-Identifier: MIT
// Deletion runs and the setting for equal words: the dry run is exact, the run deletes that list and
// nothing else, and no key reaches further than it may.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DryRun, RunResult, Selection } from "../src/deletion";
import { parseSelection } from "../src/deletion";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { fakeEnv, fakeState } from "./support/fake-do";

let now = 0;
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const everything = { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] };
const person: Client = { id: "web:u1", userId: "u1", name: "memory explorer", agent: "web", provider: "rhizome", grants: everything };
const admin: Client = { ...person, id: "admin:a1" };
const agent: Client = { id: "c1", userId: "u1", name: "ChatGPT", agent: "chatgpt", provider: "openai", grants: everything };
const code: Client = { ...agent, id: "c2", agent: "claude-code", provider: "anthropic" };

let db: ReturnType<typeof fakeState>["db"];
let mo: MemoryObject;
let facts: Record<string, string>;

const all = (sql: string, ...args: string[]) => (db.prepare(sql).all(...args) as Record<string, unknown>[]).map((r) => ({ ...r }));
const background = async () => {
  for (let i = 0; i < 5; i++) {
    now += 5_000;
    await mo.alarm();
  }
};
/** Saves a conversation the extraction takes one note from. */
const talk = async (word: string, statement: string, by = agent) => {
  facts[word] = statement;
  const { id } = await mo.addEpisode(by, { scope: "profile", messages: [{ role: "user", content: `${word}, and that is all there is to say about it today.` }] });
  await background();
  return { episode: id, note: String(all("SELECT id FROM items WHERE kind = 'note' AND content = ?", statement)[0]!.id) };
};
const merge = (keep: string, drop: string) => {
  now += 1_000;
  const plan = { merge: [{ keep, drop: [drop], why: "Both say the same." }], supersede: [], rewrite: [], kind: [], rollups: [], rejected: [], ask: [] };
  (mo.dreaming as unknown as { applyDream(...a: unknown[]): unknown }).applyDream(plan, [keep, drop], "profile", "m", now);
};
const note = async (content: string, scope = "profile", by = agent) => {
  now += 1_000;
  return (await mo.addNote(by, { scope, content, kind: "fact" } as never)).id;
};
const preview = async (select: Selection, equal: "keep" | "delete" = "keep", by = person, texts = true) => (await mo.deletionPreview(by, select, equal, texts)) as DryRun;
const run = async (d: DryRun, by = person) => (await mo.deletionRun(by, d.targets, d.equal, d.hash)) as RunResult & { error?: string };
const MEMORY = ["episodes", "items", "atoms", "loops", "blocks", "orders"] as const;
/** Every row of the memory by its id, to compare before and after. */
const ids = () => new Set(MEMORY.flatMap((t) => all(t === "blocks" ? "SELECT scope || char(10) || label AS id FROM blocks" : t === "items" ? "SELECT id FROM items WHERE kind = 'note'" : `SELECT id FROM ${t}`).map((r) => String(r.id))));
const dump = () => JSON.stringify([...MEMORY, "links", "dream_changes", "mentions", "entities", "jobs", "outbox", "chain", "atom_values", "vocab"].map((t) => all(`SELECT * FROM ${t}`).map((r) => ({ ...r, vec: undefined }))));
const holding = (word: string) =>
  all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts_%' AND name NOT LIKE 'sqlite_%'")
    .map((t) => String(t.name))
    .filter((t) => (t.endsWith("_fts") ? all(`SELECT rowid FROM ${t} WHERE ${t} MATCH ?`, word).length > 0 : JSON.stringify(all(`SELECT * FROM ${t}`)).toLowerCase().includes(word.toLowerCase())));
const byId = (d: DryRun) => Object.fromEntries([...d.goes, ...d.stays].map((x) => [x.id, x.why]));

beforeEach(() => {
  now = Date.UTC(2026, 11, 20, 9);
  facts = {};
  const state = fakeState();
  db = state.db;
  const { env } = fakeEnv((_model, system, user) => {
    if (system.startsWith("You keep a personal memory consistent")) return '{"results":[{"pair":0,"relation":"new"}]}';
    if (!system.startsWith("You extract long-term memory")) return "{}";
    const said = user.split("Messages:")[1]!;
    return JSON.stringify({
      facts: Object.entries(facts).filter(([word]) => said.includes(word)).map(([, statement]) => ({ statement, kind: "fact", scope: "profile", trust: "user_explicit", valid_from: null, valid_to: null, entities: [], relation: null, related: null })),
      entities: [],
    });
  });
  mo = new MemoryObject(state.state as never, { ...env, CONTROL_DB: fakeD1().binding, DREAMING: "off" } as never);
});

describe("a deletion run", () => {
  it("deletes what the dry run listed and nothing else, with one receipt, and only once", async () => {
    const a = await talk("ALPHA", "The user sees Doctor Weber every spring.");
    const b = await talk("BETA with Doctor Weber", "The user prefers tea over coffee.");
    const c = await talk("GAMMA", "The user has a yearly check in spring.");
    merge(c.note, a.note);
    await note("Dr. Weber moved to Graz.");
    const claim = await note("The user keeps a bicycle.");
    const loop = mo.openLoop(agent, { scope: "profile", content: "Call Doctor Weber back" }).id;
    const both = await note("The user knows both Webers from school.");
    await background();

    const before = ids();
    const was = dump();
    const d = await preview({ text: "doctor weber" });
    expect(dump()).toBe(was);
    expect(byId(d)).toMatchObject({ [a.note]: "selected", [b.episode]: "selected", [b.note]: "goes_along", [loop]: "selected", [c.note]: "other_words" });
    expect(d.targets.map((t) => t.id)).not.toContain(a.episode);
    // Close to it, but only offered.
    expect((await preview({ text: "Weber" })).similar).toContainEqual(expect.objectContaining({ id: both, why: "longer_word" }));
    expect(d.goes.map((g) => g.id)).not.toContain(claim);

    const res = await run(d);
    const after = ids();
    expect([...before].filter((id) => !after.has(id)).sort()).toEqual(d.goes.map((g) => g.id).sort());
    expect([...after].filter((id) => !before.has(id))).toEqual([]);
    expect(res).toMatchObject({ repeated: false, counts: d.counts, receipt: true });
    expect(all("SELECT id FROM items WHERE content LIKE '%Doctor Weber%'")).toEqual([]);

    const { receipt } = (await mo.deletionRunReceipt(person, d.hash)) as unknown as { receipt: { refs: string[] } };
    for (const g of d.goes.filter((x) => x.kind === "note")) expect(receipt.refs).toContain(`item:${g.id}`);
    expect(await mo.chainVerify(person)).toMatchObject({ ok: true });

    // The answer got lost, so the script asks again.
    const left = dump();
    expect(await run(d)).toMatchObject({ repeated: true, counts: d.counts, deletedAt: res.deletedAt });
    expect(dump()).toBe(left);
    await background();
    expect(await run(d)).toMatchObject({ repeated: true, pending: { raw: 0, vectors: 0 } });
  });

  it("deletes nothing when something else would go or stay by now", async () => {
    const a = await talk("ALPHA", "The user lives in Linz.");
    const d = await preview({ conversations: [a.episode] });
    // Another agent says it too, so now the words would stay.
    await note("The user lives in Linz.", "project:home", code);
    const was = ids();
    expect(await run(d)).toMatchObject({ status: 409 });
    expect(ids()).toEqual(was);
    const again = await preview({ conversations: [a.episode] });
    expect(again.stays.map((s) => s.why)).toContain("same_words_elsewhere");
    expect(await run({ ...d, targets: [...again.targets, { kind: "note", id: a.note }], hash: again.hash })).toMatchObject({ status: 409 });
    expect(await run(again)).toMatchObject({ repeated: false });
  });

  it("deletes nothing that was changed after the dry run, and a summary written again is a new one", async () => {
    await note("The user keeps bees.");
    const summary = (value: string) => {
      now += 1_000;
      db.prepare("INSERT OR REPLACE INTO blocks (scope, label, value, char_limit, updated_at, updated_by) VALUES ('project:falcon', 'summary', ?, 2000, ?, 'c1')").run(value, now);
    };
    summary("Falcon is a boat.");
    const old = await preview({ scope: "project:falcon" });
    summary("Falcon is sold, keep the contract.");
    expect(await run(old)).toMatchObject({ status: 409 });
    expect(all("SELECT value FROM blocks")).toEqual([{ value: "Falcon is sold, keep the contract." }]);
    expect(await run(await preview({ scope: "project:falcon" }))).toMatchObject({ repeated: false });
    summary("Falcon is sold, keep the contract.");
    expect(await run(await preview({ scope: "project:falcon" }))).toMatchObject({ repeated: false });
    expect(all("SELECT value FROM blocks")).toEqual([]);

    const id = await note("The user has a cat.");
    const d = await preview({ text: "cat" });
    // Dreaming rewords a note in its place.
    db.prepare("UPDATE items SET content = 'The user has a dog.' WHERE id = ?").run(id);
    expect(await run(d)).toMatchObject({ status: 409 });
    expect(ids()).toContain(id);
  });

  it("keeps in small rounds what one large run keeps", async () => {
    const a = await talk("ALPHA", "The user rides a red bicycle.");
    await talk("BETA", "The user drinks tea.");
    // Another agent says it too, so it stays when the conversation goes.
    now += 1_000;
    await mo.addNote(code, { scope: "profile", content: "The user rides a red bicycle.", kind: "fact" } as never);
    await background();
    const whole = await preview({ agent: "chatgpt" });
    expect(whole.stays.map((s) => s.id)).toContain(a.note);
    for (let left = 1; left > 0; ) {
      const d = (await mo.deletionPreview(person, { agent: "chatgpt" }, "keep", true, 1)) as DryRun;
      expect(d.targets).toHaveLength(1);
      expect(d.goes.map((g) => g.id)).not.toContain(a.note);
      await run(d);
      left = d.left;
    }
    expect(ids()).toContain(a.note);
    expect((await preview({ agent: "chatgpt" })).targets).toEqual([]);
  });

  it("lists the summary reflection wrote, which goes with any note of its project", async () => {
    await note("The user has a cat.");
    db.prepare("INSERT INTO blocks (scope, label, value, char_limit, updated_at, updated_by) VALUES ('profile', 'summary', 'Has a cat.', 2000, 1, 'system:reflection')").run();
    const before = ids();
    const d = await preview({ text: "a cat" });
    expect(d.goes).toContainEqual(expect.objectContaining({ kind: "summary", why: "goes_along" }));
    await run(d);
    const after = ids();
    expect([...before].filter((id) => !after.has(id)).sort()).toEqual(d.goes.map((g) => g.id).sort());
  });

  it("empties a whole project, and names summaries and orders otherwise", async () => {
    await note("The Falcon budget is fixed.", "project:falcon");
    const other = await note("The user likes falcons.", "profile");
    mo.openLoop(agent, { scope: "project:falcon", content: "Ask about the paint" });
    db.prepare("INSERT INTO blocks (scope, label, value, char_limit, updated_at, updated_by) VALUES ('project:falcon', 'brief', 'Falcon is a boat.', 2000, 1, 'c1')").run();
    db.prepare("INSERT INTO orders (id, scope, says, action, rule, state, created_by, created_at, updated_at) VALUES ('o1', 'project:falcon', 'Never sink Falcon', 'deny', '{}', 'disabled', 'web:u1', 1, 1)").run();
    await background();
    const words = await preview({ text: "falcon" });
    expect(words.stays.filter((s) => s.why === "edit_by_hand").map((s) => s.kind).sort()).toEqual(["order", "summary"]);
    const d = await preview({ scope: "project:falcon" });
    expect(d.counts).toMatchObject({ note: 1, loop: 1, summary: 1, order: 1 });
    await run(d);
    for (const t of MEMORY.filter((x) => x !== "episodes")) expect(all(`SELECT 1 FROM ${t} WHERE scope = 'project:falcon'`)).toEqual([]);
    expect(ids()).toContain(other);
  });

  it("is for the person and an admin, who sees no text", async () => {
    await note("The user is allergic to nuts.");
    await expect(mo.deletionPreview(agent, { text: "nuts" })).rejects.toThrow("only the person or an admin");
    await expect(mo.deletionRun(agent, [], "keep", "x")).rejects.toThrow("only the person or an admin");
    const d = await preview({ text: "nuts" }, "keep", admin, false);
    expect(d.goes.length).toBeGreaterThan(0);
    expect(JSON.stringify(d)).not.toContain("allergic");
    await run(d, admin);
    expect(holding("allergic")).toEqual([]);
  });

  it("refuses a filter it does not know, instead of selecting more", () => {
    expect(() => parseSelection({ scope: "profile", before: "2026-01-01" })).toThrow("unknown filter: before");
    expect(() => parseSelection({})).toThrow("at least one filter");
    expect(() => parseSelection({ text: "-" })).toThrow("two letters");
  });
});

describe("the same words from another source", () => {
  const WORDS = "The user has a peanut allergy.";
  const setUp = async () => {
    const own = await note(WORDS, "project:a");
    const free = await note(WORDS, "project:b", code);
    const walled = await note(WORDS, "project:c", code);
    const shared = await note(WORDS, "project:d", code);
    const hidden = await note(WORDS, "agent:claude-code", code);
    mo.setWall(person, "work", ["project:c"]);
    db.prepare("INSERT INTO guests (share, guest, scope, starts_at, ends_at) VALUES ('s1', 'u2', 'project:d', 0, ?)").run(now + 1e9);
    return { own, free, walled, shared, hidden };
  };
  const notes = () => all("SELECT id FROM items WHERE kind = 'note' ORDER BY id").map((r) => String(r.id));

  it("stay unless the request says otherwise, and a key deletes them only where it may", async () => {
    const n = await setUp();
    const key: Client = { ...agent, grants: { read: ["profile", "project:*", "agent:self"], write: ["profile", "project:*", "agent:self"] } };
    const res = await mo.forget(key, n.own, "delete");
    expect(res.also).toContain(n.free);
    expect(notes()).toEqual([n.walled, n.shared, n.hidden].sort());
    expect(res.still).toEqual(expect.arrayContaining([n.walled, n.shared]));
    // It says that it did not look everywhere, and not what is there.
    expect(res.unchecked).toBe(true);
    expect(JSON.stringify(res)).not.toContain(n.hidden);
  });

  it("all go for the person, and the answer names them", async () => {
    const n = await setUp();
    expect((await mo.forget(person, n.own)).still).toEqual(expect.arrayContaining([n.free, n.walled, n.shared, n.hidden]));
    const res = await mo.forget(person, n.free, "delete");
    expect(res.also).toEqual(expect.arrayContaining([n.walled, n.shared, n.hidden]));
    expect(res.still).toBeUndefined();
    expect(holding("peanut")).toEqual([]);
    const receipt = (await mo.receipt(person, n.hidden)) as unknown as { receipt: { refs: string[] } };
    expect(receipt.receipt.refs).toEqual(expect.arrayContaining([n.free, n.walled].map((id) => `item:${id}`)));
  });

  it("go without the note they were merged into, when that one says it in other words", async () => {
    const a = await talk("ALPHA", "The user rides a red bicycle.");
    const b = await talk("BETA", "The user rides a scarlet bicycle.");
    merge(a.note, b.note);
    const said = await note("The user rides a scarlet bicycle.", "project:b", code);
    await mo.forget(person, said, "delete");
    await background();
    expect(notes()).toEqual([a.note]);
    expect(all("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from'", a.note)).toEqual([{ dst: a.episode }]);
  });
});
