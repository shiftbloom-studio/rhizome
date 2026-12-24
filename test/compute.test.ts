// SPDX-License-Identifier: MIT
// The dreamer API through the Worker: the info document, the exchange and its
// limits, the compute grant (a dreamer's key can do nothing else, a memory key
// cannot think), the OAuth scope for dreamers and the compute block for the person.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";

import { COMPUTE_ERROR_CODES } from "../src/compute";
import worker from "../src/index";
import { SUSPENDED_MESSAGE } from "../src/auth";
import { createSession } from "../src/identity";
import { MemoryObject } from "../src/memory-object";
import { MAX_EXCHANGE_BYTES } from "../src/thoughts";
import { fakeD1 } from "./support/fake-d1";
import { byText } from "./support/dreamers";
import { fakeEnv, fakeState } from "./support/fake-do";
import { fakeStem, stemEnv } from "./support/fake-stem";

const HOST = "https://memory.example.com";
const REDIRECT = "http://127.0.0.1:8793/callback";
const ADMIN = "admin-token-for-tests";

let env: Record<string, unknown>;
let d1: ReturnType<typeof fakeD1>;
/** What the browser of the signed-in person sends: the session cookie and a same-origin form post. */
let SIGNED_IN: Record<string, string>;

async function start(vars: Record<string, unknown> = { DREAMERS: "on" }) {
  d1 = fakeD1();
  d1.db.exec("INSERT INTO users (id, name, created_at, email, stem_sub) VALUES ('u1', 'Person', 0, 'person@example.com', 's1')");
  const fake = fakeEnv(() => JSON.stringify({ facts: [], entities: [] }));
  env = { ...stemEnv(fakeStem()), ...fake.env, CONTROL_DB: d1.binding, ADMIN_TOKEN: ADMIN, EXTRACTION: "off", ...vars };
  const mo = new MemoryObject(fakeState().state as never, env as never);
  env.MEMORY = { idFromName: (n: string) => n, get: () => mo };
  SIGNED_IN = { cookie: `__Host-rz_session=${await createSession(env as never, { userId: "u1", sub: "s1" })}`, origin: "null", "sec-fetch-site": "same-origin" };
}
beforeEach(() => start());

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(HOST + path, init), env as never, ctx);
const json = (body: unknown, key?: string, method = "POST") => ({
  method,
  headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const form = (o: Record<string, string>, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  body: new URLSearchParams(o).toString(),
});

/** A key made through the admin API, as an operator would. */
async function key(grants?: unknown): Promise<{ apiKey: string; client: { id: string; grants: unknown } }> {
  const res = await call("/v1/admin/clients", json({ userId: "u1", agent: grants ? "dreamer" : "claude-code", provider: grants ? "local" : "anthropic", grants }, ADMIN));
  expect(res.status).toBe(201);
  return (await res.json()) as { apiKey: string; client: { id: string; grants: unknown } };
}
const COMPUTE = { read: [], write: [], compute: true };
const hello = (over: Record<string, unknown> = {}) => ({
  protocol: 1,
  dreamer: { id: "dr_8f0c11aa", name: "studio-pc", version: "0.1.0", model: "test.gguf", context: 32768, capacity: 1, tokens_per_second: 41.5 },
  results: [],
  working: [],
  want: 1,
  leaving: false,
  ...over,
});

describe("GET /v1/compute/info", () => {
  it("tells a dreamer how to sign in and what the limits are, without a key", async () => {
    const res = await call("/v1/compute/info");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      protocol: 1,
      name: "rhizome",
      dreamers: "on",
      auth: { oauth: { scope: "compute", authorization_server: HOST }, key: true },
      limits: { max_want: 8, lease_seconds: 900, max_hold_seconds: 3600, max_result_bytes: 200000 },
    });
    await start({ DREAMERS: "only" });
    expect(await (await call("/v1/compute/info")).json()).toMatchObject({ dreamers: "only" });
  });

  it("says off by default, and every other compute route answers 404 then", async () => {
    await start({});
    expect(await (await call("/v1/compute/info")).json()).toMatchObject({ protocol: 1, dreamers: "off" });
    const { apiKey } = await key(COMPUTE);
    for (const res of [await call("/v1/compute/exchange", json(hello(), apiKey)), await call("/v1/compute/exchange", json(hello())), await call("/v1/compute/anything")]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "dreamers are off on this instance", code: "dreamers_off" });
    }
  });
});

