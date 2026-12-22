// SPDX-License-Identifier: MIT
//
// What an admin can do to a person's way into their memory, and what that person sees and decides.
//
// Always: a key an admin issues for a person, and a change of the person's address or stem account, writes
// a row into that person's own audit trail, and the explorer lists the keys that open their memory.
//
// With COMPANY set, where admins and the people whose memories they run are different people:
// - a key does nothing until the person approves it in the explorer. This is per key, because an admin can
//   add a key to a connector the person approved long ago. A row another tool writes straight into api_keys
//   has no approval either, so it waits too. Tokens of an OAuth connector were approved on the consent page.
// - changing the address or stem account of a person who has one takes two named admins, and the person can
//   stop it. Otherwise one admin could sign in as the person and approve their own key.
//
// Outside of this: whoever runs the deployment, its database or the identity provider.

import type { AdminActor } from "./admins";
import { parseGrants } from "./auth";
import type { Env } from "./env";
import { newId } from "./ids";
import { oneLine } from "./logline";
import { ACCESS_TOKEN_TTL } from "./oauth";
import { linkByHand } from "./people";

const HOUR = 3600_000;
/** How long the person has to see and stop a change before a second admin can approve it. */
export const CHANGE_WAIT = 24 * HOUR;
/** A change nobody approved by then has lapsed. */
export const CHANGE_LAPSES = 72 * HOUR;
/** Both admins must have existed this long, and neither may come from the other (sameOrigin). */
export const ADMIN_AGE = 7 * 24 * HOUR;

/**
 * Writes a row into the person's own audit trail. Best effort: the call it reports has already happened and
 * stays in the admin audit log, and the explorer reads keys and open changes from the control database.
 */
export async function tellPerson(env: Env, userId: string, by: string, action: string, detail: Record<string, unknown>): Promise<void> {
  try {
    await env.MEMORY.get(env.MEMORY.idFromName(`user:${userId}`)).recordAccessChange(userId, by, action, detail);
  } catch (e) {
    console.error(`the audit trail of ${userId} did not get ${action}:`, oneLine(e));
  }
}

// ---------------------------------------------------------------------- keys

/** Every key that opens this person's memory now, waiting ones first. */
export async function keysOf(env: Env, userId: string, company: boolean, now = Date.now()) {
  const { results } = await env.CONTROL_DB.prepare(
    // Access tokens of a connector the person approved on the consent page are renewed every hour: left out.
    // The label alone does not tell them apart, because any tool can write it; their short life does.
    `SELECT k.client_id, k.prefix, k.label, k.created_at, k.expires_at, k.last_used_at, k.approved_at, k.issued_by, c.name, c.grants
       FROM api_keys k JOIN clients c ON c.id = k.client_id
      WHERE c.user_id = ? AND k.revoked_at IS NULL AND c.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?)
        AND NOT (k.label IS 'oauth' AND k.issued_by IS NULL AND k.approved_at IS NOT NULL AND k.expires_at IS NOT NULL AND k.expires_at <= k.created_at + ${ACCESS_TOKEN_TTL})
      ORDER BY k.approved_at IS NOT NULL, k.created_at DESC LIMIT 200`,
  )
    .bind(userId, now)
    .all<{ client_id: string; prefix: string; label: string | null; created_at: number; expires_at: number | null; last_used_at: number | null; approved_at: number | null; issued_by: string | null; name: string; grants: string }>();
  return results.map((r) => ({
    client: r.client_id,
    prefix: r.prefix,
    name: r.name,
    label: r.label,
    grants: parseGrants(r.grants),
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
    issuedBy: r.issued_by,
    waiting: company && r.approved_at === null,
  }));
}

const OWN_KEY = "client_id = ? AND prefix = ? AND revoked_at IS NULL AND client_id IN (SELECT id FROM clients WHERE user_id = ?)";

export async function approveKey(env: Env, userId: string, clientId: string, prefix: string): Promise<boolean> {
  const r = await env.CONTROL_DB.prepare(`UPDATE api_keys SET approved_at = ? WHERE approved_at IS NULL AND ${OWN_KEY}`).bind(Date.now(), clientId, prefix, userId).run();
  if (!r.meta.changes) return false;
  await tellPerson(env, userId, `web:${userId}`, "key.approve", { client: clientId, key: prefix });
  return true;
}

/** The person ends a key to their own memory, waiting or in use. */
export async function endKey(env: Env, userId: string, clientId: string, prefix: string): Promise<boolean> {
  const r = await env.CONTROL_DB.prepare(`UPDATE api_keys SET revoked_at = ? WHERE ${OWN_KEY}`).bind(Date.now(), clientId, prefix, userId).run();
  if (!r.meta.changes) return false;
  await tellPerson(env, userId, `web:${userId}`, "key.revoke", { client: clientId, key: prefix });
  return true;
}

