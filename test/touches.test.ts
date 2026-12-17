// SPDX-License-Identifier: MIT
// Touch log: reads, writes and changes of notes in order, with their context; forget takes them along.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EXTRACTION_PROMPT, RESOLVER_PROMPT } from "../src/intel";
import { pruneTouches, TOUCH_MAX_ROWS, TOUCH_TTL_MS } from "../src/touches";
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
  if (system === EXTRACTION_PROMPT) {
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
  return { text: body.result.content[0]!.text, corrections: body.result.structuredContent?.corrections };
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
const LOG = "SELECT t.seq, t.item_id, t.kind, c.agent, t.session, t.via FROM touches t LEFT JOIN contexts c ON c.id = t.context_id ORDER BY t.seq";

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

    const log = db.prepare(LOG).all() as Touch[];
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
    // Each distinct context is stored once.
    expect(db.prepare("SELECT agent, coarse FROM contexts WHERE agent = 'chatgpt'").all()).toEqual([{ agent: "chatgpt", coarse: "|chatgpt" }]);

    await tool(mo, claudeCode, "forget", { id: bun.id });
    expect(db.prepare("SELECT COUNT(*) AS n FROM touches WHERE item_id = ?").get(bun.id)).toEqual({ n: 0 });
    expect((db.prepare("SELECT COUNT(*) AS n FROM touches WHERE item_id = ?").get(pnpm.id) as { n: number }).n).toBeGreaterThan(0);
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
