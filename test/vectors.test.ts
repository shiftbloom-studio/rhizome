// SPDX-License-Identifier: MIT
// Vectors made outside the instance (INGESTION=dreamer, src/vectors.ts): only of the instance's own
// embedding model, only for what the sender may see, and stored as if the instance had made them.
import { expect, it, vi } from "vitest";
import worker from "../src/index";
import { MemoryObject } from "../src/memory-object";
import { CHECK_TEXTS, CHECK_VECTORS } from "../src/vectors";
import { fakeD1 } from "./support/fake-d1";
import { fakeEnv, fakeState } from "./support/fake-do";

const HOST = "https://memory.example.com";
const ADMIN = "admin-token-for-tests";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

const encoded = (v: ArrayLike<number>) => Buffer.from(new Float32Array(v).buffer).toString("base64");
const checks = CHECK_VECTORS.map((c) => encoded(new Int8Array(Buffer.from(c, "base64"))));
/** Any vector: another one for every text. */
const vectorOf = (text: string) => encoded(Array.from({ length: 1024 }, (_, i) => ((text.charCodeAt(i % text.length) * (i + 7)) % 31) - 15));

interface Texts {
  texts: { id: string; text: string }[];
  waiting: number;
  taken: number;
  ignored: string[];
  checks?: string[];
}

async function start() {
  const d1 = fakeD1();
  d1.db.exec("INSERT INTO users (id, name, created_at, email, stem_sub) VALUES ('u1', 'Person', 0, 'person@example.com', 's1')");
  const fake = fakeEnv(() => "{}");
  const env: Record<string, unknown> = { ...fake.env, CONTROL_DB: d1.binding, ADMIN_TOKEN: ADMIN, INGESTION: "dreamer", RECORDS: "on" };
  const { state, db } = fakeState();
  const mo = new MemoryObject(state as never, env as never);
  env.MEMORY = { idFromName: (n: string) => n, get: () => mo };
  const post = (path: string, body: unknown, key: string) =>
    worker.fetch(new Request(HOST + path, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body) }), env as never, ctx);
  const key = async (agent: string, grants?: unknown) => ((await (await post("/v1/admin/clients", { userId: "u1", agent, provider: "local", grants }, ADMIN)).json()) as { apiKey: string }).apiKey;
  const tool = async (k: string, name: string, args: unknown) =>
    ((await (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, k)).json()) as { result: { content: { text: string }[]; structuredContent: Record<string, unknown> } }).result;
  const vectors = async (k: string, body: unknown = {}) => {
    const res = await post("/v1/compute/vectors", body, k);
    return { status: res.status, ...((await res.json()) as Texts & { code?: string }) };
  };
  const run = async () => {
    for (let i = 0; i < 6; i++) await mo.alarm();
  };
  return { db, mo, fake, key, tool, vectors, run, stored: () => (db.prepare("SELECT COUNT(*) AS n FROM embeddings").get() as { n: number }).n };
}

const conversation = {
  project: "website",
  messages: [{ role: "user", content: "We deploy with Workers Builds from now on, no longer with Actions." }],
  facts: [{ content: "The user deploys with Workers Builds.", kind: "decision", trust: "user_explicit", filed: { type: "state", category: "deploy tool" } }],
};