describe("the compute grant", () => {
  it("is all a dreamer's key has, whatever else was asked for", async () => {
    const made = await key({ read: ["profile", "project:*"], write: ["profile"], compute: true });
    expect(made.client.grants).toEqual(COMPUTE);
    expect(d1.db.prepare("SELECT grants FROM clients WHERE id = ?").get(made.client.id)).toEqual({ grants: JSON.stringify(COMPUTE) });
  });

  it("lets a dreamer exchange, and nothing else", async () => {
    const { apiKey } = await key(COMPUTE);
    const res = await call("/v1/compute/exchange", json(hello(), apiKey));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { protocol: number; thoughts: { class: string }[]; exam: { state: string }; done: boolean; poll_seconds: number; ignored: string[]; effects: unknown[]; queue: unknown };
    expect(body).toMatchObject({ protocol: 1, ignored: [], effects: [], exam: { state: "pending" }, done: false, poll_seconds: 5 });
    expect(body.thoughts.map((t) => t.class)).toEqual(["exam"]);

    for (const [path, init] of [
      ["/v1/memory/me", { headers: { authorization: `Bearer ${apiKey}` } }],
      ["/v1/memory/stats", { headers: { authorization: `Bearer ${apiKey}` } }],
      ["/v1/memory/context", { headers: { authorization: `Bearer ${apiKey}` } }],
      ["/v1/memory/export", { headers: { authorization: `Bearer ${apiKey}` } }],
      ["/v1/memory/recall", json({ query: "anything" }, apiKey)],
      ["/v1/memory/notes", json({ content: "a note" }, apiKey)],
      ["/v1/memory/episodes", json({ text: "a conversation that is long enough to be stored" }, apiKey)],
      ["/mcp", json({ jsonrpc: "2.0", id: 1, method: "tools/list" }, apiKey)],
    ] as [string, RequestInit][]) {
      const refused = await call(path, init);
      expect(refused.status, path).toBe(403);
      expect(JSON.stringify(await refused.json()), path).toMatch(/dreamer/);
    }
  });

  it("is needed to exchange: a memory key cannot think for a memory", async () => {
    const { apiKey } = await key();
    const res = await call("/v1/compute/exchange", json(hello(), apiKey));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "this key may not think for a memory", code: "no_compute_grant" });
    expect((await call("/v1/memory/me", { headers: { authorization: `Bearer ${apiKey}` } })).status).toBe(200);
  });

  it("stops for a person whose access was removed in stem, and works again once it is back", async () => {
    const { apiKey } = await key(COMPUTE);
    expect((await call("/v1/compute/exchange", json(hello(), apiKey))).status).toBe(200);
    d1.db.exec("UPDATE users SET suspended_at = 1 WHERE id = 'u1'");
    const res = await call("/v1/compute/exchange", json(hello(), apiKey));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SUSPENDED_MESSAGE, code: "suspended" });
    d1.db.exec("UPDATE users SET suspended_at = NULL WHERE id = 'u1'");
    expect((await call("/v1/compute/exchange", json(hello(), apiKey))).status).toBe(200);
  });
});

