// SPDX-License-Identifier: MIT
//
// The background work of a memory: the alarm, the queue of jobs, and what happens to a job that fails or
// has to wait.

import { AiLimit, nextMidnight, NO_ROOM_FOR_VECTORS, WAITS } from "../ai-limit";
import { fadingEnabled, markInterim, unmarkInterim } from "../interim";
import type { Client } from "../scopes";
import {
  DREAMER_TRIES,
  MAX_VOIDED,
  UNUSABLE_ANSWER,
  Waiting,
  dreamerMark,
  INGESTION_JOBS,
  patienceMs,
  type DreamerInfo,
  type ExamResult,
} from "../thoughts";
import { CAPPED, MAX_JOB_ATTEMPTS, OUTBOX_MAX_ATTEMPTS, OUTBOX_REQUEUE_MS, RECALLABLE, type Row, TYPE_IMPORTS } from "./shared";
import { Part } from "./part";

const JOBS_PER_ALARM = 3;
/** Meta key: the job that is running (see countCutOff). */
const RUNNING_JOB = "job_running";

/** Wait before a failed job runs again: 1 minute, doubling, at most 6 hours. */
export function jobBackoff(attempts: number): number {
  return Math.min(2 ** attempts * 30_000, 6 * 3_600_000);
}

/** The job that is running (dreamers, src/thoughts.ts). */
interface Run {
  seq: number;
  /** The kind of the job. */
  kind: string;
  /** What the job is about: an episode, a scope, or a name of its own. */
  ref: string;
  /** The job's logical time: fixed on its first run, so a run after a wait builds the same prompts. */
  at: number;
  /** True when the job was parked before. */
  resumed: boolean;
  /** Position of the next model call in this run. */
  slot: number;
  /** Thoughts this run asked for. */
  touched: Set<string>;
  /** True when the instance's own model answers: patience ran out, or the dreamer could not. */
  own: boolean;
  /** True inside an exchange, which never calls the instance's own chat model. */
  exchange: boolean;
  /** Inside an exchange: how many thoughts the dreamer asked for. */
  want: number;
  /** See Jobs.memo. */
  memo: Record<string, unknown>;
  /** Jobs.forgets when the run began. */
  forgets: number;
  /** True once this run read an answer for the first time: the job got somewhere. */
  moved: boolean;
  /** The dreamer models whose answers this run read. */
  by: Set<string>;
}

