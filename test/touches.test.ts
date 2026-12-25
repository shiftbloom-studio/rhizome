// SPDX-License-Identifier: MIT
// Touch log: reads, writes and changes of notes in order, with their context; forget takes them along.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EXTRACTION_PROMPT, RESOLVER_PROMPT } from "../src/intel";
import { pruneTouches, starts, TOUCH_MAX_ROWS, TOUCH_TTL_MS } from "../src/touches";
import { mcpResponse, type MemoryApi } from "../src/mcp";
import { MemoryObject } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const claudeCode: Client = { id: "c-claude", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const chatgpt: Client = { id: "c-chatgpt", userId: "u1", name: "ChatGPT", agent: "chatgpt", provider: "openai", grants: DEFAULT_GRANTS };
const cursor: Client = { id: "c-cursor", userId: "u1", name: "Cursor", agent: "cursor", provider: "cursor", grants: DEFAULT_GRANTS };

const PNPM = "The user wants pnpm in every project.";
const BUN = "The user wants bun in every project.";

/** Extraction answers keyed by a marker in the episode. */
const EXTRACTIONS: Record<string, unknown> = {
  PNPM: { facts: [{ statement: PNPM, kind: "preference", scope: "profile", trust: "user_explicit", entities: [] }], entities: [] },
  BUN: { facts: [{ statement: BUN, kind: "preference", scope: "profile", trust: "user_explicit", relation: "update", related: 0, entities: [] }], entities: [] },
  ACME: { facts: [{ statement: "Acme deploys on Fridays.", kind: "fact", scope: "project", trust: "user_explicit", entities: [] }], entities: [] },
  GLOBEX: { facts: [{ statement: "Globex reviews every release.", kind: "fact", scope: "project", trust: "user_explicit", entities: [] }], entities: [] },
  MONDAY: { facts: [{ statement: "Acme deploys on Mondays.", kind: "fact", scope: "project", trust: "user_explicit", relation: "update", related: 0, entities: [] }], entities: [] },
};

function generate(_model: string, system: string, user: string): string {
  if (system.startsWith(EXTRACTION_PROMPT)) {
    const episode = user.split("\n\nRelated memory:")[0]!;
    const key = Object.keys(EXTRACTIONS).find((k) => episode.includes(k))!;
    return JSON.stringify(EXTRACTIONS[key]);
  }
  if (system === RESOLVER_PROMPT) return JSON.stringify({ results: [{ pair: 0, relation: "update" }] });
  return "";
}

let now = Date.UTC(2026, 10, 26, 9);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

type Body = { result: { content: { text: string }[]; structuredContent?: { corrections?: string[] } } };
let rpcId = 0;
async function tool(memory: MemoryObject, client: Client, name: string, args: Record<string, unknown>) {
  const res = await mcpResponse(memory as unknown as MemoryApi, client, { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, "test");
  const body = (await res.json()) as Body;
  const text = body.result.content[0]!.text;
  // get_context answers in text only.
  const told = /^Corrections to memory[\s\S]*?(?=\n\n|$)/.exec(text)?.[0].split("\n");
  return { text, corrections: body.result.structuredContent?.corrections ?? told };
}

async function settle(mo: MemoryObject) {
  for (let i = 0; i < 20; i++) {
    now += 5_000;
    await mo.alarm();
  }
}

async function say(mo: MemoryObject, client: Client, scope: string, content: string) {
  await mo.addEpisode(client, { scope, messages: [{ role: "user", content }] });
  await settle(mo);
}

function setup(ledger: string | undefined) {
  const s = fakeState();
  const fake = fakeEnv(generate);
  const mo = new MemoryObject(s.state as never, { ...fake.env, ...(ledger === undefined ? {} : { LEDGER: ledger }) } as never);
  return { mo, db: s.db };
}

type Touch = { seq: number; item_id: string; kind: string; agent: string | null; session: string | null; via: string | null };

describe("touch log", () => {
  beforeEach(() => {
    now = Date.UTC(2026, 10, 26, 9);
  });

  it("records writes, reads and changes in order, and forget removes a note's touches", async () => {
    const { mo, db } = setup(undefined);
    await say(mo, claudeCode, "profile", "PNPM for every project from now on, please");
    const pnpm = db.prepare("SELECT id FROM items WHERE kind = 'note' AND content = ?").get(PNPM) as { id: string };
    await tool(mo, chatgpt, "get_context", {});
    await tool(mo, cursor, "recall", { query: "which package manager pnpm" });
    await say(mo, claudeCode, "profile", "switching: BUN for every project from today on");
    const bun = db.prepare("SELECT id FROM items WHERE kind = 'note' AND content = ?").get(BUN) as { id: string };

    const log = db.prepare("SELECT seq, item_id, kind, agent, session, via FROM touches ORDER BY seq").all() as Touch[];
    const of = (id: string) => log.filter((t) => t.item_id === id).map((t) => [t.kind, t.agent, t.via]);
    expect(of(pnpm.id)).toEqual([
      ["write", "claude-code", "extracted"],
      ["read", "chatgpt", "context"],
      ["read", "cursor", "recall"],
      ["update", null, "superseded"],
    ]);
    expect(of(bun.id)[0]).toEqual(["write", "claude-code", "extracted"]);
    // The supersede comes after the new note is written: order across notes holds.
    const seqOf = (id: string, kind: string) => log.find((t) => t.item_id === id && t.kind === kind)!.seq;
    expect(seqOf(bun.id, "write")).toBeLessThan(seqOf(pnpm.id, "update"));
    // Bumping access counts is not a change.
    expect(log.filter((t) => t.kind === "update")).toHaveLength(1);

    await tool(mo, claudeCode, "forget", { id: bun.id });
    expect(db.prepare("SELECT COUNT(*) AS n FROM touches WHERE item_id = ?").get(bun.id)).toEqual({ n: 0 });
    expect((db.prepare("SELECT COUNT(*) AS n FROM touches WHERE item_id = ?").get(pnpm.id) as { n: number }).n).toBeGreaterThan(0);
  });

  it("lists each get_context call once with the notes it was given, without recall and without what was forgotten", async () => {
    const { mo } = setup(undefined);
    const me: Client = { ...claudeCode, id: "web:u1", agent: "web", provider: "rhizome" };
    const { id: pnpm } = await mo.addNote(claudeCode, { scope: "profile", content: PNPM, trust: "user_explicit" });
    const { id: acme } = await mo.addNote(claudeCode, { scope: "project:acme", content: "Acme deploys on Fridays.", trust: "user_explicit" });
    now += 1000;
    const at = now;
    await tool(mo, chatgpt, "get_context", { project: "acme" });
    now += 1000;
    await tool(mo, chatgpt, "recall", { query: "which package manager pnpm" });

    const { starts: [start], back } = mo.starts(me, 0);
    expect(back).toBeNull();
    expect(mo.starts(me, 0).starts).toHaveLength(1);
    expect(start).toMatchObject({ at, client: chatgpt.id });
    const given = () => mo.givenAt(me, chatgpt.id, at).map((n) => n.id);
    expect(given()).toHaveLength(start!.notes);
    expect(given()).toEqual(expect.arrayContaining([pnpm, acme]));
    // Read rights decide, and another connector was given nothing.
    expect(mo.givenAt({ ...me, grants: { read: ["profile"], write: [] } }, chatgpt.id, at).map((n) => n.scope)).not.toContain("project:acme");
    expect(mo.givenAt(me, cursor.id, at)).toEqual([]);

    await tool(mo, claudeCode, "forget", { id: pnpm });
    expect(given()).not.toContain(pnpm);
    expect(JSON.stringify(mo.givenAt(me, chatgpt.id, at))).not.toContain("pnpm");
  });

  it("says how far back the starts go when the log is too long to look through", () => {
    const { db } = setup(undefined);
    const sql = { exec: (q: string, ...a: unknown[]) => ({ toArray: () => db.prepare(q).all(...(a as never[])) }) } as never;
    const add = db.prepare("INSERT INTO touches (at, item_id, kind, scope, client_id, via) VALUES (?, ?, 'read', 'profile', 'c', 'context')");
    for (const at of [10, 20, 30]) for (const n of ["a", "b"]) add.run(at, n);
    // The fourth row back is half of the call at 20: that call is left out, not listed with one note.
    expect(starts(sql, 0, 3)).toEqual({ starts: [{ at: 30, client: "c", notes: 2 }], back: 21 });
    expect(starts(sql, 0).starts.map((s) => s.at)).toEqual([30, 20, 10]);
  });

  it("keeps the log bounded by age and by count", () => {
    const { mo, db } = setup(undefined);
    void mo;
    const add = db.prepare("INSERT INTO touches (seq, at, item_id, kind, scope) VALUES (?, ?, 'n', 'read', 'profile')");
    add.run(1, now - TOUCH_TTL_MS - 1);
    add.run(2, now);
    add.run(3 + TOUCH_MAX_ROWS, now);
    pruneTouches({ exec: (q: string, ...a: unknown[]) => db.prepare(q).run(...(a as never[])) } as never, now);
    expect((db.prepare("SELECT seq FROM touches ORDER BY seq").all() as { seq: number }[]).map((r) => r.seq)).toEqual([3 + TOUCH_MAX_ROWS]);
  });
});
