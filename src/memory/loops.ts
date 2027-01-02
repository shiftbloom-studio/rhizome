// SPDX-License-Identifier: MIT
//
// Open loops: what is left to do, and when it is due (src/loops.ts).

import type { Tracked } from "../walls";
import { can, type Client } from "../scopes";
import { newId } from "../ids";
import { DUE_SHOWN, isValidDue, LOOP_PREFIX, loopsEnabled, MAX_OPEN_LOOPS, type DueLoop } from "../loops";
import { ForbiddenError } from "./shared";
import { Part } from "./part";

export class Loops extends Part {
  /**
   * Opens a loop: something to come back to from `dueAt` on (see loops.ts). A
   * conversation that was given walled memory opens it inside that wall (walls rule 3).
   */
  openLoop(client: Client, input: { scope: string; content: string; dueAt?: number; track?: Tracked }): { id: string; scope: string; dueAt: string | null } {
    this.memory.userId(client);
    if (!loopsEnabled(this.memory.flagEnv())) throw new Error("open loops are not allowed here");
    const content = input.content.trim();
    if (!content) throw new Error("loop is empty");
    // Out of Date's range a due time would break every later get_context of the scope.
    if (input.dueAt !== undefined && !isValidDue(input.dueAt)) throw new Error("due must be a time between 1970 and 9999");
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    const now = Date.now();
    const inside = input.track ? this.memory.projectWalls.writeInside(client, input.track, input.scope, now) : null;
    const scope = inside ?? input.scope;
    const open = Number(this.sql.exec("SELECT COUNT(*) AS n FROM loops WHERE closed_at IS NULL").toArray()[0]?.n ?? 0);
    if (open >= MAX_OPEN_LOOPS) throw new Error(`open loop limit is ${MAX_OPEN_LOOPS}: close some first`);
    const id = LOOP_PREFIX + newId();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT INTO loops (id, scope, content, due_at, client_id, agent, provider, created_at, wanted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, scope, content, input.dueAt ?? null, client.id, client.agent, client.provider, now, inside ? input.scope : null,
      );
      this.memory.audit(client, "loop.open", { id, scope });
    });
    return { id, scope, dueAt: input.dueAt === undefined ? null : new Date(input.dueAt).toISOString() };
  }

  /** Closes an open loop. Null when there is no open loop with this id that this connection may write to. */
  closeLoop(client: Client, id: string, outcome?: string): { id: string; scope: string } | null {
    this.memory.userId(client);
    if (!loopsEnabled(this.memory.flagEnv())) throw new Error("open loops are not allowed here");
    const row = this.sql.exec("SELECT scope FROM loops WHERE id = ? AND closed_at IS NULL", id).toArray()[0];
    if (!row) return null;
    const scope = String(row.scope);
    // A loop this connection may not write to is treated as not there.
    if (!can(client, "write", scope)) return null;
    const text = outcome?.trim() || null;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE loops SET closed_at = ?, closed_by = ?, outcome = ? WHERE id = ?", Date.now(), client.id, text, id);
      this.memory.audit(client, "loop.close", { id });
    });
    return { id, scope };
  }

  /** Open loops of these scopes that are due now, soonest first, and how many there are. */
  dueLoops(scopes: string[], now: number): { loops: DueLoop[]; total: number } {
    if (!scopes.length) return { loops: [], total: 0 };
    const list = JSON.stringify(scopes);
    const where = "closed_at IS NULL AND scope IN (SELECT value FROM json_each(?)) AND (due_at IS NULL OR due_at <= ?)";
    const total = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM loops WHERE ${where}`, list, now).toArray()[0]?.n ?? 0);
    if (!total) return { loops: [], total: 0 };
    const loops = this.sql
      .exec(`SELECT id, scope, content, due_at FROM loops WHERE ${where} ORDER BY COALESCE(due_at, created_at), id LIMIT ?`, list, now, DUE_SHOWN)
      .toArray()
      .map((r) => ({ id: String(r.id), scope: String(r.scope), content: String(r.content), dueAt: r.due_at == null ? null : Number(r.due_at) }));
    return { loops, total };
  }

  forgetLoop(client: Client, id: string): { deleted: number } {
    const row = this.sql.exec("SELECT scope FROM loops WHERE id = ?", id).toArray()[0];
    if (!row) return { deleted: 0 };
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM loops WHERE id = ?", id);
      this.memory.journal.dropJournalOf(id);
      this.memory.audit(client, "forget.loop", { id });
    });
    return { deleted: 1 };
  }
}
