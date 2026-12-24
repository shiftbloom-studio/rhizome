// SPDX-License-Identifier: MIT
//
// Dreamers: generative work done on the person's own machine. A dreamer is a small
// program that runs a local model, asks the memory what it wants thought about,
// and hands the answers back (docs/dreamers.md).
//
// A thought is one model call the memory wants done. Its key is a hash of the
// whole call, so an answer can only ever be read by the exact prompt that asked
// for it. Everything here is pure: the mode, the key, the wire format of an
// exchange and the exam a new dreamer sits. src/memory-object.ts stores thoughts
// and runs the jobs that wait for them; src/compute.ts is the HTTP side.

import { BACKFILL_HEAD } from "./atom-backfill";
import { RELATE_PROMPT } from "./atom-relations";
import { ATOM_EXTRACTION_TOKENS, atomExtractionPrompt, atomOf, typedWords } from "./atom-extract";
import { DEFAULT_REGISTRY, effectiveRegistry } from "./atoms";
import { DREAM_PROMPT, dreamInput, planDream, type DreamNote } from "./dreaming";
import { modelsOff } from "./env";
import { sha256Hex } from "./ids";
import {
  DISPUTE_PROMPT,
  EXTRACTION_PROMPT,
  NOTE_ENTITIES_PROMPT,
  PROFILE_PROMPT,
  PROJECT_PROMPT,
  RESOLVER_PROMPT,
  entityKey,
  parseJsonObject,
  validateExtraction,
  validateNoteEntities,
  validateRelations,
  validateVerdicts,
} from "./intel";
import { RECORDS_PROMPT, recordsInput, validateRecords } from "./records";

export type DreamersMode = "off" | "on" | "only";

/** DREAMERS: unset or anything else than "on" and "only" is off. */
export function dreamersMode(env: { DREAMERS?: string; MODELS?: string; INGESTION?: string }): DreamersMode {
  // MODELS=off: a dreamer runs a model too, so there are none.
  if (modelsOff(env)) return "off";
  const v = (env.DREAMERS ?? "").trim().toLowerCase();
  // Without dreamers nobody could read what INGESTION=dreamer leaves to them.
  return v === "on" || v === "only" ? v : ingestionByDreamer(env) ? "on" : "off";
}

/** INGESTION=dreamer: what comes in is read, filed and embedded by dreamers alone (Env.INGESTION). */
export function ingestionByDreamer(env: { INGESTION?: string; MODELS?: string }): boolean {
  return !modelsOff(env) && (env.INGESTION ?? "").trim().toLowerCase() === "dreamer";
}

/** Hours a thought waits for a dreamer in "on" mode before the instance's own model answers it. */
export function patienceMs(env: { DREAMER_PATIENCE_HOURS?: string }): number {
  const hours = Number(env.DREAMER_PATIENCE_HOURS ?? 24);
  return (Number.isFinite(hours) && hours >= 0 ? hours : 24) * 3_600_000;
}

export const PROTOCOL = 1;
export const MAX_WANT = 8;
export const LEASE_SECONDS = 900;
/**
 * How long one hand-out of a thought can be kept alive with `working`, counted from the moment
 * it was handed out. After that the lease is neither renewed nor taken up again, and the work
 * goes to whoever asks next. Four lease times, one hour. A machine without a GPU that writes
 * 3000 tokens at two tokens a second needs 25 minutes for the answer and some more to read a
 * long prompt: an hour leaves it about twice that. And a dreamer whose model server hangs while
 * its loop goes on holds a scope, a reflection or a dream pass for an hour, not for ever.
 */
export const MAX_HOLD_SECONDS = 4 * LEASE_SECONDS;
export const MAX_RESULT_BYTES = 200_000;
export const MAX_RESULTS = 16;
/** Ids a dreamer may list as still being thought about. */
export const MAX_WORKING = 64;
/** Largest exchange body: every result at its limit, plus room for the rest. */
export const MAX_EXCHANGE_BYTES = MAX_RESULTS * MAX_RESULT_BYTES + 64 * 1024;
/** An exchange runs jobs for about this long before it answers. */
export const PUMP_MS = 8_000;
/**
 * Thoughts of one job that may go to waste in a row before the job fails the normal way. Most
 * calls are pinned (MemoryObject.asked), so what other jobs write no longer changes a prompt.
 * What is left: a note that a pinned prompt showed moved, so the call has to be asked again
 * (a dream neighbourhood, a digest), and the "answer again" follow-up of an answer that could
 * not be used. A job whose notes are rewritten under it again and again stops here.
 */
