// SPDX-License-Identifier: MIT
//
// The exchange with a dreamer: it hands in answers, sits its exam and leases new thoughts.

import type { Client } from "../scopes";
import { FOREIGN } from "../text";
import { newId } from "../ids";
import {
  EXAM_CASES,
  EXAM_NO_MODEL,
  EXAM_PRESENT_MS,
  LEASE_SECONDS,
  MAX_HOLD_SECONDS,
  OTHER_KEY,
  PRIORITY,
  PROTOCOL,
  PUMP_MS,
  WORK_CLASSES,
  dreamerMark,
  examAsked,
  examResult,
  fitsContext,
  INGESTION_CLASSES,
  type DreamerInfo,
  type Effect,
  type ExamResult,
  type ExchangeRequest,
  type ExchangeResponse,
  type ThoughtClass,
  type ThoughtExtra,
  type WireThought,
} from "../thoughts";
import { MAX_JOB_ATTEMPTS, OUTBOX_MAX_ATTEMPTS, type Row, examOf, iso } from "./shared";
import { Part } from "./part";

export class Exchange extends Part {
  /** The `compute` block of stats: what waits for a dreamer, and the person's dreamers. */
  computeStats() {
    const one = (q: string) => Number(this.sql.exec(q).toArray()[0]?.n ?? 0);
    const dreamers = this.sql
      .exec(
        `SELECT d.name, d.model, d.version, d.exam, d.last_seen, d.thoughts_done, d.context, d.timed_out,
                (SELECT COUNT(*) FROM thoughts t WHERE t.dreamer = d.id AND t.state = 'leased') AS holding,
                (SELECT MIN(COALESCE(t.leased_at, t.created_at)) FROM thoughts t WHERE t.dreamer = d.id AND t.state = 'leased') AS holding_since
         FROM dreamers d WHERE d.model IS NOT NULL ORDER BY d.last_seen DESC, d.id`,
      )
      .toArray();
    // With DREAMERS=only, a kind of work that no dreamer of the person passed the exam for waits
    // for good. The person has to see that, and why: the reason is the exam's note for the class.
    const unserved: { class: string; open: number; why: string; needs_context?: number; largest_context?: number }[] = [];
    const only = this.memory.models.dreamers === "only" ? WORK_CLASSES : this.memory.models.readsByDreamer ? INGESTION_CLASSES : [];
    if (only.length) {
      const lately = Date.now() - EXAM_PRESENT_MS;
      const open = this.sql.exec("SELECT class, COUNT(*) AS n FROM thoughts WHERE state IN ('pending', 'leased') AND class != 'exam' GROUP BY class").toArray();
      for (const cls of only) {
        const n = Number(open.find((r) => r.class === cls)?.n ?? 0) + (cls === "extract" ? this.memory.thoughts.unasked() : 0);
        const exams = dreamers.map((d) => ({ name: String(d.name), seen: Number(d.last_seen), exam: examOf(d), context: d.context == null ? null : Number(d.context) }));
        const able = exams.filter((d) => (d.exam.state === "pending" ? d.seen >= lately : d.exam.classes[cls]));
        if (n && able.length) {
          // Dreamers can do this kind of work, but a thought of it is too large for the context
          // window of every one of them. It waits for a larger window, and steps aside meanwhile
          // (see `dueJob`). The person is told what it needs and what the dreamers offer.
          if (able.some((d) => d.context === null)) continue;
          const largest = Math.max(...able.map((d) => d.context!));
          const large = this.sql
            .exec("SELECT (length(system) + length(user) + 2) / 3 + max_tokens AS need FROM thoughts WHERE state = 'pending' AND class = ?", cls)
            .toArray()
            .map((t) => Number(t.need))
            .filter((need) => need > largest);
          if (!large.length) continue;
          const needs = Math.max(...large);
          const offer = able.map((d) => `${d.name}: ${d.context}`).join(", ");
          unserved.push({
            class: cls, open: large.length, needs_context: needs, largest_context: largest,
            why: `needs a context window of ${needs} tokens; your dreamers offer ${offer}; give a dreamer a larger context window`,
          });
          continue;
        }
        if (!n) continue;
        const why = exams.map((d) => {
          if (d.exam.state === "pending") return `${d.name}: has not finished its exam`;
          const reason = (d.exam.note ?? "").split("; ").find((part) => part.startsWith(`${cls}: `));
          return `${d.name}: ${reason ? reason.slice(cls.length + 2) : "did not pass the exam for it"}`;
        });
        unserved.push({ class: cls, open: n, why: why.length ? why.join("; ") : "no dreamer has connected yet" });
      }
    }
    return {
      mode: this.memory.models.dreamers,
      // INGESTION=dreamer: texts that are found by their words only until a dreamer made their vectors.
      ...(this.memory.models.ingestsByDreamer ? { texts_waiting: one(`SELECT COUNT(*) AS n FROM outbox WHERE op = 'upsert' AND NOT ${this.memory.outbox.outboxDoable}`) } : {}),
      jobs_waiting: this.memory.jobs.jobsWaiting(),
      // Jobs whose answers could not be used after DREAMER_TRIES tries: they wait for another model or dreamer version.
      stuck: one("SELECT COUNT(*) AS n FROM jobs WHERE waiting = 1 AND json_extract(memo, '$.stuck') IS NOT NULL AND attempts < " + MAX_JOB_ATTEMPTS),
      // Thoughts that are out or ready, and conversations whose thought is made when a dreamer visits.
      open: one("SELECT COUNT(*) AS n FROM thoughts WHERE state IN ('pending', 'leased') AND class != 'exam'") + this.memory.thoughts.unasked(),
      unserved,
      dreamers: dreamers
        .map((d) => ({
          name: String(d.name), model: d.model == null ? null : String(d.model), version: d.version == null ? null : String(d.version),
          last_seen: iso(d.last_seen), exam: examOf(d).state, thoughts_done: Number(d.thoughts_done),
          // What it holds right now and since when, and how many hand-outs it kept alive to the end without answering.
          holding: Number(d.holding), holding_since: d.holding_since == null ? null : iso(d.holding_since), timed_out: Number(d.timed_out),
        })),
    };
  }

