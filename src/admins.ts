// SPDX-License-Identifier: MIT
//
// Named admins and the admin audit log. Each admin holds a token of their own, so every
// call to /v1/admin can be traced to a person. The shared ADMIN_TOKEN secret stays valid
// beside them as a break-glass path and shows in the log as the actor "ADMIN_TOKEN".
// The log holds who, what, target, when and result, never memory content.

import type { Env } from "./env";
import { newId, newSecret, sha256Hex } from "./ids";

export const ADMIN_TOKEN_PREFIX = "rza_";
/** Actor id of the shared ADMIN_TOKEN in the audit log. */
export const BREAK_GLASS_ID = "admin-token";

export interface AdminActor {
  kind: "admin" | "token";
  id: string;
  name: string;
  /** When a named admin's token stops working (epoch ms); null or absent = never. */
  expiresAt?: number | null;
}

export const BREAK_GLASS: AdminActor = { kind: "token", id: BREAK_GLASS_ID, name: "ADMIN_TOKEN" };

/** Creates a named admin. The plain token is returned once. */
export async function createAdmin(env: Env, input: { name: string; email?: string | null; expiresAt?: number | null }, by: AdminActor) {
  const id = newId();
  const token = newSecret(ADMIN_TOKEN_PREFIX);
  const prefix = token.slice(0, 10);
  await env.CONTROL_DB.prepare(
    "INSERT INTO admins (id, name, email, token_hash, token_prefix, created_at, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, input.name, input.email ?? null, await sha256Hex(token), prefix, Date.now(), by.id, input.expiresAt ?? null)
    .run();
  return { admin: { id, name: input.name, email: input.email ?? null, tokenPrefix: prefix, expiresAt: input.expiresAt ?? null }, token };
}

export async function listAdmins(env: Env) {
  const { results } = await env.CONTROL_DB.prepare(
    "SELECT id, name, email, token_prefix, created_at, created_by, expires_at, last_used_at, revoked_at FROM admins ORDER BY created_at",
  ).all();
  return results;
}

/** Revokes a named admin's token. Answers false for an unknown or already revoked admin. */
export async function revokeAdmin(env: Env, id: string): Promise<boolean> {
  const r = await env.CONTROL_DB.prepare("UPDATE admins SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(Date.now(), id).run();
  return (r.meta.changes ?? 0) > 0;
}

/** Resolves a named admin's token, or null. Updates last_used_at at most once a minute. */
export async function adminByToken(env: Env, token: string): Promise<AdminActor | null> {
  if (!token.startsWith(ADMIN_TOKEN_PREFIX)) return null;
  const hash = await sha256Hex(token);
  const now = Date.now();
  const row = await env.CONTROL_DB.prepare(
    "SELECT id, name, last_used_at, expires_at FROM admins WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
  )
    .bind(hash, now)
    .first<{ id: string; name: string; last_used_at: number | null; expires_at: number | null }>();
  if (!row) return null;
  if (!row.last_used_at || now - row.last_used_at > 60_000) await env.CONTROL_DB.prepare("UPDATE admins SET last_used_at = ? WHERE id = ?").bind(now, row.id).run();
  return { kind: "admin", id: row.id, name: row.name, expiresAt: row.expires_at };
}

export interface AdminCall {
  actor: AdminActor;
  method: string;
  path: string;
  target: string | null;
  status: number;
}

/**
 * The expiry of an admin that `by` creates: an admin whose own token expires cannot create one that
 * outlives it, so a missing or later expiry is capped at the creator's. The break-glass token and
 * admins without an expiry pass the wanted value through.
 */
export function successorExpiry(by: AdminActor, wanted: number | null): number | null {
  if (by.kind !== "admin" || by.expiresAt == null) return wanted;
  return wanted === null || wanted > by.expiresAt ? by.expiresAt : wanted;
}

/** Writes one audit row. A failed write is logged and does not undo the call that already ran. */
export async function recordAdminCall(env: Env, call: AdminCall): Promise<void> {
  try {
    await env.CONTROL_DB.prepare(
      "INSERT INTO admin_audit (at, actor_kind, actor_id, actor_name, method, path, target, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(Date.now(), call.actor.kind, call.actor.id, call.actor.name, call.method, call.path, call.target, call.status)
      .run();
  } catch (e) {
    console.error("admin audit write failed", call.actor.id, call.method, call.path, call.status, e);
  }
}

/** The target a path names when the handler set none: `/users/abc/clients` gives `users:abc`. */
export function targetFromPath(path: string): string | null {
  const [resource, id] = path.replace(/^\/v1\/admin\/?/, "").split("/");
  return resource && id ? `${resource}:${id}` : null;
}

/** Newest first. `before` is the id of the last row of the previous page. */
export async function listAdminAudit(env: Env, opts: { limit?: number; before?: number; actor?: string } = {}) {
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 100), 1), 500);
  const where: string[] = [];
  const binds: unknown[] = [];
  if (opts.before) {
    where.push("id < ?");
    binds.push(opts.before);
  }
  if (opts.actor) {
    where.push("actor_id = ?");
    binds.push(opts.actor);
  }
  const { results } = await env.CONTROL_DB.prepare(
    `SELECT id, at, actor_kind, actor_id, actor_name, method, path, target, status FROM admin_audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
  )
    .bind(...binds, limit)
    .all<{ id: number }>();
  return { entries: results, next: results.length === limit ? (results.at(-1)?.id ?? null) : null };
}