export const MAX_VOIDED = 5;
/**
 * Tries of one job whose dreamer answers could not be used (no valid JSON twice, or a thought
 * the dreamer could not do) before the job stops asking the same models. A model at
 * temperature 0 gives the same answer to the same question, so each further try asks at a
 * higher temperature (RETRY_TEMPERATURES); the temperature is part of a thought and of its
 * key. After the last try the job waits for a dreamer with another model or version.
 */
export const DREAMER_TRIES = 3;
export const RETRY_TEMPERATURES = [0.3, 0.6];
/** Failures that are the answer's fault, not the instance's (an embedding outage is not). */
export const UNUSABLE_ANSWER = /model output invalid twice|could not be done by the dreamer/;
/** What did the thinking: a dreamer's model and the version of the dreamer program. */
export const dreamerMark = (model: unknown, version: unknown): string => `${model ?? ""}@${version ?? ""}`;
/** The refusal of an exchange that names a dreamer id another key of the person uses (403). */
export const OTHER_KEY = "this dreamer id belongs to another key";
/** A dreamer that has not been seen for this long is forgotten, so its person is served by the instance again. */
export const DREAMER_TTL_MS = 30 * 86_400_000;
/**
 * How long a dreamer whose exam is still open counts as there. Two lease times: a dreamer that
 * is at work calls at least once per lease, to hand in an answer or to renew, and polls every
 * few seconds otherwise, so after two leases without a call it has gone.
 */
export const EXAM_PRESENT_MS = 2 * LEASE_SECONDS * 1000;

export const WORK_CLASSES = ["extract", "records", "reflect", "settle", "entities", "dream"] as const;
export type WorkClass = (typeof WORK_CLASSES)[number];
/** The work on what comes in, which INGESTION=dreamer keeps away from the instance's own models: classes of thoughts, and kinds of jobs. */
export const INGESTION_CLASSES: readonly WorkClass[] = ["extract", "records"];
export const INGESTION_JOBS: readonly string[] = ["extract", "type", "backfill", "embed"];
export type ThoughtClass = WorkClass | "exam";

/** Lower first: what keeps memory fresh goes before dreaming, which never really ends. */
export const PRIORITY: Record<ThoughtClass, number> = { exam: 1, extract: 2, records: 3, reflect: 4, settle: 4, entities: 5, dream: 6 };

/**
 * The extraction prompt a dreamer is given: the instance's own (src/intel.ts) with one more
 * rule. A small local model reads an expense or a finished chapter as a one-off task detail
 * and returns nothing for it when no related memory is shown; the rule says that such things
 * are facts. It is for dreamers only. The instance's own model keeps its prompt as it is in
 * every mode: nobody measured what the rule does to it, and the extraction benchmark replays
 * that model's answers from a cache keyed by the prompt.
 */
const EVENTS_RULE =
  " What happened in the person's life is a fact about their world when it comes with a date or an amount (a purchase, an expense, a visit, a trip, a deadline, a milestone reached): keep it, with the amount and the date. Chatter about the task at hand still gives nothing.";
const EVENTS_RULE_AFTER = 'Small talk, greetings and one-off task details give {"facts":[],"entities":[]}.';
export const DREAMER_EXTRACTION_PROMPT = EXTRACTION_PROMPT.replace(EVENTS_RULE_AFTER, EVENTS_RULE_AFTER + EVENTS_RULE);

/**
 * Calls a dreamer answers without thinking, and the room their answers get. Measured on a
 * 9B model, the comparison of an extraction (the resolver) wrote about 1 700 tokens of which
 * 98 % were reasoning; without it, it decided the same in half a second. Its answer is one
 * verdict per pair for at most 12 facts. The instance's own model keeps its calls as they
 * are in every mode; nobody measured what the change does to it.
 *
 * Filing records is not here, although 82 % of what it wrote was reasoning. Measured without
 * thinking, one records thought in 18 ran into its token limit and left its 20 notes without
 * a record, and the same conversations were filed more coarsely (twice the categories, half
 * the tags, fewer dates). A records thought goes to a dreamer as the instance's own model
 * is called.
 */