  /**
   * One exchange with a dreamer (src/compute.ts): takes its finished thoughts, runs the jobs
   * that waited for them and whatever else is due, and hands out the next thoughts. Drives the
   * same pipeline as the alarm, in the same order, and never calls the instance's own chat model.
   */
  async exchange(client: Client, req: ExchangeRequest): Promise<ExchangeResponse> {
    this.memory.userId(client);
    const mode = this.memory.models.dreamers;
    if (mode === "off" || client.grants.compute !== true) throw new Error("this client may not think for this memory");
    const now = Date.now();
    this.memory.thoughts.tidyThoughts(mode);
    const me = req.dreamer;
    // A dreamer's id belongs to the key that first used it: another key of the same person cannot
    // renew or give back its leases, or take over its exam.
    const owner = this.sql.exec("SELECT client_id FROM dreamers WHERE id = ?", me.id).toArray()[0];
    if (owner && owner.client_id !== client.id) throw new Error(OTHER_KEY);
    if (me.model === null) return this.lookIn(req);
    this.sql.exec(
      `INSERT INTO dreamers (id, client_id, name, version, model, context, capacity, tps, first_seen, last_seen)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
       ON CONFLICT (id) DO UPDATE SET client_id = excluded.client_id, name = excluded.name, version = excluded.version, model = excluded.model,
         context = excluded.context, capacity = excluded.capacity, tps = COALESCE(excluded.tps, tps), last_seen = excluded.last_seen`,
      me.id, client.id, me.name, me.version, me.model, me.context, me.capacity, me.tokensPerSecond, now,
    );
    this.memory.jobs.unstick(me, now);
    const logged = Number(this.sql.exec("SELECT COALESCE(MAX(seq), 0) AS n FROM audit").toArray()[0]?.n ?? 0);

    // 1. What the dreamer hands in. A thought is taken from the dreamer that holds it, or while
    // nobody else has taken it since: its answer belongs to its prompt, whoever was slow.
    const ignored: string[] = [];
    const answered: number[] = [];
    for (const r of req.results) {
      const t = this.sql.exec("SELECT id, class, job_seq, state, dreamer FROM thoughts WHERE id = ?", r.id).toArray()[0];
      const mine = t && ((t.state === "leased" && t.dreamer === me.id) || (t.state === "pending" && (t.class !== "exam" || t.dreamer === me.id)));
      if (!t || !mine) {
        ignored.push(r.id);
        continue;
      }
      if (r.text !== undefined) {
        this.sql.exec(
          "UPDATE thoughts SET state = 'done', result = ?, model = ?, usage = ?, dreamer = ?, leased_until = NULL, done_at = ? WHERE id = ?",
          r.text, me.model, JSON.stringify(r.usage ?? {}), me.id, now, t.id,
        );
        this.sql.exec("UPDATE dreamers SET thoughts_done = thoughts_done + 1, tokens_out = tokens_out + ? WHERE id = ?", r.usage?.completion_tokens ?? 0, me.id);
      } else if (r.retry) {
        // The dreamer could not finish for a reason of its own: anyone may take it again.
        this.sql.exec("UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE id = ?", t.id);
        continue;
      } else {
        this.sql.exec("UPDATE thoughts SET state = 'failed', error = ?, dreamer = ?, leased_until = NULL, done_at = ? WHERE id = ?", r.error ?? "", me.id, now, t.id);
      }
      if (t.job_seq == null) continue;
      // The job runs again once nothing it asked for is open any more. A dream pass runs again
      // with every answer: its neighbourhoods are independent of each other, and the next one
      // goes out in the exchange that brought this answer.
      const freed = this.sql
        .exec(
          `UPDATE jobs SET waiting = 0, not_before = ?1 WHERE seq = ?2 AND waiting = 1
             AND (kind = 'dream' OR NOT EXISTS (SELECT 1 FROM thoughts WHERE job_seq = ?2 AND state IN ('pending', 'leased'))) RETURNING seq`,
          now, t.job_seq,
        )
        .toArray();
      if (freed.length) answered.push(Number(t.job_seq));
    }

    // 2. Leases: renewed for what is still being thought about, given back when the dreamer leaves.
    for (const id of req.working) {
      // Also one whose lease ran out a moment ago and that nobody else took: the dreamer is still at it.
      // Only within the time one hand-out can be kept alive, counted from the hand-out: after
      // that the lease ends where it is and is not taken up again (MAX_HOLD_SECONDS).
      this.sql.exec(
        `UPDATE thoughts SET state = 'leased', leased_until = MIN(?1 + ?4, COALESCE(leased_at, created_at) + ?5)
         WHERE id = ?2 AND dreamer = ?3 AND (state = 'leased' OR (state = 'pending' AND class != 'exam')) AND COALESCE(leased_at, created_at) + ?5 > ?1`,
        now, id, me.id, LEASE_SECONDS * 1000, MAX_HOLD_SECONDS * 1000,
      );
    }
    // A thought leased to this dreamer that the exchange neither answered nor names is not being
    // thought about: its process ended without a goodbye and a new one is asking. It goes back
    // in the queue now instead of when its lease runs out, so a dreamer that was stopped hard
    // goes on with its next exchange. It is handed out again like any other thought; a late
    // answer to it is still taken while nobody else was handed the work.
    this.sql.exec(
      "UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE state = 'leased' AND dreamer = ?1 AND id NOT IN (SELECT value FROM json_each(?2))",
      me.id, JSON.stringify(req.working),
    );
    if (req.leaving) this.sql.exec("UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE state = 'leased' AND dreamer = ?", me.id);

    this.memory.thoughts.unask(me, req);

    // 3. The exam, 4. the jobs, 5. the next thoughts.
    const exam = this.examine(me, now, req.retakeExam === true);
    if (!req.leaving && exam.state !== "pending") this.memory.jobs.releaseTo(exam);
    const pumped = req.leaving ? true : await this.pump(me, exam, req.want, answered);
    const thoughts = req.leaving ? [] : this.lease(me, exam, req.want);

    const byClass: Record<string, number> = {};
    for (const r of this.sql.exec("SELECT class, COUNT(*) AS n FROM thoughts WHERE state IN ('pending', 'leased') GROUP BY class").toArray()) byClass[String(r.class)] = Number(r.n);
    const unasked = this.memory.thoughts.unasked();
    if (unasked) byClass.extract = (byClass.extract ?? 0) + unasked;
    const mine =
      Number(this.sql.exec("SELECT COUNT(*) AS n FROM thoughts WHERE state = 'leased' AND dreamer = ?", me.id).toArray()[0]?.n ?? 0) + this.leasable(me, exam, 1).length;
    const soon = this.sql
      .exec("SELECT 1 FROM jobs WHERE waiting = 0 AND attempts < ? AND not_before <= ? AND kind NOT IN ('purge', 'embed') LIMIT 1", MAX_JOB_ATTEMPTS, Date.now() + 60_000)
      .toArray().length;
    // A conversation this dreamer could be handed next (the visit ran out of time before it was reached).
    const more = exam.state !== "pending" && !req.leaving && this.memory.jobs.dueJob(null, exam, new Set(), me) !== undefined;
    const done = pumped && mine === 0 && soon === 0 && !more && exam.state !== "pending";

    // What is due and not waiting is the alarm's from here on.
    const pendingVectors = this.sql.exec(`SELECT 1 FROM outbox WHERE attempts < ? AND ${this.memory.outbox.outboxDoable} LIMIT 1`, OUTBOX_MAX_ATTEMPTS).toArray().length;
    const next = this.memory.jobs.nextJobAt();
    if (pendingVectors) await this.memory.jobs.kick(100);
    else if (next !== null && next !== undefined) await this.memory.jobs.kick(Math.max(Number(next) - Date.now(), 100));

    return {
      protocol: PROTOCOL,
      thoughts,
      ignored,
      effects: this.effectsSince(logged),
      queue: {
        jobs_waiting: this.memory.jobs.jobsWaiting(),
        open: Object.values(byClass).reduce((a, b) => a + b, 0),
        by_class: byClass,
      },
      exam,
      poll_seconds: done ? 60 : 5,
      done,
      ...(this.memory.handedVectors.takesVectors ? { vectors: this.memory.handedVectors.countWithoutVector(null) } : {}),
    };
  }

