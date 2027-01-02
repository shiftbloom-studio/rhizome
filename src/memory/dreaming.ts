// SPDX-License-Identifier: MIT
//
// Dreaming: walks over the notes, asks a model what belongs together, and applies what the guards let
// through. Prompt and guards are in src/dreaming.ts.

import { wordedFrom } from "../forget";
import { placeSummaries } from "../map";
import { replacedNotes } from "../rollups";
import { FOREIGN } from "../text";
import { newId } from "../ids";
import { Waiting } from "../thoughts";
import {
  DEFAULT_DREAM_MODEL,
  DREAM_DAILY_LIMIT,
  DREAM_GROUP,
  DREAM_GROUPS_PER_RUN,
  DREAM_IDLE_MS,
  DREAM_NEIGHBOUR,
  DREAM_PROMPT,
  ROLLUP_MIN,
  ROLLUPS_SHOWN,
  dreamInput,
  keepsEntries,
  planDream,
  planSize,
  type DreamNote,
  type DreamPlan,
} from "../dreaming";
import { decodeVector, importance, nearest } from "../intel";
import type { DreamAction, Trust } from "./types";
import { DAY_MS, MAX_CANDIDATES, MAX_JOB_ATTEMPTS, type PinRef, SYSTEM_DREAMING, iso } from "./shared";
import { Part } from "./part";

/** Seeds looked at per dreaming run, including ones with no close neighbours (no model call). */
const DREAM_SEEDS_PER_RUN = 300;
/** Ids remembered as already looked at in the current pass, so a neighbourhood is not sent twice. */
const DREAM_VISITED = 20_000;

/** A neighbourhood whose model call failed is asked again this many times before the pass moves on without it. */
const DREAM_TRIES = 3;
/** Neighbourhoods of a dream pass that can be out with dreamers at the same time, whatever they ask for. */
const DREAM_FLYING = 16;
/** Pause before asking again, by failed tries so far; a replayed history only waits out a rate limit. */
const DREAM_RETRY_MS = [60_000, 5 * 60_000];
const DREAM_REPLAY_RETRY_MS = [2_000, 10_000];
/** Neighbourhoods of old notes in a row that needed no change before the instance's own model reads no more old notes that day. */
const DREAM_DRY = 15;
/** Dreaming pauses for the day when the guards turned down at least this many proposals, and more than DREAM_PAUSE_RATIO times what was applied. */
const DREAM_PAUSE_REJECTED = 30;
const DREAM_PAUSE_RATIO = 4;

interface DreamDay {
  day: string;
  groups: number;
  changes: number;
  rejected: number;
  in: number;
  out: number;
  dry: number;
  rest?: boolean;
  paused?: boolean;
}

/** Default of DREAM_REVIEW_DAYS: dreaming reads a note again when it has not read it for this many days. */
const DREAM_REVIEW_DAYS = 30;
/** Notes kept in line to be read first (meta dream_late). More than this, e.g. after the embedding model changed: a full pass instead. */
export const DREAM_LATE = 20_000;

/** Where the dreaming pass is: cursor over notes (created_at, id) and what it has seen this pass. */
interface DreamState {
  at: number;
  id: string;
  visited: string[];
  passes: number;
  /** When the last pass ended. */
  doneAt?: number;
  /** The seed whose model call failed last, and how often in a row. `at`: not before then, when the job could not end to wait (see `flying`). */
  retry?: { id: string; n: number; at?: number };
  /** The notes of neighbourhoods given up in this pass: the next pass reads them first. */
  skipped?: string[];
  /**
   * Neighbourhoods that are out with a dreamer, by seed, with the notes each one marked as read.
   * The walk has gone on past them. One that comes back unread (its notes moved, its thought is
   * gone) has its notes unmarked and its seed put first in line (dream_late).
   */
  flying?: DreamFlight[];
}

interface DreamFlight {
  id: string;
  seen: string[];
}

export class Dreaming extends Part {
  get dreamingOn(): boolean {
    return this.memory.flagEnv().DREAMING === "on";
  }

  dreamPending(): boolean {
    return !!this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'dream' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray()[0];
  }

  dreamState(): DreamState {
    try {
      const s = JSON.parse(this.memory.meta("dream_state") ?? "null") as DreamState | null;
      if (s && typeof s.at === "number" && typeof s.id === "string" && Array.isArray(s.visited)) return s;
    } catch {
      // a broken state starts a new pass
    }
    return { at: 0, id: "", visited: [], passes: 0 };
  }

  saveDreamState(s: DreamState): void {
    this.memory.setMeta("dream_state", JSON.stringify({ ...s, visited: s.visited.slice(-DREAM_VISITED) }));
  }

  /**
   * The pass after a finished one. The cursor stays: notes are walked in the order
   * they were stored, so everything before it has been read, and a new note brings
   * the older notes around it along as its neighbours. Notes it passed before they
   * had an embedding (dreamLate) and neighbourhoods given up in the last pass are read first.
   */
  nextDreamPass(done: DreamState): void {
    this.saveDreamState({ at: done.at, id: done.id, visited: [], passes: done.passes });
    this.addDreamLate(done.skipped ?? []);
  }

  /** Notes in line to be read before the walk goes on. Kept apart from the state, which can be large. */
  private dreamLateIds(): string[] {
    try {
      const ids = JSON.parse(this.memory.meta("dream_late") ?? "[]") as unknown;
      return Array.isArray(ids) ? ids.map(String) : [];
    } catch {
      return [];
    }
  }

  private saveDreamLate(ids: string[]): void {
    if (ids.length) this.memory.setMeta("dream_late", JSON.stringify(ids));
    else this.sql.exec("DELETE FROM meta WHERE key = 'dream_late'");
  }

