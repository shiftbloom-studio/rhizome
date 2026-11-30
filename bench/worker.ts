// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LongMemEval on Cloudflare, as the Worker "rhizome-bench" (wrangler.bench.jsonc).
// A Workflow takes the questions of a run, one step each and several at a time.
// Every question gets a fresh Durable Object with rhizome's memory code
// (BenchMemory), its own Vectorize namespace and Workers AI through the binding:
// the services the deployed rhizome uses. The Worker has no route; runs are
// started and read through the Cloudflare API. See bench/README.md, "On Cloudflare".

import { DurableObject, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { DEFAULT_EMBEDDING_MODEL, runAi, type Env } from "../src/env";
import { MemoryObject, type EpisodeInput } from "../src/memory-object";
import { RECALL_FEATURES } from "../src/recall";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { PAID_MODELS, isRetryableAiError, stableJson } from "./limits";
import { DATASET_URL, JsonArraySplitter, isAbstention, select, validateQuestion, type Question, type Selection } from "./longmemeval";
import { compareRuns, comparisonMarkdown, parseResults, summarize, summaryMarkdown, type ResultRecord, type Summary } from "./metrics";
import {
  EVAL_RESULTS_SUFFIX,
  JUDGE_MODEL,
  OpenAiError,
  READER_EFFORTS,
  REASONING_READER,
  UPSTREAM,
  chatCompletion,
  evalResultLine,
  hypothesisLine,
  isAbstentionId,
  judgePrompt,
  judgeRequest,
  judgedCorrect,
  officialMarkdown,
  qaMetrics,
  readerPrompt,
  readerRequest,
  type ChatReply,
  type ChatRequest,
  type OpenAiOptions,
  type QaMetrics,
  type QaRecord,
  type ReaderEffort,
} from "./official";
import { MEMORY_VARS, SCOPE, askQuestion, waitIdle, type AgentView } from "./question";
import {
  BEAM_ABILITIES,
  BEAM_CONVERSATIONS,
  BEAM_JUDGE_MODEL,
  beamWorkersChat,
  BEAM_TIERS,
  BEAM_UPSTREAM,
  beamConversationKey,
  beamMarkdown,
  beamMetrics,
  beamReaderPrompt,
  beamReaderRequest,
  importConversation,
  judgeAnswer,
  runConversation,
  type BeamAbility,
  type BeamAnswer,
  type BeamConversation,
  type BeamMetrics,
  type BeamQuestion,
  type BeamSession,
  type BeamTier,
  type BeamView,
  type ConversationRecord,
} from "./beam";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const BEAM_BATCH_SESSIONS = 256;
// Leave room within the 45-minute step for background jobs (20 minutes),
// Vectorize visibility (10 minutes) and checkpointing after ingestion.
const BEAM_BATCH_INGEST_MS = 10 * 60_000;
const BEAM_BATCH_IDLE_MS = 20 * 60_000;
const BEAM_RESUME_TTL_MS = 24 * 3_600_000;

type MemoryVar = (typeof MEMORY_VARS)[number];

export interface BenchEnv extends Partial<Record<MemoryVar, string>> {
  BEAM_JUDGE_MODEL?: string;
  AI: Ai;
  /** One memory per question attempt. */
  MEMORY: DurableObjectNamespace<BenchMemory>;
  /** One object for the account, named "workers-ai": paces the calls to paid models. */
  AI_GATE: DurableObjectNamespace<AiGate>;
  /** The dataset (data/) and the runs (runs/). */
  BENCH: R2Bucket;
  /** Raw episodes, written by the memory code (users/) and deleted with their question. */
  EPISODES: R2Bucket;
  /** The benchmark's own index, never the deployed one. */
  VECTORS: Vectorize;
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  /** Secret, only for runs with a reader (the official evaluation, bench/official.ts). */
  OPENAI_API_KEY?: string;
  /** Default https://api.openai.com/v1. */
  OPENAI_BASE_URL?: string;
}

// ------------------------------------------------------------------ dataset

/** The dataset in the BENCH bucket: index.json and one object per question. */
export const DATA_PREFIX = "data/longmemeval-s-cleaned";
export const questionKey = (id: string) => `${DATA_PREFIX}/questions/${encodeURIComponent(id)}.json`;
export const runFile = (runId: string, file: string) => `runs/${runId}/${file}`;

export interface DatasetIndex {
  source: string;
  sha256: string;
  bytes: number;
  stored: string;
  questions: Pick<Question, "question_id" | "question_type">[];
}

/**
 * Copies LongMemEval-S into the bucket once, one object per question, checking each
 * on the way. The file is a few hundred megabytes, so it is split while it streams in.
 */
export async function importDataset(bucket: R2Bucket, url = DATASET_URL): Promise<DatasetIndex> {
  const existing = await bucket.get(`${DATA_PREFIX}/index.json`);
  if (existing) return existing.json<DatasetIndex>();
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`dataset download failed: HTTP ${res.status}`);
  const hash = createHash("sha256");
  const decoder = new TextDecoder();
  const splitter = new JsonArraySplitter();
  const questions: DatasetIndex["questions"] = [];
  const seen = new Set<string>();
  let bytes = 0;
  const store = async (texts: string[]) => {
    for (const text of texts) {
      const q = validateQuestion(JSON.parse(text), questions.length);
      if (seen.has(q.question_id)) throw new Error(`question ${questions.length}: question_id ${q.question_id} appears twice`);
      seen.add(q.question_id);
      await bucket.put(questionKey(q.question_id), text, { httpMetadata: { contentType: "application/json" } });
      questions.push({ question_id: q.question_id, question_type: q.question_type });
    }
  };
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hash.update(value);
    bytes += value.byteLength;
    await store(splitter.push(decoder.decode(value, { stream: true })));
  }
  await store(splitter.push(decoder.decode()));
  splitter.end();
  if (!questions.length) throw new Error("the dataset has no questions");
  const index: DatasetIndex = { source: url, sha256: hash.digest("hex"), bytes, stored: new Date().toISOString(), questions };
  await bucket.put(`${DATA_PREFIX}/index.json`, JSON.stringify(index), { httpMetadata: { contentType: "application/json" } });
  return index;
}

// --------------------------------------------------------------- run params

/** What a run takes: the Workflow instance's params. Without any, all 500 questions run as deployed. */
export interface RunParams {
  /** Question ids, as a list or comma separated. */
  questions?: string[] | string;
  /** Question types, or "abstention", as a list or comma separated. */
  types?: string[] | string;
  /** This many questions, stratified by type, drawn with `seed` (default 1). */
  sample?: number;
  seed?: number;
  /** The first n questions, after the other filters. */
  limit?: number;
  /** Recall steps for every recall: a list, "all" or "none". Default: RECALL_FEATURES from the vars. */
  features?: string[] | string;
  /** Episode chunking. Default: CHUNKING from the vars. */
  chunking?: "fixed" | "rounds";
  /** Extract notes from every session. Slow: paid models allow 20 requests a minute. */
  extraction?: boolean;
  /** Run one nightly reflection per question after its sessions, before recall. Use it with extraction. */
  reflect?: boolean;
  /** Also send the question date as asOf. */
  asOf?: boolean;
  /** Questions in parallel. Default 8, or 4 with extraction (at most 8 then). */
  concurrency?: number;
  /** Variables for the memory code (MEMORY_VARS), over the Worker's vars. */
  vars?: Record<string, string>;
  /** The id of an earlier run, compared with this one in comparison.md. */
  baseline?: string;
  /** Requests a minute to each paid model, all questions together. Default 15 of the account's 20. */
  paidRpm?: number;
  /**
   * An OpenAI model, e.g. gpt-4o-2024-08-06: it answers every question from what the recall
   * tool returns, and GPT-4o judges the answer, as LongMemEval's own scripts do (bench/official.ts).
   * Needs the Worker secret OPENAI_API_KEY.
   */
  reader?: string;
  /**
   * Reasoning effort of a reasoning reader (o-series, GPT-5 and later): none, low, medium,
   * high, xhigh or max. Default medium for those, none for other readers (GPT-4o).
   */
  readerEffort?: string;
  /**
   * Keep every answer of the paid models (extraction, reflection) in the BENCH bucket
   * (cache/ai/) and reuse it when the same request comes again, so a rerun pays for and
   * waits on only what changed. Default true.
   */
  aiCache?: boolean;
  /**
   * Keep every question's embeddings in the BENCH bucket (cache/embeddings/) and reuse
   * them, so a rerun embeds only texts it has not seen. Default true.
   */
  embeddingCache?: boolean;
}