// ------------------------------------------------------ address and stem account

export type LinkKind = "email" | "stem";

interface LinkChange {
  id: string;
  user_id: string;
  other_id: string | null;
  kind: LinkKind;
  value: string | null;
  requested_at: number;
  requested_by: string;
  requested_by_name: string;
}

export type Refused = { error: string; status: 400 | 403 | 404 };
const refuse = (status: Refused["status"], error: string): Refused => ({ status, error });

const COLUMNS = "id, user_id, other_id, kind, value, requested_at, requested_by, requested_by_name";
const OPEN = "approved_at IS NULL AND stopped_at IS NULL AND requested_at > ?";

const view = (r: LinkChange) => ({
  id: r.id,
  userId: r.user_id,
  otherId: r.other_id,
  kind: r.kind,
  value: r.value,
  requestedAt: r.requested_at,
  requestedBy: r.requested_by_name,
  approvableFrom: r.requested_at + CHANGE_WAIT,
  lapsesAt: r.requested_at + CHANGE_LAPSES,
});

/** Why this admin cannot take part in a change, or null. */
async function unfit(env: Env, actor: AdminActor, now: number): Promise<string | null> {
  if (actor.kind !== "admin") return "this takes two named admins; the shared ADMIN_TOKEN does not count";
  const row = await env.CONTROL_DB.prepare("SELECT created_at FROM admins WHERE id = ? AND revoked_at IS NULL").bind(actor.id).first<{ created_at: number }>();
  if (!row) return "this admin is not active";
  return now - row.created_at < ADMIN_AGE ? "this takes an admin who has been one for at least 7 days" : null;
}

/**
 * Do two named admins go back to the same named admin? Anyone with an admin token can create more admins, so
 * an admin and those they made (and those made by these) count as one. Admins made with ADMIN_TOKEN stand alone.
 */
async function sameOrigin(env: Env, a: string, b: string): Promise<boolean> {
  const { results } = await env.CONTROL_DB.prepare("SELECT id, created_by FROM admins").all<{ id: string; created_by: string }>();
  const madeBy = new Map(results.map((r) => [r.id, r.created_by]));
  const origin = (id: string) => {
    for (let by = madeBy.get(id); by !== undefined && madeBy.has(by); by = madeBy.get(id)) id = by;
    return id;
  };
  return origin(a) === origin(b);
}

/** With COMPANY set: does this change need a second admin? Yes once the person has, or had, a way to sign in. */
export async function needsSecondAdmin(env: Env, userId: string, otherId: string | null): Promise<boolean> {
  if (otherId) return true;
  const row = await env.CONTROL_DB.prepare(
    `SELECT 1 AS linked FROM users u WHERE u.id = ? AND (u.email IS NOT NULL OR u.stem_sub IS NOT NULL
       OR EXISTS (SELECT 1 FROM link_changes l WHERE (l.user_id = u.id OR l.other_id = u.id) AND l.approved_at IS NOT NULL))`,
  )
    .bind(userId)
    .first();
  return row !== null;
}

