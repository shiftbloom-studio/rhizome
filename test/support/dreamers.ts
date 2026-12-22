// SPDX-License-Identifier: MIT
// Shared by the dreamer tests: two worlds that get the same input and the same
// model answers, one on the instance's own model and one through thoughts, and a
// picture of memory that can be compared between them.
import type { DatabaseSync } from "node:sqlite";
import { MemoryObject } from "../../src/memory-object";
import type { Client } from "../../src/scopes";
import { EXTRACTION_PROMPT } from "../../src/intel";
import { DREAMER_EXTRACTION_PROMPT, EXAM_CASES, dreamerMark, examAsked, type ExchangeRequest, type ExchangeResponse, type WireThought } from "../../src/thoughts";
import { fakeEnv, fakeState } from "./fake-do";

export const GRANTS = { read: ["profile", "project:*", "agent:self"], write: ["profile", "project:*", "agent:self"] };
export const agent: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: GRANTS };
export const thinker: Client = { id: "c9", userId: "u1", name: "dreamer", agent: "dreamer", provider: "local", grants: { read: [], write: [], compute: true } };

export type Script = (system: string, user: string) => string;

export interface World {
  mo: MemoryObject;
  db: DatabaseSync;
  /** The object's variables: change one to switch a mode mid-test. */
  env: Record<string, unknown>;
  /** Times the object set its alarm to, in order. */
  alarms: number[];
  /** Models the instance called itself, in order. */
  calls: string[];
  /** Chat calls the instance made itself (not embeddings, not rerank). */
  chats: () => number;
}

export function world(script: Script, env: Record<string, string> = {}): World {
  const s = fakeState();
  const fake = fakeEnv((_model, system, user) => script(system, user));
  const chat: string[] = [];
  const run = fake.env.AI.run;
  fake.env.AI.run = async (model, input) => {
    if (input.messages) chat.push(model);
    return run(model, input);
  };
  const alarms: number[] = [];
  const set = s.state.storage.setAlarm;
  s.state.storage.setAlarm = async (t: number) => {
    alarms.push(t);
    return set(t);
  };
  const vars = { ...fake.env, ...env } as Record<string, unknown>;
  const mo = new MemoryObject(s.state as never, vars as never);
  return { mo, db: s.db, env: vars, alarms, calls: fake.calls, chats: () => chat.length };
}

export const DREAMER = { id: "dr_test0001", name: "box", version: "0.1.0", model: "test.gguf", context: 32_768, capacity: 1, tokensPerSecond: 40 };

/** A dreamer that already passed its exam for its model, so tests of the jobs need not sit it. */
export function examined(db: DatabaseSync, dreamer: { id: string; name: string; model: string | null; version?: string | null } = DREAMER, classes: Record<string, boolean> = {}, atoms = false): void {
  const all = { extract: true, records: true, reflect: true, settle: true, entities: true, dream: true, ...classes };
  const passed = Object.values(all).filter(Boolean).length;
  // Results are kept per model and version of the dreamer.
  const exam = { [dreamerMark(dreamer.model, dreamer.version)]: { state: passed === 6 ? "passed" : passed ? "partial" : "failed", classes: all, atoms, asked: examAsked() } };
  db.prepare(
    `INSERT INTO dreamers (id, client_id, name, model, version, context, exam, exam_model, first_seen, last_seen) VALUES (?, 'c9', ?, ?, ?, 32768, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET exam = excluded.exam, exam_model = excluded.exam_model, version = excluded.version, last_seen = excluded.last_seen`,
  ).run(dreamer.id, dreamer.name, dreamer.model, dreamer.version ?? null, JSON.stringify(exam), dreamer.model, Date.now(), Date.now());
}

/** Compare function for sorting strings: a sort without one orders by UTF-16 code units, which is rarely what is meant. */
export const byText = (a: unknown, b: unknown): number => String(a ?? "").localeCompare(String(b ?? ""));

/** True for the extraction prompt, the instance's own or the one a dreamer is given (it carries one more rule). */
export const isExtraction = (system: string): boolean => system.startsWith(EXTRACTION_PROMPT) || system.startsWith(DREAMER_EXTRACTION_PROMPT);

export const ask = (over: Partial<ExchangeRequest> = {}, dreamer = DREAMER): ExchangeRequest => ({ dreamer, results: [], working: [], want: 1, leaving: false, ...over });