export interface RunSettings {
  selection: Selection;
  /** null: the memory code's default, RECALL_FEATURES. */
  features: string[] | null;
  /** null: the memory code's default, CHUNKING. */
  chunking: NonNullable<EpisodeInput["chunking"]> | null;
  extraction: boolean;
  reflect: boolean;
  asOf: boolean;
  concurrency: number;
  /** Variables for the memory code: the Worker's vars, then the run's. */
  vars: Record<string, string>;
  baseline: string | null;
  paidRpm: number;
  /** null: no answers, retrieval scores only. */
  reader: string | null;
  /** null: the reader takes no reasoning effort. */
  readerEffort: ReaderEffort | null;
  aiCache: boolean;
  embeddingCache: boolean;
}

export const MAX_CONCURRENCY = 32;
/**
 * With extraction, every question waits for its slots at the gate inside its alarms,
 * which may run 15 minutes each; more questions at a time would not finish sooner anyway.
 */
export const MAX_EXTRACTION_CONCURRENCY = 8;
const RUN_ID = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/;
const PARAMS = new Set([
  "questions",
  "types",
  "sample",
  "seed",
  "limit",
  "features",
  "chunking",
  "extraction",
  "reflect",
  "asOf",
  "concurrency",
  "vars",
  "baseline",
  "paidRpm",
  "reader",
  "readerEffort",
  "aiCache",
  "embeddingCache",
]);
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

function bad(message: string): never {
  throw new Error(`bad run params: ${message}`);
}

function wholeNumber(name: string, v: unknown, min: number, max: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) bad(`${name} must be a whole number from ${min} to ${max}`);
  return v;
}

function names(name: string, v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  const list = typeof v === "string" ? v.split(",") : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : bad(`${name} must be a list of strings`);
  return list.map((s) => s.trim()).filter(Boolean);
}

function flag(name: string, v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") bad(`${name} must be true or false`);
  return v;
}

/** features as a list; "none" or [] turns every step off. A misspelt step would otherwise be dropped without a word. */
function featureList(v: unknown): string[] | null {
  const list = names("features", v)?.map((n) => n.toLowerCase());
  if (list === undefined || (typeof v === "string" && list.length === 0)) return null;
  if (list.length === 1 && list[0] === "none") return [];
  for (const n of list) {
    if (n !== "all" && !(RECALL_FEATURES as readonly string[]).includes(n)) {
      bad(`unknown recall step "${n}" in features (known: ${RECALL_FEATURES.join(", ")}, all, none)`);
    }
  }
  return list;
}

/** Checks a run's params and fills in the defaults, so a typo fails before any question runs. */
const CF_MODEL_ID = /^@cf\/[\w-]+\/[\w.-]+$/;

export function runSettings(raw: unknown, env: Partial<Record<MemoryVar, string>>, allowWorkersReader = false): RunSettings {
  // The API takes params as JSON text; accept it here too, in case it arrives undecoded.
  let p = (raw ?? {}) as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      p = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      bad("params must be a JSON object");
    }
  }
  if (!p || typeof p !== "object" || Array.isArray(p)) bad("params must be a JSON object");
  for (const key of Object.keys(p)) if (!PARAMS.has(key)) bad(`unknown param "${key}" (known: ${[...PARAMS].join(", ")})`);

  const chunking = (p.chunking ?? null) as RunSettings["chunking"];
  if (chunking !== null && chunking !== "fixed" && chunking !== "rounds") bad(`chunking must be "fixed" or "rounds"`);

  const overrides = p.vars ?? {};
  if (typeof overrides !== "object" || Array.isArray(overrides)) bad("vars must be an object of strings");
  const vars: Record<string, string> = {};
  for (const key of MEMORY_VARS) {
    const value = env[key];
    if (value) vars[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (!(MEMORY_VARS as readonly string[]).includes(key)) bad(`vars.${key} is not a variable of the memory code (known: ${MEMORY_VARS.join(", ")})`);
    if (typeof value !== "string") bad(`vars.${key} must be a string`);
    vars[key] = value;
  }

  const baseline = (p.baseline ?? null) as string | null;
  if (baseline !== null && (typeof baseline !== "string" || !RUN_ID.test(baseline))) bad("baseline must be the id of an earlier run");
  const paidRpm = p.paidRpm ?? 15;
  if (typeof paidRpm !== "number" || !(paidRpm > 0) || !Number.isFinite(paidRpm)) bad("paidRpm must be a positive number");
  const reader = (p.reader ?? null) as string | null;
  const workersReader = allowWorkersReader && typeof reader === "string" && CF_MODEL_ID.test(reader);
  if (reader !== null && (typeof reader !== "string" || (!MODEL_ID.test(reader) && !workersReader))) bad(allowWorkersReader ? "reader must be a Workers AI or OpenAI model id" : "reader must be an OpenAI model id, e.g. gpt-4o-2024-08-06");
  const effort = p.readerEffort ?? null;
  if (effort !== null && (typeof effort !== "string" || !(READER_EFFORTS as readonly string[]).includes(effort))) bad(`readerEffort must be one of ${READER_EFFORTS.join(", ")}`);
  if (effort !== null && (reader === null || !REASONING_READER.test(reader))) bad("readerEffort needs a reasoning reader (o-series, GPT-5 or later)");
  const readerEffort = (effort ?? (reader !== null && REASONING_READER.test(reader) ? "medium" : null)) as ReaderEffort | null;

  const extraction = flag("extraction", p.extraction);
  const concurrency = wholeNumber("concurrency", p.concurrency, 1, MAX_CONCURRENCY) ?? (extraction ? 4 : 8);
  if (extraction && concurrency > MAX_EXTRACTION_CONCURRENCY) bad(`with extraction, concurrency can be at most ${MAX_EXTRACTION_CONCURRENCY}`);
  return {
    selection: {
      ids: names("questions", p.questions),
      types: names("types", p.types),
      sample: wholeNumber("sample", p.sample, 0, Number.MAX_SAFE_INTEGER),
      seed: wholeNumber("seed", p.seed, 0, 2 ** 32 - 1),
      limit: wholeNumber("limit", p.limit, 0, Number.MAX_SAFE_INTEGER),
    },
    features: featureList(p.features),
    chunking,
    extraction,
    reflect: flag("reflect", p.reflect),
    asOf: flag("asOf", p.asOf),
    concurrency,
    vars,
    baseline,
    paidRpm,
    reader,
    readerEffort,
    aiCache: p.aiCache === undefined || p.aiCache === null ? true : flag("aiCache", p.aiCache),
    embeddingCache: p.embeddingCache === undefined || p.embeddingCache === null ? true : flag("embeddingCache", p.embeddingCache),
  };
}

// ----------------------------------------------------------------- Workers AI

/**
 * One object for the account: hands out request slots per paid model, so all
 * questions of all runs together stay under the model's per-minute limit.
 */
export class AiGate extends DurableObject<BenchEnv> {
  constructor(ctx: DurableObjectState, env: BenchEnv) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS slots (model TEXT PRIMARY KEY, next INTEGER NOT NULL)");
  }

  /** Reserves the next request slot for `model` and returns how many milliseconds to wait for it. */
  reserve(model: string, rpm: number): number {
    if (!(rpm > 0)) throw new Error("rpm must be positive");
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const row = sql.exec("SELECT next FROM slots WHERE model = ?", model).toArray()[0];
    const at = Math.max(now, Number(row?.next ?? 0));
    sql.exec(
      "INSERT INTO slots (model, next) VALUES (?, ?) ON CONFLICT (model) DO UPDATE SET next = excluded.next",
      model,
      at + Math.ceil(60_000 / rpm),
    );
    return at - now;
  }
}

