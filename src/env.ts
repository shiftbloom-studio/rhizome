// SPDX-License-Identifier: MIT
import type { MemoryObject } from "./memory-object";
import type { StemBinding } from "./stem";

export interface Env {
  /** One Durable Object per human. Holds every scope of that person's memory. */
  MEMORY: DurableObjectNamespace<MemoryObject>;
  /** Control plane: users, agent clients, hashed API keys. No memory content. */
  CONTROL_DB: D1Database;
  /** Raw episodes, verbatim. The lossless source every derived index can be rebuilt from. */
  EPISODES: R2Bucket;
  /** Semantic index. Namespace = user id, metadata `scope` and `kind` are indexed, and `day` (event day) for VECTOR_FILTERS. */
  VECTORS: VectorizeIndex;
  AI: Ai;
  /**
   * "off": no model is ever called, neither Workers AI nor an OpenAI-compatible server nor a dreamer.
   * Notes, keyword search, the map, import and export keep working; extraction, records, dispute
   * settling, dreaming, nightly summaries, embeddings and reranking stop, whatever their own vars say.
   * Notes written meanwhile get their vectors once models are on again. Default: models on.
   */
  MODELS?: string;
  /**
   * The most rhizome may use of Workers AI per UTC day, in neurons, over all people (src/ai-limit.ts).
   * Checked before every call. Cloudflare gives an account 10,000 a day for free, shared by all its
   * Workers. Default: 8000. "off": no limit. On Node with an OpenAI-compatible server there is none.
   */
  AI_DAILY_NEURONS?: string;
  /**
   * An OpenAI-compatible server (base URL with /v1) for the generative work, on a Worker (src/endpoint.ts).
   * Workers AI then gets no chat call, also not when the server fails. It works beside a dreamer, which
   * comes first for DREAMER_PATIENCE_HOURS (then 1 by default), also with DREAMERS=only. Not counted in
   * AI_DAILY_NEURONS. Default: none.
   * On Node these variables name the server for every call (see .env.example).
   */
  AI_BASE_URL?: string;
  /** Secret. The server's key, sent as a bearer token. */
  AI_API_KEY?: string;
  /** The chat model at AI_BASE_URL. EXTRACTION_MODEL, REFLECTION_MODEL, RECORDS_MODEL and DREAM_MODEL go before it for their work. */
  AI_MODEL?: string;
  /** bge-m3 under the name it has at AI_BASE_URL. Vectors, also those of search queries, are then made there. Default: they are not. */
  AI_EMBEDDING_MODEL?: string;
  /**
   * Days your backups of the database reach back, for deletion receipts (src/receipts.ts). On
   * Cloudflare the platform's own 30 days always count; on Node the default is 0, no copies.
   */
  RECOVERY_DAYS?: string;
  /**
   * How far "forget" goes for the same words from another source (docs/deletion.md). "keep", the default: they stay
   * and the answer names them. "delete": they go too. A request can choose with `equal`.
   */
  FORGET_EQUAL?: string;
  /** Optional per-key rate limiter. */
  RATE_LIMITER?: RateLimit;

