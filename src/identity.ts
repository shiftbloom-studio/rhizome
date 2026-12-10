// SPDX-License-Identifier: MIT
//
// Who is the person in the browser? People sign in with stem, the studio's sign-in service (src/stem.ts,
// routes in src/signin.ts). rhizome keeps a session of its own: the cookie holds 32 random bytes, the
// sessions table only their SHA-256, and stem's refresh token stays in that table, encrypted with a key
// derived from SESSION_SECRET. No token ever goes into a cookie.
//
// A session is kept honest with stem: when it is used and its last check is older than 10 minutes, one
// request redeems the refresh token (they rotate) and asks stem whether the person still has access. A
// refused refresh or a person without access ends the session. A stem that can't be reached doesn't, for
// up to an hour after the last good check.
//
// Agents never use this: they authenticate with API keys or OAuth tokens.

import type { Env } from "./env";
import { oneLine } from "./logline";
import { sha256Hex } from "./ids";
import { decodeIdToken, stemClient, stemProblem, StemGrantError } from "./stem";

export interface Identity {
  email: string;
  /** The session's secret cookie value. Only this sign-in knows it; it keys the consent page's CSRF token. */
  key: string;
  userId: string;
  name: string;
}

/** Why there is no identity: no session, access removed in stem, or stem unreachable for too long. */
export type SignInState = { ok: true; identity: Identity } | { ok: false; reason: "signed-out" | "suspended" | "stem-unreachable" };

export const SESSION_TTL = 30 * 86_400_000;
/** How often a session in use is checked with stem. */
export const CHECK_EVERY = 10 * 60_000;
/** How long a session outlives its last good check while stem can't be reached. */
export const OUTAGE_GRACE = 3600_000;
/** How long one request may hold the check before another may try. */
const CHECK_LEASE = 30_000;
/** Pause between two checks after stem could not be reached. */
const OUTAGE_BACKOFF = 60_000;

/** Null when sign-in is fully configured, otherwise what is missing. */
export function signInProblem(env: Env): string | null {
  const stem = stemProblem(env);
  if (stem) return stem;
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return "SESSION_SECRET must be at least 32 characters";
  return null;
}

/** Where a signed-out browser should go, or null while sign-in is not configured. */
export function signInUrl(env: Env, next?: string): string | null {
  if (signInProblem(env)) return null;
  return next ? `/auth/login?next=${encodeURIComponent(next)}` : "/auth/login";
}

/** One sentence for pages that need a signed-in person. */
export function signInHint(_env: Env): string {
  return "Sign in with stem";
}

// ------------------------------------------------------------------- cookies

const secure = (url: string) => new URL(url).protocol === "https:";

/** `__Host-rz_session` on https, `rz_session` on plain http (localhost). */
export function sessionCookieName(url: string): string {
  return secure(url) ? "__Host-rz_session" : "rz_session";
}

/** The short-lived cookie that carries state, nonce and PKCE verifier through stem's sign-in. */
export function stateCookieName(url: string): string {
  return secure(url) ? "__Host-rz_signin" : "rz_signin";
}

