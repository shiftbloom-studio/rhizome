// SPDX-License-Identifier: MIT
//
// Gateway worker: authentication, scope checks and routing to the person's
// MemoryObject. All memory logic lives in the Durable Object.

import { Hono, type Context } from "hono";
import { authenticate, createClient, createKey, createUser, grantsProblem, listClients, listKeys, parseExpiresAt, parseGrants, revokeClient, revokeKey, safeEqual, SuspendedError, validGrantPattern } from "./auth";
import { adminByToken, ADMIN_TOKEN_PREFIX, BREAK_GLASS, createAdmin, listAdminAudit, listAdmins, recordAdminCall, revokeAdmin, successorExpiry, targetFromPath, userDeletedAt, type AdminActor } from "./admins";
import { approveLinkChange, needsSecondAdmin, openLinkChanges, requestLinkChange, stopLinkChange, tellPerson } from "./approvals";
import { companyName, type Env } from "./env";
import { newId } from "./ids";
import { deletionAnswer, DeletionError, previewInput, runInput } from "./deletion";
import { isForgetEqual } from "./forget";
import { EXPORT_SECTIONS, ForbiddenError, isExportSection, NOTE_KINDS, TRUST_LEVELS, type NoteKind, type Trust } from "./memory-object";
import { can, isValidScope, isValidSlug, readsEverything, readsProjects, recallScopes, type Client, type Grants } from "./scopes";
import { parseRangeBound } from "./timewindow";
import { explorer } from "./explorer";
import { FAVICON, fontCss, fontFile } from "./fonts";
import { LEGAL_PATHS, legalPage } from "./legal";
import { HandedError, parseFacts, parseSorting } from "./handed";
import { ingestionByDreamer } from "./thoughts";
import { IMPORT_FORMATS, importTrust, MAX_IMPORT_CHARS, parseMemoryFile, type ImportFormat } from "./importers";
import { analyticsHost, sendStats, type McpStat } from "./analytics";
import { loopsEnabled } from "./loops";
import { atomErrorText, failure, mcpResponse, rpcError, type MemoryApi } from "./mcp";
import { loadRegistry } from "./atoms";
import { atomsEnabled } from "./atom-store";
import { endShareAsAdmin, listSharesForAdmin, ShareError } from "./shares";
import { cleanupOAuth, oauth, resourceMetadataUrl } from "./oauth";
import { authMode, signInProblem } from "./identity";
import { login } from "./login";
import { signin } from "./signin";
import { linkByHand, preflight, reconcile, RECONCILE_CRON } from "./people";
import { stemProblem, StemUnavailable } from "./stem";
import { callFromHook, cwdFromHook, HOOK_FORMATS, hookOutput, ordersEnabled, projectFromPath, type HookFormat } from "./orders";

import { FlagCache } from "./flags";
import { compute, takesVectors } from "./compute";
import { oneLine } from "./logline";
import { memoryOpens } from "./health";
import { version as VERSION } from "../package.json";

export { MemoryObject } from "./memory-object";

type App = { Bindings: Env; Variables: { client: Client; admin: AdminActor; auditTarget: string } };
const app = new Hono<App>();

class HttpError extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409 | 413 | 429, message: string) {
    super(message);
  }
}

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  if (err instanceof ForbiddenError) return c.json({ error: err.message }, 403);
  if (err instanceof SuspendedError) return c.json({ error: err.message }, 403);
  if (err instanceof ShareError) return c.json({ error: err.message }, err.status);
  if (err instanceof StemUnavailable) return c.json({ error: err.message }, 503);
  if (err instanceof DeletionError) return c.json({ error: err.message }, 400);
  if (err instanceof SyntaxError) return c.json({ error: "invalid JSON body" }, 400);
  const message = err instanceof Error ? err.message : String(err);
  // Validation errors thrown inside the Durable Object arrive as plain errors.
  if (/block changed:/.test(message)) return c.json({ error: message }, 409);
  if (/empty|limit is|must be|unknown user|invalid grant/.test(message)) return c.json({ error: message }, 400);
  console.error(err);
  // Cloudflare stops a memory that computes too long. What it was writing in that moment is rolled back.
  if (/exceeded its CPU time limit/i.test(message)) return c.json({ error: "this took the server too long and was broken off" }, 503);
  return c.json({ error: "internal error" }, 500);
});

// Feature flags from stem (STEM_FLAGS=on) fill flag vars that are not set in env (src/flags.ts).
const flags = new FlagCache();
app.use("*", async (c, next) => {
  let bg: { waitUntil(p: Promise<unknown>): void } | undefined;
  try { bg = c.executionCtx; } catch { /* no execution context (tests) */ }
  await flags.ready(c.env, bg);
  c.env = flags.apply(c.env);
  await next();
});

// 503 when memories do not open (src/health.ts), so uptime checks see an outage that MCP answers with a 200.
app.get("/v1/health", async (c) =>
  (await memoryOpens(c.env)) ? c.json({ ok: true, version: VERSION }) : c.json({ ok: false, version: VERSION, error: "the memory does not open" }, 503));

