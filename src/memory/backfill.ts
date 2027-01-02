// SPDX-License-Identifier: MIT
//
// Atoms for notes that were written before atoms were on. Prompts and limits are in src/atom-backfill.ts.

import { AiLimit, nextMidnight } from "../ai-limit";
import { loadRegistry } from "../atoms";
import {
  BACKFILL_CHARS,
  BACKFILL_PAUSE_MS,
  BACKFILL_REMOVE,
  BACKFILL_RETRY_MS,
  BACKFILL_TOKENS,
  BACKFILL_TRIES,
  backfillAtoms,
  backfillDaily,
  backfillInput,
  backfillPrompt,
  newBackfill,
  nextNotes,
  stillBare,
  type BackfillState,
} from "../atom-backfill";
import { connectionName } from "../atom-store";
import { utcDay } from "../chain";
import { can, type Client } from "../scopes";
import { sha256Hex } from "../ids";
import { Waiting, fitsContext, patienceMs, type DreamerInfo, type ExamResult } from "../thoughts";
import { DREAM_IDLE_MS } from "../dreaming";
import { DEFAULT_EXTRACTION_MODEL, parseJsonObject } from "../intel";
import { MAX_JOB_ATTEMPTS, SYSTEM_EXTRACTION, examOf, saidBy } from "./shared";
import { Part } from "./part";

export class Backfill extends Part {
  /** The pass over notes without atoms. Null when it is off or through. */
  private backfillState(): BackfillState | null {
    if (!this.memory.writes.atomsOn || !this.memory.models.extractionEnabled || backfillDaily(this.env) === null) return null;
    const kept = this.memory.meta("atom_backfill");
    const s = kept ? (JSON.parse(kept) as BackfillState) : newBackfill(this.sql);
    return s.done ? null : s;
  }

  private saveBackfill(s: BackfillState): void {
    this.memory.setMeta("atom_backfill", JSON.stringify(s));
  }

  /** Queues the next group of older notes. False, and the pass is through, when none is left. */
  private queueBackfill(s: BackfillState, ref: "own" | "dreamer"): boolean {
    const notes = nextNotes(this.sql, s);
    if (!notes.length) {
      this.saveBackfill({ ...s, scopes: {}, done: true });
      return false;
    }
    this.saveBackfill(s);
    this.memory.jobs.enqueue("backfill", ref, 0, { ids: notes.map((n) => n.id), scope: notes[0]!.scope, row: notes.at(-1)!.row, ...(ref === "own" ? { own: true } : {}) });
    return true;
  }

