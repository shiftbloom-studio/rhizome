// SPDX-License-Identifier: MIT
// Deleting a person's whole memory: confirmation, what goes, what stays (everyone else), the audit
// row that outlives the person, and a deletion that resumes after it was interrupted.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { MemoryObject, WIPE_BATCH } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { LocalBucket } from "../src/node/blobs";
import { LocalD1 } from "../src/node/d1";
import { LocalNamespace } from "../src/node/durable";
import { LocalVectorIndex } from "../src/node/vectors";
import { restore } from "../src/people";
import { LOOP_TOOLS, ORDER_TOOLS, RECORD_TOOLS, TOOLS } from "../src/mcp";
import { fakeEnv, fakeState } from "./support/fake-do";

const HOST = "https://memory.example.com";
const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url).href);
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const ADMIN = { authorization: "Bearer admin-token", "content-type": "application/json" };

let dir: string;
let control: LocalD1;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rhizome-"));
  control = new LocalD1(join(dir, "control.sqlite"));
  control.migrate(MIGRATIONS);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("whole-memory delete, self-hosted (Node stand-ins, no stem)", () => {
  it("asks for a typed confirmation, deletes one person everywhere, leaves the other alone and logs it", async () => {
    let env: Record<string, unknown> = {};
    const memory = new LocalNamespace(join(dir, "memory"), MemoryObject, () => env as never);
    const vectors = new LocalVectorIndex(join(dir, "vectors.sqlite"));
    try {
      env = { ...fakeEnv(() => "{}").env, EPISODES: new LocalBucket(join(dir, "episodes")), VECTORS: vectors, CONTROL_DB: control, MEMORY: memory, EXTRACTION: "off", ADMIN_TOKEN: "admin-token" };
      const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(HOST + path, init), env as never, ctx);
      await control.prepare("INSERT INTO users (id, name, created_at) VALUES ('ana', 'Ana', 1), ('ben', 'Ben', 2)").run();
      const key = async (userId: string) =>
        ((await (await call("/v1/admin/clients", { method: "POST", headers: ADMIN, body: JSON.stringify({ userId, agent: "claude", provider: "anthropic" }) })).json()) as { apiKey: string }).apiKey;
      const anaKey = { authorization: `Bearer ${await key("ana")}`, "content-type": "application/json" };
      const benKey = { authorization: `Bearer ${await key("ben")}`, "content-type": "application/json" };
      for (const [who, auth] of [["Ana", anaKey], ["Ben", benKey]] as const) {
        expect((await call("/v1/memory/episodes", { method: "POST", headers: auth, body: JSON.stringify({ text: `${who} plans the launch for the fourth.` }) })).status).toBe(201);
        expect((await call("/v1/memory/notes", { method: "POST", headers: auth, body: JSON.stringify({ content: `${who} prefers tea to coffee.`, kind: "preference" }) })).status).toBe(201);
      }
      const indexed = (ns: string) => vectors["db"].prepare("SELECT COUNT(*) AS n FROM vectors WHERE namespace = ?").get(ns) as { n: number };
      await vi.waitFor(() => expect(indexed("ana").n).toBeGreaterThan(1), { timeout: 5_000 });
      await vi.waitFor(() => expect(indexed("ben").n).toBeGreaterThan(1), { timeout: 5_000 });
      const benVectors = indexed("ben").n;
      expect(existsSync(join(dir, "episodes", "users", "ana"))).toBe(true);

      // Without a confirmation nothing happens: counts and the phrase to send.
      const preview = await call("/v1/admin/users/ana", { method: "DELETE", headers: ADMIN });
      expect(preview.status).toBe(200);
      const p = (await preview.json()) as { confirm: string; deletes: { conversations: number; notes: number }; stem?: string };
      expect(p.confirm).toBe("delete Ana");
      expect(p.deletes).toMatchObject({ conversations: 1, notes: 1 });
      expect(p.stem).toBeUndefined();
      expect(JSON.stringify(p)).not.toContain("tea");
      expect((await call("/v1/admin/users/ana", { method: "DELETE", headers: ADMIN, body: JSON.stringify({ confirm: "delete ana" }) })).status).toBe(400);
      expect((await call("/v1/memory/stats", { headers: anaKey })).status).toBe(200);

      // Only the admin path can delete: an agent's key, even one that reads and writes every scope, is refused
      // there, and no MCP tool reaches the deletion (forget takes one note or conversation by id).
      const everything = { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] };
      const wide = (await (await call("/v1/admin/clients", { method: "POST", headers: ADMIN, body: JSON.stringify({ userId: "ana", agent: "claude", provider: "anthropic", grants: everything }) })).json()) as { apiKey: string };
      for (const token of [wide.apiKey, anaKey.authorization.slice(7)]) {
        expect((await call("/v1/admin/users/ana", { method: "DELETE", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ confirm: "delete Ana" }) })).status).toBe(401);
      }
      expect([...TOOLS, ...ORDER_TOOLS, ...LOOP_TOOLS, ...RECORD_TOOLS].map((t) => t.name).filter((n) => /wipe|delete|user|admin/i.test(n))).toEqual([]);
      expect(control.db.prepare("SELECT deleting_at FROM users WHERE id = 'ana'").get()).toEqual({ deleting_at: null });

      const started = await call("/v1/admin/users/ana", { method: "DELETE", headers: ADMIN, body: JSON.stringify({ confirm: "delete Ana" }) });
      expect(started.status).toBe(202);
      // Suspended at once: the person's keys stop working while the deletion runs.
      expect((await call("/v1/memory/stats", { headers: anaKey })).status).toBe(403);
      await vi.waitFor(async () => expect(await (await call("/v1/admin/users/ana/deletion", { headers: ADMIN })).json()).toMatchObject({ state: "deleted" }), { timeout: 5_000 });

      // Ana is gone everywhere: row, clients and keys, raw copies, vectors, the memory's own storage.
      expect(control.db.prepare("SELECT id FROM users ORDER BY id").all()).toEqual([{ id: "ben" }]);
      expect(control.db.prepare("SELECT user_id FROM clients").all()).toEqual([{ user_id: "ben" }]);
      expect(control.db.prepare("SELECT COUNT(*) AS n FROM api_keys").get()).toEqual({ n: 1 });
      expect(existsSync(join(dir, "episodes", "users", "ana")) && readdirSync(join(dir, "episodes", "users", "ana"), { recursive: true }).some((f) => String(f).endsWith(".json"))).toBe(false);
      expect(indexed("ana").n).toBe(0);
      const anaStore = memory["live"].get("user:ana")!.storage.db;
      expect(anaStore.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != '_node_alarm'").all()).toEqual([]);
      expect((await call("/v1/admin/users/ana", { method: "DELETE", headers: ADMIN })).status).toBe(404);

      // Ben keeps everything.
      expect(indexed("ben").n).toBe(benVectors);
      expect(readdirSync(join(dir, "episodes", "users", "ben"), { recursive: true }).some((f) => String(f).endsWith(".json"))).toBe(true);
      const stats = (await (await call("/v1/memory/stats", { headers: benKey })).json()) as { episodes: number; notes: number };
      expect(stats).toMatchObject({ episodes: 1, notes: 1 });

      // The admin audit log keeps the confirmed call and the end of the deletion.
      const log = control.db.prepare("SELECT method, target, status FROM admin_audit WHERE target = 'users:ana' AND method IN ('DELETE', 'WIPE') ORDER BY id").all();
      expect(log).toEqual([
        { method: "DELETE", target: "users:ana", status: 200 },
        { method: "DELETE", target: "users:ana", status: 400 },
        { method: "DELETE", target: "users:ana", status: 202 },
        { method: "WIPE", target: "users:ana", status: 200 },
        { method: "DELETE", target: "users:ana", status: 404 },
      ]);
    } finally {
      memory.close();
    }
  });
});

