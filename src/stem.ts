// SPDX-License-Identifier: MIT
//
// Talking to stem, the studio's sign-in service. Two transports, the same calls:
//
//   binding  env.STEM, a service binding to stem's AppGateway entrypoint on the same Cloudflare account.
//            HTTP through its fetch() for discovery and the token endpoint, typed RPC for the directory.
//   https    STEM_ISSUER over the network (the Node build, or a Worker without the binding). Directory
//            calls carry a client-credentials token (scope directory, 5 minutes), cached until shortly
//            before it runs out.
//
// rhizome never verifies a stem signature. Tokens only ever come from stem's token endpoint, over the
// binding or TLS, so their origin is known (OpenID Connect Core 3.1.3.7 allows this for the code flow with
// a confidential client). Their claims are checked strictly in decodeIdToken. This keeps rhizome out of
// stem's choice of signing algorithm and needs no JOSE library.

import type { Env } from "./env";

export type StemUser = { id: string; email: string; name: string | null; email_verified: boolean };
export type StemOrg = { id: string; name: string; slug?: string; app: string | null; stem_wide?: boolean };
export type StemMember = { user_id: string; role: string; user: { id: string; email: string; name: string | null } | null };
export type StemPage = { data: StemMember[]; total: number; limit?: number; offset?: number };

/** The part of stem's AppGateway entrypoint rhizome uses (stem: src/gateway.ts). */
export interface StemBinding {
  fetch(request: Request): Promise<Response>;
  listOrgs(): Promise<StemOrg[]>;
  listMembers(orgId: string, page?: { limit?: number; offset?: number }): Promise<StemPage>;
  getUser(userId: string): Promise<StemUser | null>;
  /** The app's feature flags as an operator set them in stem (src/flags.ts). */
  flags(): Promise<Record<string, boolean>>;
}

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  end_session_endpoint?: string;
}

export interface TokenResponse {
  id_token?: string;
  refresh_token?: string;
  access_token?: string;
  expires_in?: number;
}

/** stem could not be reached, or answered with an error that says nothing about the person. */
export class StemUnavailable extends Error {}

/** The token endpoint refused the grant (invalid_grant): the code or refresh token is no longer good. */
export class StemGrantError extends Error {}

/** One stem, as configured. Tests fake the binding behind it. */
export interface Stem {
  issuer: string;
  app: string;
  clientId: string;
  discovery(): Promise<Discovery>;
  /** A token endpoint call with client_secret_basic. `clientIp` is the person's address, for stem's limits. */
  token(params: Record<string, string>, clientIp?: string): Promise<TokenResponse>;
  listOrgs(): Promise<StemOrg[]>;
  listMembers(orgId: string, page: { limit: number; offset: number }): Promise<StemPage>;
  /** The person, when they are in one of this app's organizations; null when not. */
  getUser(sub: string): Promise<StemUser | null>;
}

export const DEFAULT_STEM_APP = "rhizome";
const APP_ID = /^[a-z][a-z0-9-]{1,39}$/;
const DISCOVERY_TTL = 3600_000;

export function stemApp(env: Env): string {
  return (env.STEM_APP ?? "").trim() || DEFAULT_STEM_APP;
}

/** STEM_ISSUER as an origin without a trailing slash, or null when it is not a bare origin. */
export function stemIssuer(env: Env): string | null {
  const raw = (env.STEM_ISSUER ?? "").trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

const loopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

/** Null when stem is fully configured, otherwise what is missing. */
export function stemProblem(env: Env): string | null {
  if (!(env.STEM_ISSUER ?? "").trim()) return "STEM_ISSUER is not set";
  const issuer = stemIssuer(env);
  if (!issuer) return "STEM_ISSUER must be stem's origin, e.g. https://stem.example.com";
  const u = new URL(issuer);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback(u.hostname))) return "STEM_ISSUER must use https (plain http only on localhost)";
  if (!env.STEM_CLIENT_ID || !env.STEM_CLIENT_SECRET) return "STEM_CLIENT_ID and STEM_CLIENT_SECRET are not set";
  if (!APP_ID.test(stemApp(env))) return "STEM_APP must be an app id: lowercase letters, digits and dashes";
  return null;
}

