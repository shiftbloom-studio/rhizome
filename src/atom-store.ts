// SPDX-License-Identifier: MIT
//
// Writes and deletes atoms in a person's Durable Object (docs/atoms.md). Runs inside the
// caller's transaction and calls no model.
//
// Settling is deliberately narrow, because no model is asked. In the same scope:
// - the same claim again adds a confirmation instead of a second atom,
// - a stance (fact, opinion, feeling, preference, rule) on the same frame with the opposite
//   sign replaces the older one, unless the older one is more trusted: then both stay,
//   linked as a contradiction,
// - everything else is new. A frame whose object changed is not decided here ("likes tea"
//   and "likes coffee" can both hold); the core only notes that it changed.

import { createHash } from "node:crypto";
import { REASONS, fold, MAX_NAME_CHARS, registryJson, type AtomValue, type LoadedRegistry, type NormalAtom, type Registry, type Relation } from "./atoms";
import { newId } from "./ids";
import { closeValidity, earlierEnd, importance, TRUST_RANK } from "./intel";
import { renewAtom, settleAtom } from "./interim";
import type { Client } from "./scopes";
import { mintedHandle, ownName, WINDOW_MS } from "./walls";

/** Atom ids carry a prefix, so forget can tell them from notes, loops and episodes. */
export const ATOM_PREFIX = "atom_";
/** Atoms one call may write. */
export const MAX_ATOMS = 50;

export function atomsEnabled(env: { ATOMS?: string }): boolean {
  return (env.ATOMS ?? "").trim().toLowerCase() === "on";
}

/** What this connection is called: the label of its key, or its own name. Names the machine when an agent does not. */
export function connectionName(client: Client): string {
  const name = (client.label ?? client.name).replace(/ \(via OAuth\)$/, "").replace(/\s+/g, " ").trim();
  return name.slice(0, MAX_NAME_CHARS) || client.agent;
}

export function isAtomId(id: string): boolean {
  return id.startsWith(ATOM_PREFIX);
}

/**
 * SQL condition: `t` (atoms) speaks for a note. The extraction and `remember` write a note and its atom
 * together, linked with a `source` the server set; a `source` an agent names is not that.
 */
const forNote = (t: string): string =>
  `EXISTS (SELECT 1 FROM atom_links bl JOIN items bn ON bn.id = bl.dst WHERE bl.src = ${t}.id AND bl.rel = 'source' AND bl.set_by = 'server')`;

/** SQL condition: `t` (atoms) tells something. One beside a note without a field of its own only repeats the note, so the note is told. */
export const telling = (t: string): string =>
  `(EXISTS (SELECT 1 FROM atom_values tv WHERE tv.atom_id = ${t}.id AND tv.field NOT IN ('holder', 'machine', 'agent', 'project')) OR NOT ${forNote(t)})`;

/**
 * SQL condition: `t` (atoms) still holds as far as its note goes: not once the note it speaks for is
 * replaced, merged, archived or reworded. A conversation an agent recorded it from makes it stand alone.
 * With `asOf` there is one parameter, the time.
 */
export const stands = (t: string, asOf = false): string =>
  `(NOT EXISTS (SELECT 1 FROM atom_links bl WHERE bl.src = ${t}.id AND bl.rel = 'source' AND bl.set_by = 'server') OR EXISTS (
     SELECT 1 FROM atom_links sl LEFT JOIN items sn ON sn.id = sl.dst WHERE sl.src = ${t}.id AND sl.rel = 'source' AND sl.set_by = 'server' AND (sn.id IS NULL OR (
       (sn.known_from IS NULL OR sn.known_from <= ${t}.recorded_at) AND ${
         asOf
           ? "(sn.status IN ('active', 'disputed') OR (sn.status = 'superseded' AND sn.valid_to IS NOT NULL)) AND (sn.valid_to IS NULL OR sn.valid_to > ?)"
           : "sn.status IN ('active', 'disputed')"
       }))))`;

/** Fields that say what a claim is about. */
const FRAME = new Set(["subject", "predicate", "object"]);
type FieldRow = { field: string; pos: number; vocab: number | null; num: number | null; text: string | null };

export type AtomOutcome = "new" | "same" | "update" | "contradiction" | "past";

export interface WrittenAtom {
  ref?: string;
  id: string;
  scope: string;
  outcome: AtomOutcome;
  /** Atoms this one replaced (update), was replaced by (past) or disagrees with (contradiction). */
  others?: string[];
}

export interface AtomBatch {
  client: Client;
  /** Each atom with the scope it goes to. Written beside a note: also that note, and its trust. */
  atoms: { atom: NormalAtom; scope: string; note?: string; trust?: string }[];
  registry: LoadedRegistry;
  producer: "agent" | "extraction" | "backfill";
  /** Version of the prompt it was extracted with. */
  prompt?: string;
  machine: string;
  session?: string;
  model?: string;
  episode?: string;
  /** Extraction: the conversation that was read. Its atoms keep it as `episode_id`, their source is the note. */
  read?: string;
  /** The conversation it is written from, when the caller has a handle for it. */
  conversation?: string;
  now: number;
}

type Row = Record<string, SqlStorageValue>;

/** Modes that say how things stand, so a later one can replace an earlier one. The others happened, or are open. */
export const STANCES = new Set(["fact", "opinion", "feeling", "preference", "rule"]);
const REASON_LIST = JSON.stringify(REASONS);
/** Where an agent's reasons go when the person gives their own: `agent_rationale` and so on. */
const AGENT = "agent_";
/** Where the person's reasons go when they give a newer one: `earlier_rationale` and so on, oldest first. */
const EARLIER = "earlier_";
/** Set by the server once the person gave a reason after the claim was written: every reason of theirs, as a `Said` in JSON, with the time in `num`. */
const REASONS_SAID = "reasons_said";
/** An older form of that: only the conversation of an added reason, as "<field> <episode>". */
const REASONS_FROM = "reasons_from";
/** A reason the person gave: when, and in which conversation, if one is stored. */
type Said = { field: string; from: string | null; at: number; rows: Omit<FieldRow, "field">[] };
/** Set by the server, on an atom the person confirmed that has reasons (rationale, alternatives, blocked_by, root_cause) of an agent. */
export const REASONS_BY = "reasons_by";
const DAY = 86_400_000;
const SALIENCE_LIFT: Record<string, number> = { low: -0.1, high: 0.1 };

/** Comparison form of a claim: the same words, whatever the case, the spacing and the full stop. */
export const claimForm = (claim: string) => {
  const s = fold(claim);
  let end = s.length;
  while (end > 0 && ".!?".includes(s[end - 1]!)) end--;
  return s.slice(0, end);
};
/**
 * The forms under which a note and an atom say the same: the same words anywhere, or, inside one scope,
 * the same words but for the subject that notes leave out ("Likes tabs." and "The user likes tabs.").
 */
export const tellings = (i: { scope: string; content: string; claim?: string }): string[] => {
  const form = claimForm(i.claim ?? i.content);
  return [form, `${i.scope}\n${form.replace(/^(the )?user /, "")}`];
};
const claimKey = (claim: string) => createHash("sha256").update(claimForm(claim)).digest("hex").slice(0, 32);
const num = (v: SqlStorageValue | undefined): number | null => (v === null || v === undefined ? null : Number(v));

/** Unit-free int8 form of a vector. Cosine ignores length, so the scale is not kept. */
export function encodeInt8(v: number[]): ArrayBuffer {
  const max = v.reduce((m, x) => Math.max(m, Math.abs(x)), 0) || 1;
  return Int8Array.from(v, (x) => Math.round((x / max) * 127)).buffer;
}

/** One observation of a core, as the fold reads it. */
interface Stand {
  id: string;
  mode: string;
  pole: string | null;
  object: number | null;
  at: number;
  rank: number;
}

export class AtomStore {
  constructor(private sql: SqlStorage) {}

