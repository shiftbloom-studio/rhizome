// SPDX-License-Identifier: MIT
//
// Model answers that come from a person's dreamers: a job asks for a thought, is parked until it is there, and
// builds the same prompt when it goes on. Wire formats are in src/thoughts.ts.

import { ATOM_EXTRACTION_TOKENS } from "../atom-extract";
import { newId } from "../ids";
import {
  DREAMER_TTL_MS,
  EXAM_PRESENT_MS,
  MAX_HOLD_SECONDS,
  RETRY_TEMPERATURES,
  asksForAtoms,
  Waiting,
  classOfPrompt,
  fitsContext,
  INGESTION_CLASSES,
  INGESTION_JOBS,
  promptForDreamer,
  callForDreamer,
  thoughtKey,
  type DreamerInfo,
  type DreamersMode,
  type ExchangeRequest,
  type ThoughtExtra,
  type WorkClass,
} from "../thoughts";
import { DAY_MS, MAX_JOB_ATTEMPTS, type Pin, type PinRef, RECALLABLE, examOf, noteSum } from "./shared";
import { Part } from "./part";

export class Thoughts extends Part {
  /**
   * True when one of the person's dreamers can do a class: it passed the exam for it, or is
   * sitting the exam right now. A dreamer whose exam is open counts only while it was seen
   * within EXAM_PRESENT_MS: one that left in the middle must not make every job wait. A row
   * without a model is no dreamer (see `lookIn`; instances wrote such rows before).
   */
  private dreamerFor(cls: WorkClass): boolean {
    const lately = Date.now() - EXAM_PRESENT_MS;
    return this.sql
      .exec("SELECT model, version, exam, last_seen FROM dreamers WHERE model IS NOT NULL")
      .toArray()
      .some((d) => {
        const exam = examOf(d);
        return exam.state === "pending" ? Number(d.last_seen) >= lately : exam.classes[cls];
      });
  }

  /** True when model calls of a class go to a dreamer for this person: always with DREAMERS=only, with INGESTION=dreamer for what comes in, with "on" when a dreamer of theirs can do the class. */
  dreamersTake(cls: WorkClass): boolean {
    const mode = this.memory.models.dreamers;
    return mode === "only" || (this.memory.models.readsByDreamer && INGESTION_CLASSES.includes(cls)) || (mode === "on" && this.dreamerFor(cls));
  }

  /**
   * Whether the running extraction asks a dreamer for atoms too: one that can was here lately and has
   * the room. Once the question is with a dreamer or answered, the job stays with it.
   */
  dreamerTakesAtoms(system: string, user: string): boolean {
    const pins = this.memory.jobs.run?.memo.pins as Record<string, Pin> | undefined;
    const t = pins?.extract && this.sql.exec("SELECT state, extra FROM thoughts WHERE id = ?", pins.extract.t).toArray()[0];
    if (t) {
      if ((JSON.parse(String(t.extra ?? "{}")) as Partial<ThoughtExtra>).atoms !== true) return false;
      if (t.state !== "pending") return true;
    }
    const able = this.atomReaderAround(promptForDreamer(system).length + user.length);
    // It left before it took the question: the next one is put anew, for facts alone.
    if (t && !able) delete pins!.extract;
    return able;
  }

  /** Whether a dreamer that passed the exam question about atoms and has room for this prompt was here lately. */
  private atomReaderAround(chars: number): boolean {
    return this.sql
      .exec("SELECT model, version, exam, context FROM dreamers WHERE model IS NOT NULL AND last_seen >= ?", Date.now() - EXAM_PRESENT_MS)
      .toArray()
      .some((d) => examOf(d).atoms === true && fitsContext(chars, ATOM_EXTRACTION_TOKENS, d.context == null ? null : Number(d.context)));
  }

  /** The same for the job that is running. An exchange never calls the instance's own model. */
  viaDreamer(cls: WorkClass): boolean {
    const run = this.memory.jobs.run;
    if (!run || run.own || this.memory.models.dreamers === "off") return false;
    return run.exchange || this.dreamersTake(cls);
  }

