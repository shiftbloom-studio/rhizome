// SPDX-License-Identifier: MIT
//
// The dream journal: every change that was made to a memory on its own, the questions to the person, and
// taking a change back.

import { AtomRelations, type FoundRelation } from "../atom-relations";
import { isAtomId } from "../atom-store";
import { wordedFrom, type WordedFrom } from "../forget";
import { type MoveDetail, versionsOf } from "../move";
import { can, type Client } from "../scopes";
import type { Assistant } from "../importers";
import { CHECKLIST } from "../checklist";
import type { DreamAsk, DreamPlan } from "../dreaming";
import type { DreamAction } from "./types";
import { ForbiddenError, type ReasonEffects, SYSTEM_DREAMING, iso } from "./shared";
import { Part } from "./part";

/** Questions to the person that can be open at a time; dreaming asks no more until some are answered. */
const DREAM_ASK_OPEN = 20;

export class Journal extends Part {
  /** Questions of the journal that wait for the person: from dreaming, and about changed reasons. */
  openQuestions(): number {
    return this.sql.exec("SELECT * FROM dream_changes WHERE state = 'asked'").toArray().filter((c) => this.askBlocked(c) === null).length;
  }

  /** Journal rows that name a forgotten item go with it: a reason may quote the note. */
  dropJournalOf(id: string): void {
    this.sql.exec("DELETE FROM dream_changes WHERE EXISTS (SELECT 1 FROM json_each(dream_changes.refs) WHERE value = ?)", id);
  }

  /**
   * Takes out of a plan what the person undid before: an undone change is their answer, and
   * dreaming does not propose it again. Listed with what the guards turned down.
   */
  dropUndone(plan: DreamPlan, group: string[]): void {
    const undone = this.sql
      .exec(
        `SELECT action, note, other, detail FROM dream_changes c WHERE undone_at IS NOT NULL
           AND EXISTS (SELECT 1 FROM json_each(c.refs) WHERE value IN (SELECT value FROM json_each(?)))`,
        JSON.stringify([...group, ...plan.rollups.flatMap((u) => u.members)]),
      )
      .toArray();
    if (!undone.length) return;
    const pairs = (action: string) => new Set(undone.filter((r) => r.action === action).flatMap((r) => [`${r.note}|${r.other}`, `${r.other}|${r.note}`]));
    const single = (action: string) => new Set(undone.filter((r) => r.action === action).map((r) => String(r.note)));
    const said = (what: string) => plan.rejected.push(`${what}: undone by the person`);
    const merged = pairs("merge");
    for (const m of plan.merge) {
      m.drop = m.drop.filter((d) => {
        if (!merged.has(`${m.keep}|${d}`)) return true;
        said(`merge ${d} into ${m.keep}`);
        return false;
      });
    }
    plan.merge = plan.merge.filter((m) => m.drop.length);
    const replaced = pairs("supersede");
    plan.supersede = plan.supersede.filter((s) => !replaced.has(`${s.old}|${s.new}`) || (said(`supersede ${s.old} by ${s.new}`), false));
    const reworded = single("rewrite");
    plan.rewrite = plan.rewrite.filter((w) => !reworded.has(w.id) || (said(`rewrite ${w.id}`), false));
    const kinds = single("kind");
    plan.kind = plan.kind.filter((k) => !kinds.has(k.id) || (said(`kind ${k.id}`), false));
    // A rollup is the same one again when it shares two notes with one the person removed.
    const lists = undone.filter((r) => r.action === "rollup").map((r) => new Set(((JSON.parse(String(r.detail)) as { members?: string[] }).members ?? []).map(String)));
    plan.rollups = plan.rollups.filter((u) => !lists.some((l) => u.members.filter((id) => l.has(id)).length >= Math.min(2, u.members.length)) || (said("rollup"), false));
  }

