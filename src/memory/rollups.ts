// SPDX-License-Identifier: MIT
//
// Summaries that dreaming writes over several notes: taken out of use or dropped when a note they list
// changes or goes.

import type { Wording } from "../forget";
import { rollupChanges } from "../rollups";
import { type Dropped, type ReasonEffects, SYSTEM_DREAMING, SYSTEM_REFLECTION } from "./shared";
import { Part } from "./part";

export class Rollups extends Part {
  /**
   * Deletes the blocks reflection wrote in these scopes and their earlier values: a digest quotes
   * the notes it was written from. Blocks a person or an agent wrote stay. The next reflection
   * writes the digest again from the notes that are left.
   * Every reflection block in the scope goes, also digests the forgotten note was not part of:
   * that is fine, since the next reflection rebuilds them.
   */
  dropDigestsIn(scopes: string[]): void {
    for (const scope of scopes) {
      this.sql.exec("DELETE FROM block_versions WHERE scope = ? AND updated_by = ?", scope, SYSTEM_REFLECTION);
      this.sql.exec("DELETE FROM blocks WHERE scope = ? AND updated_by = ?", scope, SYSTEM_REFLECTION);
      const prefix = `digest:${scope}:`;
      this.sql.exec("DELETE FROM meta WHERE substr(key, 1, ?) = ?", prefix.length, prefix);
    }
  }