  private rows(query: string, ...args: SqlStorageValue[]): Row[] {
    return this.sql.exec(query, ...args).toArray() as Row[];
  }

  // -------------------------------------------------------------- write

  write(batch: AtomBatch, resolve: (to: string) => string | null): WrittenAtom[] {
    const { registry, version } = batch.registry;
    this.sql.exec("INSERT OR IGNORE INTO atom_registry (version, json, created_at) VALUES (?, ?, ?)", version, registryJson(registry), batch.now);
    const ids = new Map<string, string>();
    /** Atoms this connection had recorded before, and nobody else had said since. */
    const alone = new Set<string>();
    const out = batch.atoms.map(({ atom, scope, note, trust }) => {
      const written = this.writeOne(batch, atom, scope, alone, trust);
      // Atoms that were there before the pass over older notes stay as they are, so taking its atoms back leaves no trace on them.
      const beside = batch.producer === "backfill" ? this.fromBackfill(written.id) : this.speaksForNote(written.id);
      // The same agent recorded these words before it wrote the note: from here on they are one memory. What another one recorded is a source of its own.
      const mine = !beside && batch.producer === "agent" && alone.has(written.id);
      if (note !== undefined && mine) this.keepOwnSource(written.id, batch.now);
      if (note !== undefined && (written.outcome !== "same" || beside || mine)) this.link(written.id, note, "source", "server", batch.now);
      if (atom.ref !== undefined) ids.set(atom.ref, written.id);
      return written;
    });
    batch.atoms.forEach(({ atom }, i) => {
      for (const l of atom.links) {
        const to = ids.get(l.to) ?? resolve(l.to);
        if (to !== null && to !== out[i]!.id) this.link(out[i]!.id, to, l.rel, "agent", batch.now);
      }
    });
    return out;
  }

  private writeOne(b: AtomBatch, a: NormalAtom, scope: string, alone: Set<string>, known?: string): WrittenAtom {
    const { client, now } = b;
    const c = a.core;
    const holder = this.name("person", c.holder, now);
    const machine = this.name("machine", c.machine ?? b.machine, now);
    const agent = this.name("agent", c.agent ?? client.agent, now);
    const trust = known ?? (a.saidByUser ? "user_explicit" : c.source_kind === "read" ? "tool" : "agent_inference");
    const occurredAt = c.occurred_at ?? now;
    const ref = a.ref !== undefined ? { ref: a.ref } : {};

    const repeat = this.sameClaim(scope, c.claim, c.mode, holder.text, occurredAt);
    if (repeat) {
      if (repeat.client_id === client.id && Number(repeat.confirmations) === 1) alone.add(String(repeat.id));
      if (b.producer !== "backfill") this.confirm(repeat, trust, b, a);
      return { ...ref, id: String(repeat.id), scope, outcome: "same" };
    }

    const id = ATOM_PREFIX + newId();
    const values: FieldRow[] = [
      { field: "holder", pos: 0, vocab: holder.id, num: null, text: null },
      { field: "machine", pos: 0, vocab: machine.id, num: null, text: null },
      { field: "agent", pos: 0, vocab: agent.id, num: null, text: null },
    ];
    const names: Record<string, string> = { machine: machine.text, agent: agent.text };
    values.push(...this.fieldRows(a.values, names, now));
    const vocabOf = (field: string) => values.find((v) => v.field === field)?.vocab ?? null;
    const subject = vocabOf("subject");
    const predicate = vocabOf("predicate");
    const core = subject !== null && predicate !== null ? this.core(holder.text, subject, predicate, c.mode, now) : null;
    const stand: Stand = { id, mode: c.mode, pole: poleOf(c.mode, a.values), object: vocabOf("object"), at: c.valid_from ?? occurredAt, rank: TRUST_RANK[trust]! };

    const salience = a.values.find((v) => v.field === "salience");
    const lift = salience?.kind === "name" ? (SALIENCE_LIFT[salience.text] ?? 0) : 0;
    const weight = importance({ trust, kind: "note", confirmations: 1, accessCount: 0, lastTouched: occurredAt }, now) + lift;
    this.sql.exec(
      `INSERT INTO atoms (id, scope, claim, claim_key, mode, holder, said_by, source_kind, trust, sensitivity, sphere, machine, occurred_at, precision, valid_from, valid_to,
                          recorded_at, episode_id, session, client_id, agent, provider, producer, model, prompt, registry, context_id, core_id, pole, importance)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, scope, c.claim, claimKey(c.claim), c.mode, holder.text, c.said_by, c.source_kind, trust, c.sensitivity, c.sphere, machine.text, occurredAt, c.precision ?? "minute", c.valid_from, c.valid_to,
      now, b.episode ?? b.read ?? null, b.session ?? null, client.id, agent.text, client.provider, b.producer, b.model ?? null, b.prompt ?? null, b.registry.version,
      this.context(b.registry.registry, { ...names, sphere: c.sphere, client: client.id, ...(b.model ? { model: b.model } : {}), ...(b.prompt ? { prompt: b.prompt } : {}) }, now), core, stand.pole,
      Math.round(Math.min(1, Math.max(0, weight)) * 1000) / 1000,
    );
    for (const v of values) {
      this.sql.exec("INSERT INTO atom_values (atom_id, field, pos, vocab_id, num, text) VALUES (?, ?, ?, ?, ?, ?)", id, v.field, v.pos, v.vocab, v.num, v.text);
    }
    if (core === null) return { ...ref, id, scope, outcome: "new" };
    // The writer had been given atoms about the same thing: what it says now is not independent of them.
    if (b.producer !== "backfill") for (const on of this.givenBefore(b, "a.core_id = ? AND a.id != ?", core, id)) this.link(id, on, "depends_on", "server", now);
    const settled = this.settle(stand, core, scope, now);
    this.foldCore(core, stand);
    return { ...ref, id, scope, ...settled };
  }

  /** The rows of an atom's fields. `names` takes the first name of each, for the context tuple. */
  private fieldRows(values: NormalAtom["values"], names: Record<string, string>, now: number): FieldRow[] {
    return values.map((v) => {
      const name = v.kind === "name" ? this.name(v.vocab, v.text, now) : v.kind === "text" && v.type !== undefined ? this.name(v.vocab!, v.type, now) : null;
      if (v.kind === "name" && v.pos === 0) names[v.field] = name!.text;
      return { field: v.field, pos: v.pos, vocab: name?.id ?? null, num: v.kind === "number" ? v.num : null, text: v.kind === "text" ? v.text : null };
    });
  }

  /**
   * The same claim again. It only counts as confirmed when another conversation said it, and once per
   * conversation: a hook sends one at compaction and again at its end. The atom keeps its first session;
   * later ones are known by the transcripts it names as sources.
   */
  private confirm(r: Row, trust: string, b: AtomBatch, a: NormalAtom): void {
    // Neither does an agent that was given the claim and only hands it back.
    const again = (b.conversation !== undefined && r.session === b.conversation) || (b.session !== undefined ? r.session === b.session || this.sourceSession(String(r.id), b.session, b.read) : r.client_id === b.client.id) || (trust !== "user_explicit" && this.givenBefore(b, "a.id = ?", String(r.id)).length > 0);
    const confirmations = Number(r.confirmations) + (again ? 0 : 1);
    const best = TRUST_RANK[trust]! > (TRUST_RANK[String(r.trust)] ?? 0) ? trust : String(r.trust);
    // The person said the claim, not the reasons an agent gave for it: the atom rises and says whose they are.
    if (best === "user_explicit" && r.trust !== best) this.markReasons(String(r.id));
    if (trust === "user_explicit") this.addReasons(String(r.id), a, b);
    this.sql.exec(
      "UPDATE atoms SET confirmations = ?, trust = ?, importance = MAX(importance, ?) WHERE id = ?",
      confirmations, best, importance({ trust: best, kind: "note", confirmations, accessCount: Number(r.access_count), lastTouched: b.now }, b.now), String(r.id),
    );
    if (!again) renewAtom(this.sql, String(r.id), a.core.occurred_at ?? b.now);
    // Another source: forgetting the first conversation alone does not take the atom away.
    if (b.episode !== undefined) this.link(String(r.id), b.episode, "source", "server", b.now);
  }

  /** Says that the reasons in an atom of the person are an agent's, if it has any. */
  private markReasons(id: string): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO atom_values (atom_id, field, pos, text)
       SELECT ?1, '${REASONS_BY}', 0, 'agent' WHERE EXISTS (SELECT 1 FROM atom_values WHERE atom_id = ?1 AND field IN (SELECT value FROM json_each(?2)))`,
      id, REASON_LIST,
    );
  }

