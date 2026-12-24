// SPDX-License-Identifier: MIT
//
// The daily limit on Workers AI (AI_DAILY_NEURONS). Workers AI bills in neurons and gives every account
// 10,000 of them a day, reset at 00:00 UTC; what goes over is paid. Every model call takes what it can cost
// at most out of the day's count before it is made, so parallel calls cannot run past the limit together.
// A call that does not fit is not made: background work waits for the next day or for a dreamer, search
// falls back to keywords.
//
// The count is one row in the control database, shared by everyone on the instance. rhizome cannot see what
// other Workers of the same account use, so its default share is smaller than the free volume.
import type { Env } from "./env";
import { Waiting } from "./thoughts";

/** rhizome's default share of the account's 10,000 free neurons a day. */
export const DEFAULT_DAILY_NEURONS = 8_000;

/**
 * Who asks, and how much of the limit they may use up. Imports stop first of all: a mailbox
 * can hold more than a day's volume, and it can wait. So can fields for older notes ("backfill",
 * src/atom-backfill.ts). Then chat models, so vectors can still be made for
 * what was written, and the last part is for search alone.
 */
export type AiLane = "import" | "backfill" | "chat" | "index" | "search";
export const SHARE: Record<AiLane, number> = { import: 0.3, backfill: 0.3, chat: 0.85, index: 0.95, search: 1 };

/** Search takes neurons in small lots, so that most searches do not wait for the control database. */
export const SEARCH_LOT = 40;

/** A call that starts just before midnight may be billed to either day, so background work waits it out. */
const MIDNIGHT_MARGIN_MS = 5 * 60_000;
/** How long background work waits when the count could not be read. */
const UNREADABLE_WAIT_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

/** Start of `last_error` of a job that waits for a limit. Nothing failed, and no try is used. */
export const WAITS = "waits: ";

/** Reason of a wait for room for vectors: no dreamer can help with that, so it is not handed to one (MemoryObject.releaseTo). */
export const NO_ROOM_FOR_VECTORS = "today's model volume for vectors is used up";

/** The day's neurons are used up, or could not be counted. A job that meets it is put off until `until`. */
export class AiLimit extends Waiting {
  constructor(
    readonly until: number,
    reason = "today's model volume is used up",
  ) {
    super(null, 0);
    this.name = "AiLimit";
    this.message = `${WAITS}${reason}`;
  }
}

/** Neurons rhizome may use per UTC day, or null without a limit. A value that is no number gets the default, never "no limit". */
export function dailyNeurons(env: { AI_DAILY_NEURONS?: string }): number | null {
  const v = (env.AI_DAILY_NEURONS ?? "").trim().toLowerCase();
  if (v === "off") return null;
  const n = Number(v);
  return v === "" || !Number.isFinite(n) || n < 0 ? DEFAULT_DAILY_NEURONS : n;
}

/** Neurons per million tokens, in and out: https://developers.cloudflare.com/workers-ai/platform/pricing/ (2026-12-22). */
const RATES: Record<string, [number, number]> = {
  "@cf/baai/bge-m3": [1_075, 0],
  "@cf/baai/bge-small-en-v1.5": [1_841, 0],
  "@cf/baai/bge-base-en-v1.5": [6_058, 0],
  "@cf/baai/bge-large-en-v1.5": [18_582, 0],
  "@cf/baai/bge-reranker-base": [283, 0],
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017": [27_273, 109_091],
  "@cf/deepseek-ai/deepseek-v4.1-flash-1214": [27_273, 109_091],
  "@cf/deepseek-ai/deepseek-v4-flash-0731": [40_000, 120_000],
  "@cf/zai-org/glm-5.3": [127_273, 400_000],
  "@cf/zai-org/glm-5.3-flash": [13_636, 45_455],
  "@cf/zai-org/glm-4.7-flash": [5_500, 36_400],
  "@cf/meta/llama-4-scout-17b-16e-instruct": [24_545, 77_273],
  "@cf/openai/gpt-oss-120b": [31_818, 68_182],
  "@cf/openai/gpt-oss-20b": [18_182, 27_273],
  "@cf/qwen/qwen3-30b-a3b-fp8": [4_625, 30_475],
  "@cf/google/gemma-4-26b-a4b-it": [9_091, 27_273],
};
/** A model that is not listed counts like the dearest ones. */
const UNKNOWN_RATE: [number, number] = [150_000, 450_000];

