// SPDX-License-Identifier: MIT
// The Workers AI binding on Node: src/ai-client.ts, with more patience than Node's own fetch.

import { request as http } from "node:http";
import { request as https } from "node:https";
import { AiClient, type AiConfig } from "../ai-client";

export type { AiConfig };

/** Node's fetch gives up when no answer has started after five minutes, whatever the signal says. */
const FETCH_LIMIT_MS = 300_000;

/** The part of fetch that `post` needs, without that limit. */
function patientFetch(url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }): Promise<Pick<Response, "ok" | "status" | "text">> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http)(url, { method: init.method, headers: { ...init.headers, "content-length": Buffer.byteLength(init.body) }, signal: init.signal }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("error", reject);
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status, text: async () => Buffer.concat(parts).toString("utf8") });
      });
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

export class LocalAi extends AiClient {
  constructor(cfg: AiConfig) {
    super(cfg, (cfg.timeoutMs ?? 0) > FETCH_LIMIT_MS ? patientFetch : undefined);
  }
}