  /** Why a question cannot be answered with yes any more, or null when it can. */
  askBlocked(c: Record<string, SqlStorageValue>): string | null {
    if (c.action === "reason") return this.memory.reasons.reasonOpen(c) ? null : "the notes have changed since the question was asked";
    // The guards judged the notes as they were when the question was asked: wording, trust and scope.
    const seen = (JSON.parse(String(c.detail)) as { seen?: Record<string, string> }).seen ?? {};
    for (const id of [c.note, c.other]) {
      if (id == null) continue;
      if (this.noteFace(String(id)) !== seen[String(id)]) return "the notes have changed since the question was asked";
    }
    return null;
  }

  /** What a question depends on in a note: null unless active and lasting, else its wording, trust and scope. */
  private noteFace(id: string): string | null {
    if (isAtomId(id)) {
      const scope = this.memory.atoms.scopeOf(id);
      const a = scope === null ? undefined : new AtomRelations(this.sql).current([id], scope)[0];
      return a ? JSON.stringify([a.claim, a.trust, a.scope]) : null;
    }
    const r = this.sql.exec("SELECT status, content, trust, scope, fades_at FROM items WHERE id = ?", id).toArray()[0];
    return r?.status === "active" && r.fades_at === null ? JSON.stringify([r.content, r.trust, r.scope]) : null;
  }

  /** Questions whose notes moved on, or were only interim, are no longer questions. */
  expireQuestions(): void {
    for (const c of this.sql.exec("SELECT * FROM dream_changes WHERE state = 'asked'").toArray()) {
      if (this.askBlocked(c)) this.sql.exec("UPDATE dream_changes SET state = 'expired' WHERE seq = ?", c.seq);
    }
  }

  /**
   * Keeps what dreaming may not decide by itself as questions to the person (journal rows in
   * state "asked"). Nothing is asked twice, whatever the answer was, nor what the person undid;
   * at most DREAM_ASK_OPEN questions are open at a time. Returns how many were added.
   */
  askPerson(asks: DreamAsk[], scope: string, model: string | null, now: number): number {
    if (!asks.length) return 0;
    this.expireQuestions();
    let open = Number(this.sql.exec("SELECT COUNT(*) AS n FROM dream_changes WHERE state = 'asked' AND action != 'reason'").toArray()[0]?.n ?? 0);
    let added = 0;
    for (const a of asks) {
      if (open >= DREAM_ASK_OPEN) break;
      const note = a.action === "merge" ? a.drop : a.action === "supersede" ? a.old : a.action === "relate" ? a.from : a.id;
      const other = a.action === "merge" ? a.keep : a.action === "supersede" ? a.new : a.action === "relate" ? a.to : null;
      const before = this.sql
        .exec(
          `SELECT 1 FROM dream_changes WHERE action = ?1 AND (state != 'done' OR undone_at IS NOT NULL) AND state != 'expired'
             AND ((note = ?2 AND other IS ?3) OR (note = ?3 AND other = ?2)) LIMIT 1`,
          a.action, note, other,
        )
        .toArray().length;
      if (before) continue;
      const seen = Object.fromEntries([note, ...(other ? [other] : [])].map((id) => [id, this.noteFace(id)]));
      if (Object.values(seen).some((v) => v === null)) continue;
      const seq = Number(
        this.sql
          .exec(
            "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'asked') RETURNING seq",
            now, this.memory.jobs.run?.seq ?? null, a.action, note, other, scope, a.why ?? null, model,
            JSON.stringify({ blocked: a.blocked, seen, ...(a.action === "rewrite" ? { content: a.content } : {}), ...(a.action === "relate" ? { rel: a.rel } : {}) }),
            JSON.stringify(other ? [note, other] : [note]),
          )
          .toArray()[0]!.seq,
      );
      // Ids only, like the rest of the log.
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.ask', ?)", now, SYSTEM_DREAMING, JSON.stringify({ change: seq, action: a.action, note, ...(other ? { other } : {}) }));
      open++;
      added++;
    }
    return added;
  }

