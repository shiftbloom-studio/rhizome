// SPDX-License-Identifier: MIT
//
// The outbox of a memory: what still has to be written to or deleted from the vector index.

import { AiLimit } from "../ai-limit";
import { decodeVector, encodeVector } from "../intel";
import { DAY_MS, OUTBOX_IMPORT, OUTBOX_MAX_ATTEMPTS, OUTBOX_REQUEUE_MS, quoteSql } from "./shared";
import { Part } from "./part";

const OUTBOX_BATCH = 50;
/** From this many failed tries on a row is drained on its own, so one bad row cannot use up the tries of its batch. */
const OUTBOX_ALONE_AFTER = 4;
/** Items without a vector queued per requeue. */
const OUTBOX_REQUEUE_LIMIT = 5000;

export class Outbox extends Part {
  /** SQL condition on outbox rows the drain can do: with MODELS=off, or with today's model volume used up, only deletes, as upserts need an embedding. */
  get outboxDoable(): string {
    // Vectors come from a dreamer: due is what has its vector already, and what is gone.
    if (this.memory.models.ingestsByDreamer) {
      return `(op = 'delete' OR EXISTS (SELECT 1 FROM embeddings e WHERE e.item_id = outbox.item_id AND e.model = ${quoteSql(this.memory.models.embeddingModel)})
        OR NOT EXISTS (SELECT 1 FROM items i WHERE i.id = outbox.item_id))`;
    }
    if (this.memory.models.modelsOff || this.memory.models.vectorsWait > Date.now()) return "op = 'delete'";
    return this.memory.models.importsWait > Date.now() ? `(op = 'delete' OR created_at != ${OUTBOX_IMPORT})` : "1";
  }

  /**
   * Writes pending items to Vectorize, reusing stored embeddings. Returns "retry" when a
   * write failed just now and "wait" while the queue is backing off after one.
   *
   * The backoff belongs to the queue, not to a row: the time of the next try and the number
   * of failures in a row are kept (meta outbox_retry_at, outbox_failures), so a write that
   * pulls the alarm forward does not use up a try, and an outage slows the whole queue down
   * instead of running every row out of tries. A row that fails OUTBOX_MAX_ATTEMPTS times is
   * set aside and tried again with each requeue, deletes included.
   */
  async drainOutbox(userId: string): Promise<"ok" | "retry" | "wait"> {
    this.requeueOutbox();
    let batch = this.sql
      // Rows that keep failing go last and alone. Imports and then backfill rows (created_at 0) go after anything written since.
      .exec(
        `SELECT seq, op, item_id, attempts, created_at FROM outbox WHERE attempts < ?1 AND ${this.outboxDoable} ORDER BY (attempts >= ?2), CASE created_at WHEN 0 THEN 2 WHEN ${OUTBOX_IMPORT} THEN 1 ELSE 0 END, seq LIMIT ?3`,
        OUTBOX_MAX_ATTEMPTS,
        OUTBOX_ALONE_AFTER,
        OUTBOX_BATCH,
      )
      .toArray();
    if (batch.length === 0) return "ok";
    const retryAt = Number(this.memory.meta("outbox_retry_at") ?? 0);
    if (retryAt > Date.now()) {
      await this.ctx.storage.setAlarm(retryAt);
      return "wait";
    }
    batch = Number(batch[0]!.attempts) >= OUTBOX_ALONE_AFTER ? [batch[0]!] : batch.filter((r) => Number(r.attempts) < OUTBOX_ALONE_AFTER);
    // An import pays from its own share, so its rows never share a batch with others.
    const imports = Number(batch[0]!.created_at) === OUTBOX_IMPORT;
    batch = batch.filter((r) => (Number(r.created_at) === OUTBOX_IMPORT) === imports);
    const model = this.memory.models.embeddingModel;
    const upserts = [...new Set(batch.filter((r) => r.op === "upsert").map((r) => String(r.item_id)))];
    const deletes = batch.filter((r) => r.op === "delete").map((r) => String(r.item_id));
    const seqs = JSON.stringify(batch.map((r) => Number(r.seq)));
    try {
      if (upserts.length) {
        const items = this.sql
          .exec(
            `SELECT i.id, i.kind, i.scope, i.content, i.t_event, e.vec FROM items i LEFT JOIN embeddings e ON e.item_id = i.id AND e.model = ?
             WHERE i.id IN (SELECT value FROM json_each(?))`,
            model,
            JSON.stringify(upserts),
          )
          .toArray();
        const missing = items.filter((i) => i.vec === null);
        const vectors = new Map<string, number[]>();
        for (const i of items) if (i.vec !== null) vectors.set(String(i.id), Array.from(decodeVector(i.vec as ArrayBuffer)));
        if (missing.length) {
          const emb = await this.memory.models.embed(missing.map((i) => String(i.content)), imports ? "import" : "index");
          const fresh: string[] = [];
          missing.forEach((i, n) => {
            vectors.set(String(i.id), emb[n]!);
            this.sql.exec(
              "INSERT INTO embeddings (item_id, model, vec) VALUES (?, ?, ?) ON CONFLICT (item_id) DO UPDATE SET model = excluded.model, vec = excluded.vec",
              i.id, model, encodeVector(emb[n]!),
            );
            if (i.kind === "note") fresh.push(String(i.id));
          });
          this.embedded(fresh);
        }
        if (items.length) {
          await this.env.VECTORS.upsert(
            items.map((i) => ({
              id: String(i.id),
              values: vectors.get(String(i.id))!,
              namespace: userId,
              // day: event day number, for range filters on time windows (VECTOR_FILTERS).
              metadata: { scope: String(i.scope), kind: String(i.kind), day: Math.floor(Number(i.t_event) / DAY_MS) },
            })),
          );
        }
      }
      if (deletes.length) await this.env.VECTORS.deleteByIds(deletes);
      this.sql.exec("DELETE FROM outbox WHERE seq IN (SELECT value FROM json_each(?))", seqs);
      if (retryAt) this.sql.exec("DELETE FROM meta WHERE key IN ('outbox_retry_at', 'outbox_failures')");
      return "ok";
    } catch (err) {
      if (err instanceof AiLimit) {
        // No room for embeddings today: the rows stay as they are, and until then only deletes are due (and, when only the imports' share is used up, what others wrote).
        this.memory.setMeta(imports ? "ai_imports_wait" : "ai_vectors_wait", String(err.until));
        await this.memory.jobs.kick(err.until - Date.now());
        return "ok";
      }
      this.sql.exec("UPDATE outbox SET attempts = attempts + 1 WHERE seq IN (SELECT value FROM json_each(?))", seqs);
      const failures = Number(this.memory.meta("outbox_failures") ?? 0) + 1;
      const next = Date.now() + Math.min(2 ** Math.min(failures, 20) * 1000, 300_000);
      this.memory.setMeta("outbox_failures", String(failures));
      this.memory.setMeta("outbox_retry_at", String(next));
      await this.ctx.storage.setAlarm(next);
      console.error("outbox drain failed", String(err));
      return "retry";
    }
  }