  /**
   * The person said a known claim and gave reasons: the newest by when it was said is told, earlier ones
   * stay beside it. An agent's reasons step aside for them, into fields of their own (`agent_...`).
   */
  private addReasons(id: string, a: NormalAtom, b: AtomBatch): void {
    // An agent that was told its reason in recall may hand it back as the person's. Only a quote the server found proves whose it is.
    const told = new Set(b.producer === "extraction" ? [] : this.rows(
      `SELECT field, text FROM atom_values WHERE atom_id = ?1 AND (substr(field, 1, ${AGENT.length}) = '${AGENT}' OR EXISTS (SELECT 1 FROM atom_values m WHERE m.atom_id = ?1 AND m.field = '${REASONS_BY}'))`, id,
    ).map((v) => `${String(v.field).replace(AGENT, "")} ${fold(String(v.text ?? ""))}`));
    const given = a.values.filter((v) => REASONS.includes(v.field) && !(v.kind === "text" && told.has(`${v.field} ${fold(v.text)}`)));
    if (!given.length) return;
    const said = this.said(id);
    const [from, at] = [b.episode ?? b.read ?? null, Math.min(a.core.occurred_at ?? b.now, b.now)];
    const rows = this.fieldRows(given, {}, b.now);
    let changed = false;
    for (const field of new Set(given.map((v) => v.field))) {
      const now: Said = { field, from, at, rows: rows.filter((v) => v.field === field).map(({ field: _, ...v }) => v) };
      // Without a stored conversation it may be a reason handed back from recall: it stays with the conversation it is known from.
      const same = said.findLast((x) => x.field === field && (from === null || x.from === from) && JSON.stringify(x.rows) === JSON.stringify(now.rows));
      if (same) now.from = same.from;
      if (same && same.at >= at) continue;
      if (same) said.splice(said.indexOf(same), 1);
      said.push(now);
      changed = true;
    }
    if (!changed) return;
    if (this.sql.exec(`DELETE FROM atom_values WHERE atom_id = ? AND field = '${REASONS_BY}' RETURNING pos`, id).toArray().length) {
      this.sql.exec(`UPDATE atom_values SET field = '${AGENT}' || field WHERE atom_id = ? AND field IN (SELECT value FROM json_each(?))`, id, REASON_LIST);
    }
    this.tellReasons(id, said);
  }

  /** Every reason the person gave for an atom. One it was written with has the time and the conversation of the atom. */
  private said(id: string): Said[] {
    const rows = this.rows("SELECT field, pos, vocab_id AS vocab, num, text FROM atom_values WHERE atom_id = ? ORDER BY field, pos", id) as unknown as FieldRow[];
    const said = rows.filter((v) => v.field === REASONS_SAID).map((v) => ({ ...(JSON.parse(v.text!) as Omit<Said, "at">), at: v.num! }));
    const atom = this.rows("SELECT trust, occurred_at, episode_id FROM atoms WHERE id = ?", id)[0]!;
    if (atom.trust !== "user_explicit" || rows.some((v) => v.field === REASONS_BY)) return said;
    const added = new Map(rows.filter((v) => v.field === REASONS_FROM).map((v) => v.text!.split(" ") as [string, string]));
    const logged = new Set(said.map((x) => x.field));
    for (const field of REASONS) {
      const own = rows.filter((v) => v.field === field).map(({ field: _, ...v }) => v);
      if (!own.length || logged.has(field)) continue;
      said.push({ field, from: added.get(field) ?? (atom.episode_id as string | null), at: Number(atom.occurred_at), rows: own });
    }
    return said;
  }

  /** Writes the person's reasons into the atom, the newest of each field as the one that is told. Without any, an agent's take their place again. */
  private tellReasons(id: string, said: Said[]): void {
    this.sql.exec(
      `DELETE FROM atom_values WHERE atom_id = ?1 AND (field IN ('${REASONS_SAID}', '${REASONS_FROM}') OR field IN (SELECT value FROM json_each(?2)) OR field IN (SELECT '${EARLIER}' || value FROM json_each(?2)))`,
      id, REASON_LIST,
    );
    const put = (field: string, pos: number, v: Omit<FieldRow, "field" | "pos">) =>
      this.sql.exec("INSERT INTO atom_values (atom_id, field, pos, vocab_id, num, text) VALUES (?, ?, ?, ?, ?, ?)", id, field, pos, v.vocab, v.num, v.text);
    for (const field of REASONS) {
      // Of two said at the same time the one that came in later counts: the sort keeps their order.
      const own = said.filter((x) => x.field === field).sort((x, y) => x.at - y.at);
      const newest = own.at(-1);
      if (!newest) continue;
      for (const v of newest.rows) put(field, v.pos, v);
      const shown = new Set([JSON.stringify(newest.rows)]);
      let pos = 0;
      for (const x of own) {
        const key = JSON.stringify(x.rows);
        if (shown.has(key)) continue;
        shown.add(key);
        for (const v of x.rows) put(`${EARLIER}${field}`, pos++, v);
      }
    }
    said.forEach(({ at, ...x }, i) => put(REASONS_SAID, i, { vocab: null, num: at, text: JSON.stringify(x) }));
    if (!said.length) {
      this.sql.exec(`UPDATE atom_values SET field = substr(field, ${AGENT.length + 1}) WHERE atom_id = ? AND field IN (SELECT '${AGENT}' || value FROM json_each(?))`, id, REASON_LIST);
      this.markReasons(id);
    }
    // It may have only repeated its note until now.
    this.sql.exec("UPDATE atoms SET embedded = 0 WHERE id = ? AND embedded = 2", id);
    this.rechain(id);
  }

  /** Takes out the reasons that came from forgotten conversations. */
  private dropReasonsFrom(sources: string[]): void {
    const gone = new Set(sources);
    for (const r of this.rows(
      `SELECT a.id, a.episode_id AS episode FROM atoms a WHERE EXISTS (SELECT 1 FROM atom_values v WHERE v.atom_id = a.id AND v.field IN (SELECT value FROM json_each(?2)))
         AND (a.episode_id IN (SELECT value FROM json_each(?1)) OR EXISTS (SELECT 1 FROM atom_values v WHERE v.atom_id = a.id AND (
           (v.field = '${REASONS_SAID}' AND json_extract(v.text, '$.from') IN (SELECT value FROM json_each(?1)))
           OR (v.field = '${REASONS_FROM}' AND substr(v.text, instr(v.text, ' ') + 1) IN (SELECT value FROM json_each(?1))))))`,
      JSON.stringify(sources), REASON_LIST,
    )) {
      const id = String(r.id);
      const said = this.said(id).filter((x) => x.from === null || !gone.has(x.from));
      // An agent's reasons came with the first conversation. Another one keeps the claim, not them.
      if (gone.has(String(r.episode))) {
        this.sql.exec(`DELETE FROM atom_values WHERE atom_id = ?1 AND (field = '${REASONS_BY}' OR field IN (SELECT '${AGENT}' || value FROM json_each(?2)))`, id, REASON_LIST);
      }
      this.tellReasons(id, said);
    }
  }

  /** The write chain covers the fields too, but only a change of the atom's own row is noticed by itself. */
  private rechain(id: string): void {
    this.sql.exec("INSERT INTO chain_pending (key) VALUES ('atom:' || ?)", id);
  }