  private backfillJob(): string | null {
    const job = this.sql.exec("SELECT ref FROM jobs WHERE kind = 'backfill' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray()[0];
    return job ? String(job.ref) : null;
  }

  /**
   * Older notes for the instance's own model: a few groups a day, in quiet times, and only when no dreamer
   * that can do it came for as long as its patience lasts. Returns when to look again.
   */
  scheduleBackfill(): number | null {
    const daily = backfillDaily(this.env);
    if (!daily || this.memory.models.dreamersFor("backfill") === "only") return null;
    const s = this.backfillState();
    if (!s || this.backfillJob() !== null) return null;
    let at = Math.max(s.at, this.memory.dreaming.lastActivity() + DREAM_IDLE_MS);
    if (this.memory.models.dreamers === "on") {
      for (const d of this.sql.exec("SELECT model, version, exam, context, last_seen FROM dreamers WHERE model IS NOT NULL").toArray()) {
        const exam = examOf(d);
        const able = exam.state === "pending" || (exam.atoms === true && exam.classes.dream && fitsContext(BACKFILL_CHARS, BACKFILL_TOKENS, d.context == null ? null : Number(d.context)));
        if (able) at = Math.max(at, Number(d.last_seen) + patienceMs(this.env));
      }
    }
    if (at > Date.now()) return at;
    return this.queueBackfill(s, "own") ? Date.now() : null;
  }

  /** Older notes for a dreamer that has nothing else to do. It takes the place of a group that waits for the instance's own model. */
  startBackfill(me: DreamerInfo, exam: ExamResult): boolean {
    if (!exam.classes.dream || !exam.atoms || !fitsContext(BACKFILL_CHARS, BACKFILL_TOKENS, me.context)) return false;
    const s = this.backfillState();
    if (!s || this.backfillJob() === "dreamer") return false;
    this.sql.exec("DELETE FROM jobs WHERE kind = 'backfill'");
    return this.queueBackfill(s, "dreamer");
  }

  /**
   * One group of older notes gets its atoms. The claim, the trust and whose words it is come from the note,
   * the model only adds fields. The place in the pass is kept after every group, so it can stop anywhere.
   */
  async fillAtoms(own: boolean): Promise<void> {
    const run = this.memory.jobs.run!;
    const { ids, scope, row } = run.memo as { ids: string[]; scope: string; row: number };
    const s = this.backfillState();
    // The patience for a dreamer is over: scheduleBackfill decides who is asked next.
    if (!s || (run.own && !own) || (own && this.memory.models.dreamersFor("backfill") === "only")) return;
    const passed = () => this.saveBackfill({ ...s, scopes: { ...s.scopes, [scope]: row }, tries: 0 });
    const shown = stillBare(this.sql, ids, scope);
    if (!shown.length) return passed();
    const registry = await loadRegistry(this.env);
    const system = backfillPrompt(registry.registry);
    const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
    if (own) {
      const day = utcDay(Date.now());
      const [d, n] = s.spent.split("|");
      const count = d === day ? Number(n) : 0;
      if (count >= (backfillDaily(this.env) ?? 0)) return this.saveBackfill({ ...s, at: nextMidnight(Date.now()) });
      Object.assign(s, { spent: `${day}|${count + 1}`, at: Date.now() + BACKFILL_PAUSE_MS });
      this.saveBackfill(s);
    }
    let atoms: ReturnType<typeof backfillAtoms> = null;
    let full: number | null = null;
    try {
      const text = own
        ? await this.memory.models.generate(model, system, backfillInput(shown), BACKFILL_TOKENS, { reasoning_effort: "none" }, true)
        : await this.memory.thoughts.think(system, backfillInput(shown), BACKFILL_TOKENS, { json: true, thinking: false, temperature: 0 });
      atoms = text === null ? null : backfillAtoms(parseJsonObject(text), shown, registry.registry);
    } catch (err) {
      // The share for work that can wait is used up: the rest is for what happens today.
      if (err instanceof AiLimit) full = err.until;
      else if (err instanceof Waiting) throw err;
      else console.error("older notes got no atoms", String(err));
    }
    // Something was forgotten meanwhile, and the answer may repeat it: the group is asked about again.
    // Or the atoms of older notes were taken back: then the pass is over, and nothing is saved over that.
    if (run.forgets !== this.memory.jobs.forgets) return;
    if (full !== null) return this.saveBackfill({ ...s, at: full });
    if (atoms === null) {
      if (s.tries + 1 >= BACKFILL_TRIES) return passed();
      return this.saveBackfill({ ...s, tries: s.tries + 1, ...(own ? { at: Date.now() + BACKFILL_RETRY_MS } : {}) });
    }
    const prompt = (await sha256Hex(system)).slice(0, 16);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      let written = 0;
      // Memory went on while the model was working: only a note that still reads the same gets the answer.
      const same = new Map(shown.map((n) => [n.id, n]));
      for (const n of stillBare(this.sql, ids, scope)) {
        const atom = atoms.get(n.id);
        if (!atom || same.get(n.id)?.content !== n.content || same.get(n.id)?.trust !== n.trust) continue;
        atom.core.said_by = saidBy({ origin: n.origin, client_id: n.client });
        const client: Client = { id: n.client, userId: "", name: n.agent, agent: n.agent, provider: n.provider, grants: { read: [], write: [] } };
        try {
          this.ctx.storage.transactionSync(() =>
            this.memory.atoms.write({ client, atoms: [{ atom, scope, note: n.id, trust: n.trust }], registry, producer: "backfill", prompt, machine: connectionName(client), model: this.memory.thoughts.author(model), now }, () => null),
          );
          written++;
        } catch (err) {
          console.error("atom of an older note not written", String(err));
        }
      }
      if (written) this.memory.writes.queueAtomVectors();
      this.sql.exec(
        "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'atoms.backfill', ?)",
        now, SYSTEM_EXTRACTION, JSON.stringify({ notes: shown.length, atoms: written, model: this.memory.thoughts.author(model) }),
      );
      passed();
    });
  }

  /**
   * Takes back what the pass over older notes did: its atoms go, the notes stay as they are, and what those
   * atoms had replaced is current again. The pass is over for good. An atom somebody confirmed, gave a
   * reason for or linked since is kept and counted.
   */
  async removeBackfill(client: Client): Promise<{ removed: number; kept: number }> {
    this.memory.userId(client);
    this.ctx.storage.transactionSync(() => {
      this.saveBackfill({ ...newBackfill(this.sql), done: true });
      // A question that is under way counts as cut off, so its answer is not written.
      this.memory.thoughts.dropThoughts();
      this.sql.exec("DELETE FROM jobs WHERE kind = 'backfill'");
    });
    const all = this.memory.atoms.backfilled().filter((a) => can(client, "write", a.scope));
    const ids = all.filter((a) => !a.used).map((a) => a.id);
    let removed = 0;
    for (let i = 0; i < ids.length; i += BACKFILL_REMOVE) {
      // Between two steps others get their turn, so what was used meanwhile is looked at again.
      if (i > 0) await new Promise((next) => setTimeout(next, 0));
      const step = this.memory.atoms.backfilled(ids.slice(i, i + BACKFILL_REMOVE)).filter((a) => !a.used).map((a) => a.id);
      this.ctx.storage.transactionSync(() => {
        removed += this.memory.atoms.forget(step);
        this.memory.thoughts.dropThoughts();
      });
    }
    const kept = all.length - removed;
    this.memory.audit(client, "atoms.backfill.remove", { removed, kept });
    await this.memory.jobs.kick();
    return { removed, kept };
  }
}