/** Answers that pass every exam question. */
export const EXAM_ANSWERS: Record<string, string> = {
  "extract.facts": JSON.stringify({
    facts: [
      { statement: "The user moved from Berlin to Lisbon in March 2026.", kind: "fact", scope: "profile", trust: "user_explicit", valid_from: "2026-03-13", valid_to: null, relation: "new", related: null, entities: ["Lisbon"] },
      { statement: "The user wants short answers.", kind: "preference", scope: "profile", trust: "user_explicit", valid_from: null, valid_to: null, relation: "new", related: null, entities: [] },
    ],
    entities: [{ name: "Lisbon", type: "place" }],
  }),
  "extract.none": JSON.stringify({ facts: [], entities: [] }),
  "extract.events": JSON.stringify({
    facts: [
      { statement: "The user paid 80 euros at the vet for the cat's yearly check-up on 2026-03-19.", kind: "fact", scope: "profile", trust: "user_explicit", valid_from: "2026-03-19", valid_to: null, relation: "new", related: null, entities: [] },
      { statement: "The user handed in chapter 3 of the thesis on 2026-03-16.", kind: "fact", scope: "profile", trust: "user_explicit", valid_from: "2026-03-16", valid_to: null, relation: "new", related: null, entities: [] },
    ],
    entities: [],
  }),
  "extract.atoms": JSON.stringify({
    facts: [
      { statement: "The user chose Postgres for the booking app because they know it well.", kind: "decision", scope: "project", trust: "user_explicit", valid_from: null, valid_to: null, relation: "new", related: null, entities: ["Postgres"],
        atom: { user_quote: "Let's use Postgres for the booking app, I know it well", mode: "decision", frame: { subject: "booking app", predicate: "uses", object: "Postgres" } } },
    ],
    entities: [{ name: "Postgres", type: "tool" }],
  }),
  "extract.resolve": JSON.stringify({ results: [{ pair: 0, relation: "update" }, { pair: 1, relation: "same" }, { pair: 2, relation: "new" }] }),
  records: JSON.stringify({ r: [[0, "event", "wedding", ["celebration"], null, null, "2025-06-14"], [1, "event", "bike repair", ["expense"], 120, "EUR", null], [2, "preference", "drink", [], null, null, null]] }),
  reflect: "## Rules\n- Never force-push to a shared branch.\n- Every project is under the AGPL.\n## Style\n- Short replies that lead with the result.\n- New code in TypeScript.\n## Facts\n- Lives in Lisbon.",
  settle: JSON.stringify({ results: [{ pair: 0, verdict: "newer" }, { pair: 1, verdict: "both" }] }),
  entities: JSON.stringify({ notes: [{ note: 0, entities: [{ name: "rhizome", type: "project" }, { name: "Cloudflare Workers", type: "tool" }] }, { note: 1, entities: [] }, { note: 2, entities: [{ name: "Anna", type: "person" }, { name: "GitHub", type: "org" }] }] }),
  dream: JSON.stringify({ merge: [{ keep: 0, drop: [1] }], supersede: [{ old: 2, new: 3 }], rewrite: [], kind: [], rollups: [] }),
};

/** Answers an exam question by its text; undefined for anything else. */
export function examAnswer(t: { system: string; user: string }, answers = EXAM_ANSWERS): string | undefined {
  const c = EXAM_CASES.find((x) => x.system === t.system && x.user === t.user);
  return c ? answers[c.name] : undefined;
}

export interface Drive {
  /** Thoughts handed out, in order. */
  thoughts: WireThought[];
  /** Exchange answers, in order. */
  answers: ExchangeResponse[];
}

/** A dreamer across several calls of play: who it is now, and how many thoughts it has taken. */
export interface Session {
  dreamer: typeof DREAMER;
  taken: number;
}

export interface Play {
  session?: Session;
  max?: number;
  want?: number;
  /** The dreamer takes its nth thought (from 0) and is never heard of again. */
  vanishAt?: number;
  /** Runs when it vanishes, e.g. to let its lease run out. */
  onVanish?: () => void;
  /** Who goes on after it. */
  takeover?: typeof DREAMER;
}

/**
 * Plays a dreamer until nothing is left: takes thoughts, answers them from the script and
 * hands them in with the next call. `tick` runs between exchanges (time, alarms).
 */
export async function play(w: World, script: Script, tick: () => Promise<void>, opts: Play = {}): Promise<Drive> {
  const out: Drive = { thoughts: [], answers: [] };
  const session = opts.session ?? { dreamer: DREAMER, taken: 0 };
  let results: ExchangeRequest["results"] = [];
  let quiet = 0;
  for (let i = 0; i < (opts.max ?? 300) && quiet < 3; i++) {
    await tick();
    const res = await w.mo.exchange(thinker, ask({ results, want: opts.want ?? 1 }, session.dreamer));
    out.answers.push(res);
    out.thoughts.push(...res.thoughts);
    quiet = res.thoughts.length || results.length ? 0 : quiet + 1;
    results = [];
    for (const t of res.thoughts) {
      if (session.taken++ === opts.vanishAt) {
        opts.onVanish?.();
        session.dreamer = opts.takeover ?? session.dreamer;
        results = [];
        break;
      }
      results.push({ id: t.id, text: script(t.system, t.user), usage: { prompt_tokens: 10, completion_tokens: 5, ms: 1 } });
    }
  }
  return out;
}

const all = (db: DatabaseSync, q: string) => db.prepare(q).all() as Record<string, unknown>[];

/**
 * Memory as a comparable value: ids become the text they stand for, wall-clock columns
 * are left out, everything else (notes, edges, entities, records, blocks, the activity
 * log, the dreaming walk) is in.
 */