  /** Secret. The shared, break-glass token for the /v1/admin endpoints; named admins (src/admins.ts) hold tokens of their own. */
  ADMIN_TOKEN?: string;
  /**
   * The company's name, where admins and the people whose memories they run are different people. With it, a
   * key an admin issues waits for the person's approval, and changing a person's address or stem account
   * takes two named admins (src/approvals.ts). Default: empty, and an admin's key works at once.
   */
  COMPANY?: string;
  EMBEDDING_MODEL?: string;
  RERANK_MODEL?: string;
  /** Model that turns episodes into notes. Default: DeepSeek V4.1 Flash on Workers AI. */
  EXTRACTION_MODEL?: string;
  /** Model for nightly reflection (profile distillation, project summaries). Default: GLM 5.3. */
  REFLECTION_MODEL?: string;
  /**
   * "on": nightly reflection settles disputed notes by trust and time, and asks the
   * extraction model about the pairs the trust ladder cannot decide (at most 20 a night). Default: on (unset follows the
   * flag in stem, src/flags.ts); "off" turns it off.
   */
  DISPUTE_RESOLUTION?: string;
  /**
   * "on": dreaming (src/dreaming.ts). When the person has been away for 10 minutes, and after each nightly
   * reflection, a cheap model walks every note in neighbourhoods of related notes: merges repeats, marks notes a
   * later one replaced, rewrites unclear notes and writes rollup notes that list every instance of one kind of thing.
   * Default: on (unset follows the flag dreaming in stem, src/flags.ts); "off" turns it off. Needs extraction.
   */
  DREAMING?: string;
  /** Model for dreaming. Default: EXTRACTION_MODEL, else DeepSeek V4.1 Flash on Workers AI, without thinking. */
  DREAM_MODEL?: string;
  /** Model calls (neighbourhoods) for dreaming per person and UTC day. Default: 100 (about 4,000 neurons). */
  DREAM_DAILY_LIMIT?: string;
  /** Days before dreaming reads a note again that it has read before. Default: 30. "0" or "off": it only reads new notes. */
  DREAM_REVIEW_DAYS?: string;
  /**
   * Dreamers (src/thoughts.ts, docs/dreamers.md): the person's own machine does the generative work.
   * Unset or "off": no dreamer API, every job calls the instance's own model. "on": for a person with a
   * dreamer, jobs wait for it and fall back to the instance's own model after DREAMER_PATIENCE_HOURS.
   * "only": the instance's chat models are never called; work waits until a dreamer shows up.
   * Embeddings and reranking stay on the instance's own model in every mode.
   */
  DREAMERS?: string;
  /**
   * "dreamer": what comes in is read, filed and embedded by the agent that brings it or by dreamers (docs/dreamers.md). From the
   * arrival of a conversation or note until its facts, records, fields and vectors are stored, the
   * instance's own models are never called, whatever DREAMERS and DREAMER_PATIENCE_HOURS say. It waits
   * for a dreamer as long as that takes; meanwhile it is saved and found by its words. Turns DREAMERS on.
   * Unset: DREAMERS decides, and vectors come from the instance's own model.
   */
  INGESTION?: string;
  /** DREAMERS=on: hours a thought waits for a dreamer before the instance's own model answers it. Default: 24. */
  DREAMER_PATIENCE_HOURS?: string;
  /**
   * "on": the ledger records which connector was given which memory and tells it once,
   * on its next get_context or recall, when that memory was replaced or deleted. Default: on (unset follows the
   * flag in stem, src/flags.ts); "off" turns it off.
   */
  LEDGER?: string;
  /**
   * "on": anonymous MCP usage analytics to PostHog (tool name, outcome, latency, sizes,
   * client software). Needs POSTHOG_KEY and POSTHOG_HOST. See src/analytics.ts. Default: off.
   */
  MCP_ANALYTICS?: string;
  /**
   * "on": feature flags from stem (src/flags.ts). Needs the STEM binding. Flag vars that are not set take the
   * value an operator set on stem's Flags page for this app: ledger, standing-orders, open-loops,
   * dispute-resolution, dreaming, records, sharing, atoms, fading. Default: off (then those vars, when unset, are on).
   */
  STEM_FLAGS?: string;
  /** PostHog project API key (phc_...). Set as a secret or deploy variable, never committed. */
  POSTHOG_KEY?: string;
  /** PostHog ingestion host, e.g. https://eu.i.posthog.com or https://us.i.posthog.com. */
  POSTHOG_HOST?: string;
  /** "on": open loops. Agents can open a loop with a due time, get_context leads with what is due, close_loop ends it. Default: on (unset follows its flag in stem, src/flags.ts); "off" turns it off. */
  OPEN_LOOPS?: string;
  /**
   * "on": records (src/records.ts). Every note is filed into a typed row (category, tags, quantity,
   * date) by RECORDS_MODEL; the recall step "records" then adds every note of the kind a query asks
   * for, and the query_records tool lists, counts and sums them. Default: on (unset follows the
   * flag in stem, src/flags.ts); "off" turns it off.
   */
  RECORDS?: string;
  /**
   * "on": a person can open one project of their memory to one named colleague until a date, to read and to mark what they read
   * (src/shares.ts, docs/sharing.md). Default: on (unset follows the flag in stem, src/flags.ts); "off"
   * closes every share and hides the feature.
   */
  SHARING?: string;
  /**
   * Which fields atoms have (src/atoms.ts, docs/atoms.md): a JSON object laid over the shipped default.
   * An override in the control database's settings wins. Default: the shipped fields.
   */
  ATOM_FIELDS?: string;
  /**
   * "on": agents can write atoms (src/atoms.ts), with the MCP tool `record` and POST /v1/memory/atoms.
   * Recall and get_context then read them beside the notes. Default: on (unset follows the
   * flag in stem, src/flags.ts); "off" turns both off and keeps what is stored.
   */
  ATOMS?: string;
  /**
   * "on": interim notes, such as the state of a release, a block or a question that waits for an answer, fade (src/interim.ts):
   * one or two weeks after they were last said they are no longer handed out, and Dreaming leaves them alone. Nothing is deleted.
   * Default: on (unset follows the flag in stem, src/flags.ts); "off" makes every note last.
   */
  FADING?: string;
  /**
   * Notes from before there were atoms get theirs in the background (src/atom-backfill.ts): how many
   * questions, of up to 10 notes each, the instance's own model gets per person and UTC day.
   * Default: 4 (about 1,000 neurons). "0": only a dreamer does it. "off": nobody does.
   */
  ATOM_BACKFILL_DAILY?: string;
  /** Model that files notes into records. Default: Llama 4 Scout on Workers AI. */
  RECORDS_MODEL?: string;
  /**
   * "on": recall inside a time window also asks Vectorize with a range filter on the event day.
   * Needs a number metadata index `day` on the index (see README). Default: off.
   */
  VECTOR_FILTERS?: string;
  /** "off" disables fact extraction from episodes. */
  EXTRACTION?: string;
  /** "on" turns on standing orders: rules checked against agents' tool calls (src/orders.ts). Default: on (unset follows its flag in stem, src/flags.ts); "off" turns it off. */
  STANDING_ORDERS?: string;
  /** Recall steps, comma separated: abstain, diversity, evidence, time, keys, turns, records, "all" or "none". Default: all. */
  RECALL_FEATURES?: string;
  /** How conversations are cut for search: "fixed" (1,200 characters, default) or "rounds" (one question and its answers). */
  CHUNKING?: string;
  /** Episodes per person and UTC day that the instance's own model reads. The rest wait for the next day or a dreamer. Default: 200. "0": none are read. */
  EXTRACTION_DAILY_LIMIT?: string;