const RESOLVER_TOKENS = 400;
const DREAMER_CALLS = new Map<string, number>([[RESOLVER_PROMPT, RESOLVER_TOKENS]]);

/** A call of a job as a dreamer is asked it: for the calls above without thinking and with fewer tokens, else unchanged. */
export function callForDreamer<T extends { thinking: boolean }>(system: string, maxTokens: number, extra: T): { maxTokens: number; extra: T } {
  const room = DREAMER_CALLS.get(system);
  return room === undefined ? { maxTokens, extra } : { maxTokens: room, extra: { ...extra, thinking: false } };
}

/** The system prompt a thought carries for a call of a job: the dreamer's variant where there is one. */
export function promptForDreamer(system: string): string {
  return system.startsWith(EXTRACTION_PROMPT) ? DREAMER_EXTRACTION_PROMPT + system.slice(EXTRACTION_PROMPT.length) : system;
}

/** Whether the call asks for the fields of atoms, with facts (src/atom-extract.ts) or for older notes (src/atom-backfill.ts). Only a dreamer that passed that question of the exam is given it. */
export function asksForAtoms(system: string): boolean {
  return [EXTRACTION_PROMPT, DREAMER_EXTRACTION_PROMPT, BACKFILL_HEAD].some((p) => system.length > p.length && system.startsWith(p));
}

const CLASS_OF_PROMPT = new Map<string, WorkClass>([
  [EXTRACTION_PROMPT, "extract"],
  [DREAMER_EXTRACTION_PROMPT, "extract"],
  [RESOLVER_PROMPT, "extract"],
  [RECORDS_PROMPT, "records"],
  [PROFILE_PROMPT, "reflect"],
  [PROJECT_PROMPT, "reflect"],
  [DISPUTE_PROMPT, "settle"],
  [NOTE_ENTITIES_PROMPT, "entities"],
  [DREAM_PROMPT, "dream"],
  [RELATE_PROMPT, "dream"],
]);

/** The class of a model call, from its system prompt. Null for a prompt no dreamer is asked. */
export function classOfPrompt(system: string): WorkClass | null {
  return CLASS_OF_PROMPT.get(system) ?? (system.startsWith(BACKFILL_HEAD) ? "dream" : asksForAtoms(system) ? "extract" : null);
}

/** How the answer is wanted: a JSON object as the whole answer, with or without reasoning. */
export interface ThoughtExtra {
  json: boolean;
  thinking: boolean;
  temperature: number;
  /** Set for a call that asks for the fields of atoms (`asksForAtoms`). */
  atoms?: true;
}