  /** Whether a transcript of this session, other than the one being `read`, is already a source of the atom or of its note. */
  private sourceSession(id: string, session: string, read?: string): boolean {
    return this.rows(
      `SELECT 1 AS x FROM atom_links l JOIN episodes e ON e.id = l.dst OR e.id IN (SELECT dst FROM links WHERE src = l.dst AND kind = 'derived_from')
       WHERE l.src = ? AND l.rel = 'source' AND e.session_id = ? AND e.id IS NOT ? LIMIT 1`,
      id, session, read ?? null,
    ).length > 0;
  }

  // -------------------------------------------------------------- atoms of a note

  /** Writes down the conversation an agent recorded an atom from as a source, before a note becomes another: it stays while either is there. */
  private keepOwnSource(id: string, now: number): void {
    const own = this.rows("SELECT episode_id FROM atoms WHERE id = ? AND episode_id IS NOT NULL AND prompt IS NULL", id)[0];
    if (own) this.link(id, String(own.episode_id), "source", "server", now);
  }

  private speaksForNote(id: string): boolean {
    return this.rows(`SELECT 1 AS x FROM atoms a WHERE a.id = ? AND ${forNote("a")}`, id).length > 0;
  }

  /** Whether the pass over older notes made this atom (src/atom-backfill.ts). Its note is older and stands by itself. */
  fromBackfill(id: string): boolean {
    return this.rows("SELECT 1 AS x FROM atoms WHERE id = ? AND producer = 'backfill'", id).length > 0;
  }

  /** The atoms that pass made. `used`: since then somebody confirmed the claim, gave a reason for it or linked something to it, so it holds more than the note. */
  backfilled(ids?: string[]): { id: string; scope: string; used: boolean }[] {
    return this.rows(
      `SELECT a.id, a.scope, a.trust, a.confirmations, EXISTS (SELECT 1 FROM atom_values v WHERE v.atom_id = a.id AND v.field = '${REASONS_SAID}') AS reasons,
         EXISTS (SELECT 1 FROM atom_links g WHERE g.set_by = 'agent' AND (g.src = a.id OR g.dst = a.id)) AS linked,
         (SELECT json_group_array(i.trust) FROM atom_links l JOIN items i ON i.id = l.dst WHERE l.src = a.id AND l.rel = 'source' AND l.set_by = 'server') AS notes
       FROM atoms a WHERE a.producer = 'backfill' ${ids ? "AND a.id IN (SELECT value FROM json_each(?))" : ""} ORDER BY a.seq`,
      ...(ids ? [JSON.stringify(ids)] : []),
    ).map((r) => {
      const notes = (JSON.parse(String(r.notes)) as string[]).map((t) => TRUST_RANK[t] ?? 0);
      const raised = notes.length > 0 && (TRUST_RANK[String(r.trust)] ?? 0) > Math.max(...notes);
      return { id: String(r.id), scope: String(r.scope), used: Number(r.confirmations) > 1 || Number(r.reasons) === 1 || Number(r.linked) === 1 || raised };
    });
  }

  /** Atoms that were written beside these notes. */
  ofNotes(notes: string[]): string[] {
    return this.rows(
      `SELECT DISTINCT l.src AS id FROM atom_links l JOIN items i ON i.id = l.dst
       WHERE l.dst IN (SELECT value FROM json_each(?)) AND l.rel = 'source' AND l.set_by = 'server'`,
      JSON.stringify(notes),
    ).map((r) => String(r.id));
  }

  /** The note an atom speaks for. Null for an atom of its own, also when an agent recorded it from a conversation too. */
  noteOf(id: string): string | null {
    const sources = this.rows(
      `SELECT i.id AS note FROM atoms a JOIN atom_links l ON l.src = a.id AND l.rel = 'source' AND l.set_by = 'server' LEFT JOIN items i ON i.id = l.dst
       WHERE a.id = ? ORDER BY i.status IN ('active', 'disputed') DESC, l.created_at DESC`,
      id,
    );
    return sources.length && sources.every((r) => r.note !== null) ? String(sources[0]!.note) : null;
  }

  /**
   * The extraction met a note again: its atoms are confirmed instead of written twice. One that
   * `remember` wrote gets the fields it lacks. False when no atom of the note stands.
   */
  repeat(note: string, atom: NormalAtom, trust: string, b: AtomBatch): boolean {
    const known = this.rows(
      `SELECT a.id, a.scope, a.mode, a.holder, a.trust, a.session, a.client_id, a.confirmations, a.access_count, a.core_id, a.prompt, COALESCE(a.valid_from, a.occurred_at) AS at FROM atoms a
       WHERE a.id IN (SELECT value FROM json_each(?)) AND a.state = 'active' AND ${stands("a")}`,
      JSON.stringify(this.ofNotes([note])),
    );
    for (const r of known) {
      this.confirm(r, trust, b, atom);
      // What is trusted less than the atom adds nothing to it: an agent's reason would read as the person's.
      if (r.prompt === null && (TRUST_RANK[trust] ?? 0) >= (TRUST_RANK[String(r.trust)] ?? 0)) this.fill(r, atom, b);
    }
    return known.length > 0;
  }

  /** Adds the fields an atom does not have yet. Its claim, mode and holder stay. From here on it holds words of the conversation that was read. */
  private fill(r: Row, a: NormalAtom, b: AtomBatch): void {
    const id = String(r.id);
    const has = new Set(this.rows("SELECT DISTINCT field FROM atom_values WHERE atom_id = ?", id).map((v) => String(v.field)));
    // The frame is one thing: half of an older one and half of this would say something nobody said.
    const framed = [...has].some((f) => FRAME.has(f));
    const values = a.values.filter((v) => !has.has(v.field) && !(framed && FRAME.has(v.field)));
    if (!values.length) return;
    for (const v of this.fieldRows(values, {}, b.now)) {
      this.sql.exec("INSERT INTO atom_values (atom_id, field, pos, vocab_id, num, text) VALUES (?, ?, ?, ?, ?, ?)", id, v.field, v.pos, v.vocab, v.num, v.text);
    }
    this.sql.exec("UPDATE atoms SET episode_id = COALESCE(episode_id, ?), prompt = ? WHERE id = ?", b.read ?? null, b.prompt ?? null, id);
    this.sql.exec("UPDATE atoms SET embedded = 0 WHERE id = ?", id);
    const vocab = (field: string) => this.rows("SELECT vocab_id AS v FROM atom_values WHERE atom_id = ? AND field = ? AND pos = 0", id, field)[0]?.v ?? null;
    const [subject, predicate, object] = [vocab("subject"), vocab("predicate"), vocab("object")].map((v) => (v === null ? null : Number(v)));
    if (framed || subject == null || predicate == null) return;
    const mode = String(r.mode);
    const core = this.core(String(r.holder), subject, predicate, mode, b.now);
    const stand: Stand = { id, mode, pole: poleOf(mode, a.values), object: object ?? null, at: Number(r.at), rank: TRUST_RANK[String(r.trust)] ?? 1 };
    this.sql.exec("UPDATE atoms SET core_id = ?, pole = ? WHERE id = ?", core, stand.pole, id);
    this.settle(stand, core, String(r.scope), b.now);
    this.foldCore(core, stand);
  }

  /** Forgets the atoms that were written for these notes, before the notes go. */
  forgetWith(notes: string[], said?: Set<string>): number {
    const own = this.ofNotes(notes);
    if (!own.length) return 0;
    this.sql.exec("DELETE FROM atom_links WHERE rel = 'source' AND src IN (SELECT value FROM json_each(?)) AND dst IN (SELECT value FROM json_each(?))", JSON.stringify(own), JSON.stringify(notes));
    return this.forget(own.filter((id) => !this.sourced(id)), said);
  }

