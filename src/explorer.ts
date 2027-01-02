// SPDX-License-Identifier: MIT
//
// API of the memory explorer (the web UI). Every request comes from a signed-in
// person (see identity.ts); their session selects the person's memory.
// The explorer acts as the owner and sees every scope, including agents' private ones.

import { Hono, type Context } from "hono";
import { mapTime } from "./as-of";
import { approveKey, endKey, keysOf, openLinkChanges, stopLinkChange } from "./approvals";
import { companyName, type Env } from "./env";
import { authMode, signedIn, signInHint, signInProblem, signInUrl } from "./identity";
import { EXPORT_SECTIONS, isExportSection, MAX_REASONS, type MemoryObject, type Settle } from "./memory-object";
import { deletionAnswer, previewInput, runInput } from "./deletion";
import { isForgetEqual } from "./forget";
import { MAX_NODES } from "./map";
import { FINDINGS, isFindingKind } from "./checklist";
import { listClients } from "./auth";
import { isValidScope, type Client } from "./scopes";
import { disconnect, listConnections } from "./oauth";
import { CHECK_BUDGET, evaluate, ordersEnabled, parseRule, type ToolCall } from "./orders";
import { cleanPath, FOLDER_FILE, isAssistant, type ListedMemory, MAX_ENTRY_CHARS, MAX_MEMORIES, parseMemoryList, MAX_FOLDER_FILES, MAX_FOLDER_PAGE_CHARS, MAX_IMPORT_CHARS } from "./importers";
import { changeShare, endShare, findColleague, listShares, listWalks, openShare, previewShare, readShare, shareActivity, shareRecord, sharingEnabled, writeToShare } from "./shares";
import type { GuestRequest } from "./guest";
import { visible } from "./visible";
import { MARKS } from "./walk";
import { stemIssuer } from "./stem";
import { DATA_SLOT, offlineFile } from "../web/src/offline";
import { type Entry, refOf } from "../web/src/activityLog";

type Explorer = { Bindings: Env; Variables: { client: Client; email: string } };
export const explorer = new Hono<Explorer>();

const json = (c: { json: (b: unknown, s?: number) => Response }, status: number, error: string) => c.json({ error }, status);

explorer.use("*", async (c, next) => {
  const problem = signInProblem(c.env);
  if (problem) return json(c, 404, `the explorer is disabled (${problem})`);
  const state = await signedIn(c.env, c.req.raw);
  if (!state.ok && state.reason === "suspended") return json(c, 403, "your access to rhizome was removed in stem. Your memory is kept; ask the person who runs this rhizome to add you again");
  if (!state.ok && state.reason !== "unlinked") {
    const error = state.reason === "stem-unreachable" ? "stem can't be reached, so your sign-in can't be confirmed" : signInHint(c.env).toLowerCase();
    return c.json({ error, signIn: signInUrl(c.env) }, 401);
  }
  // Same-origin JSON only: a cross-site form post cannot set this header.
  if (c.req.method !== "GET" && c.req.header("x-rhizome") !== "1") return json(c, 403, "missing x-rhizome header");
  c.header("cache-control", "no-store");
  if (!state.ok) {
    // Signed in without stem, with an address no person here has: /me says so, everything else is refused below.
    c.set("email", state.email);
    return next();
  }
  const identity = state.identity;
  c.set("email", identity.email);
  c.set("client", {
    id: `web:${identity.userId}`,
    userId: identity.userId,
    name: "memory explorer",
    agent: "web",
    provider: "rhizome",
    grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] },
  });
  c.header("cache-control", "no-store");
  await next();
});

function memory(env: Env, client: Client): DurableObjectStub<MemoryObject> {
  return env.MEMORY.get(env.MEMORY.idFromName(`user:${client.userId}`));
}

/** Every scope the person has, discovered from their memory. */
async function allScopes(env: Env, client: Client): Promise<string[]> {
  return (await memory(env, client).scopes(client)).filter(isValidScope);
}

const isIdList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MAX_REASONS && v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 64);

function requested(raw: string | undefined, all: string[]): string[] {
  if (!raw) return all;
  const wanted = new Set(raw.split(",").map((s) => s.trim()));
  return all.filter((s) => wanted.has(s));
}

explorer.get("/me", async (c) => {
  const client = c.get("client") as Client | undefined;
  const mode = authMode(c.env);
  // A sign-out button only makes sense when rhizome owns the session.
  const signOut = mode === "stem" || mode === "password" ? "/auth/logout" : null;
  if (!client) return c.json({ email: c.get("email"), linked: false, signOut });
  // The person's stem account page: passkeys, devices, apps with access.
  const issuer = mode === "stem" ? stemIssuer(c.env) : null;
  const account = issuer ? `${issuer}/account` : null;
  const stub = memory(c.env, client);
  const [stats, scopes] = await Promise.all([stub.stats(client), stub.scopes(client)]);
  // With a password there is one person, so nobody to share with.
  return c.json({ email: c.get("email"), linked: true, userId: client.userId, stats, scopes, account, signOut, sharing: sharingEnabled(c.env) && mode !== "password", orders: ordersEnabled(c.env) });
});

explorer.use("*", async (c, next) => {
  if (!c.get("client")) return json(c, 403, "no memory is linked to this email address");
  await next();
});

/** The time a question about the map names (src/as-of.ts), or the complaint about it. */
const timeOf = (c: { req: { query(name: string): string | undefined } }) => mapTime(c.req.query("asOf"), c.req.query("clock"), c.req.query("since"));