  /**
   * Puts notes in line. When more would wait than DREAM_LATE (the embedding model changed and
   * every note was embedded again), the walk starts over from the first note instead (dream.restart).
   */
  addDreamLate(ids: string[]): void {
    if (!ids.length) return;
    const late = [...new Set([...this.dreamLateIds(), ...ids])];
    if (late.length <= DREAM_LATE) {
      this.saveDreamLate(late);
      return;
    }
    const s = this.dreamState();
    this.saveDreamState({ at: 0, id: "", visited: s.visited, passes: s.passes, ...(s.flying ? { flying: s.flying } : {}) });
    this.saveDreamLate([]);
    this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.restart', ?)", Date.now(), SYSTEM_DREAMING, JSON.stringify({ late: late.length }));
  }

  /**
   * Notes the walk has passed without reading them, because they had no embedding yet
   * (the outbox set them aside, or the embedding model changed): the walk reads them first.
   * Notes read in this pass, e.g. reworded by dreaming, are not read again. Kept also while
   * dreaming is off, so they are read once it is on again. This runs with every outbox batch,
   * so the cursor and the visited ids are read in SQL, without parsing or rewriting the state.
   */
  dreamLate(ids: string[]): void {
    if (!ids.length) return;
    const behind = this.sql
      .exec(
        `SELECT i.id FROM items i, (SELECT json_extract(value, '$.at') AS at, json_extract(value, '$.id') AS cur, value AS st FROM meta WHERE key = 'dream_state') s
         WHERE i.id IN (SELECT value FROM json_each(?1)) AND i.kind = 'note' AND i.status = 'active' AND i.origin != 'reflection' AND NOT ${FOREIGN}
           AND (i.created_at < s.at OR (i.created_at = s.at AND i.rowid <= COALESCE((SELECT rowid FROM items WHERE id = s.cur), -1)))
           AND i.id NOT IN (SELECT value FROM json_each(s.st, '$.visited'))`,
        JSON.stringify(ids),
      )
      .toArray()
      .map((r) => String(r.id));
    this.addDreamLate(behind);
  }

  /** One model call of the day's dreaming budget (DREAM_DAILY_LIMIT, default 100). False when it is spent. */
  private takeDreamBudget(): boolean {
    const limit = Number(this.env.DREAM_DAILY_LIMIT ?? DREAM_DAILY_LIMIT);
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    const [d, n] = (this.memory.meta("dream_budget") ?? "").split("|");
    const used = d === day ? Number(n) || 0 : 0;
    if (Number.isFinite(limit) && used >= limit) return false;
    this.memory.setMeta("dream_budget", `${day}|${used + 1}`);
    return true;
  }

  /**
   * Today's dreaming (UTC day): neighbourhoods read, changes made, proposals the guards turned
   * down and the tokens the instance's own model used for it. `dry` counts neighbourhoods of old
   * notes in a row that needed no change; `rest` and `paused` are the two brakes (see `dream`).
   */
  dreamDay(): DreamDay {
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    try {
      const d = JSON.parse(this.memory.meta("dream_day") ?? "null") as DreamDay | null;
      if (d?.day === day) return d;
    } catch {
      // a broken row starts the day over
    }
    return { day, groups: 0, changes: 0, rejected: 0, in: 0, out: 0, dry: 0 };
  }

  /** What the person is shown about dreaming (stats): today's work and cost, and whether it holds back. */
  dreamingStats() {
    const d = this.dreamDay();
    const s = this.dreamState();
    const limit = Number(this.env.DREAM_DAILY_LIMIT ?? DREAM_DAILY_LIMIT);
    return {
      today: { groups: d.groups, changes: d.changes, rejected: d.rejected, tokens_in: d.in, tokens_out: d.out },
      daily_limit: Number.isFinite(limit) ? limit : null,
      // Old notes needed no change many times in a row: no more of them today.
      resting: d.rest === true,
      // The guards turned down most of what the model proposed: no more dreaming today.
      paused: d.paused === true,
      // Questions that wait for the person (journal rows in state "asked").
      questions: this.memory.journal.openQuestions(),
      passes: s.passes,
      last_pass_done: s.doneAt === undefined ? null : iso(s.doneAt),
    };
  }

  private dreamBudgetLeft(): boolean {
    if (this.dreamDay().paused) return false;
    const limit = Number(this.env.DREAM_DAILY_LIMIT ?? DREAM_DAILY_LIMIT);
    const [d, n] = (this.memory.meta("dream_budget") ?? "").split("|");
    return !Number.isFinite(limit) || d !== new Date(Date.now()).toISOString().slice(0, 10) || (Number(n) || 0) < limit;
  }

  /**
   * After background work settles: dream once the person has been away a while,
   * while today's budget lasts and the current pass is not done (or new notes came
   * in since it ended). The nightly reflection also starts a pass. Returns when the
   * alarm should look again. A wake time, not a job, so waiting for it does not
   * count as pending work.
   */
  scheduleIdleDream(): number | null {
    // A paused day holds for a dreamer's work too; the daily limit and the rest only for the instance's own model.
    if (!this.dreamingOn || !this.memory.models.extractionEnabled || this.dreamPending() || this.dreamDay().paused || (!this.memory.thoughts.dreamersTake("dream") && !this.dreamBudgetLeft())) return null;
    const s = this.dreamState();
    if (s.doneAt !== undefined) {
      const fresh = this.sql
        .exec(`SELECT 1 FROM items i WHERE i.kind = 'note' AND i.status = 'active' AND i.origin != 'reflection' AND i.fades_at IS NULL AND i.created_at > ? AND NOT ${FOREIGN} LIMIT 1`, s.doneAt)
        .toArray()[0];
      if (!fresh && !this.memory.meta("dream_late") && !this.dreamReviewSeed()) return null;
    }
    const at = Math.max(this.lastActivity() + DREAM_IDLE_MS, Date.now() + 1_000);
    this.memory.setMeta("dream_wake", String(at));
    return at;
  }