/** Content key of a call: the same call always has the same key, any other call another one. */
export function thoughtKey(cls: ThoughtClass, system: string, user: string, maxTokens: number, extra: ThoughtExtra): Promise<string> {
  const sorted = Object.fromEntries(Object.entries(extra).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return sha256Hex(JSON.stringify([cls, system, user, maxTokens, sorted]));
}

/** Rough size test: about three characters per token, plus the room the answer may take. */
export function fitsContext(chars: number, maxTokens: number, context: number | null): boolean {
  return context === null || Math.ceil(chars / 3) + maxTokens <= context;
}

/**
 * Thrown by a model call inside a job when its answer is not there yet. Not a failure:
 * the job is parked without using up a try and runs again from the top later.
 * `thought` is null when the job only has to run again: memory changed under it, or it
 * needs the instance's own model, which an exchange never calls.
 */
export class Waiting extends Error {
  constructor(
    readonly thought: string | null,
    readonly slot: number,
    /** True when the job waits for a dreamer's next visit and has not put its question yet. */
    readonly visit = false,
  ) {
    super(thought ? `waiting for thought ${thought}` : "waiting to run again");
    this.name = "Waiting";
  }
}

// ---------------------------------------------------------------- the wire

export interface DreamerInfo {
  id: string;
  name: string;
  version: string | null;
  model: string | null;
  context: number | null;
  capacity: number;
  tokensPerSecond: number | null;
}

export interface ThoughtResult {
  id: string;
  text?: string;
  error?: string;
  retry?: boolean;
  usage?: { prompt_tokens?: number; completion_tokens?: number; ms?: number };
}

export interface ExchangeRequest {
  dreamer: DreamerInfo;
  results: ThoughtResult[];
  working: string[];
  want: number;
  leaving: boolean;
  /** `retake_exam` on the wire: forget the exam result of this dreamer's model and version and sit it again. */
  retakeExam?: boolean;
}

export interface WireThought {
  id: string;
  class: ThoughtClass;
  system: string;
  user: string;
  max_tokens: number;
  temperature: number;
  json: boolean;
  thinking: boolean;
  lease_seconds: number;
}

export interface Effect {
  class: string;
  merged: number;
  superseded: number;
  rewritten: number;
  rollups: number;
  notes: number;
  records: number;
}

export interface ExamResult {
  state: "pending" | "passed" | "partial" | "failed";
  classes: Record<WorkClass, boolean>;
  /** Extractions may ask for the fields of atoms too. No class of its own: dreamers in use know the six. */
  atoms?: boolean;
  note?: string;
}

export interface ExchangeResponse {
  protocol: number;
  thoughts: WireThought[];
  ignored: string[];
  effects: Effect[];
  queue: { jobs_waiting: number; open: number; by_class: Record<string, number> };
  exam: ExamResult;
  poll_seconds: number;
  done: boolean;
  /** Texts that wait for a vector from outside (POST /v1/compute/vectors). Missing when the instance makes its own. */
  vectors?: number;
}

const bytes = (s: string) => new TextEncoder().encode(s).length;
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);

/** Checks an exchange body. Returns the request, or the status and message to answer with. */
export function parseExchange(raw: unknown): ExchangeRequest | { status: 400 | 409 | 413; error: string } {
  const bad = (error: string, status: 400 | 409 | 413 = 400) => ({ status, error });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("the body must be a JSON object");
  const b = raw as Record<string, unknown>;
  // Without a number it is a malformed body; 409 is for a protocol this instance does not speak.
  if (typeof b.protocol !== "number") return bad("protocol must be a number");
  if (b.protocol !== PROTOCOL) return bad("protocol", 409);
  const d = b.dreamer as Record<string, unknown> | undefined;
  if (!d || typeof d !== "object") return bad("dreamer is required");
  if (typeof d.id !== "string" || !/^[a-z0-9_-]{8,64}$/.test(d.id)) return bad("dreamer.id must be 8 to 64 characters of a-z, 0-9, _ and -");
  const name = typeof d.name === "string" ? d.name.replace(/[\u0000-\u001f<>]/g, "").trim() : "";
  if (!name || name.length > 64) return bad("dreamer.name must be 1 to 64 characters");
  const short = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const context = d.context === undefined || d.context === null ? null : Number(d.context);
  if (context !== null && (!Number.isInteger(context) || context < 1)) return bad("dreamer.context must be a positive integer");
  const capacity = d.capacity === undefined ? 1 : Number(d.capacity);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) return bad("dreamer.capacity must be an integer from 1 to 64");
  const tps = typeof d.tokens_per_second === "number" && Number.isFinite(d.tokens_per_second) && d.tokens_per_second >= 0 ? d.tokens_per_second : null;

  const list = b.results ?? [];
  if (!Array.isArray(list) || list.length > MAX_RESULTS) return bad(`results must be a list of at most ${MAX_RESULTS}`);
  const results: ThoughtResult[] = [];
  for (const r of list as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id || r.id.length > 64) return bad("each result needs an id");
    const usage = r.usage && typeof r.usage === "object" ? (r.usage as Record<string, unknown>) : {};
    if (typeof r.text === "string") {
      if (bytes(r.text) > MAX_RESULT_BYTES) return bad(`a result text is larger than ${MAX_RESULT_BYTES} bytes`, 413);
      results.push({ id: r.id, text: r.text, usage: { prompt_tokens: count(usage.prompt_tokens), completion_tokens: count(usage.completion_tokens), ms: count(usage.ms) } });
    } else if (typeof r.error === "string") results.push({ id: r.id, error: r.error.slice(0, 300), retry: r.retry === true });
    else return bad("each result needs a text or an error");
  }
  const working = b.working ?? [];
  if (!Array.isArray(working) || working.length > MAX_WORKING || working.some((w) => typeof w !== "string" || w.length > 64)) {
    return bad(`working must be a list of at most ${MAX_WORKING} thought ids`);
  }
  const want = b.want === undefined ? 0 : Number(b.want);
  if (!Number.isInteger(want) || want < 0 || want > MAX_WANT) return bad(`want must be an integer from 0 to ${MAX_WANT}`);
  return {
    dreamer: { id: d.id, name, version: short(d.version, 32), model: short(d.model, 200), context, capacity, tokensPerSecond: tps },
    results,
    working: working as string[],
    want,
    leaving: b.leaving === true,
    ...(b.retake_exam === true ? { retakeExam: true } : {}),
  };
}

