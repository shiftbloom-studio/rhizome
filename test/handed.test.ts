// SPDX-License-Identifier: MIT
// Facts an agent hands in with its conversation (src/handed.ts): no model is asked, and what is stored
// already is only changed as far as the trust ladder and the agent's grants allow.
import { expect, it } from "vitest";
import { mcpResponse, type MemoryApi } from "../src/mcp";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const claude: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: { read: ["profile", "project:*"], write: ["profile", "project:*"] } };
const messages = [{ role: "user", content: "We deploy with Workers Builds from now on, no longer with Actions." }, { role: "assistant", content: "Noted, Workers Builds it is." }];

function setup(env: Record<string, string> = { INGESTION: "dreamer" }) {
  const { state, db } = fakeState();
  const fake = fakeEnv(() => "{}");
  const mo = new MemoryObject(state as never, Object.assign(fake.env, { RECORDS: "on", ...env }) as never);
  const call = async (name: string, args: Record<string, unknown>, client = claude) => {
    const res = await mcpResponse(mo as unknown as MemoryApi, client, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, "test", undefined, { records: true, handsIn: true });
    const { result } = (await res.json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, unknown> } };
    return { error: result.isError === true, text: result.content[0]!.text, ...(result.structuredContent as { id: string; facts_ask?: string; close?: { id: string; older: { id: string }[] }[] }) };
  };
  const status = (id: string) => (db.prepare("SELECT status FROM items WHERE id = ?").get(id) as { status: string } | undefined)?.status;
  const notes = () => db.prepare("SELECT content, status, trust, origin FROM items WHERE kind = 'note' ORDER BY rowid").all();
  const run = async () => {
    for (let i = 0; i < 5; i++) await mo.alarm();
  };
  return { mo, db, calls: fake.calls, call, status, notes, run, reads: () => db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'extract'").get() };
}

it("stores the facts an agent took from its conversation: filed, linked to what they change, and read by nobody else", async () => {
  const w = setup();
  const guess = await w.call("remember", { content: "The user deploys with GitHub Actions.", project: "website" });
  const said = await w.call("remember", { content: "The user deploys on Fridays only.", project: "website", said_by_user: true });
  const other = await w.call("remember", { content: "The user deploys the shop by hand.", project: "shop" });
  const saved = await w.call("save_conversation", {
    project: "website", messages,
    facts: [
      { content: "The user deploys with Workers Builds.", kind: "decision", trust: "user_explicit", relation: "update", older: guess.id, entities: [{ name: "Workers Builds", type: "tool" }], filed: { type: "state", category: "Deploy tool" } },
      { content: "The user deploys on any weekday.", relation: "update", older: said.id },
      { content: "The user deploys the shop with Workers Builds.", relation: "update", older: other.id },
    ],
  });
  expect(saved.error).toBe(false);
  expect(w.status(guess.id)).toBe("superseded");
  // A guess does not replace what the person said, and a note of another project is not touched.
  expect(w.status(said.id)).toBe("active");
  expect(w.status(other.id)).toBe("active");
  expect(saved).toMatchObject({ facts: { new: 1, update: 1, contradicts: 1, same: 0 }, unknown: [other.id] });
  expect(w.notes().slice(3)).toEqual([
    { content: "The user deploys with Workers Builds.", status: "active", trust: "user_explicit", origin: "extracted" },
    { content: "The user deploys on any weekday.", status: "disputed", trust: "agent_inference", origin: "extracted" },
    { content: "The user deploys the shop with Workers Builds.", status: "active", trust: "agent_inference", origin: "extracted" },
  ]);
  await w.run();
  expect(w.reads()).toEqual({ n: 0 });
  expect(w.calls).toEqual([]);
  expect((await w.mo.queryRecords(claude, { scopes: ["project:website"], category: "deploy tool" })).rows.map((r) => r.content)).toEqual(["The user deploys with Workers Builds."]);
});

it("takes the facts of a conversation saved before once, and only from the agent that saved it", async () => {
  const w = setup();
  const saved = await w.call("save_conversation", { project: "website", messages });
  expect(saved.text).toContain(`save_conversation again with id ${saved.id} and facts`);
  expect(saved.facts_ask).toContain(saved.id);
  expect(w.reads()).toEqual({ n: 1 });
  const facts = [{ content: "The user deploys with Workers Builds." }];
  expect((await w.call("save_conversation", { id: saved.id, facts }, { ...claude, id: "c2" })).error).toBe(true);
  // One wrong field: nothing is stored, and the answer names it.
  expect((await w.call("save_conversation", { id: saved.id, facts: [...facts, { content: "x", kind: "idea" }] })).text).toContain("facts[1].kind must be one of");
  expect(w.notes()).toEqual([]);
  expect(await w.call("save_conversation", { id: saved.id, facts })).toMatchObject({ error: false, scope: "project:website" });
  expect(w.db.prepare("SELECT scope FROM items WHERE kind = 'note'").all()).toEqual([{ scope: "project:website" }]);
  expect((await w.call("save_conversation", { id: saved.id, facts })).text).toContain("read it already");
  await w.run();
  expect(w.notes()).toHaveLength(1);
  expect(w.reads()).toEqual({ n: 0 });
  expect(w.calls).toEqual([]);
});

