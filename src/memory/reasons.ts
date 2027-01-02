// SPDX-License-Identifier: MIT
//
// What a decision rests on: its reasons, and the question to the person when one of them changes.

import { atomPath } from "../atom-path";
import { isAtomId } from "../atom-store";
import { HANDLE_TTL_MS, wallOf, WINDOW_MS, type Tracked } from "../walls";
import { can, type Client } from "../scopes";
import { newId } from "../ids";
import { visible } from "../visible";
import { keywordCoverage, keywordTerms } from "../recall";
import type { ReasonAnswer } from "./types";
import { ForbiddenError, MAX_REASONS, type ReasonEffects, sameText } from "./shared";
import { Part } from "./part";

const SYSTEM_REASONS = "system:reasons";
/** Notes proposed as reasons to an agent that remembers a decision without any. */
const PROPOSED_REASONS = 5;
/** The newest touches looked through for the notes a conversation was given. */
const PROPOSE_TOUCHES = 2000;

export class Reasons extends Part {
  //
  // A decision keeps what it rests on as links of kind `supports`, from the reason to the decision.
  // When a reason is replaced or forgotten, the write that does it also puts one question in the
  // journal. No model is involved. Whether a replaced reason needs an answer is read from the links:
  // it does until its current version supports the decision too, which is what Keep records.

  /** The notes named as reasons, each as the note it lives on in when it was merged. Throws for one the client cannot read. */
  reasonIds(client: Client, ids: string[], decision?: string): string[] {
    if (ids.length > MAX_REASONS) throw new Error(`reasons must be at most ${MAX_REASONS} notes`);
    const out = new Set<string>();
    for (const given of ids) {
      // Recall hands out the atom in place of the note it speaks for: the reason is that note.
      const id = this.memory.notes.mergedInto(isAtomId(given) ? (this.memory.atoms.noteOf(given) ?? given) : given);
      const scope = this.sql.exec("SELECT scope FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0]?.scope;
      if (scope == null || !can(client, "read", String(scope))) throw new Error(`reasons must be ids of notes in this memory: ${given.slice(0, 64)}`);
      if (id === decision) throw new Error("reasons must be other notes than the decision itself");
      out.add(id);
    }
    return [...out];
  }

  /**
   * The notes this conversation was given lately that share most words with a decision, as
   * proposals for its reasons. With a conversation handle only that conversation's reads count:
   * others of the same connector stay out. Without one, what the connector was given within
   * WINDOW_MS counts, and no note from behind another wall than the decision's. Read from the
   * touch log, no model involved.
   */
  givenNotes(client: Client, track: Tracked, scope: string, decision: string, now: number): { id: string; content: string }[] {
    const terms = keywordTerms(decision);
    const walls = this.memory.projectWalls.walls();
    const wall = wallOf(scope, walls);
    const [session, since] = track.conversation ? [track.conversation, now - HANDLE_TTL_MS] : [null, now - WINDOW_MS];
    return this.sql
      .exec(
        `SELECT i.id, i.content, i.scope, MAX(t.seq) AS last FROM (SELECT * FROM touches ORDER BY seq DESC LIMIT ?1) t
         JOIN items i ON i.id = COALESCE((SELECT n.id FROM atom_links l JOIN items n ON n.id = l.dst AND n.status IN ('active', 'disputed')
           WHERE l.src = t.item_id AND l.rel = 'source' AND l.set_by = 'server' LIMIT 1), t.item_id) AND i.kind = 'note' AND i.status IN ('active', 'disputed')
         WHERE t.kind = 'read' AND t.client_id = ?2 AND t.at > ?3 AND (?4 IS NULL OR t.session = ?4)
         GROUP BY i.id ORDER BY last DESC`,
        PROPOSE_TOUCHES, client.id, since, session,
      )
      .toArray()
      .filter((r) => can(client, "read", String(r.scope)) && [null, wall].includes(wallOf(String(r.scope), walls)))
      .filter((r) => !sameText(r.content, decision))
      .map((r) => ({ id: String(r.id), content: String(r.content), shared: keywordCoverage(terms, String(r.content)) }))
      .filter((r) => r.shared > 0)
      .sort((a, b) => b.shared - a.shared)
      .slice(0, PROPOSED_REASONS)
      .map(({ id, content }) => ({ id, content }));
  }

  /** Sets what a decision rests on. Reasons the client cannot read stay as they are. Null when there is no such note. */
  setReasons(client: Client, id: string, reasons: string[]): { id: string; reasons: string[] } | null {
    this.memory.userId(client);
    const row = this.sql.exec("SELECT scope, note_kind, status FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
    if (!row || !can(client, "read", String(row.scope))) return null;
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    if (row.note_kind !== "decision") throw new Error("kind must be decision for a note with reasons");
    if (row.status === "superseded") throw new Error("the decision must be current: it was replaced");
    const next = this.reasonIds(client, reasons, id);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const had = this.sql
        .exec("SELECT l.src, i.scope FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND l.kind = 'supports'", id)
        .toArray()
        .filter((r) => can(client, "read", String(r.scope)))
        .map((r) => String(r.src));
      const gone = new Set(had.filter((r) => !next.includes(r)));
      for (const r of had) {
        // An earlier version of a reason that is taken out goes with it.
        if (gone.has(r) || gone.has(this.memory.notes.latest(r))) this.sql.exec("DELETE FROM links WHERE src = ? AND dst = ? AND kind = 'supports'", r, id);
      }
      for (const r of next) if (!gone.has(this.memory.notes.latest(r))) this.memory.notes.link(r, id, "supports", 1, now);
      this.askAboutReasons(id, now);
      this.memory.audit(client, "reasons.set", { id, reasons: next });
    });
    return { id, reasons: this.reasonsOf(id).map((r) => r.id).filter((r) => can(client, "read", this.memory.notes.scopeOf(r) ?? "")) };
  }