export function setCookie(url: string, name: string, value: string, maxAgeMs: number): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure(url) ? "; Secure" : ""}`;
}

export function clearCookie(url: string, name: string): string {
  return setCookie(url, name, "", 0);
}

export function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

// -------------------------------------------------------------------- crypto

export function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/={1,2}$/, "");
}

function unb64url(input: string): Uint8Array {
  const pad = input.length % 4 === 0 ? "" : "=".repeat(4 - (input.length % 4));
  return Uint8Array.from(atob(input.replace(/-/g, "+").replace(/_/g, "/") + pad), (ch) => ch.charCodeAt(0));
}

/** 32 random bytes, base64url (43 characters). */
export function randomToken(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

const SESSION_VALUE = /^[A-Za-z0-9_-]{43}$/;

async function aesKey(secret: string, purpose: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(`rhizome ${purpose}`) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** AES-GCM with a key derived from `secret` for one purpose. Authenticated: a changed byte fails to open. */
export async function seal(secret: string, purpose: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret, purpose), new TextEncoder().encode(plain)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64url(out);
}

/** The plain text, or null when the value was changed, sealed for another purpose or with another secret. */
export async function unseal(secret: string, purpose: string, sealed: string): Promise<string | null> {
  try {
    const bytes = unb64url(sealed);
    if (bytes.length < 13) return null;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await aesKey(secret, purpose), bytes.slice(12));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

export async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------------ sessions

export interface NewSession {
  userId: string;
  sub: string;
  sid?: string | null;
  authMethod?: string | null;
  signedInAt?: number | null;
  refreshToken?: string | null;
  idToken?: string | null;
}

/** Stores a new session and returns the cookie value. */
export async function createSession(env: Env, s: NewSession, now = Date.now()): Promise<string> {
  const value = randomToken();
  const secret = env.SESSION_SECRET!;
  await env.CONTROL_DB.prepare(
    `INSERT INTO sessions (id_hash, user_id, stem_sub, stem_sid, auth_method, signed_in_at, refresh_enc, id_token_enc, checked_at, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      await sha256Hex(value),
      s.userId,
      s.sub,
      s.sid ?? null,
      s.authMethod ?? "unknown",
      s.signedInAt ?? null,
      s.refreshToken ? await seal(secret, "refresh token", s.refreshToken) : null,
      s.idToken ? await seal(secret, "id token", s.idToken) : null,
      now,
      now,
      now + SESSION_TTL,
    )
    .run();
  return value;
}

/** Deletes the session behind a cookie value. Returns the ID token kept for the sign-out hint. */
export async function endSession(env: Env, value: string | undefined): Promise<{ idToken: string | null }> {
  if (!value || !SESSION_VALUE.test(value)) return { idToken: null };
  const row = await env.CONTROL_DB.prepare("DELETE FROM sessions WHERE id_hash = ? RETURNING id_token_enc").bind(await sha256Hex(value)).first<{ id_token_enc: string | null }>();
  const idToken = row?.id_token_enc && env.SESSION_SECRET ? await unseal(env.SESSION_SECRET, "id token", row.id_token_enc) : null;
  return { idToken };
}