it("takes the vectors of what an agent wrote with the ticket of its save, and of nothing else", async () => {
  const w = await start();
  const [mine, other] = [await w.key("claude-code"), await w.key("codex")];
  await w.tool(other, "remember", { content: "The shop closes on Mondays.", project: "website" });
  const saved = await w.tool(mine, "save_conversation", conversation);
  const ticket = /rzv_[0-9a-z]+_[0-9a-z]{32}/.exec(saved.content[0]!.text)![0];
  expect(saved.content[0]!.text).toContain(`${HOST}/v1/compute/embed.mjs`);
  // Clients that show the model only the structured result get the command too.
  expect(saved.structuredContent.vectors_ask).toContain(ticket);

  const asked = await w.vectors(ticket);
  expect(asked.checks).toEqual(CHECK_TEXTS);
  expect(asked.waiting).toBe(asked.texts.length);
  expect(asked.texts.map((t) => t.text)).toEqual(expect.arrayContaining(["The user deploys with Workers Builds.", "deploy tool"]));
  expect(JSON.stringify(asked.texts)).not.toContain("Mondays");

  // Another model, or the same one used in another way, is refused whole.
  const made = asked.texts.map((t) => ({ id: t.id, vector: vectorOf(t.text) }));
  expect(await w.vectors(ticket, { vectors: made, checks: CHECK_TEXTS.map(vectorOf) })).toMatchObject({ status: 422, code: "other_model" });
  expect((await w.vectors(ticket, { vectors: made })).status).toBe(400);
  expect(w.stored()).toBe(0);

  // The text of somebody else is not taken, also when its id is known.
  const all = await w.vectors(await w.key("dreamer", { read: [], write: [], compute: true }));
  const foreign = all.texts.find((t) => t.text.includes("Mondays"))!;
  const res = await w.vectors(ticket, { vectors: [...made, { id: foreign.id, vector: vectorOf(foreign.text) }], checks });
  expect(res).toMatchObject({ status: 200, taken: made.length, ignored: [foreign.id], texts: [], waiting: 0 });
  await w.run();
  // In the index, under the memory's own ids, and no model of the instance was asked for any of it.
  expect([...w.fake.vectors.keys()].sort()).toEqual((w.db.prepare("SELECT item_id FROM embeddings ORDER BY item_id").all() as { item_id: string }[]).map((r) => r.item_id));
  expect(w.fake.vectors.size).toBeGreaterThan(0);
  expect(w.fake.calls).toEqual([]);

  // Neither a memory key nor a ticket opens more than that, and an hour later the ticket is worth nothing.
  expect((await w.vectors(mine)).waiting).toBe(0);
  const later = Date.now() + 3_700_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  expect(await w.vectors(ticket)).toMatchObject({ status: 401, code: "bad_key" });
  clock.mockRestore();
});

it("keeps walls: a ticket covers the wall its conversation was saved in, an agent's key none", async () => {
  const w = await start();
  const mine = await w.key("claude-code");
  const save = async (project: string, content: string) => {
    const saved = await w.tool(mine, "save_conversation", { project, messages: [{ role: "user", content }], facts: [{ content, kind: "fact", trust: "user_explicit" }] });
    return /rzv_[0-9a-z]+_[0-9a-z]{32}/.exec(saved.content[0]!.text)![0];
  };
  const owner = { id: "explorer", userId: "u1", name: "Explorer", agent: "explorer", provider: "local", grants: { read: ["*"], write: ["*"] } } as never;
  w.mo.setWall(owner, "acme", ["project:acme"]);
  w.mo.setWall(owner, "globex", ["project:globex"]);
  const acme = await save("acme", "Acme pays in March.");
  await save("website", "The site moves in May.");
  const globex = await save("globex", "Globex pays in April.");
  const seen = async (k: string) => (await w.vectors(k)).texts.map((t) => t.text).join("\n");
  for (const [k, sees, not] of [[acme, ["Acme", "site"], ["Globex"]], [globex, ["Globex", "site"], ["Acme"]], [mine, ["site"], ["Acme", "Globex"]]] as const) {
    const texts = await seen(k);
    for (const s of sees) expect(texts).toContain(s);
    for (const s of not) expect(texts).not.toContain(s);
  }
  // A known id opens nothing either, and a dreamer does what is left out.
  const all = await w.vectors(await w.key("dreamer", { read: [], write: [], compute: true }));
  const foreign = all.texts.find((t) => t.text.includes("Acme"))!;
  expect(await w.vectors(globex, { vectors: [{ id: foreign.id, vector: vectorOf(foreign.text) }], checks })).toMatchObject({ taken: 0, ignored: [foreign.id] });
});

it("lets a dreamer work through everything that waits, and merges a repeated note as if the vector were its own", async () => {
  const w = await start();
  const [mine, dreamer] = [await w.key("claude-code"), await w.key("dreamer", { read: [], write: [], compute: true })];
  await w.tool(mine, "remember", { content: "The user prefers tabs.", project: "website" });
  await w.tool(mine, "remember", { content: "The user prefers tabs. ", project: "website", said_by_user: true });
  await w.tool(mine, "save_conversation", conversation);
  let next = await w.vectors(dreamer, { want: 2 });
  for (let i = 0; next.texts.length && i < 20; i++) next = await w.vectors(dreamer, { want: 2, vectors: next.texts.map((t) => ({ id: t.id, vector: vectorOf(t.text) })), checks });
  expect(next).toMatchObject({ waiting: 0, texts: [] });
  await w.run();
  expect(w.db.prepare("SELECT COUNT(*) AS n FROM outbox").get()).toEqual({ n: 0 });
  expect(w.db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind = 'note' AND status = 'active' AND content LIKE '%tabs%'").get()).toEqual({ n: 1 });
  expect(w.fake.calls).toEqual([]);
});
