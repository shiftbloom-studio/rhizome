// SPDX-License-Identifier: MIT
//
// An OpenAI-compatible server for a Worker's background work (AI_BASE_URL), in place of Workers AI. Every
// chat call goes to it, and with AI_EMBEDDING_MODEL the embeddings too. There is no way back to Workers AI
// for those calls: when the server fails, the work waits and is tried again. The Node server has its own
// setting for the same variables (src/node/server.ts) and does not use this.

import { AiClient } from "./ai-client";
import { type Env, runAi } from "./env";
import { type DreamersMode, dreamersMode } from "./thoughts";
import { CHECK_TEXTS, checkable, offCheck } from "./vectors";

const TIMEOUT_MS = 180_000;
/** A search does not wait longer for its vector: it goes on with the words, as it does when the call fails. */
const SEARCH_MS = 5_000;

export interface EndpointSettings {
  baseUrl: string;
  model: string;
  /** Empty: the server makes no vectors. */
  embeddingModel: string;
}

/** The settings of a Worker's endpoint, or null without one. */
export function endpointSettings(env: Env): EndpointSettings | null {
  const baseUrl = (env.AI_BASE_URL ?? "").trim();
  if (!baseUrl || env.AI instanceof AiClient) return null;
  return { baseUrl, model: (env.AI_MODEL ?? "").trim(), embeddingModel: (env.AI_EMBEDDING_MODEL ?? "").trim() };
}

/** Endpoints whose embedding model was compared with the index's, for as long as this isolate lives. */
const compared = new Map<string, Promise<void>>();

type Input = Parameters<AiClient["run"]>[1];

export class Endpoint {
  /** Read by `generate` (src/memory-object.ts): this server may be asked for JSON mode. */
  readonly jsonMode = true;
  private readonly client: AiClient;

  constructor(
    readonly settings: EndpointSettings,
    apiKey: string | undefined,
    private readonly workersAi: Ai,
  ) {
    // A redirect is an error like any other: it would send the memory to a host nobody chose, and the privacy page names only this one.
    this.client = new AiClient({ provider: "openai", baseUrl: settings.baseUrl, apiKey, timeoutMs: TIMEOUT_MS }, (url, init) => fetch(url, { ...init, redirect: "manual" }));
  }

  /** True for a call this server answers. The rest (reranking, and vectors without AI_EMBEDDING_MODEL) is for Workers AI. */
  takes(input: { messages?: unknown; text?: unknown }): boolean {
    return input.messages !== undefined || (input.text !== undefined && this.settings.embeddingModel !== "");
  }

  /** For the vector of a search query: an error after SEARCH_MS. A comparison under way goes on for the next search. */
  readonly forSearch = {
    run: async (model: string, input: Input): Promise<unknown> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${this.settings.embeddingModel}: no vector within ${SEARCH_MS / 1000} seconds`)), SEARCH_MS);
      });
      try {
        return await Promise.race([this.run(model, input, SEARCH_MS), late]);
      } finally {
        clearTimeout(timer);
      }
    },
  };

  async run(model: string, input: Input, timeoutMs?: number): Promise<unknown> {
    if (!this.takes(input)) return runAi(this.workersAi, model, input);
    if (input.messages) {
      if (!model) throw new Error("AI_BASE_URL is set, but AI_MODEL is not");
      return this.client.run(model, input);
    }
    const key = `${this.settings.baseUrl} ${this.settings.embeddingModel}`;
    const same = compared.get(key) ?? this.compare(model);
    compared.set(key, same);
    await same.catch((err) => {
      compared.delete(key);
      throw err;
    });
    return this.client.run(this.settings.embeddingModel, input, timeoutMs);
  }

  /** The index holds vectors of one model. Another one's among them would make search silently wrong. */
  private async compare(model: string): Promise<void> {
    if (!checkable(model)) throw new Error("AI_EMBEDDING_MODEL works only with bge-m3 as EMBEDDING_MODEL");
    const res = (await this.client.run(this.settings.embeddingModel, { text: [...CHECK_TEXTS] })) as { data: number[][] };
    if (offCheck(res.data) >= 0) throw new Error("the model in AI_EMBEDDING_MODEL makes other vectors than bge-m3, which the index holds");
  }
}

/** How long a dreamer is waited for when an endpoint is there to go on. Without one it is 24 (src/thoughts.ts). */
const PATIENCE_HOURS = "1";

/** DREAMERS as it holds beside an endpoint: "only" keeps work from Workers AI, and the endpoint is not Workers AI. */
export function dreamersBeside(env: Env): DreamersMode {
  const mode = dreamersMode(env);
  return mode === "only" && endpointSettings(env) ? "on" : mode;
}

/**
 * The environment as the memory sees it: the endpoint in the place of Workers AI, and its model for all
 * generative work. Setting the endpoint is enough: it works beside a dreamer whatever DREAMERS says.
 */
export function withEndpoint(env: Env): Env {
  const settings = endpointSettings(env);
  if (!settings) return env;
  const { model } = settings;
  return {
    ...env,
    DREAMERS: dreamersBeside(env),
    DREAMER_PATIENCE_HOURS: env.DREAMER_PATIENCE_HOURS || PATIENCE_HOURS,
    AI: new Endpoint(settings, env.AI_API_KEY, env.AI) as unknown as Ai,
    EXTRACTION_MODEL: env.EXTRACTION_MODEL || model,
    REFLECTION_MODEL: env.REFLECTION_MODEL || model,
    RECORDS_MODEL: env.RECORDS_MODEL || model,
    DREAM_MODEL: env.DREAM_MODEL || model,
  };
}