/**
 * Workers AI as the memory code calls it, with the paid models paced through `reserve`
 * and further tries on rate limits, capacity and server errors.
 */
export function pacedAi(ai: Ai, reserve: (model: string) => Promise<number>, tries = 6, backoffMs = 2_000): Ai {
  const run = async (model: string, input: unknown): Promise<unknown> => {
    for (let attempt = 1; ; attempt++) {
      if (PAID_MODELS.test(model)) {
        const wait = await reserve(model);
        if (wait > 0) await sleep(wait);
      }
      try {
        return await runAi<unknown>(ai, model, input);
      } catch (err) {
        if (attempt >= tries || !isRetryableAiError(err)) throw err;
        await sleep(Math.min(60_000, backoffMs * 2 ** (attempt - 1)));
      }
    }
  };
  return { run } as unknown as Ai;
}

/** Where a question's embeddings for one model are kept between runs. */
export const embeddingCacheKey = (question: string, model: string) =>
  `cache/embeddings/${encodeURIComponent(model)}/${encodeURIComponent(question.split("/").pop() ?? question)}`;

const textKey = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 24);

function encodeVector(v: ArrayLike<number>): string {
  return Buffer.from(new Float32Array(Array.from(v)).buffer).toString("base64");
}

function decodeVector(text: string): number[] {
  const bytes = Buffer.from(text, "base64");
  const out = new Float32Array(bytes.byteLength / 4);
  new Uint8Array(out.buffer).set(bytes);
  return Array.from(out);
}

/**
 * The embeddings of one question, kept in the BENCH bucket between runs: every
 * run replays the same sessions, so a rerun embeds only the texts it has not
 * seen before (a new chunking, a new wording). Vectors are kept as 32-bit
 * floats, as rhizome stores them. Losing the cache only costs embeddings.
 */
export class EmbeddingCache {
  private readonly vectors = new Map<string, number[]>();
  private added = 0;
  hits = 0;
  misses = 0;

  constructor(
    private readonly bucket: Pick<R2Bucket, "get" | "put">,
    private readonly key: string,
    private readonly model: string,
  ) {}

  async load(): Promise<void> {
    try {
      const object = await this.bucket.get(this.key);
      if (!object) return;
      const data = (await object.json()) as { model?: string; vectors?: Record<string, string> };
      if (data.model !== this.model) return;
      for (const [k, v] of Object.entries(data.vectors ?? {})) this.vectors.set(k, decodeVector(v));
    } catch (err) {
      console.error("bench: could not read the embedding cache", String(err));
    }
  }

  /** Writes the cache back when the question embedded something new. */
  async save(): Promise<void> {
    if (this.added === 0) return;
    try {
      const vectors = Object.fromEntries([...this.vectors].map(([k, v]) => [k, encodeVector(v)]));
      await this.bucket.put(this.key, JSON.stringify({ model: this.model, vectors }), { httpMetadata: { contentType: "application/json" } });
      this.added = 0;
    } catch (err) {
      console.error("bench: could not write the embedding cache", String(err));
    }
  }

  /** Workers AI with the embedding model's calls answered from the cache where it can. */
  wrap(ai: Ai): Ai {
    const run = async (model: string, input: unknown): Promise<unknown> => {
      const texts = (input as { text?: unknown } | null)?.text;
      if (model !== this.model || !Array.isArray(texts) || !texts.every((t) => typeof t === "string")) return runAi<unknown>(ai, model, input);
      const keys = (texts as string[]).map(textKey);
      const missing = [...new Set(keys.filter((k) => !this.vectors.has(k)))];
      this.hits += keys.length - missing.length;
      this.misses += missing.length;
      if (missing.length) {
        const byKey = new Map(keys.map((k, i) => [k, (texts as string[])[i]!] as const));
        const res = await runAi<{ data?: number[][] }>(ai, model, { ...(input as object), text: missing.map((k) => byKey.get(k)!) });
        if (!Array.isArray(res?.data) || res.data.length !== missing.length) throw new Error("embedding model returned an unexpected shape");
        missing.forEach((k, i) => {
          // As rhizome stores it, so a cached run sees the same numbers as a fresh one.
          this.vectors.set(k, decodeVector(encodeVector(res.data![i]!)));
          this.added++;
        });
      }
      const data = keys.map((k) => this.vectors.get(k)!);
      return { shape: [data.length, data[0]?.length ?? 0], data };
    };
    return { run } as unknown as Ai;
  }
}

/** Where one answer of a paid model is kept between runs. */
export const aiCacheKey = async (model: string, input: unknown) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${model}\n${stableJson(input)}`));
  return `cache/ai/${encodeURIComponent(model)}/${Buffer.from(digest).toString("hex")}.json`;
};

/**
 * The answers of the paid models (extraction, reflection, dispute verdicts), kept in the
 * BENCH bucket, one object per request. Every run replays the same sessions in the same
 * order at temperature 0, so the requests repeat as long as the ingest code does: a rerun
 * that changes only recall answers every paid call from here, at no cost and without
 * waiting for the paid models' per-minute limit. A request that differs (new prompt, other
 * related notes) misses and is paid once. Losing the cache only costs the calls again.
 */
export class AiOutputCache {
  hits = 0;
  misses = 0;

  constructor(
    private readonly bucket: Pick<R2Bucket, "get" | "put">,
    /** Which models' answers to keep. Default: the paid ones. */
    private readonly cached: (model: string) => boolean = (model) => PAID_MODELS.test(model),
  ) {}

  /** Workers AI with the paid models' calls answered from the cache where it can. Hits skip the pacing of `ai` too. */
  wrap(ai: Ai): Ai {
    const run = async (model: string, input: unknown): Promise<unknown> => {
      if (!this.cached(model)) return runAi<unknown>(ai, model, input);
      const key = await aiCacheKey(model, input);
      try {
        const hit = await this.bucket.get(key);
        if (hit) {
          const out = (await hit.json()) as { output?: unknown };
          if (out && "output" in out) {
            this.hits++;
            return out.output;
          }
        }
      } catch (err) {
        console.error("bench: could not read the AI cache", String(err));
      }
      this.misses++;
      const output = await runAi<unknown>(ai, model, input);
      try {
        // The request is kept too, so a rerun that misses can be compared with what the first run sent.
        await this.bucket.put(key, JSON.stringify({ model, input, output }), { httpMetadata: { contentType: "application/json" } });
      } catch (err) {
        console.error("bench: could not write the AI cache", String(err));
      }
      return output;
    };
    return { run } as unknown as Ai;
  }
}

// ------------------------------------------------------------------ Vectorize

type VectorIndex = Pick<Vectorize, "upsert" | "deleteByIds" | "query"> & Partial<Pick<Vectorize, "describe" | "getByIds">>;

/**
 * The benchmark's index as the memory code sees it, remembering the question's last
 * writes, so the question can wait until Vectorize has applied them.
 */
export class TrackedVectors {
  /** The question's vectors not deleted since, in write order: the last one is the probe. */
  private readonly live = new Map<string, VectorizeVector | undefined>();
  private latest: VectorizeVector | undefined;
  private lastMutation: string | null = null;

  constructor(private readonly index: VectorIndex, private readonly saveProbe?: (probe: VectorizeVector) => void) {}

  restoreProbe(probe: VectorizeVector) {
    this.latest = probe;
    this.live.set(probe.id, probe);
  }

  async upsert(vectors: VectorizeVector[]): Promise<VectorizeAsyncMutation> {
    const res = await this.index.upsert(vectors);
    for (const v of vectors) {
      this.live.delete(v.id);
      // Vectorize can reload an older probe if the latest one is deleted.
      this.live.set(v.id, this.index.getByIds ? undefined : v);
      this.latest = v;
    }
    this.lastMutation = res?.mutationId ? String(res.mutationId) : null;
    if (this.latest) this.saveProbe?.(this.latest);
    return res;
  }

  async deleteByIds(ids: string[]): Promise<VectorizeAsyncMutation> {
    const res = await this.index.deleteByIds(ids);
    // A deleted vector can never be found again, so it must not stay the probe.
    for (const id of ids) this.live.delete(id);
    if (this.latest && !this.live.has(this.latest.id)) this.latest = undefined;
    this.lastMutation = res?.mutationId ? String(res.mutationId) : null;
    return res;
  }

  query(vector: VectorFloatArray | number[], options?: VectorizeQueryOptions): Promise<VectorizeMatches> {
    return this.index.query(vector, options);
  }

  /**
   * Waits until a search finds the question's last vector, or the index reports its last
   * write as processed. Vectorize applies writes in order, in the background (usually
   * within a minute), so the whole history is searchable by then, as it would be for an
   * agent asking later. Deletes still pending do not matter: recall skips ids it no longer has.
   */
  async searchable(timeoutMs: number, pollMs = 2_000): Promise<void> {
    const id = this.latest?.id ?? [...this.live.keys()].at(-1);
    if (!id) return;
    let probe = this.latest ?? this.live.get(id);
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (!probe && this.index.getByIds) [probe] = await this.index.getByIds([id]);
      if (probe) {
        const scope = probe.metadata?.scope;
        const res = await this.index.query(probe.values, { topK: 10, namespace: probe.namespace, ...(typeof scope === "string" ? { filter: { scope } } : {}) });
        if (res.matches.some((m) => m.id === id)) return;
      }
      if (this.lastMutation && this.index.describe) {
        const info = await this.index.describe();
        if (String(info.processedUpToMutation) === this.lastMutation) return;
      }
      if (Date.now() >= until) throw new Error(`Vectorize had not applied this question's vectors after ${Math.round(timeoutMs / 1000)} s`);
      await sleep(pollMs);
    }
  }
}

