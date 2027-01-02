// SPDX-License-Identifier: MIT
//
// Everything agents and the person write: conversations, notes, the facts an agent hands in, and atoms.

import { dailyNeurons, nextMidnight } from "../ai-limit";
import { activeFields, fold, loadRegistry, validateAtom, type LoadedRegistry, type NormalAtom } from "../atoms";
import { atomOfNote } from "../atom-extract";
import { atomsEnabled, connectionName, isAtomId, MAX_ATOMS } from "../atom-store";
import type { HandedFact, Sorting } from "../handed";
import { heldTarget, type Tracked } from "../walls";
import { agentScope, can, type Client } from "../scopes";
import { chunk, FOREIGN, ftsQuery, quoted, roundChunks, transcript } from "../text";
import { newId } from "../ids";
import { fadingEnabled, interimDays, keepInterim } from "../interim";
import { visible } from "../visible";
import { ingestionByDreamer } from "../thoughts";
import { TRUST_RANK, capTrust, entityKey, importance, type Relation } from "../intel";
import type { AtomError, CloseNotes, EpisodeInput, HandedIn, MemoryItem, NoteInput, NoteKind, RecordAtomsInput, RecordAtomsResult } from "./types";
import {
  ForbiddenError,
  MAX_JOB_ATTEMPTS,
  MAX_REASONS,
  type NoteFace,
  type Plan,
  RECALLABLE,
  WORDS_ENOUGH,
  noteFace,
  saidBy,
  sameText,
  wordsShared,
} from "./shared";
import { Part } from "./part";

/** From this share on a note is close enough to a new one to ask how the two relate. */
const WORDS_CLOSE = 0.5;
/** Older notes shown to an agent for one note it wrote, and for everything it handed in at once. */
const CLOSE_PER_NOTE = 2;
const CLOSE_AT_ONCE = 10;

/** Atoms per embedding round (each has up to two texts), and rounds per run. */
const ATOM_EMBED_BATCH = 25;
const ATOM_EMBED_BATCHES = 20;
/** INGESTION=dreamer with an endpoint: how long an agent has to hand in the facts it was asked for before the endpoint reads the conversation. */
const AGENT_FIRST_MS = 15 * 60_000;

