// SPDX-License-Identifier: LicenseRef-Proprietary
// Sign-in with stem against a fake stem: the OpenID Connect flow, sessions kept honest with stem,
// people linked or created, reconcile with its safety rules, suspension, operator helpers and logout.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { SESSION_TTL } from "../src/identity";
import { provision, reconcile, restore } from "../src/people";
import { decodeIdToken, resetStemCaches, stemClient, StemUnavailable } from "../src/stem";
import { safeNext } from "../src/signin";
import { byText } from "./support/dreamers";
import { fakeD1 } from "./support/fake-d1";
import { fakeStem, idToken, ISSUER, CLIENT_ID, memoryNamespace, stemEnv, type FakeStem } from "./support/fake-stem";

const HOST = "https://memory.example.com";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

let env: Record<string, unknown>;
let d1: ReturnType<typeof fakeD1>;
let stem: FakeStem;
let mem: ReturnType<typeof memoryNamespace>;

const ADA = { id: "sub-ada", email: "ada@example.com", name: "Ada", email_verified: true };
const BOB = { id: "sub-bob", email: "bob@example.com", name: "Bob", email_verified: true };

beforeEach(() => {
  resetStemCaches();
  d1 = fakeD1();
  stem = fakeStem();
  stem.orgs = [
    { id: "org-1", name: "Studio", app: "rhizome" },
    { id: "org-other", name: "Other app", app: "other" },
    { id: "org-wide", name: "Everyone", app: null, stem_wide: true },
  ];
  env = { ...stemEnv(stem), CONTROL_DB: d1.binding, ADMIN_TOKEN: "admin-token" };
  mem = memoryNamespace(() => env);
  env.MEMORY = mem;
});

const call = (path: string, init: RequestInit = {}, host = HOST) => worker.fetch(new Request(host + path, init), env as never, ctx);
const rows = <T>(q: string, ...p: unknown[]) => d1.db.prepare(q).all(...(p as never[])) as T[];
const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
const pair = (c: string | undefined) => c!.split(";")[0]!;
/** A time this many minutes from now: a later reconcile run. */
const later = (minutes: number) => Date.now() + minutes * 60_000;

/** Runs the whole browser flow for a stem user and returns the session cookie (name=value). */
async function signIn(sub: string, next = "/", extra: Record<string, unknown> = {}) {
  const login = await call(`/auth/login?next=${encodeURIComponent(next)}`);
  expect(login.status).toBe(302);
  const authorize = login.headers.get("location")!;
  const state = new URL(authorize).searchParams.get("state")!;
  const code = stem.authorize(sub, authorize, extra);
  const res = await call(`/auth/callback?code=${code}&state=${state}&iss=${encodeURIComponent(ISSUER)}`, { headers: { cookie: pair(cookieOf(login, "__Host-rz_signin")) } });
  return { res, session: cookieOf(res, "__Host-rz_session"), authorize };
}

const asNow = (cookie: string) => ({ headers: { cookie } });
const ageSession = (ms: number) => d1.db.prepare("UPDATE sessions SET checked_at = checked_at - ?").run(ms);
const form = (o: Record<string, string>, extra: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...extra }, body: new URLSearchParams(o).toString() });