// ------------------------------------------------------------------- memory

/** What a question step hands its memory. */
export interface QuestionJob {
  /** The question in the BENCH bucket. */
  key: string;
  /** Owner of the memory, and so its Vectorize namespace: at most 64 bytes. */
  userId: string;
  /** Variables for the memory code. */
  vars: Record<string, string>;
  features?: string[];
  chunking?: EpisodeInput["chunking"];
  extraction: boolean;
  reflect: boolean;
  asOf: boolean;
  paidRpm: number;
  /** Longest wait for embeddings and extraction. */
  idleTimeoutMs: number;
  /** Longest wait for Vectorize to apply the question's vectors. */
  vectorTimeoutMs: number;
  /** Also recall as the recall tool does, for the reader. */
  agentView?: boolean;
  /** Reuse and keep the question's embeddings (EmbeddingCache). */
  embeddingCache?: boolean;
  /** Reuse and keep the paid models' answers (AiOutputCache). */
  aiCache?: boolean;
}

function benchClient(userId: string): Client {
  return { id: "bench", userId, name: "LongMemEval", agent: "bench", provider: "longmemeval", grants: DEFAULT_GRANTS };
}

/** rhizome's memory code for one question: fed its sessions, asked, scored and emptied again. */
export class BenchMemory extends MemoryObject {
  private readonly bench: BenchEnv;
  private running = false;

  constructor(ctx: DurableObjectState, env: BenchEnv) {
    super(ctx, env as unknown as Env);
    this.bench = env;
  }

  /** Points the memory code at the benchmark's services for one job: paced and cached Workers AI, the tracked index. */
  private async setUp(job: QuestionJob, resumable = false) {
    const sql = this.ctx.storage.sql;
    const vectors = new TrackedVectors(this.bench.VECTORS, resumable ? (v) => {
      sql.exec("INSERT OR REPLACE INTO meta (key,value) VALUES ('beam_probe',?)", JSON.stringify({ ...v, values: Array.from(v.values) }));
    } : undefined);
    if (resumable) {
      const saved = sql.exec("SELECT value FROM meta WHERE key='beam_probe'").toArray()[0];
      if (saved) vectors.restoreProbe(JSON.parse(String(saved.value)));
    }
    const gate = this.bench.AI_GATE.get(this.bench.AI_GATE.idFromName("workers-ai"));
    const paced = pacedAi(this.bench.AI, (model) => gate.reserve(model, job.paidRpm));
    const model = job.vars.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL;
    const cache = job.embeddingCache ? new EmbeddingCache(this.bench.BENCH, embeddingCacheKey(job.key, model), model) : null;
    await cache?.load();
    const outputs = job.aiCache ? new AiOutputCache(this.bench.BENCH) : null;
    const ai = outputs ? outputs.wrap(paced) : paced;
    this.env = {
      ...job.vars,
      EXTRACTION: job.extraction ? "on" : "off",
      // One question replays months of sessions at once; the per-day cap is for live use.
      EXTRACTION_DAILY_LIMIT: "1000000",
      EPISODES: this.bench.EPISODES,
      VECTORS: vectors,
      AI: cache ? cache.wrap(ai) : ai,
    } as unknown as Env;
    return { vectors, cache, outputs };
  }

  /** Runs one question on this empty memory, then deletes everything it stored, also when it fails. */
  async benchRun(job: QuestionJob): Promise<ResultRecord & { view?: AgentView }> {
    if (this.running) throw new Error("this memory is already running a question");
    this.running = true;
    const { vectors, cache, outputs } = await this.setUp(job);
    try {
      const object = await this.bench.BENCH.get(job.key);
      if (!object) throw new Error(`no question at ${job.key}`);
      const q = validateQuestion(await object.json(), 0);
      const record = await askQuestion(this, benchClient(job.userId), q, {
        features: job.features,
        chunking: job.chunking,
        asOf: job.asOf,
        reflect: job.reflect,
        idleTimeoutMs: job.idleTimeoutMs,
        afterIngest: () => vectors.searchable(job.vectorTimeoutMs),
        agentView: job.agentView,
      });
      return outputs ? { ...record, aiCache: { hits: outputs.hits, misses: outputs.misses } } : record;
    } finally {
      await cache?.save();
      await this.wipe();
      this.running = false;
    }
  }

  /**
   * Runs one BEAM conversation on this empty memory (bench/beam.ts): all its turns, then
   * the recall for each of its questions. Deletes everything it stored, also when it fails.
   */
  async beamRun(job: QuestionJob & { questions?: string[]; checkpointed?: boolean }): Promise<ConversationRecord & { aiCache?: { hits: number; misses: number } }> {
    if (this.running) throw new Error("this memory is already running a question");
    this.running = true;
    const { vectors, cache, outputs } = await this.setUp(job, job.checkpointed);
    try {
      const object = await this.bench.BENCH.get(job.key);
      if (!object) throw new Error(`no conversation at ${job.key}`);
      const conversation = await object.json<BeamConversation>();
      const loadPart = async (key: string) => {
        const part = await this.bench.BENCH.get(key);
        if (!part) throw new Error(`no sessions at ${key}`);
        return part.json<BeamSession[]>();
      };
      const record = await runConversation(this, benchClient(job.userId), conversation, loadPart, {
        ...(job.checkpointed ? { ingested: new Map(this.ctx.storage.sql.exec(
          "SELECT e.session_id, e.id, (SELECT COUNT(*) FROM items i WHERE i.episode_id=e.id AND i.kind='chunk') AS chunks FROM episodes e"
        ).toArray().map(r => [String(r.session_id), { id: String(r.id), chunks: Number(r.chunks) }])) } : {}),
        features: job.features,
        chunking: job.chunking,
        asOf: job.asOf,
        reflect: job.reflect,
        idleTimeoutMs: job.idleTimeoutMs,
        afterIngest: () => vectors.searchable(job.vectorTimeoutMs),
        ...(job.questions ? { questions: job.questions } : {}),
      });
      return outputs ? { ...record, aiCache: { hits: outputs.hits, misses: outputs.misses } } : record;
    } finally {
      await cache?.save();
      if (!job.checkpointed) await this.wipe();
      this.running = false;
    }
  }