  /**
   * For notes that just got their first vector. Notes written directly by agents: merge exact repeats,
   * link the rest. This needs only the stored embedding, so it runs before the index write: when that
   * write fails, the retry finds the embedding in place and would not settle the note again.
   */
  embedded(notes: string[]): void {
    this.memory.notes.settleNotes(notes);
    if (notes.length) this.memory.jobs.queueRecords(1_000);
    this.memory.dreaming.dreamLate(notes);
  }

  /**
   * Once per OUTBOX_REQUEUE_MS: rows that were set aside get one more try each, and
   * items without a vector of the current embedding model (their row was lost, or the model
   * changed) are queued again. Archived items and the earlier wordings of rewritten notes
   * stay out: recall never returns them.
   */
  private requeueOutbox(): void {
    const now = Date.now();
    if (now - Number(this.memory.meta("outbox_requeue_at") ?? 0) < OUTBOX_REQUEUE_MS) return;
    this.memory.setMeta("outbox_requeue_at", String(now));
    this.sql.exec("UPDATE outbox SET attempts = ? WHERE attempts >= ?", OUTBOX_MAX_ATTEMPTS - 1, OUTBOX_MAX_ATTEMPTS);
    // MODELS=off: rows already queued wait for models; none are added meanwhile.
    if (this.memory.models.modelsOff) return;
    this.sql.exec(
      `INSERT INTO outbox (op, item_id, created_at)
       SELECT 'upsert', i.id, 0 FROM items i
       WHERE i.status != 'archived'
         AND NOT EXISTS (SELECT 1 FROM links l WHERE l.dst = i.id AND l.kind = 'reworded_from')
         AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.item_id = i.id AND e.model = ?)
         AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.item_id = i.id AND o.op = 'upsert')
       LIMIT ?`,
      this.memory.models.embeddingModel,
      OUTBOX_REQUEUE_LIMIT,
    );
  }
}
