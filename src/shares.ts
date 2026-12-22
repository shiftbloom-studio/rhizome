// SPDX-License-Identifier: MIT
//
// Shares: a person opens one project of their memory to one named colleague until a date, to read and, in the
// handover walk, to mark notes as read and ask about them (src/walk.ts, docs/sharing.md). This is the control-database half. The holder's memory keeps a guest list of its
// own (MemoryObject.openShare), and a read needs both: a row written straight into this database opens
// nothing, and neither does an entry left behind in a memory. The earlier of the two end dates counts.
//
// Rows hold who, whom, which project, a purpose from a fixed list and dates. Never memory content.

import type { AdminActor } from "./admins";
import type { Env } from "./env";
import { applyFlags } from "./flags";
import type { GuestPass, GuestRequest } from "./guest";
import { newId } from "./ids";
import type { Client } from "./scopes";
import { cleanWords, MAX_ANSWER, type AskedOfHolder, type GuestWrite, type WalkCounts, type Written } from "./walk";
import { isWallableScope } from "./walls";

/** A share ends at most this far ahead, also when it is extended. */
export const MAX_SHARE_MS = 92 * 86_400_000;
/** What a holder may give as the reason. A fixed list, so no free text reaches the control database. */
export const PURPOSES = ["absence", "role_change", "shared_work"] as const;
export type Purpose = (typeof PURPOSES)[number];

/** Thrown for a request that cannot be done as asked; the message is for the person. */
export class ShareError extends Error {
  constructor(public status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "ShareError";
  }
}

const GONE = "no such share, or it has ended";

/** Whether projects can be shared here (SHARING, on by default; src/flags.ts). */
export function sharingEnabled(env: Env): boolean {
  return applyFlags(env, null).SHARING === "on";
}

/** The memory calls sharing needs. The stub's inferred type is too deep for tsc. */
interface ShareMemory {
  openShare(client: Client, s: { share: string; guest: string; scope: string; startsAt: number; endsAt: number }): Promise<boolean>;
  changeShare(client: Client, share: string, endsAt: number): Promise<boolean>;
  endShare(holder: string, share: string, by: string): Promise<boolean>;
  guestRead(pass: GuestPass, req: GuestRequest): Promise<Record<string, unknown> | null>;
  guestWrite(pass: GuestPass, req: GuestWrite): Promise<Written | { refused: string } | null>;
  walks(client: Client): Promise<{ counts: Record<string, WalkCounts>; questions: (AskedOfHolder & { open: boolean })[] }>;
  answerColleague(client: Client, id: string, answer: string): Promise<boolean>;
  removeQuestion(client: Client, id: string): Promise<boolean>;
  sharePreview(client: Client, scope: string, cursor?: string): Promise<Record<string, unknown> | null>;
  shareActivity(client: Client, share: string): Promise<Record<string, unknown>[]>;
  shareReads(client: Client, shares: string[]): Promise<Record<string, { day: string; reads: number; last: string }[]>>;
}
const memory = (env: Env, holder: string) => env.MEMORY.get(env.MEMORY.idFromName(`user:${holder}`)) as unknown as ShareMemory;

interface ShareRow {
  id: string;
  holder_id: string;
  guest_id: string;
  scope: string;
  kind: string;
  purpose: string;
  starts_at: number;
  ends_at: number;
  created_at: number;
  ended_at: number | null;
  ended_by: string | null;
  holder_name: string;
  guest_name: string;
  guest_email: string | null;
}

const SELECT = `SELECT s.id, s.holder_id, s.guest_id, s.scope, s.kind, s.purpose, s.starts_at, s.ends_at, s.created_at, s.ended_at, s.ended_by,
    h.name AS holder_name, g.name AS guest_name, g.email AS guest_email
  FROM shares s JOIN users h ON h.id = s.holder_id JOIN users g ON g.id = s.guest_id`;
/** Neither side is being deleted. A suspended holder does not end cover: that is when it is needed. */
const STANDING = "h.deleting_at IS NULL AND g.deleting_at IS NULL";

const iso = (t: number) => new Date(t).toISOString();
const dates = (s: ShareRow) => ({ from: iso(s.starts_at), until: iso(s.ends_at) });