describe("POST /v1/compute/exchange", () => {
  it("answers 401 without a key, 400 for a malformed body and 409 for another protocol", async () => {
    const { apiKey } = await key(COMPUTE);
    expect((await call("/v1/compute/exchange", json(hello()))).status).toBe(401);
    expect((await call("/v1/compute/exchange", json(hello(), "rz_not_a_key"))).status).toBe(401);
    const bad = async (body: unknown) => {
      const res = await call("/v1/compute/exchange", json(body, apiKey));
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    expect(await bad("{not json")).toEqual([400, "invalid JSON body"]);
    expect(await bad([])).toEqual([400, "the body must be a JSON object"]);
    expect(await bad(hello({ dreamer: { id: "short", name: "x" } }))).toEqual([400, "dreamer.id must be 8 to 64 characters of a-z, 0-9, _ and -"]);
    expect(await bad(hello({ dreamer: { id: "dr_8f0c11aa", name: "n".repeat(65) } }))).toEqual([400, "dreamer.name must be 1 to 64 characters"]);
    expect(await bad(hello({ want: 9 }))).toEqual([400, "want must be an integer from 0 to 8"]);
    expect(await bad(hello({ results: Array.from({ length: 17 }, (_, i) => ({ id: `th_${i}`, text: "{}" })) }))).toEqual([400, "results must be a list of at most 16"]);
    expect(await bad(hello({ results: [{ id: "th_1" }] }))).toEqual([400, "each result needs a text or an error"]);
    expect(await bad(hello({ working: Array(65).fill("th_1") }))).toEqual([400, "working must be a list of at most 64 thought ids"]);

    const other = await call("/v1/compute/exchange", json(hello({ protocol: 2 }), apiKey));
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual({ error: "protocol", code: "protocol", supported: [1] });
    // 409 is only for a number the instance does not speak: no protocol, or one that is no number, is a malformed body.
    expect(await bad(hello({ protocol: undefined }))).toEqual([400, "protocol must be a number"]);
    expect(await bad(hello({ protocol: "1" }))).toEqual([400, "protocol must be a number"]);
  });

  it("answers 403 to a key that names the dreamer id of another key", async () => {
    const first = await key(COMPUTE);
    const second = await key(COMPUTE);
    expect((await call("/v1/compute/exchange", json(hello(), first.apiKey))).status).toBe(200);
    const res = await call("/v1/compute/exchange", json(hello({ leaving: true }), second.apiKey));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "this dreamer id belongs to another key", code: "dreamer_id_taken" });
    expect((await call("/v1/compute/exchange", json(hello({ dreamer: { id: "dr_another01", name: "other" } }), second.apiKey))).status).toBe(200);
  });

  it("answers 413 for a result or a body that is too large, and 429 when the key is too fast", async () => {
    const { apiKey } = await key(COMPUTE);
    const big = await call("/v1/compute/exchange", json(hello({ results: [{ id: "th_1", text: "x".repeat(200_001) }] }), apiKey));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "a result text is larger than 200000 bytes", code: "too_large" });
    // Bytes, not characters.
    expect((await call("/v1/compute/exchange", json(hello({ results: [{ id: "th_1", text: "ü".repeat(100_001) }] }), apiKey))).status).toBe(413);
    expect((await call("/v1/compute/exchange", json(hello({ results: [{ id: "th_1", text: "x".repeat(200_000) }] }), apiKey))).status).toBe(200);
    const huge = await call("/v1/compute/exchange", json(" ".repeat(MAX_EXCHANGE_BYTES + 1), apiKey));
    expect(huge.status).toBe(413);

    let n = 0;
    env.RATE_LIMITER = { limit: async ({ key: k }: { key: string }) => ({ success: k.length > 0 && ++n <= 1 }) };
    expect((await call("/v1/compute/exchange", json(hello(), apiKey))).status).toBe(200);
    const fast = await call("/v1/compute/exchange", json(hello(), apiKey));
    expect(fast.status).toBe(429);
    expect(await fast.json()).toEqual({ error: "slow down", code: "slow_down" });
  });
});