explorer.get("/graph", async (c) => {
  const client = c.get("client");
  const scopes = requested(c.req.query("scopes"), await allScopes(c.env, client));
  const at = timeOf(c);
  if (typeof at === "string") return json(c, 400, at);
  const limit = Number(c.req.query("limit") ?? 900);
  return c.json(await memory(c.env, client).graph(client, scopes, Number.isFinite(limit) ? limit : 900, at));
});

// The map at any size: cells with counts, the notes of one cell page by page, and where a note stands.
explorer.get("/map", async (c) => {
  const client = c.get("client");
  const scopes = requested(c.req.query("scopes"), await allScopes(c.env, client));
  const at = timeOf(c);
  if (typeof at === "string") return json(c, 400, at);
  return c.json(await memory(c.env, client).map(client, scopes, at));
});

// What runs below ground: the things that notes on several topics mention, and how often on each.
explorer.get("/map/lines", async (c) => {
  const client = c.get("client");
  const scopes = requested(c.req.query("scopes"), await allScopes(c.env, client));
  const at = timeOf(c);
  if (typeof at === "string") return json(c, 400, at);
  return c.json(await memory(c.env, client).mapLines(client, scopes, at));
});

// Where the explorer drew the scopes, kept once per scope so the map looks the same on the next visit.
explorer.post("/map/sites", async (c) => {
  const client = c.get("client");
  const body = await c.req.json<{ sites?: Record<string, unknown> }>().catch(() => null);
  if (!body?.sites || typeof body.sites !== "object") return json(c, 400, "sites is required");
  return c.json({ placed: await memory(c.env, client).mapPlace(client, await allScopes(c.env, client), body.sites) });
});

explorer.get("/map/notes", async (c) => {
  const client = c.get("client");
  const cell = c.req.query("cell") ?? "";
  if (!cell || cell.length > 400) return json(c, 400, "cell is required");
  const at = timeOf(c);
  if (typeof at === "string") return json(c, 400, at);
  const limit = Number(c.req.query("limit") ?? 200);
  const page = await memory(c.env, client).mapNotes(client, await allScopes(c.env, client), cell, c.req.query("cursor"), Number.isFinite(limit) ? limit : 200, at);
  return page ? c.json(page) : json(c, 404, "no such topic or building");
});

// The notes, conversations and links the map draws when a scope is opened: at most `limit` notes, spread over its topics.
explorer.get("/map/district", async (c) => {
  const client = c.get("client");
  const [scope] = requested(c.req.query("scope") || "-", await allScopes(c.env, client));
  if (!scope) return json(c, 404, "no such scope");
  const at = timeOf(c);
  if (typeof at === "string") return json(c, 400, at);
  const limit = Number(c.req.query("limit") ?? 1200);
  return c.json(await memory(c.env, client).mapDistrict(client, scope, Number.isFinite(limit) ? limit : 1200, at));
});

// Named notes and conversations with their place on the map: search hits, and the note a link opens.
explorer.get("/map/nodes", async (c) => {
  const client = c.get("client");
  const ids = (c.req.query("ids") ?? "").split(",").filter((id) => id && id.length <= 100).slice(0, MAX_NODES);
  if (ids.length === 0) return json(c, 400, "ids is required");
  const at = timeOf(c);
  if (typeof at === "string") return json(c, 400, at);
  return c.json(await memory(c.env, client).mapNodes(client, await allScopes(c.env, client), ids, at));
});

// How many claims (docs/atoms.md) stand where on the map, by one of their fields, and the claims behind a number.
explorer.get("/map/fields", async (c) => {
  const client = c.get("client");
  return c.json(await memory(c.env, client).mapFields(client, requested(c.req.query("scopes"), await allScopes(c.env, client)), c.req.query("field")));
});

explorer.get("/map/claims", async (c) => {
  const client = c.get("client");
  const [scope] = requested(c.req.query("scope") || "-", await allScopes(c.env, client));
  const { topic = "", field = "", value = "" } = c.req.query();
  if (!scope) return json(c, 404, "no such scope");
  if (!topic || !field || !value || topic.length + field.length + value.length > 1000) return json(c, 400, "topic, field and value are required");
  return c.json(await memory(c.env, client).mapClaims(client, scope, topic, field, value));
});

explorer.get("/map/locate", async (c) => {
  const client = c.get("client");
  const id = c.req.query("id") ?? "";
  if (!id || id.length > 100) return json(c, 400, "id is required");
  const at = await memory(c.env, client).mapLocate(client, await allScopes(c.env, client), id);
  return at ? c.json(at) : json(c, 404, "this note is not on the map");
});

explorer.post("/search", async (c) => {
  const client = c.get("client");
  const b = (await c.req.json().catch(() => ({}))) as { query?: unknown; scopes?: unknown; limit?: unknown };
  const query = typeof b.query === "string" ? b.query.trim().slice(0, 2000) : "";
  if (!query) return json(c, 400, "query is required");
  const all = await allScopes(c.env, client);
  const scopes = Array.isArray(b.scopes) && b.scopes.length ? all.filter((s) => (b.scopes as unknown[]).includes(s)) : all;
  const started = Date.now();
  const res = await memory(c.env, client).recall(client, {
    query,
    scopes,
    limit: typeof b.limit === "number" ? Math.min(Math.max(b.limit, 1), 50) : 20,
    budgetTokens: 16_000,
    faded: true,
  });
  return c.json({ ...res, scopes, totalMs: Date.now() - started });
});