/** A point in time: milliseconds, or ISO 8601 with a time and a zone. A bare date would end a day early or late somewhere. */
export function parseMoment(v: unknown, field: string): number {
  const t = typeof v === "number" ? v : typeof v === "string" && /T[^T\n\r\u2028\u2029]*(?:Z|[+-]\d\d:?\d\d)$/i.test(v) ? Date.parse(v) : Number.NaN;
  if (!Number.isSafeInteger(t)) throw new ShareError(400, `${field} must be a time with its time zone, e.g. 2027-01-14T18:00:00+01:00`);
  return t;
}

function checkEnd(startsAt: number, endsAt: number, now: number): void {
  if (endsAt <= now) throw new ShareError(400, "until must be in the future");
  if (endsAt <= startsAt) throw new ShareError(400, "until must be after from");
  if (endsAt > now + MAX_SHARE_MS) throw new ShareError(400, `until must be within ${MAX_SHARE_MS / 86_400_000} days; it can be extended later`);
}

/** The person behind an address, so the holder sees a name before anything is opened. */
export async function findColleague(env: Env, client: Client, address: unknown): Promise<{ id: string; name: string; email: string }> {
  const email = typeof address === "string" ? address.trim().toLowerCase() : "";
  if (!email) throw new ShareError(400, "email is required: the colleague's address here");
  const guest = await env.CONTROL_DB.prepare("SELECT id, name FROM users WHERE email = ? AND suspended_at IS NULL AND deleting_at IS NULL").bind(email).first<{ id: string; name: string }>();
  if (!guest) throw new ShareError(404, "nobody here has this address");
  if (guest.id === client.userId) throw new ShareError(400, "this is your own address");
  return { ...guest, email };
}

/** What a share of this project would open and what it would leave closed. Opens nothing. */
export async function previewShare(env: Env, client: Client, scope: string, cursor?: string) {
  const res = isWallableScope(scope) ? await memory(env, client.userId).sharePreview(client, scope, cursor) : null;
  if (!res) throw new ShareError(404, "there is no such project in your memory");
  return res;
}

/** What was read through a share, for its holder, also after it ended. */
export async function shareActivity(env: Env, client: Client, id: string) {
  const mine = await env.CONTROL_DB.prepare("SELECT 1 AS n FROM shares WHERE id = ? AND holder_id = ?").bind(id, client.userId).first();
  if (!mine) throw new ShareError(404, "no such share");
  return { reads: await memory(env, client.userId).shareActivity(client, id) };
}

/** Opens a project to a colleague. The memory first, then this database: until both have it, nobody can read. */
export async function openShare(env: Env, client: Client, b: { scope?: unknown; email?: unknown; purpose?: unknown; from?: unknown; until?: unknown }) {
  const now = Date.now();
  if (typeof b.scope !== "string" || !isWallableScope(b.scope)) throw new ShareError(400, "only a project can be shared: scope must be project:<slug>");
  const purpose = PURPOSES.find((p) => p === b.purpose);
  if (!purpose) throw new ShareError(400, `purpose must be one of ${PURPOSES.join(", ")}`);
  const startsAt = b.from === undefined || b.from === null ? now : parseMoment(b.from, "from");
  if (startsAt < now - 60_000) throw new ShareError(400, "from must not be in the past");
  const endsAt = parseMoment(b.until, "until");
  checkEnd(startsAt, endsAt, now);
  const guest = await findColleague(env, client, b.email);
  const db = env.CONTROL_DB;
  const same = await db
    .prepare("SELECT ends_at FROM shares WHERE holder_id = ? AND guest_id = ? AND scope = ? AND ended_at IS NULL AND ends_at > ?")
    .bind(client.userId, guest.id, b.scope, now)
    .first<{ ends_at: number }>();
  if (same) throw new ShareError(409, `this project is already open to them until ${iso(same.ends_at)}; change that date instead`);
  const id = newId();
  if (!(await memory(env, client.userId).openShare(client, { share: id, guest: guest.id, scope: b.scope, startsAt, endsAt }))) {
    throw new ShareError(404, "there is no such project in your memory");
  }
  await db
    .prepare("INSERT INTO shares (id, holder_id, guest_id, scope, kind, purpose, starts_at, ends_at, created_at, created_by) VALUES (?, ?, ?, ?, 'cover', ?, ?, ?, ?, ?)")
    .bind(id, client.userId, guest.id, b.scope, purpose, startsAt, endsAt, now, `user:${client.userId}`)
    .run();
  return given((await db.prepare(`${SELECT} WHERE s.id = ?`).bind(id).first<ShareRow>())!, now);
}

