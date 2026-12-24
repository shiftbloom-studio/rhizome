// SPDX-License-Identifier: MIT
//
// The dreamer API (docs/dreamers.md): what a dreamer needs to know before it signs
// in, and the exchange, the one call in which it hands in finished thoughts and
// takes new ones. All the work happens in the person's MemoryObject; this file
// checks who is asking and how much they send.

import { Hono, type Context } from "hono";
import { authenticate, SuspendedError, TICKET_PREFIX, ticketClient } from "./auth";
import { dreamersBeside, endpointSettings } from "./endpoint";
import { DEFAULT_EMBEDDING_MODEL, type Env } from "./env";
import type { Client } from "./scopes";
import { LEASE_SECONDS, MAX_EXCHANGE_BYTES, MAX_HOLD_SECONDS, MAX_RESULT_BYTES, MAX_WANT, OTHER_KEY, PROTOCOL, dreamersMode, ingestionByDreamer, parseExchange } from "./thoughts";
import { CHECK_TEXTS, MAX_VECTORS_BYTES, checkable, parseVectors } from "./vectors";

/** The OAuth scope a dreamer asks for (src/oauth.ts). */
export const COMPUTE_SCOPE = "compute";

/**
 * Every error answer of these routes carries a `code` next to `error`. The code is the
 * contract: a dreamer acts on it, and on the status alone when it does not know the code.
 * The sentence in `error` is for people and may be reworded. The list is closed.
 */
export const COMPUTE_ERROR_CODES = [
  "dreamers_off", // 404: this instance takes no dreamers
  "not_found", // 404: no such compute route
  "bad_key", // 401: no key, or one that is unknown, revoked or expired
  "no_compute_grant", // 403: the key is a memory key, not a dreamer's
  "suspended", // 403: the person lost access; the key works again once access is back
  "dreamer_id_taken", // 403: the dreamer id belongs to another key of the person
  "bad_body", // 400: the body is not what the protocol asks for
  "protocol", // 409: a protocol number this instance does not speak
  "too_large", // 413: a result or the whole body is too large
  "vectors_off", // 404: this instance makes its vectors itself
  "other_model", // 422: the vectors of the check texts are not those of the instance's embedding model
  "slow_down", // 429: the rate limit of the key
  "internal", // 500: something failed on the instance
] as const;
export type ComputeErrorCode = (typeof COMPUTE_ERROR_CODES)[number];

type Ctx = Context<{ Bindings: Env }>;
const fail = (c: Ctx, status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500, code: ComputeErrorCode, error: string, more: Record<string, unknown> = {}) =>
  c.json({ error, code, ...more }, status);

/** A person who lost access in stem: authenticate() says so by throwing SuspendedError (src/auth.ts). */
const suspended = (err: unknown): err is SuspendedError => err instanceof SuspendedError;

/** Vectors come from outside with INGESTION=dreamer, unless an endpoint makes them, and only of a model they can be checked against. */
export const takesVectors = (env: Env) => ingestionByDreamer(env) && !endpointSettings(env)?.embeddingModel && checkable(env.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL);

export const compute = new Hono<{ Bindings: Env }>();

// Nothing of a failure is told but that it happened. Logged without the body: thoughts carry memory.
compute.onError((err, c) => {
  console.error("compute route failed", err instanceof Error ? err.name : "error");
  return fail(c, 500, "internal", "internal error");
});

// Open to anyone: a dreamer reads it before it has a key, to learn whether this instance takes dreamers and how to sign in.
compute.get("/info", (c) =>
  c.json(
    {
      protocol: PROTOCOL,
      name: "rhizome",
      dreamers: dreamersBeside(c.env),
      auth: { oauth: { scope: COMPUTE_SCOPE, authorization_server: new URL(c.req.url).origin }, key: true },
      limits: { max_want: MAX_WANT, lease_seconds: LEASE_SECONDS, max_hold_seconds: MAX_HOLD_SECONDS, max_result_bytes: MAX_RESULT_BYTES },
    },
    200,
    { "cache-control": "no-store" },
  ),
);

compute.use("*", async (c, next) => {
  if (dreamersMode(c.env) === "off") return fail(c, 404, "dreamers_off", "dreamers are off on this instance");
  await next();
});