  /**
   * A model call inside a job, answered through a thought. Returns the answer when it is in,
   * null when the instance's own model is to be asked, and throws Waiting when the job has to
   * wait. The thought is found by the key of the whole call, so an answer can only ever be
   * read by the prompt that asked for it: when memory changed in between, the job builds
   * another prompt, finds no answer under its key and asks again.
   */
  async think(system: string, user: string, maxTokens: number, extra: ThoughtExtra): Promise<string | null> {
    const run = this.memory.jobs.run;
    const cls = classOfPrompt(system);
    if (!run || !cls) {
      if (this.memory.models.dreamers === "only") throw new Error("DREAMERS=only: a model call outside a job cannot wait for a dreamer");
      return null;
    }
    // From here on the call is a dreamer's: it carries the prompt a dreamer is given. A null
    // from this function sends the caller to the instance's own model with its own prompt.
    system = promptForDreamer(system);
    if (asksForAtoms(system)) extra = { ...extra, atoms: true };
    ({ maxTokens, extra } = callForDreamer(system, maxTokens, extra));
    const slot = run.slot++;
    // A try after answers that could not be used asks at a higher temperature: at 0 the same
    // model would give the same answer again.
    const tries = Number(run.memo.tries ?? 0);
    if (tries > 0) extra = { ...extra, temperature: RETRY_TEMPERATURES[Math.min(tries, RETRY_TEMPERATURES.length) - 1]! };
    const key = await thoughtKey(cls, system, user, maxTokens, extra);
    const now = Date.now();
    const t = this.sql
      .exec("SELECT id, state, slot, result, used_at, model FROM thoughts WHERE job_seq = ? AND key = ? AND state != 'void' ORDER BY created_at, id LIMIT 1", run.seq, key)
      .toArray()[0];
    if (t) run.touched.add(String(t.id));
    if (t?.state === "done") {
      if (t.model != null) run.by.add(String(t.model));
      if (t.used_at == null) {
        this.sql.exec("UPDATE thoughts SET used_at = ? WHERE id = ?", now, t.id);
        run.moved = true;
      }
      return String(t.result ?? "");
    }
    if (!this.viaDreamer(cls)) return null;
    const on = this.memory.models.dreamersFor(run.kind) === "on";
    if (t?.state === "failed") {
      // The dreamer could not do it. With DREAMERS=on the instance's own model takes the job from
      // here, though never inside an exchange: there the job is left for the alarm.
      if (!on) throw new Error(`thought ${t.id} could not be done by the dreamer`);
      if (run.exchange) throw new Waiting(null, slot);
      run.own = true;
      return null;
    }
    if (t) {
      if (Number(t.slot) !== slot) this.sql.exec("UPDATE thoughts SET slot = ? WHERE id = ?", slot, t.id);
      throw new Waiting(String(t.id), slot);
    }
    // No dreamer of this person can do the class: the alarm lets the instance's own model do it.
    if (on && run.exchange && !this.dreamerFor(cls)) throw new Waiting(null, slot);
    // Memory was cut while this run awaited something: the prompt may quote what was just forgotten.
    if (run.forgets !== this.memory.jobs.forgets) throw new Waiting(null, slot);
    // A reflection is queued at night, and a dreamer may come hours later. Its questions are put
    // when the dreamer is there (the exchange runs it after the day's conversations were read),
    // so they are about memory as it is then. Until then it waits without a thought.
    if (!run.exchange && run.kind === "reflect") throw new Waiting(null, slot, true);
    const id = `th_${newId()}`;
    this.sql.exec(
      `INSERT INTO thoughts (id, key, class, job_seq, slot, system, user, max_tokens, extra, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      id, key, cls, run.seq, slot, system, user, maxTokens, JSON.stringify(extra), now,
    );
    run.touched.add(id);
    throw new Waiting(id, slot);
  }

  /**
   * A model call of the running job whose prompt was fixed when it was first asked (see `asked`),
   * as long as its thought is still there: the prompt as it was sent, and the notes it showed.
   * Null when the call was never asked or its thought is gone (forget, the end of patience),
   * and then the job builds the prompt from memory as it is now.
   */
  pinned(name: string): { user: string; refs: PinRef[]; x?: string } | null {
    const run = this.memory.jobs.run;
    if (!run || this.memory.models.dreamers === "off") return null;
    const pins = run.memo.pins as Record<string, Pin> | undefined;
    const p = pins?.[name];
    if (!p) return null;
    const t = this.sql.exec("SELECT user FROM thoughts WHERE id = ? AND job_seq = ? AND state != 'void'", p.t, run.seq).toArray()[0];
    if (!t) {
      delete pins![name];
      return null;
    }
    return { user: String(t.user), refs: p.refs, ...(p.x === undefined ? {} : { x: p.x }) };
  }

  /**
   * Makes a model call of the running job and, when it has to wait for a thought, pins it
   * under `name`: the thought, and the notes its prompt shows (`refs`, see pinRefs). A later
   * run of the job then asks with the prompt of that thought instead of building one from
   * memory, so the answer is found whatever other jobs wrote in between. What the answer says
   * about a note is used only while that note is unmoved (see `unmoved`). The memo keeps ids
   * and checksums, never text: the text stays in the thought, which forget deletes.
   */
  async asked<T>(name: string, refs: PinRef[], call: () => Promise<T>, x?: string): Promise<T> {
    try {
      return await call();
    } catch (err) {
      const run = this.memory.jobs.run;
      if (err instanceof Waiting && err.thought !== null && run) {
        const pins = (run.memo.pins ??= {}) as Record<string, Pin>;
        // The first wait is for the prompt itself; a later one may be for its "answer again" follow-up.
        pins[name] ??= { t: err.thought, refs, ...(x === undefined ? {} : { x }) };
      }
      throw err;
    }
  }

  /**
   * The model to name for what the running job writes: the dreamer's, when its answers came
   * through thoughts, and the instance's setting otherwise. So a note, a record and the activity
   * log say who did the thinking.
   */
  author(setting: string): string {
    const by = this.memory.jobs.run?.by;
    return by && by.size ? [...by].join(" + ") : setting;
  }

  /** Forgets a pinned call: what it showed has moved, so the job asks again from memory as it is now. */
  unpin(name: string): void {
    const pins = this.memory.jobs.run?.memo.pins as Record<string, Pin> | undefined;
    if (pins) delete pins[name];
  }

  /** Checksums of current notes by id: what a prompt shows of a note (scope, start of validity, text). */
  private sums(ids: string[]): Map<string, string> {
    const out = new Map<string, string>();
    const rows = this.sql
      .exec(`SELECT id, scope, content, valid_from FROM items WHERE kind = 'note' AND status IN ${RECALLABLE} AND id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))
      .toArray();
    for (const r of rows) out.set(String(r.id), noteSum(String(r.scope), r.valid_from == null ? null : Number(r.valid_from), String(r.content)));
    return out;
  }

  /** Notes as a pin keeps them: the id and a checksum of what was shown. */
  pinRefs(ids: string[]): PinRef[] {
    const sums = this.sums(ids);
    return ids.map((id) => [id, sums.get(id) ?? ""]);
  }

  /** The pinned notes that are still what the prompt showed: there, current, same scope, same text. */
  unmoved(refs: PinRef[]): Set<string> {
    const sums = this.sums(refs.map(([id]) => id));
    return new Set(refs.filter(([id, sum]) => sum !== "" && sums.get(id) === sum).map(([id]) => id));
  }

  /**
   * Housekeeping for thoughts, cheap enough for every alarm and exchange: leases that ran out
   * go back to pending, thoughts without a job and old failed or void ones are deleted, and
   * dreamers that stayed away for a month are forgotten. With dreamers off, whatever a former
   * mode left behind is released.
   */
  tidyThoughts(mode: DreamersMode): void {
    const now = Date.now();
    if (mode === "off") {
      this.sql.exec("UPDATE jobs SET waiting = 0, not_before = MIN(not_before, ?) WHERE waiting = 1", now);
      this.sql.exec("DELETE FROM thoughts");
      return;
    }
    // Jobs from before INGESTION or DREAMERS were set: what was left to the instance's own model is a dreamer's again.
    if (mode === "only" || this.memory.models.readsByDreamer) {
      this.sql.exec("UPDATE jobs SET memo = json_remove(memo, '$.own') WHERE kind != 'backfill' AND (?1 OR kind IN (SELECT value FROM json_each(?2))) AND json_extract(memo, '$.own') IS NOT NULL", mode === "only" ? 1 : 0, JSON.stringify(INGESTION_JOBS));
    }
    // A conversation that was read waited for vectors before notes could be stored without them.
    this.sql.exec("UPDATE jobs SET waiting = 0, not_before = MIN(not_before, ?), memo = json_remove(memo, '$.vectors') WHERE waiting = 1 AND json_extract(memo, '$.vectors') IS NOT NULL", now);
    // A lease that was kept alive until its hand-out's time was up (see the renewal in `exchange`)
    // is counted for the dreamer that held it, so the person can see one that holds work and does
    // not answer. It counts for nothing else: no try of the job, and the dreamer is handed work as before.
    const over = `t.state = 'leased' AND t.leased_until < ?1 AND t.leased_until >= COALESCE(t.leased_at, t.created_at) + ${MAX_HOLD_SECONDS * 1000}`;
    this.sql.exec(
      `UPDATE dreamers SET timed_out = timed_out + (SELECT COUNT(*) FROM thoughts t WHERE t.dreamer = dreamers.id AND ${over})
       WHERE EXISTS (SELECT 1 FROM thoughts t WHERE t.dreamer = dreamers.id AND ${over})`,
      now,
    );
    this.sql.exec("UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE state = 'leased' AND leased_until < ?", now);
    // Also the thoughts of a job that used up its tries: it never runs again, so nobody would
    // read their answers. Without this they could still be handed out and answered for nothing
    // (a dream pass has up to DREAM_FLYING of them). An answer that comes now is in `ignored`.
    this.sql.exec("DELETE FROM thoughts WHERE job_seq IS NOT NULL AND job_seq NOT IN (SELECT seq FROM jobs WHERE attempts < ?)", MAX_JOB_ATTEMPTS);
    // Not exam rows: an exam can pause for longer than a day (a laptop closed overnight), and its
    // rows go when it is graded or when the dreamer is forgotten.
    // An exam that was opened for a dreamer without a model, before such a dreamer stopped getting one.
    this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer IN (SELECT id FROM dreamers WHERE model IS NULL)");
    this.sql.exec("DELETE FROM thoughts WHERE state IN ('failed', 'void') AND class != 'exam' AND COALESCE(done_at, created_at) < ?", now - DAY_MS);
    this.sql.exec("DELETE FROM thoughts WHERE state = 'done' AND class != 'exam' AND job_seq IS NULL AND done_at < ?", now - DAY_MS);
    for (const d of this.sql.exec("DELETE FROM dreamers WHERE last_seen < ? RETURNING id", now - DREAMER_TTL_MS).toArray()) {
      this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer = ?", d.id);
    }
  }

  /**
   * Called by forget, inside its transaction. Prompts and answers can quote what was just
   * forgotten, so every thought goes, used or not, and the jobs that waited for one run again
   * and ask with what memory holds now. A late answer to a deleted thought is ignored.
   */
  dropThoughts(): void {
    this.memory.jobs.forgets++;
    this.sql.exec("DELETE FROM thoughts WHERE class != 'exam'");
    // An error from before parseJsonObject left them out can quote the first words of an answer.
    this.sql.exec("UPDATE jobs SET last_error = 'Error: model output invalid' WHERE last_error LIKE '%model output invalid%'");
    // Jobs that waited for an answer ask again. A stuck job (see `unusable`) stays where it is:
    // it has no thought, and only another model or version lets it out.
    this.sql.exec("UPDATE jobs SET waiting = 0, not_before = ? WHERE waiting = 1 AND json_extract(memo, '$.stuck') IS NULL", Date.now());
  }

  /**
   * An extraction prompt that was handed out and came back unanswered (the lease ran out, the
   * dreamer left or gave it back) is stale by the next hand-out. It is dropped, and its job
   * waits without a thought again, so the next visit builds the prompt from memory as it is
   * then. Called by an exchange after it took the results, so a late answer is still read.
   * Nothing was answered, so nothing is wasted and no try is counted.
   *
   * A dreamer that asks for nothing (`want` 0) takes nothing away: it only hands in results or
   * renews, and drops nothing but what it held itself and no longer names under `working`. So a
   * prompt whose lease is over (the hand-out's time was up) stays while its slow holder is still
   * at it and nobody has asked for the work, whoever else calls in between: its answer is taken
   * when it comes. The first dreamer that asks for work (`want` above 0), the holder included,
   * gets the prompt built again.
   */
  unask(me: DreamerInfo, req: ExchangeRequest): void {
    const back = this.sql
      .exec(
        `SELECT j.seq, j.memo FROM jobs j WHERE j.kind = 'extract' AND j.waiting = 1
           AND EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j.seq AND t.state = 'pending' AND t.dreamer IS NOT NULL
                         AND NOT (?3 = 0 AND (t.dreamer != ?1 OR t.id IN (SELECT value FROM json_each(?2)))))
           AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j.seq AND t.state IN ('leased', 'done', 'failed'))`,
        me.id, JSON.stringify(req.working), req.want,
      )
      .toArray();
    // A question about atoms that was put for a dreamer that has left since: nobody else is given it,
    // and it would hold the later conversations of its scope too.
    if (req.want > 0) {
      const open = this.sql
        .exec(
          `SELECT j.seq, j.memo, length(t.system) + length(t.user) AS chars FROM jobs j JOIN thoughts t ON t.job_seq = j.seq
           WHERE j.kind = 'extract' AND j.waiting = 1 AND t.state = 'pending' AND t.dreamer IS NULL AND json_extract(t.extra, '$.atoms') = 1`,
        )
        .toArray();
      back.push(...open.filter((j) => !this.atomReaderAround(Number(j.chars))));
    }
    for (const j of back) {
      let memo: Record<string, unknown> = {};
      try {
        memo = JSON.parse(String(j.memo ?? "{}")) as Record<string, unknown>;
      } catch {
        // a broken memo starts the job over
      }
      delete memo.pins;
      this.sql.exec("DELETE FROM thoughts WHERE job_seq = ? AND state = 'pending'", j.seq);
      this.sql.exec("UPDATE jobs SET memo = ? WHERE seq = ?", JSON.stringify(memo), j.seq);
    }
  }

  /**
   * Conversations that wait to be read by a dreamer and have no thought yet (see `extract`).
   * They are open work of the class "extract" wherever open work is counted.
   */
  unasked(): number {
    return Number(
      this.sql
        .exec(
          `SELECT COUNT(*) AS n FROM jobs j WHERE j.kind = 'extract' AND j.attempts < ? AND (j.waiting = 1 OR ?)
             AND json_extract(j.memo, '$.stuck') IS NULL AND json_extract(j.memo, '$.own') IS NULL
             AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j.seq AND t.state != 'void')`,
          MAX_JOB_ATTEMPTS, this.memory.models.dreamersFor("extract") === "only" ? 1 : 0,
        )
        .toArray()[0]?.n ?? 0,
    );
  }
}
