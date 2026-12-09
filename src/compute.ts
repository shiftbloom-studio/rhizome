// SPDX-License-Identifier: LicenseRef-Proprietary
//
// The dreamer API (docs/dreamers.md): what a dreamer needs to know before it signs
// in, and the exchange, the one call in which it hands in finished thoughts and
// takes new ones. All the work happens in the person's MemoryObject; this file
// checks who is asking and how much they send.

import { Hono, type Context } from "hono";
import { authenticate } from "./auth";
import type { Env } from "./env";
import { LEASE_SECONDS, MAX_EXCHANGE_BYTES, MAX_HOLD_SECONDS, MAX_RESULT_BYTES, MAX_WANT, OTHER_KEY, PROTOCOL, dreamersMode, parseExchange } from "./thoughts";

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
  "slow_down", // 429: the rate limit of the key
  "internal", // 500: something failed on the instance
] as const;
export type ComputeErrorCode = (typeof COMPUTE_ERROR_CODES)[number];

type Ctx = Context<{ Bindings: Env }>;
const fail = (c: Ctx, status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500, code: ComputeErrorCode, error: string, more: Record<string, unknown> = {}) =>
  c.json({ error, code, ...more }, status);

/**
 * A person who lost access: authenticate() says so by throwing (SuspendedError, src/auth.ts).
 *
 * SEAM, to be replaced at the merge with the sign-in branch: SuspendedError does not exist on
 * this branch, so the error is told by its class name (or a status of 403 on it). Once
 * src/auth.ts exports the class, this becomes `err instanceof SuspendedError` with an import
 * from "./auth". The name check breaks in a build that minifies class names: the answer would
 * be 500 `internal` instead of 403 `suspended`.
 */
const suspended = (err: unknown): err is Error =>
  err instanceof Error && (err.constructor.name === "SuspendedError" || err.name === "SuspendedError" || (err as { status?: unknown }).status === 403);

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
      dreamers: dreamersMode(c.env),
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

compute.post("/exchange", async (c) => {
  const header = c.req.header("authorization") ?? "";
  const key = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  let background: { waitUntil(p: Promise<unknown>): void } | undefined;
  try {
    background = c.executionCtx;
  } catch {
    // no execution context (tests)
  }
  let client: Awaited<ReturnType<typeof authenticate>>;
  try {
    client = await authenticate(c.env, key, background);
  } catch (err) {
    if (suspended(err)) return fail(c, 403, "suspended", err.message);
    throw err;
  }
  if (!client) return fail(c, 401, "bad_key", "missing or invalid key");
  if (client.grants.compute !== true) return fail(c, 403, "no_compute_grant", "this key may not think for a memory");
  if (c.env.RATE_LIMITER) {
    const { success } = await c.env.RATE_LIMITER.limit({ key: client.id });
    if (!success) return fail(c, 429, "slow_down", "slow down");
  }
  const tooLarge = () => fail(c, 413, "too_large", `body larger than ${MAX_EXCHANGE_BYTES} bytes`);
  if (Number(c.req.header("content-length") ?? 0) > MAX_EXCHANGE_BYTES) return tooLarge();
  const text = await c.req.text();
  if (text.length > MAX_EXCHANGE_BYTES) return tooLarge();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail(c, 400, "bad_body", "invalid JSON body");
  }
  const req = parseExchange(raw);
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

compute.all("*", (c) => fail(c, 404, "not_found", "no such compute route"));
