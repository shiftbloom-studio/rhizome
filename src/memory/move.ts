// SPDX-License-Identifier: MIT
//
// Moving a note out of a project into the profile, and taking that back. What belongs to a move is in src/move.ts.

import { settleInterim } from "../interim";
import { renameTopics } from "../map";
import { type Alike, alikeIn, liveMoves, type MoveDetail, planMove, rollupsOf, versionsOf } from "../move";
import { agentScope, can, type Client } from "../scopes";
import { DUPLICATE_SIMILARITY } from "../intel";
import { ForbiddenError, type ReasonEffects } from "./shared";
import { Part } from "./part";

export class Moves extends Part {
  /** What moving a note to the profile would do: how much goes, what is deleted, and what stays that says the same. */
  previewMove(client: Client, id: string) {
    this.memory.userId(client);
    const from = this.movable(client, id);
    if (typeof from !== "string") return from;
    const plan = planMove(this.sql, id, from, agentScope(client.agent));
    const leaving = plan.conversations.filter((c) => this.episodeScope(c.id) === from).map((c) => c.id);
    const others = Number(
      this.sql
        .exec(
          `SELECT COUNT(DISTINCT i.id) AS n FROM links l JOIN items i ON i.id = l.src
           WHERE l.kind = 'derived_from' AND l.dst IN (SELECT value FROM json_each(?1)) AND i.scope = ?2 AND i.status != 'superseded' AND i.id NOT IN (SELECT value FROM json_each(?3))`,
          JSON.stringify(leaving), from, JSON.stringify([...plan.notes, ...plan.rollups]),
        )
        .toArray()[0]?.n ?? 0,
    );
    const alike: Alike[] = alikeIn(this.sql, plan, from, DUPLICATE_SIMILARITY);
    return { from, notes: plan.notes.length, conversations: leaving.length, others, summaries: plan.rollups.length, alike };
  }