  /** What a decision rests on, in the order it was given. */
  reasonsOf(decision: string): { id: string; replaced: boolean }[] {
    return this.sql
      .exec("SELECT l.src, i.status FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND l.kind = 'supports' ORDER BY l.created_at, l.rowid", decision)
      .toArray()
      .map((r) => ({ id: String(r.src), replaced: r.status === "superseded" }));
  }

  /** What the explorer shows on a decision: its reasons and the open questions about them. */
  decisionCard(client: Client, id: string, decision: boolean) {
    const note = (other: string) => {
      const r = this.sql.exec("SELECT content, scope, status FROM items WHERE id = ?", other).toArray()[0];
      return r && can(client, "read", String(r.scope)) ? { id: other, content: String(r.content), scope: String(r.scope), status: String(r.status) } : null;
    };
    const present = <T>(v: T | null): v is T => v !== null;
    const held = this.reasonsOf(id);
    if (!decision && !held.length) return {};
    const reasons = held
      .map((r) => {
        const n = note(r.id);
        // `earlier`: a version of a reason the decision was kept with; its current version is listed too.
        return n && { ...n, earlier: r.replaced && held.some((x) => x.id === this.memory.notes.latest(r.id)) };
      })
      .filter(present);
    const questions = this.sql
      .exec("SELECT * FROM dream_changes WHERE note = ? AND action = 'reason' AND state = 'asked' ORDER BY seq", id)
      .toArray()
      .filter((c) => this.reasonReadable(client, c))
      .map((c) => this.memory.journal.journalRow(client, c));
    return { reasons, questions };
  }

  /** How the claim of a note came about, by the atom beside it. Reasons the note itself is kept with stand on its card already. */
  notePath(client: Client, id: string) {
    if (!this.memory.writes.atomsOn) return {};
    const reasons = this.reasonsOf(id).map((r) => r.id);
    return { path: atomPath(this.sql, [id, ...this.memory.atoms.ofNotes([id])], (s) => can(client, "read", s), [...reasons, ...this.memory.atoms.ofNotes(reasons)]) };
  }

  /** What the journal knows about how this note changed: answers to a changed reason, for the old and the new decision, and what dreaming replaced it for. Oldest first. */
  trail(client: Client, id: string) {
    return this.sql
      .exec(
        `SELECT * FROM dream_changes
         WHERE (action = 'reason' AND state IN ('accepted', 'declined')
                AND (note = ?1 OR (note IN (SELECT dst FROM links WHERE src = ?1 AND kind = 'supersedes') AND json_extract(detail, '$.made') = ?1)))
            OR (note = ?1 AND action IN ('merge', 'supersede') AND state = 'done' AND undone_at IS NULL)
         ORDER BY seq`,
        id,
      )
      .toArray()
      .filter((c) => can(client, "read", String(c.scope)) && this.reasonReadable(client, c))
      .map((c) => this.memory.journal.journalRow(client, c));
  }

  /** Replaced reasons of a decision whose current version is not a reason of it: these need an answer, one per current version. */
  private changedReasons(decision: string): { was: string; now: string }[] {
    const reasons = this.reasonsOf(decision);
    const known = new Set([decision, ...reasons.map((r) => r.id)]);
    const out: { was: string; now: string }[] = [];
    // Newest first: after a Keep the version it was kept with is the one that changed, not the first one.
    for (const r of reasons.reverse()) {
      if (!r.replaced) continue;
      const now = this.memory.notes.latest(r.id);
      if (known.has(now)) continue;
      known.add(now);
      out.push({ was: r.id, now });
    }
    return out.reverse();
  }

