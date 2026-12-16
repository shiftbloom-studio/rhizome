// SPDX-License-Identifier: MIT
//
// Who is the person in the browser? The memory explorer and the OAuth consent page need a signed-in
// person. Four ways to sign in, chosen with AUTH_MODE:
//
//   stem      Sign-in with stem (default; src/stem.ts, routes in src/signin.ts). People come from stem.
//   password  Built-in sign-in with LOGIN_EMAIL and LOGIN_PASSWORD, kept in a signed cookie (src/login.ts).
//   proxy     A reverse proxy you run (Authelia, oauth2-proxy, Tailscale, ...) sets a header with the email,
//             plus a shared secret header (or, on Node, it connects from PROXY_TRUSTED_IPS).
//   access    Cloudflare Access in front of the app. The Access JWT is verified here too (src/access.ts).
//
// password, proxy and access need no stem: the person is matched to a user by email address.
//
// With stem, rhizome keeps a session of its own: the cookie holds 32 random bytes, the sessions table
// only their SHA-256, and stem's refresh token stays in that table, encrypted with a key derived from
// SESSION_SECRET. No token ever goes into a cookie.
//
// A session is kept honest with stem: when it is used and its last check is older than 10 minutes, one
// request redeems the refresh token (they rotate) and asks stem whether the person still has access. A
// refused refresh or a person without access ends the session. A stem that can't be reached doesn't, for
// up to an hour after the last good check.
//
// Agents never use this: they authenticate with API keys or OAuth tokens.

import { verifyAccess } from "./access";
import { safeEqual } from "./auth";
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

/**
 * Why there is no identity: no session, access removed in stem, stem unreachable for too long, or (without
 * stem) a signed-in address that no person here has yet.
 */
export type SignInState =
  | { ok: true; identity: Identity }
  | { ok: false; reason: "signed-out" | "suspended" | "stem-unreachable" }
  | { ok: false; reason: "unlinked"; email: string };

export type AuthMode = "stem" | "password" | "proxy" | "access";

/** AUTH_MODE, with stem as the default. */
export function authMode(env: Env): AuthMode {
  const m = (env.AUTH_MODE ?? "").trim().toLowerCase();
  return m === "password" || m === "proxy" || m === "access" ? m : "stem";
}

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
  switch (authMode(env)) {
    case "stem": {
      const stem = stemProblem(env);
      if (stem) return stem;
      if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return "SESSION_SECRET must be at least 32 characters";
      return null;
    }
    case "access":
      return env.ACCESS_AUD && env.ACCESS_TEAM_DOMAIN ? null : "AUTH_MODE=access needs ACCESS_AUD and ACCESS_TEAM_DOMAIN";
    case "password":
      if (!env.LOGIN_EMAIL || !env.LOGIN_PASSWORD) return "AUTH_MODE=password needs LOGIN_EMAIL and LOGIN_PASSWORD";
      if (env.LOGIN_PASSWORD.length < 12) return "LOGIN_PASSWORD must be at least 12 characters";
      if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return "AUTH_MODE=password needs a SESSION_SECRET of at least 32 characters";
      return null;
    case "proxy":
      if (!env.PROXY_AUTH_HEADER) return "AUTH_MODE=proxy needs PROXY_AUTH_HEADER";
      if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return "AUTH_MODE=proxy needs a SESSION_SECRET of at least 32 characters";
      // Without proof that the request passed the proxy, anyone could send the email header.
      if (env.PROXY_AUTH_SECRET) return env.PROXY_AUTH_SECRET.length < 32 ? "PROXY_AUTH_SECRET must be at least 32 characters" : null;
      if (!trustedRanges(env.PROXY_TRUSTED_IPS).length) return "AUTH_MODE=proxy needs PROXY_AUTH_SECRET, or PROXY_TRUSTED_IPS on Node";
      return null;
  }
}

/** Where a signed-out browser should go, or null while sign-in is not configured or happens in front of the app. */
export function signInUrl(env: Env, next?: string): string | null {
  const mode = authMode(env);
  if ((mode !== "stem" && mode !== "password") || signInProblem(env)) return null;
  return next ? `/auth/login?next=${encodeURIComponent(next)}` : "/auth/login";
}