explorer.get("/items/:id", async (c) => {
  const client = c.get("client");
  const res = await memory(c.env, client).detail(client, c.req.param("id"));
  return res ? c.json(res) : json(c, 404, "not found");
});

explorer.post("/items/:id/confirm", async (c) => {
  const client = c.get("client");
  const res = await memory(c.env, client).confirm(client, c.req.param("id"));
  return res ? c.json(res) : json(c, 404, "not found");
});

/** Move a note out of its project to the profile. GET says what would go along; the journal takes a move back. */
explorer.get("/items/:id/move", async (c) => {
  const client = c.get("client");
  const res = await memory(c.env, client).previewMove(client, c.req.param("id"));
  if (!res) return json(c, 404, "not found");
  return "why" in res ? json(c, 409, res.why) : c.json(res);
});

explorer.post("/items/:id/move", async (c) => {
  const client = c.get("client");
  const res = await memory(c.env, client).moveToProfile(client, c.req.param("id"));
  if (!res) return json(c, 404, "not found");
  return "why" in res ? json(c, 409, res.why) : c.json(res);
});

/** New words for a note: they take its place, and the old note stays in the history. */
explorer.post("/items/:id/revise", async (c) => {
  const client = c.get("client");
  const b = (await c.req.json().catch(() => ({}))) as { content?: unknown };
  const content = typeof b.content === "string" ? b.content.trim() : "";
  if (!content || content.length > 8000) return json(c, 400, "content must be 1 to 8000 characters");
  const res = await memory(c.env, client).revise(client, c.req.param("id"), content);
  if (!res) return json(c, 404, "not found");
  return res.revised ? c.json(res) : json(c, 409, res.why);
});

/** What a decision rests on: the whole list of note ids. */
explorer.put("/items/:id/reasons", async (c) => {
  const client = c.get("client");
  const b = (await c.req.json().catch(() => ({}))) as { reasons?: unknown };
  if (!isIdList(b.reasons)) return json(c, 400, "reasons must be a list of note ids");
  const res = await memory(c.env, client).setReasons(client, c.req.param("id"), b.reasons);
  return res ? c.json(res) : json(c, 404, "not found");
});

explorer.delete("/items/:id", async (c) => {
  const client = c.get("client");
  const equal = c.req.query("equal");
  if (equal !== undefined && !isForgetEqual(equal)) return json(c, 400, "equal must be keep or delete");
  const res = await memory(c.env, client).forget(client, c.req.param("id"), equal);
  return res.deleted ? c.json(res) : json(c, 404, "not found");
});

// A deletion run (src/deletion.ts, docs/deletion.md): the dry run, the run, its receipt. For the
// signed-in person; an agent's key has no way here.
explorer.post("/deletions/preview", async (c) => {
  const client = c.get("client");
  const input = previewInput(await c.req.json().catch(() => null));
  return deletionAnswer(await memory(c.env, client).deletionPreview(client, input.select, input.equal, true, input.limit));
});

explorer.post("/deletions", async (c) => {
  const client = c.get("client");
  const input = runInput(await c.req.json().catch(() => null));
  return deletionAnswer(await memory(c.env, client).deletionRun(client, input.targets, input.equal, input.hash));
});

explorer.get("/deletions/:hash/receipt", async (c) => {
  const client = c.get("client");
  return deletionAnswer(await memory(c.env, client).deletionRunReceipt(client, c.req.param("hash")));
});

// Takes back the atoms that were added to older notes. The notes stay.
explorer.delete("/atoms/backfill", async (c) => {
  const client = c.get("client");
  return c.json(await memory(c.env, client).removeBackfill(client));
});

// The receipt as one file: the checker page with the receipt inside. It prints, and it checks
// itself offline. The same page without a receipt is at /check.html.
explorer.get("/items/:id/receipt.html", async (c) => {
  const client = c.get("client");
  const id = c.req.param("id");
  const res = await memory(c.env, client).receipt(client, id);
  if ("error" in res) return json(c, res.status, res.error);
  // Static assets answer /check.html with a redirect to /check on Cloudflare.
  let page = await c.env.ASSETS?.fetch(new URL("/check.html", c.req.url).href);
  const moved = page?.headers.get("location");
  if (page && page.status >= 300 && page.status < 400 && moved) page = await c.env.ASSETS!.fetch(new URL(moved, c.req.url).href);
  const html = page?.ok ? await page.text() : "";
  if (!html.includes(DATA_SLOT)) return json(c, 404, "this server has no checker page (run npm run build:web)");
  const name = `rhizome-${res.receipt.type === "deletion" ? "deletion-" : ""}receipt-${id.replace(/[^A-Za-z0-9_-]/g, "")}.html`;
  // Not sent as text/html: Cloudflare adds a script of its own to HTML on the way, and this file is to be kept.
  return new Response(offlineFile(html, res.receipt), {
    headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox" },
  });
});

