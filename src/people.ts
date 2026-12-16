// SPDX-License-Identifier: MIT
//
// People come from stem. Whoever is in one of rhizome's organizations in stem (organizations whose app is
// STEM_APP; stem-wide teams don't count) has a memory here, and gets one without anyone touching rhizome:
// at the latest at their first sign-in, usually earlier through reconcile, which reads stem's directory
// every 10 minutes. Losing the membership suspends the person (no sign-in, keys and tokens refused, no
// background work); nothing is deleted, and getting it back lifts the suspension.

import type { Env } from "./env";
import { oneLine } from "./logline";
import { newId } from "./ids";
import { stemClient, StemUnavailable, type Stem, type StemUser } from "./stem";

/** Cron expression of the reconcile run (wrangler.jsonc; the Node build runs a timer instead). */
export const RECONCILE_CRON = "*/10 * * * *";
/** How long a person must have been missing from stem's directory (two looks at least this far apart) before a run suspends them. */
export const MISSING_FOR = 5 * 60_000;
const PAGE = 200;

export interface StemPerson {
  sub: string;
  email: string;
  name: string | null;
  /** From getUser. Undefined: not asked yet; provision asks stem only when it needs to know. */
  emailVerified?: boolean;
}

export type Provisioned =
  | { outcome: "existing" | "linked" | "created"; userId: string }
  /** A person with this email exists, but stem has not confirmed the address yet: nothing is linked or created. */
  | { outcome: "unverified"; userId: string }
  /** The address is on a person linked to another stem account, and stem has not confirmed it for this one. */
  | { outcome: "taken"; userId: string };

interface UserRow {
  id: string;
  name: string;
  email: string | null;
  stem_sub: string | null;
  suspended_at: number | null;
}

const memory = (env: Env, userId: string) => env.MEMORY.get(env.MEMORY.idFromName(`user:${userId}`));
const cleanEmail = (e: string | null | undefined) => (e ?? "").trim().toLowerCase();

/**
 * Links or creates the person for a stem account. Idempotent.
 * 1. A person with this stem_sub: their email and name follow stem.
 * 2. A person with this email and no stem_sub, and stem says the address is verified: linked. This is how
 *    everyone from before stem keeps their memory. Never on an unverified address.
 * 3. Otherwise a new person, whose memory object is set up at once.
 * `verified` answers step 2 when emailVerified is unknown (reconcile asks stem only then).
 */