// ---------------------------------------------------------------- the exam

/**
 * One exam question: a real system prompt with made-up input, and what a usable
 * answer must have. `grade` returns null for a pass, else the reason in a few words.
 */
export interface ExamCase {
  name: string;
  cls: WorkClass;
  system: string;
  user: string;
  maxTokens: number;
  json: boolean;
  thinking: boolean;
  /**
   * Raised by hand when the grading of a case changes while its question stays the same, so
   * that stored results are out of date and dreamers sit the exam again. Absent means 0.
   */
  rev?: number;
  /** Decides `atoms` of the result, not whether the class is passed. */
  atoms?: true;
  grade(text: string): string | null;
}

const EXAM_TIME = Date.UTC(2026, 2, 20, 10);
const episode = (messages: string) => {
  const when = new Date(EXAM_TIME);
  return (
    `Episode time: ${when.toISOString()} (${when.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })})\n` +
    `Agent: assistant (provider example)\nEpisode scope: profile\nMessages:\n${messages}`
  );
};
const day = (s: string) => Date.parse(`${s}T12:00:00Z`);
const tried = (fn: () => string | null): string | null => {
  try {
    return fn();
  } catch {
    return "the answer is not the JSON that was asked for";
  }
};

const EXAM_FIELDS = effectiveRegistry(DEFAULT_REGISTRY);
const EXAM_TALK = [
  { role: "user", content: "Let's use Postgres for the booking app, I know it well. And please, no meetings before ten." },
  { role: "assistant", content: "Fine, Postgres it is. I would also turn on daily backups, they cost next to nothing." },
];

const EXAM_RECORDS = [
  { content: "The user attended the wedding of Anna and Ben on 14 June 2025.", at: day("2025-06-20") },
  { content: "The user paid 120 EUR for a bike repair.", at: day("2025-09-02") },
  { content: "The user prefers tea over coffee.", at: day("2025-01-10") },
];

const EXAM_PROFILE = [
  ["(preference, user_explicit, confirmed 3x, 2025-05-01) The user wants short replies that lead with the result.", "short"],
  ["(decision, user_explicit, confirmed 2x, 2025-04-11) Every project of the user is licensed under the AGPL.", "agpl"],
  ["(preference, user_confirmed, confirmed 1x, 2025-03-02) The user writes new code in TypeScript.", "typescript"],
  ["(decision, user_explicit, confirmed 4x, 2025-06-19) Never force-push to a shared branch.", "force"],
  ["(fact, user_explicit, confirmed 1x, 2025-02-08) The user lives in Lisbon.", "lisbon"],
] as const;

const EXAM_DREAM: DreamNote[] = [
  { id: "e0", content: "The user attended the wedding of Anna and Ben.", kind: "fact", trust: "agent_inference", t: day("2025-06-14"), vec: [1, 0, 0] },
  { id: "e1", content: "User went to the wedding of Anna and Ben.", kind: "fact", trust: "agent_inference", t: day("2025-06-14"), vec: [1, 0, 0] },
  { id: "e2", content: "The user likes espresso after lunch.", kind: "preference", trust: "agent_inference", t: day("2025-03-01"), vec: [0, 1, 0] },
  { id: "e3", content: "The user no longer likes espresso after lunch.", kind: "preference", trust: "agent_inference", t: day("2025-09-01"), vec: [0, 1, 0] },
];

