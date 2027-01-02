// SPDX-License-Identifier: MIT
//
// Relations between atoms: finds candidates, asks a dreamer, and stores what holds. Checks are in
// src/atom-relations.ts.

import {
  AtomRelations,
  planRelations,
  RELATE_PROMPT,
  relateInput,
  RELATE_BATCH,
  RELATE_BATCH_LARGE,
  RELATE_LARGE,
  type Claim,
  type RelationProposal,
} from "../atom-relations";
import { Waiting, type ExamResult } from "../thoughts";
import { DREAM_IDLE_MS } from "../dreaming";
import { parseJsonObject } from "../intel";
import { MAX_JOB_ATTEMPTS, SYSTEM_DREAMING } from "./shared";
import { Part } from "./part";

/** Relations of atoms: how far the walk without a model looks back, and how often. */
const RELATE_LOOK_BACK = 2_000;
const RELATE_LOOK_BACK_MS = 7 * 86_400_000;
/** Atoms tried as the middle of a group per step, atoms remembered as already asked about, and tokens of an answer. */
const RELATE_SEEDS = 20;
const RELATE_SEEN = 2_000;
/** A group without an answer waits this long and lets the others go first, and is asked about this often. */
const RELATE_AGAIN_MS = 86_400_000;
const RELATE_TRIES = 3;
const RELATE_AGAIN = 50;

interface RelateState {
  seq: number;
  since: number;
  asked: number;
  seen: string[];
  again?: { ids: string[]; scope: string; tries: number; at: number }[];
}

const RELATE_TOKENS = 1_200;

export class Relations extends Part {
  private get relating(): boolean {
    return this.memory.dreaming.dreamingOn && this.memory.writes.atomsOn;
  }

  /** Where the walks over atoms are: `seq` without a model, `asked` and `seen` for dreamers, `since` when the walk last looked back, `again` the groups that got no answer. */
  private relateState(): RelateState {
    try {
      const s = JSON.parse(this.memory.meta("relate_state") ?? "null") as RelateState | null;
      if (s && typeof s.seq === "number" && typeof s.asked === "number" && Array.isArray(s.seen)) return s;
    } catch {
      // a broken state starts over: what is linked already is not proposed again
    }
    return { seq: 0, since: Date.now(), asked: 0, seen: [] };
  }

  /** An atom that cannot be related must not keep the alarm from being set: saving and search wait for it. */
  relateSafely(): number | null {
    try {
      return this.relateAtoms();
    } catch (err) {
      console.error("relating atoms failed", String(err));
      return null;
    }
  }

  /**
   * Relates the atoms written since the last run (src/atom-relations.ts). No model is asked, so it
   * takes nothing from the day's volume. Waits until nothing was written or recalled for DREAM_IDLE_MS. Returns when the alarm should look again, null when nothing is left.
   */
  private relateAtoms(): number | null {
    if (!this.relating) return null;
    const state = this.relateState();
    const last = Number(this.sql.exec("SELECT MAX(seq) AS n FROM atoms").toArray()[0]?.n ?? 0);
    if (last <= state.seq) return null;
    const now = Date.now();
    const used = this.sql.exec("SELECT MAX(recorded_at) AS w, MAX(last_accessed) AS r FROM atoms").toArray()[0];
    const idle = Math.max(this.memory.dreaming.lastActivity(), Number(used?.w ?? 0), Number(used?.r ?? 0)) + DREAM_IDLE_MS;
    if (idle > now) return idle;
    // Fields and reasons can reach an atom after it was read. With new work at hand the walk looks back once a week.
    if (now - state.since > RELATE_LOOK_BACK_MS) {
      state.seq = Math.max(0, state.seq - RELATE_LOOK_BACK);
      state.since = now;
    }
    const relations = new AtomRelations(this.sql);
    const step = last > RELATE_LARGE ? RELATE_BATCH_LARGE : RELATE_BATCH;
    const batch = relations.after(state.seq, step);
    this.ctx.storage.transactionSync(() => {
      // One after the other, so each sees the links made before it.
      for (const claim of batch) this.applyRelations(relations.find(claim), claim.scope, null, now);
      state.seq = batch.length < step ? last : batch[batch.length - 1]!.seq;
      this.memory.setMeta("relate_state", JSON.stringify(state));
    });
    return state.seq < last ? now + 1_000 : null;
  }

  /**
   * Links atoms, with a journal row each that can be undone. What would overrule the person becomes a
   * question. Only the link is written: no atom, no confirmation and no core changes.
   */
  private applyRelations(found: RelationProposal[], scope: string, model: string | null, now: number): { made: number; asked: number } {
    const relations = new AtomRelations(this.sql);
    let made = 0;
    let asked = 0;
    for (const p of found) {
      // Forgotten, moved, replaced or linked since it was proposed.
      if (relations.current([p.from, p.to], scope).length < 2 || !relations.open(p)) continue;
      if (p.ask) asked += this.memory.journal.askPerson([{ action: "relate", from: p.from, to: p.to, rel: p.rel, why: p.why, blocked: p.ask }], scope, model, now);
      else {
        this.relate(p, scope, model, now);
        made++;
      }
    }
    return { made, asked };
  }

