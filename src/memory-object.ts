// SPDX-License-Identifier: MIT
//
// MemoryObject: one Durable Object per human. It is the single writer for all
// of that person's memory, whichever agent or provider the write comes from.

import { FlagCache } from "./flags";
import { DurableObject } from "cloudflare:workers";
import { TICKET_PREFIX } from "./auth";
import { Endpoint, withEndpoint } from "./endpoint";
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANK_MODEL, ModelsOffError, modelsOff, runAi, type Env } from "./env";
import { AiLimit, costAtMost, dailyNeurons, neurons, nextMidnight, NO_ROOM_FOR_VECTORS, SEARCH_LOT, SHARE, settleNeurons, takeNeurons, WAITS, type AiInput, type AiLane } from "./ai-limit";
import { MIGRATIONS } from "./schema";
import { activeFields, fold, loadRegistry, validateAtom, type FieldError, type LoadedRegistry, type NormalAtom } from "./atoms";
import {
  BACKFILL_CHARS,
  BACKFILL_PAUSE_MS,
  BACKFILL_REMOVE,
  BACKFILL_RETRY_MS,
  BACKFILL_TOKENS,
  BACKFILL_TRIES,
  backfillAtoms,
  backfillDaily,
  backfillInput,
  backfillPrompt,
  newBackfill,
  nextNotes,
  stillBare,
  type BackfillState,
} from "./atom-backfill";
import { AtomCounts } from "./atom-counts";
import { ATOM_EXTRACTION_TOKENS, atomExtractionPrompt, atomOf, atomOfNote, typedWords, type Said } from "./atom-extract";
import { atomPath } from "./atom-path";
import { AtomRelations, planRelations, RELATE_PROMPT, relateInput, RELATE_BATCH, RELATE_BATCH_LARGE, RELATE_LARGE, type Claim, type FoundRelation, type RelationProposal } from "./atom-relations";
import { AtomStore, atomsEnabled, claimForm, connectionName, isAtomId, MAX_ATOMS, tellings, type AtomBatch, type WrittenAtom, type WrittenBy } from "./atom-store";
import { batch, describe, type DryRun, find, type Listed, longerWords, outcomeHash, RUN_TARGETS, type RunResult, type Selection, SIMILAR_SHOWN, stateOf, type Target, type Why } from "./deletion";
import { type ForgetEqual, forgetEqual, leftovers, topOf, wordedAs, wordedFrom, wordedOnlyIn, type Leftovers, type MergeRow, type Split, type Worded, type WordedFrom, type Wording } from "./forget";
import { AtomReader, ATOM_CANDIDATES, type AtomFilter } from "./atom-read";
import { entryAdmits, guestNote, guestNotes, guestOverview, guestSearch, guestView, keptPrivate, type GuestEntry, type GuestPass, type GuestRequest } from "./guest";
import { guestWalk, walkCounts, walkRecord, writeAsGuest, type GuestWrite, type WalkCounts, type WalkRecord, type Written } from "./walk";
import { canonical, ChainWalk, entryHash, leafHash, newSalt, sealHash, utcDay, CHAIN_FIELDS, ZERO_HASH, type ChainEntry, type ChainKind, type ChainOp, type ChainSeal } from "./chain";
import { recoveryDays, recoveryEnds, RECEIPT_FORMAT, RECEIPT_MAX_ENTRIES, walkEntry, type DeletionNotice, type Receipt, type ReceiptWalk } from "./receipts";
import { firstDay, mapCellsAsOf, markChanged, type MapTime } from "./as-of";
import { cellNotes, districtRows, FOLLOWS, heldThen, locate, mapCells, nodeRows, noteColumns, onMap, placeScopes, placeSummaries, rebuildMap, renameTopics, scopeCell, timeArg } from "./map";
import { addFloors, floorsOf, mapLines, type Floor } from "./floors";
import { type Alike, alikeIn, liveMoves, type MoveDetail, planMove, rollupsOf, versionsOf } from "./move";
import { replacedNotes, rollupChanges } from "./rollups";
import { correctionLines, ledgerEnabled, MAX_DELETED, MAX_REPLACED, needsCorrection, TOLD_TTL_MS, UNTOLD_TTL_MS, type Corrections, type Step } from "./ledger";
import type { HandedFact, Sorting } from "./handed";
import { evaluate, ORDER_LIMIT, ordersEnabled, parseRule, type Decision, type Order, type OrderState, type ToolCall, withheld } from "./orders";
import { admitConversation, admitNamed, apart, HANDLE_TTL_MS, heldTarget, isValidWallName, isWallableScope, latestWall, mintHandle, wallOf, WALL_LIMIT, WINDOW_MS, type Seen, type Tracked, type Walls } from "./walls";
import { agentScope, can, type Client, isOwner, readsEverything, readsProjects } from "./scopes";
import { byCodeUnit, chunk, estimateTokens, FOREIGN, foreignNotice, ftsQuery, quoted, roundChunks, rrf, transcript } from "./text";
import { newId, newSecret, sha256Hex } from "./ids";
import { type Assistant, FOREIGN_FILE, type ListedMemory, parseFolderFile } from "./importers";
import { givenAt, logReads, pruneTouches, starts } from "./touches";
import { visible } from "./visible";
import { finishUserDeletion, type AdminActor } from "./admins";
import {
  DREAMER_TRIES,
  DREAMER_TTL_MS,
  EXAM_CASES,
  EXAM_NO_MODEL,
  EXAM_PRESENT_MS,
  LEASE_SECONDS,
  MAX_HOLD_SECONDS,
  MAX_VOIDED,
  OTHER_KEY,
  PRIORITY,
  PROTOCOL,
  PUMP_MS,
  RETRY_TEMPERATURES,
  UNUSABLE_ANSWER,
  asksForAtoms,
  Waiting,
  WORK_CLASSES,
  classOfPrompt,
  dreamerMark,
  dreamersMode,
  examAsked,
  examResult,
  fitsContext,
  ingestionByDreamer,
  INGESTION_CLASSES,
  INGESTION_JOBS,
  patienceMs,
  promptForDreamer,
  callForDreamer,
  thoughtKey,
  type DreamerInfo,
  type DreamersMode,
  type Effect,
  type ExamResult,
  type ExchangeRequest,
  type ExchangeResponse,
  type ThoughtClass,
  type ThoughtExtra,
  type WireThought,
  type WorkClass,
} from "./thoughts";
import { CHECKLIST, checklist, findingText, FINDINGS, type FindingKind, isNamed, MAX_FINDINGS, nameKey, settledKey } from "./checklist";
import { DUE_SHOWN, dueSection, isLoopId, isValidDue, LOOP_PREFIX, loopsEnabled, MAX_OPEN_LOOPS, type DueLoop } from "./loops";
import {
  assignFactKeys,
  CARD_EPISODES,
  cardLines,
  confidence,
  diversify,
  fillCards,
  cardCost,
  joinExcerpts,
  keywordCoverage,
  keywordTerms,
  MAX_CARD_UNITS,
  NOTE_SOURCE_EPISODES,
  parseFeatures,
  shouldAbstain,
  shareUnits,
  SIMILARITY_FLOOR,
  splitTurns,
  turnUnits,
  standing,
  unitPriority,
  unitScore,
  type CardUnit,
  scopeGroups,
} from "./recall";
import { parseTimeWindow } from "./timewindow";
import {
  DEFAULT_RECORDS_MODEL,
  MAX_RECORD_ROWS,
  pickLabels,
  RECORD_BUDGET_SHARE,
  RECORDS_BATCH,
  RECORDS_PARALLEL,
  RECORDS_PROMPT,
  RECORDS_VOCABULARY,
  recordsInput,
  normalizeLabel,
  recordsSection,
  recordSums,
  validateRecords,
  type RecordOp,
  type RecordRow,
  type RecordSums,
  type RecordType,
  type TypedRecord,
} from "./records";
import {
  DEFAULT_DREAM_MODEL,
  DREAM_DAILY_LIMIT,
  DREAM_GROUP,
  DREAM_GROUPS_PER_RUN,
  DREAM_IDLE_MS,
  DREAM_NEIGHBOUR,
  DREAM_PROMPT,
  ROLLUP_MIN,
  ROLLUPS_SHOWN,
  dreamInput,
  keepsEntries,
  planDream,
  type DreamAsk,
  planSize,
  type DreamNote,
  type DreamPlan,
} from "./dreaming";
import {
  DEFAULT_EXTRACTION_MODEL,
  DEFAULT_REFLECTION_MODEL,
  DISPUTE_PROMPT,
  DUPLICATE_SIMILARITY,
  EXTRACTION_PROMPT,
  LINK_SIMILARITY,
  NOTE_ENTITIES_PROMPT,
  PROFILE_PROMPT,
  PROJECT_PROMPT,
  RELATED_SIMILARITY,
  RESOLVER_PROMPT,
  TRUST_RANK,
  aiText,
  capTrust,
  closeValidity,
  earlierEnd,
  cosine,
  decodeVector,
  encodeVector,
  entityKey,
  importance,
  nearest,
  parseJsonObject,
  relatedNotes,
  relatedSection,
  settleByTrust,
  shouldArchive,
  targetScope,
  validateExtraction,
  validateNoteEntities,
  validateRelations,
  validateVerdicts,
  type DisputeVerdict,
  type ExtractedFact,
  type Extraction,
  type Relation,
} from "./intel";
import { EMBED_CHARS, checkable, type VectorsRequest, type VectorsResponse } from "./vectors";

export type Trust = "user_explicit" | "user_confirmed" | "agent_inference" | "tool";
export const TRUST_LEVELS: Trust[] = ["user_explicit", "user_confirmed", "agent_inference", "tool"];
export type NoteKind = "preference" | "decision" | "fact" | "learning" | "note";
export const NOTE_KINDS: NoteKind[] = ["preference", "decision", "fact", "learning", "note"];

export interface EpisodeInput {
  scope: string;
  sessionId?: string;
  model?: string;
  tEvent?: number;
  messages?: { role: string; content: string }[];
  text?: string;
  metadata?: Record<string, unknown>;
  /** How a conversation is cut for search: "fixed" (1,200 characters) or "rounds". Default: the CHUNKING variable, else "fixed". */
  chunking?: "fixed" | "rounds";
  /** Set for conversations an agent saves itself (MCP save_conversation), see walls rule 3. */
  track?: Tracked;
  /** What the agent that saves it took from it (src/handed.ts). No model reads the conversation then, also when the list is empty. */
  facts?: HandedFact[];
}

export interface NoteInput {
  scope: string;
  content: string;
  kind?: NoteKind;
  trust?: Trust;
  /** Text the person marked on a website and kept, set by the explorer (web/src/Keep.tsx). */
  website?: boolean;
  model?: string;
  tEvent?: number;
  /** Set for notes an agent writes from a conversation (MCP remember), see walls rule 3. */
  track?: Tracked;
  /** The person who wrote it, when that is not the holder of this memory. Set by rhizome itself, never taken from a request. */
  author?: Author;
  /** Ids of the notes a decision rests on (kind `decision` only). */
  reasons?: string[];
  /** When it stops holding, for something that is only meant for a while. */
  validTo?: number;
  /** Fields for the atom beside the note, as `record` takes them. */
  atom?: Record<string, unknown>;
  /** How it relates to an older note, whom it is about and how it is filed, from the agent that writes it (src/handed.ts). */
  sorting?: Sorting;
}

/** A person other than the holder who wrote a note. Whose hand a note is in (typed or reported) is a separate fact. */
export interface Author {
  id: string;
  name: string;
}

export interface RecordAtomsInput {
  /** Raw atoms as sent. Each may say where it goes: scope "profile", "project" or "private". */
  atoms: unknown[];
  /** Where atoms without a scope of their own go. */
  scope: string;
  /** The project the work was in. */
  project?: string;
  /** What holds for every atom that does not say otherwise. */
  context?: { machine?: unknown; agent?: unknown; project?: unknown; repo?: unknown };
  sessionId?: string;
  model?: string;
  /** Kept as a conversation, which the atoms then name as their source. */
  transcript?: { messages?: { role: string; content: string }[]; text?: string };
  track?: Tracked;
}

/** A problem with one atom: its place in the list, and the field. */
export type AtomError = FieldError & { atom: number; ref?: string };
export type RecordAtomsResult =
  | { ok: true; atoms: WrittenAtom[]; episode?: string; /** Scopes atoms were meant for but kept out of by a wall. */ walled?: string[] }
  | { ok: false; errors: AtomError[] };

export interface RecallInput {
  query: string;
  scopes: string[];
  limit?: number;
  budgetTokens?: number;
  rerank?: boolean;
  /** Up to four more wordings or parts of the question, supplied by the calling agent. */
  queries?: string[];
  /** Time window supplied by the calling agent, epoch milliseconds (from inclusive, to exclusive). */
  from?: number;
  to?: number;
  /** Recall steps for this request (see RECALL_FEATURES). Default: the RECALL_FEATURES variable, or all steps without it. */
  features?: string[];
  /**
   * With the turns step: false returns plain excerpts, ranked, instead of turn
   * cards (for callers that score the ranking itself, such as the benchmark).
   */
  cards?: boolean;
  /** Time that words like "last week" are read against (epoch milliseconds). Default: now. */
  referenceTime?: number;
  /**
   * Recall as of this time (epoch milliseconds): notes that were true then,
   * including ones replaced since, and excerpts from before it.
   */
  asOf?: number;
  /**
   * Scopes the call named. Walled projects not in this list are left out (see walls.ts).
   * Leave it out when every requested scope was asked for explicitly.
   */
  named?: string[];
  /** Set for calls from an agent's conversation (MCP): applies walls rule 2. */
  track?: Tracked;
}

export interface RecallEvidence {
  id: string;
  episodeId: string;
  content: string;
  tEvent: string;
}

interface RecallWindow {
  from: number;
  to: number;
  source: "agent" | "query";
  text?: string;
}

export interface RecallResult {
  items: MemoryItem[];
  text: string;
  tookMs: number;
  sources: Record<string, number>;
  /** Set when the abstain step ran: true when nothing was relevant enough to return. */
  abstained?: boolean;
  /** The time window recall was limited to, if any. */
  window?: { from: string; to: string | null; source: "agent" | "query"; text?: string };
  /** Set when recall ran as of a past time. */
  asOf?: string;
  /** What was left out and why, for the calling agent (walls). */
  notices?: string[];
  /** Ledger: what changed in memory this connector was given earlier, told once. */
  corrections?: string[];
  /** Recall step "records": every note filed under the kinds of thing the query asks for (src/records.ts). */
  records?: RecordGroup[];
  /** The profile and the named project's summary, for a conversation that recalls without having loaded its context. */
  brief?: string;
}

export interface RecordGroup {
  label: string;
  /** Rows on file for the label, before the cap. */
  total: number;
  rows: RecordRow[];
}

export interface MemoryItem {
  id: string;
  /** `atom`: a claim with typed fields (docs/atoms.md). Its content is the claim and, in brackets, what its fields add. */
  kind: "chunk" | "note" | "atom";
  scope: string;
  content: string;
  /** Atoms only: the claim alone. */
  claim?: string;
  /** The kind of a note or the mode of an atom. */
  noteKind: string | null;
  trust: string;
  agent: string;
  provider: string;
  episodeId: string | null;
  tEvent: string;
  status: string;
  origin: string;
  /** Who wrote it, or null for the holder of this memory. */
  author: Author | null;
  /** Notes only: whose hand it is in, see saidBy. */
  saidBy: SaidBy | null;
  importance: number;
  confirmations: number;
  supersededBy: string | null;
  /** When the fact became true. */
  validFrom: string | null;
  /** When it stopped being true; null while it still holds. */
  validTo: string | null;
  /** When rhizome stopped treating this row as current (replaced or merged); null while current. */
  expiredAt: string | null;
  score?: number;
  /** Recall only: how sure rhizome is that this result is relevant, 0 to 1. */
  confidence?: number;
  /** Recall only (evidence step): the source excerpt this note was extracted from. */
  evidence?: RecallEvidence;
  /**
   * Recall only (turns step): this item is a turn card, and these are the turns
   * of the conversation it shows, in order. `content` joins them by line breaks.
   */
  parts?: string[];
}

export interface GraphNode {
  id: string;
  type: "note" | "episode" | "entity";
  label: string;
  scope: string | null;
  kind: string | null;
  trust: string | null;
  status: string | null;
  importance: number;
  agent: string | null;
  provider: string | null;
  t: string | null;
  weight: number;
  /** Notes only: when dreaming last read the note, or null when it never has. */
  dreamed_at?: string | null;
  /** Notes only: the floor above the ground it stands on (src/floors.ts); absent on single notes. */
  floor?: Floor;
  /** The topic it stands on (src/map.ts), in answers for one district or for named ids. */
  topic?: string;
  /** Notes only: whose hand it is in, see saidBy. */
  said_by?: SaidBy;
  /** Notes only, in answers that compare with an earlier time: new or reworded since then. */
  changed?: boolean;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: string;
  weight: number;
}

export interface Block {
  scope: string;
  label: string;
  value: string;
  description: string | null;
  charLimit: number;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

type Row = Record<string, SqlStorageValue>;

/** What a delete touched: how many rows went, the episodes whose fact keys need a rebuild, and earlier versions that are current again. */
export interface Forgotten {
  deleted: number;
  episode?: string;
  note?: string;
  still?: string[];
  /** The notes and atoms with the same words that went too (`equal: "delete"`). */
  also?: string[];
  /** Then the key cannot read every scope, so the same words may be kept where it did not look. */
  unchecked?: true;
  receipt?: DeletionNotice | null;
}

interface Dropped {
  deleted: number;
  sources: Set<string>;
  revived: string[];
  /** The words that went, to look for what still says them. */
  said: Set<string>;
  /** Where on the map it stood ([scope, topic] as JSON): the names there are read again from what is left. */
  places: Set<string>;
}

/** What a deletion run did, or in a dry run would do. */
interface RunOutcome {
  dropped: Dropped;
  /** Keys of the raw conversations. */
  raw: string[];
  gone: Target[];
  /** The ones among them that went for their equal words. */
  also: string[];
  stays: { target: Target; why: Why }[];
  chain: [number, number] | null;
  /** Names the outcome: what goes, as it read before, and what stays. */
  hash: string;
}

/** Nothing was deleted, and the message says why. */
class RunRefused extends Error {}

const refsOf = (targets: Target[]) => targets.map((t) => `${t.kind}:${t.id}`);

function countsOf(list: Listed[]): RunResult["counts"] {
  const out: RunResult["counts"] = {};
  for (const l of list) {
    out[l.kind] = (out[l.kind] ?? 0) + 1;
    if (l.excerpts) out.excerpts = (out.excerpts ?? 0) + l.excerpts;
  }
  return out;
}

const nothingDropped = (): Dropped => ({ deleted: 0, sources: new Set(), revived: [], said: new Set(), places: new Set() });

const OUTBOX_BATCH = 50;
/** `created_at` of the outbox rows of an import. They go after everything else that was written, on the import's own share of the day's model volume. */
const OUTBOX_IMPORT = 1;
/** `ref` of the job that files the records of imported notes (importsApart). */
const TYPE_IMPORTS = "imports";
/** Chain entries written after one audited call; the alarm takes the rest (a migration queues every existing row). */
const CHAIN_FLUSH_BATCH = 500;
/** Chain entries one alarm writes before it hands over to the next. */
const CHAIN_ALARM_BUDGET = 20_000;
/** Chain entries a forget writes itself, so its receipt is whole when it answers. */
const CHAIN_FORGET_BUDGET = 5_000;
/** The same for a deletion run, which takes up to RUN_ROWS rows (src/deletion.ts) and what goes along with them. */
const CHAIN_RUN_BUDGET = 40_000;
/** Raw copies a deletion run deletes before it answers. Its jobs take the rest. */
const PURGE_NOW = 40;
/** Entries per page when the chain is checked or exported. */
const CHAIN_PAGE = 5_000;
/** Failed tries after which a row is set aside until the next requeue. No row is ever given up. */
const OUTBOX_MAX_ATTEMPTS = 8;
/** From this many failed tries on a row is drained on its own, so one bad row cannot use up the tries of its batch. */
const OUTBOX_ALONE_AFTER = 4;
/** How often rows that were set aside, and items without a vector, are queued again. */
const OUTBOX_REQUEUE_MS = 3_600_000;
/** Items without a vector queued per requeue. */
const OUTBOX_REQUEUE_LIMIT = 5000;
const JOBS_PER_ALARM = 3;
/** Tries before a job is set aside. With the waits of jobBackoff that is about 44 hours, longer than a daily model quota stays spent. */
const MAX_JOB_ATTEMPTS = 16;
/** Meta key: the job that is running (see countCutOff). */
const RUNNING_JOB = "job_running";
/** Wait before a failed job runs again: 1 minute, doubling, at most 6 hours. */
export function jobBackoff(attempts: number): number {
  return Math.min(2 ** attempts * 30_000, 6 * 3_600_000);
}
/** Notes compared against when resolving a new fact. Personal memories stay far below this. */
const MAX_CANDIDATES = 5000;
/** Disputed pairs per reflection run that go to the model, in one request. */
const MAX_DISPUTES = 20;
const DAY_MS = 86_400_000;
const RECALLABLE = "('active', 'disputed')";
/** Notes one call of "Take back" deletes from an import. */
const TAKE_BACK_BATCH = 500;
/**
 * Notes that may shape what agents are told unasked. Text marked `tool` comes from tool output, files or
 * other people, and a summary shows no trust level, so neither such a note nor a rollup of one goes in.
 */
const OWN_WORDS = `items.trust != 'tool' AND NOT EXISTS (
  SELECT 1 FROM links l JOIN items m ON m.id = l.dst WHERE l.src = items.id AND l.kind = 'rolls_up' AND m.trust = 'tool')`;
/** Notes whose end date has not passed; `?2` is now. */
const HOLDS = "(items.valid_to IS NULL OR items.valid_to > ?2)";
/** Newest notes of a project that lead its part of get_context. */
const LATEST_NOTES = 5;
/** Share of the room for notes that a project's own may take before the profile's had their turn. */
const OWN_SHARE = 0.6;
/** Notes of other projects about the one get_context is asked for: without a summary they have to say what it is. */
const ABOUT_NOTES = 8;
const ABOUT_BESIDE_SUMMARY = 3;
/** Project summaries one reflection asks a model for. */
const SUMMARIES_A_NIGHT = 10;
const SYSTEM_EXTRACTION = "system:extraction";
/** Whether role "user" means the person typed it. The Claude Code hook also files messages of other agents under it. */
const whoTyped = (metadata: { source?: unknown } | null | undefined) => metadata?.source !== "claude-code-hook";

/**
 * SQL condition on table alias `t` for what recall may return, with its
 * parameters. A window limits by event time. As of a past time, excerpts must
 * be from before it and notes must have been true then, including notes replaced
 * since; merged duplicates and the losing side of a settled dispute carry no end
 * of validity and stay out.
 */
function recallCondition(t: string, window?: { from: number; to: number }, asOf?: number): { sql: string; args: number[] } {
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
  }
  return { sql: parts.join(" AND "), args };
}
/**
 * How far a stored importance may lag behind the decayed one before reflection writes it. Decay moves
 * most memories by a thousandth or two a night; writing each step would rewrite the whole memory nightly.
 */
const IMPORTANCE_LAG = 0.01;
const SYSTEM_REFLECTION = "system:reflection";
const SYSTEM_RECORDS = "system:records";
/** `last_error` of a conversation that waits because EXTRACTION_DAILY_LIMIT is reached. */
const CAPPED = `${WAITS}today's conversations are read`;
/** A text as a literal in SQL that is put together without bindings. */
const quoteSql = (s: string) => `'${s.replaceAll("'", "''")}'`;
/** Workers AI gave no answer and bills nothing: turned away (rate limit, no capacity), timed out (3046) or closed (499). */
const UNBILLED_AI_CALL = /\b(429|499|3040|3046)\b|rate.?limit|too many requests|capacity temporarily exceeded|out of capacity/i;
/** Model call errors worth retrying (rate limits, overload, 5xx, network); anything else marks the batch failed. */
const TRANSIENT_AI_ERROR = /\b(429|5\d\d)\b|rate.?limit|too many requests|capacity|overloaded|timed? ?out|timeout|network|fetch failed|ECONN|unavailable/i;
const SYSTEM_DREAMING = "system:dreaming";
const SYSTEM_REASONS = "system:reasons";
/** Seeds looked at per dreaming run, including ones with no close neighbours (no model call). */
const DREAM_SEEDS_PER_RUN = 300;
/** Ids remembered as already looked at in the current pass, so a neighbourhood is not sent twice. */
const DREAM_VISITED = 20_000;

/** A neighbourhood whose model call failed is asked again this many times before the pass moves on without it. */
const DREAM_TRIES = 3;
/** Neighbourhoods of a dream pass that can be out with dreamers at the same time, whatever they ask for. */
const DREAM_FLYING = 16;
/** Pause before asking again, by failed tries so far; a replayed history only waits out a rate limit. */
const DREAM_RETRY_MS = [60_000, 5 * 60_000];
const DREAM_REPLAY_RETRY_MS = [2_000, 10_000];
/** Questions to the person that can be open at a time; dreaming asks no more until some are answered. */
const DREAM_ASK_OPEN = 20;
/** Relations of atoms: how far the walk without a model looks back, and how often. */
const RELATE_LOOK_BACK = 2_000;
const RELATE_LOOK_BACK_MS = 7 * 86_400_000;
/** Atoms tried as the middle of a group per step, atoms remembered as already asked about, and tokens of an answer. */
const RELATE_SEEDS = 20;
const RELATE_SEEN = 2_000;
/** A group without an answer waits this long and lets the others go first, and is asked about this often. */
const RELATE_AGAIN_MS = 86_400_000;
const RELATE_TRIES = 3;
const RELATE_AGAIN = 50;
interface RelateState {
  seq: number;
  since: number;
  asked: number;
  seen: string[];
  again?: { ids: string[]; scope: string; tries: number; at: number }[];
}
const RELATE_TOKENS = 1_200;
/** Neighbourhoods of old notes in a row that needed no change before the instance's own model reads no more old notes that day. */
const DREAM_DRY = 15;
/** Dreaming pauses for the day when the guards turned down at least this many proposals, and more than DREAM_PAUSE_RATIO times what was applied. */
const DREAM_PAUSE_REJECTED = 30;
const DREAM_PAUSE_RATIO = 4;
interface DreamDay {
  day: string;
  groups: number;
  changes: number;
  rejected: number;
  in: number;
  out: number;
  dry: number;
  rest?: boolean;
  paused?: boolean;
}
/** Default of DREAM_REVIEW_DAYS: dreaming reads a note again when it has not read it for this many days. */
const DREAM_REVIEW_DAYS = 30;
/** Notes kept in line to be read first (meta dream_late). More than this, e.g. after the embedding model changed: a full pass instead. */
export const DREAM_LATE = 20_000;

/** Where the dreaming pass is: cursor over notes (created_at, id) and what it has seen this pass. */
interface DreamState {
  at: number;
  id: string;
  visited: string[];
  passes: number;
  /** When the last pass ended. */
  doneAt?: number;
  /** The seed whose model call failed last, and how often in a row. `at`: not before then, when the job could not end to wait (see `flying`). */
  retry?: { id: string; n: number; at?: number };
  /** The notes of neighbourhoods given up in this pass: the next pass reads them first. */
  skipped?: string[];
  /**
   * Neighbourhoods that are out with a dreamer, by seed, with the notes each one marked as read.
   * The walk has gone on past them. One that comes back unread (its notes moved, its thought is
   * gone) has its notes unmarked and its seed put first in line (dream_late).
   */
  flying?: DreamFlight[];
}
interface DreamFlight {
  id: string;
  seen: string[];
}

/** A note a pinned prompt showed: its id and a checksum of what was shown of it. */
type PinRef = [id: string, sum: string];
/** A model call pinned in a job's memo: its thought, the notes its prompt showed, and a value the caller keeps with it. */
interface Pin {
  t: string;
  refs: PinRef[];
  x?: string;
}

/** What dreaming can do to a note, as the dream journal names it. */
/** "import" is no dreaming: a folder a person brought in, listed in the journal so it can be taken back. */
/** "move" is no dreaming either: the person moved a note out of a project (src/move.ts), listed so it can be taken back. */
/** "reason" is no dreaming either: a reason of a decision was replaced or forgotten, and its owner is asked. */
/** "missing" is what the person set aside on their checklist (src/checklist.ts). The journal does not list it. */
export type DreamAction = "merge" | "supersede" | "rewrite" | "kind" | "rollup" | "import" | "reason" | "move" | "missing" | "relate";

/** What the person does with a finding of their checklist; `reopen` takes "handed" and "dismissed" back. */
export type Settle = { do: "answer"; text: string } | { do: "hand" } | { do: "dismiss"; why: string } | { do: "reopen" };

/** The person's answer when a reason of a decision changed: it stands as it is, or it reads differently now. */
export type ReasonAnswer = { answer: "keep" } | { answer: "revise"; content: string };

/** What a delete did to the reasons of decisions, settled once the notes are gone (settleReasons). */
interface ReasonEffects {
  /** Decisions that lost a reason, each with the scopes the lost reasons were in. */
  lost: Map<string, Set<string>>;
  /** Notes that became current again or got another replacement. */
  changed: Set<string>;
}

/** Notes one decision can rest on. */
export const MAX_REASONS = 20;
/** Notes proposed as reasons to an agent that remembers a decision without any. */
const PROPOSED_REASONS = 5;
/** The newest touches looked through for the notes a conversation was given. */
const PROPOSE_TOUCHES = 2000;

/** The job that is running (dreamers, src/thoughts.ts). */
interface Run {
  seq: number;
  /** The kind of the job. */
  kind: string;
  /** What the job is about: an episode, a scope, or a name of its own. */
  ref: string;
  /** The job's logical time: fixed on its first run, so a run after a wait builds the same prompts. */
  at: number;
  /** True when the job was parked before. */
  resumed: boolean;
  /** Position of the next model call in this run. */
  slot: number;
  /** Thoughts this run asked for. */
  touched: Set<string>;
  /** True when the instance's own model answers: patience ran out, or the dreamer could not. */
  own: boolean;
  /** True inside an exchange, which never calls the instance's own chat model. */
  exchange: boolean;
  /** Inside an exchange: how many thoughts the dreamer asked for. */
  want: number;
  /** See MemoryObject.memo. */
  memo: Record<string, unknown>;
  /** MemoryObject.forgets when the run began. */
  forgets: number;
  /** True once this run read an answer for the first time: the job got somewhere. */
  moved: boolean;
  /** The dreamer models whose answers this run read. */
  by: Set<string>;
}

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
function examOf(row: Record<string, SqlStorageValue> | undefined, current = false): ExamResult {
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

type Candidate = { id: string; vec: Float32Array };

/** A current note as a new one is compared with it. `vec` is empty while the note has no vector. */
type NoteFace = Candidate & { scope: string; content: string; trust: string; status: string; origin: string; validFrom: number | null };

/** A fact with the scope it goes to. */
type PlacedFact = Omit<ExtractedFact, "scope" | "kind"> & { kind: NoteKind; scope: string; heldFor: string | null };

/** A fact ready to be stored: what it does to the current note it relates to. */
interface Plan {
  n: number;
  fact: PlacedFact;
  /** Null while it has no vector: the outbox brings one. */
  vec: number[] | null;
  relation: Relation;
  target?: NoteFace;
  similarity: number;
}

/** Share of words two texts have in common, from the side that shares more: what stands in for similarity while a vector is missing. */
function wordsShared(a: string, b: string): number {
  return Math.max(keywordCoverage(keywordTerms(a), b), keywordCoverage(keywordTerms(b), a));
}
/** From this share on a note is close enough to a new one to ask how the two relate. */
const WORDS_CLOSE = 0.5;
/** Below this share a label is not taken at its word: "same" drops the new wording. */
const WORDS_ENOUGH = 0.25;
/** Older notes shown to an agent for one note it wrote, and for everything it handed in at once. */
const CLOSE_PER_NOTE = 2;
const CLOSE_AT_ONCE = 10;

/** What became of the facts an agent handed in. */
export interface HandedIn {
  /** Facts by what they did: stored as new, replaced an older note, disputes one, or says what one said already. */
  counts: Record<"new" | "update" | "contradicts" | "same", number>;
  /** Named notes that could not be used: not there, not current, or in another scope. The fact was stored as new. */
  unknown?: string[];
  /** Facts that stay behind a wall until the person releases them. */
  held?: number;
  /** Fields of atoms left out as not valid here. */
  ignored?: string[];
  /** Notes that are stored now, each with older ones that share its words and were not named. */
  close?: CloseNotes[];
}
export interface CloseNotes {
  id: string;
  content: string;
  older: { id: string; content: string }[];
}

function noteFace(r: Row): NoteFace {
  return {
    id: String(r.id), scope: String(r.scope), content: String(r.content), trust: String(r.trust), status: String(r.status), origin: String(r.origin ?? ""),
    validFrom: r.valid_from == null ? null : Number(r.valid_from), vec: r.vec == null ? new Float32Array(0) : decodeVector(r.vec as ArrayBuffer),
  };
}

/** What sameText compares: the text without case, spacing and end punctuation. */
function wording(t: unknown): string {
  const s = String(t ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  // End punctuation is cut by hand: a pattern anchored at the end rescans every run of punctuation inside a long text.
  let end = s.length;
  while (end > 0 && ".!?;,".includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}

/**
 * Reads something once per scope for a batch that goes through its notes scope by scope. Only the
 * last scope stays in memory: the vectors of 5,000 notes are 20 MB, and a Durable Object has 128.
 */
function perScope<T>(read: (scope: string) => T): (scope: string) => T {
  let last: { scope: string; value: T } | null = null;
  return (scope) => {
    if (last?.scope !== scope) {
      last = null;
      last = { scope, value: read(scope) };
    }
    return last.value;
  };
}

/** The rows of a batch one scope after the other, otherwise in their order. */
function byScope(rows: Row[]): Row[] {
  return rows.toSorted((a, b) => (String(a.scope) < String(b.scope) ? -1 : String(a.scope) > String(b.scope) ? 1 : 0));
}

function drop(list: { id: string }[], id: string): void {
  const at = list.findIndex((c) => c.id === id);
  if (at >= 0) list.splice(at, 1);
}

/** The export sections that come page by page beside exportPage (see exportSection). */
export const EXPORT_SECTIONS = ["conversations", "audit", "links", "dreams", "ledger", "chain", "atoms"] as const;
export type ExportSection = (typeof EXPORT_SECTIONS)[number];
export const isExportSection = (s: string | undefined): s is ExportSection => (EXPORT_SECTIONS as readonly (string | undefined)[]).includes(s);

/** Characters of raw conversation per export page (see exportSection). */
export const EXPORT_PAGE_CHARS = 4_000_000;

/** Atoms per embedding round (each has up to two texts), and rounds per run. */
const ATOM_EMBED_BATCH = 25;
const ATOM_EMBED_BATCHES = 20;
/** An agent's ticket for its vectors: how long it is good, and how far back it reaches. */
const TICKET_MS = 60 * 60_000;
const TICKET_REACH_MS = DAY_MS;
/** INGESTION=dreamer with an endpoint: how long an agent has to hand in the facts it was asked for before the endpoint reads the conversation. */
const AGENT_FIRST_MS = 15 * 60_000;
/** Record labels embedded per filing run. */
const LABELS_PER_RUN = 500;

/** Keys per R2 delete and ids per Vectorize delete while a memory is deleted (R2 takes up to 1000). */
export const WIPE_BATCH = 500;
/** How long one alarm of a deletion works before the next alarm takes over. */
const WIPE_STEP_MS = 15_000;
/** The steps of a deletion, in order: raw copies, raw copies a failed forget left, vectors, vectors of deleted items, then the person's row and this object's storage. */
const WIPE_PHASES = ["raw", "purges", "vectors", "outbox", "control"] as const;
type WipePhase = (typeof WIPE_PHASES)[number];

export class MemoryObject extends DurableObject<Env> {
  private sql: SqlStorage;
  private atoms: AtomStore;
  private atomReader: AtomReader;

  private flags = new FlagCache();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withEndpoint(env));
    this.sql = ctx.storage.sql;
    this.atoms = new AtomStore(this.sql);
    this.atomReader = new AtomReader(this.sql);
    ctx.blockConcurrencyWhile(async () => {
      const from = this.migrate();
      this.countCutOff();
      await this.flags.ready(env);
      // Migration 11 queued every item for Vectorize (event day) and the notes for records.
      if (from > 0 && from < 11 && MIGRATIONS.length >= 11 && this.meta("user_id")) await this.kick(1_000);
      // Migration 18 queued every existing row for the write chain: the alarm chains them in batches.
      if (this.meta("user_id") && this.sql.exec("SELECT 1 FROM chain_pending LIMIT 1").toArray().length) await this.kick(1_000);
    });
  }

  /** env with flag vars from stem where env leaves them unset (src/flags.ts). Refreshes in the background. */
  private flagEnv(): Env {
    void this.flags.ready(this.env, this.ctx);
    return this.flags.apply(this.env);
  }

  /** Runs pending migrations. Returns the version the object was at before. */
  private migrate(): number {
    let version = 0;
    try {
      const row = this.sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0];
      version = row ? Number(row.value) : 0;
    } catch {
      version = 0; // meta table does not exist yet
    }
    version = this.repairMigrationOrder(version);
    for (let i = version; i < MIGRATIONS.length; i++) {
      // One transaction per migration, together with its version: a migration that stops half
      // way leaves nothing behind, so the next start runs it again from a clean state.
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(MIGRATIONS[i]!);
        this.sql.exec(
          "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          String(i + 1),
        );
      });
    }
    return version;
  }

  /**
   * The touch log shipped briefly as migration 18; the map migration was then put in front of it,
   * so the touch log became 19. An object that ran that build is at version 18 with `touches`
   * but without the map, and would run CREATE TABLE touches again on every start. Run the map
   * migration for it and go on after the touch log. Returns the version to continue from.
   */
  private repairMigrationOrder(version: number): number {
    if (version !== 18 || !MIGRATIONS[17]?.includes("ADD COLUMN topic") || !MIGRATIONS[18]?.includes("CREATE TABLE touches")) return version;
    const hasTouches = this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'touches'").toArray().length > 0;
    let hasTopic = true;
    try {
      this.sql.exec("SELECT topic FROM items LIMIT 0");
    } catch {
      hasTopic = false;
    }
    if (!hasTouches || hasTopic) return version;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(MIGRATIONS[17]!);
      this.sql.exec("UPDATE meta SET value = '19' WHERE key = 'schema_version'");
    });
    return 19;
  }

  /** For the health check (src/health.ts): an answer means this memory started. Gives nothing away. */
  ping(): true {
    this.sql.exec("SELECT 1 FROM items LIMIT 1").toArray();
    return true;
  }

  private userId(client: Client): string {
    if (this.wiping) throw new Error("this memory is being deleted");
    const row = this.sql.exec("SELECT value FROM meta WHERE key = 'user_id'").toArray()[0];
    if (row) {
      if (row.value !== client.userId) throw new Error("client does not belong to this memory");
      return String(row.value);
    }
    this.sql.exec("INSERT INTO meta (key, value) VALUES ('user_id', ?)", client.userId);
    return client.userId;
  }

  private audit(client: Pick<Client, "id">, action: string, detail?: unknown): void {
    this.sql.exec(
      "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, ?, ?)",
      Date.now(),
      client.id,
      action,
      detail === undefined ? null : JSON.stringify(detail),
    );
    // Every audited write is chained right here, in the same transaction when the caller has one.
    this.chainFlush(CHAIN_FLUSH_BATCH);
  }

  // ---------------------------------------------------------------- write chain (src/chain.ts)

  /**
   * Turns pending writes (noted by triggers, migration 18) into chain entries: per row one
   * entry with the row's salted leaf, `delete` (and the salt dropped) once the row is gone,
   * nothing when the tracked fields did not change. Seals finished days first. Never throws:
   * a write must not fail because of its receipt; what is left stays pending for the next run.
   * Returns how many pending rows it took.
   */
  private chainFlush(limit: number): number {
    if (this.wiping) return 0;
    try {
      const now = Date.now();
      this.chainSealDue(now);
      let tip = this.chainTip() ?? this.chainAppend(null, now, "", "start", "");
      const pending = this.sql.exec("SELECT seq, key, base FROM chain_pending ORDER BY seq LIMIT ?", limit).toArray();
      if (!pending.length) return 0;
      const keys = new Map<string, boolean>();
      for (const p of pending) keys.set(String(p.key), (keys.get(String(p.key)) ?? false) || Number(p.base) === 1);
      for (const [key, base] of keys) tip = this.chainRecord(tip, key, base, now);
      this.sql.exec("DELETE FROM chain_pending WHERE seq <= ?", Number(pending[pending.length - 1]!.seq));
      return pending.length;
    } catch (e) {
      console.error("write chain: flush failed", e);
      return 0;
    }
  }

  /** Chains in batches until nothing is pending or the budget is spent; asks for another alarm then. */
  private async chainDrain(): Promise<void> {
    for (let done = 0; done < CHAIN_ALARM_BUDGET; ) {
      const n = this.chainFlush(CHAIN_FLUSH_BATCH);
      if (n < CHAIN_FLUSH_BATCH) return;
      done += n;
    }
    await this.kick(1_000);
  }

  private chainTip(): ChainEntry | null {
    const r = this.sql.exec("SELECT seq, at, ref, op, leaf, hash FROM chain ORDER BY seq DESC LIMIT 1").toArray()[0];
    return r ? chainEntry(r) : null;
  }

  private chainAppend(tip: ChainEntry | null, now: number, ref: string, op: ChainOp, leaf: string): ChainEntry {
    // Time never runs backwards in the chain, so every day's entries sit together under one seal.
    const e = { seq: (tip?.seq ?? 0) + 1, at: Math.max(now, tip?.at ?? 0), ref, op, leaf };
    const entry = { ...e, hash: entryHash(tip?.hash ?? ZERO_HASH, e) };
    this.sql.exec("INSERT INTO chain (seq, at, ref, op, leaf, hash) VALUES (?, ?, ?, ?, ?, ?)", entry.seq, entry.at, ref, op, leaf, entry.hash);
    return entry;
  }

  /** The tracked fields of the row a chain key names, or null when it is gone. */
  private chainRow(key: string): { kind: ChainKind; id: string; row: Record<string, unknown> | null } {
    const colon = key.indexOf(":");
    const kind = key.slice(0, colon) as ChainKind;
    const id = key.slice(colon + 1);
    if (kind === "atom") return { kind, id, row: this.atoms.chained(id) };
    const cols = [...CHAIN_FIELDS[kind], ...(kind === "item" ? ["author"] : [])].join(", ");
    let row: Record<string, unknown> | undefined;
    if (kind === "block") {
      const nl = id.indexOf("\n");
      row = this.sql.exec(`SELECT ${cols} FROM blocks WHERE scope = ? AND label = ?`, id.slice(0, nl), id.slice(nl + 1)).toArray()[0];
    } else {
      row = this.sql.exec(`SELECT ${cols} FROM ${kind === "item" ? "items" : "episodes"} WHERE id = ?`, id).toArray()[0];
    }
    return { kind, id, row: row ?? null };
  }

  private chainRecord(tip: ChainEntry, key: string, base: boolean, now: number): ChainEntry {
    const { kind, id, row } = this.chainRow(key);
    if (!CHAIN_FIELDS[kind]) return tip;
    const head = this.sql.exec("SELECT ref, salt, leaf FROM chain_heads WHERE key = ?", key).toArray()[0];
    if (!row) {
      // Gone: one `delete` entry, and the salt goes with the row, so nothing left can be tied to its text.
      if (!head) return tip;
      this.sql.exec("DELETE FROM chain_heads WHERE key = ?", key);
      return this.chainAppend(tip, now, String(head.ref), "delete", "");
    }
    if (head) {
      const leaf = leafHash(String(head.salt), kind, row);
      if (leaf === String(head.leaf)) return tip;
      this.sql.exec("UPDATE chain_heads SET leaf = ? WHERE key = ?", leaf, key);
      return this.chainAppend(tip, now, String(head.ref), "change", leaf);
    }
    const salt = newSalt();
    // A block's ref is random: its natural key (scope and label) would put names into the chain.
    const ref = kind === "block" ? `block:${newSalt()}` : `${kind}:${id}`;
    const leaf = leafHash(salt, kind, row);
    this.sql.exec("INSERT INTO chain_heads (key, ref, salt, leaf) VALUES (?, ?, ?, ?)", key, ref, salt, leaf);
    return this.chainAppend(tip, now, ref, base ? "present" : "add", leaf);
  }

  /** Seals every finished UTC day that has entries and no seal yet. A day without writes gets no seal. */
  private chainSealDue(now: number): void {
    const today = utcDay(now);
    const last = this.sql.exec("SELECT last_seq, seal FROM chain_seals ORDER BY last_seq DESC LIMIT 1").toArray()[0];
    let from = last ? Number(last.last_seq) : 0;
    let prev = last ? String(last.seal) : ZERO_HASH;
    for (;;) {
      const first = this.sql.exec("SELECT seq, at FROM chain WHERE seq > ? ORDER BY seq LIMIT 1", from).toArray()[0];
      if (!first) return;
      const day = utcDay(Number(first.at));
      if (day >= today) return;
      const end = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
      const lastOfDay = this.sql.exec("SELECT seq, hash FROM chain WHERE seq > ? AND at < ? ORDER BY seq DESC LIMIT 1", from, end).toArray()[0]!;
      const s = { day, first: Number(first.seq), last: Number(lastOfDay.seq), head: String(lastOfDay.hash) };
      const seal = sealHash(prev, s);
      this.sql.exec(
        "INSERT INTO chain_seals (day, first_seq, last_seq, head, seal, sealed_at) VALUES (?, ?, ?, ?, ?, ?)",
        day, s.first, s.last, s.head, seal, now,
      );
      from = s.last;
      prev = seal;
    }
  }

  private chainSeals(limit = -1): ChainSeal[] {
    return this.sql
      .exec("SELECT day, first_seq, last_seq, head, seal FROM chain_seals ORDER BY last_seq DESC LIMIT ?", limit)
      .toArray()
      .map((r) => ({ day: String(r.day), first: Number(r.first_seq), last: Number(r.last_seq), head: String(r.head), seal: String(r.seal) }))
      .reverse();
  }

  /** Chains what is pending, up to `budget` rows, inside the caller's transaction. True when nothing is left. */
  private chainCatchUp(budget: number): boolean {
    const left = () => this.sql.exec("SELECT 1 FROM chain_pending LIMIT 1").toArray().length > 0;
    for (let done = 0; done < budget && left(); ) {
      const n = this.chainFlush(CHAIN_FLUSH_BATCH);
      if (!n) break;
      done += n;
    }
    return !left();
  }

  /**
   * Runs a forget inside the caller's transaction and answers which chain entries it wrote, first
   * and last. Null when other writes were still waiting to be chained (right after an upgrade) or
   * the forget is too large to chain at once: its entries cannot be told apart then, and the
   * receipt covers the row it was asked for alone.
   */
  private chainedForget(act: () => void, budget = CHAIN_FORGET_BUDGET): [number, number] | null {
    const clean = this.chainCatchUp(budget);
    const before = this.chainTip()?.seq ?? 0;
    act();
    const whole = this.chainCatchUp(budget);
    const after = this.chainTip()?.seq ?? 0;
    return clean && whole && after > before ? [before + 1, after] : null;
  }

  private recoveryDays(): number {
    return recoveryDays(this.env.RECOVERY_DAYS, typeof this.ctx.storage.getCurrentBookmark === "function");
  }

  /** The `delete` entries of the forget that `last` belongs to; `last` alone when the activity log does not name them. */
  private chainDeletions(last: ChainEntry): ChainEntry[] {
    const around = 600_000;
    const act = this.sql
      .exec("SELECT detail FROM audit WHERE at BETWEEN ? AND ? AND action IN ('forget.item', 'forget.episode', 'forget.run')", last.at - around, last.at + around)
      .toArray()
      .map((r) => (JSON.parse(String(r.detail ?? "{}")) as { chain?: [number, number] | null }).chain)
      .find((c) => c && c[0] <= last.seq && last.seq <= c[1]);
    if (!act) return [last];
    return this.sql.exec("SELECT seq, at, ref, op, leaf, hash FROM chain WHERE seq BETWEEN ? AND ? AND op = 'delete' ORDER BY seq", act[0], act[1]).toArray().map(chainEntry);
  }

  private chainLast(id: string): ChainEntry | null {
    const r = this.sql
      .exec("SELECT seq, at, ref, op, leaf, hash FROM chain WHERE ref IN (?, ?) ORDER BY seq DESC LIMIT 1", `item:${id}`, `episode:${id}`)
      .toArray()[0];
    return r ? chainEntry(r) : null;
  }

  /** What a forget of `id` answers about its receipt; null when the row was never chained. */
  private deletionNotice(id: string): DeletionNotice | null {
    const last = this.chainLast(id);
    if (last?.op !== "delete") return null;
    const gone = this.chainDeletions(last);
    const deletedAt = gone[gone.length - 1]!.at;
    const days = this.recoveryDays();
    return { ref: last.ref, rows: gone.length, deletedAt, recoveryDays: days, recoveryEnds: recoveryEnds(deletedAt, days) };
  }

  /** The chain from entry `from` to the end of its day, with that day's seal and all later ones. Null when it is too long. */
  private receiptWalk(from: number): ReceiptWalk | null {
    const seals = this.chainSeals().filter((s) => s.last >= from);
    const to = seals[0]?.last ?? this.chainTip()!.seq;
    if (to - from >= RECEIPT_MAX_ENTRIES) return null;
    const prev = this.sql.exec("SELECT hash FROM chain WHERE seq = ?", from - 1).toArray()[0];
    const prevSeal = this.sql.exec("SELECT seal FROM chain_seals WHERE last_seq < ? ORDER BY last_seq DESC LIMIT 1", from).toArray()[0];
    const entries = this.sql.exec("SELECT seq, at, ref, op, leaf, hash FROM chain WHERE seq BETWEEN ? AND ? ORDER BY seq", from, to).toArray();
    return {
      prev: prev ? String(prev.hash) : ZERO_HASH,
      entries: entries.map((r) => walkEntry(chainEntry(r))),
      prevSeal: prevSeal ? String(prevSeal.seal) : ZERO_HASH,
      seals,
    };
  }

  /**
   * The receipt for a note, an excerpt or a conversation's record, by its id: a record receipt
   * while it exists, a deletion receipt once it is forgotten (src/receipts.ts). It names ids and
   * times of other writes of that day, so callers need read access to every scope.
   */
  async receipt(client: Client, id: string): Promise<{ receipt: Receipt } | { status: 404 | 409; error: string }> {
    this.userId(client);
    this.chainFlush(CHAIN_FLUSH_BATCH);
    const last = this.chainLast(id);
    if (!last) return { status: 404, error: "the write chain has no entry for this id" };
    const tooLong = { status: 409 as const, error: `more than ${RECEIPT_MAX_ENTRIES} writes followed on the same day, too many for one receipt` };
    const base = { format: RECEIPT_FORMAT, issuedAt: Date.now(), ref: last.ref } as const;
    if (last.op === "delete") {
      const receipt = this.deletionReceipt(last);
      if (!receipt) return tooLong;
      this.audit(client, "receipt", { id });
      return { receipt };
    }
    const { kind, row } = this.chainRow(last.ref);
    const head = this.sql.exec("SELECT salt FROM chain_heads WHERE key = ?", last.ref).toArray()[0];
    if (!row || !head || leafHash(String(head.salt), kind, row) !== last.leaf) {
      const waiting = this.sql.exec("SELECT 1 FROM chain_pending WHERE key = ? LIMIT 1", last.ref).toArray().length > 0;
      return { status: 409, error: waiting ? "the latest change is not in the write chain yet, try again in a minute" : "this does not match its latest chain entry, so there is no receipt for it" };
    }
    const walk = this.receiptWalk(last.seq);
    if (!walk) return tooLong;
    const first = this.sql.exec("SELECT op, at FROM chain WHERE ref = ? ORDER BY seq LIMIT 1", last.ref).toArray()[0]!;
    const count = this.sql.exec("SELECT COUNT(*) AS n FROM chain WHERE ref = ?", last.ref).toArray()[0]!;
    const receipt: Receipt = {
      ...base,
      type: "record",
      kind,
      salt: String(head.salt),
      // The author only where the leaf covers one (rhizome.leaf.v2, src/chain.ts).
      fields: Object.fromEntries([...CHAIN_FIELDS[kind], ...(kind === "item" && row.author != null ? ["author"] : [])].map((f) => [f, canonical(row[f])])),
      history: { op: String(first.op) as ChainOp, at: Number(first.at), entries: Number(count.n) },
      walk,
    };
    this.audit(client, "receipt", { id });
    return { receipt };
  }

  /** The receipt over everything that went in the same act as `last`. Null when it is too long. */
  private deletionReceipt(last: ChainEntry): Receipt | null {
    const gone = this.chainDeletions(last);
    const walk = this.receiptWalk(gone[0]!.seq);
    if (!walk) return null;
    const deletedAt = gone[gone.length - 1]!.at;
    const days = this.recoveryDays();
    return { format: RECEIPT_FORMAT, issuedAt: Date.now(), ref: last.ref, type: "deletion", refs: gone.map((g) => g.ref), deletedAt, recoveryDays: days, recoveryEnds: recoveryEnds(deletedAt, days), walk };
  }

  /** Where the chain stands: its length and tip, writes not chained yet, and the latest seals. */
  async chainStatus(client: Client) {
    this.userId(client);
    this.chainFlush(CHAIN_FLUSH_BATCH);
    const tip = this.chainTip();
    const pending = Number(this.sql.exec("SELECT COUNT(*) AS n FROM chain_pending").toArray()[0]!.n);
    return {
      entries: tip?.seq ?? 0,
      tip: tip ? { seq: tip.seq, at: iso(tip.at), hash: tip.hash } : null,
      started: this.chainStart(),
      pending,
      seals: this.chainSeals(30).map((s) => ({ ...s })),
    };
  }

  private chainStart(): string | null {
    const r = this.sql.exec("SELECT at FROM chain WHERE seq = 1").toArray()[0];
    return r ? iso(r.at) : null;
  }

  /**
   * Checks the whole chain: every entry against the one before it, every seal against its day,
   * and every row that holds memory against its latest entry (a row changed behind the chain's
   * back shows up here). Answers counts and refs, never memory text.
   */
  async chainVerify(client: Client) {
    this.userId(client);
    this.chainFlush(CHAIN_FLUSH_BATCH);
    const walk = new ChainWalk(this.chainSeals());
    for (let after = 0; ; ) {
      const page = this.sql.exec("SELECT seq, at, ref, op, leaf, hash FROM chain WHERE seq > ? ORDER BY seq LIMIT ?", after, CHAIN_PAGE).toArray().map(chainEntry);
      walk.add(page);
      if (page.length < CHAIN_PAGE) break;
      after = page[page.length - 1]!.seq;
    }
    walk.finish();
    let heads = 0;
    for (let after = ""; ; ) {
      const page = this.sql.exec("SELECT key, ref, salt, leaf FROM chain_heads WHERE key > ? ORDER BY key LIMIT ?", after, CHAIN_PAGE).toArray();
      for (const h of page) {
        heads++;
        const key = String(h.key);
        const { kind, row } = this.chainRow(key);
        const last = this.sql.exec("SELECT op, leaf FROM chain WHERE ref = ? ORDER BY seq DESC LIMIT 1", String(h.ref)).toArray()[0];
        if (!last || last.op === "delete" || String(last.leaf) !== String(h.leaf)) walk.problem(`${h.ref}: its latest chain entry does not match`);
        const pending = this.sql.exec("SELECT 1 FROM chain_pending WHERE key = ? LIMIT 1", key).toArray().length > 0;
        if (pending) continue;
        if (!row) walk.problem(`${h.ref}: the row is gone but the chain has no delete for it`);
        else if (leafHash(String(h.salt), kind, row) !== String(h.leaf)) walk.problem(`${h.ref}: the row was changed outside the chain`);
      }
      if (page.length < CHAIN_PAGE) break;
      after = String(page[page.length - 1]!.key);
    }
    const unchained = Number(
      this.sql
        .exec(
          `SELECT
             (SELECT COUNT(*) FROM items i WHERE NOT EXISTS (SELECT 1 FROM chain_heads h WHERE h.key = 'item:' || i.id)
                AND NOT EXISTS (SELECT 1 FROM chain_pending p WHERE p.key = 'item:' || i.id))
           + (SELECT COUNT(*) FROM episodes e WHERE NOT EXISTS (SELECT 1 FROM chain_heads h WHERE h.key = 'episode:' || e.id)
                AND NOT EXISTS (SELECT 1 FROM chain_pending p WHERE p.key = 'episode:' || e.id))
           + (SELECT COUNT(*) FROM atoms a WHERE NOT EXISTS (SELECT 1 FROM chain_heads h WHERE h.key = 'atom:' || a.id)
                AND NOT EXISTS (SELECT 1 FROM chain_pending p WHERE p.key = 'atom:' || a.id))
           + (SELECT COUNT(*) FROM blocks b WHERE NOT EXISTS (SELECT 1 FROM chain_heads h WHERE h.key = 'block:' || b.scope || char(10) || b.label)
                AND NOT EXISTS (SELECT 1 FROM chain_pending p WHERE p.key = 'block:' || b.scope || char(10) || b.label)) AS n`,
        )
        .toArray()[0]!.n,
    );
    if (unchained) walk.problem(`${unchained} rows hold memory but have no chain entry`);
    const pending = Number(this.sql.exec("SELECT COUNT(*) AS n FROM chain_pending").toArray()[0]!.n);
    const { entries, hash } = walk.tip;
    this.audit(client, "chain.verify", { entries, ok: walk.problems.length === 0 });
    return { ok: walk.problems.length === 0, entries, tip: hash, seals: this.chainSeals().length, rows: heads, pending, problems: walk.problems };
  }

  /** Makes sure the alarm runs within `delayMs`. */
  private async kick(delayMs = 500): Promise<void> {
    const at = Date.now() + delayMs;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  private enqueue(kind: "extract" | "reflect" | "type" | "dream" | "relate" | "backfill" | "purge" | "embed", ref: string, delayMs = 0, memo?: Record<string, unknown>): void {
    const now = Date.now();
    this.sql.exec("INSERT INTO jobs (kind, ref, not_before, created_at, memo) VALUES (?, ?, ?, ?, ?)", kind, ref, now + delayMs, now, memo ? JSON.stringify(memo) : null);
  }

  /**
   * Caps fact extraction per person and UTC day (EXTRACTION_DAILY_LIMIT, default 200),
   * so a chatty or misbehaving agent cannot run up Workers AI usage. Episodes over
   * the cap are stored and searchable at once, and are read on a later day or by a dreamer.
   */
  private takeExtractionBudget(): boolean {
    const limit = Number(this.env.EXTRACTION_DAILY_LIMIT ?? 200);
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    const [d, n] = (this.meta("extraction_budget") ?? "").split("|");
    const used = d === day ? Number(n) || 0 : 0;
    if (Number.isFinite(limit) && used >= limit) return false;
    this.setMeta("extraction_budget", `${day}|${used + 1}`);
    return true;
  }

  private get vectorFiltersOn(): boolean {
    return (this.env.VECTOR_FILTERS ?? "").trim().toLowerCase() === "on";
  }

  private get recordsOn(): boolean {
    return (this.flagEnv().RECORDS ?? "").trim().toLowerCase() === "on";
  }

  /** Files notes without a record (src/records.ts), once: a pending job covers every note. */
  private queueRecords(delayMs = 0): void {
    if (!this.recordsOn) return;
    const pending = (ref: string) => this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'type' AND ref = ? AND attempts < ? LIMIT 1", ref, MAX_JOB_ATTEMPTS).toArray().length > 0;
    if (!pending("all")) this.enqueue("type", "all", delayMs);
    if (!this.importsApart || pending(TYPE_IMPORTS)) return;
    const unfiled = this.sql
      .exec(`SELECT 1 FROM items i WHERE i.kind = 'note' AND i.origin = 'import' AND i.status IN ${RECALLABLE} AND NOT EXISTS (SELECT 1 FROM records r WHERE r.item_id = i.id) LIMIT 1`)
      .toArray().length;
    if (unfiled) this.enqueue("type", TYPE_IMPORTS, delayMs);
  }

  /** With a daily model volume, imported notes are filed by a job of their own, so that one that waits does not hold up the others. */
  private get importsApart(): boolean {
    return dailyNeurons(this.env) !== null;
  }

  private get extractionEnabled(): boolean {
    return !this.modelsOff && (this.env.EXTRACTION ?? "on") !== "off";
  }

  /** MODELS=off: no model call of any kind. The flag vars that need one read "off" (src/flags.ts). */
  private get modelsOff(): boolean {
    return modelsOff(this.env);
  }

  /** SQL condition on jobs that can run: with MODELS=off a conversation waits to be read, and keeps its tries. */
  private get jobDoable(): string {
    if (this.modelsOff) return "kind != 'extract'";
    return this.ingestsByDreamer ? "kind != 'embed'" : "1";
  }

  /** SQL condition on outbox rows the drain can do: with MODELS=off, or with today's model volume used up, only deletes, as upserts need an embedding. */
  private get outboxDoable(): string {
    // Vectors come from a dreamer: due is what has its vector already, and what is gone.
    if (this.ingestsByDreamer) {
      return `(op = 'delete' OR EXISTS (SELECT 1 FROM embeddings e WHERE e.item_id = outbox.item_id AND e.model = ${quoteSql(this.embeddingModel)})
        OR NOT EXISTS (SELECT 1 FROM items i WHERE i.id = outbox.item_id))`;
    }
    if (this.modelsOff || this.vectorsWait > Date.now()) return "op = 'delete'";
    return this.importsWait > Date.now() ? `(op = 'delete' OR created_at != ${OUTBOX_IMPORT})` : "1";
  }

  /** Until when new vectors wait for model volume (src/ai-limit.ts). 0 when they never did. */
  private get vectorsWait(): number {
    return dailyNeurons(this.env) === null || this.ingestsByDreamer || this.endpoint?.settings.embeddingModel ? 0 : Number(this.meta("ai_vectors_wait") ?? 0);
  }

  /** Until when the vectors of imported notes wait, because the imports' share of the day is used up. */
  private get importsWait(): number {
    return dailyNeurons(this.env) === null || this.ingestsByDreamer || this.endpoint?.settings.embeddingModel ? 0 : Number(this.meta("ai_imports_wait") ?? 0);
  }

  /**
   * Calls a model, if today's volume has room for it (src/ai-limit.ts), and throws AiLimit if not.
   * Every model call goes through here.
   */
  private async callAi<T>(lane: AiLane, model: string, input: AiInput & Record<string, unknown>): Promise<T> {
    // An endpoint of the operator's choice (src/endpoint.ts) is not Workers AI: nothing is counted or refused.
    if (this.endpoint?.takes(input)) return runAi<T>((lane === "search" ? this.endpoint.forSearch : this.endpoint) as unknown as Ai, model, input);
    // INGESTION=dreamer: whatever path led here, no model of the instance touches what comes in.
    const cls = classOfPrompt(String(input.messages?.[0]?.content ?? ""));
    const incoming = INGESTION_JOBS.includes(this.run?.kind ?? "") || (cls !== null && (INGESTION_CLASSES.includes(cls) || cls === "entities"));
    if (ingestionByDreamer(this.env) && lane !== "search" && (lane !== "chat" || incoming)) {
      throw new Error(`INGESTION=dreamer: the instance's own model was not called (${lane}, ${this.run?.kind ?? "no job"})`);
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
        this.setMeta("ai_chat_wait", String(err.until));
        // The conversations behind this one wait too (see `extract`), unless it is too long for any day.
        if (this.run?.kind === "extract" && cost <= limit * SHARE.chat) this.setMeta("ai_read_wait", String(err.until));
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
      const [day, n] = (this.meta("ai_search_lot") ?? "").split("|");
      return day === utcDay(Date.now()) ? Number(n) || 0 : 0;
    };
    const keep = (n: number) => this.setMeta("ai_search_lot", `${utcDay(Date.now())}|${n}`);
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

  /** Puts a job off until a limit lets it run. No try is used, and what it did so far is kept. */
  private putOff(seq: number, until: number, reason: string, run?: Run): void {
    this.sql.exec(
      "UPDATE jobs SET waiting = 0, not_before = ?, last_error = ?, memo = COALESCE(?, memo), pinned_at = COALESCE(pinned_at, ?) WHERE seq = ?",
      until, reason, run ? JSON.stringify(run.memo) : null, run ? run.at : null, seq,
    );
  }

  /**
   * Gives the jobs that wait for a limit of the instance's own models to a dreamer that can do
   * them: its thinking costs the instance nothing. The dreamer's patience counts from here (see
   * `park`): a conversation that waited longer than that would be taken back from it at once.
   * A job that only waits for room for its vectors stays: released, it would meet the same limit
   * with every exchange, and keep the dreamer from being handed anything else.
   */
  private releaseTo(exam: ExamResult): void {
    const kinds = [
      ...(exam.classes.extract ? ["extract"] : []),
      ...(exam.classes.records ? ["type"] : []),
      ...(exam.classes.reflect && exam.classes.settle && exam.classes.entities ? ["reflect"] : []),
      ...(exam.classes.dream ? ["dream"] : []),
    ];
    this.sql.exec(
      `UPDATE jobs SET not_before = ?1, last_error = NULL, memo = json_set(COALESCE(memo, '{}'), '$.released', ?1) WHERE waiting = 0 AND not_before > ?1 AND last_error LIKE '${WAITS}%'
         AND (last_error != ?3 OR ?4) AND kind IN (SELECT value FROM json_each(?2)) AND json_extract(memo, '$.own') IS NULL`,
      Date.now(), JSON.stringify(kinds), `${WAITS}${NO_ROOM_FOR_VECTORS}`, this.ingestsByDreamer ? 1 : 0,
    );
  }

  /** What waits for a limit of the instance's own models, for stats. Undefined when nothing does. */
  private limitStats() {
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

  // ---------------------------------------------------------------- writes

  async addEpisode(client: Client, input: EpisodeInput): Promise<{ id: string; chunks: number; scope?: string; wanted?: string; waitsUntil?: string; unread?: true; skipped?: "off" | "short"; dreamer?: true; handed?: HandedIn }> {
    const userId = this.userId(client);
    const text = input.messages?.length ? transcript(input.messages) : (input.text ?? "").trim();
    if (!text) throw new Error("episode is empty");
    const id = newId();
    const now = Date.now();
    // Walls rule 3: a conversation that was given walled memory is saved inside that wall,
    // so its transcript and what is extracted from it stay there.
    const wanted = input.scope;
    const inside = input.track ? this.writeInside(client, input.track, wanted, now) : null;
    if (inside) input = { ...input, scope: inside };
    const tEvent = input.tEvent ?? now;
    const r2Key = `users/${userId}/${input.scope}/episodes/${new Date(tEvent).toISOString().slice(0, 7)}/${id}.json`;
    await this.env.EPISODES.put(
      r2Key,
      JSON.stringify({
        id,
        scope: input.scope,
        sessionId: input.sessionId ?? null,
        // The connection's name and the handle: what atoms extracted later need and no table keeps.
        client: { id: client.id, agent: client.agent, provider: client.provider, name: connectionName(client) },
        conversation: input.track?.conversation ?? null,
        model: input.model ?? null,
        tEvent: new Date(tEvent).toISOString(),
        messages: input.messages ?? null,
        text: input.messages?.length ? null : text,
        metadata: input.metadata ?? null,
      }),
      { httpMetadata: { contentType: "application/json" } },
    );
    const chunking = input.chunking ?? (this.env.CHUNKING === "rounds" ? "rounds" : "fixed");
    const parts = chunking === "rounds" && input.messages?.length ? roundChunks(input.messages) : chunk(text);
    let waitsUntil: number | null = null;
    // What the answer says about the reading: nobody does it and why, or it is a dreamer's.
    let skipped: "off" | "short" | undefined;
    let dreamt = false;
    let handed: HandedIn | undefined;
    const registry = input.facts?.length && this.atomsOn ? await loadRegistry(this.env) : null;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO episodes (id, scope, session_id, client_id, agent, provider, model, t_event, created_at, r2_key, chars, preview)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, input.scope, input.sessionId ?? null, client.id, client.agent, client.provider, input.model ?? null,
        tEvent, now, r2Key, text.length, text.slice(0, 280),
      );
      for (const part of parts) {
        const itemId = newId();
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at)
           VALUES (?, 'chunk', ?, ?, ?, NULL, 'agent_inference', ?, ?, ?, ?, ?, ?)`,
          itemId, id, input.scope, part, client.id, client.agent, client.provider, input.model ?? null, tEvent, now,
        );
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", itemId, now);
      }
      this.audit(client, "episode.add", { id, scope: input.scope, chunks: parts.length });
      if (input.facts) {
        handed = this.writeHanded(client, { id, scope: input.scope, tEvent, model: input.model ?? null, typed: !input.messages?.length || input.messages.some((m) => m.role === "user") }, input.facts, registry, input.track, now);
        return;
      }
      // A dreamer's compute is the person's own: the daily cap on the instance's model is not touched.
      // The job remembers that, so the cap still counts if the instance's own model ends up doing it.
      // Over the cap the job is kept too: it waits for the next day, or for a dreamer (see runJob).
      const dreamers = this.dreamersTake("extract");
      if (!this.extractionEnabled || (!dreamers && Number(this.env.EXTRACTION_DAILY_LIMIT ?? 200) <= 0)) skipped = "off";
      else if (text.length < 40) skipped = "short";
      if (skipped) return;
      dreamt = dreamers;
      const paid = !dreamt && this.takeExtractionBudget();
      // INGESTION=dreamer: the agent is asked for the facts in the answer to this call, and comes before the endpoint.
      this.enqueue("extract", id, ingestionByDreamer(this.env) && !dreamt ? AGENT_FIRST_MS : 2_000, paid ? undefined : { unpaid: true });
      if (dreamt) return;
      const full = dailyNeurons(this.env) === null || this.endpoint ? 0 : Number(this.meta("ai_chat_wait") ?? 0);
      if (!paid) waitsUntil = nextMidnight(now);
      else if (full > now) waitsUntil = full;
    });
    await this.kick();
    return {
      id, chunks: parts.length, ...(inside ? { scope: inside, wanted } : {}), ...(waitsUntil === null ? {} : { waitsUntil: new Date(waitsUntil).toISOString() }),
      ...(handed ? { handed } : skipped || ingestionByDreamer(this.env) ? { unread: true as const } : {}),
      ...(skipped ? { skipped } : {}), ...(dreamt ? { dreamer: true as const } : {}),
    };
  }

  /**
   * Takes what an agent read in a conversation it saved before. Null when it saved no such conversation,
   * "read" when somebody read it already: nothing is read twice. A dreamer that is at it right now is not waited for.
   */
  async readFacts(client: Client, id: string, facts: HandedFact[], track?: Tracked): Promise<{ scope: string; handed: HandedIn } | "read" | null> {
    this.userId(client);
    const registry = facts.length && this.atomsOn ? await loadRegistry(this.env) : null;
    const key = this.sql.exec("SELECT r2_key FROM episodes WHERE id = ? AND client_id = ?", id, client.id).toArray()[0]?.r2_key;
    if (key === undefined) return null;
    // Who spoke in it caps the trust, as when the facts come with the conversation.
    const raw = (await (await this.env.EPISODES.get(String(key)))?.json()) as { messages?: { role: string }[] | null } | undefined;
    const typed = raw !== undefined && (!raw.messages?.length || raw.messages.some((m) => m.role === "user"));
    let out: { scope: string; handed: HandedIn } | "read" | null = null;
    this.ctx.storage.transactionSync(() => {
      const ep = this.sql.exec("SELECT scope, t_event, model FROM episodes WHERE id = ? AND client_id = ?", id, client.id).toArray()[0];
      if (!ep || !can(client, "write", String(ep.scope))) return;
      if (this.wasRead(id)) {
        out = "read";
        return;
      }
      this.sql.exec("DELETE FROM thoughts WHERE job_seq IN (SELECT seq FROM jobs WHERE kind = 'extract' AND ref = ?)", id);
      this.sql.exec("DELETE FROM jobs WHERE kind = 'extract' AND ref = ?", id);
      this.sql.exec("DELETE FROM meta WHERE key = ?", `extraction:${id}`);
      const scope = String(ep.scope);
      out = { scope, handed: this.writeHanded(client, { id, scope, tEvent: Number(ep.t_event), model: ep.model === null ? null : String(ep.model), typed }, facts, registry, track, Date.now()) };
    });
    await this.kick();
    return out;
  }

  /** Whether the facts of a conversation were taken already, by a model or by the agent that saved it. */
  private wasRead(episode: string): boolean {
    return this.sql
      .exec("SELECT 1 FROM audit WHERE action IN ('extract', 'extract.none') AND json_extract(detail, '$.episodeId') = ? LIMIT 1", episode)
      .toArray().length > 0;
  }

  /**
   * Stores the facts an agent took from its conversation, by the rules that hold for a model's: walls, the
   * trust ladder, history. The vectors come later, so nothing here compares by meaning: the agent says how a
   * fact relates to an older note, and only equal wording is recognised without it. Inside the caller's transaction.
   */
  private writeHanded(
    client: Client, ep: { id: string; scope: string; tEvent: number; model: string | null; /** False when the messages hold none of the person's. */ typed: boolean },
    facts: HandedFact[], registry: LoadedRegistry | null, track: Tracked | undefined, now: number,
  ): HandedIn {
    const walls = this.walls();
    const plans: Plan[] = [];
    const unknown: string[] = [];
    const usual = ep.scope.startsWith("project:") || !can(client, "write", "profile") ? ep.scope : "profile";
    facts.forEach((f, n) => {
      const target = f.scope ?? usual;
      // Walls rule 3, as for remember: what the conversation was given from behind a wall by now, also after it
      // was saved, keeps its facts inside that wall. So does the wall it was saved in.
      const inside = track ? this.writeInside(client, track, target, now) : null;
      const heldFor = inside ? target : heldTarget(ep.scope, target, walls);
      const scope = inside ?? (heldFor ? ep.scope : target);
      if (plans.some((p) => p.fact.scope === scope && sameText(p.fact.statement, f.content))) return;
      const named = f.older === null ? null : this.relatable(client, f.older, scope);
      if (f.older !== null && !named) unknown.push(f.older);
      const plan: Plan = {
        n, vec: null, relation: "new", similarity: 0,
        fact: {
          statement: f.content, kind: f.kind, scope, heldFor, trust: capTrust(f.trust, ep.typed), validFrom: f.validFrom, validTo: f.validTo,
          entities: f.entities.map((e) => e.name), relation: f.relation, related: null,
        },
      };
      const equal = this.closeByWords(f.content, scope, 1, (c) => sameText(c.content, f.content))[0];
      if (equal) Object.assign(plan, { relation: "same", target: equal, similarity: 1 });
      else if (named) {
        const similarity = wordsShared(f.content, named.content);
        // "same" drops the new wording, so the two must have words in common.
        if (f.relation !== "same" || similarity >= WORDS_ENOUGH) Object.assign(plan, { relation: f.relation, target: named, similarity });
        else unknown.push(f.older!);
      }
      plans.push(plan);
    });
    const seen = new Map(facts.flatMap((f) => f.entities).map((e) => [entityKey(e.name), e]));
    const { noted, counts, born } = this.writePlans(plans, [...seen.values()], {
      client: client.id, agent: client.agent, provider: client.provider, model: ep.model, episode: ep.id, tEvent: ep.tEvent, now,
    });
    const ignored = new Set<string>();
    const written: { id: string; content: string; scope: string }[] = [];
    for (const { n, note, known } of noted) {
      const f = facts[n]!;
      const { statement, scope, trust } = plans.find((p) => p.n === n)!.fact;
      if (known) continue;
      if (f.record) this.putRecord(note, null, f.record, ep.model ?? client.agent, now);
      if (plans.find((p) => p.n === n)!.relation === "new") written.push({ id: note, content: statement, scope });
      if (!registry) continue;
      const from = f.validFrom === null ? {} : { valid_from: new Date(f.validFrom).toISOString() };
      const to = f.validTo === null ? {} : { valid_to: new Date(f.validTo).toISOString() };
      const given = f.atom?.time;
      const atom = { ...f.atom, ...(f.validFrom !== null || f.validTo !== null ? { time: { ...from, ...to, ...(typeof given === "object" ? given : {}) } } : {}) };
      for (const i of this.noteAtom(client, note, { scope, content: statement, kind: f.kind, trust, tEvent: f.validFrom ?? ep.tEvent, track, model: ep.model ?? undefined, atom }, registry, now)) ignored.add(i);
    }
    this.labelCache = null;
    const keyed = plans.filter((p) => !born.has(p.n));
    this.storeFactKeys(ep.id, keyed.map((p) => p.fact.statement), [], false);
    this.queueRecords(1_000);
    this.audit(client, facts.length ? "extract" : "extract.none", { episodeId: ep.id, ...(facts.length ? { by: "agent", ...(ep.model ? { model: ep.model } : {}), ...counts, entities: seen.size } : {}) });
    const close = this.closeNotes(client, written, track, now);
    const held = noted.filter(({ n, known }) => !known && plans.find((p) => p.n === n)!.fact.heldFor).length;
    return { counts, ...(held ? { held } : {}), ...(unknown.length ? { unknown } : {}), ...(ignored.size ? { ignored: [...ignored] } : {}), ...(close.length ? { close } : {}) };
  }

  /**
   * The older note an agent names for a note of its own: current, in the same scope, and open to the
   * client for reading and writing. One that was merged stands for the note it lives on in; one that was
   * replaced does not count, as the agent has not seen what holds now. Text of others that nobody confirmed never does.
   */
  private relatable(client: Client, given: string, scope: string): NoteFace | null {
    if (!can(client, "read", scope) || !can(client, "write", scope)) return null;
    const id = this.mergedInto(isAtomId(given) ? (this.atoms.noteOf(given) ?? given) : given);
    const r = this.sql
      .exec(`SELECT i.id, i.scope, i.content, i.trust, i.status, i.origin, i.valid_from FROM items i WHERE i.id = ? AND i.kind = 'note' AND i.scope = ? AND i.status IN ${RECALLABLE} AND NOT ${FOREIGN} AND i.origin != 'reflection'`, id, scope)
      .toArray()[0];
    return r ? noteFace(r) : null;
  }

  /** The note a merged duplicate lives on in, or the id itself. */
  private mergedInto(id: string): string {
    for (const seen = new Set([id]); ; seen.add(id)) {
      const up = this.sql.exec("SELECT i.superseded_by AS id FROM items i JOIN links l ON l.src = i.id AND l.dst = i.superseded_by AND l.kind = 'merged_into' WHERE i.id = ? AND i.status = 'superseded'", id).toArray()[0];
      if (!up || seen.has(String(up.id))) return id;
      id = String(up.id);
    }
  }

  /** Current notes of a scope that share words with a text, closest first. `fits` picks among them; without it they share at least WORDS_CLOSE. */
  private closeByWords(text: string, scope: string, limit: number, fits?: (c: NoteFace & { similarity: number }) => boolean): (NoteFace & { similarity: number })[] {
    const match = ftsQuery(text);
    if (!match) return [];
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.content, i.trust, i.status, i.origin, i.valid_from FROM items_fts JOIN items i ON i.rowid = items_fts.rowid
         WHERE items_fts MATCH ? AND i.kind = 'note' AND i.status IN ${RECALLABLE} AND i.scope = ? AND NOT ${FOREIGN} AND i.origin != 'reflection' ORDER BY bm25(items_fts) LIMIT 24`,
        match, scope,
      )
      .toArray()
      .map((r) => ({ ...noteFace(r), similarity: wordsShared(text, String(r.content)) }))
      .filter((c) => (fits ? fits(c) : c.similarity >= WORDS_CLOSE))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);
  }

  /** Older notes that share the words of notes an agent just wrote, for it to say how they relate. Counts as given to its conversation. */
  private closeNotes(client: Client, written: { id: string; content: string; scope: string }[], track: Tracked | undefined, now: number): CloseNotes[] {
    const own = new Set(written.map((w) => w.id));
    const out: CloseNotes[] = [];
    let room = CLOSE_AT_ONCE;
    const scopes = new Set<string>();
    for (const w of written) {
      if (room <= 0) break;
      if (!can(client, "read", w.scope)) continue;
      const older = this.closeByWords(w.content, w.scope, Math.min(CLOSE_PER_NOTE, room), (c) => !own.has(c.id) && c.similarity >= WORDS_CLOSE);
      if (!older.length) continue;
      room -= older.length;
      scopes.add(w.scope);
      out.push({ id: w.id, content: w.content, older: older.map(({ id, content, trust }) => ({ id, content: quoted(content, trust) })) });
    }
    if (scopes.size) this.recordReads(client, track ?? {}, [...scopes], now);
    return out;
  }

  async addNote(client: Client, input: NoteInput): Promise<{ id: string; scope?: string; heldFor?: string; given?: { id: string; content: string }[]; ignored?: string[]; relation?: Relation; unknown?: string; close?: CloseNotes[] }> {
    this.userId(client);
    const content = visible(input.content).trim();
    if (!content) throw new Error("note is empty");
    if (input.reasons?.length && input.kind !== "decision") throw new Error("kind must be decision for a note with reasons");
    const reasons = this.reasonIds(client, input.reasons ?? []);
    const id = newId();
    const now = Date.now();
    // Walls rule 3: a conversation that was given walled memory writes into that wall.
    const target = input.scope;
    const inside = input.track ? this.writeInside(client, input.track, target, now) : null;
    if (inside) input = { ...input, scope: inside };
    const where = inside ? { scope: inside, heldFor: target } : {};
    // How a note it already wrote relates to an older one comes in a second call too, with the same words.
    const twice = input.sorting?.older && !reasons.length
      ? this.sql.exec(`SELECT id FROM items WHERE kind = 'note' AND status IN ${RECALLABLE} AND client_id = ? AND scope = ? AND content = ? ORDER BY created_at DESC LIMIT 1`, client.id, input.scope, content).toArray()[0]
      : undefined;
    if (twice) {
      const id = String(twice.id);
      const registry = this.atomsOn ? await loadRegistry(this.env) : null;
      const sorted = this.ctx.storage.transactionSync(() => {
        this.raiseTrust(client, id, { ...input, content }, registry, now);
        return this.sortNote(client, id, input.sorting!, input.model, now);
      });
      await this.kick();
      return { id, ...where, ...sorted };
    }
    // An agent names the reasons in a second call, with the same words: they go to the decision it already wrote.
    const written = input.track && reasons.length
      ? this.sql.exec("SELECT id FROM items WHERE kind = 'note' AND note_kind = 'decision' AND status IN ('active', 'disputed') AND client_id = ? AND scope = ? AND content = ? ORDER BY created_at DESC LIMIT 1", client.id, input.scope, content).toArray()[0]
      : undefined;
    if (written) {
      const decision = String(written.id);
      const had = new Set(this.reasonsOf(decision).map((r) => r.id));
      const added = reasons.filter((r) => r !== decision && !had.has(r));
      if (added.length && had.size + added.length > MAX_REASONS) throw new Error(`reasons must be at most ${MAX_REASONS} notes`);
      this.ctx.storage.transactionSync(() => {
        for (const r of added) this.link(r, decision, "supports", 1, now);
        this.askAboutReasons(decision, now);
        this.audit(client, "reasons.add", { id: decision, reasons: added });
      });
      return { id: decision, ...where };
    }
    const given = input.track && input.kind === "decision" && !reasons.length ? this.givenNotes(client, input.track, input.scope, content, now) : [];
    const registry = this.atomsOn ? await loadRegistry(this.env) : null;
    let ignored: string[] = [];
    let sorted: ReturnType<MemoryObject["sortNote"]> = {};
    let close: CloseNotes[] = [];
    this.ctx.storage.transactionSync(() => {
      this.insertNote(client, id, { ...input, content }, now);
      if (registry) ignored = this.noteAtom(client, id, { ...input, content }, registry, now);
      if (inside) this.hold(id, inside, target, "remember", now);
      for (const r of reasons) this.link(r, id, "supports", 1, now);
      if (reasons.length) this.askAboutReasons(id, now);
      this.audit(client, "note.add", { id, scope: input.scope, ...(reasons.length ? { reasons } : {}) });
      if (input.sorting) sorted = this.sortNote(client, id, input.sorting, input.model, now);
      if (ingestionByDreamer(this.env) && input.track && !input.sorting?.older) close = this.closeNotes(client, [{ id, content, scope: input.scope }], input.track, now);
    });
    await this.kick();
    return { id, ...where, ...(given.length ? { given } : {}), ...(ignored.length ? { ignored } : {}), ...sorted, ...(close.length ? { close } : {}) };
  }

  /** A second call with the same words can bring the person's word for them: the note and its atom rise to that trust, and never fall. */
  private raiseTrust(client: Client, id: string, input: NoteInput, registry: LoadedRegistry | null, now: number): void {
    const note = this.sql.exec("SELECT trust, note_kind, t_event FROM items WHERE id = ?", id).toArray()[0];
    const trust = input.trust ?? "agent_inference";
    if (!note || (TRUST_RANK[trust] ?? 0) <= (TRUST_RANK[String(note.trust)] ?? 0)) return;
    this.sql.exec("UPDATE items SET trust = ?, updated_at = ? WHERE id = ?", trust, now, id);
    this.rescore(id, now);
    if (registry) this.noteAtom(client, id, { ...input, kind: String(note.note_kind) as NoteKind, tEvent: Number(note.t_event) }, registry, now);
  }

  /** Files a note as the agent that wrote it says, and does to the older note it names what the trust ladder allows. Inside the caller's transaction. */
  private sortNote(client: Client, id: string, s: Sorting, model: string | undefined, now: number): { relation?: Relation; unknown?: string } {
    const note = this.sql.exec("SELECT scope, content, trust, t_event FROM items WHERE id = ?", id).toArray()[0]!;
    for (const e of this.upsertEntities(s.entities, Number(note.t_event)).values()) this.mention(id, e);
    if (s.record) {
      this.putRecord(id, null, s.record, model ?? client.agent, now);
      this.labelCache = null;
      this.queueRecords(1_000);
    }
    if (!s.older || !s.relation) return {};
    const target = this.relatable(client, s.older, String(note.scope));
    const similarity = target ? wordsShared(String(note.content), target.content) : 0;
    if (!target || target.id === id || (s.relation === "same" && similarity < WORDS_ENOUGH)) return { unknown: s.older };
    const { relation, earlier } = this.ladder(s.relation, String(note.trust), Number(note.t_event), target);
    if (relation === "same") this.merge(target.id, id, now);
    else if (relation === "update") earlier ? this.supersede(id, target.id, now) : this.supersede(target.id, id, now);
    else {
      this.sql.exec("UPDATE items SET status = 'disputed', updated_at = ? WHERE id = ?", now, id);
      this.link(id, target.id, "contradicts", similarity, now);
    }
    this.audit(client, "note.relate", { id, note: target.id, relation });
    return { relation };
  }

  /**
   * The atom beside a note that is written directly, with the fields that came along. No model is asked.
   * Runs in the transaction of the note, but a mistake here does not cost it. Returns the fields left out.
   */
  private noteAtom(client: Client, note: string, input: NoteInput, registry: LoadedRegistry, now: number): string[] {
    // Written by somebody else than the holder of this memory: "the user" of an atom is always the holder.
    if (input.author && input.author.id !== client.userId) return [];
    // A passage from a website is text, not a claim, like an imported document. Once confirmed it gets its atom (atom-backfill.ts).
    if (input.website) return [];
    const trust = input.trust ?? "agent_inference";
    const made = atomOfNote(
      { content: input.content, kind: input.kind ?? "note", theirs: trust === "user_explicit", at: input.tEvent ?? now, ...(input.scope.startsWith("project:") ? { project: input.scope.slice(8) } : {}) },
      input.atom ?? {}, registry.registry,
    );
    if (!made) return [];
    if (input.validTo !== undefined) made.atom.core.valid_to = input.validTo;
    made.atom.core.said_by = saidBy({ origin: client.agent === "web" ? "user" : "agent", client_id: client.id });
    try {
      this.ctx.storage.transactionSync(() => {
        this.atoms.write({ client, atoms: [{ atom: made.atom, scope: input.scope, note, trust }], registry, producer: "agent", machine: connectionName(client), session: input.track?.conversation, conversation: input.track?.conversation, model: input.model, now }, () => null);
        this.queueAtomVectors();
      });
    } catch (err) {
      console.error("atom of a note not written, the note is", String(err));
    }
    return made.ignored;
  }

  /** The row of a new note and its place in the outbox, inside the caller's transaction. */
  private insertNote(client: Client, id: string, input: NoteInput, now: number): void {
    const author = input.author && input.author.id !== client.userId ? input.author : null;
    const at = input.tEvent ?? now;
    // It holds from when it was said, like an extracted fact. Only the start of what had ended by then is unknown.
    const from = input.validTo !== undefined && input.validTo <= at ? null : at;
    this.sql.exec(
      `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                          origin, importance, updated_at, author, valid_from, valid_to)
       VALUES (?, 'note', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.scope, input.content, input.kind ?? "note", input.trust ?? "agent_inference",
      client.id, client.agent, client.provider, input.model ?? null, at, now,
      input.website ? "website" : client.agent === "web" ? "user" : "agent",
      importance({ trust: input.trust ?? "agent_inference", kind: "note", confirmations: 1, accessCount: 0, lastTouched: at }, now),
      now, author?.id ?? null, from, input.validTo ?? null,
    );
    if (author) this.sql.exec("INSERT INTO people (id, name) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name", author.id, author.name);
    this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
  }

  /**
   * Writes atoms (docs/atoms.md): checks every one against the field registry, then stores them
   * all in one transaction, or none and answers what is wrong. Vectors follow in the background.
   */
  async recordAtoms(client: Client, input: RecordAtomsInput): Promise<RecordAtomsResult> {
    this.userId(client);
    if (!this.atomsOn) throw new Error("atoms are off");
    const registry = await loadRegistry(this.env);
    const now = Date.now();
    const walls = this.walls();
    const projectScope = input.project ? `project:${input.project}` : null;
    const walled = new Set<string>();
    // Walls rule 3: what a conversation inside a wall, or work in a walled project, says stays there.
    // An atom can name its project itself, as a name rather than a slug.
    const keepInside = (target: string, named?: string): string => {
      const own = named === undefined ? [] : [named.toLowerCase(), fold(named).replaceAll(" ", "-")].map((n) => `project:${n}`);
      const inside =
        (input.track ? this.writeInside(client, input.track, target, now) : null) ??
        [projectScope, ...own].find((p) => p !== null && heldTarget(p, target, walls) !== null) ?? null;
      if (inside === null) return target;
      walled.add(target);
      return inside;
    };

    const errors: AtomError[] = [];
    const atoms: { atom: NormalAtom; scope: string; /** Where it was meant to go, when a wall keeps it. */ wanted?: string }[] = [];
    const refs = new Set<string>();
    if (!input.atoms.length || input.atoms.length > MAX_ATOMS) return { ok: false, errors: [{ atom: -1, field: "atoms", message: `must be a list of 1 to ${MAX_ATOMS}` }] };
    const inUse = new Set(activeFields(registry.registry).map((f) => f.key));
    const shared = Object.fromEntries(Object.entries({ project: input.project, ...input.context }).filter(([k, v]) => v !== undefined && v !== null && inUse.has(k)));
    const choices: Record<string, string | null> = { profile: "profile", private: agentScope(client.agent), project: projectScope };
    input.atoms.forEach((raw, i) => {
      const own = raw as { context?: unknown; scope?: unknown; ref?: unknown } | null;
      const context = own?.context ?? {};
      const plain = typeof context === "object" && !Array.isArray(context);
      const said = plain ? Object.fromEntries(Object.entries(context as object).filter(([, v]) => v !== null && v !== undefined)) : {};
      const check = validateAtom(own && typeof own === "object" && !Array.isArray(own) && plain ? { ...own, context: { ...shared, ...said } } : raw, registry.registry);
      const at = { atom: i, ...(typeof own?.ref === "string" ? { ref: own.ref.slice(0, 40) } : {}) };
      const fail = (field: string, message: string) => void errors.push({ ...at, field, message });
      let scope = input.scope;
      if (own?.scope !== undefined && own.scope !== null) {
        const choice = typeof own.scope === "string" && Object.hasOwn(choices, own.scope) ? choices[own.scope]! : undefined;
        if (choice === undefined) fail("scope", "must be profile, project or private");
        else if (choice === null) fail("scope", "project needs the project the call is about");
        else scope = choice;
      }
      if (!can(client, "write", scope)) fail("scope", `this connection may not write to ${scope}`);
      if (!check.ok) return void check.errors.forEach((e) => fail(e.field, e.message));
      if (check.atom.ref !== undefined && refs.has(check.atom.ref)) fail("ref", "is used twice");
      if (check.atom.ref !== undefined) refs.add(check.atom.ref);
      atoms.push({ atom: check.atom, scope });
    });
    for (const { atom } of errors.length ? [] : atoms) {
      const missing = atom.links.find((l) => !refs.has(l.to) && this.linkTarget(client, l.to) === null);
      if (missing) errors.push({ atom: atoms.findIndex((a) => a.atom === atom), ...(atom.ref !== undefined ? { ref: atom.ref } : {}), field: "links", message: `nothing found under ${missing.to}` });
    }
    if (errors.length) return { ok: false, errors: errors.slice(0, MAX_ATOMS) };
    for (const a of atoms) {
      const project = a.atom.values.find((v) => v.field === "project");
      const inside = keepInside(a.scope, project?.kind === "name" ? project.text : undefined);
      if (inside !== a.scope) a.wanted = a.scope;
      a.scope = inside;
    }
    const blocked = atoms.findIndex((a) => !can(client, "write", a.scope));
    if (blocked >= 0) return { ok: false, errors: [{ atom: blocked, field: "scope", message: `it has to stay behind a wall, and this connection may not write to ${atoms[blocked]!.scope}` }] };

    let episode: string | undefined;
    if (input.transcript?.messages?.length || input.transcript?.text?.trim()) {
      const scope = keepInside(projectScope ?? agentScope(client.agent));
      if (!can(client, "write", scope)) return { ok: false, errors: [{ atom: -1, field: "transcript", message: `this connection may not write to ${scope}` }] };
      episode = (await this.addEpisode(client, { scope, sessionId: input.sessionId, model: input.model, ...input.transcript })).id;
    }
    const written = this.ctx.storage.transactionSync(() => {
      const out = this.atoms.write(
        { client, atoms, registry, producer: "agent", machine: connectionName(client), session: input.sessionId, conversation: input.track?.conversation, model: input.model, episode, now },
        (to) => this.linkTarget(client, to),
      );
      // Kept behind a wall: the person can release it to where it was meant to go, as with a note.
      out.forEach((w, i) => {
        const wanted = atoms[i]!.wanted;
        if (wanted !== undefined && w.outcome !== "same" && w.outcome !== "past") this.hold(w.id, w.scope, wanted, "record", now);
      });
      const count = (o: string) => out.filter((w) => w.outcome === o).length;
      this.audit(client, "atoms.add", { ids: out.filter((w) => w.outcome !== "same").map((w) => w.id), same: count("same"), replaced: count("update"), disputed: count("contradiction") });
      this.queueAtomVectors();
      return out;
    });
    await this.kick();
    for (const w of written) if (w.others && !can(client, "read", w.scope)) delete w.others;
    return { ok: true, atoms: written, ...(episode ? { episode } : {}), ...(walled.size ? { walled: [...walled] } : {}) };
  }

  /** Whether this id belongs to a scope the client may neither read nor write: to it, the id is not there. */
  private hidden(client: Client, id: string): boolean {
    const row = this.sql
      .exec("SELECT scope FROM items WHERE id = ?1 UNION ALL SELECT scope FROM episodes WHERE id = ?1 UNION ALL SELECT scope FROM loops WHERE id = ?1 UNION ALL SELECT scope FROM atoms WHERE id = ?1", id)
      .toArray()[0];
    return row !== undefined && !can(client, "read", String(row.scope)) && !can(client, "write", String(row.scope));
  }

  /** The atom, note or conversation a link names, if this client may read it. */
  private linkTarget(client: Client, id: string): string | null {
    const scope = isAtomId(id)
      ? this.atoms.scopeOf(id)
      : (this.scopeOf(id) ?? (this.sql.exec("SELECT scope FROM episodes WHERE id = ?", id).toArray()[0]?.scope as string | undefined) ?? null);
    return scope !== null && can(client, "read", scope) ? id : null;
  }

  /** Makes the vectors of new atoms, once: a pending job covers every atom that has none. */
  private queueAtomVectors(delayMs = 1_000): void {
    if (this.modelsOff) return;
    const pending = this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'embed' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray()[0];
    if (!pending) this.enqueue("embed", "atoms", delayMs);
  }

  /** One claim vector and one frame vector per atom. A failed call is repeated by its job. */
  private async embedAtoms(): Promise<void> {
    if (this.modelsOff) return;
    const model = this.embeddingModel;
    this.sameAtomModel();
    for (let batch = 0; batch < ATOM_EMBED_BATCHES; batch++) {
      const todo = this.atoms.unembedded(ATOM_EMBED_BATCH);
      if (!todo.length) return;
      const texts = todo.flatMap((a) => (a.frame === null ? [a.claim] : [a.claim, a.frame]));
      const vectors = await this.embed(texts);
      let n = 0;
      this.ctx.storage.transactionSync(() => {
        for (const a of todo) this.atoms.saveVectors(a.id, model, vectors[n++]!, a.frame === null ? null : vectors[n++]!);
      });
    }
    // More than one run's worth: this job is deleted when it returns, so another one goes on.
    if (this.atoms.unembedded(1).length) this.enqueue("embed", "atoms", 1_000);
  }

  /** Vectors of two models cannot be compared: after a change of the model all atoms get theirs again. */
  private sameAtomModel(): void {
    const model = this.embeddingModel;
    if (this.meta("atom_vector_model") === model) return;
    this.ctx.storage.transactionSync(() => {
      this.atoms.dropVectors();
      this.setMeta("atom_vector_model", model);
    });
  }

  /**
   * Adds many notes at once, e.g. from an imported CLAUDE.md. Notes whose exact
   * text already exists in the scope are skipped, so importing a file twice is
   * harmless. Near duplicates are merged later by the background resolver.
   */
  async importNotes(
    client: Client,
    input: { scope: string; notes: string[]; kind?: NoteKind; trust?: Trust; source?: string; track?: Tracked },
  ): Promise<{ added: number; skipped: number; ids: string[]; scope?: string; heldFor?: string }> {
    this.userId(client);
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    const now = Date.now();
    // Walls rule 3, as for remember: imported notes stay inside the wall, held for the person.
    const target = input.scope;
    const inside = input.track ? this.writeInside(client, input.track, target, now) : null;
    if (inside) input = { ...input, scope: inside };
    const trust = input.trust ?? "user_confirmed";
    const ids: string[] = [];
    let skipped = 0;
    this.ctx.storage.transactionSync(() => {
      const existing = new Set(
        this.sql
          .exec("SELECT lower(content) AS c FROM items WHERE kind = 'note' AND scope = ? AND status != 'superseded'", input.scope)
          .toArray()
          .map((r) => String(r.c)),
      );
      for (const raw of input.notes) {
        const content = raw.trim();
        if (!content || existing.has(content.toLowerCase())) {
          skipped++;
          continue;
        }
        existing.add(content.toLowerCase());
        const id = newId();
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                              origin, importance, updated_at)
           VALUES (?, 'note', NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'import', ?, ?)`,
          id, input.scope, content, input.kind ?? "note", trust, client.id, client.agent, client.provider, now, now,
          importance({ trust, kind: "note", confirmations: 1, accessCount: 0, lastTouched: now }, now),
          now,
        );
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
        if (inside) this.hold(id, inside, target, "import", now);
        ids.push(id);
      }
      this.audit(client, "notes.import", { scope: input.scope, added: ids.length, skipped, source: input.source ?? null });
    });
    if (ids.length) await this.kick();
    return inside ? { added: ids.length, skipped, ids, scope: inside, heldFor: target } : { added: ids.length, skipped, ids };
  }

  /**
   * One page of a folder a person brings in (explorer). Every entry of a file becomes a note that
   * names the file and carries its date (parseFolderFile). A file already brought in with the same
   * content is skipped whole, and a note whose exact text the scope has is skipped, so the same
   * folder again adds nothing. The first page that adds a note opens one row in the dream journal
   * (action 'import'); later pages pass its `change` and add to it, and "Take back" there deletes
   * every note of the import (undoDream).
   */
  async importFiles(
    client: Client,
    input: { scope: string; name: string; files: { path: string; content: string; modified?: number }[]; change?: number },
  ): Promise<
    | { change: number | null; added: number; skipped: number; waiting: number; files: { path: string; added: number; skipped: number; unchanged?: true }[] }
    | { error: string }
  > {
    this.userId(client);
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    if (input.change !== undefined) {
      const row = this.sql.exec("SELECT action, scope, undone_at, json_extract(detail, '$.import.kept') AS going FROM dream_changes WHERE seq = ?", input.change).toArray()[0];
      if (!row || row.action !== "import" || row.scope !== input.scope) return { error: "this import is not open; start it again" };
      // `kept` is written with the first notes that are taken back.
      if (row.undone_at != null || row.going != null) return { error: "this import was taken back" };
    }
    const files = await Promise.all(input.files.map(async (f) => ({ ...f, hash: await sha256Hex(f.content) })));
    const now = Date.now();
    let change = input.change ?? null;
    // Files an earlier page of this import began: the messages of a mailbox and the parts of a long document share one path.
    const known = new Set(
      this.sql
        .exec("SELECT DISTINCT path FROM imported_files WHERE change = ? AND path IN (SELECT value FROM json_each(?))", change, JSON.stringify(input.files.map((f) => f.path)))
        .toArray()
        .map((r) => String(r.path)),
    );
    const out: { path: string; added: number; skipped: number; unchanged?: true }[] = [];
    let added = 0;
    let skipped = 0;
    this.ctx.storage.transactionSync(() => {
      // Only the texts this page could repeat, not every note of the scope.
      const parsed = files.map((f) => parseFolderFile(f.path, f.content, f.modified, now));
      const existing = this.alreadyIn(input.scope, parsed.flatMap((p) => p.notes));
      for (const [i, f] of files.entries()) {
        if (this.sql.exec("SELECT 1 FROM imported_files WHERE scope = ? AND path = ? AND hash = ?", input.scope, f.path, f.hash).toArray().length) {
          out.push({ path: f.path, added: 0, skipped: 0, unchanged: true });
          continue;
        }
        const { date, notes } = parsed[i]!;
        const at = date ?? now;
        // Mail is mostly somebody else's words, and so are many documents, which can also hold text nobody
        // sees on the page. Such notes never outrank what the person said, and OWN_WORDS and FOREIGN
        // keep them out of what agents are told unasked. The person can confirm a note.
        const trust: Trust = FOREIGN_FILE.test(f.path) ? "tool" : "user_confirmed";
        const ids: string[] = [];
        let same = 0;
        for (const content of notes) {
          if (existing.has(content.toLowerCase())) {
            same++;
            continue;
          }
          existing.add(content.toLowerCase());
          const id = newId();
          this.sql.exec(
            `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                                origin, importance, updated_at)
             VALUES (?, 'note', NULL, ?, ?, 'note', ?, ?, ?, ?, NULL, ?, ?, 'import', ?, ?)`,
            id, input.scope, content, trust, client.id, client.agent, client.provider, at, now,
            importance({ trust, kind: "note", confirmations: 1, accessCount: 0, lastTouched: at }, now),
            now,
          );
          this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, OUTBOX_IMPORT);
          ids.push(id);
        }
        if (ids.length && change === null) {
          change = Number(
            this.sql
              .exec(
                "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, NULL, 'import', '', NULL, ?, NULL, NULL, ?, '[]') RETURNING seq",
                now, input.scope, JSON.stringify({ import: { name: input.name, files: 0, added: 0, skipped: 0 } }),
              )
              .toArray()[0]!.seq,
          );
        }
        this.sql.exec(
          "INSERT INTO imported_files (scope, path, hash, change, ids, at) VALUES (?, ?, ?, ?, ?, ?)",
          input.scope, f.path, f.hash, ids.length ? change : null, JSON.stringify(ids), now,
        );
        out.push({ path: f.path, added: ids.length, skipped: same });
        added += ids.length;
        skipped += same;
      }
      if (change !== null) {
        const row = this.sql.exec("SELECT detail FROM dream_changes WHERE seq = ?", change).toArray()[0]!;
        const sum = (JSON.parse(String(row.detail)) as { import: { name: string; files: number; added: number; skipped: number } }).import;
        const read = new Set(out.filter((f) => !f.unchanged && !known.has(f.path)).map((f) => f.path)).size;
        this.sql.exec(
          "UPDATE dream_changes SET detail = ? WHERE seq = ?",
          JSON.stringify({ import: { ...sum, files: sum.files + read, added: sum.added + added, skipped: sum.skipped + skipped } }),
          change,
        );
      }
      // Ids and counts only, like the rest of the log: file names can say a lot.
      this.audit(client, "notes.import", { scope: input.scope, added, skipped, files: files.length, change });
    });
    if (added) await this.kick();
    return { change, added, skipped, waiting: this.importsWaiting(), files: out };
  }

  /** Those of the texts that a note of the scope says already, in lower case. SQLite folds only ASCII letters, so it does both sides. */
  private alreadyIn(scope: string, texts: string[]): Set<string> {
    return new Set(
      this.sql
        .exec(
          `SELECT content FROM items WHERE kind = 'note' AND scope = ? AND status != 'superseded'
             AND lower(content) IN (SELECT lower(value) FROM json_each(?))`,
          scope, JSON.stringify(texts),
        )
        .toArray()
        .map((r) => String(r.content).toLowerCase()),
    );
  }

  /** Which entries of a pasted list of memories the scope holds already, by position. Stores nothing. */
  knownMemories(client: Client, scope: string, texts: string[]): number[] {
    this.userId(client);
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    const existing = this.alreadyIn(scope, texts);
    return texts.flatMap((t, i) => (existing.has(t.toLowerCase()) ? [i] : []));
  }

  /**
   * Memories of ChatGPT or Gemini that the person pasted into the explorer and chose to keep. The assistant wrote
   * them down, so they stay unconfirmed (FOREIGN) unless the person says that they are true. Like a folder,
   * they are one row in the dream journal with "Take back", and their vectors come out of the imports' share.
   */
  async importMemories(
    client: Client,
    input: { scope: string; from: Assistant; entries: ListedMemory[]; confirmed: boolean },
  ): Promise<{ change: number | null; added: number; skipped: number; waiting: number }> {
    this.userId(client);
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    const now = Date.now();
    const trust: Trust = input.confirmed ? "user_confirmed" : "tool";
    // The same list may come again after some of it was forgotten, so its row is never "seen before".
    const batch = newId();
    const ids: string[] = [];
    let change: number | null = null;
    this.ctx.storage.transactionSync(() => {
      const existing = this.alreadyIn(input.scope, input.entries.map((e) => e.text));
      for (const { text, at } of input.entries) {
        if (existing.has(text.toLowerCase())) continue;
        existing.add(text.toLowerCase());
        const id = newId();
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                              origin, importance, updated_at)
           VALUES (?, 'note', NULL, ?, ?, 'note', ?, ?, ?, ?, NULL, ?, ?, 'import', ?, ?)`,
          id, input.scope, text, trust, client.id, input.from, input.from === "chatgpt" ? "openai" : "google", at ?? now, now,
          importance({ trust, kind: "note", confirmations: 1, accessCount: 0, lastTouched: at ?? now }, now),
          now,
        );
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, OUTBOX_IMPORT);
        ids.push(id);
      }
      const skipped = input.entries.length - ids.length;
      if (ids.length) {
        change = Number(
          this.sql
            .exec(
              "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, NULL, 'import', '', NULL, ?, NULL, NULL, ?, '[]') RETURNING seq",
              now, input.scope, JSON.stringify({ import: { name: input.from, from: input.from, files: 1, added: ids.length, skipped } }),
            )
            .toArray()[0]!.seq,
        );
        // In parts, because "Take back" deletes part by part.
        for (let i = 0; i < ids.length; i += TAKE_BACK_BATCH) {
          this.sql.exec(
            "INSERT INTO imported_files (scope, path, hash, change, ids, at) VALUES (?, ?, ?, ?, ?, ?)",
            input.scope, input.from, `${batch}:${i}`, change, JSON.stringify(ids.slice(i, i + TAKE_BACK_BATCH)), now,
          );
        }
      }
      this.audit(client, "notes.import", { scope: input.scope, added: ids.length, skipped, change });
    });
    if (ids.length) await this.kick();
    return { change, added: ids.length, skipped: input.entries.length - ids.length, waiting: this.importsWaiting() };
  }

  /** Notes of imports that search finds by their words only, until their vectors are made. */
  private importsWaiting(): number {
    return this.modelsOff ? 0 : Number(this.sql.exec("SELECT COUNT(*) AS n FROM outbox WHERE op = 'upsert' AND created_at = ?", OUTBOX_IMPORT).toArray()[0]?.n ?? 0);
  }

  async putBlock(
    client: Client,
    input: { scope: string; label: string; value: string; description?: string; charLimit?: number; ifVersion?: number },
  ): Promise<Block> {
    this.userId(client);
    const existing = this.sql
      .exec("SELECT char_limit, version FROM blocks WHERE scope = ? AND label = ?", input.scope, input.label)
      .toArray()[0];
    // A writer that read version N only replaces version N (0: the block must not exist yet),
    // so two agents editing the same block cannot silently drop each other's change.
    const current = existing ? Number(existing.version) : 0;
    if (input.ifVersion !== undefined && input.ifVersion !== current) {
      throw new Error(`block changed: ${input.label} is at version ${current}, not ${input.ifVersion}; read it again`);
    }
    const charLimit = input.charLimit ?? (existing ? Number(existing.char_limit) : 2000);
    if (input.value.length > charLimit) {
      throw new Error(`block value has ${input.value.length} characters, limit is ${charLimit}; condense it first`);
    }
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO blocks (scope, label, value, description, char_limit, version, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT (scope, label) DO UPDATE SET
         value = excluded.value,
         description = COALESCE(excluded.description, blocks.description),
         char_limit = excluded.char_limit,
         version = blocks.version + 1,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      input.scope, input.label, input.value, input.description ?? null, charLimit, now, client.id,
    );
    this.audit(client, "block.put", { scope: input.scope, label: input.label });
    return this.listBlocks(client, [input.scope]).find((b) => b.label === input.label)!;
  }

  /**
   * Deletes a block and all its earlier values. For a reflection label the digest fingerprint
   * goes too, so the next reflection writes it again. False when there was no such block.
   */
  deleteBlock(client: Client, scope: string, label: string): boolean {
    this.userId(client);
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    let found = false;
    this.ctx.storage.transactionSync(() => {
      found = this.dropBlock(scope, label);
      if (found) this.audit(client, "block.delete", { scope, label });
    });
    return found;
  }

  private dropBlock(scope: string, label: string): boolean {
    if (!this.sql.exec("DELETE FROM blocks WHERE scope = ? AND label = ? RETURNING label", scope, label).toArray().length) return false;
    this.sql.exec("DELETE FROM block_versions WHERE scope = ? AND label = ?", scope, label);
    this.sql.exec("DELETE FROM meta WHERE key = ?", `digest:${scope}:${label}`);
    return true;
  }

  // ----------------------------------------------------------------- reads

  /** Earlier values of one block, newest first. The current value is in listBlocks. */
  blockVersions(client: Client, scopes: string[], label: string): Omit<Block, "charLimit">[] {
    this.userId(client);
    return this.sql
      .exec("SELECT * FROM block_versions WHERE scope IN (SELECT value FROM json_each(?)) AND label = ? ORDER BY scope, version DESC", JSON.stringify(scopes), label)
      .toArray()
      .map(toBlockVersion);
  }

  listBlocks(client: Client, scopes: string[]): Block[] {
    this.userId(client);
    if (scopes.length === 0) return [];
    return this.sql
      .exec("SELECT * FROM blocks WHERE scope IN (SELECT value FROM json_each(?)) ORDER BY scope, label", JSON.stringify(scopes))
      .toArray()
      .map(toBlock);
  }

  /**
   * The cache-friendly core for a system prompt: blocks of the given scopes plus
   * the most trusted recent notes, without text of tools and other people (recall finds that
   * when it is asked for). Changes only when memory changes, so agents
   * keep their prompt cache.
   *
   * With `project`, what belongs to it comes first, with what was noted since its summary was
   * written on top. Notes of this agent about another project stay out, and notes that other
   * projects hold about this one come along.
   */
  context(
    client: Client,
    requested: string[],
    budgetTokens = 1500,
    opts: { track?: Tracked; project?: string } = {},
  ): { text: string; blocks: Block[]; notes: MemoryItem[]; version: string; notices?: string[]; conversation?: string; corrections?: string[] } {
    // Walls rule 2. With walls set, a conversation without a handle gets one here.
    const now = Date.now();
    let track = opts.track;
    let minted: string | undefined;
    let notices: string[] = [];
    let scopes = requested;
    if (track) {
      const walls = this.walls();
      if (Object.keys(walls).length) {
        const seen = this.seenWalls(client, track, now);
        const gate = admitConversation(requested, seen, walls);
        scopes = gate.scopes;
        notices = gate.notices;
        if (!track.conversation) {
          // Without a handle conversations cannot be told apart: the new handle starts
          // with what this connector was given within WINDOW_MS.
          track = { conversation: (minted = mintHandle()) };
          for (const [wall, r] of seen) this.markRead(this.conversationKey(client, track), wall, r.scope, r.at);
        }
      }
      if (!track.conversation) track = { conversation: (minted = mintHandle()) };
    }
    const blocks = this.listBlocks(client, scopes);
    // Open loops that are due lead the context and come out of the same budget.
    const due = loopsEnabled(this.flagEnv()) ? this.dueLoops(scopes, now) : { loops: [], total: 0 };
    const dueText = dueSection(due.loops, due.total);
    let used = blocks.reduce((n, b) => n + estimateTokens(b.value) + 8, 0) + (dueText ? estimateTokens(dueText) : 0);
    const scope = opts.project === undefined ? undefined : `project:${opts.project}`;
    const named = scope !== undefined && scopes.includes(scope);
    // For a project every scope is read on its own, so a long profile does not take the project's places.
    const groups = named ? scopes.map((s) => [s]) : scopes.length ? [scopes] : [];
    const standingNotes = (from: string[], order: string, limit: number) =>
      this.sql
        .exec(
          `SELECT * FROM items WHERE kind = 'note' AND status = 'active' AND scope IN (SELECT value FROM json_each(?1)) AND ${HOLDS} AND ${OWN_WORDS}
           ORDER BY ${order} LIMIT ${limit}`,
          JSON.stringify(from), now,
        )
        .toArray()
        .map((r) => this.item(r));
    const byTrust = "CASE trust WHEN 'user_explicit' THEN 0 WHEN 'user_confirmed' THEN 1 WHEN 'agent_inference' THEN 2 ELSE 3 END, importance DESC, t_event DESC";
    let candidates = groups.flatMap((g) => standingNotes(g, byTrust, 200));
    if (named) {
      const have = new Set(candidates.map((c) => c.id));
      candidates.push(...standingNotes([scope], "t_event DESC", LATEST_NOTES).filter((c) => !have.has(c.id)));
    }
    // Atoms stand in one order with the notes. What both say in the same words is told once.
    if (scopes.length && this.atomsOn) {
      const said = new Set(candidates.flatMap(tellings));
      const told = new Set(candidates.map((c) => c.id));
      const twin = (a: MemoryItem) => told.has(this.atoms.noteOf(a.id) ?? "");
      candidates.push(...groups.flatMap((g) => this.atomReader.standing(g, now, 200)).filter((a) => !tellings(a).some((t) => said.has(t)) && !twin(a)));
    }
    const rank = (n: MemoryItem) => TRUST_RANK[n.trust] ?? 0;
    candidates.sort((a, b) => rank(b) - rank(a) || b.importance - a.importance || b.tEvent.localeCompare(a.tEvent));
    const own = new Set<MemoryItem>();
    let about: MemoryItem[] = [];
    let since: { notes: number; last: number } | null = null;
    if (named) {
      const of = this.projectsOf(candidates.filter((c) => c.scope.startsWith("agent:")), opts.project!);
      candidates = candidates.filter((c) => of.get(c.id) !== "other");
      for (const c of candidates) if (c.scope === scope || of.get(c.id) === "this") own.add(c);
      const summary = blocks.find((b) => b.scope === scope && b.label === "summary");
      if (summary) {
        const at = Date.parse(summary.updatedAt);
        const r = this.sql.exec(`SELECT COUNT(*) AS n, MAX(created_at) AS last FROM items WHERE kind = 'note' AND status = 'active' AND scope = ? AND created_at > ? AND ${OWN_WORDS}`, scope, at).toArray()[0];
        if (Number(r?.n ?? 0) > 0) since = { notes: Number(r!.n), last: Number(r!.last) };
      }
      // What the summary cannot know yet comes first, whoever noted it: that is where the project stands.
      const written = summary ? Date.parse(summary.updatedAt) : 0;
      const latest = new Set([...own].filter((n) => Date.parse(n.tEvent) > written).sort((a, b) => b.tEvent.localeCompare(a.tEvent)).slice(0, LATEST_NOTES));
      candidates = [...latest, ...candidates.filter((n) => own.has(n) && !latest.has(n)), ...candidates.filter((n) => !own.has(n))];
      about = this.notesAbout(client, opts.project!, scopes, now, summary ? ABOUT_BESIDE_SUMMARY : ABOUT_NOTES);
    }
    // Atoms get at most half of the room at first, so many of them do not push the notes out; what is left goes to the best of the rest.
    // The project's own notes get at most OWN_SHARE of it at first, so the profile keeps a place.
    const picked = new Set<MemoryItem>();
    let forAbout = Math.floor((budgetTokens - used) / 3);
    for (const n of about) {
      const cost = estimateTokens(n.content) + 10;
      if (cost > forAbout) continue;
      used += cost;
      forAbout -= cost;
      picked.add(n);
    }
    let forAtoms = Math.floor((budgetTokens - used) / 2);
    let forOwn = Math.floor((budgetTokens - used) * OWN_SHARE);
    for (const spare of [false, true]) {
      for (const n of candidates) {
        const cost = estimateTokens(n.content) + 10;
        if (picked.has(n) || used + cost > budgetTokens || (!spare && ((n.kind === "atom" && cost > forAtoms) || (own.has(n) && cost > forOwn)))) continue;
        used += cost;
        if (n.kind === "atom") forAtoms -= cost;
        if (own.has(n)) forOwn -= cost;
        picked.add(n);
      }
    }
    about = about.filter((n) => picked.has(n));
    const mine = candidates.filter((n) => picked.has(n) && own.has(n));
    const rest = candidates.filter((n) => picked.has(n) && !own.has(n));
    const notes = [...about, ...mine, ...rest];
    const lines: string[] = [];
    if (dueText) lines.push(dueText);
    for (const b of blocks) {
      const newer = since && b.scope === scope && b.label === "summary"
        ? `\n(${since.notes} ${since.notes === 1 ? "note is" : "notes are"} newer than this summary, the last from ${iso(since.last).slice(0, 10)}. What it calls open or next may be done.)`
        : "";
      lines.push(`## ${b.label} (${b.scope}, written ${b.updatedAt.slice(0, 10)})\n${b.value}${newer}`);
    }
    const told = (n: MemoryItem) => `- [${n.scope}, ${n.noteKind}, ${n.trust}, ${n.tEvent.slice(0, 10)}] ${n.content}`;
    if (about.length) lines.push(`## About ${opts.project}, noted in other projects`, ...about.map(told));
    if (mine.length) lines.push(`## Notes of ${opts.project}`, ...mine.map(told));
    if (rest.length) lines.push("## Remembered notes", ...rest.map(told));
    if (notes.length) lines.push("Each note has its date. An order that was given for one task ended with that task.");
    const text = lines.join("\n\n");
    // Ledger: corrections first, then this call's notes count as given.
    const fixes = track && this.ledgerOn ? this.takeCorrections(client, scopes, now, track.conversation) : null;
    if (track && this.ledgerOn) this.recordDeliveries(client, notes, now);
    logReads(this.sql, client, notes, "context", track?.conversation, now);
    if (track) this.recordReads(client, track, [...notes.map((n) => n.scope), ...blocks.map((b) => b.scope), ...(fixes?.scopes ?? []), ...due.loops.map((l) => l.scope)], now);
    return {
      text,
      blocks,
      notes,
      version: fnv1a(text),
      ...(notices.length ? { notices } : {}),
      ...(minted ? { conversation: minted } : {}),
      ...(fixes?.lines.length ? { corrections: fixes.lines } : {}),
    };
  }

  /**
   * Which project notes and atoms in an agent's own scope belong to: "this" one or an "other". Read from
   * the project and repository of an atom, else from the projects a note names. No entry: nothing says so.
   */
  private projectsOf(items: MemoryItem[], project: string): Map<string, "this" | "other"> {
    const key = entityKey(project);
    const ids = JSON.stringify(items.map((i) => i.id));
    const names = new Map<string, string[]>();
    const add = (id: SqlStorageValue | undefined, name: string) => names.set(String(id), [...(names.get(String(id)) ?? []), entityKey(name)]);
    if (this.atomsOn) {
      for (const r of this.sql
        .exec(
          `SELECT x.atom_id AS id, x.field, COALESCE(c.text, v.text) AS name FROM atom_values x JOIN vocab v ON v.id = x.vocab_id LEFT JOIN vocab c ON c.id = v.canonical
           WHERE x.field IN ('project', 'repo') AND x.atom_id IN (SELECT value FROM json_each(?))`,
          ids,
        )
        .toArray()) add(r.id, r.field === "repo" ? String(r.name).split("/").at(-1)! : String(r.name));
    }
    for (const r of this.sql
      .exec("SELECT m.ref AS id, e.key FROM mentions m JOIN entities e ON e.id = m.entity_id WHERE e.type = 'project' AND m.ref IN (SELECT value FROM json_each(?))", ids)
      .toArray()) add(r.id, String(r.key));
    return new Map([...names].map(([id, list]) => [id, list.includes(key) ? "this" : "other"] as const));
  }

  /**
   * Notes about a project that stand in another project the client may read, e.g. what an app is, noted
   * in the studio's project. Walled projects are left out. The ones that begin with its name come first.
   */
  private notesAbout(client: Client, project: string, scopes: string[], now: number, limit: number): MemoryItem[] {
    const others = admitNamed(this.scopes(client).filter((s) => s.startsWith("project:") && !scopes.includes(s)), [], this.walls()).scopes;
    if (!others.length) return [];
    return this.sql
      .exec(
        `SELECT * FROM items WHERE kind = 'note' AND status = 'active' AND scope IN (SELECT value FROM json_each(?1)) AND ${HOLDS} AND ${OWN_WORDS}
           AND id IN (SELECT m.ref FROM mentions m JOIN entities e ON e.id = m.entity_id WHERE e.key = ?3)
         ORDER BY instr(lower(content), ?4) = 1 DESC, CASE trust WHEN 'user_explicit' THEN 0 WHEN 'user_confirmed' THEN 1 ELSE 2 END, importance DESC, t_event DESC
         LIMIT ?5`,
        JSON.stringify(others), now, entityKey(project), `${project.toLowerCase()} `, limit,
      )
      .toArray()
      .map((r) => this.item(r));
  }

  /**
   * The profile and the summary of the named project, when this conversation (or, without a handle, this
   * connection within WINDOW_MS) was given nothing
   * within a day (the log is indexed by time only). Many agents recall without ever calling get_context.
   */
  private brief(client: Client, scopes: string[], named: string[], track: Tracked, now: number): Block[] {
    const known = track.conversation
      ? this.sql.exec("SELECT 1 FROM touches WHERE at > ? AND kind = 'read' AND client_id = ? AND session = ? LIMIT 1", now - DAY_MS, client.id, track.conversation)
      : this.sql.exec("SELECT 1 FROM touches WHERE at > ? AND kind = 'read' AND client_id = ? LIMIT 1", now - WINDOW_MS, client.id);
    if (known.toArray().length) return [];
    const from = scopes.filter((s) => s === "profile" || named.includes(s));
    return this.listBlocks(client, from).filter((b) => (b.scope === "profile" ? b.label === "distilled-profile" : b.label === "summary"));
  }

  async recall(client: Client, input: RecallInput): Promise<RecallResult> {
    const userId = this.userId(client);
    const started = Date.now();
    const walls = this.walls();
    const gate = admitNamed(input.scopes, input.named, walls);
    // Walls rule 2: nothing from a second wall for a conversation that was given one.
    const second = input.track && Object.keys(walls).length ? admitConversation(gate.scopes, this.seenWalls(client, input.track, started), walls) : null;
    const scopes = second ? second.scopes : gate.scopes;
    if (scopes.length === 0) {
      const notices = gate.notices.length || second?.notices.length ? { notices: [...gate.notices, ...(second?.notices ?? [])] } : {};
      return { items: [], text: "", tookMs: 0, sources: {}, ...notices };
    }
    // Ledger: told once, for calls from an agent's conversation about the present (not as of a past time).
    const fixes = input.track && input.asOf === undefined && this.ledgerOn ? this.takeCorrections(client, scopes, started, input.track.conversation) : null;
    if (fixes?.scopes.length && input.track) this.recordReads(client, input.track, fixes.scopes, started);
    const brief = input.track && input.asOf === undefined ? this.brief(client, scopes, input.named ?? [], input.track, started) : [];
    if (brief.length) this.recordReads(client, input.track!, brief.map((b) => b.scope), started);
    const told = {
      ...(fixes?.lines.length ? { corrections: fixes.lines } : {}),
      ...(brief.length ? { brief: brief.map((b) => `## ${b.label} (${b.scope}, written ${b.updatedAt.slice(0, 10)})\n${b.value}`).join("\n\n") } : {}),
    };
    const notices = { ...(gate.notices.length || second?.notices.length ? { notices: [...gate.notices, ...(second?.notices ?? [])] } : {}), ...told };
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
    const budget = input.budgetTokens ?? 2000;
    const features = parseFeatures(input.features ?? this.env.RECALL_FEATURES);
    // One JSON parameter for all scopes: Cloudflare allows 100 parameters per query.
    const scopeList = JSON.stringify(scopes);
    // Sub-queries from the calling agent (other wordings, parts of a question) widen the candidate pool.
    const queries = [input.query, ...(input.queries ?? [])].map((q) => q.trim()).filter(Boolean).slice(0, 5);
    const terms = queries.map(keywordTerms);

    // Time window: given by the agent, or (feature "time") read from the query. A window from the
    // query is a hint: when nothing falls inside it, recall runs without it.
    let window: RecallWindow | undefined;
    if (input.from !== undefined || input.to !== undefined) {
      window = { from: input.from ?? 0, to: input.to ?? Number.MAX_SAFE_INTEGER, source: "agent" };
    } else if (features.has("time")) {
      const parsed = parseTimeWindow(input.query, input.referenceTime ?? input.asOf ?? started);
      if (parsed) window = { from: parsed.from, to: parsed.to, source: "query", text: parsed.text };
    }

    const queryVectors = this.embed(queries, "search").catch(() => [] as number[][]);
    const vectorIds = queryVectors.then((vs) =>
      Promise.all(vs.map((v) => this.vectorSearch(userId, v, scopes).catch(() => [] as string[]))),
    );

    const asOf = input.asOf;
    const search = (w: RecallWindow | undefined) => {
      const cond = recallCondition("items", w, asOf);
      const fts = queries.map((q) => {
        const match = ftsQuery(q);
        return match
          ? this.sql
              .exec(
                `SELECT items.id AS id FROM items_fts JOIN items ON items.rowid = items_fts.rowid
                 WHERE items_fts MATCH ? AND items.scope IN (SELECT value FROM json_each(?)) AND ${cond.sql}
                 ORDER BY bm25(items_fts) LIMIT 50`,
                match,
                scopeList,
                ...cond.args,
              )
              .toArray()
              .map((r) => String(r.id))
          : [];
      });
      // Feature "keys": excerpts found through the facts extracted from them.
      const keys = features.has("keys")
        ? queries.map((q) => {
            const match = ftsQuery(q);
            return match
              ? this.sql
                  .exec(
                    `SELECT items.id AS id FROM chunk_keys JOIN items ON items.rowid = chunk_keys.rowid
                     WHERE chunk_keys MATCH ? AND items.kind = 'chunk' AND items.scope IN (SELECT value FROM json_each(?)) AND ${cond.sql}
                     ORDER BY bm25(chunk_keys) LIMIT 50`,
                    match,
                    scopeList,
                    ...cond.args,
                  )
                  .toArray()
                  .map((r) => String(r.id))
              : [];
          })
        : [];
      const recent = this.sql
        .exec(`SELECT id FROM items WHERE scope IN (SELECT value FROM json_each(?)) AND ${recallCondition("items", w, asOf).sql} ORDER BY t_event DESC LIMIT 10`, scopeList, ...cond.args)
        .toArray()
        .map((r) => String(r.id));
      return { fts: [...fts, ...keys], recent };
    };

    let { fts: ftsLists, recent: recentIds } = search(window);
    const vecLists = await vectorIds;
    const qvecs = await queryVectors;
    // Inside a window the stored embeddings are scored exactly: the vector index
    // can neither filter by time nor see writes of the last minute or so.
    // The same holds for recall as of a past time.
    const exact = (w: RecallWindow | undefined) => (w || asOf !== undefined ? qvecs.map((v) => this.exactSearch(v, scopes, recallCondition("i", w, asOf))) : []);
    let windowVecLists: string[][] = exact(window);
    if (window?.source === "query" && ftsLists.every((l) => l.length === 0) && windowVecLists.every((l) => l.length === 0)) {
      window = undefined;
      ({ fts: ftsLists, recent: recentIds } = search(undefined));
      windowVecLists = exact(undefined);
    }

    // VECTOR_FILTERS: Vectorize itself filtered to the window's days, which reaches past the
    // exact search's cap. Needs the `day` metadata index (see README).
    if (window && this.vectorFiltersOn && qvecs.length) {
      const w = window;
      windowVecLists.push(...(await Promise.all(qvecs.map((v) => this.vectorSearch(userId, v, scopes, w).catch(() => [] as string[])))));
    }

    // Step "records": when the query asks for a kind of thing, every note filed under it,
    // not only the most similar ones (src/records.ts).
    const recordGroups = features.has("records") && this.recordsOn ? this.recordGroups(this.kindsOnly(client, this.labelsFor(input.query, qvecs)), scopes, window, asOf) : [];
    // In the fusion the rows rank by how close they are to the query, not by date.
    const recordVecs = this.storedVectors(recordGroups.flatMap((g) => g.rows.map((r) => r.id)));
    const closeness = (id: string) => {
      const v = recordVecs.get(id);
      return v && qvecs.length ? Math.max(...qvecs.map((q) => cosine(q, v))) : 0;
    };
    const recordIds = recordGroups.flatMap((g) => g.rows.map((r) => r.id)).sort((a, b) => closeness(b) - closeness(a));

    // Superseded or merged memories are replaced by their current version, unless
    // recall runs as of a past time: then the version that was true back then counts.
    const current = (ids: string[]) => (asOf !== undefined ? ids : ids.map((id) => this.currentVersion(id)));
    // Atoms join with places of their own, so they push no note and no excerpt out of the candidates.
    const atomFilter: AtomFilter | null = features.has("atoms") && this.atomsOn ? { scopes, asOf, ...(window ? { window } : {}) } : null;
    const atomRanks = atomFilter ? [...rrf(this.atomReader.search(queries, qvecs, this.embeddingModel, atomFilter)).entries()].sort((a, b) => b[1] - a[1]).slice(0, ATOM_CANDIDATES) : [];
    const fused = rrf([...vecLists.map(current), ...windowVecLists.map(current), ...ftsLists.map(current), recentIds.slice(0, 5), ...(recordIds.length ? [recordIds.slice(0, 50)] : [])]);
    const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24);
    const vectorCount = vecLists.reduce((n, l) => n + l.length, 0) + windowVecLists.reduce((n, l) => n + l.length, 0);
    const ftsCount = ftsLists.reduce((n, l) => n + l.length, 0);
    const sources = { vector: vectorCount, fts: ftsCount, recent: recentIds.length, ...(atomRanks.length ? { atoms: atomRanks.length } : {}), ...(recordGroups.length ? { records: recordIds.length } : {}) };
    const asOfOut = asOf !== undefined ? { asOf: iso(asOf) } : {};
    const windowOut = window && { from: iso(window.from), to: window.to >= Number.MAX_SAFE_INTEGER ? null : iso(window.to), source: window.source, ...(window.text ? { text: window.text } : {}) };
    if (ranked.length === 0 && atomRanks.length === 0) {
      return { items: [], text: "", tookMs: Date.now() - started, sources, ...(features.has("abstain") ? { abstained: true } : {}), ...(windowOut ? { window: windowOut } : {}), ...asOfOut, ...notices };
    }

    const cond = recallCondition("items", window, asOf);
    const rows = new Map(
      this.sql
        .exec(
          `SELECT * FROM items WHERE id IN (SELECT value FROM json_each(?)) AND +scope IN (SELECT value FROM json_each(?)) AND ${cond.sql}`,
          JSON.stringify(ranked.map(([id]) => id)),
          scopeList,
          ...cond.args,
        )
        .toArray()
        .map((r) => [String(r.id), this.item(r)] as const),
    );
    const vecs = this.storedVectors([...rows.keys()]);
    let candidates = ranked.flatMap(([id, s]) => {
      const item = rows.get(id);
      if (!item) return [];
      const vec = vecs.get(id) ?? null;
      const similarity = vec && qvecs.length ? Math.max(...qvecs.map((q) => cosine(q, vec))) : null;
      const coverage = Math.max(...terms.map((t) => keywordCoverage(t, item.content)));
      return [{ ...item, score: s, similarity, coverage, vec: vec as ArrayLike<number> | null }];
    });
    if (atomFilter) {
      // A note that was split into atoms gives its place to them.
      const splits = this.atomReader.splits(candidates.filter((c) => c.kind === "note").map((c) => c.id), atomFilter);
      const scores = new Map(atomRanks);
      for (const c of candidates) for (const id of splits.get(c.id) ?? []) scores.set(id, Math.max(scores.get(id) ?? 0, c.score));
      const atoms = this.atomReader.items([...scores.keys()], atomFilter, started, queries.join("\n"));
      const atomVecs = this.atomReader.vectors([...atoms.keys()], this.embeddingModel);
      const added = [...atoms.values()].map((item) => {
        const vec = atomVecs.get(item.id) ?? null;
        return {
          ...item, score: scores.get(item.id)!, similarity: vec && qvecs.length ? Math.max(...qvecs.map((q) => cosine(q, vec))) : null,
          coverage: Math.max(...terms.map((t) => keywordCoverage(t, item.content))), vec: vec as ArrayLike<number> | null,
        };
      });
      // The same words as a note and as an atom are told once, by the one that is trusted more.
      const rank = (i: MemoryItem) => TRUST_RANK[i.trust] ?? 0;
      const byWords = new Map(added.flatMap((a) => tellings(a).map((t) => [t, a] as const)));
      const twinOf = (n: MemoryItem) => tellings(n).map((t) => byWords.get(t)).find((a) => a && rank(a) >= rank(n));
      const notes = candidates.filter((c) => c.kind !== "note" || (!splits.has(c.id) && !twinOf(c)));
      const kept = new Set(notes.filter((c) => c.kind === "note").flatMap(tellings));
      candidates = [...notes, ...added.filter((a) => !tellings(a).some((t) => kept.has(t)))];
    }

    // Rows under a label the query asks for are an answer, also when the window holds no excerpt:
    // labels need real similarity (src/records.ts pickLabels), so this does not open on broad tags.
    if (features.has("abstain") && recordIds.length === 0 && shouldAbstain(candidates)) {
      this.audit(client, "recall", { scopes, results: 0, abstained: true });
      return { items: [], text: "", tookMs: Date.now() - started, sources, abstained: true, ...(windowOut ? { window: windowOut } : {}), ...asOfOut, ...notices };
    }

    const maxRrf = Math.max(...candidates.map((c) => c.score ?? 0), 1e-9);
    if (input.rerank !== false && candidates.length > 1 && !this.modelsOff) {
      try {
        const res = await this.callAi<{ response?: { id: number; score: number }[] }>(
          "search",
          this.env.RERANK_MODEL ?? DEFAULT_RERANK_MODEL,
          { query: input.query, contexts: candidates.map((c) => ({ text: c.content.slice(0, 2000) })) },
        );
        // bge-reranker scores are tiny and skewed, so normalise against the best hit.
        const rerank = new Map((res.response ?? []).map((r) => [r.id, r.score]));
        const maxRerank = Math.max(...rerank.values(), 1e-9);
        candidates = candidates.map((c, i) => ({
          ...c,
          score:
            0.6 * ((rerank.get(i) ?? 0) / maxRerank) +
            0.3 * ((c.score ?? 0) / maxRrf) +
            0.1 * c.importance +
            standing(c, started),
        }));
      } catch {
        // reranker unavailable: keep fused order
      }
    }
    candidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    if (features.has("diversity")) candidates = diversify(candidates);

    // Records take up to RECORD_BUDGET_SHARE of the budget and half of the limit: the rows closest
    // to the query, shown oldest first. Items keep their own place, so a note can show in both.
    const near = new Set(recordIds.slice(0, Math.min(MAX_RECORD_ROWS, Math.floor(limit / 2))));
    const records: RecordGroup[] = [];
    let recordTokens = 0;
    let recordRows = 0;
    for (const g of recordGroups) {
      const rows: RecordRow[] = [];
      for (const r of g.rows) {
        const cost = estimateTokens(r.content) + 14;
        if (!near.has(r.id)) continue;
        if (recordTokens + cost > budget * RECORD_BUDGET_SHARE) break;
        recordTokens += cost + (rows.length ? 0 : 16);
        recordRows++;
        rows.push(r);
      }
      if (rows.length) records.push({ ...g, rows });
    }
    const itemBudget = Math.max(budget - recordTokens, 0);
    const itemLimit = limit - recordRows;

    // Feature "turns": the turns of the best conversations compete for the budget.
    // Without the reranker, or when it fails, recall hands out the excerpts as before.
    const cards =
      features.has("turns") && input.cards !== false && input.rerank !== false
        ? await this.turnCards(input.query, candidates, terms, scopes, window, asOf, itemBudget, itemLimit).catch((err) => {
            if (!(err instanceof AiLimit)) console.error("turn cards failed, recall hands out plain excerpts", String(err));
            return null;
          })
        : null;
    const items: MemoryItem[] = cards?.items ?? [];
    let used = cards?.used ?? 0;
    if (!cards) {
      for (const c of candidates) {
        if (items.length >= itemLimit) break;
        const cost = estimateTokens(c.content) + 12;
        if (used + cost > itemBudget && items.length > 0) continue;
        used += cost;
        const { similarity, coverage, vec: _vec, ...item } = c;
        items.push({ ...item, score: Number((c.score ?? 0).toFixed(4)), confidence: confidence(similarity, coverage) });
      }
    }

    if (features.has("evidence")) {
      const shown = new Set(items.map((i) => i.id));
      for (const item of items) {
        const note = item.kind === "note" ? item.id : item.kind === "atom" ? this.atoms.noteOf(item.id) : null;
        if (note === null) continue;
        const ev = this.bestEvidence(note, vecs.get(note) ?? null, qvecs, shown, scopes);
        if (!ev) continue;
        const cost = estimateTokens(ev.content) + 8;
        if (used + cost > itemBudget) continue;
        used += cost;
        shown.add(ev.id);
        item.evidence = ev;
      }
    }
    // Best first. Every line says when it was, so a later update can be told from what it changes.
    if (cards) items.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    const now = Date.now();
    const recordShown = records.flatMap((g) => g.rows);
    if (items.length || recordShown.length) {
      this.sql.exec(
        "UPDATE items SET access_count = access_count + 1, last_accessed = ? WHERE id IN (SELECT value FROM json_each(?))",
        now,
        // A note whose atom was handed out was used as well: else it would fade while its atom is read.
        JSON.stringify([...items.map((i) => (i.kind === "atom" ? (this.atoms.noteOf(i.id) ?? i.id) : i.id)), ...recordShown.map((r) => r.id)]),
      );
      if (atomFilter) this.atomReader.used(items.filter((i) => i.kind === "atom").map((i) => i.id), now);
      logReads(this.sql, client, items, "recall", input.track?.conversation, now);
    }
    this.audit(client, "recall", { scopes, results: items.length });
    if (input.track) {
      const given = [...items.map((i) => i.scope), ...recordShown.map((r) => r.scope)];
      for (const i of items) {
        const source = i.evidence ? this.scopeOf(i.evidence.id) : null;
        if (source) given.push(source);
      }
      this.recordReads(client, input.track, given, now);
    }
    if (input.track && asOf === undefined && this.ledgerOn) {
      const given: { id: string; scope: string }[] = [...items, ...recordShown];
      for (const i of items) {
        const source = i.evidence ? this.scopeOf(i.evidence.id) : null;
        if (source) given.push({ ...i, id: i.evidence!.id, scope: source });
      }
      this.recordDeliveries(client, given, now);
    }

    const lines = items
      .map((i) => {
        const head = `- [${i.scope} · ${i.kind === "chunk" ? "episode" : i.noteKind} · ${i.agent}/${i.provider} · ${i.tEvent.slice(0, 10)}${i.trust === "tool" ? " · tool" : ""}] ${quoted(i.content, i.trust)}`;
        return i.evidence ? `${head}\n  source (${i.evidence.tEvent.slice(0, 10)}): ${i.evidence.content}` : head;
      })
      .join("\n");
    const text = records.length ? [recordsSection(records), lines].filter(Boolean).join("\n\n") : lines;
    return {
      items,
      text,
      ...(records.length ? { records } : {}),
      tookMs: now - started,
      sources,
      ...(features.has("abstain") ? { abstained: false } : {}),
      ...(windowOut ? { window: windowOut } : {}),
      ...asOfOut,
      ...notices,
    };
  }

  /**
   * Turn cards (recall step "turns"). The conversations of the best candidates
   * (CARD_EPISODES: the conversation of an excerpt, and the conversations a note
   * was extracted from) are rebuilt from their stored excerpts and split into
   * turns; turns and the notes among the candidates are scored in one reranker
   * call (0.7 reranker, 0.3 keyword coverage) and the best fill the budget,
   * without a cap per conversation. `limit` caps conversations and notes together. Each conversation becomes one card with its picked turns in order;
   * a card carries the id and date of the conversation's best excerpt. Returns
   * null when there is nothing to build cards from, so recall falls back to
   * plain excerpts.
   */
  private async turnCards(
    query: string,
    candidates: (MemoryItem & { similarity: number | null; coverage: number })[],
    terms: string[][],
    scopes: string[],
    window: RecallWindow | undefined,
    asOf: number | undefined,
    budget: number,
    limit: number,
  ): Promise<{ items: MemoryItem[]; used: number } | null> {
    // Conversations in the order of the candidates. A note brings the conversations it was
    // extracted from: when the best hits are notes, their turns still compete.
    const lead = new Map<string, (typeof candidates)[number]>();
    const wanted: string[] = [];
    // Atoms come last here: their conversations only take places that are left. One that took the place
    // of its note keeps it.
    const later = (x: MemoryItem) => x.kind === "atom" && this.atoms.noteOf(x.id) === null;
    for (const c of [...candidates.filter((x) => !later(x)), ...candidates.filter(later)]) {
      if (c.kind === "chunk") {
        if (!c.episodeId || lead.has(c.episodeId)) continue;
        lead.set(c.episodeId, c);
        if (!wanted.includes(c.episodeId)) wanted.push(c.episodeId);
        continue;
      }
      if (c.kind === "atom") {
        for (const ep of this.atomReader.conversations(c.id, NOTE_SOURCE_EPISODES)) if (!wanted.includes(ep)) wanted.push(ep);
        continue;
      }
      for (const r of this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from' ORDER BY created_at LIMIT ?", c.id, NOTE_SOURCE_EPISODES).toArray()) {
        if (!wanted.includes(String(r.dst))) wanted.push(String(r.dst));
      }
    }
    if (wanted.length === 0) return null;
    const scopeList = JSON.stringify(scopes);
    // The whole conversation is rebuilt, also from excerpts that left recall on their own
    // (archived): a card with holes would join turns that never stood next to each other.
    // The time rules of recallCondition still hold.
    const when: string[] = [];
    const whenArgs: number[] = [];
    if (asOf !== undefined) {
      when.push("t_event <= ?");
      whenArgs.push(asOf);
    }
    if (window) {
      when.push("t_event >= ? AND t_event < ?");
      whenArgs.push(window.from, window.to);
    }
    const stored = `FROM items WHERE kind = 'chunk' AND +scope IN (SELECT value FROM json_each(?))${when.map((w) => ` AND ${w}`).join("")} AND episode_id IN (SELECT value FROM json_each(?))`;
    const found = new Set(
      this.sql
        .exec(`SELECT DISTINCT episode_id ${stored}`, scopeList, ...whenArgs, JSON.stringify(wanted))
        .toArray()
        .map((r) => String(r.episode_id)),
    );
    const episodes = wanted.filter((ep) => found.has(ep)).slice(0, CARD_EPISODES);
    if (episodes.length === 0) return null;
    const excerpts = new Map<string, string[]>();
    for (const r of this.sql.exec(`SELECT * ${stored} ORDER BY rowid`, scopeList, ...whenArgs, JSON.stringify(episodes)).toArray()) {
      const key = String(r.episode_id);
      excerpts.set(key, [...(excerpts.get(key) ?? []), String(r.content)]);
      // A conversation that came in through a note is carried by its first excerpt.
      if (!lead.has(key)) lead.set(key, { ...this.item(r), similarity: null, coverage: 0 });
    }

    // Notes keep their place; the conversations share the rest of the reranker call,
    // so one very long conversation cannot crowd out the others or the notes.
    const notes = new Map(candidates.filter((c) => c.kind !== "chunk").map((c) => [c.id, c] as const));
    const noteUnits: CardUnit[] = [...notes.values()].slice(0, MAX_CARD_UNITS).map((n) => ({ key: n.id, order: 0, text: n.content, rank: n.content }));
    const groups = episodes.map((ep) => {
      const parts = excerpts.get(ep) ?? [];
      const turns = splitTurns(joinExcerpts(parts));
      // Text without turns (an episode saved as plain text): its excerpts are the units.
      return turns.length ? turnUnits(ep, turns, terms) : parts.map((p, i) => ({ key: ep, order: i, text: p, rank: p }));
    });
    const units = [
      ...shareUnits(groups, MAX_CARD_UNITS - noteUnits.length, (u, i) => unitPriority(u, lead.get(episodes[i]!)!.content, terms)),
      ...noteUnits,
    ];
    if (units.length === 0 || this.modelsOff) return null;

    const res = await this.callAi<{ response?: { id: number; score: number }[] }>("search", this.env.RERANK_MODEL ?? DEFAULT_RERANK_MODEL, {
      query,
      contexts: units.map((u) => ({ text: u.rank.slice(0, 2000) })),
    });
    const rerank = new Map((res.response ?? []).map((r) => [r.id, r.score]));
    const maxRerank = Math.max(...rerank.values(), 1e-9);
    const scored = units.map((u, i) => ({
      ...u,
      score: unitScore(rerank.get(i) ?? 0, maxRerank, terms, u.text) + (notes.has(u.key) ? standing(notes.get(u.key)!, Date.now()) : 0),
    }));
    const picked = fillCards(scored, budget, limit);

    const byKey = new Map<string, typeof picked>();
    for (const u of picked) byKey.set(u.key, [...(byKey.get(u.key) ?? []), u]);
    const items: MemoryItem[] = [];
    let used = 0;
    for (const [key, list] of byKey) {
      const best = list[0]!.score;
      const note = notes.get(key);
      if (note) {
        const { similarity, coverage, vec: _vec, ...item } = note as typeof note & { vec?: unknown };
        used += cardCost(note.content, true);
        items.push({ ...item, score: Number(best.toFixed(4)), confidence: confidence(similarity, coverage) });
        continue;
      }
      const base = lead.get(key)!;
      const parts = cardLines(list);
      used += parts.reduce((n, p, i) => n + cardCost(p, i === 0), 0);
      const { similarity, coverage: _coverage, vec: _vec, ...item } = base as typeof base & { vec?: unknown };
      const cover = Math.max(...terms.map((t) => keywordCoverage(t, parts.join("\n"))));
      items.push({ ...item, content: parts.join("\n"), parts, score: Number(best.toFixed(4)), confidence: confidence(similarity, cover) });
    }
    return { items, used };
  }

  private async vectorSearch(userId: string, vector: number[], scopes: string[], window?: { from: number; to: number }): Promise<string[]> {
    // Days the window touches; recall checks the exact times on the rows afterwards.
    const day = window && { $gte: Math.floor(window.from / DAY_MS), $lte: Math.floor(Math.max(window.from, window.to - 1) / DAY_MS) };
    const found = await Promise.all(
      scopeGroups(scopes).map((group) => {
        const filter: VectorizeVectorMetadataFilter = { scope: group.length === 1 ? group[0]! : { $in: group }, ...(day ? { day } : {}) };
        return this.env.VECTORS.query(vector, { topK: 50, namespace: userId, filter });
      }),
    );
    const matches = found.flatMap((r) => r.matches);
    if (found.length > 1) matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, 50).map((m) => m.id);
  }

  /** Top 50 by exact cosine over the stored embeddings of the items that pass `cond` (on alias i). */
  private exactSearch(vector: number[], scopes: string[], cond: { sql: string; args: number[] }): string[] {
    const rows = this.sql
      .exec(
        `SELECT i.id, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.scope IN (SELECT value FROM json_each(?)) AND ${cond.sql}
         ORDER BY i.t_event DESC LIMIT ?`,
        this.embeddingModel,
        JSON.stringify(scopes),
        ...cond.args,
        MAX_CANDIDATES,
      )
      .toArray()
      .map((r) => ({ id: String(r.id), vec: decodeVector(r.vec as ArrayBuffer) }));
    return nearest(vector, rows, 50, SIMILARITY_FLOOR).map((n) => n.item.id);
  }

  /** Stored embeddings of the given items (current embedding model only). */
  private storedVectors(ids: string[]): Map<string, Float32Array> {
    if (ids.length === 0) return new Map();
    return new Map(
      this.sql
        .exec("SELECT item_id, vec FROM embeddings WHERE model = ? AND item_id IN (SELECT value FROM json_each(?))", this.embeddingModel, JSON.stringify(ids))
        .toArray()
        .map((r) => [String(r.item_id), decodeVector(r.vec as ArrayBuffer)] as const),
    );
  }

  /**
   * The excerpt a note was extracted from that best supports it: among the chunks
   * of its source episodes, the one closest to the note and the query. Falls back
   * to keyword overlap with the note when embeddings are missing.
   */
  /**
   * The excerpt a note was extracted from. It lives in the conversation's scope, which
   * can differ from the note's (a profile fact said in a project conversation), so only
   * excerpts from scopes this recall may read are considered.
   */
  private bestEvidence(noteId: string, noteVec: Float32Array | null, qvecs: number[][], skip: Set<string>, scopes: string[]): RecallEvidence | null {
    if (scopes.length === 0) return null;
    const rows = this.sql
      .exec(
        `SELECT c.id, c.content, c.episode_id, c.t_event, e.vec FROM links l
         JOIN items c ON c.episode_id = l.dst AND c.kind = 'chunk'
         LEFT JOIN embeddings e ON e.item_id = c.id AND e.model = ?
         WHERE l.src = ? AND l.kind = 'derived_from' AND +c.scope IN (SELECT value FROM json_each(?)) LIMIT 200`,
        this.embeddingModel,
        noteId,
        JSON.stringify(scopes),
      )
      .toArray()
      .filter((r) => !skip.has(String(r.id)));
    if (rows.length === 0) return null;
    const note = this.sql.exec("SELECT content FROM items WHERE id = ?", noteId).toArray()[0];
    const noteTerms = keywordTerms(String(note?.content ?? ""));
    let best: (typeof rows)[number] | null = null;
    let bestScore = -Infinity;
    for (const r of rows) {
      const vec = r.vec ? decodeVector(r.vec as ArrayBuffer) : null;
      const score =
        vec && noteVec
          ? cosine(noteVec, vec) + (qvecs.length ? Math.max(...qvecs.map((q) => cosine(q, vec))) : 0)
          : keywordCoverage(noteTerms, String(r.content));
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    if (!best) return null;
    return { id: String(best.id), episodeId: String(best.episode_id), content: String(best.content), tEvent: iso(best.t_event) };
  }

  listEpisodes(client: Client, scopes: string[], cursor?: number, limit = 50) {
    this.userId(client);
    const rows = this.sql
      .exec(
        `SELECT id, scope, session_id, agent, provider, model, t_event, chars, preview FROM episodes
         WHERE scope IN (SELECT value FROM json_each(?)) AND t_event < ? ORDER BY t_event DESC LIMIT ?`,
        JSON.stringify(scopes),
        cursor ?? Number.MAX_SAFE_INTEGER,
        Math.min(limit, 200),
      )
      .toArray();
    return {
      episodes: rows.map((r) => ({
        id: String(r.id), scope: String(r.scope), sessionId: r.session_id as string | null, agent: String(r.agent),
        provider: String(r.provider), model: r.model as string | null, tEvent: iso(r.t_event), chars: Number(r.chars), preview: String(r.preview),
      })),
      nextCursor: rows.length ? Number(rows[rows.length - 1]!.t_event) : null,
    };
  }

  async getEpisode(client: Client, id: string) {
    this.userId(client);
    const row = this.sql.exec("SELECT r2_key, scope FROM episodes WHERE id = ?", id).toArray()[0];
    if (!row || !can(client, "read", String(row.scope))) return null;
    const obj = await this.env.EPISODES.get(String(row.r2_key));
    // The raw copy keeps the scope it was saved in; a conversation can leave its project (moveToProfile).
    return obj ? { ...((await obj.json()) as Record<string, unknown>), scope: String(row.scope) } : null;
  }

  // ---------------------------------------------------------------- move

  /** What moving a note to the profile would do: how much goes, what is deleted, and what stays that says the same. */
  previewMove(client: Client, id: string) {
    this.userId(client);
    const from = this.movable(client, id);
    if (typeof from !== "string") return from;
    const plan = planMove(this.sql, id, from, agentScope(client.agent));
    const leaving = plan.conversations.filter((c) => this.episodeScope(c.id) === from).map((c) => c.id);
    const others = Number(
      this.sql
        .exec(
          `SELECT COUNT(DISTINCT i.id) AS n FROM links l JOIN items i ON i.id = l.src
           WHERE l.kind = 'derived_from' AND l.dst IN (SELECT value FROM json_each(?1)) AND i.scope = ?2 AND i.status != 'superseded' AND i.id NOT IN (SELECT value FROM json_each(?3))`,
          JSON.stringify(leaving), from, JSON.stringify([...plan.notes, ...plan.rollups]),
        )
        .toArray()[0]?.n ?? 0,
    );
    const alike: Alike[] = alikeIn(this.sql, plan, from, DUPLICATE_SIMILARITY);
    return { from, notes: plan.notes.length, conversations: leaving.length, others, summaries: plan.rollups.length, alike };
  }

  /**
   * Moves a note from its project to the profile with everything that quotes it (src/move.ts), so
   * that whoever may read only the project finds nothing of it. Listed in the journal, where the
   * person can take it back.
   */
  async moveToProfile(client: Client, id: string) {
    this.userId(client);
    const from = this.movable(client, id);
    if (typeof from !== "string") return from;
    const shelf = agentScope(client.agent);
    if (!can(client, "write", shelf)) throw new ForbiddenError(shelf);
    const now = Date.now();
    const plan = planMove(this.sql, id, from, shelf);
    const change = this.ctx.storage.transactionSync(() => {
      this.relocate(plan.notes, plan.rollups, from, "profile", now);
      for (const c of plan.conversations) this.placeEpisode(c.id, shelf, now);
      this.sql.exec("UPDATE atoms SET scope = 'profile' WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(plan.atoms));
      for (const a of plan.atoms) this.atoms.unrelate(a);
      this.sql.exec("UPDATE deliveries SET scope = 'profile' WHERE item_id IN (SELECT value FROM json_each(?))", JSON.stringify(plan.atoms));
      // The person decided where a held note or atom goes, so nothing is left to ask.
      const held = this.sql
        .exec(
          `UPDATE promotions SET state = CASE WHEN to_scope = 'profile' THEN 'released' ELSE 'dismissed' END, decided_at = ?
           WHERE state = 'held' AND item_id IN (SELECT value FROM json_each(?)) RETURNING seq`,
          now, JSON.stringify([...plan.notes, ...plan.atoms]),
        )
        .toArray()
        .map((r) => Number(r.seq));
      const move: MoveDetail = { from, conversations: plan.conversations, atoms: plan.atoms, held };
      const seq = Number(
        this.sql
          .exec(
            "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, NULL, 'move', ?, NULL, 'profile', NULL, NULL, ?, ?) RETURNING seq",
            now, id, JSON.stringify({ move }), JSON.stringify(plan.notes),
          )
          .toArray()[0]!.seq,
      );
      this.audit(client, "note.move", {
        id, from, to: "profile", notes: plan.notes.length, conversations: plan.conversations.length, atoms: plan.atoms.length, summaries: plan.rollups.length, change: seq,
      });
      this.dropOrphanEntities();
      this.dropThoughts();
      return seq;
    });
    await this.kick();
    return { id, from, to: "profile", notes: plan.notes.length, conversations: plan.conversations.length, change };
  }

  /** The project a note can be moved out of; null when there is no such note, `why` when it is in no project. */
  private movable(client: Client, id: string): string | { why: string } | null {
    const row = this.sql.exec("SELECT scope FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
    if (!row || !can(client, "read", String(row.scope))) return null;
    const scope = String(row.scope);
    if (!scope.startsWith("project:")) return { why: "only a note of a project can be moved to the profile" };
    for (const s of [scope, "profile"]) if (!can(client, "write", s)) throw new ForbiddenError(s);
    // What a colleague wrote stays in the project, also as an earlier wording or a merged duplicate: all of it would move along.
    const foreign = this.sql.exec("SELECT 1 FROM items WHERE author IS NOT NULL AND id IN (SELECT value FROM json_each(?)) LIMIT 1", JSON.stringify(versionsOf(this.sql, id, scope)));
    if (foreign.toArray().length) return { why: "only the person who wrote a note can move it to their profile" };
    return scope;
  }

  private episodeScope(id: string): string | null {
    const row = this.sql.exec("SELECT scope FROM episodes WHERE id = ?", id).toArray()[0];
    return row ? String(row.scope) : null;
  }

  /** Puts a conversation and its excerpts in another scope, in the caller's transaction. */
  private placeEpisode(id: string, scope: string, now: number): void {
    if (this.episodeScope(id) === scope) return;
    this.sql.exec("UPDATE episodes SET scope = ? WHERE id = ?", scope, id);
    this.sql.exec("UPDATE items SET scope = ? WHERE episode_id = ?", scope, id);
    this.sql.exec("UPDATE deliveries SET scope = ? WHERE item_id IN (SELECT id FROM items WHERE episode_id = ?)", scope, id);
    this.sql.exec("INSERT INTO outbox (op, item_id, created_at) SELECT 'upsert', id, ? FROM items WHERE episode_id = ? AND status != 'archived'", now, id);
  }

  /**
   * Puts all versions of a note in another scope and takes out of the old one what quotes them, in
   * the caller's transaction: summaries, the digest and journal rows that also name notes that stay.
   * Links to notes that stay hold ids only and are shown to nobody who cannot read both ends;
   * "similar" links are drawn again among the notes of the new scope.
   */
  private relocate(notes: string[], rollups: string[], from: string, to: string, now: number): void {
    const list = JSON.stringify(notes);
    const reasons: ReasonEffects = { lost: new Map(), changed: new Set() };
    for (const r of rollups) {
      this.dropRollup(r, now, reasons);
      this.dropJournalOf(r);
    }
    this.dropDigestsIn([from]);
    const touching = "EXISTS (SELECT 1 FROM json_each(dream_changes.refs) WHERE value IN (SELECT value FROM json_each(?1)))";
    const staying = "EXISTS (SELECT 1 FROM json_each(dream_changes.refs) WHERE value NOT IN (SELECT value FROM json_each(?1)))";
    // A question about a reason holds ids only and reads the texts from the notes (reasonReadable): it stays with its decision.
    this.sql.exec(`DELETE FROM dream_changes WHERE action NOT IN ('move', 'import', 'reason') AND ${touching} AND ${staying}`, list);
    this.sql.exec(`UPDATE dream_changes SET scope = ?2 WHERE action NOT IN ('move', 'import', 'reason') AND ${touching}`, list, to);
    this.sql.exec("UPDATE dream_changes SET scope = ?2 WHERE action = 'reason' AND note IN (SELECT value FROM json_each(?1))", list, to);
    this.sql.exec("DELETE FROM links WHERE kind = 'similar' AND src IN (SELECT value FROM json_each(?1)) AND dst NOT IN (SELECT value FROM json_each(?1))", list);
    this.sql.exec("DELETE FROM links WHERE kind = 'similar' AND dst IN (SELECT value FROM json_each(?1)) AND src NOT IN (SELECT value FROM json_each(?1))", list);
    const topics = this.sql.exec("SELECT DISTINCT topic FROM items WHERE id IN (SELECT value FROM json_each(?))", list).toArray().map((r) => String(r.topic));
    this.sql.exec(
      `UPDATE items SET scope = ?2, updated_at = CASE WHEN status = 'superseded' THEN updated_at ELSE ?3 END,
         topic = COALESCE((SELECT k.topic FROM mentions m JOIN map_topics k ON k.scope = ?2 AND k.topic = m.entity_id WHERE m.ref = items.id ORDER BY k.n DESC, k.topic LIMIT 1), '~')
       WHERE id IN (SELECT value FROM json_each(?1))`,
      list, to, now,
    );
    // The names on the old scope's cells came from these notes too.
    renameTopics(this.sql, from, topics, now);
    this.sql.exec("UPDATE deliveries SET scope = ?2 WHERE item_id IN (SELECT value FROM json_each(?1))", list, to);
    const near = this.neighbours();
    for (const id of notes) {
      // The vector index filters by scope: write the new scope there too.
      this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
      if (this.isActive(id)) this.linkSimilar(id, now, near);
    }
    this.settleReasons(reasons, now);
  }

  /** Puts a moved note back in its project, with its conversations unless another moved note still needs them out of it. */
  private async takeBackMove(client: Client, seq: number, move: MoveDetail, notes: string[]): Promise<{ undone: true }> {
    if (!can(client, "write", move.from)) throw new ForbiddenError(move.from);
    const now = Date.now();
    const shelf = agentScope(client.agent);
    this.ctx.storage.transactionSync(() => {
      const kept = new Set(liveMoves(this.sql, seq).flatMap((m) => m.conversations.map((c) => c.id)));
      this.relocate(notes, rollupsOf(this.sql, notes, "profile"), "profile", move.from, now);
      for (const c of move.conversations) if (!kept.has(c.id) && this.episodeScope(c.id) === shelf) this.placeEpisode(c.id, c.home, now);
      for (const a of move.atoms) if (this.atoms.scopeOf(a) === "profile") this.atoms.unrelate(a);
      this.sql.exec("UPDATE atoms SET scope = ? WHERE scope = 'profile' AND id IN (SELECT value FROM json_each(?))", move.from, JSON.stringify(move.atoms));
      this.sql.exec("UPDATE deliveries SET scope = ? WHERE scope = 'profile' AND item_id IN (SELECT value FROM json_each(?))", move.from, JSON.stringify(move.atoms));
      this.sql.exec("UPDATE promotions SET state = 'held', decided_at = NULL WHERE seq IN (SELECT value FROM json_each(?))", JSON.stringify(move.held));
      this.sql.exec("UPDATE dream_changes SET undone_at = ? WHERE seq = ?", now, seq);
      this.audit(client, "dream.undo", { change: seq, action: "move", note: notes[0], to: move.from });
      this.dropOrphanEntities();
      this.dropThoughts();
    });
    await this.kick();
    return { undone: true };
  }

  // ---------------------------------------------------------------- forget

  /**
   * Hard delete of one item, or of an episode with its chunks, its raw copy and the
   * notes that were taken from it alone. An excerpt id removes only that excerpt from
   * search: the conversation it came from still holds the text, so its id is returned.
   * `receipt` names the day recovery copies end; the full receipt comes from `receipt()`.
   * `still` names the notes and atoms that say the same words and stay, because they have another source.
   * With `equal: "delete"` those go too and `also` names them, as far as `mayDropEqual` allows; `still` names the rest.
   */
  async forget(client: Client, id: string, equal: ForgetEqual = forgetEqual(this.env.FORGET_EQUAL)): Promise<Forgotten> {
    this.userId(client);
    if (this.hidden(client, id)) return { deleted: 0 };
    if (isLoopId(id)) return this.forgetLoop(client, id);
    if (isAtomId(id)) {
      // An atom from the extraction and its note are one memory: the note would say it again.
      const note = this.atoms.noteOf(id);
      if (note === null) return this.forgetAtom(client, id, equal);
      const claims = this.atoms.claims([id]);
      const words = this.sql.exec("SELECT content FROM items WHERE id = ?", note).toArray().map((r) => String(r.content));
      // One that was added to an older note goes alone. The note still says it, so the answer names it.
      if (this.atoms.fromBackfill(id)) {
        const { still, also, ...res } = this.forgetAtom(client, id, equal);
        if (also?.includes(note)) return { ...res, also, ...(still ? { still } : {}) };
        const others = still?.filter((s) => s !== note) ?? [];
        return { ...res, note, ...(also ? { also } : {}), ...(others.length ? { still: others } : {}) };
      }
      const { still: _, also: first = [], ...res } = await this.forget(client, note, equal);
      // The atom can outlast its note, so what still says the same is only known after both.
      const said = new Set([...claims, ...words]);
      const rest = this.forgetAtom(client, id, equal);
      const also = [...first, ...(rest.also ?? [])];
      return { ...res, deleted: res.deleted + rest.deleted, ...(also.length ? { also } : {}), ...this.stillSaid(client, said) };
    }
    const episode = this.sql.exec("SELECT scope, r2_key FROM episodes WHERE id = ?", id).toArray()[0];
    const now = Date.now();
    if (episode) {
      if (!can(client, "write", String(episode.scope))) throw new ForbiddenError(String(episode.scope));
      const r2Key = String(episode.r2_key);
      const dropped = nothingDropped();
      let gone = { chunks: 0, atoms: 0 };
      let also: string[] = [];
      this.ctx.storage.transactionSync(() => {
        let chain: [number, number] | null = null;
        gone = this.dropEpisode(client, id, r2Key, now, dropped, (act) => {
          chain = this.chainedForget(() => {
            act();
            if (equal === "delete") also = this.dropEqual(client, [String(episode.scope)], now, dropped);
          });
        });
        this.audit(client, "forget.episode", { id, chunks: gone.chunks, notes: dropped.deleted, chain, ...(gone.atoms ? { atoms: gone.atoms } : {}), ...(also.length ? { also: also.length } : {}), ...this.equalLeft(client, equal, dropped) });
        this.dropOrphanEntities(dropped);
        this.dropThoughts();
      });
      this.afterDrop(dropped, [id]);
      await this.purge(r2Key);
      await this.kick();
      return { deleted: gone.chunks + 1 + dropped.deleted + gone.atoms, ...this.equalSaid(client, equal, also), ...this.stillSaid(client, dropped.said), receipt: this.deletionNotice(id) };
    }
    const item = this.sql.exec("SELECT scope, kind, episode_id FROM items WHERE id = ?", id).toArray()[0];
    if (!item) return { deleted: 0 };
    if (!can(client, "write", String(item.scope))) throw new ForbiddenError(String(item.scope));
    // A merged duplicate is the same fact under another id, and `remember` may have returned
    // exactly that id: forget the note it lives on in, which takes every duplicate with it.
    let target = id;
    for (const seen = new Set([id]); ; seen.add(target)) {
      const up = this.sql
        .exec(
          `SELECT s.id, s.scope FROM items i JOIN links l ON l.src = i.id AND l.dst = i.superseded_by AND l.kind = 'merged_into'
           JOIN items s ON s.id = i.superseded_by WHERE i.id = ? AND i.status = 'superseded'`,
          target,
        )
        .toArray()[0];
      if (!up || seen.has(String(up.id)) || !can(client, "write", String(up.scope))) break;
      target = String(up.id);
    }
    const dropped = nothingDropped();
    let also: string[] = [];
    this.ctx.storage.transactionSync(() => {
      this.atoms.forgetWith([...new Set([id, target])], dropped.said);
      dropped.deleted += this.dropAtomsFrom(client, [...new Set([id, target])], dropped.said);
      const chain = this.chainedForget(() => {
        this.keepWithheld(() => this.dropNote(target, now, dropped));
        if (equal === "delete") also = this.dropEqual(client, [String(item.scope)], now, dropped);
      });
      this.audit(client, "forget.item", { id, chain, ...(also.length ? { also: also.length } : {}), ...this.equalLeft(client, equal, dropped) });
      this.dropOrphanEntities(dropped);
      this.dropThoughts();
    });
    this.afterDrop(dropped);
    await this.kick();
    const receipt = this.deletionNotice(id);
    if (item.kind === "chunk" && item.episode_id) return { deleted: dropped.deleted, episode: String(item.episode_id), receipt };
    return { deleted: dropped.deleted, ...this.equalSaid(client, equal, also), ...this.stillSaid(client, dropped.said), receipt };
  }

  /**
   * Deletes a conversation inside the caller's transaction, with what came from it alone. `chained` runs
   * the part that the receipt covers. The raw copy is left to a job, which the caller can run ahead of.
   */
  private dropEpisode(client: Client, id: string, r2Key: string, now: number, dropped: Dropped, chained: (act: () => void) => void): { chunks: number; atoms: number } {
    const chunks = this.sql.exec("SELECT id FROM items WHERE episode_id = ?", id).toArray().map((r) => String(r.id));
    const worded = wordedOnlyIn(this.sql, id, (scope) => can(client, "write", scope));
    let atoms = this.dropAtomsFrom(client, [id, ...chunks, ...worded.notes], dropped.said);
    for (const w of worded.wordings) atoms += this.atoms.forgetWording(w.note, w.until, dropped.said);
    chained(() => {
      this.dropWorded(worded, now, dropped);
      for (const c of chunks) this.dropDerived(c);
      this.dropDerived(id);
      this.sql.exec("DELETE FROM items WHERE episode_id = ?", id);
      this.sql.exec("DELETE FROM episodes WHERE id = ?", id);
      for (const c of chunks) this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('delete', ?, ?)", c, now);
      // The raw copy goes right after the commit; the job repeats the delete if R2 does not answer.
      this.enqueue("purge", r2Key);
    });
    return { chunks: chunks.length, atoms };
  }

  /** Deletes these notes and earlier wordings inside the caller's transaction, after taking the merges with what stays apart. */
  private dropWorded(w: Worded, now: number, dropped: Dropped): void {
    this.keepWithheld(() => {
      const back = w.splits.filter((s) => this.splitMerge(s, now, dropped)).map((s) => s.child);
      for (const n of [...w.notes, ...w.wordings.map((x) => x.id)]) this.dropNote(n, now, dropped);
      for (const x of w.wordings) this.dropQuotesOf(x, now, dropped);
      if (back.length) this.reasonsTouched(back, now);
    });
  }

  /** Deletes exactly these notes and atoms, whatever else they were taken from. Inside the caller's transaction. */
  private dropExactly(client: Client, notes: string[], atoms: string[], now: number, dropped: Dropped): void {
    const worded = wordedAs(this.sql, notes);
    this.atoms.forgetWith(notes, dropped.said);
    dropped.deleted += this.dropAtomsFrom(client, notes, dropped.said);
    for (const w of worded.wordings) dropped.deleted += this.atoms.forgetWording(w.note, w.until, dropped.said);
    dropped.deleted += this.atoms.forget(atoms, dropped.said);
    this.dropWorded(worded, now, dropped);
  }

  /**
   * Deletes what says the same words as what just went, from any source, and answers its ids. The words of
   * these are not followed any further. Inside the caller's transaction.
   */
  private dropEqual(client: Client, from: string[], now: number, dropped: Dropped): string[] {
    const free = this.equalTo(dropped.said).filter((p) => this.mayDropEqual(client, from, p.scope)).map((p) => p.id);
    if (!free.length) return [];
    const more: Dropped = { ...dropped, deleted: 0, said: new Set() };
    this.dropExactly(client, free.filter((id) => !isAtomId(id)), free.filter(isAtomId), now, more);
    dropped.deleted += more.deleted;
    return free;
  }

  /**
   * Whether the same words may go in this scope when something in `from` was forgotten. The person and an
   * admin decide for the whole memory. An agent's key reaches no further than what it may read and write,
   * never past a wall, and not into another project that is open to a colleague right now.
   */
  private mayDropEqual(client: Client, from: string[], scope: string): boolean {
    if (isOwner(client)) return true;
    if (!can(client, "read", scope) || !can(client, "write", scope)) return false;
    if (from.includes(scope)) return true;
    const wall = (s: string) => this.sql.exec("SELECT wall FROM walls WHERE scope = ? ORDER BY wall", s).toArray().map((r) => String(r.wall)).join("\n");
    if (!from.some((f) => wall(f) === wall(scope))) return false;
    return !this.sql.exec("SELECT 1 FROM guests WHERE scope = ? AND ended_at IS NULL AND ends_at > ? LIMIT 1", scope, Date.now()).toArray().length;
  }

  /** For the activity log: in how many places the same words stay after a key deleted them, also where it may not read. */
  private equalLeft(client: Client, equal: ForgetEqual, dropped: Dropped): { left?: number } {
    const left = equal === "delete" && !isOwner(client) ? this.equalTo(dropped.said).length : 0;
    return left ? { left } : {};
  }

  /** What an answer says about the same words elsewhere, when they were to go too. */
  private equalSaid(client: Client, equal: ForgetEqual, also: string[]): Pick<Forgotten, "also" | "unchecked"> {
    if (equal !== "delete") return {};
    // Not how many there are: that would tell a key what stands in a scope it may not read.
    return { ...(also.length ? { also } : {}), ...(readsEverything(client) ? {} : { unchecked: true as const }) };
  }

  /** Forgets the atoms that were taken from these conversations and notes and from nothing else. */
  private dropAtomsFrom(client: Client, sources: string[], said: Set<string>): number {
    return this.atoms.forget(this.atoms.takeFrom(sources).filter((a) => can(client, "write", this.atoms.scopeOf(a)!)), said);
  }

  private forgetAtom(client: Client, id: string, equal: ForgetEqual): Forgotten {
    const scope = this.atoms.scopeOf(id);
    if (scope === null) return { deleted: 0 };
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    return this.ctx.storage.transactionSync(() => {
      const dropped = nothingDropped();
      dropped.deleted = this.atoms.forget([id], dropped.said);
      let also: string[] = [];
      const chain = equal === "delete" ? this.chainedForget(() => (also = this.dropEqual(client, [scope], Date.now(), dropped))) : null;
      this.audit(client, "forget.item", { id, ...(also.length ? { chain, also: also.length } : {}), ...this.equalLeft(client, equal, dropped) });
      if (also.length) this.dropOrphanEntities(dropped);
      // A dreamer may have been asked how it relates to others.
      this.dropThoughts();
      this.afterDrop(dropped);
      return { deleted: dropped.deleted, ...this.equalSaid(client, equal, also), ...this.stillSaid(client, dropped.said) };
    });
  }

  /** Notes and atoms anywhere that hold the same words as what was just forgotten, with the note each lives on in. */
  private equalTo(said: Set<string>): { id: string; scope: string; into: string | null }[] {
    const forms = new Set([...said].map(claimForm).filter((f) => f !== ""));
    const found = new Map(this.atoms.saying([...forms]).map((a) => [a.id, { scope: a.scope, into: null as string | null }]));
    for (const words of said) {
      // The first words as a phrase find the candidates, and all of them are compared then.
      const start = words.slice(0, 200).replace(/\S+$/, (cut) => (words.length > 200 && cut.length < 200 ? "" : cut));
      for (const r of this.sql
        .exec("SELECT i.id, i.scope, i.content, i.superseded_by FROM items_fts JOIN items i ON i.rowid = items_fts.rowid WHERE items_fts MATCH ? AND i.kind = 'note'", `"${start.replaceAll('"', " ")}"`)
        .toArray()) {
        if (forms.has(claimForm(String(r.content)))) found.set(String(r.id), { scope: String(r.scope), into: r.superseded_by === null ? null : String(r.superseded_by) });
      }
    }
    return [...found].map(([id, f]) => ({ id, ...f }));
  }

  /** The ones among them this client may read. */
  private stillSaid(client: Client, said: Set<string>): { still?: string[] } {
    const found = this.equalTo(said);
    const ids = new Set(found.map((f) => f.id));
    // Of notes that took each other's place the current one is enough: forgetting it takes the others.
    const still = found.filter((f) => can(client, "read", f.scope) && !(f.into !== null && ids.has(f.into))).map((f) => f.id);
    return still.length ? { still } : {};
  }

  // ---------------------------------------------------------------- deletion runs (src/deletion.ts, docs/deletion.md)

  /** Only the person or an admin starts a run: text in a conversation could talk an agent into one. */
  private requireOwner(client: Client): void {
    this.userId(client);
    if (!isOwner(client)) throw new Error("only the person or an admin can start a deletion run");
  }

  /**
   * What a deletion run would do. The run is carried out and rolled back, so the lists are exact.
   * `texts: false` leaves every text out, for an admin.
   */
  async deletionPreview(client: Client, select: Selection, equal: ForgetEqual = forgetEqual(this.env.FORGET_EQUAL), texts = true, limit = RUN_TARGETS): Promise<DryRun | { status: 409; error: string }> {
    this.requireOwner(client);
    const { targets, kept } = find(this.sql, select);
    const now = batch(this.sql, targets, limit);
    let out: RunOutcome | null = null;
    if (now.length) {
      const undo = new Error("dry run");
      try {
        this.chainBeforeRun();
        this.ctx.storage.transactionSync(() => {
          out = this.runTargets(client, now, equal);
          throw undo;
        });
      } catch (e) {
        if (e instanceof RunRefused) return { status: 409, error: e.message };
        if (e !== undo) throw e;
      }
    }
    const { gone, stays, also, hash } = (out as RunOutcome | null) ?? { gone: [], stays: [], also: [], hash: outcomeHash([], equal, [], []) };
    const show = (t: Target, why: Why): Listed[] => {
      const l = describe(this.sql, t, why);
      if (l && !texts) delete l.text;
      return l ? [l] : [];
    };
    const asked = new Set(now.map((t) => t.id));
    const equals = new Set(also);
    const goes = gone.flatMap((t) => show(t, asked.has(t.id) ? "selected" : equals.has(t.id) ? "same_words" : "goes_along"));
    const listed = new Set([...gone.map((t) => t.id), ...stays.map((s) => s.target.id), ...targets.map((t) => t.id)]);
    const { near, byMeaning } = await this.similarTo(select, listed);
    const left = leftovers(this.sql);
    this.audit(client, "forget.preview", { goes: goes.length });
    return {
      hash,
      equal,
      targets: now,
      goes,
      stays: [...stays, ...kept.filter((k) => !listed.has(k.target.id))].flatMap((s) => show(s.target, s.why)),
      similar: near.flatMap((s) => show(s.target, s.why)),
      byMeaning,
      left: targets.length - now.length,
      counts: countsOf(goes),
      leftovers: { merged: left.merged.length, current: left.current.length, unknown: left.unknown.length },
    };
  }

  /**
   * Deletes the list of a dry run, in one transaction. `hash` says what it may delete: when anything else
   * would go or stay by now, or something on the list reads differently, nothing is deleted. A list that is gone already answers its earlier result.
   */
  async deletionRun(client: Client, targets: Target[], equal: ForgetEqual, hash: string): Promise<RunResult | { status: 409; error: string }> {
    this.requireOwner(client);
    const before = this.deletionDone(hash);
    if (before) return { ...before, repeated: true };
    let out: RunOutcome;
    try {
      this.chainBeforeRun();
      out = this.ctx.storage.transactionSync(() => {
        const counts = countsOf(targets.flatMap((t) => describe(this.sql, t, "selected") ?? []));
        const o = this.runTargets(client, targets, equal);
        if (o.hash !== hash) throw new RunRefused("the memory changed since the dry run, so this would delete something else; make a new dry run");
        for (const t of o.gone) if (t.kind !== "conversation" && !targets.some((x) => x.id === t.id)) counts[t.kind] = (counts[t.kind] ?? 0) + 1;
        this.audit(client, "forget.run", { hash, equal, counts, chain: o.chain });
        if (o.gone.some((t) => t.kind === "order")) this.bumpOrders();
        this.dropOrphanEntities(o.dropped);
        this.dropThoughts();
        return o;
      });
    } catch (e) {
      if (e instanceof RunRefused) return { status: 409, error: e.message };
      throw e;
    }
    this.afterDrop(out.dropped, targets.map((t) => t.id));
    for (const key of out.raw.slice(0, PURGE_NOW)) await this.purge(key);
    await this.kick();
    return { ...this.deletionDone(hash)!, repeated: false };
  }

  /** The receipt over everything a deletion run deleted, by its hash. */
  async deletionRunReceipt(client: Client, hash: string): Promise<{ receipt: Receipt } | { status: 404 | 409; error: string }> {
    this.requireOwner(client);
    const run = this.deletionEntry(hash);
    if (!run) return { status: 404, error: "no deletion run with this hash" };
    const last = this.lastDeleted(run.chain);
    if (!last) return { status: 404, error: "the write chain has no entries for what this run deleted" };
    const receipt = this.deletionReceipt(last);
    if (!receipt) return { status: 409, error: `more than ${RECEIPT_MAX_ENTRIES} writes followed on the same day, too many for one receipt` };
    this.audit(client, "receipt", { run: hash });
    return { receipt };
  }

  private deletionEntry(hash: string): { at: number; counts: RunResult["counts"]; chain: [number, number] | null } | null {
    const r = this.sql.exec("SELECT at, detail FROM audit WHERE action = 'forget.run' AND json_extract(detail, '$.hash') = ? ORDER BY seq DESC LIMIT 1", hash).toArray()[0];
    return r ? { at: Number(r.at), ...(JSON.parse(String(r.detail)) as { counts: RunResult["counts"]; chain: [number, number] | null }) } : null;
  }

  private lastDeleted(chain: [number, number] | null): ChainEntry | null {
    const r = chain && this.sql.exec("SELECT seq, at, ref, op, leaf, hash FROM chain WHERE seq BETWEEN ? AND ? AND op = 'delete' ORDER BY seq DESC LIMIT 1", chain[0], chain[1]).toArray()[0];
    return r ? chainEntry(r) : null;
  }

  private deletionDone(hash: string): Omit<RunResult, "repeated"> | null {
    const run = this.deletionEntry(hash);
    if (!run) return null;
    const days = this.recoveryDays();
    const count = (query: string) => Number(this.sql.exec(query).toArray()[0]!.n);
    return {
      hash, deletedAt: iso(run.at), counts: run.counts, recoveryDays: days, recoveryEnds: recoveryEnds(run.at, days), receipt: this.lastDeleted(run.chain) !== null,
      pending: { raw: count("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'purge'"), vectors: count("SELECT COUNT(*) AS n FROM outbox WHERE op = 'delete'") },
    };
  }

  /** Deletes these targets inside the caller's transaction and says what went and what stays because of another source. */
  private runTargets(client: Client, targets: Target[], equal: ForgetEqual): RunOutcome {
    const now = Date.now();
    const dropped = nothingDropped();
    const of = (kind: Target["kind"]) => targets.filter((t) => t.kind === kind).map((t) => t.id);
    const conversations = of("conversation");
    // What was taken from these conversations, to tell what stays of it.
    const taken = this.sql
      .exec("SELECT DISTINCT i.id FROM links l JOIN items i ON i.id = l.src AND +i.kind = 'note' WHERE l.kind = 'derived_from' AND l.dst IN (SELECT value FROM json_each(?))", JSON.stringify(conversations))
      .toArray().map((r) => String(r.id));
    const excerpts = new Set(this.sql.exec("SELECT id FROM items WHERE kind = 'chunk' AND episode_id IN (SELECT value FROM json_each(?))", JSON.stringify(conversations)).toArray().map((r) => String(r.id)));
    const near = this.mergedAround([...taken, ...of("note")]);
    const raw: string[] = [];
    const gone: Target[] = [];
    const scopes = new Set<string>();
    let also: string[] = [];
    // How the ones that are not in the chain read before they go. Of the others the chain has it.
    const states = new Map(targets.map((t) => [`${t.kind}:${t.id}`, stateOf(this.sql, t)]));
    const summaries = () => this.sql.exec("SELECT scope, label FROM blocks").toArray().map((b): Target => ({ kind: "summary", id: `${b.scope}\n${b.label}` }));
    const written = summaries().map((t) => ({ t, state: stateOf(this.sql, t) }));
    const act = () => {
      for (const id of conversations) {
        const e = this.sql.exec("SELECT scope, r2_key FROM episodes WHERE id = ?", id).toArray()[0];
        if (!e) continue;
        scopes.add(String(e.scope));
        raw.push(String(e.r2_key));
        this.dropEpisode(client, id, String(e.r2_key), now, dropped, (act) => act());
      }
      this.dropExactly(client, of("note"), of("claim"), now, dropped);
      for (const kind of ["loop", "summary", "order"] as const) for (const id of of(kind)) if (this.dropPlain(kind, id)) gone.push({ kind, id });
      if (equal === "delete") also = this.dropEqual(client, [...scopes], now, dropped);
    };
    const chain = this.chainedForget(() => this.keepWithheld(act), CHAIN_RUN_BUDGET);
    // What reflection had written about a project goes with any note of it, and is written again from what is left.
    const leftOver = new Set(summaries().map((t) => t.id));
    for (const { t, state } of written) {
      if (leftOver.has(t.id) || gone.some((g) => g.kind === "summary" && g.id === t.id)) continue;
      gone.push(t);
      states.set(`summary:${t.id}`, state);
    }
    if (this.sql.exec("SELECT 1 FROM chain_pending LIMIT 1").toArray().length) throw new RunRefused("this is too much for one run; select less");
    if (chain) {
      for (const r of this.sql.exec("SELECT ref FROM chain WHERE seq BETWEEN ? AND ? AND op = 'delete' ORDER BY seq", chain[0], chain[1]).toArray()) {
        const ref = String(r.ref);
        const id = ref.slice(ref.indexOf(":") + 1);
        // Its last entry before the run changes with every change of the row.
        const read = this.sql.exec("SELECT leaf FROM chain WHERE ref = ? AND seq < ? ORDER BY seq DESC LIMIT 1", ref, chain[0]).toArray()[0];
        states.set(ref, String(read?.leaf ?? ""));
        if (ref.startsWith("episode:")) gone.push({ kind: "conversation", id });
        else if (ref.startsWith("atom:")) gone.push({ kind: "claim", id });
        // An excerpt is one row of its conversation, which is listed itself.
        else if (ref.startsWith("item:") && !excerpts.has(id)) gone.push({ kind: "note", id });
      }
    }
    const stays = new Map<string, RunOutcome["stays"][number]>();
    const stay = (id: string, why: Why) => stays.has(id) || stays.set(id, { target: { kind: isAtomId(id) ? "claim" : "note", id }, why });
    for (const e of this.equalTo(dropped.said)) stay(e.id, "same_words_elsewhere");
    const here = (ids: string[]) => this.sql.exec("SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)).toArray().map((r) => String(r.id));
    const went = new Set(gone.map((g) => g.id));
    for (const id of here(taken)) stay(id, "also_from_elsewhere");
    for (const tree of near) if (tree.some((id) => went.has(id))) for (const id of here(tree)) stay(id, "other_words");
    const all = [...stays.values()];
    const goes = [...refsOf(gone), ...[...states].map(([ref, state]) => `${ref}=${state}`)];
    return { dropped, raw, gone, also, stays: all, chain, hash: outcomeHash(targets, equal, goes, refsOf(all.map((x) => x.target))) };
  }

  /** Brings the chain up to date and keeps that, so a dry run and its run see the same entries. */
  private chainBeforeRun(): void {
    if (!this.ctx.storage.transactionSync(() => this.chainCatchUp(CHAIN_RUN_BUDGET))) throw new RunRefused("earlier writes are still being written to the chain; try again in a minute");
  }

  /** The notes merged with each of these, one list per tree. */
  private mergedAround(notes: string[]): string[][] {
    const out: string[][] = [];
    for (const top of new Set(notes.map((n) => topOf(this.sql, n)))) {
      const tree = [top];
      for (let i = 0; i < tree.length; i++) {
        for (const r of this.sql.exec("SELECT l.src FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND l.kind = 'merged_into' AND i.status = 'superseded' AND i.superseded_by = l.dst", tree[i]!).toArray()) {
          if (!tree.includes(String(r.src))) tree.push(String(r.src));
        }
      }
      if (tree.length > 1) out.push(tree);
    }
    return out;
  }

  /** Deletes a loop, a summary or a standing order. False when it was not there. */
  private dropPlain(kind: "loop" | "summary" | "order", id: string): boolean {
    if (kind === "summary") {
      const [scope, label] = id.split("\n");
      return this.dropBlock(scope!, label ?? "");
    }
    if (kind === "order") {
      this.sql.exec("DELETE FROM order_strikes WHERE order_id = ?", id);
      return this.sql.exec("DELETE FROM orders WHERE id = ? RETURNING id", id).toArray().length > 0;
    }
    this.dropJournalOf(id);
    return this.sql.exec("DELETE FROM loops WHERE id = ? RETURNING id", id).toArray().length > 0;
  }

  /** What may be meant too: close by meaning, or with a longer form of the word. Only offered. */
  private async similarTo(select: Selection, listed: Set<string>): Promise<{ near: { target: Target; why: Why }[]; byMeaning: boolean }> {
    const words = select.text ?? select.name;
    if (words === undefined) return { near: [], byMeaning: true };
    const out = new Map<string, Why>();
    for (const id of longerWords(this.sql, words)) if (!listed.has(id)) out.set(id, "longer_word");
    let near: string[] | null = null;
    try {
      const [vector] = await this.embed([words], "search");
      const scopes = select.scope === undefined ? this.sql.exec("SELECT DISTINCT scope FROM items").toArray().map((r) => String(r.scope)) : [select.scope];
      near = vector ? await this.vectorSearch(this.meta("user_id")!, vector, scopes) : null;
    } catch {
      // Without a model the dry run still stands, and says that this part is missing.
    }
    for (const r of this.sql.exec("SELECT x.value AS id, i.kind, i.episode_id FROM json_each(?) x JOIN items i ON i.id = x.value ORDER BY x.key", JSON.stringify(near ?? [])).toArray()) {
      const id = String(r.kind === "chunk" ? r.episode_id : r.id);
      if (!listed.has(id) && !out.has(id)) out.set(id, "similar");
    }
    const kind = (id: string) => (this.sql.exec("SELECT 1 FROM episodes WHERE id = ?", id).toArray().length ? "conversation" : "note");
    return { near: [...out].slice(0, SIMILAR_SHOWN).map(([id, why]) => ({ target: { kind: kind(id), id }, why })), byMeaning: near !== null };
  }

  /** Merged notes that have no conversation of their own any more (src/forget.ts). Ids only; changes nothing. */
  forgetLeftovers(client: Client): Leftovers {
    this.userId(client);
    return leftovers(this.sql);
  }

  /**
   * Takes a merge of dreaming apart, inside the transaction of a forget: one of the two notes goes and
   * the other stays, each with what is its own. True when the merged note is the one that stays.
   */
  private splitMerge(s: Split, now: number, out: Dropped): boolean {
    const top = this.sql.exec("SELECT status, superseded_by FROM items WHERE id = ?", s.top).toArray()[0]!;
    this.unmerge(s.row, s.top, now);
    if (!s.stays) return false;
    if (top.status === "superseded" && top.superseded_by != null) {
      // What the two said was replaced since, so the note does not come back as current.
      this.supersede(s.child, String(top.superseded_by), now);
      return false;
    }
    this.sql.exec("UPDATE items SET status = 'active', superseded_by = NULL, valid_to = own_end, own_end = NULL, expired_at = NULL, updated_at = ? WHERE id = ?", now, s.child);
    this.setMeta("rollups_due", "1");
    this.rescore(s.child, now);
    this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", s.child, now);
    out.revived.push(s.child);
    for (const from of s.gone) this.replacedInstead(from, s.child);
    return true;
  }

  /** What `from` had replaced is replaced by `to` from now on, which says the same. Merged notes and earlier wordings go with `from`. */
  private replacedInstead(from: string, to: string): void {
    const start = (id: string) => {
      const at = this.sql.exec("SELECT valid_from FROM items WHERE id = ?", id).toArray()[0]?.valid_from;
      return at == null ? null : Number(at);
    };
    for (const p of this.sql
      .exec(
        `SELECT id, valid_from, valid_to, own_end, expired_at, updated_at FROM items p WHERE superseded_by = ?1 AND status = 'superseded'
           AND NOT EXISTS (SELECT 1 FROM links l WHERE (l.src = p.id AND l.dst = ?1 AND l.kind = 'merged_into') OR (l.src = ?1 AND l.dst = p.id AND l.kind = 'reworded_from'))`,
        from,
      )
      .toArray()) {
      const begun = p.valid_from == null ? null : Number(p.valid_from);
      const ended = Number(p.expired_at ?? p.updated_at);
      // The end moves along with the replacement, and never past an end date the fact had on its own. What was never true has none.
      const end = p.valid_to == null ? null : earlierEnd(p.own_end == null ? null : Number(p.own_end), closeValidity(begun, start(to), ended));
      this.sql.exec("UPDATE items SET superseded_by = ?, valid_to = ? WHERE id = ?", to, end, p.id!);
      this.link(to, String(p.id), "supersedes", 1, ended);
    }
  }

  /** Gives a merged note back what the merge moved, from `top`, the note that holds it now. Its status is left to the caller. */
  private unmerge(c: MergeRow, top: string, now: number): void {
    const note = String(c.note);
    const other = String(c.other);
    const d = JSON.parse(String(c.detail)) as { trust?: [string, string]; mentions?: string[]; links?: [string, string][]; reasons?: string[] };
    this.sql.exec("DELETE FROM links WHERE src = ? AND dst = ? AND kind = 'merged_into'", note, other);
    const { confirmations } = this.sql.exec("SELECT confirmations FROM items WHERE id = ?", note).toArray()[0]!;
    // The trust the merge gave the kept note goes back, unless it was raised again since. The same for the notes that one was merged into.
    type Moved = { id: string; seq: number; trust?: [string, string]; mentions?: string[]; links?: [string, string][]; reasons?: string[] };
    const chain: Moved[] = [];
    let trust = d.trust;
    for (let at: string | null = other; at !== null; ) {
      this.sql.exec(
        "UPDATE items SET confirmations = MAX(1, confirmations - ?), trust = CASE WHEN trust = ? THEN ? ELSE trust END, updated_at = ? WHERE id = ?",
        confirmations!, trust?.[1] ?? "", trust?.[0] ?? "", now, at,
      );
      this.rescore(at, now);
      if (at === top) break;
      const up: MergeRow | undefined = this.sql.exec("SELECT i.trust, i.superseded_by, c.seq, c.detail FROM items i LEFT JOIN dream_changes c ON c.note = i.id AND c.other = i.superseded_by AND c.action = 'merge' AND c.state = 'done' AND c.undone_at IS NULL WHERE i.id = ? ORDER BY c.seq DESC LIMIT 1", at).toArray()[0];
      // A merge nobody journalled lists nothing: then everything counts as moved on.
      const moved = up?.detail == null ? null : (JSON.parse(String(up.detail)) as Omit<Moved, "id" | "seq">);
      if (moved) chain.push({ ...moved, id: at, seq: Number(up!.seq) });
      const was = moved?.trust;
      trust = was && [(TRUST_RANK[was[0]] ?? 0) >= (TRUST_RANK[String(up!.trust)] ?? 0) ? was[0] : String(up!.trust), was[1]];
      at = up?.superseded_by == null ? null : String(up.superseded_by);
    }
    // A later merge moved on only what its kept note did not have yet. The rest stayed where it was, and what the kept note has is its own.
    const take = <K extends "mentions" | "links" | "reasons">(kind: K, one: NonNullable<Moved[K]>[number]): string => {
      const key = JSON.stringify(one);
      for (const m of chain) {
        const list = (m[kind] ?? []) as unknown[];
        const at = list.findIndex((x) => JSON.stringify(x) === key);
        if (at < 0) return m.id;
        // That merge does not hold it any more, so neither a later forget nor an undo counts it there.
        list.splice(at, 1);
      }
      return top;
    };
    for (const e of d.mentions ?? []) this.sql.exec("UPDATE OR IGNORE mentions SET ref = ? WHERE ref = ? AND entity_id = ?", note, take("mentions", e), e);
    for (const l of d.links ?? []) this.sql.exec("UPDATE OR IGNORE links SET src = ? WHERE src = ? AND dst = ? AND kind = ?", note, take("links", l), l[0], l[1]);
    for (const r of d.reasons ?? []) this.sql.exec("UPDATE OR IGNORE links SET dst = ? WHERE dst = ? AND src = ? AND kind = 'supports'", note, take("reasons", r), r);
    for (const { id: _, seq, ...detail } of chain) this.sql.exec("UPDATE dream_changes SET detail = ? WHERE seq = ?", JSON.stringify(detail), seq);
  }

  /**
   * Deletes one item inside the caller's transaction, with everything that would bring it back:
   * its merged duplicates (the same text under another id), earlier wordings of it and the
   * rollups that quote it.
   * Earlier versions it replaced move on to its own newer version; only when it was the
   * current one do they become current again.
   */
  private dropNote(id: string, now: number, out: Dropped): void {
    const row = this.sql.exec("SELECT status, superseded_by FROM items WHERE id = ?", id).toArray()[0];
    if (!row) return;
    const doomed = [id];
    for (let i = 0; i < doomed.length; i++) {
      const duplicates = this.sql
        .exec(
          `SELECT i.id FROM items i WHERE i.superseded_by = ? AND i.status = 'superseded' AND EXISTS (
             SELECT 1 FROM links l WHERE (l.src = i.id AND l.dst = i.superseded_by AND l.kind = 'merged_into')
                OR (l.src = i.superseded_by AND l.dst = i.id AND l.kind = 'reworded_from'))`,
          doomed[i]!,
        )
        .toArray();
      for (const d of duplicates) if (!doomed.includes(String(d.id))) doomed.push(String(d.id));
    }
    // Not counted: a note and the atom beside it are one memory.
    this.atoms.forgetWith(doomed, out.said);
    const gone = JSON.stringify(doomed);
    for (const w of this.sql.exec("SELECT content FROM items WHERE +kind = 'note' AND id IN (SELECT value FROM json_each(?))", gone).toArray()) out.said.add(String(w.content));
    const next =
      row.status === "superseded" && row.superseded_by && this.sql.exec("SELECT 1 FROM items WHERE id = ?", String(row.superseded_by)).toArray().length
        ? String(row.superseded_by)
        : null;
    const earlier = this.sql
      .exec(
        `SELECT p.id FROM items p WHERE p.status = 'superseded' AND p.superseded_by IN (SELECT value FROM json_each(?)) AND p.id NOT IN (SELECT value FROM json_each(?))`,
        gone, gone,
      )
      .toArray();
    const sources = new Set<string>();
    for (const d of doomed) {
      for (const l of this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from'", d).toArray()) if (!out.sources.has(String(l.dst))) sources.add(String(l.dst));
    }
    // Fact keys hold the note's wording on its source excerpts: drop them, they are rebuilt from the notes that stay.
    for (const ep of sources) {
      out.sources.add(ep);
      this.sql.exec("DELETE FROM chunk_keys WHERE rowid IN (SELECT rowid FROM items WHERE episode_id = ? AND +kind = 'chunk')", ep);
    }
    this.markPlaces(doomed, out);
    const reasons: ReasonEffects = { lost: this.decisionsLosing(doomed), changed: new Set(earlier.map((p) => String(p.id))) };
    for (const d of doomed) {
      // Rollups quote the note: they go with it, including earlier versions.
      this.dropRollupsOf(d, now, reasons);
      this.dropDerived(d);
      this.dropJournalOf(d);
    }
    this.dropDigestsIn(this.sql.exec("SELECT DISTINCT scope FROM items WHERE +kind = 'note' AND id IN (SELECT value FROM json_each(?))", gone).toArray().map((r) => String(r.scope)));
    for (const p of earlier) {
      const pid = String(p.id);
      if (next) {
        this.sql.exec("UPDATE items SET superseded_by = ? WHERE id = ?", next, pid);
        this.link(next, pid, "supersedes", 1, now);
        continue;
      }
      // The end the replacement gave the fact is lifted; an end date the fact had on its own counts again.
      this.sql.exec("UPDATE items SET status = 'active', superseded_by = NULL, valid_to = own_end, own_end = NULL, expired_at = NULL WHERE id = ?", pid);
      this.setMeta("rollups_due", "1");
      out.revived.push(pid);
    }
    for (const d of doomed) {
      this.sql.exec("DELETE FROM items WHERE id = ?", d);
      this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('delete', ?, ?)", d, now);
    }
    this.settleReasons(reasons, now);
    out.deleted += doomed.length;
  }

  /** Rebuilds the fact keys a delete touched. `skip` are conversations that were deleted with it. */
  private afterDrop(dropped: Dropped, skip: string[] = []): void {
    for (const ep of dropped.sources) if (!skip.includes(ep)) this.rebuildFactKeys(ep);
    if (dropped.revived.length) this.ctx.storage.transactionSync(() => dropped.revived.forEach((r) => this.refreshFactKeys(r)));
  }

  /** Deletes a raw conversation from R2. On failure its `purge` job stays queued and repeats the delete. */
  private async purge(r2Key: string): Promise<void> {
    try {
      await this.env.EPISODES.delete(r2Key);
      this.sql.exec("DELETE FROM jobs WHERE kind = 'purge' AND ref = ?", r2Key);
    } catch (err) {
      console.error("raw copy not deleted yet, will retry", String(err));
    }
  }

  /** Everything the person owns, page by page, for export. */
  exportPage(client: Client, after = "", limit = 500) {
    this.userId(client);
    const items = this.sql
      .exec("SELECT * FROM items WHERE id > ? ORDER BY id LIMIT ?", after, Math.min(limit, 1000))
      .toArray()
      .map((r) => this.item(r));
    const next = items.length ? items[items.length - 1]!.id : null;
    const blocks = after === "" ? this.sql.exec("SELECT * FROM blocks").toArray().map(toBlock) : [];
    const versions = after === "" ? this.sql.exec("SELECT * FROM block_versions ORDER BY scope, label, version DESC").toArray().map(toBlockVersion) : [];
    const loops = after === "" ? this.sql.exec("SELECT * FROM loops ORDER BY created_at").toArray().map(toLoop) : [];
    // Only what this client may read, e.g. another agent's private scope stays out.
    const readableLoops = loops.filter((l) => can(client, "read", l.scope));
    // Walls and standing orders come with the first page. Raw conversations and the audit log are
    // sections of their own (exportSection), since they grow without bound.
    const walls = after === "" ? Object.entries(this.walls()).map(([name, scopes]) => ({ name, scopes: scopes.filter((s) => can(client, "read", s)) })).filter((w) => w.scopes.length) : [];
    const orders = after === "" ? this.sql.exec("SELECT * FROM orders ORDER BY created_at").toArray().map(toOrder).filter((o) => can(client, "read", o.scope)) : [];
    if (after === "") this.audit(client, "export", { section: "memory" });
    return {
      items: items.filter((i) => can(client, "read", i.scope)),
      blocks: blocks.filter((b) => can(client, "read", b.scope)),
      blockVersions: versions.filter((v) => can(client, "read", v.scope)),
      ...(readableLoops.length ? { loops: readableLoops } : {}),
      ...(walls.length ? { walls } : {}),
      ...(orders.length ? { orders } : {}),
      next,
    };
  }

  /**
   * The parts of an export that exportPage leaves out, page by page: `conversations` are the raw
   * conversations as they were saved, `audit` is this memory's own log, `links` the typed edges
   * between notes and conversations, `dreams` the dream journal, `ledger` which connector was
   * given which memory and `atoms` the claims with typed fields (docs/atoms.md). `after` is the `next` of the page before.
   */
  async exportSection(client: Client, section: ExportSection, after = "", limit?: number) {
    this.userId(client);
    const size = (fallback: number, max: number) => Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit!) : fallback, 1), max);
    if (after === "") this.audit(client, "export", { section });
    if (section === "chain") {
      // Hashes, refs and times only: what an offline check of the chain needs, and no memory text.
      const rows = this.sql.exec("SELECT seq, at, ref, op, leaf, hash FROM chain WHERE seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, size(1000, CHAIN_PAGE)).toArray();
      return {
        chain: rows.map(chainEntry),
        ...(after === "" ? { seals: this.chainSeals() } : {}),
        next: rows.length ? String(rows[rows.length - 1]!.seq) : null,
      };
    }
    if (section === "atoms") {
      const page = this.atoms.page(Number(after) || 0, size(500, 2000), (s) => can(client, "read", s));
      return { atoms: page.atoms, ...(after === "" ? { registries: this.atoms.registries() } : {}), next: page.next };
    }
    if (section === "links") {
      // A link leaves only when the client may read both ends; an end that no longer exists counts as unreadable.
      const rows = this.sql
        .exec(
          `SELECT l.rowid AS rid, l.src, l.dst, l.kind, l.weight, l.created_at,
                  COALESCE(si.scope, se.scope) AS src_scope, COALESCE(di.scope, de.scope) AS dst_scope
           FROM links l
           LEFT JOIN items si ON si.id = l.src LEFT JOIN episodes se ON se.id = l.src
           LEFT JOIN items di ON di.id = l.dst LEFT JOIN episodes de ON de.id = l.dst
           WHERE l.rowid > ? ORDER BY l.rowid LIMIT ?`,
          Number(after) || 0,
          size(1000, 5000),
        )
        .toArray();
      return {
        links: rows
          .filter((r) => r.src_scope != null && r.dst_scope != null && can(client, "read", String(r.src_scope)) && can(client, "read", String(r.dst_scope)))
          .map((r) => ({ src: String(r.src), dst: String(r.dst), kind: String(r.kind), weight: Number(r.weight), at: iso(r.created_at) })),
        next: rows.length ? String(rows[rows.length - 1]!.rid) : null,
      };
    }
    if (section === "dreams") {
      const rows = this.sql.exec("SELECT * FROM dream_changes WHERE seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, size(500, 2000)).toArray();
      return {
        dreams: rows
          .filter((r) => can(client, "read", String(r.scope)) && this.reasonReadable(client, r))
          // What the person set aside on their checklist is for them alone, not for their agents.
          .filter((r) => r.action !== CHECKLIST || client.id.startsWith("web:"))
          .map((r) => ({
            seq: Number(r.seq), at: iso(r.at), run: r.run == null ? null : Number(r.run), action: String(r.action) as DreamAction,
            state: String(r.state), note: String(r.note), other: r.other == null ? null : String(r.other), scope: String(r.scope),
            reason: r.reason == null ? null : String(r.reason), model: r.model == null ? null : String(r.model),
            detail: JSON.parse(String(r.detail)) as unknown, refs: JSON.parse(String(r.refs)) as string[],
            undoneAt: r.undone_at == null ? null : iso(r.undone_at),
          })),
        next: rows.length ? String(rows[rows.length - 1]!.seq) : null,
      };
    }
    if (section === "ledger") {
      // deliveries has no rowid: the cursor is the last row's key, as JSON [item, client].
      let key: [string, string] = ["", ""];
      try {
        const k = JSON.parse(after) as unknown;
        if (Array.isArray(k) && k.length === 2) key = [String(k[0]), String(k[1])];
      } catch {
        // "" or a broken cursor starts at the beginning.
      }
      const rows = this.sql
        .exec("SELECT * FROM deliveries WHERE (item_id, client_id) > (?, ?) ORDER BY item_id, client_id LIMIT ?", key[0], key[1], size(1000, 5000))
        .toArray();
      const last = rows[rows.length - 1];
      return {
        ledger: rows
          .filter((r) => can(client, "read", String(r.scope)))
          .map((r) => ({
            item: String(r.item_id), client: String(r.client_id), agent: String(r.agent), provider: String(r.provider), scope: String(r.scope),
            firstAt: iso(r.first_at), lastAt: iso(r.last_at), times: Number(r.times), correctedAt: r.corrected_at == null ? null : iso(r.corrected_at),
          })),
        next: last ? JSON.stringify([String(last.item_id), String(last.client_id)]) : null,
      };
    }
    if (section === "audit") {
      const rows = this.sql.exec("SELECT seq, at, client_id, action, detail FROM audit WHERE seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, size(500, 2000)).toArray();
      return {
        audit: rows.map((r) => ({ seq: Number(r.seq), at: iso(r.at), client: String(r.client_id), action: String(r.action), detail: r.detail ? JSON.parse(String(r.detail)) : null })),
        next: rows.length ? String(rows[rows.length - 1]!.seq) : null,
      };
    }
    const rows = this.sql.exec("SELECT * FROM episodes WHERE id > ? ORDER BY id LIMIT ?", after, size(20, 50)).toArray();
    const conversations = [];
    // Raw copies load whole and cross RPC (32 MiB cap): a page also ends once it holds about
    // EXPORT_PAGE_CHARS characters of conversation, but always carries at least one.
    let chars = 0;
    let last: string | null = null;
    for (const r of rows) {
      if (conversations.length && chars + Number(r.chars) > EXPORT_PAGE_CHARS) break;
      last = String(r.id);
      if (!can(client, "read", String(r.scope))) continue;
      chars += Number(r.chars);
      const obj = await this.env.EPISODES.get(String(r.r2_key));
      conversations.push({
        id: String(r.id),
        scope: String(r.scope),
        sessionId: r.session_id === null ? null : String(r.session_id),
        client: String(r.client_id),
        agent: String(r.agent),
        provider: String(r.provider),
        model: r.model === null ? null : String(r.model),
        at: iso(r.t_event),
        createdAt: iso(r.created_at),
        chars: Number(r.chars),
        // null when the raw copy is gone from storage; the row and its excerpts are still exported.
        raw: obj ? await obj.json() : null,
      });
    }
    return { conversations, next: last };
  }

  stats(client: Client) {
    this.userId(client);
    const one = (q: string) => Number(this.sql.exec(q).toArray()[0]?.n ?? 0);
    return {
      episodes: one("SELECT COUNT(*) AS n FROM episodes"),
      items: one("SELECT COUNT(*) AS n FROM items"),
      notes: one("SELECT COUNT(*) AS n FROM items WHERE kind = 'note'"),
      blocks: one("SELECT COUNT(*) AS n FROM blocks"),
      // Deletes are always retried; an upsert that failed too often waits for the next requeue.
      // (8 is the number of tries the outbox gives a row before it sets it aside.)
      pendingVectors: one("SELECT COUNT(*) AS n FROM outbox WHERE attempts < 8 OR op = 'delete'"),
      stalledVectors: one("SELECT COUNT(*) AS n FROM outbox WHERE attempts >= 8 AND op = 'upsert'"),
      disputed: one("SELECT COUNT(*) AS n FROM items WHERE status = 'disputed'"),
      superseded: one("SELECT COUNT(*) AS n FROM items WHERE status = 'superseded'"),
      archived: one("SELECT COUNT(*) AS n FROM items WHERE status = 'archived'"),
      entities: one("SELECT COUNT(*) AS n FROM entities"),
      links: one("SELECT COUNT(*) AS n FROM links"),
      pendingJobs: one("SELECT COUNT(*) AS n FROM jobs WHERE attempts < " + MAX_JOB_ATTEMPTS),
      // Jobs that failed on every try. They stay in the table with their last error.
      failedJobs: one("SELECT COUNT(*) AS n FROM jobs WHERE attempts >= " + MAX_JOB_ATTEMPTS),
      lastReflection: this.meta("last_reflection_at"),
      bytes: this.ctx.storage.sql.databaseSize,
      // Also without dreaming: a changed reason is asked about with no model at all.
      questions: this.openQuestions(),
      ...(this.atomsOn ? { atoms: one("SELECT COUNT(*) AS n FROM atoms WHERE state = 'active'") } : {}),
      ...(this.modelsOff ? { modelsOff: true } : {}),
      ...((limited) => (limited ? { limited } : {}))(this.limitStats()),
      ...(this.dreamingOn ? { dreaming: this.dreamingStats() } : {}),
      ...(this.dreamers === "off" ? {} : { compute: this.computeStats() }),
    };
  }

  /** Counts for a connection that may read some projects only: nothing about the others, not even how much there is. */
  scopeStats(client: Client) {
    const list = JSON.stringify(this.scopes(client));
    const count = (table: string, where = "1") => Number(this.sql.exec(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where} AND scope IN (SELECT value FROM json_each(?))`, list).toArray()[0]?.n ?? 0);
    return {
      episodes: count("episodes"),
      items: count("items"),
      notes: count("items", "kind = 'note'"),
      blocks: count("blocks"),
      disputed: count("items", "status = 'disputed'"),
      superseded: count("items", "status = 'superseded'"),
      archived: count("items", "status = 'archived'"),
      ...(this.atomsOn ? { atoms: count("atoms", "state = 'active'") } : {}),
    };
  }

  // ------------------------------------------------------------ explorer

  /** Nodes and edges for the memory explorer: notes, episodes and the entities they mention. */
  graph(client: Client, scopes: string[], limit = 900, at: MapTime = {}): { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
    this.userId(client);
    if (scopes.length === 0) return { nodes: [], edges: [], truncated: false };
    const scopeJson = JSON.stringify(scopes);
    const noteLimit = Math.min(Math.max(limit, 50), 2000);
    const notes = this.sql
      .exec(
        // The choice comes first, so the state then is only worked out for the notes that are drawn.
        `SELECT ${noteColumns(at, "?3")} FROM items WHERE id IN (
           SELECT id FROM items WHERE kind = 'note' AND ${onMap(at, "?3")} AND scope IN (SELECT value FROM json_each(?1))
           ORDER BY importance DESC, t_event DESC LIMIT ?2)
         ORDER BY importance DESC, t_event DESC`,
        scopeJson,
        noteLimit + 1,
        ...timeArg(at),
      )
      .toArray()
      // Without its place: this map finds its topics in the links.
      .map(({ topic: _, ...n }) => n);
    const truncated = notes.length > noteLimit;
    const episodes = this.sql
      .exec(
        `SELECT id, scope, agent, provider, t_event, preview, chars FROM episodes
         WHERE scope IN (SELECT value FROM json_each(?1)) AND ${heldThen(at, "?3")} ORDER BY t_event DESC LIMIT ?2`,
        scopeJson,
        Math.round(noteLimit / 3),
        ...(at.asOf ? [at.asOf.at] : []),
      )
      .toArray();
    return this.graphOf(notes.slice(0, noteLimit), episodes, truncated, at);
  }

  /** A row of `noteColumns` as a node of the explorer. */
  private noteNode(n: Record<string, SqlStorageValue>, { asOf, since }: MapTime, floor?: Floor): GraphNode {
    return {
      id: String(n.id), type: "note", label: String(n.content).slice(0, 220), scope: String(n.scope), kind: String(n.note_kind ?? "note"),
      trust: String(n.trust), status: String(n.status), importance: Number(n.importance), agent: String(n.agent),
      provider: String(n.provider), t: iso(n.t_event), weight: Number(n.confirmations),
      dreamed_at: n.dreamed_at == null || (asOf && Number(n.dreamed_at) > asOf.at) ? null : iso(n.dreamed_at),
      ...(n.topic == null ? {} : { topic: String(n.topic) }),
      ...(floor ? { floor } : {}),
      said_by: saidBy(n),
      ...(since === undefined ? {} : { changed: Number(n.changed) === 1 }),
    };
  }

  /**
   * The graph of these notes and conversations: them, the things they mention, and the links between all of it.
   * For a past day a thing weighs as much as these notes mention it, and links found later are left out.
   */
  private graphOf(notes: Record<string, SqlStorageValue>[], episodes: Record<string, SqlStorageValue>[], truncated: boolean, { asOf, since }: MapTime = {}): { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
    // Only the scopes and topics with a summary among these notes are read for their floors.
    const rolled = notes.filter((n) => n.origin === "reflection");
    const floors = rolled.length
      ? floorsOf(this.sql, [...new Set(rolled.map((n) => String(n.scope)))], { asOf, since }, rolled.some((n) => n.topic == null) ? undefined : [...new Set(rolled.map((n) => String(n.topic)))])
      : new Map<string, Floor>();
    const nodes = notes.map((n) => this.noteNode(n, { asOf, since }, floors.get(String(n.id))));
    for (const e of episodes) {
      nodes.push({
        id: String(e.id), type: "episode", label: String(e.preview).slice(0, 220), scope: String(e.scope), kind: "episode",
        trust: null, status: null, importance: 0.3, agent: String(e.agent), provider: String(e.provider), t: iso(e.t_event),
        weight: Number(e.chars), ...(e.topic == null ? {} : { topic: String(e.topic) }),
      });
    }
    const ids = JSON.stringify(nodes.map((n) => n.id));
    // Who mentions what, among the ids in ?1. An earlier wording has no mentions of its own: they went to the note
    // that took its place. The joins are in this order so that both parts read by id.
    const mentions = `SELECT ref, entity_id FROM mentions WHERE ref IN (SELECT value FROM json_each(?1))${
      asOf
        ? ` UNION ALL
          SELECT i.id, n.entity_id FROM json_each(?1) j CROSS JOIN items i ON i.id = j.value CROSS JOIN mentions n ON n.ref = i.superseded_by
          WHERE ${FOLLOWS("i")} AND NOT EXISTS (SELECT 1 FROM mentions o WHERE o.ref = i.id)`
        : ""
    }`;
    const entities = this.sql
      .exec(
        `SELECT e.id, e.name, e.type, e.mentions, e.last_seen, COUNT(*) AS visible FROM (${mentions}) m JOIN entities e ON e.id = m.entity_id
         GROUP BY e.id ORDER BY visible DESC LIMIT 300`,
        ids,
      )
      .toArray();
    for (const e of entities) {
      const mentioned = Number(asOf ? e.visible : e.mentions);
      nodes.push({
        id: String(e.id), type: "entity", label: String(e.name), scope: null, kind: String(e.type), trust: null, status: null,
        importance: Math.min(1, 0.3 + Math.log2(1 + mentioned) / 6), agent: null, provider: null, t: asOf ? null : iso(e.last_seen),
        weight: mentioned,
      });
    }
    const all = JSON.stringify(nodes.map((n) => n.id));
    // The `+` keeps SQLite on the first index: by the second, a thing that many notes mention is read in full.
    const edges: GraphEdge[] = this.sql
      .exec(
        `SELECT src, dst, kind, weight FROM links
         WHERE src IN (SELECT value FROM json_each(?1)) AND +dst IN (SELECT value FROM json_each(?1))${asOf?.clock === "known" ? " AND created_at <= ?2" : ""}`,
        all,
        ...(asOf?.clock === "known" ? [asOf.at] : []),
      )
      .toArray()
      .map((l) => ({ source: String(l.src), target: String(l.dst), kind: String(l.kind), weight: Number(l.weight) }));
    for (const m of this.sql
      .exec(
        `SELECT ref, entity_id FROM (${mentions}) WHERE +entity_id IN (SELECT value FROM json_each(?1))`,
        all,
      )
      .toArray()) {
      edges.push({ source: String(m.ref), target: String(m.entity_id), kind: "mentions", weight: 0.5 });
    }
    return { nodes, edges, truncated };
  }

  /** The map's cells of the given scopes with their counts (src/map.ts). Its size does not grow with the notes. */
  map(client: Client, scopes: string[], at: MapTime = {}) {
    this.userId(client);
    const readable = scopes.filter((s) => can(client, "read", s));
    const first = { known: firstDay(this.sql, readable, "known"), true: firstDay(this.sql, readable, "true") };
    const cells = at.asOf ? mapCellsAsOf(this.sql, readable, at.asOf) : mapCells(this.sql, readable);
    if (at.since !== undefined) markChanged(this.sql, cells, readable, at.since);
    const named = addFloors(this.sql, cells, readable, at);
    const statements = named.length
      ? this.sql
          .exec(`SELECT ${noteColumns(at, "?2")} FROM items WHERE id IN (SELECT value FROM json_each(?1))`, JSON.stringify(named), ...timeArg(at))
          .toArray()
          .map((n) => this.noteNode(n, at, "statement"))
      : [];
    return {
      cells, statements, first,
      ...(at.asOf ? { asOf: iso(at.asOf.at), clock: at.asOf.clock } : {}),
      ...(at.since === undefined ? {} : { since: iso(at.since) }),
    };
  }

  /**
   * What runs below ground: things that notes on several topics mention, with their stops (src/floors.ts).
   * On a very large memory that takes about half a second, so other requests get their turn between its parts.
   */
  async mapLines(client: Client, scopes: string[], at: MapTime = {}) {
    this.userId(client);
    const work = mapLines(this.sql, scopes.filter((s) => can(client, "read", s)), at);
    for (;;) {
      const part = work.next();
      if (part.done) return part.value;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /** Keeps where the explorer drew the scopes the first time (src/map.ts). */
  mapPlace(client: Client, scopes: string[], sites: Record<string, unknown>): number {
    this.userId(client);
    return placeScopes(this.sql, scopes.filter((s) => can(client, "write", s)), sites);
  }

  /** What the map draws of one opened scope: a share of every topic's notes, with their links (src/map.ts). */
  mapDistrict(client: Client, scope: string, limit?: number, at: MapTime = {}) {
    this.userId(client);
    if (!can(client, "read", scope)) return null;
    const { notes, episodes, truncated } = districtRows(this.sql, scope, limit, at);
    return this.graphOf(notes, episodes, truncated, at);
  }

  /** Notes and conversations by id, each with the topic it stands on: search hits and links that point at the map. */
  mapNodes(client: Client, scopes: string[], ids: string[], at: MapTime = {}) {
    this.userId(client);
    const { notes, episodes } = nodeRows(this.sql, scopes.filter((s) => can(client, "read", s)), ids, at);
    return this.graphOf(notes, episodes, false, at);
  }

  /** One page of the notes of a topic or building, newest first. */
  mapNotes(client: Client, scopes: string[], cell: string, cursor?: string, limit?: number, at: MapTime = {}) {
    this.userId(client);
    return cellNotes(this.sql, cell, scopes.filter((s) => can(client, "read", s)), { cursor, limit, ...at }) ?? null;
  }

  /** How many claims stand where, by one field (src/atom-counts.ts). Without a field, one that is in use. */
  async mapFields(client: Client, scopes: string[], field?: string) {
    this.userId(client);
    const readable = this.atomsOn ? scopes.filter((s) => can(client, "read", s)) : [];
    const { registry } = await loadRegistry(this.env);
    return new AtomCounts(this.sql, registry).count(readable, field);
  }

  /** The claims behind one of those numbers. */
  async mapClaims(client: Client, scope: string, topic: string, field: string, value: string) {
    this.userId(client);
    if (!this.atomsOn || !can(client, "read", scope)) return { claims: [], more: false };
    const { registry } = await loadRegistry(this.env);
    return new AtomCounts(this.sql, registry).claims(scope, topic, field, value);
  }

  /** Where a note stands on the map: its cells from scope to building. */
  mapLocate(client: Client, scopes: string[], id: string) {
    this.userId(client);
    const at = locate(this.sql, id);
    return at && scopes.includes(at.scope) && can(client, "read", at.scope) ? at : null;
  }

  /** One node with its provenance, neighbours and history, for the explorer's detail panel. */
  async detail(client: Client, id: string) {
    this.userId(client);
    const neighbours = () => {
      const rows = this.sql
        .exec(
          `SELECT l.kind, l.weight, l.src, l.dst, l.created_at, i.origin, i.client_id, i.agent, i.kind AS item_kind, i.author,
                  COALESCE(i.content, e.preview) AS label, COALESCE(i.scope, e.scope) AS scope, i.status AS status, i.trust AS trust,
                  CASE WHEN i.id IS NOT NULL THEN 'note' ELSE 'episode' END AS type
           FROM links l
           LEFT JOIN items i ON i.id = CASE WHEN l.src = ?1 THEN l.dst ELSE l.src END
           LEFT JOIN episodes e ON e.id = CASE WHEN l.src = ?1 THEN l.dst ELSE l.src END
           WHERE l.src = ?1 OR l.dst = ?1
           ORDER BY l.weight DESC LIMIT 60`,
          id,
        )
        .toArray();
      return rows
        .filter((r) => r.scope === null || can(client, "read", String(r.scope)))
        .map((r) => ({
          id: String(r.src === id ? r.dst : r.src),
          direction: r.src === id ? "out" : "in",
          kind: String(r.kind),
          weight: Number(r.weight),
          type: String(r.type),
          label: r.label === null ? null : String(r.label).slice(0, 240),
          scope: r.scope === null ? null : String(r.scope),
          status: r.status === null ? null : String(r.status),
          trust: r.trust === null ? null : String(r.trust),
          at: iso(r.created_at),
          // Whose hand the note is in; a note of somebody else is not the reader's own.
          ...(r.item_kind === "note" && r.author == null ? { saidBy: saidBy(r), agent: String(r.agent) } : {}),
        }));
    };
    const entitiesOf = (ref: string) =>
      this.sql
        .exec("SELECT e.id, e.name, e.type FROM mentions m JOIN entities e ON e.id = m.entity_id WHERE m.ref = ? LIMIT 40", ref)
        .toArray()
        .map((e) => ({ id: String(e.id), name: String(e.name), type: String(e.type) }));

    if (isAtomId(id)) {
      const atom = this.atoms.detail(id, (s) => can(client, "read", s));
      const note = atom && this.atoms.noteOf(id);
      return atom && { type: "atom" as const, atom, path: atomPath(this.sql, note ? [id, note] : [id], (s) => can(client, "read", s)), ...(this.ledgerOn ? { deliveredTo: this.deliveredTo(id) } : {}) };
    }
    const item = this.sql.exec("SELECT * FROM items WHERE id = ?", id).toArray()[0];
    if (item) {
      if (!can(client, "read", String(item.scope))) return null;
      return {
        type: (item.kind === "note" ? "note" : "chunk") as "note" | "chunk", item: this.item(item), neighbours: neighbours(), entities: entitiesOf(id), accessCount: Number(item.access_count),
        ...(this.ledgerOn ? { deliveredTo: this.deliveredTo(id) } : {}),
        ...(item.kind === "note" ? { ...this.decisionCard(client, id, item.note_kind === "decision"), trail: this.trail(client, id), ...this.notePath(client, id) } : {}),
      };
    }
    const episode = this.sql.exec("SELECT * FROM episodes WHERE id = ?", id).toArray()[0];
    if (episode) {
      if (!can(client, "read", String(episode.scope))) return null;
      const obj = await this.env.EPISODES.get(String(episode.r2_key));
      const raw = obj ? ((await obj.json()) as { messages?: unknown; text?: unknown }) : null;
      return {
        type: "episode" as const,
        episode: {
          id, scope: String(episode.scope), agent: String(episode.agent), provider: String(episode.provider),
          model: (episode.model as string | null) ?? null, tEvent: iso(episode.t_event), chars: Number(episode.chars),
          messages: raw?.messages ?? null, text: raw?.text ?? null,
        },
        neighbours: neighbours(),
        entities: entitiesOf(id),
      };
    }
    const entity = this.sql.exec("SELECT * FROM entities WHERE id = ?", id).toArray()[0];
    if (entity) {
      // A name alone can give something away: it is there only for who may read something that mentions it.
      const scopes = this.sql
        .exec("SELECT DISTINCT COALESCE(i.scope, e.scope) AS scope FROM mentions m LEFT JOIN items i ON i.id = m.ref LEFT JOIN episodes e ON e.id = m.ref WHERE m.entity_id = ?", id)
        .toArray();
      if (!readsEverything(client) && !scopes.some((r) => r.scope !== null && can(client, "read", String(r.scope)))) return null;
      const refs = this.sql
        .exec(
          `SELECT m.ref AS id, COALESCE(i.content, e.preview) AS label, COALESCE(i.scope, e.scope) AS scope,
                  CASE WHEN i.id IS NOT NULL THEN 'note' ELSE 'episode' END AS type, COALESCE(i.t_event, e.t_event) AS t
           FROM mentions m LEFT JOIN items i ON i.id = m.ref LEFT JOIN episodes e ON e.id = m.ref
           WHERE m.entity_id = ? ORDER BY t DESC LIMIT 80`,
          id,
        )
        .toArray()
        .filter((r) => r.scope !== null && can(client, "read", String(r.scope)))
        .map((r) => ({ id: String(r.id), label: String(r.label).slice(0, 240), scope: String(r.scope), type: String(r.type), t: iso(r.t) }));
      return {
        type: "entity" as const,
        entity: { id, name: String(entity.name), type: String(entity.type), mentions: Number(entity.mentions), firstSeen: iso(entity.first_seen), lastSeen: iso(entity.last_seen) },
        mentions: refs,
      };
    }
    return null;
  }

  /** The person confirms a memory: it becomes trusted and, if it was disputed, wins the dispute. */
  async confirm(client: Client, id: string): Promise<MemoryItem | null> {
    this.userId(client);
    const row = this.sql.exec("SELECT * FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
    if (!row) return null;
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      if (TRUST_RANK[String(row.trust)]! < TRUST_RANK.user_confirmed!) {
        this.sql.exec("UPDATE items SET trust = 'user_confirmed' WHERE id = ?", id);
      }
      // A replaced note the person confirms is current again; an end date the fact had on its own stays.
      this.sql.exec(
        `UPDATE items SET valid_to = CASE WHEN status = 'superseded' THEN own_end ELSE valid_to END, own_end = NULL, expired_at = NULL,
           status = 'active', superseded_by = NULL, updated_at = ?, confirmations = confirmations + 1 WHERE id = ?`,
        now, id,
      );
      if (String(row.status) === "superseded") {
        this.refreshFactKeys(id);
        this.setMeta("rollups_due", "1");
      }
      // A confirmed side of a dispute supersedes the other side. The other side was wrong, not outdated,
      // so only its record expires; it never had a time when it was true.
      for (const l of this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'contradicts'", id).toArray()) {
        this.supersede(String(l.dst), id, now, false);
      }
      for (const l of this.sql.exec("SELECT src FROM links WHERE dst = ? AND kind = 'contradicts'", id).toArray()) {
        this.supersede(String(l.src), id, now, false);
      }
      if (String(row.status) === "superseded") this.reasonsTouched([id], now);
      this.rescore(id, now);
      this.audit(client, "note.confirm", { id });
    });
    // Read before the alarm is set: the note can be forgotten while that is waited for.
    const confirmed = this.item(this.sql.exec("SELECT * FROM items WHERE id = ?", id).toArray()[0]!);
    await this.kick();
    return confirmed;
  }

  /** The person's walls, name -> project scopes. Empty when walls are off. */
  walls(): Walls {
    const out: Walls = {};
    for (const r of this.sql.exec("SELECT wall, scope FROM walls ORDER BY wall, scope").toArray()) {
      (out[String(r.wall)] ??= []).push(String(r.scope));
    }
    return out;
  }

  listWalls(client: Client): { name: string; scopes: string[] }[] {
    this.userId(client);
    return Object.entries(this.walls()).map(([name, scopes]) => ({ name, scopes }));
  }

  /**
   * Puts exactly these project scopes behind the wall `name`. An empty list removes
   * the wall. A scope that is behind another wall has to leave that one first.
   */
  setWall(client: Client, name: string, scopes: string[]): { name: string; scopes: string[] } {
    this.userId(client);
    if (!isValidWallName(name)) throw new Error("wall name must be a lowercase slug");
    const wanted = [...new Set(scopes)];
    const bad = wanted.find((s) => !isWallableScope(s));
    if (bad !== undefined) throw new Error(`only projects can be walled, not ${bad}`);
    const walls = this.walls();
    for (const s of wanted) {
      const other = wallOf(s, walls);
      if (other !== null && other !== name) throw new Error(`${s} is already behind the wall ${other}`);
    }
    if (!walls[name] && wanted.length && Object.keys(walls).length >= WALL_LIMIT) throw new Error(`the limit is ${WALL_LIMIT} walls`);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM walls WHERE wall = ?", name);
      for (const s of wanted) this.sql.exec("INSERT INTO walls (scope, wall, created_at) VALUES (?, ?, ?)", s, name, now);
    });
    this.audit(client, "wall", { name, scopes: wanted });
    return { name, scopes: wanted.sort(byCodeUnit) };
  }

  /** A row of `items` as it is answered. A foreign author is rare, so the name is looked up only then. */
  private item(r: Row): MemoryItem {
    if (r.author == null) return toItem(r, null);
    const id = String(r.author);
    return toItem(r, { id, name: String(this.sql.exec("SELECT name FROM people WHERE id = ?", id).toArray()[0]?.name ?? "") });
  }

  private scopeOf(itemId: string): string | null {
    const row = this.sql.exec("SELECT scope FROM items WHERE id = ?", itemId).toArray()[0];
    return row ? String(row.scope) : null;
  }

  /** The key a conversation's reads are recorded under: its handle, or the connector for calls without one. */
  private conversationKey(client: Client, track: Tracked): string {
    return track.conversation ? `h:${client.id}:${track.conversation}` : `c:${client.id}`;
  }

  /** Beside the connector's key, which every read counts for: the reads that came without a handle. */
  private unnamedKey(client: Client): string {
    return `n:${client.id}`;
  }

  /** Walls this conversation was given memory from (walls rule 2). */
  private seenWalls(client: Client, track: Tracked, now: number): Seen {
    const since = track.conversation ? now - HANDLE_TTL_MS : now - WINDOW_MS;
    const seen: Seen = new Map();
    const add = (key: string, after: number) => {
      for (const r of this.sql.exec("SELECT wall, scope, last_at FROM wall_reads WHERE conversation = ? AND last_at > ?", key, after).toArray()) {
        const prev = seen.get(String(r.wall));
        if (!prev || Number(r.last_at) > prev.at) seen.set(String(r.wall), { scope: String(r.scope), at: Number(r.last_at) });
      }
    };
    add(this.conversationKey(client, track), since);
    if (!track.conversation || !track.window) return seen;
    const own = track.conversation;
    const others = `h:${client.id}:`;
    // What the connector was given, by whom it was: without a handle, or under one that can be this session's.
    for (const r of this.sql.exec("SELECT conversation, wall, scope, last_at FROM wall_reads WHERE last_at > ? ORDER BY last_at", now - WINDOW_MS).toArray()) {
      const key = String(r.conversation);
      if (key !== this.unnamedKey(client) && !(key.startsWith(others) && !apart(own, key.slice(others.length)))) continue;
      const prev = seen.get(String(r.wall));
      if (!prev || Number(r.last_at) > prev.at) seen.set(String(r.wall), { scope: String(r.scope), at: Number(r.last_at) });
    }
    return seen;
  }

  /**
   * Records which walls a conversation was just given memory from. Reads under a
   * handle also count for the connector itself, so a call without the handle
   * within WINDOW_MS is treated as the same conversation.
   */
  private recordReads(client: Client, track: Tracked, scopes: string[], now: number): void {
    const walls = this.walls();
    if (Object.keys(walls).length === 0) return;
    const byWall = new Map<string, string>();
    for (const s of scopes) {
      const w = wallOf(s, walls);
      if (w !== null) byWall.set(w, s);
    }
    if (byWall.size === 0) return;
    const keys = [track.conversation ? this.conversationKey(client, track) : this.unnamedKey(client), this.conversationKey(client, {})];
    for (const [wall, scope] of byWall) for (const key of keys) this.markRead(key, wall, scope, now);
    this.sql.exec("DELETE FROM wall_reads WHERE last_at < ?", now - HANDLE_TTL_MS);
  }

  private markRead(key: string, wall: string, scope: string, at: number): void {
    this.sql.exec(
      `INSERT INTO wall_reads (conversation, wall, scope, last_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (conversation, wall) DO UPDATE SET scope = excluded.scope, last_at = excluded.last_at`,
      key, wall, scope, at,
    );
  }

  /**
   * Walls rule 3 for notes an agent writes: a conversation that was given memory
   * from a wall writes inside it. Returns the scope the note lands in instead of
   * `target`, or null when it can go where it was meant to.
   */
  private writeInside(client: Client, track: Tracked, target: string, now: number): string | null {
    const walls = this.walls();
    if (Object.keys(walls).length === 0) return null;
    const last = latestWall(this.seenWalls(client, track, now));
    if (!last || wallOf(target, walls) === last.wall) return null;
    if (!can(client, "write", last.scope)) throw new Error(`this conversation was given memory from behind a wall, and this connection may not write to ${last.scope}`);
    return last.scope;
  }

  private hold(itemId: string, fromScope: string, toScope: string, via: "extraction" | "remember" | "import" | "record", now: number): void {
    this.sql.exec(
      "INSERT INTO promotions (item_id, from_scope, to_scope, via, created_at) VALUES (?, ?, ?, ?, ?)",
      itemId, fromScope, toScope, via, now,
    );
  }

  /** Atoms are written and read (docs/atoms.md). */
  private get atomsOn(): boolean {
    return atomsEnabled(this.flagEnv());
  }

  // ---------------------------------------------------------------- ledger

  private get ledgerOn(): boolean {
    return ledgerEnabled(this.flagEnv().LEDGER);
  }

  /** Ledger: this connector was just given these memories. Giving one again re-arms its correction. */
  private recordDeliveries(client: Client, items: { id: string; scope: string }[], now: number): void {
    const seen = new Set<string>();
    for (const i of items) {
      if (seen.has(i.id)) continue;
      seen.add(i.id);
      this.sql.exec(
        `INSERT INTO deliveries (item_id, client_id, agent, provider, scope, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (item_id, client_id) DO UPDATE SET last_at = excluded.last_at, scope = excluded.scope, times = times + 1, corrected_at = NULL`,
        i.id, client.id, client.agent, client.provider, i.scope, now, now,
      );
    }
  }

  /**
   * Ledger: what changed in memory this connector was given earlier, limited to
   * the scopes this call may read. Each change is told once; one whose current
   * version lies outside these scopes waits for a call that may read it.
   * Returns the lines for the agent and the scopes they come from.
   */
  private takeCorrections(client: Client, scopes: string[], now: number, session?: string): { lines: string[]; scopes: string[] } {
    if (scopes.length === 0) return { lines: [], scopes: [] };
    const rows = this.sql
      .exec(
        `SELECT d.item_id, d.last_at, d.scope, COALESCE(i.id, a.id) AS present, COALESCE(i.content, a.claim) AS content, i.updated_at,
                COALESCE(i.expired_at, a.expired_at, (SELECT n.expired_at FROM atom_links l JOIN items n ON n.id = l.dst WHERE l.src = a.id AND l.rel = 'source' AND l.set_by = 'server' AND n.status = 'superseded')) AS expired_at
         FROM deliveries d LEFT JOIN items i ON i.id = d.item_id LEFT JOIN atoms a ON a.id = d.item_id
         WHERE d.client_id = ? AND d.corrected_at IS NULL AND d.scope IN (SELECT value FROM json_each(?))
           AND ((i.id IS NULL AND a.id IS NULL) OR i.status = 'superseded' OR a.state = 'superseded'
             OR (EXISTS (SELECT 1 FROM atom_links l JOIN items n ON n.id = l.dst WHERE l.src = a.id AND l.rel = 'source' AND l.set_by = 'server' AND n.status = 'superseded')))
         ORDER BY d.last_at LIMIT 100`,
        client.id, JSON.stringify(scopes),
      )
      .toArray();
    if (rows.length === 0) return { lines: [], scopes: [] };
    const out: Corrections = { replaced: [], deleted: [] };
    const told: string[] = [];
    const given: { id: string; scope: string }[] = [];
    const touched = new Set<string>();
    for (const r of rows) {
      const id = String(r.item_id);
      if (r.present === null) {
        if (out.deleted.length >= MAX_DELETED) continue;
        out.deleted.push({ id, givenAt: Number(r.last_at) });
        told.push(id);
        touched.add(String(r.scope));
        continue;
      }
      const steps: Step[] = [];
      let current = id;
      // An atom from the extraction is replaced with its note, so the way on starts there.
      const note = isAtomId(id) && this.sql.exec("SELECT 1 FROM atoms WHERE id = ? AND state = 'active'", id).toArray().length ? this.atoms.noteOf(id) : null;
      const start = note ?? id;
      current = start;
      for (let n = 0; n < 8; n++) {
        const next = this.sql
          .exec(isAtomId(current) ? "SELECT superseded_by FROM atoms WHERE id = ? AND state = 'superseded'" : "SELECT superseded_by FROM items WHERE id = ? AND status = 'superseded'", current)
          .toArray()[0]?.superseded_by;
        if (!next) break;
        const merged = isAtomId(current) ? this.atoms.saysTheSame(current, String(next)) : this.sql.exec("SELECT 1 FROM links WHERE src = ? AND dst = ? AND kind = 'merged_into'", current, String(next)).toArray().length > 0;
        steps.push({ merged });
        current = String(next);
      }
      const cur = this.sql.exec(isAtomId(current) ? "SELECT id, scope, trust, claim AS content FROM atoms WHERE id = ?" : "SELECT id, scope, trust, content FROM items WHERE id = ?", current).toArray()[0];
      if (current === start) {
        // Superseded without a successor: nothing to tell.
        told.push(id);
        continue;
      }
      if (!cur) continue;
      const curScope = String(cur.scope);
      if (!scopes.includes(curScope) || !can(client, "read", curScope)) continue;
      if (needsCorrection(steps)) {
        if (out.replaced.length >= MAX_REPLACED) continue;
        out.replaced.push({
          id, oldText: String(r.content), givenAt: Number(r.last_at),
          newId: current, newText: String(cur.content), newScope: curScope, newTrust: String(cur.trust),
          changedAt: Number(r.expired_at ?? r.updated_at ?? now),
        });
        touched.add(String(r.scope));
        touched.add(curScope);
      }
      // A duplicate folded into another note needs no word, but the connector now holds the survivor.
      told.push(id);
      given.push({ id: current, scope: curScope });
    }
    for (const id of told) this.sql.exec("UPDATE deliveries SET corrected_at = ? WHERE item_id = ? AND client_id = ?", now, id, client.id);
    this.recordDeliveries(client, given, now);
    logReads(this.sql, client, given, "correction", session, now);
    const lines = correctionLines(out);
    if (lines.length) this.audit(client, "ledger.correct", { replaced: out.replaced.length, deleted: out.deleted.length });
    return { lines, scopes: [...touched] };
  }

  /** Ledger: which connectors were given this memory, for the explorer. */
  private deliveredTo(itemId: string) {
    return this.sql
      .exec("SELECT agent, provider, first_at, last_at, times, corrected_at FROM deliveries WHERE item_id = ? ORDER BY first_at LIMIT 50", itemId)
      .toArray()
      .map((r) => ({
        agent: String(r.agent), provider: String(r.provider), firstAt: iso(r.first_at), lastAt: iso(r.last_at), times: Number(r.times),
        correctedAt: r.corrected_at === null ? null : iso(r.corrected_at),
      }));
  }

  /** Facts kept inside a wall that wanted to go elsewhere, oldest first. Forgotten notes and atoms drop out. */
  listHeld(client: Client) {
    this.userId(client);
    return this.sql
      .exec(
        `SELECT p.seq, p.item_id, p.from_scope, p.to_scope, p.via, p.created_at,
                COALESCE(i.content, a.claim) AS content, COALESCE(i.note_kind, a.mode) AS note_kind, COALESCE(i.status, a.state) AS status
         FROM promotions p LEFT JOIN items i ON i.id = p.item_id LEFT JOIN atoms a ON a.id = p.item_id
         WHERE p.state = 'held' AND (i.id IS NOT NULL OR a.id IS NOT NULL) ORDER BY p.seq LIMIT 500`,
      )
      .toArray()
      .map((r) => ({
        id: Number(r.seq),
        itemId: String(r.item_id),
        content: String(r.content),
        kind: r.note_kind === null ? null : String(r.note_kind),
        status: String(r.status),
        from: String(r.from_scope),
        to: String(r.to_scope),
        via: String(r.via),
        at: iso(r.created_at),
      }));
  }

  /**
   * Decides a held promotion. release moves the note to where it wanted to go;
   * dismiss keeps it in its project for good. Returns null when there is nothing to decide.
   */
  async decideHeld(client: Client, id: number, decision: "release" | "dismiss"): Promise<{ id: number; itemId: string; scope: string } | null> {
    this.userId(client);
    const row = this.sql
      .exec(
        "SELECT p.item_id, p.from_scope, p.to_scope, COALESCE(i.scope, a.scope) AS scope FROM promotions p LEFT JOIN items i ON i.id = p.item_id LEFT JOIN atoms a ON a.id = p.item_id WHERE p.seq = ? AND p.state = 'held' AND (i.id IS NOT NULL OR a.id IS NOT NULL)",
        id,
      )
      .toArray()[0];
    if (!row) return null;
    const itemId = String(row.item_id);
    const scope = decision === "release" ? String(row.to_scope) : String(row.scope);
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      if (decision === "release" && isAtomId(itemId)) this.atoms.move(itemId, scope, now);
      else if (decision === "release" && String(row.scope) !== scope) {
        this.sql.exec("UPDATE items SET scope = ?, updated_at = ? WHERE id = ?", scope, now, itemId);
        for (const a of this.atoms.ofNotes([itemId])) this.atoms.move(a, scope, now);
        // Questions about the decision's reasons are read and answered where the decision is, and so is the checklist.
        this.sql.exec("UPDATE dream_changes SET scope = ? WHERE note = ? AND action IN ('reason', 'missing')", scope, itemId);
        // The vector index filters by scope: write the new scope there too.
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", itemId, now);
      }
      this.sql.exec("UPDATE promotions SET state = ?, decided_at = ? WHERE seq = ?", decision === "release" ? "released" : "dismissed", now, id);
      this.audit(client, `held.${decision}`, { id: itemId, from: String(row.from_scope), to: String(row.to_scope) });
    });
    if (decision === "release") await this.kick();
    return { id, itemId, scope };
  }

  // ------------------------------------------------------- standing orders
  // Rules the person stated, checked against tool calls (src/orders.ts). On by default; STANDING_ORDERS=off turns them off.

  private requireOrders(): void {
    if (!ordersEnabled(this.flagEnv())) throw new Error("standing orders are off (STANDING_ORDERS is not on)");
  }

  /** Changes whenever an order changes, for the bundle's ETag. */
  private ordersVersion(): string {
    return this.meta("orders_version") ?? "0";
  }

  private bumpOrders(): void {
    this.setMeta("orders_version", String(Number(this.ordersVersion()) + 1));
  }

  /** The scopes orders may be told from. For a call from an agent's conversation walls rule 2 holds, as for notes. */
  private orderScopes(client: Client, scopes: string[], track?: Tracked): { scopes: string[]; notices: string[] } {
    const readable = scopes.filter((s) => can(client, "read", s));
    return track ? admitConversation(readable, this.seenWalls(client, track, Date.now()), this.walls()) : { scopes: readable, notices: [] };
  }

  /**
   * Orders in the given scopes the client may read, oldest first. With `track` (an agent's
   * conversation) a project behind another wall is left out, and the active ones count as given.
   * Without scopes: every order the client may read, also of a project that holds nothing else.
   */
  listOrders(client: Client, scopes: string[] | null, track?: Tracked): { version: string; orders: (Order & { strikes: number })[]; notices?: string[] } {
    this.userId(client);
    this.requireOrders();
    scopes ??= this.sql.exec("SELECT DISTINCT scope FROM orders").toArray().map((r) => String(r.scope));
    const { scopes: readable, notices } = this.orderScopes(client, scopes, track);
    const rows = this.sql
      .exec(
        `SELECT o.*, (SELECT COUNT(*) FROM order_strikes s WHERE s.order_id = o.id) AS strikes FROM orders o
         WHERE o.scope IN (SELECT value FROM json_each(?)) ORDER BY o.created_at, o.id`,
        JSON.stringify(readable),
      )
      .toArray();
    if (track) this.recordReads(client, track, rows.filter((r) => r.state === "active").map((r) => String(r.scope)), Date.now());
    // The counter runs over every project, so only a client that reads them all gets it.
    const version = readsProjects(client) ? this.ordersVersion() : fnv1a(JSON.stringify(rows.map((r) => [r.id, r.state, r.updated_at])));
    return { version, orders: rows.map((r) => ({ ...toOrder(r), strikes: Number(r.strikes) })), ...(notices.length ? { notices } : {}) };
  }

  /**
   * Stores an order. An agent's order is only checked once the person activates it,
   * unless it carries the person's own words (state "active").
   */
  addOrder(client: Client, input: { scope: string; rule: unknown; state?: OrderState }): Order {
    this.userId(client);
    this.requireOrders();
    if (input.scope !== "profile" && !input.scope.startsWith("project:")) throw new Error("scope must be profile or a project");
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    const rule = parseRule(input.rule);
    const state = input.state ?? "proposed";
    if (state !== "active" && state !== "proposed") throw new Error("state must be active or proposed");
    const count = Number(this.sql.exec("SELECT COUNT(*) AS n FROM orders").toArray()[0]!.n);
    if (count >= ORDER_LIMIT) throw new Error(`the limit is ${ORDER_LIMIT} standing orders`);
    const now = Date.now();
    const id = `ord_${newId()}`;
    this.sql.exec(
      "INSERT INTO orders (id, scope, says, action, rule, state, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, input.scope, rule.says, rule.action, JSON.stringify(rule.when), state, client.id, now, now,
    );
    this.bumpOrders();
    this.audit(client, "order.add", { id, scope: input.scope, action: rule.action, state });
    return toOrder(this.sql.exec("SELECT * FROM orders WHERE id = ?", id).toArray()[0]!);
  }

  /** Activates or disables an order. Only for the person (the explorer), never for an agent. */
  setOrderState(client: Client, id: string, state: "active" | "disabled"): Order | null {
    this.userId(client);
    this.requireOrders();
    const row = this.sql.exec("SELECT scope FROM orders WHERE id = ?", id).toArray()[0];
    if (!row) return null;
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    this.sql.exec("UPDATE orders SET state = ?, updated_at = ? WHERE id = ?", state, Date.now(), id);
    this.bumpOrders();
    this.audit(client, `order.${state === "active" ? "activate" : "disable"}`, { id });
    return toOrder(this.sql.exec("SELECT * FROM orders WHERE id = ?", id).toArray()[0]!);
  }

  /** Deletes an order and its strikes. Only for the person (the explorer), never for an agent. */
  deleteOrder(client: Client, id: string): { deleted: number } {
    this.userId(client);
    this.requireOrders();
    const row = this.sql.exec("SELECT scope FROM orders WHERE id = ?", id).toArray()[0];
    if (!row) return { deleted: 0 };
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM order_strikes WHERE order_id = ?", id);
      this.sql.exec("DELETE FROM orders WHERE id = ?", id);
    });
    this.bumpOrders();
    this.audit(client, "order.delete", { id });
    return { deleted: 1 };
  }

  /**
   * Checks one tool call against the active orders in these scopes. A call an order
   * stops or flags is recorded as a strike: order, connector, tool name and session,
   * never the call's input. With `track`, an order of a project behind another wall still
   * holds, but the answer leaves out which one it is and what it says.
   */
  checkToolCall(client: Client, scopes: string[], call: ToolCall, session?: string, track?: Tracked): Decision | null {
    this.userId(client);
    this.requireOrders();
    const readable = scopes.filter((s) => can(client, "read", s));
    if (!readable.length) return null;
    const orders = this.sql
      .exec("SELECT * FROM orders WHERE state = 'active' AND scope IN (SELECT value FROM json_each(?)) ORDER BY created_at, id", JSON.stringify(readable))
      .toArray()
      .map(toOrder);
    // Of two orders that are equally strict, the one that may be named answers.
    const open = this.orderScopes(client, readable, track).scopes;
    const decision = evaluate([...orders.filter((o) => open.includes(o.scope)), ...orders.filter((o) => !open.includes(o.scope))], call);
    if (decision) {
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO order_strikes (order_id, at, client_id, tool, action, session) VALUES (?, ?, ?, ?, ?, ?)",
        decision.order, now, client.id, call.tool_name.slice(0, 200), decision.action, session?.slice(0, 200) ?? null,
      );
      // Strikes are kept for 90 days.
      this.sql.exec("DELETE FROM order_strikes WHERE at < ?", now - 90 * 86_400_000);
      const scope = orders.find((o) => o.id === decision.order)!.scope;
      if (!open.includes(scope)) return withheld(decision.action);
      // Under this conversation's own key only: one connector's hook may speak for several sessions at a time.
      const wall = wallOf(scope, this.walls());
      if (track && wall !== null) {
        this.markRead(this.conversationKey(client, track), wall, scope, now);
        if (!track.conversation) this.markRead(this.unnamedKey(client), wall, scope, now);
      }
    }
    return decision;
  }

  /** The latest strikes, newest first, for the explorer. */
  listStrikes(client: Client, limit = 50) {
    this.userId(client);
    this.requireOrders();
    return this.sql
      .exec("SELECT order_id, at, client_id, tool, action, session FROM order_strikes ORDER BY seq DESC LIMIT ?", Math.min(Math.max(Math.trunc(limit) || 50, 1), 200))
      .toArray()
      .map((r) => ({ order: String(r.order_id), at: iso(r.at), client: String(r.client_id), tool: String(r.tool), action: String(r.action), session: r.session === null ? null : String(r.session) }));
  }

  /** Every scope that holds something, for the explorer's filters. */
  scopes(client: Client): string[] {
    this.userId(client);
    return this.sql
      // From one scope to the next along the index: every request asks for this, and a large memory has a million items.
      .exec(
        `WITH RECURSIVE s(scope) AS (
           SELECT MIN(scope) FROM items
           UNION ALL SELECT (SELECT MIN(scope) FROM items WHERE scope > s.scope) FROM s WHERE s.scope IS NOT NULL),
         a(scope) AS (
           SELECT MIN(scope) FROM atoms
           UNION ALL SELECT (SELECT MIN(scope) FROM atoms WHERE scope > a.scope) FROM a WHERE a.scope IS NOT NULL)
         SELECT scope FROM s WHERE scope IS NOT NULL UNION SELECT scope FROM a WHERE scope IS NOT NULL UNION SELECT scope FROM episodes UNION SELECT scope FROM blocks ORDER BY scope`,
      )
      .toArray()
      .map((r) => String(r.scope))
      .filter((s) => can(client, "read", s));
  }

  /** The latest entries of the log. What guests read and mark is not listed here, only counted per day (shareReads); the audit export has every row. */
  activity(client: Client, limit = 50) {
    this.userId(client);
    return this.sql
      .exec("SELECT at, client_id, action, detail FROM audit WHERE substr(action, 1, 6) != 'guest.' AND action != 'walk.mark' ORDER BY seq DESC LIMIT ?", Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 50, 1), 200))
      .toArray()
      .map((r) => ({ at: iso(r.at), client: String(r.client_id), action: String(r.action), detail: r.detail ? JSON.parse(String(r.detail)) : null }));
  }

  /** The get_context calls since a time (src/touches.ts). They are not in the log above. */
  starts(client: Client, from: number) {
    this.userId(client);
    return starts(this.sql, from);
  }

  /** The notes one of them was given, by the connector's id and the time of the call. */
  givenAt(client: Client, by: string, at: number) {
    this.userId(client);
    return givenAt(this.sql, by, at, (s) => can(client, "read", s));
  }

  /**
   * Schedules a reflection run (consolidation, decay, profile distillation). Called nightly and from the explorer.
   * `at` runs it as of that time instead of now, for histories replayed from the past (the benchmark on the bench branch).
   */
  async requestReflection(client?: Client, at?: number): Promise<{ scheduled: boolean }> {
    if (client) this.userId(client);
    else if (!this.meta("user_id")) return { scheduled: false };
    if (at !== undefined && !Number.isFinite(at)) throw new Error("reflection time must be epoch milliseconds");
    const pending = this.sql.exec(`SELECT (waiting = 1 OR (not_before > ? AND COALESCE(last_error, '') LIKE '${WAITS}%')) AS waiting FROM jobs WHERE kind = 'reflect' AND ref != 'tidy' AND attempts < ? LIMIT 1`, Date.now(), MAX_JOB_ATTEMPTS).toArray()[0];
    if (!pending) this.enqueue("reflect", at === undefined ? "all" : `at:${at}`);
    // A reflection that waits for a dreamer, or for model volume, can wait for days, and it did its model-free steps on
    // its first run. Importance, decay, archiving and the merging of duplicates still run every
    // night, as a job of their own that asks no model and leaves the waiting one as it is.
    else if (Number(pending.waiting) === 1 && !this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'reflect' AND ref = 'tidy' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray()[0]) {
      this.enqueue("reflect", "tidy");
    }
    await this.kick(1_000);
    return { scheduled: true };
  }

  /**
   * Ties a new memory to its person before any agent or page touches it, and pauses (suspended) or resumes
   * its background work. Called from src/people.ts when stem adds, removes or restores a person.
   */
  async provision(userId: string, suspended = false): Promise<{ userId: string; suspended: boolean }> {
    const owner = this.meta("user_id");
    if (owner && owner !== userId) throw new Error("this memory belongs to another person");
    // A memory that is being deleted stays paused, whatever stem says about the person meanwhile.
    if (this.wiping) return { userId, suspended: true };
    if (!owner) this.setMeta("user_id", userId);
    const was = this.meta("suspended") === "1";
    this.setMeta("suspended", suspended ? "1" : "0");
    if (was && !suspended) await this.kick(1_000);
    return { userId, suspended };
  }

  /**
   * Notes in the person's own audit trail that somebody changed who can reach this memory (src/approvals.ts):
   * a key issued, approved or ended, an address or stem account changed. `by` is `admin:<id>` or `web:<user id>`.
   */
  recordAccessChange(userId: string, by: string, action: string, detail: Record<string, unknown>): void {
    const client: Client = { id: by, userId, name: by, agent: "admin", provider: "rhizome", grants: { read: [], write: [] } };
    this.userId(client);
    this.audit(client, action, detail);
  }

  // ------------------------------------------------------------ open loops

  /**
   * Opens a loop: something to come back to from `dueAt` on (see loops.ts). A
   * conversation that was given walled memory opens it inside that wall (walls rule 3).
   */
  openLoop(client: Client, input: { scope: string; content: string; dueAt?: number; track?: Tracked }): { id: string; scope: string; dueAt: string | null } {
    this.userId(client);
    if (!loopsEnabled(this.flagEnv())) throw new Error("open loops are not allowed here");
    const content = input.content.trim();
    if (!content) throw new Error("loop is empty");
    // Out of Date's range a due time would break every later get_context of the scope.
    if (input.dueAt !== undefined && !isValidDue(input.dueAt)) throw new Error("due must be a time between 1970 and 9999");
    if (!can(client, "write", input.scope)) throw new ForbiddenError(input.scope);
    const now = Date.now();
    const inside = input.track ? this.writeInside(client, input.track, input.scope, now) : null;
    const scope = inside ?? input.scope;
    const open = Number(this.sql.exec("SELECT COUNT(*) AS n FROM loops WHERE closed_at IS NULL").toArray()[0]?.n ?? 0);
    if (open >= MAX_OPEN_LOOPS) throw new Error(`open loop limit is ${MAX_OPEN_LOOPS}: close some first`);
    const id = LOOP_PREFIX + newId();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT INTO loops (id, scope, content, due_at, client_id, agent, provider, created_at, wanted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, scope, content, input.dueAt ?? null, client.id, client.agent, client.provider, now, inside ? input.scope : null,
      );
      this.audit(client, "loop.open", { id, scope });
    });
    return { id, scope, dueAt: input.dueAt === undefined ? null : new Date(input.dueAt).toISOString() };
  }

  /** Closes an open loop. Null when there is no open loop with this id that this connection may write to. */
  closeLoop(client: Client, id: string, outcome?: string): { id: string; scope: string } | null {
    this.userId(client);
    if (!loopsEnabled(this.flagEnv())) throw new Error("open loops are not allowed here");
    const row = this.sql.exec("SELECT scope FROM loops WHERE id = ? AND closed_at IS NULL", id).toArray()[0];
    if (!row) return null;
    const scope = String(row.scope);
    // A loop this connection may not write to is treated as not there.
    if (!can(client, "write", scope)) return null;
    const text = outcome?.trim() || null;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE loops SET closed_at = ?, closed_by = ?, outcome = ? WHERE id = ?", Date.now(), client.id, text, id);
      this.audit(client, "loop.close", { id });
    });
    return { id, scope };
  }

  /** Open loops of these scopes that are due now, soonest first, and how many there are. */
  private dueLoops(scopes: string[], now: number): { loops: DueLoop[]; total: number } {
    if (!scopes.length) return { loops: [], total: 0 };
    const list = JSON.stringify(scopes);
    const where = "closed_at IS NULL AND scope IN (SELECT value FROM json_each(?)) AND (due_at IS NULL OR due_at <= ?)";
    const total = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM loops WHERE ${where}`, list, now).toArray()[0]?.n ?? 0);
    if (!total) return { loops: [], total: 0 };
    const loops = this.sql
      .exec(`SELECT id, scope, content, due_at FROM loops WHERE ${where} ORDER BY COALESCE(due_at, created_at), id LIMIT ?`, list, now, DUE_SHOWN)
      .toArray()
      .map((r) => ({ id: String(r.id), scope: String(r.scope), content: String(r.content), dueAt: r.due_at == null ? null : Number(r.due_at) }));
    return { loops, total };
  }

  private forgetLoop(client: Client, id: string): { deleted: number } {
    const row = this.sql.exec("SELECT scope FROM loops WHERE id = ?", id).toArray()[0];
    if (!row) return { deleted: 0 };
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM loops WHERE id = ?", id);
      this.dropJournalOf(id);
      this.audit(client, "forget.loop", { id });
    });
    return { deleted: 1 };
  }

  // ----------------------------------------------------------------- alarm

  /**
   * Background work, in order: Vectorize outbox (with local embeddings, links
   * and deduplication of new notes), then due jobs (fact extraction, reflection).
   */
  async alarm(): Promise<void> {
    // Being deleted: the deletion is the only work left (wipeStep).
    if (this.wiping) return this.wipeStep();
    const userId = this.meta("user_id");
    if (!userId) return;
    // The write chain needs no model and runs for suspended memories too: what was written gets chained and sealed.
    await this.chainDrain();
    // Suspended in stem (src/people.ts): no background work until provision() lifts it.
    if (this.meta("suspended") === "1") return;
    // An exchange with a dreamer is running the same pipeline right now: look again when it is through.
    if (this.busy) {
      await this.ctx.storage.setAlarm(Date.now() + 2_000);
      return;
    }
    this.busy = true;
    try {
      await this.background(userId);
    } finally {
      this.busy = false;
    }
  }

  private async background(userId: string): Promise<void> {
    this.readAgain(this.settleRollups());
    const outboxLeft = await this.drainOutbox(userId);
    if (outboxLeft !== "ok") return;
    this.wakeDream();
    const mode = this.dreamers;
    this.tidyThoughts(mode);

    // Conversations that used up tries on MODELS=off, before such jobs waited, get them back.
    if (!this.modelsOff) this.sql.exec("UPDATE jobs SET attempts = 0, not_before = MIN(not_before, ?), last_error = NULL WHERE kind = 'extract' AND last_error LIKE 'ModelsOffError%'", Date.now());

    // A job that waits for a dreamer is not due. With DREAMERS=on its not_before is the end of
    // the dreamer's patience: from then on the instance's own model does it.
    const due = this.sql
      .exec(
        `SELECT seq, kind, ref, attempts, waiting, pinned_at, memo FROM jobs WHERE attempts < ? AND not_before <= ? AND (waiting = 0 OR ${this.fallsBack}) AND ${this.jobDoable} ORDER BY seq LIMIT ?`,
        MAX_JOB_ATTEMPTS, Date.now(), JOBS_PER_ALARM,
      )
      .toArray();
    for (const job of due) await this.runJob(job, { own: Number(job.waiting) === 1 });

    // Reflection (and dreaming) can merge or rewrite notes, which drops their records: file them again.
    if (due.some((j) => j.kind !== "extract" && j.kind !== "type" && j.kind !== "backfill" && j.kind !== "purge" && j.kind !== "embed")) this.queueRecords();

    const outboxPending = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM outbox WHERE attempts < ? AND ${this.outboxDoable}`, OUTBOX_MAX_ATTEMPTS).toArray()[0]?.n ?? 0);
    if (outboxPending > 0) {
      await this.ctx.storage.setAlarm(Date.now() + 100);
      return;
    }
    const wake = this.scheduleIdleDream();
    let older: number | null = null;
    try {
      older = this.scheduleBackfill();
    } catch (err) {
      // Older notes must not keep the alarm from being set: saving and search wait for it.
      console.error("older notes could not be queued", String(err));
    }
    const next = this.nextJobAt();
    // Rows that were set aside get their next try with the next requeue.
    const aside = this.sql.exec(`SELECT 1 FROM outbox WHERE ${this.outboxDoable} LIMIT 1`).toArray().length > 0;
    const requeue = aside ? Number(this.meta("outbox_requeue_at") ?? 0) + OUTBOX_REQUEUE_MS : Infinity;
    // Vectors that wait for model volume are made as soon as there is some.
    const held = this.vectorsWait > Date.now() ? this.vectorsWait : this.importsWait;
    const vectors = held > Date.now() && this.sql.exec("SELECT 1 FROM outbox WHERE op = 'upsert' LIMIT 1").toArray().length ? held : Infinity;
    const at = Math.min(next === null || next === undefined ? Infinity : Number(next), wake ?? Infinity, requeue, vectors, this.relateSafely() ?? Infinity, older ?? Infinity);
    if (Number.isFinite(at)) await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 100));
  }

  /**
   * Writes pending items to Vectorize, reusing stored embeddings. Returns "retry" when a
   * write failed just now and "wait" while the queue is backing off after one.
   *
   * The backoff belongs to the queue, not to a row: the time of the next try and the number
   * of failures in a row are kept (meta outbox_retry_at, outbox_failures), so a write that
   * pulls the alarm forward does not use up a try, and an outage slows the whole queue down
   * instead of running every row out of tries. A row that fails OUTBOX_MAX_ATTEMPTS times is
   * set aside and tried again with each requeue, deletes included.
   */
  private async drainOutbox(userId: string): Promise<"ok" | "retry" | "wait"> {
    this.requeueOutbox();
    let batch = this.sql
      // Rows that keep failing go last and alone. Imports and then backfill rows (created_at 0) go after anything written since.
      .exec(
        `SELECT seq, op, item_id, attempts, created_at FROM outbox WHERE attempts < ?1 AND ${this.outboxDoable} ORDER BY (attempts >= ?2), CASE created_at WHEN 0 THEN 2 WHEN ${OUTBOX_IMPORT} THEN 1 ELSE 0 END, seq LIMIT ?3`,
        OUTBOX_MAX_ATTEMPTS,
        OUTBOX_ALONE_AFTER,
        OUTBOX_BATCH,
      )
      .toArray();
    if (batch.length === 0) return "ok";
    const retryAt = Number(this.meta("outbox_retry_at") ?? 0);
    if (retryAt > Date.now()) {
      await this.ctx.storage.setAlarm(retryAt);
      return "wait";
    }
    batch = Number(batch[0]!.attempts) >= OUTBOX_ALONE_AFTER ? [batch[0]!] : batch.filter((r) => Number(r.attempts) < OUTBOX_ALONE_AFTER);
    // An import pays from its own share, so its rows never share a batch with others.
    const imports = Number(batch[0]!.created_at) === OUTBOX_IMPORT;
    batch = batch.filter((r) => (Number(r.created_at) === OUTBOX_IMPORT) === imports);
    const model = this.embeddingModel;
    const upserts = [...new Set(batch.filter((r) => r.op === "upsert").map((r) => String(r.item_id)))];
    const deletes = batch.filter((r) => r.op === "delete").map((r) => String(r.item_id));
    const seqs = JSON.stringify(batch.map((r) => Number(r.seq)));
    try {
      if (upserts.length) {
        const items = this.sql
          .exec(
            `SELECT i.id, i.kind, i.scope, i.content, i.t_event, e.vec FROM items i LEFT JOIN embeddings e ON e.item_id = i.id AND e.model = ?
             WHERE i.id IN (SELECT value FROM json_each(?))`,
            model,
            JSON.stringify(upserts),
          )
          .toArray();
        const missing = items.filter((i) => i.vec === null);
        const vectors = new Map<string, number[]>();
        for (const i of items) if (i.vec !== null) vectors.set(String(i.id), Array.from(decodeVector(i.vec as ArrayBuffer)));
        if (missing.length) {
          const emb = await this.embed(missing.map((i) => String(i.content)), imports ? "import" : "index");
          const fresh: string[] = [];
          missing.forEach((i, n) => {
            vectors.set(String(i.id), emb[n]!);
            this.sql.exec(
              "INSERT INTO embeddings (item_id, model, vec) VALUES (?, ?, ?) ON CONFLICT (item_id) DO UPDATE SET model = excluded.model, vec = excluded.vec",
              i.id, model, encodeVector(emb[n]!),
            );
            if (i.kind === "note") fresh.push(String(i.id));
          });
          this.embedded(fresh);
        }
        if (items.length) {
          await this.env.VECTORS.upsert(
            items.map((i) => ({
              id: String(i.id),
              values: vectors.get(String(i.id))!,
              namespace: userId,
              // day: event day number, for range filters on time windows (VECTOR_FILTERS).
              metadata: { scope: String(i.scope), kind: String(i.kind), day: Math.floor(Number(i.t_event) / DAY_MS) },
            })),
          );
        }
      }
      if (deletes.length) await this.env.VECTORS.deleteByIds(deletes);
      this.sql.exec("DELETE FROM outbox WHERE seq IN (SELECT value FROM json_each(?))", seqs);
      if (retryAt) this.sql.exec("DELETE FROM meta WHERE key IN ('outbox_retry_at', 'outbox_failures')");
      return "ok";
    } catch (err) {
      if (err instanceof AiLimit) {
        // No room for embeddings today: the rows stay as they are, and until then only deletes are due (and, when only the imports' share is used up, what others wrote).
        this.setMeta(imports ? "ai_imports_wait" : "ai_vectors_wait", String(err.until));
        await this.kick(err.until - Date.now());
        return "ok";
      }
      this.sql.exec("UPDATE outbox SET attempts = attempts + 1 WHERE seq IN (SELECT value FROM json_each(?))", seqs);
      const failures = Number(this.meta("outbox_failures") ?? 0) + 1;
      const next = Date.now() + Math.min(2 ** Math.min(failures, 20) * 1000, 300_000);
      this.setMeta("outbox_failures", String(failures));
      this.setMeta("outbox_retry_at", String(next));
      await this.ctx.storage.setAlarm(next);
      console.error("outbox drain failed", String(err));
      return "retry";
    }
  }

  /**
   * For notes that just got their first vector. Notes written directly by agents: merge exact repeats,
   * link the rest. This needs only the stored embedding, so it runs before the index write: when that
   * write fails, the retry finds the embedding in place and would not settle the note again.
   */
  private embedded(notes: string[]): void {
    this.settleNotes(notes);
    if (notes.length) this.queueRecords(1_000);
    this.dreamLate(notes);
  }

  // ------------------------------------------------- vectors from outside (src/vectors.ts)

  /** INGESTION=dreamer: the instance makes no vectors of what comes in, so it takes them. */
  private get takesVectors(): boolean {
    return this.ingestsByDreamer && checkable(this.embeddingModel);
  }

  /** Items without a vector of the current model, for `by` alone or for everyone. Bind ?1 model, ?2 client or NULL, ?3 since, ?4 scopes. */
  private static readonly UNEMBEDDED = `FROM outbox o JOIN items i ON i.id = o.item_id
    WHERE o.op = 'upsert' AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.item_id = i.id AND e.model = ?1)
      AND (?2 IS NULL OR (i.client_id = ?2 AND i.created_at >= ?3 AND i.scope IN (SELECT value FROM json_each(?4))))`;

  /** Labels without one, bound the same way: those of `by` are the ones its notes carry. */
  private static readonly UNEMBEDDED_LABELS = `FROM (SELECT category AS label, item_id FROM records WHERE type != 'none' UNION SELECT label, item_id FROM record_tags) t
    WHERE t.label NOT IN (SELECT label FROM record_labels WHERE model = ?1)
      AND (?2 IS NULL OR EXISTS (SELECT 1 FROM items i WHERE i.id = t.item_id AND i.client_id = ?2 AND i.created_at >= ?3 AND i.scope IN (SELECT value FROM json_each(?4))))`;

  private vectorBinds(by: WrittenBy | null): [string, string | null, number, string] {
    return [this.embeddingModel, by?.client ?? null, by?.since ?? 0, JSON.stringify(by?.scopes ?? [])];
  }

  /** The texts of an atom, both or none: they are stored together. */
  private atomTexts(a: { id: string; claim: string; frame: string | null }): { id: string; text: string }[] {
    const sum = fnv1a(`${a.claim}\n${a.frame ?? ""}`);
    return [{ id: `a:${a.id}:${sum}:c`, text: a.claim }, ...(a.frame === null ? [] : [{ id: `a:${a.id}:${sum}:f`, text: a.frame }])];
  }

  /** The next texts that need a vector, at most `limit`: what was written since first, then labels, then atoms. */
  private textsWithoutVector(limit: number, by: WrittenBy | null): { id: string; text: string }[] {
    if (limit <= 0) return [];
    const binds = this.vectorBinds(by);
    const out = this.sql
      .exec(
        `SELECT i.id, i.content ${MemoryObject.UNEMBEDDED} GROUP BY i.id
         ORDER BY MIN(CASE o.created_at WHEN 0 THEN 2 WHEN ${OUTBOX_IMPORT} THEN 1 ELSE 0 END), MIN(o.seq) LIMIT ?5`,
        ...binds, limit,
      )
      .toArray()
      .map((r) => ({ id: `i:${r.id}:${fnv1a(String(r.content))}`, text: String(r.content) }));
    if (out.length < limit) {
      for (const r of this.sql.exec(`SELECT DISTINCT t.label ${MemoryObject.UNEMBEDDED_LABELS} ORDER BY t.label LIMIT ?5`, ...binds, limit - out.length).toArray()) {
        out.push({ id: `l:${r.label}`, text: String(r.label) });
      }
    }
    for (const a of out.length < limit ? this.atoms.unembedded(limit - out.length, by) : []) {
      const texts = this.atomTexts(a);
      if (out.length + texts.length > limit) break;
      out.push(...texts);
    }
    return out.map((t) => ({ id: t.id, text: t.text.slice(0, EMBED_CHARS) }));
  }

  /** How many texts wait for a vector. */
  private countWithoutVector(by: WrittenBy | null): number {
    const n = (sql: string, ...binds: SqlStorageValue[]) => Number(this.sql.exec(sql, ...binds).toArray()[0]?.n ?? 0);
    const binds = this.vectorBinds(by);
    return n(`SELECT COUNT(DISTINCT i.id) AS n ${MemoryObject.UNEMBEDDED}`, ...binds) + n(`SELECT COUNT(DISTINCT t.label) AS n ${MemoryObject.UNEMBEDDED_LABELS}`, ...binds) +
      this.atoms.unembeddedTexts(by);
  }

  /**
   * What a connection wrote, as far as one conversation of it may see: the projects outside every wall and those
   * behind the wall of `savedIn`, where that conversation was saved. The rest waits for a dreamer.
   */
  private writtenBy(client: Client, since: number, savedIn?: string): WrittenBy {
    const walls = this.walls();
    const own = savedIn === undefined ? null : wallOf(savedIn, walls);
    const open = (s: string) => [null, own].includes(wallOf(s, walls));
    const scopes = this.sql.exec("SELECT DISTINCT scope FROM items WHERE client_id = ?1 AND created_at >= ?2 UNION SELECT DISTINCT scope FROM atoms WHERE client_id = ?1 AND recorded_at >= ?2", client.id, since).toArray();
    return { client: client.id, since, scopes: scopes.map((r) => String(r.scope)).filter((s) => can(client, "read", s) && open(s)) };
  }

  /**
   * A ticket for the agent that just handed in its conversation, saved in `scope`: with it, a script in the
   * agent's shell embeds what this connection wrote in the last day, and nothing else (see `writtenBy` for
   * walls). Good for an hour; only its hash is kept. Null when nothing of it waits.
   */
  async vectorTicket(client: Client, scope: string): Promise<{ ticket: string; waiting: number } | null> {
    this.userId(client);
    if (!this.takesVectors) return null;
    const now = Date.now();
    this.sweepTickets(now);
    this.sameAtomModel();
    const since = now - TICKET_REACH_MS;
    const waiting = this.countWithoutVector(this.writtenBy(client, since, scope));
    if (!waiting) return null;
    const ticket = newSecret(`${TICKET_PREFIX}${client.id}_`);
    this.setMeta(`ticket:${await sha256Hex(ticket)}`, JSON.stringify({ client: client.id, since, scope, until: now + TICKET_MS }));
    return { ticket, waiting };
  }

  private sweepTickets(now: number): void {
    this.sql.exec("DELETE FROM meta WHERE key LIKE 'ticket:%' AND json_extract(value, '$.until') <= ?", now);
  }

  /**
   * Takes vectors and hands out the next texts. A dreamer's key is for every text; an agent's ticket or key
   * only for what it wrote itself. The vectors were checked against the instance's model (parseVectors).
   * Null: the ticket is not good any more.
   */
  async handVectors(client: Client, req: VectorsRequest, ticket?: string): Promise<VectorsResponse | null> {
    this.userId(client);
    const none = { taken: 0, ignored: req.vectors.map((v) => v.id), texts: [], waiting: 0 };
    if (!this.takesVectors) return none;
    const now = Date.now();
    let since = now - TICKET_REACH_MS;
    let savedIn: string | undefined;
    if (ticket !== undefined) {
      this.sweepTickets(now);
      const held = this.meta(`ticket:${await sha256Hex(ticket)}`);
      const t = held ? (JSON.parse(held) as { client: string; since: number; scope?: string }) : null;
      if (t?.client !== client.id) return null;
      since = t.since;
      savedIn = t.scope;
    }
    const by = client.grants.compute === true ? null : this.writtenBy(client, since, savedIn);
    this.sameAtomModel();
    const model = this.embeddingModel;
    const binds = this.vectorBinds(by);
    const sent = new Map(req.vectors.map((v) => [v.id, v.vector]));
    const done = new Set<string>();
    const notes: string[] = [];
    const ids = [...sent.keys()].filter((id) => id.startsWith("i:")).map((id) => id.split(":")[1]!);
    for (const i of ids.length ? this.sql.exec(`SELECT DISTINCT i.id, i.kind, i.content ${MemoryObject.UNEMBEDDED} AND i.id IN (SELECT value FROM json_each(?5))`, ...binds, JSON.stringify(ids)).toArray() : []) {
      const id = `i:${i.id}:${fnv1a(String(i.content))}`;
      const vector = sent.get(id);
      if (!vector) continue;
      this.sql.exec(
        "INSERT INTO embeddings (item_id, model, vec) VALUES (?, ?, ?) ON CONFLICT (item_id) DO UPDATE SET model = excluded.model, vec = excluded.vec",
        i.id, model, encodeVector(vector),
      );
      done.add(id);
      if (i.kind === "note") notes.push(String(i.id));
    }
    this.embedded(notes);
    const labels = [...sent.keys()].filter((id) => id.startsWith("l:")).map((id) => id.slice(2));
    for (const l of labels.length ? this.sql.exec(`SELECT DISTINCT t.label ${MemoryObject.UNEMBEDDED_LABELS} AND t.label IN (SELECT value FROM json_each(?5))`, ...binds, JSON.stringify(labels)).toArray() : []) {
      this.saveLabel(String(l.label), sent.get(`l:${l.label}`)!);
      done.add(`l:${l.label}`);
      this.labelCache = null;
    }
    const atoms = [...new Set([...sent.keys()].filter((id) => id.startsWith("a:")).map((id) => id.split(":")[1]!))];
    if (atoms.length) {
      for (const a of this.atoms.unembedded(atoms.length, by, atoms)) {
        const parts = this.atomTexts(a).map((t) => ({ id: t.id, vector: sent.get(t.id) }));
        if (parts.some((p) => !p.vector)) continue;
        this.atoms.saveVectors(a.id, model, parts[0]!.vector!, parts[1]?.vector ?? null);
        for (const p of parts) done.add(p.id);
      }
      if (!this.atoms.unembedded(1).length) this.sql.exec("DELETE FROM jobs WHERE kind = 'embed'");
    }
    // The index write is the outbox's: it finds the stored vectors now.
    if (done.size) await this.kick(100);
    return { taken: done.size, ignored: [...sent.keys()].filter((id) => !done.has(id)), texts: this.textsWithoutVector(req.want, by), waiting: this.countWithoutVector(by) };
  }

  /**
   * Once per OUTBOX_REQUEUE_MS: rows that were set aside get one more try each, and
   * items without a vector of the current embedding model (their row was lost, or the model
   * changed) are queued again. Archived items and the earlier wordings of rewritten notes
   * stay out: recall never returns them.
   */
  private requeueOutbox(): void {
    const now = Date.now();
    if (now - Number(this.meta("outbox_requeue_at") ?? 0) < OUTBOX_REQUEUE_MS) return;
    this.setMeta("outbox_requeue_at", String(now));
    this.sql.exec("UPDATE outbox SET attempts = ? WHERE attempts >= ?", OUTBOX_MAX_ATTEMPTS - 1, OUTBOX_MAX_ATTEMPTS);
    // MODELS=off: rows already queued wait for models; none are added meanwhile.
    if (this.modelsOff) return;
    this.sql.exec(
      `INSERT INTO outbox (op, item_id, created_at)
       SELECT 'upsert', i.id, 0 FROM items i
       WHERE i.status != 'archived'
         AND NOT EXISTS (SELECT 1 FROM links l WHERE l.dst = i.id AND l.kind = 'reworded_from')
         AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.item_id = i.id AND e.model = ?)
         AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.item_id = i.id AND o.op = 'upsert')
       LIMIT ?`,
      this.embeddingModel,
      OUTBOX_REQUEUE_LIMIT,
    );
  }

  private get embeddingModel(): string {
    return this.env.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL;
  }

  private async embed(texts: string[], lane: "index" | "import" | "search" = "index"): Promise<number[][]> {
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
  private spent = { in: 0, out: 0 };

  private async generate(model: string, system: string, user: string, maxTokens: number, extra?: Record<string, unknown>, json = false): Promise<string> {
    if (this.modelsOff) throw new ModelsOffError();
    if (this.dreamers !== "off") {
      // Dreamers (src/thoughts.ts): the answer comes from a thought, or the job waits for it.
      const thought = await this.think(system, user, maxTokens, { json, thinking: extra?.reasoning_effort !== "none", temperature: 0 });
      if (thought !== null) return thought;
    }
    // Work that can wait has a smaller share of the day.
    const lane = this.run?.kind === "backfill" ? "backfill" : this.run?.kind === "type" && this.run.ref === TYPE_IMPORTS ? "import" : "chat";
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
  private async generateJson<T>(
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

  // -------------------------------------------------------------- dreamers

  /** The job that is running, and how its model calls are answered (src/thoughts.ts). */
  private run: Run | null = null;
  /** True while the alarm or an exchange runs jobs. Never both: they share `run`. */
  private busy = false;
  /** Counts forgets, so a running job can tell that memory was cut while it awaited something. */
  private forgets = 0;
  /** Set while keepWithheld runs. */
  private keeping = false;

  private get dreamers(): DreamersMode {
    return dreamersMode(this.env);
  }

  /** The OpenAI-compatible server that does the generative work in place of Workers AI, when one is set. */
  private get endpoint(): Endpoint | null {
    return this.env.AI instanceof Endpoint ? this.env.AI : null;
  }

  /** INGESTION=dreamer: the instance makes no vectors of what comes in (src/env.ts), unless its endpoint does. */
  private get ingestsByDreamer(): boolean {
    return ingestionByDreamer(this.env) && !this.endpoint?.settings.embeddingModel;
  }

  /** INGESTION=dreamer: the instance reads nothing of what comes in. With an endpoint it does, when no dreamer did. */
  private get readsByDreamer(): boolean {
    return ingestionByDreamer(this.env) && !this.endpoint;
  }

  /** DREAMERS as it holds for one kind of job: INGESTION=dreamer makes it "only" for the work on what comes in. */
  private dreamersFor(kind: string): DreamersMode {
    return this.readsByDreamer && INGESTION_JOBS.includes(kind) ? "only" : this.dreamers;
  }

  /** SQL condition on parked jobs that the instance's own model takes over when the dreamer's patience is up. */
  private get fallsBack(): string {
    if (this.dreamers !== "on") return "0";
    return this.readsByDreamer ? `kind NOT IN (${INGESTION_JOBS.map(quoteSql).join(", ")})` : "1";
  }

  /**
   * What earlier, suspended runs of the running job already did: counts and scope names, never
   * memory text. Kept with the job when it is parked (jobs.memo), so a job that waited for
   * thoughts does each step once and reports the same totals as one that ran straight through.
   */
  private get memo(): Record<string, unknown> {
    return this.run?.memo ?? {};
  }

  /**
   * True when one of the person's dreamers can do a class: it passed the exam for it, or is
   * sitting the exam right now. A dreamer whose exam is open counts only while it was seen
   * within EXAM_PRESENT_MS: one that left in the middle must not make every job wait. A row
   * without a model is no dreamer (see `lookIn`; instances wrote such rows before).
   */
  private dreamerFor(cls: WorkClass): boolean {
    const lately = Date.now() - EXAM_PRESENT_MS;
    return this.sql
      .exec("SELECT model, version, exam, last_seen FROM dreamers WHERE model IS NOT NULL")
      .toArray()
      .some((d) => {
        const exam = examOf(d);
        return exam.state === "pending" ? Number(d.last_seen) >= lately : exam.classes[cls];
      });
  }

  /** True when model calls of a class go to a dreamer for this person: always with DREAMERS=only, with INGESTION=dreamer for what comes in, with "on" when a dreamer of theirs can do the class. */
  private dreamersTake(cls: WorkClass): boolean {
    const mode = this.dreamers;
    return mode === "only" || (this.readsByDreamer && INGESTION_CLASSES.includes(cls)) || (mode === "on" && this.dreamerFor(cls));
  }

  /**
   * Whether the running extraction asks a dreamer for atoms too: one that can was here lately and has
   * the room. Once the question is with a dreamer or answered, the job stays with it.
   */
  private dreamerTakesAtoms(system: string, user: string): boolean {
    const pins = this.run?.memo.pins as Record<string, Pin> | undefined;
    const t = pins?.extract && this.sql.exec("SELECT state, extra FROM thoughts WHERE id = ?", pins.extract.t).toArray()[0];
    if (t) {
      if ((JSON.parse(String(t.extra ?? "{}")) as Partial<ThoughtExtra>).atoms !== true) return false;
      if (t.state !== "pending") return true;
    }
    const able = this.atomReaderAround(promptForDreamer(system).length + user.length);
    // It left before it took the question: the next one is put anew, for facts alone.
    if (t && !able) delete pins!.extract;
    return able;
  }

  /** Whether a dreamer that passed the exam question about atoms and has room for this prompt was here lately. */
  private atomReaderAround(chars: number): boolean {
    return this.sql
      .exec("SELECT model, version, exam, context FROM dreamers WHERE model IS NOT NULL AND last_seen >= ?", Date.now() - EXAM_PRESENT_MS)
      .toArray()
      .some((d) => examOf(d).atoms === true && fitsContext(chars, ATOM_EXTRACTION_TOKENS, d.context == null ? null : Number(d.context)));
  }

  /** The same for the job that is running. An exchange never calls the instance's own model. */
  private viaDreamer(cls: WorkClass): boolean {
    const run = this.run;
    if (!run || run.own || this.dreamers === "off") return false;
    return run.exchange || this.dreamersTake(cls);
  }

  /**
   * A model call inside a job, answered through a thought. Returns the answer when it is in,
   * null when the instance's own model is to be asked, and throws Waiting when the job has to
   * wait. The thought is found by the key of the whole call, so an answer can only ever be
   * read by the prompt that asked for it: when memory changed in between, the job builds
   * another prompt, finds no answer under its key and asks again.
   */
  private async think(system: string, user: string, maxTokens: number, extra: ThoughtExtra): Promise<string | null> {
    const run = this.run;
    const cls = classOfPrompt(system);
    if (!run || !cls) {
      if (this.dreamers === "only") throw new Error("DREAMERS=only: a model call outside a job cannot wait for a dreamer");
      return null;
    }
    // From here on the call is a dreamer's: it carries the prompt a dreamer is given. A null
    // from this function sends the caller to the instance's own model with its own prompt.
    system = promptForDreamer(system);
    if (asksForAtoms(system)) extra = { ...extra, atoms: true };
    ({ maxTokens, extra } = callForDreamer(system, maxTokens, extra));
    const slot = run.slot++;
    // A try after answers that could not be used asks at a higher temperature: at 0 the same
    // model would give the same answer again.
    const tries = Number(run.memo.tries ?? 0);
    if (tries > 0) extra = { ...extra, temperature: RETRY_TEMPERATURES[Math.min(tries, RETRY_TEMPERATURES.length) - 1]! };
    const key = await thoughtKey(cls, system, user, maxTokens, extra);
    const now = Date.now();
    const t = this.sql
      .exec("SELECT id, state, slot, result, used_at, model FROM thoughts WHERE job_seq = ? AND key = ? AND state != 'void' ORDER BY created_at, id LIMIT 1", run.seq, key)
      .toArray()[0];
    if (t) run.touched.add(String(t.id));
    if (t?.state === "done") {
      if (t.model != null) run.by.add(String(t.model));
      if (t.used_at == null) {
        this.sql.exec("UPDATE thoughts SET used_at = ? WHERE id = ?", now, t.id);
        run.moved = true;
      }
      return String(t.result ?? "");
    }
    if (!this.viaDreamer(cls)) return null;
    const on = this.dreamersFor(run.kind) === "on";
    if (t?.state === "failed") {
      // The dreamer could not do it. With DREAMERS=on the instance's own model takes the job from
      // here, though never inside an exchange: there the job is left for the alarm.
      if (!on) throw new Error(`thought ${t.id} could not be done by the dreamer`);
      if (run.exchange) throw new Waiting(null, slot);
      run.own = true;
      return null;
    }
    if (t) {
      if (Number(t.slot) !== slot) this.sql.exec("UPDATE thoughts SET slot = ? WHERE id = ?", slot, t.id);
      throw new Waiting(String(t.id), slot);
    }
    // No dreamer of this person can do the class: the alarm lets the instance's own model do it.
    if (on && run.exchange && !this.dreamerFor(cls)) throw new Waiting(null, slot);
    // Memory was cut while this run awaited something: the prompt may quote what was just forgotten.
    if (run.forgets !== this.forgets) throw new Waiting(null, slot);
    // A reflection is queued at night, and a dreamer may come hours later. Its questions are put
    // when the dreamer is there (the exchange runs it after the day's conversations were read),
    // so they are about memory as it is then. Until then it waits without a thought.
    if (!run.exchange && run.kind === "reflect") throw new Waiting(null, slot, true);
    const id = `th_${newId()}`;
    this.sql.exec(
      `INSERT INTO thoughts (id, key, class, job_seq, slot, system, user, max_tokens, extra, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      id, key, cls, run.seq, slot, system, user, maxTokens, JSON.stringify(extra), now,
    );
    run.touched.add(id);
    throw new Waiting(id, slot);
  }

  /**
   * A model call of the running job whose prompt was fixed when it was first asked (see `asked`),
   * as long as its thought is still there: the prompt as it was sent, and the notes it showed.
   * Null when the call was never asked or its thought is gone (forget, the end of patience),
   * and then the job builds the prompt from memory as it is now.
   */
  private pinned(name: string): { user: string; refs: PinRef[]; x?: string } | null {
    const run = this.run;
    if (!run || this.dreamers === "off") return null;
    const pins = run.memo.pins as Record<string, Pin> | undefined;
    const p = pins?.[name];
    if (!p) return null;
    const t = this.sql.exec("SELECT user FROM thoughts WHERE id = ? AND job_seq = ? AND state != 'void'", p.t, run.seq).toArray()[0];
    if (!t) {
      delete pins![name];
      return null;
    }
    return { user: String(t.user), refs: p.refs, ...(p.x === undefined ? {} : { x: p.x }) };
  }

  /**
   * Makes a model call of the running job and, when it has to wait for a thought, pins it
   * under `name`: the thought, and the notes its prompt shows (`refs`, see pinRefs). A later
   * run of the job then asks with the prompt of that thought instead of building one from
   * memory, so the answer is found whatever other jobs wrote in between. What the answer says
   * about a note is used only while that note is unmoved (see `unmoved`). The memo keeps ids
   * and checksums, never text: the text stays in the thought, which forget deletes.
   */
  private async asked<T>(name: string, refs: PinRef[], call: () => Promise<T>, x?: string): Promise<T> {
    try {
      return await call();
    } catch (err) {
      const run = this.run;
      if (err instanceof Waiting && err.thought !== null && run) {
        const pins = (run.memo.pins ??= {}) as Record<string, Pin>;
        // The first wait is for the prompt itself; a later one may be for its "answer again" follow-up.
        pins[name] ??= { t: err.thought, refs, ...(x === undefined ? {} : { x }) };
      }
      throw err;
    }
  }

  /**
   * The model to name for what the running job writes: the dreamer's, when its answers came
   * through thoughts, and the instance's setting otherwise. So a note, a record and the activity
   * log say who did the thinking.
   */
  private author(setting: string): string {
    const by = this.run?.by;
    return by && by.size ? [...by].join(" + ") : setting;
  }

  /** Forgets a pinned call: what it showed has moved, so the job asks again from memory as it is now. */
  private unpin(name: string): void {
    const pins = this.run?.memo.pins as Record<string, Pin> | undefined;
    if (pins) delete pins[name];
  }

  /** Checksums of current notes by id: what a prompt shows of a note (scope, start of validity, text). */
  private sums(ids: string[]): Map<string, string> {
    const out = new Map<string, string>();
    const rows = this.sql
      .exec(`SELECT id, scope, content, valid_from FROM items WHERE kind = 'note' AND status IN ${RECALLABLE} AND id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))
      .toArray();
    for (const r of rows) out.set(String(r.id), noteSum(String(r.scope), r.valid_from == null ? null : Number(r.valid_from), String(r.content)));
    return out;
  }

  /** Notes as a pin keeps them: the id and a checksum of what was shown. */
  private pinRefs(ids: string[]): PinRef[] {
    const sums = this.sums(ids);
    return ids.map((id) => [id, sums.get(id) ?? ""]);
  }

  /** The pinned notes that are still what the prompt showed: there, current, same scope, same text. */
  private unmoved(refs: PinRef[]): Set<string> {
    const sums = this.sums(refs.map(([id]) => id));
    return new Set(refs.filter(([id, sum]) => sum !== "" && sums.get(id) === sum).map(([id]) => id));
  }

  /**
   * A job that was running when the object was stopped, for example over the 30 seconds of CPU an
   * alarm gets, never reached its error handler. The stop counts as a failed try, so the job backs
   * off and gives up like any other instead of coming first again for ever and blocking the rest.
   */
  private countCutOff(): void {
    const seq = this.meta(RUNNING_JOB);
    if (seq === null) return;
    this.sql.exec("DELETE FROM meta WHERE key = ?", RUNNING_JOB);
    const job = this.sql.exec("SELECT kind, attempts FROM jobs WHERE seq = ?", Number(seq)).toArray()[0];
    if (!job) return;
    const attempts = Number(job.attempts) + 1;
    this.sql.exec("UPDATE jobs SET attempts = ?, not_before = ?, last_error = 'stopped before it was done' WHERE seq = ?", attempts, Date.now() + jobBackoff(attempts), Number(seq));
    console.error(`job ${job.kind} was stopped before it was done`, attempts);
  }

  /**
   * Runs one job. Shared by the alarm and by an exchange with a dreamer. A job whose model
   * call waits for a thought is parked: no try is used and no backoff starts, and it runs
   * again from the top when the answer is in. `own` lets the instance's own model answer
   * (DREAMERS=on, after the dreamer's patience).
   */
  private async runJob(job: Row, how: { own?: boolean; exchange?: boolean; want?: number } = {}): Promise<"done" | "waiting" | "again" | "failed"> {
    const seq = Number(job.seq);
    const kind = String(job.kind);
    const ref = String(job.ref);
    let memo: Record<string, unknown> = {};
    try {
      if (job.memo) memo = JSON.parse(String(job.memo)) as Record<string, unknown>;
    } catch {
      // a broken memo starts the job over
    }
    const run: Run = {
      seq, kind, ref, at: job.pinned_at == null ? Date.now() : Number(job.pinned_at), resumed: job.pinned_at != null, slot: 0, touched: new Set(),
      own: this.dreamersFor(kind) !== "only" && (how.own === true || memo.own === true), exchange: how.exchange === true, want: how.want ?? 0, memo, forgets: this.forgets, moved: false, by: new Set(),
    };
    // The dreamer's answers could not be used and the instance's own model is to try (DREAMERS=on):
    // that is the alarm's to do, never an exchange's.
    if (run.own && run.exchange) return "again";
    this.run = run;
    // Written to disk before the work: should the object be stopped in the middle of it, the next start counts the try (countCutOff).
    this.setMeta(RUNNING_JOB, String(seq));
    try {
      await this.ctx.storage.sync();
      if (kind === "extract" && memo.unpaid && !this.viaDreamer("extract")) {
        // No budget unit was taken for this episode, because a dreamer was to do it. The instance's
        // own model does it after all, so the daily cap counts now. Spent: it waits for tomorrow.
        if (!this.takeExtractionBudget()) {
          this.sql.exec("UPDATE jobs SET not_before = ?, last_error = ? WHERE seq = ?", nextMidnight(Date.now()), CAPPED, seq);
          return "waiting";
        }
        delete memo.unpaid;
        this.sql.exec("UPDATE jobs SET memo = ? WHERE seq = ?", JSON.stringify(memo), seq);
      }
      // Patience is over: what the job still waited for is void, and a late answer to it is ignored.
      if (run.own) this.sql.exec("UPDATE thoughts SET state = 'void', done_at = ? WHERE job_seq = ? AND state IN ('pending', 'leased')", Date.now(), seq);
      if (kind === "extract") await this.extract(ref);
      else if (kind === "reflect") await this.reflect(ref.startsWith("at:") ? Number(ref.slice(3)) : run.at, ref);
      else if (kind === "dream") await this.dream(ref);
      else if (kind === "relate") await this.relateByDreamer(ref);
      else if (kind === "backfill") await this.fillAtoms(ref === "own");
      else if (kind === "type") await this.fileRecords(ref);
      else if (kind === "embed") await this.embedAtoms();
      else if (kind === "purge") await this.env.EPISODES.delete(ref);
      this.sql.exec("DELETE FROM jobs WHERE seq = ?", job.seq);
      if (this.dreamers !== "off") this.sql.exec("DELETE FROM thoughts WHERE job_seq = ?", seq);
      return "done";
    } catch (caught) {
      let err = caught;
      if (err instanceof AiLimit) {
        this.putOff(seq, err.until, err.message, run);
        return "waiting";
      }
      if (err instanceof Waiting) {
        const parked = this.park(run, err);
        if (typeof parked === "string") return parked;
        err = parked;
      }
      const attempts = Number(job.attempts) + 1;
      this.sql.exec(
        "UPDATE jobs SET attempts = ?, not_before = ?, last_error = ? WHERE seq = ?",
        attempts,
        Date.now() + jobBackoff(attempts),
        String(err).slice(0, 500),
        job.seq,
      );
      if (this.dreamers !== "off") {
        this.sql.exec("UPDATE jobs SET waiting = 0, voided = 0 WHERE seq = ?", seq);
        if (UNUSABLE_ANSWER.test(String(err))) this.unusable(run);
      }
      console.error(`job ${job.kind} ${job.ref} failed`, String(err));
      return "failed";
    } finally {
      this.sql.exec("DELETE FROM meta WHERE key = ?", RUNNING_JOB);
      this.run = null;
    }
  }

  /**
   * A try failed because the dreamer's answers could not be used. Its thoughts are dropped, so
   * the next try asks again instead of reading the same answers. With DREAMERS=on the next try
   * is the instance's own model. With "only" the next tries ask at a higher temperature, and
   * after DREAMER_TRIES of them the job waits (`stuck` in its memo and in the compute block of
   * stats) until a dreamer with another model or version comes: asking the same one again
   * would only burn its time.
   */
  private unusable({ seq, kind, memo }: Run): void {
    const by = this.sql
      .exec("SELECT DISTINCT t.model AS model, d.version AS version FROM thoughts t LEFT JOIN dreamers d ON d.id = t.dreamer WHERE t.job_seq = ? AND t.dreamer IS NOT NULL", seq)
      .toArray()
      .map((r) => dreamerMark(r.model, r.version));
    this.sql.exec("DELETE FROM thoughts WHERE job_seq = ?", seq);
    delete memo.pins;
    memo.tries = Number(memo.tries ?? 0) + 1;
    memo.tried = [...new Set([...((memo.tried as string[] | undefined) ?? []), ...by])];
    if (this.dreamersFor(kind) === "on") memo.own = true;
    else if (Number(memo.tries) >= DREAMER_TRIES) memo.stuck = memo.tried;
    this.sql.exec("UPDATE jobs SET memo = ?, waiting = ? WHERE seq = ?", JSON.stringify(memo), memo.stuck ? 1 : 0, seq);
  }

  /** Jobs that wait for another model (see `unusable`) run again when a dreamer comes that has not tried them. */
  private unstick(me: DreamerInfo, now: number): void {
    const mark = dreamerMark(me.model, me.version);
    for (const j of this.sql.exec("SELECT seq, memo FROM jobs WHERE waiting = 1 AND json_extract(memo, '$.stuck') IS NOT NULL").toArray()) {
      const memo = JSON.parse(String(j.memo)) as Record<string, unknown>;
      if ((memo.stuck as string[]).includes(mark)) continue;
      delete memo.stuck;
      memo.tries = 0;
      this.sql.exec("UPDATE jobs SET waiting = 0, not_before = ?, memo = ? WHERE seq = ?", now, JSON.stringify(memo), j.seq);
    }
  }

  /**
   * Parks a job that waits for a thought, with its memo and its logical time. Thoughts the run
   * did not ask for again belong to a prompt the job no longer builds: an open one is void (a
   * late answer to it is ignored), an answered one is dropped unread. A job whose prompt changes
   * again and again while it waits would never finish, so after more than MAX_VOIDED such
   * thoughts in a row, without one new answer read, it fails the normal way. Returns that
   * failure, or what became of the job.
   */
  private park(run: Run, signal: Waiting): "waiting" | "again" | "done" | Error {
    const now = Date.now();
    const job = this.sql.exec("SELECT voided, not_before FROM jobs WHERE seq = ?", run.seq).toArray()[0];
    if (!job) {
      // Deleted while it ran (its episode was forgotten): nothing of it stays.
      this.sql.exec("DELETE FROM thoughts WHERE job_seq = ?", run.seq);
      return "done";
    }
    const keep = (waiting: 0 | 1, notBefore: number, voided: number) =>
      this.sql.exec(
        "UPDATE jobs SET waiting = ?, not_before = ?, voided = ?, memo = ?, pinned_at = COALESCE(pinned_at, ?) WHERE seq = ?",
        waiting, notBefore, voided, JSON.stringify(run.memo), run.at, run.seq,
      );
    let voided = run.moved ? 0 : Number(job.voided);
    const since = Number(run.memo.released ?? run.at);
    const on = this.dreamersFor(run.kind) === "on";
    // Only to run again (memory was cut under it, or the instance's own model has to do it): due now.
    if (signal.thought === null) {
      if (signal.visit) {
        // Waits for a dreamer to come; with DREAMERS=on no longer than its patience.
        keep(1, on ? (run.kind === "extract" ? since : now) + patienceMs(this.env) : Number(job.not_before), voided);
        return "waiting";
      }
      keep(0, now, voided);
      return "again";
    }
    let slot = signal.slot;
    for (const t of this.sql.exec("SELECT id, state, slot, used_at FROM thoughts WHERE job_seq = ? AND state != 'void'", run.seq).toArray()) {
      if (run.touched.has(String(t.id))) continue;
      if (t.state === "leased") this.sql.exec("UPDATE thoughts SET state = 'void', done_at = ? WHERE id = ?", now, t.id);
      else this.sql.exec("DELETE FROM thoughts WHERE id = ?", t.id);
      // Thinking that went to waste: still open, or answered and never read.
      if (t.state === "pending" || t.state === "leased" || (t.state === "done" && t.used_at == null)) {
        voided++;
        slot = Number(t.slot);
      }
    }
    if (voided > MAX_VOIDED) return new Error(`the prompt of model call ${slot} changed ${voided} times in a row while its answer was awaited`);
    // With DREAMERS=on the wait ends when the oldest open thought has used up the dreamer's patience.
    const oldest = this.sql.exec("SELECT MIN(created_at) AS t FROM thoughts WHERE job_seq = ? AND state IN ('pending', 'leased')", run.seq).toArray()[0]?.t;
    // A conversation's patience counts from its arrival, or from when it was released to a dreamer: its thought is only made when a dreamer visits.
    keep(1, on ? (run.kind === "extract" ? since : Number(oldest ?? now)) + patienceMs(this.env) : Number(job.not_before), voided);
    return "waiting";
  }

  /** When the next job is due. A job that waits for a dreamer is no reason to wake, except for the end of patience (DREAMERS=on). */
  private nextJobAt(): SqlStorageValue | undefined {
    return this.sql.exec(`SELECT MIN(not_before) AS t FROM jobs WHERE attempts < ? AND (waiting = 0 OR ${this.fallsBack}) AND ${this.jobDoable}`, MAX_JOB_ATTEMPTS).toArray()[0]?.t;
  }

  /**
   * Housekeeping for thoughts, cheap enough for every alarm and exchange: leases that ran out
   * go back to pending, thoughts without a job and old failed or void ones are deleted, and
   * dreamers that stayed away for a month are forgotten. With dreamers off, whatever a former
   * mode left behind is released.
   */
  private tidyThoughts(mode: DreamersMode): void {
    const now = Date.now();
    if (mode === "off") {
      this.sql.exec("UPDATE jobs SET waiting = 0, not_before = MIN(not_before, ?) WHERE waiting = 1", now);
      this.sql.exec("DELETE FROM thoughts");
      return;
    }
    // Jobs from before INGESTION or DREAMERS were set: what was left to the instance's own model is a dreamer's again.
    if (mode === "only" || this.readsByDreamer) {
      this.sql.exec("UPDATE jobs SET memo = json_remove(memo, '$.own') WHERE kind != 'backfill' AND (?1 OR kind IN (SELECT value FROM json_each(?2))) AND json_extract(memo, '$.own') IS NOT NULL", mode === "only" ? 1 : 0, JSON.stringify(INGESTION_JOBS));
    }
    // A conversation that was read waited for vectors before notes could be stored without them.
    this.sql.exec("UPDATE jobs SET waiting = 0, not_before = MIN(not_before, ?), memo = json_remove(memo, '$.vectors') WHERE waiting = 1 AND json_extract(memo, '$.vectors') IS NOT NULL", now);
    // A lease that was kept alive until its hand-out's time was up (see the renewal in `exchange`)
    // is counted for the dreamer that held it, so the person can see one that holds work and does
    // not answer. It counts for nothing else: no try of the job, and the dreamer is handed work as before.
    const over = `t.state = 'leased' AND t.leased_until < ?1 AND t.leased_until >= COALESCE(t.leased_at, t.created_at) + ${MAX_HOLD_SECONDS * 1000}`;
    this.sql.exec(
      `UPDATE dreamers SET timed_out = timed_out + (SELECT COUNT(*) FROM thoughts t WHERE t.dreamer = dreamers.id AND ${over})
       WHERE EXISTS (SELECT 1 FROM thoughts t WHERE t.dreamer = dreamers.id AND ${over})`,
      now,
    );
    this.sql.exec("UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE state = 'leased' AND leased_until < ?", now);
    // Also the thoughts of a job that used up its tries: it never runs again, so nobody would
    // read their answers. Without this they could still be handed out and answered for nothing
    // (a dream pass has up to DREAM_FLYING of them). An answer that comes now is in `ignored`.
    this.sql.exec("DELETE FROM thoughts WHERE job_seq IS NOT NULL AND job_seq NOT IN (SELECT seq FROM jobs WHERE attempts < ?)", MAX_JOB_ATTEMPTS);
    // Not exam rows: an exam can pause for longer than a day (a laptop closed overnight), and its
    // rows go when it is graded or when the dreamer is forgotten.
    // An exam that was opened for a dreamer without a model, before such a dreamer stopped getting one.
    this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer IN (SELECT id FROM dreamers WHERE model IS NULL)");
    this.sql.exec("DELETE FROM thoughts WHERE state IN ('failed', 'void') AND class != 'exam' AND COALESCE(done_at, created_at) < ?", now - DAY_MS);
    this.sql.exec("DELETE FROM thoughts WHERE state = 'done' AND class != 'exam' AND job_seq IS NULL AND done_at < ?", now - DAY_MS);
    for (const d of this.sql.exec("DELETE FROM dreamers WHERE last_seen < ? RETURNING id", now - DREAMER_TTL_MS).toArray()) {
      this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer = ?", d.id);
    }
  }

  /**
   * Called by forget, inside its transaction. Prompts and answers can quote what was just
   * forgotten, so every thought goes, used or not, and the jobs that waited for one run again
   * and ask with what memory holds now. A late answer to a deleted thought is ignored.
   */
  private dropThoughts(): void {
    this.forgets++;
    this.sql.exec("DELETE FROM thoughts WHERE class != 'exam'");
    // An error from before parseJsonObject left them out can quote the first words of an answer.
    this.sql.exec("UPDATE jobs SET last_error = 'Error: model output invalid' WHERE last_error LIKE '%model output invalid%'");
    // Jobs that waited for an answer ask again. A stuck job (see `unusable`) stays where it is:
    // it has no thought, and only another model or version lets it out.
    this.sql.exec("UPDATE jobs SET waiting = 0, not_before = ? WHERE waiting = 1 AND json_extract(memo, '$.stuck') IS NULL", Date.now());
  }

  /**
   * An extraction prompt that was handed out and came back unanswered (the lease ran out, the
   * dreamer left or gave it back) is stale by the next hand-out. It is dropped, and its job
   * waits without a thought again, so the next visit builds the prompt from memory as it is
   * then. Called by an exchange after it took the results, so a late answer is still read.
   * Nothing was answered, so nothing is wasted and no try is counted.
   *
   * A dreamer that asks for nothing (`want` 0) takes nothing away: it only hands in results or
   * renews, and drops nothing but what it held itself and no longer names under `working`. So a
   * prompt whose lease is over (the hand-out's time was up) stays while its slow holder is still
   * at it and nobody has asked for the work, whoever else calls in between: its answer is taken
   * when it comes. The first dreamer that asks for work (`want` above 0), the holder included,
   * gets the prompt built again.
   */
  private unask(me: DreamerInfo, req: ExchangeRequest): void {
    const back = this.sql
      .exec(
        `SELECT j.seq, j.memo FROM jobs j WHERE j.kind = 'extract' AND j.waiting = 1
           AND EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j.seq AND t.state = 'pending' AND t.dreamer IS NOT NULL
                         AND NOT (?3 = 0 AND (t.dreamer != ?1 OR t.id IN (SELECT value FROM json_each(?2)))))
           AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j.seq AND t.state IN ('leased', 'done', 'failed'))`,
        me.id, JSON.stringify(req.working), req.want,
      )
      .toArray();
    // A question about atoms that was put for a dreamer that has left since: nobody else is given it,
    // and it would hold the later conversations of its scope too.
    if (req.want > 0) {
      const open = this.sql
        .exec(
          `SELECT j.seq, j.memo, length(t.system) + length(t.user) AS chars FROM jobs j JOIN thoughts t ON t.job_seq = j.seq
           WHERE j.kind = 'extract' AND j.waiting = 1 AND t.state = 'pending' AND t.dreamer IS NULL AND json_extract(t.extra, '$.atoms') = 1`,
        )
        .toArray();
      back.push(...open.filter((j) => !this.atomReaderAround(Number(j.chars))));
    }
    for (const j of back) {
      let memo: Record<string, unknown> = {};
      try {
        memo = JSON.parse(String(j.memo ?? "{}")) as Record<string, unknown>;
      } catch {
        // a broken memo starts the job over
      }
      delete memo.pins;
      this.sql.exec("DELETE FROM thoughts WHERE job_seq = ? AND state = 'pending'", j.seq);
      this.sql.exec("UPDATE jobs SET memo = ? WHERE seq = ?", JSON.stringify(memo), j.seq);
    }
  }

  /**
   * Conversations that wait to be read by a dreamer and have no thought yet (see `extract`).
   * They are open work of the class "extract" wherever open work is counted.
   */
  private unasked(): number {
    return Number(
      this.sql
        .exec(
          `SELECT COUNT(*) AS n FROM jobs j WHERE j.kind = 'extract' AND j.attempts < ? AND (j.waiting = 1 OR ?)
             AND json_extract(j.memo, '$.stuck') IS NULL AND json_extract(j.memo, '$.own') IS NULL
             AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j.seq AND t.state != 'void')`,
          MAX_JOB_ATTEMPTS, this.dreamersFor("extract") === "only" ? 1 : 0,
        )
        .toArray()[0]?.n ?? 0,
    );
  }

  /**
   * The next job an exchange may run: one job (`seq`), or the first that is due. By kind, then
   * by age: what was said is read first, then filed, and only then does a reflection build its
   * prompts, so the digests of this visit know today's conversations although the reflection
   * was queued in the night before them. Dreaming comes last.
   *
   * A conversation or a reflection that waits for a visit without a thought is due here. A
   * conversation whose prompt is not built yet is left out in two cases: the dreamer did not
   * pass the exam for extraction, or an earlier conversation of the same scope is being read
   * right now. The second keeps the result independent of how many slots a dreamer has: each
   * conversation of a scope is read with what the one before it brought.
   *
   * "Being read right now" is narrow on purpose, so that a conversation nobody can take never
   * stops its scope. The earlier one holds the later one only while
   * - a thought of it is leased and the lease still runs (at most LEASE_SECONDS after the last
   *   renewal, and at most MAX_HOLD_SECONDS after it was handed out, however often it is renewed), or
   * - a thought of it is ready and fits the asking dreamer's context window: it is what this
   *   dreamer is handed next, and only waits for a free slot, or
   * - its answers are in and it is due to run.
   * It does not hold when its prompt fits no window of the asking dreamer (it steps aside for
   * that dreamer), when it is stuck or between two tries (it has no thought then), when its
   * tries are used up, or when the instance's own model is to read it (a thought of it came
   * back as one no dreamer can do, DREAMERS=on). Read later, its facts
   * are put where they belong by event time (see `extract`).
   */
  private dueJob(seq: number | null, exam: ExamResult, left: Set<number>, me: DreamerInfo): Row | undefined {
    return this.sql
      .exec(
        `SELECT seq, kind, ref, attempts, waiting, pinned_at, memo FROM jobs WHERE attempts < ?1 AND (?3 IS NULL OR seq = ?3) AND ${this.jobDoable}
           AND ((waiting = 0 AND not_before <= ?2)
             OR (waiting = 1 AND ?3 IS NULL AND kind IN ('reflect', 'extract') AND json_extract(memo, '$.stuck') IS NULL
                 AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = jobs.seq AND t.state IN ('pending', 'leased'))))
           AND NOT (kind = 'extract' AND json_extract(memo, '$.own') IS NULL
                    AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = jobs.seq AND t.state != 'void')
                    AND (?4 = 0 OR EXISTS (
                      SELECT 1 FROM jobs j2 JOIN episodes e2 ON e2.id = j2.ref JOIN episodes e1 ON e1.id = jobs.ref
                      WHERE j2.kind = 'extract' AND j2.seq < jobs.seq AND e2.scope = e1.scope AND j2.attempts < ?1
                        AND json_extract(j2.memo, '$.own') IS NULL AND json_extract(j2.memo, '$.stuck') IS NULL
                        AND (EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j2.seq
                                       AND ((t.state = 'leased' AND t.leased_until >= ?2)
                                         OR (t.state = 'pending' AND (?5 IS NULL OR (length(t.system) + length(t.user) + 2) / 3 + t.max_tokens <= ?5))))
                          OR (j2.waiting = 0 AND j2.not_before <= ?2
                              AND EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j2.seq AND t.state = 'done')
                              AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.job_seq = j2.seq AND t.state = 'failed'))))))
         ORDER BY CASE kind WHEN 'purge' THEN 0 WHEN 'extract' THEN 1 WHEN 'type' THEN 2 WHEN 'reflect' THEN 3 ELSE 4 END, seq LIMIT 20`,
        MAX_JOB_ATTEMPTS, Date.now(), seq, exam.classes.extract ? 1 : 0, me.context,
      )
      .toArray()
      .find((j) => !left.has(Number(j.seq)));
  }

  /**
   * Jobs that wait for a dreamer. With DREAMERS=only that is every job that needs a model,
   * parked already or not: a conversation that came in a second ago waits for one just the same.
   * With INGESTION=dreamer the same holds for the work on what comes in.
   */
  private jobsWaiting(): number {
    return Number(
      this.sql
        .exec(
          `SELECT COUNT(*) AS n FROM jobs WHERE attempts < ?1 AND (waiting = 1 OR (?2 AND kind NOT IN ('purge', 'embed') AND NOT (kind = 'reflect' AND ref = 'tidy'))
             OR (?3 AND kind IN (SELECT value FROM json_each(?4))))`,
          MAX_JOB_ATTEMPTS, this.dreamers === "only" ? 1 : 0, this.readsByDreamer ? 1 : 0, JSON.stringify(INGESTION_JOBS),
        )
        .toArray()[0]?.n ?? 0,
    );
  }

  /** The `compute` block of stats: what waits for a dreamer, and the person's dreamers. */
  private computeStats() {
    const one = (q: string) => Number(this.sql.exec(q).toArray()[0]?.n ?? 0);
    const dreamers = this.sql
      .exec(
        `SELECT d.name, d.model, d.version, d.exam, d.last_seen, d.thoughts_done, d.context, d.timed_out,
                (SELECT COUNT(*) FROM thoughts t WHERE t.dreamer = d.id AND t.state = 'leased') AS holding,
                (SELECT MIN(COALESCE(t.leased_at, t.created_at)) FROM thoughts t WHERE t.dreamer = d.id AND t.state = 'leased') AS holding_since
         FROM dreamers d WHERE d.model IS NOT NULL ORDER BY d.last_seen DESC, d.id`,
      )
      .toArray();
    // With DREAMERS=only, a kind of work that no dreamer of the person passed the exam for waits
    // for good. The person has to see that, and why: the reason is the exam's note for the class.
    const unserved: { class: string; open: number; why: string; needs_context?: number; largest_context?: number }[] = [];
    const only = this.dreamers === "only" ? WORK_CLASSES : this.readsByDreamer ? INGESTION_CLASSES : [];
    if (only.length) {
      const lately = Date.now() - EXAM_PRESENT_MS;
      const open = this.sql.exec("SELECT class, COUNT(*) AS n FROM thoughts WHERE state IN ('pending', 'leased') AND class != 'exam' GROUP BY class").toArray();
      for (const cls of only) {
        const n = Number(open.find((r) => r.class === cls)?.n ?? 0) + (cls === "extract" ? this.unasked() : 0);
        const exams = dreamers.map((d) => ({ name: String(d.name), seen: Number(d.last_seen), exam: examOf(d), context: d.context == null ? null : Number(d.context) }));
        const able = exams.filter((d) => (d.exam.state === "pending" ? d.seen >= lately : d.exam.classes[cls]));
        if (n && able.length) {
          // Dreamers can do this kind of work, but a thought of it is too large for the context
          // window of every one of them. It waits for a larger window, and steps aside meanwhile
          // (see `dueJob`). The person is told what it needs and what the dreamers offer.
          if (able.some((d) => d.context === null)) continue;
          const largest = Math.max(...able.map((d) => d.context!));
          const large = this.sql
            .exec("SELECT (length(system) + length(user) + 2) / 3 + max_tokens AS need FROM thoughts WHERE state = 'pending' AND class = ?", cls)
            .toArray()
            .map((t) => Number(t.need))
            .filter((need) => need > largest);
          if (!large.length) continue;
          const needs = Math.max(...large);
          const offer = able.map((d) => `${d.name}: ${d.context}`).join(", ");
          unserved.push({
            class: cls, open: large.length, needs_context: needs, largest_context: largest,
            why: `needs a context window of ${needs} tokens; your dreamers offer ${offer}; give a dreamer a larger context window`,
          });
          continue;
        }
        if (!n) continue;
        const why = exams.map((d) => {
          if (d.exam.state === "pending") return `${d.name}: has not finished its exam`;
          const reason = (d.exam.note ?? "").split("; ").find((part) => part.startsWith(`${cls}: `));
          return `${d.name}: ${reason ? reason.slice(cls.length + 2) : "did not pass the exam for it"}`;
        });
        unserved.push({ class: cls, open: n, why: why.length ? why.join("; ") : "no dreamer has connected yet" });
      }
    }
    return {
      mode: this.dreamers,
      // INGESTION=dreamer: texts that are found by their words only until a dreamer made their vectors.
      ...(this.ingestsByDreamer ? { texts_waiting: one(`SELECT COUNT(*) AS n FROM outbox WHERE op = 'upsert' AND NOT ${this.outboxDoable}`) } : {}),
      jobs_waiting: this.jobsWaiting(),
      // Jobs whose answers could not be used after DREAMER_TRIES tries: they wait for another model or dreamer version.
      stuck: one("SELECT COUNT(*) AS n FROM jobs WHERE waiting = 1 AND json_extract(memo, '$.stuck') IS NOT NULL AND attempts < " + MAX_JOB_ATTEMPTS),
      // Thoughts that are out or ready, and conversations whose thought is made when a dreamer visits.
      open: one("SELECT COUNT(*) AS n FROM thoughts WHERE state IN ('pending', 'leased') AND class != 'exam'") + this.unasked(),
      unserved,
      dreamers: dreamers
        .map((d) => ({
          name: String(d.name), model: d.model == null ? null : String(d.model), version: d.version == null ? null : String(d.version),
          last_seen: iso(d.last_seen), exam: examOf(d).state, thoughts_done: Number(d.thoughts_done),
          // What it holds right now and since when, and how many hand-outs it kept alive to the end without answering.
          holding: Number(d.holding), holding_since: d.holding_since == null ? null : iso(d.holding_since), timed_out: Number(d.timed_out),
        })),
    };
  }

  /**
   * One exchange with a dreamer (src/compute.ts): takes its finished thoughts, runs the jobs
   * that waited for them and whatever else is due, and hands out the next thoughts. Drives the
   * same pipeline as the alarm, in the same order, and never calls the instance's own chat model.
   */
  async exchange(client: Client, req: ExchangeRequest): Promise<ExchangeResponse> {
    this.userId(client);
    const mode = this.dreamers;
    if (mode === "off" || client.grants.compute !== true) throw new Error("this client may not think for this memory");
    const now = Date.now();
    this.tidyThoughts(mode);
    const me = req.dreamer;
    // A dreamer's id belongs to the key that first used it: another key of the same person cannot
    // renew or give back its leases, or take over its exam.
    const owner = this.sql.exec("SELECT client_id FROM dreamers WHERE id = ?", me.id).toArray()[0];
    if (owner && owner.client_id !== client.id) throw new Error(OTHER_KEY);
    if (me.model === null) return this.lookIn(req);
    this.sql.exec(
      `INSERT INTO dreamers (id, client_id, name, version, model, context, capacity, tps, first_seen, last_seen)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
       ON CONFLICT (id) DO UPDATE SET client_id = excluded.client_id, name = excluded.name, version = excluded.version, model = excluded.model,
         context = excluded.context, capacity = excluded.capacity, tps = COALESCE(excluded.tps, tps), last_seen = excluded.last_seen`,
      me.id, client.id, me.name, me.version, me.model, me.context, me.capacity, me.tokensPerSecond, now,
    );
    this.unstick(me, now);
    const logged = Number(this.sql.exec("SELECT COALESCE(MAX(seq), 0) AS n FROM audit").toArray()[0]?.n ?? 0);

    // 1. What the dreamer hands in. A thought is taken from the dreamer that holds it, or while
    // nobody else has taken it since: its answer belongs to its prompt, whoever was slow.
    const ignored: string[] = [];
    const answered: number[] = [];
    for (const r of req.results) {
      const t = this.sql.exec("SELECT id, class, job_seq, state, dreamer FROM thoughts WHERE id = ?", r.id).toArray()[0];
      const mine = t && ((t.state === "leased" && t.dreamer === me.id) || (t.state === "pending" && (t.class !== "exam" || t.dreamer === me.id)));
      if (!t || !mine) {
        ignored.push(r.id);
        continue;
      }
      if (r.text !== undefined) {
        this.sql.exec(
          "UPDATE thoughts SET state = 'done', result = ?, model = ?, usage = ?, dreamer = ?, leased_until = NULL, done_at = ? WHERE id = ?",
          r.text, me.model, JSON.stringify(r.usage ?? {}), me.id, now, t.id,
        );
        this.sql.exec("UPDATE dreamers SET thoughts_done = thoughts_done + 1, tokens_out = tokens_out + ? WHERE id = ?", r.usage?.completion_tokens ?? 0, me.id);
      } else if (r.retry) {
        // The dreamer could not finish for a reason of its own: anyone may take it again.
        this.sql.exec("UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE id = ?", t.id);
        continue;
      } else {
        this.sql.exec("UPDATE thoughts SET state = 'failed', error = ?, dreamer = ?, leased_until = NULL, done_at = ? WHERE id = ?", r.error ?? "", me.id, now, t.id);
      }
      if (t.job_seq == null) continue;
      // The job runs again once nothing it asked for is open any more. A dream pass runs again
      // with every answer: its neighbourhoods are independent of each other, and the next one
      // goes out in the exchange that brought this answer.
      const freed = this.sql
        .exec(
          `UPDATE jobs SET waiting = 0, not_before = ?1 WHERE seq = ?2 AND waiting = 1
             AND (kind = 'dream' OR NOT EXISTS (SELECT 1 FROM thoughts WHERE job_seq = ?2 AND state IN ('pending', 'leased'))) RETURNING seq`,
          now, t.job_seq,
        )
        .toArray();
      if (freed.length) answered.push(Number(t.job_seq));
    }

    // 2. Leases: renewed for what is still being thought about, given back when the dreamer leaves.
    for (const id of req.working) {
      // Also one whose lease ran out a moment ago and that nobody else took: the dreamer is still at it.
      // Only within the time one hand-out can be kept alive, counted from the hand-out: after
      // that the lease ends where it is and is not taken up again (MAX_HOLD_SECONDS).
      this.sql.exec(
        `UPDATE thoughts SET state = 'leased', leased_until = MIN(?1 + ?4, COALESCE(leased_at, created_at) + ?5)
         WHERE id = ?2 AND dreamer = ?3 AND (state = 'leased' OR (state = 'pending' AND class != 'exam')) AND COALESCE(leased_at, created_at) + ?5 > ?1`,
        now, id, me.id, LEASE_SECONDS * 1000, MAX_HOLD_SECONDS * 1000,
      );
    }
    // A thought leased to this dreamer that the exchange neither answered nor names is not being
    // thought about: its process ended without a goodbye and a new one is asking. It goes back
    // in the queue now instead of when its lease runs out, so a dreamer that was stopped hard
    // goes on with its next exchange. It is handed out again like any other thought; a late
    // answer to it is still taken while nobody else was handed the work.
    this.sql.exec(
      "UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE state = 'leased' AND dreamer = ?1 AND id NOT IN (SELECT value FROM json_each(?2))",
      me.id, JSON.stringify(req.working),
    );
    if (req.leaving) this.sql.exec("UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE state = 'leased' AND dreamer = ?", me.id);

    this.unask(me, req);

    // 3. The exam, 4. the jobs, 5. the next thoughts.
    const exam = this.examine(me, now, req.retakeExam === true);
    if (!req.leaving && exam.state !== "pending") this.releaseTo(exam);
    const pumped = req.leaving ? true : await this.pump(me, exam, req.want, answered);
    const thoughts = req.leaving ? [] : this.lease(me, exam, req.want);

    const byClass: Record<string, number> = {};
    for (const r of this.sql.exec("SELECT class, COUNT(*) AS n FROM thoughts WHERE state IN ('pending', 'leased') GROUP BY class").toArray()) byClass[String(r.class)] = Number(r.n);
    const unasked = this.unasked();
    if (unasked) byClass.extract = (byClass.extract ?? 0) + unasked;
    const mine =
      Number(this.sql.exec("SELECT COUNT(*) AS n FROM thoughts WHERE state = 'leased' AND dreamer = ?", me.id).toArray()[0]?.n ?? 0) + this.leasable(me, exam, 1).length;
    const soon = this.sql
      .exec("SELECT 1 FROM jobs WHERE waiting = 0 AND attempts < ? AND not_before <= ? AND kind NOT IN ('purge', 'embed') LIMIT 1", MAX_JOB_ATTEMPTS, Date.now() + 60_000)
      .toArray().length;
    // A conversation this dreamer could be handed next (the visit ran out of time before it was reached).
    const more = exam.state !== "pending" && !req.leaving && this.dueJob(null, exam, new Set(), me) !== undefined;
    const done = pumped && mine === 0 && soon === 0 && !more && exam.state !== "pending";

    // What is due and not waiting is the alarm's from here on.
    const pendingVectors = this.sql.exec(`SELECT 1 FROM outbox WHERE attempts < ? AND ${this.outboxDoable} LIMIT 1`, OUTBOX_MAX_ATTEMPTS).toArray().length;
    const next = this.nextJobAt();
    if (pendingVectors) await this.kick(100);
    else if (next !== null && next !== undefined) await this.kick(Math.max(Number(next) - Date.now(), 100));

    return {
      protocol: PROTOCOL,
      thoughts,
      ignored,
      effects: this.effectsSince(logged),
      queue: {
        jobs_waiting: this.jobsWaiting(),
        open: Object.values(byClass).reduce((a, b) => a + b, 0),
        by_class: byClass,
      },
      exam,
      poll_seconds: done ? 60 : 5,
      done,
      ...(this.takesVectors ? { vectors: this.countWithoutVector(null) } : {}),
    };
  }

  /**
   * The exchange of a dreamer that names no model. A dreamer signs in before it has one, to
   * learn whether the sign-in works; fetching a model can then take long, or fail. Without a
   * model it can do no work, so it is not one of the person's dreamers: nothing is written
   * for it (no row, no exam), it is handed nothing, and no job is run or parked on its
   * account. With DREAMERS=on the person's work goes on with the instance's own model as if
   * it had not called. A dreamer of the same id that named a model before stays as it is.
   *
   * The answer is the usual one and true: what waits, no thoughts, and an exam that is not
   * sat yet, with the reason. A result needs a model that wrote it, so every result is in
   * `ignored`. `leaving` still gives back what the id holds.
   */
  private lookIn(req: ExchangeRequest): ExchangeResponse {
    if (req.leaving) this.sql.exec("UPDATE thoughts SET state = 'pending', leased_until = NULL WHERE state = 'leased' AND dreamer = ?", req.dreamer.id);
    const byClass: Record<string, number> = {};
    for (const r of this.sql.exec("SELECT class, COUNT(*) AS n FROM thoughts WHERE state IN ('pending', 'leased') AND class != 'exam' GROUP BY class").toArray()) byClass[String(r.class)] = Number(r.n);
    const unasked = this.unasked();
    if (unasked) byClass.extract = (byClass.extract ?? 0) + unasked;
    return {
      protocol: PROTOCOL,
      thoughts: [],
      ignored: req.results.map((r) => r.id),
      effects: [],
      queue: { jobs_waiting: this.jobsWaiting(), open: Object.values(byClass).reduce((a, b) => a + b, 0), by_class: byClass },
      exam: EXAM_NO_MODEL,
      poll_seconds: 60,
      done: false,
    };
  }

  /**
   * The exam of a dreamer for the model it reports: the stored result, or the questions it
   * still has to answer. The questions are the real system prompts with made-up input, graded
   * by the validators the jobs use (src/thoughts.ts). It keeps a person from spending hours on
   * a model that cannot do the work. It is not a trust boundary: the guards check every answer.
   */
  private examine(me: DreamerInfo, now: number, retake = false): ExamResult {
    const model = dreamerMark(me.model, me.version);
    if (retake) {
      // The person asked for the exam again (a fixed model server, other settings): the stored
      // result for what this dreamer runs now is dropped, and so is an exam it was sitting.
      const kept = this.sql.exec("SELECT exam FROM dreamers WHERE id = ?", me.id).toArray()[0]?.exam;
      let all: Record<string, unknown> = {};
      try {
        all = JSON.parse(String(kept ?? "{}")) as Record<string, unknown>;
      } catch {
        // a broken record starts over
      }
      delete all[model];
      this.sql.exec("UPDATE dreamers SET exam = ? WHERE id = ?", JSON.stringify(all), me.id);
      this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer = ?", me.id);
    }
    const row = this.sql.exec("SELECT model, version, exam FROM dreamers WHERE id = ?", me.id).toArray()[0];
    const stored = examOf(row, true);
    if (stored.state !== "pending") return stored;
    // A stored result that answered other questions (the instance gained or lost a case since)
    // is dropped here, at the dreamer's exchange, so everyone sees that it sits the exam again.
    if (examOf(row).state !== "pending") {
      try {
        const kept = JSON.parse(String(row?.exam ?? "{}")) as Record<string, unknown>;
        delete kept[model];
        this.sql.exec("UPDATE dreamers SET exam = ? WHERE id = ?", JSON.stringify(kept), me.id);
      } catch {
        // a broken record starts over below
      }
    }
    const asked = () =>
      this.sql
        .exec("SELECT state, result, extra FROM thoughts WHERE class = 'exam' AND dreamer = ?", me.id)
        .toArray()
        .map((t) => ({ state: String(t.state), result: t.result, ...(JSON.parse(String(t.extra)) as { exam: string; model: string }) }));
    let rows = asked();
    if (!rows.length || rows.some((t) => t.model !== model) || EXAM_CASES.some((c) => !rows.some((t) => t.exam === c.name))) {
      // A new dreamer, a new model, or questions that are no longer the exam's (the instance was
      // updated while the dreamer was away): it sits the exam from the start.
      this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer = ?", me.id);
      for (const c of EXAM_CASES) {
        const fits = fitsContext(c.system.length + c.user.length, c.maxTokens, me.context);
        this.sql.exec(
          `INSERT INTO thoughts (id, key, class, slot, system, user, max_tokens, extra, state, dreamer, error, created_at, done_at)
           VALUES (?, ?, 'exam', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          `th_${newId()}`, `exam:${me.id}:${c.name}`, c.system, c.user, c.maxTokens,
          JSON.stringify({ json: c.json, thinking: c.thinking, temperature: 0, exam: c.name, model }),
          fits ? "pending" : "failed", me.id, fits ? null : "does not fit the context window", now, fits ? null : now,
        );
      }
      this.sql.exec("UPDATE dreamers SET exam_model = ? WHERE id = ?", me.model, me.id);
      rows = asked();
    }
    if (rows.some((t) => t.state === "pending" || t.state === "leased")) return examResult({});
    const reasons: Record<string, string | null> = {};
    for (const c of EXAM_CASES) {
      const t = rows.find((x) => x.exam === c.name);
      reasons[c.name] = t?.state === "done" ? c.grade(String(t.result ?? "")) : "the dreamer could not answer";
    }
    const result = examResult(reasons);
    let all: Record<string, ExamResult> = {};
    try {
      all = JSON.parse(String(row?.exam ?? "{}")) as Record<string, ExamResult>;
    } catch {
      // a broken record starts over
    }
    delete all[model];
    all[model] = { ...result, asked: examAsked() } as ExamResult;
    // The newest few models are enough to switch back and forth without a new exam.
    for (const old of Object.keys(all).slice(0, -8)) delete all[old];
    this.sql.exec("UPDATE dreamers SET exam = ?, exam_model = ? WHERE id = ?", JSON.stringify(all), me.model, me.id);
    this.sql.exec("DELETE FROM thoughts WHERE class = 'exam' AND dreamer = ?", me.id);
    return result;
  }

  /**
   * Pending thoughts a dreamer may take, most urgent first: only classes it passed (while the
   * exam runs, only its exam questions), and only what fits its context window. A thought that
   * fits no dreamer waits for a bigger one, or for the end of patience. Within a class, what
   * this dreamer held last comes first: work it gave back goes to it again.
   */
  private leasable(me: DreamerInfo, exam: ExamResult, limit: number, upTo = 9): Row[] {
    if (limit <= 0) return [];
    const classes: ThoughtClass[] = (exam.state === "pending" ? (["exam"] as ThoughtClass[]) : WORK_CLASSES.filter((c) => exam.classes[c])).filter((c) => PRIORITY[c] <= upTo);
    const order = Object.entries(PRIORITY).map(([c, p]) => `WHEN '${c}' THEN ${p}`).join(" ");
    return this.sql
      .exec(
        `SELECT id FROM thoughts
         WHERE state = 'pending' AND class IN (SELECT value FROM json_each(?1)) AND (class != 'exam' OR dreamer = ?2)
           AND (?3 IS NULL OR (length(system) + length(user) + 2) / 3 + max_tokens <= ?3)
           AND (job_seq IS NULL OR job_seq IN (SELECT seq FROM jobs WHERE attempts < ?5))
           AND (?6 OR class = 'exam' OR json_extract(extra, '$.atoms') IS NULL)
         ORDER BY CASE class ${order} ELSE 9 END, (dreamer IS ?2) DESC, created_at, id LIMIT ?4`,
        JSON.stringify(classes), me.id, me.context, limit, MAX_JOB_ATTEMPTS, exam.atoms ? 1 : 0,
      )
      .toArray();
  }

  /** Leases up to `want` thoughts to a dreamer. */
  private lease(me: DreamerInfo, exam: ExamResult, want: number): WireThought[] {
    const now = Date.now();
    const until = now + LEASE_SECONDS * 1000;
    return this.leasable(me, exam, want).map(({ id }) => {
      const t = this.sql
        .exec("UPDATE thoughts SET state = 'leased', dreamer = ?, leased_until = ?, leased_at = ? WHERE id = ? RETURNING id, class, system, user, max_tokens, extra", me.id, until, now, id)
        .toArray()[0]!;
      const extra = JSON.parse(String(t.extra ?? "{}")) as Partial<ThoughtExtra>;
      return {
        id: String(t.id), class: String(t.class) as ThoughtClass, system: String(t.system), user: String(t.user), max_tokens: Number(t.max_tokens),
        temperature: extra.temperature ?? 0, json: extra.json === true, thinking: extra.thinking === true, lease_seconds: LEASE_SECONDS,
      };
    });
  }

  /**
   * The pipeline of the alarm, driven by an exchange: the vector outbox first, then jobs. The
   * jobs whose thought was just answered run first. Then more work is started until the
   * dreamer can be handed what it asked for, nothing is left to run, or about PUMP_MS have
   * passed. False when the alarm is at work right now: it runs what was answered.
   */
  private async pump(me: DreamerInfo, exam: ExamResult, want: number, answered: number[]): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    try {
      const userId = this.meta("user_id")!;
      const deadline = Date.now() + PUMP_MS;
      const first = [...answered];
      const left = new Set<number>();
      const due = (seq: number | null) => this.dueJob(seq, exam, left, me);
      // The thoughts that go out before those of a job of this kind. While the dreamer can be handed
      // enough of them, the job need not start yet; a job of an earlier kind still does.
      const ahead: Record<string, number> = { extract: PRIORITY.extract, type: PRIORITY.records, reflect: PRIORITY.entities, dream: PRIORITY.dream, backfill: PRIORITY.dream };
      for (let round = 0; round < 200 && Date.now() < deadline; round++) {
        if ((await this.drainOutbox(userId)) !== "ok") break;
        this.wakeDream();
        let job: Row | undefined;
        while (!job && first.length) job = due(first.shift()!);
        if (!job) {
          job = due(null);
          if (this.leasable(me, exam, want, job ? (ahead[String(job.kind)] ?? 0) : 9).length >= want) break;
          // Conversations that this dreamer will read are still waiting for the one before them.
          // A reflection or a dream pass does not start ahead of them: it would write its digests
          // and merges without what they bring. Filing records goes on.
          if ((!job || job.kind === "reflect" || job.kind === "dream" || job.kind === "backfill") && exam.classes.extract && this.unasked() > 0) break;
        }
        if (!job) {
          // Nothing else to run: dreaming takes what is left of the dreamer's time, then older notes do.
          if (!this.startDream(exam) && !this.startRelate(exam) && !this.startBackfill(me, exam)) break;
          continue;
        }
        // "again": the alarm runs it, with the instance's own model if need be.
        if ((await this.runJob(job, { exchange: true, want })) === "again") left.add(Number(job.seq));
        // Reflection (and dreaming) can merge or rewrite notes, which drops their records: file them again.
        if (job.kind === "reflect" || job.kind === "dream") this.queueRecords();
      }
      return true;
    } finally {
      this.busy = false;
    }
  }

  /**
   * Starts a dream job for a dreamer that has nothing else to do, when the pass is unfinished
   * or notes arrived since it ended. Its ref "dreamer" skips the wait for a quiet memory: the
   * person started a dreamer on purpose, and an answer to a stale prompt is never read.
   */
  private startDream(exam: ExamResult): boolean {
    if (!exam.classes.dream || !this.dreamingOn || !this.extractionEnabled || this.dreamPending() || this.dreamDay().paused) return false;
    const s = this.dreamState();
    if (s.doneAt !== undefined) {
      const fresh = this.sql
        .exec(`SELECT 1 FROM items i WHERE i.kind = 'note' AND i.status = 'active' AND i.origin != 'reflection' AND i.created_at > ? AND NOT ${FOREIGN} LIMIT 1`, s.doneAt)
        .toArray()[0];
      if (!fresh && !this.meta("dream_late") && !this.dreamReviewSeed()) return false;
      this.nextDreamPass(s);
    }
    this.sql.exec("DELETE FROM meta WHERE key = 'dream_wake'");
    this.enqueue("dream", "dreamer");
    return true;
  }

  // ------------------------------------------------------ atoms of older notes (src/atom-backfill.ts)

  /** The pass over notes without atoms. Null when it is off or through. */
  private backfillState(): BackfillState | null {
    if (!this.atomsOn || !this.extractionEnabled || backfillDaily(this.env) === null) return null;
    const kept = this.meta("atom_backfill");
    const s = kept ? (JSON.parse(kept) as BackfillState) : newBackfill(this.sql);
    return s.done ? null : s;
  }

  private saveBackfill(s: BackfillState): void {
    this.setMeta("atom_backfill", JSON.stringify(s));
  }

  /** Queues the next group of older notes. False, and the pass is through, when none is left. */
  private queueBackfill(s: BackfillState, ref: "own" | "dreamer"): boolean {
    const notes = nextNotes(this.sql, s);
    if (!notes.length) {
      this.saveBackfill({ ...s, scopes: {}, done: true });
      return false;
    }
    this.saveBackfill(s);
    this.enqueue("backfill", ref, 0, { ids: notes.map((n) => n.id), scope: notes[0]!.scope, row: notes.at(-1)!.row, ...(ref === "own" ? { own: true } : {}) });
    return true;
  }

  private backfillJob(): string | null {
    const job = this.sql.exec("SELECT ref FROM jobs WHERE kind = 'backfill' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray()[0];
    return job ? String(job.ref) : null;
  }

  /**
   * Older notes for the instance's own model: a few groups a day, in quiet times, and only when no dreamer
   * that can do it came for as long as its patience lasts. Returns when to look again.
   */
  private scheduleBackfill(): number | null {
    const daily = backfillDaily(this.env);
    if (!daily || this.dreamersFor("backfill") === "only") return null;
    const s = this.backfillState();
    if (!s || this.backfillJob() !== null) return null;
    let at = Math.max(s.at, this.lastActivity() + DREAM_IDLE_MS);
    if (this.dreamers === "on") {
      for (const d of this.sql.exec("SELECT model, version, exam, context, last_seen FROM dreamers WHERE model IS NOT NULL").toArray()) {
        const exam = examOf(d);
        const able = exam.state === "pending" || (exam.atoms === true && exam.classes.dream && fitsContext(BACKFILL_CHARS, BACKFILL_TOKENS, d.context == null ? null : Number(d.context)));
        if (able) at = Math.max(at, Number(d.last_seen) + patienceMs(this.env));
      }
    }
    if (at > Date.now()) return at;
    return this.queueBackfill(s, "own") ? Date.now() : null;
  }

  /** Older notes for a dreamer that has nothing else to do. It takes the place of a group that waits for the instance's own model. */
  private startBackfill(me: DreamerInfo, exam: ExamResult): boolean {
    if (!exam.classes.dream || !exam.atoms || !fitsContext(BACKFILL_CHARS, BACKFILL_TOKENS, me.context)) return false;
    const s = this.backfillState();
    if (!s || this.backfillJob() === "dreamer") return false;
    this.sql.exec("DELETE FROM jobs WHERE kind = 'backfill'");
    return this.queueBackfill(s, "dreamer");
  }

  /**
   * One group of older notes gets its atoms. The claim, the trust and whose words it is come from the note,
   * the model only adds fields. The place in the pass is kept after every group, so it can stop anywhere.
   */
  private async fillAtoms(own: boolean): Promise<void> {
    const run = this.run!;
    const { ids, scope, row } = run.memo as { ids: string[]; scope: string; row: number };
    const s = this.backfillState();
    // The patience for a dreamer is over: scheduleBackfill decides who is asked next.
    if (!s || (run.own && !own) || (own && this.dreamersFor("backfill") === "only")) return;
    const passed = () => this.saveBackfill({ ...s, scopes: { ...s.scopes, [scope]: row }, tries: 0 });
    const shown = stillBare(this.sql, ids, scope);
    if (!shown.length) return passed();
    const registry = await loadRegistry(this.env);
    const system = backfillPrompt(registry.registry);
    const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
    if (own) {
      const day = utcDay(Date.now());
      const [d, n] = s.spent.split("|");
      const count = d === day ? Number(n) : 0;
      if (count >= (backfillDaily(this.env) ?? 0)) return this.saveBackfill({ ...s, at: nextMidnight(Date.now()) });
      Object.assign(s, { spent: `${day}|${count + 1}`, at: Date.now() + BACKFILL_PAUSE_MS });
      this.saveBackfill(s);
    }
    let atoms: ReturnType<typeof backfillAtoms> = null;
    let full: number | null = null;
    try {
      const text = own
        ? await this.generate(model, system, backfillInput(shown), BACKFILL_TOKENS, { reasoning_effort: "none" }, true)
        : await this.think(system, backfillInput(shown), BACKFILL_TOKENS, { json: true, thinking: false, temperature: 0 });
      atoms = text === null ? null : backfillAtoms(parseJsonObject(text), shown, registry.registry);
    } catch (err) {
      // The share for work that can wait is used up: the rest is for what happens today.
      if (err instanceof AiLimit) full = err.until;
      else if (err instanceof Waiting) throw err;
      else console.error("older notes got no atoms", String(err));
    }
    // Something was forgotten meanwhile, and the answer may repeat it: the group is asked about again.
    // Or the atoms of older notes were taken back: then the pass is over, and nothing is saved over that.
    if (run.forgets !== this.forgets) return;
    if (full !== null) return this.saveBackfill({ ...s, at: full });
    if (atoms === null) {
      if (s.tries + 1 >= BACKFILL_TRIES) return passed();
      return this.saveBackfill({ ...s, tries: s.tries + 1, ...(own ? { at: Date.now() + BACKFILL_RETRY_MS } : {}) });
    }
    const prompt = (await sha256Hex(system)).slice(0, 16);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      let written = 0;
      // Memory went on while the model was working: only a note that still reads the same gets the answer.
      const same = new Map(shown.map((n) => [n.id, n]));
      for (const n of stillBare(this.sql, ids, scope)) {
        const atom = atoms.get(n.id);
        if (!atom || same.get(n.id)?.content !== n.content || same.get(n.id)?.trust !== n.trust) continue;
        atom.core.said_by = saidBy({ origin: n.origin, client_id: n.client });
        const client: Client = { id: n.client, userId: "", name: n.agent, agent: n.agent, provider: n.provider, grants: { read: [], write: [] } };
        try {
          this.ctx.storage.transactionSync(() =>
            this.atoms.write({ client, atoms: [{ atom, scope, note: n.id, trust: n.trust }], registry, producer: "backfill", prompt, machine: connectionName(client), model: this.author(model), now }, () => null),
          );
          written++;
        } catch (err) {
          console.error("atom of an older note not written", String(err));
        }
      }
      if (written) this.queueAtomVectors();
      this.sql.exec(
        "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'atoms.backfill', ?)",
        now, SYSTEM_EXTRACTION, JSON.stringify({ notes: shown.length, atoms: written, model: this.author(model) }),
      );
      passed();
    });
  }

  /**
   * Takes back what the pass over older notes did: its atoms go, the notes stay as they are, and what those
   * atoms had replaced is current again. The pass is over for good. An atom somebody confirmed, gave a
   * reason for or linked since is kept and counted.
   */
  async removeBackfill(client: Client): Promise<{ removed: number; kept: number }> {
    this.userId(client);
    this.ctx.storage.transactionSync(() => {
      this.saveBackfill({ ...newBackfill(this.sql), done: true });
      // A question that is under way counts as cut off, so its answer is not written.
      this.dropThoughts();
      this.sql.exec("DELETE FROM jobs WHERE kind = 'backfill'");
    });
    const all = this.atoms.backfilled().filter((a) => can(client, "write", a.scope));
    const ids = all.filter((a) => !a.used).map((a) => a.id);
    let removed = 0;
    for (let i = 0; i < ids.length; i += BACKFILL_REMOVE) {
      // Between two steps others get their turn, so what was used meanwhile is looked at again.
      if (i > 0) await new Promise((next) => setTimeout(next, 0));
      const step = this.atoms.backfilled(ids.slice(i, i + BACKFILL_REMOVE)).filter((a) => !a.used).map((a) => a.id);
      this.ctx.storage.transactionSync(() => {
        removed += this.atoms.forget(step);
        this.dropThoughts();
      });
    }
    const kept = all.length - removed;
    this.audit(client, "atoms.backfill.remove", { removed, kept });
    await this.kick();
    return { removed, kept };
  }

  /** What changed since an audit row, as counts per class of work. Never content. */
  private effectsSince(seq: number): Effect[] {
    const out = new Map<string, Effect>();
    const of = (cls: string) => {
      let e = out.get(cls);
      if (!e) out.set(cls, (e = { class: cls, merged: 0, superseded: 0, rewritten: 0, rollups: 0, notes: 0, records: 0 }));
      return e;
    };
    for (const a of this.sql.exec("SELECT action, detail FROM audit WHERE seq > ? AND client_id LIKE 'system:%' ORDER BY seq", seq).toArray()) {
      let d: Record<string, unknown> = {};
      try {
        d = (JSON.parse(String(a.detail ?? "{}")) ?? {}) as Record<string, unknown>;
      } catch {
        // a row without counts
      }
      const n = (k: string) => Number(d[k] ?? 0) || 0;
      if (a.action === "extract") {
        of("extract").notes += n("new") + n("update") + n("contradicts");
        of("extract").superseded += n("update");
      } else if (a.action === "records") of("records").records += n("filed");
      else if (a.action === "reflect") of("reflect").merged += n("merged");
      else if (a.action === "dispute.settle") of("settle").superseded += d.verdict === "newer" || d.verdict === "older" ? 1 : 0;
      else if (a.action === "dream.merge") of("dream").merged++;
      else if (a.action === "dream.supersede") of("dream").superseded++;
      else if (a.action === "dream.rewrite") of("dream").rewritten++;
      else if (a.action === "dream.rollup") of("dream").rollups++;
    }
    return [...out.values()].filter((e) => e.merged + e.superseded + e.rewritten + e.rollups + e.notes + e.records > 0);
  }

  // ------------------------------------------------------ fact extraction

  /**
   * An extraction answer kept from an earlier try of the same job. The numbers the model gave
   * for related notes belong to the prompt of that try, so its labels are dropped and the
   * facts are compared with memory again.
   */
  private keptExtraction(key: string): (Extraction & { prompt?: string }) | null {
    const kept = this.meta(key);
    if (!kept) return null;
    try {
      const e = JSON.parse(kept) as Extraction & { prompt?: string };
      return { facts: e.facts.map((f) => ({ ...f, relation: null, related: null })), entities: e.entities, ...(e.prompt ? { prompt: e.prompt } : {}) };
    } catch {
      this.sql.exec("DELETE FROM meta WHERE key = ?", key);
      return null;
    }
  }

  /**
   * Notes of the given scopes with their embeddings, for exact similarity. `derived` false: only what a
   * single fact may repeat or replace, so without unconfirmed text of others (FOREIGN) and without the
   * rollups of dreaming. `rollups`: only the active rollups of dreaming.
   */
  private candidates(scopes: string[], excludeIds: string[] = [], derived = true, rollups = false) {
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.content, i.trust, i.status, i.origin, i.valid_from, e.vec FROM items i ${this.vectorJoin} embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.kind = 'note' AND i.status IN ${RECALLABLE} AND i.scope IN (SELECT value FROM json_each(?))
           AND i.id NOT IN (SELECT value FROM json_each(?)) ${derived ? "" : `AND NOT ${FOREIGN} AND i.origin != 'reflection'`} ${rollups ? "AND i.origin = 'reflection' AND i.status = 'active'" : ""}
         ORDER BY i.importance DESC LIMIT ?`,
        this.embeddingModel,
        JSON.stringify(scopes),
        JSON.stringify(excludeIds),
        MAX_CANDIDATES,
      )
      .toArray()
      .map(noteFace);
  }

  /** With INGESTION=dreamer a note can wait long for its vector. It is compared by its words until then, not left out. */
  private get vectorJoin(): string {
    return this.ingestsByDreamer ? "LEFT JOIN" : "JOIN";
  }

  /** Current notes by id, in the shape of `candidates`. */
  private notesById(ids: string[]) {
    const rows = this.sql
      .exec(
        `SELECT i.id, i.scope, i.content, i.trust, i.status, i.origin, i.valid_from, e.vec FROM items i ${this.vectorJoin} embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.kind = 'note' AND i.status IN ${RECALLABLE} AND i.id IN (SELECT value FROM json_each(?))`,
        this.embeddingModel,
        JSON.stringify(ids),
      )
      .toArray()
      .map(noteFace);
    return new Map(rows.map((r) => [r.id, r]));
  }

  /**
   * Turns one episode into notes: the extraction model proposes facts, exact
   * repeats are merged, near matches go to the resolver (same, update,
   * contradiction, new), and the trust ladder decides who wins a conflict.
   */
  private async extract(episodeId: string): Promise<void> {
    const ep = this.sql.exec("SELECT * FROM episodes WHERE id = ?", episodeId).toArray()[0];
    if (!ep) return; // forgotten in the meantime
    // An alarm cut off after the notes were written but before its job was deleted runs the
    // job again: the episode would be extracted twice, against its own notes, and pay twice.
    if (this.wasRead(episodeId)) return;
    // With a dreamer to read it, the prompt is built when its thought is handed out, not when the
    // conversation arrived: a backlog stored while no dreamer was there would otherwise be read
    // against memory as the last visit left it, each conversation blind to the ones before it.
    // Until a dreamer comes the job waits without a thought (see `pump`). With DREAMERS=on that
    // is no longer than the patience, counted from the conversation's arrival.
    if (this.run && !this.run.exchange && this.viaDreamer("extract") && !this.pinned("extract")) throw new Waiting(null, 0, true);
    // One before it found no room in today's model volume: it waits as well, before its embedding is paid for.
    const full = dailyNeurons(this.env) === null || this.endpoint ? 0 : Number(this.meta("ai_read_wait") ?? 0);
    if (full > Date.now() && !this.viaDreamer("extract") && this.meta(`extraction:${episodeId}`) === null) throw new AiLimit(full);
    const obj = await this.env.EPISODES.get(String(ep.r2_key));
    if (!obj) return;
    const raw = (await obj.json()) as {
      messages?: { role: string; content: string }[] | null; text?: string | null; conversation?: string | null; client?: { name?: string }; metadata?: { source?: unknown; project?: unknown } | null;
    };
    const messages = raw.messages?.length ? raw.messages : [{ role: "text", content: String(raw.text ?? "") }];
    const hasUser = messages.some((m) => m.role === "user");
    const tEvent = Number(ep.t_event);
    const when = new Date(tEvent);
    let body = messages.map((m) => `[${m.role}] ${m.content}`).join("\n");
    if (body.length > 30_000) body = `${body.slice(0, 15_000)}\n[…]\n${body.slice(-15_000)}`;
    // Memory first: the notes most related to this episode go into the same
    // prompt, so the model can say which of them a fact repeats, updates or contradicts.
    // A job that waited for a dreamer asks with the prompt it sent then (see `asked`): what another
    // job wrote since changes nothing, and the conversation is not embedded again. A related note
    // that moved since it was shown (replaced, reworded, forgotten) is null here, so a label that
    // points at it is not used and its fact is compared with memory as it is now.
    const pin = this.pinned("extract");
    let related: (ReturnType<MemoryObject["candidates"]>[number] | null)[];
    let user: string;
    if (pin) {
      const rows = this.notesById([...this.unmoved(pin.refs)]);
      related = pin.refs.map(([id]) => rows.get(id) ?? null);
      user = pin.user;
    } else {
      const fresh = await this.relatedToEpisode(episodeId, String(ep.scope), messages, body);
      related = fresh;
      user =
        `Episode time: ${when.toISOString()} (${when.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })})\n` +
        `Agent: ${ep.agent} (provider ${ep.provider})\nEpisode scope: ${ep.scope}\nMessages:\n${body}` +
        relatedSection(fresh);
    }
    const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
    // No thinking: on long episodes the flash model spends the whole budget on it, and the JSON comes out cut off.
    // The model's answer is kept until its notes are written. A step that fails after the paid
    // call (the embedding of the facts) then repeats without paying for the extraction again.
    const keptKey = `extraction:${episodeId}`;
    // The same call also gives the fields of atoms, unless the conversation came with atoms of its own.
    // A dreamer is asked for them when it passed that question of the exam, else for facts alone.
    const handles = [ep.session_id, raw.conversation].filter((h): h is string => typeof h === "string" && h !== "");
    const brought = () => this.atoms.brought({ id: episodeId, client: String(ep.client_id), at: Number(ep.created_at) }, handles);
    const registry = this.atomsOn && !brought() ? await loadRegistry(this.env) : null;
    const kept = this.keptExtraction(keptKey);
    const withAtoms = registry && !kept ? atomExtractionPrompt(registry.registry) : null;
    const atomPrompt = withAtoms && (!this.viaDreamer("extract") || this.dreamerTakesAtoms(withAtoms, user)) ? withAtoms : null;
    let extraction: Extraction | null = kept;
    // A kept answer has atoms if it was asked for them, whoever does the rest of the job now.
    const prompt = kept?.prompt ?? (atomPrompt && (await sha256Hex(this.viaDreamer("extract") ? promptForDreamer(atomPrompt) : atomPrompt)).slice(0, 16));
    // Kept while the job was put off, for up to a day: its labels point at the notes shown then, so
    // its facts are compared with memory as it is now instead.
    if (extraction && this.run?.resumed) related = [];
    if (!extraction) {
      const refs = pin ? pin.refs : this.dreamers === "off" ? [] : this.pinRefs(related.map((r) => r!.id));
      const plain = () => this.asked("extract", refs, () => this.generateJson<Extraction>(model, EXTRACTION_PROMPT, user, validateExtraction, 3000, { reasoning_effort: "none" }));
      // The longer call failed twice (a server that refuses its length, a timeout): facts alone may still work.
      const failed = Number(this.sql.exec("SELECT MAX(attempts) AS n FROM jobs WHERE kind = 'extract' AND ref = ?", episodeId).toArray()[0]?.n ?? 0) >= 2;
      if (atomPrompt === null || failed) extraction = await plain();
      else {
        try {
          // Asked once: a cut off answer comes out cut off again, and a long conversation is dear to read twice.
          extraction = await this.asked("extract", refs, () => this.generateJson<Extraction>(model, atomPrompt, user, validateExtraction, ATOM_EXTRACTION_TOKENS, { reasoning_effort: "none" }, 1));
        } catch (err) {
          // Too much for the model: the notes matter more than their fields.
          if (!/model output invalid|could not be done by the dreamer/.test(String(err))) throw err;
          console.error("extraction with atoms not usable, asking for facts alone", String(err));
          extraction = await plain();
        }
      }
      // An answer that came through a thought is kept there until the job is done, with the
      // prompt it belongs to, so its labels stay usable. Only a call the instance paid for is kept here.
      if (!this.viaDreamer("extract")) this.setMeta(keptKey, JSON.stringify({ ...extraction, ...(prompt ? { prompt } : {}) }));
    }
    const now = Date.now();
    if (extraction.facts.length === 0 && extraction.entities.length === 0) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM meta WHERE key = ?", keptKey);
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'extract.none', ?)", now, SYSTEM_EXTRACTION, JSON.stringify({ episodeId }));
      });
      return;
    }

    // Rule 3 of walls: a fact from a walled conversation stays inside its wall. Where
    // the extractor wanted it to go is kept as a held promotion (see promotions).
    const walls = this.walls();
    const facts: PlacedFact[] = extraction.facts.map((f) => {
      const target = targetScope(f.scope, String(ep.scope));
      const held = heldTarget(String(ep.scope), target, walls);
      return { ...f, scope: held ? String(ep.scope) : target, heldFor: held, trust: capTrust(f.trust, hasUser) };
    });
    // INGESTION=dreamer: the notes are stored without vectors, which follow like those of any other note. Until
    // then words in common stand in for similarity: a label needs less of it, and what is close is asked about.
    const vectors = facts.length && !this.ingestsByDreamer ? await this.embed(facts.map((f) => f.statement)) : [];
    const pool = vectors.length ? this.candidates([...new Set(facts.map((f) => f.scope))], [], false) : [];

    const plans: Plan[] = [];
    const ask: Plan[] = [];
    let labelled = 0;
    facts.forEach((fact, n) => {
      const vec = vectors[n] ?? null;
      // The same fact twice in one episode counts once.
      // Equal wording only: changed numbers or weekdays still sit above DUPLICATE_SIMILARITY.
      if (plans.some((p) => p.fact.scope === fact.scope && sameText(p.fact.statement, fact.statement))) return;
      // The extraction model labelled the fact against a related note of the same scope.
      const shown = fact.related !== null ? related[fact.related] : undefined;
      if (fact.relation && fact.relation !== "new" && shown && shown.scope === fact.scope) {
        const similarity = vec ? cosine(vec, shown.vec) : wordsShared(fact.statement, shown.content);
        // The label needs real overlap: "same" drops the new wording, and an update
        // or contradiction against a wrongly numbered note would hide or dispute an
        // unrelated one. Below that the fallback decides.
        if (similarity >= (vec ? LINK_SIMILARITY : WORDS_ENOUGH)) {
          labelled++;
          plans.push({ n, fact, vec, relation: fact.relation, target: shown, similarity });
          return;
        }
        if (!vec) {
          const plan: Plan = { n, fact, vec, relation: "new", target: shown, similarity };
          ask.push(plan);
          plans.push(plan);
          return;
        }
      }
      // Fallback: cosine thresholds and the separate resolver, as before.
      const words = vec ? undefined : (this.closeByWords(fact.statement, fact.scope, 1, (c) => sameText(c.content, fact.statement))[0] ?? this.closeByWords(fact.statement, fact.scope, 1)[0]);
      const best = vec ? nearest(vec, pool.filter((c) => c.scope === fact.scope), 1, RELATED_SIMILARITY)[0] : words && { item: words, similarity: words.similarity };
      const plan: Plan = { n, fact, vec, relation: "new", target: best?.item, similarity: best?.similarity ?? 0 };
      // Cosine alone never says "same": a close fact with a new value goes to the resolver.
      if (best && sameText(best.item.content, fact.statement)) plan.relation = "same";
      // Already compared, nothing to resolve. Only a note that is still what the model was shown counts.
      else if (best && fact.relation === "new" && related.some((r) => r?.id === best.item.id)) labelled++;
      else if (best) ask.push(plan);
      plans.push(plan);
    });

    if (ask.length && this.viaDreamer("extract")) {
      // The pairs of a call are fixed when it is asked, like the related notes above. A verdict is
      // applied when its existing note is still what the pair showed. A fact whose note moved in
      // the meantime, or that only now needs a verdict because its label lost its note, is asked
      // once more against memory as it is now. If that note moves as well, the fact is kept as new
      // with its similar links, and dreaming reads the neighbourhood later. So a conversation costs
      // at most three model calls, whatever other jobs do while it waits.
      let open = ask;
      for (const name of ["resolve", "resolve2"]) {
        if (!open.length) break;
        const asked = this.pinned(name);
        // Each ref carries the number of its fact after the checksum.
        const refs: PinRef[] = asked ? asked.refs : this.pinRefs(open.map((p) => p.target!.id)).map(([id, sum], i) => [id, `${sum}:${open[i]!.n}`]);
        const still = this.notesById([...this.unmoved(refs.map(([id, sum]) => [id, sum.split(":")[0]!]))]);
        const pairs = refs.map(([id, sum]) => ({ n: Number(sum.split(":")[1]), target: still.get(id) ?? null }));
        const prompt = asked ? asked.user : open.map((p, i) => `Pair ${i}\nEXISTING: ${p.target!.content}\nNEW: ${p.fact.statement}`).join("\n\n");
        let relations: Relation[];
        try {
          relations = await this.asked(name, refs, () => this.generateJson(model, RESOLVER_PROMPT, prompt, (r) => validateRelations(r, pairs.length), 1500));
        } catch (err) {
          if (err instanceof Waiting) throw err;
          console.error("resolver failed, keeping facts as new", String(err));
          break;
        }
        const left: Plan[] = [];
        for (const p of open) {
          const i = pairs.findIndex((x) => x.n === p.n);
          const shown = i < 0 ? null : pairs[i]!.target;
          if (!shown) {
            left.push(p);
            continue;
          }
          p.target = shown;
          p.similarity = p.vec ? cosine(p.vec, shown.vec) : wordsShared(p.fact.statement, shown.content);
          p.relation = relations[i]!;
        }
        open = left;
      }
      // Asked twice and its note moved both times, or the resolver failed: new.
      for (const p of open) p.relation = "new";
    } else if (ask.length) {
      const pairs = ask.map((p, i) => `Pair ${i}\nEXISTING: ${p.target!.content}\nNEW: ${p.fact.statement}`).join("\n\n");
      try {
        const relations = await this.generateJson(model, RESOLVER_PROMPT, pairs, (r) => validateRelations(r, ask.length), 1500);
        ask.forEach((p, i) => (p.relation = relations[i]!));
      } catch (err) {
        if (err instanceof Waiting) throw err;
        console.error("resolver failed, keeping facts as new", String(err));
      }
    }

    let written: ReturnType<MemoryObject["writePlans"]> | null = null;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM meta WHERE key = ?", keptKey);
      // Forgotten while the model was working: nothing taken from it may be written. Nor when the agent that saved it handed in its facts meanwhile.
      const at = this.sql.exec("SELECT scope FROM episodes WHERE id = ?", episodeId).toArray()[0];
      if (at === undefined || this.wasRead(episodeId)) return;
      // Moved out of its project meanwhile: the job runs again and files the facts where the conversation is now.
      if (at.scope !== ep.scope) throw new Error("the conversation moved to another scope while it was read");
      written = this.writePlans(plans, extraction.entities, {
        client: String(ep.client_id), agent: String(ep.agent), provider: String(ep.provider), model: this.author(model), episode: episodeId, tEvent, now,
      });
      // Asked again: an agent may have recorded its atoms while the model was working.
      const atoms = registry && prompt && !brought() ? this.atomsOfFacts(ep, written.noted, { registry, prompt, model: this.author(model), name: raw.client?.name, conversation: raw.conversation, words: whoTyped(raw.metadata) ? typedWords(messages) : [], now, ...(typeof raw.metadata?.project === "string" ? { project: raw.metadata.project } : {}) }) : 0;
      this.sql.exec(
        "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'extract', ?)",
        now, SYSTEM_EXTRACTION, JSON.stringify({ episodeId, model: this.author(model), ...written.counts, labelled, resolved: ask.length, related: related.length, entities: extraction.entities.length, ...(atoms ? { atoms } : {}) }),
      );
    });
    if (!written) return;
    const { created, born } = written as ReturnType<MemoryObject["writePlans"]>;
    // A fact that was stored as already replaced gives no key, as a note replaced later gives
    // none (rebuildFactKeys): the keys are the same whatever order the conversations were read in.
    const keyed = facts.map((_, n) => n).filter((n) => !born.has(n));
    this.storeFactKeys(episodeId, keyed.map((n) => facts[n]!.statement), keyed.map((n) => vectors[n]));
    if (created.length) this.queueRecords();
    if (created.length) await this.kick(100);
  }

  /**
   * Writes the notes of one conversation as their plans say, inside the caller's transaction: exact
   * repeats confirm the note that is there, updates replace it and contradictions dispute it, each as far as the
   * trust ladder allows. `noted` lists the facts with the note that says them, new or already there.
   * `born` are those stored as already replaced (the note they would update is the later one).
   */
  private writePlans(
    plans: Plan[], entities: Extraction["entities"],
    by: { client: string; agent: string; provider: string; model: string | null; episode: string; tEvent: number; now: number },
  ) {
    const { tEvent, now } = by;
    const created: string[] = [];
    const born = new Set<number>();
    const counts = { same: 0, update: 0, contradicts: 0, new: 0 };
    const noted: { n: number; fact: PlacedFact; note: string; scope: string; known: boolean; valid: { from: number | null; to: number | null } }[] = [];
    const entityIds = this.upsertEntities(entities, tEvent);
    for (const id of entityIds.values()) this.mention(by.episode, id);
    // Other requests run during the model calls. A note that was replaced, reworded or forgotten
    // since this run read it is not what its verdict was about: nothing is written against it,
    // and the fact is kept as new.
    const there = this.unmoved(plans.filter((p) => p.target && p.relation !== "new").map((p) => [p.target!.id, noteSum(p.target!.scope, p.target!.validFrom, p.target!.content)]));
    for (const p of plans) {
      let relation = p.relation;
      const target = p.target && there.has(p.target.id) ? p.target : undefined;
      if (!target) relation = "new";
      // A fact that already ended before the episode ("used X until March") has an unknown start.
      const endedBefore = p.fact.validFrom === null && p.fact.validTo !== null && p.fact.validTo <= tEvent;
      const validFrom = endedBefore ? null : (p.fact.validFrom ?? tEvent);
      const validTo = p.fact.validTo !== null && (validFrom === null || p.fact.validTo > validFrom) ? p.fact.validTo : null;
      const tFact = p.fact.validFrom ?? tEvent;
      // An update follows the time things were said, not the order in which conversations are read
      // (a backlog, an import, two dreamer slots): when the fact is older than the note it would
      // replace, the note stays current and the fact is the one that is replaced.
      let earlier = false;
      if (target) ({ relation, earlier } = this.ladder(relation, p.fact.trust, tFact, target));
      counts[relation] = (counts[relation] ?? 0) + 1;
      if (relation === "same" && target) {
        this.sql.exec(
          `UPDATE items SET confirmations = confirmations + 1, updated_at = ?,
             trust = CASE WHEN ? > (CASE trust WHEN 'user_explicit' THEN 3 WHEN 'user_confirmed' THEN 2 WHEN 'agent_inference' THEN 1 ELSE 0 END) THEN ? ELSE trust END
           WHERE id = ?`,
          now, TRUST_RANK[p.fact.trust] ?? 1, p.fact.trust, target.id,
        );
        this.link(target.id, by.episode, "derived_from", 1, now);
        for (const name of p.fact.entities) {
          const e = entityIds.get(entityKey(name));
          if (e) this.mention(target.id, e);
        }
        this.rescore(target.id, now);
        noted.push({ n: p.n, fact: p.fact, note: target.id, scope: target.scope, known: true, valid: { from: validFrom, to: validTo } });
        continue;
      }
      const id = newId();
      created.push(id);
      noted.push({ n: p.n, fact: p.fact, note: id, scope: p.fact.scope, known: false, valid: { from: validFrom, to: validTo } });
      this.sql.exec(
        `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                            origin, importance, updated_at, status, valid_from, valid_to)
         VALUES (?, 'note', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'extracted', ?, ?, ?, ?, ?)`,
        id, p.fact.scope, p.fact.statement, p.fact.kind, p.fact.trust, by.client, by.agent, by.provider, by.model,
        tFact, now,
        importance({ trust: p.fact.trust, kind: "note", confirmations: 1, accessCount: 0, lastTouched: tFact }, now),
        now, relation === "contradicts" ? "disputed" : "active",
        validFrom, validTo,
      );
      if (p.vec) this.sql.exec("INSERT INTO embeddings (item_id, model, vec) VALUES (?, ?, ?)", id, this.embeddingModel, encodeVector(p.vec));
      this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
      this.link(id, by.episode, "derived_from", 1, now);
      if (p.fact.heldFor) this.hold(id, p.fact.scope, p.fact.heldFor, "extraction", now);
      if (relation === "update" && target) {
        // The fact is the earlier one: it is stored with its history, replaced by the note that was already there.
        if (earlier) {
          this.supersede(id, target.id, now);
          born.add(p.n);
        } else this.supersede(target.id, id, now);
      }
      if (relation === "contradicts" && target) this.link(id, target.id, "contradicts", p.similarity, now);
      for (const name of p.fact.entities) {
        const e = entityIds.get(entityKey(name));
        if (e) this.mention(id, e);
      }
    }
    const near = this.neighbours();
    for (const id of created) this.linkSimilar(id, now, near);
    return { created, born, counts, noted };
  }

  /**
   * What a relation comes to between a fact and the current note it is about. An update follows the time
   * things were said: when the fact is older than the note (`earlier`), the note stays current and the fact is the one
   * that is replaced.
   */
  private ladder(relation: Relation, trust: string, at: number, target: { id: string; trust: string }): { relation: Relation; earlier: boolean } {
    const newRank = TRUST_RANK[trust] ?? 1;
    const oldRank = TRUST_RANK[target.trust] ?? 1;
    const said = this.sql.exec("SELECT t_event FROM items WHERE id = ?", target.id).toArray()[0]?.t_event;
    let earlier = relation === "update" && said != null && at < Number(said);
    // Trust ladder: a guess never replaces what the person said, whichever of the two is the
    // later one, and what the person said settles a dispute.
    if (relation === "update" && (earlier ? oldRank < newRank : newRank < oldRank)) relation = "contradicts";
    if (relation === "contradicts" && newRank > oldRank && newRank >= TRUST_RANK.user_confirmed!) {
      relation = "update";
      earlier = false;
    }
    // The person says what a tool or somebody else's text said: their words stand from now on, not the foreign ones with their trust.
    if (relation === "same" && target.trust === "tool" && newRank >= TRUST_RANK.user_confirmed!) {
      relation = "update";
      earlier = false;
    }
    return { relation, earlier };
  }

  /**
   * Writes the atoms of the facts one extraction found, each beside the note that says the same
   * (src/atom-extract.ts). Runs in the transaction of the notes, but a mistake here costs no note.
   * Returns how many were written.
   */
  private atomsOfFacts(
    ep: Row,
    noted: { fact: PlacedFact; note: string; scope: string; known: boolean; valid: { from: number | null; to: number | null } }[],
    how: { registry: LoadedRegistry; prompt: string; model: string; name?: string; conversation?: string | null; words: string[]; now: number; project?: string },
  ): number {
    const scope = String(ep.scope);
    const said: Said = { words: how.words, at: Number(ep.t_event), registry: how.registry.registry, ...(scope.startsWith("project:") ? { project: scope.slice(8) } : how.project ? { project: how.project } : {}) };
    const client: Client = { id: String(ep.client_id), userId: "", name: how.name ?? String(ep.agent), agent: String(ep.agent), provider: String(ep.provider), grants: { read: [], write: [] } };
    try {
      return this.ctx.storage.transactionSync(() => {
        const batch: AtomBatch = {
          client, atoms: [], registry: how.registry, producer: "extraction", prompt: how.prompt, machine: connectionName(client), model: how.model, read: String(ep.id), now: how.now,
          ...(ep.session_id === null ? {} : { session: String(ep.session_id) }), ...(how.conversation ? { conversation: how.conversation } : {}),
        };
        for (const f of noted) {
          const atom = atomOf(f.fact, said, f.valid);
          if (!atom) continue;
          if (f.known) {
            if (this.atoms.repeat(f.note, atom, f.fact.trust, batch)) continue;
            // An older note without atoms gets this one, unless it is trusted more than what was said now.
            const trust = this.sql.exec("SELECT trust FROM items WHERE id = ?", f.note).toArray()[0]?.trust;
            if ((TRUST_RANK[f.fact.trust] ?? 1) < (TRUST_RANK[String(trust)] ?? 1)) continue;
          }
          batch.atoms.push({ atom, scope: f.scope, note: f.note, trust: f.fact.trust });
        }
        if (!batch.atoms.length) return 0;
        const written = this.atoms.write(batch, () => null).filter((w) => w.outcome !== "same").length;
        this.queueAtomVectors();
        return written;
      });
    } catch (err) {
      console.error("atoms of a conversation not written, its notes are", String(err));
      return 0;
    }
  }

  /** Fact keys for up to 200 episodes that have derived notes but no keys yet. Returns how many got keys. */
  private backfillFactKeys(): number {
    const episodes = this.sql
      .exec(
        `SELECT ep.id FROM episodes ep
         WHERE EXISTS (SELECT 1 FROM links l JOIN items n ON n.id = l.src AND n.status != 'superseded'
                       WHERE l.dst = ep.id AND l.kind = 'derived_from')
           AND NOT EXISTS (SELECT 1 FROM items c JOIN chunk_keys k ON k.rowid = c.rowid WHERE c.episode_id = ep.id)
         ORDER BY ep.t_event DESC LIMIT 200`,
      )
      .toArray();
    let keyed = 0;
    for (const ep of episodes) if (this.rebuildFactKeys(String(ep.id))) keyed++;
    return keyed;
  }

  /**
   * Fact keys of one episode from the notes currently derived from it. Replaced
   * notes give no keys, so their wording no longer finds the excerpt. False when
   * it has none.
   */
  private rebuildFactKeys(episodeId: string, atomic = true): boolean {
    const notes = this.sql
      .exec(
        `SELECT n.content, e.vec FROM links l JOIN items n ON n.id = l.src AND +n.kind = 'note' AND n.status != 'superseded'
         LEFT JOIN embeddings e ON e.item_id = n.id AND e.model = ?
         WHERE l.dst = ? AND l.kind = 'derived_from' LIMIT 50`,
        this.embeddingModel,
        episodeId,
      )
      .toArray();
    if (notes.length === 0) return false;
    const vectors = notes.map((n) => (n.vec ? Array.from(decodeVector(n.vec as ArrayBuffer)) : undefined));
    // assignFactKeys uses cosine only when every fact and excerpt has an embedding.
    this.storeFactKeys(episodeId, notes.map((n) => String(n.content)), vectors.every(Boolean) ? (vectors as number[][]) : [], atomic);
    return true;
  }

  /**
   * Rebuilds the fact keys of a note's source episodes after the note was
   * replaced or became current again. Writes without its own transaction, so
   * callers inside one stay atomic.
   */
  private refreshFactKeys(noteId: string): void {
    const sources = this.sql
      .exec("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from'", noteId)
      .toArray()
      .map((r) => String(r.dst));
    for (const ep of sources) {
      this.sql.exec("DELETE FROM chunk_keys WHERE rowid IN (SELECT rowid FROM items WHERE episode_id = ? AND +kind = 'chunk')", ep);
      this.rebuildFactKeys(ep, false);
    }
  }

  /**
   * Fact keys: each extracted fact is filed under the excerpt of its episode it
   * most likely came from (closest stored embedding, or keyword overlap when the
   * excerpt has none yet), so recall can find excerpts through their facts. No
   * model call.
   */
  private storeFactKeys(episodeId: string, statements: string[], vectors: (number[] | undefined)[], atomic = true): void {
    if (statements.length === 0) return;
    const chunks = this.sql
      .exec(
        `SELECT c.rowid AS rid, c.content, e.vec FROM items c LEFT JOIN embeddings e ON e.item_id = c.id AND e.model = ?
         WHERE c.episode_id = ? AND c.kind = 'chunk'`,
        this.embeddingModel,
        episodeId,
      )
      .toArray()
      .map((r) => ({ rid: Number(r.rid), content: String(r.content), vec: r.vec ? decodeVector(r.vec as ArrayBuffer) : null }));
    if (chunks.length === 0) return;
    const keys = assignFactKeys(statements, vectors, chunks);
    const write = () => {
      for (const [rid, list] of keys) {
        this.sql.exec("DELETE FROM chunk_keys WHERE rowid = ?", rid);
        this.sql.exec("INSERT INTO chunk_keys (rowid, keys) VALUES (?, ?)", rid, list.join("\n"));
      }
    };
    if (atomic) this.ctx.storage.transactionSync(write);
    else write();
  }

  /**
   * Up to 12 current notes most related to an episode, from full-text search and
   * the stored embeddings (one embedding call for the episode, no vector index). With
   * INGESTION=dreamer the episode's vector is the middle of its excerpts', as far as they have some.
   */
  private async relatedToEpisode(episodeId: string, scope: string, messages: { role: string; content: string }[], body: string) {
    const scopes = [...new Set([scope, "profile"])];
    // An imported mail or document, or a passage from a website, is not shown to the model that reads the conversation: a fact that
    // repeats a line of it must not give all of it the person's trust, or replace it.
    const pool = this.candidates(scopes, [], false);
    if (pool.length === 0) return [];
    const said = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n") || body;
    const match = ftsQuery(said.slice(-4000));
    const ftsIds = match
      ? this.sql
          .exec(
            `SELECT items.id AS id FROM items_fts JOIN items ON items.rowid = items_fts.rowid
             WHERE items_fts MATCH ? AND items.kind = 'note' AND items.status IN ${RECALLABLE}
               AND items.scope IN (SELECT value FROM json_each(?))
             ORDER BY bm25(items_fts) LIMIT 24`,
            match,
            JSON.stringify(scopes),
          )
          .toArray()
          .map((r) => String(r.id))
      : [];
    let episodeVec: number[] | null = null;
    try {
      const text = said.length > 2000 ? `${said.slice(0, 1000)}\n${said.slice(-1000)}` : said;
      episodeVec = this.ingestsByDreamer ? this.middleOf(episodeId) : ((await this.embed([text]))[0] ?? null);
    } catch (err) {
      if (err instanceof Waiting && !(err instanceof AiLimit)) throw err;
      console.error("episode embedding failed, related notes from full text only", String(err));
    }
    return relatedNotes(episodeVec, pool, ftsIds);
  }

  /** The mean of the vectors an episode's excerpts have, or null while they have none. */
  private middleOf(episodeId: string): number[] | null {
    const vecs = this.sql
      .exec("SELECT e.vec FROM items c JOIN embeddings e ON e.item_id = c.id AND e.model = ? WHERE c.episode_id = ? AND c.kind = 'chunk'", this.embeddingModel, episodeId)
      .toArray()
      .map((r) => decodeVector(r.vec as ArrayBuffer));
    return vecs.length ? Array.from(vecs[0]!, (_, i) => vecs.reduce((a, v) => a + v[i]!, 0) / vecs.length) : null;
  }

  /** Inserts or bumps entities, returns entity ids by key. */
  private upsertEntities(entities: Extraction["entities"], seenAt: number): Map<string, string> {
    const ids = new Map<string, string>();
    for (const e of entities) {
      const key = entityKey(e.name);
      if (!key) continue;
      const existing = this.sql.exec("SELECT id FROM entities WHERE key = ?", key).toArray()[0];
      if (existing) {
        this.sql.exec(
          "UPDATE entities SET mentions = mentions + 1, last_seen = MAX(last_seen, ?), type = CASE WHEN type = 'concept' THEN ? ELSE type END WHERE id = ?",
          seenAt, e.type, existing.id,
        );
        ids.set(key, String(existing.id));
      } else {
        const id = newId();
        this.sql.exec(
          "INSERT INTO entities (id, key, name, type, mentions, first_seen, last_seen) VALUES (?, ?, ?, ?, 1, ?, ?)",
          id, key, e.name, e.type, seenAt, seenAt,
        );
        ids.set(key, id);
      }
    }
    return ids;
  }

  private mention(ref: string, entityId: string): void {
    this.sql.exec("INSERT OR IGNORE INTO mentions (ref, entity_id) VALUES (?, ?)", ref, entityId);
  }

  private link(src: string, dst: string, kind: string, weight: number, now: number): void {
    this.sql.exec(
      "INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (src, dst, kind) DO UPDATE SET weight = MAX(weight, excluded.weight)",
      src, dst, kind, Math.round(weight * 1000) / 1000, now,
    );
  }

  /**
   * Replaces a note with a newer one. The old note stays, so the history of how a
   * memory changed can still be read: it gets status superseded, its record
   * expires now and, for an update over time (`endValidity`), its validity
   * interval closes where the new note's starts, or at its own end date when that
   * is earlier. `own_end` keeps that date for when the note becomes current again.
   */
  private supersede(oldId: string, newId_: string, now: number, endValidity = true): void {
    const old = this.sql.exec("SELECT status, valid_from, valid_to, own_end FROM items WHERE id = ?", oldId).toArray()[0];
    const next = this.sql.exec("SELECT valid_from FROM items WHERE id = ?", newId_).toArray()[0];
    const again = old?.status === "superseded";
    const own = again ? old.own_end : old?.valid_to;
    const ownEnd = own == null ? null : Number(own);
    const closed = endValidity
      ? earlierEnd(ownEnd, closeValidity(old?.valid_from == null ? null : Number(old.valid_from), next?.valid_from == null ? null : Number(next.valid_from), now))
      : null;
    // What was replaced before keeps the end it got then.
    const validTo = again && old.valid_to != null ? Number(old.valid_to) : closed;
    this.sql.exec(
      `UPDATE items SET status = 'superseded', superseded_by = ?, updated_at = ?, expired_at = COALESCE(expired_at, ?), valid_to = ?, own_end = ?
       WHERE id = ?`,
      newId_, now, now, validTo, ownEnd, oldId,
    );
    this.link(newId_, oldId, "supersedes", 1, now);
    this.setMeta("rollups_due", "1");
    this.refreshFactKeys(oldId);
    this.reasonsTouched([oldId], now);
  }

  /** Follows superseded_by to the current version of a memory (at most 8 steps). */
  private currentVersion(id: string): string {
    let current = id;
    for (let i = 0; i < 8; i++) {
      const row = this.sql.exec("SELECT superseded_by FROM items WHERE id = ? AND status = 'superseded'", current).toArray()[0];
      if (!row?.superseded_by) return current;
      current = String(row.superseded_by);
    }
    return current;
  }

  /** The notes a batch can be linked to: those of a note's scope and the profile, read once per scope and not once per note. */
  private neighbours(): (scope: string) => Candidate[] {
    let profile: Candidate[] | undefined;
    return perScope((scope) => {
      profile ??= this.candidates(["profile"]);
      return scope === "profile" ? profile : [...this.candidates([scope]), ...profile];
    });
  }

  /** "similar" edges from one note to its closest neighbours in its scope and the profile. */
  private linkSimilar(id: string, now: number, near: (scope: string) => Candidate[]): void {
    const row = this.sql.exec("SELECT i.scope, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id WHERE i.id = ?", id).toArray()[0];
    if (!row) return;
    const vec = decodeVector(row.vec as ArrayBuffer);
    const pool = near(String(row.scope));
    for (const n of nearest(vec, pool.filter((c) => c.id !== id), 5, LINK_SIMILARITY)) {
      this.link(id, n.item.id, "similar", n.similarity, now);
    }
  }

  /**
   * Finds the note another one repeats, for a batch that goes through its notes scope by scope.
   * Only an equal note counts; a close one with another value stays and gets linked. Near-equal
   * rollups of dreaming (origin 'reflection') are summaries and still merge with each other, never
   * with a note, also when an agent saves the text of one.
   *
   * Equal notes are found by their wording, and only their vectors are read. Reading the vectors
   * of the whole scope for each note took longer than an alarm may run.
   */
  private repeats(threshold: number) {
    const words = perScope((scope) => {
      const ids = new Map<string, string[]>();
      for (const r of this.sql
        .exec(
          `SELECT i.id, i.content FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
           WHERE i.kind = 'note' AND i.origin != 'reflection' AND i.status IN ${RECALLABLE} AND i.scope = ?`,
          this.embeddingModel, scope,
        )
        .toArray()) {
        const key = wording(r.content);
        const same = ids.get(key);
        if (same) same.push(String(r.id));
        else ids.set(key, [String(r.id)]);
      }
      return ids;
    });
    const rollups = perScope((scope) => this.candidates([scope], [], true, true));
    const listed = (id: string) => this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'rolls_up'", id).toArray().map((l) => String(l.dst));
    return {
      /** The note this one repeats. `active`: a disputed one does not count. */
      of: (note: { id: string; scope: string; content: string; rollup: boolean; vec: Float32Array }, active: boolean) => {
        const pool = note.rollup
          ? rollups(note.scope).filter((c) => c.id !== note.id)
          : [...this.notesById((words(note.scope).get(wording(note.content)) ?? []).filter((id) => id !== note.id)).values()].filter((c) => !active || c.status === "active");
        const near = nearest(note.vec, pool, note.rollup ? 5 : 1, threshold).map((n) => n.item);
        if (!note.rollup) return near[0] ?? null;
        // Two lists of one kind are close without saying the same: one goes only when the other names all of its notes and has all of its entries.
        const own = listed(note.id);
        return near.find((c) => { const theirs = new Set(listed(c.id)); return own.every((id) => theirs.has(id)) && keepsEntries(note.content, c.content); }) ?? null;
      },
      /** A note that was merged away is nobody's repeat any more. */
      gone: (scope: string, id: string) => drop(rollups(scope), id),
    };
  }

  /** Notes an agent wrote directly: each is merged into an existing equal note, otherwise linked. */
  private settleNotes(ids: string[]): void {
    const repeats = this.repeats(DUPLICATE_SIMILARITY);
    const near = this.neighbours();
    for (const r of this.sql
      .exec(
        `SELECT i.id, i.scope, i.content, i.origin, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id
         WHERE i.status = 'active' AND i.id IN (SELECT value FROM json_each(?)) ORDER BY i.scope, i.id`,
        JSON.stringify(ids),
      )
      .toArray()) {
      const note = { id: String(r.id), scope: String(r.scope), content: String(r.content), rollup: r.origin === "reflection", vec: decodeVector(r.vec as ArrayBuffer) };
      const now = Date.now();
      const same = repeats.of(note, false);
      this.ctx.storage.transactionSync(() => {
        if (same) this.merge(same.id, note.id, now);
        else this.linkSimilar(note.id, now, near);
      });
      if (!same) continue;
      if (note.rollup) repeats.gone(note.scope, note.id);
      drop(near(note.scope), note.id);
    }
  }

  /** Merges `loser` into `survivor`: confirmations add up, the higher trust wins (between rollups the lower), edges move over. */
  private merge(survivor: string, loser: string, now: number): void {
    const s = this.sql.exec("SELECT trust, confirmations, content, origin FROM items WHERE id = ?", survivor).toArray()[0];
    const l = this.sql.exec("SELECT trust, confirmations, content, origin FROM items WHERE id = ?", loser).toArray()[0];
    if (!s || !l) return;
    // Rollups merge when they are close, not equal: the one that stays must not be trusted for words it did not come from.
    const rollups = s.origin === "reflection" && l.origin === "reflection" && !sameText(String(s.content), String(l.content));
    const higher = (TRUST_RANK[String(l.trust)] ?? 0) > (TRUST_RANK[String(s.trust)] ?? 0);
    const trust = String(higher !== rollups ? l.trust : s.trust);
    this.sql.exec(
      "UPDATE items SET trust = ?, confirmations = confirmations + ?, updated_at = ? WHERE id = ?",
      trust, Number(l.confirmations), now, survivor,
    );
    // A merged duplicate is still true (it lives on in the survivor); only its record expires. An end date of its own waits in own_end.
    this.sql.exec(
      `UPDATE items SET own_end = CASE WHEN status = 'superseded' THEN own_end ELSE valid_to END, valid_to = NULL,
         status = 'superseded', superseded_by = ?, updated_at = ?, expired_at = COALESCE(expired_at, ?) WHERE id = ?`,
      survivor, now, now, loser,
    );
    this.sql.exec("UPDATE OR IGNORE mentions SET ref = ? WHERE ref = ?", survivor, loser);
    this.sql.exec("UPDATE OR IGNORE links SET src = ? WHERE src = ? AND kind IN ('derived_from', 'similar')", survivor, loser);
    // The survivor says the same, so it is the reason, or the decision, from now on. Nothing is its own reason.
    this.sql.exec("UPDATE OR IGNORE links SET src = ?1 WHERE src = ?2 AND kind = 'supports' AND dst != ?1", survivor, loser);
    this.sql.exec("UPDATE OR IGNORE links SET dst = ?1 WHERE dst = ?2 AND kind = 'supports' AND src != ?1", survivor, loser);
    this.link(loser, survivor, "merged_into", 1, now);
    // An open question about a forgotten reason moves on to the decision that stays.
    const forgotten = this.forgottenQuestion(loser);
    if (forgotten) this.askAboutForgotten(survivor, forgotten.scopes, now);
    this.reasonsTouched([survivor, loser], now);
    this.rescore(survivor, now);
  }

  private rescore(id: string, now: number): void {
    const r = this.sql.exec("SELECT kind, trust, confirmations, access_count, t_event, updated_at, last_accessed FROM items WHERE id = ?", id).toArray()[0];
    if (!r) return;
    const value = importance(
      {
        trust: String(r.trust), kind: r.kind as "chunk" | "note", confirmations: Number(r.confirmations), accessCount: Number(r.access_count),
        lastTouched: Math.max(Number(r.t_event), Number(r.updated_at ?? 0), Number(r.last_accessed ?? 0)),
      },
      now,
    );
    this.sql.exec("UPDATE items SET importance = ? WHERE id = ?", value, id);
  }

  /** Forgotten memories take the names only they mentioned with them. */
  private dropOrphanEntities(dropped?: Dropped): void {
    this.sql.exec("DELETE FROM entities WHERE id NOT IN (SELECT entity_id FROM mentions)");
    // The map keeps a district whose name is gone until its notes are placed again.
    this.sql.exec("UPDATE map_cells SET label = 'other' WHERE level = 1 AND topic != '~' AND label != 'other' AND topic NOT IN (SELECT id FROM entities)");
    for (const place of dropped?.places ?? []) {
      const [scope, topic] = JSON.parse(place) as [string, string];
      renameTopics(this.sql, scope, [topic], Date.now());
    }
    if (dropped) this.sql.exec("DELETE FROM record_labels WHERE label NOT IN (SELECT category FROM records) AND label NOT IN (SELECT label FROM record_tags)");
    // A name on the checklist goes once nothing in its project uses it any more.
    for (const c of this.sql.exec("SELECT seq, scope, note FROM dream_changes WHERE action = ? AND json_extract(detail, '$.kind') = 'name'", CHECKLIST).toArray()) {
      if (!isNamed(this.sql, String(c.scope), String(c.note))) this.sql.exec("DELETE FROM dream_changes WHERE seq = ?", c.seq);
    }
  }

  /** Removes derived rows of an item or episode before it is deleted. */
  private dropDerived(id: string): void {
    this.sql.exec("DELETE FROM withheld WHERE item_id = ?", id);
    this.sql.exec("DELETE FROM embeddings WHERE item_id = ?", id);
    this.sql.exec("DELETE FROM links WHERE src = ? OR dst = ?", id, id);
    this.sql.exec("DELETE FROM mentions WHERE ref = ?", id);
    this.sql.exec("DELETE FROM atom_links WHERE dst = ?", id);
    this.sql.exec("DELETE FROM jobs WHERE ref = ?", id);
    this.sql.exec("DELETE FROM meta WHERE key = ?", `extraction:${id}`);
  }

  // ------------------------------------------------------------ reflection

  // ------------------------------------------------------------- records

  /**
   * Files notes without a record (src/records.ts): RECORDS_PARALLEL calls of RECORDS_BATCH
   * notes each, with the categories in use so the model keeps to them. A note whose text
   * changed while the model ran is left for the next run. Queues itself again while notes
   * are left. With a daily model volume, imported notes have a run of their own (importsApart). The notes of a call that failed twice are marked failed, so one bad batch
   * cannot keep the queue busy, and get another try a day later.
   */
  private async fileRecords(ref: string): Promise<void> {
    if (!this.recordsOn) return;
    const mine = ref === TYPE_IMPORTS ? "i.origin = 'import'" : this.importsApart ? "i.origin != 'import'" : "1";
    // The job's own time: a run that waited for thoughts picks the same notes as its first run.
    const at = this.run?.at ?? Date.now();
    this.sql.exec("DELETE FROM records WHERE model LIKE '%#failed' AND created_at < ?", at - DAY_MS);
    // A run after a wait for a dreamer files the batches it asked for then (see `asked`), not the
    // notes that have no record now: a note merged away or added since would shift every batch and
    // leave the answers without their prompts. A note that moved since is left for the next run.
    const held = Array.from({ length: Number(this.memo.batches ?? 0) }, (_, n) => this.pinned(`type:${n}`));
    const fixed = held.length > 0 && held.every((p) => p !== null);
    type Note = { id: string; scope: string; content: string; at: number; trust?: string };
    const notes: Note[] = fixed ? [] : this.sql
      .exec(
        `SELECT i.id, i.scope, i.content, i.trust, COALESCE(i.valid_from, i.t_event) AS at FROM items i
         WHERE i.kind = 'note' AND i.status IN ${RECALLABLE} AND i.created_at <= ? AND ${mine}
           AND NOT EXISTS (SELECT 1 FROM records r WHERE r.item_id = i.id)
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up')
         ORDER BY i.created_at, i.rowid LIMIT ?`,
        at,
        RECORDS_BATCH * RECORDS_PARALLEL,
      )
      .toArray()
      .map((r) => ({ id: String(r.id), scope: String(r.scope), content: String(r.content), at: Number(r.at), trust: String(r.trust) }));
    if (!fixed && notes.length === 0) {
      // Records an agent filed itself can have brought new labels.
      if (!this.ingestsByDreamer) await this.embedLabels();
      return;
    }
    const model = this.env.RECORDS_MODEL ?? DEFAULT_RECORDS_MODEL;
    // Walls: a batch holds notes of one wall (or none), and the model only sees categories used there.
    const walls = this.walls();
    const wallKey = (scope: string) => wallOf(scope, walls) ?? "";
    const counts = new Map<string, Map<string, number>>();
    for (const r of this.sql
      .exec("SELECT r.category, i.scope, COUNT(*) AS n FROM records r JOIN items i ON i.id = r.item_id WHERE r.type != 'none' GROUP BY r.category, i.scope")
      .toArray()) {
      const key = wallKey(String(r.scope));
      const m = counts.get(key) ?? new Map<string, number>();
      m.set(String(r.category), (m.get(String(r.category)) ?? 0) + Number(r.n));
      counts.set(key, m);
    }
    const vocabularyOf = (key: string) =>
      [...(counts.get(key) ?? new Map<string, number>()).entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, RECORDS_VOCABULARY)
        .map(([c]) => c);
    const groups = new Map<string, typeof notes>();
    for (const n of notes) groups.set(wallKey(n.scope), [...(groups.get(wallKey(n.scope)) ?? []), n]);
    const batches: { key: string; notes: (Note | null)[]; prompt: string; refs: PinRef[] }[] = [];
    if (fixed) {
      for (const p of held) {
        const still = this.sql
          .exec("SELECT id, scope, content, COALESCE(valid_from, t_event) AS at FROM items WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify([...this.unmoved(p!.refs)]))
          .toArray()
          .map((r): [string, Note] => [String(r.id), { id: String(r.id), scope: String(r.scope), content: String(r.content), at: Number(r.at) }]);
        const byId = new Map(still);
        batches.push({ key: "", notes: p!.refs.map(([id]) => byId.get(id) ?? null), prompt: p!.user, refs: p!.refs });
      }
    } else {
      const pinning = this.run !== null && this.dreamers !== "off";
      const pins = this.memo.pins as Record<string, Pin> | undefined;
      for (const name of Object.keys(pins ?? {})) if (name.startsWith("type:")) delete pins![name];
      for (const [key, g] of groups) {
        for (let i = 0; i < g.length; i += RECORDS_BATCH) {
          const b = g.slice(i, i + RECORDS_BATCH);
          batches.push({ key, notes: b, prompt: recordsInput(vocabularyOf(key), b), refs: pinning ? this.pinRefs(b.map((n) => n.id)) : [] });
        }
      }
      if (pinning) this.memo.batches = batches.length;
    }
    const total = batches.reduce((k, b) => k + b.notes.length, 0);
    let full = null as AiLimit | null;
    const asked = await Promise.all(
      batches.map(({ notes: b, prompt, refs }, n) =>
        this.asked(`type:${n}`, refs, () => this.generateJson(model, RECORDS_PROMPT, prompt, (raw) => validateRecords(raw, b.length), 2000)).catch((err) => {
          // A batch that waits for a dreamer: the others still ask for theirs before the job is parked.
          // One that found no room in today's model volume: what the others answered is paid for, so it is filed first.
          if (err instanceof AiLimit) {
            full = err;
            return "transient" as const;
          }
          if (err instanceof Waiting) return err;
          console.error("records batch failed", String(err));
          // Output the model got wrong twice is marked failed; a call that did not go through (rate limit, outage) is not.
          return TRANSIENT_AI_ERROR.test(String(err)) ? ("transient" as const) : null;
        }),
      ),
    );
    const waits = asked.filter((a): a is Waiting => a instanceof Waiting);
    if (waits.length) throw waits.find((w) => w.thought === null) ?? waits[0]!;
    const answers = asked as Exclude<(typeof asked)[number], Waiting>[];
    const transient = answers.filter((a) => a === "transient").length;
    const now = Date.now();
    let filed = 0;
    this.ctx.storage.transactionSync(() => {
      batches.forEach(({ notes: b }, n) => {
        const answer = answers[n];
        if (answer === "transient") return;
        const records = answer ?? null;
        b.forEach((note, i) => {
          // Moved since the batch was asked: the next run reads it as it is now.
          if (!note) return;
          const r = records?.[i] ?? null;
          if (this.putRecord(note.id, note.content, r, records ? this.author(model) : `${this.author(model)}#failed`, now)) filed++;
        });
      });
      const failed = answers.reduce((k, a, n) => k + (a === null ? batches[n]!.notes.length : 0), 0);
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'records', ?)", now, SYSTEM_RECORDS, JSON.stringify({ model: this.author(model), notes: total, filed, failed, transient }));
    });
    // INGESTION=dreamer: the records are filed. A query finds them by label once the label has a vector.
    if (!this.ingestsByDreamer) await this.embedLabels();
    // Labels no record uses any more (notes rewritten or deleted) leave the query matching.
    this.sql.exec("DELETE FROM record_labels WHERE label NOT IN (SELECT category FROM records) AND label NOT IN (SELECT label FROM record_tags)");
    this.labelCache = null;
    // Calls that did not go through: the job backs off and the notes are tried again.
    if (full) throw full;
    if (transient) throw new Error(`records: ${transient} of ${batches.length} batches did not reach the model`);
    if (total === RECORDS_BATCH * RECORDS_PARALLEL) this.enqueue("type", ref);
    // Notes that came in while this run waited for a dreamer, or moved under it, were left out of it: they get their own run.
    else if (
      this.run?.resumed &&
      this.sql
        .exec(
          `SELECT 1 FROM items i WHERE i.kind = 'note' AND i.status IN ${RECALLABLE} AND ${mine}
             AND NOT EXISTS (SELECT 1 FROM records r WHERE r.item_id = i.id)
             AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up') LIMIT 1`,
        )
        .toArray().length
    ) {
      this.enqueue("type", ref);
    }
  }

  /** Files one note, only while it still says `content` (null: whatever it says). `r` null: nothing to count. True when it has a record now. */
  private putRecord(id: string, content: string | null, r: TypedRecord | null, model: string, now: number): boolean {
    this.sql.exec(
      `INSERT OR REPLACE INTO records (item_id, type, category, tags, quantity, unit, occurred_at, model, created_at)
       SELECT id, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM items WHERE id = ?9 AND (?10 IS NULL OR content = ?10)`,
      r ? r.type : "none", r ? r.category : "", r ? r.tags.join(" | ") : "", r?.quantity ?? null, r?.unit ?? null, r?.date ?? null, model, now, id, content,
    );
    // INSERT OR REPLACE deleted an older row and its tags (trigger) first.
    if (!r || !this.sql.exec("SELECT 1 FROM records WHERE item_id = ? AND created_at = ?", id, now).toArray().length) return false;
    for (const t of r.tags) this.sql.exec("INSERT OR IGNORE INTO record_tags (label, item_id) VALUES (?, ?)", t, id);
    return true;
  }

  /** Embeddings for the labels in use that have none of the current model yet, also those of records filed while no vectors were made. */
  private async embedLabels(): Promise<void> {
    const missing = this.sql
      .exec(
        `SELECT label FROM (SELECT category AS label FROM records WHERE type != 'none' UNION SELECT label FROM record_tags)
         WHERE label NOT IN (SELECT label FROM record_labels WHERE model = ?) ORDER BY label LIMIT ?`,
        this.embeddingModel, LABELS_PER_RUN,
      )
      .toArray()
      .map((r) => String(r.label));
    if (missing.length === 0) return;
    const vecs = await this.embed(missing);
    missing.forEach((label, i) => this.saveLabel(label, vecs[i]!));
  }

  private saveLabel(label: string, vector: number[]): void {
    this.sql.exec(
      "INSERT INTO record_labels (label, model, vec) VALUES (?, ?, ?) ON CONFLICT (label) DO UPDATE SET model = excluded.model, vec = excluded.vec",
      label, this.embeddingModel, encodeVector(vector),
    );
  }

  /** Label embeddings of the current model, kept per instance until the next filing run changes them. */
  private labelCache: { model: string; labels: { label: string; kind: "category" | "tag"; vec: Float32Array }[] } | null = null;

  /** The labels a query asks for, from the stored label embeddings (src/records.ts pickLabels). */
  private labelsFor(query: string, qvecs: number[][]): string[] {
    if (qvecs.length === 0) return [];
    if (this.labelCache?.model !== this.embeddingModel) {
      const labels = this.sql
        .exec(
          `SELECT l.label, l.vec, EXISTS (SELECT 1 FROM records r WHERE r.category = l.label AND r.type != 'none') AS cat
           FROM record_labels l WHERE l.model = ?`,
          this.embeddingModel,
        )
        .toArray()
        .map((r) => ({ label: String(r.label), kind: (Number(r.cat) ? "category" : "tag") as "category" | "tag", vec: decodeVector(r.vec as ArrayBuffer) }));
      this.labelCache = { model: this.embeddingModel, labels };
    }
    const scored = this.labelCache.labels.map((l) => ({ label: l.label, kind: l.kind, similarity: Math.max(...qvecs.map((q) => cosine(q, l.vec))) }));
    return pickLabels(scored, query);
  }

  /** Labels without the names of projects, people and organisations: "What is stem?" asks about one thing, not for a list of everything filed under it. A project counts by its scope too, since its entity may be on file as a tool. */
  private kindsOnly(client: Client, labels: string[]): string[] {
    if (!labels.length) return labels;
    const names = new Set(
      this.sql
        .exec("SELECT key FROM entities WHERE type IN ('project', 'person', 'org') AND key IN (SELECT value FROM json_each(?))", JSON.stringify(labels.map(entityKey)))
        .toArray()
        .map((r) => String(r.key)),
    );
    for (const s of this.scopes(client)) if (s.startsWith("project:")) names.add(entityKey(s.slice("project:".length)));
    return labels.filter((l) => !names.has(entityKey(l)));
  }

  /**
   * Records filed under any of the labels (category or tag), or every record without labels, in
   * the given scopes, oldest first or `newest` first: at most `limit` rows. The total, the scopes
   * and the sums per unit (`sum`) cover every match, and a note under two labels counts once. A
   * window limits by when the thing happened (the record's date, else the note's). As of a past
   * time only notes true then count, as in recall. Notes in `skip` are left out.
   */
  private recordQuery(
    labels: string[] | null,
    scopes: string[],
    opts: { window?: { from: number; to: number }; asOf?: number; type?: RecordType; skip?: string[]; newest?: boolean; sum?: boolean; limit: number },
  ): { rows: RecordRow[]; total: number; scopes: string[]; sums?: RecordSums } {
    const cond = recallCondition("i", undefined, opts.asOf);
    const when = "COALESCE(r.occurred_at, i.valid_from, i.t_event)";
    const where = `FROM records r JOIN items i ON i.id = r.item_id
       WHERE r.type != 'none' ${labels ? "AND (r.category IN (SELECT value FROM json_each(?)) OR r.item_id IN (SELECT item_id FROM record_tags WHERE label IN (SELECT value FROM json_each(?))))" : ""}
         AND i.scope IN (SELECT value FROM json_each(?)) AND ${cond.sql}
         ${opts.window ? `AND ${when} >= ? AND ${when} < ?` : ""} ${opts.type ? "AND r.type = ?" : ""}
         AND i.id NOT IN (SELECT value FROM json_each(?))`;
    const args = [
      ...(labels ? [JSON.stringify(labels), JSON.stringify(labels)] : []), JSON.stringify(scopes), ...cond.args,
      ...(opts.window ? [opts.window.from, opts.window.to] : []), ...(opts.type ? [opts.type] : []), JSON.stringify(opts.skip ?? []),
    ];
    const counts = this.sql.exec(`SELECT i.scope, COUNT(*) AS n ${where} GROUP BY i.scope`, ...args).toArray();
    const total = counts.reduce((n, c) => n + Number(c.n), 0);
    const found = { total, scopes: counts.map((c) => String(c.scope)) };
    const sums = opts.sum
      ? recordSums(
          this.sql
            .exec(`SELECT COALESCE(r.unit, '') AS unit, SUM(r.quantity) AS total, COUNT(r.quantity) AS amounts, COUNT(*) AS n ${where} GROUP BY COALESCE(r.unit, '') ORDER BY MIN(${when})`, ...args)
            .toArray()
            .map((u) => ({ unit: String(u.unit), total: Number(u.total ?? 0), amounts: Number(u.amounts), rows: Number(u.n) })),
        )
      : undefined;
    if (total === 0 || opts.limit === 0) return { rows: [], ...found, ...(sums ? { sums } : {}) };
    const order = opts.newest ? "at DESC, i.rowid DESC" : "at, i.rowid";
    const rows = this.sql
      .exec(`SELECT r.*, i.id AS id, i.scope, i.content, i.trust, i.status, ${when} AS at ${where} ORDER BY ${order} LIMIT ?`, ...args, opts.limit)
      .toArray()
      .map((r) => this.recordRow(r));
    return { rows, ...found, ...(sums ? { sums } : {}) };
  }

  private recordRow(r: Row): RecordRow {
    const sources = this.sql
      .exec("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from' ORDER BY created_at", r.id)
      .toArray()
      .map((s) => String(s.dst));
    return {
      id: String(r.id),
      scope: String(r.scope),
      type: String(r.type) as RecordType,
      category: String(r.category),
      tags: String(r.tags ?? "").split(" | ").filter(Boolean),
      quantity: r.quantity === null || r.quantity === undefined ? null : Number(r.quantity),
      unit: r.unit === null || r.unit === undefined ? null : String(r.unit),
      date: iso(Number(r.at)),
      content: String(r.content),
      trust: String(r.trust),
      status: String(r.status),
      sources,
    };
  }

  /** Groups for the recall step "records": each asked-for label with its first rows and its total, a note listed once. */
  private recordGroups(labels: string[], scopes: string[], window: { from: number; to: number } | undefined, asOf: number | undefined): RecordGroup[] {
    const seen: string[] = [];
    const groups: RecordGroup[] = [];
    for (const label of labels) {
      const { rows, total } = this.recordQuery([label], scopes, { window, asOf, skip: seen, limit: MAX_RECORD_ROWS });
      if (rows.length === 0) continue;
      seen.push(...rows.map((r) => r.id));
      groups.push({ label, total, rows });
    }
    return groups;
  }

  /**
   * Records for an agent (MCP query_records): by category, or the categories a query asks
   * for, or every record in the scopes. Rows come with the episodes they were taken from;
   * `total` and, for the op sum, `sums` cover every match; `rows` holds at most `limit` (500)
   * of them, oldest first, or newest first for the op latest.
   */
  async queryRecords(
    client: Client,
    input: { scopes: string[]; named?: string[]; category?: string; query?: string; type?: RecordType; from?: number; to?: number; op?: RecordOp; limit?: number; track?: Tracked },
  ): Promise<{ labels: string[]; rows: RecordRow[]; total: number; sums?: RecordSums; notices?: string[] }> {
    this.userId(client);
    const now = Date.now();
    const walls = this.walls();
    const gate = admitNamed(input.scopes, input.named ?? [], walls);
    // Walls rule 2, as in recall: nothing from a second wall for a conversation that was given one.
    const second = input.track && Object.keys(walls).length ? admitConversation(gate.scopes, this.seenWalls(client, input.track, now), walls) : null;
    const scopes = second ? second.scopes : gate.scopes;
    const notices = [...gate.notices, ...(second?.notices ?? [])];
    const told = notices.length ? { notices } : {};
    const none = { labels: [], rows: [], total: 0, ...(input.op === "sum" ? { sums: recordSums([]) } : {}), ...told };
    if (scopes.length === 0) return none;
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const window = input.from !== undefined || input.to !== undefined ? { from: input.from ?? 0, to: input.to ?? Number.MAX_SAFE_INTEGER } : undefined;
    let labels: string[] = [];
    if (input.category) labels = [normalizeLabel(input.category)].filter(Boolean);
    else if (input.query) labels = this.labelsFor(input.query, await this.embed([input.query], "search").catch(() => [] as number[][]));
    const all = !input.category && !input.query;
    if (!labels.length && !all) {
      this.audit(client, "records.query", { scopes, labels, rows: 0, total: 0 });
      return none;
    }
    const match = { window, type: input.type };
    const { rows, total, scopes: read, sums } = this.recordQuery(all ? null : labels, scopes, { ...match, newest: input.op === "latest", sum: input.op === "sum", limit });
    // Labels are shared across scopes: only name the ones with rows this call may read.
    labels = labels.filter((l) => (labels.length === 1 ? total : this.recordQuery([l], scopes, { ...match, limit: 0 }).total) > 0);
    this.audit(client, "records.query", { scopes, labels, rows: rows.length, total });
    if (input.track) {
      // A count or a sum tells of rows that are not listed too: every scope behind it was read.
      this.recordReads(client, input.track, read, now);
      if (this.ledgerOn) this.recordDeliveries(client, rows, now);
    }
    return { labels, rows, total, ...(sums ? { sums } : {}), ...told };
  }

  /**
   * Sleep-time work on Workers AI: decay and importance for every memory,
   * archiving of stale chunks, merging of duplicates the day produced, and a
   * rewrite of the distilled profile and project summaries when their notes changed.
   */
  private async reflect(now = Date.now(), ref = "all"): Promise<void> {
    const since = Number(this.meta("last_reflection_at") ?? 0);
    // A run that waited for a thought (dreamers) comes back here from the top. What it finished
    // before is in the job's memo: no step is done twice, a step that was interrupted goes on
    // where it stopped, and the report adds up as in a run that went straight through.
    const memo = this.memo;
    const report = (memo.report ??= {}) as Record<string, unknown>;

    // 1. importance and decay, archive stale chunks. A chunk archived under a rule it no longer
    // meets (it was confirmed since, or was archived by event time alone) is recalled again.
    let archived = 0;
    let restored = 0;
    if (!("archived" in report)) this.ctx.storage.transactionSync(() => {
      for (const r of this.sql
        .exec("SELECT id, kind, trust, confirmations, access_count, t_event, created_at, updated_at, last_accessed, status, importance FROM items WHERE status != 'superseded'")
        .toArray()) {
        const input = {
          trust: String(r.trust), kind: r.kind as "chunk" | "note", confirmations: Number(r.confirmations), accessCount: Number(r.access_count),
          lastTouched: Math.max(Number(r.t_event), Number(r.updated_at ?? 0), Number(r.last_accessed ?? 0)),
        };
        const value = importance(input, now);
        const stale = shouldArchive({ ...input, importance: value, storedAt: Number(r.created_at) }, now);
        const status = r.status === "active" && stale ? "archived" : r.status === "archived" && r.kind === "chunk" && !stale ? "active" : String(r.status);
        if (status !== r.status) {
          if (status === "archived") archived++;
          else {
            restored++;
            // The index may have dropped the vector while the chunk was archived: write it again.
            this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", r.id, Date.now());
          }
          this.sql.exec("UPDATE items SET importance = ?, status = ? WHERE id = ?", value, status, r.id);
        } else if (Math.abs(value - Number(r.importance)) >= IMPORTANCE_LAG) {
          this.sql.exec("UPDATE items SET importance = ? WHERE id = ?", value, r.id);
        }
      }
    });
    if (this.atomsOn && !("archived" in report)) this.ctx.storage.transactionSync(() => this.atoms.decay(now, IMPORTANCE_LAG));
    report.archived ??= archived;
    report.restored ??= restored;
    // Ledger rows that were told long ago, or whose connector stopped asking for the memory.
    this.sql.exec("DELETE FROM deliveries WHERE corrected_at < ? OR (corrected_at IS NULL AND last_at < ?)", now - TOLD_TTL_MS, now - UNTOLD_TTL_MS);
    // Touch log beyond its age or size (touches.ts).
    pruneTouches(this.sql, now);

    // 2. duplicates among notes changed since the last run
    let merged = 0;
    const changed = "merged" in report ? [] : this.sql
      .exec("SELECT id, scope, content, origin FROM items WHERE kind = 'note' AND status = 'active' AND COALESCE(updated_at, created_at) > ? LIMIT 500", since)
      .toArray();
    // Active notes only: a disputed note is settleDisputes' to decide (2b).
    const repeats = this.repeats(0.95);
    for (const c of byScope(changed)) {
      const row = this.sql.exec("SELECT i.status, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id WHERE i.id = ?", c.id).toArray()[0];
      if (!row || row.status !== "active") continue;
      const rollup = c.origin === "reflection";
      const dup = repeats.of({ id: String(c.id), scope: String(c.scope), content: String(c.content), rollup, vec: decodeVector(row.vec as ArrayBuffer) }, true);
      if (!dup) continue;
      // The older note survives, so ids agents already hold stay valid. Of two rollups the one that names all notes does.
      const [survivor, loser] = !rollup && String(c.id) < dup.id ? [String(c.id), dup.id] : [dup.id, String(c.id)];
      this.ctx.storage.transactionSync(() => this.merge(survivor, loser, now));
      if (rollup) repeats.gone(String(c.scope), loser);
      merged++;
    }
    report.merged ??= merged;

    // Housekeeping only (see requestReflection): the steps above need no model. The reflection
    // that waits for a dreamer does the rest, and the time of the last reflection stays its own.
    if (ref === "tidy") {
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'reflect.housekeeping', ?)", now, SYSTEM_REFLECTION, JSON.stringify(report));
      return;
    }
    // MODELS=off: housekeeping is the whole reflection. It counts as one, so the next run looks only at what changed since.
    if (this.modelsOff) {
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'reflect.housekeeping', ?)", now, SYSTEM_REFLECTION, JSON.stringify({ ...report, modelsOff: true }));
      this.setMeta("last_reflection_at", String(now));
      return;
    }

    // 2b. disputed notes, settled by trust and time (feature flag, see settleDisputes)
    if (this.flagEnv().DISPUTE_RESOLUTION === "on") report.disputes ??= await this.settleDisputes(now);

    // 3. "similar" edges for notes that have none yet, e.g. notes written before the threshold fit the embedding model
    const linksBefore = Number(this.sql.exec("SELECT COUNT(*) AS n FROM links WHERE kind = 'similar'").toArray()[0]?.n ?? 0);
    const unlinked = "linked" in report ? [] : this.sql
      .exec(
        `SELECT id, scope FROM items i WHERE kind = 'note' AND status = 'active'
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'similar')
         ORDER BY importance DESC LIMIT 500`,
      )
      .toArray();
    const near = this.neighbours();
    this.ctx.storage.transactionSync(() => {
      for (const r of byScope(unlinked)) this.linkSimilar(String(r.id), now, near);
    });
    report.linked ??= Number(this.sql.exec("SELECT COUNT(*) AS n FROM links WHERE kind = 'similar'").toArray()[0]?.n ?? 0) - linksBefore;

    // 4. entities for notes that did not come from an episode (remembered, imported, written in the explorer)
    report.tagged ??= this.extractionEnabled ? await this.tagNoteEntities() : 0;

    // 4b. fact keys for episodes extracted before keys existed, from the notes derived from them (no model call)
    report.keyed ??= this.backfillFactKeys();

    // 4c. topics of the map: which things are districts, and the notes placed on them (src/map.ts)
    if (!("mapped" in report)) this.ctx.storage.transactionSync(() => (report.mapped = rebuildMap(this.sql, now)));

    // 5. distilled profile and project summaries
    const model = this.env.REFLECTION_MODEL ?? DEFAULT_REFLECTION_MODEL;
    const fallback = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
    let asks = 0;
    const write = async (scope: string, label: string, prompt: string, description: string, charLimit: number) => {
      // A digest that was asked of a dreamer is the digest of the notes as they were then (see
      // `asked`): notes written since do not make its answer useless, they are in the next one. It
      // is asked again when one of its notes is no longer what the prompt showed: not active any
      // more, reworded (dreaming does that in place), or moved to another scope.
      const name = `digest:${scope}`;
      let held = this.pinned(name);
      const active = (ids: string[]) =>
        Number(this.sql.exec("SELECT COUNT(*) AS n FROM items WHERE status = 'active' AND scope = ? AND id IN (SELECT value FROM json_each(?))", scope, JSON.stringify(ids)).toArray()[0]?.n ?? 0) === ids.length;
      if (held && (!active(held.refs.map(([id]) => id)) || this.unmoved(held.refs).size !== held.refs.length)) {
        this.unpin(name);
        held = null;
      }
      const notes = held ? [] : this.sql
        .exec(
          `SELECT id, content, note_kind, trust, confirmations, t_event FROM items
           WHERE kind = 'note' AND status = 'active' AND scope = ?1 AND ${HOLDS} AND ${OWN_WORDS} ORDER BY importance DESC LIMIT 200`,
          scope, now,
        )
        .toArray();
      if (!held && notes.length < 3) {
        // A digest from before foreign text was left out may still quote it.
        if (this.sql.exec("SELECT 1 FROM items WHERE kind = 'note' AND status = 'active' AND scope = ? AND trust = 'tool' LIMIT 1", scope).toArray().length) this.dropDigestsIn([scope]);
        return false;
      }
      // A block under this label that a person or an agent wrote is theirs: reflection only
      // replaces what reflection wrote.
      const owner = this.sql.exec("SELECT updated_by FROM blocks WHERE scope = ? AND label = ?", scope, label).toArray()[0];
      if (owner && owner.updated_by !== SYSTEM_REFLECTION) return false;
      // Sorted: importance decays every night, and another order of the same notes is no reason to write again.
      const fingerprint = held?.x ?? fnv1a(notes.map((n) => `${n.content}|${n.trust}|${n.confirmations}`).sort().join("\n"));
      if (!held && this.meta(`digest:${scope}:${label}`) === fingerprint) return false;
      const input = held ? held.user : notes
        .map((n) => `- (${n.note_kind}, ${n.trust}, confirmed ${n.confirmations}x, ${iso(n.t_event).slice(0, 10)}) ${n.content}`)
        .join("\n")
        .slice(0, 60_000);
      const ids = held ? held.refs.map(([id]) => id) : notes.map((n) => String(n.id));
      const refs: PinRef[] = held ? held.refs : this.dreamers === "off" ? [] : this.pinRefs(ids);
      let text = "";
      asks++;
      for (const m of [model, fallback]) {
        try {
          text = (await this.asked(name, refs, () => this.generate(m, prompt, input, 1500), fingerprint)).replace(/<think>[\s\S]*?<\/think>/g, "").trim();
          if (text) break;
        } catch (err) {
          if (err instanceof Waiting) throw err;
          console.error(`reflection with ${m} failed`, String(err));
        }
      }
      if (!text) return false;
      if (text.length > charLimit) text = text.slice(0, text.lastIndexOf("\n", charLimit) > 0 ? text.lastIndexOf("\n", charLimit) : charLimit);
      // Other requests run during the model call. A note forgotten or moved away meanwhile must not
      // end up in the digest, so the text is dropped unless every note it was written from is still active here.
      if (!active(ids)) return false;
      // A person or an agent may have written the label meanwhile: only a block reflection
      // wrote is replaced, and a new one is only inserted when there is still none.
      const written = this.sql
        .exec(
          `INSERT INTO blocks (scope, label, value, description, char_limit, version, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT (scope, label) DO UPDATE SET value = excluded.value, version = blocks.version + 1,
             updated_at = excluded.updated_at, updated_by = excluded.updated_by
           WHERE blocks.updated_by = excluded.updated_by
           RETURNING version`,
          scope, label, text, description, charLimit, now, SYSTEM_REFLECTION,
        )
        .toArray();
      if (written.length === 0) return false;
      this.setMeta(`digest:${scope}:${label}`, fingerprint);
      return true;
    };
    report.profile ??= await write("profile", "distilled-profile", PROFILE_PROMPT, "Written by nightly reflection from the profile notes. Edit the notes, not this block.", 2000);
    // Projects with notes that changed or ended since their summary was written, the oldest summary first: what
    // does not fit into one night comes first in the next.
    const projects = this.sql
      .exec(
        `SELECT i.scope FROM items i LEFT JOIN blocks b ON b.scope = i.scope AND b.label = 'summary'
         WHERE i.kind = 'note' AND i.scope LIKE 'project:%' GROUP BY i.scope
         HAVING MAX(COALESCE(i.updated_at, i.created_at)) > COALESCE(MAX(b.updated_at), 0) OR MAX(CASE WHEN i.valid_to <= ? THEN i.valid_to END) > COALESCE(MAX(b.updated_at), 0)
         ORDER BY COALESCE(MAX(b.updated_at), 0), i.scope`,
        now,
      )
      .toArray()
      .map((r) => String(r.scope));
    const summarised = (memo.summarised ??= []) as string[];
    const looked = (memo.projects ??= []) as string[];
    for (const scope of projects) {
      if (looked.includes(scope)) continue;
      // Looking at a project without a reason to write costs no model call and takes no place.
      if (Number(memo.summaryAsks ?? 0) >= SUMMARIES_A_NIGHT) break;
      const before = asks;
      if (await write(scope, "summary", PROJECT_PROMPT, "Written by nightly reflection from the project notes.", 1500)) summarised.push(scope);
      memo.summaryAsks = Number(memo.summaryAsks ?? 0) + asks - before;
      looked.push(scope);
    }
    // Summaries from before foreign text was left out may still quote it, and a project nobody
    // writes to would keep such a summary. Each is written again once, one a night: what the
    // models may do in a day is for new notes first, so a used-up day only means a later night.
    if (!this.meta("summaries_own_since")) this.setMeta("summaries_own_since", String(now));
    const old = memo.renewed ? [] : this.sql
      .exec(
        `SELECT scope FROM blocks b WHERE label = 'summary' AND scope LIKE 'project:%' AND updated_by = ? AND updated_at < ?
           AND EXISTS (SELECT 1 FROM items i WHERE i.kind = 'note' AND i.scope = b.scope AND i.trust = 'tool') ORDER BY updated_at, scope`,
        SYSTEM_REFLECTION, Number(this.meta("summaries_own_since")),
      )
      .toArray()
      .map((r) => String(r.scope));
    for (const scope of old) {
      if (looked.includes(scope)) continue;
      const before = asks;
      try {
        if (await write(scope, "summary", PROJECT_PROMPT, "Written by nightly reflection from the project notes.", 1500)) summarised.push(scope);
      } catch (err) {
        if (!(err instanceof AiLimit)) throw err;
        break;
      }
      looked.push(scope);
      if (asks > before) break;
    }
    memo.renewed = true;
    report.projects = summarised;

    this.setMeta("last_reflection_at", String(now));
    // Who did the thinking, when it was a dreamer (the block itself stays reflection's: updated_by).
    if (this.run?.by.size) report.model = this.author("");
    this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'reflect', ?)", now, SYSTEM_REFLECTION, JSON.stringify(report));

    // 6. dreaming: the next pass once the last one is done (src/dreaming.ts). It goes on from
    // where that one ended, so it reads the notes written since, each with its neighbours.
    // A replayed history (ref "at:...") dreams right away and as of the same time.
    // Otherwise it waits until the person has been away a while (wakeDream).
    if (this.dreamingOn && this.extractionEnabled && !this.dreamPending()) {
      const state = this.dreamState();
      if (state.doneAt !== undefined) this.nextDreamPass(state);
      if (ref.startsWith("at:")) this.enqueue("dream", ref);
      else this.setMeta("dream_wake", String(Date.now() + DREAM_IDLE_MS));
    }
  }

  /**
   * Settles contradicting notes over time. What the person said or confirmed wins
   * over a guess, and of two things the person said the later one wins. The
   * extraction model judges the pairs the trust ladder cannot decide, at most
   * MAX_DISPUTES a run in one request; a pair it was unsure about waits a week.
   * A note replaced because time moved on (or whose open question got answered)
   * keeps its history and its validity ends where the newer note's starts; a note
   * that was simply wrong only expires. Nothing is deleted.
   */
  private async settleDisputes(now: number): Promise<Record<string, number>> {
    // Counted across the runs of a job that waited for the model's judgement (see reflect).
    const counts = (this.memo.disputes ??= { newer: 0, older: 0, both: 0, unsure: 0, reopened: 0 }) as Record<DisputeVerdict | "reopened", number>;
    const live = (id: string) => {
      const status = this.sql.exec("SELECT status FROM items WHERE id = ?", id).toArray()[0]?.status;
      return status === "active" || status === "disputed";
    };
    const opposite = (id: string) =>
      this.sql
        .exec("SELECT dst AS o, weight FROM links WHERE src = ?1 AND kind = 'contradicts' UNION SELECT src AS o, weight FROM links WHERE dst = ?1 AND kind = 'contradicts'", id)
        .toArray()
        .map((r) => ({ id: String(r.o), weight: Number(r.weight) }));
    const disputed = this.sql
      .exec("SELECT id FROM items WHERE kind = 'note' AND status = 'disputed' ORDER BY importance DESC LIMIT 500")
      .toArray()
      .map((r) => String(r.id));

    // Open pairs. When the other side was replaced since, the dispute moves on to its current version.
    const pairs = new Map<string, [string, string]>();
    this.ctx.storage.transactionSync(() => {
      for (const id of disputed) {
        for (const o of opposite(id)) {
          const current = this.currentVersion(o.id);
          if (current === id || !live(current)) continue;
          if (current !== o.id) this.link(id, current, "contradicts", o.weight, now);
          pairs.set([id, current].sort(byCodeUnit).join("|"), [id, current]);
        }
      }
    });

    type Side = { id: string; content: string; trust: string; t: number; created: number };
    const side = (id: string): Side => {
      const r = this.sql.exec("SELECT content, trust, t_event, created_at FROM items WHERE id = ?", id).toArray()[0]!;
      return { id, content: String(r.content), trust: String(r.trust), t: Number(r.t_event), created: Number(r.created_at) };
    };
    // Older is what was said first; written at the same time, what was stored first.
    const before = (x: Side, y: Side) => x.t < y.t || (x.t === y.t && (x.created < y.created || (x.created === y.created && x.id < y.id)));
    const settle = (older: Side, newer: Side, verdict: DisputeVerdict, by: "trust" | "model") => {
      if (!live(older.id) || !live(newer.id)) return;
      if (verdict === "newer") this.supersede(older.id, newer.id, now);
      else if (verdict === "older") this.supersede(newer.id, older.id, now, false);
      else if (verdict === "both") {
        this.sql.exec("DELETE FROM links WHERE kind = 'contradicts' AND ((src = ?1 AND dst = ?2) OR (src = ?2 AND dst = ?1))", older.id, newer.id);
      } else return;
      counts[verdict]++;
      this.sql.exec(
        "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dispute.settle', ?)",
        now, SYSTEM_REFLECTION, JSON.stringify({ older: older.id, newer: newer.id, verdict, by }),
      );
    };

    const ordered = [...pairs.entries()].map(([key, [a, b]]) => {
      const [x, y] = [side(a), side(b)];
      return { key, older: before(x, y) ? x : y, newer: before(x, y) ? y : x };
    });
    const ask: ((typeof ordered)[number] | null)[] = [];
    const unsure: Record<string, number> = JSON.parse(this.meta("dispute_unsure") ?? "{}");
    this.ctx.storage.transactionSync(() => {
      for (const p of ordered) {
        const verdict = settleByTrust(p.older.trust, p.newer.trust);
        if (verdict) settle(p.older, p.newer, verdict, "trust");
        else if (now - (unsure[p.key] ?? 0) >= 7 * DAY_MS && ask.length < MAX_DISPUTES) ask.push(p);
      }
    });
    // Pairs that were asked of a dreamer are the question (see `asked`): a dispute opened since
    // waits for the next night instead of making the answer useless. A verdict is applied when
    // both of its notes are still what the pair showed; null marks a pair that moved.
    const held = this.pinned("settle");
    if (held) {
      const still = this.unmoved(held.refs);
      ask.length = 0;
      for (let i = 0; i + 1 < held.refs.length; i += 2) {
        const [a, b] = [held.refs[i]![0], held.refs[i + 1]![0]];
        ask.push(still.has(a) && still.has(b) ? { key: [a, b].sort(byCodeUnit).join("|"), older: side(a), newer: side(b) } : null);
      }
    }

    if (ask.length && this.extractionEnabled) {
      const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
      const day = (t: number) => new Date(t).toISOString().slice(0, 10);
      const input = held ? held.user : ask
        .map((p, i) => `Pair ${i}\nOLDER (${day(p!.older.t)}, ${p!.older.trust}): ${p!.older.content.slice(0, 600)}\nNEWER (${day(p!.newer.t)}, ${p!.newer.trust}): ${p!.newer.content.slice(0, 600)}`)
        .join("\n\n");
      const refs = held ? held.refs : this.dreamers === "off" ? [] : this.pinRefs(ask.flatMap((p) => [p!.older.id, p!.newer.id]));
      try {
        // A short judgement per pair: no thinking, so the flash model answers within the budget.
        const verdicts = await this.asked("settle", refs, () => this.generateJson(model, DISPUTE_PROMPT, input, (r) => validateVerdicts(r, ask.length), 1000, { reasoning_effort: "none" }));
        this.ctx.storage.transactionSync(() => {
          ask.forEach((p, i) => {
            if (!p) return;
            if (verdicts[i] === "unsure") {
              counts.unsure++;
              unsure[p.key] = now;
            } else settle(p.older, p.newer, verdicts[i]!, "model");
          });
        });
      } catch (err) {
        if (err instanceof Waiting) throw err;
        console.error("dispute resolution failed", String(err));
      }
    }
    // Only pairs that are still open keep their "unsure" mark.
    for (const key of Object.keys(unsure)) if (!pairs.has(key)) delete unsure[key];
    this.setMeta("dispute_unsure", JSON.stringify(unsure));

    // A disputed note with no open dispute left is active again.
    this.ctx.storage.transactionSync(() => {
      for (const id of disputed) {
        if (!live(id) || opposite(id).some((o) => live(o.id))) continue;
        this.sql.exec("UPDATE items SET status = 'active', updated_at = ? WHERE id = ? AND status = 'disputed'", now, id);
        counts.reopened++;
      }
    });
    return counts;
  }

  /**
   * Asks the extraction model which entities each note is about, in batches of
   * 20 and at most 100 notes per run. A cursor (created_at, id) remembers how far
   * it got, so notes without any entity are not sent again. These notes came in without a
   * conversation, so with INGESTION=dreamer only a dreamer sorts them: without one the cursor
   * stays where it is and a later run goes on from there.
   */
  private async tagNoteEntities(): Promise<number> {
    if (this.readsByDreamer && !this.viaDreamer("entities")) return 0;
    const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
    const [cursorAt, cursorId] = (this.meta("entity_cursor") ?? "0|").split("|");
    let at = Number(cursorAt) || 0;
    let lastId = cursorId ?? "";
    // How far a job that waited for a thought already got: five batches a job, however often it runs (see reflect).
    const done = (this.memo.tagging ??= { batches: 0, tagged: 0 }) as { batches: number; tagged: number };
    for (; done.batches < 5; done.batches++) {
      // A batch that was asked of a dreamer stays that batch (see `asked`): a note remembered since
      // is in the next one. A note that moved since is skipped (null) and not tagged from old text.
      const name = `tag:${done.batches}`;
      const held = this.pinned(name);
      let notes: (Row | null)[];
      let last: Row | undefined;
      if (held) {
        const still = this.unmoved(held.refs);
        const byId = new Map(
          this.sql
            .exec("SELECT id, content, t_event, created_at FROM items WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(held.refs.map(([id]) => id)))
            .toArray()
            .map((r): [string, Row] => [String(r.id), r]),
        );
        notes = held.refs.map(([id]) => (still.has(id) ? (byId.get(id) ?? null) : null));
        last = held.refs.map(([id]) => byId.get(id)).filter((r) => r !== undefined).at(-1);
      } else {
        notes = this.sql
          .exec(
            `SELECT id, content, trust, t_event, created_at FROM items
             WHERE kind = 'note' AND origin != 'extracted' AND status IN ('active', 'disputed')
               AND (created_at > ?1 OR (created_at = ?1 AND id > ?2))
               AND NOT EXISTS (SELECT 1 FROM mentions m WHERE m.ref = items.id)
             ORDER BY created_at, id LIMIT 20`,
            at,
            lastId,
          )
          .toArray();
        last = notes.at(-1) ?? undefined;
      }
      if (notes.length === 0) break;
      const input = held ? held.user : foreignNotice(notes.map((n) => ({ trust: String(n!.trust) }))) + notes.map((n, i) => `${i}. ${String(n!.content).replace(/\s+/g, " ").slice(0, 600)}`).join("\n");
      const refs = held ? held.refs : this.dreamers === "off" ? [] : this.pinRefs(notes.map((n) => String(n!.id)));
      let entities: Extraction["entities"][];
      try {
        // Tagging needs no thinking: with reasoning on, the flash model spends the whole budget before it answers.
        entities = await this.asked(name, refs, () => this.generateJson(model, NOTE_ENTITIES_PROMPT, input, (r) => validateNoteEntities(r, notes.length), 2000, { reasoning_effort: "none" }));
      } catch (err) {
        if (err instanceof Waiting) throw err;
        console.error("note tagging failed", String(err));
        break;
      }
      if (last) {
        at = Number(last.created_at);
        lastId = String(last.id);
      }
      this.ctx.storage.transactionSync(() => {
        notes.forEach((n, i) => {
          if (!n || !entities[i]!.length) return;
          for (const id of this.upsertEntities(entities[i]!, Number(n.t_event)).values()) this.mention(String(n.id), id);
          done.tagged++;
        });
        this.setMeta("entity_cursor", `${at}|${lastId}`);
      });
    }
    return done.tagged;
  }

  // -------------------------------------------------------------- dreaming

  private get dreamingOn(): boolean {
    return this.flagEnv().DREAMING === "on";
  }

  private dreamPending(): boolean {
    return !!this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'dream' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray()[0];
  }

  private dreamState(): DreamState {
    try {
      const s = JSON.parse(this.meta("dream_state") ?? "null") as DreamState | null;
      if (s && typeof s.at === "number" && typeof s.id === "string" && Array.isArray(s.visited)) return s;
    } catch {
      // a broken state starts a new pass
    }
    return { at: 0, id: "", visited: [], passes: 0 };
  }

  private saveDreamState(s: DreamState): void {
    this.setMeta("dream_state", JSON.stringify({ ...s, visited: s.visited.slice(-DREAM_VISITED) }));
  }

  /**
   * The pass after a finished one. The cursor stays: notes are walked in the order
   * they were stored, so everything before it has been read, and a new note brings
   * the older notes around it along as its neighbours. Notes it passed before they
   * had an embedding (dreamLate) and neighbourhoods given up in the last pass are read first.
   */
  private nextDreamPass(done: DreamState): void {
    this.saveDreamState({ at: done.at, id: done.id, visited: [], passes: done.passes });
    this.addDreamLate(done.skipped ?? []);
  }

  /** Notes in line to be read before the walk goes on. Kept apart from the state, which can be large. */
  private dreamLateIds(): string[] {
    try {
      const ids = JSON.parse(this.meta("dream_late") ?? "[]") as unknown;
      return Array.isArray(ids) ? ids.map(String) : [];
    } catch {
      return [];
    }
  }

  private saveDreamLate(ids: string[]): void {
    if (ids.length) this.setMeta("dream_late", JSON.stringify(ids));
    else this.sql.exec("DELETE FROM meta WHERE key = 'dream_late'");
  }

  /**
   * Puts notes in line. When more would wait than DREAM_LATE (the embedding model changed and
   * every note was embedded again), the walk starts over from the first note instead (dream.restart).
   */
  private addDreamLate(ids: string[]): void {
    if (!ids.length) return;
    const late = [...new Set([...this.dreamLateIds(), ...ids])];
    if (late.length <= DREAM_LATE) {
      this.saveDreamLate(late);
      return;
    }
    const s = this.dreamState();
    this.saveDreamState({ at: 0, id: "", visited: s.visited, passes: s.passes, ...(s.flying ? { flying: s.flying } : {}) });
    this.saveDreamLate([]);
    this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.restart', ?)", Date.now(), SYSTEM_DREAMING, JSON.stringify({ late: late.length }));
  }

  /**
   * Notes the walk has passed without reading them, because they had no embedding yet
   * (the outbox set them aside, or the embedding model changed): the walk reads them first.
   * Notes read in this pass, e.g. reworded by dreaming, are not read again. Kept also while
   * dreaming is off, so they are read once it is on again. This runs with every outbox batch,
   * so the cursor and the visited ids are read in SQL, without parsing or rewriting the state.
   */
  private dreamLate(ids: string[]): void {
    if (!ids.length) return;
    const behind = this.sql
      .exec(
        `SELECT i.id FROM items i, (SELECT json_extract(value, '$.at') AS at, json_extract(value, '$.id') AS cur, value AS st FROM meta WHERE key = 'dream_state') s
         WHERE i.id IN (SELECT value FROM json_each(?1)) AND i.kind = 'note' AND i.status = 'active' AND i.origin != 'reflection' AND NOT ${FOREIGN}
           AND (i.created_at < s.at OR (i.created_at = s.at AND i.rowid <= COALESCE((SELECT rowid FROM items WHERE id = s.cur), -1)))
           AND i.id NOT IN (SELECT value FROM json_each(s.st, '$.visited'))`,
        JSON.stringify(ids),
      )
      .toArray()
      .map((r) => String(r.id));
    this.addDreamLate(behind);
  }

  /** One model call of the day's dreaming budget (DREAM_DAILY_LIMIT, default 100). False when it is spent. */
  private takeDreamBudget(): boolean {
    const limit = Number(this.env.DREAM_DAILY_LIMIT ?? DREAM_DAILY_LIMIT);
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    const [d, n] = (this.meta("dream_budget") ?? "").split("|");
    const used = d === day ? Number(n) || 0 : 0;
    if (Number.isFinite(limit) && used >= limit) return false;
    this.setMeta("dream_budget", `${day}|${used + 1}`);
    return true;
  }

  /**
   * Today's dreaming (UTC day): neighbourhoods read, changes made, proposals the guards turned
   * down and the tokens the instance's own model used for it. `dry` counts neighbourhoods of old
   * notes in a row that needed no change; `rest` and `paused` are the two brakes (see `dream`).
   */
  private dreamDay(): DreamDay {
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    try {
      const d = JSON.parse(this.meta("dream_day") ?? "null") as DreamDay | null;
      if (d?.day === day) return d;
    } catch {
      // a broken row starts the day over
    }
    return { day, groups: 0, changes: 0, rejected: 0, in: 0, out: 0, dry: 0 };
  }

  /** Questions of the journal that wait for the person: from dreaming, and about changed reasons. */
  private openQuestions(): number {
    return this.sql.exec("SELECT * FROM dream_changes WHERE state = 'asked'").toArray().filter((c) => this.askBlocked(c) === null).length;
  }

  /** What the person is shown about dreaming (stats): today's work and cost, and whether it holds back. */
  private dreamingStats() {
    const d = this.dreamDay();
    const s = this.dreamState();
    const limit = Number(this.env.DREAM_DAILY_LIMIT ?? DREAM_DAILY_LIMIT);
    return {
      today: { groups: d.groups, changes: d.changes, rejected: d.rejected, tokens_in: d.in, tokens_out: d.out },
      daily_limit: Number.isFinite(limit) ? limit : null,
      // Old notes needed no change many times in a row: no more of them today.
      resting: d.rest === true,
      // The guards turned down most of what the model proposed: no more dreaming today.
      paused: d.paused === true,
      // Questions that wait for the person (journal rows in state "asked").
      questions: this.openQuestions(),
      passes: s.passes,
      last_pass_done: s.doneAt === undefined ? null : iso(s.doneAt),
    };
  }

  private dreamBudgetLeft(): boolean {
    if (this.dreamDay().paused) return false;
    const limit = Number(this.env.DREAM_DAILY_LIMIT ?? DREAM_DAILY_LIMIT);
    const [d, n] = (this.meta("dream_budget") ?? "").split("|");
    return !Number.isFinite(limit) || d !== new Date(Date.now()).toISOString().slice(0, 10) || (Number(n) || 0) < limit;
  }

  /**
   * After background work settles: dream once the person has been away a while,
   * while today's budget lasts and the current pass is not done (or new notes came
   * in since it ended). The nightly reflection also starts a pass. Returns when the
   * alarm should look again. A wake time, not a job, so waiting for it does not
   * count as pending work.
   */
  private scheduleIdleDream(): number | null {
    // A paused day holds for a dreamer's work too; the daily limit and the rest only for the instance's own model.
    if (!this.dreamingOn || !this.extractionEnabled || this.dreamPending() || this.dreamDay().paused || (!this.dreamersTake("dream") && !this.dreamBudgetLeft())) return null;
    const s = this.dreamState();
    if (s.doneAt !== undefined) {
      const fresh = this.sql
        .exec(`SELECT 1 FROM items i WHERE i.kind = 'note' AND i.status = 'active' AND i.origin != 'reflection' AND i.created_at > ? AND NOT ${FOREIGN} LIMIT 1`, s.doneAt)
        .toArray()[0];
      if (!fresh && !this.meta("dream_late") && !this.dreamReviewSeed()) return null;
    }
    const at = Math.max(this.lastActivity() + DREAM_IDLE_MS, Date.now() + 1_000);
    this.setMeta("dream_wake", String(at));
    return at;
  }

  /** Turns a due idle wake into a dream job (run by the same alarm). */
  private wakeDream(): void {
    const at = Number(this.meta("dream_wake") ?? 0);
    if (!at || at > Date.now()) return;
    this.sql.exec("DELETE FROM meta WHERE key = 'dream_wake'");
    if (!this.dreamingOn || this.dreamPending()) return;
    const s = this.dreamState();
    if (s.doneAt !== undefined) this.nextDreamPass(s);
    this.enqueue("dream", "idle");
  }

  /** When the person (or an agent) last wrote or recalled, from the stored rows. */
  private lastActivity(): number {
    const r = this.sql
      .exec("SELECT MAX(created_at) AS c, MAX(last_accessed) AS a FROM items WHERE client_id NOT LIKE 'system:%'")
      .toArray()[0];
    return Math.max(Number(r?.c ?? 0), Number(r?.a ?? 0));
  }

  /**
   * Dreaming (src/dreaming.ts): walks every active note in order, one
   * neighbourhood of related notes at a time, and lets a cheap model tidy it up.
   * Runs DREAM_GROUPS_PER_RUN model calls, then comes back until the pass is done
   * or the day's budget is spent. "idle" waits until nothing happened for
   * DREAM_IDLE_MS; "at:<ms>" (a replayed history) runs at once, as of that time.
   * A neighbourhood whose model call fails is asked again after a pause, up to
   * DREAM_TRIES times, before the pass moves on without it (dream.skipped).
   */
  private async dream(ref: string): Promise<void> {
    if (!this.dreamingOn || !this.extractionEnabled) return;
    const replay = ref.startsWith("at:");
    const now = replay ? Number(ref.slice(3)) : (this.run?.at ?? Date.now());
    // Someone is using memory right now: look again once they have been away a while. Not when a
    // dreamer does the thinking (it runs on the person's machine because they want it to), nor
    // for a job that already waited: an answer to a prompt that memory has moved on from is never read.
    const patient = ref === "dreamer" || this.run?.resumed === true || this.viaDreamer("dream");
    if (!replay && !patient && Date.now() - this.lastActivity() < DREAM_IDLE_MS) {
      this.setMeta("dream_wake", String(this.lastActivity() + DREAM_IDLE_MS));
      return;
    }
    const model = this.env.DREAM_MODEL ?? this.env.EXTRACTION_MODEL ?? DEFAULT_DREAM_MODEL;
    this.readAgain(this.settleRollups());
    const state = this.dreamState();
    const visited = new Set(state.visited);
    const lateIds = this.dreamLateIds();
    const pools = new Map<string, { id: string; vec: Float32Array }[]>();
    // A job that waited for a thought (dreamers) goes on counting where it stopped, so one job
    // is DREAM_GROUPS_PER_RUN neighbourhoods and one report, however often it ran.
    const memo = this.memo;
    const report = (memo.dream ??= { groups: 0, seeds: 0, reviewed: 0, merged: 0, superseded: 0, rewritten: 0, kinds: 0, rollups: 0, rejected: 0, failed: 0, skipped: 0, budget: false, done: false }) as {
      groups: number; seeds: number; reviewed?: number; asked?: number; tokens_in?: number; tokens_out?: number; merged: number; superseded: number; rewritten: number; kinds: number; rollups: number; rejected: number; failed: number; skipped: number; budget: boolean; done: boolean;
    };
    let calls = Number(memo.calls ?? 0);
    let retryIn: number | null = null;
    let waiting: Waiting | null = null;
    // With a dreamer, several neighbourhoods are out at a time: as many as the exchange asks for
    // (one when the alarm runs the job). The walk goes on past a neighbourhood that waits for its
    // answer (`flying` in the state) instead of stopping at it. No note is in two of them at once:
    // `busy` holds the notes of every neighbourhood that is out, and the notes its rollups list,
    // since a new rollup lists those again. A neighbourhood sees memory as it was when it was
    // asked: a rollup written in the meantime is shown to the neighbourhoods built after it, and
    // the notes around it meet it there or in the next pass. Every run of the job reads the
    // neighbourhoods that are out first, each as it was asked, then starts new ones. The
    // instance's own model answers at once, so nothing is ever out and the walk is as it was.
    const run = this.run;
    const want = run?.exchange ? run.want : 1;
    if (want > Number(memo.wide ?? 1)) memo.wide = want;
    // A job is DREAM_GROUPS_PER_RUN neighbourhoods for each slot it ever had, so that it does not
    // have to run empty after every sixth answer.
    const cap = DREAM_GROUPS_PER_RUN * (this.viaDreamer("dream") ? Number(memo.wide ?? 1) : 1);
    const room = () => Number(this.sql.exec("SELECT COUNT(*) AS n FROM thoughts WHERE job_seq = ? AND state = 'pending'", run?.seq ?? -1).toArray()[0]?.n ?? 0) < want;
    const busy = new Set<string>();
    const cover = (group: DreamNote[], on: boolean) => {
      for (const n of group) for (const id of [n.id, ...(n.rollupOf ?? [])]) on ? busy.add(id) : busy.delete(id);
    };
    const flying: DreamFlight[] = [];
    // Not read after all: its notes count as unseen and its seed is first in line, behind a seed
    // that waits for its retry.
    const giveBack = (f: DreamFlight, at = lateIds.indexOf(state.retry?.id ?? "") + 1) => {
      this.unpin(`dream:${f.id}`);
      for (const id of f.seen) visited.delete(id);
      if (!lateIds.includes(f.id)) lateIds.splice(at, 0, f.id);
    };
    const open: (DreamFlight & { held: { user: string; refs: PinRef[] } })[] = [];
    let given = 0;
    for (const f of state.flying ?? []) {
      // A neighbourhood that was asked of a dreamer stays as it was asked (see `asked`): a note
      // written since that would now be part of it is read with a later seed. When one of its
      // notes moved, the plan is about text that is gone, and the neighbourhood is asked again.
      const held = this.pinned(`dream:${f.id}`);
      if (held && this.unmoved(held.refs).size === held.refs.length) {
        cover(this.dreamGroup(held.refs.map(([id]) => id)), true);
        open.push({ ...f, held });
      } else giveBack(f, lateIds.indexOf(state.retry?.id ?? "") + 1 + given++);
    }
    delete state.flying;
    const save = () => {
      const left = [...flying, ...open.map(({ id, seen }) => ({ id, seen }))];
      if (left.length) state.flying = left;
      else delete state.flying;
      state.visited = [...visited];
      this.saveDreamState(state);
      this.saveDreamLate(lateIds);
    };
    // Runs the outbox in the middle of the job, for an exchange (see below). False when it could not.
    const embedded = async (): Promise<boolean> => {
      if (!run?.exchange) return false;
      save();
      const ok = (await this.drainOutbox(this.meta("user_id")!)) === "ok";
      // The outbox puts late notes in line, and may start the walk over (addDreamLate).
      const s = this.dreamState();
      state.at = s.at;
      state.id = s.id;
      lateIds.splice(0, lateIds.length, ...this.dreamLateIds());
      return ok;
    };
    let stop = false;
    for (;;) {
      const flight = open.shift();
      let late: string | undefined;
      // A note read before that is due to be read again: the walk itself stays where it is.
      let review = false;
      let was: SqlStorageValue | undefined;
      let seedId: string;
      let scope: string;
      let ids: string[];
      let seen: string[] = [];
      const back = { at: state.at, id: state.id };
      const see = (id: string) => {
        if (visited.has(id)) return;
        visited.add(id);
        seen.push(id);
      };
      // A late note that is not read now stays first in line.
      const putBack = () => {
        if (late !== undefined) lateIds.unshift(late);
      };
      if (flight) {
        seedId = flight.id;
        seen = flight.seen;
        scope = String(this.sql.exec("SELECT scope FROM items WHERE id = ?", seedId).toArray()[0]?.scope ?? "");
        ids = flight.held.refs.map(([id]) => id);
        report.seeds++;
      } else {
        if (stop || calls + flying.length >= cap || report.seeds + flying.length >= DREAM_SEEDS_PER_RUN) break;
        // Enough is out for what was asked. While a neighbourhood waits for its retry, one at a time.
        if (flying.length && (state.retry !== undefined || flying.length >= DREAM_FLYING || !room())) break;
        // Next note in the walk: first the ones it passed before they had an embedding, then on
        // from the cursor. Rollups are not seeds: they come along as neighbours.
        late = lateIds.shift();
        let seed = late !== undefined ? this.dreamSeed(late) : this.sql
          .exec(
            `SELECT i.id, i.scope, i.created_at, i.dreamed_at, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
             WHERE i.kind = 'note' AND i.status = 'active' AND NOT ${FOREIGN}
               AND (i.created_at > ?2 OR (i.created_at = ?2 AND i.rowid > COALESCE((SELECT rowid FROM items WHERE id = ?3), -1)))
               AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up')
             ORDER BY i.created_at, i.rowid LIMIT 1`,
            this.embeddingModel,
            state.at,
            state.id,
          )
          .toArray()[0];
        if (!seed && late !== undefined) {
          if (state.retry?.id === late && state.retry.at !== undefined) delete state.retry;
          continue;
        }
        // Every new note is read: what has not been looked at for longest comes next.
        if (!seed && (seed = this.dreamReviewSeed())) review = true;
        if (!seed) {
          // The pass is done when the walk is at its end, nothing is due again and nothing is out any more.
          if (!flying.length) report.done = true;
          break;
        }
        seedId = String(seed.id);
        was = seed.dreamed_at;
        scope = String(seed.scope);
        // Not yet: its pause after a failed try is not over, or a neighbourhood that is out lists it.
        const pause = state.retry?.id === seedId ? Number(state.retry.at ?? 0) - Date.now() : 0;
        if (pause > 0 || (busy.has(seedId) && !visited.has(seedId))) {
          putBack();
          if (pause > 0) retryIn = pause;
          break;
        }
        report.seeds++;
        let near: { item: { id: string }; similarity: number }[] = [];
        if (!visited.has(seedId)) {
          let pool = pools.get(scope);
          if (!pool) pools.set(scope, (pool = this.dreamPool(scope)));
          // Neighbours may have been seen in an earlier group: an update can sit in two topics.
          near = nearest(decodeVector(seed.vec as ArrayBuffer), pool.filter((c) => c.id !== seedId && !busy.has(c.id)), DREAM_GROUP - 1, DREAM_NEIGHBOUR);
        }
        // Out of budget: the cursor stays before this seed, so the walk goes on from here next time.
        // The budget caps what the instance's own model costs: a dreamer's thinking does not use it.
        if (near.length && (this.dreamDay().paused || (!this.viaDreamer("dream") && !this.takeDreamBudget()))) {
          putBack();
          report.budget = true;
          break;
        }
        if (late === undefined && !review) {
          state.at = Number(seed.created_at);
          state.id = seedId;
        }
        see(seedId);
        this.sql.exec("UPDATE items SET dreamed_at = ? WHERE id = ?", Date.now(), seedId);
        if (review && near.length) report.reviewed = (report.reviewed ?? 0) + 1;
        // A note with nothing close to it has nothing to merge, replace or roll up.
        if (near.length === 0) continue;
        ids = [seedId, ...near.map((n) => n.item.id)];
      }
      let group = this.dreamGroup(ids);
      // What is out already keeps the numbers its answer uses.
      let shown = ROLLUPS_SHOWN;
      if (!flight) group = group.filter((n) => !n.rollupOf || (shown -= n.content.length) >= 0);
      if (!flight && busy.size) {
        // A rollup that lists a note of a neighbourhood that is out stays with that neighbourhood.
        group = group.filter((n) => n.id === seedId || !n.rollupOf?.some((id) => busy.has(id)));
        if (group.length < 2) continue;
      }
      calls++;
      if (!flight) for (const n of group) if (!n.rollupOf) see(n.id);
      const name = `dream:${seedId}`;
      const touched = new Set(run?.touched);
      // Not read: back to where the walk was before this seed (a neighbourhood that was out is given back).
      const unread = () => {
        if (flight) return giveBack({ id: seedId, seen });
        state.at = back.at;
        state.id = back.id;
        for (const id of seen) visited.delete(id);
        putBack();
        this.sql.exec("UPDATE items SET dreamed_at = ? WHERE id = ?", was ?? null, seedId);
        // A note that was due again is asked again as one in line, so its tries are counted.
        if (review && !lateIds.includes(seedId)) lateIds.unshift(seedId);
      };
      let plan: DreamPlan;
      const cost = { ...this.spent };
      try {
        const input = flight ? flight.held.user : dreamInput(group);
        const refs = flight ? flight.held.refs : this.dreamers === "off" ? [] : this.pinRefs(group.map((n) => n.id));
        plan = await this.asked(name, refs, () => this.generateJson(model, DREAM_PROMPT, input, (r) => planDream(r, group), 2000, { reasoning_effort: "none" }));
        this.unpin(name);
      } catch (err) {
        if (err instanceof Waiting) {
          // The answer is not in yet. Nothing failed and no try is counted.
          report.seeds--;
          calls--;
          if (err.thought === null) {
            // The job only has to run again (memory was cut under it, or the instance's own model
            // has to answer): the walk is as it was before this seed, and what is out stays out.
            if (flight) flying.push({ id: seedId, seen });
            else unread();
            waiting = err;
            break;
          }
          // Out with a dreamer: the walk goes on, and the next run of the job reads the answer.
          flying.push({ id: seedId, seen });
          cover(group, true);
          waiting ??= err;
          continue;
        }
        report.failed++;
        console.error("dreaming failed", String(err));
        if (flight) cover(group, false);
        // The answers that could not be used go, so the next try asks again instead of reading them.
        const used = [...(run?.touched ?? [])].filter((id) => !touched.has(id));
        if (used.length) this.sql.exec("DELETE FROM thoughts WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(used));
        this.unpin(name);
        const other = state.retry?.id;
        if (flight && other !== undefined && other !== seedId && (lateIds.includes(other) || flying.some((f) => f.id === other) || open.some((f) => f.id === other))) {
          // Another neighbourhood is in the middle of its tries, and the state counts one at a
          // time: this one is asked again after it, and its try is counted then.
          unread();
          stop = true;
          continue;
        }
        const tries = (state.retry?.id === seedId ? state.retry.n : 0) + 1;
        if (tries >= DREAM_TRIES) {
          // Given up for this pass: the walk must not hang on one neighbourhood. The notes it had not
          // read before stay seen, so they are not sent again now, and the next pass reads them first.
          // Ids only, like the rest of the log.
          delete state.retry;
          state.skipped = [...new Set([...(state.skipped ?? []), ...seen])];
          report.skipped++;
          this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.skipped', ?)", now, SYSTEM_DREAMING, JSON.stringify({ seed: seedId, tries }));
          continue;
        }
        // Not read yet: the cursor goes back before this seed and its notes count as unseen,
        // so the next run asks again, after a pause (a rate limit or an outage passes). Nothing
        // new is started in this run; what is out is still read.
        unread();
        state.retry = { id: seedId, n: tries };
        retryIn = (replay ? DREAM_REPLAY_RETRY_MS : DREAM_RETRY_MS)[tries - 1]!;
        stop = true;
        continue;
      }
      if (flight) cover(group, false);
      if (state.retry?.id === seedId) delete state.retry;
      this.dropUndone(plan, group.map((n) => n.id));
      // A question quotes the notes too: none is asked when one of them left the scope meanwhile (applyDream checks the changes).
      if (this.countIn(scope, group.map((n) => n.id)) < group.length) plan.ask = [];
      report.asked = (report.asked ?? 0) + this.askPerson(plan.ask, scope, this.author(model), now);
      this.sql.exec("UPDATE items SET dreamed_at = ? WHERE id IN (SELECT value FROM json_each(?))", Date.now(), JSON.stringify(group.filter((n) => !n.rollupOf).map((n) => n.id)));
      report.groups++;
      report.rejected += plan.rejected.length;
      // Also when nothing else was proposed: what the guards turn down is how a misbehaving model shows.
      if (plan.rejected.length) {
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.rejected', ?)", now, SYSTEM_DREAMING, JSON.stringify(plan.rejected.slice(0, 20)));
      }
      const done = planSize(plan) === 0 ? { merged: 0, superseded: 0, rewritten: 0, kinds: 0, rollups: 0, again: [] } : this.applyDream(plan, group.map((n) => n.id), scope, this.author(model), now);
      const applied = done.merged + done.superseded + done.rewritten + done.kinds + done.rollups;
      // The day's account, and the two brakes dreaming puts on itself.
      const today = this.dreamDay();
      today.groups++;
      today.changes += applied;
      today.rejected += plan.rejected.length;
      today.in += this.spent.in - cost.in;
      today.out += this.spent.out - cost.out;
      report.tokens_in = (report.tokens_in ?? 0) + this.spent.in - cost.in;
      report.tokens_out = (report.tokens_out ?? 0) + this.spent.out - cost.out;
      // Old notes that need nothing: after DREAM_DRY of them in a row the instance's own model
      // reads no more old notes today. A dreamer's thinking is the person's own and goes on.
      if (review && !this.viaDreamer("dream")) {
        today.dry = applied ? 0 : today.dry + 1;
        if (today.dry >= DREAM_DRY && !today.rest) {
          today.rest = true;
          this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.rest', ?)", now, SYSTEM_DREAMING, JSON.stringify({ groups: today.dry }));
        }
      }
      // A model whose proposals the guards mostly turn down is not one to let work on memory:
      // dreaming stops for the day and says so.
      if (!today.paused && today.rejected >= DREAM_PAUSE_REJECTED && today.rejected > DREAM_PAUSE_RATIO * today.changes) {
        today.paused = true;
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.paused', ?)", now, SYSTEM_DREAMING, JSON.stringify({ rejected: today.rejected, changes: today.changes, model: this.author(model) }));
      }
      this.setMeta("dream_day", JSON.stringify(today));
      if (applied === 0 && !done.again.length) continue;
      report.merged += done.merged;
      report.superseded += done.superseded;
      report.rewritten += done.rewritten;
      report.kinds += done.kinds;
      report.rollups += done.rollups;
      pools.delete(scope);
      // A replaced note takes the lists that name it out of use before the next neighbourhood is put
      // together: a list written from an outdated one would have to keep its outdated entry.
      for (const id of [...done.again, ...this.settleRollups()]) {
        visited.delete(id);
        if (!lateIds.includes(id)) lateIds.push(id);
      }
      // New or reworded notes have no embedding until the outbox runs: nothing new is started
      // before it did, so a fresh rollup is in the neighbourhoods of its remaining notes. With
      // nothing out, the job ends here and the next one starts after the outbox, as it always
      // did. With neighbourhoods out it cannot end, so an exchange runs the outbox here and goes on.
      if (done.rollups + done.rewritten > 0 && (flying.length + open.length === 0 || !(await embedded()))) stop = true;
    }
    if (report.done) {
      // Wall-clock time, compared with created_at to see whether new notes came in since.
      state.doneAt = Date.now();
      state.passes++;
      visited.clear();
    }
    // The job cannot end to wait for a retry while neighbourhoods are out: the pause is kept with the seed.
    if (retryIn !== null && state.retry && flying.length + open.length) state.retry.at = Date.now() + retryIn;
    save();
    // The walk is saved with the neighbourhoods that wait; the job is parked and comes back.
    if (waiting) {
      memo.calls = calls;
      throw waiting;
    }
    if (report.seeds) this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream', ?)", now, SYSTEM_DREAMING, JSON.stringify({ ...report, ...(this.run?.by.size ? { model: this.author("") } : {}), run: this.run?.seq ?? null }));
    // A dreamer's exchange drains the outbox before each job, so its next run need not wait for the alarm.
    if (!report.done && !report.budget) this.enqueue("dream", ref, retryIn ?? (replay || ref === "dreamer" || run?.exchange ? 0 : 1_000));
  }

  /** A note as a seed of the walk, if it is still an active note with an embedding and not a rollup. */
  private dreamSeed(id: string): Record<string, SqlStorageValue> | undefined {
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.created_at, i.dreamed_at, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.id = ? AND i.kind = 'note' AND i.status = 'active' AND NOT ${FOREIGN}
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up')`,
        this.embeddingModel,
        id,
      )
      .toArray()[0];
  }

  /**
   * The note dreaming should read again next, if one is due: an active note it has not read for
   * DREAM_REVIEW_DAYS (default 30), or never. Notes in a dispute come first, then notes that were
   * recalled since they were last read, then the ones not read for longest, the more important first.
   * So memory that is in use is looked after first, and a quiet one is left alone.
   */
  private dreamReviewSeed(): Record<string, SqlStorageValue> | undefined {
    const days = Number(this.env.DREAM_REVIEW_DAYS ?? DREAM_REVIEW_DAYS);
    if (!Number.isFinite(days) || days <= 0 || (this.dreamDay().rest && !this.dreamersTake("dream"))) return undefined;
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.created_at, i.dreamed_at, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?1
         WHERE i.kind = 'note' AND i.status = 'active' AND NOT ${FOREIGN} AND (i.dreamed_at IS NULL OR i.dreamed_at <= ?2)
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up')
         ORDER BY EXISTS (SELECT 1 FROM links c WHERE c.kind = 'contradicts' AND (c.src = i.id OR c.dst = i.id)) DESC,
                  COALESCE(i.last_accessed, 0) > COALESCE(i.dreamed_at, 0) DESC,
                  COALESCE(i.dreamed_at, 0), i.importance DESC, i.rowid
         LIMIT 1`,
        this.embeddingModel,
        Date.now() - days * DAY_MS,
      )
      .toArray()[0];
  }

  /** Active notes of a scope with their embeddings, for neighbourhoods. */
  private dreamPool(scope: string): { id: string; vec: Float32Array }[] {
    return this.sql
      .exec(
        `SELECT i.id, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.kind = 'note' AND i.status = 'active' AND i.scope = ? AND NOT ${FOREIGN} ORDER BY i.importance DESC LIMIT ?`,
        this.embeddingModel,
        scope,
        MAX_CANDIDATES,
      )
      .toArray()
      .map((r) => ({ id: String(r.id), vec: decodeVector(r.vec as ArrayBuffer) }));
  }

  private countIn(scope: string, ids: string[]): number {
    return Number(this.sql.exec("SELECT COUNT(*) AS n FROM items WHERE scope = ? AND id IN (SELECT value FROM json_each(?))", scope, JSON.stringify(ids)).toArray()[0]?.n ?? 0);
  }

  private isActive(id: string): boolean {
    return this.sql.exec("SELECT status FROM items WHERE id = ?", id).toArray()[0]?.status === "active";
  }

  /** Notes of a neighbourhood, as the dreaming model and its guards see them. */
  private dreamGroup(ids: string[]): DreamNote[] {
    const rows = this.sql
      .exec(
        `SELECT i.id, i.content, i.note_kind, i.trust, i.t_event, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id
         WHERE i.id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(ids),
      )
      .toArray();
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    return ids.flatMap((id) => {
      const r = byId.get(id);
      if (!r) return [];
      const of = this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'rolls_up'", id).toArray().map((l) => String(l.dst));
      const from = this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from'", id).toArray().map((l) => String(l.dst));
      return [{
        id, content: String(r.content), kind: String(r.note_kind ?? "note"), trust: String(r.trust), t: Number(r.t_event),
        vec: decodeVector(r.vec as ArrayBuffer), ...(of.length ? { rollupOf: of } : {}), ...(from.length ? { from } : {}),
      }];
    });
  }

  /** Applies a checked dreaming plan in one transaction, with an audit row per change (what it was before). */
  private applyDream(plan: DreamPlan, group: string[], scope: string, model: string, now: number) {
    const done = { merged: 0, superseded: 0, rewritten: 0, kinds: 0, rollups: 0, again: [] as string[] };
    const log = (action: string, detail: unknown) =>
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, ?, ?)", now, SYSTEM_DREAMING, action, JSON.stringify(detail));
    // The dream journal (dream_changes): the reason and what undo puts back. Returns the row's
    // number, which the audit row carries as `change`.
    const journal = (action: DreamAction, note: string, other: string | null, why: string | undefined, detail: Record<string, unknown>, refs: string[]): number =>
      Number(
        this.sql
          .exec(
            "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
            now, this.run?.seq ?? null, action, note, other, scope, why ?? null, model, JSON.stringify(detail), JSON.stringify([...new Set([note, ...(other ? [other] : []), ...refs])]),
          )
          .toArray()[0]!.seq,
      );
    this.ctx.storage.transactionSync(() => {
      // A note forgotten or moved to another scope while the model was thinking: its text may be in the proposals, so none of them apply.
      const ids = new Set([...group, ...plan.rollups.flatMap((u) => [...u.members, ...u.replaces])]);
      const present = this.countIn(scope, [...ids]);
      if (present < ids.size) {
        log("dream.discarded", { missing: ids.size - present });
        return;
      }
      for (const m of plan.merge) {
        for (const loser of m.drop) {
          if (!this.isActive(m.keep) || !this.isActive(loser)) continue;
          // What the merge moves to the kept note, so undo can move exactly that back.
          const kept = this.sql.exec("SELECT trust, confirmations FROM items WHERE id = ?", m.keep).toArray()[0]!;
          const mentions = this.sql
            .exec("SELECT entity_id FROM mentions WHERE ref = ?1 AND entity_id NOT IN (SELECT entity_id FROM mentions WHERE ref = ?2)", loser, m.keep)
            .toArray()
            .map((r) => String(r.entity_id));
          const links = this.sql
            .exec(
              `SELECT dst, kind FROM links l WHERE src = ?1 AND kind IN ('derived_from', 'similar', 'supports') AND NOT (kind = 'supports' AND dst = ?2)
                 AND NOT EXISTS (SELECT 1 FROM links k WHERE k.src = ?2 AND k.dst = l.dst AND k.kind = l.kind)`,
              loser, m.keep,
            )
            .toArray()
            .map((r) => [String(r.dst), String(r.kind)]);
          const reasons = this.sql
            .exec(
              `SELECT src FROM links l WHERE dst = ?1 AND kind = 'supports' AND src != ?2
                 AND NOT EXISTS (SELECT 1 FROM links k WHERE k.dst = ?2 AND k.src = l.src AND k.kind = l.kind)`,
              loser, m.keep,
            )
            .toArray()
            .map((r) => String(r.src));
          this.merge(m.keep, loser, now);
          const after = this.sql.exec("SELECT trust FROM items WHERE id = ?", m.keep).toArray()[0]!;
          const change = journal("merge", loser, m.keep, m.why, { trust: [kept.trust, after.trust], mentions, links, ...(reasons.length ? { reasons } : {}) }, []);
          log("dream.merge", { keep: m.keep, drop: loser, change });
          done.merged++;
        }
      }
      for (const s of plan.supersede) {
        if (!this.isActive(s.old) || !this.isActive(s.new)) continue;
        const was = this.sql.exec("SELECT valid_to, expired_at FROM items WHERE id = ?", s.old).toArray()[0]!;
        this.supersede(s.old, s.new, now);
        const change = journal("supersede", s.old, s.new, s.why, { valid_to: was.valid_to ?? null, expired_at: was.expired_at ?? null }, []);
        log("dream.supersede", { old: s.old, new: s.new, change });
        done.superseded++;
      }
      for (const w of plan.rewrite) {
        if (!this.isActive(w.id)) continue;
        // The note keeps its id, so what agents and links hold stays valid. Its earlier wording
        // stays as a row of its own, like a merged duplicate: replaced by the note, no end of
        // validity, never recalled, and reachable from the note over a reworded_from edge.
        const before = newId();
        const said = wordedFrom(this.sql, w.id);
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                              origin, importance, confirmations, updated_at, status, superseded_by, valid_from, expired_at, known_from, topic, author)
           SELECT ?, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                  origin, importance, confirmations, ?, 'superseded', id, valid_from, ?, known_from, topic, author FROM items WHERE id = ?`,
          before, now, now, w.id,
        );
        this.link(w.id, before, "reworded_from", 1, now);
        this.sql.exec("UPDATE items SET content = ?, updated_at = ?, known_from = ? WHERE id = ?", w.content, now, now, w.id);
        // New wording, new embedding: the outbox embeds it again and updates the index.
        this.sql.exec("DELETE FROM embeddings WHERE item_id = ?", w.id);
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", w.id, now);
        this.refreshFactKeys(w.id);
        // Ids only: the log outlives forget, so it never holds memory text.
        const change = journal("rewrite", w.id, before, w.why, { ...said }, []);
        log("dream.rewrite", { id: w.id, before, change });
        done.rewritten++;
      }
      for (const k of plan.kind) {
        const before = this.sql.exec("SELECT note_kind FROM items WHERE id = ? AND status = 'active'", k.id).toArray()[0];
        if (!before) continue;
        this.sql.exec("UPDATE items SET note_kind = ?, updated_at = ? WHERE id = ?", k.kind, now, k.id);
        const change = journal("kind", k.id, null, k.why, { before: before.note_kind, after: k.kind }, []);
        log("dream.kind", { id: k.id, before: before.note_kind, after: k.kind, change });
        done.kinds++;
      }
      for (const u of plan.rollups) {
        // The text still lists a note that was replaced, in this plan or while the model was thinking: its notes are read again without that one.
        if (replacedNotes(this.sql, u.members, u.replaces).length) {
          done.again.push(...u.members.map((id) => this.currentVersion(id)).filter((id) => this.isActive(id)));
          log("dream.rejected", ["rollup: lists a note that was just replaced"]);
          continue;
        }
        // Written from a list that was taken out of use while the model was thinking (settleRollups).
        if (u.replaces.some((id) => !this.isActive(id))) {
          log("dream.rejected", ["rollup: written from one that is no longer in use"]);
          continue;
        }
        // Members merged a moment ago are listed by the note they were merged into.
        const members = [...new Set(u.members.map((id) => this.currentVersion(id)))].filter((id) => this.isActive(id));
        if (members.length < (u.page ? 1 : ROLLUP_MIN)) continue;
        // An earlier rollup outside the group is replaced only when the new one lists all of its
        // notes and keeps all of its entries; sharing a note or two is not the same category.
        const replaces = new Set(u.replaces);
        for (const r of this.sql
          .exec(
            `SELECT l.src AS id, i.content, COUNT(*) AS shared FROM links l JOIN items i ON i.id = l.src AND i.status = 'active'
             WHERE l.kind = 'rolls_up' AND l.dst IN (SELECT value FROM json_each(?)) GROUP BY l.src`,
            JSON.stringify(members),
          )
          .toArray()) {
          const size = Number(this.sql.exec("SELECT COUNT(*) AS n FROM links WHERE src = ? AND kind = 'rolls_up'", r.id).toArray()[0]?.n ?? 0);
          if (Number(r.shared) === size && keepsEntries(String(r.content), u.content)) replaces.add(String(r.id));
        }
        // The model read the whole neighbourhood, so foreign text in any of it can be in the rollup.
        const foreign = this.sql
          .exec("SELECT 1 FROM items WHERE trust = 'tool' AND id IN (SELECT value FROM json_each(?)) LIMIT 1", JSON.stringify([...group, ...u.members, ...members, ...replaces]))
          .toArray().length;
        const trust: Trust = foreign ? "tool" : "agent_inference";
        const id = newId();
        this.sql.exec(
          `INSERT INTO items (id, kind, episode_id, scope, content, note_kind, trust, client_id, agent, provider, model, t_event, created_at,
                              origin, importance, updated_at)
           VALUES (?, 'note', NULL, ?, ?, 'fact', ?, ?, 'rhizome', 'dreaming', ?, ?, ?, 'reflection', ?, ?)`,
          id, scope, u.content, trust, SYSTEM_DREAMING, model, u.t, Date.now(),
          importance({ trust, kind: "note", confirmations: members.length, accessCount: 0, lastTouched: u.t }, now),
          now,
        );
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
        for (const m of members) this.link(id, m, "rolls_up", 1, now);
        placeSummaries(this.sql, id);
        for (const old of replaces) this.supersede(old, id, now, false);
        const change = journal("rollup", id, null, u.why, { members, replaces: [...replaces] }, [...members, ...replaces]);
        log("dream.rollup", { id, members, replaces: [...replaces], change });
        done.rollups++;
      }
    });
    return done;
  }

  /**
   * Deletes the blocks reflection wrote in these scopes and their earlier values: a digest quotes
   * the notes it was written from. Blocks a person or an agent wrote stay. The next reflection
   * writes the digest again from the notes that are left.
   * Every reflection block in the scope goes, also digests the forgotten note was not part of:
   * that is fine, since the next reflection rebuilds them.
   */
  private dropDigestsIn(scopes: string[]): void {
    for (const scope of scopes) {
      this.sql.exec("DELETE FROM block_versions WHERE scope = ? AND updated_by = ?", scope, SYSTEM_REFLECTION);
      this.sql.exec("DELETE FROM blocks WHERE scope = ? AND updated_by = ?", scope, SYSTEM_REFLECTION);
      const prefix = `digest:${scope}:`;
      this.sql.exec("DELETE FROM meta WHERE substr(key, 1, ?) = ?", prefix.length, prefix);
    }
  }

  /**
   * Takes rollups out of use that list a note which was replaced since, and brings back the ones that
   * are right again (src/rollups.ts). No model is asked. Runs when something was replaced or brought
   * back, and once after the upgrade. Returns the notes dreaming should read again.
   */
  private settleRollups(): string[] {
    if (this.meta("rollups_due") === "0") return [];
    const now = Date.now();
    const again = new Set<string>();
    this.ctx.storage.transactionSync(() => {
      const { retire, restore } = rollupChanges(this.sql);
      const log = (action: string, detail: unknown) =>
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, ?, ?)", now, SYSTEM_DREAMING, action, JSON.stringify(detail));
      for (const r of retire) {
        this.sql.exec("UPDATE items SET status = 'superseded', superseded_by = NULL, valid_to = ?, expired_at = ?, updated_at = ? WHERE id = ?", r.ended, now, now, r.id);
        for (const id of r.again) again.add(id);
        log("dream.retire", { id: r.id, replaced: r.replaced });
      }
      for (const { id, instead, again: beside } of restore) {
        for (const note of beside) again.add(note);
        this.sql.exec("UPDATE items SET status = 'active', valid_to = NULL, expired_at = NULL, updated_at = ? WHERE id = ?", now, id);
        for (const other of instead) this.supersede(other, id, now, false);
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
        log("dream.restore", { id, instead });
      }
      this.setMeta("rollups_due", "0");
    });
    return [...again];
  }

  /** Has the walk read these notes next, also when it read them in this pass already. */
  private readAgain(ids: string[]): void {
    if (!ids.length) return;
    const s = this.dreamState();
    const again = new Set(ids);
    this.saveDreamState({ ...s, visited: s.visited.filter((id) => !again.has(id)) });
    this.addDreamLate(ids);
  }

  /** The rollups that quote a note, as far as they were written up to `until`: the ones that list it, and later ones that took their place and kept their entries. */
  private rollupsOf(noteId: string, until = Number.MAX_SAFE_INTEGER): string[] {
    return this.sql
      .exec(
        `WITH RECURSIVE quoting (id) AS (
           SELECT l.src FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND l.kind = 'rolls_up' AND i.created_at <= ?
           UNION SELECT n.id FROM quoting q JOIN items i ON i.id = q.id JOIN items n ON n.id = i.superseded_by
             WHERE EXISTS (SELECT 1 FROM links l WHERE l.src = n.id AND l.kind = 'rolls_up')
         ) SELECT id FROM quoting`,
        noteId, until,
      )
      .toArray()
      .map((r) => String(r.id));
  }

  /** Notes where these notes and the rollups that quote them stand on the map, before they go. */
  private markPlaces(ids: string[], out: Dropped): void {
    const all = JSON.stringify([...ids, ...ids.flatMap((id) => this.rollupsOf(id))]);
    for (const r of this.sql.exec("SELECT DISTINCT scope, topic FROM items WHERE +kind = 'note' AND id IN (SELECT value FROM json_each(?))", all).toArray()) out.places.add(JSON.stringify([r.scope, r.topic]));
  }

  /**
   * An earlier wording goes while its note stays. What was written from it up to then goes too: rollups,
   * reasons and proposals in the journal, and names that nothing else has. The journal rows themselves
   * stay, because they tell where wordings came from.
   */
  private dropQuotesOf(w: Wording, now: number, out: Dropped): void {
    this.markPlaces([w.note], out);
    const reasons: ReasonEffects = { lost: new Map(), changed: new Set() };
    for (const r of this.rollupsOf(w.note, w.until)) {
      this.dropRollup(r, now, reasons);
      this.dropJournalOf(r);
    }
    this.settleReasons(reasons, now);
    // A question about the reasons of a decision and a finding the person set aside are about the note, not its wording.
    const names = "action NOT IN ('reason', 'missing') AND at <= ? AND EXISTS (SELECT 1 FROM json_each(dream_changes.refs) WHERE value = ?)";
    this.sql.exec(`DELETE FROM dream_changes WHERE state != 'done' AND ${names}`, w.until, w.note);
    this.sql.exec(`UPDATE dream_changes SET reason = NULL, detail = json_remove(detail, '$.reworded') WHERE ${names}`, w.until, w.note);
    const texts = this.sql
      .exec("SELECT content FROM items WHERE id = ?1 OR id IN (SELECT src FROM links WHERE dst = ?1 AND kind = 'merged_into')", w.note)
      .toArray()
      .map((r) => String(r.content).toLowerCase());
    for (const e of this.sql
      .exec("SELECT e.id, e.name FROM mentions m JOIN entities e ON e.id = m.entity_id WHERE m.ref = ?1 AND NOT EXISTS (SELECT 1 FROM mentions o WHERE o.entity_id = e.id AND o.ref != ?1)", w.note)
      .toArray()) {
      if (!texts.some((t) => t.includes(String(e.name).toLowerCase()))) this.sql.exec("DELETE FROM mentions WHERE ref = ? AND entity_id = ?", w.note, e.id!);
    }
  }

  /** Deletes the rollups that quote a note; older rollups they replaced become current again. */
  private dropRollupsOf(noteId: string, now: number, reasons: ReasonEffects): void {
    for (const r of this.rollupsOf(noteId)) {
      this.dropRollup(r, now, reasons);
      this.dropJournalOf(r);
    }
  }

  /** Deletes one rollup; the older rollups it replaced become current again. */
  private dropRollup(r: string, now: number, reasons: ReasonEffects): void {
    for (const [d, scopes] of this.decisionsLosing([r])) reasons.lost.set(d, new Set([...(reasons.lost.get(d) ?? []), ...scopes]));
    for (const p of this.sql.exec("SELECT id FROM items WHERE superseded_by = ?", r).toArray()) reasons.changed.add(String(p.id));
    this.sql.exec("UPDATE items SET status = 'active', superseded_by = NULL, valid_to = own_end, own_end = NULL, expired_at = NULL WHERE superseded_by = ?", r);
    this.setMeta("rollups_due", "1");
    this.dropDerived(r);
    this.sql.exec("DELETE FROM items WHERE id = ?", r);
    this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('delete', ?, ?)", r, now);
  }

  // -------------------------------------------------------- dream journal

  /** Journal rows that name a forgotten item go with it: a reason may quote the note. */
  private dropJournalOf(id: string): void {
    this.sql.exec("DELETE FROM dream_changes WHERE EXISTS (SELECT 1 FROM json_each(dream_changes.refs) WHERE value = ?)", id);
  }

  /**
   * Takes out of a plan what the person undid before: an undone change is their answer, and
   * dreaming does not propose it again. Listed with what the guards turned down.
   */
  private dropUndone(plan: DreamPlan, group: string[]): void {
    const undone = this.sql
      .exec(
        `SELECT action, note, other, detail FROM dream_changes c WHERE undone_at IS NOT NULL
           AND EXISTS (SELECT 1 FROM json_each(c.refs) WHERE value IN (SELECT value FROM json_each(?)))`,
        JSON.stringify([...group, ...plan.rollups.flatMap((u) => u.members)]),
      )
      .toArray();
    if (!undone.length) return;
    const pairs = (action: string) => new Set(undone.filter((r) => r.action === action).flatMap((r) => [`${r.note}|${r.other}`, `${r.other}|${r.note}`]));
    const single = (action: string) => new Set(undone.filter((r) => r.action === action).map((r) => String(r.note)));
    const said = (what: string) => plan.rejected.push(`${what}: undone by the person`);
    const merged = pairs("merge");
    for (const m of plan.merge) {
      m.drop = m.drop.filter((d) => {
        if (!merged.has(`${m.keep}|${d}`)) return true;
        said(`merge ${d} into ${m.keep}`);
        return false;
      });
    }
    plan.merge = plan.merge.filter((m) => m.drop.length);
    const replaced = pairs("supersede");
    plan.supersede = plan.supersede.filter((s) => !replaced.has(`${s.old}|${s.new}`) || (said(`supersede ${s.old} by ${s.new}`), false));
    const reworded = single("rewrite");
    plan.rewrite = plan.rewrite.filter((w) => !reworded.has(w.id) || (said(`rewrite ${w.id}`), false));
    const kinds = single("kind");
    plan.kind = plan.kind.filter((k) => !kinds.has(k.id) || (said(`kind ${k.id}`), false));
    // A rollup is the same one again when it shares two notes with one the person removed.
    const lists = undone.filter((r) => r.action === "rollup").map((r) => new Set(((JSON.parse(String(r.detail)) as { members?: string[] }).members ?? []).map(String)));
    plan.rollups = plan.rollups.filter((u) => !lists.some((l) => u.members.filter((id) => l.has(id)).length >= Math.min(2, u.members.length)) || (said("rollup"), false));
  }

  // ------------------------------------------------------- relations of atoms

  private get relating(): boolean {
    return this.dreamingOn && this.atomsOn;
  }

  /** Where the walks over atoms are: `seq` without a model, `asked` and `seen` for dreamers, `since` when the walk last looked back, `again` the groups that got no answer. */
  private relateState(): RelateState {
    try {
      const s = JSON.parse(this.meta("relate_state") ?? "null") as RelateState | null;
      if (s && typeof s.seq === "number" && typeof s.asked === "number" && Array.isArray(s.seen)) return s;
    } catch {
      // a broken state starts over: what is linked already is not proposed again
    }
    return { seq: 0, since: Date.now(), asked: 0, seen: [] };
  }

  /** An atom that cannot be related must not keep the alarm from being set: saving and search wait for it. */
  private relateSafely(): number | null {
    try {
      return this.relateAtoms();
    } catch (err) {
      console.error("relating atoms failed", String(err));
      return null;
    }
  }

  /**
   * Relates the atoms written since the last run (src/atom-relations.ts). No model is asked, so it
   * takes nothing from the day's volume. Waits until nothing was written or recalled for DREAM_IDLE_MS. Returns when the alarm should look again, null when nothing is left.
   */
  private relateAtoms(): number | null {
    if (!this.relating) return null;
    const state = this.relateState();
    const last = Number(this.sql.exec("SELECT MAX(seq) AS n FROM atoms").toArray()[0]?.n ?? 0);
    if (last <= state.seq) return null;
    const now = Date.now();
    const used = this.sql.exec("SELECT MAX(recorded_at) AS w, MAX(last_accessed) AS r FROM atoms").toArray()[0];
    const idle = Math.max(this.lastActivity(), Number(used?.w ?? 0), Number(used?.r ?? 0)) + DREAM_IDLE_MS;
    if (idle > now) return idle;
    // Fields and reasons can reach an atom after it was read. With new work at hand the walk looks back once a week.
    if (now - state.since > RELATE_LOOK_BACK_MS) {
      state.seq = Math.max(0, state.seq - RELATE_LOOK_BACK);
      state.since = now;
    }
    const relations = new AtomRelations(this.sql);
    const step = last > RELATE_LARGE ? RELATE_BATCH_LARGE : RELATE_BATCH;
    const batch = relations.after(state.seq, step);
    this.ctx.storage.transactionSync(() => {
      // One after the other, so each sees the links made before it.
      for (const claim of batch) this.applyRelations(relations.find(claim), claim.scope, null, now);
      state.seq = batch.length < step ? last : batch[batch.length - 1]!.seq;
      this.setMeta("relate_state", JSON.stringify(state));
    });
    return state.seq < last ? now + 1_000 : null;
  }

  /**
   * Links atoms, with a journal row each that can be undone. What would overrule the person becomes a
   * question. Only the link is written: no atom, no confirmation and no core changes.
   */
  private applyRelations(found: RelationProposal[], scope: string, model: string | null, now: number): { made: number; asked: number } {
    const relations = new AtomRelations(this.sql);
    let made = 0;
    let asked = 0;
    for (const p of found) {
      // Forgotten, moved, replaced or linked since it was proposed.
      if (relations.current([p.from, p.to], scope).length < 2 || !relations.open(p)) continue;
      if (p.ask) asked += this.askPerson([{ action: "relate", from: p.from, to: p.to, rel: p.rel, why: p.why, blocked: p.ask }], scope, model, now);
      else {
        this.relate(p, scope, model, now);
        made++;
      }
    }
    return { made, asked };
  }

  private relate(p: { from: string; to: string; rel: string; why: string | null }, scope: string, model: string | null, now: number): number {
    this.sql.exec("INSERT OR IGNORE INTO atom_links (src, dst, rel, set_by, created_at) VALUES (?, ?, ?, 'dreaming', ?)", p.from, p.to, p.rel, now);
    const change = Number(
      this.sql
        .exec(
          "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs) VALUES (?, ?, 'relate', ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
          now, this.run?.seq ?? null, p.from, p.to, scope, p.why, model, JSON.stringify({ rel: p.rel }), JSON.stringify([p.from, p.to]),
        )
        .toArray()[0]!.seq,
    );
    this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.relate', ?)", now, SYSTEM_DREAMING, JSON.stringify({ from: p.from, to: p.to, rel: p.rel, change }));
    return change;
  }

  /**
   * Starts a job that asks a dreamer how a group of close claims relate, when it has nothing else to do.
   * Only a dreamer is ever asked: the instance's own model volume is for saving and search.
   */
  private startRelate(exam: ExamResult): boolean {
    if (!exam.classes.dream || !this.relating || this.dreamDay().paused) return false;
    if (this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'relate' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray().length) return false;
    const relations = new AtomRelations(this.sql);
    const state = this.relateState();
    const from = state.asked;
    for (let i = 0; i < RELATE_SEEDS; i++) {
      const seed = relations.seed(state.asked, this.embeddingModel, state.seen);
      if (!seed) break;
      state.asked = seed.seq;
      const ids = relations.group(seed, this.embeddingModel);
      if (ids.length < 2) continue;
      state.seen = [...state.seen, ...ids].slice(-RELATE_SEEN);
      this.setMeta("relate_state", JSON.stringify(state));
      this.enqueue("relate", seed.scope, 0, { ids, tries: 0 });
      return true;
    }
    // Through, for now: the groups that got no answer have their turn.
    const due = state.asked === from ? state.again?.find((g) => g.at <= Date.now()) : undefined;
    if (due) {
      this.setMeta("relate_state", JSON.stringify({ ...state, again: state.again!.filter((g) => g !== due) }));
      this.enqueue("relate", due.scope, 0, { ids: due.ids, tries: due.tries });
      return true;
    }
    if (state.asked > from) this.setMeta("relate_state", JSON.stringify(state));
    // Alone so far. The next exchange looks on: comparing vectors is all CPU, and the clock that ends an exchange stands still meanwhile.
    return false;
  }

  /** One group of claims, answered by a dreamer. Without an answer the group is asked about again another day, after the others. */
  private async relateByDreamer(scope: string): Promise<void> {
    const run = this.run!;
    const { ids, tries } = run.memo as { ids: string[]; tries: number };
    let answer: string | null = null;
    let claims: Claim[] = [];
    if (this.relating && !run.own) {
      claims = new AtomRelations(this.sql).current(ids, scope);
      if (claims.length < 2) return;
      try {
        answer = await this.think(RELATE_PROMPT, relateInput(claims), RELATE_TOKENS, { json: true, thinking: false, temperature: 0 });
      } catch (err) {
        if (err instanceof Waiting) throw err;
        console.error("a dreamer could not relate atoms", String(err));
        return;
      }
    }
    if (answer === null) {
      const state = this.relateState();
      if (tries + 1 < RELATE_TRIES) {
        const again = [...(state.again ?? []), { ids, scope, tries: tries + 1, at: Date.now() + RELATE_AGAIN_MS }].slice(-RELATE_AGAIN);
        this.setMeta("relate_state", JSON.stringify({ ...state, again }));
      }
      return;
    }
    let raw: unknown = null;
    try {
      raw = parseJsonObject(answer);
    } catch {
      // Nothing to use in it. The next group is asked about instead of the same one again.
    }
    const plan = planRelations(raw, claims);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const model = this.author("");
      const done = this.applyRelations(plan.links, scope, model, now);
      this.sql.exec(
        "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.relations', ?)",
        now, SYSTEM_DREAMING, JSON.stringify({ claims: claims.length, ...done, rejected: plan.rejected, ...(raw === null ? { unusable: true } : {}), model, run: run.seq }),
      );
    });
  }

  /** Why a question cannot be answered with yes any more, or null when it can. */
  private askBlocked(c: Record<string, SqlStorageValue>): string | null {
    if (c.action === "reason") return this.reasonOpen(c) ? null : "the notes have changed since the question was asked";
    // The guards judged the notes as they were when the question was asked: wording, trust and scope.
    const seen = (JSON.parse(String(c.detail)) as { seen?: Record<string, string> }).seen ?? {};
    for (const id of [c.note, c.other]) {
      if (id == null) continue;
      if (this.noteFace(String(id)) !== seen[String(id)]) return "the notes have changed since the question was asked";
    }
    return null;
  }

  /** What a question depends on in a note: null unless active, else its wording, trust and scope. */
  private noteFace(id: string): string | null {
    if (isAtomId(id)) {
      const scope = this.atoms.scopeOf(id);
      const a = scope === null ? undefined : new AtomRelations(this.sql).current([id], scope)[0];
      return a ? JSON.stringify([a.claim, a.trust, a.scope]) : null;
    }
    const r = this.sql.exec("SELECT status, content, trust, scope FROM items WHERE id = ?", id).toArray()[0];
    return r?.status === "active" ? JSON.stringify([r.content, r.trust, r.scope]) : null;
  }

  /**
   * Keeps what dreaming may not decide by itself as questions to the person (journal rows in
   * state "asked"). Nothing is asked twice, whatever the answer was, nor what the person undid;
   * at most DREAM_ASK_OPEN questions are open at a time. Returns how many were added.
   */
  private askPerson(asks: DreamAsk[], scope: string, model: string | null, now: number): number {
    if (!asks.length) return 0;
    // Questions whose notes moved on are no longer questions.
    for (const c of this.sql.exec("SELECT * FROM dream_changes WHERE state = 'asked'").toArray()) {
      if (this.askBlocked(c)) this.sql.exec("UPDATE dream_changes SET state = 'expired' WHERE seq = ?", c.seq);
    }
    let open = Number(this.sql.exec("SELECT COUNT(*) AS n FROM dream_changes WHERE state = 'asked' AND action != 'reason'").toArray()[0]?.n ?? 0);
    let added = 0;
    for (const a of asks) {
      if (open >= DREAM_ASK_OPEN) break;
      const note = a.action === "merge" ? a.drop : a.action === "supersede" ? a.old : a.action === "relate" ? a.from : a.id;
      const other = a.action === "merge" ? a.keep : a.action === "supersede" ? a.new : a.action === "relate" ? a.to : null;
      const before = this.sql
        .exec(
          `SELECT 1 FROM dream_changes WHERE action = ?1 AND (state != 'done' OR undone_at IS NOT NULL) AND state != 'expired'
             AND ((note = ?2 AND other IS ?3) OR (note = ?3 AND other = ?2)) LIMIT 1`,
          a.action, note, other,
        )
        .toArray().length;
      if (before) continue;
      const seen = Object.fromEntries([note, ...(other ? [other] : [])].map((id) => [id, this.noteFace(id)]));
      if (Object.values(seen).some((v) => v === null)) continue;
      const seq = Number(
        this.sql
          .exec(
            "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'asked') RETURNING seq",
            now, this.run?.seq ?? null, a.action, note, other, scope, a.why ?? null, model,
            JSON.stringify({ blocked: a.blocked, seen, ...(a.action === "rewrite" ? { content: a.content } : {}), ...(a.action === "relate" ? { rel: a.rel } : {}) }),
            JSON.stringify(other ? [note, other] : [note]),
          )
          .toArray()[0]!.seq,
      );
      // Ids only, like the rest of the log.
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.ask', ?)", now, SYSTEM_DREAMING, JSON.stringify({ change: seq, action: a.action, note, ...(other ? { other } : {}) }));
      open++;
      added++;
    }
    return added;
  }

  /**
   * The person's answer to a question of dreaming. Yes makes the change, with a journal row of
   * its own that can be undone like any other; no closes the question. Either way it is not asked again.
   */
  async answerDream(client: Client, seq: number, apply: boolean): Promise<{ answered: true; change?: number } | { answered: false; why: string } | null> {
    this.userId(client);
    const c = this.sql.exec("SELECT * FROM dream_changes WHERE seq = ?", seq).toArray()[0];
    if (!c || !can(client, "read", String(c.scope))) return null;
    if (!can(client, "write", String(c.scope))) throw new ForbiddenError(String(c.scope));
    if (c.state !== "asked") return { answered: false, why: c.state === "done" ? "not a question" : "already answered" };
    if (c.action === "reason") return { answered: false, why: "a changed reason is answered with keep or revise" };
    const why = apply ? this.askBlocked(c) : null;
    if (why) {
      this.sql.exec("UPDATE dream_changes SET state = 'expired' WHERE seq = ?", seq);
      return { answered: false, why };
    }
    const now = Date.now();
    const note = String(c.note);
    const other = c.other == null ? "" : String(c.other);
    let change: number | undefined;
    if (apply && c.action === "relate") {
      const { rel } = JSON.parse(String(c.detail)) as { rel: FoundRelation };
      change = this.ctx.storage.transactionSync(() => this.relate({ from: note, to: other, rel, why: c.reason == null ? null : String(c.reason) }, String(c.scope), c.model == null ? null : String(c.model), now));
    } else if (apply) {
      const d = JSON.parse(String(c.detail)) as { content?: string };
      const reason = c.reason == null ? {} : { why: String(c.reason) };
      const plan: DreamPlan = { merge: [], supersede: [], rewrite: [], kind: [], rollups: [], rejected: [], ask: [] };
      if (c.action === "merge") plan.merge.push({ keep: other, drop: [note], ...reason });
      else if (c.action === "supersede") plan.supersede.push({ old: note, new: other, ...reason });
      else plan.rewrite.push({ id: note, content: String(d.content ?? ""), ...reason });
      const made = this.applyDream(plan, other ? [note, other] : [note], String(c.scope), String(c.model ?? ""), now);
      if (made.merged + made.superseded + made.rewritten === 0) {
        this.sql.exec("UPDATE dream_changes SET state = 'expired' WHERE seq = ?", seq);
        return { answered: false, why: "the notes have changed since the question was asked" };
      }
      change = Number(this.sql.exec("SELECT MAX(seq) AS seq FROM dream_changes WHERE state = 'done' AND note = ? AND action = ?", note, c.action).toArray()[0]?.seq);
    }
    this.sql.exec("UPDATE dream_changes SET state = ?, detail = json_set(detail, '$.answered', ?) WHERE seq = ?", apply ? "accepted" : "declined", now, seq);
    this.audit(client, "dream.answer", { change: seq, action: c.action, apply, ...(change ? { made: change } : {}) });
    if (apply) {
      this.queueRecords();
      await this.kick();
    }
    return { answered: true, ...(change ? { change } : {}) };
  }

  // --------------------------------------------------- reasons of decisions
  //
  // A decision keeps what it rests on as links of kind `supports`, from the reason to the decision.
  // When a reason is replaced or forgotten, the write that does it also puts one question in the
  // journal. No model is involved. Whether a replaced reason needs an answer is read from the links:
  // it does until its current version supports the decision too, which is what Keep records.

  /** The notes named as reasons, each as the note it lives on in when it was merged. Throws for one the client cannot read. */
  private reasonIds(client: Client, ids: string[], decision?: string): string[] {
    if (ids.length > MAX_REASONS) throw new Error(`reasons must be at most ${MAX_REASONS} notes`);
    const out = new Set<string>();
    for (const given of ids) {
      // Recall hands out the atom in place of the note it speaks for: the reason is that note.
      const id = this.mergedInto(isAtomId(given) ? (this.atoms.noteOf(given) ?? given) : given);
      const scope = this.sql.exec("SELECT scope FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0]?.scope;
      if (scope == null || !can(client, "read", String(scope))) throw new Error(`reasons must be ids of notes in this memory: ${given.slice(0, 64)}`);
      if (id === decision) throw new Error("reasons must be other notes than the decision itself");
      out.add(id);
    }
    return [...out];
  }

  /**
   * The notes this conversation was given lately that share most words with a decision, as
   * proposals for its reasons. With a conversation handle only that conversation's reads count:
   * others of the same connector stay out. Without one, what the connector was given within
   * WINDOW_MS counts, and no note from behind another wall than the decision's. Read from the
   * touch log, no model involved.
   */
  private givenNotes(client: Client, track: Tracked, scope: string, decision: string, now: number): { id: string; content: string }[] {
    const terms = keywordTerms(decision);
    const walls = this.walls();
    const wall = wallOf(scope, walls);
    const [session, since] = track.conversation ? [track.conversation, now - HANDLE_TTL_MS] : [null, now - WINDOW_MS];
    return this.sql
      .exec(
        `SELECT i.id, i.content, i.scope, MAX(t.seq) AS last FROM (SELECT * FROM touches ORDER BY seq DESC LIMIT ?1) t
         JOIN items i ON i.id = COALESCE((SELECT n.id FROM atom_links l JOIN items n ON n.id = l.dst AND n.status IN ('active', 'disputed')
           WHERE l.src = t.item_id AND l.rel = 'source' AND l.set_by = 'server' LIMIT 1), t.item_id) AND i.kind = 'note' AND i.status IN ('active', 'disputed')
         WHERE t.kind = 'read' AND t.client_id = ?2 AND t.at > ?3 AND (?4 IS NULL OR t.session = ?4)
         GROUP BY i.id ORDER BY last DESC`,
        PROPOSE_TOUCHES, client.id, since, session,
      )
      .toArray()
      .filter((r) => can(client, "read", String(r.scope)) && [null, wall].includes(wallOf(String(r.scope), walls)))
      .filter((r) => !sameText(r.content, decision))
      .map((r) => ({ id: String(r.id), content: String(r.content), shared: keywordCoverage(terms, String(r.content)) }))
      .filter((r) => r.shared > 0)
      .sort((a, b) => b.shared - a.shared)
      .slice(0, PROPOSED_REASONS)
      .map(({ id, content }) => ({ id, content }));
  }

  /** Sets what a decision rests on. Reasons the client cannot read stay as they are. Null when there is no such note. */
  setReasons(client: Client, id: string, reasons: string[]): { id: string; reasons: string[] } | null {
    this.userId(client);
    const row = this.sql.exec("SELECT scope, note_kind, status FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
    if (!row || !can(client, "read", String(row.scope))) return null;
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    if (row.note_kind !== "decision") throw new Error("kind must be decision for a note with reasons");
    if (row.status === "superseded") throw new Error("the decision must be current: it was replaced");
    const next = this.reasonIds(client, reasons, id);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const had = this.sql
        .exec("SELECT l.src, i.scope FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND l.kind = 'supports'", id)
        .toArray()
        .filter((r) => can(client, "read", String(r.scope)))
        .map((r) => String(r.src));
      const gone = new Set(had.filter((r) => !next.includes(r)));
      for (const r of had) {
        // An earlier version of a reason that is taken out goes with it.
        if (gone.has(r) || gone.has(this.latest(r))) this.sql.exec("DELETE FROM links WHERE src = ? AND dst = ? AND kind = 'supports'", r, id);
      }
      for (const r of next) if (!gone.has(this.latest(r))) this.link(r, id, "supports", 1, now);
      this.askAboutReasons(id, now);
      this.audit(client, "reasons.set", { id, reasons: next });
    });
    return { id, reasons: this.reasonsOf(id).map((r) => r.id).filter((r) => can(client, "read", this.scopeOf(r) ?? "")) };
  }

  /** What a decision rests on, in the order it was given. */
  private reasonsOf(decision: string): { id: string; replaced: boolean }[] {
    return this.sql
      .exec("SELECT l.src, i.status FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND l.kind = 'supports' ORDER BY l.created_at, l.rowid", decision)
      .toArray()
      .map((r) => ({ id: String(r.src), replaced: r.status === "superseded" }));
  }

  /** What the explorer shows on a decision: its reasons and the open questions about them. */
  private decisionCard(client: Client, id: string, decision: boolean) {
    const note = (other: string) => {
      const r = this.sql.exec("SELECT content, scope, status FROM items WHERE id = ?", other).toArray()[0];
      return r && can(client, "read", String(r.scope)) ? { id: other, content: String(r.content), scope: String(r.scope), status: String(r.status) } : null;
    };
    const present = <T>(v: T | null): v is T => v !== null;
    const held = this.reasonsOf(id);
    if (!decision && !held.length) return {};
    const reasons = held
      .map((r) => {
        const n = note(r.id);
        // `earlier`: a version of a reason the decision was kept with; its current version is listed too.
        return n && { ...n, earlier: r.replaced && held.some((x) => x.id === this.latest(r.id)) };
      })
      .filter(present);
    const questions = this.sql
      .exec("SELECT * FROM dream_changes WHERE note = ? AND action = 'reason' AND state = 'asked' ORDER BY seq", id)
      .toArray()
      .filter((c) => this.reasonReadable(client, c))
      .map((c) => this.journalRow(client, c));
    return { reasons, questions };
  }

  /** How the claim of a note came about, by the atom beside it. Reasons the note itself is kept with stand on its card already. */
  private notePath(client: Client, id: string) {
    if (!this.atomsOn) return {};
    const reasons = this.reasonsOf(id).map((r) => r.id);
    return { path: atomPath(this.sql, [id, ...this.atoms.ofNotes([id])], (s) => can(client, "read", s), [...reasons, ...this.atoms.ofNotes(reasons)]) };
  }

  /** What the journal knows about how this note changed: answers to a changed reason, for the old and the new decision, and what dreaming replaced it for. Oldest first. */
  private trail(client: Client, id: string) {
    return this.sql
      .exec(
        `SELECT * FROM dream_changes
         WHERE (action = 'reason' AND state IN ('accepted', 'declined')
                AND (note = ?1 OR (note IN (SELECT dst FROM links WHERE src = ?1 AND kind = 'supersedes') AND json_extract(detail, '$.made') = ?1)))
            OR (note = ?1 AND action IN ('merge', 'supersede') AND state = 'done' AND undone_at IS NULL)
         ORDER BY seq`,
        id,
      )
      .toArray()
      .filter((c) => can(client, "read", String(c.scope)) && this.reasonReadable(client, c))
      .map((c) => this.journalRow(client, c));
  }

  /**
   * The person's own checklist for one project (src/checklist.ts): what somebody else would find
   * there, and what they would miss. Without a scope, the project with the newest note.
   */
  checklist(client: Client, scope?: string, limit = FINDINGS) {
    this.userId(client);
    const newest = (s: string) => Number(this.sql.exec("SELECT MAX(t_event) AS t FROM items WHERE scope = ?", s).toArray()[0]?.t ?? 0);
    const projects = this.scopes(client).filter((s) => s.startsWith("project:"));
    const chosen = scope ?? projects.map((s) => ({ s, t: newest(s) })).sort((a, b) => b.t - a.t)[0]?.s;
    if (chosen === undefined) return { projects, project: null };
    if (!projects.includes(chosen)) return null;
    const asked = this.sql
      .exec("SELECT * FROM dream_changes WHERE action = 'reason' AND state = 'asked' AND scope = ? ORDER BY seq", chosen)
      .toArray()
      .filter((c) => this.reasonReadable(client, c) && this.reasonOpen(c))
      .map((c) => String(c.note));
    const size = Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : FINDINGS, 1), MAX_FINDINGS);
    return { projects, project: checklist(this.sql, chosen, { limit: size, loops: loopsEnabled(this.flagEnv()), asked: [...new Set(asked)], now: Date.now() }) };
  }

  /**
   * The person settles one finding. An answer becomes a note typed by them, in the same project; an
   * answer to an open loop closes it, and one to a decision without a reason becomes its reason.
   */
  async settleFinding(client: Client, scope: string, kind: FindingKind, given: string, input: Settle): Promise<{ settled: true; note?: string } | { settled: false; why: string } | null> {
    this.userId(client);
    if (!scope.startsWith("project:") || !can(client, "read", scope)) return null;
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    const ref = kind === "name" ? nameKey(given) : given;
    const now = Date.now();
    const clear = () => {
      for (const c of this.sql.exec("SELECT seq, detail FROM dream_changes WHERE action = ? AND scope = ? AND note = ?", CHECKLIST, scope, ref).toArray()) {
        const was = (JSON.parse(String(c.detail)) as { kind: FindingKind }).kind;
        if (settledKey(was, ref) === settledKey(kind, ref)) this.sql.exec("DELETE FROM dream_changes WHERE seq = ?", c.seq);
      }
    };
    if (input.do === "reopen") {
      // Setting a finding aside or taking that back changes no memory and is for the person alone, so the activity log says nothing of it.
      this.ctx.storage.transactionSync(clear);
      return { settled: true };
    }
    const about = findingText(this.sql, scope, kind, ref);
    if (about === null) return { settled: false, why: "this is no longer open" };
    const keep = (state: "answered" | "handed" | "dismissed", why: string | null, refs: string[]) => {
      clear();
      this.sql.exec(
        "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs, state) VALUES (?, NULL, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)",
        now, CHECKLIST, ref, scope, why, JSON.stringify({ kind }), JSON.stringify(refs), state,
      );
    };
    const self = kind === "name" ? [] : [ref];
    if (input.do !== "answer") {
      this.ctx.storage.transactionSync(() => keep(input.do === "hand" ? "handed" : "dismissed", input.do === "dismiss" ? input.why : null, self));
      return { settled: true };
    }
    // The other kinds are answered on the note itself: Confirm, or Keep and Revise.
    if (kind !== "name" && kind !== "why" && kind !== "loop" && kind !== "quiet") return { settled: false, why: "this one is answered on the note itself" };
    const words = visible(input.text).trim();
    if (!words) throw new Error("the answer is empty");
    const made = newId();
    const content =
      kind === "name" && !nameKey(words).includes(ref) ? `${given.trim()}: ${words}`
      // A loop's text is gone from the open list once it is closed, so its answer carries the question.
      : kind === "loop" ? `${about}\n\n${words}`
      : words;
    this.ctx.storage.transactionSync(() => {
      this.insertNote(client, made, { scope, content, kind: "note", trust: "user_explicit" }, now);
      if (kind === "why") {
        this.link(made, ref, "supports", 1, now);
        this.askAboutReasons(ref, now);
      }
      if (kind === "loop") this.sql.exec("UPDATE loops SET closed_at = ?, closed_by = ?, outcome = ? WHERE id = ?", now, client.id, words, ref);
      // A closed loop and a project with a new note are settled by that. The others are remembered, as long as the answer exists.
      if (kind === "name" || kind === "why") keep("answered", null, [...self, made]);
      else clear();
      // Logged like any other note and closed loop, not as an answer to a finding.
      this.audit(client, "note.add", { id: made, scope });
      if (kind === "loop") this.audit(client, "loop.close", { id: ref });
    });
    await this.kick();
    return { settled: true, note: made };
  }

  /** The person rewrites a note: their words take its place, and the old note stays in the history. Decisions that rest on it are asked about. */
  async revise(client: Client, id: string, content: string): Promise<{ revised: true; note: string } | { revised: false; why: string } | null> {
    this.userId(client);
    const row = this.sql.exec("SELECT scope, content, status FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
    if (!row || !can(client, "read", String(row.scope))) return null;
    if (!can(client, "write", String(row.scope))) throw new ForbiddenError(String(row.scope));
    const words = visible(content).trim();
    if (!words) throw new Error("the note is empty");
    if (row.status === "superseded") return { revised: false, why: "the note was replaced already" };
    if (sameText(words, String(row.content))) return { revised: false, why: "the note reads the same" };
    const now = Date.now();
    const made = newId();
    this.ctx.storage.transactionSync(() => {
      this.replaceNote(client, id, made, words, now);
      this.audit(client, "note.revise", { id, made });
    });
    this.queueRecords();
    await this.kick();
    return { revised: true, note: made };
  }

  /** The current version of a note, however often it was replaced. */
  private latest(id: string): string {
    for (const seen = new Set([id]); ; seen.add(id)) {
      const up = this.sql.exec("SELECT superseded_by AS id FROM items WHERE id = ? AND status = 'superseded'", id).toArray()[0]?.id;
      if (up == null || seen.has(String(up))) return id;
      id = String(up);
    }
  }

  /** Replaced reasons of a decision whose current version is not a reason of it: these need an answer, one per current version. */
  private changedReasons(decision: string): { was: string; now: string }[] {
    const reasons = this.reasonsOf(decision);
    const known = new Set([decision, ...reasons.map((r) => r.id)]);
    const out: { was: string; now: string }[] = [];
    // Newest first: after a Keep the version it was kept with is the one that changed, not the first one.
    for (const r of reasons.reverse()) {
      if (!r.replaced) continue;
      const now = this.latest(r.id);
      if (known.has(now)) continue;
      known.add(now);
      out.push({ was: r.id, now });
    }
    return out.reverse();
  }

  /** Whether a question about a reason still stands. */
  private reasonOpen(c: Record<string, SqlStorageValue>): boolean {
    const decision = this.sql.exec("SELECT status FROM items WHERE id = ?", String(c.note)).toArray()[0];
    if (!decision || decision.status === "superseded") return false;
    if (c.other == null) return true;
    const { was } = JSON.parse(String(c.detail)) as { was?: string };
    return this.changedReasons(String(c.note)).some((r) => r.was === was && r.now === c.other);
  }

  /** Whether the client may read the reasons a journal row names. Rows of dreaming stay inside one scope. */
  private reasonReadable(client: Client, c: Record<string, SqlStorageValue>): boolean {
    if (c.action !== "reason") return true;
    const { scopes = [] } = JSON.parse(String(c.detail)) as { scopes?: string[] };
    if (!scopes.every((s) => can(client, "read", s))) return false;
    return (JSON.parse(String(c.refs)) as string[]).every((id) => {
      const scope = this.scopeOf(id);
      return scope === null || can(client, "read", scope);
    });
  }

  /**
   * Brings the questions about one decision in line with its reasons, inside the caller's
   * transaction: asks what is new, closes what no longer stands, and opens a closed question again
   * when an undo brought its cause back.
   */
  private askAboutReasons(decision: string, now: number): void {
    const rows = this.sql.exec("SELECT * FROM dream_changes WHERE note = ? AND action = 'reason' AND state IN ('asked', 'expired')", decision).toArray();
    const asked = new Set<string>();
    for (const c of rows) {
      const open = this.reasonOpen(c);
      if (open && c.other != null) asked.add(String(c.other));
      const state = open ? "asked" : "expired";
      if (c.state !== state) this.sql.exec("UPDATE dream_changes SET state = ? WHERE seq = ?", state, c.seq);
    }
    const row = this.sql.exec("SELECT status FROM items WHERE id = ?", decision).toArray()[0];
    if (!row || row.status === "superseded") return;
    for (const r of this.changedReasons(decision)) if (!asked.has(r.now)) this.askOwner(decision, r, now);
  }

  /** One question in the journal: a reason of this decision was replaced, or forgotten (`changed` null). */
  private askOwner(decision: string, changed: { was: string; now: string } | null, now: number, scopes: string[] = []): void {
    const seq = Number(
      this.sql
        .exec(
          "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs, state) VALUES (?, NULL, 'reason', ?, ?, ?, NULL, NULL, ?, ?, 'asked') RETURNING seq",
          now, decision, changed?.now ?? null, this.scopeOf(decision) ?? "",
          // Ids only: the texts are read from the notes, so a forgotten one leaves nothing here.
          // The scopes a forgotten reason was in decide who may see the question (reasonReadable).
          JSON.stringify(changed ? { was: changed.was } : { scopes }),
          JSON.stringify(changed ? [decision, changed.was, changed.now] : [decision]),
        )
        .toArray()[0]!.seq,
    );
    this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'reason.ask', ?)", now, SYSTEM_REASONS, JSON.stringify({ change: seq, note: decision, ...(changed ?? {}) }));
  }

  /** Notes were replaced, merged or brought back: looks again at the decisions that rest on them, on an earlier version of them, or are them. */
  private reasonsTouched(ids: string[], now: number): void {
    const decisions = new Set(ids);
    const queue = [...new Set(ids)];
    const seen = new Set(queue);
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      for (const d of this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'supports'", id).toArray()) decisions.add(String(d.dst));
      const earlier = this.sql.exec("SELECT dst AS id FROM links WHERE src = ?1 AND kind = 'supersedes' UNION SELECT src FROM links WHERE dst = ?1 AND kind = 'merged_into'", id).toArray();
      for (const e of earlier) {
        if (seen.has(String(e.id))) continue;
        seen.add(String(e.id));
        queue.push(String(e.id));
      }
    }
    for (const d of decisions) this.askAboutReasons(d, now);
  }

  /**
   * Decisions that lose a reason when these notes are deleted. Not when only an earlier version goes
   * and the person already kept the decision with the current one.
   */
  private decisionsLosing(ids: string[]): Map<string, Set<string>> {
    const list = JSON.stringify(ids);
    const out = new Map<string, Set<string>>();
    for (const l of this.sql.exec("SELECT l.src, l.dst, i.scope FROM links l JOIN items i ON i.id = l.src WHERE l.kind = 'supports' AND l.src IN (SELECT value FROM json_each(?1)) AND l.dst NOT IN (SELECT value FROM json_each(?1))", list).toArray()) {
      const decision = String(l.dst);
      if (this.laterReason(String(l.src), decision, ids)) continue;
      out.set(decision, (out.get(decision) ?? new Set()).add(String(l.scope)));
    }
    return out;
  }

  /** Whether a newer version of this reason, other than the ones left out, is a reason of the decision too. */
  private laterReason(reason: string, decision: string, without: string[]): boolean {
    let id = reason;
    for (const seen = new Set([id]); ; seen.add(id)) {
      const up = this.sql.exec("SELECT superseded_by AS id FROM items WHERE id = ? AND status = 'superseded'", id).toArray()[0]?.id;
      if (up == null || seen.has(String(up))) return false;
      id = String(up);
      if (!without.includes(id) && this.sql.exec("SELECT 1 FROM links WHERE src = ? AND dst = ? AND kind = 'supports'", id, decision).toArray().length) return true;
    }
  }

  /** The open question about forgotten reasons of a decision; there is at most one. */
  private forgottenQuestion(decision: string): { seq: number; scopes: string[] } | null {
    const c = this.sql.exec("SELECT seq, detail FROM dream_changes WHERE note = ? AND action = 'reason' AND other IS NULL AND state = 'asked'", decision).toArray()[0];
    return c ? { seq: Number(c.seq), scopes: (JSON.parse(String(c.detail)) as { scopes?: string[] }).scopes ?? [] } : null;
  }

  /** Asks about forgotten reasons, or adds them to the question that is already open. */
  private askAboutForgotten(decision: string, scopes: Iterable<string>, now: number): void {
    const open = this.forgottenQuestion(decision);
    if (!open) return this.askOwner(decision, null, now, [...scopes]);
    this.sql.exec("UPDATE dream_changes SET detail = ? WHERE seq = ?", JSON.stringify({ scopes: [...new Set([...open.scopes, ...scopes])] }), open.seq);
  }

  /** After a delete: asks about lost reasons, one open question per decision, and looks again at what the delete brought back. */
  private settleReasons(effects: ReasonEffects, now: number): void {
    for (const [d, scopes] of effects.lost) {
      const live = this.sql.exec("SELECT 1 FROM items WHERE id = ? AND status != 'superseded'", d).toArray().length;
      if (live) this.askAboutForgotten(d, scopes, now);
    }
    if (effects.changed.size) this.reasonsTouched([...effects.changed], now);
  }

  /**
   * Puts a note in the person's words in the place of another, inside the caller's transaction. It
   * keeps the scope and kind, the reasons as they are now, and an open dispute, which only Confirm ends.
   */
  private replaceNote(client: Client, old: string, id: string, content: string, now: number): void {
    const was = this.sql.exec("SELECT scope, note_kind, status FROM items WHERE id = ?", old).toArray()[0]!;
    this.insertNote(client, id, { scope: String(was.scope), content, kind: String(was.note_kind ?? "note") as NoteKind, trust: "user_explicit" }, now);
    for (const r of new Set(this.reasonsOf(old).map((x) => this.latest(x.id)))) if (r !== old) this.link(r, id, "supports", 1, now);
    if (was.status === "disputed") {
      this.sql.exec("INSERT OR IGNORE INTO links (src, dst, kind, weight, created_at) SELECT ?1, dst, kind, weight, ?3 FROM links WHERE src = ?2 AND kind = 'contradicts'", id, old, now);
      this.sql.exec("INSERT OR IGNORE INTO links (src, dst, kind, weight, created_at) SELECT src, ?1, kind, weight, ?3 FROM links WHERE dst = ?2 AND kind = 'contradicts'", id, old, now);
      this.sql.exec("UPDATE items SET status = 'disputed' WHERE id = ?", id);
    }
    this.supersede(old, id, now);
  }

  /**
   * The person's answer to a changed reason. Keep: the decision stands, and rests on the current
   * version of the reason too. Revise: a new decision in the person's words takes its place, with
   * its reasons as they are now; decisions that rest on the old one are asked about in turn.
   */
  async answerReason(client: Client, seq: number, input: ReasonAnswer): Promise<{ answered: true; note: string } | { answered: false; why: string } | null> {
    this.userId(client);
    const c = this.sql.exec("SELECT * FROM dream_changes WHERE seq = ?", seq).toArray()[0];
    if (!c || !can(client, "read", String(c.scope)) || !this.reasonReadable(client, c)) return null;
    if (!can(client, "write", String(c.scope))) throw new ForbiddenError(String(c.scope));
    if (c.action !== "reason") return { answered: false, why: "not a question about a reason" };
    if (c.state !== "asked") return { answered: false, why: "already answered" };
    const why = this.askBlocked(c);
    if (why) {
      this.sql.exec("UPDATE dream_changes SET state = 'expired' WHERE seq = ?", seq);
      return { answered: false, why };
    }
    const now = Date.now();
    const old = String(c.note);
    const answer = (state: "accepted" | "declined", made?: string) => {
      // The new decision is among the row's refs: forgetting it takes the row along.
      const detail = JSON.stringify({ ...(JSON.parse(String(c.detail)) as object), answered: now, ...(made ? { made } : {}) });
      const refs = JSON.stringify([...(JSON.parse(String(c.refs)) as string[]), ...(made ? [made] : [])]);
      this.sql.exec("UPDATE dream_changes SET state = ?, detail = ?, refs = ? WHERE seq = ?", state, detail, refs, seq);
      this.audit(client, "reason.answer", { change: seq, answer: input.answer, note: old, ...(made ? { made } : {}) });
    };
    if (input.answer === "keep") {
      this.ctx.storage.transactionSync(() => {
        if (c.other != null) this.link(String(c.other), old, "supports", 1, now);
        answer("declined");
      });
      return { answered: true, note: old };
    }
    const content = visible(input.content).trim();
    if (!content) throw new Error("the revised decision is empty");
    if (sameText(content, String(this.sql.exec("SELECT content FROM items WHERE id = ?", old).toArray()[0]!.content))) return { answered: false, why: "the decision reads the same; keep it instead" };
    const id = newId();
    this.ctx.storage.transactionSync(() => {
      answer("accepted", id);
      this.replaceNote(client, old, id, content, now);
    });
    this.queueRecords();
    await this.kick();
    return { answered: true, note: id };
  }

  /** Why a change cannot be undone any more, or null when it can. */
  private undoBlocked(c: Record<string, SqlStorageValue>): string | null {
    if (c.state !== "done") return "not a change";
    if (c.undone_at != null) return "already undone";
    if (c.action === "import") return null;
    if (c.action === "relate") {
      const { rel } = JSON.parse(String(c.detail)) as { rel: string };
      const link = this.sql.exec("SELECT set_by FROM atom_links WHERE src = ? AND dst = ? AND rel = ?", c.note, c.other, rel).toArray()[0];
      return !link ? "the link is gone" : link.set_by === "dreaming" ? null : "an agent has recorded the same link since";
    }
    const item = (id: unknown) => this.sql.exec("SELECT status, superseded_by, note_kind FROM items WHERE id = ?", String(id)).toArray()[0];
    const note = item(c.note);
    if (!note) return "the note is gone";
    if (c.action === "move") {
      const moved = JSON.parse(String(c.refs)) as string[];
      if (this.countIn("profile", moved) < moved.length) return "the note has changed since";
      return versionsOf(this.sql, String(c.note), "profile").every((id) => moved.includes(id)) ? null : "the note has a newer version or was merged with another since";
    }
    if (c.action === "merge" || c.action === "supersede") {
      if (note.status !== "superseded" || note.superseded_by !== c.other) return "the note has changed since";
      if (item(c.other)?.status !== "active") return c.action === "merge" ? "the note it was merged into has changed since" : "the note that replaced it has changed since";
      return null;
    }
    if (note.status !== "active") return c.action !== "rollup" ? "the note has changed since" : note.superseded_by == null ? "a note it lists has been replaced since" : "another rollup took its place; undo that one first";
    if (c.action === "rewrite") {
      if (!item(c.other)) return "the earlier wording is gone";
      if (this.sql.exec("SELECT 1 FROM dream_changes WHERE note = ? AND action = 'rewrite' AND state = 'done' AND undone_at IS NULL AND seq > ?", c.note, c.seq).toArray().length) {
        return "the note was reworded again; undo that change first";
      }
      const was = JSON.parse(String(c.detail)) as Partial<WordedFrom>;
      const now = wordedFrom(this.sql, String(c.note));
      // The earlier wording would then stand for a source that never said it.
      const since = was.from
        ? (now.direct && !was.direct) || now.from.some((e) => !was.from!.includes(e))
        : this.sql.exec("SELECT 1 FROM episodes WHERE id IN (SELECT value FROM json_each(?)) AND created_at > ?", JSON.stringify(now.from), c.at!).toArray().length > 0;
      if (since) return "the new wording has been said since";
    }
    if (c.action === "kind" && note.note_kind !== (JSON.parse(String(c.detail)) as { after?: string }).after) return "the kind has changed since";
    return null;
  }

  /**
   * The dream journal for the explorer: what dreaming changed, why (the model's words), the
   * text before and after, and whether it can still be undone. Newest first, an answered question
   * at the time of its answer; `before` (the seq of the last row seen) pages.
   */
  dreams(client: Client, limit = 50, before?: number) {
    this.userId(client);
    const n = Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 50, 1), 200);
    return this.sql
      .exec(
        `WITH rows AS (SELECT *, COALESCE(json_extract(detail, '$.answered'), at) AS happened FROM dream_changes WHERE action != ?2)
         SELECT * FROM rows
         WHERE ?1 IS NULL OR (happened, seq) < (SELECT happened, seq FROM rows WHERE seq = ?1)
            OR (seq < ?1 AND NOT EXISTS (SELECT 1 FROM rows WHERE seq = ?1))
         ORDER BY happened DESC, seq DESC`,
        before !== undefined && Number.isFinite(before) ? before : null, CHECKLIST,
      )
      .toArray()
      .filter((c) => can(client, "read", String(c.scope)) && this.reasonReadable(client, c))
      .slice(0, n)
      .map((c) => this.journalRow(client, c));
  }

  /** Every question the person can still answer, newest first: the ones `stats.questions` counts. */
  questions(client: Client) {
    this.userId(client);
    return this.sql
      .exec("SELECT * FROM dream_changes WHERE state = 'asked' ORDER BY seq DESC")
      .toArray()
      .filter((c) => can(client, "read", String(c.scope)) && this.reasonReadable(client, c) && this.askBlocked(c) === null)
      .map((c) => this.journalRow(client, c));
  }

  /** One journal row as the explorer shows it, with the texts read from the notes. */
  private journalRow(client: Client, c: Record<string, SqlStorageValue>) {
    const text = (id: unknown) => {
      const r = id == null ? undefined : this.sql.exec(isAtomId(String(id)) ? "SELECT claim AS content FROM atoms WHERE id = ?" : "SELECT content FROM items WHERE id = ?", String(id)).toArray()[0];
      return r ? String(r.content) : null;
    };
    const d = JSON.parse(String(c.detail)) as {
      before?: string; after?: string; members?: string[]; reworded?: string; blocked?: string; content?: string; was?: string; answered?: number; made?: string; rel?: string;
      import?: { name: string; from?: Assistant; files: number; added: number; skipped: number; kept?: number }; move?: MoveDetail;
    };
    const question = c.state !== "done";
    const rewrite = c.action === "rewrite" && !question;
    const kind = c.action === "kind";
    const blocked = this.undoBlocked(c);
    // An undone rewrite: the note has its earlier wording again, and the row kept the one taken back.
    const tookBack = rewrite && c.undone_at != null;
    return {
      seq: Number(c.seq), at: iso(c.at), run: c.run == null ? null : Number(c.run), action: String(c.action) as DreamAction,
      note: String(c.note), other: c.other == null ? null : String(c.other), scope: String(c.scope),
      reason: c.reason == null ? null : String(c.reason), model: c.model == null ? null : String(c.model),
      before: kind ? (d.before ?? null) : c.action === "rollup" ? null : c.action === "reason" ? text(d.was) : text(rewrite && !tookBack ? c.other : c.note),
      after: kind ? (d.after ?? null) : tookBack ? (d.reworded ?? null) : question && c.action === "rewrite" ? (d.content ?? null) : text(rewrite || c.action === "rollup" ? c.note : c.other),
      // done: a change that was made. asked: dreaming wants the person's yes or no (answerDream),
      // and `blocked` says why it did not decide by itself. accepted, declined, expired: closed questions.
      state: String(c.state) as "done" | "asked" | "accepted" | "declined" | "expired",
      ...(d.blocked ? { blocked: d.blocked } : {}),
      can_answer: c.state === "asked" && this.askBlocked(c) === null && can(client, "write", String(c.scope)),
      // A changed reason: `note` is the decision, `was` the reason as the decision had it and `other`
      // what replaced it. Both are missing when the reason was forgotten.
      // Answered with other words: `made` is the new decision and `revised` its text.
      ...(c.action === "reason" ? { decision: text(c.note), ...(d.was ? { was: d.was } : {}), ...(d.made ? { made: d.made, revised: text(d.made) } : {}) } : {}),
      ...(d.answered ? { answered_at: iso(d.answered) } : {}),
      ...(d.members ? { members: d.members } : {}),
      // Two atoms: `note` stands in this relation to `other`.
      ...(d.rel ? { relation: d.rel } : {}),
      ...(d.import ? { import: d.import } : {}),
      ...(d.move ? { move: { from: d.move.from, conversations: d.move.conversations.length } } : {}),
      undone_at: c.undone_at == null ? null : iso(c.undone_at),
      can_undo: blocked === null && can(client, "write", String(c.scope)),
      ...(blocked !== null && !question && c.undone_at == null ? { undo_blocked: blocked } : {}),
    };
  }

  /**
   * Undoes one change of the dream journal: the notes are as they were before it, and dreaming
   * does not propose it again (dropUndone). Only while the notes are still as the change left
   * them; otherwise it says what stands in the way.
   */
  async undoDream(client: Client, seq: number): Promise<{ undone: true } | { undone: false; why: string } | { undone: false; left: number } | null> {
    this.userId(client);
    const c = this.sql.exec("SELECT * FROM dream_changes WHERE seq = ?", seq).toArray()[0];
    if (!c || !can(client, "read", String(c.scope))) return null;
    if (!can(client, "write", String(c.scope))) throw new ForbiddenError(String(c.scope));
    const why = this.undoBlocked(c);
    if (why) return { undone: false, why };
    if (c.action === "import") return this.takeBackImport(client, seq, String(c.scope));
    if (c.action === "move") return this.takeBackMove(client, seq, (JSON.parse(String(c.detail)) as { move: MoveDetail }).move, JSON.parse(String(c.refs)) as string[]);
    const now = Date.now();
    const note = String(c.note);
    const other = c.other == null ? "" : String(c.other);
    const d = JSON.parse(String(c.detail)) as { valid_to?: number | null; expired_at?: number | null; before?: string; rel?: string };
    const index = (id: string) => this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
    this.ctx.storage.transactionSync(() => this.keepWithheld(() => {
      if (c.action === "merge") {
        // The duplicate is a note of its own again, with what the merge moved to the kept note.
        this.sql.exec("UPDATE items SET status = 'active', superseded_by = NULL, valid_to = own_end, own_end = NULL, expired_at = NULL, updated_at = ? WHERE id = ?", now, note);
        this.unmerge(c, other, now);
        this.rescore(note, now);
        this.refreshFactKeys(note);
        this.refreshFactKeys(other);
        index(note);
      } else if (c.action === "supersede") {
        this.sql.exec(
          "UPDATE items SET status = 'active', superseded_by = NULL, valid_to = ?, own_end = NULL, expired_at = ?, updated_at = ? WHERE id = ?",
          d.valid_to ?? null, d.expired_at ?? null, now, note,
        );
        this.sql.exec("DELETE FROM links WHERE src = ? AND dst = ? AND kind = 'supersedes'", other, note);
        this.setMeta("rollups_due", "1");
        this.refreshFactKeys(note);
        index(note);
      } else if (c.action === "rewrite") {
        // The earlier wording is the note's text again, and its kept copy goes. The journal keeps
        // the wording that was taken back, so the row still shows both; forget deletes it with the note.
        const reworded = String(this.sql.exec("SELECT content FROM items WHERE id = ?", note).toArray()[0]!.content);
        this.sql.exec("UPDATE dream_changes SET detail = ? WHERE seq = ?", JSON.stringify({ ...d, reworded }), seq);
        this.sql.exec("UPDATE items SET (content, known_from) = (SELECT content, known_from FROM items WHERE id = ?), updated_at = ? WHERE id = ?", other, now, note);
        this.dropDerived(other);
        this.sql.exec("DELETE FROM items WHERE id = ?", other);
        this.sql.exec("DELETE FROM embeddings WHERE item_id = ?", note);
        this.refreshFactKeys(note);
        index(note);
      } else if (c.action === "kind") {
        this.sql.exec("UPDATE items SET note_kind = ?, updated_at = ? WHERE id = ?", d.before ?? "note", now, note);
      } else if (c.action === "rollup") {
        const reasons: ReasonEffects = { lost: new Map(), changed: new Set() };
        this.dropRollup(note, now, reasons);
        this.settleReasons(reasons, now);
      } else if (c.action === "relate") {
        this.sql.exec("DELETE FROM atom_links WHERE src = ? AND dst = ? AND rel = ? AND set_by = 'dreaming'", note, other, d.rel ?? "");
      }
      if (c.action === "merge" || c.action === "supersede") this.reasonsTouched([note, other], now);
      this.sql.exec("UPDATE dream_changes SET undone_at = ? WHERE seq = ?", now, seq);
      // Ids only, like the rest of the log.
      this.audit(client, "dream.undo", { change: seq, action: c.action, note, ...(other ? { other } : {}) });
    }));
    this.queueRecords();
    await this.kick();
    return { undone: true };
  }

  /**
   * Takes a folder import back: its notes are deleted like forget deletes them, and its files are
   * forgotten, so the folder can be brought in again. A note that a note of the person or of an
   * agent was merged into stays (deleting it would take theirs too), and so does one the person moved
   * out of the scope since. The journal row counts them.
   * A mailbox can hold many thousands of notes, so one call deletes TAKE_BACK_BATCH of them, file by
   * file, and says how many are left. The caller asks again until the import is taken back; one that
   * stopped halfway goes on from there.
   */
  private async takeBackImport(client: Client, seq: number, scope: string): Promise<{ undone: true } | { undone: false; left: number }> {
    const now = Date.now();
    const files: number[] = [];
    const found = new Set<string>();
    for (const r of this.sql.exec("SELECT rowid AS file, ids FROM imported_files WHERE change = ? ORDER BY rowid LIMIT ?", seq, TAKE_BACK_BATCH).toArray()) {
      const of = JSON.parse(String(r.ids)) as string[];
      if (files.length && found.size + of.length > TAKE_BACK_BATCH) break;
      files.push(Number(r.file));
      for (const id of of) found.add(id);
    }
    const ids = [...found];
    let left = 0;
    const dropped: Dropped = { deleted: 0, sources: new Set(), revived: [], said: new Set(), places: new Set() };
    let kept = 0;
    this.ctx.storage.transactionSync(() => this.keepWithheld(() => {
      for (const id of ids) {
        const n = this.sql.exec("SELECT scope FROM items WHERE id = ? AND kind = 'note'", id).toArray()[0];
        if (!n) continue;
        const theirs = this.sql
          .exec("SELECT 1 FROM items WHERE superseded_by = ? AND status = 'superseded' AND origin != 'import' LIMIT 1", id)
          .toArray().length;
        if (theirs || n.scope !== scope || !can(client, "write", String(n.scope))) {
          kept++;
          continue;
        }
        this.dropNote(id, now, dropped);
      }
      this.sql.exec("DELETE FROM imported_files WHERE rowid IN (SELECT value FROM json_each(?))", JSON.stringify(files));
      const rest = this.sql.exec("SELECT COUNT(*) AS files, SUM(json_array_length(ids)) AS notes FROM imported_files WHERE change = ?", seq).toArray()[0]!;
      left = Number(rest.files) ? Math.max(1, Number(rest.notes)) : 0;
      // Their place in line for a vector goes too, so that what still waits is counted right.
      this.sql.exec("DELETE FROM outbox WHERE op = 'upsert' AND item_id IN (SELECT value FROM json_each(?)) AND item_id NOT IN (SELECT id FROM items)", JSON.stringify(ids));
      const row = this.sql.exec("SELECT detail FROM dream_changes WHERE seq = ?", seq).toArray()[0];
      const d = JSON.parse(String(row?.detail ?? "{}")) as { import?: Record<string, unknown> };
      this.sql.exec(
        "UPDATE dream_changes SET undone_at = ?, detail = ? WHERE seq = ?",
        left ? null : now, JSON.stringify({ ...d, import: { ...d.import, kept: Number(d.import?.kept ?? 0) + kept } }), seq,
      );
      this.audit(client, "dream.undo", { change: seq, action: "import", notes: dropped.deleted, kept });
      this.dropOrphanEntities(dropped);
      this.dropThoughts();
    }));
    this.afterDrop(dropped);
    if (!left) this.queueRecords();
    await this.kick();
    return left ? { undone: false, left } : { undone: true };
  }

  // ---------------------------------------------------------------- deletion

  private get wiping(): boolean {
    return this.meta("wipe") === "1";
  }

  private ownedBy(userId: string): void {
    const owner = this.meta("user_id");
    if (owner && owner !== userId) throw new Error("this memory belongs to another person");
  }

  /** What deleting this memory removes, as counts. Never content. */
  wipePreview(userId: string) {
    this.ownedBy(userId);
    const one = (q: string) => Number(this.sql.exec(q).toArray()[0]?.n ?? 0);
    return {
      conversations: one("SELECT COUNT(*) AS n FROM episodes"),
      notes: one("SELECT COUNT(*) AS n FROM items WHERE kind = 'note'"),
      items: one("SELECT COUNT(*) AS n FROM items"),
      summaries: one("SELECT COUNT(*) AS n FROM blocks"),
      loops: one("SELECT COUNT(*) AS n FROM loops"),
      orders: one("SELECT COUNT(*) AS n FROM orders"),
      auditRows: one("SELECT COUNT(*) AS n FROM audit"),
    };
  }

  /**
   * Starts deleting this whole memory, or wakes a deletion that already runs (it goes on where it
   * stopped). From here on every call is refused and no background work runs. The alarm deletes the
   * raw copies in R2 and the vectors in Vectorize in batches, then the person's row in the control
   * database (with a `WIPE` row in the admin audit log), then this object's storage. Called by
   * DELETE /v1/admin/users/:id once the row is marked (users.deleting_at).
   */
  async startWipe(userId: string, by: AdminActor) {
    this.ownedBy(userId);
    if (!this.wiping) {
      this.ctx.storage.transactionSync(() => {
        if (!this.meta("user_id")) this.setMeta("user_id", userId);
        this.setMeta("suspended", "1");
        this.setMeta("wipe_by", JSON.stringify({ kind: by.kind, id: by.id, name: by.name }));
        this.setMeta("wipe_phase", "raw");
        this.setMeta("wipe_after", "");
        this.setMeta("wipe_started_at", String(Date.now()));
        this.setMeta("wipe", "1");
      });
    }
    await this.ctx.storage.setAlarm(Date.now() + 100);
    return this.wipeProgress();
  }

  /** Where a deletion stands: the step it is on, and failures so far (retried with backoff). */
  wipeProgress() {
    if (!this.wiping) return { state: "none" as const };
    return {
      state: "deleting" as const,
      step: (this.meta("wipe_phase") ?? "raw") as WipePhase,
      startedAt: Number(this.meta("wipe_started_at") ?? 0),
      failures: Number(this.meta("wipe_failures") ?? 0),
      lastError: this.meta("wipe_error"),
    };
  }

  /** One alarm's share of a deletion. Progress is kept in meta after every batch, so a run that stops resumes. */
  private async wipeStep(): Promise<void> {
    const userId = this.meta("user_id");
    if (!userId) return;
    const until = Date.now() + WIPE_STEP_MS;
    try {
      while (Date.now() < until) {
        const phase = (this.meta("wipe_phase") ?? "raw") as WipePhase;
        if (phase === "control") {
          await finishUserDeletion(this.env, userId, JSON.parse(this.meta("wipe_by") ?? "null") as AdminActor);
          // Everything this object stored, the deletion's own progress included.
          await this.ctx.storage.deleteAlarm();
          await this.ctx.storage.deleteAll();
          return;
        }
        const last = await this.wipeBatch(userId, phase, this.meta("wipe_after") ?? "");
        this.ctx.storage.transactionSync(() => {
          if (last !== null) this.setMeta("wipe_after", last);
          else {
            this.setMeta("wipe_phase", WIPE_PHASES[WIPE_PHASES.indexOf(phase) + 1]!);
            this.setMeta("wipe_after", "");
          }
        });
      }
      await this.ctx.storage.setAlarm(Date.now() + 100);
    } catch (e) {
      const failures = Number(this.meta("wipe_failures") ?? 0) + 1;
      this.setMeta("wipe_failures", String(failures));
      this.setMeta("wipe_error", String(e instanceof Error ? e.message : e).slice(0, 300));
      console.error("memory deletion step failed", userId, String(e));
      await this.ctx.storage.setAlarm(Date.now() + Math.min(2 ** Math.min(failures, 9) * 1000, 300_000));
    }
  }

  /**
   * Deletes one batch outside this object for a step and answers the last key it covered, or null when the
   * step has nothing left. Rows here stay until the end, so a batch that fails is simply sent again.
   */
  private async wipeBatch(userId: string, phase: Exclude<WipePhase, "control">, after: string): Promise<string | null> {
    // Only this person's raw copies: their keys start with users/<id>/ (addEpisode).
    const own = (keys: string[]) => keys.filter((k) => k.startsWith(`users/${userId}/`));
    if (phase === "raw" || phase === "purges") {
      const rows =
        phase === "raw"
          ? this.sql.exec("SELECT id AS k, r2_key AS r2 FROM episodes WHERE id > ? ORDER BY id LIMIT ?", after, WIPE_BATCH).toArray()
          : this.sql.exec("SELECT seq AS k, ref AS r2 FROM jobs WHERE kind = 'purge' AND seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, WIPE_BATCH).toArray();
      if (!rows.length) return null;
      const keys = own(rows.map((r) => String(r.r2)));
      if (keys.length) await this.env.EPISODES.delete(keys);
      return String(rows[rows.length - 1]!.k);
    }
    const rows =
      phase === "vectors"
        ? this.sql.exec("SELECT id AS k, id FROM items WHERE id > ? ORDER BY id LIMIT ?", after, WIPE_BATCH).toArray()
        : this.sql.exec("SELECT seq AS k, item_id AS id FROM outbox WHERE seq > ? ORDER BY seq LIMIT ?", Number(after) || 0, WIPE_BATCH).toArray();
    if (!rows.length) return null;
    await this.env.VECTORS.deleteByIds([...new Set(rows.map((r) => String(r.id)))]);
    return String(rows[rows.length - 1]!.k);
  }

  // ---------------------------------------------------------------- guests (src/guest.ts, docs/sharing.md)

  /** Only the signed-in person opens or changes a share, never an agent of theirs: text in a conversation could talk one into it. */
  private requirePerson(client: Client): void {
    this.userId(client);
    if (client.id !== `web:${client.userId}`) throw new Error("only the person can share a project, in the explorer");
  }

  /**
   * Runs a write that can cut a note loose from a held one: forgetting the held note, or undoing a merge or
   * a replacement. What was closed to guests because of that tie stays closed. Inside the caller's transaction.
   * A write inside another one is covered by the outer one: a deletion run would look once per conversation otherwise.
   */
  private keepWithheld(write: () => void): void {
    if (this.keeping) return write();
    const hidden = () =>
      this.sql
        .exec("SELECT DISTINCT from_scope AS scope FROM promotions WHERE state IN ('held', 'released') UNION SELECT DISTINCT i.scope FROM withheld w CROSS JOIN items i ON i.id = w.item_id")
        .toArray()
        .flatMap((r) => guestView(this.sql, String(r.scope)).hidden);
    const before = hidden();
    this.keeping = true;
    try {
      write();
    } finally {
      this.keeping = false;
    }
    if (!before.length) return;
    const after = new Set(hidden());
    for (const id of before) if (!after.has(id)) this.sql.exec("INSERT OR IGNORE INTO withheld (item_id) SELECT id FROM items WHERE id = ?", id);
  }

  private guestEntry(share: string): GuestEntry | null {
    const r = this.sql.exec("SELECT * FROM guests WHERE share = ?", share).toArray()[0];
    if (!r) return null;
    return {
      share, guest: String(r.guest), scope: String(r.scope), startsAt: Number(r.starts_at), endsAt: Number(r.ends_at),
      endedAt: r.ended_at == null ? null : Number(r.ended_at),
    };
  }

  /** Puts a colleague on the guest list. False when the project does not exist here. Only projects: never the profile or an agent's scope. */
  openShare(client: Client, s: { share: string; guest: string; scope: string; startsAt: number; endsAt: number }): boolean {
    this.requirePerson(client);
    if (!isWallableScope(s.scope)) throw new Error("only a project can be shared");
    if (s.guest === client.userId || !Number.isSafeInteger(s.startsAt) || !Number.isSafeInteger(s.endsAt)) throw new Error("this share is not valid");
    if (!this.sql.exec("SELECT 1 FROM items WHERE scope = ? AND kind = 'note' LIMIT 1", s.scope).toArray().length) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO guests (share, guest, scope, starts_at, ends_at) VALUES (?, ?, ?, ?, ?)", s.share, s.guest, s.scope, s.startsAt, s.endsAt);
      this.audit(client, "share.open", { share: s.share, guest: s.guest, scope: s.scope, from: iso(s.startsAt), until: iso(s.endsAt) });
    });
    return true;
  }

  /** A new end date. False when the share is over or was never here. */
  changeShare(client: Client, share: string, endsAt: number): boolean {
    this.requirePerson(client);
    const e = this.guestEntry(share);
    if (!e || e.endedAt !== null || e.endsAt <= Date.now() || !Number.isSafeInteger(endsAt)) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE guests SET ends_at = ? WHERE share = ?", endsAt, share);
      this.audit(client, "share.change", { share, until: iso(endsAt) });
    });
    return true;
  }

  /** Ends a share for good. `by` is user:<id> or admin:<id>; ending can only take access away, so the gateway's check of who asks is enough. */
  endShare(holder: string, share: string, by: string): boolean {
    this.ownedBy(holder);
    const e = this.guestEntry(share);
    if (!e || e.endedAt !== null) return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE guests SET ended_at = ? WHERE share = ?", Date.now(), share);
      this.audit({ id: by === `user:${holder}` ? `web:${holder}` : by === `user:${e.guest}` ? `guest:${e.guest}` : by }, "share.end", { share });
    });
    return true;
  }

  /**
   * The one way into this memory for somebody else. The gateway has found the share in the control database;
   * here this memory's own entry has to say the same, for this reader, right now. Null for everything else.
   * Every read of a guest writes one audit row and changes nothing besides (writing is guestWrite). Runs without a pause, so a share
   * that ends cannot end in the middle of it.
   */
  guestRead(pass: GuestPass, req: GuestRequest): Record<string, unknown> | null {
    if (this.flagEnv().SHARING !== "on" || this.wiping || this.meta("user_id") !== pass.holder) return null;
    const e = this.guestEntry(pass.share);
    if (!e || !isWallableScope(e.scope) || !entryAdmits(e, pass, Date.now())) return null;
    const view = guestView(this.sql, e.scope);
    let res: Record<string, unknown> | null = null;
    // Ids and counts only. What was asked for but is not there is not repeated here, and neither are search words.
    let seen: Record<string, unknown> = {};
    if (req.kind === "overview") {
      const o = guestOverview(this.sql, view, { loops: loopsEnabled(this.flagEnv()), summaryBy: SYSTEM_REFLECTION });
      res = o;
      seen = { n: o.notes };
    } else if (req.kind === "notes") {
      const p = guestNotes(this.sql, view, req);
      res = p;
      seen = p ? { cell: p.cell, n: p.notes.length } : { n: 0 };
    } else if (req.kind === "note") {
      const n = guestNote(this.sql, view, req.id);
      res = n;
      seen = n ? { id: n.id, n: 1 } : { n: 0 };
    } else if (req.kind === "search") {
      const f = guestSearch(this.sql, view, req);
      res = f;
      seen = { n: f.notes.length };
    } else if (req.kind === "walk") {
      const w = guestWalk(this.sql, view, e.share, req, pass.reader === pass.holder);
      res = w;
      seen = { n: w.stops.length };
    } else return null;
    if (pass.reader !== pass.holder) this.audit({ id: `guest:${e.guest}` }, `guest.${req.kind}`, { share: e.share, ...seen });
    return res;
  }

  /**
   * The one way for somebody else to write here, and only the marks of the handover walk (src/walk.ts): the colleague
   * the share names, while it stands. The holder looking at their own share writes nothing.
   */
  guestWrite(pass: GuestPass, req: GuestWrite): Written | null {
    if (this.flagEnv().SHARING !== "on" || this.wiping || this.meta("user_id") !== pass.holder || pass.reader === pass.holder) return null;
    const now = Date.now();
    const e = this.guestEntry(pass.share);
    if (!e || !isWallableScope(e.scope) || !entryAdmits(e, pass, now)) return null;
    return this.ctx.storage.transactionSync(() => {
      const res = writeAsGuest(this.sql, guestView(this.sql, e.scope), e.share, req, now);
      if (res) this.audit({ id: `guest:${e.guest}` }, "walk.mark", { share: e.share, id: req.id, mark: req.mark });
      return res;
    });
  }

  /** For the holder: how far each running handover is. */
  walks(client: Client): Record<string, WalkCounts> {
    this.requirePerson(client);
    const running = this.sql.exec("SELECT share, scope FROM guests WHERE ended_at IS NULL AND ends_at > ?", Date.now()).toArray();
    const views = new Map([...new Set(running.map((r) => String(r.scope)))].map((s) => [s, guestView(this.sql, s)] as const));
    return Object.fromEntries(running.map((r) => [String(r.share), walkCounts(this.sql, views.get(String(r.scope))!, String(r.share))]));
  }

  /** For the holder: what became of a handover that is over, as of its end. `ended` is the end in the control database; the earlier one counts. */
  shareRecord(client: Client, share: string, ended: number, cursor?: string): WalkRecord | null {
    this.requirePerson(client);
    const e = this.guestEntry(share);
    if (!e) return null;
    const end = Math.min(ended, e.endsAt, e.endedAt ?? ended);
    if (end <= e.startsAt || end > Date.now()) return null;
    return walkRecord(this.sql, guestView(this.sql, e.scope, end), share, end, cursor);
  }

  /**
   * What a colleague would see if this project were shared now, for the holder before they decide: built by the same
   * code a guest's read goes through. With it, as counts, what stays closed. Null when the project does not exist.
   */
  sharePreview(client: Client, scope: string, cursor?: string): Record<string, unknown> | null {
    this.requirePerson(client);
    if (!isWallableScope(scope)) return null;
    if (!this.sql.exec("SELECT 1 FROM items WHERE scope = ? AND kind = 'note' LIMIT 1", scope).toArray().length) return null;
    const view = guestView(this.sql, scope);
    const page = guestNotes(this.sql, view, { cell: scopeCell(scope), cursor });
    // In full: a list that cuts a long note would hide what the person is about to open.
    const list = (page?.notes ?? []).map((n) => ({ ...n, content: String(this.sql.exec("SELECT content FROM items WHERE id = ?", n.id).one().content) }));
    const { notes, summary, loops } = guestOverview(this.sql, view, { loops: loopsEnabled(this.flagEnv()), summaryBy: SYSTEM_REFLECTION });
    return { scope, notes, summary, loops, list, next: page?.next ?? null, kept: keptPrivate(this.sql, view) };
  }

  /** What a colleague read through one share, for the holder: one line per day and thing, newest first. */
  shareActivity(client: Client, share: string): { day: string; at: string; what: string; times: number; notes: number; id: string | null; label: string | null }[] {
    this.requirePerson(client);
    return this.sql
      .exec(
        `SELECT date(a.at / 1000, 'unixepoch') AS day, MAX(a.at) AS at, substr(a.action, 7) AS what, COUNT(*) AS times,
                MAX(json_extract(a.detail, '$.n')) AS notes, json_extract(a.detail, '$.id') AS id,
                COALESCE((SELECT i.content FROM items i WHERE i.id = json_extract(a.detail, '$.id')),
                         (SELECT c.label FROM map_cells c WHERE c.id = json_extract(a.detail, '$.cell') AND c.level > 0)) AS label
         FROM audit a WHERE substr(a.client_id, 1, 6) = 'guest:' AND substr(a.action, 1, 6) = 'guest.' AND json_extract(a.detail, '$.share') = ?
         GROUP BY day, what, id, json_extract(a.detail, '$.cell') ORDER BY at DESC LIMIT 200`,
        share,
      )
      .toArray()
      .map((r) => ({
        day: String(r.day), at: iso(Number(r.at)), what: String(r.what), times: Number(r.times), notes: Number(r.notes ?? 0),
        id: r.id == null ? null : String(r.id), label: r.label == null ? null : String(r.label).slice(0, 220),
      }));
  }

  /** Reads per share and UTC day, for the holder. The single reads are in the audit export. */
  shareReads(client: Client, shares: string[]): Record<string, { day: string; reads: number; last: string }[]> {
    this.userId(client);
    const out: Record<string, { day: string; reads: number; last: string }[]> = {};
    for (const r of this.sql
      .exec(
        `SELECT json_extract(detail, '$.share') AS share, date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n, MAX(at) AS last FROM audit
         WHERE substr(client_id, 1, 6) = 'guest:' AND substr(action, 1, 6) = 'guest.' AND json_extract(detail, '$.share') IN (SELECT value FROM json_each(?))
         GROUP BY 1, 2 ORDER BY 2 DESC`,
        JSON.stringify(shares),
      )
      .toArray()) {
      (out[String(r.share)] ??= []).push({ day: String(r.day), reads: Number(r.n), last: iso(Number(r.last)) });
    }
    return out;
  }

  private meta(key: string): string | null {
    const row = this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? String(row.value) : null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }
}

export class ForbiddenError extends Error {
  constructor(scope: string) {
    super(`no write access to scope ${scope}`);
    this.name = "ForbiddenError";
  }
}

function toOrder(r: Row): Order {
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

function iso(v: SqlStorageValue | undefined): string {
  return new Date(Number(v)).toISOString();
}

function toLoop(r: Row) {
  return {
    id: String(r.id),
    scope: String(r.scope),
    content: String(r.content),
    dueAt: r.due_at == null ? null : iso(r.due_at),
    agent: String(r.agent),
    provider: String(r.provider),
    createdAt: iso(r.created_at),
    closedAt: r.closed_at == null ? null : iso(r.closed_at),
    outcome: r.outcome == null ? null : String(r.outcome),
  };
}

/**
 * Who said a note, as far as rhizome saw it itself: `user` typed it in the explorer, `file` came
 * from a folder the person brought in there, `website` is text they marked on a website and kept,
 * `agent` reported it. Only the explorer's own sign-in
 * counts for the person: what an agent files as said by them (trust user_explicit) is still the
 * agent's report, and so is a note of a connector that calls itself "web".
 */
export type SaidBy = "user" | "file" | "website" | "agent";
export function saidBy(r: { origin?: unknown; client_id?: unknown }): SaidBy {
  if (!String(r.client_id ?? "").startsWith("web:")) return "agent";
  return r.origin === "import" ? "file" : r.origin === "user" || r.origin === "website" ? r.origin : "agent";
}

function toItem(r: Row, author: Author | null): MemoryItem {
  return {
    id: String(r.id),
    kind: r.kind as "chunk" | "note",
    scope: String(r.scope),
    content: String(r.content),
    noteKind: (r.note_kind as string | null) ?? null,
    trust: String(r.trust),
    agent: String(r.agent),
    provider: String(r.provider),
    episodeId: (r.episode_id as string | null) ?? null,
    tEvent: iso(r.t_event),
    status: String(r.status ?? "active"),
    origin: String(r.origin ?? "agent"),
    author,
    saidBy: r.kind === "note" ? saidBy(r) : null,
    importance: Number(r.importance ?? 0.5),
    confirmations: Number(r.confirmations ?? 1),
    supersededBy: (r.superseded_by as string | null) ?? null,
    validFrom: r.valid_from == null ? null : iso(r.valid_from),
    validTo: r.valid_to == null ? null : iso(r.valid_to),
    expiredAt: r.expired_at == null ? null : iso(r.expired_at),
  };
}

function toBlockVersion(r: Row): Omit<Block, "charLimit"> {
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

function toBlock(r: Row): Block {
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
function noteSum(scope: string, validFrom: number | null, content: string): string {
  return fnv1a(`${scope}\n${validFrom ?? ""}\n${content}`);
}

function chainEntry(r: Record<string, SqlStorageValue>): ChainEntry {
  return { seq: Number(r.seq), at: Number(r.at), ref: String(r.ref), op: String(r.op) as ChainOp, leaf: String(r.leaf), hash: String(r.hash) };
}