explorer.post("/notes", async (c) => {
  const client = c.get("client");
  const b = (await c.req.json().catch(() => ({}))) as { content?: unknown; scope?: unknown; kind?: unknown; reasons?: unknown; quoted?: unknown };
  const content = typeof b.content === "string" ? b.content.trim() : "";
  if (!content || content.length > 8000) return json(c, 400, "content must be 1 to 8000 characters");
  const scope = typeof b.scope === "string" && isValidScope(b.scope) ? b.scope : "profile";
  const kinds = ["preference", "decision", "fact", "learning", "note"] as const;
  const kind = kinds.find((k) => k === b.kind) ?? "note";
  if (b.reasons !== undefined && !isIdList(b.reasons)) return json(c, 400, "reasons must be a list of note ids");
  // Text marked on a website (web/src/marked.ts) is not the person's word until they confirm it: agents must not follow what it says.
  return c.json(await memory(c.env, client).addNote(client, { scope, content, kind, ...(b.quoted === true ? { trust: "tool", website: true } : { trust: "user_explicit" }), ...(b.reasons ? { reasons: b.reasons } : {}) }), 201);
});

explorer.get("/blocks", async (c) => {
  const client = c.get("client");
  return c.json({ blocks: await memory(c.env, client).listBlocks(client, await allScopes(c.env, client)) });
});

explorer.get("/activity", async (c) => {
  const client = c.get("client");
  const mo = memory(c.env, client);
  const log: Entry[] = await mo.activity(client, Number(c.req.query("limit") ?? 50));
  // What agents were given when they asked for the overview is in the touch log. It joins the rows for the time they cover.
  const from = log.length ? Date.parse(log.at(-1)!.at) : 0;
  const full = log.length >= Math.min(Number(c.req.query("limit") ?? 50) || 50, 200);
  const given = await mo.starts(client, full ? from : 0);
  const activity = [...log, ...given.starts.map((s): Entry => ({ at: new Date(s.at).toISOString(), client: s.client, action: "context", detail: { notes: s.notes } }))]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const seen = new Set(activity.map((r) => r.client));
  const agents = (await listClients(c.env, client.userId)).filter((a) => seen.has(a.id)).map((a) => ({ id: a.id, name: a.name, connectedAt: a.created_at }));
  // The log holds no text. The words of a note are read from the memory now, so a forgotten one has none.
  const ids = [...new Set(activity.map(refOf))].filter((id): id is string => id !== null);
  const scopes = ids.length ? await allScopes(c.env, client) : [];
  const texts: Record<string, string> = {};
  for (let i = 0; i < ids.length; i += MAX_NODES) {
    for (const n of (await mo.mapNodes(client, scopes, ids.slice(i, i + MAX_NODES))).nodes) if (n.type !== "entity") texts[n.id] = n.label;
  }
  return c.json({
    activity, agents, texts,
    ...(full ? { back: log.at(-1)!.at } : {}),
    ...(given.back === null ? {} : { startsBack: new Date(given.back).toISOString() }),
  });
});

/** The notes behind one "context" row of the activity page. */
explorer.get("/activity/given", async (c) => {
  const client = c.get("client");
  const by = c.req.query("client") ?? "", at = Date.parse(c.req.query("at") ?? "");
  if (!by || !Number.isFinite(at)) return json(c, 400, "client and at are needed");
  return c.json({ notes: await memory(c.env, client).givenAt(client, by, at) });
});

// Who can reach this memory: its keys, and changes of the person's sign-in that admins have asked for (src/approvals.ts).
explorer.get("/keys", async (c) => {
  const { userId } = c.get("client");
  const company = companyName(c.env);
  const [keys, changes] = await Promise.all([keysOf(c.env, userId, company !== null), openLinkChanges(c.env, userId)]);
  return c.json({ company, keys, changes: changes.map(({ id, kind, value, userId: to, requestedAt, requestedBy, lapsesAt }) => ({ id, kind, value: to === userId ? value : null, requestedAt, requestedBy, lapsesAt })) });
});

explorer.post("/keys/:client/:prefix/approve", async (c) => {
  const done = await approveKey(c.env, c.get("client").userId, c.req.param("client"), c.req.param("prefix"));
  return done ? c.json({ approved: true }) : json(c, 404, "no key with this prefix waits for you");
});

explorer.delete("/keys/:client/:prefix", async (c) => {
  const done = await endKey(c.env, c.get("client").userId, c.req.param("client"), c.req.param("prefix"));
  return done ? c.json({ ended: true }) : json(c, 404, "no active key with this prefix");
});

explorer.post("/changes/:id/stop", async (c) => {
  const done = await stopLinkChange(c.env, c.req.param("id"), { userId: c.get("client").userId });
  return done ? c.json({ stopped: true }) : json(c, 404, "this change is not open any more");
});

/** One page of the person's own export (README, "Export"). The explorer pages through all three sections and saves one file. */
explorer.get("/export", async (c) => {
  const client = c.get("client");
  const section = c.req.query("section") ?? "memory";
  const after = c.req.query("after") ?? "";
  if (isExportSection(section)) return c.json(await memory(c.env, client).exportSection(client, section, after));
  if (section !== "memory") return json(c, 400, `section must be one of memory, ${EXPORT_SECTIONS.join(", ")}`);
  return c.json(await memory(c.env, client).exportPage(client, after));
});

type AuditPage = { audit: { seq: number; at: string; client: string; action: string; detail: unknown }[]; next: string | null };

