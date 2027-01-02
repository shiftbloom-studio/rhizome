// SPDX-License-Identifier: MIT
//
// Limits, SQL conditions and row shapes that more than one part of a memory uses.

import { WAITS } from "../ai-limit";
import type { ChainEntry, ChainOp } from "../chain";
import type { Order, OrderState } from "../orders";
import { dreamerMark, examAsked, examResult, type ExamResult } from "../thoughts";
import { keywordCoverage, keywordTerms } from "../recall";
import { decodeVector, type ExtractedFact, type Relation } from "../intel";
import { type Block, EXPORT_SECTIONS, type ExportSection, type NoteKind, type SaidBy } from "./types";

export type Row = Record<string, SqlStorageValue>;

export interface Dropped {
  deleted: number;
  sources: Set<string>;
  revived: string[];
  /** The words that went, to look for what still says them. */
  said: Set<string>;
  /** Where on the map it stood ([scope, topic] as JSON): the names there are read again from what is left. */
  places: Set<string>;
}

export const nothingDropped = (): Dropped => ({ deleted: 0, sources: new Set(), revived: [], said: new Set(), places: new Set() });
/** `created_at` of the outbox rows of an import. They go after everything else that was written, on the import's own share of the day's model volume. */
export const OUTBOX_IMPORT = 1;
/** `ref` of the job that files the records of imported notes (importsApart). */
export const TYPE_IMPORTS = "imports";
/** Chain entries written after one audited call; the alarm takes the rest (a migration queues every existing row). */
export const CHAIN_FLUSH_BATCH = 500;
/** Entries per page when the chain is checked or exported. */
export const CHAIN_PAGE = 5_000;
/** Failed tries after which a row is set aside until the next requeue. No row is ever given up. */
export const OUTBOX_MAX_ATTEMPTS = 8;
/** How often rows that were set aside, and items without a vector, are queued again. */
export const OUTBOX_REQUEUE_MS = 3_600_000;
/** Tries before a job is set aside. With the waits of jobBackoff that is about 44 hours, longer than a daily model quota stays spent. */
export const MAX_JOB_ATTEMPTS = 16;
/** Notes compared against when resolving a new fact. Personal memories stay far below this. */
export const MAX_CANDIDATES = 5000;
export const DAY_MS = 86_400_000;
export const RECALLABLE = "('active', 'disputed')";
/**
 * Notes that may shape what agents are told unasked. Text marked `tool` comes from tool output, files or
 * other people, and a summary shows no trust level, so neither such a note nor a rollup of one goes in.
 */
export const OWN_WORDS = `items.trust != 'tool' AND NOT EXISTS (
  SELECT 1 FROM links l JOIN items m ON m.id = l.dst WHERE l.src = items.id AND l.kind = 'rolls_up' AND m.trust = 'tool')`;
/** Notes whose end date has not passed and that have not faded (src/interim.ts); `?2` is now. */
export const HOLDS = "(items.valid_to IS NULL OR items.valid_to > ?2) AND (items.fades_at IS NULL OR items.fades_at > ?2)";
export const SYSTEM_EXTRACTION = "system:extraction";

/**
 * SQL condition on table alias `t` for what recall may return, with its
 * parameters. A window limits by event time. As of a past time, excerpts must
 * be from before it and notes must have been true then, including notes replaced
 * since; merged duplicates and the losing side of a settled dispute carry no end
 * of validity and stay out. Interim notes that have faded (src/interim.ts) are only
 * found by asking about their time, or with `faded`.
 */
export function recallCondition(t: string, window?: { from: number; to: number }, asOf?: number, faded = false): { sql: string; args: number[] } {
  const parts: string[] = [];
  const args: number[] = [];
  if (asOf === undefined) parts.push(`${t}.status IN ${RECALLABLE}`);
  else {
    parts.push(`(${t}.status IN ${RECALLABLE} OR (${t}.status = 'superseded' AND ${t}.valid_to IS NOT NULL))`);
    parts.push(
      `(CASE WHEN ${t}.kind = 'chunk' THEN ${t}.t_event <= ?
             ELSE (${t}.valid_from IS NULL OR ${t}.valid_from <= ?) AND (${t}.valid_to IS NULL OR ${t}.valid_to > ?) END)`,
    );
    args.push(asOf, asOf, asOf);
  }
  if (window) {
    parts.push(`${t}.t_event >= ? AND ${t}.t_event < ?`);
    args.push(window.from, window.to);
  } else if (asOf === undefined && !faded) {
    parts.push(`(${t}.fades_at IS NULL OR ${t}.fades_at > ?)`);
    args.push(Date.now());
  }
  return { sql: parts.join(" AND "), args };
}

export const SYSTEM_REFLECTION = "system:reflection";
/** `last_error` of a conversation that waits because EXTRACTION_DAILY_LIMIT is reached. */
export const CAPPED = `${WAITS}today's conversations are read`;
/** A text as a literal in SQL that is put together without bindings. */
export const quoteSql = (s: string) => `'${s.replaceAll("'", "''")}'`;
export const SYSTEM_DREAMING = "system:dreaming";

/** A note a pinned prompt showed: its id and a checksum of what was shown of it. */
export type PinRef = [id: string, sum: string];

/** A model call pinned in a job's memo: its thought, the notes its prompt showed, and a value the caller keeps with it. */
export interface Pin {
  t: string;
  refs: PinRef[];
  x?: string;
}

/** What a delete did to the reasons of decisions, settled once the notes are gone (settleReasons). */
export interface ReasonEffects {
  /** Decisions that lost a reason, each with the scopes the lost reasons were in. */
  lost: Map<string, Set<string>>;
  /** Notes that became current again or got another replacement. */
  changed: Set<string>;
}