export class Writes extends Part {
  async addEpisode(client: Client, input: EpisodeInput): Promise<{ id: string; chunks: number; scope?: string; wanted?: string; waitsUntil?: string; unread?: true; skipped?: "off" | "short"; dreamer?: true; handed?: HandedIn }> {
    const userId = this.memory.userId(client);
    const text = input.messages?.length ? transcript(input.messages) : (input.text ?? "").trim();
    if (!text) throw new Error("episode is empty");
    const id = newId();
    const now = Date.now();
    // Walls rule 3: a conversation that was given walled memory is saved inside that wall,
    // so its transcript and what is extracted from it stay there.
    const wanted = input.scope;
    const inside = input.track ? this.memory.projectWalls.writeInside(client, input.track, wanted, now) : null;
    if (inside) input = { ...input, scope: inside };
    const tEvent = input.tEvent ?? now;
    const r2Key = `users/${userId}/${input.scope}/episodes/${new Date(tEvent).toISOString().slice(0, 7)}/${id}.json`;
    await this.env.EPISODES.put(
      r2Key,
      JSON.stringify({
        id,
        scope: input.scope,
        sessionId: input.sessionId ?? null,
        // The connection's name and the handle: what atoms extracted later need and no table keeps.
        client: { id: client.id, agent: client.agent, provider: client.provider, name: connectionName(client) },
        conversation: input.track?.conversation ?? null,
        model: input.model ?? null,
        tEvent: new Date(tEvent).toISOString(),
        messages: input.messages ?? null,
        text: input.messages?.length ? null : text,
        metadata: input.metadata ?? null,
      }),
      { httpMetadata: { contentType: "application/json" } },
    );
    const chunking = input.chunking ?? (this.env.CHUNKING === "rounds" ? "rounds" : "fixed");
    const parts = chunking === "rounds" && input.messages?.length ? roundChunks(input.messages) : chunk(text);
    let waitsUntil: number | null = null;
    // What the answer says about the reading: nobody does it and why, or it is a dreamer's.
    let skipped: "off" | "short" | undefined;
    let dreamt = false;
    let handed: HandedIn | undefined;
    const registry = input.facts?.length && this.atomsOn ? await loadRegistry(this.env) : null;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO episodes (id, scope, session_id, client_id, agent, provider, model, t_event, created_at, r2_key, chars, preview)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, input.scope, input.sessionId ?? null, client.id, client.agent, client.provider, input.model ?? null,
        tEvent, now, r2Key, text.length, text.slice(0, 280),
      );
      for (const part of parts) {
        const itemId = newId();
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at)
           VALUES (?, 'chunk', ?, ?, ?, NULL, 'agent_inference', ?, ?, ?, ?, ?, ?)`,
          itemId, id, input.scope, part, client.id, client.agent, client.provider, input.model ?? null, tEvent, now,
        );
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", itemId, now);
      }
      this.memory.audit(client, "episode.add", { id, scope: input.scope, chunks: parts.length });
      if (input.facts) {
        handed = this.writeHanded(client, { id, scope: input.scope, tEvent, model: input.model ?? null, typed: !input.messages?.length || input.messages.some((m) => m.role === "user") }, input.facts, registry, input.track, now);
        return;
      }
      // A dreamer's compute is the person's own: the daily cap on the instance's model is not touched.
      // The job remembers that, so the cap still counts if the instance's own model ends up doing it.
      // Over the cap the job is kept too: it waits for the next day, or for a dreamer (see runJob).
      const dreamers = this.memory.thoughts.dreamersTake("extract");
      if (!this.memory.models.extractionEnabled || (!dreamers && Number(this.env.EXTRACTION_DAILY_LIMIT ?? 200) <= 0)) skipped = "off";
      else if (text.length < 40) skipped = "short";
      if (skipped) return;
      dreamt = dreamers;
      const paid = !dreamt && this.memory.models.takeExtractionBudget();
      // INGESTION=dreamer: the agent is asked for the facts in the answer to this call, and comes before the endpoint.
      this.memory.jobs.enqueue("extract", id, ingestionByDreamer(this.env) && !dreamt ? AGENT_FIRST_MS : 2_000, paid ? undefined : { unpaid: true });
      if (dreamt) return;
      const full = dailyNeurons(this.env) === null || this.memory.models.endpoint ? 0 : Number(this.memory.meta("ai_chat_wait") ?? 0);
      if (!paid) waitsUntil = nextMidnight(now);
      else if (full > now) waitsUntil = full;
    });
    await this.memory.jobs.kick();
    return {
      id, chunks: parts.length, ...(inside ? { scope: inside, wanted } : {}), ...(waitsUntil === null ? {} : { waitsUntil: new Date(waitsUntil).toISOString() }),
      ...(handed ? { handed } : skipped || ingestionByDreamer(this.env) ? { unread: true as const } : {}),
      ...(skipped ? { skipped } : {}), ...(dreamt ? { dreamer: true as const } : {}),
    };
  }

  /**
   * Takes what an agent read in a conversation it saved before. Null when it saved no such conversation,
   * "read" when somebody read it already: nothing is read twice. A dreamer that is at it right now is not waited for.
   */
  async readFacts(client: Client, id: string, facts: HandedFact[], track?: Tracked): Promise<{ scope: string; handed: HandedIn } | "read" | null> {
    this.memory.userId(client);
    const registry = facts.length && this.atomsOn ? await loadRegistry(this.env) : null;
    const key = this.sql.exec("SELECT r2_key FROM episodes WHERE id = ? AND client_id = ?", id, client.id).toArray()[0]?.r2_key;
    if (key === undefined) return null;
    // Who spoke in it caps the trust, as when the facts come with the conversation.
    const raw = (await (await this.env.EPISODES.get(String(key)))?.json()) as { messages?: { role: string }[] | null } | undefined;
    const typed = raw !== undefined && (!raw.messages?.length || raw.messages.some((m) => m.role === "user"));
    let out: { scope: string; handed: HandedIn } | "read" | null = null;
    this.ctx.storage.transactionSync(() => {
      const ep = this.sql.exec("SELECT scope, t_event, model FROM episodes WHERE id = ? AND client_id = ?", id, client.id).toArray()[0];
      if (!ep || !can(client, "write", String(ep.scope))) return;
      if (this.wasRead(id)) {
        out = "read";
        return;
      }
      this.sql.exec("DELETE FROM thoughts WHERE job_seq IN (SELECT seq FROM jobs WHERE kind = 'extract' AND ref = ?)", id);
      this.sql.exec("DELETE FROM jobs WHERE kind = 'extract' AND ref = ?", id);
      this.sql.exec("DELETE FROM meta WHERE key = ?", `extraction:${id}`);
      const scope = String(ep.scope);
      out = { scope, handed: this.writeHanded(client, { id, scope, tEvent: Number(ep.t_event), model: ep.model === null ? null : String(ep.model), typed }, facts, registry, track, Date.now()) };
    });
    await this.memory.jobs.kick();
    return out;
  }

  /** Whether the facts of a conversation were taken already, by a model or by the agent that saved it. */
  wasRead(episode: string): boolean {
    return this.sql
      .exec("SELECT 1 FROM audit WHERE action IN ('extract', 'extract.none') AND json_extract(detail, '$.episodeId') = ? LIMIT 1", episode)
      .toArray().length > 0;
  }

  /**
   * Stores the facts an agent took from its conversation, by the rules that hold for a model's: walls, the
   * trust ladder, history. The vectors come later, so nothing here compares by meaning: the agent says how a
   * fact relates to an older note, and only equal wording is recognised without it. Inside the caller's transaction.
   */
  private writeHanded(
    client: Client, ep: { id: string; scope: string; tEvent: number; model: string | null; /** False when the messages hold none of the person's. */ typed: boolean },
    facts: HandedFact[], registry: LoadedRegistry | null, track: Tracked | undefined, now: number,
  ): HandedIn {
    const walls = this.memory.projectWalls.walls();
    const plans: Plan[] = [];
    const unknown: string[] = [];
    const usual = ep.scope.startsWith("project:") || !can(client, "write", "profile") ? ep.scope : "profile";
    facts.forEach((f, n) => {
      const target = f.scope ?? usual;
      // Walls rule 3, as for remember: what the conversation was given from behind a wall by now, also after it
      // was saved, keeps its facts inside that wall. So does the wall it was saved in.
      const inside = track ? this.memory.projectWalls.writeInside(client, track, target, now) : null;
      const heldFor = inside ? target : heldTarget(ep.scope, target, walls);
      const scope = inside ?? (heldFor ? ep.scope : target);
      if (plans.some((p) => p.fact.scope === scope && sameText(p.fact.statement, f.content))) return;
      const named = f.older === null ? null : this.relatable(client, f.older, scope);
      if (f.older !== null && !named) unknown.push(f.older);
      const plan: Plan = {
        n, vec: null, relation: "new", similarity: 0,
        fact: {
          statement: f.content, kind: f.kind, scope, heldFor, trust: capTrust(f.trust, ep.typed), validFrom: f.validFrom, validTo: f.validTo,
          entities: f.entities.map((e) => e.name), relation: f.relation, related: null,
        },
      };
      const equal = this.closeByWords(f.content, scope, 1, (c) => sameText(c.content, f.content))[0];
      if (equal) Object.assign(plan, { relation: "same", target: equal, similarity: 1 });
      else if (named) {
        const similarity = wordsShared(f.content, named.content);
        // "same" drops the new wording, so the two must have words in common.
        if (f.relation !== "same" || similarity >= WORDS_ENOUGH) Object.assign(plan, { relation: f.relation, target: named, similarity });
        else unknown.push(f.older!);
      }
      plans.push(plan);
    });
    const seen = new Map(facts.flatMap((f) => f.entities).map((e) => [entityKey(e.name), e]));
    const { noted, counts, born } = this.memory.extraction.writePlans(plans, [...seen.values()], {
      client: client.id, agent: client.agent, provider: client.provider, model: ep.model, episode: ep.id, tEvent: ep.tEvent, now,
    });
    const ignored = new Set<string>();
    const written: { id: string; content: string; scope: string }[] = [];
    for (const { n, note, known } of noted) {
      const f = facts[n]!;
      const { statement, scope, trust } = plans.find((p) => p.n === n)!.fact;
      if (known) continue;
      if (f.record) this.memory.records.putRecord(note, null, f.record, ep.model ?? client.agent, now);
      if (plans.find((p) => p.n === n)!.relation === "new") written.push({ id: note, content: statement, scope });
      if (!registry) continue;
      const from = f.validFrom === null ? {} : { valid_from: new Date(f.validFrom).toISOString() };
      const to = f.validTo === null ? {} : { valid_to: new Date(f.validTo).toISOString() };
      const given = f.atom?.time;
      const atom = { ...f.atom, ...(f.validFrom !== null || f.validTo !== null ? { time: { ...from, ...to, ...(typeof given === "object" ? given : {}) } } : {}) };
      for (const i of this.noteAtom(client, note, { scope, content: statement, kind: f.kind, trust, tEvent: f.validFrom ?? ep.tEvent, track, model: ep.model ?? undefined, atom }, registry, now)) ignored.add(i);
    }
    this.memory.records.labelCache = null;
    const keyed = plans.filter((p) => !born.has(p.n));
    this.memory.extraction.storeFactKeys(ep.id, keyed.map((p) => p.fact.statement), [], false);
    this.memory.jobs.queueRecords(1_000);
    this.memory.audit(client, facts.length ? "extract" : "extract.none", { episodeId: ep.id, ...(facts.length ? { by: "agent", ...(ep.model ? { model: ep.model } : {}), ...counts, entities: seen.size } : {}) });
    const close = this.closeNotes(client, written, track, now);
    const held = noted.filter(({ n, known }) => !known && plans.find((p) => p.n === n)!.fact.heldFor).length;
    return { counts, ...(held ? { held } : {}), ...(unknown.length ? { unknown } : {}), ...(ignored.size ? { ignored: [...ignored] } : {}), ...(close.length ? { close } : {}) };
  }

  /**
   * The older note an agent names for a note of its own: current, in the same scope, and open to the
   * client for reading and writing. One that was merged stands for the note it lives on in; one that was
   * replaced does not count, as the agent has not seen what holds now. Text of others that nobody confirmed never does.
   */
  private relatable(client: Client, given: string, scope: string): NoteFace | null {
    if (!can(client, "read", scope) || !can(client, "write", scope)) return null;
    const id = this.memory.notes.mergedInto(isAtomId(given) ? (this.memory.atoms.noteOf(given) ?? given) : given);
    const r = this.sql
      .exec(`SELECT i.id, i.scope, i.content, i.trust, i.status, i.origin, i.valid_from FROM items i WHERE i.id = ? AND i.kind = 'note' AND i.scope = ? AND i.status IN ${RECALLABLE} AND NOT ${FOREIGN} AND i.origin != 'reflection'`, id, scope)
      .toArray()[0];
    return r ? noteFace(r) : null;
  }

  /** Current notes of a scope that share words with a text, closest first. `fits` picks among them; without it they share at least WORDS_CLOSE. */
  closeByWords(text: string, scope: string, limit: number, fits?: (c: NoteFace & { similarity: number }) => boolean): (NoteFace & { similarity: number })[] {
    const match = ftsQuery(text);
    if (!match) return [];
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.content, i.trust, i.status, i.origin, i.valid_from FROM items_fts JOIN items i ON i.rowid = items_fts.rowid
         WHERE items_fts MATCH ? AND i.kind = 'note' AND i.status IN ${RECALLABLE} AND i.scope = ? AND NOT ${FOREIGN} AND i.origin != 'reflection' ORDER BY bm25(items_fts) LIMIT 24`,
        match, scope,
      )
      .toArray()
      .map((r) => ({ ...noteFace(r), similarity: wordsShared(text, String(r.content)) }))
      .filter((c) => (fits ? fits(c) : c.similarity >= WORDS_CLOSE))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);
  }

  /** Older notes that share the words of notes an agent just wrote, for it to say how they relate. Counts as given to its conversation. */
  private closeNotes(client: Client, written: { id: string; content: string; scope: string }[], track: Tracked | undefined, now: number): CloseNotes[] {
    const own = new Set(written.map((w) => w.id));
    const out: CloseNotes[] = [];
    let room = CLOSE_AT_ONCE;
    const scopes = new Set<string>();
    for (const w of written) {
      if (room <= 0) break;
      if (!can(client, "read", w.scope)) continue;
      const older = this.closeByWords(w.content, w.scope, Math.min(CLOSE_PER_NOTE, room), (c) => !own.has(c.id) && c.similarity >= WORDS_CLOSE);
      if (!older.length) continue;
      room -= older.length;
      scopes.add(w.scope);
      out.push({ id: w.id, content: w.content, older: older.map(({ id, content, trust }) => ({ id, content: quoted(content, trust) })) });
    }
    if (scopes.size) this.memory.projectWalls.recordReads(client, track ?? {}, [...scopes], now);
    return out;
  }

  async addNote(client: Client, input: NoteInput): Promise<{ id: string; scope?: string; heldFor?: string; given?: { id: string; content: string }[]; ignored?: string[]; relation?: Relation; unknown?: string; close?: CloseNotes[]; /** An interim note: days it is handed out for. */ fades?: number }> {
    this.memory.userId(client);
    const content = visible(input.content).trim();
    if (!content) throw new Error("note is empty");
    if (input.reasons?.length && input.kind !== "decision") throw new Error("kind must be decision for a note with reasons");
    const reasons = this.memory.reasons.reasonIds(client, input.reasons ?? []);
    const id = newId();
    const now = Date.now();
    // Walls rule 3: a conversation that was given walled memory writes into that wall.
    const target = input.scope;
    const inside = input.track ? this.memory.projectWalls.writeInside(client, input.track, target, now) : null;
    if (inside) input = { ...input, scope: inside };
    const where = inside ? { scope: inside, heldFor: target } : {};
    // How a note it already wrote relates to an older one comes in a second call too, with the same words.
    const twice = input.sorting?.older && !reasons.length
      ? this.sql.exec(`SELECT id FROM items WHERE kind = 'note' AND status IN ${RECALLABLE} AND client_id = ? AND scope = ? AND content = ? ORDER BY created_at DESC LIMIT 1`, client.id, input.scope, content).toArray()[0]
      : undefined;
    if (twice) {
      const id = String(twice.id);
      const registry = this.atomsOn ? await loadRegistry(this.env) : null;
      const sorted = this.ctx.storage.transactionSync(() => {
        this.memory.notes.raiseTrust(client, id, { ...input, content }, registry, now);
        return this.sortNote(client, id, input.sorting!, input.model, now);
      });
      await this.memory.jobs.kick();
      return { id, ...where, ...sorted };
    }
    // An agent names the reasons in a second call, with the same words: they go to the decision it already wrote.
    const written = input.track && reasons.length
      ? this.sql.exec("SELECT id FROM items WHERE kind = 'note' AND note_kind = 'decision' AND status IN ('active', 'disputed') AND client_id = ? AND scope = ? AND content = ? ORDER BY created_at DESC LIMIT 1", client.id, input.scope, content).toArray()[0]
      : undefined;
    if (written) {
      const decision = String(written.id);
      const had = new Set(this.memory.reasons.reasonsOf(decision).map((r) => r.id));
      const added = reasons.filter((r) => r !== decision && !had.has(r));
      if (added.length && had.size + added.length > MAX_REASONS) throw new Error(`reasons must be at most ${MAX_REASONS} notes`);
      this.ctx.storage.transactionSync(() => {
        for (const r of added) this.memory.notes.link(r, decision, "supports", 1, now);
        this.memory.reasons.askAboutReasons(decision, now);
        this.memory.audit(client, "reasons.add", { id: decision, reasons: added });
      });
      return { id: decision, ...where };
    }
    const given = input.track && input.kind === "decision" && !reasons.length ? this.memory.reasons.givenNotes(client, input.track, input.scope, content, now) : [];
    const registry = this.atomsOn ? await loadRegistry(this.env) : null;
    let ignored: string[] = [];
    let sorted: ReturnType<Writes["sortNote"]> = {};
    let close: CloseNotes[] = [];
    this.ctx.storage.transactionSync(() => {
      this.insertNote(client, id, { ...input, content }, now);
      if (registry) ignored = this.noteAtom(client, id, { ...input, content }, registry, now);
      if (inside) this.memory.projectWalls.hold(id, inside, target, "remember", now);
      for (const r of reasons) this.memory.notes.link(r, id, "supports", 1, now);
      if (reasons.length) this.memory.reasons.askAboutReasons(id, now);
      this.memory.audit(client, "note.add", { id, scope: input.scope, ...(reasons.length ? { reasons } : {}) });
      if (input.sorting) sorted = this.sortNote(client, id, input.sorting, input.model, now);
      if (ingestionByDreamer(this.env) && input.track && !input.sorting?.older) close = this.closeNotes(client, [{ id, content, scope: input.scope }], input.track, now);
    });
    await this.memory.jobs.kick();
    const fades = input.track && input.validTo === undefined && fadingEnabled(this.memory.flagEnv()) ? interimDays(this.sql, this.memory.notes.currentVersion(id)) : null;
    return { id, ...where, ...(fades === null ? {} : { fades }), ...(given.length ? { given } : {}), ...(ignored.length ? { ignored } : {}), ...sorted, ...(close.length ? { close } : {}) };
  }

  /** Files a note as the agent that wrote it says, and does to the older note it names what the trust ladder allows. Inside the caller's transaction. */
  private sortNote(client: Client, id: string, s: Sorting, model: string | undefined, now: number): { relation?: Relation; unknown?: string } {
    const note = this.sql.exec("SELECT scope, content, trust, t_event FROM items WHERE id = ?", id).toArray()[0]!;
    for (const e of this.memory.notes.upsertEntities(s.entities, Number(note.t_event)).values()) this.memory.notes.mention(id, e);
    if (s.record) {
      this.memory.records.putRecord(id, null, s.record, model ?? client.agent, now);
      this.memory.records.labelCache = null;
      this.memory.jobs.queueRecords(1_000);
    }
    if (!s.older || !s.relation) return {};
    const target = this.relatable(client, s.older, String(note.scope));
    const similarity = target ? wordsShared(String(note.content), target.content) : 0;
    if (!target || target.id === id || (s.relation === "same" && similarity < WORDS_ENOUGH)) return { unknown: s.older };
    const { relation, earlier } = this.memory.notes.ladder(s.relation, String(note.trust), Number(note.t_event), target);
    if (relation === "same") this.memory.notes.merge(target.id, id, now);
    else if (relation === "update") earlier ? this.memory.notes.supersede(id, target.id, now) : this.memory.notes.supersede(target.id, id, now);
    else {
      this.sql.exec("UPDATE items SET status = 'disputed', updated_at = ? WHERE id = ?", now, id);
      this.memory.notes.link(id, target.id, "contradicts", similarity, now);
    }
    this.memory.audit(client, "note.relate", { id, note: target.id, relation });
    return { relation };
  }

  /**
   * The atom beside a note that is written directly, with the fields that came along. No model is asked.
   * Runs in the transaction of the note, but a mistake here does not cost it. Returns the fields left out.
   */
  noteAtom(client: Client, note: string, input: NoteInput, registry: LoadedRegistry, now: number): string[] {
    // Written by somebody else than the holder of this memory: "the user" of an atom is always the holder.
    if (input.author && input.author.id !== client.userId) return [];
    // A passage from a website is text, not a claim, like an imported document. Once confirmed it gets its atom (atom-backfill.ts).
    if (input.website) return [];
    const trust = input.trust ?? "agent_inference";
    const made = atomOfNote(
      { content: input.content, kind: input.kind ?? "note", theirs: trust === "user_explicit", at: input.tEvent ?? now, ...(input.scope.startsWith("project:") ? { project: input.scope.slice(8) } : {}) },
      input.atom ?? {}, registry.registry,
    );
    if (!made) return [];
    if (input.validTo !== undefined) made.atom.core.valid_to = input.validTo;
    made.atom.core.said_by = saidBy({ origin: client.agent === "web" ? "user" : "agent", client_id: client.id });
    try {
      this.ctx.storage.transactionSync(() => {
        this.memory.atoms.write({ client, atoms: [{ atom: made.atom, scope: input.scope, note, trust }], registry, producer: "agent", machine: connectionName(client), session: input.track?.conversation, conversation: input.track?.conversation, model: input.model, now }, () => null);
        this.queueAtomVectors();
      });
    } catch (err) {
      console.error("atom of a note not written, the note is", String(err));
    }
    return made.ignored;
  }

  /** The row of a new note and its place in the outbox, inside the caller's transaction. */
  insertNote(client: Client, id: string, input: NoteInput, now: number): void {
    const author = input.author && input.author.id !== client.userId ? input.author : null;
    const at = input.tEvent ?? now;
    // It holds from when it was said, like an extracted fact. Only the start of what had ended by then is unknown.
    const from = input.validTo !== undefined && input.validTo <= at ? null : at;
    this.sql.exec(
      `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                          origin, importance, updated_at, author, valid_from, valid_to)
       VALUES (?, 'note', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.scope, input.content, input.kind ?? "note", input.trust ?? "agent_inference",
      client.id, client.agent, client.provider, input.model ?? null, at, now,
      input.website ? "website" : client.agent === "web" ? "user" : "agent",
      importance({ trust: input.trust ?? "agent_inference", kind: "note", confirmations: 1, accessCount: 0, lastTouched: at }, now),
      now, author?.id ?? null, from, input.validTo ?? null,
    );
    if (author) this.sql.exec("INSERT INTO people (id, name) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name", author.id, author.name);
    this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
  }

  /**
   * Writes atoms (docs/atoms.md): checks every one against the field registry, then stores them
   * all in one transaction, or none and answers what is wrong. Vectors follow in the background.
   */
  async recordAtoms(client: Client, input: RecordAtomsInput): Promise<RecordAtomsResult> {
    this.memory.userId(client);
    if (!this.atomsOn) throw new Error("atoms are off");
    const registry = await loadRegistry(this.env);
    const now = Date.now();
    const walls = this.memory.projectWalls.walls();
    const projectScope = input.project ? `project:${input.project}` : null;
    const walled = new Set<string>();
    // Walls rule 3: what a conversation inside a wall, or work in a walled project, says stays there.
    // An atom can name its project itself, as a name rather than a slug.
    const keepInside = (target: string, named?: string): string => {
      const own = named === undefined ? [] : [named.toLowerCase(), fold(named).replaceAll(" ", "-")].map((n) => `project:${n}`);
      const inside =
        (input.track ? this.memory.projectWalls.writeInside(client, input.track, target, now) : null) ??
        [projectScope, ...own].find((p) => p !== null && heldTarget(p, target, walls) !== null) ?? null;
      if (inside === null) return target;
      walled.add(target);
      return inside;
    };

    const errors: AtomError[] = [];
    const atoms: { atom: NormalAtom; scope: string; /** Where it was meant to go, when a wall keeps it. */ wanted?: string }[] = [];
    const refs = new Set<string>();
    if (!input.atoms.length || input.atoms.length > MAX_ATOMS) return { ok: false, errors: [{ atom: -1, field: "atoms", message: `must be a list of 1 to ${MAX_ATOMS}` }] };
    const inUse = new Set(activeFields(registry.registry).map((f) => f.key));
    const shared = Object.fromEntries(Object.entries({ project: input.project, ...input.context }).filter(([k, v]) => v !== undefined && v !== null && inUse.has(k)));
    const choices: Record<string, string | null> = { profile: "profile", private: agentScope(client.agent), project: projectScope };
    input.atoms.forEach((raw, i) => {
      const own = raw as { context?: unknown; scope?: unknown; ref?: unknown } | null;
      const context = own?.context ?? {};
      const plain = typeof context === "object" && !Array.isArray(context);
      const said = plain ? Object.fromEntries(Object.entries(context as object).filter(([, v]) => v !== null && v !== undefined)) : {};
      const check = validateAtom(own && typeof own === "object" && !Array.isArray(own) && plain ? { ...own, context: { ...shared, ...said } } : raw, registry.registry);
      const at = { atom: i, ...(typeof own?.ref === "string" ? { ref: own.ref.slice(0, 40) } : {}) };
      const fail = (field: string, message: string) => void errors.push({ ...at, field, message });
      let scope = input.scope;
      if (own?.scope !== undefined && own.scope !== null) {
        const choice = typeof own.scope === "string" && Object.hasOwn(choices, own.scope) ? choices[own.scope]! : undefined;
        if (choice === undefined) fail("scope", "must be profile, project or private");
        else if (choice === null) fail("scope", "project needs the project the call is about");
        else scope = choice;
      }
      if (!can(client, "write", scope)) fail("scope", `this connection may not write to ${scope}`);
      if (!check.ok) return void check.errors.forEach((e) => fail(e.field, e.message));
      if (check.atom.ref !== undefined && refs.has(check.atom.ref)) fail("ref", "is used twice");
      if (check.atom.ref !== undefined) refs.add(check.atom.ref);
      atoms.push({ atom: check.atom, scope });
    });
    for (const { atom } of errors.length ? [] : atoms) {
      const missing = atom.links.find((l) => !refs.has(l.to) && this.linkTarget(client, l.to) === null);
      if (missing) errors.push({ atom: atoms.findIndex((a) => a.atom === atom), ...(atom.ref !== undefined ? { ref: atom.ref } : {}), field: "links", message: `nothing found under ${missing.to}` });
    }
    if (errors.length) return { ok: false, errors: errors.slice(0, MAX_ATOMS) };
    for (const a of atoms) {
      const project = a.atom.values.find((v) => v.field === "project");
      const inside = keepInside(a.scope, project?.kind === "name" ? project.text : undefined);
      if (inside !== a.scope) a.wanted = a.scope;
      a.scope = inside;
    }
    const blocked = atoms.findIndex((a) => !can(client, "write", a.scope));
    if (blocked >= 0) return { ok: false, errors: [{ atom: blocked, field: "scope", message: `it has to stay behind a wall, and this connection may not write to ${atoms[blocked]!.scope}` }] };

    let episode: string | undefined;
    if (input.transcript?.messages?.length || input.transcript?.text?.trim()) {
      const scope = keepInside(projectScope ?? agentScope(client.agent));
      if (!can(client, "write", scope)) return { ok: false, errors: [{ atom: -1, field: "transcript", message: `this connection may not write to ${scope}` }] };
      episode = (await this.addEpisode(client, { scope, sessionId: input.sessionId, model: input.model, ...input.transcript })).id;
    }
    const written = this.ctx.storage.transactionSync(() => {
      const out = this.memory.atoms.write(
        { client, atoms, registry, producer: "agent", machine: connectionName(client), session: input.sessionId, conversation: input.track?.conversation, model: input.model, episode, now },
        (to) => this.linkTarget(client, to),
      );
      // Kept behind a wall: the person can release it to where it was meant to go, as with a note.
      out.forEach((w, i) => {
        const wanted = atoms[i]!.wanted;
        if (wanted !== undefined && w.outcome !== "same" && w.outcome !== "past") this.memory.projectWalls.hold(w.id, w.scope, wanted, "record", now);
      });
      const count = (o: string) => out.filter((w) => w.outcome === o).length;
      this.memory.audit(client, "atoms.add", { ids: out.filter((w) => w.outcome !== "same").map((w) => w.id), same: count("same"), replaced: count("update"), disputed: count("contradiction") });
      this.queueAtomVectors();
      return out;
    });
    await this.memory.jobs.kick();
    for (const w of written) if (w.others && !can(client, "read", w.scope)) delete w.others;
    return { ok: true, atoms: written, ...(episode ? { episode } : {}), ...(walled.size ? { walled: [...walled] } : {}) };
  }

  /** Whether this id belongs to a scope the client may neither read nor write: to it, the id is not there. */
  hidden(client: Client, id: string): boolean {
    const row = this.sql
      .exec("SELECT scope FROM items WHERE id = ?1 UNION ALL SELECT scope FROM episodes WHERE id = ?1 UNION ALL SELECT scope FROM loops WHERE id = ?1 UNION ALL SELECT scope FROM atoms WHERE id = ?1", id)
      .toArray()[0];
    return row !== undefined && !can(client, "read", String(row.scope)) && !can(client, "write", String(row.scope));
  }

  /** The atom, note or conversation a link names, if this client may read it. */
  private linkTarget(client: Client, id: string): string | null {
    const scope = isAtomId(id)
      ? this.memory.atoms.scopeOf(id)
      : (this.memory.notes.scopeOf(id) ?? (this.sql.exec("SELECT scope FROM episodes WHERE id = ?", id).toArray()[0]?.scope as string | undefined) ?? null);
    return scope !== null && can(client, "read", scope) ? id : null;
  }

  /** Makes the vectors of new atoms, once: a pending job covers every atom that has none. */
  queueAtomVectors(delayMs = 1_000): void {
    if (this.memory.models.modelsOff) return;
    const pending = this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'embed' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray()[0];
    if (!pending) this.memory.jobs.enqueue("embed", "atoms", delayMs);
  }

  /** One claim vector and one frame vector per atom. A failed call is repeated by its job. */
  async embedAtoms(): Promise<void> {
    if (this.memory.models.modelsOff) return;
    const model = this.memory.models.embeddingModel;
    this.sameAtomModel();
    for (let batch = 0; batch < ATOM_EMBED_BATCHES; batch++) {
      const todo = this.memory.atoms.unembedded(ATOM_EMBED_BATCH);
      if (!todo.length) return;
      const texts = todo.flatMap((a) => (a.frame === null ? [a.claim] : [a.claim, a.frame]));
      const vectors = await this.memory.models.embed(texts);
      let n = 0;
      this.ctx.storage.transactionSync(() => {
        for (const a of todo) this.memory.atoms.saveVectors(a.id, model, vectors[n++]!, a.frame === null ? null : vectors[n++]!);
      });
    }
    // More than one run's worth: this job is deleted when it returns, so another one goes on.
    if (this.memory.atoms.unembedded(1).length) this.memory.jobs.enqueue("embed", "atoms", 1_000);
  }

  /** Vectors of two models cannot be compared: after a change of the model all atoms get theirs again. */
  sameAtomModel(): void {
    const model = this.memory.models.embeddingModel;
    if (this.memory.meta("atom_vector_model") === model) return;
    this.ctx.storage.transactionSync(() => {
      this.memory.atoms.dropVectors();
      this.memory.setMeta("atom_vector_model", model);
    });
  }

  /** The person confirms a memory: it becomes trusted and, if it was disputed, wins the dispute. */
  async confirm(client: Client, id: string): Promise<MemoryItem | null> {
    this.memory.userId(client);
    const row = this.sql.exec("SELECT * FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
    if (!row) return null;
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      if (TRUST_RANK[String(row.trust)]! < TRUST_RANK.user_confirmed!) {
        this.sql.exec("UPDATE items SET trust = 'user_confirmed' WHERE id = ?", id);
      }
      // A replaced note the person confirms is current again; an end date the fact had on its own stays.
      this.sql.exec(
        `UPDATE items SET valid_to = CASE WHEN status = 'superseded' THEN own_end ELSE valid_to END, own_end = NULL, expired_at = NULL,
           status = 'active', superseded_by = NULL, updated_at = ?, confirmations = confirmations + 1 WHERE id = ?`,
        now, id,
      );
      if (String(row.status) === "superseded") {
        this.memory.extraction.refreshFactKeys(id);
        this.memory.setMeta("rollups_due", "1");
      }
      // A confirmed side of a dispute supersedes the other side. The other side was wrong, not outdated,
      // so only its record expires; it never had a time when it was true.
      for (const l of this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'contradicts'", id).toArray()) {
        this.memory.notes.supersede(String(l.dst), id, now, false);
      }
      for (const l of this.sql.exec("SELECT src FROM links WHERE dst = ? AND kind = 'contradicts'", id).toArray()) {
        this.memory.notes.supersede(String(l.src), id, now, false);
      }
      if (String(row.status) === "superseded") this.memory.reasons.reasonsTouched([id], now);
      this.memory.notes.rescore(id, now);
      keepInterim(this.sql, id);
      this.memory.audit(client, "note.confirm", { id });
    });
    // Read before the alarm is set: the note can be forgotten while that is waited for.
    const confirmed = this.memory.notes.item(this.sql.exec("SELECT * FROM items WHERE id = ?", id).toArray()[0]!);
    await this.memory.jobs.kick();
    return confirmed;
  }

  /** Atoms are written and read (docs/atoms.md). */
  get atomsOn(): boolean {
    return atomsEnabled(this.memory.flagEnv());
  }

  /** The person rewrites a note: their words take its place, and the old note stays in the history. Decisions that rest on it are asked about. */
  async revise(client: Client, id: string, content: string): Promise<{ revised: true; note: string } | { revised: false; why: string } | null> {
    this.memory.userId(client);
    const row = this.sql.exec("SELECT scope, content, status FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
    if (!row || !can(client, "read", String(row.scope))) return null;
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    const words = visible(content).trim();
    if (!words) throw new Error("the note is empty");
    if (row.status === "superseded") return { revised: false, why: "the note was replaced already" };
    if (sameText(words, String(row.content))) return { revised: false, why: "the note reads the same" };
    const now = Date.now();
    const made = newId();
    this.ctx.storage.transactionSync(() => {
      this.replaceNote(client, id, made, words, now);
      this.memory.audit(client, "note.revise", { id, made });
    });
    this.memory.jobs.queueRecords();
    await this.memory.jobs.kick();
    return { revised: true, note: made };
  }

  /**
   * Puts a note in the person's words in the place of another, inside the caller's transaction. It
   * keeps the scope and kind, the reasons as they are now, and an open dispute, which only Confirm ends.
   */
  replaceNote(client: Client, old: string, id: string, content: string, now: number): void {
    const was = this.sql.exec("SELECT scope, note_kind, status FROM items WHERE id = ?", old).toArray()[0]!;
    this.insertNote(client, id, { scope: String(was.scope), content, kind: String(was.note_kind ?? "note") as NoteKind, trust: "user_explicit" }, now);
    for (const r of new Set(this.memory.reasons.reasonsOf(old).map((x) => this.memory.notes.latest(x.id)))) if (r !== old) this.memory.notes.link(r, id, "supports", 1, now);
    if (was.status === "disputed") {
      this.sql.exec("INSERT OR IGNORE INTO links (src, dst, kind, weight, created_at) SELECT ?1, dst, kind, weight, ?3 FROM links WHERE src = ?2 AND kind = 'contradicts'", id, old, now);
      this.sql.exec("INSERT OR IGNORE INTO links (src, dst, kind, weight, created_at) SELECT src, ?1, kind, weight, ?3 FROM links WHERE dst = ?2 AND kind = 'contradicts'", id, old, now);
      this.sql.exec("UPDATE items SET status = 'disputed' WHERE id = ?", id);
    }
    this.memory.notes.supersede(old, id, now);
  }
}