  /** Commit a bounded slice of the immutable input. SQLite's episode and chunk rows
   * commit together, even if the RPC is interrupted before its cursor is returned. */
  async beamBatch(job: QuestionJob, cursor: { part: number; offset: number }) {
    if (this.running) throw new Error("conversation batch still running");
    this.running = true;
    try {
      const sql = this.ctx.storage.sql;
      sql.exec("INSERT OR REPLACE INTO meta (key,value) VALUES ('beam_resume_until',?)", String(Date.now() + BEAM_RESUME_TTL_MS));
      sql.exec("CREATE INDEX IF NOT EXISTS bench_episodes_session ON episodes(session_id)");
      const { vectors } = await this.setUp(job, true);
      const manifest = await this.bench.BENCH.get(job.key);
      if (!manifest) throw new Error(`no conversation at ${job.key}`);
      const { parts } = await manifest.json<BeamConversation>();
      let { part, offset } = cursor;
      const client = benchClient(job.userId);
      const ingestUntil = Date.now() + BEAM_BATCH_INGEST_MS;
      ingest: for (let remaining = BEAM_BATCH_SESSIONS; remaining && part < parts.length;) {
        const object = await this.bench.BENCH.get(parts[part]!);
        if (!object) throw new Error(`no sessions at ${parts[part]}`);
        const sessions = await object.json<BeamSession[]>();
        while (remaining && offset < sessions.length) {
          if (remaining < BEAM_BATCH_SESSIONS && Date.now() >= ingestUntil) break ingest;
          const s = sessions[offset++]!;
          if (!sql.exec("SELECT 1 FROM episodes WHERE session_id=? LIMIT 1", s.id).toArray().length) {
            await this.addEpisode(client, { scope: SCOPE, sessionId: s.id, tEvent: s.time,
              messages: s.messages.map(({ role, content }) => ({ role, content })),
              ...(job.chunking ? { chunking: job.chunking } : {}) });
          }
          remaining--;
        }
        if (offset === sessions.length) { part++; offset = 0; }
      }
      // A reset may have interrupted the kick after SQLite committed an episode.
      await this.ctx.storage.setAlarm(Date.now() + 1);
      const stats = await waitIdle(this, client, Math.min(job.idleTimeoutMs, BEAM_BATCH_IDLE_MS));
      if (stats.stalledVectors) throw new Error(`${stats.stalledVectors} stalled vectors in BEAM batch`);
      if (part === parts.length) await vectors.searchable(job.vectorTimeoutMs);
      await this.ctx.storage.setAlarm(Date.now() + BEAM_RESUME_TTL_MS);
      return { part, offset, done: part === parts.length };
    } finally {
      this.running = false;
    }
  }

  async finishBeam() {
    if (this.running) throw new Error("conversation still running");
    await this.wipe();
  }

  override async alarm(): Promise<void> {
    if (!this.running) {
      const marker = this.ctx.storage.sql.exec("SELECT value FROM meta WHERE key='beam_resume_until'").toArray()[0];
      const until = Number(marker?.value);
      if (until > Date.now()) return this.ctx.storage.setAlarm(until);
      return this.wipe();
    }
    return super.alarm();
  }

  /** Deletes the question's vectors, raw episodes and storage. Never throws: leftovers sit in benchmark-only stores. */
  private async wipe(): Promise<void> {
    const rows = (query: string) => {
      try {
        return this.ctx.storage.sql.exec(query).toArray();
      } catch {
        return []; // already wiped
      }
    };
    const ids = rows("SELECT id FROM items").map((r) => String(r.id));
    const keys = rows("SELECT r2_key FROM episodes").map((r) => String(r.r2_key));
    try {
      // Vectorize deletes at most 100 ids at a time.
      for (let i = 0; i < ids.length; i += 100) await this.bench.VECTORS.deleteByIds(ids.slice(i, i + 100));
    } catch (err) {
      console.error("bench: could not delete a question's vectors", String(err));
    }
    try {
      for (let i = 0; i < keys.length; i += 1000) await this.bench.EPISODES.delete(keys.slice(i, i + 1000));
    } catch (err) {
      console.error("bench: could not delete a question's raw episodes", String(err));
    }
    try {
      await this.ctx.storage.deleteAlarm();
      // The Node stand-in used in tests has no deleteAll.
      await (this.ctx.storage as Partial<DurableObjectStorage>).deleteAll?.();
    } catch (err) {
      console.error("bench: could not clear a question's storage", String(err));
    }
  }
}

// ----------------------------------------------------------------- workflow

export interface RunOutput {
  runId: string;
  questions: number;
  failed: number;
  summary: Summary;
  markdown: string;
  comparison?: string;
  /** Runs with a reader: LongMemEval's own scores (official.md). */
  official?: { reader: string; judged: number; failed: number; metrics: QaMetrics };
}

const DATASET_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: "1 minute", backoff: "exponential" }, timeout: "30 minutes" };
const FILES_STEP: WorkflowStepConfig = { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" };
/** An answer or a verdict: chatCompletion already tries again on rate limits, these tries come on top. */
const QA_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: "1 minute", backoff: "exponential" }, timeout: "15 minutes" };

type StepReply = ChatReply | { error: string };

/** One OpenAI call in a step. An error no later try can fix comes back as the result, so the step is not tried again. */
async function openAiStep(request: ChatRequest, opts: OpenAiOptions): Promise<StepReply> {
  try {
    return await chatCompletion(request, opts);
  } catch (err) {
    if (err instanceof OpenAiError && !err.retryable) return { error: err.message.slice(0, 500) };
    throw err;
  }
}

const lines = (rows: string[]) => (rows.length ? rows.join("\n") + "\n" : "");

