// SPDX-License-Identifier: MIT
// Forgetting leaves no copy: notes Dreaming merged, the same words as a note and an atom, and what
// the answer, the receipt, the search index, the export and the write chain say afterwards.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { fakeEnv, fakeState } from "./support/fake-do";

let now = 0;
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const everything = { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] };
const client: Client = { id: "c1", userId: "u1", name: "ChatGPT", agent: "chatgpt", provider: "openai", grants: everything };
const code: Client = { ...client, id: "c2", name: "Claude Code", agent: "claude-code", provider: "anthropic" };

let db: ReturnType<typeof fakeState>["db"];
let mo: MemoryObject;
/** What the extraction takes from a conversation, by a word in it. */
let facts: Record<string, string>;

const all = (sql: string, ...args: string[]) => (db.prepare(sql).all(...args) as Record<string, unknown>[]).map((r) => ({ ...r }));
const background = async () => {
  for (let i = 0; i < 5; i++) {
    now += 5_000;
    await mo.alarm();
  }
};
/** Saves a conversation the extraction takes one note from, and answers both ids. */
const talk = async (word: string, statement: string) => {
  facts[word] = statement;
  const { id } = await mo.addEpisode(client, { scope: "profile", messages: [{ role: "user", content: `${word}, and that is all there is to say about it today.` }] });
  await background();
  return { episode: id, note: String(all("SELECT id FROM items WHERE kind = 'note' AND content = ?", statement)[0]!.id) };
};
/** What dreaming does with a merge its guards allowed. */
const merge = (keep: string, drop: string) => {
  const plan = { merge: [{ keep, drop: [drop], why: "Both say the same." }], supersede: [], rewrite: [], kind: [], rollups: [], rejected: [], ask: [] };
  now += 1_000;
  (mo as unknown as { applyDream(...a: unknown[]): unknown }).applyDream(plan, [keep, drop], "profile", "m", now);
};
const status = (id: string) => all("SELECT status FROM items WHERE id = ?", id)[0]?.status;
const sources = (id: string) => all("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from' ORDER BY dst", id).map((l) => l.dst);
const recall = async (query: string) => (await mo.recall(client, { query, scopes: ["profile"], rerank: false } as never)).items.map((i) => i.content);
/** Every table that holds this word, the search indexes included. */
const holding = (word: string) =>
  all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts_%' AND name NOT LIKE 'sqlite_%'")
    .map((t) => String(t.name))
    .filter((t) => (t.endsWith("_fts") ? all(`SELECT rowid FROM ${t} WHERE ${t} MATCH ?`, word).length > 0 : JSON.stringify(all(`SELECT * FROM ${t}`)).toLowerCase().includes(word.toLowerCase())));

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