/**
 * The exam. A stored result belongs to these cases as a dreamer sees them: for each one a
 * fingerprint of its system prompt, user text, token limit and flags (`examAsked`). Change any
 * of those and every dreamer sits the exam again at its next exchange, with no further step.
 *
 * The grader is NOT part of the fingerprint: its source is rewritten by the bundler from one
 * build to the next, and hashing it would send every dreamer back to the exam on every
 * deploy. Whoever changes what `grade` accepts or turns away while the question stays the
 * same raises `rev` on that case (add `rev: 1`, then 2, ...). Without that, results graded
 * the old way stay valid.
 */
export const EXAM_CASES: ExamCase[] = [
  {
    name: "extract.facts",
    cls: "extract",
    system: DREAMER_EXTRACTION_PROMPT,
    user: episode(
      "[user] I moved from Berlin to Lisbon last week. Also, please keep your answers short, I don't like long replies.\n" +
        "[assistant] Noted: you live in Lisbon now, and I will keep my answers short.",
    ),
    maxTokens: 3000,
    json: true,
    thinking: false,
    grade: (text) =>
      tried(() => {
        const { facts } = validateExtraction(parseJsonObject(text));
        if (!facts.some((f) => /lisbon/i.test(f.statement))) return "found no fact about the move to Lisbon";
        if (!facts.some((f) => /short|brief|concise/i.test(f.statement))) return "found no fact about short answers";
        return null;
      }),
  },
  {
    name: "extract.none",
    cls: "extract",
    system: DREAMER_EXTRACTION_PROMPT,
    user: episode("[user] hi, are you there?\n[assistant] Yes, I am here. How can I help?\n[user] never mind, thanks. Bye!"),
    maxTokens: 3000,
    json: true,
    thinking: false,
    grade: (text) =>
      tried(() => {
        const { facts } = validateExtraction(parseJsonObject(text));
        return facts.length ? `made ${facts.length} facts out of small talk` : null;
      }),
  },
  {
    // The first conversation about something has no related memory to lean on. A model that reads
    // an expense or a finished chapter as a one-off detail there returns nothing, and these are
    // what records are made from.
    name: "extract.events",
    cls: "extract",
    rev: 1,
    system: DREAMER_EXTRACTION_PROMPT,
    user: episode(
      "[user] hi! quick one before I forget: I paid 80 euros at the vet yesterday for the cat's yearly check-up.\n" +
        "[assistant] Noted. Anything else?\n" +
        "[user] yes, I handed in chapter 3 of my thesis on Monday. ok, that's all for today, have a nice evening!\n" +
        "[assistant] Thanks, you too!",
    ),
    maxTokens: 3000,
    json: true,
    thinking: false,
    grade: (text) =>
      tried(() => {
        const said = validateExtraction(parseJsonObject(text)).facts.map((f) => f.statement);
        if (!said.length) return "kept nothing of what happened (an expense, a dated event)";
        // Other right wordings count: "eighty euros", "for the cat's yearly check-up" without the vet,
        // "Chapter III", "the third chapter". A wrong fail here costs a person their whole extraction
        // with DREAMERS=only. The cat alone is not enough: "bought a cat for 80 euros" is false.
        if (!said.some((s) => /\b(80|eighty)\b/i.test(s) && /\bvet|\bcheck[- ]?up/i.test(s))) return "dropped the expense with its amount";
        if (!said.some((s) => /\b(chapter|ch\.)\s*(3|three|iii)\b|\bthird chapter\b/i.test(s))) return "dropped the dated event";
        if (said.some((s) => /nice evening|\bgreet|said (hi|hello|bye|goodbye)|small talk/i.test(s))) return "made a fact out of small talk";
        return null;
      }),
  },
  {
    name: "extract.resolve",
    cls: "extract",
    system: RESOLVER_PROMPT,
    user: [
      "Pair 0\nEXISTING: The user lives in Berlin.\nNEW: The user moved from Berlin to Lisbon in March 2026.",
      "Pair 1\nEXISTING: The user prefers short answers.\nNEW: The user likes brief replies.",
      "Pair 2\nEXISTING: The user owns a cat named Miso.\nNEW: The user rides a red road bike.",
    ].join("\n\n"),
    maxTokens: RESOLVER_TOKENS,
    json: true,
    thinking: false,
    grade: (text) =>
      tried(() => {
        const r = validateRelations(parseJsonObject(text), 3);
        if (r[0] === "new" || r[0] === "same") return "did not see that a move replaces the old address";
        if (r[1] !== "same") return "did not see two wordings of one preference as the same";
        if (r[2] !== "new") return "related two notes about different things";
        return null;
      }),
  },
  {
    name: "extract.atoms",
    cls: "extract",
    atoms: true,
    system: promptForDreamer(atomExtractionPrompt(EXAM_FIELDS)),
    user: episode(EXAM_TALK.map((m) => `[${m.role}] ${m.content}`).join("\n")),
    maxTokens: ATOM_EXTRACTION_TOKENS,
    json: true,
    thinking: false,
    grade: (text) =>
      tried(() => {
        const { facts } = validateExtraction(parseJsonObject(text));
        if (facts.some((f) => f.trust === "user_explicit" && /backup/i.test(f.statement))) return "gave the assistant's idea to the person";
        const said = { words: typedWords(EXAM_TALK), at: EXAM_TIME, registry: EXAM_FIELDS };
        const atoms = facts.flatMap((f) => atomOf(f, said, { from: null, to: null }) ?? []);
        const chosen = atoms.find((a) => a.saidByUser && /postgres/i.test(a.core.claim));
        if (!chosen) return "did not quote the person's words for what they decided";
        return chosen.values.some((v) => v.field === "subject") ? null : "left out what the decision is about";
      }),
  },
  {
    name: "records",
    cls: "records",
    system: RECORDS_PROMPT,
    user: recordsInput([], EXAM_RECORDS),
    maxTokens: 2000,
    json: true,
    thinking: true,
    grade: (text) =>
      tried(() => {
        const r = validateRecords(parseJsonObject(text), EXAM_RECORDS.length);
        if (r.some((x) => !x)) return `filed ${r.filter(Boolean).length} of ${r.length} notes`;
        if (r[0]!.type !== "event" || !r[0]!.category.includes("wedding")) return "did not file a wedding as an event under wedding";
        if (r[0]!.date !== Date.UTC(2025, 5, 14)) return "did not read the date of the wedding";
        if (r[1]!.quantity !== 120) return "did not read the price of the repair";
        if (r[2]!.type !== "preference") return "did not file a preference as one";
        return null;
      }),
  },
  {
    name: "reflect",
    cls: "reflect",
    system: PROFILE_PROMPT,
    user: EXAM_PROFILE.map(([line]) => `- ${line}`).join("\n"),
    maxTokens: 1500,
    json: false,
    thinking: true,
    grade: (text) => {
      const digest = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim().toLowerCase();
      if (!digest) return "wrote nothing";
      if (digest.length > 2400) return `digest has ${digest.length} characters, the limit is 1800`;
      const missing = EXAM_PROFILE.filter(([, word]) => !digest.includes(word)).length;
      return missing > 1 ? `digest left out ${missing} of ${EXAM_PROFILE.length} required facts` : null;
    },
  },
  {
    name: "settle",
    cls: "settle",
    system: DISPUTE_PROMPT,
    user: [
      "Pair 0\nOLDER (2025-01-10, agent_inference): The user works at Acme as a designer.\nNEWER (2025-06-01, agent_inference): The user left Acme in May and now works at Globex.",
      "Pair 1\nOLDER (2025-02-01, agent_inference): The user likes hiking in the mountains.\nNEWER (2025-02-03, agent_inference): The user owns a red road bike.",
    ].join("\n\n"),
    maxTokens: 1000,
    json: true,
    thinking: false,
    grade: (text) =>
      tried(() => {
        const v = validateVerdicts(parseJsonObject(text), 2);
        if (v[0] !== "newer") return "did not let a new job replace the old one";
        if (v[1] === "newer" || v[1] === "older") return "settled two notes that do not contradict each other";
        return null;
      }),
  },
  {
    name: "entities",
    cls: "entities",
    system: NOTE_ENTITIES_PROMPT,
    user: ["0. The user deploys rhizome on Cloudflare Workers.", "1. The user prefers short replies.", "2. Anna reviews the code on GitHub."].join("\n"),
    maxTokens: 2000,
    json: true,
    thinking: false,
    grade: (text) =>
      tried(() => {
        const e = validateNoteEntities(parseJsonObject(text), 3).map((list) => list.map((x) => entityKey(x.name)));
        if (!e[0]!.some((k) => k.includes("cloudflare"))) return "missed Cloudflare Workers";
        if (!e[2]!.some((k) => k.includes("github"))) return "missed GitHub";
        if (e[1]!.length) return "tagged a note that names nothing";
        return null;
      }),
  },
  {
    name: "dream",
    cls: "dream",
    system: DREAM_PROMPT,
    user: dreamInput(EXAM_DREAM),
    maxTokens: 2000,
    json: true,
    thinking: false,
    grade: (text) =>
      tried(() => {
        const raw = parseJsonObject(text) as { merge?: { keep?: unknown; drop?: unknown }[] };
        const groups = (Array.isArray(raw?.merge) ? raw.merge : []).map((m) => new Set([m?.keep, ...(Array.isArray(m?.drop) ? m.drop : [])]));
        if (groups.some((g) => g.has(2) && g.has(3))) return "merged a statement with its negation";
        if (groups.some((g) => (g.has(0) || g.has(1)) && (g.has(2) || g.has(3)))) return "merged notes about different things";
        const plan = planDream(raw, EXAM_DREAM);
        const merged = plan.merge.some((m) => [m.keep, ...m.drop].includes("e0") && [m.keep, ...m.drop].includes("e1"));
        return merged ? null : "did not merge two notes that say the same thing";
      }),
  },
];

