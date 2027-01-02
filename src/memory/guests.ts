// SPDX-License-Identifier: MIT
//
// What other people may see and write here: shares, guest reads and walks (src/guest.ts, src/walk.ts,
// docs/sharing.md).

import {
  entryAdmits,
  guestNote,
  guestNotes,
  guestOverview,
  guestSearch,
  guestView,
  keptPrivate,
  type GuestEntry,
  type GuestPass,
  type GuestRequest,
} from "../guest";
import { guestWalk, walkCounts, walkRecord, writeAsGuest, type GuestWrite, type WalkCounts, type WalkRecord, type Written } from "../walk";
import { scopeCell } from "../map";
import { isWallableScope } from "../walls";
import type { Client } from "../scopes";
import { loopsEnabled } from "../loops";
import { SYSTEM_REFLECTION, iso } from "./shared";
import { Part } from "./part";

export class Guests extends Part {
  /** Set while keepWithheld runs. */
  private keeping = false;

  /** Only the signed-in person opens or changes a share, never an agent of theirs: text in a conversation could talk one into it. */
  private requirePerson(client: Client): void {
    this.memory.userId(client);
    if (client.id !== `web:${client.userId}`) throw new Error("only the person can share a project, in the explorer");
  }

  /**
   * Runs a write that can cut a note loose from a held one: forgetting the held note, or undoing a merge or
   * a replacement. What was closed to guests because of that tie stays closed. Inside the caller's transaction.
   * A write inside another one is covered by the outer one: a deletion run would look once per conversation otherwise.
   */
  keepWithheld(write: () => void): void {
    if (this.keeping) return write();
    const hidden = () =>
      this.sql
        .exec("SELECT DISTINCT from_scope AS scope FROM promotions WHERE state IN ('held', 'released') UNION SELECT DISTINCT i.scope FROM withheld w CROSS JOIN items i ON i.id = w.item_id")
        .toArray()
        .flatMap((r) => guestView(this.sql, String(r.scope)).hidden);
    const before = hidden();
    this.keeping = true;
    try {
      write();
    } finally {
      this.keeping = false;
    }
    if (!before.length) return;
    const after = new Set(hidden());
    for (const id of before) if (!after.has(id)) this.sql.exec("INSERT OR IGNORE INTO withheld (item_id) SELECT id FROM items WHERE id = ?", id);
  }

  private guestEntry(share: string): GuestEntry | null {
    const r = this.sql.exec("SELECT * FROM guests WHERE share = ?", share).toArray()[0];
    if (!r) return null;
    return {
      share, guest: String(r.guest), scope: String(r.scope), startsAt: Number(r.starts_at), endsAt: Number(r.ends_at),
      endedAt: r.ended_at == null ? null : Number(r.ended_at),
    };
  }