export async function provision(env: Env, p: StemPerson, verified?: () => Promise<boolean>): Promise<Provisioned> {
  const db = env.CONTROL_DB;
  const email = cleanEmail(p.email);
  const name = (p.name ?? "").trim().slice(0, 120);

  const bySub = await db.prepare("SELECT id, name, email, stem_sub, suspended_at FROM users WHERE stem_sub = ?").bind(p.sub).first<UserRow>();
  if (bySub) {
    const nextName = name || bySub.name;
    const nextEmail = email || bySub.email;
    if (nextName !== bySub.name || nextEmail !== bySub.email) {
      try {
        await db.prepare("UPDATE users SET name = ?, email = ? WHERE id = ?").bind(nextName, nextEmail, bySub.id).run();
      } catch {
        // The new address belongs to another person here (not linked yet): keep the old one, update the name.
        await db.prepare("UPDATE users SET name = ? WHERE id = ?").bind(nextName, bySub.id).run();
      }
    }
    return { outcome: "existing", userId: bySub.id };
  }

  if (email) {
    const byEmail = await db.prepare("SELECT id, name, email, stem_sub, suspended_at FROM users WHERE email = ?").bind(email).first<UserRow>();
    if (byEmail?.stem_sub) {
      // The address sits on a person linked to another stem account. stem gives a verified address to one
      // account only, so when this account has it verified, the other row is out of date (typically someone
      // suspended who changed their address in stem since): it gives the address up. Otherwise say so.
      const ok = p.emailVerified ?? (verified ? await verified() : false);
      if (!ok) return { outcome: "taken", userId: byEmail.id };
      await db.prepare("UPDATE users SET email = NULL WHERE id = ? AND email = ?").bind(byEmail.id, email).run();
    } else if (byEmail) {
      const ok = p.emailVerified ?? (verified ? await verified() : false);
      if (!ok) return { outcome: "unverified", userId: byEmail.id };
      const res = await db.prepare("UPDATE users SET stem_sub = ? WHERE id = ? AND stem_sub IS NULL").bind(p.sub, byEmail.id).run();
      if (!res.meta.changes) return provision(env, p, verified); // linked by a parallel run in between
      return { outcome: "linked", userId: byEmail.id };
    }
  }

  const id = newId();
  try {
    await db
      .prepare("INSERT INTO users (id, name, created_at, email, stem_sub, memory_pending_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, name || email.split("@")[0] || "person", Date.now(), email || null, p.sub, Date.now())
      .run();
  } catch (e) {
    // Created by a parallel run (sign-in and reconcile at once): take that one.
    const again = await db.prepare("SELECT id FROM users WHERE stem_sub = ?").bind(p.sub).first<{ id: string }>();
    if (again) return { outcome: "existing", userId: again.id };
    throw e;
  }
  // The memory ties itself to the person on first use anyway; the next run tries again if this fails.
  await syncMemory(env, id).catch((e: unknown) => console.error("setting up the memory of a new person failed:", oneLine(e)));
  return { outcome: "created", userId: id };
}

/**
 * Brings a person's memory object in line with their row: paused or not as the row says at the moment of the
 * call, whatever the caller read earlier. Then the row's mark is cleared, but only when neither the mark nor
 * the state changed meanwhile (a suspension and a restore crossing); otherwise the row stays marked for the
 * next run.
 */
async function syncMemory(env: Env, userId: string): Promise<void> {
  const db = env.CONTROL_DB;
  const row = await db
    .prepare("SELECT suspended_at, memory_pending_at, deleting_at FROM users WHERE id = ?")
    .bind(userId)
    .first<{ suspended_at: number | null; memory_pending_at: number | null; deleting_at: number | null }>();
  // A person whose memory is being deleted stays paused; the deletion removes the row when it is done.
  if (!row || row.deleting_at !== null) return;
  const suspended = row.suspended_at !== null;
  await memory(env, userId).provision(userId, suspended);
  await db
    .prepare(
      `UPDATE users SET memory_pending_at = CASE
         WHEN (suspended_at IS NOT NULL) != ? THEN COALESCE(memory_pending_at, ?)
         WHEN memory_pending_at = ? THEN NULL
         ELSE memory_pending_at END
       WHERE id = ?`,
    )
    .bind(suspended ? 1 : 0, Date.now(), row.memory_pending_at ?? -1, userId)
    .run();
}

/** Lifts a suspension (sign-in of someone who is back in stem, or reconcile). */
export async function restore(env: Env, userId: string): Promise<boolean> {
  const res = await env.CONTROL_DB.prepare("UPDATE users SET suspended_at = NULL, memory_pending_at = ? WHERE id = ? AND suspended_at IS NOT NULL AND deleting_at IS NULL").bind(Date.now(), userId).run();
  if (!res.meta.changes) return false;
  await syncMemory(env, userId).catch((e: unknown) => console.error("resuming a memory failed:", oneLine(e)));
  return true;
}

async function suspend(env: Env, userId: string, now: number): Promise<void> {
  const db = env.CONTROL_DB;
  await db.batch([
    db.prepare("UPDATE users SET suspended_at = ?, stem_missing_at = NULL, memory_pending_at = ? WHERE id = ? AND suspended_at IS NULL").bind(now, Date.now(), userId),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
  ]);
  await syncMemory(env, userId).catch((e: unknown) => console.error("pausing a memory failed:", oneLine(e)));
}

// ----------------------------------------------------------------- directory

interface Directory {
  /** Members of the app's own organizations, by stem user id. */
  members: Map<string, StemPerson>;
  /** False when a directory call failed: the member list may be short, so nobody may be suspended. */
  complete: boolean;
  errors: string[];
}

async function readDirectory(stem: Stem): Promise<Directory> {
  const members = new Map<string, StemPerson>();
  const errors: string[] = [];
  let orgs;
  try {
    orgs = (await stem.listOrgs()).filter((o) => o.app === stem.app && !o.stem_wide);
  } catch (e) {
    return { members, complete: false, errors: [e instanceof Error ? e.message : String(e)] };
  }
  // No organization for the app is a configuration fault (STEM_APP, a recreated organization), not an empty memory list.
  if (!orgs.length) return { members, complete: false, errors: [`stem lists no organization for the app ${stem.app}: check STEM_APP and the organization in stem`] };
  for (const org of orgs) {
    try {
      for (let offset = 0; ; offset += PAGE) {
        const page = await stem.listMembers(org.id, { limit: PAGE, offset });
        for (const m of page.data) {
          if (m.user) members.set(m.user_id, { sub: m.user_id, email: m.user.email, name: m.user.name });
          else errors.push(`a member of organization ${org.id} came without a profile`);
        }
        if (!page.data.length || offset + page.data.length >= page.total) break;
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  return { members, complete: errors.length === 0, errors };
}

/** Asks stem whether a person's address is verified. Unreachable counts as not verified, and as an error. */
function verifier(stem: Stem, sub: string, errors: string[]): () => Promise<boolean> {
  return async () => {
    try {
      const u: StemUser | null = await stem.getUser(sub);
      return Boolean(u?.email_verified);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      return false;
    }
  };
}

export interface ReconcileReport {
  created: number;
  linked: number;
  suspended: number;
  restored: number;
  /** Members whose address matches a person here but is not verified in stem yet. */
  waiting: number;
  /** Members whose address is on a person linked to another stem account, unconfirmed for them: the operator decides. */
  taken: number;
  sessionsDeleted: number;
  /** Every directory call succeeded. */
  complete: boolean;
  /** Set when suspensions were held back by one of the two safety rules. */
  heldBack: string | null;
  /** People missing from the directory and marked, not suspended yet: a later run suspends them once the mark is five minutes old. */
  missing: number;
  errors: string[];
}

export interface ReconcileOptions {
  /** The operator's sync: suspend people missing from the directory now, without waiting for a second run. */
  suspendNow?: boolean;
  /** The operator's sync: bring every linked person's memory in line, not only the marked ones. */
  everyone?: boolean;
}

/**
 * One reconcile run. Safety: it suspends nobody unless every directory call of the run succeeded, and
 * never more than half of the active linked people at once when that is more than three. A stem or
 * configuration fault must not look like a decision. Nobody is suspended by a single run either: the first
 * run that misses a person marks them, and a later run suspends them if they are still missing and the mark is
 * at least MISSING_FOR old, so two reads of stem seconds apart count as one (or the operator asks for it with
 * suspendNow).
 */
export async function reconcile(env: Env, now = Date.now(), opts: ReconcileOptions = {}): Promise<ReconcileReport> {
  const stem = stemClient(env);
  if (!stem) throw new StemUnavailable("stem is not configured");
  const db = env.CONTROL_DB;
  const dir = await readDirectory(stem);
  const report: ReconcileReport = { created: 0, linked: 0, suspended: 0, restored: 0, waiting: 0, taken: 0, sessionsDeleted: 0, complete: dir.complete, heldBack: null, missing: 0, errors: dir.errors };

  for (const person of dir.members.values()) {
    try {
      const r = await provision(env, person, verifier(stem, person.sub, report.errors));
      if (r.outcome === "created") report.created++;
      else if (r.outcome === "linked") report.linked++;
      else if (r.outcome === "unverified") report.waiting++;
      else if (r.outcome === "taken") report.taken++;
    } catch (e) {
      report.errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (report.errors.length) report.complete = false;

  const { results: linked } = await db
    .prepare("SELECT id, stem_sub, suspended_at, stem_missing_at FROM users WHERE stem_sub IS NOT NULL")
    .all<{ id: string; stem_sub: string; suspended_at: number | null; stem_missing_at: number | null }>();
  for (const u of linked) {
    if (!dir.members.has(u.stem_sub)) continue;
    // Back in the directory: a mark from an earlier run is gone.
    if (u.stem_missing_at) await db.prepare("UPDATE users SET stem_missing_at = NULL WHERE id = ?").bind(u.id).run();
    if (u.suspended_at && (await restore(env, u.id))) report.restored++;
  }
  const gone = linked.filter((u) => !u.suspended_at && !dir.members.has(u.stem_sub));
  const active = linked.filter((u) => !u.suspended_at).length;
  if (gone.length) {
    if (!report.complete) {
      report.heldBack = `not suspending ${gone.length} ${gone.length === 1 ? "person" : "people"}: a directory call failed (${report.errors[0] ?? "unknown"})`;
    } else if (gone.length > 3 && gone.length > active / 2) {
      report.heldBack = `not suspending ${gone.length} of ${active} active people at once: check stem and STEM_APP`;
    } else {
      for (const u of gone) {
        if (opts.suspendNow || (u.stem_missing_at !== null && now - u.stem_missing_at >= MISSING_FOR)) {
          await suspend(env, u.id, now);
          report.suspended++;
        } else {
          // Marked by this run, or by one too recent to count as a second look at stem: the mark keeps its time.
          if (u.stem_missing_at === null) await db.prepare("UPDATE users SET stem_missing_at = ? WHERE id = ?").bind(now, u.id).run();
          report.missing++;
        }
      }
    }
    if (report.heldBack) console.error(`reconcile: ${oneLine(report.heldBack)}`);
  }

  const expired = await db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now).run();
  report.sessionsDeleted = expired.meta.changes ?? 0;

  // Memories follow the control database. A scheduled run calls only those whose row is marked (suspended,
  // restored or created, and the memory has not answered since), so a pause or resume that failed earlier is
  // made again here; the operator's sync goes over everyone. The call is idempotent.
  const { results: states } = await db
    .prepare(`SELECT id FROM users WHERE ${opts.everyone ? "stem_sub IS NOT NULL" : "memory_pending_at IS NOT NULL"}`)
    .all<{ id: string }>();
  for (const u of states) {
    try {
      await syncMemory(env, u.id);
    } catch (e) {
      report.errors.push(`memory of ${u.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return report;
}

// ----------------------------------------------------------------- operators

export type PreflightOutcome = "linked" | "will-link" | "waits-for-verification" | "not-a-member";

/** What would happen at the switch, for every person here and every stem member. Reads only. */
export async function preflight(env: Env) {
  const stem = stemClient(env);
  if (!stem) throw new StemUnavailable("stem is not configured");
  const dir = await readDirectory(stem);
  const { results: users } = await env.CONTROL_DB.prepare("SELECT id, name, email, stem_sub, suspended_at FROM users ORDER BY created_at").all<UserRow>();
  const byEmail = new Map([...dir.members.values()].map((m) => [cleanEmail(m.email), m]));
  const claimed = new Set<string>();
  const people = [];
  for (const u of users) {
    let outcome: PreflightOutcome;
    let sub: string | null = u.stem_sub;
    if (u.stem_sub) {
      outcome = "linked";
      claimed.add(u.stem_sub);
    } else {
      const m = u.email ? byEmail.get(cleanEmail(u.email)) : undefined;
      if (!m) outcome = "not-a-member";
      else {
        sub = m.sub;
        claimed.add(m.sub);
        outcome = (await verifier(stem, m.sub, dir.errors)()) ? "will-link" : "waits-for-verification";
      }
    }
    people.push({
      id: u.id,
      name: u.name,
      email: u.email,
      stemSub: sub,
      suspended: Boolean(u.suspended_at),
      member: sub ? dir.members.has(sub) : false,
      outcome,
    });
  }
  const newInstances = [];
  for (const m of dir.members.values()) {
    if (claimed.has(m.sub)) continue;
    // The address sits on a person linked to another stem account (a stem account made again, say): an
    // unconfirmed address waits, a confirmed one gets a new, empty memory. Either way the operator may move
    // this account to that person with PUT /v1/admin/users/:id/stem and "move".
    const holder = users.find((u) => u.stem_sub && u.email && u.email === cleanEmail(m.email));
    newInstances.push(
      holder
        ? { sub: m.sub, email: m.email, name: m.name, outcome: "address-taken" as const, addressOf: holder.id }
        : { sub: m.sub, email: m.email, name: m.name, outcome: "will-create" as const },
    );
  }
  return { app: stem.app, complete: dir.complete && dir.errors.length === 0, errors: dir.errors, people, newInstances };
}

/**
 * Links a person to a stem account by hand, for an address that differs between the two. When the person was
 * linked to another account before (a correction), that account's way in ends in the same batch: its sessions,
 * and every OAuth connection to this memory with its access tokens, because whoever was signed in may have
 * approved them. API keys made with the admin API stay.
 *
 * A stem account that sits on another person here is moved only with `move` (a stem account made again got a
 * new, empty memory, say). That other person loses the account and the address, and their sessions and OAuth
 * connections end, in the same batch. Their memory stays as it is.
 */
export async function linkByHand(
  env: Env,
  userId: string,
  sub: string,
  move = false,
): Promise<
  | { id: string; stemSub: string; previous: string | null; sessionsEnded: number; connectionsEnded: number; movedFrom: { id: string; sessionsEnded: number; connectionsEnded: number } | null }
  | "unknown user"
  | "taken"
  | "not a member"
> {
  const db = env.CONTROL_DB;
  const user = await db.prepare("SELECT id, stem_sub, email FROM users WHERE id = ?").bind(userId).first<{ id: string; stem_sub: string | null; email: string | null }>();
  if (!user) return "unknown user";
  const other = await db.prepare("SELECT id, email FROM users WHERE stem_sub = ? AND id != ?").bind(sub, userId).first<{ id: string; email: string | null }>();
  if (other && !move) return "taken";
  const stem = stemClient(env);
  if (!stem) throw new StemUnavailable("stem is not configured");
  if (!(await stem.getUser(sub))) return "not a member";
  const previous = user.stem_sub;
  const relinked = previous !== null && previous !== sub;
  const now = Date.now();
  const ownGrants = "SELECT id FROM clients WHERE user_id = ?";
  const endConnections = (id: string) => [
    db.prepare(`UPDATE oauth_grants SET revoked_at = ?, refresh_hash = NULL, code_hash = NULL WHERE revoked_at IS NULL AND client_id IN (${ownGrants})`).bind(now, id),
    db.prepare(`UPDATE api_keys SET revoked_at = ? WHERE label = 'oauth' AND revoked_at IS NULL AND client_id IN (${ownGrants})`).bind(now, id),
  ];
  // The other person gives up the account and the address first (both are unique), then this one takes them.
  const moving = other
    ? [
        db.prepare("UPDATE users SET stem_sub = NULL, email = NULL, stem_missing_at = NULL WHERE id = ?").bind(other.id),
        db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(other.id),
        ...endConnections(other.id),
        ...(other.email && !user.email ? [db.prepare("UPDATE users SET email = ? WHERE id = ?").bind(other.email, userId)] : []),
      ]
    : [];
  const results = await db.batch([
    ...moving,
    db.prepare("UPDATE users SET stem_sub = ? WHERE id = ?").bind(sub, userId),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
    ...(relinked ? endConnections(userId) : []),
  ]);
  const own = results.slice(moving.length);
  return {
    id: userId,
    stemSub: sub,
    previous,
    sessionsEnded: own[1]?.meta.changes ?? 0,
    connectionsEnded: relinked ? (own[2]?.meta.changes ?? 0) : 0,
    movedFrom: other ? { id: other.id, sessionsEnded: results[1]?.meta.changes ?? 0, connectionsEnded: results[2]?.meta.changes ?? 0 } : null,
  };
}