/** One sentence for pages that need a signed-in person. */
export function signInHint(env: Env): string {
  switch (authMode(env)) {
    case "stem":
      return "Sign in with stem";
    case "access":
      return "Sign in through Cloudflare Access with the email address linked to your memory";
    case "password":
      return "Sign in with the email address linked to your memory";
    case "proxy":
      return "Sign in through your sign-in proxy with the email address linked to your memory";
  }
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
  if (authMode(env) !== "stem") return signedInByEmail(env, req);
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

// ------------------------------------------------- sign-in without stem

/** password, proxy and access: the mode proves an email address, and the person is the user with that address. */
async function signedInByEmail(env: Env, req: Request): Promise<SignInState> {
  const proven = await provenEmail(env, req);
  if (!proven) return { ok: false, reason: "signed-out" };
  const user = await env.CONTROL_DB.prepare("SELECT id, name, suspended_at FROM users WHERE email = ?")
    .bind(proven.email)
    .first<{ id: string; name: string; suspended_at: number | null }>();
  if (!user) return { ok: false, reason: "unlinked", email: proven.email };
  if (user.suspended_at) return { ok: false, reason: "suspended" };
  return { ok: true, identity: { email: proven.email, key: proven.key, userId: user.id, name: user.name } };
}

/**
 * The email address the request proves, and a value only this sign-in knows (the Access JWT, the session
 * cookie, or a server secret bound to the email), which keys the consent page's CSRF token.
 */
async function provenEmail(env: Env, req: Request): Promise<{ email: string; key: string } | null> {
  switch (authMode(env)) {
    case "stem":
      return null;
    case "access": {
      const jwt = req.headers.get("cf-access-jwt-assertion") ?? undefined;
      const id = await verifyAccess(jwt, env.ACCESS_TEAM_DOMAIN!, env.ACCESS_AUD!);
      return id && jwt ? { email: id.email, key: jwt } : null;
    }
    case "password": {
      const token = cookie(req, sessionCookieName(req.url));
      const email = token ? await verifyPasswordSession(sessionKey(env), token) : null;
      return email && token && email === env.LOGIN_EMAIL!.trim().toLowerCase() ? { email, key: token } : null;
    }
    case "proxy": {
      if (env.PROXY_AUTH_SECRET) {
        if (!safeEqual(req.headers.get("x-rhizome-proxy-secret") ?? "", env.PROXY_AUTH_SECRET)) return null;
      } else {
        // Only the Node server records the socket address; on Workers this is never set, so it fails closed.
        const peer = peers.get(req);
        if (!peer || !ipAllowed(peer, trustedRanges(env.PROXY_TRUSTED_IPS))) return null;
      }
      const email = (req.headers.get(env.PROXY_AUTH_HEADER!) ?? "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 254) return null;
      return { email, key: await hmacHex(env.SESSION_SECRET!, `proxy\n${email}`) };
    }
  }
}

// ------------------------------------------------------- proxy peer address

const peers = new WeakMap<Request, string>();

/** Called by the Node server with the TCP peer of each request. Headers can't fake it. */
export function setPeerAddress(req: Request, address: string): void {
  peers.set(req, address);
}

function ipv4(ip: string): number | null {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ip.trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

/** PROXY_TRUSTED_IPS: comma-separated addresses and IPv4 ranges, e.g. "127.0.0.1, ::1, 172.18.0.0/16". */
export function trustedRanges(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

export function ipAllowed(ip: string, ranges: string[]): boolean {
  const v4 = ipv4(ip);
  for (const r of ranges) {
    const [base, bits] = r.split("/");
    if (bits === undefined) {
      if (r.toLowerCase() === ip.toLowerCase() || (v4 !== null && ipv4(r) === v4)) return true;
      continue;
    }
    const b = ipv4(base!);
    const n = Number(bits);
    if (v4 === null || b === null || !Number.isInteger(n) || n < 0 || n > 32) continue;
    const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
    if (((v4 & mask) >>> 0) === ((b & mask) >>> 0)) return true;
  }
  return false;
}

// --------------------------------------------------------- password sessions

/** How long a password sign-in lasts. */
export const PASSWORD_SESSION_TTL = 7 * 86_400_000;

/** Changing LOGIN_EMAIL, LOGIN_PASSWORD or SESSION_SECRET signs every session out. */
export function sessionKey(env: Env): string {
  return `${env.SESSION_SECRET}\n${(env.LOGIN_EMAIL ?? "").trim().toLowerCase()}\n${env.LOGIN_PASSWORD}`;
}

/** Compares the SHA-256 of both values, so neither content nor length leaks through timing. */
export async function safeEqualHashed(a: string, b: string): Promise<boolean> {
  const h = async (v: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)))].join(",");
  return safeEqual(await h(a), await h(b));
}

/** `<email>.<expiry>.<nonce>.<hmac>`. The nonce makes every sign-in's token (and so its CSRF key) unique. */
export async function createPasswordSession(secret: string, email: string, now = Date.now()): Promise<string> {
  const nonce = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const body = `${b64url(new TextEncoder().encode(email))}.${now + PASSWORD_SESSION_TTL}.${nonce}`;
  return `${body}.${await hmacHex(secret, `session\n${body}`)}`;
}

export async function verifyPasswordSession(secret: string, token: string, now = Date.now()): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [email, exp, nonce, mac] = parts as [string, string, string, string];
  if (!/^\d+$/.test(exp) || Number(exp) < now || !/^[0-9a-f]{24}$/.test(nonce)) return null;
  if (!safeEqual(mac, await hmacHex(secret, `session\n${email}.${exp}.${nonce}`))) return null;
  try {
    return new TextDecoder().decode(unb64url(email)).toLowerCase();
  } catch {
    return null;
  }
}