/** A run: the instance id names it, and its files go to runs/<id>/ in the BENCH bucket. */
export class BenchWorkflow extends WorkflowEntrypoint<BenchEnv, RunParams> {
  async run(event: Readonly<WorkflowEvent<RunParams>>, step: WorkflowStep): Promise<RunOutput> {
    const runId = event.instanceId;
    const settings = runSettings(event.payload, this.env);
    if (settings.reader && !this.env.OPENAI_API_KEY) bad("reader needs the Worker secret OPENAI_API_KEY");
    const openai: OpenAiOptions = { apiKey: this.env.OPENAI_API_KEY ?? "", ...(this.env.OPENAI_BASE_URL ? { baseUrl: this.env.OPENAI_BASE_URL } : {}) };
    const dataset = await step.do("dataset", DATASET_STEP, () => importDataset(this.env.BENCH));
    const questions = select(dataset.questions, settings.selection);
    if (!questions.length) throw new Error("no question matches the selection");

    const put = (file: string, body: string, type: string) => this.env.BENCH.put(runFile(runId, file), body, { httpMetadata: { contentType: type } });
    await step.do("config", FILES_STEP, async () => {
      const config = {
        runId,
        created: new Date().toISOString(),
        // The keys of the Node runner's settings, so the two read alike.
        settings: {
          dataset: dataset.sha256,
          ai: "workers-ai",
          vars: settings.vars,
          extraction: settings.extraction,
          reflect: settings.reflect,
          features: settings.features,
          chunking: settings.chunking,
          asOf: settings.asOf,
          selection: settings.selection,
          embeddingCache: settings.embeddingCache,
          aiCache: settings.aiCache,
        },
        questions: questions.length,
        concurrency: settings.concurrency,
        paidRpm: settings.paidRpm,
        baseline: settings.baseline,
        ...(settings.reader ? { official: { reader: settings.reader, readerEffort: settings.readerEffort, judge: JUDGE_MODEL, upstream: UPSTREAM } } : {}),
        meta: { worker: this.env.CF_VERSION_METADATA ?? null, dataset: { source: dataset.source, bytes: dataset.bytes, stored: dataset.stored } },
      };
      await put("config.json", JSON.stringify(config, null, 2) + "\n", "application/json");
      return null;
    });

    // Longest waits per attempt; the step gives up a little after the question would. With
    // extraction, a question shares the paid-model slots with the others: allow it 120 calls.
    const idleTimeoutMs = settings.extraction ? Math.max(3_600_000, ((120 * settings.concurrency) / settings.paidRpm) * 60_000) : 900_000;
    const vectorTimeoutMs = 600_000;
    const questionStep: WorkflowStepConfig = {
      retries: { limit: 2, delay: "1 minute", backoff: "exponential" },
      timeout: idleTimeoutMs + vectorTimeoutMs + 900_000,
    };
    const ask = async (q: (typeof questions)[number]): Promise<ResultRecord & { view?: AgentView }> => {
      try {
        return await step.do(`question ${q.question_id}`, questionStep, async (ctx) => {
          // A fresh memory and namespace per attempt: a given-up attempt can never mix into the next.
          const tag = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
          const memory = this.env.MEMORY.get(this.env.MEMORY.idFromName(`${runId}:${q.question_id}:${ctx.attempt}:${tag}`));
          const job: QuestionJob = {
            key: questionKey(q.question_id),
            userId: `${q.question_id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40)}-${tag}`,
            vars: settings.vars,
            ...(settings.features ? { features: settings.features } : {}),
            ...(settings.chunking ? { chunking: settings.chunking } : {}),
            extraction: settings.extraction,
            reflect: settings.reflect,
            asOf: settings.asOf,
            paidRpm: settings.paidRpm,
            idleTimeoutMs,
            vectorTimeoutMs,
            ...(settings.reader ? { agentView: true } : {}),
            ...(settings.embeddingCache ? { embeddingCache: true } : {}),
            ...(settings.aiCache ? { aiCache: true } : {}),
          };
          return (await memory.benchRun(job)) as ResultRecord & { view?: AgentView };
        });
      } catch (err) {
        // Every attempt failed: the question counts as failed and the run goes on.
        return { id: q.question_id, type: q.question_type, abstention: isAbstention(q), error: String((err as Error)?.message ?? err).slice(0, 500) };
      }
    };

    // The official evaluation: the reader answers from the recall tool's text, GPT-4o judges the answer.
    const answer = async (q: (typeof questions)[number], view: AgentView | undefined, failed: string | undefined): Promise<QaRecord> => {
      const base: QaRecord = { id: q.question_id, type: q.question_type, abstention: isAbstention(q) };
      if (!view) return { ...base, error: failed ? `no recall: ${failed}` : "no recall" };
      const context = { contextItems: view.items, contextTokens: view.tokens };
      try {
        const read = await step.do(`answer ${q.question_id}`, QA_STEP, () =>
          openAiStep(readerRequest(settings.reader!, readerPrompt(view.text, view.questionDate, view.question), settings.readerEffort), openai),
        );
        if ("error" in read) return { ...base, ...context, error: `reader: ${read.error}` };
        const hypothesis = read.content.trim();
        const reader = { hypothesis, readerModel: read.model, readerFinish: read.finishReason, readerTokens: { prompt: read.promptTokens, completion: read.completionTokens, ...(read.reasoningTokens !== undefined ? { reasoning: read.reasoningTokens } : {}) } };
        const prompt = judgePrompt(view.type, view.question, view.answer, hypothesis, isAbstentionId(q.question_id));
        const verdict = await step.do(`judge ${q.question_id}`, QA_STEP, () => openAiStep(judgeRequest(prompt), openai));
        if ("error" in verdict) return { ...base, ...context, ...reader, error: `judge: ${verdict.error}` };
        return {
          ...base,
          ...context,
          ...reader,
          label: judgedCorrect(verdict.content),
          judgeReply: verdict.content.trim(),
          judgeModel: verdict.model,
          judgeTokens: { prompt: verdict.promptTokens, completion: verdict.completionTokens },
        };
      } catch (err) {
        return { ...base, ...context, error: String((err as Error)?.message ?? err).slice(0, 500) };
      }
    };

    const records: ResultRecord[] = new Array(questions.length);
    const views: (AgentView | undefined)[] = new Array(questions.length);
    const answers: QaRecord[] = new Array(questions.length);
    let next = 0;
    const lane = async () => {
      for (let i = next++; i < questions.length; i = next++) {
        const { view, ...record } = await ask(questions[i]!);
        records[i] = record;
        views[i] = view;
        if (settings.reader) answers[i] = await answer(questions[i]!, view, record.error);
      }
    };
    await Promise.all(Array.from({ length: Math.min(settings.concurrency, questions.length) }, lane));

    return step.do("summary", FILES_STEP, async () => {
      const summary = summarize(records);
      const markdown = summaryMarkdown(summary, `LongMemEval retrieval, run ${runId}`);
      await put("results.jsonl", records.map((r) => JSON.stringify(r)).join("\n") + "\n", "application/x-ndjson");
      await put("summary.json", JSON.stringify(summary, null, 2) + "\n", "application/json");
      await put("summary.md", markdown, "text/markdown; charset=utf-8");
      const output: RunOutput = { runId, questions: records.length, failed: summary.failed, summary, markdown };
      if (settings.baseline) {
        const base = await this.env.BENCH.get(runFile(settings.baseline, "results.jsonl"));
        const compared = base ? compareRuns(parseResults(await base.text()), records) : null;
        output.comparison =
          !compared ? `No results for the run ${settings.baseline}.\n`
          : compared.questions === 0 ? `The runs ${settings.baseline} and ${runId} have no scored question in common.\n`
          : comparisonMarkdown(compared, settings.baseline, runId);
        await put("comparison.md", output.comparison, "text/markdown; charset=utf-8");
      }
      if (settings.reader) {
        // The files LongMemEval's scripts write and read, in the run's question order.
        const answered = answers.filter((a) => a.hypothesis !== undefined);
        const judged = answers.filter((a): a is QaRecord & { hypothesis: string; label: boolean } => a.hypothesis !== undefined && a.label !== undefined);
        const metrics = qaMetrics(judged.map((a) => ({ id: a.id, type: a.type, label: a.label })));
        await put("hypotheses.jsonl", lines(answered.map((a) => hypothesisLine(a.id, a.hypothesis!))), "application/x-ndjson");
        await put(`hypotheses.jsonl${EVAL_RESULTS_SUFFIX}`, lines(judged.map((a) => evalResultLine(a.id, a.hypothesis, a.label))), "application/x-ndjson");
        await put("qa.jsonl", lines(answers.map((a) => JSON.stringify(a))), "application/x-ndjson");
        await put("contexts.jsonl", lines(questions.flatMap((q, i) => (views[i] ? [JSON.stringify({ question_id: q.question_id, items: views[i]!.items, tokens: views[i]!.tokens, text: views[i]!.text })] : []))), "application/x-ndjson");
        const report = { runId, reader: settings.reader, readerEffort: settings.readerEffort, dataset: dataset.sha256, records: answers, metrics, ...(summary.official ? { retrieval: summary.official } : {}) };
        await put("official.md", officialMarkdown(report), "text/markdown; charset=utf-8");
        await put("official.json", JSON.stringify({ reader: settings.reader, readerEffort: settings.readerEffort, judge: JUDGE_MODEL, upstream: UPSTREAM, metrics, retrieval: summary.official ?? null }, null, 2) + "\n", "application/json");
        output.official = { reader: settings.reader, judged: judged.length, failed: answers.length - judged.length, metrics };
      }
      return output;
    });
  }
}

// -------------------------------------------------------------------- BEAM

/** A BEAM run's params (bench/beam.ts): the instance's params of the Workflow rhizome-bench-beam. */
export interface BeamParams extends Omit<RunParams, "questions" | "types" | "sample" | "seed" | "limit" | "baseline"> {
  /** "100K" (default), "500K", "1M" or "10M". */
  tier?: string;
  /** Conversation numbers of the tier, as a list or comma separated. Default: all of the tier. */
  conversations?: number[] | string;
  /** Only these abilities' questions, as a list or comma separated. */
  abilities?: string[] | string;
  /** The first n conversations, after `conversations`. */
  limit?: number;
  /** Workers AI model used to judge BEAM answers. */
  judge?: string;
}

