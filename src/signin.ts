// SPDX-License-Identifier: LicenseRef-Proprietary
//
// Sign-in with stem (OpenID Connect, authorization code with PKCE, confidential client):
//
//   GET  /auth/login?next=/path   state, nonce and PKCE verifier go into a short-lived encrypted HttpOnly
//                                 cookie, then the browser goes to stem.
//   GET  /auth/callback           checks state, exchanges the code, checks the ID token, asks stem whether
//                                 the person has access, links or creates them (src/people.ts) and starts
//                                 a session (src/identity.ts).
//   POST /auth/logout             same-origin only: ends the session here, then at stem.

import { Hono } from "hono";
import type { Env } from "./env";
import { clearCookie, createSession, cookie, endSession, randomToken, seal, sessionCookieName, setCookie, signInProblem, stateCookieName, unseal, b64url } from "./identity";
import { esc, page } from "./oauth";
import { provision, restore } from "./people";
import { decodeIdToken, stemClient, StemGrantError, StemUnavailable } from "./stem";

type SignIn = { Bindings: Env };
export const signin = new Hono<SignIn>();

const STATE_TTL = 10 * 60_000;
export const SCOPES = "openid profile email offline_access";

/** Only same-site paths, so the sign-in can't be used as an open redirect. */
export function safeNext(raw: unknown): string {
  return typeof raw === "string" && /^\/(?![/\\])[^\s\\]*$/.test(raw) && raw.length <= 2000 ? raw : "/";
}

const origin = (url: string) => new URL(url).origin;
const redirect = (location: string, cookies: string[] = [], status = 302) => {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status, headers });
};

/** Same-origin requests only: Sec-Fetch-Site when the browser sends it, and Origin when present. */
function sameOrigin(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const from = req.headers.get("origin");
  return !from || from === origin(req.url);
}

async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

const unreachable = (detail?: string) =>
  page(
    "stem is not reachable",
    `<p>rhizome signs people in with stem, and stem can't be reached right now. Nothing is lost: try again in a few minutes.</p>${detail ? `<p class="muted small">${esc(detail)}</p>` : ""}`,
    503,
  );

const notSetUp = (problem: string) => page("Sign-in is not set up", `<p>rhizome signs people in with stem, and that isn't configured yet: ${esc(problem)}.</p>`, 503);

/** The person who runs this rhizome, with their address when the imprint has one. */
function runner(env: Env): string {
  return env.OPERATOR_EMAIL ? `the person who runs this rhizome (<a href="mailto:${esc(env.OPERATOR_EMAIL)}">${esc(env.OPERATOR_EMAIL)}</a>)` : "the person who runs this rhizome";
}

function whoGrants(env: Env): string {
  return `Ask ${runner(env)} to add it to rhizome's organization in stem`;
}

signin.use("/auth/*", async (c, next) => {
  const problem = signInProblem(c.env);
  if (problem) return notSetUp(problem);
  if (c.env.RATE_LIMITER) {
    const { success } = await c.env.RATE_LIMITER.limit({ key: `signin:${c.req.header("cf-connecting-ip") ?? "?"}` });
    if (!success) return page("Slow down", "<p>Too many sign-in attempts. Wait a minute and try again.</p>", 429);
  }
  await next();
});

signin.get("/auth/login", async (c) => {
  const stem = stemClient(c.env)!;
  const next = safeNext(c.req.query("next"));
  let endpoint: string;
  try {
    endpoint = (await stem.discovery()).authorization_endpoint;
  } catch (e) {
    return unreachable(e instanceof StemUnavailable ? e.message : undefined);
  }
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const sealed = await seal(c.env.SESSION_SECRET!, "sign-in state", JSON.stringify({ state, nonce, verifier, next, until: Date.now() + STATE_TTL }));
  const url = new URL(endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: stem.clientId,
    redirect_uri: `${origin(c.req.url)}/auth/callback`,
    scope: SCOPES,
    state,
    nonce,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
  }).toString();
  return redirect(url.toString(), [setCookie(c.req.url, stateCookieName(c.req.url), sealed, STATE_TTL)]);
});

