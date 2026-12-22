// SPDX-License-Identifier: MIT
// The Workers AI binding on Node. rhizome makes three kinds of calls: embeddings
// ({ text }), chat ({ messages }) and reranking ({ query, contexts }). They go to
//
//   openai      any OpenAI-compatible server: Ollama, LM Studio, llama.cpp, vLLM, LocalAI or OpenAI itself
//   cloudflare  Workers AI over its REST API, with the same models as the Worker
//
// Reranking is optional with "openai": without AI_RERANK_URL recall keeps its fused order.

import { trimEndChars } from "../text";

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

/** label names the call in errors (the model), so the URL with its account ID never reaches logs or results. */
async function post(url: string, body: unknown, apiKey: string | undefined, timeoutMs: number, label: string): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as unknown;
}

export class LocalAi {
  /** Tells the memory it may ask for JSON mode (response_format). */
  readonly jsonMode: boolean;
  /** Optional chat fields a server refused, as "<model> <field>". */
  private refused = new Set<string>();

  constructor(private cfg: AiConfig) {
    this.jsonMode = cfg.provider === "openai";
  }

  async run(model: string, input: Input): Promise<unknown> {
    const timeout = this.cfg.timeoutMs ?? 180_000;
    if (this.cfg.provider === "cloudflare") {
      const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.cfg.accountId ?? "")}/ai/run/${model}`;
      const res = (await post(url, input, this.cfg.apiKey, timeout, model)) as { result?: unknown; success?: boolean };
      return res.result;
    }

    const base = trimEndChars(this.cfg.baseUrl ?? "", "/");
    if (input.text !== undefined) {
      const texts = Array.isArray(input.text) ? input.text : [input.text];
      const res = (await post(`${base}/embeddings`, { model, input: texts }, this.cfg.apiKey, timeout, model)) as { data: { index: number; embedding: number[] }[] };
      return { data: [...res.data].sort((a, b) => a.index - b.index).map((d) => d.embedding) };
    }
    if (input.query !== undefined && input.contexts) {
      if (!this.cfg.rerankUrl) throw new Error("no reranker configured (AI_RERANK_URL)");
      const res = (await post(this.cfg.rerankUrl, { model, query: input.query, documents: input.contexts.map((c) => c.text) }, this.cfg.apiKey, timeout, model)) as {
        results?: { index: number; relevance_score?: number; score?: number }[];
      };
      return { response: (res.results ?? []).map((r) => ({ id: r.index, score: r.relevance_score ?? r.score ?? 0 })) };
    }
    if (input.messages) {
      // reasoning_effort "none" keeps a reasoning model such as qwen3 from spending the whole answer on its
      // thoughts, and JSON mode keeps a small model's answer readable.
      const optional: Record<string, unknown> = { reasoning_effort: input.reasoning_effort, response_format: input.response_format };
      const chat = () =>
        post(
          `${base}/chat/completions`,
          {
            model,
            messages: input.messages,
            max_tokens: input.max_tokens,
            temperature: input.temperature,
            ...Object.fromEntries(Object.entries(optional).filter(([k]) => !this.refused.has(`${model} ${k}`))),
          },
          this.cfg.apiKey,
          timeout,
          model,
        );
      let res: { choices?: { message?: { content?: string } }[]; usage?: unknown } | undefined;
      let guessed: string[] = [];
      while (!res) {
        try {
          res = (await chat()) as NonNullable<typeof res>;
        } catch (err) {
          // Some servers and models refuse one of the two: ask again without the one the error names,
          // or without both when it names none. If that fails as well, the fields were not the reason.
          const left = Object.keys(optional).filter((k) => optional[k] !== undefined && !this.refused.has(`${model} ${k}`));
          const refusal = [400, 422].some((status) => String(err).includes(`${model}: HTTP ${status} `));
          if (!refusal || left.length === 0) {
            for (const k of guessed) this.refused.delete(`${model} ${k}`);
            throw err;
          }
          const named = left.filter((k) => String(err).includes(k));
          if (named.length === 0) guessed = left;
          for (const k of named.length ? named : left) this.refused.add(`${model} ${k}`);
        }
      }
      // Reasoning models may wrap their thoughts in <think> tags before the answer.
      const content = (res.choices?.[0]?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      return { response: content, usage: res.usage };
    }
    throw new Error(`unsupported AI input for ${model}`);
  }
}