export interface BeamSettings {
  tier: BeamTier;
  conversations: number[];
  abilities: BeamAbility[] | null;
  judge: string;
  /** Everything a LongMemEval run takes too; concurrency counts conversations. */
  common: RunSettings;
}

const BEAM_PARAMS = new Set(["tier", "conversations", "abilities", "limit", "judge"]);
const NOT_FOR_BEAM = new Set(["questions", "types", "sample", "seed", "baseline"]);

/** Checks a BEAM run's params and fills in the defaults, so a typo fails before any conversation runs. */
export function beamSettings(raw: unknown, env: Pick<BenchEnv, MemoryVar | "BEAM_JUDGE_MODEL">): BeamSettings {
  let p = (raw ?? {}) as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      p = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      bad("params must be a JSON object");
    }
  }
  if (!p || typeof p !== "object" || Array.isArray(p)) bad("params must be a JSON object");
  const common: Record<string, unknown> = { extraction: true };
  for (const [key, value] of Object.entries(p)) {
    if (NOT_FOR_BEAM.has(key)) bad(`"${key}" is a LongMemEval param; BEAM runs pick conversations with tier, conversations, abilities and limit`);
    if (!BEAM_PARAMS.has(key)) common[key] = value;
  }
  const tier = (p.tier ?? "100K") as BeamTier;
  if (!(BEAM_TIERS as readonly string[]).includes(tier)) bad(`tier must be one of ${BEAM_TIERS.join(", ")}`);
  const count = BEAM_CONVERSATIONS[tier];
  let conversations = Array.from({ length: count }, (_, i) => i + 1);
  if (p.conversations !== undefined && p.conversations !== null) {
    const list = typeof p.conversations === "string" ? p.conversations.split(",").map((x) => Number(x.trim())) : p.conversations;
    if (!Array.isArray(list) || !list.length || !list.every((n) => Number.isInteger(n) && n >= 1 && n <= count)) bad(`conversations must be numbers from 1 to ${count} for ${tier}`);
    conversations = [...new Set(list as number[])];
  }
  const limit = wholeNumber("limit", p.limit, 1, count);
  if (limit !== undefined) conversations = conversations.slice(0, limit);
  const abilities = names("abilities", p.abilities) ?? null;
  for (const a of abilities ?? []) if (!(BEAM_ABILITIES as readonly string[]).includes(a)) bad(`unknown ability "${a}" (known: ${BEAM_ABILITIES.join(", ")})`);
  const judge = p.judge ?? env.BEAM_JUDGE_MODEL ?? BEAM_JUDGE_MODEL;
  if (typeof judge !== "string" || !/^@[\w-]+\/[\w-]+\/[\w.-]+$/.test(judge)) bad("judge must be a Workers AI model id, e.g. " + BEAM_JUDGE_MODEL);
  // A conversation's embeddings are kept as one object; above 100K they no longer fit a Durable Object's memory well.
  if (common.embeddingCache === undefined) common.embeddingCache = tier === "100K";
  if (common.concurrency === undefined) common.concurrency = Math.min(4, conversations.length);
  return { tier, conversations, abilities: abilities as BeamAbility[] | null, judge, common: runSettings(common, env, true) };
}

export interface BeamOutput {
  runId: string;
  tier: BeamTier;
  conversations: number;
  failed: number;
  metrics: BeamMetrics;
  markdown: string;
}

/** What the run keeps of a conversation between steps: no raw questions, no sessions. */
type BeamEntry = Pick<BeamConversation, "id" | "n" | "sessions" | "messages" | "characters" | "sha256" | "source"> & { key: string; questions: BeamQuestion[] };

/** The view of a question without its text, which goes to runs/<id>/contexts/. */
type BeamViewMeta = Omit<BeamView, "text">;

/** Questions of one conversation answered and judged at a time. */
const BEAM_QUESTION_LANES = 4;