signin.get("/auth/callback", async (c) => {
  const env = c.env;
  const url = c.req.url;
  const stem = stemClient(env)!;
  const clearState = clearCookie(url, stateCookieName(url));
  // "Sign in again" goes back to where this sign-in was going (a dreamer's consent page, say), once that is known.
  let login = "/auth/login";
  const again = (title: string, text: string, status = 400) => {
    const res = page(title, `<p>${text}</p><div class="actions"><a class="btn" href="${esc(login)}">Sign in again</a></div>`, status);
    res.headers.append("set-cookie", clearState);
    return res;
  };

  const raw = cookie(c.req.raw, stateCookieName(url));
  const opened = raw ? await unseal(env.SESSION_SECRET!, "sign-in state", raw) : null;
  let saved: { state: string; nonce: string; verifier: string; next: string; until: number } | null = null;
  try {
    saved = opened ? JSON.parse(opened) : null;
  } catch {
    saved = null;
  }
  const state = c.req.query("state");
  if (!saved || !state || saved.state !== state || saved.until < Date.now()) {
    return again("Sign-in expired", "This sign-in started in another tab or too long ago. Nothing happened; start it again.");
  }
  const next = safeNext(saved.next);
  if (next !== "/") login = `/auth/login?next=${encodeURIComponent(next)}`;
  const error = c.req.query("error");
  if (error) {
    if (error === "access_denied") return again("Sign-in cancelled", "You cancelled the sign-in at stem.", 403);
    return again("Sign-in failed", `stem answered: ${esc(error)}${c.req.query("error_description") ? `, ${esc(c.req.query("error_description")!)}` : ""}.`);
  }
  // RFC 9207: when stem names itself, it must be the stem we sent the person to.
  const iss = c.req.query("iss");
  if (iss && iss !== stem.issuer) return again("Sign-in failed", "The answer came from another sign-in service.");
  const code = c.req.query("code");
  if (!code) return again("Sign-in failed", "stem sent no sign-in code.");

  const ip = c.req.header("cf-connecting-ip") ?? undefined;
  let tokens;
  try {
    tokens = await stem.token({ grant_type: "authorization_code", code, redirect_uri: `${origin(url)}/auth/callback`, code_verifier: saved.verifier }, ip);
  } catch (e) {
    if (e instanceof StemGrantError) return again("Sign-in expired", "The sign-in code was already used or ran out.");
    return unreachable(e instanceof StemUnavailable ? e.message : undefined);
  }
  if (!tokens.id_token) return again("Sign-in failed", "stem sent no ID token.");
  let claims;
  try {
    claims = decodeIdToken(tokens.id_token, { issuer: stem.issuer, clientId: stem.clientId, nonce: saved.nonce });
  } catch (e) {
    return again("Sign-in failed", esc(e instanceof Error ? e.message : "the ID token was not valid"));
  }

  let user;
  try {
    user = await stem.getUser(claims.sub);
  } catch (e) {
    return unreachable(e instanceof StemUnavailable ? e.message : undefined);
  }
  if (!user) {
    const who = claims.email ? ` (<b>${esc(claims.email)}</b>)` : "";
    // Signing out of stem first lets the person pick another stem account.
    let other = "";
    const end = (await stem.discovery().catch(() => null))?.end_session_endpoint;
    if (end) {
      const u = new URL(end);
      u.search = new URLSearchParams({ id_token_hint: tokens.id_token, client_id: stem.clientId, post_logout_redirect_uri: `${origin(url)}/` }).toString();
      other = `<a class="btn ghost" href="${esc(u.toString())}">Use another stem account</a>`;
    }
    const known = await env.CONTROL_DB.prepare("SELECT 1 AS ok FROM users WHERE stem_sub = ?").bind(claims.sub).first();
    const res = known
      ? page(
          "Access removed",
          `<p>Your access to rhizome was removed in stem. Your memory is kept, and your agents' keys work again once you have access again. ${whoGrants(env)}.</p>
<div class="actions">${other}</div>`,
          403,
        )
      : page(
          "No access to rhizome yet",
          `<p>You signed in to stem${who}, but this stem account has no access to rhizome yet. ${whoGrants(env)}. Then sign in again.</p>
<div class="actions"><a class="btn" href="${esc(login)}">Sign in again</a>${other}</div>`,
          403,
        );
    res.headers.append("set-cookie", clearState);
    return res;
  }

  const person = await provision(env, { sub: user.id, email: user.email, name: user.name, emailVerified: user.email_verified });
  if (person.outcome === "taken") {
    const res = page(
      "This address belongs to another stem account here",
      `<p>In this rhizome, <b>${esc(user.email)}</b> belongs to a memory that is linked to a different stem account than the one you signed in with, so rhizome can't give it to you on its own.</p>
<p>If that memory is yours from an earlier stem account, ask ${runner(env)} to link it to this one. If you confirm the address in stem instead (sign in there once with an email code, then here again), you get a new, empty memory here, and the other one stays where it is.</p>`,
      403,
    );
    res.headers.append("set-cookie", clearState);
    return res;
  }
  if (person.outcome === "unverified") {
    const res = page(
      "Confirm your address in stem",
      `<p>A memory already belongs to <b>${esc(user.email)}</b> here, but stem hasn't confirmed that address for your account yet, so rhizome can't tell it's yours. Sign in to stem once with an email code, then sign in here again.</p>`,
      403,
    );
    res.headers.append("set-cookie", clearState);
    return res;
  }
  // stem says the person has access: a suspension from an earlier reconcile is over.
  await restore(env, person.userId);

  // A session from before this sign-in in the same browser ends here.
  await endSession(env, cookie(c.req.raw, sessionCookieName(url)));
  const value = await createSession(env, {
    userId: person.userId,
    sub: claims.sub,
    sid: claims.sid ?? null,
    authMethod: typeof claims.auth_method === "string" ? claims.auth_method : "unknown",
    signedInAt: typeof claims.auth_time === "number" ? claims.auth_time * 1000 : null,
    refreshToken: tokens.refresh_token ?? null,
    idToken: tokens.id_token,
  });
  return redirect(safeNext(saved.next), [clearState, setCookie(url, sessionCookieName(url), value, 30 * 86_400_000)], 303);
});

signin.post("/auth/logout", async (c) => {
  if (!sameOrigin(c.req.raw)) return page("Request refused", "<p>This did not come from the rhizome page.</p>", 403);
  const url = c.req.url;
  const { idToken } = await endSession(c.env, cookie(c.req.raw, sessionCookieName(url)));
  let location = "/";
  try {
    const stem = stemClient(c.env)!;
    const end = (await stem.discovery()).end_session_endpoint;
    if (end && idToken) {
      const u = new URL(end);
      u.search = new URLSearchParams({ id_token_hint: idToken, client_id: stem.clientId, post_logout_redirect_uri: `${origin(url)}/` }).toString();
      location = u.toString();
    }
  } catch {
    // stem is down: the session here is over anyway.
  }
  const cleared = clearCookie(url, sessionCookieName(url));
  // The explorer signs out with fetch (its policy allows no forms) and navigates itself.
  if (c.req.header("x-rhizome") === "1") {
    return new Response(JSON.stringify({ location }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": cleared } });
  }
  return redirect(location, [cleared], 303);
});