  /**
   * The person's answer to a question of dreaming. Yes makes the change, with a journal row of
   * its own that can be undone like any other; no closes the question. Either way it is not asked again.
   */
  async answerDream(client: Client, seq: number, apply: boolean): Promise<{ answered: true; change?: number } | { answered: false; why: string } | null> {
    this.memory.userId(client);
    const c = this.sql.exec("SELECT * FROM dream_changes WHERE seq = ?", seq).toArray()[0];
    if (!c || !can(client, "read", String(c.scope))) return null;
    if (!can(client, "write", String(c.scope))) throw new ForbiddenError(String(c.scope));
    if (c.state !== "asked") return { answered: false, why: c.state === "done" ? "not a question" : "already answered" };
    if (c.action === "reason") return { answered: false, why: "a changed reason is answered with keep or revise" };
    const why = apply ? this.askBlocked(c) : null;
    if (why) {
      this.sql.exec("UPDATE dream_changes SET state = 'expired' WHERE seq = ?", seq);
      return { answered: false, why };
    }
    const now = Date.now();
    const note = String(c.note);
    const other = c.other == null ? "" : String(c.other);
    let change: number | undefined;
    if (apply && c.action === "relate") {
      const { rel } = JSON.parse(String(c.detail)) as { rel: FoundRelation };
      change = this.ctx.storage.transactionSync(() => this.memory.relations.relate({ from: note, to: other, rel, why: c.reason == null ? null : String(c.reason) }, String(c.scope), c.model == null ? null : String(c.model), now));
    } else if (apply) {
      const d = JSON.parse(String(c.detail)) as { content?: string };
      const reason = c.reason == null ? {} : { why: String(c.reason) };
      const plan: DreamPlan = { merge: [], supersede: [], rewrite: [], kind: [], rollups: [], rejected: [], ask: [] };
      if (c.action === "merge") plan.merge.push({ keep: other, drop: [note], ...reason });
      else if (c.action === "supersede") plan.supersede.push({ old: note, new: other, ...reason });
      else plan.rewrite.push({ id: note, content: String(d.content ?? ""), ...reason });
      const made = this.memory.dreaming.applyDream(plan, other ? [note, other] : [note], String(c.scope), String(c.model ?? ""), now);
      if (made.merged + made.superseded + made.rewritten === 0) {
        this.sql.exec("UPDATE dream_changes SET state = 'expired' WHERE seq = ?", seq);
        return { answered: false, why: "the notes have changed since the question was asked" };
      }
      change = Number(this.sql.exec("SELECT MAX(seq) AS seq FROM dream_changes WHERE state = 'done' AND note = ? AND action = ?", note, c.action).toArray()[0]?.seq);
    }
    this.sql.exec("UPDATE dream_changes SET state = ?, detail = json_set(detail, '$.answered', ?) WHERE seq = ?", apply ? "accepted" : "declined", now, seq);
    this.memory.audit(client, "dream.answer", { change: seq, action: c.action, apply, ...(change ? { made: change } : {}) });
    if (apply) {
      this.memory.jobs.queueRecords();
      await this.memory.jobs.kick();
    }
    return { answered: true, ...(change ? { change } : {}) };
  }

