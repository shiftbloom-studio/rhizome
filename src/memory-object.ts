// SPDX-License-Identifier: MIT
//
// MemoryObject: one Durable Object per human. It is the single writer for all
// of that person's memory, whichever agent or provider the write comes from.

import { FlagCache } from "./flags";
import { DurableObject } from "cloudflare:workers";
import { withEndpoint } from "./endpoint";
import type { Env } from "./env";
import { AiLimit } from "./ai-limit";
import { MIGRATIONS } from "./schema";
import { atomPath } from "./atom-path";
import { AtomRelations, planRelations, RELATE_PROMPT, relateInput, RELATE_BATCH, RELATE_BATCH_LARGE, RELATE_LARGE, type Claim, type FoundRelation, type RelationProposal } from "./atom-relations";
import { AtomStore, claimForm, isAtomId } from "./atom-store";
import { batch, describe, type DryRun, find, type Listed, outcomeHash, RUN_TARGETS, type RunResult, type Selection, stateOf, type Target, type Why } from "./deletion";
import { type ForgetEqual, forgetEqual, leftovers, topOf, wordedAs, wordedFrom, wordedOnlyIn, type Leftovers, type MergeRow, type Split, type Worded, type WordedFrom, type Wording } from "./forget";
import { AtomReader } from "./atom-read";
import { entryAdmits, guestNote, guestNotes, guestOverview, guestSearch, guestView, keptPrivate, type GuestEntry, type GuestPass, type GuestRequest } from "./guest";
import { guestWalk, walkCounts, walkRecord, writeAsGuest, type GuestWrite, type WalkCounts, type WalkRecord, type Written } from "./walk";
import type { ChainEntry } from "./chain";
import { recoveryEnds, RECEIPT_MAX_ENTRIES, type Receipt } from "./receipts";
import type { MapTime } from "./as-of";
import { placeSummaries, rebuildMap, renameTopics, scopeCell } from "./map";
import { type Alike, alikeIn, liveMoves, type MoveDetail, planMove, rollupsOf, versionsOf } from "./move";
import { replacedNotes, rollupChanges } from "./rollups";
import { TOLD_TTL_MS, UNTOLD_TTL_MS } from "./ledger";
import type { HandedFact } from "./handed";
import type { Decision, Order, OrderState, ToolCall } from "./orders";
import { HANDLE_TTL_MS, isWallableScope, wallOf, WINDOW_MS, type Tracked, type Walls } from "./walls";
import { agentScope, can, type Client, isOwner, readsEverything } from "./scopes";
import { byCodeUnit, FOREIGN, foreignNotice } from "./text";
import { newId } from "./ids";
import type { Assistant, ListedMemory } from "./importers";
import { pruneTouches } from "./touches";
import { visible } from "./visible";
import { finishUserDeletion, type AdminActor } from "./admins";
import { Waiting, type ExamResult, type ExchangeRequest, type ExchangeResponse } from "./thoughts";
import { CHECKLIST, checklist, findingText, FINDINGS, type FindingKind, MAX_FINDINGS, nameKey, settledKey } from "./checklist";
import { isLoopId, loopsEnabled } from "./loops";
import { keywordCoverage, keywordTerms } from "./recall";
import type { RecordOp, RecordRow, RecordSums, RecordType } from "./records";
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
  NOTE_ENTITIES_PROMPT,
  PROFILE_PROMPT,
  PROJECT_PROMPT,
  TRUST_RANK,
  closeValidity,
  earlierEnd,
  decodeVector,
  importance,
  nearest,
  parseJsonObject,
  settleByTrust,
  shouldArchive,
  validateNoteEntities,
  validateVerdicts,
  type DisputeVerdict,
  type Extraction,
  type Relation,
} from "./intel";
import type { VectorsRequest, VectorsResponse } from "./vectors";
import type {
  Block,
  CloseNotes,
  DreamAction,
  EpisodeInput,
  ExportSection,
  Forgotten,
  GraphEdge,
  GraphNode,
  HandedIn,
  MemoryItem,
  NoteInput,
  NoteKind,
  ReasonAnswer,
  RecallInput,
  RecallResult,
  RecordAtomsInput,
  RecordAtomsResult,
  Settle,
  Trust,
} from "./memory/types";
import {
  CHAIN_FLUSH_BATCH,
  DAY_MS,
  type Dropped,
  ForbiddenError,
  HOLDS,
  MAX_CANDIDATES,
  MAX_JOB_ATTEMPTS,
  MAX_REASONS,
  OWN_WORDS,
  type PinRef,
  type ReasonEffects,
  type Row,
  SYSTEM_DREAMING,
  SYSTEM_REFLECTION,
  chainEntry,
  fnv1a,
  iso,
  nothingDropped,
  sameText,
} from "./memory/shared";
import { WriteChain } from "./memory/write-chain";
import { Models } from "./memory/models";
import { Jobs } from "./memory/jobs";
import { Outbox } from "./memory/outbox";
import { HandedVectors } from "./memory/vectors";
import { Thoughts } from "./memory/thoughts";
import { Exchange } from "./memory/exchange";
import { Backfill } from "./memory/backfill";
import { Notes } from "./memory/notes";
import { Writes } from "./memory/writes";
import { FactExtraction } from "./memory/extraction";
import { Imports } from "./memory/imports";
import { Blocks } from "./memory/blocks";
import { Search } from "./memory/search";
import { Briefing } from "./memory/briefing";
import { ProjectWalls } from "./memory/walls";
import { Ledger } from "./memory/ledger";
import { Records } from "./memory/records";
import { Explorer } from "./memory/explorer";
import { Export } from "./memory/export";
import { Orders } from "./memory/orders";
import { Loops } from "./memory/loops";

export {
  type AtomError,
  type CloseNotes,
  EXPORT_SECTIONS,
  type HandedIn,
  type MemoryItem,
  NOTE_KINDS,
  type NoteInput,
  type NoteKind,
  type RecallInput,
  type RecordAtomsInput,
  type RecordAtomsResult,
  type SaidBy,
  type Settle,
  TRUST_LEVELS,
  type Trust,
} from "./memory/types";
export { ForbiddenError, MAX_REASONS, isExportSection, sameText } from "./memory/shared";
export { jobBackoff } from "./memory/jobs";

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

/** The same for a deletion run, which takes up to RUN_ROWS rows (src/deletion.ts) and what goes along with them. */
const CHAIN_RUN_BUDGET = 40_000;
/** Raw copies a deletion run deletes before it answers. Its jobs take the rest. */
const PURGE_NOW = 40;
/** Disputed pairs per reflection run that go to the model, in one request. */
const MAX_DISPUTES = 20;
/** Project summaries one reflection asks a model for. */
const SUMMARIES_A_NIGHT = 10;
/**
 * How far a stored importance may lag behind the decayed one before reflection writes it. Decay moves
 * most memories by a thousandth or two a night; writing each step would rewrite the whole memory nightly.
 */
const IMPORTANCE_LAG = 0.01;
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

/** Notes proposed as reasons to an agent that remembers a decision without any. */
const PROPOSED_REASONS = 5;
/** The newest touches looked through for the notes a conversation was given. */
const PROPOSE_TOUCHES = 2000;

/** The rows of a batch one scope after the other, otherwise in their order. */
function byScope(rows: Row[]): Row[] {
  return rows.toSorted((a, b) => (String(a.scope) < String(b.scope) ? -1 : String(a.scope) > String(b.scope) ? 1 : 0));
}