  /**
   * Takes rollups out of use that list a note which was replaced since, and brings back the ones that
   * are right again (src/rollups.ts). No model is asked. Runs when something was replaced or brought
   * back, and once after the upgrade. Returns the notes dreaming should read again.
   */
  settleRollups(): string[] {
    if (this.memory.meta("rollups_due") === "0") return [];
    const now = Date.now();
    const again = new Set<string>();
    this.ctx.storage.transactionSync(() => {
      const { retire, restore } = rollupChanges(this.sql);
      const log = (action: string, detail: unknown) =>
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, ?, ?)", now, SYSTEM_DREAMING, action, JSON.stringify(detail));
      for (const r of retire) {
        this.sql.exec("UPDATE items SET status = 'superseded', superseded_by = NULL, valid_to = ?, expired_at = ?, updated_at = ? WHERE id = ?", r.ended, now, now, r.id);
        for (const id of r.again) again.add(id);
        log("dream.retire", { id: r.id, replaced: r.replaced });
      }
      for (const { id, instead, again: beside } of restore) {
        for (const note of beside) again.add(note);
        this.sql.exec("UPDATE items SET status = 'active', valid_to = NULL, expired_at = NULL, updated_at = ? WHERE id = ?", now, id);
        for (const other of instead) this.memory.notes.supersede(other, id, now, false);
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
        log("dream.restore", { id, instead });
      }
      this.memory.setMeta("rollups_due", "0");
    });
    return [...again];
  }

  /** Has the walk read these notes next, also when it read them in this pass already. */
  readAgain(ids: string[]): void {
    if (!ids.length) return;
    const s = this.memory.dreaming.dreamState();
    const again = new Set(ids);
    this.memory.dreaming.saveDreamState({ ...s, visited: s.visited.filter((id) => !again.has(id)) });
    this.memory.dreaming.addDreamLate(ids);
  }

  /** The rollups that quote a note, as far as they were written up to `until`: the ones that list it, and later ones that took their place and kept their entries. */
  private rollupsOf(noteId: string, until = Number.MAX_SAFE_INTEGER): string[] {
    return this.sql
      .exec(
        `WITH RECURSIVE quoting (id) AS (
           SELECT l.src FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND l.kind = 'rolls_up' AND i.created_at <= ?
           UNION SELECT n.id FROM quoting q JOIN items i ON i.id = q.id JOIN items n ON n.id = i.superseded_by
             WHERE EXISTS (SELECT 1 FROM links l WHERE l.src = n.id AND l.kind = 'rolls_up')
         ) SELECT id FROM quoting`,
        noteId, until,
      )
      .toArray()
      .map((r) => String(r.id));
  }

  /** Notes where these notes and the rollups that quote them stand on the map, before they go. */
  markPlaces(ids: string[], out: Dropped): void {
    const all = JSON.stringify([...ids, ...ids.flatMap((id) => this.rollupsOf(id))]);
    for (const r of this.sql.exec("SELECT DISTINCT scope, topic FROM items WHERE +kind = 'note' AND id IN (SELECT value FROM json_each(?))", all).toArray()) out.places.add(JSON.stringify([r.scope, r.topic]));
  }

  /**
   * An earlier wording goes while its note stays. What was written from it up to then goes too: rollups,
   * reasons and proposals in the journal, and names that nothing else has. The journal rows themselves
   * stay, because they tell where wordings came from.
   */
  dropQuotesOf(w: Wording, now: number, out: Dropped): void {
    this.markPlaces([w.note], out);
    const reasons: ReasonEffects = { lost: new Map(), changed: new Set() };
    for (const r of this.rollupsOf(w.note, w.until)) {
      this.dropRollup(r, now, reasons);
      this.memory.journal.dropJournalOf(r);
    }
    this.memory.reasons.settleReasons(reasons, now);
    // A question about the reasons of a decision and a finding the person set aside are about the note, not its wording.
    const names = "action NOT IN ('reason', 'missing') AND at <= ? AND EXISTS (SELECT 1 FROM json_each(dream_changes.refs) WHERE value = ?)";
    this.sql.exec(`DELETE FROM dream_changes WHERE state != 'done' AND ${names}`, w.until, w.note);
    this.sql.exec(`UPDATE dream_changes SET reason = NULL, detail = json_remove(detail, '$.reworded') WHERE ${names}`, w.until, w.note);
    const texts = this.sql
      .exec("SELECT content FROM items WHERE id = ?1 OR id IN (SELECT src FROM links WHERE dst = ?1 AND kind = 'merged_into')", w.note)
      .toArray()
      .map((r) => String(r.content).toLowerCase());
    for (const e of this.sql
      .exec("SELECT e.id, e.name FROM mentions m JOIN entities e ON e.id = m.entity_id WHERE m.ref = ?1 AND NOT EXISTS (SELECT 1 FROM mentions o WHERE o.entity_id = e.id AND o.ref != ?1)", w.note)
      .toArray()) {
      if (!texts.some((t) => t.includes(String(e.name).toLowerCase()))) this.sql.exec("DELETE FROM mentions WHERE ref = ? AND entity_id = ?", w.note, e.id!);
    }
  }

  /** Deletes the rollups that quote a note; older rollups they replaced become current again. */
  dropRollupsOf(noteId: string, now: number, reasons: ReasonEffects): void {
    for (const r of this.rollupsOf(noteId)) {
      this.dropRollup(r, now, reasons);
      this.memory.journal.dropJournalOf(r);
    }
  }

  /** Deletes one rollup; the older rollups it replaced become current again. */
  dropRollup(r: string, now: number, reasons: ReasonEffects): void {
    for (const [d, scopes] of this.memory.reasons.decisionsLosing([r])) reasons.lost.set(d, new Set([...(reasons.lost.get(d) ?? []), ...scopes]));
    for (const p of this.sql.exec("SELECT id FROM items WHERE superseded_by = ?", r).toArray()) reasons.changed.add(String(p.id));
    this.sql.exec("UPDATE items SET status = 'active', superseded_by = NULL, valid_to = own_end, own_end = NULL, expired_at = NULL WHERE superseded_by = ?", r);
    this.memory.setMeta("rollups_due", "1");
    this.memory.notes.dropDerived(r);
    this.sql.exec("DELETE FROM items WHERE id = ?", r);
    this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('delete', ?, ?)", r, now);
  }
}