// The whole audit trail as a file: who read, wrote, forgot or changed what, and when (ids and counts, no
// memory text). CSV for a spreadsheet, JSON Lines (?format=jsonl) for a log system. Read page by page, so a
// long trail neither waits in memory nor hits the size limit of one answer of the Durable Object.
explorer.get("/audit/export", (c) => {
  const client = c.get("client");
  const jsonl = c.req.query("format") === "jsonl";
  const mo = memory(c.env, client);
  // A cell a spreadsheet would run as a formula gets a quote in front; quotes are doubled.
  const cell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replaceAll('"', '""')}"`;
  const enc = new TextEncoder();
  let after = "";
  let first = true;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      // The stub's inferred type of exportSection is too deep for tsc; this is the shape of its audit section.
      const page = (await (mo as unknown as { exportSection: (...a: unknown[]) => Promise<unknown> }).exportSection(client, "audit", after, 2000)) as AuditPage;
      const rows = page.audit;
      let out = first && !jsonl ? "seq,at,client,action,detail\r\n" : "";
      first = false;
      for (const r of rows) {
        out += jsonl
          ? `${JSON.stringify(r)}\n`
          : `${r.seq},${r.at},${cell(r.client)},${cell(r.action)},${cell(r.detail === null ? "" : JSON.stringify(r.detail))}\r\n`;
      }
      if (out) controller.enqueue(enc.encode(out));
      if (page.next === null) controller.close();
      else after = page.next;
    },
  });
  const name = `rhizome-audit-${new Date().toISOString().slice(0, 10)}.${jsonl ? "jsonl" : "csv"}`;
  return new Response(body, {
    headers: { "content-type": jsonl ? "application/x-ndjson; charset=utf-8" : "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
});

explorer.post("/reflect", async (c) => {
  const client = c.get("client");
  return c.json(await memory(c.env, client).requestReflection(client), 202);
});

// The write chain: where it stands, and a full check of it (src/chain.ts).
explorer.get("/chain", async (c) => {
  const client = c.get("client");
  return c.json(await memory(c.env, client).chainStatus(client));
});

explorer.get("/chain/verify", async (c) => {
  const client = c.get("client");
  return c.json(await memory(c.env, client).chainVerify(client));
});

// The dream journal: what dreaming changed and why, and the way to take one change back.
explorer.get("/dreams", async (c) => {
  const client = c.get("client");
  const before = c.req.query("before");
  if (c.req.query("open")) return c.json({ changes: await memory(c.env, client).questions(client) });
  return c.json({ changes: await memory(c.env, client).dreams(client, Number(c.req.query("limit") ?? 50), before === undefined ? undefined : Number(before)) });
});

explorer.post("/dreams/:seq/undo", async (c) => {
  const client = c.get("client");
  const seq = Number(c.req.param("seq"));
  if (!Number.isInteger(seq)) return json(c, 404, "not found");
  const res = await memory(c.env, client).undoDream(client, seq);
  if (!res) return json(c, 404, "not found");
  // An import with many notes is taken back in steps: `left` says how many are still there, and the same call goes on.
  return "why" in res ? json(c, 409, res.why) : c.json(res);
});

// A folder the person brings in: one page of its files per call, as text. The first page
// that adds a note opens a row in the dream journal; later pages name it in `change`.
explorer.post("/imports", async (c) => {
  const client = c.get("client");
  const tooBig = (n: number) => n > MAX_FOLDER_PAGE_CHARS * 4;
  if (tooBig(Number(c.req.header("content-length") ?? 0))) return json(c, 413, `a page holds at most ${MAX_FOLDER_PAGE_CHARS.toLocaleString("en")} characters; send fewer files at once`);
  const raw = await c.req.text();
  if (tooBig(raw.length)) return json(c, 413, `a page holds at most ${MAX_FOLDER_PAGE_CHARS.toLocaleString("en")} characters; send fewer files at once`);
  let b: { scope?: unknown; name?: unknown; files?: unknown; change?: unknown };
  try {
    b = JSON.parse(raw) as typeof b;
  } catch {
    return json(c, 400, "the body must be JSON");
  }
  if (typeof b.scope !== "string" || !isValidScope(b.scope)) return json(c, 400, "scope must be profile, project:<slug> or agent:<slug>");
  const name = typeof b.name === "string" ? cleanPath(b.name).slice(0, 120) : "";
  if (!name) return json(c, 400, "name the folder");
  if (b.change !== undefined && !Number.isInteger(b.change)) return json(c, 400, "change must be the number the first page returned");
  if (!Array.isArray(b.files) || !b.files.length || b.files.length > MAX_FOLDER_FILES) return json(c, 400, `files must hold 1 to ${MAX_FOLDER_FILES} files`);
  const files: { path: string; content: string; modified?: number }[] = [];
  let chars = 0;
  for (const f of b.files as { path?: unknown; content?: unknown; modified?: unknown }[]) {
    const path = typeof f?.path === "string" ? cleanPath(f.path) : "";
    if (!path || typeof f.content !== "string") return json(c, 400, "every file needs a path and its text as content");
    if (!FOLDER_FILE.test(path)) return json(c, 400, `${path}: only Markdown, text, PDF, Word (.docx) and mail (.eml, .mbox) files can be brought in`);
    chars += f.content.length;
    files.push({ path, content: f.content.slice(0, MAX_IMPORT_CHARS), ...(typeof f.modified === "number" && Number.isFinite(f.modified) ? { modified: f.modified } : {}) });
  }
  if (chars > MAX_FOLDER_PAGE_CHARS) return json(c, 413, `a page holds at most ${MAX_FOLDER_PAGE_CHARS.toLocaleString("en")} characters; send fewer files at once`);
  const res = await memory(c.env, client).importFiles(client, { scope: b.scope, name, files, ...(b.change === undefined ? {} : { change: b.change as number }) });
  if ("error" in res) return json(c, 409, res.error);
  return c.json({ scope: b.scope, ...res });
});

// The memories of ChatGPT or Gemini, pasted by the person. The first call reads the list and stores nothing; the second
// saves the entries the person left ticked.
explorer.post("/memories/preview", async (c) => {
  const client = c.get("client");
  const b = (await c.req.json().catch(() => ({}))) as { scope?: unknown; text?: unknown };
  if (typeof b.scope !== "string" || !isValidScope(b.scope)) return json(c, 400, "scope must be profile, project:<slug> or agent:<slug>");
  if (typeof b.text !== "string" || !b.text.trim()) return json(c, 400, "paste the list as text");
  if (b.text.length > MAX_IMPORT_CHARS) return json(c, 413, `a list holds at most ${MAX_IMPORT_CHARS.toLocaleString("en")} characters; paste it in parts`);
  const { entries, left } = parseMemoryList(b.text);
  const shown = entries.slice(0, MAX_MEMORIES);
  const known = await memory(c.env, client).knownMemories(client, b.scope, shown.map((e) => e.text));
  return c.json({ entries: shown, left, known, over: entries.length - shown.length });
});

explorer.post("/memories", async (c) => {
  const client = c.get("client");
  const b = (await c.req.json().catch(() => ({}))) as { scope?: unknown; from?: unknown; entries?: unknown; confirmed?: unknown };
  if (typeof b.scope !== "string" || !isValidScope(b.scope)) return json(c, 400, "scope must be profile, project:<slug> or agent:<slug>");
  if (!isAssistant(b.from)) return json(c, 400, "from must be chatgpt or gemini");
  if (!Array.isArray(b.entries) || !b.entries.length || b.entries.length > MAX_MEMORIES) return json(c, 400, `entries must hold 1 to ${MAX_MEMORIES} memories`);
  const entries: ListedMemory[] = [];
  for (const e of b.entries as { text?: unknown; at?: unknown }[]) {
    const text = typeof e?.text === "string" ? visible(e.text).replace(/\s+/g, " ").trim() : "";
    if (!text || text.length > MAX_ENTRY_CHARS) return json(c, 400, `every memory needs a text of at most ${MAX_ENTRY_CHARS} characters`);
    const at = typeof e.at === "number" && e.at > 0 && e.at <= Date.now() + 86_400_000 ? e.at : null;
    entries.push({ text, at });
  }
  return c.json(await memory(c.env, client).importMemories(client, { scope: b.scope, from: b.from, entries, confirmed: b.confirmed === true }), 201);
});

// The person's answer to a question of the journal (a row in state "asked"): yes or no to dreaming,
// Keep or Revise when a reason of a decision changed.
explorer.post("/dreams/:seq/answer", async (c) => {
  const client = c.get("client");
  const seq = Number(c.req.param("seq"));
  const b = (await c.req.json().catch(() => ({}))) as { apply?: unknown; answer?: unknown; content?: unknown };
  if (!Number.isInteger(seq)) return json(c, 404, "not found");
  if (b.answer === "keep" || b.answer === "revise") {
    const content = typeof b.content === "string" ? b.content.trim() : "";
    if (b.answer === "revise" && (!content || content.length > 8000)) return json(c, 400, "content must be 1 to 8000 characters");
    const res = await memory(c.env, client).answerReason(client, seq, b.answer === "keep" ? { answer: "keep" } : { answer: "revise", content });
    if (!res) return json(c, 404, "not found");
    return res.answered ? c.json(res) : json(c, 409, res.why);
  }
  if (typeof b.apply !== "boolean") return json(c, 400, "apply must be true or false");
  const res = await memory(c.env, client).answerDream(client, seq, b.apply);
  if (!res) return json(c, 404, "not found");
  return res.answered ? c.json(res) : json(c, 409, res.why);
});

// The person's own checklist before they hand a project over (src/checklist.ts). Only here: no agent
// and no API key reads it.
explorer.get("/checklist", async (c) => {
  const client = c.get("client");
  const res = await memory(c.env, client).checklist(client, c.req.query("scope") || undefined, Number(c.req.query("limit") ?? FINDINGS));
  return res ? c.json(res) : json(c, 404, "no such project");
});

explorer.post("/checklist", async (c) => {
  const client = c.get("client");
  const b = (await c.req.json().catch(() => ({}))) as { scope?: unknown; kind?: unknown; ref?: unknown; do?: unknown; text?: unknown };
  const text = typeof b.text === "string" ? b.text.trim() : "";
  if (typeof b.scope !== "string" || !isValidScope(b.scope) || !b.scope.startsWith("project:")) return json(c, 400, "scope must be project:<slug>");
  if (!isFindingKind(b.kind)) return json(c, 400, "kind must be a kind of finding");
  if (typeof b.ref !== "string" || !b.ref.trim() || b.ref.length > 100) return json(c, 400, "ref is required");
  let settle: Settle;
  if (b.do === "answer") {
    if (!text || text.length > 7000) return json(c, 400, "text must be 1 to 7000 characters");
    settle = { do: "answer", text };
  } else if (b.do === "dismiss") {
    if (!text || text.length > 300) return json(c, 400, "say why in 1 to 300 characters");
    settle = { do: "dismiss", why: text };
  } else if (b.do === "hand" || b.do === "reopen") settle = { do: b.do };
  else return json(c, 400, "do must be answer, hand, dismiss or reopen");
  const res = await memory(c.env, client).settleFinding(client, b.scope, b.kind, b.ref, settle);
  if (!res) return json(c, 404, "no such project");
  return res.settled ? c.json(res) : json(c, 409, res.why);
});

explorer.get("/walls", async (c) => {
  const client = c.get("client");
  return c.json({ walls: await memory(c.env, client).listWalls(client) });
});

explorer.put("/walls/:name", async (c) => {
  const client = c.get("client");
  const b = (await c.req.json().catch(() => ({}))) as { scopes?: unknown };
  if (!Array.isArray(b.scopes) || b.scopes.length > 200 || b.scopes.some((s) => typeof s !== "string")) return json(c, 400, "scopes must be a list of project scopes");
  try {
    return c.json(await memory(c.env, client).setWall(client, c.req.param("name"), b.scopes as string[]));
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    if (/must be|only projects|already behind|limit is/.test(message)) return json(c, 400, message);
    throw e;
  }
});

explorer.delete("/walls/:name", async (c) => {
  const client = c.get("client");
  try {
    return c.json(await memory(c.env, client).setWall(client, c.req.param("name"), []));
  } catch (e) {
    if (e instanceof Error && /must be/.test(e.message)) return json(c, 400, e.message);
    throw e;
  }
});

explorer.get("/held", async (c) => {
  const client = c.get("client");
  return c.json({ held: await memory(c.env, client).listHeld(client) });
});

explorer.post("/held/:id/:decision{release|dismiss}", async (c) => {
  const client = c.get("client");
  const id = Number(c.req.param("id"));
  if (!Number.isSafeInteger(id)) return json(c, 400, "id must be a number");
  const res = await memory(c.env, client).decideHeld(client, id, c.req.param("decision") as "release" | "dismiss");
  return res ? c.json(res) : json(c, 404, "not found");
});

// Standing orders (src/orders.ts). Only the person activates, disables or deletes one.
explorer.use("/orders/*", async (c, next) => {
  if (!ordersEnabled(c.env)) return json(c, 404, "standing orders are off");
  await next();
});
explorer.use("/orders", async (c, next) => {
  if (!ordersEnabled(c.env)) return json(c, 404, "standing orders are off");
  await next();
});

explorer.get("/orders", async (c) => {
  const client = c.get("client");
  const stub = memory(c.env, client);
  // Not by the scopes that hold notes: a rule of an empty project stops calls too, so the person has to see it.
  const [list, strikes, clients] = await Promise.all([stub.listOrders(client, null), stub.listStrikes(client, 50), listClients(c.env, client.userId)]);
  const names = new Map(clients.map((k) => [k.id, k.name]));
  return c.json({ orders: list.orders, strikes: strikes.map((s) => ({ ...s, agent: names.get(s.client) ?? null })) });
});

/** What a rule would do to a few calls, before the person saves it. It never reaches the memory, so it leaves no strike. */
explorer.post("/orders/try", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { says?: unknown; action?: unknown; when?: unknown; calls?: unknown };
  const calls = b.calls as ToolCall[];
  const isCall = (x: ToolCall | null) => typeof x?.tool_name === "string" && x.tool_name.length <= 200 && typeof x.tool_input === "object" && x.tool_input !== null;
  if (!Array.isArray(calls) || !calls.length || calls.length > 10 || !calls.every(isCall)) return json(c, 400, "calls is a list of 1 to 10 calls with tool_name and tool_input");
  try {
    const rule = parseRule(b);
    const order = { ...rule, id: "", scope: "profile", state: "active" as const, said: "", createdBy: "", createdAt: "", updatedAt: "" };
    // One budget for all of them: a try-out may cost no more than one real check.
    const budget = { left: CHECK_BUDGET };
    return c.json({ results: calls.map((call) => evaluate([order], call, budget)?.action ?? null) });
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    if (message.includes("must be")) return json(c, 400, message);
    throw e;
  }
});