export function picture(db: DatabaseSync, opts: { importance?: boolean; validity?: boolean } = {}): Record<string, unknown> {
  const label = new Map<string, string>();
  const seen = new Map<string, number>();
  const name = (id: string, text: string) => {
    const n = seen.get(text) ?? 0;
    seen.set(text, n + 1);
    label.set(id, n ? `${text} #${n}` : text);
  };
  for (const e of all(db, "SELECT id, preview FROM episodes ORDER BY rowid")) name(String(e.id), `episode: ${e.preview}`);
  for (const i of all(db, "SELECT id, kind, content FROM items ORDER BY rowid")) name(String(i.id), `${i.kind}: ${i.content}`);
  for (const e of all(db, "SELECT id, key FROM entities ORDER BY rowid")) name(String(e.id), `entity: ${e.key}`);
  const of = (id: unknown) => (id == null ? null : (label.get(String(id)) ?? `? ${id}`));
  const ids = [...label.keys()].sort((a, b) => b.length - a.length);
  const text = (s: unknown) => {
    let out = String(s ?? "");
    for (const id of ids) out = out.split(id).join(`<${label.get(id)}>`);
    return out;
  };
  const sorted = <T>(rows: T[]) => rows.map((r) => JSON.stringify(r)).sort(byText);
  // Who did the thinking is the one thing that differs between the two worlds: what a dreamer's
  // answer wrote names the dreamer's model, the rest the instance's setting.
  const model = (m: unknown) => (m == null ? null : String(m).endsWith("#failed") ? "(model)#failed" : "(model)");
  const named = (s: string) => s.replace(/,?"model":"[^"]*"/g, "");
  const state = all(db, "SELECT value FROM meta WHERE key = 'dream_state'")[0];
  const walk = state ? (JSON.parse(String(state.value)) as Record<string, unknown>) : null;
  return {
    items: sorted(
      all(db, "SELECT * FROM items ORDER BY rowid").map((i) => ({
        is: of(i.id), scope: i.scope, kind: i.note_kind, trust: i.trust, agent: i.agent, provider: i.provider, model: model(i.model), tEvent: i.t_event,
        status: i.status, origin: i.origin, confirmations: i.confirmations, by: of(i.superseded_by), ...(opts.validity === false ? {} : { from: i.valid_from, to: i.valid_to }),
        episode: of(i.episode_id), ...(opts.importance && i.status !== "superseded" ? { importance: Math.round(Number(i.importance) * 1e6) / 1e6 } : {}),
      })),
    ),
    links: sorted(all(db, "SELECT src, dst, kind, weight FROM links").map((l) => [of(l.src), l.kind, of(l.dst), l.weight])),
    entities: sorted(all(db, "SELECT key, name, type, mentions FROM entities")),
    mentions: sorted(all(db, "SELECT ref, entity_id FROM mentions").map((m) => [of(m.ref), of(m.entity_id)])),
    records: sorted(all(db, "SELECT * FROM records").map((r) => ({ of: of(r.item_id), type: r.type, category: r.category, tags: r.tags, quantity: r.quantity, unit: r.unit, at: r.occurred_at, model: model(r.model) }))),
    tags: sorted(all(db, "SELECT label, item_id FROM record_tags").map((t) => [t.label, of(t.item_id)])),
    blocks: sorted(all(db, "SELECT scope, label, value, version, updated_by FROM blocks")),
    held: sorted(all(db, "SELECT item_id, from_scope, to_scope, via FROM promotions").map((h) => [of(h.item_id), h.from_scope, h.to_scope, h.via])),
    // Without the tokens of a dream run: only the instance's own model has a cost to count.
    audit: all(db, "SELECT client_id, action, detail FROM audit WHERE client_id LIKE 'system:%' ORDER BY seq").map((a) => `${a.client_id} ${a.action} ${named(text(a.detail)).replace(/,"tokens_in":\d+,"tokens_out":\d+/, "")}`),
    walk: walk && { id: of(walk.id), visited: (walk.visited as string[]).map(of), passes: walk.passes, done: walk.doneAt !== undefined, retry: walk.retry ? text(JSON.stringify(walk.retry)) : null, skipped: ((walk.skipped as string[]) ?? []).map(of) },
    late: text(all(db, "SELECT value FROM meta WHERE key = 'dream_late'")[0]?.value ?? ""),
    digests: sorted(all(db, "SELECT key, value FROM meta WHERE key LIKE 'digest:%'")),
    unsure: Object.keys(JSON.parse(String(all(db, "SELECT value FROM meta WHERE key = 'dispute_unsure'")[0]?.value ?? "{}"))).map((k) => k.split("|").map(of).sort(byText).join(" | ")).sort(byText),
    kept: all(db, "SELECT key FROM meta WHERE key LIKE 'extraction:%'").length,
    jobs: sorted(all(db, "SELECT kind, ref FROM jobs").map((j) => [j.kind, text(j.ref)])),
    thoughts: all(db, "SELECT class, state FROM thoughts WHERE class != 'exam'"),
  };
}