  /** Forgets the atoms a later pass read from an earlier wording of this note, which goes while the note stays. */
  forgetWording(note: string, until: number, said?: Set<string>): number {
    return this.forget(
      this.rows(
        "SELECT a.id FROM atoms a JOIN atom_links l ON l.src = a.id AND l.rel = 'source' WHERE l.dst = ? AND a.producer = 'backfill' AND a.recorded_at <= ?",
        note, until,
      ).map((r) => String(r.id)),
      said,
    );
  }

  /**
   * Whether an agent wrote atoms from this conversation: with its transcript, or in the same session. A
   * conversation without a handle counts what its connection wrote within WINDOW_MS of it, as with walls.
   * The atom of a single `remember` is no set. One that was recorded first and got its note later is.
   */
  brought(episode: { id: string; client: string; at: number }, handles: string[]): boolean {
    return this.rows(
      `SELECT 1 AS x FROM atoms a WHERE a.producer = 'agent'
         AND NOT EXISTS (SELECT 1 FROM atom_links bl JOIN items bn ON bn.id = bl.dst WHERE bl.src = a.id AND bl.rel = 'source' AND bl.set_by = 'server' AND bl.created_at <= a.recorded_at) AND (a.episode_id = ?1 OR EXISTS (SELECT 1 FROM atom_links l WHERE l.src = a.id AND l.dst = ?1 AND l.rel = 'source')
         OR (a.client_id = ?2 AND (a.session IN (SELECT value FROM json_each(?3)) OR (a.recorded_at BETWEEN ?4 AND ?5 AND (a.session IS NULL OR ?3 = '[]' OR (?6 AND ${mintedHandle("a.session")})))))) LIMIT 1`,
      episode.id, episode.client, JSON.stringify(handles), episode.at - WINDOW_MS, episode.at + WINDOW_MS, ownName(...handles),
    ).length > 0;
  }

  /** Holds a stance against the ones with the opposite sign on the same frame, scope and mode. */
  private settle(a: Stand, core: string, scope: string, now: number): { outcome: AtomOutcome; others?: string[] } {
    if (!STANCES.has(a.mode) || a.pole === null) return { outcome: "new" };
    const opposite = this.rows(
      `SELECT a.id, a.trust, a.valid_from, a.valid_to, COALESCE(a.valid_from, a.occurred_at) AS at FROM atoms a
       LEFT JOIN atom_values v ON v.atom_id = a.id AND v.field = 'object' AND v.pos = 0
       WHERE a.core_id = ? AND a.scope = ? AND a.mode = ? AND a.state = 'active' AND a.pole IS NOT NULL AND a.pole != ? AND a.id != ? AND v.vocab_id IS ? AND ${stands("a")}
       ORDER BY at, a.seq`,
      core, scope, a.mode, a.pole, a.id, a.object,
    );
    const own = this.rows("SELECT valid_from, valid_to FROM atoms WHERE id = ?", a.id)[0]!;
    const replaced: string[] = [];
    const disputed: string[] = [];
    for (const o of opposite) {
      const at = Number(o.at);
      const [first, last] = at <= a.at ? [o, own] : [own, o];
      const lastAt = Math.max(at, a.at);
      // The earlier one had ended by itself: both are true, one after the other.
      if (first.valid_to !== null && Number(first.valid_to) <= lastAt) continue;
      const rank = TRUST_RANK[String(o.trust)] ?? 0;
      if (last === own ? a.rank >= rank : rank >= a.rank) {
        const [oldId, newId_] = last === own ? [String(o.id), a.id] : [a.id, String(o.id)];
        this.sql.exec(
          "UPDATE atoms SET state = 'superseded', superseded_by = ?, expired_at = ?, own_end = valid_to, valid_to = ? WHERE id = ?",
          newId_, now, earlierEnd(num(first.valid_to), closeValidity(num(first.valid_from), lastAt, now)), oldId,
        );
        settleAtom(this.sql, newId_);
        if (last !== own) return { outcome: "past", others: [newId_] };
        replaced.push(oldId);
      } else {
        this.link(a.id, String(o.id), "contradicts", "server", now);
        disputed.push(String(o.id));
      }
    }
    if (disputed.length) return { outcome: "contradiction", others: disputed };
    return replaced.length ? { outcome: "update", others: replaced } : { outcome: "new" };
  }

  /**
   * Atoms that match and that recall or get_context had given to this conversation before (touch log). Reads
   * without a handle count for the connection within WINDOW_MS, as with walls. So do reads under a handle
   * rhizome minted, when the writer names itself: a hook that saves the session does not know that handle.
   */
  private givenBefore(b: AtomBatch, match: string, ...args: SqlStorageValue[]): string[] {
    const handles = JSON.stringify([b.session, b.conversation].filter((s) => s !== undefined));
    return this.rows(
      `SELECT DISTINCT a.id FROM atoms a JOIN touches t ON t.item_id = a.id AND t.kind = 'read'
       WHERE ${match} AND (t.session IN (SELECT value FROM json_each(?)) OR (t.client_id = ? AND t.at > ? AND (t.session IS NULL OR ? = '[]' OR (? AND ${mintedHandle("t.session")}))))`,
      ...args, handles, b.client.id, b.now - WINDOW_MS, handles, ownName(b.session, b.conversation),
    ).map((r) => String(r.id));
  }

  private link(src: string, dst: string, rel: Relation | "depends_on", by: "agent" | "server", now: number): void {
    // What an agent or the server says itself is no longer Dreaming's to take back.
    this.sql.exec(
      "INSERT INTO atom_links (src, dst, rel, set_by, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (src, dst, rel) DO UPDATE SET set_by = excluded.set_by WHERE set_by = 'dreaming'",
      src, dst, rel, by, now,
    );
  }

  /** An atom leaves its scope: Dreaming only relates atoms of one scope, and its journal row would show the one in the other. */
  unrelate(id: string): void {
    this.sql.exec("DELETE FROM atom_links WHERE set_by = 'dreaming' AND (src = ?1 OR dst = ?1)", id);
    this.dropJournal(id);
  }

  /** Takes an atom out of the dream journal: the rows quote it, or show it beside an atom of the scope it leaves. */
  private dropJournal(id: string): void {
    this.sql.exec("DELETE FROM dream_changes WHERE action = 'relate' AND (note = ?1 OR other = ?1)", id);
  }

  /** A name's entry in the vocabulary, or the entry it was folded into. */
  private name(kind: string, text: string, now: number): { id: number; text: string } {
    const found = this.rows("SELECT COALESCE(c.id, v.id) AS id, COALESCE(c.text, v.text) AS text FROM vocab v LEFT JOIN vocab c ON c.id = v.canonical WHERE v.kind = ? AND v.key = ?", kind, fold(text))[0];
    const row = found ?? this.rows("INSERT INTO vocab (kind, key, text, created_at) VALUES (?, ?, ?, ?) RETURNING id, text", kind, fold(text), text, now)[0]!;
    return { id: Number(row.id), text: String(row.text) };
  }

  /** The context tuple: the registry's slots plus the connection, the model that wrote and, for the extraction, its prompt. */
  private context(registry: Registry, names: Record<string, string>, now: number): number {
    const pick = (keys: string[]) => JSON.stringify(Object.fromEntries(keys.sort().filter((k) => names[k] !== undefined).map((k) => [k, names[k]])));
    const slots = registry.fields.filter((f) => f.slot);
    const all = pick([...slots.map((f) => f.key), "client", "model", "prompt"]);
    const found = this.rows("SELECT id FROM contexts WHERE slots = ?", all)[0];
    const row = found ?? this.rows("INSERT INTO contexts (slots, coarse, created_at) VALUES (?, ?, ?) RETURNING id", all, pick(slots.filter((f) => f.slot === "coarse").map((f) => f.key)), now)[0]!;
    return Number(row.id);
  }

