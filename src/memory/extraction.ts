// SPDX-License-Identifier: MIT
//
// Reads facts out of conversations and settles each one with the notes that are there. Also keeps the fact
// keys of excerpts.

import { AiLimit, dailyNeurons } from "../ai-limit";
import { loadRegistry, type LoadedRegistry } from "../atoms";
import { ATOM_EXTRACTION_TOKENS, atomExtractionPrompt, atomOf, typedWords, type Said } from "../atom-extract";
import { connectionName, type AtomBatch } from "../atom-store";
import { heldTarget } from "../walls";
import type { Client } from "../scopes";
import { FOREIGN, ftsQuery } from "../text";
import { newId, sha256Hex } from "../ids";
import { Waiting, promptForDreamer } from "../thoughts";
import { assignFactKeys } from "../recall";
import {
  DEFAULT_EXTRACTION_MODEL,
  EXTRACTION_PROMPT,
  LINK_SIMILARITY,
  RELATED_SIMILARITY,
  RESOLVER_PROMPT,
  TRUST_RANK,
  capTrust,
  cosine,
  decodeVector,
  encodeVector,
  entityKey,
  importance,
  nearest,
  relatedNotes,
  relatedSection,
  targetScope,
  validateExtraction,
  validateRelations,
  type Extraction,
  type Relation,
} from "../intel";
import {
  MAX_CANDIDATES,
  type PinRef,
  type PlacedFact,
  type Plan,
  RECALLABLE,
  type Row,
  SYSTEM_EXTRACTION,
  WORDS_ENOUGH,
  noteFace,
  noteSum,
  sameText,
  wordsShared,
} from "./shared";
import { lastsToo, settleInterim } from "../interim";
import { Part } from "./part";

/** Whether role "user" means the person typed it. The Claude Code hook also files messages of other agents under it. */
const whoTyped = (metadata: { source?: unknown } | null | undefined) => metadata?.source !== "claude-code-hook";

export class FactExtraction extends Part {
  /**
   * An extraction answer kept from an earlier try of the same job. The numbers the model gave
   * for related notes belong to the prompt of that try, so its labels are dropped and the
   * facts are compared with memory again.
   */
  private keptExtraction(key: string): (Extraction & { prompt?: string }) | null {
    const kept = this.memory.meta(key);
    if (!kept) return null;
    try {
      const e = JSON.parse(kept) as Extraction & { prompt?: string };
      return { facts: e.facts.map((f) => ({ ...f, relation: null, related: null })), entities: e.entities, ...(e.prompt ? { prompt: e.prompt } : {}) };
    } catch {
      this.sql.exec("DELETE FROM meta WHERE key = ?", key);
      return null;
    }
  }