/** Who is asking, or the answer that turns them away. A ticket is only looked up here: the memory says whether it is good. */
async function caller(c: Ctx): Promise<{ client: Client; key: string } | Response> {
  const header = c.req.header("authorization") ?? "";
  const key = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  let background: { waitUntil(p: Promise<unknown>): void } | undefined;
  try {
    background = c.executionCtx;
  } catch {
    // no execution context (tests)
  }
  try {
    const client = await (key.startsWith(TICKET_PREFIX) ? ticketClient(c.env, key) : authenticate(c.env, key, background));
    return client ? { client, key } : fail(c, 401, "bad_key", "missing or invalid key");
  } catch (err) {
    if (suspended(err)) return fail(c, 403, "suspended", err.message);
    throw err;
  }
}

/** The JSON body, once the caller is within the rate limit and the size, or the answer that refuses it. */
async function bodyOf(c: Ctx, client: Client, maxBytes: number): Promise<{ raw: unknown } | Response> {
  if (c.env.RATE_LIMITER) {
    const { success } = await c.env.RATE_LIMITER.limit({ key: client.id });
    if (!success) return fail(c, 429, "slow_down", "slow down");
  }
  const tooLarge = () => fail(c, 413, "too_large", `body larger than ${maxBytes} bytes`);
  if (Number(c.req.header("content-length") ?? 0) > maxBytes) return tooLarge();
  const text = await c.req.text();
  if (text.length > maxBytes) return tooLarge();
  try {
    return { raw: JSON.parse(text) as unknown };
  } catch {
    return fail(c, 400, "bad_body", "invalid JSON body");
  }
}

compute.post("/exchange", async (c) => {
  const who = await caller(c);
  if (who instanceof Response) return who;
  const { client } = who;
  if (client.grants.compute !== true) return fail(c, 403, "no_compute_grant", "this key may not think for a memory");
  const body = await bodyOf(c, client, MAX_EXCHANGE_BYTES);
  if (body instanceof Response) return body;
  const req = parseExchange(body.raw);
  if ("status" in req) {
    if (req.status === 409) return fail(c, 409, "protocol", "protocol", { supported: [PROTOCOL] });
    return fail(c, req.status, req.status === 413 ? "too_large" : "bad_body", req.error);
  }
  const memory = c.env.MEMORY.get(c.env.MEMORY.idFromName(`user:${client.userId}`));
  try {
    return c.json(await memory.exchange(client, req));
  } catch (err) {
    // The dreamer id is in use by another key of this person: the dreamer has to make itself a new one.
    if (String(err).includes(OTHER_KEY)) return fail(c, 403, "dreamer_id_taken", OTHER_KEY);
    throw err;
  }
});

// Vectors of what came in, made by a dreamer or by the agent that brought it (src/vectors.ts, docs/dreamers.md).
compute.post("/vectors", async (c) => {
  if (!takesVectors(c.env)) return fail(c, 404, "vectors_off", "this instance makes its vectors itself");
  const who = await caller(c);
  if (who instanceof Response) return who;
  const body = await bodyOf(c, who.client, MAX_VECTORS_BYTES);
  if (body instanceof Response) return body;
  const req = parseVectors(body.raw);
  if ("status" in req) return fail(c, req.status, req.status === 422 ? "other_model" : "bad_body", req.error);
  const memory = c.env.MEMORY.get(c.env.MEMORY.idFromName(`user:${who.client.userId}`));
  const res = await memory.handVectors(who.client, req, who.key.startsWith(TICKET_PREFIX) ? who.key : undefined);
  if (!res) return fail(c, 401, "bad_key", "this ticket has expired");
  // Who only asks is about to begin, and needs the check texts.
  return c.json({ ...res, ...(req.vectors.length ? {} : { checks: CHECK_TEXTS }) });
});

/** The script that makes an agent's vectors on its own machine (web/public/embed.mjs). */
compute.get("/embed.mjs", async (c) => {
  const file = takesVectors(c.env) ? await c.env.ASSETS?.fetch(new Request(new URL("/embed.mjs", c.req.url))) : undefined;
  // Without the file the explorer's page comes back in its place.
  if (!file?.ok || !/javascript/.test(file.headers.get("content-type") ?? "")) return fail(c, 404, "not_found", "no such compute route");
  return new Response(file.body, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
});

compute.all("*", (c) => fail(c, 404, "not_found", "no such compute route"));