  relate(p: { from: string; to: string; rel: string; why: string | null }, scope: string, model: string | null, now: number): number {
    this.sql.exec("INSERT OR IGNORE INTO atom_links (src, dst, rel, set_by, created_at) VALUES (?, ?, ?, 'dreaming', ?)", p.from, p.to, p.rel, now);
    const change = Number(
      this.sql
        .exec(
          "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, ?, 'relate', ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
          now, this.memory.jobs.run?.seq ?? null, p.from, p.to, scope, p.why, model, JSON.stringify({ rel: p.rel }), JSON.stringify([p.from, p.to]),
        )
        .toArray()[0]!.seq,
    );
    this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.relate', ?)", now, SYSTEM_DREAMING, JSON.stringify({ from: p.from, to: p.to, rel: p.rel, change }));
    return change;
  }

  /**
   * Starts a job that asks a dreamer how a group of close claims relate, when it has nothing else to do.
   * Only a dreamer is ever asked: the instance's own model volume is for saving and search.
   */
  startRelate(exam: ExamResult): boolean {
    if (!exam.classes.dream || !this.relating || this.memory.dreaming.dreamDay().paused) return false;
    if (this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'relate' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray().length) return false;
    const relations = new AtomRelations(this.sql);
    const state = this.relateState();
    const from = state.asked;
    for (let i = 0; i < RELATE_SEEDS; i++) {
      const seed = relations.seed(state.asked, this.memory.models.embeddingModel, state.seen);
      if (!seed) break;
      state.asked = seed.seq;
      const ids = relations.group(seed, this.memory.models.embeddingModel);
      if (ids.length < 2) continue;
      state.seen = [...state.seen, ...ids].slice(-RELATE_SEEN);
      this.memory.setMeta("relate_state", JSON.stringify(state));
      this.memory.jobs.enqueue("relate", seed.scope, 0, { ids, tries: 0 });
      return true;
    }
    // Through, for now: the groups that got no answer have their turn.
    const due = state.asked === from ? state.again?.find((g) => g.at <= Date.now()) : undefined;
    if (due) {
      this.memory.setMeta("relate_state", JSON.stringify({ ...state, again: state.again!.filter((g) => g !== due) }));
      this.memory.jobs.enqueue("relate", due.scope, 0, { ids: due.ids, tries: due.tries });
      return true;
    }
    if (state.asked > from) this.memory.setMeta("relate_state", JSON.stringify(state));
    // Alone so far. The next exchange looks on: comparing vectors is all CPU, and the clock that ends an exchange stands still meanwhile.
    return false;
  }

  /** One group of claims, answered by a dreamer. Without an answer the group is asked about again another day, after the others. */
  async relateByDreamer(scope: string): Promise<void> {
    const run = this.memory.jobs.run!;
    const { ids, tries } = run.memo as { ids: string[]; tries: number };
    let answer: string | null = null;
    let claims: Claim[] = [];
    if (this.relating && !run.own) {
      claims = new AtomRelations(this.sql).current(ids, scope);
      if (claims.length < 2) return;
      try {
        answer = await this.memory.thoughts.think(RELATE_PROMPT, relateInput(claims), RELATE_TOKENS, { json: true, thinking: false, temperature: 0 });
      } catch (err) {
        if (err instanceof Waiting) throw err;
        console.error("a dreamer could not relate atoms", String(err));
        return;
      }
    }
    if (answer === null) {
      const state = this.relateState();
      if (tries + 1 < RELATE_TRIES) {
        const again = [...(state.again ?? []), { ids, scope, tries: tries + 1, at: Date.now() + RELATE_AGAIN_MS }].slice(-RELATE_AGAIN);
        this.memory.setMeta("relate_state", JSON.stringify({ ...state, again }));
      }
      return;
    }
    let raw: unknown = null;
    try {
      raw = parseJsonObject(answer);
    } catch {
      // Nothing to use in it. The next group is asked about instead of the same one again.
    }
    const plan = planRelations(raw, claims);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const model = this.memory.thoughts.author("");
      const done = this.applyRelations(plan.links, scope, model, now);
      this.sql.exec(
        "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.relations', ?)",
        now, SYSTEM_DREAMING, JSON.stringify({ claims: claims.length, ...done, rejected: plan.rejected, ...(raw === null ? { unusable: true } : {}), model, run: run.seq }),
      );
    });
  }
}
