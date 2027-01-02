// SPDX-License-Identifier: MIT
//
// Who does the model work of a memory and what it may use: the settings, the calls to Workers AI or an
// endpoint, and the day's model volume (src/ai-limit.ts).

import { Endpoint } from "../endpoint";
import { DEFAULT_EMBEDDING_MODEL, ModelsOffError, modelsOff, runAi } from "../env";
import {
  AiLimit,
  costAtMost,
  dailyNeurons,
  neurons,
  NO_ROOM_FOR_VECTORS,
  SEARCH_LOT,
  SHARE,
  settleNeurons,
  takeNeurons,
  WAITS,
  type AiInput,
  type AiLane,
} from "../ai-limit";
import { utcDay } from "../chain";
import { classOfPrompt, dreamersMode, ingestionByDreamer, INGESTION_CLASSES, INGESTION_JOBS, type DreamersMode } from "../thoughts";
import { aiText, parseJsonObject } from "../intel";
import { EMBED_CHARS } from "../vectors";
import { CAPPED, MAX_JOB_ATTEMPTS, OUTBOX_IMPORT, TYPE_IMPORTS, quoteSql } from "./shared";
import { Part } from "./part";

/** Workers AI gave no answer and bills nothing: turned away (rate limit, no capacity), timed out (3046) or closed (499). */
const UNBILLED_AI_CALL = /\b(429|499|3040|3046)\b|rate.?limit|too many requests|capacity temporarily exceeded|out of capacity/i;

export class Models extends Part {
  /**
   * Caps fact extraction per person and UTC day (EXTRACTION_DAILY_LIMIT, default 200),
   * so a chatty or misbehaving agent cannot run up Workers AI usage. Episodes over
   * the cap are stored and searchable at once, and are read on a later day or by a dreamer.
   */
  takeExtractionBudget(): boolean {
    const limit = Number(this.env.EXTRACTION_DAILY_LIMIT ?? 200);
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    const [d, n] = (this.memory.meta("extraction_budget") ?? "").split("|");
    const used = d === day ? Number(n) || 0 : 0;
    if (Number.isFinite(limit) && used >= limit) return false;
    this.memory.setMeta("extraction_budget", `${day}|${used + 1}`);
    return true;
  }

  get vectorFiltersOn(): boolean {
    return (this.env.VECTOR_FILTERS ?? "").trim().toLowerCase() === "on";
  }

  get recordsOn(): boolean {
    return (this.memory.flagEnv().RECORDS ?? "").trim().toLowerCase() === "on";
  }

  /** With a daily model volume, imported notes are filed by a job of their own, so that one that waits does not hold up the others. */
  get importsApart(): boolean {
    return dailyNeurons(this.env) !== null;
  }

  get extractionEnabled(): boolean {
    return !this.modelsOff && (this.env.EXTRACTION ?? "on") !== "off";
  }

  /** MODELS=off: no model call of any kind. The flag vars that need one read "off" (src/flags.ts). */
  get modelsOff(): boolean {
    return modelsOff(this.env);
  }

  /** Until when new vectors wait for model volume (src/ai-limit.ts). 0 when they never did. */
  get vectorsWait(): number {
    return dailyNeurons(this.env) === null || this.ingestsByDreamer || this.endpoint?.settings.embeddingModel ? 0 : Number(this.memory.meta("ai_vectors_wait") ?? 0);
  }

  /** Until when the vectors of imported notes wait, because the imports' share of the day is used up. */
  get importsWait(): number {
    return dailyNeurons(this.env) === null || this.ingestsByDreamer || this.endpoint?.settings.embeddingModel ? 0 : Number(this.memory.meta("ai_imports_wait") ?? 0);
  }

