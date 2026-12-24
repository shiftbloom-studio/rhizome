// SPDX-License-Identifier: MIT
// The Workers AI binding for other servers. rhizome makes three kinds of calls: embeddings
// ({ text }), chat ({ messages }) and reranking ({ query, contexts }). They go to
//
//   openai      any OpenAI-compatible server: Ollama, LM Studio, llama.cpp, vLLM, LocalAI or OpenAI itself
//   cloudflare  Workers AI over its REST API, with the same models as the Worker
//
// Reranking is optional with "openai": without AI_RERANK_URL recall keeps its fused order.
// The Node server uses it for every call (src/node/ai.ts), a Worker for what AI_BASE_URL covers (src/endpoint.ts).

import { trimEndChars } from "./text";

/** The part of fetch that `post` needs. */
export type Send = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Pick<Response, "ok" | "status" | "text">>;

export interface AiConfig {
  provider: "openai" | "cloudflare";
  /** openai: base URL including /v1, e.g. http://localhost:11434/v1 */
  baseUrl?: string;
  apiKey?: string;
  /** openai: a /rerank endpoint (Jina/Cohere style, served by llama.cpp, vLLM, TEI, Infinity, ...). */
  rerankUrl?: string;
  /** cloudflare: account id; apiKey is an API token with Workers AI read access. */
  accountId?: string;
  timeoutMs?: number;
}

type Input = {
  text?: string[] | string;
  messages?: { role: string; content: string }[];
  max_tokens?: number;
  temperature?: number;
  reasoning_effort?: string;
  response_format?: { type: string };
  query?: string;
  contexts?: { text: string }[];
};

/**
 * A server's refusal. The message goes to logs and to the job list, so it holds the model and the status and
 * nothing the server wrote: many quote the request in their answer, and with it what a memory holds.
 */
class Refusal extends Error {
  readonly #answer: string;

  constructor(label: string, readonly status: number, answer: string) {
    super(`${label}: HTTP ${status}${cloudflareCode(answer)}`);
    this.name = "Refusal";
    this.#answer = answer;
  }

  /** True when the server's answer has this field name in it. */
  names(field: string): boolean {
    return this.#answer.includes(field);
  }
}

/** The number of an error of Cloudflare's REST API, by which src/memory-object.ts tells what is not billed. */
function cloudflareCode(answer: string): string {
  try {
    const code = (JSON.parse(answer) as { errors?: { code?: unknown }[] } | null)?.errors?.[0]?.code;
    return typeof code === "number" ? ` (${code})` : "";
  } catch {
    return "";
  }
}

/** label names the call in errors (the model), so the URL with its account ID never reaches logs or results. */
async function post(url: string, body: unknown, apiKey: string | undefined, timeoutMs: number, label: string, send: Send): Promise<unknown> {
  const res = await send(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Refusal(label, res.status, text);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // The parser's own message quotes the text.
    throw new Error(`${label}: the answer is not JSON`);
  }
}

export class AiClient {
  /** Tells the memory it may ask for JSON mode (response_format). */
  readonly jsonMode: boolean;
  /** Optional chat fields a server refused, as "<model> <field>". */
  private refused = new Set<string>();

  constructor(
    private cfg: AiConfig,
    private send: Send = (url, init) => fetch(url, init),
  ) {
    this.jsonMode = cfg.provider === "openai";
  }

  async run(model: string, input: Input, timeoutMs?: number): Promise<unknown> {
    const timeout = timeoutMs ?? this.cfg.timeoutMs ?? 180_000;
    if (this.cfg.provider === "cloudflare") {
      const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.cfg.accountId ?? "")}/ai/run/${model}`;
      const res = (await post(url, input, this.cfg.apiKey, timeout, model, this.send)) as { result?: unknown; success?: boolean };
      return res.result;
    }

    const base = trimEndChars(this.cfg.baseUrl ?? "", "/");
    if (input.text !== undefined) {
      const texts = Array.isArray(input.text) ? input.text : [input.text];
      const res = (await post(`${base}/embeddings`, { model, input: texts }, this.cfg.apiKey, timeout, model, this.send)) as { data: { index: number; embedding: number[] }[] };
      return { data: [...res.data].sort((a, b) => a.index - b.index).map((d) => d.embedding) };
    }
    if (input.query !== undefined && input.contexts) {
      if (!this.cfg.rerankUrl) throw new Error("no reranker configured (AI_RERANK_URL)");
      const res = (await post(this.cfg.rerankUrl, { model, query: input.query, documents: input.contexts.map((c) => c.text) }, this.cfg.apiKey, timeout, model, this.send)) as {
        results?: { index: number; relevance_score?: number; score?: number }[];
      };
      return { response: (res.results ?? []).map((r) => ({ id: r.index, score: r.relevance_score ?? r.score ?? 0 })) };
    }
    if (input.messages) {
      // reasoning_effort "none" keeps a reasoning model such as qwen3 from spending the whole answer on its
      // thoughts, and JSON mode keeps a small model's answer readable.
      const optional: Record<string, unknown> = { reasoning_effort: input.reasoning_effort, response_format: input.response_format };
      let fields = Object.keys(optional).filter((k) => optional[k] !== undefined && !this.refused.has(`${model} ${k}`));
      const dropped: string[] = [];
      let res: { choices?: { message?: { content?: string } }[]; usage?: unknown } | undefined;
      while (!res) {
        const body = { model, messages: input.messages, max_tokens: input.max_tokens, temperature: input.temperature, ...Object.fromEntries(fields.map((k) => [k, optional[k]])) };
        try {
          res = (await post(`${base}/chat/completions`, body, this.cfg.apiKey, timeout, model, this.send)) as NonNullable<typeof res>;
        } catch (err) {
          // Some servers and models refuse one of the two: ask again without the one the answer names, or
          // without both when it names none. Calls run side by side, so each keeps its own list until it worked.
          if (!(err instanceof Refusal) || ![400, 422].includes(err.status) || fields.length === 0) throw err;
          const named = fields.filter((k) => err.names(k));
          dropped.push(...(named.length ? named : fields));
          fields = named.length ? fields.filter((k) => !named.includes(k)) : [];
        }
      }
      for (const k of dropped) this.refused.add(`${model} ${k}`);
      // Reasoning models may wrap their thoughts in <think> tags before the answer.
      const content = (res.choices?.[0]?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      return { response: content, usage: res.usage };
    }
    throw new Error(`unsupported AI input for ${model}`);
  }
}
