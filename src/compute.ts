// SPDX-License-Identifier: LicenseRef-Proprietary
//
// The dreamer API (docs/dreamers.md): what a dreamer needs to know before it signs
// in, and the exchange, the one call in which it hands in finished thoughts and
// takes new ones. All the work happens in the person's MemoryObject; this file
// checks who is asking and how much they send.

import { Hono } from "hono";
import { authenticate } from "./auth";
import type { Env } from "./env";
import { LEASE_SECONDS, MAX_EXCHANGE_BYTES, MAX_RESULT_BYTES, MAX_WANT, OTHER_KEY, PROTOCOL, dreamersMode, parseExchange } from "./thoughts";

/** The OAuth scope a dreamer asks for (src/oauth.ts). */
export const COMPUTE_SCOPE = "compute";

export const compute = new Hono<{ Bindings: Env }>();

// Open to anyone: a dreamer reads it before it has a key, to learn whether this instance takes dreamers and how to sign in.
compute.get("/info", (c) =>
  c.json(
    {
      protocol: PROTOCOL,
      name: "rhizome",
      dreamers: dreamersMode(c.env),
      auth: { oauth: { scope: COMPUTE_SCOPE, authorization_server: new URL(c.req.url).origin }, key: true },
      limits: { max_want: MAX_WANT, lease_seconds: LEASE_SECONDS, max_result_bytes: MAX_RESULT_BYTES },
    },
    200,
    { "cache-control": "no-store" },
  ),
);

compute.use("*", async (c, next) => {
  if (dreamersMode(c.env) === "off") return c.json({ error: "dreamers are off on this instance" }, 404);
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
  const client = await authenticate(c.env, key, background);
  if (!client) return c.json({ error: "missing or invalid key" }, 401);
  if (client.grants.compute !== true) return c.json({ error: "this key may not think for a memory" }, 403);
  if (c.env.RATE_LIMITER) {
    const { success } = await c.env.RATE_LIMITER.limit({ key: client.id });
    if (!success) return c.json({ error: "slow down" }, 429);
  }
  const tooLarge = () => c.json({ error: `body larger than ${MAX_EXCHANGE_BYTES} bytes` }, 413);
  if (Number(c.req.header("content-length") ?? 0) > MAX_EXCHANGE_BYTES) return tooLarge();
  const text = await c.req.text();
  if (text.length > MAX_EXCHANGE_BYTES) return tooLarge();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const req = parseExchange(raw);
  if ("status" in req) return req.status === 409 ? c.json({ error: "protocol", supported: [PROTOCOL] }, 409) : c.json({ error: req.error }, req.status);
  const memory = c.env.MEMORY.get(c.env.MEMORY.idFromName(`user:${client.userId}`));
  try {
    return c.json(await memory.exchange(client, req));
  } catch (err) {
    // The dreamer id is in use by another key of this person: the dreamer has to make itself a new one.
    if (String(err).includes(OTHER_KEY)) return c.json({ error: OTHER_KEY }, 403);
    throw err;
  }
});