  /** Whether a question about a reason still stands. */
  reasonOpen(c: Record<string, SqlStorageValue>): boolean {
    const decision = this.sql.exec("SELECT status FROM items WHERE id = ?", String(c.note)).toArray()[0];
    if (!decision || decision.status === "superseded") return false;
    if (c.other == null) return true;
    const { was } = JSON.parse(String(c.detail)) as { was?: string };
    return this.changedReasons(String(c.note)).some((r) => r.was === was && r.now === c.other);
  }

  /** Whether the client may read the reasons a journal row names. Rows of dreaming stay inside one scope. */
  reasonReadable(client: Client, c: Record<string, SqlStorageValue>): boolean {
    if (c.action !== "reason") return true;
    const { scopes = [] } = JSON.parse(String(c.detail)) as { scopes?: string[] };
    if (!scopes.every((s) => can(client, "read", s))) return false;
    return (JSON.parse(String(c.refs)) as string[]).every((id) => {
      const scope = this.memory.notes.scopeOf(id);
      return scope === null || can(client, "read", scope);
    });
  }

  /**
   * Brings the questions about one decision in line with its reasons, inside the caller's
   * transaction: asks what is new, closes what no longer stands, and opens a closed question again
   * when an undo brought its cause back.
   */
  askAboutReasons(decision: string, now: number): void {
    const rows = this.sql.exec("SELECT * FROM dream_changes WHERE note = ? AND action = 'reason' AND state IN ('asked', 'expired')", decision).toArray();
    const asked = new Set<string>();
    for (const c of rows) {
      const open = this.reasonOpen(c);
      if (open && c.other != null) asked.add(String(c.other));
      const state = open ? "asked" : "expired";
      if (c.state !== state) this.sql.exec("UPDATE dream_changes SET state = ? WHERE seq = ?", state, c.seq);
    }
    const row = this.sql.exec("SELECT status FROM items WHERE id = ?", decision).toArray()[0];
    if (!row || row.status === "superseded") return;
    for (const r of this.changedReasons(decision)) if (!asked.has(r.now)) this.askOwner(decision, r, now);
  }