export class Jobs extends Part {
  /** Makes sure the alarm runs within `delayMs`. */
  async kick(delayMs = 500): Promise<void> {
    const at = Date.now() + delayMs;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  enqueue(kind: "extract" | "reflect" | "type" | "dream" | "relate" | "backfill" | "purge" | "embed", ref: string, delayMs = 0, memo?: Record<string, unknown>): void {
    const now = Date.now();
    this.sql.exec("INSERT INTO jobs (kind, ref, not_before, created_at, memo) VALUES (?, ?, ?, ?, ?)", kind, ref, now + delayMs, now, memo ? JSON.stringify(memo) : null);
  }

  /** Files notes without a record (src/records.ts), once: a pending job covers every note. */
  queueRecords(delayMs = 0): void {
    if (!this.memory.models.recordsOn) return;
    const pending = (ref: string) => this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'type' AND ref = ? AND attempts < ? LIMIT 1", ref, MAX_JOB_ATTEMPTS).toArray().length > 0;
    if (!pending("all")) this.enqueue("type", "all", delayMs);
    if (!this.memory.models.importsApart || pending(TYPE_IMPORTS)) return;
    const unfiled = this.sql
      .exec(`SELECT 1 FROM items i WHERE i.kind = 'note' AND i.origin = 'import' AND i.status IN ${RECALLABLE} AND NOT EXISTS (SELECT 1 FROM records r WHERE r.item_id = i.id) LIMIT 1`)
      .toArray().length;
    if (unfiled) this.enqueue("type", TYPE_IMPORTS, delayMs);
  }

  /** SQL condition on jobs that can run: with MODELS=off a conversation waits to be read, and keeps its tries. */
  private get jobDoable(): string {
    if (this.memory.models.modelsOff) return "kind != 'extract'";
    return this.memory.models.ingestsByDreamer ? "kind != 'embed'" : "1";
  }

  /** Puts a job off until a limit lets it run. No try is used, and what it did so far is kept. */
  private putOff(seq: number, until: number, reason: string, run?: Run): void {
    this.sql.exec(
      "UPDATE jobs SET waiting = 0, not_before = ?, last_error = ?, memo = COALESCE(?, memo), pinned_at = COALESCE(pinned_at, ?) WHERE seq = ?",
      until, reason, run ? JSON.stringify(run.memo) : null, run ? run.at : null, seq,
    );
  }

  /**
   * Gives the jobs that wait for a limit of the instance's own models to a dreamer that can do
   * them: its thinking costs the instance nothing. The dreamer's patience counts from here (see
   * `park`): a conversation that waited longer than that would be taken back from it at once.
   * A job that only waits for room for its vectors stays: released, it would meet the same limit
   * with every exchange, and keep the dreamer from being handed anything else.
   */
  releaseTo(exam: ExamResult): void {
    const kinds = [
      ...(exam.classes.extract ? ["extract"] : []),
      ...(exam.classes.records ? ["type"] : []),
      ...(exam.classes.reflect && exam.classes.settle && exam.classes.entities ? ["reflect"] : []),
      ...(exam.classes.dream ? ["dream"] : []),
    ];
    this.sql.exec(
      `UPDATE jobs SET not_before = ?1, last_error = NULL, memo = json_set(COALESCE(memo, '{}'), '$.released', ?1) WHERE waiting = 0 AND not_before > ?1 AND last_error LIKE '${WAITS}%'
         AND (last_error != ?3 OR ?4) AND kind IN (SELECT value FROM json_each(?2)) AND json_extract(memo, '$.own') IS NULL`,
      Date.now(), JSON.stringify(kinds), `${WAITS}${NO_ROOM_FOR_VECTORS}`, this.memory.models.ingestsByDreamer ? 1 : 0,
    );
  }

  /**
   * Schedules a reflection run (consolidation, decay, profile distillation). Called nightly and from the explorer.
   * `at` runs it as of that time instead of now, for histories replayed from the past (the benchmark on the bench branch).
   */
  async requestReflection(client?: Client, at?: number): Promise<{ scheduled: boolean }> {
    if (client) this.memory.userId(client);
    else if (!this.memory.meta("user_id")) return { scheduled: false };
    if (at !== undefined && !Number.isFinite(at)) throw new Error("reflection time must be epoch milliseconds");
    const pending = this.sql.exec(`SELECT (waiting = 1 OR (not_before > ? AND COALESCE(last_error, '') LIKE '${WAITS}%')) AS waiting FROM jobs WHERE kind = 'reflect' AND ref != 'tidy' AND attempts < ? LIMIT 1`, Date.now(), MAX_JOB_ATTEMPTS).toArray()[0];
    if (!pending) this.enqueue("reflect", at === undefined ? "all" : `at:${at}`);
    // A reflection that waits for a dreamer, or for model volume, can wait for days, and it did its model-free steps on
    // its first run. Importance, decay, archiving and the merging of duplicates still run every
    // night, as a job of their own that asks no model and leaves the waiting one as it is.
    else if (Number(pending.waiting) === 1 && !this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'reflect' AND ref = 'tidy' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray()[0]) {
      this.enqueue("reflect", "tidy");
    }
    await this.kick(1_000);
    return { scheduled: true };
  }

  /**
   * Background work, in order: Vectorize outbox (with local embeddings, links
   * and deduplication of new notes), then due jobs (fact extraction, reflection).
   */
  async alarm(): Promise<void> {
    // Being deleted: the deletion is the only work left (wipeStep).
    if (this.memory.wiper.wiping) return this.memory.wiper.wipeStep();
    const userId = this.memory.meta("user_id");
    if (!userId) return;
    // The write chain needs no model and runs for suspended memories too: what was written gets chained and sealed.
    await this.memory.writeChain.chainDrain();
    // Suspended in stem (src/people.ts): no background work until provision() lifts it.
    if (this.memory.meta("suspended") === "1") return;
    // An exchange with a dreamer is running the same pipeline right now: look again when it is through.
    if (this.busy) {
      await this.ctx.storage.setAlarm(Date.now() + 2_000);
      return;
    }
    this.busy = true;
    try {
      await this.background(userId);
    } finally {
      this.busy = false;
    }
  }

  private async background(userId: string): Promise<void> {
    this.memory.rollups.readAgain(this.memory.rollups.settleRollups());
    const unmarked = this.markInterim();
    const outboxLeft = await this.memory.outbox.drainOutbox(userId);
    if (outboxLeft !== "ok") return;
    this.memory.dreaming.wakeDream();
    const mode = this.memory.models.dreamers;
    this.memory.thoughts.tidyThoughts(mode);

    // Conversations that used up tries on MODELS=off, before such jobs waited, get them back.
    if (!this.memory.models.modelsOff) this.sql.exec("UPDATE jobs SET attempts = 0, not_before = MIN(not_before, ?), last_error = NULL WHERE kind = 'extract' AND last_error LIKE 'ModelsOffError%'", Date.now());

    // A job that waits for a dreamer is not due. With DREAMERS=on its not_before is the end of
    // the dreamer's patience: from then on the instance's own model does it.
    const due = this.sql
      .exec(
        `SELECT seq, kind, ref, attempts, waiting, pinned_at, memo FROM jobs WHERE attempts < ? AND not_before <= ? AND (waiting = 0 OR ${this.memory.models.fallsBack}) AND ${this.jobDoable} ORDER BY seq LIMIT ?`,
        MAX_JOB_ATTEMPTS, Date.now(), JOBS_PER_ALARM,
      )
      .toArray();
    for (const job of due) await this.runJob(job, { own: Number(job.waiting) === 1 });

    // Reflection (and dreaming) can merge or rewrite notes, which drops their records: file them again.
    if (due.some((j) => j.kind !== "extract" && j.kind !== "type" && j.kind !== "backfill" && j.kind !== "purge" && j.kind !== "embed")) this.queueRecords();

    const outboxPending = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM outbox WHERE attempts < ? AND ${this.memory.outbox.outboxDoable}`, OUTBOX_MAX_ATTEMPTS).toArray()[0]?.n ?? 0);
    if (outboxPending > 0) {
      await this.ctx.storage.setAlarm(Date.now() + 100);
      return;
    }
    const wake = this.memory.dreaming.scheduleIdleDream();
    let older: number | null = null;
    try {
      older = this.memory.backfill.scheduleBackfill();
    } catch (err) {
      // Older notes must not keep the alarm from being set: saving and search wait for it.
      console.error("older notes could not be queued", String(err));
    }
    const next = this.nextJobAt();
    // Rows that were set aside get their next try with the next requeue.
    const aside = this.sql.exec(`SELECT 1 FROM outbox WHERE ${this.memory.outbox.outboxDoable} LIMIT 1`).toArray().length > 0;
    const requeue = aside ? Number(this.memory.meta("outbox_requeue_at") ?? 0) + OUTBOX_REQUEUE_MS : Infinity;
    // Vectors that wait for model volume are made as soon as there is some.
    const held = this.memory.models.vectorsWait > Date.now() ? this.memory.models.vectorsWait : this.memory.models.importsWait;
    const vectors = held > Date.now() && this.sql.exec("SELECT 1 FROM outbox WHERE op = 'upsert' LIMIT 1").toArray().length ? held : Infinity;
    const at = Math.min(next === null || next === undefined ? Infinity : Number(next), wake ?? Infinity, requeue, vectors, this.memory.relations.relateSafely() ?? Infinity, older ?? Infinity, unmarked ? 0 : Infinity);
    if (Number.isFinite(at)) await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 100));
  }

  /** Gives new interim notes their time to fade (src/interim.ts). Returns whether there is more to look at. */
  private markInterim(): boolean {
    return this.ctx.storage.transactionSync(() => {
      if (!fadingEnabled(this.memory.flagEnv())) {
        unmarkInterim(this.sql);
        return false;
      }
      const { marked, more } = markInterim(this.sql, Date.now());
      if (marked) this.memory.journal.expireQuestions();
      return more;
    });
  }

  /** The job that is running, and how its model calls are answered (src/thoughts.ts). */
  run: Run | null = null;
  /** True while the alarm or an exchange runs jobs. Never both: they share `run`. */
  busy = false;
  /** Counts forgets, so a running job can tell that memory was cut while it awaited something. */
  forgets = 0;

  /**
   * What earlier, suspended runs of the running job already did: counts and scope names, never
   * memory text. Kept with the job when it is parked (jobs.memo), so a job that waited for
   * thoughts does each step once and reports the same totals as one that ran straight through.
   */
  get memo(): Record<string, unknown> {
    return this.run?.memo ?? {};
  }

  /**
   * A job that was running when the object was stopped, for example over the 30 seconds of CPU an
   * alarm gets, never reached its error handler. The stop counts as a failed try, so the job backs
   * off and gives up like any other instead of coming first again for ever and blocking the rest.
   */
  countCutOff(): void {
    const seq = this.memory.meta(RUNNING_JOB);
    if (seq === null) return;
    this.sql.exec("DELETE FROM meta WHERE key = ?", RUNNING_JOB);
    const job = this.sql.exec("SELECT kind, attempts FROM jobs WHERE seq = ?", Number(seq)).toArray()[0];
    if (!job) return;
    const attempts = Number(job.attempts) + 1;
    this.sql.exec("UPDATE jobs SET attempts = ?, not_before = ?, last_error = 'stopped before it was done' WHERE seq = ?", attempts, Date.now() + jobBackoff(attempts), Number(seq));
    console.error(`job ${job.kind} was stopped before it was done`, attempts);
  }

  /**
   * Runs one job. Shared by the alarm and by an exchange with a dreamer. A job whose model
   * call waits for a thought is parked: no try is used and no backoff starts, and it runs
   * again from the top when the answer is in. `own` lets the instance's own model answer
   * (DREAMERS=on, after the dreamer's patience).
   */
  async runJob(job: Row, how: { own?: boolean; exchange?: boolean; want?: number } = {}): Promise<"done" | "waiting" | "again" | "failed"> {
    const seq = Number(job.seq);
    const kind = String(job.kind);
    const ref = String(job.ref);
    let memo: Record<string, unknown> = {};
    try {
      if (job.memo) memo = JSON.parse(String(job.memo)) as Record<string, unknown>;
    } catch {
      // a broken memo starts the job over
    }
    const run: Run = {
      seq, kind, ref, at: job.pinned_at == null ? Date.now() : Number(job.pinned_at), resumed: job.pinned_at != null, slot: 0, touched: new Set(),
      own: this.memory.models.dreamersFor(kind) !== "only" && (how.own === true || memo.own === true), exchange: how.exchange === true, want: how.want ?? 0, memo, forgets: this.forgets, moved: false, by: new Set(),
    };
    // The dreamer's answers could not be used and the instance's own model is to try (DREAMERS=on):
    // that is the alarm's to do, never an exchange's.
    if (run.own && run.exchange) return "again";
    this.run = run;
    // Written to disk before the work: should the object be stopped in the middle of it, the next start counts the try (countCutOff).
    this.memory.setMeta(RUNNING_JOB, String(seq));
    try {
      await this.ctx.storage.sync();
      if (kind === "extract" && memo.unpaid && !this.memory.thoughts.viaDreamer("extract")) {
        // No budget unit was taken for this episode, because a dreamer was to do it. The instance's
        // own model does it after all, so the daily cap counts now. Spent: it waits for tomorrow.
        if (!this.memory.models.takeExtractionBudget()) {
          this.sql.exec("UPDATE jobs SET not_before = ?, last_error = ? WHERE seq = ?", nextMidnight(Date.now()), CAPPED, seq);
          return "waiting";
        }
        delete memo.unpaid;
        this.sql.exec("UPDATE jobs SET memo = ? WHERE seq = ?", JSON.stringify(memo), seq);
      }
      // Patience is over: what the job still waited for is void, and a late answer to it is ignored.
      if (run.own) this.sql.exec("UPDATE thoughts SET state = 'void', done_at = ? WHERE job_seq = ? AND state IN ('pending', 'leased')", Date.now(), seq);
      if (kind === "extract") await this.memory.extraction.extract(ref);
      else if (kind === "reflect") await this.memory.reflection.reflect(ref.startsWith("at:") ? Number(ref.slice(3)) : run.at, ref);
      else if (kind === "dream") await this.memory.dreaming.dream(ref);
      else if (kind === "relate") await this.memory.relations.relateByDreamer(ref);
      else if (kind === "backfill") await this.memory.backfill.fillAtoms(ref === "own");
      else if (kind === "type") await this.memory.records.fileRecords(ref);
      else if (kind === "embed") await this.memory.writes.embedAtoms();
      else if (kind === "purge") await this.env.EPISODES.delete(ref);
      this.sql.exec("DELETE FROM jobs WHERE seq = ?", job.seq);
      if (this.memory.models.dreamers !== "off") this.sql.exec("DELETE FROM thoughts WHERE job_seq = ?", seq);
      return "done";
    } catch (caught) {
      let err = caught;
      if (err instanceof AiLimit) {
        this.putOff(seq, err.until, err.message, run);
        return "waiting";
      }
      if (err instanceof Waiting) {
        const parked = this.park(run, err);
        if (typeof parked === "string") return parked;
        err = parked;
      }
      const attempts = Number(job.attempts) + 1;
      this.sql.exec(
        "UPDATE jobs SET attempts = ?, not_before = ?, last_error = ? WHERE seq = ?",
        attempts,
        Date.now() + jobBackoff(attempts),
        String(err).slice(0, 500),
        job.seq,
      );
      if (this.memory.models.dreamers !== "off") {
        this.sql.exec("UPDATE jobs SET waiting = 0, voided = 0 WHERE seq = ?", seq);
        if (UNUSABLE_ANSWER.test(String(err))) this.unusable(run);
      }
      console.error(`job ${job.kind} ${job.ref} failed`, String(err));
      return "failed";
    } finally {
      this.sql.exec("DELETE FROM meta WHERE key = ?", RUNNING_JOB);
      this.run = null;
    }
  }

  /**
   * A try failed because the dreamer's answers could not be used. Its thoughts are dropped, so
   * the next try asks again instead of reading the same answers. With DREAMERS=on the next try
   * is the instance's own model. With "only" the next tries ask at a higher temperature, and
   * after DREAMER_TRIES of them the job waits (`stuck` in its memo and in the compute block of
   * stats) until a dreamer with another model or version comes: asking the same one again
   * would only burn its time.
   */
  private unusable({ seq, kind, memo }: Run): void {
    const by = this.sql
      .exec("SELECT DISTINCT t.model AS model, d.version AS version FROM thoughts t LEFT JOIN dreamers d ON d.id = t.dreamer WHERE t.job_seq = ? AND t.dreamer IS NOT NULL", seq)
      .toArray()
      .map((r) => dreamerMark(r.model, r.version));
    this.sql.exec("DELETE FROM thoughts WHERE job_seq = ?", seq);
    delete memo.pins;
    memo.tries = Number(memo.tries ?? 0) + 1;
    memo.tried = [...new Set([...((memo.tried as string[] | undefined) ?? []), ...by])];
    if (this.memory.models.dreamersFor(kind) === "on") memo.own = true;
    else if (Number(memo.tries) >= DREAMER_TRIES) memo.stuck = memo.tried;
    this.sql.exec("UPDATE jobs SET memo = ?, waiting = ? WHERE seq = ?", JSON.stringify(memo), memo.stuck ? 1 : 0, seq);
  }

  /** Jobs that wait for another model (see `unusable`) run again when a dreamer comes that has not tried them. */
  unstick(me: DreamerInfo, now: number): void {
    const mark = dreamerMark(me.model, me.version);
    for (const j of this.sql.exec("SELECT seq, memo FROM jobs WHERE waiting = 1 AND json_extract(memo, '$.stuck') IS NOT NULL").toArray()) {
      const memo = JSON.parse(String(j.memo)) as Record<string, unknown>;
      if ((memo.stuck as string[]).includes(mark)) continue;
      delete memo.stuck;
      memo.tries = 0;
      this.sql.exec("UPDATE jobs SET waiting = 0, not_before = ?, memo = ? WHERE seq = ?", now, JSON.stringify(memo), j.seq);
    }
  }

  /**
   * Parks a job that waits for a thought, with its memo and its logical time. Thoughts the run
   * did not ask for again belong to a prompt the job no longer builds: an open one is void (a
   * late answer to it is ignored), an answered one is dropped unread. A job whose prompt changes
   * again and again while it waits would never finish, so after more than MAX_VOIDED such
   * thoughts in a row, without one new answer read, it fails the normal way. Returns that
   * failure, or what became of the job.
   */
  private park(run: Run, signal: Waiting): "waiting" | "again" | "done" | Error {
    const now = Date.now();
    const job = this.sql.exec("SELECT voided, not_before FROM jobs WHERE seq = ?", run.seq).toArray()[0];
    if (!job) {
      // Deleted while it ran (its episode was forgotten): nothing of it stays.
      this.sql.exec("DELETE FROM thoughts WHERE job_seq = ?", run.seq);
      return "done";
    }
    const keep = (waiting: 0 | 1, notBefore: number, voided: number) =>
      this.sql.exec(
        "UPDATE jobs SET waiting = ?, not_before = ?, voided = ?, memo = ?, pinned_at = COALESCE(pinned_at, ?) WHERE seq = ?",
        waiting, notBefore, voided, JSON.stringify(run.memo), run.at, run.seq,
      );
    let voided = run.moved ? 0 : Number(job.voided);
    const since = Number(run.memo.released ?? run.at);
    const on = this.memory.models.dreamersFor(run.kind) === "on";
    // Only to run again (memory was cut under it, or the instance's own model has to do it): due now.
    if (signal.thought === null) {
      if (signal.visit) {
        // Waits for a dreamer to come; with DREAMERS=on no longer than its patience.
        keep(1, on ? (run.kind === "extract" ? since : now) + patienceMs(this.env) : Number(job.not_before), voided);
        return "waiting";
      }
      keep(0, now, voided);
      return "again";
    }
    let slot = signal.slot;
    for (const t of this.sql.exec("SELECT id, state, slot, used_at FROM thoughts WHERE job_seq = ? AND state != 'void'", run.seq).toArray()) {
      if (run.touched.has(String(t.id))) continue;
      if (t.state === "leased") this.sql.exec("UPDATE thoughts SET state = 'void', done_at = ? WHERE id = ?", now, t.id);
      else this.sql.exec("DELETE FROM thoughts WHERE id = ?", t.id);
      // Thinking that went to waste: still open, or answered and never read.
      if (t.state === "pending" || t.state === "leased" || (t.state === "done" && t.used_at == null)) {
        voided++;
        slot = Number(t.slot);
      }
    }
    if (voided > MAX_VOIDED) return new Error(`the prompt of model call ${slot} changed ${voided} times in a row while its answer was awaited`);
    // With DREAMERS=on the wait ends when the oldest open thought has used up the dreamer's patience.
    const oldest = this.sql.exec("SELECT MIN(created_at) AS t FROM thoughts WHERE job_seq = ? AND state IN ('pending', 'leased')", run.seq).toArray()[0]?.t;
    // A conversation's patience counts from its arrival, or from when it was released to a dreamer: its thought is only made when a dreamer visits.
    keep(1, on ? (run.kind === "extract" ? since : Number(oldest ?? now)) + patienceMs(this.env) : Number(job.not_before), voided);
    return "waiting";
  }

  /** When the next job is due. A job that waits for a dreamer is no reason to wake, except for the end of patience (DREAMERS=on). */
  nextJobAt(): SqlStorageValue | undefined {
    return this.sql.exec(`SELECT MIN(not_before) AS t FROM jobs WHERE attempts < ? AND (waiting = 0 OR ${this.memory.models.fallsBack}) AND ${this.jobDoable}`, MAX_JOB_ATTEMPTS).toArray()[0]?.t;
  }

  /**
   * The next job an exchange may run: one job (`seq`), or the first that is due. By kind, then
   * by age: what was said is read first, then filed, and only then does a reflection build its
   * prompts, so the digests of this visit know today's conversations although the reflection
   * was queued in the night before them. Dreaming comes last.
   *
   * A conversation or a reflection that waits for a visit without a thought is due here. A
   * conversation whose prompt is not built yet is left out in two cases: the dreamer did not
   * pass the exam for extraction, or an earlier conversation of the same scope is being read
   * right now. The second keeps the result independent of how many slots a dreamer has: each
   * conversation of a scope is read with what the one before it brought.
   *
   * "Being read right now" is narrow on purpose, so that a conversation nobody can take never
   * stops its scope. The earlier one holds the later one only while
   * - a thought of it is leased and the lease still runs (at most LEASE_SECONDS after the last
   *   renewal, and at most MAX_HOLD_SECONDS after it was handed out, however often it is renewed), or
   * - a thought of it is ready and fits the asking dreamer's context window: it is what this
   *   dreamer is handed next, and only waits for a free slot, or
   * - its answers are in and it is due to run.
   * It does not hold when its prompt fits no window of the asking dreamer (it steps aside for
   * that dreamer), when it is stuck or between two tries (it has no thought then), when its
   * tries are used up, or when the instance's own model is to read it (a thought of it came
   * back as one no dreamer can do, DREAMERS=on). Read later, its facts
   * are put where they belong by event time (see `extract`).
   */
  dueJob(seq: number | null, exam: ExamResult, left: Set<number>, me: DreamerInfo): Row | undefined {
    return this.sql
      .exec(
        `SELECT seq, kind, ref, attempts, waiting, pinned_at, memo FROM jobs WHERE attempts < ?1 AND (?3 IS NULL OR seq = ?3) AND ${this.jobDoable}
           AND ((waiting = 0 AND not_before <= ?2)
             OR (waiting = 1 AND ?3 IS NULL AND kind IN ('reflect', 'extract') AND json_extract(memo, '$.stuck') IS NULL
                 AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = jobs.seq AND t.state IN ('pending', 'leased'))))
           AND NOT (kind = 'extract' AND json_extract(memo, '$.own') IS NULL
                    AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = jobs.seq AND t.state != 'void')
                    AND (?4 = 0 OR EXISTS (
                      SELECT 1 FROM jobs j2 JOIN episodes e2 ON e2.id = j2.ref JOIN episodes e1 ON e1.id = jobs.ref
                      WHERE j2.kind = 'extract' AND j2.seq < jobs.seq AND e2.scope = e1.scope AND j2.attempts < ?1
                        AND json_extract(j2.memo, '$.own') IS NULL AND json_extract(j2.memo, '$.stuck') IS NULL
                        AND (EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j2.seq
                                       AND ((t.state = 'leased' AND t.leased_until >= ?2)
                                         OR (t.state = 'pending' AND (?5 IS NULL OR (length(t.system) + length(t.user) + 2) / 3 + t.max_tokens <= ?5))))
                          OR (j2.waiting = 0 AND j2.not_before <= ?2
                              AND EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j2.seq AND t.state = 'done')
                              AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j2.seq AND t.state = 'failed'))))))
         ORDER BY CASE kind WHEN 'purge' THEN 0 WHEN 'extract' THEN 1 WHEN 'type' THEN 2 WHEN 'reflect' THEN 3 ELSE 4 END, seq LIMIT 20`,
        MAX_JOB_ATTEMPTS, Date.now(), seq, exam.classes.extract ? 1 : 0, me.context,
      )
      .toArray()
      .find((j) => !left.has(Number(j.seq)));
  }

  /**
   * Jobs that wait for a dreamer. With DREAMERS=only that is every job that needs a model,
   * parked already or not: a conversation that came in a second ago waits for one just the same.
   * With INGESTION=dreamer the same holds for the work on what comes in.
   */
  jobsWaiting(): number {
    return Number(
      this.sql
        .exec(
          `SELECT COUNT(*) AS n FROM jobs WHERE attempts < ?1 AND (waiting = 1 OR (?2 AND kind NOT IN ('purge', 'embed') AND NOT (kind = 'reflect' AND ref = 'tidy'))
             OR (?3 AND kind IN (SELECT value FROM json_each(?4))))`,
          MAX_JOB_ATTEMPTS, this.memory.models.dreamers === "only" ? 1 : 0, this.memory.models.readsByDreamer ? 1 : 0, JSON.stringify(INGESTION_JOBS),
        )
        .toArray()[0]?.n ?? 0,
    );
  }
}
