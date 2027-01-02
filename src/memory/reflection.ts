// SPDX-License-Identifier: MIT
//
// The nightly reflection: importance and decay, duplicates, disputes, entities, and the summaries of the
// person and their projects.

import { AiLimit } from "../ai-limit";
import { rebuildMap } from "../map";
import { TOLD_TTL_MS, UNTOLD_TTL_MS } from "../ledger";
import { byCodeUnit, foreignNotice } from "../text";
import { pruneTouches } from "../touches";
import { Waiting } from "../thoughts";
import { DREAM_IDLE_MS } from "../dreaming";
import {
  DEFAULT_EXTRACTION_MODEL,
  DEFAULT_REFLECTION_MODEL,
  DISPUTE_PROMPT,
  NOTE_ENTITIES_PROMPT,
  PROFILE_PROMPT,
  PROJECT_PROMPT,
  decodeVector,
  importance,
  settleByTrust,
  shouldArchive,
  validateNoteEntities,
  validateVerdicts,
  type DisputeVerdict,
  type Extraction,
} from "../intel";
import { DAY_MS, HOLDS, OWN_WORDS, type PinRef, type Row, SYSTEM_REFLECTION, fnv1a, iso } from "./shared";
import { Part } from "./part";

/** Disputed pairs per reflection run that go to the model, in one request. */
const MAX_DISPUTES = 20;
/** Project summaries one reflection asks a model for. */
const SUMMARIES_A_NIGHT = 10;
/**
 * How far a stored importance may lag behind the decayed one before reflection writes it. Decay moves
 * most memories by a thousandth or two a night; writing each step would rewrite the whole memory nightly.
 */
const IMPORTANCE_LAG = 0.01;

/** The rows of a batch one scope after the other, otherwise in their order. */
function byScope(rows: Row[]): Row[] {
  return rows.toSorted((a, b) => (String(a.scope) < String(b.scope) ? -1 : String(a.scope) > String(b.scope) ? 1 : 0));
}