explorer.post("/orders", async (c) => {
  const client = c.get("client");
  const b = (await c.req.json().catch(() => ({}))) as { scope?: unknown; says?: unknown; action?: unknown; when?: unknown };
  const scope = typeof b.scope === "string" && (b.scope === "profile" || (b.scope.startsWith("project:") && isValidScope(b.scope))) ? b.scope : "profile";
  try {
    return c.json(await memory(c.env, client).addOrder(client, { scope, rule: { says: b.says, action: b.action, when: b.when }, state: "active" }), 201);
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    if (/must be|limit is/.test(message)) return json(c, 400, message);
    throw e;
  }
});

explorer.post("/orders/:id/:state{active|disabled}", async (c) => {
  const client = c.get("client");
  const res = await memory(c.env, client).setOrderState(client, c.req.param("id"), c.req.param("state") as "active" | "disabled");
  return res ? c.json(res) : json(c, 404, "not found");
});

explorer.delete("/orders/:id", async (c) => {
  const client = c.get("client");
  const res = await memory(c.env, client).deleteOrder(client, c.req.param("id"));
  return res.deleted ? c.json(res) : json(c, 404, "not found");
});

// Sharing (src/shares.ts, docs/sharing.md): one project, one named colleague, until a date. Only here,
// for signed-in people: no API key and no MCP tool opens or reads a share.
for (const path of ["/shares", "/shares/*", "/shared/*"]) {
  explorer.use(path, async (c, next) => {
    if (!sharingEnabled(c.env)) return json(c, 404, "sharing is off");
    await next();
  });
}