  /** One question in the journal: a reason of this decision was replaced, or forgotten (`changed` null). */
  private askOwner(decision: string, changed: { was: string; now: string } | null, now: number, scopes: string[] = []): void {
    const seq = Number(
      this.sql
        .exec(
          "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs, state) VALUES (?, NULL, 'reason', ?, ?, ?, NULL, NULL, ?, ?, 'asked') RETURNING seq",
          now, decision, changed?.now ?? null, this.memory.notes.scopeOf(decision) ?? "",
          // Ids only: the texts are read from the notes, so a forgotten one leaves nothing here.
          // The scopes a forgotten reason was in decide who may see the question (reasonReadable).
          JSON.stringify(changed ? { was: changed.was } : { scopes }),
          JSON.stringify(changed ? [decision, changed.was, changed.now] : [decision]),
        )
        .toArray()[0]!.seq,
    );
    this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'reason.ask', ?)", now, SYSTEM_REASONS, JSON.stringify({ change: seq, note: decision, ...(changed ?? {}) }));
  }

  /** Notes were replaced, merged or brought back: looks again at the decisions that rest on them, on an earlier version of them, or are them. */
  reasonsTouched(ids: string[], now: number): void {
    const decisions = new Set(ids);
    const queue = [...new Set(ids)];
    const seen = new Set(queue);
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      for (const d of this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'supports'", id).toArray()) decisions.add(String(d.dst));
      const earlier = this.sql.exec("SELECT dst AS id FROM links WHERE src = ?1 AND kind = 'supersedes' UNION SELECT src FROM links WHERE dst = ?1 AND kind = 'merged_into'", id).toArray();
      for (const e of earlier) {
        if (seen.has(String(e.id))) continue;
        seen.add(String(e.id));
        queue.push(String(e.id));
      }
    }
    for (const d of decisions) this.askAboutReasons(d, now);
  }

  /**
   * Decisions that lose a reason when these notes are deleted. Not when only an earlier version goes
   * and the person already kept the decision with the current one.
   */
  decisionsLosing(ids: string[]): Map<string, Set<string>> {
    const list = JSON.stringify(ids);
    const out = new Map<string, Set<string>>();
    for (const l of this.sql.exec("SELECT l.src, l.dst, i.scope FROM links l JOIN items i ON i.id = l.src WHERE l.kind = 'supports' AND l.src IN (SELECT value FROM json_each(?1)) AND l.dst NOT IN (SELECT value FROM json_each(?1))", list).toArray()) {
      const decision = String(l.dst);
      if (this.laterReason(String(l.src), decision, ids)) continue;
      out.set(decision, (out.get(decision) ?? new Set()).add(String(l.scope)));
    }
    return out;
  }

  /** Whether a newer version of this reason, other than the ones left out, is a reason of the decision too. */
  private laterReason(reason: string, decision: string, without: string[]): boolean {
    let id = reason;
    for (const seen = new Set([id]); ; seen.add(id)) {
      const up = this.sql.exec("SELECT superseded_by AS id FROM items WHERE id = ? AND status = 'superseded'", id).toArray()[0]?.id;
      if (up == null || seen.has(String(up))) return false;
      id = String(up);
      if (!without.includes(id) && this.sql.exec("SELECT 1 FROM links WHERE src = ? AND dst = ? AND kind = 'supports'", id, decision).toArray().length) return true;
    }
  }

  /** The open question about forgotten reasons of a decision; there is at most one. */
  forgottenQuestion(decision: string): { seq: number; scopes: string[] } | null {
    const c = this.sql.exec("SELECT seq, detail FROM dream_changes WHERE note = ? AND action = 'reason' AND other IS NULL AND state = 'asked'", decision).toArray()[0];
    return c ? { seq: Number(c.seq), scopes: (JSON.parse(String(c.detail)) as { scopes?: string[] }).scopes ?? [] } : null;
  }

  /** Asks about forgotten reasons, or adds them to the question that is already open. */
  askAboutForgotten(decision: string, scopes: Iterable<string>, now: number): void {
    const open = this.forgottenQuestion(decision);
    if (!open) return this.askOwner(decision, null, now, [...scopes]);
    this.sql.exec("UPDATE dream_changes SET detail = ? WHERE seq = ?", JSON.stringify({ scopes: [...new Set([...open.scopes, ...scopes])] }), open.seq);
  }

  /** After a delete: asks about lost reasons, one open question per decision, and looks again at what the delete brought back. */
  settleReasons(effects: ReasonEffects, now: number): void {
    for (const [d, scopes] of effects.lost) {
      const live = this.sql.exec("SELECT 1 FROM items WHERE id = ? AND status != 'superseded'", d).toArray().length;
      if (live) this.askAboutForgotten(d, scopes, now);
    }
    if (effects.changed.size) this.reasonsTouched([...effects.changed], now);
  }

  /**
   * The person's answer to a changed reason. Keep: the decision stands, and rests on the current
   * version of the reason too. Revise: a new decision in the person's words takes its place, with
   * its reasons as they are now; decisions that rest on the old one are asked about in turn.
   */
  async answerReason(client: Client, seq: number, input: ReasonAnswer): Promise<{ answered: true; note: string } | { answered: false; why: string } | null> {
    this.memory.userId(client);
    const c = this.sql.exec("SELECT * FROM dream_changes WHERE seq = ?", seq).toArray()[0];
    if (!c || !can(client, "read", String(c.scope)) || !this.reasonReadable(client, c)) return null;
    if (!can(client, "write", String(c.scope))) throw new ForbiddenError(String(c.scope));
    if (c.action !== "reason") return { answered: false, why: "not a question about a reason" };
    if (c.state !== "asked") return { answered: false, why: "already answered" };
    const why = this.memory.journal.askBlocked(c);
    if (why) {
      this.sql.exec("UPDATE dream_changes SET state = 'expired' WHERE seq = ?", seq);
      return { answered: false, why };
    }
    const now = Date.now();
    const old = String(c.note);
    const answer = (state: "accepted" | "declined", made?: string) => {
      // The new decision is among the row's refs: forgetting it takes the row along.
      const detail = JSON.stringify({ ...(JSON.parse(String(c.detail)) as object), answered: now, ...(made ? { made } : {}) });
      const refs = JSON.stringify([...(JSON.parse(String(c.refs)) as string[]), ...(made ? [made] : [])]);
      this.sql.exec("UPDATE dream_changes SET state = ?, detail = ?, refs = ? WHERE seq = ?", state, detail, refs, seq);
      this.memory.audit(client, "reason.answer", { change: seq, answer: input.answer, note: old, ...(made ? { made } : {}) });
    };
    if (input.answer === "keep") {
      this.ctx.storage.transactionSync(() => {
        if (c.other != null) this.memory.notes.link(String(c.other), old, "supports", 1, now);
        answer("declined");
      });
      return { answered: true, note: old };
    }
    const content = visible(input.content).trim();
    if (!content) throw new Error("the revised decision is empty");
    if (sameText(content, String(this.sql.exec("SELECT content FROM items WHERE id = ?", old).toArray()[0]!.content))) return { answered: false, why: "the decision reads the same; keep it instead" };
    const id = newId();
    this.ctx.storage.transactionSync(() => {
      answer("accepted", id);
      this.memory.writes.replaceNote(client, old, id, content, now);
    });
    this.memory.jobs.queueRecords();
    await this.memory.jobs.kick();
    return { answered: true, note: id };
  }
}