// Public pages: imprint, privacy policy, fonts and icon.
for (const [path, kind] of Object.entries(LEGAL_PATHS)) app.get(path, (c) => legalPage(kind, c.env));
app.get("/fonts/fonts.css", (c) => fontCss(c.executionCtx));
app.get("/fonts/:host{fs|gs}/:path{.+}", (c) => fontFile(c.req.param("host"), c.req.param("path")));
app.get("/favicon.svg", () => new Response(FAVICON, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=604800" } }));

// Memory explorer API, for the signed-in person (see identity.ts).
app.route("/ui/api", explorer);
app.route("/", oauth);
// /auth/*: sign-in with stem (signin.ts) by default, the built-in password sign-in (login.ts) with
// AUTH_MODE=password. With a proxy or Cloudflare Access in front, sign-in happens before rhizome.
app.use("/auth/*", async (c, next) => {
  const mode = authMode(c.env);
  if (mode === "stem") return next();
  if (mode === "password") return login.fetch(c.req.raw, c.env);
  return c.json({ error: "not found" }, 404);
});
app.route("/", signin);

// ---------------------------------------------------------------------- mcp

app.post("/mcp", async (c) => {
  try {
    return await mcp(c);
  } catch (err) {
    if (err instanceof SuspendedError) throw err;
    // Whatever failed around the tool call (sign-in check, settings) is said in the client's own protocol:
    // a bare 500 reaches the agent as an empty error.
    const ref = newId().slice(-8);
    console.error(`mcp request failed (${ref}):`, err);
    const id = await c.req.json().then((m) => (m as { id?: unknown } | null)?.id, () => null);
    const known = typeof id === "string" || typeof id === "number";
    return rpcError(known ? id : null, -32603, failure(err, ref), known ? 200 : 503);
  }
});

async function mcp(c: Context<App>): Promise<Response> {
  const client = await authenticate(c.env, bearer(c), c.executionCtx);
  if (!client) {
    return new Response(JSON.stringify({ error: "invalid_token", error_description: "missing or invalid access token" }), {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer realm="rhizome", resource_metadata="${resourceMetadataUrl(c.req.url)}"`,
      },
    });
  }
  // A dreamer's key thinks for a memory (src/compute.ts); it cannot read or write it.
  if (client.grants.compute) return rpcError(null, -32000, "this key is for a dreamer and cannot use memory tools", 403);
  if (c.env.RATE_LIMITER) {
    const { success } = await c.env.RATE_LIMITER.limit({ key: client.id });
    if (!success) return rpcError(null, -32000, "rate limit exceeded", 429);
  }
  const text = await c.req.text();
  if (text.length > 1024 * 1024) return rpcError(null, -32600, "request is larger than 1 MB", 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return rpcError(null, -32700, "parse error");
  }
  // A stub that threw stays broken, so another try needs a new one.
  const again = () => memoryOf(c.env, client.userId);
  const stub = again();
  const opts = { again, loops: loopsEnabled(c.env), orders: ordersEnabled(c.env), records: c.env.RECORDS === "on", handsIn: ingestionByDreamer(c.env), ...(takesVectors(c.env) ? { vectorsAt: new URL(c.req.url).origin } : {}), ...(atomsEnabled(c.env) ? { atoms: (await loadRegistry(c.env)).registry } : {}) };
  if (!analyticsHost(c.env)) return mcpResponse(stub, client, raw, VERSION, undefined, opts);
  // Anonymous usage analytics (MCP_ANALYTICS=on): sent after the answer, never in its way.
  const stats: McpStat[] = [];
  const res = await mcpResponse(stub, client, raw, VERSION, (s) => stats.push(s), { ...opts, intent: true });
  if (stats.length) c.executionCtx.waitUntil(sendStats(c.env, stats, client, { serverVersion: VERSION, userAgent: c.req.header("user-agent") }));
  return res;
}
// Stateless server: no server-initiated stream and no sessions to end.
app.on(["GET", "DELETE"], "/mcp", () => new Response(null, { status: 405, headers: { allow: "POST" } }));

// ------------------------------------------------------------------ helpers

const memoryOf = (env: Env, userId: string): MemoryApi => env.MEMORY.get(env.MEMORY.idFromName(`user:${userId}`));

function bearer(c: Context<App>): string {
  const h = c.req.header("authorization") ?? "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
}

async function body<T>(c: Context<App>, maxBytes = 256 * 1024): Promise<T> {
  const len = Number(c.req.header("content-length") ?? 0);
  if (len > maxBytes) throw new HttpError(413, `body larger than ${maxBytes} bytes`);
  const text = await c.req.text();
  if (text.length > maxBytes) throw new HttpError(413, `body larger than ${maxBytes} bytes`);
  return (text ? JSON.parse(text) : {}) as T;
}

function memory(c: Context<App>) {
  const client = c.get("client");
  return c.env.MEMORY.get(c.env.MEMORY.idFromName(`user:${client.userId}`));
}

/** Runs a check of what an agent handed in (src/handed.ts); what is wrong is a bad request. */
function handed<T>(check: () => T): T {
  try {
    return check();
  } catch (err) {
    throw err instanceof HandedError ? new HttpError(400, err.message) : err;
  }
}

const handedFacts = (client: Client, raw: unknown) => handed(() => parseFacts(raw, (s) => writableScope(client, s)));

function writableScope(client: Client, scope: unknown): string {
  const s = typeof scope === "string" && scope ? scope : "profile";
  if (!isValidScope(s)) throw new HttpError(400, `invalid scope: ${s}`);
  if (!can(client, "write", s)) throw new HttpError(403, `no write access to scope ${s}`);
  return s;
}

function scopeList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  for (const s of list) if (!isValidScope(s)) throw new HttpError(400, `invalid scope: ${s}`);
  return list;
}

function parseTime(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  const t = typeof v === "number" ? v : Date.parse(String(v));
  if (!Number.isFinite(t)) throw new HttpError(400, "invalid timestamp");
  return t;
}

function str(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new HttpError(400, `${field} must be a string`);
  if (v.length > max) throw new HttpError(400, `${field} is longer than ${max} characters`);
  return v;
}

// -------------------------------------------------------------------- admin

function expiresAt(v: unknown): number | null {
  try {
    return parseExpiresAt(v);
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
}

/**
 * A refused admin token: limited per address (the sign-in limiter), and logged while under the limit with
 * the address and the kind of token, never the token. Nothing is written to the database, so the log
 * cannot be filled from outside.
 */
async function refusedAdminToken(c: Context<App>, given: string): Promise<void> {
  const address = c.req.header("cf-connecting-ip") ?? "?";
  const limiter = c.env.LOGIN_RATE_LIMITER ?? c.env.RATE_LIMITER;
  if (limiter && !(await limiter.limit({ key: `admin:${address}` })).success) throw new HttpError(429, "too many refused admin tokens; wait a minute");
  console.warn("admin token refused", JSON.stringify({ address, kind: given.startsWith(ADMIN_TOKEN_PREFIX) ? "named" : given ? "other" : "none" }));
}

/** Tells the person about a key an admin issued for them, and the admin what happens next. */
async function keyIssued(c: Context<App>, userId: string, clientId: string, prefix: string) {
  const by = c.get("admin");
  const waits = companyName(c.env) !== null;
  await tellPerson(c.env, userId, `admin:${by.id}`, "key.issue", { client: clientId, key: prefix, by: by.name, ...(waits ? { waiting: true } : {}) });
  if (!waits) return { note: "Store the apiKey now. It is not shown again." };
  const problem = signInProblem(c.env);
  return {
    waitsForApproval: true,
    note: `Store the apiKey now. It is not shown again. It works once the person approves it in the memory explorer.${problem ? ` Nobody can sign in there yet: ${problem}.` : ""}`,
  };
}

const admin = new Hono<App>();
// A named admin's token (src/admins.ts) or the shared ADMIN_TOKEN, which stays as the break-glass path.
// Every call that passes is written to the admin audit log with its actor, target and result.
admin.use("*", async (c, next) => {
  const given = bearer(c);
  let actor: AdminActor | null = given.startsWith(ADMIN_TOKEN_PREFIX) ? await adminByToken(c.env, given) : null;
  // ADMIN_TOKEN is checked whatever its shape, so one that happens to start with `rza_` works too.
  if (!actor && c.env.ADMIN_TOKEN && safeEqual(given, c.env.ADMIN_TOKEN)) actor = BREAK_GLASS;
  if (!actor) {
    if (!c.env.ADMIN_TOKEN && !given.startsWith(ADMIN_TOKEN_PREFIX)) throw new HttpError(404, "admin API is disabled (no ADMIN_TOKEN set)");
    await refusedAdminToken(c, given);
    throw new HttpError(401, "invalid admin token");
  }
  c.set("admin", actor);
  let status = 500;
  try {
    await next();
    status = c.res.status;
  } finally {
    await recordAdminCall(c.env, { actor, method: c.req.method, path: c.req.path, target: c.get("auditTarget") ?? targetFromPath(c.req.path), status });
  }
});

admin.post("/admins", async (c) => {
  const b = await body<{ name?: string; email?: string; expiresAt?: number | string }>(c);
  const name = str(b.name, "name", 120)?.trim();
  if (!name) throw new HttpError(400, "name is required");
  const email = str(b.email, "email", 254)?.trim().toLowerCase() || null;
  if (email && !/^[^@\s]+@[^@\s]+$/.test(email)) throw new HttpError(400, "email must be an email address");
  const by = c.get("admin");
  const created = await createAdmin(c.env, { name, email, expiresAt: successorExpiry(by, expiresAt(b.expiresAt)) }, by);
  c.set("auditTarget", `admins:${created.admin.id}`);
  return c.json({ ...created, note: "Store the token now. It is not shown again." }, 201);
});

admin.get("/admins", async (c) => c.json({ admins: await listAdmins(c.env) }));

admin.delete("/admins/:id", async (c) => {
  if (!(await revokeAdmin(c.env, c.req.param("id")))) throw new HttpError(404, "no active admin with this id");
  return c.json({ revoked: true });
});

admin.get("/audit", async (c) => {
  const num = (name: string) => {
    const v = c.req.query(name);
    if (v !== undefined && !/^\d{1,15}$/.test(v)) throw new HttpError(400, `${name} must be a number`);
    return v === undefined ? undefined : Number(v);
  };
  return c.json(await listAdminAudit(c.env, { limit: num("limit"), before: num("before"), actor: c.req.query("actor") }));
});

admin.post("/users", async (c) => {
  const b = await body<{ name?: string }>(c);
  const name = str(b.name, "name", 120)?.trim();
  if (!name) throw new HttpError(400, "name is required");
  const user = await createUser(c.env, name);
  c.set("auditTarget", `users:${user.id}`);
  return c.json(user, 201);
});

admin.post("/clients", async (c) => {
  const b = await body<{ userId?: string; name?: string; agent?: string; provider?: string; grants?: Grants; label?: string; expiresAt?: number | string }>(c);
  if (!b.userId || !b.agent || !b.provider) throw new HttpError(400, "userId, agent and provider are required");
  if (b.grants != null) {
    const problem = grantsProblem(b.grants);
    if (problem) throw new HttpError(400, problem);
  }
  const grants = b.grants ? parseGrants(JSON.stringify(b.grants)) : undefined;
  if (grants) for (const p of [...grants.read, ...grants.write]) if (!validGrantPattern(p)) throw new HttpError(400, `invalid grant pattern: ${p}`);
  const created = await createClient(c.env, {
    userId: b.userId,
    name: str(b.name, "name", 120) ?? `${b.agent} (${b.provider})`,
    agent: b.agent,
    provider: b.provider,
    grants,
    label: str(b.label, "label", 120)?.trim() || null,
    expiresAt: expiresAt(b.expiresAt),
    issuedBy: c.get("admin").name,
  });
  c.set("auditTarget", `clients:${created.client.id}`);
  return c.json({ ...created, ...(await keyIssued(c, b.userId, created.client.id, created.apiKey.slice(0, 10))) }, 201);
});

admin.patch("/users/:id", async (c) => {
  const b = await body<{ email?: string | null }>(c);
  const email = b.email === null ? null : str(b.email, "email", 254)?.trim().toLowerCase();
  if (email !== null && (!email || !/^[^@\s]+@[^@\s]+$/.test(email))) throw new HttpError(400, "email must be an email address or null");
  const id = c.req.param("id");
  const user = await c.env.CONTROL_DB.prepare("SELECT email FROM users WHERE id = ?").bind(id).first<{ email: string | null }>();
  if (!user) throw new HttpError(404, "unknown user");
  if (user.email === email) return c.json({ id, email });
  if (companyName(c.env) && (await needsSecondAdmin(c.env, id, null))) return askSecondAdmin(c, { userId: id, otherId: null, kind: "email", value: email });
  const by = c.get("admin");
  await c.env.CONTROL_DB.prepare("UPDATE users SET email = ? WHERE id = ?").bind(email, id).run();
  await tellPerson(c.env, id, `admin:${by.id}`, "link.changed", { kind: "email", by: by.name });
  return c.json({ id, email });
});

/** Answers 202: the change waits for a second named admin (src/approvals.ts). */
async function askSecondAdmin(c: Context<App>, want: Parameters<typeof requestLinkChange>[2]) {
  const change = await requestLinkChange(c.env, c.get("admin"), want);
  if ("error" in change) throw new HttpError(change.status, change.error);
  return c.json({ change, note: `Nothing has changed yet. Another named admin approves this with POST /v1/admin/changes/${change.id}/approve; the person can stop it until then.` }, 202);
}

/** Changes of a person's address or stem account that wait for a second named admin. */
admin.get("/changes", async (c) => c.json({ changes: await openLinkChanges(c.env, null) }));

admin.post("/changes/:id/approve", async (c) => {
  const done = await approveLinkChange(c.env, c.get("admin"), c.req.param("id"));
  if ("error" in done) throw new HttpError(done.status, done.error);
  return c.json(done);
});

admin.delete("/changes/:id", async (c) => {
  if (!(await stopLinkChange(c.env, c.req.param("id"), { admin: c.get("admin") }))) throw new HttpError(404, "no open change with this id");
  return c.json({ withdrawn: true });
});

admin.get("/users/:id/clients", async (c) => c.json({ clients: await listClients(c.env, c.req.param("id")) }));

const userMemory = (env: Env, userId: string) => env.MEMORY.get(env.MEMORY.idFromName(`user:${userId}`));

/**
 * Deletes a person's whole memory (offboarding), for good: raw conversations, notes, summaries, vectors,
 * journal, the memory's own activity log, then the person with their clients, keys and sessions.
 * Without a body it changes nothing and answers what would go (counts, no content) and the
 * confirmation to send: `{"confirm": "delete <name>"}`. Once confirmed the person is suspended at
 * once and the memory deletes itself in steps (a large memory takes several); calling again wakes a
 * deletion that stalled. The admin audit log keeps this call and a `WIPE` row when it is done.
 */
admin.delete("/users/:id", async (c) => {
  const id = c.req.param("id");
  const db = c.env.CONTROL_DB;
  const row = await db
    .prepare("SELECT id, name, email, stem_sub, deleting_at FROM users WHERE id = ?")
    .bind(id)
    .first<{ id: string; name: string; email: string | null; stem_sub: string | null; deleting_at: number | null }>();
  if (!row) throw new HttpError(404, (await userDeletedAt(c.env, id)) ? "this person was deleted already" : "unknown user");
  const b = await body<{ confirm?: unknown }>(c);
  const phrase = `delete ${row.name}`;
  const actor = c.get("admin");
  if (row.deleting_at === null) {
    if (b.confirm === undefined) {
      return c.json({
        user: { id: row.id, name: row.name, email: row.email },
        deletes: await userMemory(c.env, id).wipePreview(id),
        confirm: phrase,
        note: `This cannot be undone. Send {"confirm": "${phrase}"} to delete everything listed, the person and their agent keys.`,
        // reconcile creates people for every member of rhizome's organizations in stem.
        ...(authMode(c.env) === "stem" && row.stem_sub ? { stem: "Remove this person from rhizome's organizations in stem first, or the next sync gives them a new, empty memory." } : {}),
      });
    }
    if (b.confirm !== phrase) throw new HttpError(400, `confirm must be exactly "${phrase}"`);
    const now = Date.now();
    await db
      .prepare("UPDATE users SET deleting_at = ?, deleting_by = ?, suspended_at = COALESCE(suspended_at, ?) WHERE id = ? AND deleting_at IS NULL")
      .bind(now, JSON.stringify({ kind: actor.kind, id: actor.id, name: actor.name }), now, id)
      .run();
  }
  return c.json({ user: { id: row.id, name: row.name }, deletion: await userMemory(c.env, id).startWipe(id, actor) }, 202);
});

/**
 * A deletion run in one person's memory (src/deletion.ts, docs/deletion.md): the dry run, the run, its
 * receipt. The answers carry ids, times and scopes, never text.
 */
async function deletionTarget(c: Context<App>): Promise<{ memory: ReturnType<typeof userMemory>; client: Client }> {
  const id = c.req.param("id")!;
  const row = await c.env.CONTROL_DB.prepare("SELECT deleting_at FROM users WHERE id = ?").bind(id).first<{ deleting_at: number | null }>();
  if (!row) throw new HttpError(404, "unknown user");
  if (row.deleting_at !== null) throw new HttpError(409, "this memory is being deleted");
  const actor = c.get("admin");
  const all = ["profile", "project:*", "agent:*"];
  return { memory: userMemory(c.env, id), client: { id: `admin:${actor.id ?? actor.kind}`, userId: id, name: actor.name, agent: "admin", provider: "rhizome", grants: { read: all, write: all } } };
}

admin.post("/users/:id/deletions/preview", async (c) => {
  const input = previewInput(await body(c));
  const { memory, client } = await deletionTarget(c);
  return deletionAnswer(await memory.deletionPreview(client, input.select, input.equal, false, input.limit));
});

admin.post("/users/:id/deletions", async (c) => {
  const input = runInput(await body(c));
  const { memory, client } = await deletionTarget(c);
  return deletionAnswer(await memory.deletionRun(client, input.targets, input.equal, input.hash));
});

admin.get("/users/:id/deletions/:hash/receipt", async (c) => {
  const { memory, client } = await deletionTarget(c);
  return deletionAnswer(await memory.deletionRunReceipt(client, c.req.param("hash")));
});

/** Where a person's deletion stands: `none`, `deleting` (with its step), or `deleted` once the person is gone. */
admin.get("/users/:id/deletion", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.CONTROL_DB.prepare("SELECT deleting_at FROM users WHERE id = ?").bind(id).first<{ deleting_at: number | null }>();
  if (!row) {
    const at = await userDeletedAt(c.env, id);
    if (!at) throw new HttpError(404, "unknown user");
    return c.json({ state: "deleted", at });
  }
  if (row.deleting_at === null) return c.json({ state: "none" });
  return c.json({ ...(await userMemory(c.env, id).wipeProgress()), confirmedAt: row.deleting_at });
});

// People from stem (src/people.ts, docs/stem.md).
admin.use("/stem/*", async (c, next) => {
  const problem = stemProblem(c.env);
  if (problem) throw new HttpError(404, `stem is not configured (${problem})`);
  await next();
});
admin.use("/users/:id/stem", async (c, next) => {
  const problem = stemProblem(c.env);
  if (problem) throw new HttpError(404, `stem is not configured (${problem})`);
  await next();
});

/** What the switch to stem would do to every person here. Reads only. */
admin.get("/stem/preflight", async (c) => c.json(await preflight(c.env)));

/** Reconcile with stem's directory now, and bring every memory in line. `{"suspendNow": true}` suspends people missing from it at once, without waiting for a second run. */
admin.post("/stem/sync", async (c) => {
  const b = await body<{ suspendNow?: unknown }>(c);
  return c.json(await reconcile(c.env, Date.now(), { suspendNow: b.suspendNow === true, everyone: true }));
});

/** Links a person to a stem account by hand, for an address that differs between the two. */
admin.put("/users/:id/stem", async (c) => {
  const b = await body<{ sub?: string; move?: unknown }>(c);
  const sub = str(b.sub, "sub", 255)?.trim();
  if (!sub) throw new HttpError(400, "sub is required: the person's stem user id");
  const id = c.req.param("id");
  const move = b.move === true;
  const own = await c.env.CONTROL_DB.prepare("SELECT stem_sub FROM users WHERE id = ?").bind(id).first<{ stem_sub: string | null }>();
  const other = await c.env.CONTROL_DB.prepare("SELECT id FROM users WHERE stem_sub = ? AND id != ?").bind(sub, id).first<{ id: string }>();
  const changes = own !== null && own.stem_sub !== sub;
  // A stem account on another person without "move" is refused by linkByHand below.
  if (companyName(c.env) && changes && (move || !other) && (await needsSecondAdmin(c.env, id, other?.id ?? null))) {
    return askSecondAdmin(c, { userId: id, otherId: other?.id ?? null, kind: "stem", value: sub });
  }
  const res = await linkByHand(c.env, id, sub, move);
  if (res === "unknown user") throw new HttpError(404, res);
  if (res === "taken") throw new HttpError(400, 'another person here is linked to this stem account already; send "move": true to move it to this person (the other one keeps their memory, without the account)');
  if (res === "not a member") throw new HttpError(400, "this stem account must be in one of rhizome's organizations in stem");
  const by = c.get("admin");
  if (changes) for (const person of [id, res.movedFrom?.id]) if (person) await tellPerson(c.env, person, `admin:${by.id}`, "link.changed", { kind: "stem", by: by.name });
  return c.json(res);
});

admin.post("/clients/:id/keys", async (c) => {
  const b = await body<{ label?: string; expiresAt?: number | string }>(c);
  try {
    const { userId, ...created } = await createKey(c.env, c.req.param("id"), { label: str(b.label, "label", 120)?.trim() || null, expiresAt: expiresAt(b.expiresAt), issuedBy: c.get("admin").name });
    return c.json({ ...created, ...(await keyIssued(c, userId, c.req.param("id"), created.prefix)) }, 201);
  } catch (e) {
    if (e instanceof Error && e.message === "unknown client") throw new HttpError(404, e.message);
    throw e;
  }
});

admin.get("/clients/:id/keys", async (c) => c.json({ keys: await listKeys(c.env, c.req.param("id")) }));

admin.delete("/clients/:id/keys/:prefix", async (c) => {
  const n = await revokeKey(c.env, c.req.param("id"), c.req.param("prefix"));
  if (!n) throw new HttpError(404, "no active key with this prefix");
  return c.json({ revoked: n });
});

admin.delete("/clients/:id", async (c) => {
  await revokeClient(c.env, c.req.param("id"));
  return c.json({ revoked: true });
});

// Shares between people (src/shares.ts): who opened which project to whom, and ending one. Metadata only; an
// admin can neither open nor extend nor read a share.
admin.get("/shares", async (c) => {
  const limit = c.req.query("limit");
  if (limit !== undefined && !/^\d{1,4}$/.test(limit)) throw new HttpError(400, "limit must be a number");
  return c.json(await listSharesForAdmin(c.env, { limit: limit === undefined ? undefined : Number(limit), before: c.req.query("before"), user: c.req.query("user") }));
});

admin.delete("/shares/:id", async (c) => {
  if (!(await endShareAsAdmin(c.env, c.get("admin"), c.req.param("id")))) throw new HttpError(404, "no open share with this id");
  return c.json({ ended: true });
});

app.route("/v1/admin", admin);

// ------------------------------------------------------------------- memory

const mem = new Hono<App>();
mem.use("*", async (c, next) => {
  const client = await authenticate(c.env, bearer(c), c.executionCtx);
  if (!client) throw new HttpError(401, "missing or invalid API key");
  // A dreamer's key thinks for a memory (src/compute.ts); it cannot read or write it.
  if (client.grants.compute) throw new HttpError(403, "this key is for a dreamer and cannot read or write memory");
  if (c.env.RATE_LIMITER) {
    const { success } = await c.env.RATE_LIMITER.limit({ key: client.id });
    if (!success) throw new HttpError(429, "rate limit exceeded");
  }
  c.set("client", client);
  await next();
});

mem.get("/me", (c) => {
  const { id, name, agent, provider, grants } = c.get("client");
  // `sessions`: what one session was given does not count for another one, so a hook may load the context.
  return c.json({ id, name, agent, provider, grants, features: ["sessions"] });
});

mem.post("/episodes", async (c) => {
  const client = c.get("client");
  const b = await body<{
    scope?: string; sessionId?: string; model?: string; tEvent?: string | number;
    messages?: { role: string; content: string }[]; text?: string; metadata?: Record<string, unknown>;
    facts?: unknown;
  }>(c, 1024 * 1024);
  const scope = writableScope(client, b.scope);
  if (b.messages !== undefined) {
    if (!Array.isArray(b.messages) || b.messages.length > 500) throw new HttpError(400, "messages must be an array of at most 500 items");
    for (const m of b.messages) {
      if (typeof m?.role !== "string" || typeof m?.content !== "string") throw new HttpError(400, "each message needs role and content strings");
    }
  }
  const res = await memory(c).addEpisode(client, {
    scope,
    sessionId: str(b.sessionId, "sessionId", 200),
    model: str(b.model, "model", 200),
    tEvent: parseTime(b.tEvent),
    messages: b.messages?.map((m) => ({ role: m.role.slice(0, 32), content: m.content })),
    text: str(b.text, "text", 500_000),
    metadata: b.metadata,
    ...(b.facts === undefined ? {} : { facts: handedFacts(client, b.facts) }),
  });
  return c.json(res, 201);
});

/** The facts of a conversation this client saved before, from the agent that read it (src/handed.ts). */
mem.post("/episodes/:id/facts", async (c) => {
  const client = c.get("client");
  const b = await body<{ facts?: unknown }>(c, 1024 * 1024);
  const res = await memory(c).readFacts(client, c.req.param("id"), handedFacts(client, b.facts));
  if (res === null) throw new HttpError(404, "no conversation with this id that this client saved");
  if (res === "read") throw new HttpError(409, "this conversation was read already");
  return c.json(res, 201);
});

mem.post("/notes", async (c) => {
  const client = c.get("client");
  const b = await body<{ scope?: string; content?: string; kind?: string; trust?: string; model?: string; tEvent?: string | number; reasons?: unknown; atom?: unknown; relation?: unknown; older?: unknown; entities?: unknown; filed?: unknown }>(c);
  const scope = writableScope(client, b.scope);
  const content = str(b.content, "content", 8000)?.trim();
  if (!content) throw new HttpError(400, "content is required");
  if (b.kind && !NOTE_KINDS.includes(b.kind as NoteKind)) throw new HttpError(400, `kind must be one of ${NOTE_KINDS.join(", ")}`);
  if (b.trust && !TRUST_LEVELS.includes(b.trust as Trust)) throw new HttpError(400, `trust must be one of ${TRUST_LEVELS.join(", ")}`);
  if (b.reasons !== undefined && !(Array.isArray(b.reasons) && b.reasons.every((r) => typeof r === "string"))) throw new HttpError(400, "reasons must be a list of note ids");
  const res = await memory(c).addNote(client, {
    scope,
    content,
    kind: b.kind as NoteKind | undefined,
    trust: b.trust as Trust | undefined,
    model: str(b.model, "model", 200),
    tEvent: parseTime(b.tEvent),
    reasons: b.reasons as string[] | undefined,
    ...(b.atom && typeof b.atom === "object" && !Array.isArray(b.atom) ? { atom: b.atom as Record<string, unknown> } : {}),
    ...([b.relation, b.older, b.entities, b.filed].some((v) => v !== undefined) ? { sorting: handed(() => parseSorting(b)) } : {}),
  });
  return c.json(res, 201);
});

/** Atoms (docs/atoms.md), all of them or none. Takes the same atoms as the MCP tool record, for hooks and scripts. */
mem.post("/atoms", async (c) => {
  if (!atomsEnabled(c.env)) throw new HttpError(404, "atoms are off");
  const client = c.get("client");
  const b = await body<{
    atoms?: unknown;
    scope?: string;
    project?: unknown;
    context?: Record<string, unknown> | null;
    session?: { id?: unknown; agent?: unknown; model?: unknown } | null;
    transcript?: { messages?: unknown; text?: unknown } | null;
  }>(c, 1024 * 1024);
  if (!Array.isArray(b?.atoms)) throw new HttpError(400, "atoms must be a list");
  for (const k of ["context", "session", "transcript"] as const) if (b[k] && (typeof b[k] !== "object" || Array.isArray(b[k]))) throw new HttpError(400, `${k} must be an object`);
  const context = b.context ?? {};
  const extra = Object.keys(context).find((k) => !["machine", "agent", "project", "repo"].includes(k));
  if (extra !== undefined) throw new HttpError(400, `context takes machine, agent, project and repo, not ${extra}`);
  const project = b.project ?? undefined;
  if (project !== undefined && (typeof project !== "string" || !isValidSlug(project))) throw new HttpError(400, "invalid project");
  const messages = b.transcript?.messages ?? undefined;
  if (messages !== undefined && (!Array.isArray(messages) || messages.length > 500 || messages.some((m) => typeof m?.role !== "string" || typeof m?.content !== "string"))) {
    throw new HttpError(400, "transcript.messages must be a list of at most 500 messages with role and content strings");
  }
  const sessionId = str(b.session?.id ?? undefined, "session.id", 200);
  const res = await memory(c).recordAtoms(client, {
    atoms: b.atoms,
    scope: writableScope(client, b.scope ?? (project ? `project:${project}` : undefined)),
    project,
    context: { agent: b.session?.agent, ...context },
    sessionId,
    model: str(b.session?.model ?? undefined, "session.model", 200),
    transcript: b.transcript ? { messages: (messages as { role: string; content: string }[] | undefined)?.map((m) => ({ role: m.role.slice(0, 32), content: m.content })), text: str(b.transcript.text ?? undefined, "transcript.text", 500_000) } : undefined,
    // A hook speaks for an agent's session, which may have been given walled memory without naming itself.
    track: { conversation: sessionId, window: true },
  });
  if (!res.ok) return c.json({ error: atomErrorText(res.errors), errors: res.errors }, 400);
  return c.json({ atoms: res.atoms, episode: res.episode, walled: res.walled }, 201);
});

mem.post("/recall", async (c) => {
  const client = c.get("client");
  const b = await body<{
    query?: string;
    scopes?: string[];
    project?: string;
    limit?: number;
    budgetTokens?: number;
    rerank?: boolean;
    queries?: unknown;
    from?: unknown;
    to?: unknown;
    asOf?: unknown;
    features?: unknown;
    cards?: unknown;
  }>(c);
  const query = str(b.query, "query", 2000)?.trim();
  if (!query) throw new HttpError(400, "query is required");
  if (b.project !== undefined && (typeof b.project !== "string" || !isValidSlug(b.project))) throw new HttpError(400, "invalid project");
  if (b.scopes !== undefined && (!Array.isArray(b.scopes) || b.scopes.some((s) => typeof s !== "string" || !isValidScope(s)))) {
    throw new HttpError(400, "scopes must be an array of valid scopes");
  }
  if (b.queries !== undefined && (!Array.isArray(b.queries) || b.queries.length > 4 || b.queries.some((q) => typeof q !== "string" || q.length > 500))) {
    throw new HttpError(400, "queries must be at most 4 strings of up to 500 characters");
  }
  if (b.features !== undefined && (!Array.isArray(b.features) || b.features.length > 10 || b.features.some((f) => typeof f !== "string" || f.length > 32))) {
    throw new HttpError(400, "features must be an array of feature names");
  }
  let from: number | undefined;
  let to: number | undefined;
  let asOf: number | undefined;
  try {
    from = parseRangeBound(b.from, false);
    to = parseRangeBound(b.to, true);
    asOf = parseRangeBound(b.asOf, true);
  } catch {
    throw new HttpError(400, "from, to and asOf must be ISO 8601 dates or times");
  }
  // A date as asOf means the end of that day.
  if (asOf !== undefined && typeof b.asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.asOf.trim())) asOf -= 1;
  const scopes = recallScopes(client, b.scopes, b.project);
  const res = await memory(c).recall(client, {
    query,
    scopes,
    limit: typeof b.limit === "number" ? b.limit : undefined,
    budgetTokens: typeof b.budgetTokens === "number" ? Math.min(Math.max(b.budgetTokens, 100), 16_000) : undefined,
    rerank: b.rerank,
    queries: b.queries as string[] | undefined,
    from,
    to,
    asOf,
    features: b.features as string[] | undefined,
    cards: typeof b.cards === "boolean" ? b.cards : undefined,
  });
  return c.json({ ...res, scopes });
});

mem.get("/context", async (c) => {
  const client = c.get("client");
  const project = c.req.query("project");
  if (project !== undefined && !isValidSlug(project)) throw new HttpError(400, "invalid project");
  const scopes = recallScopes(client, scopeList(c.req.query("scopes")), project);
  const budget = Number(c.req.query("budget") ?? 1500);
  const res = await memory(c).context(client, scopes, Number.isFinite(budget) ? Math.min(Math.max(budget, 100), 16_000) : 1500);
  c.header("ETag", `"${res.version}"`);
  if (c.req.header("if-none-match") === `"${res.version}"`) return c.body(null, 304);
  return c.json({ ...res, scopes });
});

mem.get("/blocks", async (c) => {
  const client = c.get("client");
  const scopes = recallScopes(client, scopeList(c.req.query("scopes")), c.req.query("project"));
  return c.json({ blocks: await memory(c).listBlocks(client, scopes) });
});

mem.put("/blocks/:label", async (c) => {
  const client = c.get("client");
  const label = c.req.param("label");
  if (!isValidSlug(label)) throw new HttpError(400, "label must be a lowercase slug, e.g. working-style");
  const b = await body<{ scope?: string; value?: string; description?: string; charLimit?: number; ifVersion?: number }>(c);
  const scope = writableScope(client, b.scope);
  const value = str(b.value, "value", 20_000);
  if (value === undefined) throw new HttpError(400, "value is required");
  const charLimit = b.charLimit === undefined ? undefined : Number(b.charLimit);
  if (charLimit !== undefined && (!Number.isInteger(charLimit) || charLimit < 100 || charLimit > 20_000)) {
    throw new HttpError(400, "charLimit must be an integer between 100 and 20000");
  }
  const ifVersion = b.ifVersion === undefined ? undefined : Number(b.ifVersion);
  if (ifVersion !== undefined && (!Number.isInteger(ifVersion) || ifVersion < 0)) throw new HttpError(400, "ifVersion must be the block's version, or 0 for a new block");
  return c.json(await memory(c).putBlock(client, { scope, label, value, description: str(b.description, "description", 500), charLimit, ifVersion }));
});

mem.delete("/blocks/:label", async (c) => {
  const client = c.get("client");
  const label = c.req.param("label");
  if (!isValidSlug(label)) throw new HttpError(400, "label must be a lowercase slug, e.g. working-style");
  const scope = writableScope(client, c.req.query("scope"));
  if (!(await memory(c).deleteBlock(client, scope, label))) throw new HttpError(404, "block not found");
  return c.json({ deleted: 1, scope, label });
});

mem.get("/blocks/:label/versions", async (c) => {
  const client = c.get("client");
  const label = c.req.param("label");
  if (!isValidSlug(label)) throw new HttpError(400, "label must be a lowercase slug, e.g. working-style");
  const scopes = recallScopes(client, scopeList(c.req.query("scopes")), c.req.query("project"));
  return c.json({ versions: await memory(c).blockVersions(client, scopes, label) });
});

mem.get("/episodes", async (c) => {
  const client = c.get("client");
  const scopes = recallScopes(client, scopeList(c.req.query("scopes")), c.req.query("project"));
  const cursor = c.req.query("cursor");
  return c.json(await memory(c).listEpisodes(client, scopes, cursor ? Number(cursor) : undefined, Number(c.req.query("limit") ?? 50)));
});

mem.get("/episodes/:id", async (c) => {
  const ep = await memory(c).getEpisode(c.get("client"), c.req.param("id"));
  if (!ep) throw new HttpError(404, "episode not found");
  return c.json(ep);
});

// `?equal=keep|delete` says what happens to the same words from another source. Without it FORGET_EQUAL does.
mem.delete("/items/:id", async (c) => {
  const equal = c.req.query("equal");
  if (equal !== undefined && !isForgetEqual(equal)) throw new HttpError(400, "equal must be keep or delete");
  const res = await memory(c).forget(c.get("client"), c.req.param("id"), equal);
  if (res.deleted === 0) throw new HttpError(404, "nothing found with this id");
  return c.json(res);
});

// The receipt of a note, an excerpt or a conversation's record (src/receipts.ts): what the write chain
// holds about it, or about its deletion. It names other ids of that day, like the chain itself.
mem.get("/items/:id/receipt", async (c) => {
  const client = c.get("client");
  if (!readsEverything(client)) throw new HttpError(403, "a receipt needs read access to every scope (profile, project:*, agent:*)");
  const res = await memory(c).receipt(client, c.req.param("id"));
  if ("error" in res) throw new HttpError(res.status, res.error);
  return c.json(res.receipt);
});

// Merged notes that have no conversation of their own any more (src/forget.ts), as ids. Read only.
mem.get("/forget/leftovers", async (c) => {
  const client = c.get("client");
  if (!readsEverything(client)) throw new HttpError(403, "leftovers need read access to every scope (profile, project:*, agent:*)");
  const left = await memory(c).forgetLeftovers(client);
  return c.json({ counts: { merged: left.merged.length, current: left.current.length, unknown: left.unknown.length }, ...left });
});

mem.get("/export", async (c) => {
  const client = c.get("client");
  if (!client.grants.read.includes("project:*") || !can(client, "read", "profile")) {
    throw new HttpError(403, "export needs read access to profile and all projects");
  }
  const section = c.req.query("section");
  if (isExportSection(section)) {
    // The activity log and the write chain name ids across the whole memory, so they need read access to all of it.
    if ((section === "audit" || section === "chain") && !readsEverything(client)) throw new HttpError(403, `the ${section} section needs read access to every scope (profile, project:*, agent:*)`);
    const limit = c.req.query("limit");
    return c.json(await memory(c).exportSection(client, section, c.req.query("after") ?? "", limit === undefined ? undefined : Number(limit)));
  }
  if (section !== undefined && section !== "memory") throw new HttpError(400, `section must be one of memory, ${EXPORT_SECTIONS.join(", ")}`);
  return c.json(await memory(c).exportPage(client, c.req.query("after") ?? "", Number(c.req.query("limit") ?? 500)));
});

mem.post("/import", async (c) => {
  const client = c.get("client");
  const b = await body<{ content?: string; format?: string; scope?: string; kind?: string; trust?: string; fileName?: string }>(c, MAX_IMPORT_CHARS * 2);
  const content = str(b.content, "content", MAX_IMPORT_CHARS);
  if (!content?.trim()) throw new HttpError(400, "content is required");
  const format = (b.format ?? "markdown") as ImportFormat;
  if (!IMPORT_FORMATS.includes(format)) throw new HttpError(400, `format must be one of ${IMPORT_FORMATS.join(", ")}`);
  if (b.kind && !NOTE_KINDS.includes(b.kind as NoteKind)) throw new HttpError(400, `kind must be one of ${NOTE_KINDS.join(", ")}`);
  if (b.trust && !TRUST_LEVELS.includes(b.trust as Trust)) throw new HttpError(400, `trust must be one of ${TRUST_LEVELS.join(", ")}`);
  const scope = writableScope(client, b.scope);
  const notes = parseMemoryFile(content, format);
  if (!notes.length) throw new HttpError(400, "found nothing to import");
  const res = await memory(c).importNotes(client, {
    scope,
    notes,
    kind: b.kind as NoteKind | undefined,
    trust: (b.trust as Trust | undefined) ?? importTrust(format),
    source: str(b.fileName, "fileName", 200) ?? format,
  });
  return c.json({ scope, added: res.added, skipped: res.skipped }, 201);
});

mem.get("/stats", async (c) => {
  const client = c.get("client");
  return c.json(readsProjects(client) ? await memory(c).stats(client) : await memory(c).scopeStats(client));
});

// The write chain (src/chain.ts): hashes over every write, sealed per UTC day. Like the audit
// section it covers the whole memory, so it needs read access to every scope.
mem.get("/chain", async (c) => {
  const client = c.get("client");
  if (!readsEverything(client)) throw new HttpError(403, "the write chain needs read access to every scope (profile, project:*, agent:*)");
  return c.json(await memory(c).chainStatus(client));
});

mem.get("/chain/verify", async (c) => {
  const client = c.get("client");
  if (!readsEverything(client)) throw new HttpError(403, "the write chain needs read access to every scope (profile, project:*, agent:*)");
  return c.json(await memory(c).chainVerify(client));
});

// Standing orders (src/orders.ts, docs/standing-orders.md). On by default; STANDING_ORDERS=off turns them off.
// Agents may read, check and propose orders; only the person activates, disables or deletes them (explorer).
mem.use("/orders/*", async (c, next) => {
  if (!ordersEnabled(c.env)) throw new HttpError(404, "standing orders are off");
  await next();
});
mem.use("/orders", async (c, next) => {
  if (!ordersEnabled(c.env)) throw new HttpError(404, "standing orders are off");
  await next();
});

function orderScopes(client: Client, project: string | null | undefined): string[] {
  if (project !== undefined && project !== null && !isValidSlug(project)) throw new HttpError(400, "invalid project");
  return ["profile", ...(project ? [`project:${project}`] : [])].filter((s) => can(client, "read", s));
}

mem.get("/orders", async (c) => {
  const client = c.get("client");
  const res = await memory(c).listOrders(client, orderScopes(client, c.req.query("project")));
  const etag = `"orders-${res.version}"`;
  c.header("ETag", etag);
  if (c.req.header("if-none-match") === etag) return c.body(null, 304);
  return c.json(res);
});

mem.post("/orders", async (c) => {
  const client = c.get("client");
  const b = await body<{ project?: string; says?: unknown; action?: unknown; when?: unknown; saidByUser?: unknown }>(c);
  if (b.project !== undefined && (typeof b.project !== "string" || !isValidSlug(b.project))) throw new HttpError(400, "invalid project");
  const scope = b.project ? `project:${b.project}` : "profile";
  if (!can(client, "write", scope)) throw new HttpError(403, `no write access to scope ${scope}`);
  const order = await memory(c).addOrder(client, { scope, rule: { says: b.says, action: b.action, when: b.when }, state: b.saidByUser === true ? "active" : "proposed" });
  return c.json(order, 201);
});

/**
 * The check a pre-tool-call hook asks for. The body is the hook's own input; the
 * answer is in the format of the harness (?format=claude|codex|cursor|gemini). The
 * project is ?project= or the name of the folder the agent works in.
 */
mem.post("/orders/check", async (c) => {
  const client = c.get("client");
  const format = (c.req.query("format") ?? "claude") as HookFormat;
  if (!HOOK_FORMATS.includes(format)) throw new HttpError(400, `format must be one of ${HOOK_FORMATS.join(", ")}`);
  const input = await body<Record<string, unknown>>(c, 1024 * 1024);
  const call = callFromHook(input);
  if (!call) throw new HttpError(400, "the body must be a hook input with tool_name and tool_input");
  const project = c.req.query("project") ?? projectFromPath(cwdFromHook(input));
  const session = typeof input.session_id === "string" ? input.session_id : typeof input.conversation_id === "string" ? input.conversation_id : undefined;
  const decision = await memory(c).checkToolCall(client, orderScopes(client, project), call, session, session ? { conversation: session } : undefined);
  return c.json(hookOutput(format, decision));
});

app.route("/v1/memory", mem);
app.route("/v1/compute", compute);

const CHECKER_PATHS = ["/check", "/check.html"];

/** The explorer's policy (also in web/public/_headers, which covers everything but the page itself). */
const EXPLORER_CSP =
  "default-src 'self'; script-src 'self' 'nonce-{nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The receipt checker (web/public/check.html) is one file with its script inside, so that it also
 * works saved to disk. Its policy allows no request at all, and the sandbox gives it an origin of
 * its own: nothing in a receipt someone opens there can reach the explorer's session.
 */
const CHECKER_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-scripts allow-modals allow-downloads";

/**
 * Gives the explorer page a fresh script nonce. Cloudflare's bot detection injects an
 * inline script into HTML and adds the nonce it finds in this header to it, so the
 * policy can stay strict without 'unsafe-inline'. The page's own scripts are files.
 */
export function withScriptNonce(res: Response, path = "/"): Response {
  if (!(res.headers.get("content-type") ?? "").startsWith("text/html")) return res;
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  const nonce = btoa(String.fromCharCode(...bytes));
  const out = new Response(res.body, res);
  out.headers.set("content-security-policy", CHECKER_PATHS.includes(path) ? CHECKER_CSP : EXPLORER_CSP.replace("{nonce}", nonce));
  out.headers.set("cache-control", "no-store");
  return out;
}

app.notFound(async (c) => {
  // Everything else is the explorer's single-page app.
  const api = ["/v1/", "/ui/api/", "/oauth/", "/.well-known/", "/auth/"].some((p) => c.req.path.startsWith(p));
  if (c.env.ASSETS && (c.req.method === "GET" || c.req.method === "HEAD") && !api) {
    return withScriptNonce(await c.env.ASSETS.fetch(c.req.raw), c.req.path);
  }
  return c.json({ error: "not found" }, 404);
});

export default {
  fetch: app.fetch,
  /** Every 10 minutes: reconcile with stem. Nightly: reflection for every person (consolidation, decay, profile distillation). */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (event.cron === RECONCILE_CRON) {
      if (authMode(env) !== "stem" || stemProblem(env)) return;
      ctx.waitUntil(
        reconcile(env).then(
          (r) => console.log("reconcile", JSON.stringify({ ...r, errors: r.errors.length })),
          (e) => console.error("reconcile failed:", oneLine(e)),
        ),
      );
      return;
    }
    const { results } = await env.CONTROL_DB.prepare("SELECT id FROM users WHERE suspended_at IS NULL").all<{ id: string }>();
    // Deletions that were confirmed: wake each one, in case its run stopped (it goes on where it was).
    const deleting = await env.CONTROL_DB.prepare("SELECT id, deleting_by FROM users WHERE deleting_at IS NOT NULL").all<{ id: string; deleting_by: string }>();
    ctx.waitUntil(
      Promise.allSettled([
        ...results.map((u) => env.MEMORY.get(env.MEMORY.idFromName(`user:${u.id}`)).requestReflection()),
        ...deleting.results.map((u) => env.MEMORY.get(env.MEMORY.idFromName(`user:${u.id}`)).startWipe(u.id, JSON.parse(u.deleting_by) as AdminActor)),
        cleanupOAuth(env),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;
