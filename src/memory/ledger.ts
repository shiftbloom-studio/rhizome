// SPDX-License-Identifier: MIT
//
// The ledger: what each connector was given, so it is told once when something of that changed
// (src/ledger.ts).

import { isAtomId } from "../atom-store";
import { correctionLines, ledgerEnabled, MAX_DELETED, MAX_REPLACED, needsCorrection, type Corrections, type Step } from "../ledger";
import { can, type Client } from "../scopes";
import { logReads } from "../touches";
import { iso } from "./shared";
import { Part } from "./part";

export class Ledger extends Part {
  get ledgerOn(): boolean {
    return ledgerEnabled(this.memory.flagEnv().LEDGER);
  }

  /** Ledger: this connector was just given these memories. Giving one again re-arms its correction. */
  recordDeliveries(client: Client, items: { id: string; scope: string }[], now: number): void {
    const seen = new Set<string>();
    for (const i of items) {
      if (seen.has(i.id)) continue;
      seen.add(i.id);
      this.sql.exec(
        `INSERT INTO deliveries (item_id, client_id, agent, provider, scope, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (item_id, client_id) DO UPDATE SET last_at = excluded.last_at, scope = excluded.scope, times = times + 1, corrected_at = NULL`,
        i.id, client.id, client.agent, client.provider, i.scope, now, now,
      );
    }
  }

  /**
   * Ledger: what changed in memory this connector was given earlier, limited to
   * the scopes this call may read. Each change is told once; one whose current
   * version lies outside these scopes waits for a call that may read it.
   * Returns the lines for the agent and the scopes they come from.
   */
  takeCorrections(client: Client, scopes: string[], now: number, session?: string): { lines: string[]; scopes: string[] } {
    if (scopes.length === 0) return { lines: [], scopes: [] };
    const rows = this.sql
      .exec(
        `SELECT d.item_id, d.last_at, d.scope, COALESCE(i.id, a.id) AS present, COALESCE(i.content, a.claim) AS content, i.updated_at,
                COALESCE(i.expired_at, a.expired_at, (SELECT n.expired_at FROM atom_links l JOIN items n ON n.id = l.dst WHERE l.src = a.id AND l.rel = 'source' AND l.set_by = 'server' AND n.status = 'superseded')) AS expired_at
         FROM deliveries d LEFT JOIN items i ON i.id = d.item_id LEFT JOIN atoms a ON a.id = d.item_id
         WHERE d.client_id = ? AND d.corrected_at IS NULL AND d.scope IN (SELECT value FROM json_each(?))
           AND ((i.id IS NULL AND a.id IS NULL) OR i.status = 'superseded' OR a.state = 'superseded'
             OR (EXISTS (SELECT 1 FROM atom_links l JOIN items n ON n.id = l.dst WHERE l.src = a.id AND l.rel = 'source' AND l.set_by = 'server' AND n.status = 'superseded')))
         ORDER BY d.last_at LIMIT 100`,
        client.id, JSON.stringify(scopes),
      )
      .toArray();
    if (rows.length === 0) return { lines: [], scopes: [] };
    const out: Corrections = { replaced: [], deleted: [] };
    const told: string[] = [];
    const given: { id: string; scope: string }[] = [];
    const touched = new Set<string>();
    for (const r of rows) {
      const id = String(r.item_id);
      if (r.present === null) {
        if (out.deleted.length >= MAX_DELETED) continue;
        out.deleted.push({ id, givenAt: Number(r.last_at) });
        told.push(id);
        touched.add(String(r.scope));
        continue;
      }
      const steps: Step[] = [];
      let current = id;
      // An atom from the extraction is replaced with its note, so the way on starts there.
      const note = isAtomId(id) && this.sql.exec("SELECT 1 FROM atoms WHERE id = ? AND state = 'active'", id).toArray().length ? this.memory.atoms.noteOf(id) : null;
      const start = note ?? id;
      current = start;
      for (let n = 0; n < 8; n++) {
        const next = this.sql
          .exec(isAtomId(current) ? "SELECT superseded_by FROM atoms WHERE id = ? AND state = 'superseded'" : "SELECT superseded_by FROM items WHERE id = ? AND status = 'superseded'", current)
          .toArray()[0]?.superseded_by;
        if (!next) break;
        const merged = isAtomId(current) ? this.memory.atoms.saysTheSame(current, String(next)) : this.sql.exec("SELECT 1 FROM links WHERE src = ? AND dst = ? AND kind = 'merged_into'", current, String(next)).toArray().length > 0;
        steps.push({ merged });
        current = String(next);
      }
      const cur = this.sql.exec(isAtomId(current) ? "SELECT id, scope, trust, claim AS content FROM atoms WHERE id = ?" : "SELECT id, scope, trust, content FROM items WHERE id = ?", current).toArray()[0];
      if (current === start) {
        // Superseded without a successor: nothing to tell.
        told.push(id);
        continue;
      }
      if (!cur) continue;
      const curScope = String(cur.scope);
      if (!scopes.includes(curScope) || !can(client, "read", curScope)) continue;
      if (needsCorrection(steps)) {
        if (out.replaced.length >= MAX_REPLACED) continue;
        out.replaced.push({
          id, oldText: String(r.content), givenAt: Number(r.last_at),
          newId: current, newText: String(cur.content), newScope: curScope, newTrust: String(cur.trust),
          changedAt: Number(r.expired_at ?? r.updated_at ?? now),
        });
        touched.add(String(r.scope));
        touched.add(curScope);
      }
      // A duplicate folded into another note needs no word, but the connector now holds the survivor.
      told.push(id);
      given.push({ id: current, scope: curScope });
    }
    for (const id of told) this.sql.exec("UPDATE deliveries SET corrected_at = ? WHERE item_id = ? AND client_id = ?", now, id, client.id);
    this.recordDeliveries(client, given, now);
    logReads(this.sql, client, given, "correction", session, now);
    const lines = correctionLines(out);
    if (lines.length) this.memory.audit(client, "ledger.correct", { replaced: out.replaced.length, deleted: out.deleted.length });
    return { lines, scopes: [...touched] };
  }

  /** Ledger: which connectors were given this memory, for the explorer. */
  deliveredTo(itemId: string) {
    return this.sql
      .exec("SELECT agent, provider, first_at, last_at, times, corrected_at FROM deliveries WHERE item_id = ? ORDER BY first_at LIMIT 50", itemId)
      .toArray()
      .map((r) => ({
        agent: String(r.agent), provider: String(r.provider), firstAt: iso(r.first_at), lastAt: iso(r.last_at), times: Number(r.times),
        correctedAt: r.corrected_at === null ? null : iso(r.corrected_at),
      }));
  }
}