  /**
   * Moves a note from its project to the profile with everything that quotes it (src/move.ts), so
   * that whoever may read only the project finds nothing of it. Listed in the journal, where the
   * person can take it back.
   */
  async moveToProfile(client: Client, id: string) {
    this.memory.userId(client);
    const from = this.movable(client, id);
    if (typeof from !== "string") return from;
    const shelf = agentScope(client.agent);
    if (!can(client, "write", shelf)) throw new ForbiddenError(shelf);
    const now = Date.now();
    const plan = planMove(this.sql, id, from, shelf);
    const change = this.ctx.storage.transactionSync(() => {
      this.relocate(plan.notes, plan.rollups, from, "profile", now);
      for (const c of plan.conversations) this.placeEpisode(c.id, shelf, now);
      this.sql.exec("UPDATE atoms SET scope = 'profile' WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(plan.atoms));
      for (const a of plan.atoms) this.memory.atoms.unrelate(a);
      // In the profile fewer notes fade.
      for (const n of plan.notes) settleInterim(this.sql, n);
      this.sql.exec("UPDATE deliveries SET scope = 'profile' WHERE item_id IN (SELECT value FROM json_each(?))", JSON.stringify(plan.atoms));
      // The person decided where a held note or atom goes, so nothing is left to ask.
      const held = this.sql
        .exec(
          `UPDATE promotions SET state = CASE WHEN to_scope = 'profile' THEN 'released' ELSE 'dismissed' END, decided_at = ?
           WHERE state = 'held' AND item_id IN (SELECT value FROM json_each(?)) RETURNING seq`,
          now, JSON.stringify([...plan.notes, ...plan.atoms]),
        )
        .toArray()
        .map((r) => Number(r.seq));
      const move: MoveDetail = { from, conversations: plan.conversations, atoms: plan.atoms, held };
      const seq = Number(
        this.sql
          .exec(
            "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, NULL, 'move', ?, NULL, 'profile', NULL, NULL, ?, ?) RETURNING seq",
            now, id, JSON.stringify({ move }), JSON.stringify(plan.notes),
          )
          .toArray()[0]!.seq,
      );
      this.memory.audit(client, "note.move", {
        id, from, to: "profile", notes: plan.notes.length, conversations: plan.conversations.length, atoms: plan.atoms.length, summaries: plan.rollups.length, change: seq,
      });
      this.memory.notes.dropOrphanEntities();
      this.memory.thoughts.dropThoughts();
      return seq;
    });
    await this.memory.jobs.kick();
    return { id, from, to: "profile", notes: plan.notes.length, conversations: plan.conversations.length, change };
  }

  /** The project a note can be moved out of; null when there is no such note, `why` when it is in no project. */
  private movable(client: Client, id: string): string | { why: string } | null {
    const row = this.sql.exec("SELECT scope FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
    if (!row || !can(client, "read", String(row.scope))) return null;
    const scope = String(row.scope);
    if (!scope.startsWith("project:")) return { why: "only a note of a project can be moved to the profile" };
    for (const s of [scope, "profile"]) if (!can(client, "write", s)) throw new ForbiddenError(s);
    // What a colleague wrote stays in the project, also as an earlier wording or a merged duplicate: all of it would move along.
    const foreign = this.sql.exec("SELECT 1 FROM items WHERE author IS NOT NULL AND id IN (SELECT value FROM json_each(?)) LIMIT 1", JSON.stringify(versionsOf(this.sql, id, scope)));
    if (foreign.toArray().length) return { why: "only the person who wrote a note can move it to their profile" };
    return scope;
  }

  private episodeScope(id: string): string | null {
    const row = this.sql.exec("SELECT scope FROM episodes WHERE id = ?", id).toArray()[0];
    return row ? String(row.scope) : null;
  }

  /** Puts a conversation and its excerpts in another scope, in the caller's transaction. */
  private placeEpisode(id: string, scope: string, now: number): void {
    if (this.episodeScope(id) === scope) return;
    this.sql.exec("UPDATE episodes SET scope = ? WHERE id = ?", scope, id);
    this.sql.exec("UPDATE items SET scope = ? WHERE episode_id = ?", scope, id);
    this.sql.exec("UPDATE deliveries SET scope = ? WHERE item_id IN (SELECT id FROM items WHERE episode_id = ?)", scope, id);
    this.sql.exec("INSERT INTO outbox (op, item_id, created_at) SELECT 'upsert', id, ? FROM items WHERE episode_id = ? AND status != 'archived'", now, id);
  }

  /**
   * Puts all versions of a note in another scope and takes out of the old one what quotes them, in
   * the caller's transaction: summaries, the digest and journal rows that also name notes that stay.
   * Links to notes that stay hold ids only and are shown to nobody who cannot read both ends;
   * "similar" links are drawn again among the notes of the new scope.
   */
  private relocate(notes: string[], rollups: string[], from: string, to: string, now: number): void {
    const list = JSON.stringify(notes);
    const reasons: ReasonEffects = { lost: new Map(), changed: new Set() };
    for (const r of rollups) {
      this.memory.rollups.dropRollup(r, now, reasons);
      this.memory.journal.dropJournalOf(r);
    }
    this.memory.rollups.dropDigestsIn([from]);
    const touching = "EXISTS (SELECT 1 FROM json_each(dream_changes.refs) WHERE value IN (SELECT value FROM json_each(?1)))";
    const staying = "EXISTS (SELECT 1 FROM json_each(dream_changes.refs) WHERE value NOT IN (SELECT value FROM json_each(?1)))";
    // A question about a reason holds ids only and reads the texts from the notes (reasonReadable): it stays with its decision.
    this.sql.exec(`DELETE FROM dream_changes WHERE action NOT IN ('move', 'import', 'reason') AND ${touching} AND ${staying}`, list);
    this.sql.exec(`UPDATE dream_changes SET scope = ?2 WHERE action NOT IN ('move', 'import', 'reason') AND ${touching}`, list, to);
    this.sql.exec("UPDATE dream_changes SET scope = ?2 WHERE action = 'reason' AND note IN (SELECT value FROM json_each(?1))", list, to);
    this.sql.exec("DELETE FROM links WHERE kind = 'similar' AND src IN (SELECT value FROM json_each(?1)) AND dst NOT IN (SELECT value FROM json_each(?1))", list);
    this.sql.exec("DELETE FROM links WHERE kind = 'similar' AND dst IN (SELECT value FROM json_each(?1)) AND src NOT IN (SELECT value FROM json_each(?1))", list);
    const topics = this.sql.exec("SELECT DISTINCT topic FROM items WHERE id IN (SELECT value FROM json_each(?))", list).toArray().map((r) => String(r.topic));
    this.sql.exec(
      `UPDATE items SET scope = ?2, updated_at = CASE WHEN status = 'superseded' THEN updated_at ELSE ?3 END,
         topic = COALESCE((SELECT k.topic FROM mentions m JOIN map_topics k ON k.scope = ?2 AND k.topic = m.entity_id WHERE m.ref = items.id ORDER BY k.n DESC, k.topic LIMIT 1), '~')
       WHERE id IN (SELECT value FROM json_each(?1))`,
      list, to, now,
    );
    // The names on the old scope's cells came from these notes too.
    renameTopics(this.sql, from, topics, now);
    this.sql.exec("UPDATE deliveries SET scope = ?2 WHERE item_id IN (SELECT value FROM json_each(?1))", list, to);
    const near = this.memory.notes.neighbours();
    for (const id of notes) {
      // The vector index filters by scope: write the new scope there too.
      this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
      if (this.memory.notes.isActive(id)) this.memory.notes.linkSimilar(id, now, near);
    }
    this.memory.reasons.settleReasons(reasons, now);
  }

  /** Puts a moved note back in its project, with its conversations unless another moved note still needs them out of it. */
  async takeBackMove(client: Client, seq: number, move: MoveDetail, notes: string[]): Promise<{ undone: true }> {
    if (!can(client, "write", move.from)) throw new ForbiddenError(move.from);
    const now = Date.now();
    const shelf = agentScope(client.agent);
    this.ctx.storage.transactionSync(() => {
      const kept = new Set(liveMoves(this.sql, seq).flatMap((m) => m.conversations.map((c) => c.id)));
      this.relocate(notes, rollupsOf(this.sql, notes, "profile"), "profile", move.from, now);
      for (const c of move.conversations) if (!kept.has(c.id) && this.episodeScope(c.id) === shelf) this.placeEpisode(c.id, c.home, now);
      for (const a of move.atoms) if (this.memory.atoms.scopeOf(a) === "profile") this.memory.atoms.unrelate(a);
      this.sql.exec("UPDATE atoms SET scope = ? WHERE scope = 'profile' AND id IN (SELECT value FROM json_each(?))", move.from, JSON.stringify(move.atoms));
      this.sql.exec("UPDATE deliveries SET scope = ? WHERE scope = 'profile' AND item_id IN (SELECT value FROM json_each(?))", move.from, JSON.stringify(move.atoms));
      this.sql.exec("UPDATE promotions SET state = 'held', decided_at = NULL WHERE seq IN (SELECT value FROM json_each(?))", JSON.stringify(move.held));
      this.sql.exec("UPDATE dream_changes SET undone_at = ? WHERE seq = ?", now, seq);
      this.memory.audit(client, "dream.undo", { change: seq, action: "move", note: notes[0], to: move.from });
      this.memory.notes.dropOrphanEntities();
      this.memory.thoughts.dropThoughts();
    });
    await this.memory.jobs.kick();
    return { undone: true };
  }
}