  /**
   * The exchange of a dreamer that names no model. A dreamer signs in before it has one, to
   * learn whether the sign-in works; fetching a model can then take long, or fail. Without a
   * model it can do no work, so it is not one of the person's dreamers: nothing is written
   * for it (no row, no exam), it is handed nothing, and no job is run or parked on its
   * account. With DREAMERS=on the person's work goes on with the instance's own model as if
   * it had not called. A dreamer of the same id that named a model before stays as it is.
   *
   * The answer is the usual one and true: what waits, no thoughts, and an exam that is not
   * sat yet, with the reason. A result needs a model that wrote it, so every result is in
   * `ignored`. `leaving` still gives back what the id holds.
   */
  private lookIn(req: ExchangeRequest): ExchangeResponse {
    if (req.leaving) this.sql.exec("UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE state = 'leased' AND dreamer = ?", req.dreamer.id);
    const byClass: Record<string, number> = {};
    for (const r of this.sql.exec("SELECT class, COUNT(*) AS n FROM thoughts WHERE state IN ('pending', 'leased') AND class != 'exam' GROUP BY class").toArray()) byClass[String(r.class)] = Number(r.n);
    const unasked = this.memory.thoughts.unasked();
    if (unasked) byClass.extract = (byClass.extract ?? 0) + unasked;
    return {
      protocol: PROTOCOL,
      thoughts: [],
      ignored: req.results.map((r) => r.id),
      effects: [],
      queue: { jobs_waiting: this.memory.jobs.jobsWaiting(), open: Object.values(byClass).reduce((a, b) => a + b, 0), by_class: byClass },
      exam: EXAM_NO_MODEL,
      poll_seconds: 60,
      done: false,
    };
  }