describe("whole-memory delete, interrupted", () => {
  it("keeps its place after a failure, resumes, and refuses every call meanwhile", async () => {
    const fake = fakeEnv(() => "{}");
    const st = fakeState();
    let failNext = false;
    const deleted: string[] = [];
    const env = {
      ...fake.env,
      CONTROL_DB: control,
      EXTRACTION: "off",
      VECTORS: {
        ...fake.env.VECTORS,
        deleteByIds: async (ids: string[]) => {
          if (failNext) {
            failNext = false;
            throw new Error("Vectorize is unavailable");
          }
          deleted.push(...ids);
          await fake.env.VECTORS.deleteByIds(ids);
        },
      },
    };
    const mo = new MemoryObject(st.state as never, env as never);
    const ana: Client = { id: "c1", userId: "ana", name: "Claude", agent: "claude", provider: "anthropic", grants: { read: ["profile"], write: ["profile"] } };
    await control.prepare("INSERT INTO users (id, name, created_at) VALUES ('ana', 'Ana', 1), ('ben', 'Ben', 2)").run();
    await mo.addEpisode(ana, { scope: "profile", text: "A conversation about the launch." });
    const notes = Array.from({ length: WIPE_BATCH + 20 }, (_, i) => `Note number ${i}.`);
    await mo.importNotes(ana, { scope: "profile", notes });
    const items = Number(st.db.prepare("SELECT COUNT(*) AS n FROM items").get()!.n);
    expect(items).toBeGreaterThan(WIPE_BATCH);
    // A vector and a raw copy of another person must not be touched.
    fake.vectors.set("ben-item", { values: [1], metadata: {} });
    fake.r2.set("users/ben/profile/episodes/x.json", "{}");

    await control.prepare("UPDATE users SET deleting_at = 1, deleting_by = ?, suspended_at = 1 WHERE id = 'ana'").bind(JSON.stringify({ kind: "token", id: "admin-token", name: "ADMIN_TOKEN" })).run();
    await mo.startWipe("ana", { kind: "token", id: "admin-token", name: "ADMIN_TOKEN" });
    await expect(mo.addNote(ana, { scope: "profile", content: "new" })).rejects.toThrow("being deleted");
    expect(await restore(env as never, "ana")).toBe(false);

    // The first vector batch goes through, the second fails: the place is kept, nothing else runs.
    const original = env.VECTORS.deleteByIds;
    let calls = 0;
    env.VECTORS.deleteByIds = async (ids: string[]) => {
      if (++calls === 2) failNext = true;
      return original(ids);
    };
    await mo.alarm();
    expect(deleted.length).toBe(WIPE_BATCH);
    expect(mo.wipeProgress()).toMatchObject({ state: "deleting", step: "vectors", failures: 1, lastError: "Vectorize is unavailable" });
    expect(control.db.prepare("SELECT id FROM users WHERE id = 'ana'").get()).toBeTruthy();

    // The next run picks up at the second batch and finishes.
    await mo.alarm();
    expect(new Set(deleted).size).toBe(items);
    // The batch that went through was not sent again.
    const first = new Set(deleted.slice(0, WIPE_BATCH));
    expect(deleted.slice(WIPE_BATCH, items).filter((id) => first.has(id))).toEqual([]);
    expect(fake.r2.has("users/ben/profile/episodes/x.json")).toBe(true);
    expect(fake.vectors.has("ben-item")).toBe(true);
    expect([...fake.r2.keys()].filter((k) => k.startsWith("users/ana/"))).toEqual([]);
    expect(control.db.prepare("SELECT id FROM users ORDER BY id").all()).toEqual([{ id: "ben" }]);
    expect(control.db.prepare("SELECT method, actor_id FROM admin_audit").all()).toEqual([{ method: "WIPE", actor_id: "admin-token" }]);
    expect(st.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get()).toEqual({ n: 0 });
  });
});