  /** Why a change cannot be undone any more, or null when it can. */
  private undoBlocked(c: Record<string, SqlStorageValue>): string | null {
    if (c.state !== "done") return "not a change";
    if (c.undone_at != null) return "already undone";
    if (c.action === "import") return null;
    if (c.action === "relate") {
      const { rel } = JSON.parse(String(c.detail)) as { rel: string };
      const link = this.sql.exec("SELECT set_by FROM atom_links WHERE src = ? AND dst = ? AND rel = ?", c.note, c.other, rel).toArray()[0];
      return !link ? "the link is gone" : link.set_by === "dreaming" ? null : "an agent has recorded the same link since";
    }
    const item = (id: unknown) => this.sql.exec("SELECT status, superseded_by, note_kind FROM items WHERE id = ?", String(id)).toArray()[0];
    const note = item(c.note);
    if (!note) return "the note is gone";
    if (c.action === "move") {
      const moved = JSON.parse(String(c.refs)) as string[];
      if (this.memory.dreaming.countIn("profile", moved) < moved.length) return "the note has changed since";
      return versionsOf(this.sql, String(c.note), "profile").every((id) => moved.includes(id)) ? null : "the note has a newer version or was merged with another since";
    }
    if (c.action === "merge" || c.action === "supersede") {
      if (note.status !== "superseded" || note.superseded_by !== c.other) return "the note has changed since";
      if (item(c.other)?.status !== "active") return c.action === "merge" ? "the note it was merged into has changed since" : "the note that replaced it has changed since";
      return null;
    }
    if (note.status !== "active") return c.action !== "rollup" ? "the note has changed since" : note.superseded_by == null ? "a note it lists has been replaced since" : "another rollup took its place; undo that one first";
    if (c.action === "rewrite") {
      if (!item(c.other)) return "the earlier wording is gone";
      if (this.sql.exec("SELECT 1 FROM dream_changes WHERE note = ? AND action = 'rewrite' AND state = 'done' AND undone_at IS NULL AND seq > ?", c.note, c.seq).toArray().length) {
        return "the note was reworded again; undo that change first";
      }
      const was = JSON.parse(String(c.detail)) as Partial<WordedFrom>;
      const now = wordedFrom(this.sql, String(c.note));
      // The earlier wording would then stand for a source that never said it.
      const since = was.from
        ? (now.direct && !was.direct) || now.from.some((e) => !was.from!.includes(e))
        : this.sql.exec("SELECT 1 FROM episodes WHERE id IN (SELECT value FROM json_each(?)) AND created_at > ?", JSON.stringify(now.from), c.at!).toArray().length > 0;
      if (since) return "the new wording has been said since";
    }
    if (c.action === "kind" && note.note_kind !== (JSON.parse(String(c.detail)) as { after?: string }).after) return "the kind has changed since";
    return null;
  }

