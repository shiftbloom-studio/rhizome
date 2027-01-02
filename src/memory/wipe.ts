// SPDX-License-Identifier: MIT
//
// Deleting a whole memory, step by step: raw copies, vectors, then the person's row and the storage.

import { finishUserDeletion, type AdminActor } from "../admins";
import { Part } from "./part";

/** Keys per R2 delete and ids per Vectorize delete while a memory is deleted (R2 takes up to 1000). */
export const WIPE_BATCH = 500;
/** How long one alarm of a deletion works before the next alarm takes over. */
const WIPE_STEP_MS = 15_000;
/** The steps of a deletion, in order: raw copies, raw copies a failed forget left, vectors, vectors of deleted items, then the person's row and this object's storage. */
const WIPE_PHASES = ["raw", "purges", "vectors", "outbox", "control"] as const;
type WipePhase = (typeof WIPE_PHASES)[number];

export class Wipe extends Part {
  get wiping(): boolean {
    return this.memory.meta("wipe") === "1";
  }

  ownedBy(userId: string): void {
    const owner = this.memory.meta("user_id");
    if (owner && owner !== userId) throw new Error("this memory belongs to another person");
  }

  /** What deleting this memory removes, as counts. Never content. */
  wipePreview(userId: string) {
    this.ownedBy(userId);
    const one = (q: string) => Number(this.sql.exec(q).toArray()[0]?.n ?? 0);
    return {
      conversations: one("SELECT COUNT(*) AS n FROM episodes"),
      notes: one("SELECT COUNT(*) AS n FROM items WHERE kind = 'note'"),
      items: one("SELECT COUNT(*) AS n FROM items"),
      summaries: one("SELECT COUNT(*) AS n FROM blocks"),
      loops: one("SELECT COUNT(*) AS n FROM loops"),
      orders: one("SELECT COUNT(*) AS n FROM orders"),
      auditRows: one("SELECT COUNT(*) AS n FROM audit"),
    };
  }

  /**
   * Starts deleting this whole memory, or wakes a deletion that already runs (it goes on where it
   * stopped). From here on every call is refused and no background work runs. The alarm deletes the
   * raw copies in R2 and the vectors in Vectorize in batches, then the person's row in the control
   * database (with a `WIPE` row in the admin audit log), then this object's storage. Called by
   * DELETE /v1/admin/users/:id once the row is marked (users.deleting_at).
   */
  async startWipe(userId: string, by: AdminActor) {
    this.ownedBy(userId);
    if (!this.wiping) {
      this.ctx.storage.transactionSync(() => {
        if (!this.memory.meta("user_id")) this.memory.setMeta("user_id", userId);
        this.memory.setMeta("suspended", "1");
        this.memory.setMeta("wipe_by", JSON.stringify({ kind: by.kind, id: by.id, name: by.name }));
        this.memory.setMeta("wipe_phase", "raw");
        this.memory.setMeta("wipe_after", "");
        this.memory.setMeta("wipe_started_at", String(Date.now()));
        this.memory.setMeta("wipe", "1");
      });
    }
    await this.ctx.storage.setAlarm(Date.now() + 100);
    return this.wipeProgress();
  }

  /** Where a deletion stands: the step it is on, and failures so far (retried with backoff). */
  wipeProgress() {
    if (!this.wiping) return { state: "none" as const };
    return {
      state: "deleting" as const,
      step: (this.memory.meta("wipe_phase") ?? "raw") as WipePhase,
      startedAt: Number(this.memory.meta("wipe_started_at") ?? 0),
      failures: Number(this.memory.meta("wipe_failures") ?? 0),
      lastError: this.memory.meta("wipe_error"),
    };
  }

  /** One alarm's share of a deletion. Progress is kept in meta after every batch, so a run that stops resumes. */
  async wipeStep(): Promise<void> {
    const userId = this.memory.meta("user_id");
    if (!userId) return;
    const until = Date.now() + WIPE_STEP_MS;
    try {
      while (Date.now() < until) {
        const phase = (this.memory.meta("wipe_phase") ?? "raw") as WipePhase;
        if (phase === "control") {
          await finishUserDeletion(this.env, userId, JSON.parse(this.memory.meta("wipe_by") ?? "null") as AdminActor);
          // Everything this object stored, the deletion's own progress included.
          await this.ctx.storage.deleteAlarm();
          await this.ctx.storage.deleteAll();
          return;
        }
        const last = await this.wipeBatch(userId, phase, this.memory.meta("wipe_after") ?? "");
        this.ctx.storage.transactionSync(() => {
          if (last !== null) this.memory.setMeta("wipe_after", last);
          else {
            this.memory.setMeta("wipe_phase", WIPE_PHASES[WIPE_PHASES.indexOf(phase) + 1]!);
            this.memory.setMeta("wipe_after", "");
          }
        });
      }
      await this.ctx.storage.setAlarm(Date.now() + 100);
    } catch (e) {
      const failures = Number(this.memory.meta("wipe_failures") ?? 0) + 1;
      this.memory.setMeta("wipe_failures", String(failures));
      this.memory.setMeta("wipe_error", String(e instanceof Error ? e.message : e).slice(0, 300));
      console.error("memory deletion step failed", userId, String(e));
      await this.ctx.storage.setAlarm(Date.now() + Math.min(2 ** Math.min(failures, 9) * 1000, 300_000));
    }
  }

  /**
   * Deletes one batch outside this object for a step and answers the last key it covered, or null when the
   * step has nothing left. Rows here stay until the end, so a batch that fails is simply sent again.
   */
  private async wipeBatch(userId: string, phase: Exclude<WipePhase, "control">, after: string): Promise<string | null> {
    // Only this person's raw copies: their keys start with users/<id>/ (addEpisode).
    const own = (keys: string[]) => keys.filter((k) => k.startsWith(`users/${userId}/`));
    if (phase === "raw" || phase === "purges") {
      const rows =
        phase === "raw"
          ? this.sql.exec("SELECT id AS k, r2_key AS r2 FROM episodes WHERE id > ? ORDER BY id LIMIT ?", after, WIPE_BATCH).toArray()
          : this.sql.exec("SELECT seq AS k, ref AS r2 FROM jobs WHERE kind = 'purge' AND seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, WIPE_BATCH).toArray();
      if (!rows.length) return null;
      const keys = own(rows.map((r) => String(r.r2)));
      if (keys.length) await this.env.EPISODES.delete(keys);
      return String(rows[rows.length - 1]!.k);
    }
    const rows =
      phase === "vectors"
        ? this.sql.exec("SELECT id AS k, id FROM items WHERE id > ? ORDER BY id LIMIT ?", after, WIPE_BATCH).toArray()
        : this.sql.exec("SELECT seq AS k, item_id AS id FROM outbox WHERE seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, WIPE_BATCH).toArray();
    if (!rows.length) return null;
    await this.env.VECTORS.deleteByIds([...new Set(rows.map((r) => String(r.id)))]);
    return String(rows[rows.length - 1]!.k);
  }
}