  /** Turns a due idle wake into a dream job (run by the same alarm). */
  wakeDream(): void {
    const at = Number(this.memory.meta("dream_wake") ?? 0);
    if (!at || at > Date.now()) return;
    this.sql.exec("DELETE FROM meta WHERE key = 'dream_wake'");
    if (!this.dreamingOn || this.dreamPending()) return;
    const s = this.dreamState();
    if (s.doneAt !== undefined) this.nextDreamPass(s);
    this.memory.jobs.enqueue("dream", "idle");
  }

  /** When the person (or an agent) last wrote or recalled, from the stored rows. */
  lastActivity(): number {
    const r = this.sql
      .exec("SELECT MAX(created_at) AS c, MAX(last_accessed) AS a FROM items WHERE client_id NOT LIKE 'system:%'")
      .toArray()[0];
    return Math.max(Number(r?.c ?? 0), Number(r?.a ?? 0));
  }

  /**
   * Dreaming (src/dreaming.ts): walks every active note in order, one
   * neighbourhood of related notes at a time, and lets a cheap model tidy it up.
   * Runs DREAM_GROUPS_PER_RUN model calls, then comes back until the pass is done
   * or the day's budget is spent. "idle" waits until nothing happened for
   * DREAM_IDLE_MS; "at:<ms>" (a replayed history) runs at once, as of that time.
   * A neighbourhood whose model call fails is asked again after a pause, up to
   * DREAM_TRIES times, before the pass moves on without it (dream.skipped).
   */
  async dream(ref: string): Promise<void> {
    if (!this.dreamingOn || !this.memory.models.extractionEnabled) return;
    const replay = ref.startsWith("at:");
    const now = replay ? Number(ref.slice(3)) : (this.memory.jobs.run?.at ?? Date.now());
    // Someone is using memory right now: look again once they have been away a while. Not when a
    // dreamer does the thinking (it runs on the person's machine because they want it to), nor
    // for a job that already waited: an answer to a prompt that memory has moved on from is never read.
    const patient = ref === "dreamer" || this.memory.jobs.run?.resumed === true || this.memory.thoughts.viaDreamer("dream");
    if (!replay && !patient && Date.now() - this.lastActivity() < DREAM_IDLE_MS) {
      this.memory.setMeta("dream_wake", String(this.lastActivity() + DREAM_IDLE_MS));
      return;
    }
    const model = this.env.DREAM_MODEL ?? this.env.EXTRACTION_MODEL ?? DEFAULT_DREAM_MODEL;
    this.memory.rollups.readAgain(this.memory.rollups.settleRollups());
    const state = this.dreamState();
    const visited = new Set(state.visited);
    const lateIds = this.dreamLateIds();
    const pools = new Map<string, { id: string; vec: Float32Array }[]>();
    // A job that waited for a thought (dreamers) goes on counting where it stopped, so one job
    // is DREAM_GROUPS_PER_RUN neighbourhoods and one report, however often it ran.
    const memo = this.memory.jobs.memo;
    const report = (memo.dream ??= { groups: 0, seeds: 0, reviewed: 0, merged: 0, superseded: 0, rewritten: 0, kinds: 0, rollups: 0, rejected: 0, failed: 0, skipped: 0, budget: false, done: false }) as {
      groups: number; seeds: number; reviewed?: number; asked?: number; tokens_in?: number; tokens_out?: number; merged: number; superseded: number; rewritten: number; kinds: number; rollups: number; rejected: number; failed: number; skipped: number; budget: boolean; done: boolean;
    };
    let calls = Number(memo.calls ?? 0);
    let retryIn: number | null = null;
    let waiting: Waiting | null = null;
    // With a dreamer, several neighbourhoods are out at a time: as many as the exchange asks for
    // (one when the alarm runs the job). The walk goes on past a neighbourhood that waits for its
    // answer (`flying` in the state) instead of stopping at it. No note is in two of them at once:
    // `busy` holds the notes of every neighbourhood that is out, and the notes its rollups list,
    // since a new rollup lists those again. A neighbourhood sees memory as it was when it was
    // asked: a rollup written in the meantime is shown to the neighbourhoods built after it, and
    // the notes around it meet it there or in the next pass. Every run of the job reads the
    // neighbourhoods that are out first, each as it was asked, then starts new ones. The
    // instance's own model answers at once, so nothing is ever out and the walk is as it was.
    const run = this.memory.jobs.run;
    const want = run?.exchange ? run.want : 1;
    if (want > Number(memo.wide ?? 1)) memo.wide = want;
    // A job is DREAM_GROUPS_PER_RUN neighbourhoods for each slot it ever had, so that it does not
    // have to run empty after every sixth answer.
    const cap = DREAM_GROUPS_PER_RUN * (this.memory.thoughts.viaDreamer("dream") ? Number(memo.wide ?? 1) : 1);
    const room = () => Number(this.sql.exec("SELECT COUNT(*) AS n FROM thoughts WHERE job_seq = ? AND state = 'pending'", run?.seq ?? -1).toArray()[0]?.n ?? 0) < want;
    const busy = new Set<string>();
    const cover = (group: DreamNote[], on: boolean) => {
      for (const n of group) for (const id of [n.id, ...(n.rollupOf ?? [])]) on ? busy.add(id) : busy.delete(id);
    };
    const flying: DreamFlight[] = [];
    // Not read after all: its notes count as unseen and its seed is first in line, behind a seed
    // that waits for its retry.
    const giveBack = (f: DreamFlight, at = lateIds.indexOf(state.retry?.id ?? "") + 1) => {
      this.memory.thoughts.unpin(`dream:${f.id}`);
      for (const id of f.seen) visited.delete(id);
      if (!lateIds.includes(f.id)) lateIds.splice(at, 0, f.id);
    };
    const open: (DreamFlight & { held: { user: string; refs: PinRef[] } })[] = [];
    let given = 0;
    for (const f of state.flying ?? []) {
      // A neighbourhood that was asked of a dreamer stays as it was asked (see `asked`): a note
      // written since that would now be part of it is read with a later seed. When one of its
      // notes moved, the plan is about text that is gone, and the neighbourhood is asked again.
      const held = this.memory.thoughts.pinned(`dream:${f.id}`);
      if (held && this.memory.thoughts.unmoved(held.refs).size === held.refs.length) {
        cover(this.dreamGroup(held.refs.map(([id]) => id)), true);
        open.push({ ...f, held });
      } else giveBack(f, lateIds.indexOf(state.retry?.id ?? "") + 1 + given++);
    }
    delete state.flying;
    const save = () => {
      const left = [...flying, ...open.map(({ id, seen }) => ({ id, seen }))];
      if (left.length) state.flying = left;
      else delete state.flying;
      state.visited = [...visited];
      this.saveDreamState(state);
      this.saveDreamLate(lateIds);
    };
    // Runs the outbox in the middle of the job, for an exchange (see below). False when it could not.
    const embedded = async (): Promise<boolean> => {
      if (!run?.exchange) return false;
      save();
      const ok = (await this.memory.outbox.drainOutbox(this.memory.meta("user_id")!)) === "ok";
      // The outbox puts late notes in line, and may start the walk over (addDreamLate).
      const s = this.dreamState();
      state.at = s.at;
      state.id = s.id;
      lateIds.splice(0, lateIds.length, ...this.dreamLateIds());
      return ok;
    };
    let stop = false;
    for (;;) {
      const flight = open.shift();
      let late: string | undefined;
      // A note read before that is due to be read again: the walk itself stays where it is.
      let review = false;
      let was: SqlStorageValue | undefined;
      let seedId: string;
      let scope: string;
      let ids: string[];
      let seen: string[] = [];
      const back = { at: state.at, id: state.id };
      const see = (id: string) => {
        if (visited.has(id)) return;
        visited.add(id);
        seen.push(id);
      };
      // A late note that is not read now stays first in line.
      const putBack = () => {
        if (late !== undefined) lateIds.unshift(late);
      };
      if (flight) {
        seedId = flight.id;
        seen = flight.seen;
        scope = String(this.sql.exec("SELECT scope FROM items WHERE id = ?", seedId).toArray()[0]?.scope ?? "");
        ids = flight.held.refs.map(([id]) => id);
        report.seeds++;
      } else {
        if (stop || calls + flying.length >= cap || report.seeds + flying.length >= DREAM_SEEDS_PER_RUN) break;
        // Enough is out for what was asked. While a neighbourhood waits for its retry, one at a time.
        if (flying.length && (state.retry !== undefined || flying.length >= DREAM_FLYING || !room())) break;
        // Next note in the walk: first the ones it passed before they had an embedding, then on
        // from the cursor. Rollups are not seeds: they come along as neighbours.
        late = lateIds.shift();
        let seed = late !== undefined ? this.dreamSeed(late) : this.sql
          .exec(
            `SELECT i.id, i.scope, i.created_at, i.dreamed_at, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
             WHERE i.kind = 'note' AND i.status = 'active' AND i.fades_at IS NULL AND NOT ${FOREIGN}
               AND (i.created_at > ?2 OR (i.created_at = ?2 AND i.rowid > COALESCE((SELECT rowid FROM items WHERE id = ?3), -1)))
               AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up')
             ORDER BY i.created_at, i.rowid LIMIT 1`,
            this.memory.models.embeddingModel,
            state.at,
            state.id,
          )
          .toArray()[0];
        if (!seed && late !== undefined) {
          if (state.retry?.id === late && state.retry.at !== undefined) delete state.retry;
          continue;
        }
        // Every new note is read: what has not been looked at for longest comes next.
        if (!seed && (seed = this.dreamReviewSeed())) review = true;
        if (!seed) {
          // The pass is done when the walk is at its end, nothing is due again and nothing is out any more.
          if (!flying.length) report.done = true;
          break;
        }
        seedId = String(seed.id);
        was = seed.dreamed_at;
        scope = String(seed.scope);
        // Not yet: its pause after a failed try is not over, or a neighbourhood that is out lists it.
        const pause = state.retry?.id === seedId ? Number(state.retry.at ?? 0) - Date.now() : 0;
        if (pause > 0 || (busy.has(seedId) && !visited.has(seedId))) {
          putBack();
          if (pause > 0) retryIn = pause;
          break;
        }
        report.seeds++;
        let near: { item: { id: string }; similarity: number }[] = [];
        if (!visited.has(seedId)) {
          let pool = pools.get(scope);
          if (!pool) pools.set(scope, (pool = this.dreamPool(scope)));
          // Neighbours may have been seen in an earlier group: an update can sit in two topics.
          near = nearest(decodeVector(seed.vec as ArrayBuffer), pool.filter((c) => c.id !== seedId && !busy.has(c.id)), DREAM_GROUP - 1, DREAM_NEIGHBOUR);
        }
        // Out of budget: the cursor stays before this seed, so the walk goes on from here next time.
        // The budget caps what the instance's own model costs: a dreamer's thinking does not use it.
        if (near.length && (this.dreamDay().paused || (!this.memory.thoughts.viaDreamer("dream") && !this.takeDreamBudget()))) {
          putBack();
          report.budget = true;
          break;
        }
        if (late === undefined && !review) {
          state.at = Number(seed.created_at);
          state.id = seedId;
        }
        see(seedId);
        this.sql.exec("UPDATE items SET dreamed_at = ? WHERE id = ?", Date.now(), seedId);
        if (review && near.length) report.reviewed = (report.reviewed ?? 0) + 1;
        // A note with nothing close to it has nothing to merge, replace or roll up.
        if (near.length === 0) continue;
        ids = [seedId, ...near.map((n) => n.item.id)];
      }
      let group = this.dreamGroup(ids);
      // What is out already keeps the numbers its answer uses.
      let shown = ROLLUPS_SHOWN;
      if (!flight) group = group.filter((n) => !n.rollupOf || (shown -= n.content.length) >= 0);
      if (!flight && busy.size) {
        // A rollup that lists a note of a neighbourhood that is out stays with that neighbourhood.
        group = group.filter((n) => n.id === seedId || !n.rollupOf?.some((id) => busy.has(id)));
        if (group.length < 2) continue;
      }
      calls++;
      if (!flight) for (const n of group) if (!n.rollupOf) see(n.id);
      const name = `dream:${seedId}`;
      const touched = new Set(run?.touched);
      // Not read: back to where the walk was before this seed (a neighbourhood that was out is given back).
      const unread = () => {
        if (flight) return giveBack({ id: seedId, seen });
        state.at = back.at;
        state.id = back.id;
        for (const id of seen) visited.delete(id);
        putBack();
        this.sql.exec("UPDATE items SET dreamed_at = ? WHERE id = ?", was ?? null, seedId);
        // A note that was due again is asked again as one in line, so its tries are counted.
        if (review && !lateIds.includes(seedId)) lateIds.unshift(seedId);
      };
      let plan: DreamPlan;
      const cost = { ...this.memory.models.spent };
      try {
        const input = flight ? flight.held.user : dreamInput(group);
        const refs = flight ? flight.held.refs : this.memory.models.dreamers === "off" ? [] : this.memory.thoughts.pinRefs(group.map((n) => n.id));
        plan = await this.memory.thoughts.asked(name, refs, () => this.memory.models.generateJson(model, DREAM_PROMPT, input, (r) => planDream(r, group), 2000, { reasoning_effort: "none" }));
        this.memory.thoughts.unpin(name);
      } catch (err) {
        if (err instanceof Waiting) {
          // The answer is not in yet. Nothing failed and no try is counted.
          report.seeds--;
          calls--;
          if (err.thought === null) {
            // The job only has to run again (memory was cut under it, or the instance's own model
            // has to answer): the walk is as it was before this seed, and what is out stays out.
            if (flight) flying.push({ id: seedId, seen });
            else unread();
            waiting = err;
            break;
          }
          // Out with a dreamer: the walk goes on, and the next run of the job reads the answer.
          flying.push({ id: seedId, seen });
          cover(group, true);
          waiting ??= err;
          continue;
        }
        report.failed++;
        console.error("dreaming failed", String(err));
        if (flight) cover(group, false);
        // The answers that could not be used go, so the next try asks again instead of reading them.
        const used = [...(run?.touched ?? [])].filter((id) => !touched.has(id));
        if (used.length) this.sql.exec("DELETE FROM thoughts WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(used));
        this.memory.thoughts.unpin(name);
        const other = state.retry?.id;
        if (flight && other !== undefined && other !== seedId && (lateIds.includes(other) || flying.some((f) => f.id === other) || open.some((f) => f.id === other))) {
          // Another neighbourhood is in the middle of its tries, and the state counts one at a
          // time: this one is asked again after it, and its try is counted then.
          unread();
          stop = true;
          continue;
        }
        const tries = (state.retry?.id === seedId ? state.retry.n : 0) + 1;
        if (tries >= DREAM_TRIES) {
          // Given up for this pass: the walk must not hang on one neighbourhood. The notes it had not
          // read before stay seen, so they are not sent again now, and the next pass reads them first.
          // Ids only, like the rest of the log.
          delete state.retry;
          state.skipped = [...new Set([...(state.skipped ?? []), ...seen])];
          report.skipped++;
          this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.skipped', ?)", now, SYSTEM_DREAMING, JSON.stringify({ seed: seedId, tries }));
          continue;
        }
        // Not read yet: the cursor goes back before this seed and its notes count as unseen,
        // so the next run asks again, after a pause (a rate limit or an outage passes). Nothing
        // new is started in this run; what is out is still read.
        unread();
        state.retry = { id: seedId, n: tries };
        retryIn = (replay ? DREAM_REPLAY_RETRY_MS : DREAM_RETRY_MS)[tries - 1]!;
        stop = true;
        continue;
      }
      if (flight) cover(group, false);
      if (state.retry?.id === seedId) delete state.retry;
      this.memory.journal.dropUndone(plan, group.map((n) => n.id));
      // A question quotes the notes too: none is asked when one of them left the scope meanwhile (applyDream checks the changes).
      if (this.countIn(scope, group.map((n) => n.id)) < group.length) plan.ask = [];
      report.asked = (report.asked ?? 0) + this.memory.journal.askPerson(plan.ask, scope, this.memory.thoughts.author(model), now);
      this.sql.exec("UPDATE items SET dreamed_at = ? WHERE id IN (SELECT value FROM json_each(?))", Date.now(), JSON.stringify(group.filter((n) => !n.rollupOf).map((n) => n.id)));
      report.groups++;
      report.rejected += plan.rejected.length;
      // Also when nothing else was proposed: what the guards turn down is how a misbehaving model shows.
      if (plan.rejected.length) {
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.rejected', ?)", now, SYSTEM_DREAMING, JSON.stringify(plan.rejected.slice(0, 20)));
      }
      const done = planSize(plan) === 0 ? { merged: 0, superseded: 0, rewritten: 0, kinds: 0, rollups: 0, again: [] } : this.applyDream(plan, group.map((n) => n.id), scope, this.memory.thoughts.author(model), now);
      const applied = done.merged + done.superseded + done.rewritten + done.kinds + done.rollups;
      // The day's account, and the two brakes dreaming puts on itself.
      const today = this.dreamDay();
      today.groups++;
      today.changes += applied;
      today.rejected += plan.rejected.length;
      today.in += this.memory.models.spent.in - cost.in;
      today.out += this.memory.models.spent.out - cost.out;
      report.tokens_in = (report.tokens_in ?? 0) + this.memory.models.spent.in - cost.in;
      report.tokens_out = (report.tokens_out ?? 0) + this.memory.models.spent.out - cost.out;
      // Old notes that need nothing: after DREAM_DRY of them in a row the instance's own model
      // reads no more old notes today. A dreamer's thinking is the person's own and goes on.
      if (review && !this.memory.thoughts.viaDreamer("dream")) {
        today.dry = applied ? 0 : today.dry + 1;
        if (today.dry >= DREAM_DRY && !today.rest) {
          today.rest = true;
          this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.rest', ?)", now, SYSTEM_DREAMING, JSON.stringify({ groups: today.dry }));
        }
      }
      // A model whose proposals the guards mostly turn down is not one to let work on memory:
      // dreaming stops for the day and says so.
      if (!today.paused && today.rejected >= DREAM_PAUSE_REJECTED && today.rejected > DREAM_PAUSE_RATIO * today.changes) {
        today.paused = true;
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.paused', ?)", now, SYSTEM_DREAMING, JSON.stringify({ rejected: today.rejected, changes: today.changes, model: this.memory.thoughts.author(model) }));
      }
      this.memory.setMeta("dream_day", JSON.stringify(today));
      if (applied === 0 && !done.again.length) continue;
      report.merged += done.merged;
      report.superseded += done.superseded;
      report.rewritten += done.rewritten;
      report.kinds += done.kinds;
      report.rollups += done.rollups;
      pools.delete(scope);
      // A replaced note takes the lists that name it out of use before the next neighbourhood is put
      // together: a list written from an outdated one would have to keep its outdated entry.
      for (const id of [...done.again, ...this.memory.rollups.settleRollups()]) {
        visited.delete(id);
        if (!lateIds.includes(id)) lateIds.push(id);
      }
      // New or reworded notes have no embedding until the outbox runs: nothing new is started
      // before it did, so a fresh rollup is in the neighbourhoods of its remaining notes. With
      // nothing out, the job ends here and the next one starts after the outbox, as it always
      // did. With neighbourhoods out it cannot end, so an exchange runs the outbox here and goes on.
      if (done.rollups + done.rewritten > 0 && (flying.length + open.length === 0 || !(await embedded()))) stop = true;
    }
    if (report.done) {
      // Wall-clock time, compared with created_at to see whether new notes came in since.
      state.doneAt = Date.now();
      state.passes++;
      visited.clear();
    }
    // The job cannot end to wait for a retry while neighbourhoods are out: the pause is kept with the seed.
    if (retryIn !== null && state.retry && flying.length + open.length) state.retry.at = Date.now() + retryIn;
    save();
    // The walk is saved with the neighbourhoods that wait; the job is parked and comes back.
    if (waiting) {
      memo.calls = calls;
      throw waiting;
    }
    if (report.seeds) this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream', ?)", now, SYSTEM_DREAMING, JSON.stringify({ ...report, ...(this.memory.jobs.run?.by.size ? { model: this.memory.thoughts.author("") } : {}), run: this.memory.jobs.run?.seq ?? null }));
    // A dreamer's exchange drains the outbox before each job, so its next run need not wait for the alarm.
    if (!report.done && !report.budget) this.memory.jobs.enqueue("dream", ref, retryIn ?? (replay || ref === "dreamer" || run?.exchange ? 0 : 1_000));
  }

  /** A note as a seed of the walk, if it is still an active note with an embedding and not a rollup. */
  private dreamSeed(id: string): Record<string, SqlStorageValue> | undefined {
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.created_at, i.dreamed_at, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.id = ? AND i.kind = 'note' AND i.status = 'active' AND i.fades_at IS NULL AND NOT ${FOREIGN}
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up')`,
        this.memory.models.embeddingModel,
        id,
      )
      .toArray()[0];
  }