  /** Static files of the memory explorer. */
  ASSETS?: Fetcher;

  /** How people sign in to the explorer and the consent page: "stem" (default), "password", "proxy" or "access". See src/identity.ts. */
  AUTH_MODE?: string;
  /** AUTH_MODE=password: the one email address that may sign in, and its password (secret). */
  LOGIN_EMAIL?: string;
  LOGIN_PASSWORD?: string;
  /** AUTH_MODE=proxy: request header with the signed-in email, e.g. Remote-Email or Tailscale-User-Login. */
  PROXY_AUTH_HEADER?: string;
  /** AUTH_MODE=proxy: at least 32 characters, sent by the proxy in x-rhizome-proxy-secret. Required unless PROXY_TRUSTED_IPS is used. */
  PROXY_AUTH_SECRET?: string;
  /** AUTH_MODE=proxy on Node only: addresses or IPv4 ranges the proxy connects from (checked against the TCP peer). */
  PROXY_TRUSTED_IPS?: string;
  /** AUTH_MODE=access: Cloudflare Access application audience tag. */
  ACCESS_AUD?: string;
  /** AUTH_MODE=access: Cloudflare Access team domain, e.g. example.cloudflareaccess.com. */
  ACCESS_TEAM_DOMAIN?: string;
  /** Optional stricter limiter for /auth/login with AUTH_MODE=password. Falls back to RATE_LIMITER. */
  LOGIN_RATE_LIMITER?: RateLimit;

  /** stem's origin, the OpenID Connect issuer people sign in with, e.g. https://stem.example.com. See src/stem.ts. */
  STEM_ISSUER?: string;
  /** rhizome's confidential client in stem, and its secret. */
  STEM_CLIENT_ID?: string;
  STEM_CLIENT_SECRET?: string;
  /** rhizome's app id in stem. Members of the app's organizations get a memory. Default: rhizome. */
  STEM_APP?: string;
  /** Optional service binding to stem's AppGateway entrypoint (same Cloudflare account). Without it: HTTPS to STEM_ISSUER. */
  STEM?: StemBinding;
  /** Secret, at least 32 characters. Signs the sign-in state and encrypts the stem tokens kept for a session; signs session cookies (password) and consent tokens (proxy). */
  SESSION_SECRET?: string;

  /** Operator details for the imprint and privacy pages. Set at deploy time, never committed. */
  OPERATOR_NAME?: string;
  OPERATOR_BUSINESS?: string;
  OPERATOR_STREET?: string;
  OPERATOR_CITY?: string;
  OPERATOR_COUNTRY_EN?: string;
  OPERATOR_COUNTRY_DE?: string;
  OPERATOR_EMAIL?: string;
  OPERATOR_PHONE?: string;
  SUPERVISORY_AUTHORITY?: string;
}

export const DEFAULT_EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const DEFAULT_RERANK_MODEL = "@cf/baai/bge-reranker-base";

/** True when MODELS=off: nothing may call a model (see Env.MODELS). */
export function modelsOff(env: { MODELS?: string }): boolean {
  return (env.MODELS ?? "").trim().toLowerCase() === "off";
}

/** The company's name when COMPANY is set, else null (see Env.COMPANY). */
export function companyName(env: { COMPANY?: string }): string | null {
  const name = (env.COMPANY ?? "").trim();
  return name && name.toLowerCase() !== "off" ? name : null;
}

/** Thrown by a model call that MODELS=off forbids; callers that can do without a model catch it. */
export class ModelsOffError extends Error {
  constructor() {
    super("models are off on this instance (MODELS=off)");
    this.name = "ModelsOffError";
  }
}

/** Workers AI call with a loose type: model ids are configuration, not literals. */
export async function runAi<T>(ai: Ai, model: string, input: unknown): Promise<T> {
  const run = ai.run as unknown as (model: string, input: unknown) => Promise<unknown>;
  return (await run.call(ai, model, input)) as T;
}