  /**
   * Moves an atom to another scope (the person released it from a wall) and settles it there: next to the
   * same claim it steps back, against the opposite one the usual rules decide.
   */
  move(id: string, scope: string, now: number): void {
    const a = this.rows("SELECT claim, claim_key, mode, holder, trust, state, pole, core_id, occurred_at, COALESCE(valid_from, occurred_at) AS at FROM atoms WHERE id = ?", id)[0];
    if (!a) return;
    const twin = a.state === "active" ? this.sameClaim(scope, String(a.claim), String(a.mode), String(a.holder), Number(a.occurred_at)) : undefined;
    this.sql.exec("UPDATE atoms SET scope = ? WHERE id = ?", scope, id);
    this.unrelate(id);
    if (twin) {
      this.sql.exec("UPDATE atoms SET state = 'superseded', superseded_by = ?, expired_at = ?, own_end = valid_to, valid_to = NULL WHERE id = ?", String(twin.id), now, id);
      return;
    }
    if (a.state !== "active" || a.core_id === null) return;
    const object = this.rows("SELECT vocab_id FROM atom_values WHERE atom_id = ? AND field = 'object' AND pos = 0", id)[0];
    this.settle(
      { id, mode: String(a.mode), pole: a.pole === null ? null : String(a.pole), object: num(object?.vocab_id), at: Number(a.at), rank: TRUST_RANK[String(a.trust)] ?? 0 },
      String(a.core_id), scope, now,
    );
  }

  /** Whether two atoms carry the same claim, so that one took the other's place without anything having changed. */
  saysTheSame(one: string, other: string): boolean {
    return this.rows("SELECT 1 AS x FROM atoms a JOIN atoms b ON b.claim_key = a.claim_key WHERE a.id = ? AND b.id = ?", one, other).length > 0;
  }

  /** The current atom of a scope that says the same. What happened on another day is another event, however it is worded. */
  private sameClaim(scope: string, claim: string, mode: string, holder: string, occurredAt: number): Row | undefined {
    return this.rows(
      `SELECT a.id, a.claim, a.trust, a.session, a.client_id, a.occurred_at, a.confirmations, a.access_count FROM atoms a
       WHERE a.scope = ? AND a.claim_key = ? AND a.mode = ? AND a.holder = ? AND a.state = 'active' AND ${stands("a")} ORDER BY a.seq`,
      scope, claimKey(claim), mode, holder,
    ).find((r) => claimForm(String(r.claim)) === claimForm(claim) && (STANCES.has(mode) || Math.floor(Number(r.occurred_at) / DAY) === Math.floor(occurredAt / DAY)));
  }

  // -------------------------------------------------------------- cores

