// SPDX-License-Identifier: MIT
// Keys and sign-in changes made by admins (src/approvals.ts): what the person sees, and with COMPANY set, what waits for them.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { MemoryObject } from "../src/memory-object";
import { LocalD1 } from "../src/node/d1";
import { LocalNamespace } from "../src/node/durable";
import { fakeEnv } from "./support/fake-do";

const HOST = "https://memory.example.com";
const SECRET = "s".repeat(32);
const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url).href);
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const DAY = 86_400_000;

let dir: string;
let control: LocalD1;
let memory: LocalNamespace<Env, MemoryObject>;
let env: Record<string, unknown>;

const call = (path: string, init: RequestInit & { as?: string; admin?: string; key?: string } = {}) =>
  worker.fetch(
    new Request(HOST + path, {
      ...init,
      headers: {
        ...(init.as ? { "remote-email": init.as, "x-rhizome-proxy-secret": SECRET, "x-rhizome": "1" } : {}),
        ...(init.admin || init.key ? { authorization: `Bearer ${init.admin ?? init.key}` } : {}),
      },
    }),
    env as never,
    ctx,
  );
const read = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
const post = (body: unknown = {}) => ({ method: "POST", body: JSON.stringify(body) });
const issue = (admin = "root") => read<{ apiKey: string; client: { id: string }; waitsForApproval?: boolean }>(call("/v1/admin/clients", { ...post({ userId: "ana", agent: "claude", provider: "anthropic" }), admin }));
const works = async (key: string) => (await call("/v1/memory/me", { key })).status;
type Keys = { company: string | null; keys: { client: string; prefix: string; issuedBy: string | null; waiting: boolean }[]; changes: { id: string }[] };
const keys = (as = "ana@example.com") => read<Keys>(call("/ui/api/keys", { as }));
const trail = async () => (await read<{ activity: { action: string; detail: { by?: string } }[] }>(call("/ui/api/activity", { as: "ana@example.com" }))).activity.map((a) => a.action);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "rhizome-"));
  control = new LocalD1(join(dir, "control.sqlite"));
  control.migrate(MIGRATIONS);
  memory = new LocalNamespace(join(dir, "memory"), MemoryObject, () => env as never);
  env = { ...fakeEnv(() => "{}").env, CONTROL_DB: control, MEMORY: memory, EXTRACTION: "off", ADMIN_TOKEN: "root", AUTH_MODE: "proxy", PROXY_AUTH_HEADER: "Remote-Email", PROXY_AUTH_SECRET: SECRET, SESSION_SECRET: SECRET };
  await control.prepare("INSERT INTO users (id, name, email, created_at) VALUES ('ana', 'Ana', 'ana@example.com', 1), ('ben', 'Ben', 'ben@example.com', 2)").run();
});
afterEach(() => {
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("without COMPANY", () => {
  it("a key works at once, and the person sees who issued it", async () => {
    const made = await issue();
    expect(made.waitsForApproval).toBeUndefined();
    expect(await works(made.apiKey)).toBe(200);
    expect(await keys()).toMatchObject({ company: null, keys: [{ issuedBy: "ADMIN_TOKEN", waiting: false }] });
    expect(await trail()).toContain("key.issue");

    expect((await call("/v1/admin/users/ana", { method: "PATCH", body: JSON.stringify({ email: "ana@new.example.com" }), admin: "root" })).status).toBe(200);
    expect((await keys("ana@new.example.com")).keys).toHaveLength(1);
  });
});

describe("with COMPANY", () => {
  it("a key waits for the person, and nobody else can approve it", async () => {
    const before = await issue();
    env.COMPANY = "Example Ltd";
    expect(await works(before.apiKey)).toBe(200); // issued before the setting: keeps working

    const made = await issue();
    expect(made.waitsForApproval).toBe(true);
    expect(await works(made.apiKey)).toBe(403);
    expect((await call("/mcp", { ...post({ jsonrpc: "2.0", id: 1, method: "tools/list" }), key: made.apiKey })).status).toBe(403);

    // A second key on a connector that works already, and a row another tool writes, wait as well.
    const second = await read<{ apiKey: string }>(call(`/v1/admin/clients/${before.client.id}/keys`, { ...post({ label: "oauth" }), admin: "root" }));
    expect(await works(second.apiKey)).toBe(403);
    await control.prepare("INSERT INTO api_keys (hash, prefix, client_id, created_at, label) VALUES ('h', 'rz_direct0', ?, 1, 'oauth')").bind(before.client.id).run();
    const seen = await keys();
    expect(seen.keys.filter((k) => k.waiting)).toHaveLength(3);

    // A key that only calls itself "oauth" stays in the list after the person approved it.
    expect((await call(`/ui/api/keys/${before.client.id}/rz_direct0/approve`, { method: "POST", as: "ana@example.com" })).status).toBe(200);
    expect((await keys()).keys.map((k) => k.prefix)).toContain("rz_direct0");

    const path = `/ui/api/keys/${made.client.id}/${made.apiKey.slice(0, 10)}`;
    expect((await call(`${path}/approve`, { method: "POST", as: "ben@example.com" })).status).toBe(404);
    expect((await call(path, { method: "DELETE", as: "ben@example.com" })).status).toBe(404);
    expect((await call(`${path}/approve`, { method: "POST", admin: "root" })).status).not.toBe(200);
    expect(await works(made.apiKey)).toBe(403);
    expect((await call(`${path}/approve`, { method: "POST", as: "ana@example.com" })).status).toBe(200);
    expect(await works(made.apiKey)).toBe(200);
    expect((await call(path, { method: "DELETE", as: "ana@example.com" })).status).toBe(200);
    expect(await works(made.apiKey)).toBe(401);
    expect(await trail()).toEqual(expect.arrayContaining(["key.issue", "key.approve", "key.revoke"]));
  });

  it("changing someone's address takes two named admins and a day, and the person can stop it", async () => {
    env.COMPANY = "Example Ltd";
    const admin = async (name: string, by = "root") => (await read<{ token: string }>(call("/v1/admin/admins", { ...post({ name }), admin: by }))).token;
    const [dana, eli] = [await admin("Dana"), await admin("Eli")];
    const fay = await admin("Fay", await admin("Dana again", dana)); // two steps away, still Dana's
    const ask = (token: string) => call("/v1/admin/users/ana", { method: "PATCH", body: JSON.stringify({ email: "dana@example.com" }), admin: token });
    const approve = async (id: string, token: string) => (await call(`/v1/admin/changes/${id}/approve`, { method: "POST", admin: token })).status;
    const address = async () => (await control.prepare("SELECT email FROM users WHERE id = 'ana'").first<{ email: string }>())?.email;

    expect((await ask("root")).status).toBe(403); // the shared token is nobody in particular
    expect((await ask(dana)).status).toBe(403); // an admin since a minute ago
    await control.prepare("UPDATE admins SET created_at = ?").bind(Date.now() - 8 * DAY).run();

    const first = await ask(dana);
    expect(first.status).toBe(202);
    const { change } = await read<{ change: { id: string } }>(first);
    expect(await approve(change.id, dana)).toBe(403);
    expect(await approve(change.id, eli)).toBe(403); // the person's day is not over
    expect((await keys()).changes).toHaveLength(1);
    expect((await call(`/ui/api/changes/${change.id}/stop`, { method: "POST", as: "ben@example.com" })).status).toBe(404);
    expect((await call(`/ui/api/changes/${change.id}/stop`, { method: "POST", as: "ana@example.com" })).status).toBe(200);
    await control.prepare("UPDATE link_changes SET requested_at = ?").bind(Date.now() - 1.5 * DAY).run();
    expect(await approve(change.id, eli)).toBe(404);
    expect(await address()).toBe("ana@example.com");

    const again = await read<{ change: { id: string } }>(ask(dana));
    await control.prepare("UPDATE link_changes SET requested_at = ? WHERE id = ?").bind(Date.now() - 1.5 * DAY, again.change.id).run();
    expect(await approve(again.change.id, "root")).toBe(403);
    expect(await approve(again.change.id, fay)).toBe(403);
    expect(await approve(again.change.id, eli)).toBe(200);
    expect(await address()).toBe("dana@example.com");

    // A person who never had a way to sign in gets one from a single admin.
    const { id } = await read<{ id: string }>(call("/v1/admin/users", { ...post({ name: "Cleo" }), admin: "root" }));
    const set = (email: string | null) => call(`/v1/admin/users/${id}`, { method: "PATCH", body: JSON.stringify({ email }), admin: dana });
    expect((await set("cleo@example.com")).status).toBe(200);
    expect((await set(null)).status).toBe(202);
  });
});
