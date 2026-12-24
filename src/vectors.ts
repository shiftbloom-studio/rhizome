// SPDX-License-Identifier: MIT
//
// Vectors made outside the instance (INGESTION=dreamer): by the agent that brought the text, or by a
// dreamer. They land in one index with the vectors the instance made before, so they have to come from
// the same model used the same way. Every delivery therefore carries the vectors of CHECK_TEXTS too, and
// one that is off refuses the whole delivery: another model, another pooling, a prefix or texts cut short.

import { cosine } from "./intel";

export const VECTOR_DIMS = 1024;
/** Texts per delivery, and per answer. */
export const MAX_VECTORS = 32;
export const MAX_VECTORS_BYTES = 512 * 1024;
/** What a text is cut to before it is embedded, here and in `embed` (src/memory-object.ts). */
export const EMBED_CHARS = 8000;
/** Measured with llama.cpp: full precision 0.9999, an 8-bit model 0.999, a text cut at 512 tokens 0.93, mean pooling below 0.8. */
const ALIKE = 0.99;

/** Made-up texts: umlauts, a chat with an emoji, code, and one longer than 512 tokens with another subject at its end. */
export const CHECK_TEXTS: readonly string[] = [
  "Über größere Straßen fährt Jörg nur mit Öl im Getriebe.",
  "[user] Can you move the meeting?\n[assistant] Yes, it is on Thursday now. 🎉\n[user] Thanks!",
  "const res = await fetch(`/api/${id}`); // retry 3 times\nif (!res.ok) throw new Error(\"not found\");",
  Array.from({ length: 24 }, (_, i) => `Bed ${i + 1} of the allotment holds ${["tomatoes", "beans", "kale", "leeks", "chard", "squash"][i % 6]}, watered every ${(i % 5) + 2} days and weeded in week ${i + 9}.`).join(" ") +
    " The rest of this page is about the boat: the hull was sanded in April, the engine got new spark plugs, the sail has a tear near the second reef, and the berth in the harbour is paid until the end of October. Whoever takes it out writes the hours into the log and fills the tank again.",
];

/** Their vectors by bge-m3 (first token, normalised), rounded to 8 bits. */
export const CHECK_VECTORS: readonly string[] = [
  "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",
];

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** True when the instance's embedding model is the one CHECK_VECTORS are of. */
export function checkable(model: string): boolean {
  return /\bbge-m3\b/i.test(model);
}

/** A vector as it is sent: 32-bit floats, little-endian, in base64. Normalised, or null when it is not one. */
export function readVector(raw: unknown): number[] | null {
  if (typeof raw !== "string" || raw.length > VECTOR_DIMS * 6) return null;
  let bytes: Uint8Array;
  try {
    bytes = bytesOf(raw);
  } catch {
    return null;
  }
  if (bytes.length !== VECTOR_DIMS * 4) return null;
  const view = new DataView(bytes.buffer);
  const v = Array.from({ length: VECTOR_DIMS }, (_, i) => view.getFloat32(i * 4, true));
  const norm = Math.hypot(...v);
  return Number.isFinite(norm) && norm > 1e-6 ? v.map((x) => x / norm) : null;
}

/** Which of the check texts has another vector here than bge-m3 gives it, or -1. */
export function offCheck(vectors: number[][]): number {
  return CHECK_VECTORS.findIndex((c, i) => !vectors[i] || !(cosine(vectors[i], new Int8Array(bytesOf(c).buffer)) >= ALIKE));
}

export interface VectorsRequest {
  vectors: { id: string; vector: number[] }[];
  /** How many texts the sender wants next. */
  want: number;
}

/** Checks a body of POST /v1/compute/vectors. Returns the request, or what to answer with. */
export function parseVectors(raw: unknown): VectorsRequest | { status: 400 | 422; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: 400, error: "the body must be a JSON object" };
  const b = raw as { vectors?: unknown; checks?: unknown; want?: unknown };
  const want = b.want === undefined ? MAX_VECTORS : b.want;
  if (typeof want !== "number" || !Number.isInteger(want) || want < 0) return { status: 400, error: "want must be a number of texts" };
  const sent = b.vectors ?? [];
  if (!Array.isArray(sent) || sent.length > MAX_VECTORS) return { status: 400, error: `vectors must be a list of at most ${MAX_VECTORS}` };
  const vectors: VectorsRequest["vectors"] = [];
  for (const v of sent as { id?: unknown; vector?: unknown }[]) {
    const vector = readVector(v?.vector);
    if (typeof v?.id !== "string" || v.id.length > 400 || !vector) return { status: 400, error: `each vector needs the id of its text and ${VECTOR_DIMS} 32-bit floats in base64` };
    vectors.push({ id: v.id, vector });
  }
  if (vectors.length) {
    const checks = Array.isArray(b.checks) && b.checks.length === CHECK_TEXTS.length ? b.checks.map(readVector) : [];
    if (!checks.length || checks.some((c) => !c)) return { status: 400, error: `checks must hold the vectors of the ${CHECK_TEXTS.length} check texts` };
    const off = offCheck(checks as number[][]);
    if (off >= 0) return { status: 422, error: `check text ${off + 1} has another vector here: use bge-m3 with the vector of its first token, no prefix, and texts in full length` };
  }
  return { vectors, want: Math.min(want, MAX_VECTORS) };
}

export interface VectorsResponse {
  /** Vectors that were taken. */
  taken: number;
  /** Ids whose vector was not needed any more: the text is gone or has changed, or somebody was faster. */
  ignored: string[];
  /** The next texts to embed. */
  texts: { id: string; text: string }[];
  /** How many texts wait in all, with these. */
  waiting: number;
}
