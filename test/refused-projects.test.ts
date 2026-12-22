// SPDX-License-Identifier: MIT
// What a call may not read stays out of every answer, over MCP and REST.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/auth";
import worker from "../src/index";
import { mcpResponse, type MemoryApi } from "../src/mcp";
import { MemoryObject } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { loadRegistry } from "../src/atoms";
import { fakeD1 } from "./support/fake-d1";
import { fakeEnv, fakeState } from "./support/fake-do";

const owner: Client = { id: "c-owner", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const SITE_ONLY = { read: ["profile", "project:site"], write: ["profile", "project:site"] };
const SECRET = "zebrafish";
const order = (says: string, value: string) => ({ says, when: [{ tool: "@shell", all: [{ path: "text", op: "contains", value }] }] });
const deploy = { tool_name: "Bash", tool_input: { command: "npx wrangler deploy" } };

let now = Date.UTC(2026, 10, 26, 9);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

interface Ids { note: string; loop: string; episode: string; atom: string }

/** A memory with the project "site" and, unless left out, the project "globex". */
async function world(globex: boolean) {
  now = Date.UTC(2026, 10, 26, 9);
  const d1 = fakeD1();
  d1.db.exec("INSERT INTO users (id, name, created_at) VALUES ('u1', 'Person', 0)");
  const fake = fakeEnv(() => JSON.stringify({ facts: [], entities: [] }));
  const flags = { STANDING_ORDERS: "on", OPEN_LOOPS: "on", ATOMS: "on", RECORDS: "on", LEDGER: "on", EXTRACTION: "off" };
  const mo = new MemoryObject(fakeState().state as never, { ...fake.env, ...flags } as never);
  const env = { ...fake.env, ...flags, CONTROL_DB: d1.binding, MEMORY: { idFromName: (n: string) => n, get: () => mo } };
  const fill = async (scope: string, word: string): Promise<Ids> => {
    const note = (await mo.addNote(owner, { scope, content: `The ${word} budget is 40,000 euros.`, kind: "fact", trust: "user_confirmed" })).id;
    const episode = (await mo.addEpisode(owner, { scope, messages: [{ role: "user", content: `We talked about the ${word} budget in euros.` }] })).id;
    mo.putBlock(owner, { scope, label: "summary", value: `All about the ${word} budget.` });
    const loop = mo.openLoop(owner, { scope, content: `Ask about the ${word} budget.` }).id;
    mo.addOrder(owner, { scope, rule: order(`No ${word} deploys.`, "wrangler deploy"), state: "active" });
    const claim = { claim: `The ${word} budget was approved.`, mode: "fact", source_kind: "told" };
    const res = await mo.recordAtoms(owner, { scope, atoms: [claim] });
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    return { note, episode, loop, atom: res.atoms[0]!.id };
  };
  await fill("project:site", "hosting");
  const ids = globex ? await fill("project:globex", SECRET) : null;
  for (let i = 0; i < 12; i++) {
    now += 5_000;
    await mo.alarm();
  }
  const { client, apiKey } = await createClient(env as never, { userId: "u1", name: "Site agent", agent: "site-agent", provider: "acme", grants: SITE_ONLY });
  const registry = (await loadRegistry(env as never)).registry;
  const mcp = async (as: Client, name: string, args: Record<string, unknown>) => {
    const msg = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
    return (await mcpResponse(mo as unknown as MemoryApi, as, msg, "test", undefined, { orders: true, loops: true, records: true, atoms: registry })).text();
  };
  const rest = async (method: string, path: string, body?: unknown, key = apiKey) => {
    const res = await worker.fetch(
      new Request(`https://memory.example.com/v1/memory${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }),
      env as never, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    return `${res.status} ${res.headers.get("etag") ?? ""} ${await res.text()}`;
  };
  return { mo, env, ids, client, mcp, rest };
}
type World = Awaited<ReturnType<typeof world>>;

/** Ids, hashes and durations differ from run to run. */
const plain = (s: string) => s.replace(/\b([a-z]+_)?[0-9a-z]{20,}\b/gi, "ID").replace(/"tookMs":\d+/g, "");

describe("a project outside the connection's grants", () => {
  let there: World;
  let absent: World;
  beforeAll(async () => {
    absent = await world(false);
    there = await world(true);
  });

  type Ask = (w: World, id: Ids) => Promise<string>;
  const tool = (name: string, args: Record<string, unknown> | ((id: Ids) => Record<string, unknown>)): Ask => (w, id) => w.mcp(w.client, name, typeof args === "function" ? args(id) : args);
  const http = (method: string, path: string | ((id: Ids) => string), body?: unknown): Ask => (w, id) => w.rest(method, typeof path === "function" ? path(id) : path, body);
  const cases: [string, Ask][] = [
    ["get_context", tool("get_context", { project: "globex" })],
    ["recall, named", tool("recall", { query: "budget euros", project: "globex" })],
    ["recall, open", tool("recall", { query: "budget euros" })],
    ["query_records", tool("query_records", { project: "globex" })],
    ["standing_orders", tool("standing_orders", { project: "globex" })],
    ["check_tool_call", tool("check_tool_call", { ...deploy, project: "globex" })],
    ["close_loop", tool("close_loop", (id) => ({ id: id.loop }))],
    ["remember with a reason", tool("remember", (id) => ({ content: "We go with it.", kind: "decision", reasons: [id.note] }))],
    ["record with a link", tool("record", (id) => ({ atoms: [{ claim: "It holds.", mode: "fact", source_kind: "told", links: [{ rel: "because", to: id.atom }] }] }))],
    ["forget a note", tool("forget", (id) => ({ id: id.note }))],
    ["forget an atom", tool("forget", (id) => ({ id: id.atom }))],
    ["forget a loop", tool("forget", (id) => ({ id: id.loop }))],
    ["DELETE /items/:id", http("DELETE", (id) => `/items/${id.episode}`)],
    ["POST /recall", http("POST", "/recall", { query: "budget euros", scopes: ["profile", "project:site", "project:globex"] })],
    ["GET /context", http("GET", "/context?project=globex")],
    ["GET /blocks", http("GET", "/blocks?project=globex")],
    ["GET /blocks/:label/versions", http("GET", "/blocks/summary/versions?project=globex")],
    ["GET /episodes", http("GET", "/episodes?project=globex")],
    ["GET /episodes/:id", http("GET", (id) => `/episodes/${id.episode}`)],
    ["GET /items/:id/receipt", http("GET", (id) => `/items/${id.note}/receipt`)],
    ["GET /export", http("GET", "/export")],
    ["GET /stats", http("GET", "/stats")],
    ["GET /orders", http("GET", "/orders?project=globex")],
    ["POST /orders/check", http("POST", "/orders/check?project=globex", deploy)],
  ];
  it.each(cases)("%s answers as if it did not exist", async (_name, ask) => {
    const got = await ask(there, there.ids!);
    expect(got).not.toContain(SECRET);
    expect(plain(got)).toBe(plain(await ask(absent, there.ids!)));
  });
});

describe("a project behind another wall than the conversation's", () => {
  const session = "sess-site";
  let w: World;
  let agent: Client;
  let key: string;
  beforeAll(async () => {
    w = await world(true);
    w.mo.setWall(owner, "site", ["project:site"]);
    w.mo.setWall(owner, "globex", ["project:globex"]);
    ({ client: agent, apiKey: key } = await createClient(w.env as never, { userId: "u1", name: "Cursor", agent: "cursor", provider: "cursor" }));
    expect(await w.mcp(agent, "get_context", { project: "site", conversation: session })).toContain("No hosting deploys.");
  });

  it.each([
    ["get_context", {}],
    ["recall", { query: "budget euros" }],
    ["query_records", {}],
    ["standing_orders", {}],
  ])("%s says that it was left out, and nothing of it", async (name, args) => {
    const got = await w.mcp(agent, name, { ...args, project: "globex", conversation: session });
    expect(got).not.toContain(SECRET);
    expect(got).toContain("Not searched: project:globex");
  });

  it("its orders still stop a call, without their words", async () => {
    const checked = await w.mcp(agent, "check_tool_call", { ...deploy, project: "globex", conversation: session });
    const hook = (id: string) => w.rest("POST", "/orders/check?project=globex", { ...deploy, session_id: id }, key);
    const hooked = await hook(session);
    for (const got of [checked, hooked]) {
      expect(got).toContain("deny");
      expect(got).not.toContain(SECRET);
      expect(got).not.toContain("ord_");
    }
    // A conversation of its own is told which rule it is.
    expect(await hook("sess-globex")).toContain(SECRET);
    expect(w.mo.listStrikes(owner)).toHaveLength(3);
  });

  it("counts orders as given: a conversation told one project's gets none of the other's", async () => {
    expect(await w.mcp(agent, "standing_orders", { project: "globex", conversation: "sess-new" })).toContain(SECRET);
    expect(await w.mcp(agent, "standing_orders", { project: "site", conversation: "sess-new" })).not.toContain("hosting");
  });
});