/** Notes one decision can rest on. */
export const MAX_REASONS = 20;

/**
 * The exam result of a dreamer for what it runs now; pending when it has none. Results are kept
 * per model and version of the dreamer program: a dreamer that was fixed sits the exam again
 * although its model file is the same.
 *
 * A stored result carries the questions it answered (`asked`, see `examAsked`). With `current`,
 * a result that answered other questions than the exam has now, or does not say, is no
 * result: the dreamer sits the exam again. Without it the stored result is read as it is,
 * which is what the person is shown until that dreamer's next exchange.
 */
export function examOf(row: Record<string, SqlStorageValue> | undefined, current = false): ExamResult {
  try {
    const all = JSON.parse(String(row?.exam ?? "{}")) as Record<string, (ExamResult & { asked?: string[] }) | undefined>;
    const stored = all[dreamerMark(row?.model, row?.version)];
    if (stored && stored.classes && ["passed", "partial", "failed"].includes(stored.state)) {
      const { asked, ...result } = stored;
      const now = examAsked();
      const same = Array.isArray(asked) && asked.length === now.length && now.every((question) => asked.includes(question));
      if (same || !current) return result;
    }
  } catch {
    // a broken record means a new exam
  }
  return examResult({});
}

/** Equal wording, ignoring case, spacing and end punctuation: the only test that lets two notes merge. */
export function sameText(a: unknown, b: unknown): boolean {
  return wording(a) === wording(b);
}

export type Candidate = { id: string; vec: Float32Array };

/** A current note as a new one is compared with it. `vec` is empty while the note has no vector. */
export type NoteFace = Candidate & { scope: string; content: string; trust: string; status: string; origin: string; validFrom: number | null };

/** A fact with the scope it goes to. */
export type PlacedFact = Omit<ExtractedFact, "scope" | "kind"> & { kind: NoteKind; scope: string; heldFor: string | null };

/** A fact ready to be stored: what it does to the current note it relates to. */
export interface Plan {
  n: number;
  fact: PlacedFact;
  /** Null while it has no vector: the outbox brings one. */
  vec: number[] | null;
  relation: Relation;
  target?: NoteFace;
  similarity: number;
}

/** Share of words two texts have in common, from the side that shares more: what stands in for similarity while a vector is missing. */
export function wordsShared(a: string, b: string): number {
  return Math.max(keywordCoverage(keywordTerms(a), b), keywordCoverage(keywordTerms(b), a));
}

/** Below this share a label is not taken at its word: "same" drops the new wording. */
export const WORDS_ENOUGH = 0.25;

export function noteFace(r: Row): NoteFace {
  return {
    id: String(r.id), scope: String(r.scope), content: String(r.content), trust: String(r.trust), status: String(r.status), origin: String(r.origin ?? ""),
    validFrom: r.valid_from == null ? null : Number(r.valid_from), vec: r.vec == null ? new Float32Array(0) : decodeVector(r.vec as ArrayBuffer),
  };
}

/** What sameText compares: the text without case, spacing and end punctuation. */
export function wording(t: unknown): string {
  const s = String(t ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  // End punctuation is cut by hand: a pattern anchored at the end rescans every run of punctuation inside a long text.
  let end = s.length;
  while (end > 0 && ".!?;,".includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}

export const isExportSection = (s: string | undefined): s is ExportSection => (EXPORT_SECTIONS as readonly (string | undefined)[]).includes(s);

export class ForbiddenError extends Error {
  constructor(scope: string) {
    super(`no write access to scope ${scope}`);
    this.name = "ForbiddenError";
  }
}

export function toOrder(r: Row): Order {
  return {
    id: String(r.id),
    scope: String(r.scope),
    says: String(r.says),
    action: String(r.action) as Order["action"],
    when: JSON.parse(String(r.rule)) as Order["when"],
    state: String(r.state) as OrderState,
    said: iso(r.created_at).slice(0, 10),
    createdBy: String(r.created_by),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export function iso(v: SqlStorageValue | undefined): string {
  return new Date(Number(v)).toISOString();
}

export function saidBy(r: { origin?: unknown; client_id?: unknown }): SaidBy {
  if (!String(r.client_id ?? "").startsWith("web:")) return "agent";
  return r.origin === "import" ? "file" : r.origin === "user" || r.origin === "website" ? r.origin : "agent";
}

export function toBlockVersion(r: Row): Omit<Block, "charLimit"> {
  return {
    scope: String(r.scope),
    label: String(r.label),
    value: String(r.value),
    description: (r.description as string | null) ?? null,
    version: Number(r.version),
    updatedAt: iso(r.updated_at),
    updatedBy: String(r.updated_by),
  };
}

export function toBlock(r: Row): Block {
  return {
    scope: String(r.scope),
    label: String(r.label),
    value: String(r.value),
    description: (r.description as string | null) ?? null,
    charLimit: Number(r.char_limit),
    version: Number(r.version),
    updatedAt: iso(r.updated_at),
    updatedBy: String(r.updated_by),
  };
}

/** Small stable hash so clients can tell whether their cached context changed. */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** A checksum of what a prompt shows of a note. It tells whether the note moved since; it is not the text. */
export function noteSum(scope: string, validFrom: number | null, content: string): string {
  return fnv1a(`${scope}\n${validFrom ?? ""}\n${content}`);
}

export function chainEntry(r: Record<string, SqlStorageValue>): ChainEntry {
  return { seq: Number(r.seq), at: Number(r.at), ref: String(r.ref), op: String(r.op) as ChainOp, leaf: String(r.leaf), hash: String(r.hash) };
}
