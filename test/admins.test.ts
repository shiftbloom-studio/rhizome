// SPDX-License-Identifier: MIT
// Named admins and the admin audit log: who may call /v1/admin, and what the log keeps.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { LocalD1 } from "../src/node/d1";

const HOST = "https://memory.example.com";
const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url).href);
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

let dir: string;
let control: LocalD1;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rhizome-"));
  control = new LocalD1(join(dir, "control.sqlite"));
  control.migrate(MIGRATIONS);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const call = (env: Record<string, unknown>, path: string, token: string, init: RequestInit = {}) =>
  worker.fetch(new Request(HOST + path, { ...init, headers: { authorization: `Bearer ${token}` } }), { CONTROL_DB: control, ...env } as never, ctx);

describe("named admins", () => {
  it("lets a named admin in, keeps ADMIN_TOKEN working, and logs who did what", async () => {
    const env = { ADMIN_TOKEN: "break-glass-token" };
    const made = await call(env, "/v1/admin/admins", "break-glass-token", { method: "POST", body: JSON.stringify({ name: "Dana", email: "Dana@Example.com" }) });
    expect(made.status).toBe(201);
    const { admin, token } = (await made.json()) as { admin: { id: string; email: string }; token: string };
    expect(token).toMatch(/^rza_/);
    expect(admin.email).toBe("dana@example.com");

    const user = await call(env, "/v1/admin/users", token, { method: "POST", body: JSON.stringify({ name: "Bob" }) });
    expect(user.status).toBe(201);
    const { id: userId } = (await user.json()) as { id: string };
    expect((await call(env, `/v1/admin/users/${userId}`, token, { method: "PATCH", body: JSON.stringify({ email: "not an address" }) })).status).toBe(400);
    expect((await call(env, "/v1/admin/users/nobody/clients", "break-glass-token")).status).toBe(200);

    // Wrong tokens get nothing and leave no row.
    expect((await call(env, "/v1/admin/admins", "rza_wrong")).status).toBe(401);
    expect((await call(env, "/v1/admin/admins", "wrong")).status).toBe(401);

    const { entries } = (await (await call(env, "/v1/admin/audit", token)).json()) as { entries: Record<string, unknown>[] };
    expect(entries.map((e) => [e.actor_kind, e.actor_name, e.method, e.path, e.target, e.status])).toEqual([
      ["token", "ADMIN_TOKEN", "GET", "/v1/admin/users/nobody/clients", "users:nobody", 200],
      ["admin", "Dana", "PATCH", `/v1/admin/users/${userId}`, `users:${userId}`, 400],
      ["admin", "Dana", "POST", "/v1/admin/users", `users:${userId}`, 201],
      ["token", "ADMIN_TOKEN", "POST", "/v1/admin/admins", `admins:${admin.id}`, 201],
    ]);
    // The token itself is in neither the list nor the log.
    const listed = JSON.stringify(await (await call(env, "/v1/admin/admins", token)).json()) + JSON.stringify(entries);
    expect(listed).not.toContain(token);
    const byDana = (await (await call(env, `/v1/admin/audit?actor=${admin.id}&limit=1`, token)).json()) as { entries: { actor_id: string }[]; next: string | null };
    expect(byDana.entries).toHaveLength(1);
    expect(byDana.entries[0]?.actor_id).toBe(admin.id);
    expect(byDana.next).not.toBeNull();
  });

  it("refuses a revoked or expired admin, and works with no ADMIN_TOKEN set", async () => {
    const boot = { ADMIN_TOKEN: "break-glass-token" };
    const a = (await (await call(boot, "/v1/admin/admins", "break-glass-token", { method: "POST", body: JSON.stringify({ name: "Dana" }) })).json()) as { admin: { id: string }; token: string };
    const b = (await (await call(boot, "/v1/admin/admins", "break-glass-token", { method: "POST", body: JSON.stringify({ name: "Eli", expiresAt: Date.now() + 60_000 }) })).json()) as { admin: { id: string }; token: string };

    // A deployment that drops the shared token: named admins still get in, the old token path stays off.
    expect((await call({}, "/v1/admin/admins", a.token)).status).toBe(200);
    expect((await call({}, "/v1/admin/admins", "break-glass-token")).status).toBe(404);

    expect((await call({}, `/v1/admin/admins/${a.admin.id}`, b.token, { method: "DELETE" })).status).toBe(200);
    expect((await call({}, "/v1/admin/admins", a.token)).status).toBe(401);
    expect((await call({}, `/v1/admin/admins/${a.admin.id}`, b.token, { method: "DELETE" })).status).toBe(404);

    control.prepare("UPDATE admins SET expires_at = 1 WHERE id = ?").bind(b.admin.id).run();
    expect((await call({}, "/v1/admin/admins", b.token)).status).toBe(401);
  });
  it("caps a successor's expiry, takes an rza_-shaped ADMIN_TOKEN, and limits refused tokens per address", async () => {
    const boot = { ADMIN_TOKEN: "rza_break-glass" };
    const soon = Date.now() + 60_000;
    expect((await call(boot, "/v1/admin/admins", "rza_break-glass")).status).toBe(200);
    const eli = (await (await call(boot, "/v1/admin/admins", "rza_break-glass", { method: "POST", body: JSON.stringify({ name: "Eli", expiresAt: soon }) })).json()) as { token: string };
    const heir = (await (await call(boot, "/v1/admin/admins", eli.token, { method: "POST", body: JSON.stringify({ name: "Heir" }) })).json()) as { admin: { expiresAt: number } };
    expect(heir.admin.expiresAt).toBe(soon);

    let left = 2;
    const limiter = { limit: async () => ({ success: left-- > 0 }) };
    const env = { ...boot, LOGIN_RATE_LIMITER: limiter };
    expect((await call(env, "/v1/admin/admins", "rza_guess")).status).toBe(401);
    expect((await call(env, "/v1/admin/admins", "guess")).status).toBe(401);
    expect((await call(env, "/v1/admin/admins", "guess")).status).toBe(429);
  });
});