it("says what becomes of a conversation saved without facts, and promises a reading only when there is a job for it", async () => {
  const short = [{ role: "user", content: "Thanks!" }];
  const soon = "within a minute";
  const cases: [Record<string, string>, typeof messages, string, number][] = [
    [{}, messages, soon, 1],
    [{}, short, "it is too short", 0],
    [{ MODELS: "off" }, messages, "turned off here", 0],
    [{ MODELS: "off", INGESTION: "dreamer" }, messages, "turned off here", 0],
    [{ EXTRACTION: "off" }, messages, "turned off here", 0],
    [{ EXTRACTION_DAILY_LIMIT: "0" }, messages, "turned off here", 0],
    [{ DREAMERS: "only" }, messages, "It waits for a dreamer", 1],
    [{ INGESTION: "dreamer" }, messages, "Otherwise it waits for a dreamer", 1],
    [{ INGESTION: "dreamer" }, short, "it is too short", 0],
    [{ INGESTION: "dreamer", AI_BASE_URL: "https://chat.test/v1", AI_MODEL: "big" }, messages, "Otherwise a model reads it in about 15 minutes", 1],
  ];
  for (const [env, said, answer, n] of cases) {
    const w = setup(env);
    const saved = await w.call("save_conversation", { project: "website", messages: said });
    const at = JSON.stringify([env, said.length]);
    expect(saved.text, at).toContain(answer);
    if (answer !== soon) expect(saved.text, at).not.toContain(soon);
    expect(w.reads(), at).toEqual({ n });
    if (n) continue;
    // Nobody reads it, so the agent can: what it hands in is kept.
    expect(saved.facts_ask, at).toContain(saved.id);
    expect(await w.call("save_conversation", { id: saved.id, facts: [{ content: "The user deploys with Workers Builds." }] }), at).toMatchObject({ error: false });
    expect(w.notes(), at).toHaveLength(1);
  }
});

it("names older notes in the same words, and a second remember says how the new one relates to them", async () => {
  const w = setup();
  const old = await w.call("remember", { content: "The report is due in March." });
  const now = await w.call("remember", { content: "The report is due in April." });
  expect(now.close).toEqual([{ id: now.id, content: "The report is due in April.", older: [{ id: old.id, content: "The report is due in March." }] }]);
  const again = await w.call("remember", { content: "The report is due in April.", relation: "update", older: old.id });
  expect(again).toMatchObject({ id: now.id, relation: "update" });
  expect([w.status(old.id), w.status(now.id)]).toEqual(["superseded", "active"]);
  expect(w.notes()).toHaveLength(2);
  expect(w.calls).toEqual([]);
});

it("does not let a second call change whose words a note is, except when the person confirms it", async () => {
  const w = setup();
  // Nobody typed in this conversation: its facts are an agent's, also when they come later.
  const saved = await w.call("save_conversation", { project: "website", messages: [{ role: "assistant", content: "The nightly run finished and the report was written to the usual folder." }] });
  await w.call("save_conversation", { id: saved.id, facts: [{ content: "The report lands in the usual folder.", trust: "user_explicit", entities: [{ name: "Re\u200bport\u202e" }] }] });
  expect(w.notes().map((n) => (n as { trust: string }).trust)).toEqual(["agent_inference"]);
  expect(w.db.prepare("SELECT name FROM entities").all()).toEqual([{ name: "Report" }]);

  const old = await w.call("remember", { content: "The invoice is due in March.", said_by_user: true });
  const guess = await w.call("remember", { content: "The invoice is due in April." });
  const confirmed = await w.call("remember", { content: "The invoice is due in April.", said_by_user: true, relation: "update", older: old.id });
  expect(confirmed).toMatchObject({ id: guess.id, relation: "update" });
  expect([w.status(old.id), w.status(guess.id)]).toEqual(["superseded", "active"]);

  // What a tool said later does not replace an earlier guess: both stay, as the answer says.
  const tool = await w.mo.addNote(claude, { scope: "profile", content: "The printer stands on floor two.", trust: "tool", tEvent: Date.now() + 60_000 });
  const mine = await w.mo.addNote(claude, { scope: "profile", content: "The printer stands on floor three.", sorting: { relation: "update", older: tool.id, entities: [], record: null } });
  expect(mine.relation).toBe("contradicts");
  expect([w.status(tool.id), w.status(mine.id)]).toEqual(["active", "disputed"]);
});