  /** Puts a colleague on the guest list. False when the project does not exist here. Only projects: never the profile or an agent's scope. */
  openShare(client: Client, s: { share: string; guest: string; scope: string; startsAt: number; endsAt: number }): boolean {
    this.requirePerson(client);
    if (!isWallableScope(s.scope)) throw new Error("only a project can be shared");
    if (s.guest === client.userId || !Number.isSafeInteger(s.startsAt) || !Number.isSafeInteger(s.endsAt)) throw new Error("this share is not valid");
    if (!this.sql.exec("SELECT 1 FROM items WHERE scope = ? AND kind = 'note' LIMIT 1", s.scope).toArray().length) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO guests (share, guest, scope, starts_at, ends_at) VALUES (?, ?, ?, ?, ?)", s.share, s.guest, s.scope, s.startsAt, s.endsAt);
      this.memory.audit(client, "share.open", { share: s.share, guest: s.guest, scope: s.scope, from: iso(s.startsAt), until: iso(s.endsAt) });
    });
    return true;
  }

  /** A new end date. False when the share is over or was never here. */
  changeShare(client: Client, share: string, endsAt: number): boolean {
    this.requirePerson(client);
    const e = this.guestEntry(share);
    if (!e || e.endedAt !== null || e.endsAt <= Date.now() || !Number.isSafeInteger(endsAt)) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE guests SET ends_at = ? WHERE share = ?", endsAt, share);
      this.memory.audit(client, "share.change", { share, until: iso(endsAt) });
    });
    return true;
  }

  /** Ends a share for good. `by` is user:<id> or admin:<id>; ending can only take access away, so the gateway's check of who asks is enough. */
  endShare(holder: string, share: string, by: string): boolean {
    this.memory.wiper.ownedBy(holder);
    const e = this.guestEntry(share);
    if (!e || e.endedAt !== null) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE guests SET ended_at = ? WHERE share = ?", Date.now(), share);
      this.memory.audit({ id: by === `user:${holder}` ? `web:${holder}` : by === `user:${e.guest}` ? `guest:${e.guest}` : by }, "share.end", { share });
    });
    return true;
  }

  /**
   * The one way into this memory for somebody else. The gateway has found the share in the control database;
   * here this memory's own entry has to say the same, for this reader, right now. Null for everything else.
   * Every read of a guest writes one audit row and changes nothing besides (writing is guestWrite). Runs without a pause, so a share
   * that ends cannot end in the middle of it.
   */
  guestRead(pass: GuestPass, req: GuestRequest): Record<string, unknown> | null {
    if (this.memory.flagEnv().SHARING !== "on" || this.memory.wiper.wiping || this.memory.meta("user_id") !== pass.holder) return null;
    const e = this.guestEntry(pass.share);
    if (!e || !isWallableScope(e.scope) || !entryAdmits(e, pass, Date.now())) return null;
    const view = guestView(this.sql, e.scope);
    let res: Record<string, unknown> | null = null;
    // Ids and counts only. What was asked for but is not there is not repeated here, and neither are search words.
    let seen: Record<string, unknown> = {};
    if (req.kind === "overview") {
      const o = guestOverview(this.sql, view, { loops: loopsEnabled(this.memory.flagEnv()), summaryBy: SYSTEM_REFLECTION });
      res = o;
      seen = { n: o.notes };
    } else if (req.kind === "notes") {
      const p = guestNotes(this.sql, view, req);
      res = p;
      seen = p ? { cell: p.cell, n: p.notes.length } : { n: 0 };
    } else if (req.kind === "note") {
      const n = guestNote(this.sql, view, req.id);
      res = n;
      seen = n ? { id: n.id, n: 1 } : { n: 0 };
    } else if (req.kind === "search") {
      const f = guestSearch(this.sql, view, req);
      res = f;
      seen = { n: f.notes.length };
    } else if (req.kind === "walk") {
      const w = guestWalk(this.sql, view, e.share, req, pass.reader === pass.holder);
      res = w;
      seen = { n: w.stops.length };
    } else return null;
    if (pass.reader !== pass.holder) this.memory.audit({ id: `guest:${e.guest}` }, `guest.${req.kind}`, { share: e.share, ...seen });
    return res;
  }

  /**
   * The one way for somebody else to write here, and only the marks of the handover walk (src/walk.ts): the colleague
   * the share names, while it stands. The holder looking at their own share writes nothing.
   */
  guestWrite(pass: GuestPass, req: GuestWrite): Written | null {
    if (this.memory.flagEnv().SHARING !== "on" || this.memory.wiper.wiping || this.memory.meta("user_id") !== pass.holder || pass.reader === pass.holder) return null;
    const now = Date.now();
    const e = this.guestEntry(pass.share);
    if (!e || !isWallableScope(e.scope) || !entryAdmits(e, pass, now)) return null;
    return this.ctx.storage.transactionSync(() => {
      const res = writeAsGuest(this.sql, guestView(this.sql, e.scope), e.share, req, now);
      if (res) this.memory.audit({ id: `guest:${e.guest}` }, "walk.mark", { share: e.share, id: req.id, mark: req.mark });
      return res;
    });
  }

  /** For the holder: how far each running handover is. */
  walks(client: Client): Record<string, WalkCounts> {
    this.requirePerson(client);
    const running = this.sql.exec("SELECT share, scope FROM guests WHERE ended_at IS NULL AND ends_at > ?", Date.now()).toArray();
    const views = new Map([...new Set(running.map((r) => String(r.scope)))].map((s) => [s, guestView(this.sql, s)] as const));
    return Object.fromEntries(running.map((r) => [String(r.share), walkCounts(this.sql, views.get(String(r.scope))!, String(r.share))]));
  }

  /** For the holder: what became of a handover that is over, as of its end. `ended` is the end in the control database; the earlier one counts. */
  shareRecord(client: Client, share: string, ended: number, cursor?: string): WalkRecord | null {
    this.requirePerson(client);
    const e = this.guestEntry(share);
    if (!e) return null;
    const end = Math.min(ended, e.endsAt, e.endedAt ?? ended);
    if (end <= e.startsAt || end > Date.now()) return null;
    return walkRecord(this.sql, guestView(this.sql, e.scope, end), share, end, cursor);
  }

  /**
   * What a colleague would see if this project were shared now, for the holder before they decide: built by the same
   * code a guest's read goes through. With it, as counts, what stays closed. Null when the project does not exist.
   */
  sharePreview(client: Client, scope: string, cursor?: string): Record<string, unknown> | null {
    this.requirePerson(client);
    if (!isWallableScope(scope)) return null;
    if (!this.sql.exec("SELECT 1 FROM items WHERE scope = ? AND kind = 'note' LIMIT 1", scope).toArray().length) return null;
    const view = guestView(this.sql, scope);
    const page = guestNotes(this.sql, view, { cell: scopeCell(scope), cursor });
    // In full: a list that cuts a long note would hide what the person is about to open.
    const list = (page?.notes ?? []).map((n) => ({ ...n, content: String(this.sql.exec("SELECT content FROM items WHERE id = ?", n.id).one().content) }));
    const { notes, summary, loops } = guestOverview(this.sql, view, { loops: loopsEnabled(this.memory.flagEnv()), summaryBy: SYSTEM_REFLECTION });
    return { scope, notes, summary, loops, list, next: page?.next ?? null, kept: keptPrivate(this.sql, view) };
  }

  /** What a colleague read through one share, for the holder: one line per day and thing, newest first. */
  shareActivity(client: Client, share: string): { day: string; at: string; what: string; times: number; notes: number; id: string | null; label: string | null }[] {
    this.requirePerson(client);
    return this.sql
      .exec(
        `SELECT date(a.at / 1000, 'unixepoch') AS day, MAX(a.at) AS at, substr(a.action, 7) AS what, COUNT(*) AS times,
                MAX(json_extract(a.detail, '$.n')) AS notes, json_extract(a.detail, '$.id') AS id,
                COALESCE((SELECT i.content FROM items i WHERE i.id = json_extract(a.detail, '$.id')),
                         (SELECT c.label FROM map_cells c WHERE c.id = json_extract(a.detail, '$.cell') AND c.level > 0)) AS label
         FROM audit a WHERE substr(a.client_id, 1, 6) = 'guest:' AND substr(a.action, 1, 6) = 'guest.' AND json_extract(a.detail, '$.share') = ?
         GROUP BY day, what, id, json_extract(a.detail, '$.cell') ORDER BY at DESC LIMIT 200`,
        share,
      )
      .toArray()
      .map((r) => ({
        day: String(r.day), at: iso(Number(r.at)), what: String(r.what), times: Number(r.times), notes: Number(r.notes ?? 0),
        id: r.id == null ? null : String(r.id), label: r.label == null ? null : String(r.label).slice(0, 220),
      }));
  }

  /** Reads per share and UTC day, for the holder. The single reads are in the audit export. */
  shareReads(client: Client, shares: string[]): Record<string, { day: string; reads: number; last: string }[]> {
    this.memory.userId(client);
    const out: Record<string, { day: string; reads: number; last: string }[]> = {};
    for (const r of this.sql
      .exec(
        `SELECT json_extract(detail, '$.share') AS share, date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n, MAX(at) AS last FROM audit
         WHERE substr(client_id, 1, 6) = 'guest:' AND substr(action, 1, 6) = 'guest.' AND json_extract(detail, '$.share') IN (SELECT value FROM json_each(?))
         GROUP BY 1, 2 ORDER BY 2 DESC`,
        JSON.stringify(shares),
      )
      .toArray()) {
      (out[String(r.share)] ??= []).push({ day: String(r.day), reads: Number(r.n), last: iso(Number(r.last)) });
    }
    return out;
  }
}