/** A new end date, from the holder. A share that is over is not reopened. */
export async function changeShare(env: Env, client: Client, id: string, until: unknown) {
  const now = Date.now();
  const db = env.CONTROL_DB;
  const row = await db.prepare(`${SELECT} WHERE s.id = ? AND s.holder_id = ? AND s.kind = 'cover' AND s.ended_at IS NULL AND s.ends_at > ?`).bind(id, client.userId, now).first<ShareRow>();
  if (!row) throw new ShareError(404, GONE);
  const endsAt = parseMoment(until, "until");
  checkEnd(row.starts_at, endsAt, now);
  if (!(await memory(env, client.userId).changeShare(client, id, endsAt))) throw new ShareError(404, GONE);
  await db.prepare("UPDATE shares SET ends_at = ? WHERE id = ? AND ended_at IS NULL").bind(endsAt, id).run();
  return given({ ...row, ends_at: endsAt }, now);
}

/** Ends a share for good, from either side of it or from an admin. Closed as soon as one of the two places has it. */
async function end(env: Env, row: { id: string; holder_id: string }, by: string): Promise<void> {
  let failed: unknown;
  try {
    await memory(env, row.holder_id).endShare(row.holder_id, row.id, by);
  } catch (e) {
    failed = e;
  }
  // Written even when the memory did not answer: this row alone refuses every read.
  await env.CONTROL_DB.prepare("UPDATE shares SET ended_at = ?, ended_by = ? WHERE id = ? AND ended_at IS NULL").bind(Date.now(), by, row.id).run();
  if (failed) console.error("a share was ended in the control database only", row.id, String(failed));
}

export async function endShare(env: Env, userId: string, id: string): Promise<void> {
  const row = await env.CONTROL_DB
    .prepare("SELECT id, holder_id FROM shares WHERE id = ?1 AND (holder_id = ?2 OR guest_id = ?2) AND ended_at IS NULL AND ends_at > ?3")
    .bind(id, userId, Date.now())
    .first<{ id: string; holder_id: string }>();
  if (!row) throw new ShareError(404, GONE);
  await end(env, row, `user:${userId}`);
}

/** An admin can close a share. There is no admin call that opens, extends or reads one. */
export async function endShareAsAdmin(env: Env, actor: AdminActor, id: string): Promise<boolean> {
  const row = await env.CONTROL_DB.prepare("SELECT id, holder_id FROM shares WHERE id = ? AND ended_at IS NULL").bind(id).first<{ id: string; holder_id: string }>();
  if (!row) return false;
  await end(env, row, `admin:${actor.id}`);
  return true;
}

function given(s: ShareRow, now: number) {
  const state = s.ended_at !== null || s.ends_at <= now ? "ended" : s.starts_at > now ? "planned" : "open";
  return {
    id: s.id, scope: s.scope, guest: { name: s.guest_name, email: s.guest_email }, purpose: s.purpose, ...dates(s), state,
    ...(s.ended_at === null ? {} : { endedAt: iso(s.ended_at), endedBy: s.ended_by === `user:${s.holder_id}` ? "you" : s.ended_by === `user:${s.guest_id}` ? "guest" : "admin" }),
  };
}

/** What the person has opened (newest first, with reads per day) and what is open to them. */
export async function listShares(env: Env, client: Client) {
  const now = Date.now();
  const db = env.CONTROL_DB;
  const [mine, theirs] = await Promise.all([
    db.prepare(`${SELECT} WHERE s.holder_id = ? ORDER BY s.id DESC LIMIT 100`).bind(client.userId).all<ShareRow>(),
    db.prepare(`${SELECT} WHERE s.guest_id = ? AND s.ended_at IS NULL AND s.starts_at <= ? AND s.ends_at > ? AND ${STANDING} ORDER BY s.id DESC LIMIT 100`).bind(client.userId, now, now).all<ShareRow>(),
  ]);
  const reads = mine.results.length ? await memory(env, client.userId).shareReads(client, mine.results.map((s) => s.id)) : {};
  return {
    given: mine.results.map((s) => ({ ...given(s, now), reads: reads[s.id] ?? [] })),
    received: theirs.results.map((s) => ({ id: s.id, scope: s.scope, holder: { name: s.holder_name }, purpose: s.purpose, ...dates(s) })),
  };
}