  /**
   * The note dreaming should read again next, if one is due: an active note it has not read for
   * DREAM_REVIEW_DAYS (default 30), or never. Notes in a dispute come first, then notes that were
   * recalled since they were last read, then the ones not read for longest, the more important first.
   * So memory that is in use is looked after first, and a quiet one is left alone.
   */
  dreamReviewSeed(): Record<string, SqlStorageValue> | undefined {
    const days = Number(this.env.DREAM_REVIEW_DAYS ?? DREAM_REVIEW_DAYS);
    if (!Number.isFinite(days) || days <= 0 || (this.dreamDay().rest && !this.memory.thoughts.dreamersTake("dream"))) return undefined;
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.created_at, i.dreamed_at, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?1
         WHERE i.kind = 'note' AND i.status = 'active' AND i.fades_at IS NULL AND NOT ${FOREIGN} AND (i.dreamed_at IS NULL OR i.dreamed_at <= ?2)
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up')
         ORDER BY EXISTS (SELECT 1 FROM links c WHERE c.kind = 'contradicts' AND (c.src = i.id OR c.dst = i.id)) DESC,
                  COALESCE(i.last_accessed, 0) > COALESCE(i.dreamed_at, 0) DESC,
                  COALESCE(i.dreamed_at, 0), i.importance DESC, i.rowid
         LIMIT 1`,
        this.memory.models.embeddingModel,
        Date.now() - days * DAY_MS,
      )
      .toArray()[0];
  }

  /** Active notes of a scope with their embeddings, for neighbourhoods. */
  private dreamPool(scope: string): { id: string; vec: Float32Array }[] {
    return this.sql
      .exec(
        `SELECT i.id, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.kind = 'note' AND i.status = 'active' AND i.fades_at IS NULL AND i.scope = ? AND NOT ${FOREIGN} ORDER BY i.importance DESC LIMIT ?`,
        this.memory.models.embeddingModel,
        scope,
        MAX_CANDIDATES,
      )
      .toArray()
      .map((r) => ({ id: String(r.id), vec: decodeVector(r.vec as ArrayBuffer) }));
  }

  countIn(scope: string, ids: string[]): number {
    return Number(this.sql.exec("SELECT COUNT(*) AS n FROM items WHERE scope = ? AND id IN (SELECT value FROM json_each(?))", scope, JSON.stringify(ids)).toArray()[0]?.n ?? 0);
  }

  /** Notes of a neighbourhood, as the dreaming model and its guards see them. */
  private dreamGroup(ids: string[]): DreamNote[] {
    const rows = this.sql
      .exec(
        `SELECT i.id, i.content, i.note_kind, i.trust, i.t_event, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id
         WHERE i.id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(ids),
      )
      .toArray();
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    return ids.flatMap((id) => {
      const r = byId.get(id);
      if (!r) return [];
      const of = this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'rolls_up'", id).toArray().map((l) => String(l.dst));
      const from = this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from'", id).toArray().map((l) => String(l.dst));
      return [{
        id, content: String(r.content), kind: String(r.note_kind ?? "note"), trust: String(r.trust), t: Number(r.t_event),
        vec: decodeVector(r.vec as ArrayBuffer), ...(of.length ? { rollupOf: of } : {}), ...(from.length ? { from } : {}),
      }];
    });
  }

  /** Applies a checked dreaming plan in one transaction, with an audit row per change (what it was before). */
  applyDream(plan: DreamPlan, group: string[], scope: string, model: string, now: number) {
    const done = { merged: 0, superseded: 0, rewritten: 0, kinds: 0, rollups: 0, again: [] as string[] };
    const log = (action: string, detail: unknown) =>
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, ?, ?)", now, SYSTEM_DREAMING, action, JSON.stringify(detail));
    // The dream journal (dream_changes): the reason and what undo puts back. Returns the row's
    // number, which the audit row carries as `change`.
    const journal = (action: DreamAction, note: string, other: string | null, why: string | undefined, detail: Record<string, unknown>, refs: string[]): number =>
      Number(
        this.sql
          .exec(
            "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
            now, this.memory.jobs.run?.seq ?? null, action, note, other, scope, why ?? null, model, JSON.stringify(detail), JSON.stringify([...new Set([note, ...(other ? [other] : []), ...refs])]),
          )
          .toArray()[0]!.seq,
      );
    this.ctx.storage.transactionSync(() => {
      // A note forgotten or moved to another scope while the model was thinking: its text may be in the proposals, so none of them apply.
      const ids = new Set([...group, ...plan.rollups.flatMap((u) => [...u.members, ...u.replaces])]);
      const present = this.countIn(scope, [...ids]);
      if (present < ids.size) {
        log("dream.discarded", { missing: ids.size - present });
        return;
      }
      for (const m of plan.merge) {
        for (const loser of m.drop) {
          if (!this.memory.notes.isActive(m.keep) || !this.memory.notes.isActive(loser)) continue;
          // What the merge moves to the kept note, so undo can move exactly that back.
          const kept = this.sql.exec("SELECT trust, confirmations FROM items WHERE id = ?", m.keep).toArray()[0]!;
          const mentions = this.sql
            .exec("SELECT entity_id FROM mentions WHERE ref = ?1 AND entity_id NOT IN (SELECT entity_id FROM mentions WHERE ref = ?2)", loser, m.keep)
            .toArray()
            .map((r) => String(r.entity_id));
          const links = this.sql
            .exec(
              `SELECT dst, kind FROM links l WHERE src = ?1 AND kind IN ('derived_from', 'similar', 'supports') AND NOT (kind = 'supports' AND dst = ?2)
                 AND NOT EXISTS (SELECT 1 FROM links k WHERE k.src = ?2 AND k.dst = l.dst AND k.kind = l.kind)`,
              loser, m.keep,
            )
            .toArray()
            .map((r) => [String(r.dst), String(r.kind)]);
          const reasons = this.sql
            .exec(
              `SELECT src FROM links l WHERE dst = ?1 AND kind = 'supports' AND src != ?2
                 AND NOT EXISTS (SELECT 1 FROM links k WHERE k.dst = ?2 AND k.src = l.src AND k.kind = l.kind)`,
              loser, m.keep,
            )
            .toArray()
            .map((r) => String(r.src));
          this.memory.notes.merge(m.keep, loser, now);
          const after = this.sql.exec("SELECT trust FROM items WHERE id = ?", m.keep).toArray()[0]!;
          const change = journal("merge", loser, m.keep, m.why, { trust: [kept.trust, after.trust], mentions, links, ...(reasons.length ? { reasons } : {}) }, []);
          log("dream.merge", { keep: m.keep, drop: loser, change });
          done.merged++;
        }
      }
      for (const s of plan.supersede) {
        if (!this.memory.notes.isActive(s.old) || !this.memory.notes.isActive(s.new)) continue;
        const was = this.sql.exec("SELECT valid_to, expired_at FROM items WHERE id = ?", s.old).toArray()[0]!;
        this.memory.notes.supersede(s.old, s.new, now);
        const change = journal("supersede", s.old, s.new, s.why, { valid_to: was.valid_to ?? null, expired_at: was.expired_at ?? null }, []);
        log("dream.supersede", { old: s.old, new: s.new, change });
        done.superseded++;
      }
      for (const w of plan.rewrite) {
        if (!this.memory.notes.isActive(w.id)) continue;
        // The note keeps its id, so what agents and links hold stays valid. Its earlier wording
        // stays as a row of its own, like a merged duplicate: replaced by the note, no end of
        // validity, never recalled, and reachable from the note over a reworded_from edge.
        const before = newId();
        const said = wordedFrom(this.sql, w.id);
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                              origin, importance, confirmations, updated_at, status, superseded_by, valid_from, expired_at, known_from, topic, author)
           SELECT ?, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                  origin, importance, confirmations, ?, 'superseded', id, valid_from, ?, known_from, topic, author FROM items WHERE id = ?`,
          before, now, now, w.id,
        );
        this.memory.notes.link(w.id, before, "reworded_from", 1, now);
        this.sql.exec("UPDATE items SET content = ?, updated_at = ?, known_from = ? WHERE id = ?", w.content, now, now, w.id);
        // New wording, new embedding: the outbox embeds it again and updates the index.
        this.sql.exec("DELETE FROM embeddings WHERE item_id = ?", w.id);
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", w.id, now);
        this.memory.extraction.refreshFactKeys(w.id);
        // Ids only: the log outlives forget, so it never holds memory text.
        const change = journal("rewrite", w.id, before, w.why, { ...said }, []);
        log("dream.rewrite", { id: w.id, before, change });
        done.rewritten++;
      }
      for (const k of plan.kind) {
        const before = this.sql.exec("SELECT note_kind FROM items WHERE id = ? AND status = 'active'", k.id).toArray()[0];
        if (!before) continue;
        this.sql.exec("UPDATE items SET note_kind = ?, updated_at = ? WHERE id = ?", k.kind, now, k.id);
        const change = journal("kind", k.id, null, k.why, { before: before.note_kind, after: k.kind }, []);
        log("dream.kind", { id: k.id, before: before.note_kind, after: k.kind, change });
        done.kinds++;
      }
      for (const u of plan.rollups) {
        // The text still lists a note that was replaced, in this plan or while the model was thinking: its notes are read again without that one.
        if (replacedNotes(this.sql, u.members, u.replaces).length) {
          done.again.push(...u.members.map((id) => this.memory.notes.currentVersion(id)).filter((id) => this.memory.notes.isActive(id)));
          log("dream.rejected", ["rollup: lists a note that was just replaced"]);
          continue;
        }
        // Written from a list that was taken out of use while the model was thinking (settleRollups).
        if (u.replaces.some((id) => !this.memory.notes.isActive(id))) {
          log("dream.rejected", ["rollup: written from one that is no longer in use"]);
          continue;
        }
        // Members merged a moment ago are listed by the note they were merged into.
        const members = [...new Set(u.members.map((id) => this.memory.notes.currentVersion(id)))].filter((id) => this.memory.notes.isActive(id));
        if (members.length < (u.page ? 1 : ROLLUP_MIN)) continue;
        // An earlier rollup outside the group is replaced only when the new one lists all of its
        // notes and keeps all of its entries; sharing a note or two is not the same category.
        const replaces = new Set(u.replaces);
        for (const r of this.sql
          .exec(
            `SELECT l.src AS id, i.content, COUNT(*) AS shared FROM links l JOIN items i ON i.id = l.src AND i.status = 'active'
             WHERE l.kind = 'rolls_up' AND l.dst IN (SELECT value FROM json_each(?)) GROUP BY l.src`,
            JSON.stringify(members),
          )
          .toArray()) {
          const size = Number(this.sql.exec("SELECT COUNT(*) AS n FROM links WHERE src = ? AND kind = 'rolls_up'", r.id).toArray()[0]?.n ?? 0);
          if (Number(r.shared) === size && keepsEntries(String(r.content), u.content)) replaces.add(String(r.id));
        }
        // The model read the whole neighbourhood, so foreign text in any of it can be in the rollup.
        const foreign = this.sql
          .exec("SELECT 1 FROM items WHERE trust = 'tool' AND id IN (SELECT value FROM json_each(?)) LIMIT 1", JSON.stringify([...group, ...u.members, ...members, ...replaces]))
          .toArray().length;
        const trust: Trust = foreign ? "tool" : "agent_inference";
        const id = newId();
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                              origin, importance, updated_at)
           VALUES (?, 'note', NULL, ?, ?, 'fact', ?, ?, 'rhizome', 'dreaming', ?, ?, ?, 'reflection', ?, ?)`,
          id, scope, u.content, trust, SYSTEM_DREAMING, model, u.t, Date.now(),
          importance({ trust, kind: "note", confirmations: members.length, accessCount: 0, lastTouched: u.t }, now),
          now,
        );
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
        for (const m of members) this.memory.notes.link(id, m, "rolls_up", 1, now);
        placeSummaries(this.sql, id);
        for (const old of replaces) this.memory.notes.supersede(old, id, now, false);
        const change = journal("rollup", id, null, u.why, { members, replaces: [...replaces] }, [...members, ...replaces]);
        log("dream.rollup", { id, members, replaces: [...replaces], change });
        done.rollups++;
      }
    });
    return done;
  }
}