export class Reflection extends Part {
  /**
   * Sleep-time work on Workers AI: decay and importance for every memory,
   * archiving of stale chunks, merging of duplicates the day produced, and a
   * rewrite of the distilled profile and project summaries when their notes changed.
   */
  async reflect(now = Date.now(), ref = "all"): Promise<void> {
    const since = Number(this.memory.meta("last_reflection_at") ?? 0);
    // A run that waited for a thought (dreamers) comes back here from the top. What it finished
    // before is in the job's memo: no step is done twice, a step that was interrupted goes on
    // where it stopped, and the report adds up as in a run that went straight through.
    const memo = this.memory.jobs.memo;
    const report = (memo.report ??= {}) as Record<string, unknown>;

    // 1. importance and decay, archive stale chunks. A chunk archived under a rule it no longer
    // meets (it was confirmed since, or was archived by event time alone) is recalled again.
    let archived = 0;
    let restored = 0;
    if (!("archived" in report)) this.ctx.storage.transactionSync(() => {
      for (const r of this.sql
        .exec("SELECT id, kind, trust, confirmations, access_count, t_event, created_at, updated_at, last_accessed, status, importance FROM items WHERE status != 'superseded'")
        .toArray()) {
        const input = {
          trust: String(r.trust), kind: r.kind as "chunk" | "note", confirmations: Number(r.confirmations), accessCount: Number(r.access_count),
          lastTouched: Math.max(Number(r.t_event), Number(r.updated_at ?? 0), Number(r.last_accessed ?? 0)),
        };
        const value = importance(input, now);
        const stale = shouldArchive({ ...input, importance: value, storedAt: Number(r.created_at) }, now);
        const status = r.status === "active" && stale ? "archived" : r.status === "archived" && r.kind === "chunk" && !stale ? "active" : String(r.status);
        if (status !== r.status) {
          if (status === "archived") archived++;
          else {
            restored++;
            // The index may have dropped the vector while the chunk was archived: write it again.
            this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", r.id, Date.now());
          }
          this.sql.exec("UPDATE items SET importance = ?, status = ? WHERE id = ?", value, status, r.id);
        } else if (Math.abs(value - Number(r.importance)) >= IMPORTANCE_LAG) {
          this.sql.exec("UPDATE items SET importance = ? WHERE id = ?", value, r.id);
        }
      }
    });
    if (this.memory.writes.atomsOn && !("archived" in report)) this.ctx.storage.transactionSync(() => this.memory.atoms.decay(now, IMPORTANCE_LAG));
    report.archived ??= archived;
    report.restored ??= restored;
    // Ledger rows that were told long ago, or whose connector stopped asking for the memory.
    this.sql.exec("DELETE FROM deliveries WHERE corrected_at < ? OR (corrected_at IS NULL AND last_at < ?)", now - TOLD_TTL_MS, now - UNTOLD_TTL_MS);
    // Touch log beyond its age or size (touches.ts).
    pruneTouches(this.sql, now);

    // 2. duplicates among notes changed since the last run
    let merged = 0;
    const changed = "merged" in report ? [] : this.sql
      .exec("SELECT id, scope, content, origin FROM items WHERE kind = 'note' AND status = 'active' AND COALESCE(updated_at, created_at) > ? LIMIT 500", since)
      .toArray();
    // Active notes only: a disputed note is settleDisputes' to decide (2b).
    const repeats = this.memory.notes.repeats(0.95);
    for (const c of byScope(changed)) {
      const row = this.sql.exec("SELECT i.status, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id WHERE i.id = ?", c.id).toArray()[0];
      if (!row || row.status !== "active") continue;
      const rollup = c.origin === "reflection";
      const dup = repeats.of({ id: String(c.id), scope: String(c.scope), content: String(c.content), rollup, vec: decodeVector(row.vec as ArrayBuffer) }, true);
      if (!dup) continue;
      // The older note survives, so ids agents already hold stay valid. Of two rollups the one that names all notes does.
      const [survivor, loser] = !rollup && String(c.id) < dup.id ? [String(c.id), dup.id] : [dup.id, String(c.id)];
      this.ctx.storage.transactionSync(() => this.memory.notes.merge(survivor, loser, now));
      if (rollup) repeats.gone(String(c.scope), loser);
      merged++;
    }
    report.merged ??= merged;

    // Housekeeping only (see requestReflection): the steps above need no model. The reflection
    // that waits for a dreamer does the rest, and the time of the last reflection stays its own.
    if (ref === "tidy") {
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'reflect.housekeeping', ?)", now, SYSTEM_REFLECTION, JSON.stringify(report));
      return;
    }
    // MODELS=off: housekeeping is the whole reflection. It counts as one, so the next run looks only at what changed since.
    if (this.memory.models.modelsOff) {
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'reflect.housekeeping', ?)", now, SYSTEM_REFLECTION, JSON.stringify({ ...report, modelsOff: true }));
      this.memory.setMeta("last_reflection_at", String(now));
      return;
    }

    // 2b. disputed notes, settled by trust and time (feature flag, see settleDisputes)
    if (this.memory.flagEnv().DISPUTE_RESOLUTION === "on") report.disputes ??= await this.settleDisputes(now);

    // 3. "similar" edges for notes that have none yet, e.g. notes written before the threshold fit the embedding model
    const linksBefore = Number(this.sql.exec("SELECT COUNT(*) AS n FROM links WHERE kind = 'similar'").toArray()[0]?.n ?? 0);
    const unlinked = "linked" in report ? [] : this.sql
      .exec(
        `SELECT id, scope FROM items i WHERE kind = 'note' AND status = 'active'
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'similar')
         ORDER BY importance DESC LIMIT 500`,
      )
      .toArray();
    const near = this.memory.notes.neighbours();
    this.ctx.storage.transactionSync(() => {
      for (const r of byScope(unlinked)) this.memory.notes.linkSimilar(String(r.id), now, near);
    });
    report.linked ??= Number(this.sql.exec("SELECT COUNT(*) AS n FROM links WHERE kind = 'similar'").toArray()[0]?.n ?? 0) - linksBefore;

    // 4. entities for notes that did not come from an episode (remembered, imported, written in the explorer)
    report.tagged ??= this.memory.models.extractionEnabled ? await this.tagNoteEntities() : 0;

    // 4b. fact keys for episodes extracted before keys existed, from the notes derived from them (no model call)
    report.keyed ??= this.memory.extraction.backfillFactKeys();

    // 4c. topics of the map: which things are districts, and the notes placed on them (src/map.ts)
    if (!("mapped" in report)) this.ctx.storage.transactionSync(() => (report.mapped = rebuildMap(this.sql, now)));

    // 5. distilled profile and project summaries
    const model = this.env.REFLECTION_MODEL ?? DEFAULT_REFLECTION_MODEL;
    const fallback = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
    let asks = 0;
    const write = async (scope: string, label: string, prompt: string, description: string, charLimit: number) => {
      // A digest that was asked of a dreamer is the digest of the notes as they were then (see
      // `asked`): notes written since do not make its answer useless, they are in the next one. It
      // is asked again when one of its notes is no longer what the prompt showed: not active any
      // more, reworded (dreaming does that in place), or moved to another scope.
      const name = `digest:${scope}`;
      let held = this.memory.thoughts.pinned(name);
      const active = (ids: string[]) =>
        Number(this.sql.exec("SELECT COUNT(*) AS n FROM items WHERE status = 'active' AND scope = ? AND id IN (SELECT value FROM json_each(?))", scope, JSON.stringify(ids)).toArray()[0]?.n ?? 0) === ids.length;
      if (held && (!active(held.refs.map(([id]) => id)) || this.memory.thoughts.unmoved(held.refs).size !== held.refs.length)) {
        this.memory.thoughts.unpin(name);
        held = null;
      }
      const notes = held ? [] : this.sql
        .exec(
          `SELECT id, content, note_kind, trust, confirmations, t_event FROM items
           WHERE kind = 'note' AND status = 'active' AND scope = ?1 AND ${HOLDS} AND ${OWN_WORDS} ORDER BY importance DESC LIMIT 200`,
          scope, now,
        )
        .toArray();
      if (!held && notes.length < 3) {
        // A digest from before foreign text was left out may still quote it, and an older one what has faded since.
        if (this.sql.exec("SELECT 1 FROM items WHERE kind = 'note' AND status = 'active' AND scope = ? AND (trust = 'tool' OR fades_at <= ?) LIMIT 1", scope, now).toArray().length) this.memory.rollups.dropDigestsIn([scope]);
        return false;
      }
      // A block under this label that a person or an agent wrote is theirs: reflection only
      // replaces what reflection wrote.
      const owner = this.sql.exec("SELECT updated_by FROM blocks WHERE scope = ? AND label = ?", scope, label).toArray()[0];
      if (owner && owner.updated_by !== SYSTEM_REFLECTION) return false;
      // Sorted: importance decays every night, and another order of the same notes is no reason to write again.
      const fingerprint = held?.x ?? fnv1a(notes.map((n) => `${n.content}|${n.trust}|${n.confirmations}`).sort().join("\n"));
      if (!held && this.memory.meta(`digest:${scope}:${label}`) === fingerprint) return false;
      const input = held ? held.user : notes
        .map((n) => `- (${n.note_kind}, ${n.trust}, confirmed ${n.confirmations}x, ${iso(n.t_event).slice(0, 10)}) ${n.content}`)
        .join("\n")
        .slice(0, 60_000);
      const ids = held ? held.refs.map(([id]) => id) : notes.map((n) => String(n.id));
      const refs: PinRef[] = held ? held.refs : this.memory.models.dreamers === "off" ? [] : this.memory.thoughts.pinRefs(ids);
      let text = "";
      asks++;
      for (const m of [model, fallback]) {
        try {
          text = (await this.memory.thoughts.asked(name, refs, () => this.memory.models.generate(m, prompt, input, 1500), fingerprint)).replace(/<think>[\s\S]*?<\/think>/g, "").trim();
          if (text) break;
        } catch (err) {
          if (err instanceof Waiting) throw err;
          console.error(`reflection with ${m} failed`, String(err));
        }
      }
      if (!text) return false;
      if (text.length > charLimit) text = text.slice(0, text.lastIndexOf("\n", charLimit) > 0 ? text.lastIndexOf("\n", charLimit) : charLimit);
      // Other requests run during the model call. A note forgotten or moved away meanwhile must not
      // end up in the digest, so the text is dropped unless every note it was written from is still active here.
      if (!active(ids)) return false;
      // A person or an agent may have written the label meanwhile: only a block reflection
      // wrote is replaced, and a new one is only inserted when there is still none.
      const written = this.sql
        .exec(
          `INSERT INTO blocks (scope, label, value, description, char_limit, version, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT (scope, label) DO UPDATE SET value = excluded.value, version = blocks.version + 1,
             updated_at = excluded.updated_at, updated_by = excluded.updated_by
           WHERE blocks.updated_by = excluded.updated_by
           RETURNING version`,
          scope, label, text, description, charLimit, now, SYSTEM_REFLECTION,
        )
        .toArray();
      if (written.length === 0) return false;
      this.memory.setMeta(`digest:${scope}:${label}`, fingerprint);
      return true;
    };
    report.profile ??= await write("profile", "distilled-profile", PROFILE_PROMPT, "Written by nightly reflection from the profile notes. Edit the notes, not this block.", 2000);
    // Projects with notes that changed or ended since their summary was written, the oldest summary first: what
    // does not fit into one night comes first in the next.
    const projects = this.sql
      .exec(
        `SELECT i.scope FROM items i LEFT JOIN blocks b ON b.scope = i.scope AND b.label = 'summary'
         WHERE i.kind = 'note' AND i.scope LIKE 'project:%' GROUP BY i.scope
         HAVING MAX(COALESCE(i.updated_at, i.created_at)) > COALESCE(MAX(b.updated_at), 0) OR MAX(CASE WHEN i.valid_to <= ?1 THEN i.valid_to END) > COALESCE(MAX(b.updated_at), 0)
           OR MAX(CASE WHEN i.fades_at <= ?1 THEN i.fades_at END) > COALESCE(MAX(b.updated_at), 0)
         ORDER BY COALESCE(MAX(b.updated_at), 0), i.scope`,
        now,
      )
      .toArray()
      .map((r) => String(r.scope));
    const summarised = (memo.summarised ??= []) as string[];
    const looked = (memo.projects ??= []) as string[];
    for (const scope of projects) {
      if (looked.includes(scope)) continue;
      // Looking at a project without a reason to write costs no model call and takes no place.
      if (Number(memo.summaryAsks ?? 0) >= SUMMARIES_A_NIGHT) break;
      const before = asks;
      if (await write(scope, "summary", PROJECT_PROMPT, "Written by nightly reflection from the project notes.", 1500)) summarised.push(scope);
      memo.summaryAsks = Number(memo.summaryAsks ?? 0) + asks - before;
      looked.push(scope);
    }
    // Summaries from before foreign text was left out may still quote it, and a project nobody
    // writes to would keep such a summary. Each is written again once, one a night: what the
    // models may do in a day is for new notes first, so a used-up day only means a later night.
    if (!this.memory.meta("summaries_own_since")) this.memory.setMeta("summaries_own_since", String(now));
    const old = memo.renewed ? [] : this.sql
      .exec(
        `SELECT scope FROM blocks b WHERE label = 'summary' AND scope LIKE 'project:%' AND updated_by = ? AND updated_at < ?
           AND EXISTS (SELECT 1 FROM items i WHERE i.kind = 'note' AND i.scope = b.scope AND i.trust = 'tool') ORDER BY updated_at, scope`,
        SYSTEM_REFLECTION, Number(this.memory.meta("summaries_own_since")),
      )
      .toArray()
      .map((r) => String(r.scope));
    for (const scope of old) {
      if (looked.includes(scope)) continue;
      const before = asks;
      try {
        if (await write(scope, "summary", PROJECT_PROMPT, "Written by nightly reflection from the project notes.", 1500)) summarised.push(scope);
      } catch (err) {
        if (!(err instanceof AiLimit)) throw err;
        break;
      }
      looked.push(scope);
      if (asks > before) break;
    }
    memo.renewed = true;
    report.projects = summarised;

    this.memory.setMeta("last_reflection_at", String(now));
    // Who did the thinking, when it was a dreamer (the block itself stays reflection's: updated_by).
    if (this.memory.jobs.run?.by.size) report.model = this.memory.thoughts.author("");
    this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'reflect', ?)", now, SYSTEM_REFLECTION, JSON.stringify(report));

    // 6. dreaming: the next pass once the last one is done (src/dreaming.ts). It goes on from
    // where that one ended, so it reads the notes written since, each with its neighbours.
    // A replayed history (ref "at:...") dreams right away and as of the same time.
    // Otherwise it waits until the person has been away a while (wakeDream).
    if (this.memory.dreaming.dreamingOn && this.memory.models.extractionEnabled && !this.memory.dreaming.dreamPending()) {
      const state = this.memory.dreaming.dreamState();
      if (state.doneAt !== undefined) this.memory.dreaming.nextDreamPass(state);
      if (ref.startsWith("at:")) this.memory.jobs.enqueue("dream", ref);
      else this.memory.setMeta("dream_wake", String(Date.now() + DREAM_IDLE_MS));
    }
  }

  /**
   * Settles contradicting notes over time. What the person said or confirmed wins
   * over a guess, and of two things the person said the later one wins. The
   * extraction model judges the pairs the trust ladder cannot decide, at most
   * MAX_DISPUTES a run in one request; a pair it was unsure about waits a week.
   * A note replaced because time moved on (or whose open question got answered)
   * keeps its history and its validity ends where the newer note's starts; a note
   * that was simply wrong only expires. Nothing is deleted.
   */
  private async settleDisputes(now: number): Promise<Record<string, number>> {
    // Counted across the runs of a job that waited for the model's judgement (see reflect).
    const counts = (this.memory.jobs.memo.disputes ??= { newer: 0, older: 0, both: 0, unsure: 0, reopened: 0 }) as Record<DisputeVerdict | "reopened", number>;
    const live = (id: string) => {
      const status = this.sql.exec("SELECT status FROM items WHERE id = ?", id).toArray()[0]?.status;
      return status === "active" || status === "disputed";
    };
    const opposite = (id: string) =>
      this.sql
        .exec("SELECT dst AS o, weight FROM links WHERE src = ?1 AND kind = 'contradicts' UNION SELECT src AS o, weight FROM links WHERE dst = ?1 AND kind = 'contradicts'", id)
        .toArray()
        .map((r) => ({ id: String(r.o), weight: Number(r.weight) }));
    const disputed = this.sql
      .exec("SELECT id FROM items WHERE kind = 'note' AND status = 'disputed' ORDER BY importance DESC LIMIT 500")
      .toArray()
      .map((r) => String(r.id));

    // Open pairs. When the other side was replaced since, the dispute moves on to its current version.
    const pairs = new Map<string, [string, string]>();
    this.ctx.storage.transactionSync(() => {
      for (const id of disputed) {
        for (const o of opposite(id)) {
          const current = this.memory.notes.currentVersion(o.id);
          if (current === id || !live(current)) continue;
          if (current !== o.id) this.memory.notes.link(id, current, "contradicts", o.weight, now);
          pairs.set([id, current].sort(byCodeUnit).join("|"), [id, current]);
        }
      }
    });

    type Side = { id: string; content: string; trust: string; t: number; created: number };
    const side = (id: string): Side => {
      const r = this.sql.exec("SELECT content, trust, t_event, created_at FROM items WHERE id = ?", id).toArray()[0]!;
      return { id, content: String(r.content), trust: String(r.trust), t: Number(r.t_event), created: Number(r.created_at) };
    };
    // Older is what was said first; written at the same time, what was stored first.
    const before = (x: Side, y: Side) => x.t < y.t || (x.t === y.t && (x.created < y.created || (x.created === y.created && x.id < y.id)));
    const settle = (older: Side, newer: Side, verdict: DisputeVerdict, by: "trust" | "model") => {
      if (!live(older.id) || !live(newer.id)) return;
      if (verdict === "newer") this.memory.notes.supersede(older.id, newer.id, now);
      else if (verdict === "older") this.memory.notes.supersede(newer.id, older.id, now, false);
      else if (verdict === "both") {
        this.sql.exec("DELETE FROM links WHERE kind = 'contradicts' AND ((src = ?1 AND dst = ?2) OR (src = ?2 AND dst = ?1))", older.id, newer.id);
      } else return;
      counts[verdict]++;
      this.sql.exec(
        "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dispute.settle', ?)",
        now, SYSTEM_REFLECTION, JSON.stringify({ older: older.id, newer: newer.id, verdict, by }),
      );
    };

    const ordered = [...pairs.entries()].map(([key, [a, b]]) => {
      const [x, y] = [side(a), side(b)];
      return { key, older: before(x, y) ? x : y, newer: before(x, y) ? y : x };
    });
    const ask: ((typeof ordered)[number] | null)[] = [];
    const unsure: Record<string, number> = JSON.parse(this.memory.meta("dispute_unsure") ?? "{}");
    this.ctx.storage.transactionSync(() => {
      for (const p of ordered) {
        const verdict = settleByTrust(p.older.trust, p.newer.trust);
        if (verdict) settle(p.older, p.newer, verdict, "trust");
        else if (now - (unsure[p.key] ?? 0) >= 7 * DAY_MS && ask.length < MAX_DISPUTES) ask.push(p);
      }
    });
    // Pairs that were asked of a dreamer are the question (see `asked`): a dispute opened since
    // waits for the next night instead of making the answer useless. A verdict is applied when
    // both of its notes are still what the pair showed; null marks a pair that moved.
    const held = this.memory.thoughts.pinned("settle");
    if (held) {
      const still = this.memory.thoughts.unmoved(held.refs);
      ask.length = 0;
      for (let i = 0; i + 1 < held.refs.length; i += 2) {
        const [a, b] = [held.refs[i]![0], held.refs[i + 1]![0]];
        ask.push(still.has(a) && still.has(b) ? { key: [a, b].sort(byCodeUnit).join("|"), older: side(a), newer: side(b) } : null);
      }
    }

    if (ask.length && this.memory.models.extractionEnabled) {
      const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
      const day = (t: number) => new Date(t).toISOString().slice(0, 10);
      const input = held ? held.user : ask
        .map((p, i) => `Pair ${i}\nOLDER (${day(p!.older.t)}, ${p!.older.trust}): ${p!.older.content.slice(0, 600)}\nNEWER (${day(p!.newer.t)}, ${p!.newer.trust}): ${p!.newer.content.slice(0, 600)}`)
        .join("\n\n");
      const refs = held ? held.refs : this.memory.models.dreamers === "off" ? [] : this.memory.thoughts.pinRefs(ask.flatMap((p) => [p!.older.id, p!.newer.id]));
      try {
        // A short judgement per pair: no thinking, so the flash model answers within the budget.
        const verdicts = await this.memory.thoughts.asked("settle", refs, () => this.memory.models.generateJson(model, DISPUTE_PROMPT, input, (r) => validateVerdicts(r, ask.length), 1000, { reasoning_effort: "none" }));
        this.ctx.storage.transactionSync(() => {
          ask.forEach((p, i) => {
            if (!p) return;
            if (verdicts[i] === "unsure") {
              counts.unsure++;
              unsure[p.key] = now;
            } else settle(p.older, p.newer, verdicts[i]!, "model");
          });
        });
      } catch (err) {
        if (err instanceof Waiting) throw err;
        console.error("dispute resolution failed", String(err));
      }
    }
    // Only pairs that are still open keep their "unsure" mark.
    for (const key of Object.keys(unsure)) if (!pairs.has(key)) delete unsure[key];
    this.memory.setMeta("dispute_unsure", JSON.stringify(unsure));

    // A disputed note with no open dispute left is active again.
    this.ctx.storage.transactionSync(() => {
      for (const id of disputed) {
        if (!live(id) || opposite(id).some((o) => live(o.id))) continue;
        this.sql.exec("UPDATE items SET status = 'active', updated_at = ? WHERE id = ? AND status = 'disputed'", now, id);
        counts.reopened++;
      }
    });
    return counts;
  }

  /**
   * Asks the extraction model which entities each note is about, in batches of
   * 20 and at most 100 notes per run. A cursor (created_at, id) remembers how far
   * it got, so notes without any entity are not sent again. These notes came in without a
   * conversation, so with INGESTION=dreamer only a dreamer sorts them: without one the cursor
   * stays where it is and a later run goes on from there.
   */
  private async tagNoteEntities(): Promise<number> {
    if (this.memory.models.readsByDreamer && !this.memory.thoughts.viaDreamer("entities")) return 0;
    const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
    const [cursorAt, cursorId] = (this.memory.meta("entity_cursor") ?? "0|").split("|");
    let at = Number(cursorAt) || 0;
    let lastId = cursorId ?? "";
    // How far a job that waited for a thought already got: five batches a job, however often it runs (see reflect).
    const done = (this.memory.jobs.memo.tagging ??= { batches: 0, tagged: 0 }) as { batches: number; tagged: number };
    for (; done.batches < 5; done.batches++) {
      // A batch that was asked of a dreamer stays that batch (see `asked`): a note remembered since
      // is in the next one. A note that moved since is skipped (null) and not tagged from old text.
      const name = `tag:${done.batches}`;
      const held = this.memory.thoughts.pinned(name);
      let notes: (Row | null)[];
      let last: Row | undefined;
      if (held) {
        const still = this.memory.thoughts.unmoved(held.refs);
        const byId = new Map(
          this.sql
            .exec("SELECT id, content, t_event, created_at FROM items WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(held.refs.map(([id]) => id)))
            .toArray()
            .map((r): [string, Row] => [String(r.id), r]),
        );
        notes = held.refs.map(([id]) => (still.has(id) ? (byId.get(id) ?? null) : null));
        last = held.refs.map(([id]) => byId.get(id)).filter((r) => r !== undefined).at(-1);
      } else {
        notes = this.sql
          .exec(
            `SELECT id, content, trust, t_event, created_at FROM items
             WHERE kind = 'note' AND origin != 'extracted' AND status IN ('active', 'disputed')
               AND (created_at > ?1 OR (created_at = ?1 AND id > ?2))
               AND NOT EXISTS (SELECT 1 FROM mentions m WHERE m.ref = items.id)
             ORDER BY created_at, id LIMIT 20`,
            at,
            lastId,
          )
          .toArray();
        last = notes.at(-1) ?? undefined;
      }
      if (notes.length === 0) break;
      const input = held ? held.user : foreignNotice(notes.map((n) => ({ trust: String(n!.trust) }))) + notes.map((n, i) => `${i}. ${String(n!.content).replace(/\s+/g, " ").slice(0, 600)}`).join("\n");
      const refs = held ? held.refs : this.memory.models.dreamers === "off" ? [] : this.memory.thoughts.pinRefs(notes.map((n) => String(n!.id)));
      let entities: Extraction["entities"][];
      try {
        // Tagging needs no thinking: with reasoning on, the flash model spends the whole budget before it answers.
        entities = await this.memory.thoughts.asked(name, refs, () => this.memory.models.generateJson(model, NOTE_ENTITIES_PROMPT, input, (r) => validateNoteEntities(r, notes.length), 2000, { reasoning_effort: "none" }));
      } catch (err) {
        if (err instanceof Waiting) throw err;
        console.error("note tagging failed", String(err));
        break;
      }
      if (last) {
        at = Number(last.created_at);
        lastId = String(last.id);
      }
      this.ctx.storage.transactionSync(() => {
        notes.forEach((n, i) => {
          if (!n || !entities[i]!.length) return;
          for (const id of this.memory.notes.upsertEntities(entities[i]!, Number(n.t_event)).values()) this.memory.notes.mention(String(n.id), id);
          done.tagged++;
        });
        this.memory.setMeta("entity_cursor", `${at}|${lastId}`);
      });
    }
    return done.tagged;
  }
}