/** Keys per R2 delete and ids per Vectorize delete while a memory is deleted (R2 takes up to 1000). */
export const WIPE_BATCH = 500;
/** How long one alarm of a deletion works before the next alarm takes over. */
const WIPE_STEP_MS = 15_000;
/** The steps of a deletion, in order: raw copies, raw copies a failed forget left, vectors, vectors of deleted items, then the person's row and this object's storage. */
const WIPE_PHASES = ["raw", "purges", "vectors", "outbox", "control"] as const;
type WipePhase = (typeof WIPE_PHASES)[number];

export class MemoryObject extends DurableObject<Env> {
  private sql: SqlStorage;
  atoms: AtomStore;
  atomReader: AtomReader;

  private flags = new FlagCache();
  // The parts of this memory (src/memory/). Each one reads and writes the same storage.
  readonly writeChain = new WriteChain(this, this.ctx, this.env);
  readonly models = new Models(this, this.ctx, this.env);
  readonly jobs = new Jobs(this, this.ctx, this.env);
  readonly outbox = new Outbox(this, this.ctx, this.env);
  readonly handedVectors = new HandedVectors(this, this.ctx, this.env);
  readonly thoughts = new Thoughts(this, this.ctx, this.env);
  readonly exchanges = new Exchange(this, this.ctx, this.env);
  readonly backfill = new Backfill(this, this.ctx, this.env);
  readonly notes = new Notes(this, this.ctx, this.env);
  readonly writes = new Writes(this, this.ctx, this.env);
  readonly extraction = new FactExtraction(this, this.ctx, this.env);
  readonly imports = new Imports(this, this.ctx, this.env);
  readonly blocks = new Blocks(this, this.ctx, this.env);
  readonly search = new Search(this, this.ctx, this.env);
  readonly briefing = new Briefing(this, this.ctx, this.env);
  readonly projectWalls = new ProjectWalls(this, this.ctx, this.env);
  readonly ledger = new Ledger(this, this.ctx, this.env);
  readonly records = new Records(this, this.ctx, this.env);
  readonly explorer = new Explorer(this, this.ctx, this.env);
  readonly exports = new Export(this, this.ctx, this.env);
  readonly orders = new Orders(this, this.ctx, this.env);
  readonly loops = new Loops(this, this.ctx, this.env);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withEndpoint(env));
    this.sql = ctx.storage.sql;
    this.atoms = new AtomStore(this.sql);
    this.atomReader = new AtomReader(this.sql);
    ctx.blockConcurrencyWhile(async () => {
      const from = this.migrate();
      this.jobs.countCutOff();
      await this.flags.ready(env);
      // Migration 11 queued every item for Vectorize (event day) and the notes for records.
      if (from > 0 && from < 11 && MIGRATIONS.length >= 11 && this.meta("user_id")) await this.jobs.kick(1_000);
      // Migration 18 queued every existing row for the write chain: the alarm chains them in batches.
      if (this.meta("user_id") && this.sql.exec("SELECT 1 FROM chain_pending LIMIT 1").toArray().length) await this.jobs.kick(1_000);
    });
  }

  /** env with flag vars from stem where env leaves them unset (src/flags.ts). Refreshes in the background. */
  flagEnv(): Env {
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

  userId(client: Client): string {
    if (this.wiping) throw new Error("this memory is being deleted");
    const row = this.sql.exec("SELECT value FROM meta WHERE key = 'user_id'").toArray()[0];
    if (row) {
      if (row.value !== client.userId) throw new Error("client does not belong to this memory");
      return String(row.value);
    }
    this.sql.exec("INSERT INTO meta (key, value) VALUES ('user_id', ?)", client.userId);
    return client.userId;
  }

  audit(client: Pick<Client, "id">, action: string, detail?: unknown): void {
    this.sql.exec(
      "INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, ?, ?)",
      Date.now(),
      client.id,
      action,
      detail === undefined ? null : JSON.stringify(detail),
    );
    // Every audited write is chained right here, in the same transaction when the caller has one.
    this.writeChain.chainFlush(CHAIN_FLUSH_BATCH);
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
      this.notes.dropOrphanEntities();
      this.thoughts.dropThoughts();
      return seq;
    });
    await this.jobs.kick();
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
    const near = this.notes.neighbours();
    for (const id of notes) {
      // The vector index filters by scope: write the new scope there too.
      this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
      if (this.notes.isActive(id)) this.notes.linkSimilar(id, now, near);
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
      this.notes.dropOrphanEntities();
      this.thoughts.dropThoughts();
    });
    await this.jobs.kick();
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
    if (this.writes.hidden(client, id)) return { deleted: 0 };
    if (isLoopId(id)) return this.loops.forgetLoop(client, id);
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
          chain = this.writeChain.chainedForget(() => {
            act();
            if (equal === "delete") also = this.dropEqual(client, [String(episode.scope)], now, dropped);
          });
        });
        this.audit(client, "forget.episode", { id, chunks: gone.chunks, notes: dropped.deleted, chain, ...(gone.atoms ? { atoms: gone.atoms } : {}), ...(also.length ? { also: also.length } : {}), ...this.equalLeft(client, equal, dropped) });
        this.notes.dropOrphanEntities(dropped);
        this.thoughts.dropThoughts();
      });
      this.afterDrop(dropped, [id]);
      await this.purge(r2Key);
      await this.jobs.kick();
      return { deleted: gone.chunks + 1 + dropped.deleted + gone.atoms, ...this.equalSaid(client, equal, also), ...this.stillSaid(client, dropped.said), receipt: this.writeChain.deletionNotice(id) };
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
      const chain = this.writeChain.chainedForget(() => {
        this.keepWithheld(() => this.dropNote(target, now, dropped));
        if (equal === "delete") also = this.dropEqual(client, [String(item.scope)], now, dropped);
      });
      this.audit(client, "forget.item", { id, chain, ...(also.length ? { also: also.length } : {}), ...this.equalLeft(client, equal, dropped) });
      this.notes.dropOrphanEntities(dropped);
      this.thoughts.dropThoughts();
    });
    this.afterDrop(dropped);
    await this.jobs.kick();
    const receipt = this.writeChain.deletionNotice(id);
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
      for (const c of chunks) this.notes.dropDerived(c);
      this.notes.dropDerived(id);
      this.sql.exec("DELETE FROM items WHERE episode_id = ?", id);
      this.sql.exec("DELETE FROM episodes WHERE id = ?", id);
      for (const c of chunks) this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('delete', ?, ?)", c, now);
      // The raw copy goes right after the commit; the job repeats the delete if R2 does not answer.
      this.jobs.enqueue("purge", r2Key);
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
      const chain = equal === "delete" ? this.writeChain.chainedForget(() => (also = this.dropEqual(client, [scope], Date.now(), dropped))) : null;
      this.audit(client, "forget.item", { id, ...(also.length ? { chain, also: also.length } : {}), ...this.equalLeft(client, equal, dropped) });
      if (also.length) this.notes.dropOrphanEntities(dropped);
      // A dreamer may have been asked how it relates to others.
      this.thoughts.dropThoughts();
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
    const { near, byMeaning } = await this.search.similarTo(select, listed);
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
        if (o.gone.some((t) => t.kind === "order")) this.orders.bumpOrders();
        this.notes.dropOrphanEntities(o.dropped);
        this.thoughts.dropThoughts();
        return o;
      });
    } catch (e) {
      if (e instanceof RunRefused) return { status: 409, error: e.message };
      throw e;
    }
    this.afterDrop(out.dropped, targets.map((t) => t.id));
    for (const key of out.raw.slice(0, PURGE_NOW)) await this.purge(key);
    await this.jobs.kick();
    return { ...this.deletionDone(hash)!, repeated: false };
  }

  /** The receipt over everything a deletion run deleted, by its hash. */
  async deletionRunReceipt(client: Client, hash: string): Promise<{ receipt: Receipt } | { status: 404 | 409; error: string }> {
    this.requireOwner(client);
    const run = this.deletionEntry(hash);
    if (!run) return { status: 404, error: "no deletion run with this hash" };
    const last = this.lastDeleted(run.chain);
    if (!last) return { status: 404, error: "the write chain has no entries for what this run deleted" };
    const receipt = this.writeChain.deletionReceipt(last);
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
    const days = this.writeChain.recoveryDays();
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
    const chain = this.writeChain.chainedForget(() => this.keepWithheld(act), CHAIN_RUN_BUDGET);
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
    if (!this.ctx.storage.transactionSync(() => this.writeChain.chainCatchUp(CHAIN_RUN_BUDGET))) throw new RunRefused("earlier writes are still being written to the chain; try again in a minute");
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
      return this.blocks.dropBlock(scope!, label ?? "");
    }
    if (kind === "order") {
      this.sql.exec("DELETE FROM order_strikes WHERE order_id = ?", id);
      return this.sql.exec("DELETE FROM orders WHERE id = ? RETURNING id", id).toArray().length > 0;
    }
    this.dropJournalOf(id);
    return this.sql.exec("DELETE FROM loops WHERE id = ? RETURNING id", id).toArray().length > 0;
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
      this.notes.supersede(s.child, String(top.superseded_by), now);
      return false;
    }
    this.sql.exec("UPDATE items SET status = 'active', superseded_by = NULL, valid_to = own_end, own_end = NULL, expired_at = NULL, updated_at = ? WHERE id = ?", now, s.child);
    this.setMeta("rollups_due", "1");
    this.notes.rescore(s.child, now);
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
      this.notes.link(to, String(p.id), "supersedes", 1, ended);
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
      this.notes.rescore(at, now);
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
  dropNote(id: string, now: number, out: Dropped): void {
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
      this.notes.dropDerived(d);
      this.dropJournalOf(d);
    }
    this.dropDigestsIn(this.sql.exec("SELECT DISTINCT scope FROM items WHERE +kind = 'note' AND id IN (SELECT value FROM json_each(?))", gone).toArray().map((r) => String(r.scope)));
    for (const p of earlier) {
      const pid = String(p.id);
      if (next) {
        this.sql.exec("UPDATE items SET superseded_by = ? WHERE id = ?", next, pid);
        this.notes.link(next, pid, "supersedes", 1, now);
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
  afterDrop(dropped: Dropped, skip: string[] = []): void {
    for (const ep of dropped.sources) if (!skip.includes(ep)) this.extraction.rebuildFactKeys(ep);
    if (dropped.revived.length) this.ctx.storage.transactionSync(() => dropped.revived.forEach((r) => this.extraction.refreshFactKeys(r)));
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
    if (was && !suspended) await this.jobs.kick(1_000);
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
  // -------------------------------------------------------------- dreamers

  /** Set while keepWithheld runs. */
  private keeping = false;

  // ------------------------------------------------------------- records

  /**
   * Sleep-time work on Workers AI: decay and importance for every memory,
   * archiving of stale chunks, merging of duplicates the day produced, and a
   * rewrite of the distilled profile and project summaries when their notes changed.
   */
  async reflect(now = Date.now(), ref = "all"): Promise<void> {
    const since = Number(this.meta("last_reflection_at") ?? 0);
    // A run that waited for a thought (dreamers) comes back here from the top. What it finished
    // before is in the job's memo: no step is done twice, a step that was interrupted goes on
    // where it stopped, and the report adds up as in a run that went straight through.
    const memo = this.jobs.memo;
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
    if (this.writes.atomsOn && !("archived" in report)) this.ctx.storage.transactionSync(() => this.atoms.decay(now, IMPORTANCE_LAG));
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
    const repeats = this.notes.repeats(0.95);
    for (const c of byScope(changed)) {
      const row = this.sql.exec("SELECT i.status, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id WHERE i.id = ?", c.id).toArray()[0];
      if (!row || row.status !== "active") continue;
      const rollup = c.origin === "reflection";
      const dup = repeats.of({ id: String(c.id), scope: String(c.scope), content: String(c.content), rollup, vec: decodeVector(row.vec as ArrayBuffer) }, true);
      if (!dup) continue;
      // The older note survives, so ids agents already hold stay valid. Of two rollups the one that names all notes does.
      const [survivor, loser] = !rollup && String(c.id) < dup.id ? [String(c.id), dup.id] : [dup.id, String(c.id)];
      this.ctx.storage.transactionSync(() => this.notes.merge(survivor, loser, now));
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
    if (this.models.modelsOff) {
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
    const near = this.notes.neighbours();
    this.ctx.storage.transactionSync(() => {
      for (const r of byScope(unlinked)) this.notes.linkSimilar(String(r.id), now, near);
    });
    report.linked ??= Number(this.sql.exec("SELECT COUNT(*) AS n FROM links WHERE kind = 'similar'").toArray()[0]?.n ?? 0) - linksBefore;

    // 4. entities for notes that did not come from an episode (remembered, imported, written in the explorer)
    report.tagged ??= this.models.extractionEnabled ? await this.tagNoteEntities() : 0;

    // 4b. fact keys for episodes extracted before keys existed, from the notes derived from them (no model call)
    report.keyed ??= this.extraction.backfillFactKeys();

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
      let held = this.thoughts.pinned(name);
      const active = (ids: string[]) =>
        Number(this.sql.exec("SELECT COUNT(*) AS n FROM items WHERE status = 'active' AND scope = ? AND id IN (SELECT value FROM json_each(?))", scope, JSON.stringify(ids)).toArray()[0]?.n ?? 0) === ids.length;
      if (held && (!active(held.refs.map(([id]) => id)) || this.thoughts.unmoved(held.refs).size !== held.refs.length)) {
        this.thoughts.unpin(name);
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
      const refs: PinRef[] = held ? held.refs : this.models.dreamers === "off" ? [] : this.thoughts.pinRefs(ids);
      let text = "";
      asks++;
      for (const m of [model, fallback]) {
        try {
          text = (await this.thoughts.asked(name, refs, () => this.models.generate(m, prompt, input, 1500), fingerprint)).replace(/<think>[\s\S]*?<\/think>/g, "").trim();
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
    if (this.jobs.run?.by.size) report.model = this.thoughts.author("");
    this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'reflect', ?)", now, SYSTEM_REFLECTION, JSON.stringify(report));

    // 6. dreaming: the next pass once the last one is done (src/dreaming.ts). It goes on from
    // where that one ended, so it reads the notes written since, each with its neighbours.
    // A replayed history (ref "at:...") dreams right away and as of the same time.
    // Otherwise it waits until the person has been away a while (wakeDream).
    if (this.dreamingOn && this.models.extractionEnabled && !this.dreamPending()) {
      const state = this.dreamState();
      if (state.doneAt !== undefined) this.nextDreamPass(state);
      if (ref.startsWith("at:")) this.jobs.enqueue("dream", ref);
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
    const counts = (this.jobs.memo.disputes ??= { newer: 0, older: 0, both: 0, unsure: 0, reopened: 0 }) as Record<DisputeVerdict | "reopened", number>;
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
          const current = this.notes.currentVersion(o.id);
          if (current === id || !live(current)) continue;
          if (current !== o.id) this.notes.link(id, current, "contradicts", o.weight, now);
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
      if (verdict === "newer") this.notes.supersede(older.id, newer.id, now);
      else if (verdict === "older") this.notes.supersede(newer.id, older.id, now, false);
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
    const held = this.thoughts.pinned("settle");
    if (held) {
      const still = this.thoughts.unmoved(held.refs);
      ask.length = 0;
      for (let i = 0; i + 1 < held.refs.length; i += 2) {
        const [a, b] = [held.refs[i]![0], held.refs[i + 1]![0]];
        ask.push(still.has(a) && still.has(b) ? { key: [a, b].sort(byCodeUnit).join("|"), older: side(a), newer: side(b) } : null);
      }
    }

    if (ask.length && this.models.extractionEnabled) {
      const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
      const day = (t: number) => new Date(t).toISOString().slice(0, 10);
      const input = held ? held.user : ask
        .map((p, i) => `Pair ${i}\nOLDER (${day(p!.older.t)}, ${p!.older.trust}): ${p!.older.content.slice(0, 600)}\nNEWER (${day(p!.newer.t)}, ${p!.newer.trust}): ${p!.newer.content.slice(0, 600)}`)
        .join("\n\n");
      const refs = held ? held.refs : this.models.dreamers === "off" ? [] : this.thoughts.pinRefs(ask.flatMap((p) => [p!.older.id, p!.newer.id]));
      try {
        // A short judgement per pair: no thinking, so the flash model answers within the budget.
        const verdicts = await this.thoughts.asked("settle", refs, () => this.models.generateJson(model, DISPUTE_PROMPT, input, (r) => validateVerdicts(r, ask.length), 1000, { reasoning_effort: "none" }));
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
    if (this.models.readsByDreamer && !this.thoughts.viaDreamer("entities")) return 0;
    const model = this.env.EXTRACTION_MODEL ?? DEFAULT_EXTRACTION_MODEL;
    const [cursorAt, cursorId] = (this.meta("entity_cursor") ?? "0|").split("|");
    let at = Number(cursorAt) || 0;
    let lastId = cursorId ?? "";
    // How far a job that waited for a thought already got: five batches a job, however often it runs (see reflect).
    const done = (this.jobs.memo.tagging ??= { batches: 0, tagged: 0 }) as { batches: number; tagged: number };
    for (; done.batches < 5; done.batches++) {
      // A batch that was asked of a dreamer stays that batch (see `asked`): a note remembered since
      // is in the next one. A note that moved since is skipped (null) and not tagged from old text.
      const name = `tag:${done.batches}`;
      const held = this.thoughts.pinned(name);
      let notes: (Row | null)[];
      let last: Row | undefined;
      if (held) {
        const still = this.thoughts.unmoved(held.refs);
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
      const refs = held ? held.refs : this.models.dreamers === "off" ? [] : this.thoughts.pinRefs(notes.map((n) => String(n!.id)));
      let entities: Extraction["entities"][];
      try {
        // Tagging needs no thinking: with reasoning on, the flash model spends the whole budget before it answers.
        entities = await this.thoughts.asked(name, refs, () => this.models.generateJson(model, NOTE_ENTITIES_PROMPT, input, (r) => validateNoteEntities(r, notes.length), 2000, { reasoning_effort: "none" }));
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
          for (const id of this.notes.upsertEntities(entities[i]!, Number(n.t_event)).values()) this.notes.mention(String(n.id), id);
          done.tagged++;
        });
        this.setMeta("entity_cursor", `${at}|${lastId}`);
      });
    }
    return done.tagged;
  }

  // -------------------------------------------------------------- dreaming

  get dreamingOn(): boolean {
    return this.flagEnv().DREAMING === "on";
  }

  dreamPending(): boolean {
    return !!this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'dream' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray()[0];
  }

  dreamState(): DreamState {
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
  nextDreamPass(done: DreamState): void {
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
  dreamLate(ids: string[]): void {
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
  dreamDay(): DreamDay {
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
  openQuestions(): number {
    return this.sql.exec("SELECT * FROM dream_changes WHERE state = 'asked'").toArray().filter((c) => this.askBlocked(c) === null).length;
  }

  /** What the person is shown about dreaming (stats): today's work and cost, and whether it holds back. */
  dreamingStats() {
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
  scheduleIdleDream(): number | null {
    // A paused day holds for a dreamer's work too; the daily limit and the rest only for the instance's own model.
    if (!this.dreamingOn || !this.models.extractionEnabled || this.dreamPending() || this.dreamDay().paused || (!this.thoughts.dreamersTake("dream") && !this.dreamBudgetLeft())) return null;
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
  wakeDream(): void {
    const at = Number(this.meta("dream_wake") ?? 0);
    if (!at || at > Date.now()) return;
    this.sql.exec("DELETE FROM meta WHERE key = 'dream_wake'");
    if (!this.dreamingOn || this.dreamPending()) return;
    const s = this.dreamState();
    if (s.doneAt !== undefined) this.nextDreamPass(s);
    this.jobs.enqueue("dream", "idle");
  }

  /** When the person (or an agent) last wrote or recalled, from the stored rows. */
  lastActivity(): number {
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
  async dream(ref: string): Promise<void> {
    if (!this.dreamingOn || !this.models.extractionEnabled) return;
    const replay = ref.startsWith("at:");
    const now = replay ? Number(ref.slice(3)) : (this.jobs.run?.at ?? Date.now());
    // Someone is using memory right now: look again once they have been away a while. Not when a
    // dreamer does the thinking (it runs on the person's machine because they want it to), nor
    // for a job that already waited: an answer to a prompt that memory has moved on from is never read.
    const patient = ref === "dreamer" || this.jobs.run?.resumed === true || this.thoughts.viaDreamer("dream");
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
    const memo = this.jobs.memo;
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
    const run = this.jobs.run;
    const want = run?.exchange ? run.want : 1;
    if (want > Number(memo.wide ?? 1)) memo.wide = want;
    // A job is DREAM_GROUPS_PER_RUN neighbourhoods for each slot it ever had, so that it does not
    // have to run empty after every sixth answer.
    const cap = DREAM_GROUPS_PER_RUN * (this.thoughts.viaDreamer("dream") ? Number(memo.wide ?? 1) : 1);
    const room = () => Number(this.sql.exec("SELECT COUNT(*) AS n FROM thoughts WHERE job_seq = ? AND state = 'pending'", run?.seq ?? -1).toArray()[0]?.n ?? 0) < want;
    const busy = new Set<string>();
    const cover = (group: DreamNote[], on: boolean) => {
      for (const n of group) for (const id of [n.id, ...(n.rollupOf ?? [])]) on ? busy.add(id) : busy.delete(id);
    };
    const flying: DreamFlight[] = [];
    // Not read after all: its notes count as unseen and its seed is first in line, behind a seed
    // that waits for its retry.
    const giveBack = (f: DreamFlight, at = lateIds.indexOf(state.retry?.id ?? "") + 1) => {
      this.thoughts.unpin(`dream:${f.id}`);
      for (const id of f.seen) visited.delete(id);
      if (!lateIds.includes(f.id)) lateIds.splice(at, 0, f.id);
    };
    const open: (DreamFlight & { held: { user: string; refs: PinRef[] } })[] = [];
    let given = 0;
    for (const f of state.flying ?? []) {
      // A neighbourhood that was asked of a dreamer stays as it was asked (see `asked`): a note
      // written since that would now be part of it is read with a later seed. When one of its
      // notes moved, the plan is about text that is gone, and the neighbourhood is asked again.
      const held = this.thoughts.pinned(`dream:${f.id}`);
      if (held && this.thoughts.unmoved(held.refs).size === held.refs.length) {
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
      const ok = (await this.outbox.drainOutbox(this.meta("user_id")!)) === "ok";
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
            this.models.embeddingModel,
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
        if (near.length && (this.dreamDay().paused || (!this.thoughts.viaDreamer("dream") && !this.takeDreamBudget()))) {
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
      const cost = { ...this.models.spent };
      try {
        const input = flight ? flight.held.user : dreamInput(group);
        const refs = flight ? flight.held.refs : this.models.dreamers === "off" ? [] : this.thoughts.pinRefs(group.map((n) => n.id));
        plan = await this.thoughts.asked(name, refs, () => this.models.generateJson(model, DREAM_PROMPT, input, (r) => planDream(r, group), 2000, { reasoning_effort: "none" }));
        this.thoughts.unpin(name);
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
        this.thoughts.unpin(name);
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
      report.asked = (report.asked ?? 0) + this.askPerson(plan.ask, scope, this.thoughts.author(model), now);
      this.sql.exec("UPDATE items SET dreamed_at = ? WHERE id IN (SELECT value FROM json_each(?))", Date.now(), JSON.stringify(group.filter((n) => !n.rollupOf).map((n) => n.id)));
      report.groups++;
      report.rejected += plan.rejected.length;
      // Also when nothing else was proposed: what the guards turn down is how a misbehaving model shows.
      if (plan.rejected.length) {
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.rejected', ?)", now, SYSTEM_DREAMING, JSON.stringify(plan.rejected.slice(0, 20)));
      }
      const done = planSize(plan) === 0 ? { merged: 0, superseded: 0, rewritten: 0, kinds: 0, rollups: 0, again: [] } : this.applyDream(plan, group.map((n) => n.id), scope, this.thoughts.author(model), now);
      const applied = done.merged + done.superseded + done.rewritten + done.kinds + done.rollups;
      // The day's account, and the two brakes dreaming puts on itself.
      const today = this.dreamDay();
      today.groups++;
      today.changes += applied;
      today.rejected += plan.rejected.length;
      today.in += this.models.spent.in - cost.in;
      today.out += this.models.spent.out - cost.out;
      report.tokens_in = (report.tokens_in ?? 0) + this.models.spent.in - cost.in;
      report.tokens_out = (report.tokens_out ?? 0) + this.models.spent.out - cost.out;
      // Old notes that need nothing: after DREAM_DRY of them in a row the instance's own model
      // reads no more old notes today. A dreamer's thinking is the person's own and goes on.
      if (review && !this.thoughts.viaDreamer("dream")) {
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
        this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream.paused', ?)", now, SYSTEM_DREAMING, JSON.stringify({ rejected: today.rejected, changes: today.changes, model: this.thoughts.author(model) }));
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
    if (report.seeds) this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'dream', ?)", now, SYSTEM_DREAMING, JSON.stringify({ ...report, ...(this.jobs.run?.by.size ? { model: this.thoughts.author("") } : {}), run: this.jobs.run?.seq ?? null }));
    // A dreamer's exchange drains the outbox before each job, so its next run need not wait for the alarm.
    if (!report.done && !report.budget) this.jobs.enqueue("dream", ref, retryIn ?? (replay || ref === "dreamer" || run?.exchange ? 0 : 1_000));
  }

  /** A note as a seed of the walk, if it is still an active note with an embedding and not a rollup. */
  private dreamSeed(id: string): Record<string, SqlStorageValue> | undefined {
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.created_at, i.dreamed_at, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.id = ? AND i.kind = 'note' AND i.status = 'active' AND NOT ${FOREIGN}
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up')`,
        this.models.embeddingModel,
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
  dreamReviewSeed(): Record<string, SqlStorageValue> | undefined {
    const days = Number(this.env.DREAM_REVIEW_DAYS ?? DREAM_REVIEW_DAYS);
    if (!Number.isFinite(days) || days <= 0 || (this.dreamDay().rest && !this.thoughts.dreamersTake("dream"))) return undefined;
    return this.sql
      .exec(
        `SELECT i.id, i.scope, i.created_at, i.dreamed_at, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?1
         WHERE i.kind = 'note' AND i.status = 'active' AND NOT ${FOREIGN} AND (i.dreamed_at IS NULL OR i.dreamed_at <= ?2)
           AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up')
         ORDER BY EXISTS (SELECT 1 FROM links c WHERE c.kind = 'contradicts' AND (c.src = i.id OR c.dst = i.id)) DESC,
                  COALESCE(i.last_accessed, 0) > COALESCE(i.dreamed_at, 0) DESC,
                  COALESCE(i.dreamed_at, 0), i.importance DESC, i.rowid
         LIMIT 1`,
        this.models.embeddingModel,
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
        this.models.embeddingModel,
        scope,
        MAX_CANDIDATES,
      )
      .toArray()
      .map((r) => ({ id: String(r.id), vec: decodeVector(r.vec as ArrayBuffer) }));
  }

  private countIn(scope: string, ids: string[]): number {
    return Number(this.sql.exec("SELECT COUNT(*) AS n FROM items WHERE scope = ? AND id IN (SELECT value FROM json_each(?))", scope, JSON.stringify(ids)).toArray()[0]?.n ?? 0);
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
            now, this.jobs.run?.seq ?? null, action, note, other, scope, why ?? null, model, JSON.stringify(detail), JSON.stringify([...new Set([note, ...(other ? [other] : []), ...refs])]),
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
          if (!this.notes.isActive(m.keep) || !this.notes.isActive(loser)) continue;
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
          this.notes.merge(m.keep, loser, now);
          const after = this.sql.exec("SELECT trust FROM items WHERE id = ?", m.keep).toArray()[0]!;
          const change = journal("merge", loser, m.keep, m.why, { trust: [kept.trust, after.trust], mentions, links, ...(reasons.length ? { reasons } : {}) }, []);
          log("dream.merge", { keep: m.keep, drop: loser, change });
          done.merged++;
        }
      }
      for (const s of plan.supersede) {
        if (!this.notes.isActive(s.old) || !this.notes.isActive(s.new)) continue;
        const was = this.sql.exec("SELECT valid_to, expired_at FROM items WHERE id = ?", s.old).toArray()[0]!;
        this.notes.supersede(s.old, s.new, now);
        const change = journal("supersede", s.old, s.new, s.why, { valid_to: was.valid_to ?? null, expired_at: was.expired_at ?? null }, []);
        log("dream.supersede", { old: s.old, new: s.new, change });
        done.superseded++;
      }
      for (const w of plan.rewrite) {
        if (!this.notes.isActive(w.id)) continue;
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
        this.notes.link(w.id, before, "reworded_from", 1, now);
        this.sql.exec("UPDATE items SET content = ?, updated_at = ?, known_from = ? WHERE id = ?", w.content, now, now, w.id);
        // New wording, new embedding: the outbox embeds it again and updates the index.
        this.sql.exec("DELETE FROM embeddings WHERE item_id = ?", w.id);
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", w.id, now);
        this.extraction.refreshFactKeys(w.id);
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
          done.again.push(...u.members.map((id) => this.notes.currentVersion(id)).filter((id) => this.notes.isActive(id)));
          log("dream.rejected", ["rollup: lists a note that was just replaced"]);
          continue;
        }
        // Written from a list that was taken out of use while the model was thinking (settleRollups).
        if (u.replaces.some((id) => !this.notes.isActive(id))) {
          log("dream.rejected", ["rollup: written from one that is no longer in use"]);
          continue;
        }
        // Members merged a moment ago are listed by the note they were merged into.
        const members = [...new Set(u.members.map((id) => this.notes.currentVersion(id)))].filter((id) => this.notes.isActive(id));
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
        for (const m of members) this.notes.link(id, m, "rolls_up", 1, now);
        placeSummaries(this.sql, id);
        for (const old of replaces) this.notes.supersede(old, id, now, false);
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
  settleRollups(): string[] {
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
        for (const other of instead) this.notes.supersede(other, id, now, false);
        this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('upsert', ?, ?)", id, now);
        log("dream.restore", { id, instead });
      }
      this.setMeta("rollups_due", "0");
    });
    return [...again];
  }

  /** Has the walk read these notes next, also when it read them in this pass already. */
  readAgain(ids: string[]): void {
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
    this.notes.dropDerived(r);
    this.sql.exec("DELETE FROM items WHERE id = ?", r);
    this.sql.exec("INSERT INTO outbox (op, item_id, created_at) VALUES ('delete', ?, ?)", r, now);
  }

  // -------------------------------------------------------- dream journal

  /** Journal rows that name a forgotten item go with it: a reason may quote the note. */
  dropJournalOf(id: string): void {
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
    return this.dreamingOn && this.writes.atomsOn;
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
  relateSafely(): number | null {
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
          now, this.jobs.run?.seq ?? null, p.from, p.to, scope, p.why, model, JSON.stringify({ rel: p.rel }), JSON.stringify([p.from, p.to]),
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
  startRelate(exam: ExamResult): boolean {
    if (!exam.classes.dream || !this.relating || this.dreamDay().paused) return false;
    if (this.sql.exec("SELECT 1 FROM jobs WHERE kind = 'relate' AND attempts < ? LIMIT 1", MAX_JOB_ATTEMPTS).toArray().length) return false;
    const relations = new AtomRelations(this.sql);
    const state = this.relateState();
    const from = state.asked;
    for (let i = 0; i < RELATE_SEEDS; i++) {
      const seed = relations.seed(state.asked, this.models.embeddingModel, state.seen);
      if (!seed) break;
      state.asked = seed.seq;
      const ids = relations.group(seed, this.models.embeddingModel);
      if (ids.length < 2) continue;
      state.seen = [...state.seen, ...ids].slice(-RELATE_SEEN);
      this.setMeta("relate_state", JSON.stringify(state));
      this.jobs.enqueue("relate", seed.scope, 0, { ids, tries: 0 });
      return true;
    }
    // Through, for now: the groups that got no answer have their turn.
    const due = state.asked === from ? state.again?.find((g) => g.at <= Date.now()) : undefined;
    if (due) {
      this.setMeta("relate_state", JSON.stringify({ ...state, again: state.again!.filter((g) => g !== due) }));
      this.jobs.enqueue("relate", due.scope, 0, { ids: due.ids, tries: due.tries });
      return true;
    }
    if (state.asked > from) this.setMeta("relate_state", JSON.stringify(state));
    // Alone so far. The next exchange looks on: comparing vectors is all CPU, and the clock that ends an exchange stands still meanwhile.
    return false;
  }

  /** One group of claims, answered by a dreamer. Without an answer the group is asked about again another day, after the others. */
  async relateByDreamer(scope: string): Promise<void> {
    const run = this.jobs.run!;
    const { ids, tries } = run.memo as { ids: string[]; tries: number };
    let answer: string | null = null;
    let claims: Claim[] = [];
    if (this.relating && !run.own) {
      claims = new AtomRelations(this.sql).current(ids, scope);
      if (claims.length < 2) return;
      try {
        answer = await this.thoughts.think(RELATE_PROMPT, relateInput(claims), RELATE_TOKENS, { json: true, thinking: false, temperature: 0 });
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
      const model = this.thoughts.author("");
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
            now, this.jobs.run?.seq ?? null, a.action, note, other, scope, a.why ?? null, model,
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
      this.jobs.queueRecords();
      await this.jobs.kick();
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
  reasonIds(client: Client, ids: string[], decision?: string): string[] {
    if (ids.length > MAX_REASONS) throw new Error(`reasons must be at most ${MAX_REASONS} notes`);
    const out = new Set<string>();
    for (const given of ids) {
      // Recall hands out the atom in place of the note it speaks for: the reason is that note.
      const id = this.notes.mergedInto(isAtomId(given) ? (this.atoms.noteOf(given) ?? given) : given);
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
  givenNotes(client: Client, track: Tracked, scope: string, decision: string, now: number): { id: string; content: string }[] {
    const terms = keywordTerms(decision);
    const walls = this.projectWalls.walls();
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
        if (gone.has(r) || gone.has(this.notes.latest(r))) this.sql.exec("DELETE FROM links WHERE src = ? AND dst = ? AND kind = 'supports'", r, id);
      }
      for (const r of next) if (!gone.has(this.notes.latest(r))) this.notes.link(r, id, "supports", 1, now);
      this.askAboutReasons(id, now);
      this.audit(client, "reasons.set", { id, reasons: next });
    });
    return { id, reasons: this.reasonsOf(id).map((r) => r.id).filter((r) => can(client, "read", this.notes.scopeOf(r) ?? "")) };
  }

  /** What a decision rests on, in the order it was given. */
  reasonsOf(decision: string): { id: string; replaced: boolean }[] {
    return this.sql
      .exec("SELECT l.src, i.status FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND l.kind = 'supports' ORDER BY l.created_at, l.rowid", decision)
      .toArray()
      .map((r) => ({ id: String(r.src), replaced: r.status === "superseded" }));
  }

  /** What the explorer shows on a decision: its reasons and the open questions about them. */
  decisionCard(client: Client, id: string, decision: boolean) {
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
        return n && { ...n, earlier: r.replaced && held.some((x) => x.id === this.notes.latest(r.id)) };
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
  notePath(client: Client, id: string) {
    if (!this.writes.atomsOn) return {};
    const reasons = this.reasonsOf(id).map((r) => r.id);
    return { path: atomPath(this.sql, [id, ...this.atoms.ofNotes([id])], (s) => can(client, "read", s), [...reasons, ...this.atoms.ofNotes(reasons)]) };
  }

  /** What the journal knows about how this note changed: answers to a changed reason, for the old and the new decision, and what dreaming replaced it for. Oldest first. */
  trail(client: Client, id: string) {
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
    const projects = this.explorer.scopes(client).filter((s) => s.startsWith("project:"));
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
      this.writes.insertNote(client, made, { scope, content, kind: "note", trust: "user_explicit" }, now);
      if (kind === "why") {
        this.notes.link(made, ref, "supports", 1, now);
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
    await this.jobs.kick();
    return { settled: true, note: made };
  }

  /** Replaced reasons of a decision whose current version is not a reason of it: these need an answer, one per current version. */
  private changedReasons(decision: string): { was: string; now: string }[] {
    const reasons = this.reasonsOf(decision);
    const known = new Set([decision, ...reasons.map((r) => r.id)]);
    const out: { was: string; now: string }[] = [];
    // Newest first: after a Keep the version it was kept with is the one that changed, not the first one.
    for (const r of reasons.reverse()) {
      if (!r.replaced) continue;
      const now = this.notes.latest(r.id);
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
  reasonReadable(client: Client, c: Record<string, SqlStorageValue>): boolean {
    if (c.action !== "reason") return true;
    const { scopes = [] } = JSON.parse(String(c.detail)) as { scopes?: string[] };
    if (!scopes.every((s) => can(client, "read", s))) return false;
    return (JSON.parse(String(c.refs)) as string[]).every((id) => {
      const scope = this.notes.scopeOf(id);
      return scope === null || can(client, "read", scope);
    });
  }

  /**
   * Brings the questions about one decision in line with its reasons, inside the caller's
   * transaction: asks what is new, closes what no longer stands, and opens a closed question again
   * when an undo brought its cause back.
   */
  askAboutReasons(decision: string, now: number): void {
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
          now, decision, changed?.now ?? null, this.notes.scopeOf(decision) ?? "",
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
  reasonsTouched(ids: string[], now: number): void {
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
  forgottenQuestion(decision: string): { seq: number; scopes: string[] } | null {
    const c = this.sql.exec("SELECT seq, detail FROM dream_changes WHERE note = ? AND action = 'reason' AND other IS NULL AND state = 'asked'", decision).toArray()[0];
    return c ? { seq: Number(c.seq), scopes: (JSON.parse(String(c.detail)) as { scopes?: string[] }).scopes ?? [] } : null;
  }

  /** Asks about forgotten reasons, or adds them to the question that is already open. */
  askAboutForgotten(decision: string, scopes: Iterable<string>, now: number): void {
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
        if (c.other != null) this.notes.link(String(c.other), old, "supports", 1, now);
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
      this.writes.replaceNote(client, old, id, content, now);
    });
    this.jobs.queueRecords();
    await this.jobs.kick();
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
    if (c.action === "import") return this.imports.takeBackImport(client, seq, String(c.scope));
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
        this.notes.rescore(note, now);
        this.extraction.refreshFactKeys(note);
        this.extraction.refreshFactKeys(other);
        index(note);
      } else if (c.action === "supersede") {
        this.sql.exec(
          "UPDATE items SET status = 'active', superseded_by = NULL, valid_to = ?, own_end = NULL, expired_at = ?, updated_at = ? WHERE id = ?",
          d.valid_to ?? null, d.expired_at ?? null, now, note,
        );
        this.sql.exec("DELETE FROM links WHERE src = ? AND dst = ? AND kind = 'supersedes'", other, note);
        this.setMeta("rollups_due", "1");
        this.extraction.refreshFactKeys(note);
        index(note);
      } else if (c.action === "rewrite") {
        // The earlier wording is the note's text again, and its kept copy goes. The journal keeps
        // the wording that was taken back, so the row still shows both; forget deletes it with the note.
        const reworded = String(this.sql.exec("SELECT content FROM items WHERE id = ?", note).toArray()[0]!.content);
        this.sql.exec("UPDATE dream_changes SET detail = ? WHERE seq = ?", JSON.stringify({ ...d, reworded }), seq);
        this.sql.exec("UPDATE items SET (content, known_from) = (SELECT content, known_from FROM items WHERE id = ?), updated_at = ? WHERE id = ?", other, now, note);
        this.notes.dropDerived(other);
        this.sql.exec("DELETE FROM items WHERE id = ?", other);
        this.sql.exec("DELETE FROM embeddings WHERE item_id = ?", note);
        this.extraction.refreshFactKeys(note);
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
    this.jobs.queueRecords();
    await this.jobs.kick();
    return { undone: true };
  }

  // ---------------------------------------------------------------- deletion

  get wiping(): boolean {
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
  async wipeStep(): Promise<void> {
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
  keepWithheld(write: () => void): void {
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

  meta(key: string): string | null {
    const row = this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? String(row.value) : null;
  }

  setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  // ---------------------------------------------------------------- WriteChain (src/memory/write-chain.ts)

  receipt(client: Client, id: string): Promise<{ receipt: Receipt } | { status: 404 | 409; error: string }> {
    return this.writeChain.receipt(client, id);
  }

  chainStatus(client: Client) {
    return this.writeChain.chainStatus(client);
  }

  chainVerify(client: Client) {
    return this.writeChain.chainVerify(client);
  }

  // ---------------------------------------------------------------- Jobs (src/memory/jobs.ts)

  requestReflection(client?: Client, at?: number): Promise<{ scheduled: boolean }> {
    return this.jobs.requestReflection(client, at);
  }

  alarm(): Promise<void> {
    return this.jobs.alarm();
  }

  // ---------------------------------------------------------------- HandedVectors (src/memory/vectors.ts)

  vectorTicket(client: Client, scope: string): Promise<{ ticket: string; waiting: number } | null> {
    return this.handedVectors.vectorTicket(client, scope);
  }

  handVectors(client: Client, req: VectorsRequest, ticket?: string): Promise<VectorsResponse | null> {
    return this.handedVectors.handVectors(client, req, ticket);
  }

  // ---------------------------------------------------------------- Exchange (src/memory/exchange.ts)

  exchange(client: Client, req: ExchangeRequest): Promise<ExchangeResponse> {
    return this.exchanges.exchange(client, req);
  }

  // ---------------------------------------------------------------- Backfill (src/memory/backfill.ts)

  removeBackfill(client: Client): Promise<{ removed: number; kept: number }> {
    return this.backfill.removeBackfill(client);
  }

  // ---------------------------------------------------------------- Writes (src/memory/writes.ts)

  addEpisode(
    client: Client,
    input: EpisodeInput,
  ): Promise<{ id: string; chunks: number; scope?: string; wanted?: string; waitsUntil?: string; unread?: true; skipped?: "off" | "short"; dreamer?: true; handed?: HandedIn }> {
    return this.writes.addEpisode(client, input);
  }

  readFacts(client: Client, id: string, facts: HandedFact[], track?: Tracked): Promise<{ scope: string; handed: HandedIn } | "read" | null> {
    return this.writes.readFacts(client, id, facts, track);
  }

  addNote(
    client: Client,
    input: NoteInput,
  ): Promise<{ id: string; scope?: string; heldFor?: string; given?: { id: string; content: string }[]; ignored?: string[]; relation?: Relation; unknown?: string; close?: CloseNotes[] }> {
    return this.writes.addNote(client, input);
  }

  recordAtoms(client: Client, input: RecordAtomsInput): Promise<RecordAtomsResult> {
    return this.writes.recordAtoms(client, input);
  }

  confirm(client: Client, id: string): Promise<MemoryItem | null> {
    return this.writes.confirm(client, id);
  }

  revise(client: Client, id: string, content: string): Promise<{ revised: true; note: string } | { revised: false; why: string } | null> {
    return this.writes.revise(client, id, content);
  }

  // ---------------------------------------------------------------- Imports (src/memory/imports.ts)

  importNotes(
    client: Client,
    input: { scope: string; notes: string[]; kind?: NoteKind; trust?: Trust; source?: string; track?: Tracked },
  ): Promise<{ added: number; skipped: number; ids: string[]; scope?: string; heldFor?: string }> {
    return this.imports.importNotes(client, input);
  }

  importFiles(
    client: Client,
    input: { scope: string; name: string; files: { path: string; content: string; modified?: number }[]; change?: number },
  ): Promise<
    | { change: number | null; added: number; skipped: number; waiting: number; files: { path: string; added: number; skipped: number; unchanged?: true }[] }
    | { error: string }
  > {
    return this.imports.importFiles(client, input);
  }

  knownMemories(client: Client, scope: string, texts: string[]): number[] {
    return this.imports.knownMemories(client, scope, texts);
  }

  importMemories(
    client: Client,
    input: { scope: string; from: Assistant; entries: ListedMemory[]; confirmed: boolean },
  ): Promise<{ change: number | null; added: number; skipped: number; waiting: number }> {
    return this.imports.importMemories(client, input);
  }

  // ---------------------------------------------------------------- Blocks (src/memory/blocks.ts)

  putBlock(client: Client, input: { scope: string; label: string; value: string; description?: string; charLimit?: number; ifVersion?: number }): Promise<Block> {
    return this.blocks.putBlock(client, input);
  }

  deleteBlock(client: Client, scope: string, label: string): boolean {
    return this.blocks.deleteBlock(client, scope, label);
  }

  blockVersions(client: Client, scopes: string[], label: string): Omit<Block, "charLimit">[] {
    return this.blocks.blockVersions(client, scopes, label);
  }

  listBlocks(client: Client, scopes: string[]): Block[] {
    return this.blocks.listBlocks(client, scopes);
  }

  // ---------------------------------------------------------------- Search (src/memory/search.ts)

  recall(client: Client, input: RecallInput): Promise<RecallResult> {
    return this.search.recall(client, input);
  }

  // ---------------------------------------------------------------- Briefing (src/memory/briefing.ts)

  context(
    client: Client,
    requested: string[],
    budgetTokens?: number,
    opts?: { track?: Tracked; project?: string },
  ): { text: string; blocks: Block[]; notes: MemoryItem[]; version: string; notices?: string[]; conversation?: string; corrections?: string[] } {
    return this.briefing.context(client, requested, budgetTokens, opts);
  }

  // ---------------------------------------------------------------- ProjectWalls (src/memory/walls.ts)

  walls(): Walls {
    return this.projectWalls.walls();
  }

  listWalls(client: Client): { name: string; scopes: string[] }[] {
    return this.projectWalls.listWalls(client);
  }

  setWall(client: Client, name: string, scopes: string[]): { name: string; scopes: string[] } {
    return this.projectWalls.setWall(client, name, scopes);
  }

  listHeld(client: Client) {
    return this.projectWalls.listHeld(client);
  }

  decideHeld(client: Client, id: number, decision: "release" | "dismiss"): Promise<{ id: number; itemId: string; scope: string } | null> {
    return this.projectWalls.decideHeld(client, id, decision);
  }

  // ---------------------------------------------------------------- Records (src/memory/records.ts)

  queryRecords(
    client: Client,
    input: { scopes: string[]; named?: string[]; category?: string; query?: string; type?: RecordType; from?: number; to?: number; op?: RecordOp; limit?: number; track?: Tracked },
  ): Promise<{ labels: string[]; rows: RecordRow[]; total: number; sums?: RecordSums; notices?: string[] }> {
    return this.records.queryRecords(client, input);
  }

  // ---------------------------------------------------------------- Explorer (src/memory/explorer.ts)

  listEpisodes(client: Client, scopes: string[], cursor?: number, limit?: number) {
    return this.explorer.listEpisodes(client, scopes, cursor, limit);
  }

  getEpisode(client: Client, id: string) {
    return this.explorer.getEpisode(client, id);
  }

  stats(client: Client) {
    return this.explorer.stats(client);
  }

  scopeStats(client: Client) {
    return this.explorer.scopeStats(client);
  }

  graph(client: Client, scopes: string[], limit?: number, at?: MapTime): { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
    return this.explorer.graph(client, scopes, limit, at);
  }

  map(client: Client, scopes: string[], at?: MapTime) {
    return this.explorer.map(client, scopes, at);
  }

  mapLines(client: Client, scopes: string[], at?: MapTime) {
    return this.explorer.mapLines(client, scopes, at);
  }

  mapPlace(client: Client, scopes: string[], sites: Record<string, unknown>): number {
    return this.explorer.mapPlace(client, scopes, sites);
  }

  mapDistrict(client: Client, scope: string, limit?: number, at?: MapTime) {
    return this.explorer.mapDistrict(client, scope, limit, at);
  }

  mapNodes(client: Client, scopes: string[], ids: string[], at?: MapTime) {
    return this.explorer.mapNodes(client, scopes, ids, at);
  }

  mapNotes(client: Client, scopes: string[], cell: string, cursor?: string, limit?: number, at?: MapTime) {
    return this.explorer.mapNotes(client, scopes, cell, cursor, limit, at);
  }

  mapFields(client: Client, scopes: string[], field?: string) {
    return this.explorer.mapFields(client, scopes, field);
  }

  mapClaims(client: Client, scope: string, topic: string, field: string, value: string) {
    return this.explorer.mapClaims(client, scope, topic, field, value);
  }

  mapLocate(client: Client, scopes: string[], id: string) {
    return this.explorer.mapLocate(client, scopes, id);
  }

  detail(client: Client, id: string) {
    return this.explorer.detail(client, id);
  }

  scopes(client: Client): string[] {
    return this.explorer.scopes(client);
  }

  activity(client: Client, limit?: number) {
    return this.explorer.activity(client, limit);
  }

  starts(client: Client, from: number) {
    return this.explorer.starts(client, from);
  }

  givenAt(client: Client, by: string, at: number) {
    return this.explorer.givenAt(client, by, at);
  }

  // ---------------------------------------------------------------- Export (src/memory/export.ts)

  exportPage(client: Client, after?: string, limit?: number) {
    return this.exports.exportPage(client, after, limit);
  }

  exportSection(client: Client, section: ExportSection, after?: string, limit?: number) {
    return this.exports.exportSection(client, section, after, limit);
  }

  // ---------------------------------------------------------------- Orders (src/memory/orders.ts)

  listOrders(client: Client, scopes: string[] | null, track?: Tracked): { version: string; orders: (Order & { strikes: number })[]; notices?: string[] } {
    return this.orders.listOrders(client, scopes, track);
  }

  addOrder(client: Client, input: { scope: string; rule: unknown; state?: OrderState }): Order {
    return this.orders.addOrder(client, input);
  }

  setOrderState(client: Client, id: string, state: "active" | "disabled"): Order | null {
    return this.orders.setOrderState(client, id, state);
  }

  deleteOrder(client: Client, id: string): { deleted: number } {
    return this.orders.deleteOrder(client, id);
  }

  checkToolCall(client: Client, scopes: string[], call: ToolCall, session?: string, track?: Tracked): Decision | null {
    return this.orders.checkToolCall(client, scopes, call, session, track);
  }

  listStrikes(client: Client, limit?: number) {
    return this.orders.listStrikes(client, limit);
  }

  // ---------------------------------------------------------------- Loops (src/memory/loops.ts)

  openLoop(client: Client, input: { scope: string; content: string; dueAt?: number; track?: Tracked }): { id: string; scope: string; dueAt: string | null } {
    return this.loops.openLoop(client, input);
  }

  closeLoop(client: Client, id: string, outcome?: string): { id: string; scope: string } | null {
    return this.loops.closeLoop(client, id, outcome);
  }
}