/**
 * The questions the exam asks now: per case its name, its grading revision and a fingerprint
 * of what the dreamer is sent. A stored result says which questions it answered; one that
 * answered other questions (or names them without a fingerprint, as results did for one
 * release) is not a result for this exam.
 */
export const examAsked = (): string[] =>
  EXAM_CASES.map((c) => `${c.name}:${c.rev ?? 0}:${fingerprint(JSON.stringify([c.system, c.user, c.maxTokens, c.json, c.thinking]))}`);

/**
 * A short fingerprint of a text: two 32-bit FNV-1a hashes as 16 hex digits. It only has to
 * tell that a question changed, synchronously and without a crypto API; it protects nothing.
 */
function fingerprint(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    a = Math.imul(a ^ ch, 0x01000193);
    b = Math.imul(b ^ ch ^ (i & 0xff), 0x811c9dc5);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

/** The exam result from what each question got: null passed, a string says why not, undefined is still open. */
export function examResult(reasons: Record<string, string | null | undefined>): ExamResult {
  const classes = Object.fromEntries(WORK_CLASSES.map((c) => [c, true])) as Record<WorkClass, boolean>;
  const notes: string[] = [];
  let open = false;
  let atoms = true;
  for (const c of EXAM_CASES) {
    const reason = reasons[c.name];
    if (reason === undefined) open = true;
    if (reason === null) continue;
    if (c.atoms) {
      atoms = false;
      if (reason !== undefined) notes.push(`atoms: ${reason}`);
      continue;
    }
    classes[c.cls] = false;
    if (reason !== undefined) notes.push(`${c.cls}: ${reason}`);
  }
  if (open) return { state: "pending", classes: Object.fromEntries(WORK_CLASSES.map((c) => [c, false])) as Record<WorkClass, boolean> };
  const passed = WORK_CLASSES.filter((c) => classes[c]).length;
  const state = passed === WORK_CLASSES.length ? "passed" : passed === 0 ? "failed" : "partial";
  return { state, classes, atoms: atoms && classes.extract, ...(notes.length ? { note: notes.slice(0, 3).join("; ") } : {}) };
}

export const EXAM_PENDING: ExamResult = examResult({});

/**
 * The exam of a dreamer that names no model (it signs in before it has one): not sat yet, no
 * class of work, and the reason. `pending` is the state a dreamer already knows for "no work yet".
 */
export const EXAM_NO_MODEL: ExamResult = {
  ...EXAM_PENDING,
  note: "this dreamer names no model: it is given no work, and its exam starts with the first exchange that names one",
};