  /**
   * Calls a model, if today's volume has room for it (src/ai-limit.ts), and throws AiLimit if not.
   * Every model call goes through here.
   */
  async callAi<T>(lane: AiLane, model: string, input: AiInput & Record<string, unknown>): Promise<T> {
    // An endpoint of the operator's choice (src/endpoint.ts) is not Workers AI: nothing is counted or refused.
    if (this.endpoint?.takes(input)) return runAi<T>((lane === "search" ? this.endpoint.forSearch : this.endpoint) as unknown as Ai, model, input);
    // INGESTION=dreamer: whatever path led here, no model of the instance touches what comes in.
    const cls = classOfPrompt(String(input.messages?.[0]?.content ?? ""));
    const incoming = INGESTION_JOBS.includes(this.memory.jobs.run?.kind ?? "") || (cls !== null && (INGESTION_CLASSES.includes(cls) || cls === "entities"));
    if (ingestionByDreamer(this.env) && lane !== "search" && (lane !== "chat" || incoming)) {
      throw new Error(`INGESTION=dreamer: the instance's own model was not called (${lane}, ${this.memory.jobs.run?.kind ?? "no job"})`);
    }
    const limit = dailyNeurons(this.env);
    if (limit === null) return runAi<T>(this.env.AI, model, input);
    const cost = costAtMost(model, input);
    if (lane === "search") {
      await this.takeForSearch(limit, cost);
      return runAi<T>(this.env.AI, model, input);
    }
    let held;
    try {
      held = await takeNeurons(this.env, limit, lane, cost);
    } catch (err) {
      // Remembered so that whoever saves the next conversation can be told.
      if (lane === "chat" && err instanceof AiLimit) {
        this.memory.setMeta("ai_chat_wait", String(err.until));
        // The conversations behind this one wait too (see `extract`), unless it is too long for any day.
        if (this.memory.jobs.run?.kind === "extract" && cost <= limit * SHARE.chat) this.memory.setMeta("ai_read_wait", String(err.until));
      }
      throw err;
    }
    let res: T;
    try {
      res = await runAi<T>(this.env.AI, model, input);
    } catch (err) {
      // After an error that may have been billed the estimate stays.
      if (UNBILLED_AI_CALL.test(String(err))) await settleNeurons(this.env, held, 0);
      throw err;
    }
    const usage = (res as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; neurons?: unknown } } | null)?.usage;
    const [sent, wrote, billed] = [Number(usage?.prompt_tokens), Number(usage?.completion_tokens), Number(usage?.neurons)];
    // What Workers AI says it billed: input it had in its cache costs a fraction of the listed rate.
    if (billed > 0 && Number.isFinite(billed)) await settleNeurons(this.env, held, billed);
    else if (input.messages && sent > 0 && wrote >= 0) await settleNeurons(this.env, held, neurons(model, sent, wrote));
    return res;
  }

  /** Pays a search from the lot this memory holds, and takes a new lot when it runs out. */
  private async takeForSearch(limit: number, cost: number): Promise<void> {
    const left = () => {
      const [day, n] = (this.memory.meta("ai_search_lot") ?? "").split("|");
      return day === utcDay(Date.now()) ? Number(n) || 0 : 0;
    };
    const keep = (n: number) => this.memory.setMeta("ai_search_lot", `${utcDay(Date.now())}|${n}`);
    const now = left();
    if (now >= cost) return keep(now - cost);
    try {
      const held = await takeNeurons(this.env, limit, "search", cost + SEARCH_LOT);
      if (held.day === utcDay(Date.now())) keep(left() + SEARCH_LOT);
    } catch {
      // No room for a whole lot: the last neurons of the day still pay for single searches.
      await takeNeurons(this.env, limit, "search", cost);
    }
  }

  /** What waits for a limit of the instance's own models, for stats. Undefined when nothing does. */
  limitStats() {
    if (this.modelsOff) return undefined;
    const now = Date.now();
    const jobs = this.sql
      .exec(
        `SELECT kind, COUNT(*) AS n, MIN(not_before) AS t, SUM(last_error = ?) AS capped, SUM(kind = 'type' AND ref = ?) AS imports
         FROM jobs WHERE waiting = 0 AND attempts < ? AND not_before > ? AND last_error LIKE '${WAITS}%' GROUP BY kind`,
        CAPPED, TYPE_IMPORTS, MAX_JOB_ATTEMPTS, now,
      )
      .toArray();
    const all = this.vectorsWait > now;
    const wait = all ? this.vectorsWait : this.importsWait;
    const vectors = wait > now ? Number(this.sql.exec(`SELECT COUNT(*) AS n FROM outbox WHERE op = 'upsert'${all ? "" : ` AND created_at = ${OUTBOX_IMPORT}`}`).toArray()[0]?.n ?? 0) : 0;
    if (!jobs.length && !vectors) return undefined;
    const conversations = Number(jobs.find((j) => j.kind === "extract")?.n ?? 0);
    const count = jobs.reduce((n, j) => n + Number(j.n), 0);
    const sum = (key: string) => jobs.reduce((n, j) => n + Number(j[key]), 0);
    const imports = (vectors > 0 && !all) || sum("imports") > 0;
    return {
      // "volume": today's model volume is used up. "imports": only the share of it that imports may use is.
      // "conversations": only EXTRACTION_DAILY_LIMIT is.
      reason: (vectors > 0 && all) || sum("capped") + sum("imports") < count ? ("volume" as const) : imports ? ("imports" as const) : ("conversations" as const),
      conversations,
      other: count - conversations,
      vectors,
      until: new Date(Math.min(...jobs.map((j) => Number(j.t)), ...(vectors ? [wait] : []))).toISOString(),
    };
  }

  get embeddingModel(): string {
    return this.env.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL;
  }

  async embed(texts: string[], lane: "index" | "import" | "search" = "index"): Promise<number[][]> {
    if (this.modelsOff) throw new ModelsOffError();
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 50) {
      const part = texts.slice(i, i + 50).map((t) => t.slice(0, EMBED_CHARS));
      const emb = await this.callAi<{ data?: number[][] }>(lane, this.embeddingModel, { text: part }).catch((err) => {
        throw err instanceof AiLimit && lane !== "search" ? new AiLimit(err.until, NO_ROOM_FOR_VECTORS) : err;
      });
      // One vector per text, or nothing: a short answer would file vectors under the wrong texts.
      if (!Array.isArray(emb?.data) || emb.data.length !== part.length || emb.data.some((v) => !v?.length)) {
        throw new Error(`embedding model returned ${Array.isArray(emb?.data) ? emb.data.length : "no"} usable vectors for ${part.length} texts`);
      }
      out.push(...emb.data);
    }
    return out;
  }

  /** Tokens the instance's own chat model was sent and wrote since this object woke (see `generate`). */
  spent = { in: 0, out: 0 };

  async generate(model: string, system: string, user: string, maxTokens: number, extra?: Record<string, unknown>, json = false): Promise<string> {
    if (this.modelsOff) throw new ModelsOffError();
    if (this.dreamers !== "off") {
      // Dreamers (src/thoughts.ts): the answer comes from a thought, or the job waits for it.
      const thought = await this.memory.thoughts.think(system, user, maxTokens, { json, thinking: extra?.reasoning_effort !== "none", temperature: 0 });
      if (thought !== null) return thought;
    }
    // Work that can wait has a smaller share of the day.
    const lane = this.memory.jobs.run?.kind === "backfill" ? "backfill" : this.memory.jobs.run?.kind === "type" && this.memory.jobs.run.ref === TYPE_IMPORTS ? "import" : "chat";
    const res = await this.callAi<unknown>(lane, model, {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: maxTokens,
      temperature: 0,
      // Only the AI client of the Node server says so (src/node/ai.ts): JSON answers in JSON mode and without
      // thinking, which would use up the answer's length. Workers AI is asked as before.
      ...(json && (this.env.AI as { jsonMode?: unknown }).jsonMode === true ? { response_format: { type: "json_object" }, reasoning_effort: "none" } : {}),
      ...extra,
    });
    const text = aiText(res);
    // What the call cost, as the provider counts it; estimated from the text when it does not say.
    const usage = (res as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | null)?.usage;
    this.spent.in += Number(usage?.prompt_tokens) || Math.ceil((system.length + user.length) / 3);
    this.spent.out += Number(usage?.completion_tokens) || Math.ceil(text.length / 3);
    return text;
  }

  /** Asks a model for JSON, validates it and retries once with the error. */
  async generateJson<T>(
    model: string,
    system: string,
    user: string,
    validate: (raw: unknown) => T,
    maxTokens = 3000,
    extra?: Record<string, unknown>,
    tries = 2,
  ): Promise<T> {
    let prompt = user;
    let lastError = "";
    for (let attempt = 0; attempt < tries; attempt++) {
      const text = await this.generate(model, system, prompt, maxTokens, extra, true);
      try {
        return validate(parseJsonObject(text));
      } catch (err) {
        lastError = String(err);
        prompt = `${user}\n\nYour previous answer could not be used (${lastError}). Answer again with only the JSON object.`;
      }
    }
    throw new Error(`model output invalid ${tries === 1 ? "once" : "twice"}: ${lastError}`);
  }

  get dreamers(): DreamersMode {
    return dreamersMode(this.env);
  }

  /** The OpenAI-compatible server that does the generative work in place of Workers AI, when one is set. */
  get endpoint(): Endpoint | null {
    return this.env.AI instanceof Endpoint ? this.env.AI : null;
  }

  /** INGESTION=dreamer: the instance makes no vectors of what comes in (src/env.ts), unless its endpoint does. */
  get ingestsByDreamer(): boolean {
    return ingestionByDreamer(this.env) && !this.endpoint?.settings.embeddingModel;
  }

  /** INGESTION=dreamer: the instance reads nothing of what comes in. With an endpoint it does, when no dreamer did. */
  get readsByDreamer(): boolean {
    return ingestionByDreamer(this.env) && !this.endpoint;
  }

  /** DREAMERS as it holds for one kind of job: INGESTION=dreamer makes it "only" for the work on what comes in. */
  dreamersFor(kind: string): DreamersMode {
    return this.readsByDreamer && INGESTION_JOBS.includes(kind) ? "only" : this.dreamers;
  }

  /** SQL condition on parked jobs that the instance's own model takes over when the dreamer's patience is up. */
  get fallsBack(): string {
    if (this.dreamers !== "on") return "0";
    return this.readsByDreamer ? `kind NOT IN (${INGESTION_JOBS.map(quoteSql).join(", ")})` : "1";
  }
}