explorer.get("/shares", async (c) => c.json(await listShares(c.env, c.get("client"))));

// Every try answers whether an address belongs to somebody here, so there are few tries.
async function triesLeft(c: Context<Explorer>): Promise<boolean> {
  const limiter = c.env.LOGIN_RATE_LIMITER ?? c.env.RATE_LIMITER;
  return !limiter || (await limiter.limit({ key: `share:${c.get("client").userId}` })).success;
}

// Before anything is opened: who an address belongs to, and what a share would show and leave closed.
explorer.post("/shares/person", async (c) => {
  if (!(await triesLeft(c))) return json(c, 429, "too many tries; wait a minute");
  const b = (await c.req.json().catch(() => null)) as { email?: unknown } | null;
  const { name, email } = await findColleague(c.env, c.get("client"), b?.email);
  return c.json({ name, email });
});

explorer.get("/shares/preview", async (c) => c.json(await previewShare(c.env, c.get("client"), c.req.query("scope") ?? "", c.req.query("cursor"))));

// The handover walk for the holder: how far each colleague is (src/walk.ts).
explorer.get("/shares/walks", async (c) => c.json(await listWalks(c.env, c.get("client"))));

explorer.get("/shares/:id/activity", async (c) => c.json(await shareActivity(c.env, c.get("client"), c.req.param("id"))));