describe("the error answers of the compute routes", () => {
  /** Status and code of an answer; the sentence next to it is for people and may be reworded. */
  const said = async (res: Response) => {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    expect(typeof body.error).toBe("string");
    return [res.status, body.code];
  };

  it("carry a code for every case a dreamer acts on differently, from a closed list", async () => {
    const dreamer = await key(COMPUTE);
    const other = await key(COMPUTE);
    const memory = await key();
    const exchange = (body: unknown, k?: string) => call("/v1/compute/exchange", json(body, k));
    const seen: unknown[][] = [];
    const see = async (res: Response) => {
      const s = await said(res);
      seen.push(s);
      return s;
    };

    expect(await see(await exchange(hello()))).toEqual([401, "bad_key"]);
    expect(await see(await exchange(hello(), "rz_not_a_key"))).toEqual([401, "bad_key"]);
    expect(await see(await exchange(hello(), memory.apiKey))).toEqual([403, "no_compute_grant"]);
    expect((await exchange(hello(), dreamer.apiKey)).status).toBe(200);
    expect(await see(await exchange(hello(), other.apiKey))).toEqual([403, "dreamer_id_taken"]);
    expect(await see(await exchange("{not json", dreamer.apiKey))).toEqual([400, "bad_body"]);
    expect(await see(await exchange(hello({ want: 9 }), dreamer.apiKey))).toEqual([400, "bad_body"]);
    expect(await see(await exchange(hello({ protocol: "1" }), dreamer.apiKey))).toEqual([400, "bad_body"]);
    expect(await see(await exchange(hello({ protocol: 2 }), dreamer.apiKey))).toEqual([409, "protocol"]);
    expect(await see(await exchange(hello({ results: [{ id: "th_1", text: "x".repeat(200_001) }] }), dreamer.apiKey))).toEqual([413, "too_large"]);
    expect(await see(await exchange(" ".repeat(MAX_EXCHANGE_BYTES + 1), dreamer.apiKey))).toEqual([413, "too_large"]);
    expect(await see(await call("/v1/compute/anything"))).toEqual([404, "not_found"]);
    expect(await see(await call("/v1/compute/exchange"))).toEqual([404, "not_found"]);

    // Vectors are only taken with INGESTION=dreamer, and only of the instance's own embedding model.
    const vectors = (body: unknown) => call("/v1/compute/vectors", json(body, dreamer.apiKey));
    expect(await see(await vectors({}))).toEqual([404, "vectors_off"]);
    env.INGESTION = "dreamer";
    const ones = Buffer.from(new Float32Array(1024).fill(1).buffer).toString("base64");
    expect(await see(await vectors({ vectors: [{ id: "i:x:y", vector: ones }], checks: [ones, ones, ones, ones] }))).toEqual([422, "other_model"]);
    delete env.INGESTION;

    env.RATE_LIMITER = { limit: async () => ({ success: false }) };
    expect(await see(await exchange(hello(), dreamer.apiKey))).toEqual([429, "slow_down"]);
    delete env.RATE_LIMITER;

    // Something broke on the instance: nothing of it is told, and the dreamer tries again later.
    const memoryOf = env.MEMORY;
    env.MEMORY = { idFromName: (n: string) => n, get: () => ({ exchange: async () => Promise.reject(new Error("the store is on fire: secret detail")) }) };
    const broken = await exchange(hello(), dreamer.apiKey);
    expect(await broken.clone().json()).toEqual({ error: "internal error", code: "internal" });
    expect(await see(broken)).toEqual([500, "internal"]);
    env.MEMORY = memoryOf;

    // Only auth.ts's own SuspendedError means a suspended person: a look-alike by name or status is a fault.
    class SuspendedError extends Error {}
    const db = env.CONTROL_DB;
    for (const err of [new SuspendedError("look-alike"), Object.assign(new Error("a status of 403"), { status: 403 })]) {
      env.CONTROL_DB = { prepare: () => { throw err; } };
      expect(await said(await exchange(hello(), dreamer.apiKey))).toEqual([500, "internal"]);
    }
    env.CONTROL_DB = db;

    // The person lost access in stem: authenticate() throws, and the answer has its own code.
    d1.db.exec("UPDATE users SET suspended_at = 1 WHERE id = 'u1'");
    const gone = await exchange(hello(), dreamer.apiKey);
    expect(await gone.clone().json()).toEqual({ error: SUSPENDED_MESSAGE, code: "suspended" });
    expect(await see(gone)).toEqual([403, "suspended"]);
    d1.db.exec("UPDATE users SET suspended_at = NULL WHERE id = 'u1'");

    start({});
    const off = await key(COMPUTE);
    expect(await see(await exchange(hello(), off.apiKey))).toEqual([404, "dreamers_off"]);
    expect(await see(await call("/v1/compute/anything"))).toEqual([404, "dreamers_off"]);
    // GET /v1/compute/info has no error answer: it says "off" with 200.
    expect((await call("/v1/compute/info")).status).toBe(200);

    // The list is closed: every code that can be answered is in it, and every one in it was seen here.
    expect([...new Set(seen.map(([, code]) => code))].sort(byText)).toEqual([...COMPUTE_ERROR_CODES].sort(byText));
    expect([...COMPUTE_ERROR_CODES].sort(byText)).toEqual(["bad_body", "bad_key", "dreamer_id_taken", "dreamers_off", "internal", "no_compute_grant", "not_found", "other_model", "protocol", "slow_down", "suspended", "too_large", "vectors_off"]);
  });
});

