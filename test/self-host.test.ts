// SPDX-License-Identifier: MIT
// Self-hosting without Cloudflare: the Node stand-ins for D1, Durable Objects, R2,
// Vectorize and Workers AI, and the upgrade of a control database to stem sign-in.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { LocalAi } from "../src/node/ai";
import { LocalBucket } from "../src/node/blobs";
import { LocalD1 } from "../src/node/d1";
import { LocalNamespace } from "../src/node/durable";
import { LocalVectorIndex } from "../src/node/vectors";
import { embedText, fakeEnv } from "./support/fake-do";
import { fakeStem, stemEnv } from "./support/fake-stem";

const HOST = "https://memory.example.com";
const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url).href);
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rhizome-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("upgrade to stem", () => {
  // A control database as it is before stem: people with an email address, no stem_sub, keys in use.
  it("keeps every existing memory: migrate, first sign-in links by verified address, reconcile leaves the rest alone", async () => {
    const before = join(dir, "migrations-before");
    mkdirSync(before);
    for (const f of readdirSync(MIGRATIONS).filter((n) => n < "0005")) copyFileSync(join(MIGRATIONS, f), join(before, f));
    const control = new LocalD1(join(dir, "control.sqlite"));
    expect(control.migrate(before)).toEqual(["0001_init.sql", "0002_key_label_expiry.sql", "0003_user_email.sql", "0004_oauth.sql"]);
    const fake = fakeEnv(() => "{}");
    const stem = fakeStem();
    stem.orgs = [{ id: "org-1", name: "Studio", app: "rhizome" }];
    let env: Record<string, unknown> = {};
    const memory = new LocalNamespace(join(dir, "memory"), MemoryObject, () => env as never);
    try {
      env = { ...fake.env, ...stemEnv(stem), CONTROL_DB: control, MEMORY: memory, EXTRACTION: "off", ADMIN_TOKEN: "admin-token" };
      const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(HOST + path, init), env as never, ctx);

      // Today: two people created by hand, the owner with an agent key (made with the admin API, which works
      // the same before and after the migration).
      await control.prepare("INSERT INTO users (id, name, created_at, email) VALUES ('owner', 'Owner', 1, 'owner@example.com'), ('friend', 'Friend', 2, 'friend@example.com')").run();
      const key = (await (await call("/v1/admin/clients", { method: "POST", headers: { authorization: "Bearer admin-token" }, body: JSON.stringify({ userId: "owner", agent: "claude", provider: "anthropic" }) })).json()) as { apiKey: string };
      const auth = { authorization: `Bearer ${key.apiKey}`, "content-type": "application/json" };

      // The migration, as `npm run migrate` applies it before the deploy.
      expect(control.migrate(MIGRATIONS)).toEqual(["0005_stem.sql", "0006_stem_missing.sql", "0007_memory_pending.sql", "0008_admins.sql", "0009_user_deletion.sql", "0010_settings.sql", "0011_key_approval.sql", "0012_shares.sql"]);
      expect((await call("/v1/memory/notes", { method: "POST", headers: auth, body: JSON.stringify({ content: "Prefers tea to coffee.", kind: "preference" }) })).status).toBe(201);

      // Before the switch, the operator looks at preflight.
      stem.addMember("org-1", { id: "sub-owner", email: "Owner@Example.com", name: "Owner", email_verified: true });
      const pre = (await (await call("/v1/admin/stem/preflight", { headers: { authorization: "Bearer admin-token" } })).json()) as { people: { id: string; outcome: string }[] };
      expect(Object.fromEntries(pre.people.map((p) => [p.id, p.outcome]))).toEqual({ owner: "will-link", friend: "not-a-member" });

      // First sign-in with stem lands in the existing memory.
      const login = await call("/auth/login");
      const authorize = login.headers.get("location")!;
      const code = stem.authorize("sub-owner", authorize);
      const cb = await call(`/auth/callback?code=${code}&state=${new URL(authorize).searchParams.get("state")}`, { headers: { cookie: login.headers.getSetCookie()[0]!.split(";")[0]! } });
      expect(cb.status).toBe(303);
      const session = cb.headers.getSetCookie().find((c) => c.startsWith("__Host-rz_session="))!.split(";")[0]!;
      const me = (await (await call("/ui/api/me", { headers: { cookie: session } })).json()) as { userId: string; stats: { notes: number } };
      expect(me.userId).toBe("owner");
      expect(me.stats.notes).toBe(1);

      // The audit trail comes as a file, and the export is in the trail from then on.
      const trail = await call("/ui/api/audit/export", { headers: { cookie: session } });
      expect(trail.headers.get("content-disposition")).toMatch(/^attachment; filename="rhizome-audit-.+\.csv"$/);
      const lines = (await trail.text()).trim().split("\r\n");
      expect(lines[0]).toBe("seq,at,client,action,detail");
      expect(lines.length).toBeGreaterThan(1);
      const again = (await (await call("/ui/api/audit/export?format=jsonl", { headers: { cookie: session } })).text()).trim().split("\n").map((l) => JSON.parse(l) as { action: string; detail: { section?: string } | null });
      expect(again.some((a) => a.action === "export" && a.detail?.section === "audit")).toBe(true);

      // Reconcile: the friend is not in stem yet and has no stem_sub, so nothing happens to them.
      const r = (await (await call("/v1/admin/stem/sync", { method: "POST", headers: { authorization: "Bearer admin-token" } })).json()) as Record<string, unknown>;
      expect(r).toMatchObject({ created: 0, linked: 0, suspended: 0, restored: 0, complete: true });
      const users = control.db.prepare("SELECT id, stem_sub, suspended_at FROM users ORDER BY id").all();
      expect(users).toEqual([
        { id: "friend", stem_sub: null, suspended_at: null },
        { id: "owner", stem_sub: "sub-owner", suspended_at: null },
      ]);
      expect((await call("/v1/memory/me", { headers: auth })).status).toBe(200);
    } finally {
      memory.close();
      control.db.close();
    }
  });
});