  /**
   * The dream journal for the explorer: what dreaming changed, why (the model's words), the
   * text before and after, and whether it can still be undone. Newest first, an answered question
   * at the time of its answer; `before` (the seq of the last row seen) pages.
   */
  dreams(client: Client, limit = 50, before?: number) {
    this.memory.userId(client);
    const n = Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 50, 1), 200);
    return this.sql
      .exec(
        `WITH rows AS (SELECT *, COALESCE(json_extract(detail, '$.answered'), at) AS happened FROM dream_changes WHERE action != ?2)
         SELECT * FROM rows
         WHERE ?1 IS NULL OR (happened, seq) < (SELECT happened, seq FROM rows WHERE seq = ?1)
            OR (seq < ?1 AND NOT EXISTS (SELECT 1 FROM rows WHERE seq = ?1))
         ORDER BY happened DESC, seq DESC`,
        before !== undefined && Number.isFinite(before) ? before : null, CHECKLIST,
      )
      .toArray()
      .filter((c) => can(client, "read", String(c.scope)) && this.memory.reasons.reasonReadable(client, c))
      .slice(0, n)
      .map((c) => this.journalRow(client, c));
  }

  /** Every question the person can still answer, newest first: the ones `stats.questions` counts. */
  questions(client: Client) {
    this.memory.userId(client);
    return this.sql
      .exec("SELECT * FROM dream_changes WHERE state = 'asked' ORDER BY seq DESC")
      .toArray()
      .filter((c) => can(client, "read", String(c.scope)) && this.memory.reasons.reasonReadable(client, c) && this.askBlocked(c) === null)
      .map((c) => this.journalRow(client, c));
  }

  /** One journal row as the explorer shows it, with the texts read from the notes. */
  journalRow(client: Client, c: Record<string, SqlStorageValue>) {
    const text = (id: unknown) => {
      const r = id == null ? undefined : this.sql.exec(isAtomId(String(id)) ? "SELECT claim AS content FROM atoms WHERE id = ?" : "SELECT content FROM items WHERE id = ?", String(id)).toArray()[0];
      return r ? String(r.content) : null;
    };
    const d = JSON.parse(String(c.detail)) as {
      before?: string; after?: string; members?: string[]; reworded?: string; blocked?: string; content?: string; was?: string; answered?: number; made?: string; rel?: string;
      import?: { name: string; from?: Assistant; files: number; added: number; skipped: number; kept?: number }; move?: MoveDetail;
    };
    const question = c.state !== "done";
    const rewrite = c.action === "rewrite" && !question;
    const kind = c.action === "kind";
    const blocked = this.undoBlocked(c);
    // An undone rewrite: the note has its earlier wording again, and the row kept the one taken back.
    const tookBack = rewrite && c.undone_at != null;
    return {
      seq: Number(c.seq), at: iso(c.at), run: c.run == null ? null : Number(c.run), action: String(c.action) as DreamAction,
      note: String(c.note), other: c.other == null ? null : String(c.other), scope: String(c.scope),
      reason: c.reason == null ? null : String(c.reason), model: c.model == null ? null : String(c.model),
      before: kind ? (d.before ?? null) : c.action === "rollup" ? null : c.action === "reason" ? text(d.was) : text(rewrite && !tookBack ? c.other : c.note),
      after: kind ? (d.after ?? null) : tookBack ? (d.reworded ?? null) : question && c.action === "rewrite" ? (d.content ?? null) : text(rewrite || c.action === "rollup" ? c.note : c.other),
      // done: a change that was made. asked: dreaming wants the person's yes or no (answerDream),
      // and `blocked` says why it did not decide by itself. accepted, declined, expired: closed questions.
      state: String(c.state) as "done" | "asked" | "accepted" | "declined" | "expired",
      ...(d.blocked ? { blocked: d.blocked } : {}),
      can_answer: c.state === "asked" && this.askBlocked(c) === null && can(client, "write", String(c.scope)),
      // A changed reason: `note` is the decision, `was` the reason as the decision had it and `other`
      // what replaced it. Both are missing when the reason was forgotten.
      // Answered with other words: `made` is the new decision and `revised` its text.
      ...(c.action === "reason" ? { decision: text(c.note), ...(d.was ? { was: d.was } : {}), ...(d.made ? { made: d.made, revised: text(d.made) } : {}) } : {}),
      ...(d.answered ? { answered_at: iso(d.answered) } : {}),
      ...(d.members ? { members: d.members } : {}),
      // Two atoms: `note` stands in this relation to `other`.
      ...(d.rel ? { relation: d.rel } : {}),
      ...(d.import ? { import: d.import } : {}),
      ...(d.move ? { move: { from: d.move.from, conversations: d.move.conversations.length } } : {}),
      undone_at: c.undone_at == null ? null : iso(c.undone_at),
      can_undo: blocked === null && can(client, "write", String(c.scope)),
      ...(blocked !== null && !question && c.undone_at == null ? { undo_blocked: blocked } : {}),
    };
  }

  /**
   * Undoes one change of the dream journal: the notes are as they were before it, and dreaming
   * does not propose it again (dropUndone). Only while the notes are still as the change left
   * them; otherwise it says what stands in the way.
   */
  async undoDream(client: Client, seq: number): Promise<{ undone: true } | { undone: false; why: string } | { undone: false; left: number } | null> {
    this.memory.userId(client);
    const c = this.sql.exec("SELECT * FROM dream_changes WHERE seq = ?", seq).toArray()[0];
    if (!c || !can(client, "read", String(c.scope))) return null;
    if (!can(client, "write", String(c.scope))) throw new ForbiddenError(String(c.scope));
    const why = this.undoBlocked(c);
    if (why) return { undone: false, why };
    if (c.action === "import") return this.memory.imports.takeBackImport(client, seq, String(c.scope));
    if (c.action === "move") return this.memory.moves.takeBackMove(client, seq, (JSON.parse(String(c.detail)) as { move: MoveDetail }).move, JSON.parse(String(c.refs)) as string[]);
    const now = Date.now();
    const note = String(c.note);
    const other = c.other == null ? "" : String(c.other);
    const d = JSON.parse(String(c.detail)) as { valid_to?: number | null; expired_at?: number | null; before?: string; rel?: string };
    const index = (id: string) => this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
    this.ctx.storage.transactionSync(() => this.memory.guests.keepWithheld(() => {
      if (c.action === "merge") {
        // The duplicate is a note of its own again, with what the merge moved to the kept note.
        this.sql.exec("UPDATE items SET status = 'active', superseded_by = NULL, valid_to = own_end, own_end = NULL, expired_at = NULL, updated_at = ? WHERE id = ?", now, note);
        this.memory.forgetting.unmerge(c, other, now);
        this.memory.notes.rescore(note, now);
        this.memory.extraction.refreshFactKeys(note);
        this.memory.extraction.refreshFactKeys(other);
        index(note);
      } else if (c.action === "supersede") {
        this.sql.exec(
          "UPDATE items SET status = 'active', superseded_by = NULL, valid_to = ?, own_end = NULL, expired_at = ?, updated_at = ? WHERE id = ?",
          d.valid_to ?? null, d.expired_at ?? null, now, note,
        );
        this.sql.exec("DELETE FROM links WHERE src = ? AND dst = ? AND kind = 'supersedes'", other, note);
        this.memory.setMeta("rollups_due", "1");
        this.memory.extraction.refreshFactKeys(note);
        index(note);
      } else if (c.action === "rewrite") {
        // The earlier wording is the note's text again, and its kept copy goes. The journal keeps
        // the wording that was taken back, so the row still shows both; forget deletes it with the note.
        const reworded = String(this.sql.exec("SELECT content FROM items WHERE id = ?", note).toArray()[0]!.content);
        this.sql.exec("UPDATE dream_changes SET detail = ? WHERE seq = ?", JSON.stringify({ ...d, reworded }), seq);
        this.sql.exec("UPDATE items SET (content, known_from) = (SELECT content, known_from FROM items WHERE id = ?), updated_at = ? WHERE id = ?", other, now, note);
        this.memory.notes.dropDerived(other);
        this.sql.exec("DELETE FROM items WHERE id = ?", other);
        this.sql.exec("DELETE FROM embeddings WHERE item_id = ?", note);
        this.memory.extraction.refreshFactKeys(note);
        index(note);
      } else if (c.action === "kind") {
        this.sql.exec("UPDATE items SET note_kind = ?, updated_at = ? WHERE id = ?", d.before ?? "note", now, note);
      } else if (c.action === "rollup") {
        const reasons: ReasonEffects = { lost: new Map(), changed: new Set() };
        this.memory.rollups.dropRollup(note, now, reasons);
        this.memory.reasons.settleReasons(reasons, now);
      } else if (c.action === "relate") {
        this.sql.exec("DELETE FROM atom_links WHERE src = ? AND dst = ? AND rel = ? AND set_by = 'dreaming'", note, other, d.rel ?? "");
      }
      if (c.action === "merge" || c.action === "supersede") this.memory.reasons.reasonsTouched([note, other], now);
      this.sql.exec("UPDATE dream_changes SET undone_at = ? WHERE seq = ?", now, seq);
      // Ids only, like the rest of the log.
      this.memory.audit(client, "dream.undo", { change: seq, action: c.action, note, ...(other ? { other } : {}) });
    }));
    this.memory.jobs.queueRecords();
    await this.memory.jobs.kick();
    return { undone: true };
  }
}