// ------------------------------------------------------------------ OAuth

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function register(scope = "compute") {
  const reg = await call("/oauth/register", json({ client_name: "rhizome dreamer", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", scope }));
  expect(reg.status).toBe(201);
  return (await reg.json()) as { client_id: string; scope: string };
}
function pkce() {
  const verifier = b64url(Buffer.from("v".repeat(48)));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}
const authorizeUrl = (client_id: string, challenge: string, scope: string, more: Record<string, string> = {}) =>
  `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, state: "xyz", code_challenge: challenge, code_challenge_method: "S256", scope, ...more })}`;

/** The whole sign-in of a dreamer: register, consent, code, tokens. */
async function connect() {
  const { client_id, scope } = await register();
  expect(scope).toBe("compute");
  const { verifier, challenge } = pkce();
  const consent = await call(authorizeUrl(client_id, challenge, "compute", { resource: `${HOST}/v1/compute` }), { headers: SIGNED_IN });
  expect(consent.status).toBe(200);
  const html = await consent.text();
  const token = /name="consent" value="([^"]+)"/.exec(html)![1]!;
  const fields = { client_id, redirect_uri: REDIRECT, state: "xyz", code_challenge: challenge, resource: `${HOST}/v1/compute`, scope: "compute", consent: token, decision: "allow" };
  const approve = await call("/oauth/authorize", form(fields, SIGNED_IN));
  expect(approve.status).toBe(302);
  const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
  const tok = await call("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT }));
  expect(tok.status).toBe(200);
  return { client_id, html, fields, ...((await tok.json()) as { access_token: string; refresh_token: string; scope: string }) };
}

describe("OAuth for dreamers", () => {
  it("lists the scope with dreamers on, and only then", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource"]) {
      expect(await (await call(path)).json()).toMatchObject({ scopes_supported: ["memory", "compute"] });
    }
    await start({});
    expect(await (await call("/.well-known/oauth-authorization-server")).json()).toMatchObject({ scopes_supported: ["memory"] });
    expect((await register()).scope).toBe("memory");
  });

  it("shows its own consent page, without names to choose, and issues a token that can only think", async () => {
    const { html, access_token, refresh_token, scope, client_id } = await connect();
    expect(html).toContain("Let rhizome dreamer think for your memory?");
    // The page says what is true: a dreamer's answers are written into memory.
    expect(html).toContain("What it answers is written into your memory. Its answers become notes, records and the summaries of your profile and projects");
    expect(html).toContain("It cannot search your memory or read anything it was not sent.");
    expect(html).not.toMatch(/cannot[^.]*write/);
    expect(html).toContain("person@example.com");
    expect(html).not.toMatch(/name="agent"|name="provider"/);
    expect(scope).toBe("compute");

    expect(d1.db.prepare("SELECT agent, provider, grants FROM clients").all()).toEqual([{ agent: "dreamer", provider: "local", grants: JSON.stringify(COMPUTE) }]);
    expect((await call("/v1/compute/exchange", json(hello(), access_token))).status).toBe(200);
    expect((await call("/v1/memory/me", { headers: { authorization: `Bearer ${access_token}` } })).status).toBe(403);
    expect((await call("/mcp", json({ jsonrpc: "2.0", id: 1, method: "tools/list" }, access_token))).status).toBe(403);

    // Refresh works as for MCP clients and stays a dreamer's token.
    const again = await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token, client_id }));
    expect(again.status).toBe(200);
    const fresh = (await again.json()) as { access_token: string; scope: string };
    expect(fresh.scope).toBe("compute");
    expect((await call("/v1/compute/exchange", json(hello(), fresh.access_token))).status).toBe(200);

    // A second install of the same person shares the client.
    await connect();
    expect(d1.db.prepare("SELECT COUNT(*) AS n FROM clients").get()).toEqual({ n: 1 });
  });

  it("never gives a dreamer a client that can read memory, nor a memory connector the dreamer's", async () => {
    // A memory client that happens to carry the dreamer's names.
    d1.db.exec(`INSERT INTO clients (id, user_id, name, agent, provider, grants, created_at) VALUES ('c-mem', 'u1', 'x', 'dreamer', 'local', '{"read":["profile"],"write":["profile"]}', 0)`);
    const { access_token } = await connect();
    expect(d1.db.prepare("SELECT COUNT(*) AS n FROM clients").get()).toEqual({ n: 2 });
    expect((await call("/v1/memory/me", { headers: { authorization: `Bearer ${access_token}` } })).status).toBe(403);

    // The other way round: a memory connector that picks the dreamer's names gets a client of its own.
    d1.db.exec("DELETE FROM clients WHERE id = 'c-mem'");
    const { client_id } = await register("memory");
    const { verifier, challenge } = pkce();
    const page = await (await call(authorizeUrl(client_id, challenge, "memory"), { headers: SIGNED_IN })).text();
    const consent = /name="consent" value="([^"]+)"/.exec(page)![1]!;
    const approve = await call("/oauth/authorize", form({ client_id, redirect_uri: REDIRECT, state: "xyz", code_challenge: challenge, resource: "", consent, decision: "allow", agent: "dreamer", provider: "local" }, SIGNED_IN));
    const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
    const tok = (await (await call("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT }))).json()) as { access_token: string; scope: string };
    expect(tok.scope).toBe("memory");
    expect((await call("/v1/memory/me", { headers: { authorization: `Bearer ${tok.access_token}` } })).status).toBe(200);
    expect((await call("/v1/compute/exchange", json(hello(), tok.access_token))).status).toBe(403);
    expect(d1.db.prepare("SELECT COUNT(*) AS n FROM clients").get()).toEqual({ n: 2 });
  });

  it("binds the approval to the scope, and takes compute only on its own", async () => {
    const { client_id } = await register();
    const { challenge } = pkce();
    // Consent given to a memory connector cannot be turned into a dreamer's.
    const page = await (await call(authorizeUrl(client_id, challenge, "memory"), { headers: SIGNED_IN })).text();
    expect(page).toContain('name="agent"');
    const token = /name="consent" value="([^"]+)"/.exec(page)![1]!;
    const fields = { client_id, redirect_uri: REDIRECT, state: "xyz", code_challenge: challenge, resource: "", consent: token, decision: "allow", agent: "claude", provider: "anthropic" };
    expect((await call("/oauth/authorize", form({ ...fields, scope: "compute" }, SIGNED_IN))).status).toBe(403);
    expect((await call("/oauth/authorize", form(fields, SIGNED_IN))).status).toBe(302);

    const mixed = await call(authorizeUrl(client_id, challenge, "memory compute"), { headers: SIGNED_IN });
    expect(mixed.status).toBe(302);
    expect(new URL(mixed.headers.get("location")!).searchParams.get("error")).toBe("invalid_scope");
  });

  it("refuses the scope while dreamers are off", async () => {
    await start({});
    const { client_id } = await register();
    const res = await call(authorizeUrl(client_id, pkce().challenge, "compute"), { headers: SIGNED_IN });
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("invalid_scope");
    expect(back.searchParams.get("error_description")).toBe("the only scope is memory");
  });
});