interface SessionRow {
  user_id: string;
  stem_sub: string;
  refresh_enc: string | null;
  checked_at: number;
  checking_until: number | null;
  expires_at: number;
  email: string | null;
  name: string;
  suspended_at: number | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The signed-in person, or why there is none. Checks the session with stem when it is due. */
export async function signedIn(env: Env, req: Request, now = Date.now()): Promise<SignInState> {
  if (signInProblem(env)) return { ok: false, reason: "signed-out" };
  const value = cookie(req, sessionCookieName(req.url));
  if (!value || !SESSION_VALUE.test(value)) return { ok: false, reason: "signed-out" };
  const hash = await sha256Hex(value);
  const db = env.CONTROL_DB;
  const row = await db
    .prepare(
      `SELECT s.user_id, s.stem_sub, s.refresh_enc, s.checked_at, s.checking_until, s.expires_at, u.email, u.name, u.suspended_at
         FROM sessions s JOIN users u ON u.id = s.user_id AND u.stem_sub = s.stem_sub WHERE s.id_hash = ?`,
    )
    .bind(hash)
    .first<SessionRow>();
  if (!row) return { ok: false, reason: "signed-out" };
  if (row.expires_at <= now) {
    await db.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(hash).run();
    return { ok: false, reason: "signed-out" };
  }
  if (row.suspended_at) return { ok: false, reason: "suspended" };
  if (now - row.checked_at >= CHECK_EVERY) {
    const checked = await keepHonest(env, req, hash, row, now);
    if (checked !== "ok") return { ok: false, reason: checked };
  }
  return { ok: true, identity: { email: row.email ?? "", key: value, userId: row.user_id, name: row.name } };
}

export async function identify(env: Env, req: Request): Promise<Identity | null> {
  const s = await signedIn(env, req);
  return s.ok ? s.identity : null;
}

/**
 * Asks stem whether a session still stands. Refresh tokens rotate, so only one request may redeem one:
 * the request that sets `checking_until` does the check, the others go on with the session as it is (or,
 * past the outage grace, wait briefly for the answer).
 */
async function keepHonest(env: Env, req: Request, hash: string, row: SessionRow, now: number): Promise<"ok" | "signed-out" | "stem-unreachable"> {
  const db = env.CONTROL_DB;
  const won = await db
    .prepare(
      `UPDATE sessions SET checking_until = ? WHERE id_hash = ? AND checked_at = ? AND (checking_until IS NULL OR checking_until < ?)
       RETURNING refresh_enc`,
    )
    .bind(now + CHECK_LEASE, hash, row.checked_at, now)
    .first<{ refresh_enc: string | null }>();
  if (!won) return waitForCheck(env, hash, row.checked_at, now);

  const stem = stemClient(env)!;
  const secret = env.SESSION_SECRET!;
  const end = async () => {
    await db.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(hash).run();
    return "signed-out" as const;
  };
  try {
    if (won.refresh_enc) {
      const refresh = await unseal(secret, "refresh token", won.refresh_enc);
      // Sealed with another SESSION_SECRET: nobody can redeem it any more.
      if (!refresh) return end();
      const t = await stem.token({ grant_type: "refresh_token", refresh_token: refresh }, req.headers.get("cf-connecting-ip") ?? undefined);
      let idEnc: string | null = null;
      if (t.id_token) {
        try {
          if (decodeIdToken(t.id_token, { issuer: stem.issuer, clientId: stem.clientId }).sub === row.stem_sub) idEnc = await seal(secret, "id token", t.id_token);
        } catch {
          // Keep the ID token from sign-in for the sign-out hint.
        }
      }
      // The new refresh token is the only one that works now: store it before anything else can fail.
      await db
        .prepare("UPDATE sessions SET refresh_enc = COALESCE(?, refresh_enc), id_token_enc = COALESCE(?, id_token_enc) WHERE id_hash = ?")
        .bind(t.refresh_token ? await seal(secret, "refresh token", t.refresh_token) : null, idEnc, hash)
        .run();
    }
    if (!(await stem.getUser(row.stem_sub))) return end();
    await db.prepare("UPDATE sessions SET checked_at = ?, checking_until = NULL WHERE id_hash = ?").bind(Date.now(), hash).run();
    return "ok";
  } catch (e) {
    if (e instanceof StemGrantError) return end();
    console.error("stem check failed, the session stays for now:", oneLine(e));
    await db.prepare("UPDATE sessions SET checking_until = ? WHERE id_hash = ?").bind(Date.now() + OUTAGE_BACKOFF, hash).run();
    return now - row.checked_at < OUTAGE_GRACE ? "ok" : "stem-unreachable";
  }
}

/** For requests that lost the race: within the grace go on, past it wait up to five seconds for the answer. */
async function waitForCheck(env: Env, hash: string, checkedAt: number, now: number): Promise<"ok" | "signed-out" | "stem-unreachable"> {
  if (now - checkedAt < OUTAGE_GRACE) return "ok";
  let latest: { checked_at: number; checking_until: number | null } | null = null;
  for (let i = 0; i < 20; i++) {
    latest = await env.CONTROL_DB.prepare("SELECT checked_at, checking_until FROM sessions WHERE id_hash = ?").bind(hash).first();
    if (!latest) return "signed-out";
    if (latest.checked_at !== checkedAt || !latest.checking_until || latest.checking_until <= Date.now() || latest.checking_until - Date.now() > CHECK_LEASE) break;
    await sleep(250);
  }
  return latest && Date.now() - latest.checked_at < OUTAGE_GRACE ? "ok" : "stem-unreachable";
}