describe("notes dreaming merged", () => {
  it("go with their own conversation, everywhere, and no undo brings them back", async () => {
    const a = await talk("ALPHA", "The user has a peanut allergy since childhood.");
    const b = await talk("BETA", "The user has a severe peanut allergy, diagnosed by Doctor Weber.");
    const trust = () => all("SELECT trust, confirmations FROM items WHERE id = ?", a.note);
    const before = trust();
    merge(a.note, b.note);
    const res = await mo.forget(client, b.episode);
    await background();
    expect(holding("Weber")).toEqual([]);
    expect(mo.dreams(client)).toEqual([]);
    expect(status(a.note)).toBe("active");
    expect(sources(a.note)).toEqual([a.episode]);
    expect(trust()).toEqual(before);
    // The receipt lists the merged note, and the chain still checks out.
    const receipt = (await mo.receipt(client, b.episode)) as unknown as { receipt: { refs: string[] } };
    expect(receipt.receipt.refs).toContain(`item:${b.note}`);
    expect(receipt.receipt.refs).not.toContain(`item:${a.note}`);
    expect(res.receipt!.rows).toBe(receipt.receipt.refs.length);
    expect(await mo.chainVerify(client)).toMatchObject({ ok: true });
    expect(JSON.stringify([mo.exportPage(client), await mo.exportSection(client, "dreams"), await mo.exportSection(client, "links")])).not.toContain(b.note);
  });

  it("stand for themselves again when the note they went into is the one to go", async () => {
    const a = await talk("ALPHA", "The user has a peanut allergy since childhood.");
    const b = await talk("BETA", "The user has a severe peanut allergy, diagnosed by Doctor Weber.");
    merge(a.note, b.note);
    await mo.forget(client, a.episode);
    await background();
    expect(holding("childhood")).toEqual([]);
    expect(status(b.note)).toBe("active");
    expect(sources(b.note)).toEqual([b.episode]);
    expect(await recall("peanut allergy")).toContain("The user has a severe peanut allergy, diagnosed by Doctor Weber.");
    await mo.forget(client, b.episode);
    expect(holding("Weber")).toEqual([]);
  });

  it("are told apart over several merges", async () => {
    const a = await talk("ALPHA", "The user rides a red bicycle to work.");
    const b = await talk("BETA", "The user rides a scarlet bicycle to work.");
    const c = await talk("GAMMA", "The user rides a crimson bicycle to work.");
    merge(b.note, c.note);
    merge(a.note, b.note);
    expect(sources(a.note)).toHaveLength(3);
    await mo.forget(client, b.episode);
    await background();
    expect(holding("scarlet")).toEqual([]);
    expect([status(a.note), status(c.note)]).toEqual(["active", "active"]);
    expect([sources(a.note), sources(c.note)]).toEqual([[a.episode], [c.episode]]);
    await mo.forget(client, c.episode);
    expect(holding("crimson")).toEqual([]);
    expect(status(a.note)).toBe("active");
  });

  it("do not come back as current when what they were merged into was replaced since", async () => {
    const a = await talk("ALPHA", "The user lives in Graz near the river.");
    const b = await talk("BETA", "The user lives in Graz close to the Mur.");
    const c = await talk("GAMMA", "The user moved to Vienna.");
    merge(a.note, b.note);
    (mo as unknown as { supersede(...x: unknown[]): void }).supersede(a.note, c.note, now);
    await mo.forget(client, a.episode);
    expect(holding("river")).toEqual([]);
    expect(all("SELECT status, superseded_by FROM items WHERE id = ?", b.note)).toEqual([{ status: "superseded", superseded_by: c.note }]);
  });

  it("are counted, by id, when they have no conversation of their own any more", async () => {
    const a = await talk("ALPHA", "The user has a peanut allergy since childhood.");
    const b = await talk("BETA", "The user has a severe peanut allergy, diagnosed by Doctor Weber.");
    merge(a.note, b.note);
    expect(mo.forgetLeftovers(client)).toEqual({ merged: [], current: [], unknown: [] });
    const lose = (e: string) => {
      db.prepare("DELETE FROM links WHERE dst = ?").run(e);
      db.prepare("DELETE FROM episodes WHERE id = ?").run(e);
    };
    lose(b.episode);
    expect(mo.forgetLeftovers(client)).toEqual({ merged: [b.note], current: [], unknown: [] });
    lose(a.episode);
    expect(mo.forgetLeftovers(client)).toEqual({ merged: [b.note], current: [a.note], unknown: [] });
    db.prepare("DELETE FROM dream_changes").run();
    expect(mo.forgetLeftovers(client).unknown).toEqual([b.note]);
    expect(all("SELECT id FROM items WHERE kind = 'note'")).toHaveLength(2);
  });
});

describe("the same words as a note and an atom", () => {
  const claim = "The shop closes on Mondays.";
  const record = async (transcript = true) => {
    const res = await mo.recordAtoms(code, { scope: "profile", sessionId: "s9", atoms: [{ claim, mode: "fact" }], ...(transcript ? { transcript: { text: "user: ok" } } : {}) } as never);
    await background();
    return (res as unknown as { atoms: { id: string }[] }).atoms[0]!.id;
  };
  const remember = async () => {
    const { id } = await mo.addNote(client, { scope: "profile", content: claim });
    await background();
    return id;
  };

  it("are named in the answer when they stay for another source", async () => {
    const { note, episode } = await talk("ALPHA", claim);
    const atom = await record();
    expect((await mo.forget(client, note)).still).toEqual([atom]);
    expect(await mo.forget(client, atom)).toEqual({ deleted: 1 });
    expect(await recall(claim)).not.toContain(claim);
    await mo.forget(client, episode);
    const again = await talk("BETA", claim);
    const second = await record();
    expect(await mo.forget(client, second)).toEqual({ deleted: 1, still: [again.note] });
    expect(await mo.forget({ ...client, grants: { ...everything, read: ["project:*"] } }, again.note)).not.toHaveProperty("still");
  });

  it("are one memory when the claim was recorded first and remembered after", async () => {
    const atom = await record(false);
    const note = await remember();
    expect(all("SELECT dst FROM atom_links WHERE src = ? AND rel = 'source'", atom)).toEqual([{ dst: note }]);
    expect(await mo.forget(client, note)).not.toHaveProperty("still");
    expect(holding("Mondays")).toEqual([]);
  });

  it("keep the conversation the claim was recorded from as a source of its own", async () => {
    const atom = await record();
    const note = await remember();
    expect((await mo.forget(client, note)).still).toEqual([atom]);
    expect(await recall("When does the shop close?")).toContain(claim);
  });
});