  private core(holder: string, subject: number, predicate: number, mode: string, now: number): string {
    const found = this.rows("SELECT id FROM cores WHERE holder = ? AND subject = ? AND predicate = ?", holder, subject, predicate)[0];
    if (found) return String(found.id);
    const id = `core_${newId()}`;
    this.sql.exec("INSERT INTO cores (id, holder, subject, predicate, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, holder, subject, predicate, mode, now);
    return id;
  }

  /** Where a core stands after one more observation. One that is older than the current one replays the core. */
  private foldCore(core: string, a: Stand): void {
    if (!STANCES.has(a.mode)) return;
    const row = this.rows(
      "SELECT c.pole, c.object, c.atom_id, COALESCE(a.valid_from, a.occurred_at) AS at, a.trust FROM cores c LEFT JOIN atoms a ON a.id = c.atom_id WHERE c.id = ?",
      core,
    )[0]!;
    if (row.atom_id === null) {
      this.sql.exec("UPDATE cores SET kind = ?, pole = ?, object = ?, since = ?, atom_id = ? WHERE id = ?", a.mode, a.pole, a.object, a.at, a.id, core);
      return;
    }
    if (a.at < Number(row.at)) return this.replay(core);
    // What an agent concluded does not move what the person said.
    if (a.rank < (TRUST_RANK[String(row.trust)] ?? 0)) return;
    const pole = row.pole === null ? null : String(row.pole);
    const object = num(row.object);
    const next = a.pole ?? (a.object === object ? pole : null);
    if (next !== pole || a.object !== object) {
      this.sql.exec(
        "INSERT INTO core_flips (core_id, at, from_pole, to_pole, from_object, to_object, cause, atom_id) VALUES (?, ?, ?, ?, ?, ?, 'atom', ?)",
        core, a.at, pole, next, object, a.object, a.id,
      );
      this.sql.exec("UPDATE cores SET pole = ?, object = ?, since = ?, flips = flips + 1 WHERE id = ?", next, a.object, a.at, core);
    }
    this.sql.exec("UPDATE cores SET kind = ?, atom_id = ? WHERE id = ?", a.mode, a.id, core);
  }

  /** Folds a core again from its atoms, in the order of what they say. */
  private replay(core: string): void {
    this.sql.exec("DELETE FROM core_flips WHERE core_id = ?", core);
    this.sql.exec("UPDATE cores SET pole = NULL, object = NULL, since = NULL, atom_id = NULL, flips = 0 WHERE id = ?", core);
    const atoms = this.rows(
      `SELECT a.id, a.mode, a.pole, a.trust, COALESCE(a.valid_from, a.occurred_at) AS at, v.vocab_id AS object FROM atoms a
       LEFT JOIN atom_values v ON v.atom_id = a.id AND v.field = 'object' AND v.pos = 0 WHERE a.core_id = ? ORDER BY at, a.seq`,
      core,
    );
    for (const a of atoms) {
      this.foldCore(core, { id: String(a.id), mode: String(a.mode), pole: a.pole === null ? null : String(a.pole), object: num(a.object), at: Number(a.at), rank: TRUST_RANK[String(a.trust)] ?? 0 });
    }
  }

  // -------------------------------------------------------------- forget

  /** Decay, as reflection does it for notes: writes an importance only when it moved by `lag`. */
  decay(now: number, lag: number): void {
    for (const r of this.rows(
      `SELECT a.id, a.trust, a.confirmations, a.access_count, a.occurred_at, a.recorded_at, a.last_accessed, a.importance, v.key AS salience FROM atoms a
       LEFT JOIN atom_values x ON x.atom_id = a.id AND x.field = 'salience' AND x.pos = 0 LEFT JOIN vocab v ON v.id = x.vocab_id WHERE a.state = 'active'`,
    )) {
      const input = { trust: String(r.trust), kind: "note" as const, confirmations: Number(r.confirmations), accessCount: Number(r.access_count), lastTouched: Math.max(Number(r.occurred_at), Number(r.last_accessed ?? 0)) };
      const value = Math.min(1, Math.max(0, importance(input, now) + (r.salience === null ? 0 : (SALIENCE_LIFT[String(r.salience)] ?? 0))));
      if (Math.abs(value - Number(r.importance)) >= lag) this.sql.exec("UPDATE atoms SET importance = ? WHERE id = ?", Math.round(value * 1000) / 1000, String(r.id));
    }
  }

  claims(ids: string[]): string[] {
    return this.rows("SELECT claim FROM atoms WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)).map((r) => String(r.claim));
  }

  /** The atoms that say one of these claims, given in their comparison form. */
  saying(forms: string[]): { id: string; scope: string }[] {
    if (!forms.length) return [];
    return this.rows(
      "SELECT id, scope FROM atoms WHERE scope IN (SELECT DISTINCT scope FROM atoms) AND claim_key IN (SELECT value FROM json_each(?)) ORDER BY seq",
      JSON.stringify(forms.map(claimKey)),
    ).map((r) => ({ id: String(r.id), scope: String(r.scope) }));
  }

  scopeOf(id: string): string | null {
    const row = this.rows("SELECT scope FROM atoms WHERE id = ?", id)[0];
    return row ? String(row.scope) : null;
  }

  /**
   * Takes these conversations and notes away as sources, before they are deleted. Returns the atoms
   * that have no other source left, which have to go too. A `source` link to an atom is no source here.
   * What the extraction read (it has a `prompt`) in a forgotten conversation goes unless an agent recorded it from another
   * one: its fields hold words of that conversation, also where the note stays.
   */
  takeFrom(sources: string[]): string[] {
    this.dropReasonsFrom(sources);
    const gone = JSON.stringify(sources);
    const ids = this.rows(
      `SELECT id FROM atoms WHERE episode_id IN (SELECT value FROM json_each(?1))
       UNION SELECT src FROM atom_links WHERE dst IN (SELECT value FROM json_each(?1)) AND rel = 'source'`,
      gone,
    ).map((r) => String(r.id));
    const read = new Set(
      this.rows("SELECT id FROM atoms WHERE prompt IS NOT NULL AND episode_id IN (SELECT value FROM json_each(?))", gone).map((r) => String(r.id)),
    );
    this.sql.exec("DELETE FROM atom_links WHERE rel = 'source' AND dst IN (SELECT value FROM json_each(?))", gone);
    this.sql.exec("UPDATE atoms SET episode_id = NULL WHERE episode_id IN (SELECT value FROM json_each(?))", gone);
    // Without its note an atom that stays speaks for itself, so it needs its vectors now.
    this.sql.exec("UPDATE atoms SET embedded = 0 WHERE embedded = 2 AND id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
    return ids.filter((id) => (read.has(id) ? !this.fromConversation(id) : !this.sourced(id)));
  }

  /** Whether anything the atom was taken from is left. For one from the extraction the conversation it read does not count: its note does. */
  private sourced(id: string): boolean {
    return this.rows(
      `SELECT 1 AS x FROM atoms a WHERE a.id = ?1 AND ((a.episode_id IS NOT NULL AND a.prompt IS NULL)
         OR EXISTS (SELECT 1 FROM atom_links l WHERE l.src = ?1 AND l.rel = 'source' AND substr(l.dst, 1, ?2) != ?3))`,
      id, ATOM_PREFIX.length, ATOM_PREFIX,
    ).length > 0;
  }

  /** Whether an agent recorded the atom with a conversation that is still there. */
  private fromConversation(id: string): boolean {
    return this.rows("SELECT 1 AS x FROM atom_links l JOIN episodes e ON e.id = l.dst WHERE l.src = ? AND l.rel = 'source' LIMIT 1", id).length > 0;
  }

  /**
   * Deletes atoms with everything that holds their words: values, vectors, links, and the names,
   * contexts and cores nothing else uses. What an atom had replaced becomes current again, or
   * moves on to the atom that replaced it. Returns how many atoms went, and adds their claims to `said`.
   */
  forget(ids: string[], said?: Set<string>): number {
    let deleted = 0;
    for (const c of said ? this.claims(ids) : []) said!.add(c);
    const names = new Set<number>();
    const cores = new Set<string>();
    const contexts = new Set<number>();
    for (const id of ids) {
      const row = this.rows("SELECT core_id, context_id, superseded_by FROM atoms WHERE id = ?", id)[0];
      if (!row) continue;
      for (const r of this.rows("SELECT DISTINCT vocab_id AS v FROM atom_values WHERE atom_id = ? AND vocab_id IS NOT NULL", id)) names.add(Number(r.v));
      if (row.core_id !== null) cores.add(String(row.core_id));
      if (row.context_id !== null) contexts.add(Number(row.context_id));
      const next = row.superseded_by !== null && this.scopeOf(String(row.superseded_by)) !== null ? String(row.superseded_by) : null;
      for (const p of this.rows("SELECT id, valid_from, valid_to, own_end FROM atoms WHERE superseded_by = ?", id)) {
        // The end the replacement gave it moves or is lifted; an end it had on its own counts again.
        if (next !== null) {
          const nextAt = Number(this.rows("SELECT COALESCE(valid_from, occurred_at) AS at FROM atoms WHERE id = ?", next)[0]!.at);
          const end = p.valid_to === null ? null : earlierEnd(num(p.own_end), closeValidity(num(p.valid_from), nextAt, nextAt));
          this.sql.exec("UPDATE atoms SET superseded_by = ?, valid_to = ? WHERE id = ?", next, end, String(p.id));
          continue;
        }
        this.sql.exec("UPDATE atoms SET state = 'active', superseded_by = NULL, expired_at = NULL, valid_to = own_end, own_end = NULL WHERE id = ?", String(p.id));
      }
      this.sql.exec("DELETE FROM atoms WHERE id = ?", id);
      this.dropJournal(id);
      deleted++;
    }
    for (const core of cores) {
      if (this.rows("SELECT 1 AS x FROM atoms WHERE core_id = ? LIMIT 1", core).length) {
        this.replay(core);
        continue;
      }
      this.sql.exec("DELETE FROM core_flips WHERE core_id = ?", core);
      this.sql.exec("DELETE FROM cores WHERE id = ?", core);
    }
    for (const c of contexts) this.sql.exec("DELETE FROM contexts WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM atoms WHERE context_id = ?1)", c);
    for (const n of names) {
      const used = this.rows(
        `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM atom_values WHERE vocab_id = ?1)
           OR EXISTS (SELECT 1 FROM cores WHERE subject = ?1 OR predicate = ?1 OR object = ?1)
           OR EXISTS (SELECT 1 FROM core_flips WHERE from_object = ?1 OR to_object = ?1)`,
        n,
      ).length;
      if (!used) this.sql.exec("DELETE FROM vocab WHERE id = ?1 OR canonical = ?1", n);
    }
    return deleted;
  }

  // -------------------------------------------------------------- export

  /** One page of atoms with their fields and links, for the export. `mayRead` decides on scopes, also for the far end of a link. */
  page(after: number, limit: number, mayRead: (scope: string) => boolean) {
    const rows = this.rows("SELECT * FROM atoms WHERE seq > ? ORDER BY seq LIMIT ?", after, limit);
    return { atoms: this.whole(rows.filter((a) => mayRead(String(a.scope))), mayRead), next: rows.length ? String(rows[rows.length - 1]!.seq) : null };
  }

  /** One atom with everything it is linked to in both directions, or null when it is not there for this reader. */
  detail(id: string, mayRead: (scope: string) => boolean) {
    const row = this.rows("SELECT * FROM atoms WHERE id = ?", id)[0];
    if (!row || !mayRead(String(row.scope))) return null;
    const linked = this.rows(
      `SELECT x.src, x.rel, x.id, COALESCE(a.scope, i.scope, e.scope) AS scope, COALESCE(a.claim, i.content, e.preview) AS label, COALESCE(a.state, i.status) AS status,
              CASE WHEN a.id IS NOT NULL THEN 'atom' WHEN i.id IS NOT NULL THEN 'note' ELSE 'episode' END AS type
       FROM (SELECT src, rel, created_at AS at, CASE WHEN src = ?1 THEN dst ELSE src END AS id FROM atom_links WHERE src = ?1 OR dst = ?1
             UNION SELECT ?1, 'source', recorded_at, episode_id FROM atoms WHERE id = ?1 AND episode_id IS NOT NULL
             UNION SELECT ?1, 'replaced_by', expired_at, superseded_by FROM atoms WHERE id = ?1 AND superseded_by IS NOT NULL
             UNION SELECT ?1, 'replaces', expired_at, id FROM atoms WHERE superseded_by = ?1) x
       LEFT JOIN atoms a ON a.id = x.id LEFT JOIN items i ON i.id = x.id LEFT JOIN episodes e ON e.id = x.id ORDER BY x.at, x.id LIMIT 60`,
      id,
    )
      // What this reader may not see is left out, not hinted at.
      .filter((l) => l.scope !== null && mayRead(String(l.scope)))
      .map((l) => ({ id: String(l.id), rel: String(l.rel), direction: l.src === id ? "out" : "in", type: String(l.type), label: String(l.label ?? "").slice(0, 240), scope: String(l.scope), status: l.status === null ? null : String(l.status) }));
    return { ...this.whole([row], mayRead)[0]!, linked };
  }

  /** Atoms with their fields and links. */
  private whole(readable: Row[], mayRead: (scope: string) => boolean) {
    const ids = JSON.stringify(readable.map((a) => String(a.id)));
    const fields = new Map<string, Record<string, unknown[]>>();
    for (const v of this.rows(
      `SELECT x.atom_id, x.field, x.num, x.text, v.text AS name FROM atom_values x LEFT JOIN vocab v ON v.id = x.vocab_id
       WHERE x.atom_id IN (SELECT value FROM json_each(?)) AND x.field NOT IN ('holder', 'machine', 'agent', '${REASONS_SAID}', '${REASONS_FROM}') ORDER BY x.atom_id, x.field, x.pos`,
      ids,
    )) {
      const own = fields.get(String(v.atom_id)) ?? {};
      fields.set(String(v.atom_id), own);
      // A reference has a type and an id, everything else is one value.
      (own[String(v.field)] ??= []).push(v.text !== null && v.name !== null ? { type: v.name, id: v.text } : (v.name ?? v.text ?? v.num));
    }
    const links = new Map<string, { to: string; rel: string; setBy: string }[]>();
    for (const l of this.rows(
      `SELECT l.src, l.dst, l.rel, l.set_by, COALESCE(a.scope, i.scope, e.scope) AS scope FROM atom_links l
       LEFT JOIN atoms a ON a.id = l.dst LEFT JOIN items i ON i.id = l.dst LEFT JOIN episodes e ON e.id = l.dst
       WHERE l.src IN (SELECT value FROM json_each(?)) ORDER BY l.src, l.created_at, l.dst`,
      ids,
    )) {
      if (l.scope === null || !mayRead(String(l.scope))) continue;
      links.set(String(l.src), [...(links.get(String(l.src)) ?? []), { to: String(l.dst), rel: String(l.rel), setBy: String(l.set_by) }]);
    }
    const when = (v: SqlStorageValue | undefined) => (v === null || v === undefined ? null : new Date(Number(v)).toISOString());
    const text = (v: SqlStorageValue | undefined) => (v === null || v === undefined ? null : String(v));
    return readable.map((a) => ({
      id: String(a.id), scope: String(a.scope), claim: String(a.claim), mode: String(a.mode), holder: String(a.holder), saidBy: String(a.said_by), sourceKind: String(a.source_kind),
      trust: String(a.trust), sensitivity: String(a.sensitivity), sphere: String(a.sphere), machine: text(a.machine), state: String(a.state), supersededBy: text(a.superseded_by),
      occurredAt: when(a.occurred_at), precision: String(a.precision), validFrom: when(a.valid_from), validTo: when(a.valid_to), recordedAt: when(a.recorded_at), expiredAt: when(a.expired_at),
      episode: text(a.episode_id), session: text(a.session), client: String(a.client_id), agent: String(a.agent), provider: String(a.provider), producer: String(a.producer), model: text(a.model),
      confirmations: Number(a.confirmations), accessCount: Number(a.access_count), importance: Number(a.importance), registry: String(a.registry), fields: fields.get(String(a.id)) ?? {}, links: links.get(String(a.id)) ?? [],
    }));
  }

  /**
   * What the write chain covers of an atom (CHAIN_FIELDS). The names are the entries it was written with,
   * so folding spellings together later changes no leaf.
   */
  chained(id: string): Row | null {
    const row = this.rows("SELECT * FROM atoms WHERE id = ?", id)[0];
    if (!row) return null;
    const values = this.rows("SELECT x.field, x.pos, v.text AS name, x.num, x.text FROM atom_values x LEFT JOIN vocab v ON v.id = x.vocab_id WHERE x.atom_id = ? ORDER BY x.field, x.pos", id);
    return { ...row, fields: JSON.stringify(values.map((v) => [v.field, v.pos, v.name, v.num, v.text])) };
  }

  /** The registries atoms were written under. */
  registries(): { version: string; registry: unknown }[] {
    return this.rows("SELECT version, json FROM atom_registry ORDER BY created_at, version").map((r) => ({ version: String(r.version), registry: JSON.parse(String(r.json)) as unknown }));
  }

  // -------------------------------------------------------------- vectors

  /** Atoms without vectors yet, with the two texts that get one. One that recall never tells gets none: 2 sets it aside. */
  unembedded(limit: number, by: WrittenBy | null = null, ids: string[] | null = null): { id: string; claim: string; frame: string | null }[] {
    this.sql.exec(`UPDATE atoms AS a SET embedded = 2 WHERE a.embedded = 0 AND NOT ${telling("a")}`);
    return this.rows(
      `SELECT id, claim FROM atoms WHERE ${UNEMBEDDED} AND (?4 IS NULL OR id IN (SELECT value FROM json_each(?4))) ORDER BY seq LIMIT ?5`,
      by?.client ?? null, by?.since ?? 0, JSON.stringify(by?.scopes ?? []), ids && JSON.stringify(ids), limit,
    ).map((a) => {
      const parts = this.rows(
        `SELECT v.text FROM atom_values x JOIN vocab v ON v.id = x.vocab_id WHERE x.atom_id = ? AND x.field IN ('subject', 'predicate', 'object')
         ORDER BY CASE x.field WHEN 'subject' THEN 0 WHEN 'predicate' THEN 1 ELSE 2 END`,
        String(a.id),
      );
      return { id: String(a.id), claim: String(a.claim), frame: parts.length ? parts.map((p) => String(p.text)).join(" · ") : null };
    });
  }

  /** How many texts of atoms wait for a vector: the claim of each, and its frame when it has one. */
  unembeddedTexts(by: WrittenBy | null): number {
    const [row] = this.rows(
      `SELECT COUNT(*) + COALESCE(SUM(EXISTS (SELECT 1 FROM atom_values x WHERE x.atom_id = a.id AND x.field IN ('subject', 'predicate', 'object') AND x.vocab_id IS NOT NULL)), 0) AS n
       FROM atoms a WHERE ${UNEMBEDDED} AND ${telling("a")}`,
      by?.client ?? null, by?.since ?? 0, JSON.stringify(by?.scopes ?? []),
    );
    return Number(row?.n ?? 0);
  }

  /** Keeps an atom's vectors, unless it was forgotten meanwhile. */
  saveVectors(id: string, model: string, claim: number[], frame: number[] | null): void {
    if (this.scopeOf(id) === null) return;
    this.sql.exec("INSERT OR REPLACE INTO atom_vectors (atom_id, model, claim, frame) VALUES (?, ?, ?, ?)", id, model, encodeInt8(claim), frame ? encodeInt8(frame) : null);
    this.sql.exec("UPDATE atoms SET embedded = 1 WHERE id = ?", id);
  }

  /** For another embedding model: vectors of two models cannot be compared, so all are made again. */
  dropVectors(): void {
    this.sql.exec("UPDATE atoms SET embedded = 0 WHERE embedded = 1");
    this.sql.exec("DELETE FROM atom_vectors");
  }
}

/** Condition on atoms without vectors, for one connection or, with ?1 NULL, for all. Bind ?1 client, ?2 since, ?3 scopes. */
const UNEMBEDDED = "embedded = 0 AND (?1 IS NULL OR (client_id = ?1 AND recorded_at >= ?2 AND scope IN (SELECT value FROM json_each(?3))))";

/** What one connection wrote since a point in time, in the scopes it may read. */
export interface WrittenBy {
  client: string;
  since: number;
  scopes: string[];
}

/** The side a claim takes: its valence, or for something that happened how it turned out. */
function poleOf(mode: string, values: AtomValue[]): string | null {
  const valence = values.find((v) => v.field === "valence");
  if (valence?.kind === "number" && valence.num !== 0) return valence.num > 0 ? "+" : "-";
  const outcome = values.find((v) => v.field === "outcome");
  if (!STANCES.has(mode) && outcome?.kind === "name") return outcome.text === "success" ? "+" : outcome.text === "failure" ? "-" : null;
  return null;
}