/** A BEAM run: the instance id names it, and its files go to runs/<id>/ in the BENCH bucket. */
export class BeamWorkflow extends WorkflowEntrypoint<BenchEnv, BeamParams> {
  async run(event: Readonly<WorkflowEvent<BeamParams>>, step: WorkflowStep): Promise<BeamOutput> {
    const runId = event.instanceId;
    const settings = beamSettings(event.payload, this.env);
    const { common, tier } = settings;
    const workersReader = common.reader !== null && CF_MODEL_ID.test(common.reader);
    if (common.reader && !workersReader && !this.env.OPENAI_API_KEY) bad("reader needs the Worker secret OPENAI_API_KEY");
    const openai: OpenAiOptions = { apiKey: this.env.OPENAI_API_KEY ?? "", ...(this.env.OPENAI_BASE_URL ? { baseUrl: this.env.OPENAI_BASE_URL } : {}) };
    const put = (file: string, body: string, type: string) => this.env.BENCH.put(runFile(runId, file), body, { httpMetadata: { contentType: type } });

    const entries: BeamEntry[] = [];
    for (const n of settings.conversations) {
      entries.push(
        await step.do(`dataset ${tier}/${n}`, DATASET_STEP, async () => {
          const c = await importConversation(this.env.BENCH, tier, n);
          const questions = settings.abilities ? c.questions.filter((q) => settings.abilities!.includes(q.ability)) : c.questions;
          return { id: c.id, n: c.n, sessions: c.sessions, messages: c.messages, characters: c.characters, sha256: c.sha256, source: c.source, key: beamConversationKey(tier, n), questions };
        }),
      );
    }

    await step.do("config", FILES_STEP, async () => {
      const config = {
        runId,
        created: new Date().toISOString(),
        benchmark: "beam",
        upstream: BEAM_UPSTREAM,
        tier,
        conversations: entries.map((e) => ({ id: e.id, sessions: e.sessions, messages: e.messages, characters: e.characters, sha256: e.sha256, source: e.source, questions: e.questions.length })),
        settings: {
          ai: "workers-ai",
          vars: common.vars,
          extraction: common.extraction,
          reflect: common.reflect,
          features: common.features,
          chunking: common.chunking,
          asOf: common.asOf,
          abilities: settings.abilities,
          embeddingCache: common.embeddingCache,
          aiCache: common.aiCache,
        },
        concurrency: common.concurrency,
        paidRpm: common.paidRpm,
        ...(common.reader ? { reader: common.reader, readerEffort: common.readerEffort, judge: settings.judge } : {}),
        meta: { worker: this.env.CF_VERSION_METADATA ?? null },
      };
      await put("config.json", JSON.stringify(config, null, 2) + "\n", "application/json");
      return null;
    });

    const ingest = async (e: BeamEntry): Promise<{ record?: Omit<ConversationRecord, "views"> & { views: BeamViewMeta[]; aiCache?: { hits: number; misses: number } }; error?: string }> => {
      // With extraction a turn is one or two calls of the paid model, shared with the other conversations.
      const idleTimeoutMs = common.extraction ? Math.max(3_600_000, ((3 * e.sessions * common.concurrency) / common.paidRpm) * 60_000) : Math.max(900_000, e.sessions * 2_000);
      const vectorTimeoutMs = 600_000;
      const config: WorkflowStepConfig = { retries: { limit: 2, delay: "1 minute", backoff: "exponential" }, timeout: (common.reflect ? 2 : 1) * idleTimeoutMs + vectorTimeoutMs + 1_800_000 };
      try {
        type Ingested = Omit<ConversationRecord, "views"> & { views: BeamViewMeta[]; aiCache?: { hits: number; misses: number } };
        const checkpointed = tier === "10M" && !common.extraction && !common.reflect && !common.embeddingCache;
        const jobFor = (tag: string) => ({
          key: e.key,
          userId: `${e.id}-${tag}`,
          vars: common.vars,
          ...(common.features ? { features: common.features } : {}),
          ...(common.chunking ? { chunking: common.chunking } : {}),
          extraction: common.extraction,
          reflect: common.reflect,
          asOf: common.asOf,
          paidRpm: common.paidRpm,
          idleTimeoutMs,
          vectorTimeoutMs,
          ...(common.embeddingCache ? { embeddingCache: true } : {}),
          ...(common.aiCache ? { aiCache: true } : {}),
          questions: e.questions.map((q) => q.id),
        });
        const state = checkpointed ? await step.do(`memory ${e.id}`, FILES_STEP, async () => ({
          tag: crypto.randomUUID().replace(/-/g, "").slice(0, 12), started: Date.now(),
        })) : null;
        const durableId = state ? this.env.MEMORY.idFromName(`${runId}:${e.id}:${state.tag}`) : null;
        if (state && durableId) {
          let cursor = { part: 0, offset: 0, done: false };
          for (let batch = 1; !cursor.done; batch++) {
            const from = cursor;
            cursor = await step.do(`ingest ${e.id} batch ${batch}`, {
              retries: { limit: 5, delay: "1 minute", backoff: "exponential" }, timeout: "45 minutes",
            }, async () => {
              const { part, offset, done } = await this.env.MEMORY.get(durableId).beamBatch(jobFor(state.tag), from);
              return { part, offset, done };
            });
          }
        }
        const record = await step.do(`conversation ${e.id}`, config, async (ctx): Promise<Ingested> => {
          const tag = state?.tag ?? crypto.randomUUID().replace(/-/g, "").slice(0, 12);
          const memory = this.env.MEMORY.get(durableId ?? this.env.MEMORY.idFromName(`${runId}:${e.id}:${ctx.attempt}:${tag}`));
          const out = await memory.beamRun({ ...jobFor(tag), checkpointed });
          if (state) out.ingestMs = Date.now() - state.started;
          // The texts can pass a step's 1 MiB; they go to the bucket, the step keeps the rest.
          await put(`contexts/${e.id}.json`, JSON.stringify(Object.fromEntries(out.views.map((v) => [v.id, v.text]))), "application/json");
          return { ...out, views: out.views.map(({ text: _text, ...meta }) => meta) };
        });
        if (durableId) await step.do(`cleanup ${e.id}`, FILES_STEP, async () => {
          await this.env.MEMORY.get(durableId).finishBeam();
          return null;
        });
        return { record: record as Ingested };
      } catch (err) {
        return { error: String((err as Error)?.message ?? err).slice(0, 500) };
      }
    };

    const answerOne = async (e: BeamEntry, q: BeamQuestion, view: BeamViewMeta | undefined, text: string | undefined, failed: string | undefined): Promise<BeamAnswer> => {
      const base: BeamAnswer = { id: q.id, conversation: e.id, ability: q.ability, question: q.question };
      if (!view || text === undefined) return { ...base, error: failed ? `no recall: ${failed}` : "no recall" };
      const context = { contextItems: view.items, contextTokens: view.tokens, evidence: view.evidence, evidenceCovered: view.evidenceCovered };
      if (!common.reader) return { ...base, ...context };
      try {
        const request = beamReaderRequest(common.reader!, beamReaderPrompt(text, q.question), common.readerEffort);
        const read = await step.do(`answer ${q.id}`, QA_STEP, () =>
          workersReader ? beamWorkersChat(this.env.AI, request.model, request.messages) : openAiStep(request, openai)
        );
        if ("error" in read) return { ...base, ...context, error: `reader: ${read.error}` };
        const hypothesis = read.content.trim();
        const reader = { hypothesis, readerModel: read.model, readerTokens: { prompt: read.promptTokens, completion: read.completionTokens, ...(read.reasoningTokens !== undefined ? { reasoning: read.reasoningTokens } : {}) } };
        const verdict = await step.do(`judge ${q.id}`, QA_STEP, async () => {
          try {
            return await judgeAnswer(q.ability, q.rubric, hypothesis, settings.judge, this.env.AI);
          } catch (err) {
            if (!isRetryableAiError(err)) return { error: String((err as Error)?.message ?? err).slice(0, 500) };
            throw err;
          }
        });
        if ("error" in verdict) return { ...base, ...context, ...reader, error: `judge: ${verdict.error}` };
        return { ...base, ...context, ...reader, verdict };
      } catch (err) {
        return { ...base, ...context, error: String((err as Error)?.message ?? err).slice(0, 500) };
      }
    };

    const records: { id: string; record?: unknown; error?: string }[] = new Array(entries.length);
    const answers: BeamAnswer[][] = new Array(entries.length);
    let next = 0;
    const lane = async () => {
      for (let i = next++; i < entries.length; i = next++) {
        const e = entries[i]!;
        const { record, error } = await ingest(e);
        records[i] = record ? record : { id: e.id, error };
        const texts = record ? await (await this.env.BENCH.get(runFile(runId, `contexts/${e.id}.json`)))?.json<Record<string, string>>() : undefined;
        const views = new Map((record?.views ?? []).map((v) => [v.id, v]));
        const out: BeamAnswer[] = new Array(e.questions.length);
        let q = 0;
        const questionLane = async () => {
          for (let j = q++; j < e.questions.length; j = q++) {
            const question = e.questions[j]!;
            out[j] = await answerOne(e, question, views.get(question.id), texts?.[question.id], error ?? (record && !texts ? "contexts missing" : undefined));
          }
        };
        await Promise.all(Array.from({ length: Math.min(BEAM_QUESTION_LANES, e.questions.length) }, questionLane));
        answers[i] = out;
      }
    };
    await Promise.all(Array.from({ length: Math.min(common.concurrency, entries.length) }, lane));

    return step.do("summary", FILES_STEP, async () => {
      const all = answers.flat();
      const metrics = beamMetrics(all);
      const markdown = beamMarkdown({ runId, tier, reader: common.reader, readerEffort: common.readerEffort, judge: settings.judge, metrics });
      await put("conversations.jsonl", lines(records.map((r) => JSON.stringify(r))), "application/x-ndjson");
      await put("answers.jsonl", lines(all.map((a) => JSON.stringify(a))), "application/x-ndjson");
      await put("beam.md", markdown, "text/markdown; charset=utf-8");
      await put("beam.json", JSON.stringify({ tier, upstream: BEAM_UPSTREAM, reader: common.reader, readerEffort: common.readerEffort, judge: settings.judge, metrics }, null, 2) + "\n", "application/json");
      if (common.reader) {
        // BEAM's own files, per conversation: the answers as answer_generation.py writes them, and the
        // verdicts as run_evaluation.py writes them, so src/evaluation/report_results.py can read them.
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]!;
          const object = await this.env.BENCH.get(e.key);
          if (!object) continue;
          const raw = (await object.json<BeamConversation>()).raw;
          const byId = new Map(answers[i]!.map((a) => [a.id, a]));
          const answered: Record<string, unknown[]> = {};
          const evaluated: Record<string, unknown[]> = {};
          for (const q of e.questions) {
            const a = byId.get(q.id);
            if (!a?.verdict) continue;
            (answered[q.ability] ??= []).push({ ...(raw[q.ability]?.[q.index] as object), llm_response: a.hypothesis });
            const v = a.verdict;
            (evaluated[q.ability] ??= []).push({ ...(v.ordering ?? {}), llm_judge_score: v.llm_judge_score, llm_judge_responses: v.items.map((it) => ({ score: it.score, reason: it.reason ?? "" })) });
          }
          await put(`upstream/${tier}/${e.n}/rhizome.json`, JSON.stringify(answered, null, 4), "application/json");
          await put(`upstream/${tier}/${e.n}/evaluation-results-rhizome.json`, JSON.stringify(evaluated, null, 4), "application/json");
        }
      }
      const failed = records.filter((r) => r.error).length;
      return { runId, tier, conversations: entries.length, failed, metrics, markdown };
    });
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response("rhizome-bench has no HTTP interface. Runs start through the Cloudflare API, see bench/README.md.\n", { status: 404 });
  },
} satisfies ExportedHandler<BenchEnv>;