describe("Node bindings", () => {
  it("D1: migrates once, binds, batches atomically", async () => {
    const d1 = new LocalD1(join(dir, "c.sqlite"));
    expect(d1.migrate(MIGRATIONS).length).toBeGreaterThan(0);
    expect(d1.migrate(MIGRATIONS)).toEqual([]);
    await d1.prepare("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)").bind("u1", "A", 1).run();
    expect(await d1.prepare("SELECT name FROM users WHERE id = ?").bind("u1").first("name")).toBe("A");
    await expect(
      d1.batch([d1.prepare("INSERT INTO users (id, name, created_at) VALUES ('u2', 'B', 1)"), d1.prepare("INSERT INTO users (id, name, created_at) VALUES ('u1', 'dup', 1)")]),
    ).rejects.toThrow();
    expect((await d1.prepare("SELECT id FROM users").all()).results).toHaveLength(1);
    d1.db.close();
  });

  it("R2: stores files and refuses keys outside its folder", async () => {
    const b = new LocalBucket(join(dir, "blobs"));
    await b.put("u1/e1.json", JSON.stringify({ a: 1 }));
    expect(await (await b.get("u1/e1.json"))!.json()).toEqual({ a: 1 });
    expect(await b.get("missing")).toBeNull();
    await expect(b.put("../escape", "x")).rejects.toThrow(/invalid/);
    await b.delete("u1/e1.json");
    expect(await b.get("u1/e1.json")).toBeNull();
  });

  it("R2: a key with a scope like project:atlas is a file on every system, and files of earlier versions are still found", async () => {
    const root = join(dir, "blobs-scope");
    const b = new LocalBucket(root);
    const key = "users/u1/project:atlas/episodes/2026-12/e1.json";
    await b.put(key, JSON.stringify({ a: 1 }));
    expect(await (await b.get(key))!.json()).toEqual({ a: 1 });
    expect(existsSync(join(root, "users", "u1", "project%3Aatlas", "episodes", "2026-12", "e1.json"))).toBe(true);
    // The escape character is encoded too, so two keys never share a file.
    await b.put("users/u1/project%3Aatlas/x.json", "other");
    expect(await (await b.get("users/u1/project%3Aatlas/x.json"))!.text()).toBe("other");
    expect(await b.get("users/u1/project:atlas/x.json")).toBeNull();
    await b.delete(key);
    expect(await b.get(key)).toBeNull();
    // Earlier versions wrote the key as it is. Windows never could, so there is nothing to find there.
    if (process.platform !== "win32") {
      const earlier = join(root, "users", "u1", "project:old", "e2.json");
      mkdirSync(dirname(earlier), { recursive: true });
      writeFileSync(earlier, "kept");
      expect(await (await b.get("users/u1/project:old/e2.json"))!.text()).toBe("kept");
      await b.delete("users/u1/project:old/e2.json");
      expect(existsSync(earlier)).toBe(false);
    }
  });

  it("Vectorize: cosine ranking within a namespace and scope filter", async () => {
    const v = new LocalVectorIndex(join(dir, "v.sqlite"));
    await v.upsert([
      { id: "a", values: [1, 0, 0], namespace: "u1", metadata: { scope: "profile", kind: "note" } },
      { id: "b", values: [0.9, 0.1, 0], namespace: "u1", metadata: { scope: "project:x", kind: "note" } },
      { id: "c", values: [1, 0, 0], namespace: "u2", metadata: { scope: "profile", kind: "note" } },
    ]);
    expect((await v.query([1, 0, 0], { topK: 5, namespace: "u1" })).matches.map((m) => m.id)).toEqual(["a", "b"]);
    expect((await v.query([1, 0, 0], { topK: 5, namespace: "u1", filter: { scope: { $in: ["project:x"] } } })).matches.map((m) => m.id)).toEqual(["b"]);
    await v.deleteByIds(["a"]);
    expect((await v.query([1, 0, 0], { namespace: "u1", filter: { scope: "profile" } })).matches).toEqual([]);
    v.close();
  });

  it("Fonts: serves the font CSS without the Cache API, as on Node", async () => {
    vi.stubGlobal("fetch", async () => new Response(`@font-face{src:url(https://cdn.fontshare.com/wf/x.woff2)}${" ".repeat(100)}`));
    const { fontCss } = await import("../src/fonts");
    const res = await fontCss({ waitUntil: () => {} });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("url(/fonts/fs/wf/x.woff2)");
    vi.unstubAllGlobals();
  });

  it("Workers AI: asks again without a chat field the server refuses, and remembers it only when that was the reason", async () => {
    const seen: string[] = [];
    let answer: (b: Record<string, unknown>) => Response = () => Response.json({});
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body)) as Record<string, unknown>;
      seen.push(["reasoning_effort", "response_format"].filter((k) => k in b).join("+"));
      return answer(b);
    });
    const ai = new LocalAi({ provider: "openai", baseUrl: "http://ai.local/v1" });
    const ask = () => ai.run("m", { messages: [{ role: "user", content: "JSON" }], reasoning_effort: "none", response_format: { type: "json_object" } });
    const ok = () => Response.json({ choices: [{ message: { content: "{}" } }] });
    answer = () => new Response("prompt too long", { status: 400 });
    await expect(ask()).rejects.toThrow(/HTTP 400 prompt too long/);
    answer = (b) => ("response_format" in b ? new Response("'response_format.type' must be 'json_schema'", { status: 400 }) : ok());
    expect(await ask()).toEqual({ response: "{}" });
    await ask();
    expect(seen).toEqual(["reasoning_effort+response_format", "", "reasoning_effort+response_format", "reasoning_effort", "reasoning_effort"]);
    vi.unstubAllGlobals();
  });

  it("Workers AI: maps embeddings, chat and rerank to an OpenAI-compatible server", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push(new URL(url).pathname);
      const b = JSON.parse(String(init.body)) as { input?: string[]; documents?: string[] };
      if (url.endsWith("/embeddings")) return Response.json({ data: b.input!.map((t, index) => ({ index, embedding: embedText(t) })).reverse() });
      if (url.endsWith("/rerank")) return Response.json({ results: [{ index: 1, relevance_score: 0.9 }] });
      return Response.json({ choices: [{ message: { content: "<think>plan</think>{\"ok\":true}" } }] });
    });
    const ai = new LocalAi({ provider: "openai", baseUrl: "http://ai.local/v1/", rerankUrl: "http://ai.local/v1/rerank" });
    const emb = (await ai.run("bge-m3", { text: ["one", "two"] })) as { data: number[][] };
    expect(emb.data[0]).toEqual(embedText("one"));
    expect(await ai.run("qwen", { messages: [{ role: "user", content: "hi" }] })).toEqual({ response: '{"ok":true}' });
    expect(await ai.run("rr", { query: "q", contexts: [{ text: "a" }, { text: "b" }] })).toEqual({ response: [{ id: 1, score: 0.9 }] });
    expect(seen).toEqual(["/v1/embeddings", "/v1/chat/completions", "/v1/rerank"]);
    await expect(new LocalAi({ provider: "openai", baseUrl: "http://ai.local/v1" }).run("rr", { query: "q", contexts: [] })).rejects.toThrow(/reranker/);
    vi.unstubAllGlobals();
  });

  it("Durable Objects: a MemoryObject on SQLite files keeps its memory across restarts", async () => {
    const fake = fakeEnv(() => "{}");
    const client: Client = { id: "c1", userId: "u1", name: "Claude", agent: "claude", provider: "anthropic", grants: { read: ["profile"], write: ["profile"] } };
    const env = { ...fake.env, EXTRACTION: "off" };
    const first = new LocalNamespace(join(dir, "memory"), MemoryObject, () => env as never);
    const stub = first.get(first.idFromName("user:u1"));
    const { id } = await stub.addNote(client, { scope: "profile", content: "The user prefers tabs over spaces.", kind: "preference" });
    first.close();

    const second = new LocalNamespace(join(dir, "memory"), MemoryObject, () => env as never);
    expect(await second.resumeAll()).toBe(1);
    const res = await second.get(second.idFromName("user:u1")).recall(client, { query: "tabs or spaces", scopes: ["profile"], rerank: false });
    expect(res.items.map((i) => i.id)).toContain(id);
    second.close();
  });
});
