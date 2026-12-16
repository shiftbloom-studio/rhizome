// SPDX-License-Identifier: LicenseRef-Proprietary
// A fake stem for tests: discovery, the token endpoint (authorization code with PKCE, rotating refresh
// tokens, client credentials), end-session, and the directory as the AppGateway binding offers it.
import { createHash } from "node:crypto";
import { MemoryObject } from "../../src/memory-object";
import type { StemBinding, StemMember, StemOrg, StemUser } from "../../src/stem";
import { fakeEnv, fakeState } from "./fake-do";

export const ISSUER = "https://stem.example.com";
export const CLIENT_ID = "rhizome-client";
export const CLIENT_SECRET = "rhizome-secret";
export const SESSION_SECRET = "s".repeat(32);

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/={1,2}$/, "");

export function idToken(claims: Record<string, unknown>): string {
  return `${b64url(JSON.stringify({ alg: "EdDSA", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}.${b64url("not-checked")}`;
}

export interface FakeStem extends StemBinding {
  users: Map<string, StemUser>;
  orgs: StemOrg[];
  members: Map<string, string[]>;
  /** Every token endpoint call by grant type, and every getUser call. */
  calls: { token: string[]; getUser: string[]; listMembers: number };
  /** Make stem unreachable (every call throws), or fail one directory call. */
  down: boolean;
  failMembersOf: string | null;
  /** Delay of the refresh grant in ms, for races. */
  refreshDelay: number;
  /** Entries that replace the discovery document's own (another host as an endpoint, say). */
  discoveryOverride: Record<string, string>;
  /** The host of every request stem was sent. */
  hosts: string[];
  /** Stem's live refresh tokens (rotating). */
  refresh: Map<string, string>;
  /** What /oauth2/authorize would do for a signed-in stem user: returns the code. */
  authorize(sub: string, authorizeUrl: string, extra?: Record<string, unknown>): string;
  addMember(orgId: string, user: StemUser): void;
  removeMember(orgId: string, sub: string): void;
}

export function fakeStem(): FakeStem {
  const codes = new Map<string, { sub: string; nonce: string; challenge: string; redirect: string; extra: Record<string, unknown> }>();
  const refresh = new Map<string, string>();
  let n = 0;
  const issue = (sub: string, nonce?: string, extra: Record<string, unknown> = {}) => {
    const rt = `rt-${++n}`;
    refresh.set(rt, sub);
    return Response.json({
      access_token: `at-${n}`,
      refresh_token: rt,
      token_type: "Bearer",
      expires_in: 600,
      id_token: idToken({ iss: ISSUER, aud: CLIENT_ID, sub, exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000), sid: `sid-${sub}`, auth_method: "email_code", auth_time: 1_700_000_000, ...(nonce ? { nonce } : {}), ...extra }),
    });
  };
  const stem: FakeStem = {
    users: new Map(),
    orgs: [],
    members: new Map(),
    calls: { token: [], getUser: [], listMembers: 0 },
    down: false,
    failMembersOf: null,
    refreshDelay: 0,
    discoveryOverride: {},
    hosts: [],
    refresh,
    authorize(sub, authorizeUrl, extra = {}) {
      const q = new URL(authorizeUrl).searchParams;
      const code = `code-${++n}`;
      codes.set(code, { sub, nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, redirect: q.get("redirect_uri")!, extra });
      return code;
    },
    addMember(orgId, user) {
      stem.users.set(user.id, user);
      stem.members.set(orgId, [...(stem.members.get(orgId) ?? []).filter((s) => s !== user.id), user.id]);
    },
    removeMember(orgId, sub) {
      stem.members.set(orgId, (stem.members.get(orgId) ?? []).filter((s) => s !== sub));
    },
    async fetch(req: Request) {
      if (stem.down) throw new Error("connection refused");
      const url = new URL(req.url);
      stem.hosts.push(url.host);
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/api/auth/oauth2/authorize`,
          token_endpoint: `${ISSUER}/api/auth/oauth2/token`,
          end_session_endpoint: `${ISSUER}/api/auth/oauth2/end-session`,
          ...stem.discoveryOverride,
        });
      }
      if (url.pathname === "/api/auth/oauth2/token" && req.method === "POST") {
        const expected = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;
        if (req.headers.get("authorization") !== expected) return Response.json({ error: "invalid_client" }, { status: 401 });
        const form = new URLSearchParams(await req.text());
        const grant = form.get("grant_type")!;
        stem.calls.token.push(grant);
        if (grant === "authorization_code") {
          const c = codes.get(form.get("code") ?? "");
          codes.delete(form.get("code") ?? "");
          if (!c || c.redirect !== form.get("redirect_uri")) return Response.json({ error: "invalid_grant" }, { status: 400 });
          if (b64url(createHash("sha256").update(form.get("code_verifier") ?? "").digest()) !== c.challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
          return issue(c.sub, c.nonce, c.extra);
        }
        if (grant === "refresh_token") {
          if (stem.refreshDelay) await new Promise((r) => setTimeout(r, stem.refreshDelay));
          const sub = refresh.get(form.get("refresh_token") ?? "");
          refresh.delete(form.get("refresh_token") ?? "");
          if (!sub) return Response.json({ error: "invalid_grant", error_description: "refresh token is invalid" }, { status: 400 });
          return issue(sub);
        }
        return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
    async listOrgs() {
      if (stem.down) throw new Error("connection refused");
      return stem.orgs;
    },
    async listMembers(orgId, page = {}) {
      stem.calls.listMembers++;
      if (stem.down || stem.failMembersOf === orgId) throw new Error("server_error");
      const all = (stem.members.get(orgId) ?? []).map((id): StemMember => {
        const u = stem.users.get(id)!;
        return { user_id: id, role: "member", user: { id, email: u.email, name: u.name } };
      });
      const offset = page.offset ?? 0;
      const limit = page.limit ?? 100;
      return { data: all.slice(offset, offset + limit), total: all.length, limit, offset };
    },
    async getUser(sub) {
      stem.calls.getUser.push(sub);
      if (stem.down) throw new Error("connection refused");
      const ours = new Set(stem.orgs.filter((o) => o.app === "rhizome").map((o) => o.id));
      const member = [...stem.members.entries()].some(([org, subs]) => ours.has(org) && subs.includes(sub));
      return member ? (stem.users.get(sub) ?? null) : null;
    },
    async flags() {
      if (stem.down) throw new Error("connection refused");
      return {};
    },
  };
  return stem;
}

/** A MEMORY namespace with one MemoryObject per name on fake storage. */
export function memoryNamespace(env: () => Record<string, unknown>) {
  const objects = new Map<string, MemoryObject>();
  return {
    objects,
    idFromName: (name: string) => name,
    get: (name: string) => {
      let o = objects.get(name);
      if (!o) {
        o = new MemoryObject(fakeState().state as never, env() as never);
        objects.set(name, o);
      }
      return o;
    },
  };
}

/** The stem settings rhizome needs, with the fake as its binding. */
export function stemEnv(stem: FakeStem) {
  return { STEM_ISSUER: ISSUER, STEM_CLIENT_ID: CLIENT_ID, STEM_CLIENT_SECRET: CLIENT_SECRET, SESSION_SECRET, STEM: stem, ...fakeEnv(() => "{}").env, EXTRACTION: "off" };
}
