// SPDX-License-Identifier: MIT
import { companyName, type Env } from "./env";
import { newId, newSecret, sha256Hex } from "./ids";
import { DEFAULT_GRANTS, isValidScope, isValidSlug, type Client, type Grants } from "./scopes";

export const KEY_PREFIX = "rz_";

/** The person behind a key or token lost access in stem (src/people.ts). Answered with 403. */
export const SUSPENDED_MESSAGE = "access to this memory was removed in stem; nothing is deleted, and keys work again once access is back";
export class SuspendedError extends Error {
  constructor(message = SUSPENDED_MESSAGE) {
    super(message);
  }
}

/** With COMPANY set: the person has not approved this key yet (src/approvals.ts). Answered like a suspension, 403. */
export class UnapprovedKeyError extends SuspendedError {
  constructor() {
    super("this key waits for approval: the person whose memory it opens approves it in the memory explorer, under \"keys\"");
  }
}

/** Resolves a bearer key to its client, or null. Throws SuspendedError for a suspended person or a key that waits for approval. Updates last_used_at at most once a minute. */
export async function authenticate(env: Env, key: string, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Client | null> {
  if (!key.startsWith(KEY_PREFIX)) return null;
  const hash = await sha256Hex(key);
  const company = companyName(env) !== null;
  const row = await env.CONTROL_DB.prepare(
    `SELECT c.id, c.user_id, c.name, c.agent, c.provider, c.grants, k.last_used_at, k.label, u.suspended_at${company ? ", k.approved_at" : ""}
       FROM api_keys k JOIN clients c ON c.id = k.client_id JOIN users u ON u.id = c.user_id
      WHERE k.hash = ? AND k.revoked_at IS NULL AND c.revoked_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at > ?)`,
  )
    .bind(hash, Date.now())
    .first<{ id: string; user_id: string; name: string; agent: string; provider: string; grants: string; last_used_at: number | null; label: string | null; suspended_at: number | null; approved_at?: number | null }>();
  if (!row) return null;
  if (row.suspended_at) throw new SuspendedError();
  if (company && !row.approved_at) throw new UnapprovedKeyError();
  const now = Date.now();
  if (!row.last_used_at || now - row.last_used_at > 60_000) {
    const touch = env.CONTROL_DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE hash = ?").bind(now, hash).run();
    if (ctx) ctx.waitUntil(touch);
    else await touch;
  }
  return { id: row.id, userId: row.user_id, name: row.name, agent: row.agent, provider: row.provider, grants: parseGrants(row.grants), ...(row.label && row.label !== "oauth" ? { label: row.label } : {}) };
}

/**
 * The client an embedding ticket names (MemoryObject.vectorTicket): "rzv_<client>_<secret>". Whether the
 * ticket is good is for the memory to say, which keeps only its hash.
 */
export const TICKET_PREFIX = "rzv_";
export async function ticketClient(env: Env, ticket: string): Promise<Client | null> {
  const id = /^rzv_([0-9a-z]{1,64})_[0-9a-z]{32}$/.exec(ticket)?.[1];
  if (!id) return null;
  const row = await env.CONTROL_DB.prepare(
    "SELECT c.id, c.user_id, c.name, c.agent, c.provider, c.grants, u.suspended_at FROM clients c JOIN users u ON u.id = c.user_id WHERE c.id = ? AND c.revoked_at IS NULL",
  )
    .bind(id)
    .first<{ id: string; user_id: string; name: string; agent: string; provider: string; grants: string; suspended_at: number | null }>();
  if (!row) return null;
  if (row.suspended_at) throw new SuspendedError();
  return { id: row.id, userId: row.user_id, name: row.name, agent: row.agent, provider: row.provider, grants: parseGrants(row.grants) };
}

export function parseGrants(json: string): Grants {
  try {
    const g = JSON.parse(json) as Partial<Grants>;
    // A dreamer's grant stands alone: it may think for the memory and can neither read nor write it.
    if (g.compute === true) return { read: [], write: [], compute: true };
    return { read: Array.isArray(g.read) ? g.read : [], write: Array.isArray(g.write) ? g.write : [] };
  } catch {
    return { read: [], write: [] };
  }
}

/** What is wrong with the grants an admin sent, or null. Read as they are, they would give a key without access. */
export function grantsProblem(g: unknown): string | null {
  const shape = 'grants must look like {"read":["profile","project:*"],"write":["profile"]}, or {"compute":true} for a dreamer';
  if (typeof g !== "object" || g === null || Array.isArray(g)) return shape;
  const entries = Object.entries(g);
  const ok = entries.every(([k, v]) => (k === "read" || k === "write" ? Array.isArray(v) && v.every((p) => typeof p === "string") : k === "compute" && typeof v === "boolean"));
  return ok && entries.length > 0 ? null : shape;
}

export function validGrantPattern(p: string): boolean {
  return p === "agent:self" || p === "project:*" || p === "agent:*" || isValidScope(p);
}

/** Constant-time string comparison for the admin token. */
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export async function createUser(env: Env, name: string) {
  const id = newId();
  await env.CONTROL_DB.prepare("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)").bind(id, name, Date.now()).run();
  return { id, name };
}

/** Optional label and expiry (epoch ms) for a new key, and the name of the admin who issues it. */
export interface KeyOptions {
  label?: string | null;
  expiresAt?: number | null;
  issuedBy?: string | null;
}

/** Accepts epoch ms or an ISO date. Must lie in the future. */
export function parseExpiresAt(v: unknown, now = Date.now()): number | null {
  if (v === undefined || v === null || v === "") return null;
  const ms = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error("expiresAt must be epoch milliseconds or an ISO date");
  if (ms <= now) throw new Error("expiresAt must be in the future");
  return Math.floor(ms);
}

/**
 * Runs a write or read of api_keys with the columns of migration 0011, and once more without them when the
 * database does not have them yet: a deploy that comes before its migration must not stop keys and
 * connectors. With COMPANY set there is no second try, because the approval could not be kept.
 */
export async function withApprovalColumns<T>(env: Env, run: (columns: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(true);
  } catch (e) {
    if (companyName(env) || !/no such column|has no column named/.test(e instanceof Error ? e.message : String(e))) throw e;
    return run(false);
  }
}

function keyRow(env: Env, key: string, hash: string, clientId: string, now: number, opts: KeyOptions, columns: boolean) {
  const row = [hash, key.slice(0, 10), clientId, now, opts.label ?? null, opts.expiresAt ?? null];
  if (!columns) return env.CONTROL_DB.prepare("INSERT INTO api_keys (hash, prefix, client_id, created_at, label, expires_at) VALUES (?, ?, ?, ?, ?, ?)").bind(...row);
  return env.CONTROL_DB.prepare(
    "INSERT INTO api_keys (hash, prefix, client_id, created_at, label, expires_at, issued_by, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(...row, opts.issuedBy ?? null, companyName(env) ? null : now);
}

/** Issues an additional key for an existing client. The plain key is returned once. */
export async function createKey(env: Env, clientId: string, opts: KeyOptions = {}) {
  const client = await env.CONTROL_DB.prepare("SELECT id, user_id FROM clients WHERE id = ? AND revoked_at IS NULL").bind(clientId).first<{ user_id: string }>();
  if (!client) throw new Error("unknown client");
  const key = newSecret(KEY_PREFIX);
  const now = Date.now();
  const hash = await sha256Hex(key);
  await withApprovalColumns(env, (columns) => keyRow(env, key, hash, clientId, now, opts, columns).run());
  return { userId: client.user_id, apiKey: key, prefix: key.slice(0, 10), label: opts.label ?? null, expiresAt: opts.expiresAt ?? null };
}

export async function listKeys(env: Env, clientId: string) {
  const { results } = await withApprovalColumns(env, (columns) =>
    env.CONTROL_DB.prepare(
      `SELECT prefix, label, created_at, expires_at, last_used_at, revoked_at${columns ? ", approved_at, issued_by" : ""} FROM api_keys WHERE client_id = ? ORDER BY created_at`,
    )
      .bind(clientId)
      .all(),
  );
  return results;
}

/** Revokes the keys of a client that start with `prefix` (the first 10 characters shown in lists). */
export async function revokeKey(env: Env, clientId: string, prefix: string) {
  const r = await env.CONTROL_DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE client_id = ? AND prefix = ? AND revoked_at IS NULL")
    .bind(Date.now(), clientId, prefix)
    .run();
  return r.meta.changes ?? 0;
}

export async function createClient(
  env: Env,
  input: { userId: string; name: string; agent: string; provider: string; grants?: Grants } & KeyOptions,
) {
  if (!isValidSlug(input.agent)) throw new Error("agent must be a lowercase slug, e.g. claude-code");
  if (!isValidSlug(input.provider)) throw new Error("provider must be a lowercase slug, e.g. anthropic");
  const grants = input.grants ?? DEFAULT_GRANTS;
  for (const p of [...grants.read, ...grants.write]) if (!validGrantPattern(p)) throw new Error(`invalid grant pattern: ${p}`);
  const user = await env.CONTROL_DB.prepare("SELECT id FROM users WHERE id = ?").bind(input.userId).first();
  if (!user) throw new Error("unknown user");
  const id = newId();
  const key = newSecret(KEY_PREFIX);
  const now = Date.now();
  const hash = await sha256Hex(key);
  await withApprovalColumns(env, (columns) => env.CONTROL_DB.batch([
    env.CONTROL_DB.prepare(
      "INSERT INTO clients (id, user_id, name, agent, provider, grants, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(id, input.userId, input.name, input.agent, input.provider, JSON.stringify(grants), now),
    keyRow(env, key, hash, id, now, input, columns),
  ]));
  return { client: { id, userId: input.userId, name: input.name, agent: input.agent, provider: input.provider, grants }, apiKey: key };
}

export async function revokeClient(env: Env, clientId: string) {
  const now = Date.now();
  await env.CONTROL_DB.batch([
    env.CONTROL_DB.prepare("UPDATE clients SET revoked_at = ? WHERE id = ?").bind(now, clientId),
    env.CONTROL_DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL").bind(now, clientId),
  ]);
}

export async function listClients(env: Env, userId: string) {
  const { results } = await env.CONTROL_DB.prepare(
    "SELECT id, name, agent, provider, grants, created_at, revoked_at FROM clients WHERE user_id = ? ORDER BY created_at",
  )
    .bind(userId)
    .all<{ id: string; name: string; agent: string; provider: string; grants: string; created_at: number; revoked_at: number | null }>();
  return results.map((r) => ({ ...r, grants: parseGrants(r.grants) }));
}