export async function requestLinkChange(env: Env, actor: AdminActor, want: { userId: string; otherId: string | null; kind: LinkKind; value: string | null }, now = Date.now()) {
  const no = await unfit(env, actor, now);
  if (no) return refuse(403, no);
  const db = env.CONTROL_DB;
  const open = await db.prepare(`SELECT ${COLUMNS} FROM link_changes WHERE user_id = ? AND ${OPEN}`).bind(want.userId, now - CHANGE_LAPSES).first<LinkChange>();
  if (open) {
    if (open.kind === want.kind && open.value === want.value && open.other_id === want.otherId) return view(open);
    return refuse(400, `another change for this person is open: approve or withdraw ${open.id} first`);
  }
  const row: LinkChange = { id: newId(), user_id: want.userId, other_id: want.otherId, kind: want.kind, value: want.value, requested_at: now, requested_by: actor.id, requested_by_name: actor.name };
  await db
    .prepare(`INSERT INTO link_changes (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(row.id, row.user_id, row.other_id, row.kind, row.value, row.requested_at, row.requested_by, row.requested_by_name)
    .run();
  await tellBoth(env, row, actor, "requested");
  return view(row);
}

async function tellBoth(env: Env, r: LinkChange, actor: AdminActor, what: string): Promise<void> {
  for (const id of [r.user_id, r.other_id]) if (id) await tellPerson(env, id, `admin:${actor.id}`, `link.${what}`, { change: r.id, kind: r.kind, by: actor.name });
}

/** Open changes: all of them for admins, or those that touch one person. */
export async function openLinkChanges(env: Env, userId: string | null, now = Date.now()) {
  const { results } = await env.CONTROL_DB.prepare(`SELECT ${COLUMNS} FROM link_changes WHERE ${OPEN}${userId ? " AND (user_id = ? OR other_id = ?)" : ""} ORDER BY requested_at`)
    .bind(now - CHANGE_LAPSES, ...(userId ? [userId, userId] : []))
    .all<LinkChange>();
  return results.map(view);
}

/** The second admin's yes. Makes the change at once. */
export async function approveLinkChange(env: Env, actor: AdminActor, id: string, now = Date.now()) {
  const no = await unfit(env, actor, now);
  if (no) return refuse(403, no);
  const db = env.CONTROL_DB;
  const r = await db.prepare(`SELECT ${COLUMNS} FROM link_changes WHERE id = ? AND ${OPEN}`).bind(id, now - CHANGE_LAPSES).first<LinkChange>();
  if (!r) return refuse(404, "no open change with this id: it was approved, stopped or has lapsed");
  if (r.requested_by === actor.id) return refuse(403, "another named admin has to approve this change");
  const requester = await db.prepare("SELECT 1 AS active FROM admins WHERE id = ? AND revoked_at IS NULL").bind(r.requested_by).first();
  if (!requester) return refuse(403, "the admin who asked for this change is not active any more");
  if (await sameOrigin(env, actor.id, r.requested_by)) return refuse(403, "one of these two admins was created by the other, or both by the same admin: this takes an admin created with ADMIN_TOKEN on their own");
  // Someone who is suspended cannot sign in to stop it, so there is nothing to wait for.
  const { results: people } = await db.prepare("SELECT id, suspended_at FROM users WHERE id IN (?, ?)").bind(r.user_id, r.other_id).all<{ id: string; suspended_at: number | null }>();
  if (now < r.requested_at + CHANGE_WAIT && people.some((p) => p.suspended_at === null)) {
    return refuse(403, `the person can stop this change until ${new Date(r.requested_at + CHANGE_WAIT).toISOString()}; approve it after that`);
  }
  if (r.kind === "stem") {
    // The stem account must still sit where it sat when the person was told.
    const holder = await db.prepare("SELECT id FROM users WHERE stem_sub = ? AND id != ?").bind(r.value, r.user_id).first<{ id: string }>();
    if ((holder?.id ?? null) !== r.other_id) return refuse(400, "this stem account sits on another person by now: withdraw the change and ask again");
  }
  // Claimed first, in one statement, so a stop by the person and an approval cannot both win.
  const claim = await db
    .prepare("UPDATE link_changes SET approved_at = ?, approved_by = ?, approved_by_name = ? WHERE id = ? AND approved_at IS NULL AND stopped_at IS NULL")
    .bind(now, actor.id, actor.name, id)
    .run();
  if (!claim.meta.changes) return refuse(404, "no open change with this id: it was approved, stopped or has lapsed");
  let result: unknown = { id: r.user_id, email: r.value };
  try {
    if (r.kind === "email") await db.prepare("UPDATE users SET email = ? WHERE id = ?").bind(r.value, r.user_id).run();
    else {
      const linked = await linkByHand(env, r.user_id, r.value ?? "", r.other_id !== null);
      if (typeof linked === "string") throw new Error(linked);
      result = linked;
    }
  } catch (e) {
    await db.prepare("UPDATE link_changes SET approved_at = NULL, approved_by = NULL, approved_by_name = NULL WHERE id = ?").bind(id).run();
    return refuse(400, `the change could not be made and stays open: ${oneLine(e)}`);
  }
  await tellBoth(env, r, actor, "changed");
  return { change: view(r), result };
}

/** Ends an open change: the person says no (`userId`), or an admin withdraws it. */
export async function stopLinkChange(env: Env, id: string, by: { userId: string } | { admin: AdminActor }, now = Date.now()): Promise<boolean> {
  const own = "userId" in by;
  const r = await env.CONTROL_DB.prepare(`UPDATE link_changes SET stopped_at = ?, stopped_by = ? WHERE id = ? AND ${OPEN}${own ? " AND (user_id = ? OR other_id = ?)" : ""} RETURNING ${COLUMNS}`)
    .bind(now, own ? `user:${by.userId}` : by.admin.id, id, now - CHANGE_LAPSES, ...(own ? [by.userId, by.userId] : []))
    .first<LinkChange>();
  if (!r) return false;
  if (own) await tellPerson(env, by.userId, `web:${by.userId}`, "link.stopped", { change: id, kind: r.kind });
  else await tellBoth(env, r, by.admin, "withdrawn");
  return true;
}