export function neurons(model: string, tokensIn: number, tokensOut: number): number {
  const [i, o] = RATES[model] ?? UNKNOWN_RATE;
  return (tokensIn * i + tokensOut * o) / 1_000_000;
}

/** Tokens a text has at most: half of its letters and spaces, and all of its digits, signs and other scripts. */
function tokensAtMost(text: string): number {
  let half = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i) | 32;
    if (c === 32 || (c >= 97 && c <= 122)) half++;
  }
  return Math.ceil(text.length - half / 2) + 2;
}

export interface AiInput {
  text?: string[];
  query?: string;
  contexts?: { text: string }[];
  messages?: { role?: string; content: string }[];
  max_tokens?: number;
}

/** What a call can cost at most, in neurons. */
export function costAtMost(model: string, input: AiInput): number {
  // Embeddings are billed as if every text of the call were as long as its longest.
  if (input.text) return neurons(model, input.text.length * Math.min(input.text.reduce((n, t) => Math.max(n, tokensAtMost(t)), 0), 8_192), 0);
  // The reranker reads up to 512 tokens a pair and fills shorter ones up.
  if (input.contexts) return neurons(model, input.contexts.length * 512, 0);
  const said = (input.messages ?? []).reduce((n, m) => n + tokensAtMost(m.content) + 20, 0);
  return neurons(model, said, input.max_tokens ?? 4_096);
}

export interface Held {
  day: string;
  neurons: number;
}

const KEY = "ai_neurons";
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
export const nextMidnight = (now: number) => (Math.floor(now / DAY_MS) + 1) * DAY_MS;

/**
 * Takes neurons out of the day's count, or throws AiLimit. One statement checks and counts, so calls
 * of different people cannot both take the last ones. Fails closed: without a count there is no call.
 */
export async function takeNeurons(env: Pick<Env, "CONTROL_DB">, limit: number, lane: AiLane, cost: number): Promise<Held> {
  const now = Date.now();
  const midnight = nextMidnight(now);
  if (lane !== "search" && midnight - now < MIDNIGHT_MARGIN_MS) throw new AiLimit(midnight, "the day is about to end");
  const day = utcDay(now);
  let row: { value: string } | null;
  try {
    // The value is "<day>|<neurons>": a new day starts at zero, and a call that is late does not bring an old day back.
    row = await env.CONTROL_DB.prepare(
      `INSERT INTO settings (key, value, updated_at) SELECT '${KEY}', ?1 || '|' || ?2, ?4 WHERE ?2 <= ?3
       ON CONFLICT (key) DO UPDATE SET updated_at = ?4,
         value = ?1 || '|' || (CASE WHEN substr(value, 1, 10) = ?1 THEN CAST(substr(value, 12) AS REAL) ELSE 0 END + ?2)
       WHERE substr(value, 1, 10) <= ?1
         AND CASE WHEN substr(value, 1, 10) = ?1 THEN CAST(substr(value, 12) AS REAL) ELSE 0 END + ?2 <= ?3
       RETURNING value`,
    )
      .bind(day, cost, limit * SHARE[lane], now)
      .first<{ value: string }>();
  } catch (err) {
    console.error("model volume: count not readable, no call is made", String(err));
    throw new AiLimit(now + UNREADABLE_WAIT_MS, "the count of today's model volume could not be read");
  }
  if (!row) throw new AiLimit(midnight, lane === "import" ? "today's share for imports is used up" : undefined);
  return { day, neurons: cost };
}

/** Corrects the count once a call says what it really cost. Without an answer the higher estimate stays. */
export async function settleNeurons(env: Pick<Env, "CONTROL_DB">, held: Held, actual: number): Promise<void> {
  try {
    await env.CONTROL_DB.prepare(
      `UPDATE settings SET value = ?1 || '|' || MAX(CAST(substr(value, 12) AS REAL) + ?2, 0) WHERE key = '${KEY}' AND substr(value, 1, 10) = ?1`,
    )
      .bind(held.day, actual - held.neurons)
      .run();
  } catch (err) {
    console.error("model volume: count not corrected", String(err));
  }
}