/** Connects an MCP client over OAuth with a signed-in session; answers its tokens. */
async function connectClaude(cookie: string) {
  const reg = (await (await call("/oauth/register", { method: "POST", body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/cb"], token_endpoint_auth_method: "none" }) })).json()) as { client_id: string };
  const verifier = "v".repeat(64);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = { client_id: reg.client_id, redirect_uri: "https://claude.ai/cb", state: "s", code_challenge: challenge, resource: "" };
  const page = await (await call(`/oauth/authorize?${new URLSearchParams({ ...params, response_type: "code", code_challenge_method: "S256" })}`, asNow(cookie))).text();
  const consent = /name="consent" value="([^"]+)"/.exec(page)![1]!;
  const approve = await call("/oauth/authorize", form({ ...params, consent, agent: "claude", provider: "anthropic", decision: "allow" }, { cookie, "sec-fetch-site": "same-origin" }));
  const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
  const tokens = (await (await call("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id }))).json()) as { refresh_token: string; access_token: string };
  return { tokens, reg };
}

describe("sign-in", () => {
  it("sends the browser to stem with state, nonce and PKCE, kept in an encrypted HttpOnly cookie", async () => {
    const res = await call("/auth/login?next=/x");
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe(`${ISSUER}/api/auth/oauth2/authorize`);
    const q = to.searchParams;
    expect(q.get("client_id")).toBe(CLIENT_ID);
    expect(q.get("redirect_uri")).toBe(`${HOST}/auth/callback`);
    expect(q.get("scope")).toBe("openid profile email offline_access");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("nonce")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const c = cookieOf(res, "__Host-rz_signin")!;
    expect(c).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
    expect(c).not.toContain(q.get("state")!);
    expect(c).not.toContain(q.get("nonce")!);
  });

  it("signs a member in, creates their memory and keeps no token in the cookie", async () => {
    stem.addMember("org-1", ADA);
    const { res, session } = await signIn(ADA.id, "/ui/?q=1");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/ui/?q=1");
    expect(session).toMatch(/^__Host-rz_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
    const users = rows<{ id: string; email: string; stem_sub: string; name: string }>("SELECT id, email, stem_sub, name FROM users");
    expect(users).toMatchObject([{ email: "ada@example.com", stem_sub: ADA.id, name: "Ada" }]);
    const s = rows<Record<string, unknown>>("SELECT * FROM sessions")[0]!;
    const value = pair(session).split("=")[1]!;
    expect(s.id_hash).toBe(createHash("sha256").update(value).digest("hex"));
    expect(s).toMatchObject({ stem_sub: ADA.id, stem_sid: `sid-${ADA.id}`, auth_method: "email_code", signed_in_at: 1_700_000_000_000 });
    expect(String(s.refresh_enc)).not.toMatch(/^rt-/);
    expect(mem.objects.has(`user:${users[0]!.id}`)).toBe(true);

    const me = await call("/ui/api/me", asNow(pair(session)));
    expect(await me.json()).toMatchObject({ email: "ada@example.com", linked: true, userId: users[0]!.id, account: `${ISSUER}/account`, signOut: "/auth/logout" });
    // Signing in again finds the same person.
    await signIn(ADA.id);
    expect(rows("SELECT id FROM users")).toHaveLength(1);
  });

  it("uses rz_session without Secure on plain http", async () => {
    stem.addMember("org-1", ADA);
    const login = await call("/auth/login", {}, "http://localhost:8795");
    expect(cookieOf(login, "rz_signin")).not.toContain("Secure");
    const authorize = login.headers.get("location")!;
    const code = stem.authorize(ADA.id, authorize);
    const res = await call(`/auth/callback?code=${code}&state=${new URL(authorize).searchParams.get("state")}`, { headers: { cookie: pair(cookieOf(login, "rz_signin")) } }, "http://localhost:8795");
    const c = cookieOf(res, "rz_session")!;
    expect(c).toMatch(/^rz_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  });

  it("refuses a wrong or missing state, a wrong nonce, a reused code and a code from another PKCE verifier", async () => {
    stem.addMember("org-1", ADA);
    const login = await call("/auth/login");
    const authorize = login.headers.get("location")!;
    const state = new URL(authorize).searchParams.get("state")!;
    const jar = { headers: { cookie: pair(cookieOf(login, "__Host-rz_signin")) } };
    expect((await call(`/auth/callback?code=${stem.authorize(ADA.id, authorize)}&state=other`, jar)).status).toBe(400);
    expect((await call(`/auth/callback?code=${stem.authorize(ADA.id, authorize)}&state=${state}`)).status).toBe(400);
    expect((await call(`/auth/callback?code=${stem.authorize(ADA.id, authorize)}&state=${state}&iss=https%3A%2F%2Fevil.example`, jar)).status).toBe(400);
    const wrongNonce = await call(`/auth/callback?code=${stem.authorize(ADA.id, authorize, { nonce: "other" })}&state=${state}`, jar);
    expect(wrongNonce.status).toBe(400);
    expect(await wrongNonce.text()).toContain("nonce");
    const other = new URL(authorize);
    other.searchParams.set("code_challenge", "x".repeat(43));
    expect((await call(`/auth/callback?code=${stem.authorize(ADA.id, other.toString())}&state=${state}`, jar)).status).toBe(400);
    expect(rows("SELECT * FROM sessions")).toHaveLength(0);
    expect(rows("SELECT * FROM users")).toHaveLength(0);
    // A tampered state cookie doesn't open. (Change a character in the middle: the last one of base64url can
    // carry only padding bits, so changing it may leave the bytes as they were.)
    const good = pair(cookieOf(login, "__Host-rz_signin"));
    const at = good.indexOf("=") + 20;
    const bad = good.slice(0, at) + (good[at] === "A" ? "B" : "A") + good.slice(at + 1);
    expect((await call(`/auth/callback?code=${stem.authorize(ADA.id, authorize)}&state=${state}`, { headers: { cookie: bad } })).status).toBe(400);
  });

  it("only goes back to paths on this site", async () => {
    stem.addMember("org-1", ADA);
    for (const next of ["//evil.example/x", "https://evil.example", "/\\evil.example", "javascript:alert(1)", "/ok\\..\\x"]) {
      expect((await signIn(ADA.id, next)).res.headers.get("location"), next).toBe("/");
    }
    expect(safeNext("/oauth/authorize?client_id=a&x=%2F")).toBe("/oauth/authorize?client_id=a&x=%2F");
    expect(safeNext("/a b")).toBe("/");
  });

  it("refuses a stem account without access with a page that says why, and creates nothing", async () => {
    stem.users.set(BOB.id, BOB);
    stem.addMember("org-other", BOB);
    const { res, session } = await signIn(BOB.id, "/", { email: BOB.email });
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain("No access to rhizome yet");
    expect(html).toContain("bob@example.com");
    expect(html).toContain(`href="${ISSUER}/api/auth/oauth2/end-session?id_token_hint=`);
    expect(session).toBeUndefined();
    expect(rows("SELECT * FROM users")).toHaveLength(0);
    expect(rows("SELECT * FROM sessions")).toHaveLength(0);
  });

  it("keeps where the sign-in was going in the refusal's 'Sign in again', so a dreamer's consent is not lost", async () => {
    stem.users.set(BOB.id, BOB);
    const next = "/oauth/authorize?response_type=code&client_id=rzc_x&scope=compute";
    const { res } = await signIn(BOB.id, next);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(`href="/auth/login?next=${encodeURIComponent(next).replace(/&/g, "&amp;")}"`);
  });

  it("shows the refusal's actions as buttons, stacked at narrow widths so no label wraps", async () => {
    stem.users.set(BOB.id, BOB);
    const { res } = await signIn(BOB.id);
    const css = (await res.text()).match(/<style>([\s\S]*?)<\/style>/)![1]!;
    expect(css).toMatch(/\.btn\{[^}]*text-decoration:none/);
    expect(css).toMatch(/\.btn\{[^}]*white-space:nowrap/);
    expect(css).toMatch(/@media \(max-width:\s*\d+px\)\{\.actions\{[^}]*flex-direction:column/);
  });

  it("links an existing person by a verified address only", async () => {
    d1.db.exec("INSERT INTO users (id, name, created_at, email) VALUES ('legacy', 'Ada (old)', 0, 'ada@example.com')");
    stem.addMember("org-1", { ...ADA, email: "Ada@Example.com", email_verified: false });
    const refused = await signIn(ADA.id);
    expect(refused.res.status).toBe(403);
    expect(await refused.res.text()).toContain("hasn't confirmed that address");
    expect(rows("SELECT id, stem_sub FROM users")).toEqual([{ id: "legacy", stem_sub: null }]);

    stem.users.set(ADA.id, { ...ADA, email_verified: true });
    const ok = await signIn(ADA.id);
    expect(ok.res.status).toBe(303);
    expect(rows("SELECT id, stem_sub, name FROM users")).toEqual([{ id: "legacy", stem_sub: ADA.id, name: "Ada (old)" }]);
    // From now on name and address follow stem.
    await signIn(ADA.id);
    expect(rows("SELECT name, email FROM users")).toEqual([{ name: "Ada", email: "ada@example.com" }]);
  });

  it("gives a verified address back to its new owner when a suspended person's row still holds it", async () => {
    stem.addMember("org-1", ADA);
    await reconcile(env as never);
    stem.removeMember("org-1", ADA.id);
    await reconcile(env as never, Date.now(), { suspendNow: true }); // Ada suspended; her row keeps ada@example.com
    stem.users.set(ADA.id, { ...ADA, email: "ada@private.example" }); // she changed her address in stem
    const NEW = { id: "sub-new", email: "ada@example.com", name: "New hire", email_verified: true };
    stem.addMember("org-1", NEW);
    expect(await reconcile(env as never)).toMatchObject({ created: 1, waiting: 0, taken: 0 });
    const { res } = await signIn(NEW.id);
    expect(res.status).toBe(303);
    expect(rows("SELECT email FROM users WHERE stem_sub = ?", NEW.id)).toEqual([{ email: "ada@example.com" }]);
    expect(rows("SELECT email FROM users WHERE stem_sub = ?", ADA.id)).toEqual([{ email: null }]);
  });

  it("tells an unconfirmed address that is linked to another stem account here what it is, and what to do", async () => {
    stem.addMember("org-1", ADA);
    await reconcile(env as never);
    const OTHER = { id: "sub-other", email: "ada@example.com", name: "Someone", email_verified: false };
    stem.addMember("org-1", OTHER);
    expect(await reconcile(env as never)).toMatchObject({ created: 0, waiting: 0, taken: 1 });
    const { res } = await signIn(OTHER.id);
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain("This address belongs to another stem account here");
    expect(html).not.toContain("hasn't confirmed that address");
    expect(rows("SELECT id FROM users WHERE stem_sub = ?", OTHER.id)).toHaveLength(0);
  });

  it("follows a changed address at stem by stem_sub", async () => {
    stem.addMember("org-1", ADA);
    await signIn(ADA.id);
    stem.users.set(ADA.id, { ...ADA, email: "ada@new.example" });
    await signIn(ADA.id);
    expect(rows("SELECT email FROM users")).toEqual([{ email: "ada@new.example" }]);
  });

  it("sends a signed-out browser from the consent page to sign-in, and back", async () => {
    const reg = (await (await call("/oauth/register", { method: "POST", body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/cb"] }) })).json()) as { client_id: string };
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/cb", code_challenge: "c".repeat(43), code_challenge_method: "S256" });
    const res = await call(`/oauth/authorize?${q}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/auth/login?next=${encodeURIComponent(`/oauth/authorize?${q}`)}`);
    stem.addMember("org-1", ADA);
    const { res: back, session } = await signIn(ADA.id, `/oauth/authorize?${q}`);
    expect(back.headers.get("location")).toBe(`/oauth/authorize?${q}`);
    const consent = await call(`/oauth/authorize?${q}`, asNow(pair(session)));
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("Connect Claude?");
  });

  it("explains a missing configuration instead of half working", async () => {
    delete env.STEM_CLIENT_SECRET;
    expect((await call("/auth/login")).status).toBe(503);
    expect(((await (await call("/ui/api/me")).json()) as { error: string }).error).toMatch(/STEM_CLIENT_ID and STEM_CLIENT_SECRET/);
    env.STEM_CLIENT_SECRET = "x";
    env.STEM_ISSUER = "http://stem.example.com";
    expect(((await (await call("/ui/api/me")).json()) as { error: string }).error).toMatch(/https/);
  });
});

describe("ID token checks", () => {
  const now = 1_800_000_000_000;
  const base = { iss: ISSUER, aud: CLIENT_ID, sub: "s", exp: now / 1000 + 60, nonce: "n" };
  const expect_ = { issuer: ISSUER, clientId: CLIENT_ID, nonce: "n" };
  it("accepts a good token and refuses another issuer, audience, party, nonce or an expired one", () => {
    expect(decodeIdToken(idToken(base), expect_, now).sub).toBe("s");
    expect(decodeIdToken(idToken({ ...base, aud: [CLIENT_ID, "x"], azp: CLIENT_ID }), expect_, now).sub).toBe("s");
    expect(() => decodeIdToken(idToken({ ...base, iss: "https://evil.example" }), expect_, now)).toThrow(/issuer/);
    expect(() => decodeIdToken(idToken({ ...base, aud: "other" }), expect_, now)).toThrow(/client/);
    expect(() => decodeIdToken(idToken({ ...base, aud: [CLIENT_ID, "x"] }), expect_, now)).toThrow(/party/);
    expect(() => decodeIdToken(idToken({ ...base, nonce: "m" }), expect_, now)).toThrow(/nonce/);
    expect(() => decodeIdToken(idToken({ ...base, exp: now / 1000 - 120 }), expect_, now)).toThrow(/expired/);
    expect(() => decodeIdToken(idToken({ ...base, sub: "" }), expect_, now)).toThrow(/subject/);
    expect(() => decodeIdToken("a.b", expect_, now)).toThrow();
  });
});

describe("keeping a session honest", () => {
  beforeEach(() => stem.addMember("org-1", ADA));

  it("checks with stem every 10 minutes and stores the rotated refresh token", async () => {
    const { session } = await signIn(ADA.id);
    const first = rows<{ refresh_enc: string }>("SELECT refresh_enc FROM sessions")[0]!.refresh_enc;
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(200);
    expect(stem.calls.token).toEqual(["authorization_code"]);
    ageSession(11 * 60_000);
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(200);
    expect(stem.calls.token).toEqual(["authorization_code", "refresh_token"]);
    expect(rows<{ refresh_enc: string }>("SELECT refresh_enc FROM sessions")[0]!.refresh_enc).not.toBe(first);
    // The new token works for the next check; the old one is gone at stem.
    ageSession(11 * 60_000);
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(200);
    expect(stem.refresh.size).toBe(1);
  });

  it("lets one of two parallel requests refresh, so a rotation never signs the person out", async () => {
    const { session } = await signIn(ADA.id);
    ageSession(11 * 60_000);
    stem.refreshDelay = 50;
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => call("/ui/api/me", asNow(pair(session)))));
    expect([a!.status, b!.status, c!.status]).toEqual([200, 200, 200]);
    expect(stem.calls.token.filter((g) => g === "refresh_token")).toHaveLength(1);
    ageSession(11 * 60_000);
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(200);
    expect(stem.calls.token.filter((g) => g === "refresh_token")).toHaveLength(2);
  });

  it("ends the session when stem refuses the refresh token or the person lost access", async () => {
    const one = await signIn(ADA.id);
    stem.refresh.clear(); // the person removed rhizome on their stem account page
    ageSession(11 * 60_000);
    const refused = await call("/ui/api/me", asNow(pair(one.session)));
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ signIn: "/auth/login" });
    expect(rows("SELECT * FROM sessions")).toHaveLength(0);

    const two = await signIn(ADA.id);
    stem.removeMember("org-1", ADA.id);
    ageSession(11 * 60_000);
    expect((await call("/ui/api/me", asNow(pair(two.session)))).status).toBe(401);
    expect(rows("SELECT * FROM sessions")).toHaveLength(0);
  });

  it("keeps the session through a stem outage for an hour after the last good check", async () => {
    const { session } = await signIn(ADA.id);
    stem.down = true;
    ageSession(20 * 60_000);
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(200);
    // Backing off: the next request inside the minute doesn't try again.
    const tries = stem.calls.token.length;
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(200);
    expect(stem.calls.token.length).toBe(tries);

    d1.db.prepare("UPDATE sessions SET checked_at = ?, checking_until = NULL").run(Date.now() - 61 * 60_000);
    const late = await call("/ui/api/me", asNow(pair(session)));
    expect(late.status).toBe(401);
    expect(((await late.json()) as { error: string }).error).toMatch(/stem can't be reached/);
    resetStemCaches();
    expect((await call("/auth/login")).status).toBe(503);
    expect(rows("SELECT * FROM sessions")).toHaveLength(1);

    stem.down = false;
    d1.db.prepare("UPDATE sessions SET checking_until = NULL").run();
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(200);
  });

  it("ends a session after 30 days", async () => {
    const { session } = await signIn(ADA.id);
    d1.db.prepare("UPDATE sessions SET expires_at = ?").run(Date.now() - 1);
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(401);
    expect(SESSION_TTL).toBe(30 * 86_400_000);
  });
});

describe("stem's discovery document", () => {
  const EVIL = "https://evil.example.com";
  const login = () => call("/auth/login");

  it("signs in with the normal document, and every request goes to stem's own host", async () => {
    stem.addMember("org-1", ADA);
    const { res, authorize } = await signIn(ADA.id);
    expect(res.status).toBe(303);
    expect(new URL(authorize).origin).toBe(ISSUER);
    expect(new Set(stem.hosts)).toEqual(new Set([new URL(ISSUER).host]));
  });

  it("refuses a token endpoint on another host: the callback answers as for a stem that cannot be reached, and nothing goes there", async () => {
    stem.addMember("org-1", ADA);
    const start = await login();
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    resetStemCaches();
    stem.discoveryOverride = { token_endpoint: `${EVIL}/api/auth/oauth2/token` };
    const res = await call(`/auth/callback?code=code-1&state=${state}&iss=${encodeURIComponent(ISSUER)}`, { headers: { cookie: pair(cookieOf(start, "__Host-rz_signin")) } });
    expect(res.status).toBe(503);
    const html = await res.text();
    expect(html).toContain("stem is not reachable");
    expect(html).toContain("token_endpoint");
    expect(html).toContain("check STEM_ISSUER");
    expect(stem.hosts).not.toContain(new URL(EVIL).host);
    expect(stem.calls.token).toEqual([]);
    expect(cookieOf(res, "__Host-rz_session")).toBeUndefined();
  });

  it("refuses an authorization endpoint on another host: no redirect there, and nothing is cached", async () => {
    stem.discoveryOverride = { authorization_endpoint: `${EVIL}/authorize` };
    const res = await login();
    expect(res.status).toBe(503);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("authorization_endpoint");
    // Once stem's document is right again, sign-in works without waiting for a cache to run out.
    stem.discoveryOverride = {};
    expect(new URL((await login()).headers.get("location")!).origin).toBe(ISSUER);
  });

  it("takes an end-session endpoint given as null like a missing one: sign-in works, the logout ends the session here", async () => {
    stem.addMember("org-1", ADA);
    stem.discoveryOverride = { end_session_endpoint: null as unknown as string };
    const { res, session } = await signIn(ADA.id);
    expect(res.status).toBe(303);
    const out = await call("/auth/logout", { method: "POST", headers: { cookie: pair(session), "sec-fetch-site": "same-origin", origin: HOST } });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/");
    expect(rows("SELECT * FROM sessions")).toHaveLength(0);
  });

  it("refuses an end-session endpoint on another host: the logout ends the session here and sends nobody there", async () => {
    stem.addMember("org-1", ADA);
    const { session } = await signIn(ADA.id);
    resetStemCaches();
    stem.discoveryOverride = { end_session_endpoint: `${EVIL}/end-session` };
    const res = await call("/auth/logout", { method: "POST", headers: { cookie: pair(session), "sec-fetch-site": "same-origin", origin: HOST } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
    expect(rows("SELECT * FROM sessions")).toHaveLength(0);
    expect(stem.hosts).not.toContain(new URL(EVIL).host);
  });

  it("builds every address from the issuer's origin, also over HTTPS without the binding", async () => {
    const seen: string[] = [];
    const real = stem.fetch.bind(stem);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      seen.push(new URL(req.url).host);
      return real(req);
    });
    try {
      delete env.STEM;
      stem.discoveryOverride = { authorization_endpoint: `${ISSUER}:8443/authorize` };
      expect((await login()).status).toBe(503);
      resetStemCaches();
      stem.discoveryOverride = {};
      expect(new URL((await login()).headers.get("location")!).origin).toBe(ISSUER);
      expect(new Set(seen)).toEqual(new Set([new URL(ISSUER).host]));
    } finally {
      spy.mockRestore();
    }
  });
});

describe("sign-out", () => {
  it("is same-origin only, ends the session here and sends the browser to stem", async () => {
    stem.addMember("org-1", ADA);
    const { session } = await signIn(ADA.id);
    expect((await call("/auth/logout", { method: "POST", headers: { cookie: pair(session), "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call("/auth/logout", { method: "POST", headers: { cookie: pair(session), origin: "https://evil.example" } })).status).toBe(403);
    expect(rows("SELECT * FROM sessions")).toHaveLength(1);

    const res = await call("/auth/logout", { method: "POST", headers: { cookie: pair(session), "sec-fetch-site": "same-origin", origin: HOST } });
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe(`${ISSUER}/api/auth/oauth2/end-session`);
    expect(to.searchParams.get("post_logout_redirect_uri")).toBe(`${HOST}/`);
    expect(decodeIdToken(to.searchParams.get("id_token_hint")!, { issuer: ISSUER, clientId: CLIENT_ID }).sub).toBe(ADA.id);
    expect(cookieOf(res, "__Host-rz_session")).toMatch(/^__Host-rz_session=; .*Max-Age=0/);
    expect(rows("SELECT * FROM sessions")).toHaveLength(0);
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(401);
  });

  it("answers the explorer's fetch with JSON, since its policy allows no forms", async () => {
    stem.addMember("org-1", ADA);
    const { session } = await signIn(ADA.id);
    const res = await call("/auth/logout", { method: "POST", headers: { cookie: pair(session), "x-rhizome": "1", "sec-fetch-site": "same-origin" } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { location: string }).location).toMatch(/^https:\/\/stem\.example\.com\/api\/auth\/oauth2\/end-session\?/);
  });
});

describe("reconcile", () => {
  it("creates instances ahead of the first sign-in, links legacy people by verified address and leaves the rest alone", async () => {
    d1.db.exec("INSERT INTO users (id, name, created_at, email) VALUES ('legacy-ada', 'Ada', 0, 'ada@example.com'), ('legacy-eve', 'Eve', 0, 'eve@example.com'), ('agents-only', 'Bot', 0, NULL)");
    stem.addMember("org-1", ADA);
    stem.addMember("org-1", BOB);
    stem.addMember("org-wide", { id: "sub-eve", email: "eve@example.com", name: "Eve", email_verified: true });
    const r = await reconcile(env as never);
    expect(r).toMatchObject({ created: 1, linked: 1, suspended: 0, restored: 0, complete: true, heldBack: null });
    const users = rows<{ id: string; stem_sub: string | null; suspended_at: number | null }>("SELECT id, stem_sub, suspended_at FROM users ORDER BY id");
    expect(users.find((u) => u.id === "legacy-ada")!.stem_sub).toBe(ADA.id);
    expect(users.find((u) => u.id === "legacy-eve")!.stem_sub).toBeNull(); // stem-wide teams don't count
    expect(users.find((u) => u.id === "agents-only")!.stem_sub).toBeNull();
    const bob = users.find((u) => u.stem_sub === BOB.id)!;
    expect(mem.objects.has(`user:${bob.id}`)).toBe(true);
    // getUser is asked only for the link by email.
    expect(stem.calls.getUser).toEqual([ADA.id]);
    expect(await reconcile(env as never)).toMatchObject({ created: 0, linked: 0, suspended: 0 });
    expect(stem.calls.getUser).toEqual([ADA.id]);
  });

  it("suspends people who left, lifts it when they're back, and refuses their keys meanwhile", async () => {
    stem.addMember("org-1", ADA);
    stem.addMember("org-1", BOB);
    await reconcile(env as never);
    const bobId = rows<{ id: string }>("SELECT id FROM users WHERE stem_sub = ?", BOB.id)[0]!.id;
    const created = (await (await call("/v1/admin/clients", { method: "POST", headers: { authorization: "Bearer admin-token" }, body: JSON.stringify({ userId: bobId, agent: "claude", provider: "anthropic" }) })).json()) as { apiKey: string };
    const key = { headers: { authorization: `Bearer ${created.apiKey}` } };
    expect((await call("/v1/memory/me", key)).status).toBe(200);
    const { session } = await signIn(BOB.id);

    stem.removeMember("org-1", BOB.id);
    expect(await reconcile(env as never, Date.now(), { suspendNow: true })).toMatchObject({ suspended: 1, restored: 0 });
    const me = await call("/v1/memory/me", key);
    expect(me.status).toBe(403);
    expect(((await me.json()) as { error: string }).error).toMatch(/removed in stem/);
    const mcp = await call("/mcp", { method: "POST", headers: { ...key.headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    expect(mcp.status).toBe(403);
    expect(rows("SELECT * FROM sessions WHERE user_id = ?", bobId)).toHaveLength(0);
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(401);
    const again = await signIn(BOB.id);
    expect(again.res.status).toBe(403);
    expect(await again.res.text()).toContain("Your access to rhizome was removed in stem. Your memory is kept");
    // The admin API keeps working, and Ada is untouched.
    expect((await call(`/v1/admin/users/${bobId}/clients`, { headers: { authorization: "Bearer admin-token" } })).status).toBe(200);
    expect(rows<{ suspended_at: number | null }>("SELECT suspended_at FROM users WHERE stem_sub = ?", ADA.id)[0]!.suspended_at).toBeNull();

    stem.addMember("org-1", BOB);
    expect(await reconcile(env as never)).toMatchObject({ suspended: 0, restored: 1 });
    expect((await call("/v1/memory/me", key)).status).toBe(200);
  });

  it("suspends nobody when a directory call failed", async () => {
    stem.orgs.push({ id: "org-2", name: "Second", app: "rhizome" });
    stem.addMember("org-1", ADA);
    stem.addMember("org-2", BOB);
    await reconcile(env as never);
    stem.removeMember("org-1", ADA.id);
    stem.failMembersOf = "org-2";
    const r = await reconcile(env as never);
    expect(r).toMatchObject({ suspended: 0, complete: false });
    expect(r.heldBack).toMatch(/directory call failed/);
    expect(rows("SELECT * FROM users WHERE suspended_at IS NOT NULL")).toHaveLength(0);

    stem.down = true;
    expect(await reconcile(env as never)).toMatchObject({ suspended: 0, complete: false });
    stem.down = false;
    stem.failMembersOf = null;
    // The failed runs marked nobody: the first complete run marks Ada, the next one suspends her.
    expect(await reconcile(env as never)).toMatchObject({ suspended: 0, missing: 1 });
    expect(await reconcile(env as never, later(10))).toMatchObject({ suspended: 1 });
  });

  it("suspends nobody at once on an incomplete directory, even when the operator asks for it", async () => {
    stem.orgs.push({ id: "org-2", name: "Second", app: "rhizome" });
    stem.addMember("org-1", ADA);
    await reconcile(env as never);
    stem.removeMember("org-1", ADA.id);
    stem.failMembersOf = "org-2";
    const res = await call("/v1/admin/stem/sync", { method: "POST", headers: { authorization: "Bearer admin-token" }, body: JSON.stringify({ suspendNow: true }) });
    const r = (await res.json()) as { suspended: number; heldBack: string | null };
    expect(r.suspended).toBe(0);
    expect(r.heldBack).toMatch(/directory call failed/);
  });

  it("does not take a directory without any organization for STEM_APP as complete", async () => {
    stem.addMember("org-1", ADA);
    await reconcile(env as never);
    stem.orgs = [{ id: "org-other", name: "Other app", app: "other" }];
    const r = await reconcile(env as never);
    expect(r).toMatchObject({ suspended: 0, complete: false });
    expect(r.heldBack).toMatch(/directory call failed|no organization/);
    expect(r.errors.join(" ")).toMatch(/no organization for the app rhizome/);
    expect(rows("SELECT * FROM users WHERE suspended_at IS NOT NULL")).toHaveLength(0);
  });

  it("treats a 404 on stem's organization list as stem being unavailable, over HTTPS", async () => {
    delete env.STEM;
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (input: Request | string) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      seen.push(url.pathname);
      if (url.pathname === "/.well-known/openid-configuration") return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/a`, token_endpoint: `${ISSUER}/t` });
      if (url.pathname === "/t") return Response.json({ access_token: "dir", expires_in: 300 });
      return Response.json({ error: "not_found" }, { status: 404 });
    });
    try {
      await expect(stemClient(env as never)!.listOrgs()).rejects.toBeInstanceOf(StemUnavailable);
      expect(seen).toContain("/api/v1/orgs");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never suspends more than half of the active people at once when that is more than three", async () => {
    const people = Array.from({ length: 8 }, (_, i) => ({ id: `sub-${i}`, email: `p${i}@example.com`, name: `P${i}`, email_verified: true }));
    for (const p of people) stem.addMember("org-1", p);
    await reconcile(env as never);
    for (const p of people.slice(0, 5)) stem.removeMember("org-1", p.id);
    const r = await reconcile(env as never);
    expect(r).toMatchObject({ suspended: 0, complete: true });
    expect(r.heldBack).toMatch(/5 of 8/);
    // Exactly half is a decision, not a fault: four of eight go.
    stem.members.set("org-1", people.slice(0, 4).map((p) => p.id));
    await reconcile(env as never);
    await reconcile(env as never, later(10));
    expect(rows("SELECT * FROM users WHERE suspended_at IS NOT NULL")).toHaveLength(4);
  });

  it("suspends up to three people at once even when that is everyone, after two runs", async () => {
    const people = Array.from({ length: 3 }, (_, i) => ({ id: `sub-${i}`, email: `p${i}@example.com`, name: `P${i}`, email_verified: true }));
    for (const p of people) stem.addMember("org-1", p);
    await reconcile(env as never);
    stem.members.set("org-1", []);
    expect(await reconcile(env as never)).toMatchObject({ suspended: 0, missing: 3, heldBack: null });
    expect(await reconcile(env as never, later(10))).toMatchObject({ suspended: 3, heldBack: null });
  });

  it("suspends nobody in a single run: missing in two runs at least five minutes apart, or the operator's explicit sync", async () => {
    stem.addMember("org-1", ADA);
    stem.addMember("org-1", BOB);
    await reconcile(env as never);
    const suspended = () => rows<{ stem_sub: string }>("SELECT stem_sub FROM users WHERE suspended_at IS NOT NULL").map((r) => r.stem_sub);

    // One run that misses Ada (a hiccup) only marks her.
    stem.removeMember("org-1", ADA.id);
    expect(await reconcile(env as never)).toMatchObject({ suspended: 0, missing: 1 });
    expect(suspended()).toEqual([]);
    // She is back in the next run: the mark is gone, and a later single miss starts over.
    stem.addMember("org-1", ADA);
    expect(await reconcile(env as never)).toMatchObject({ suspended: 0, missing: 0 });
    stem.removeMember("org-1", ADA.id);
    expect(await reconcile(env as never)).toMatchObject({ suspended: 0, missing: 1 });
    // Two reads seconds apart are one look at stem: still nobody suspended, and the mark keeps its time.
    const mark = rows<{ m: number }>("SELECT stem_missing_at AS m FROM users WHERE stem_sub = ?", ADA.id)[0]!.m;
    expect(await reconcile(env as never)).toMatchObject({ suspended: 0, missing: 1 });
    expect(await (await call("/v1/admin/stem/sync", { method: "POST", headers: { authorization: "Bearer admin-token" } })).json()).toMatchObject({ suspended: 0, missing: 1 });
    expect(await reconcile(env as never, mark + 4 * 60_000)).toMatchObject({ suspended: 0, missing: 1 });
    expect(rows<{ m: number }>("SELECT stem_missing_at AS m FROM users WHERE stem_sub = ?", ADA.id)[0]!.m).toBe(mark);
    expect(suspended()).toEqual([]);
    // Still missing once the mark is five minutes old: suspended.
    expect(await reconcile(env as never, mark + 5 * 60_000)).toMatchObject({ suspended: 1, missing: 0 });
    expect(suspended()).toEqual([ADA.id]);

    // The operator's sync suspends at once only when asked to.
    stem.removeMember("org-1", BOB.id);
    const admin = { authorization: "Bearer admin-token" };
    expect(await (await call("/v1/admin/stem/sync", { method: "POST", headers: admin })).json()).toMatchObject({ suspended: 0, missing: 1 });
    stem.addMember("org-1", BOB);
    await reconcile(env as never);
    stem.removeMember("org-1", BOB.id);
    expect(await (await call("/v1/admin/stem/sync", { method: "POST", headers: admin, body: JSON.stringify({ suspendNow: true }) })).json()).toMatchObject({ suspended: 1 });
    expect(suspended().sort(byText)).toEqual([ADA.id, BOB.id]);
  });

  it("brings a memory in line again after a pause or resume that failed", async () => {
    stem.addMember("org-1", ADA);
    await reconcile(env as never);
    const id = rows<{ id: string }>("SELECT id FROM users WHERE stem_sub = ?", ADA.id)[0]!.id;
    const obj = mem.get(`user:${id}`) as unknown as { provision: (u: string, s?: boolean) => Promise<unknown>; meta: (k: string) => string | null };
    const real = obj.provision.bind(obj);
    let failures = 0;
    obj.provision = async (u: string, s = false) => {
      if (failures > 0) {
        failures--;
        throw new Error("Durable Object reset");
      }
      return real(u, s);
    };

    // The pause fails: the person is suspended here, and the next run pauses the memory.
    stem.removeMember("org-1", ADA.id);
    failures = 2; // the pause itself, and the check at the end of the same run
    await reconcile(env as never, Date.now(), { suspendNow: true });
    expect(rows<{ s: number | null }>("SELECT suspended_at AS s FROM users WHERE id = ?", id)[0]!.s).not.toBeNull();
    expect(obj.meta("suspended")).not.toBe("1");
    await reconcile(env as never);
    expect(obj.meta("suspended")).toBe("1");

    // The resume fails: the next run resumes it.
    stem.addMember("org-1", ADA);
    failures = 2; // the resume itself, and the check at the end of the same run
    expect(await reconcile(env as never)).toMatchObject({ restored: 1 });
    expect(obj.meta("suspended")).toBe("1");
    await reconcile(env as never);
    expect(obj.meta("suspended")).toBe("0");
    expect(rows<{ s: number | null }>("SELECT suspended_at AS s FROM users WHERE id = ?", id)[0]!.s).toBeNull();
  });

  it("calls only the memories that are not in line yet; the operator's sync reaches everyone", async () => {
    stem.addMember("org-1", ADA);
    stem.addMember("org-1", BOB);
    await reconcile(env as never);
    const calls = vi.spyOn(mem, "get");
    // Nothing changed: a scheduled run calls no memory object.
    await reconcile(env as never);
    expect(calls).not.toHaveBeenCalled();
    expect(rows("SELECT id FROM users WHERE memory_pending_at IS NOT NULL")).toHaveLength(0);
    // The manual sync goes over everyone.
    const sync = await call("/v1/admin/stem/sync", { method: "POST", headers: { authorization: "Bearer admin-token" } });
    expect(sync.status).toBe(200);
    const ids = rows<{ id: string }>("SELECT id FROM users").map((r) => `user:${r.id}`);
    expect(calls.mock.calls.map((c) => c[0]).sort(byText)).toEqual(ids.sort(byText));
    // A suspension marks the row until its memory answered.
    calls.mockClear();
    stem.removeMember("org-1", BOB.id);
    await reconcile(env as never, Date.now(), { suspendNow: true });
    const bob = rows<{ id: string }>("SELECT id FROM users WHERE stem_sub = ?", BOB.id)[0]!.id;
    expect(calls.mock.calls.map((c) => c[0])).toEqual([`user:${bob}`]);
    expect(rows("SELECT id FROM users WHERE memory_pending_at IS NOT NULL")).toHaveLength(0);
  });

  it("passes a memory the row's state at the moment of the call, so a restore during a run is not undone", async () => {
    // M3 of the review: Ada's and Bob's pauses fail, so both rows stay marked. In the next scheduled run, while
    // Bob's memory is called, Ada is back in stem and signs in (restore, as src/signin.ts does).
    stem.addMember("org-1", BOB);
    stem.addMember("org-1", ADA);
    await reconcile(env as never);
    const id = (sub: string) => rows<{ id: string }>("SELECT id FROM users WHERE stem_sub = ?", sub)[0]!.id;
    const [ada, bob] = [id(ADA.id), id(BOB.id)];
    type Obj = { provision: (u: string, s?: boolean) => Promise<unknown>; meta: (k: string) => string | null };
    const objA = mem.get(`user:${ada}`) as unknown as Obj;
    const objB = mem.get(`user:${bob}`) as unknown as Obj;
    const [realA, realB] = [objA.provision.bind(objA), objB.provision.bind(objB)];
    let failing = true;
    objA.provision = async (u, s = false) => (failing ? Promise.reject(new Error("reset")) : realA(u, s));
    objB.provision = async (u, s = false) => (failing ? Promise.reject(new Error("reset")) : realB(u, s));
    stem.removeMember("org-1", BOB.id);
    stem.removeMember("org-1", ADA.id);
    await reconcile(env as never, later(1));
    await reconcile(env as never, later(11));
    expect(rows("SELECT id FROM users WHERE memory_pending_at IS NOT NULL AND suspended_at IS NOT NULL")).toHaveLength(2);
    failing = false;
    let once = true;
    objB.provision = async (u, s = false) => {
      if (once) {
        once = false;
        stem.addMember("org-1", ADA);
        await restore(env as never, ada);
      }
      return realB(u, s);
    };
    await reconcile(env as never, later(21));
    await reconcile(env as never, later(31));
    expect(rows("SELECT suspended_at, memory_pending_at FROM users WHERE id = ?", ada)).toEqual([{ suspended_at: null, memory_pending_at: null }]);
    expect(objA.meta("suspended")).toBe("0");
    expect(objB.meta("suspended")).toBe("1");
  });

  it("does not undo a suspension that lands while a run resumes a memory", async () => {
    // The other side: Ada's resume failed, so her row is active and marked. In the next scheduled run, while
    // Bob's memory is called, the operator removes her at once (a sync with suspendNow).
    stem.addMember("org-1", BOB);
    stem.addMember("org-1", ADA);
    await reconcile(env as never);
    const id = (sub: string) => rows<{ id: string }>("SELECT id FROM users WHERE stem_sub = ?", sub)[0]!.id;
    const [ada, bob] = [id(ADA.id), id(BOB.id)];
    type Obj = { provision: (u: string, s?: boolean) => Promise<unknown>; meta: (k: string) => string | null };
    const objA = mem.get(`user:${ada}`) as unknown as Obj;
    const objB = mem.get(`user:${bob}`) as unknown as Obj;
    const [realA, realB] = [objA.provision.bind(objA), objB.provision.bind(objB)];
    stem.removeMember("org-1", ADA.id);
    await reconcile(env as never, Date.now(), { suspendNow: true });
    expect(objA.meta("suspended")).toBe("1");
    // Back in stem; the resume fails twice (the restore and the check at the end of that run): still marked.
    stem.addMember("org-1", ADA);
    let failures = 2;
    objA.provision = async (u, s = false) => (failures-- > 0 ? Promise.reject(new Error("reset")) : realA(u, s));
    expect(await reconcile(env as never)).toMatchObject({ restored: 1 });
    // Bob's memory is marked too, so it comes first in the next run, and the suspension lands during its call.
    d1.db.prepare("UPDATE users SET memory_pending_at = 1 WHERE id = ?").run(bob);
    let once = true;
    objB.provision = async (u, s = false) => {
      if (once) {
        once = false;
        stem.removeMember("org-1", ADA.id);
        await call("/v1/admin/stem/sync", { method: "POST", headers: { authorization: "Bearer admin-token" }, body: JSON.stringify({ suspendNow: true }) });
      }
      return realB(u, s);
    };
    await reconcile(env as never, later(10));
    await reconcile(env as never, later(20));
    expect(rows<{ s: number | null }>("SELECT suspended_at AS s FROM users WHERE id = ?", ada)[0]!.s).not.toBeNull();
    expect(objA.meta("suspended")).toBe("1");
  });

  it("deletes expired sessions", async () => {
    stem.addMember("org-1", ADA);
    await signIn(ADA.id);
    d1.db.prepare("UPDATE sessions SET expires_at = 1").run();
    expect(await reconcile(env as never)).toMatchObject({ sessionsDeleted: 1 });
  });

  it("stops background work of a suspended memory and resumes it after", async () => {
    stem.addMember("org-1", ADA);
    const { userId } = await provision(env as never, { sub: ADA.id, email: ADA.email, name: ADA.name, emailVerified: true });
    const obj = mem.get(`user:${userId}`);
    await obj.provision(userId, true);
    await obj.requestReflection();
    const jobs = () => (obj as unknown as { sql: SqlStorage }).sql.exec("SELECT kind FROM jobs").toArray();
    await obj.alarm();
    expect(jobs()).toEqual([{ kind: "reflect" }]);
    await obj.provision(userId, false);
    await expect(obj.provision("someone-else")).rejects.toThrow(/another person/);
  });
});

describe("OAuth token endpoint", () => {
  it("refuses a suspended person's refresh token without using it up", async () => {
    stem.addMember("org-1", ADA);
    const { session } = await signIn(ADA.id);
    const { tokens, reg } = await connectClaude(pair(session));

    stem.removeMember("org-1", ADA.id);
    await reconcile(env as never, Date.now(), { suspendNow: true });
    const refused = await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: reg.client_id }));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "access_denied" });
    expect((await call("/mcp", { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}` }, body: "{}" })).status).toBe(403);

    stem.addMember("org-1", ADA);
    await reconcile(env as never);
    expect((await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: reg.client_id }))).status).toBe(200);
  });
});

describe("operator helpers", () => {
  const admin = (path: string, init: RequestInit = {}) => call(path, { ...init, headers: { authorization: "Bearer admin-token", ...(init.headers ?? {}) } });

  it("preflight shows what the switch would do, and changes nothing", async () => {
    d1.db.exec(
      "INSERT INTO users (id, name, created_at, email, stem_sub) VALUES ('a', 'Ada', 0, 'ada@example.com', NULL), ('c', 'Cy', 0, 'cy@example.com', NULL), ('d', 'Dee', 0, 'dee@example.com', 'sub-dee'), ('e', 'Eve', 0, 'eve@example.com', NULL)",
    );
    stem.addMember("org-1", ADA);
    stem.addMember("org-1", { id: "sub-dee", email: "dee@example.com", name: "Dee", email_verified: true });
    stem.addMember("org-1", { id: "sub-eve", email: "eve@example.com", name: "Eve", email_verified: false });
    stem.addMember("org-1", BOB);
    const res = await admin("/v1/admin/stem/preflight");
    expect(res.status).toBe(200);
    const p = (await res.json()) as { people: { id: string; outcome: string }[]; newInstances: { email: string }[]; complete: boolean };
    expect(Object.fromEntries(p.people.map((x) => [x.id, x.outcome]))).toEqual({ a: "will-link", c: "not-a-member", d: "linked", e: "waits-for-verification" });
    expect(p.newInstances.map((x) => x.email)).toEqual(["bob@example.com"]);
    expect(p.complete).toBe(true);
    expect(rows("SELECT id FROM users WHERE stem_sub IS NOT NULL")).toEqual([{ id: "d" }]);
    expect((await call("/v1/admin/stem/preflight")).status).toBe(401);
  });

  it("sync runs reconcile and answers its counts; link by hand needs a member", async () => {
    d1.db.exec("INSERT INTO users (id, name, created_at, email) VALUES ('old', 'Ada', 0, 'ada@work.example')");
    stem.addMember("org-1", ADA);
    const put = (sub: string) => admin("/v1/admin/users/old/stem", { method: "PUT", body: JSON.stringify({ sub }) });
    expect((await put("sub-nobody")).status).toBe(400);
    expect(await (await put(ADA.id)).json()).toEqual({ id: "old", stemSub: ADA.id, previous: null, sessionsEnded: 0, connectionsEnded: 0, movedFrom: null });
    expect((await admin("/v1/admin/users/missing/stem", { method: "PUT", body: JSON.stringify({ sub: ADA.id }) })).status).toBe(404);
    const sync = await admin("/v1/admin/stem/sync", { method: "POST" });
    expect(await sync.json()).toMatchObject({ created: 0, linked: 0, suspended: 0, restored: 0 });
    // The address follows stem now.
    expect(rows("SELECT email FROM users")).toEqual([{ email: "ada@example.com" }]);
  });

  it("re-linking by hand ends the old account's sessions and OAuth connections on that memory", async () => {
    stem.addMember("org-1", ADA);
    stem.addMember("org-1", BOB);
    d1.db.exec("INSERT INTO users (id, name, created_at, email) VALUES ('x', 'Bob legacy', 0, 'bob@old.example')");
    const put = (sub: string) => admin("/v1/admin/users/x/stem", { method: "PUT", body: JSON.stringify({ sub }) });
    // The operator links x to the wrong account; that account signs in and connects an app.
    expect((await put(ADA.id)).status).toBe(200);
    const { session } = await signIn(ADA.id);
    expect(await (await call("/ui/api/me", asNow(pair(session)))).json()).toMatchObject({ userId: "x" });
    const { tokens, reg } = await connectClaude(pair(session));
    // An agent key the operator made stays: it was never in the wrong account's hands.
    const made = (await (await admin("/v1/admin/clients", { method: "POST", body: JSON.stringify({ userId: "x", agent: "cli", provider: "local" }) })).json()) as { apiKey: string };

    // The correction.
    const fixed = await put(BOB.id);
    expect(await fixed.json()).toMatchObject({ id: "x", stemSub: BOB.id, previous: ADA.id, sessionsEnded: 1, connectionsEnded: 1 });
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(401);
    ageSession(11 * 60_000);
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(401);
    expect((await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: reg.client_id }))).status).toBe(400);
    expect((await call("/mcp", { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}` }, body: "{}" })).status).toBe(401);
    expect((await call("/v1/memory/me", { headers: { authorization: `Bearer ${made.apiKey}` } })).status).toBe(200);
  });

  it("never lets a session open a memory linked to another stem account", async () => {
    stem.addMember("org-1", ADA);
    const { session } = await signIn(ADA.id);
    // However a row got there: a session of sub-ada on a person linked to someone else is refused.
    d1.db.exec("UPDATE users SET stem_sub = 'sub-someone-else'");
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(401);
  });

  it("undoes a first link by hand made by mistake the way docs/stem.md says, and why {\"sub\": null} is no undo", async () => {
    // A person from before stem, and Bob, a member with his own address. The operator links her to Bob by mistake.
    d1.db.exec("INSERT INTO users (id, name, created_at, email) VALUES ('x', 'Xenia', 0, 'x@old.example')");
    stem.addMember("org-1", BOB);
    const put = (id: string, body: object) => admin(`/v1/admin/users/${id}/stem`, { method: "PUT", body: JSON.stringify(body) });
    expect(await (await put("x", { sub: BOB.id })).json()).toMatchObject({ id: "x", previous: null });
    // The address of a linked person follows the stem account: after one run the row holds Bob's address. A
    // {"sub": null} that kept it would let the next run link Bob to this memory again by his verified address.
    await reconcile(env as never);
    expect(rows("SELECT email, stem_sub FROM users WHERE id = 'x'")).toEqual([{ email: BOB.email, stem_sub: BOB.id }]);
    expect((await put("x", { sub: null })).status).toBe(400);
    const { session } = await signIn(BOB.id);
    expect(await (await call("/ui/api/me", asNow(pair(session)))).json()).toMatchObject({ userId: "x" });

    // The way back: Bob gets a person of his own, his account moves there, Xenia's address is set again.
    const bob = ((await (await admin("/v1/admin/users", { method: "POST", body: JSON.stringify({ name: "Bob" }) })).json()) as { id: string }).id;
    expect(await (await put(bob, { sub: BOB.id, move: true })).json()).toMatchObject({ id: bob, movedFrom: { id: "x", sessionsEnded: 1 } });
    expect((await call("/ui/api/me", asNow(pair(session)))).status).toBe(401);
    const patched = await admin("/v1/admin/users/x", { method: "PATCH", body: JSON.stringify({ email: "x@old.example" }) });
    expect(patched.status).toBe(200);
    // The next run leaves her alone (no account, so nothing to suspend), and Bob's memory is his own.
    await reconcile(env as never);
    await reconcile(env as never, later(20));
    expect(rows("SELECT id, email, stem_sub, suspended_at FROM users ORDER BY id = 'x'")).toEqual([
      { id: bob, email: BOB.email, stem_sub: BOB.id, suspended_at: null },
      { id: "x", email: "x@old.example", stem_sub: null, suspended_at: null },
    ]);
    // Once she is a member with that address confirmed, the run links her to her memory.
    stem.addMember("org-1", { id: "sub-xenia", email: "x@old.example", name: "Xenia", email_verified: true });
    await reconcile(env as never);
    expect(rows("SELECT stem_sub FROM users WHERE id = 'x'")).toEqual([{ stem_sub: "sub-xenia" }]);
  });

  it("gives a person with a re-made stem account a new memory, and lets the operator move that account back to the old one", async () => {
    stem.addMember("org-1", ADA);
    await reconcile(env as never);
    const x = rows<{ id: string }>("SELECT id FROM users WHERE stem_sub = ?", ADA.id)[0]!.id;
    // Ada's stem account is deleted and she is added again by address: a new account, unverified for now.
    stem.removeMember("org-1", ADA.id);
    stem.users.delete(ADA.id);
    const ADA2 = { id: "sub-ada-2", email: "ada@example.com", name: "Ada", email_verified: false };
    stem.addMember("org-1", ADA2);
    expect(await reconcile(env as never)).toMatchObject({ taken: 1, created: 0 });

    // Preflight names the case.
    const p = (await (await admin("/v1/admin/stem/preflight")).json()) as { newInstances: { sub: string; outcome: string; addressOf?: string }[] };
    expect(p.newInstances).toEqual([expect.objectContaining({ sub: ADA2.id, outcome: "address-taken", addressOf: x })]);

    // The page tells both ways out.
    const first = await signIn(ADA2.id);
    expect(first.res.status).toBe(403);
    const html = await first.res.text();
    expect(html).toContain("a new, empty memory");
    expect(html).toContain("earlier stem account");

    // She confirms the address in stem: an address never hands over an existing memory, so she gets a new one.
    stem.users.set(ADA2.id, { ...ADA2, email_verified: true });
    const second = await signIn(ADA2.id);
    const fresh = ((await (await call("/ui/api/me", asNow(pair(second.session)))).json()) as { userId: string }).userId;
    expect(fresh).not.toBe(x);
    const { tokens, reg } = await connectClaude(pair(second.session));

    // The operator moves her stem account back to her memory. Without the flag that is refused, with a hint.
    const put = (body: object) => admin(`/v1/admin/users/${x}/stem`, { method: "PUT", body: JSON.stringify(body) });
    const refused = await put({ sub: ADA2.id });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain('"move": true');
    expect(await (await put({ sub: ADA2.id, move: true })).json()).toMatchObject({
      id: x,
      stemSub: ADA2.id,
      previous: ADA.id,
      movedFrom: { id: fresh, sessionsEnded: 1, connectionsEnded: 1 },
    });
    // The new row keeps its memory, without a stem account or the address; its way in is gone.
    expect(rows("SELECT stem_sub, email FROM users WHERE id = ?", fresh)).toEqual([{ stem_sub: null, email: null }]);
    expect((await call("/ui/api/me", asNow(pair(second.session)))).status).toBe(401);
    expect((await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: reg.client_id }))).status).toBe(400);
    // Her next sign-in opens her old memory, with her address, and no run suspends it.
    const back = await signIn(ADA2.id);
    expect(await (await call("/ui/api/me", asNow(pair(back.session)))).json()).toMatchObject({ userId: x, email: "ada@example.com" });
    await reconcile(env as never);
    await reconcile(env as never, Date.now() + 20 * 60_000);
    expect(rows("SELECT suspended_at FROM users WHERE id = ?", x)).toEqual([{ suspended_at: null }]);
  });
});