describe("the sign-in side in front of the compute routes", () => {
  const codeOf = async (res: Response) => {
    const body = (await res.json()) as { error?: unknown; code?: string };
    expect(typeof body.error).toBe("string");
    expect(COMPUTE_ERROR_CODES as readonly string[]).toContain(body.code);
    return [res.status, body.code];
  };

  it("answers every refusal of a key, a token or a person with a code of the list", async () => {
    const exchange = (k?: string) => call("/v1/compute/exchange", json(hello(), k));
    // The explorer's session is no way in: the routes take keys and tokens only.
    expect(await codeOf(await call("/v1/compute/exchange", { method: "POST", headers: { "content-type": "application/json", cookie: SIGNED_IN.cookie! }, body: JSON.stringify(hello()) }))).toEqual([401, "bad_key"]);

    // A memory connector's OAuth token has no scope compute.
    const { client_id } = await register("memory");
    const { verifier, challenge } = pkce();
    const page = await (await call(authorizeUrl(client_id, challenge, "memory"), { headers: SIGNED_IN })).text();
    const consent = /name="consent" value="([^"]+)"/.exec(page)![1]!;
    const approve = await call("/oauth/authorize", form({ client_id, redirect_uri: REDIRECT, state: "xyz", code_challenge: challenge, resource: "", consent, decision: "allow", agent: "claude", provider: "anthropic" }, SIGNED_IN));
    const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
    const memoryToken = ((await (await call("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT }))).json()) as { access_token: string }).access_token;
    expect(await codeOf(await exchange(memoryToken))).toEqual([403, "no_compute_grant"]);

    // A dreamer's token: expired, then revoked (the dreamer's logout).
    const dreamer = await connect();
    expect((await exchange(dreamer.access_token)).status).toBe(200);
    d1.db.prepare("UPDATE api_keys SET expires_at = 1 WHERE label = 'oauth' AND client_id IN (SELECT id FROM clients WHERE agent = 'dreamer')").run();
    expect(await codeOf(await exchange(dreamer.access_token))).toEqual([401, "bad_key"]);
    const fresh = (await (await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: dreamer.refresh_token, client_id: dreamer.client_id }))).json()) as { access_token: string; refresh_token: string; scope: string };
    expect(fresh.scope).toBe("compute");
    expect((await exchange(fresh.access_token)).status).toBe(200);
    expect((await call("/oauth/revoke", form({ token: fresh.refresh_token, client_id: dreamer.client_id }))).status).toBe(200);
    expect(await codeOf(await exchange(fresh.access_token))).toEqual([401, "bad_key"]);

    // A person who is not linked to a stem account (from before stem, say): their agents and dreamers are untouched.
    d1.db.exec("UPDATE users SET stem_sub = NULL WHERE id = 'u1'");
    const unlinked = hello({ dreamer: { ...hello().dreamer, id: "dr_unlinked01" } });
    expect((await call("/v1/compute/exchange", json(unlinked, (await key(COMPUTE)).apiKey))).status).toBe(200);
  });

  it("stops a suspended person's dreamer with the code suspended, keeps everything, and lets the same sign-in work again", async () => {
    const memory = await key();
    const stored = await call("/v1/memory/episodes", json({ messages: [{ role: "user", content: "I keep bees on the roof." }] }, memory.apiKey));
    expect(stored.status).toBe(201);
    const items = async () => ((await (await call("/v1/memory/stats", { headers: { authorization: `Bearer ${memory.apiKey}` } })).json()) as { items: number }).items;
    const before = await items();
    const dreamer = await connect();
    expect((await call("/v1/compute/exchange", json(hello(), dreamer.access_token))).status).toBe(200);

    // Removed in stem: reconcile sets suspended_at (src/people.ts).
    d1.db.exec("UPDATE users SET suspended_at = 1 WHERE id = 'u1'");
    const res = await call("/v1/compute/exchange", json(hello(), dreamer.access_token));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SUSPENDED_MESSAGE, code: "suspended" });
    // The refresh is refused without being used up.
    expect((await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: dreamer.refresh_token, client_id: dreamer.client_id }))).status).toBe(403);

    // Back in stem: the same token and the same refresh token work, nothing was deleted, no new consent.
    d1.db.exec("UPDATE users SET suspended_at = NULL WHERE id = 'u1'");
    expect((await call("/v1/compute/exchange", json(hello(), dreamer.access_token))).status).toBe(200);
    const again = await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: dreamer.refresh_token, client_id: dreamer.client_id }));
    expect(again.status).toBe(200);
    expect(((await again.json()) as { scope: string }).scope).toBe("compute");
    expect(await items()).toBe(before);
    expect(before).toBeGreaterThan(0);
  });
});

describe("what the person sees", () => {
  it("has the compute block in the explorer's /ui/api/me with dreamers on, and not without", async () => {
    const { apiKey } = await key(COMPUTE);
    await call("/v1/compute/exchange", json(hello(), apiKey));
    const me = (await (await call("/ui/api/me", { headers: { cookie: SIGNED_IN.cookie! } })).json()) as { stats: { compute?: unknown } };
    expect(me.stats.compute).toMatchObject({ mode: "on", jobs_waiting: 0, open: 0, dreamers: [{ name: "studio-pc", model: "test.gguf", exam: "pending", thoughts_done: 0 }] });
    const viaKey = (await (await call("/v1/memory/stats", { headers: { authorization: `Bearer ${(await key()).apiKey}` } })).json()) as { compute?: unknown };
    expect(viaKey.compute).toMatchObject({ mode: "on" });

    await start({});
    const off = (await (await call("/ui/api/me", { headers: { cookie: SIGNED_IN.cookie! } })).json()) as { stats: Record<string, unknown> };
    expect(off.stats).not.toHaveProperty("compute");
  });
});