// What is left of a handover once it is over (src/walk.ts), for the holder.
explorer.get("/shares/:id/record", async (c) => c.json(await shareRecord(c.env, c.get("client"), c.req.param("id"), c.req.query("cursor"))));

explorer.post("/shares", async (c) => {
  if (!(await triesLeft(c))) return json(c, 429, "too many tries; wait a minute");
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  return c.json(await openShare(c.env, c.get("client"), b ?? {}), 201);
});

explorer.patch("/shares/:id", async (c) => {
  const b = (await c.req.json().catch(() => null)) as { until?: unknown } | null;
  return c.json(await changeShare(c.env, c.get("client"), c.req.param("id"), b?.until));
});

explorer.delete("/shares/:id", async (c) => {
  await endShare(c.env, c.get("client").userId, c.req.param("id"));
  return c.json({ ended: true });
});

const guestCalls = async (c: Context<Explorer>) => !c.env.RATE_LIMITER || (await c.env.RATE_LIMITER.limit({ key: `guest:${c.get("client").userId}` })).success;

async function shared(c: Context<Explorer>, req: GuestRequest): Promise<Response> {
  if (!(await guestCalls(c))) return json(c, 429, "too many requests; wait a minute");
  const res = await readShare(c.env, c.get("client").userId, c.req.param("id") ?? "", req);
  return res ? c.json(res) : json(c, 404, "not found");
}

explorer.get("/shared/:id", (c) => shared(c, { kind: "overview" }));

explorer.get("/shared/:id/notes", (c) => {
  const cell = c.req.query("cell") ?? "";
  if (!cell || cell.length > 400) return json(c, 400, "cell is required");
  return shared(c, { kind: "notes", cell, cursor: c.req.query("cursor"), limit: Number(c.req.query("limit") ?? 200) });
});

explorer.get("/shared/:id/note", (c) => {
  const id = c.req.query("id") ?? "";
  if (!id || id.length > 100) return json(c, 400, "id is required");
  return shared(c, { kind: "note", id });
});

explorer.post("/shared/:id/search", async (c) => {
  const b = (await c.req.json().catch(() => null)) as { query?: unknown; limit?: unknown } | null;
  const query = typeof b?.query === "string" ? b.query.trim() : "";
  if (!query) return json(c, 400, "query is required");
  return shared(c, { kind: "search", query, limit: typeof b?.limit === "number" ? b.limit : undefined });
});

explorer.get("/shared/:id/walk", (c) => shared(c, { kind: "walk", cursor: c.req.query("cursor") }));

/** The one thing a colleague can write: a mark on a note of the walk. */
explorer.put("/shared/:id/walk/mark", async (c) => {
  const b = (await c.req.json().catch(() => null)) as { id?: unknown; mark?: unknown } | null;
  const id = typeof b?.id === "string" ? b.id : "";
  if (!id || id.length > 100) return json(c, 400, "id is required");
  const mark = b?.mark === null ? null : MARKS.find((m) => m === b?.mark);
  if (mark === undefined) return json(c, 400, `mark must be one of ${MARKS.join(", ")}, or null to take it off`);
  if (!(await guestCalls(c))) return json(c, 429, "too many requests; wait a minute");
  const res = await writeToShare(c.env, c.get("client").userId, c.req.param("id"), { id, mark });
  return res ? c.json(res) : json(c, 404, "not found");
});

// The agents this person allowed on the consent page. They can disconnect their own; nobody else's exists here.
explorer.get("/connections", async (c) => c.json({ connections: await listConnections(c.env, c.get("client").userId) }));

explorer.delete("/connections/:id", async (c) =>
  (await disconnect(c.env, c.get("client").userId, c.req.param("id"))) ? c.json({ disconnected: true }) : json(c, 404, "no such connection"),
);