  /**
   * The exam of a dreamer for the model it reports: the stored result, or the questions it
   * still has to answer. The questions are the real system prompts with made-up input, graded
   * by the validators the jobs use (src/thoughts.ts). It keeps a person from spending hours on
   * a model that cannot do the work. It is not a trust boundary: the guards check every answer.
   */
  private examine(me: DreamerInfo, now: number, retake = false): ExamResult {
    const model = dreamerMark(me.model, me.version);
    if (retake) {
      // The person asked for the exam again (a fixed model server, other settings): the stored
      // result for what this dreamer runs now is dropped, and so is an exam it was sitting.
      const kept = this.sql.exec("SELECT exam FROM dreamers WHERE id = ?", me.id).toArray()[0]?.exam;
      let all: Record<string, unknown> = {};
      try {
        all = JSON.parse(String(kept ?? "{}")) as Record<string, unknown>;
      } catch {
        // a broken record starts over
      }
      delete all[model];
      this.sql.exec("UPDATE dreamers SET exam = ? WHERE id = ?", JSON.stringify(all), me.id);
      this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer = ?", me.id);
    }
    const row = this.sql.exec("SELECT model, version, exam FROM dreamers WHERE id = ?", me.id).toArray()[0];
    const stored = examOf(row, true);
    if (stored.state !== "pending") return stored;
    // A stored result that answered other questions (the instance gained or lost a case since)
    // is dropped here, at the dreamer's exchange, so everyone sees that it sits the exam again.
    if (examOf(row).state !== "pending") {
      try {
        const kept = JSON.parse(String(row?.exam ?? "{}")) as Record<string, unknown>;
        delete kept[model];
        this.sql.exec("UPDATE dreamers SET exam = ? WHERE id = ?", JSON.stringify(kept), me.id);
      } catch {
        // a broken record starts over below
      }
    }
    const asked = () =>
      this.sql
        .exec("SELECT state, result, extra FROM thoughts WHERE class = 'exam' AND dreamer = ?", me.id)
        .toArray()
        .map((t) => ({ state: String(t.state), result: t.result, ...(JSON.parse(String(t.extra)) as { exam: string; model: string }) }));
    let rows = asked();
    if (!rows.length || rows.some((t) => t.model !== model) || EXAM_CASES.some((c) => !rows.some((t) => t.exam === c.name))) {
      // A new dreamer, a new model, or questions that are no longer the exam's (the instance was
      // updated while the dreamer was away): it sits the exam from the start.
      this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer = ?", me.id);
      for (const c of EXAM_CASES) {
        const fits = fitsContext(c.system.length + c.user.length, c.maxTokens, me.context);
        this.sql.exec(
          `INSERT INTO thoughts (id, key, class, slot, system, user, max_tokens, extra, state, dreamer, error, created_at, done_at)
           VALUES (?, ?, 'exam', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          `th_${newId()}`, `exam:${me.id}:${c.name}`, c.system, c.user, c.maxTokens,
          JSON.stringify({ json: c.json, thinking: c.thinking, temperature: 0, exam: c.name, model }),
          fits ? "pending" : "failed", me.id, fits ? null : "does not fit the context window", now, fits ? null : now,
        );
      }
      this.sql.exec("UPDATE dreamers SET exam_model = ? WHERE id = ?", me.model, me.id);
      rows = asked();
    }
    if (rows.some((t) => t.state === "pending" || t.state === "leased")) return examResult({});
    const reasons: Record<string, string | null> = {};
    for (const c of EXAM_CASES) {
      const t = rows.find((x) => x.exam === c.name);
      reasons[c.name] = t?.state === "done" ? c.grade(String(t.result ?? "")) : "the dreamer could not answer";
    }
    const result = examResult(reasons);
    let all: Record<string, ExamResult> = {};
    try {
      all = JSON.parse(String(row?.exam ?? "{}")) as Record<string, ExamResult>;
    } catch {
      // a broken record starts over
    }
    delete all[model];
    all[model] = { ...result, asked: examAsked() } as ExamResult;
    // The newest few models are enough to switch back and forth without a new exam.
    for (const old of Object.keys(all).slice(0, -8)) delete all[old];
    this.sql.exec("UPDATE dreamers SET exam = ?, exam_model = ? WHERE id = ?", JSON.stringify(all), me.model, me.id);
    this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer = ?", me.id);
    return result;
  }

  /**
   * Pending thoughts a dreamer may take, most urgent first: only classes it passed (while the
   * exam runs, only its exam questions), and only what fits its context window. A thought that
   * fits no dreamer waits for a bigger one, or for the end of patience. Within a class, what
   * this dreamer held last comes first: work it gave back goes to it again.
   */
  private leasable(me: DreamerInfo, exam: ExamResult, limit: number, upTo = 9): Row[] {
    if (limit <= 0) return [];
    const classes: ThoughtClass[] = (exam.state === "pending" ? (["exam"] as ThoughtClass[]) : WORK_CLASSES.filter((c) => exam.classes[c])).filter((c) => PRIORITY[c] <= upTo);
    const order = Object.entries(PRIORITY).map(([c, p]) => `WHEN '${c}' THEN ${p}`).join(" ");
    return this.sql
      .exec(
        `SELECT id FROM thoughts
         WHERE state = 'pending' AND class IN (SELECT value FROM json_each(?1)) AND (class != 'exam' OR dreamer = ?2)
           AND (?3 IS NULL OR (length(system) + length(user) + 2) / 3 + max_tokens <= ?3)
           AND (job_seq IS NULL OR job_seq IN (SELECT seq FROM jobs WHERE attempts < ?5))
           AND (?6 OR class = 'exam' OR json_extract(extra, '$.atoms') IS NULL)
         ORDER BY CASE class ${order} ELSE 9 END, (dreamer IS ?2) DESC, created_at, id LIMIT ?4`,
        JSON.stringify(classes), me.id, me.context, limit, MAX_JOB_ATTEMPTS, exam.atoms ? 1 : 0,
      )
      .toArray();
  }

  /** Leases up to `want` thoughts to a dreamer. */
  private lease(me: DreamerInfo, exam: ExamResult, want: number): WireThought[] {
    const now = Date.now();
    const until = now + LEASE_SECONDS * 1000;
    return this.leasable(me, exam, want).map(({ id }) => {
      const t = this.sql
        .exec("UPDATE thoughts SET state = 'leased', dreamer = ?, leased_until = ?, leased_at = ? WHERE id = ? RETURNING id, class, system, user, max_tokens, extra", me.id, until, now, id)
        .toArray()[0]!;
      const extra = JSON.parse(String(t.extra ?? "{}")) as Partial<ThoughtExtra>;
      return {
        id: String(t.id), class: String(t.class) as ThoughtClass, system: String(t.system), user: String(t.user), max_tokens: Number(t.max_tokens),
        temperature: extra.temperature ?? 0, json: extra.json === true, thinking: extra.thinking === true, lease_seconds: LEASE_SECONDS,
      };
    });
  }

  /**
   * The pipeline of the alarm, driven by an exchange: the vector outbox first, then jobs. The
   * jobs whose thought was just answered run first. Then more work is started until the
   * dreamer can be handed what it asked for, nothing is left to run, or about PUMP_MS have
   * passed. False when the alarm is at work right now: it runs what was answered.
   */
  private async pump(me: DreamerInfo, exam: ExamResult, want: number, answered: number[]): Promise<boolean> {
    if (this.memory.jobs.busy) return false;
    this.memory.jobs.busy = true;
    try {
      const userId = this.memory.meta("user_id")!;
      const deadline = Date.now() + PUMP_MS;
      const first = [...answered];
      const left = new Set<number>();
      const due = (seq: number | null) => this.memory.jobs.dueJob(seq, exam, left, me);
      // The thoughts that go out before those of a job of this kind. While the dreamer can be handed
      // enough of them, the job need not start yet; a job of an earlier kind still does.
      const ahead: Record<string, number> = { extract: PRIORITY.extract, type: PRIORITY.records, reflect: PRIORITY.entities, dream: PRIORITY.dream, backfill: PRIORITY.dream };
      for (let round = 0; round < 200 && Date.now() < deadline; round++) {
        if ((await this.memory.outbox.drainOutbox(userId)) !== "ok") break;
        // What came in since the last alarm must not go out as something to dream about.
        this.memory.jobs.markInterim();
        this.memory.dreaming.wakeDream();
        let job: Row | undefined;
        while (!job && first.length) job = due(first.shift()!);
        if (!job) {
          job = due(null);
          if (this.leasable(me, exam, want, job ? (ahead[String(job.kind)] ?? 0) : 9).length >= want) break;
          // Conversations that this dreamer will read are still waiting for the one before them.
          // A reflection or a dream pass does not start ahead of them: it would write its digests
          // and merges without what they bring. Filing records goes on.
          if ((!job || job.kind === "reflect" || job.kind === "dream" || job.kind === "backfill") && exam.classes.extract && this.memory.thoughts.unasked() > 0) break;
        }
        if (!job) {
          // Nothing else to run: dreaming takes what is left of the dreamer's time, then older notes do.
          if (!this.startDream(exam) && !this.memory.relations.startRelate(exam) && !this.memory.backfill.startBackfill(me, exam)) break;
          continue;
        }
        // "again": the alarm runs it, with the instance's own model if need be.
        if ((await this.memory.jobs.runJob(job, { exchange: true, want })) === "again") left.add(Number(job.seq));
        // Reflection (and dreaming) can merge or rewrite notes, which drops their records: file them again.
        if (job.kind === "reflect" || job.kind === "dream") this.memory.jobs.queueRecords();
      }
      return true;
    } finally {
      this.memory.jobs.busy = false;
    }
  }

  /**
   * Starts a dream job for a dreamer that has nothing else to do, when the pass is unfinished
   * or notes arrived since it ended. Its ref "dreamer" skips the wait for a quiet memory: the
   * person started a dreamer on purpose, and an answer to a stale prompt is never read.
   */
  private startDream(exam: ExamResult): boolean {
    if (!exam.classes.dream || !this.memory.dreaming.dreamingOn || !this.memory.models.extractionEnabled || this.memory.dreaming.dreamPending() || this.memory.dreaming.dreamDay().paused) return false;
    const s = this.memory.dreaming.dreamState();
    if (s.doneAt !== undefined) {
      const fresh = this.sql
        .exec(`SELECT 1 FROM items i WHERE i.kind = 'note' AND i.status = 'active' AND i.origin != 'reflection' AND i.fades_at IS NULL AND i.created_at > ? AND NOT ${FOREIGN} LIMIT 1`, s.doneAt)
        .toArray()[0];
      if (!fresh && !this.memory.meta("dream_late") && !this.memory.dreaming.dreamReviewSeed()) return false;
      this.memory.dreaming.nextDreamPass(s);
    }
    this.sql.exec("DELETE FROM meta WHERE key = 'dream_wake'");
    this.memory.jobs.enqueue("dream", "dreamer");
    return true;
  }

  /** What changed since an audit row, as counts per class of work. Never content. */
  private effectsSince(seq: number): Effect[] {
    const out = new Map<string, Effect>();
    const of = (cls: string) => {
      let e = out.get(cls);
      if (!e) out.set(cls, (e = { class: cls, merged: 0, superseded: 0, rewritten: 0, rollups: 0, notes: 0, records: 0 }));
      return e;
    };
    for (const a of this.sql.exec("SELECT action, detail FROM audit WHERE seq > ? AND client_id LIKE 'system:%' ORDER BY seq", seq).toArray()) {
      let d: Record<string, unknown> = {};
      try {
        d = (JSON.parse(String(a.detail ?? "{}")) ?? {}) as Record<string, unknown>;
      } catch {
        // a row without counts
      }
      const n = (k: string) => Number(d[k] ?? 0) || 0;
      if (a.action === "extract") {
        of("extract").notes += n("new") + n("update") + n("contradicts");
        of("extract").superseded += n("update");
      } else if (a.action === "records") of("records").records += n("filed");
      else if (a.action === "reflect") of("reflect").merged += n("merged");
      else if (a.action === "dispute.settle") of("settle").superseded += d.verdict === "newer" || d.verdict === "older" ? 1 : 0;
      else if (a.action === "dream.merge") of("dream").merged++;
      else if (a.action === "dream.supersede") of("dream").superseded++;
      else if (a.action === "dream.rewrite") of("dream").rewritten++;
      else if (a.action === "dream.rollup") of("dream").rollups++;
    }
    return [...out.values()].filter((e) => e.merged + e.superseded + e.rewritten + e.rollups + e.notes + e.records > 0);
  }
}