  /**
   * Notes of the given scopes with their embeddings, for exact similarity. `derived` false: only what a
   * single fact may repeat or replace, so without unconfirmed text of others (FOREIGN) and without the
   * rollups of dreaming. `rollups`: only the active rollups of dreaming.
   */
  candidates(scopes: string[], excludeIds: string[] = [], derived = true, rollups = false) {
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.content, i.trust, i.status, i.origin, i.valid_from, e.vec FROM items i ${this.vectorJoin} embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.kind = 'note' AND i.status IN ${RECALLABLE} AND i.scope IN (SELECT value FROM json_each(?))
           AND i.id NOT IN (SELECT value FROM json_each(?)) ${derived ? "" : `AND NOT ${FOREIGN} AND i.origin != 'reflection'`} ${rollups ? "AND i.origin = 'reflection' AND i.status = 'active'" : ""}
         ORDER BY i.importance DESC LIMIT ?`,
        this.memory.models.embeddingModel,
        JSON.stringify(scopes),
        JSON.stringify(excludeIds),
        MAX_CANDIDATES,
      )
      .toArray()
      .map(noteFace);
  }

  /** With INGESTION=dreamer a note can wait long for its vector. It is compared by its words until then, not left out. */
  private get vectorJoin(): string {
    return this.memory.models.ingestsByDreamer ? "LEFT JOIN" : "JOIN";
  }

  /** Current notes by id, in the shape of `candidates`. */
  notesById(ids: string[]) {
    const rows = this.sql
      .exec(
        `SELECT i.id, i.scope, i.content, i.trust, i.status, i.origin, i.valid_from, e.vec FROM items i ${this.vectorJoin} embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.kind = 'note' AND i.status IN ${RECALLABLE} AND i.id IN (SELECT value FROM json_each(?))`,
        this.memory.models.embeddingModel,
        JSON.stringify(ids),
      )
      .toArray()
      .map(noteFace);
    return new Map(rows.map((r) => [r.id, r]));
  }

  /**
   * Turns one episode into notes: the extraction model proposes facts, exact
   * repeats are merged, near matches go to the resolver (same, update,
   * contradiction, new), and the trust ladder decides who wins a conflict.
   */
  async extract(episodeId: string): Promise<void> {
    const ep = this.sql.exec("SELECT * FROM episodes WHERE id = ?", episodeId).toArray()[0];
    if (!ep) return; // forgotten in the meantime
    // An alarm cut off after the notes were written but before its job was deleted runs the
    // job again: the episode would be extracted twice, against its own notes, and pay twice.
    if (this.memory.writes.wasRead(episodeId)) return;
    // With a dreamer to read it, the prompt is built when its thought is handed out, not when the
    // conversation arrived: a backlog stored while no dreamer was there would otherwise be read
    // against memory as the last visit left it, each conversation blind to the ones before it.
    // Until a dreamer comes the job waits without a thought (see `pump`). With DREAMERS=on that
    // is no longer than the patience, counted from the conversation's arrival.
    if (this.memory.jobs.run && !this.memory.jobs.run.exchange && this.memory.thoughts.viaDreamer("extract") && !this.memory.thoughts.pinned("extract")) throw new Waiting(null, 0, true);
    // One before it found no room in today's model volume: it waits as well, before its embedding is paid for.
    const full = dailyNeurons(this.env) === null || this.memory.models.endpoint ? 0 : Number(this.memory.meta("ai_read_wait") ?? 0);
    if (full > Date.now() && !this.memory.thoughts.viaDreamer("extract") && this.memory.meta(`extraction:${episodeId}`) === null) throw new AiLimit(full);
    const obj = await this.env.EPISODES.get(String(ep.r2_key));
    if (!obj) return;
    const raw = (await obj.json()) as {
      messages?: { role: string; content: string }[] | null; text?: string | null; conversation?: string | null; client?: { name?: string }; metadata?: { source?: unknown; project?: unknown } | null;
    };
    const messages = raw.messages?.length ? raw.messages : [{ role: "text", content: String(raw.text ?? "") }];
    const hasUser = messages.some((m) => m.role === "user");
    const tEvent = Number(ep.t_event);
    const when = new Date(tEvent);
    let body = messages.map((m) => `[${m.role}] ${m.content}`).join("\n");
    if (body.length > 30_000) body = `${body.slice(0, 15_000)}\n[…]\n${body.slice(-15_000)}`;
    // Memory first: the notes most related to this episode go into the same
    // prompt, so the model can say which of them a fact repeats, updates or contradicts.
    // A job that waited for a dreamer asks with the prompt it sent then (see `asked`): what another
    // job wrote since changes nothing, and the conversation is not embedded again. A related note
    // that moved since it was shown (replaced, reworded, forgotten) is null here, so a label that
    // points at it is not used and its fact is compared with memory as it is now.
    const pin = this.memory.thoughts.pinned("extract");
    let related: (ReturnType<FactExtraction["candidates"]>[number] | null)[];
    let user: string;
    if (pin) {
      const rows = this.notesById([...this.memory.thoughts.unmoved(pin.refs)]);
      related = pin.refs.map(([id]) => rows.get(id) ?? null);
      user = pin.user;
    } else {
      const fresh = await this.relatedToEpisode(episodeId, String(ep.scope), messages, body);
      related = fresh;
      user =
        `Episode time: ${when.toISOString()} (${when.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })})\n` +
        `Agent: ${ep.agent} (provider ${ep.provider})\nEpisode scope: ${ep.scope}\nMessages:\n${body}` +
        relatedSection(fresh);
    }
    const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
    // No thinking: on long episodes the flash model spends the whole budget on it, and the JSON comes out cut off.
    // The model's answer is kept until its notes are written. A step that fails after the paid
    // call (the embedding of the facts) then repeats without paying for the extraction again.
    const keptKey = `extraction:${episodeId}`;
    // The same call also gives the fields of atoms, unless the conversation came with atoms of its own.
    // A dreamer is asked for them when it passed that question of the exam, else for facts alone.
    const handles = [ep.session_id, raw.conversation].filter((h): h is string => typeof h === "string" && h !== "");
    const brought = () => this.memory.atoms.brought({ id: episodeId, client: String(ep.client_id), at: Number(ep.created_at) }, handles);
    const registry = this.memory.writes.atomsOn && !brought() ? await loadRegistry(this.env) : null;
    const kept = this.keptExtraction(keptKey);
    const withAtoms = registry && !kept ? atomExtractionPrompt(registry.registry) : null;
    const atomPrompt = withAtoms && (!this.memory.thoughts.viaDreamer("extract") || this.memory.thoughts.dreamerTakesAtoms(withAtoms, user)) ? withAtoms : null;
    let extraction: Extraction | null = kept;
    // A kept answer has atoms if it was asked for them, whoever does the rest of the job now.
    const prompt = kept?.prompt ?? (atomPrompt && (await sha256Hex(this.memory.thoughts.viaDreamer("extract") ? promptForDreamer(atomPrompt) : atomPrompt)).slice(0, 16));
    // Kept while the job was put off, for up to a day: its labels point at the notes shown then, so
    // its facts are compared with memory as it is now instead.
    if (extraction && this.memory.jobs.run?.resumed) related = [];
    if (!extraction) {
      const refs = pin ? pin.refs : this.memory.models.dreamers === "off" ? [] : this.memory.thoughts.pinRefs(related.map((r) => r!.id));
      const plain = () => this.memory.thoughts.asked("extract", refs, () => this.memory.models.generateJson<Extraction>(model, EXTRACTION_PROMPT, user, validateExtraction, 3000, { reasoning_effort: "none" }));
      // The longer call failed twice (a server that refuses its length, a timeout): facts alone may still work.
      const failed = Number(this.sql.exec("SELECT MAX(attempts) AS n FROM jobs WHERE kind = 'extract' AND ref = ?", episodeId).toArray()[0]?.n ?? 0) >= 2;
      if (atomPrompt === null || failed) extraction = await plain();
      else {
        try {
          // Asked once: a cut off answer comes out cut off again, and a long conversation is dear to read twice.
          extraction = await this.memory.thoughts.asked("extract", refs, () => this.memory.models.generateJson<Extraction>(model, atomPrompt, user, validateExtraction, ATOM_EXTRACTION_TOKENS, { reasoning_effort: "none" }, 1));
        } catch (err) {
          // Too much for the model: the notes matter more than their fields.
          if (!/model output invalid|could not be done by the dreamer/.test(String(err))) throw err;
          console.error("extraction with atoms not usable, asking for facts alone", String(err));
          extraction = await plain();
        }
      }
      // An answer that came through a thought is kept there until the job is done, with the
      // prompt it belongs to, so its labels stay usable. Only a call the instance paid for is kept here.
      if (!this.memory.thoughts.viaDreamer("extract")) this.memory.setMeta(keptKey, JSON.stringify({ ...extraction, ...(prompt ? { prompt } : {}) }));
    }
    const now = Date.now();
    if (extraction.facts.length === 0 && extraction.entities.length === 0) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM meta WHERE key = ?", keptKey);
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'extract.none', ?)", now, SYSTEM_EXTRACTION, JSON.stringify({ episodeId }));
      });
      return;
    }

    // Rule 3 of walls: a fact from a walled conversation stays inside its wall. Where
    // the extractor wanted it to go is kept as a held promotion (see promotions).
    const walls = this.memory.projectWalls.walls();
    const facts: PlacedFact[] = extraction.facts.map((f) => {
      const target = targetScope(f.scope, String(ep.scope));
      const held = heldTarget(String(ep.scope), target, walls);
      return { ...f, scope: held ? String(ep.scope) : target, heldFor: held, trust: capTrust(f.trust, hasUser) };
    });
    // INGESTION=dreamer: the notes are stored without vectors, which follow like those of any other note. Until
    // then words in common stand in for similarity: a label needs less of it, and what is close is asked about.
    const vectors = facts.length && !this.memory.models.ingestsByDreamer ? await this.memory.models.embed(facts.map((f) => f.statement)) : [];
    const pool = vectors.length ? this.candidates([...new Set(facts.map((f) => f.scope))], [], false) : [];

    const plans: Plan[] = [];
    const ask: Plan[] = [];
    let labelled = 0;
    facts.forEach((fact, n) => {
      const vec = vectors[n] ?? null;
      // The same fact twice in one episode counts once.
      // Equal wording only: changed numbers or weekdays still sit above DUPLICATE_SIMILARITY.
      if (plans.some((p) => p.fact.scope === fact.scope && sameText(p.fact.statement, fact.statement))) return;
      // The extraction model labelled the fact against a related note of the same scope.
      const shown = fact.related !== null ? related[fact.related] : undefined;
      if (fact.relation && fact.relation !== "new" && shown && shown.scope === fact.scope) {
        const similarity = vec ? cosine(vec, shown.vec) : wordsShared(fact.statement, shown.content);
        // The label needs real overlap: "same" drops the new wording, and an update
        // or contradiction against a wrongly numbered note would hide or dispute an
        // unrelated one. Below that the fallback decides.
        if (similarity >= (vec ? LINK_SIMILARITY : WORDS_ENOUGH)) {
          labelled++;
          plans.push({ n, fact, vec, relation: fact.relation, target: shown, similarity });
          return;
        }
        if (!vec) {
          const plan: Plan = { n, fact, vec, relation: "new", target: shown, similarity };
          ask.push(plan);
          plans.push(plan);
          return;
        }
      }
      // Fallback: cosine thresholds and the separate resolver, as before.
      const words = vec ? undefined : (this.memory.writes.closeByWords(fact.statement, fact.scope, 1, (c) => sameText(c.content, fact.statement))[0] ?? this.memory.writes.closeByWords(fact.statement, fact.scope, 1)[0]);
      const best = vec ? nearest(vec, pool.filter((c) => c.scope === fact.scope), 1, RELATED_SIMILARITY)[0] : words && { item: words, similarity: words.similarity };
      const plan: Plan = { n, fact, vec, relation: "new", target: best?.item, similarity: best?.similarity ?? 0 };
      // Cosine alone never says "same": a close fact with a new value goes to the resolver.
      if (best && sameText(best.item.content, fact.statement)) plan.relation = "same";
      // Already compared, nothing to resolve. Only a note that is still what the model was shown counts.
      else if (best && fact.relation === "new" && related.some((r) => r?.id === best.item.id)) labelled++;
      else if (best) ask.push(plan);
      plans.push(plan);
    });

    if (ask.length && this.memory.thoughts.viaDreamer("extract")) {
      // The pairs of a call are fixed when it is asked, like the related notes above. A verdict is
      // applied when its existing note is still what the pair showed. A fact whose note moved in
      // the meantime, or that only now needs a verdict because its label lost its note, is asked
      // once more against memory as it is now. If that note moves as well, the fact is kept as new
      // with its similar links, and dreaming reads the neighbourhood later. So a conversation costs
      // at most three model calls, whatever other jobs do while it waits.
      let open = ask;
      for (const name of ["resolve", "resolve2"]) {
        if (!open.length) break;
        const asked = this.memory.thoughts.pinned(name);
        // Each ref carries the number of its fact after the checksum.
        const refs: PinRef[] = asked ? asked.refs : this.memory.thoughts.pinRefs(open.map((p) => p.target!.id)).map(([id, sum], i) => [id, `${sum}:${open[i]!.n}`]);
        const still = this.notesById([...this.memory.thoughts.unmoved(refs.map(([id, sum]) => [id, sum.split(":")[0]!]))]);
        const pairs = refs.map(([id, sum]) => ({ n: Number(sum.split(":")[1]), target: still.get(id) ?? null }));
        const prompt = asked ? asked.user : open.map((p, i) => `Pair ${i}\nEXISTING: ${p.target!.content}\nNEW: ${p.fact.statement}`).join("\n\n");
        let relations: Relation[];
        try {
          relations = await this.memory.thoughts.asked(name, refs, () => this.memory.models.generateJson(model, RESOLVER_PROMPT, prompt, (r) => validateRelations(r, pairs.length), 1500));
        } catch (err) {
          if (err instanceof Waiting) throw err;
          console.error("resolver failed, keeping facts as new", String(err));
          break;
        }
        const left: Plan[] = [];
        for (const p of open) {
          const i = pairs.findIndex((x) => x.n === p.n);
          const shown = i < 0 ? null : pairs[i]!.target;
          if (!shown) {
            left.push(p);
            continue;
          }
          p.target = shown;
          p.similarity = p.vec ? cosine(p.vec, shown.vec) : wordsShared(p.fact.statement, shown.content);
          p.relation = relations[i]!;
        }
        open = left;
      }
      // Asked twice and its note moved both times, or the resolver failed: new.
      for (const p of open) p.relation = "new";
    } else if (ask.length) {
      const pairs = ask.map((p, i) => `Pair ${i}\nEXISTING: ${p.target!.content}\nNEW: ${p.fact.statement}`).join("\n\n");
      try {
        const relations = await this.memory.models.generateJson(model, RESOLVER_PROMPT, pairs, (r) => validateRelations(r, ask.length), 1500);
        ask.forEach((p, i) => (p.relation = relations[i]!));
      } catch (err) {
        if (err instanceof Waiting) throw err;
        console.error("resolver failed, keeping facts as new", String(err));
      }
    }

    let written: ReturnType<FactExtraction["writePlans"]> | null = null;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM meta WHERE key = ?", keptKey);
      // Forgotten while the model was working: nothing taken from it may be written. Nor when the agent that saved it handed in its facts meanwhile.
      const at = this.sql.exec("SELECT scope FROM episodes WHERE id = ?", episodeId).toArray()[0];
      if (at === undefined || this.memory.writes.wasRead(episodeId)) return;
      // Moved out of its project meanwhile: the job runs again and files the facts where the conversation is now.
      if (at.scope !== ep.scope) throw new Error("the conversation moved to another scope while it was read");
      written = this.writePlans(plans, extraction.entities, {
        client: String(ep.client_id), agent: String(ep.agent), provider: String(ep.provider), model: this.memory.thoughts.author(model), episode: episodeId, tEvent, now,
      });
      // Asked again: an agent may have recorded its atoms while the model was working.
      const atoms = registry && prompt && !brought() ? this.atomsOfFacts(ep, written.noted, { registry, prompt, model: this.memory.thoughts.author(model), name: raw.client?.name, conversation: raw.conversation, words: whoTyped(raw.metadata) ? typedWords(messages) : [], now, ...(typeof raw.metadata?.project === "string" ? { project: raw.metadata.project } : {}) }) : 0;
      this.sql.exec(
        "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'extract', ?)",
        now, SYSTEM_EXTRACTION, JSON.stringify({ episodeId, model: this.memory.thoughts.author(model), ...written.counts, labelled, resolved: ask.length, related: related.length, entities: extraction.entities.length, ...(atoms ? { atoms } : {}) }),
      );
    });
    if (!written) return;
    const { created, born } = written as ReturnType<FactExtraction["writePlans"]>;
    // A fact that was stored as already replaced gives no key, as a note replaced later gives
    // none (rebuildFactKeys): the keys are the same whatever order the conversations were read in.
    const keyed = facts.map((_, n) => n).filter((n) => !born.has(n));
    this.storeFactKeys(episodeId, keyed.map((n) => facts[n]!.statement), keyed.map((n) => vectors[n]));
    if (created.length) this.memory.jobs.queueRecords();
    if (created.length) await this.memory.jobs.kick(100);
  }

  /**
   * Writes the notes of one conversation as their plans say, inside the caller's transaction: exact
   * repeats confirm the note that is there, updates replace it and contradictions dispute it, each as far as the
   * trust ladder allows. `noted` lists the facts with the note that says them, new or already there.
   * `born` are those stored as already replaced (the note they would update is the later one).
   */
  writePlans(
    plans: Plan[], entities: Extraction["entities"],
    by: { client: string; agent: string; provider: string; model: string | null; episode: string; tEvent: number; now: number },
  ) {
    const { tEvent, now } = by;
    const created: string[] = [];
    const born = new Set<number>();
    const counts = { same: 0, update: 0, contradicts: 0, new: 0 };
    const noted: { n: number; fact: PlacedFact; note: string; scope: string; known: boolean; valid: { from: number | null; to: number | null } }[] = [];
    const entityIds = this.memory.notes.upsertEntities(entities, tEvent);
    for (const id of entityIds.values()) this.memory.notes.mention(by.episode, id);
    // Other requests run during the model calls. A note that was replaced, reworded or forgotten
    // since this run read it is not what its verdict was about: nothing is written against it,
    // and the fact is kept as new.
    const there = this.memory.thoughts.unmoved(plans.filter((p) => p.target && p.relation !== "new").map((p) => [p.target!.id, noteSum(p.target!.scope, p.target!.validFrom, p.target!.content)]));
    for (const p of plans) {
      let relation = p.relation;
      const target = p.target && there.has(p.target.id) ? p.target : undefined;
      if (!target) relation = "new";
      // A fact that already ended before the episode ("used X until March") has an unknown start.
      const endedBefore = p.fact.validFrom === null && p.fact.validTo !== null && p.fact.validTo <= tEvent;
      const validFrom = endedBefore ? null : (p.fact.validFrom ?? tEvent);
      const validTo = p.fact.validTo !== null && (validFrom === null || p.fact.validTo > validFrom) ? p.fact.validTo : null;
      const tFact = p.fact.validFrom ?? tEvent;
      // An update follows the time things were said, not the order in which conversations are read
      // (a backlog, an import, two dreamer slots): when the fact is older than the note it would
      // replace, the note stays current and the fact is the one that is replaced.
      let earlier = false;
      if (target) ({ relation, earlier } = this.memory.notes.ladder(relation, p.fact.trust, tFact, target));
      counts[relation] = (counts[relation] ?? 0) + 1;
      if (relation === "same" && target) {
        this.sql.exec(
          `UPDATE items SET confirmations = confirmations + 1, updated_at = ?,
             trust = CASE WHEN ? > (CASE trust WHEN 'user_explicit' THEN 3 WHEN 'user_confirmed' THEN 2 WHEN 'agent_inference' THEN 1 ELSE 0 END) THEN ? ELSE trust END
           WHERE id = ?`,
          now, TRUST_RANK[p.fact.trust] ?? 1, p.fact.trust, target.id,
        );
        this.memory.notes.link(target.id, by.episode, "derived_from", 1, now);
        if (lastsToo(this.sql, target.id, p.fact.statement, p.fact.kind)) this.memory.audit({ id: by.client }, "note.lasts", { id: target.id });
        settleInterim(this.sql, target.id);
        for (const name of p.fact.entities) {
          const e = entityIds.get(entityKey(name));
          if (e) this.memory.notes.mention(target.id, e);
        }
        this.memory.notes.rescore(target.id, now);
        noted.push({ n: p.n, fact: p.fact, note: target.id, scope: target.scope, known: true, valid: { from: validFrom, to: validTo } });
        continue;
      }
      const id = newId();
      created.push(id);
      noted.push({ n: p.n, fact: p.fact, note: id, scope: p.fact.scope, known: false, valid: { from: validFrom, to: validTo } });
      this.sql.exec(
        `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                            origin, importance, updated_at, status, valid_from, valid_to)
         VALUES (?, 'note', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'extracted', ?, ?, ?, ?, ?)`,
        id, p.fact.scope, p.fact.statement, p.fact.kind, p.fact.trust, by.client, by.agent, by.provider, by.model,
        tFact, now,
        importance({ trust: p.fact.trust, kind: "note", confirmations: 1, accessCount: 0, lastTouched: tFact }, now),
        now, relation === "contradicts" ? "disputed" : "active",
        validFrom, validTo,
      );
      if (p.vec) this.sql.exec("INSERT INTO embeddings (item_id, model, vec) VALUES (?, ?, ?)", id, this.memory.models.embeddingModel, encodeVector(p.vec));
      this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
      this.memory.notes.link(id, by.episode, "derived_from", 1, now);
      if (p.fact.heldFor) this.memory.projectWalls.hold(id, p.fact.scope, p.fact.heldFor, "extraction", now);
      if (relation === "update" && target) {
        // The fact is the earlier one: it is stored with its history, replaced by the note that was already there.
        if (earlier) {
          this.memory.notes.supersede(id, target.id, now);
          born.add(p.n);
        } else this.memory.notes.supersede(target.id, id, now);
      }
      if (relation === "contradicts" && target) this.memory.notes.link(id, target.id, "contradicts", p.similarity, now);
      for (const name of p.fact.entities) {
        const e = entityIds.get(entityKey(name));
        if (e) this.memory.notes.mention(id, e);
      }
    }
    const near = this.memory.notes.neighbours();
    for (const id of created) this.memory.notes.linkSimilar(id, now, near);
    return { created, born, counts, noted };
  }

  /**
   * Writes the atoms of the facts one extraction found, each beside the note that says the same
   * (src/atom-extract.ts). Runs in the transaction of the notes, but a mistake here costs no note.
   * Returns how many were written.
   */
  private atomsOfFacts(
    ep: Row,
    noted: { fact: PlacedFact; note: string; scope: string; known: boolean; valid: { from: number | null; to: number | null } }[],
    how: { registry: LoadedRegistry; prompt: string; model: string; name?: string; conversation?: string | null; words: string[]; now: number; project?: string },
  ): number {
    const scope = String(ep.scope);
    const said: Said = { words: how.words, at: Number(ep.t_event), registry: how.registry.registry, ...(scope.startsWith("project:") ? { project: scope.slice(8) } : how.project ? { project: how.project } : {}) };
    const client: Client = { id: String(ep.client_id), userId: "", name: how.name ?? String(ep.agent), agent: String(ep.agent), provider: String(ep.provider), grants: { read: [], write: [] } };
    try {
      return this.ctx.storage.transactionSync(() => {
        const batch: AtomBatch = {
          client, atoms: [], registry: how.registry, producer: "extraction", prompt: how.prompt, machine: connectionName(client), model: how.model, read: String(ep.id), now: how.now,
          ...(ep.session_id === null ? {} : { session: String(ep.session_id) }), ...(how.conversation ? { conversation: how.conversation } : {}),
        };
        for (const f of noted) {
          const atom = atomOf(f.fact, said, f.valid);
          if (!atom) continue;
          if (f.known) {
            if (this.memory.atoms.repeat(f.note, atom, f.fact.trust, batch)) continue;
            // An older note without atoms gets this one, unless it is trusted more than what was said now.
            const trust = this.sql.exec("SELECT trust FROM items WHERE id = ?", f.note).toArray()[0]?.trust;
            if ((TRUST_RANK[f.fact.trust] ?? 1) < (TRUST_RANK[String(trust)] ?? 1)) continue;
          }
          batch.atoms.push({ atom, scope: f.scope, note: f.note, trust: f.fact.trust });
        }
        if (!batch.atoms.length) return 0;
        const written = this.memory.atoms.write(batch, () => null).filter((w) => w.outcome !== "same").length;
        this.memory.writes.queueAtomVectors();
        return written;
      });
    } catch (err) {
      console.error("atoms of a conversation not written, its notes are", String(err));
      return 0;
    }
  }

  /** Fact keys for up to 200 episodes that have derived notes but no keys yet. Returns how many got keys. */
  backfillFactKeys(): number {
    const episodes = this.sql
      .exec(
        `SELECT ep.id FROM episodes ep
         WHERE EXISTS (SELECT 1 FROM links l JOIN items n ON n.id = l.src AND n.status != 'superseded'
                       WHERE l.dst = ep.id AND l.kind = 'derived_from')
           AND NOT EXISTS (SELECT 1 FROM items c JOIN chunk_keys k ON k.rowid = c.rowid WHERE c.episode_id = ep.id)
         ORDER BY ep.t_event DESC LIMIT 200`,
      )
      .toArray();
    let keyed = 0;
    for (const ep of episodes) if (this.rebuildFactKeys(String(ep.id))) keyed++;
    return keyed;
  }

  /**
   * Fact keys of one episode from the notes currently derived from it. Replaced
   * notes give no keys, so their wording no longer finds the excerpt. False when
   * it has none.
   */
  rebuildFactKeys(episodeId: string, atomic = true): boolean {
    const notes = this.sql
      .exec(
        `SELECT n.content, e.vec FROM links l JOIN items n ON n.id = l.src AND +n.kind = 'note' AND n.status != 'superseded'
         LEFT JOIN embeddings e ON e.item_id = n.id AND e.model = ?
         WHERE l.dst = ? AND l.kind = 'derived_from' LIMIT 50`,
        this.memory.models.embeddingModel,
        episodeId,
      )
      .toArray();
    if (notes.length === 0) return false;
    const vectors = notes.map((n) => (n.vec ? Array.from(decodeVector(n.vec as ArrayBuffer)) : undefined));
    // assignFactKeys uses cosine only when every fact and excerpt has an embedding.
    this.storeFactKeys(episodeId, notes.map((n) => String(n.content)), vectors.every(Boolean) ? (vectors as number[][]) : [], atomic);
    return true;
  }

  /**
   * Rebuilds the fact keys of a note's source episodes after the note was
   * replaced or became current again. Writes without its own transaction, so
   * callers inside one stay atomic.
   */
  refreshFactKeys(noteId: string): void {
    const sources = this.sql
      .exec("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from'", noteId)
      .toArray()
      .map((r) => String(r.dst));
    for (const ep of sources) {
      this.sql.exec("DELETE FROM chunk_keys WHERE rowid IN (SELECT rowid FROM items WHERE episode_id = ? AND +kind = 'chunk')", ep);
      this.rebuildFactKeys(ep, false);
    }
  }

  /**
   * Fact keys: each extracted fact is filed under the excerpt of its episode it
   * most likely came from (closest stored embedding, or keyword overlap when the
   * excerpt has none yet), so recall can find excerpts through their facts. No
   * model call.
   */
  storeFactKeys(episodeId: string, statements: string[], vectors: (number[] | undefined)[], atomic = true): void {
    if (statements.length === 0) return;
    const chunks = this.sql
      .exec(
        `SELECT c.rowid AS rid, c.content, e.vec FROM items c LEFT JOIN embeddings e ON e.item_id = c.id AND e.model = ?
         WHERE c.episode_id = ? AND c.kind = 'chunk'`,
        this.memory.models.embeddingModel,
        episodeId,
      )
      .toArray()
      .map((r) => ({ rid: Number(r.rid), content: String(r.content), vec: r.vec ? decodeVector(r.vec as ArrayBuffer) : null }));
    if (chunks.length === 0) return;
    const keys = assignFactKeys(statements, vectors, chunks);
    const write = () => {
      for (const [rid, list] of keys) {
        this.sql.exec("DELETE FROM chunk_keys WHERE rowid = ?", rid);
        this.sql.exec("INSERT INTO chunk_keys (rowid, keys) VALUES (?, ?)", rid, list.join("\n"));
      }
    };
    if (atomic) this.ctx.storage.transactionSync(write);
    else write();
  }

  /**
   * Up to 12 current notes most related to an episode, from full-text search and
   * the stored embeddings (one embedding call for the episode, no vector index). With
   * INGESTION=dreamer the episode's vector is the middle of its excerpts', as far as they have some.
   */
  private async relatedToEpisode(episodeId: string, scope: string, messages: { role: string; content: string }[], body: string) {
    const scopes = [...new Set([scope, "profile"])];
    // An imported mail or document, or a passage from a website, is not shown to the model that reads the conversation: a fact that
    // repeats a line of it must not give all of it the person's trust, or replace it.
    const pool = this.candidates(scopes, [], false);
    if (pool.length === 0) return [];
    const said = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n") || body;
    const match = ftsQuery(said.slice(-4000));
    const ftsIds = match
      ? this.sql
          .exec(
            `SELECT items.id AS id FROM items_fts JOIN items ON items.rowid = items_fts.rowid
             WHERE items_fts MATCH ? AND items.kind = 'note' AND items.status IN ${RECALLABLE}
               AND items.scope IN (SELECT value FROM json_each(?))
             ORDER BY bm25(items_fts) LIMIT 24`,
            match,
            JSON.stringify(scopes),
          )
          .toArray()
          .map((r) => String(r.id))
      : [];
    let episodeVec: number[] | null = null;
    try {
      const text = said.length > 2000 ? `${said.slice(0, 1000)}\n${said.slice(-1000)}` : said;
      episodeVec = this.memory.models.ingestsByDreamer ? this.middleOf(episodeId) : ((await this.memory.models.embed([text]))[0] ?? null);
    } catch (err) {
      if (err instanceof Waiting && !(err instanceof AiLimit)) throw err;
      console.error("episode embedding failed, related notes from full text only", String(err));
    }
    return relatedNotes(episodeVec, pool, ftsIds);
  }

  /** The mean of the vectors an episode's excerpts have, or null while they have none. */
  private middleOf(episodeId: string): number[] | null {
    const vecs = this.sql
      .exec("SELECT e.vec FROM items c JOIN embeddings e ON e.item_id = c.id AND e.model = ? WHERE c.episode_id = ? AND c.kind = 'chunk'", this.memory.models.embeddingModel, episodeId)
      .toArray()
      .map((r) => decodeVector(r.vec as ArrayBuffer));
    return vecs.length ? Array.from(vecs[0]!, (_, i) => vecs.reduce((a, v) => a + v[i]!, 0) / vecs.length) : null;
  }
}