const discoveries = new Map<string, { at: number; value: Discovery }>();
const directoryTokens = new Map<string, { token: string; until: number }>();

/** Forgets cached discovery documents and directory tokens (tests, and after a failed call). */
export function resetStemCaches(): void {
  discoveries.clear();
  directoryTokens.clear();
}

function basic(id: string, secret: string): string {
  // RFC 6749 2.3.1: form-encode both parts before base64.
  const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");
  return `Basic ${btoa(`${enc(id)}:${enc(secret)}`)}`;
}

/** The configured stem, or null when stemProblem() names something missing. */
export function stemClient(env: Env): Stem | null {
  if (stemProblem(env)) return null;
  const issuer = stemIssuer(env)!;
  const app = stemApp(env);
  const clientId = env.STEM_CLIENT_ID!;
  const secret = env.STEM_CLIENT_SECRET!;
  const binding = env.STEM;

  const send = async (req: Request): Promise<Response> => {
    try {
      return binding ? await binding.fetch(req) : await fetch(req);
    } catch (e) {
      throw new StemUnavailable(`stem is not reachable: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const discovery = async (): Promise<Discovery> => {
    const hit = discoveries.get(issuer);
    if (hit && Date.now() - hit.at < DISCOVERY_TTL) return hit.value;
    const res = await send(new Request(`${issuer}/.well-known/openid-configuration`, { headers: { accept: "application/json" } }));
    if (!res.ok) throw new StemUnavailable(`stem discovery answered ${res.status}`);
    const doc = (await res.json().catch(() => null)) as Discovery | null;
    if (!doc || typeof doc.authorization_endpoint !== "string" || typeof doc.token_endpoint !== "string") throw new StemUnavailable("stem discovery is incomplete");
    // OpenID Connect Discovery 4.3: the document must name the issuer it was fetched from.
    if (doc.issuer !== issuer) throw new StemUnavailable(`stem names itself ${doc.issuer}, not ${issuer}: check STEM_ISSUER`);
    // Every address rhizome sends a request or a person to is on the issuer's origin, and is built from that
    // origin: the host never comes out of the document (a stem taken over, or a proxy in front of it).
    const own = new URL(issuer).origin;
    const onIssuer = (name: keyof Discovery, value: unknown): string => {
      let u: URL | null = null;
      try {
        u = typeof value === "string" ? new URL(value) : null;
      } catch {
        u = null;
      }
      if (!u || u.origin !== own) throw new StemUnavailable(`stem's ${name} is not on ${own}: check STEM_ISSUER`);
      return `${own}${u.pathname}${u.search}`;
    };
    const value: Discovery = {
      issuer: doc.issuer,
      authorization_endpoint: onIssuer("authorization_endpoint", doc.authorization_endpoint),
      token_endpoint: onIssuer("token_endpoint", doc.token_endpoint),
      ...(doc.end_session_endpoint == null ? {} : { end_session_endpoint: onIssuer("end_session_endpoint", doc.end_session_endpoint) }),
    };
    discoveries.set(issuer, { at: Date.now(), value });
    return value;
  };

  const token = async (params: Record<string, string>, clientIp?: string): Promise<TokenResponse> => {
    const { token_endpoint } = await discovery();
    const headers: Record<string, string> = { authorization: basic(clientId, secret), "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    // Through the gateway, stem keeps its limits per person by this header.
    if (binding && clientIp) headers["x-stem-client-ip"] = clientIp;
    // discovery() already pinned this address to the issuer's origin. The check is repeated where the request
    // is sent, against the allowed origin, so that the request can only ever go to the issuer.
    const allowed = [new URL(issuer).origin];
    const target = new URL(token_endpoint);
    if (!allowed.includes(target.origin)) throw new StemUnavailable(`stem's token_endpoint is not on ${allowed[0]}: check STEM_ISSUER`);
    const res = await send(new Request(`${target.origin}${target.pathname}${target.search}`, { method: "POST", headers, body: new URLSearchParams(params).toString() }));
    const body = (await res.json().catch(() => ({}))) as TokenResponse & { error?: string; error_description?: string };
    if (res.ok) return body;
    if (body.error === "invalid_grant") throw new StemGrantError(body.error_description || "invalid_grant");
    throw new StemUnavailable(`stem's token endpoint answered ${res.status} ${body.error ?? ""}`.trim());
  };

  /** A directory token from client credentials, cached. Only the HTTPS transport needs it. */
  const directoryToken = async (): Promise<string> => {
    const key = `${issuer}\n${clientId}`;
    const hit = directoryTokens.get(key);
    if (hit && hit.until > Date.now()) return hit.token;
    const t = await token({ grant_type: "client_credentials", scope: "directory", resource: `${issuer}/api/v1` });
    if (!t.access_token) throw new StemUnavailable("stem gave no directory token");
    const life = Math.max(30, Math.min(Number(t.expires_in) || 300, 3600)) * 1000;
    directoryTokens.set(key, { token: t.access_token, until: Date.now() + life - 30_000 });
    return t.access_token;
  };

  /** GET on the directory API over HTTPS. Null for 404. One retry with a fresh token after a 401. */
  const directory = async <T>(path: string, retry = true): Promise<T | null> => {
    const res = await send(new Request(`${issuer}/api/v1${path}`, { headers: { authorization: `Bearer ${await directoryToken()}`, accept: "application/json" } }));
    if (res.status === 401 && retry) {
      directoryTokens.delete(`${issuer}\n${clientId}`);
      return directory<T>(path, false);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new StemUnavailable(`stem's directory answered ${res.status} for ${path.replace(/\/[^/?]{8,}/g, "/:id")}`);
    return (await res.json()) as T;
  };

  /** RPC through the binding, with every failure reported as stem being unavailable. */
  const rpc = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (e) {
      throw new StemUnavailable(`stem's directory failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return {
    issuer,
    app,
    clientId,
    discovery,
    token,
    listOrgs: async () => {
      if (binding) return rpc(() => binding.listOrgs());
      // A 404 here is a proxy or a wrong address, never an answer that there are no organizations.
      const res = await directory<{ data: StemOrg[] }>("/orgs");
      if (!res) throw new StemUnavailable("stem's directory answered 404 for /orgs");
      return res.data ?? [];
    },
    listMembers: async (orgId, page) => {
      if (binding) return rpc(() => binding.listMembers(orgId, page));
      const res = await directory<StemPage>(`/orgs/${encodeURIComponent(orgId)}/members?limit=${page.limit}&offset=${page.offset}`);
      if (!res) throw new StemUnavailable("an organization disappeared while it was read");
      return res;
    },
    getUser: async (sub) => (binding ? rpc(() => binding.getUser(sub)) : directory<StemUser>(`/users/${encodeURIComponent(sub)}`)),
  };
}

// ------------------------------------------------------------------ id token

export interface IdClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  nonce?: string;
  sid?: string;
  auth_time?: number;
  auth_method?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

function b64urlDecode(input: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) throw new Error("not base64url");
  const pad = input.length % 4 === 0 ? "" : "=".repeat(4 - (input.length % 4));
  const bin = atob(input.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
}

/**
 * The claims of an ID token that came straight from stem's token endpoint. The signature is not checked
 * (see the top of this file); iss, aud, azp, exp, sub and, when expected, nonce are. Throws when one fails.
 */
export function decodeIdToken(token: string, expect: { issuer: string; clientId: string; nonce?: string }, now = Date.now()): IdClaims {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("id token is not a JWT");
  let claims: IdClaims;
  try {
    claims = JSON.parse(b64urlDecode(parts[1]!)) as IdClaims;
  } catch {
    throw new Error("id token payload is not JSON");
  }
  if (!claims || typeof claims !== "object") throw new Error("id token payload is not an object");
  if (claims.iss !== expect.issuer) throw new Error("id token has another issuer");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(expect.clientId)) throw new Error("id token is for another client");
  const azp = (claims as { azp?: unknown }).azp;
  if ((aud.length > 1 || azp !== undefined) && azp !== expect.clientId) throw new Error("id token was issued to another party");
  if (typeof claims.exp !== "number" || claims.exp * 1000 < now - 60_000) throw new Error("id token has expired");
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255) throw new Error("id token has no subject");
  if (expect.nonce !== undefined && claims.nonce !== expect.nonce) throw new Error("id token nonce does not match");
  return claims;
}