/** The share as it stands right now for this person, or null: ended, somebody else's and never there look the same. */
function standing(env: Env, reader: string, id: string): Promise<ShareRow | null> {
  return env.CONTROL_DB
    .prepare(
      `${SELECT} WHERE s.id = ?1 AND s.ended_at IS NULL AND s.ends_at > ?2 AND ${STANDING}
         AND (s.holder_id = ?3 OR (s.guest_id = ?3 AND s.starts_at <= ?2 AND g.suspended_at IS NULL))`,
    )
    .bind(id, Date.now(), reader)
    .first<ShareRow>();
}

/** One read of a shared project, by the colleague or by the holder as a preview. Null for everything that is not there. */
export async function readShare(env: Env, reader: string, id: string, req: GuestRequest): Promise<Record<string, unknown> | null> {
  const s = await standing(env, reader, id);
  if (!s) return null;
  const res = await memory(env, s.holder_id).guestRead({ share: s.id, holder: s.holder_id, reader, scope: s.scope }, req);
  if (!res || req.kind !== "overview") return res;
  return { ...res, id: s.id, holder: { name: s.holder_name }, purpose: s.purpose, ...dates(s) };
}

/** A mark or a question of the handover walk, from the colleague the share names and nobody else. The memory checks it all again. */
export async function writeToShare(env: Env, writer: string, id: string, req: GuestWrite): Promise<Written | null> {
  const s = await standing(env, writer, id);
  if (!s || s.guest_id !== writer) return null;
  const res = await memory(env, s.holder_id).guestWrite({ share: s.id, holder: s.holder_id, reader: writer, scope: s.scope }, req);
  if (res && "refused" in res) throw new ShareError(409, res.refused);
  return res;
}

/** For the holder: how far each handover is, and what colleagues asked, each with the name of who asked. */
export async function listWalks(env: Env, client: Client) {
  const { counts, questions } = await memory(env, client.userId).walks(client);
  const guests = [...new Set(questions.map((q) => q.guest))];
  const names = guests.length
    ? await env.CONTROL_DB.prepare("SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(guests)).all<{ id: string; name: string }>()
    : { results: [] };
  const name = new Map(names.results.map((u) => [u.id, u.name]));
  return { counts, questions: questions.map(({ guest, ...q }) => ({ ...q, from: name.get(guest) ?? null })) };
}

export async function answerQuestion(env: Env, client: Client, id: string, answer: unknown): Promise<void> {
  const text = cleanWords(answer, MAX_ANSWER);
  if (text === null) throw new ShareError(400, `an answer needs 1 to ${MAX_ANSWER} characters`);
  if (!(await memory(env, client.userId).answerColleague(client, id, text))) throw new ShareError(409, "this question is gone or answered, or your colleague can no longer read the answer");
}

export async function removeQuestion(env: Env, client: Client, id: string): Promise<void> {
  if (!(await memory(env, client.userId).removeQuestion(client, id))) throw new ShareError(404, "no such question");
}

/** For admins: who shares which project with whom, why and until when. No counts of what was read. */
export async function listSharesForAdmin(env: Env, opts: { limit?: number; before?: string; user?: string } = {}) {
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 100), 1), 500);
  const { results } = await env.CONTROL_DB
    .prepare(`${SELECT} WHERE (?1 IS NULL OR s.id < ?1) AND (?2 IS NULL OR s.holder_id = ?2 OR s.guest_id = ?2) ORDER BY s.id DESC LIMIT ?3`)
    .bind(opts.before ?? null, opts.user ?? null, limit)
    .all<ShareRow>();
  return {
    shares: results.map((s) => ({
      id: s.id, scope: s.scope, kind: s.kind, purpose: s.purpose, holder: { id: s.holder_id, name: s.holder_name }, guest: { id: s.guest_id, name: s.guest_name },
      ...dates(s), createdAt: iso(s.created_at), endedAt: s.ended_at === null ? null : iso(s.ended_at), endedBy: s.ended_by,
    })),
    next: results.length === limit ? (results.at(-1)?.id ?? null) : null,
  };
}
