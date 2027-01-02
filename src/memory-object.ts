// SPDX-License-Identifier: MIT
//
// MemoryObject: one Durable Object per human. It is the single writer for all
// of that person's memory, whichever agent or provider the write comes from.

import { FlagCache } from "./flags";
import { DurableObject } from "cloudflare:workers";
import { withEndpoint } from "./endpoint";
import type { Env } from "./env";
import { MIGRATIONS } from "./schema";
import { AtomStore } from "./atom-store";
import type { DryRun, RunResult, Selection, Target } from "./deletion";
import type { ForgetEqual, Leftovers } from "./forget";
import { AtomReader } from "./atom-read";
import type { GuestPass, GuestRequest } from "./guest";
import type { GuestWrite, WalkCounts, WalkRecord, Written } from "./walk";
import type { Receipt } from "./receipts";
import type { MapTime } from "./as-of";
import type { HandedFact } from "./handed";
import type { Decision, Order, OrderState, ToolCall } from "./orders";
import type { Tracked, Walls } from "./walls";
import type { Client } from "./scopes";
import type { Assistant, ListedMemory } from "./importers";
import type { AdminActor } from "./admins";
import type { ExchangeRequest, ExchangeResponse } from "./thoughts";
import type { FindingKind } from "./checklist";
import type { RecordOp, RecordRow, RecordSums, RecordType } from "./records";
import type { Relation } from "./intel";
import type { VectorsRequest, VectorsResponse } from "./vectors";
import type {
  Block,
  CloseNotes,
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
import { CHAIN_FLUSH_BATCH } from "./memory/shared";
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
import { Forgetting } from "./memory/forget";
import { DeletionRuns } from "./memory/deletion";
import { Moves } from "./memory/move";
import { Wipe } from "./memory/wipe";
import { Reflection } from "./memory/reflection";
import { Dreaming } from "./memory/dreaming";
import { Rollups } from "./memory/rollups";
import { Relations } from "./memory/relations";
import { Journal } from "./memory/journal";
import { Reasons } from "./memory/reasons";
import { Findings } from "./memory/findings";
import { Explorer } from "./memory/explorer";
import { Export } from "./memory/export";
import { Orders } from "./memory/orders";
import { Loops } from "./memory/loops";
import { Guests } from "./memory/guests";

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
export { WIPE_BATCH } from "./memory/wipe";
export { DREAM_LATE } from "./memory/dreaming";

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
  readonly forgetting = new Forgetting(this, this.ctx, this.env);
  readonly deletionRuns = new DeletionRuns(this, this.ctx, this.env);
  readonly moves = new Moves(this, this.ctx, this.env);
  readonly wiper = new Wipe(this, this.ctx, this.env);
  readonly reflection = new Reflection(this, this.ctx, this.env);
  readonly dreaming = new Dreaming(this, this.ctx, this.env);
  readonly rollups = new Rollups(this, this.ctx, this.env);
  readonly relations = new Relations(this, this.ctx, this.env);
  readonly journal = new Journal(this, this.ctx, this.env);
  readonly reasons = new Reasons(this, this.ctx, this.env);
  readonly findings = new Findings(this, this.ctx, this.env);
  readonly explorer = new Explorer(this, this.ctx, this.env);
  readonly exports = new Export(this, this.ctx, this.env);
  readonly orders = new Orders(this, this.ctx, this.env);
  readonly loops = new Loops(this, this.ctx, this.env);
  readonly guests = new Guests(this, this.ctx, this.env);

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
    if (this.wiper.wiping) throw new Error("this memory is being deleted");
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

  /**
   * Ties a new memory to its person before any agent or page touches it, and pauses (suspended) or resumes
   * its background work. Called from src/people.ts when stem adds, removes or restores a person.
   */
  async provision(userId: string, suspended = false): Promise<{ userId: string; suspended: boolean }> {
    const owner = this.meta("user_id");
    if (owner && owner !== userId) throw new Error("this memory belongs to another person");
    // A memory that is being deleted stays paused, whatever stem says about the person meanwhile.
    if (this.wiper.wiping) return { userId, suspended: true };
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

  // ---------------------------------------------------------------- Forgetting (src/memory/forget.ts)

  forget(client: Client, id: string, equal?: ForgetEqual): Promise<Forgotten> {
    return this.forgetting.forget(client, id, equal);
  }

  forgetLeftovers(client: Client): Leftovers {
    return this.forgetting.forgetLeftovers(client);
  }

  // ---------------------------------------------------------------- DeletionRuns (src/memory/deletion.ts)

  deletionPreview(client: Client, select: Selection, equal?: ForgetEqual, texts?: boolean, limit?: number): Promise<DryRun | { status: 409; error: string }> {
    return this.deletionRuns.deletionPreview(client, select, equal, texts, limit);
  }

  deletionRun(client: Client, targets: Target[], equal: ForgetEqual, hash: string): Promise<RunResult | { status: 409; error: string }> {
    return this.deletionRuns.deletionRun(client, targets, equal, hash);
  }

  deletionRunReceipt(client: Client, hash: string): Promise<{ receipt: Receipt } | { status: 404 | 409; error: string }> {
    return this.deletionRuns.deletionRunReceipt(client, hash);
  }

  // ---------------------------------------------------------------- Moves (src/memory/move.ts)

  previewMove(client: Client, id: string) {
    return this.moves.previewMove(client, id);
  }

  moveToProfile(client: Client, id: string) {
    return this.moves.moveToProfile(client, id);
  }

  // ---------------------------------------------------------------- Wipe (src/memory/wipe.ts)

  wipePreview(userId: string) {
    return this.wiper.wipePreview(userId);
  }

  startWipe(userId: string, by: AdminActor) {
    return this.wiper.startWipe(userId, by);
  }

  wipeProgress() {
    return this.wiper.wipeProgress();
  }

  // ---------------------------------------------------------------- Journal (src/memory/journal.ts)

  answerDream(client: Client, seq: number, apply: boolean): Promise<{ answered: true; change?: number } | { answered: false; why: string } | null> {
    return this.journal.answerDream(client, seq, apply);
  }

  dreams(client: Client, limit?: number, before?: number) {
    return this.journal.dreams(client, limit, before);
  }

  questions(client: Client) {
    return this.journal.questions(client);
  }

  undoDream(client: Client, seq: number): Promise<{ undone: true } | { undone: false; why: string } | { undone: false; left: number } | null> {
    return this.journal.undoDream(client, seq);
  }

  // ---------------------------------------------------------------- Reasons (src/memory/reasons.ts)

  setReasons(client: Client, id: string, reasons: string[]): { id: string; reasons: string[] } | null {
    return this.reasons.setReasons(client, id, reasons);
  }

  answerReason(client: Client, seq: number, input: ReasonAnswer): Promise<{ answered: true; note: string } | { answered: false; why: string } | null> {
    return this.reasons.answerReason(client, seq, input);
  }

  // ---------------------------------------------------------------- Findings (src/memory/findings.ts)

  checklist(client: Client, scope?: string, limit?: number) {
    return this.findings.checklist(client, scope, limit);
  }

  settleFinding(client: Client, scope: string, kind: FindingKind, given: string, input: Settle): Promise<{ settled: true; note?: string } | { settled: false; why: string } | null> {
    return this.findings.settleFinding(client, scope, kind, given, input);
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

  // ---------------------------------------------------------------- Guests (src/memory/guests.ts)

  openShare(client: Client, s: { share: string; guest: string; scope: string; startsAt: number; endsAt: number }): boolean {
    return this.guests.openShare(client, s);
  }

  changeShare(client: Client, share: string, endsAt: number): boolean {
    return this.guests.changeShare(client, share, endsAt);
  }

  endShare(holder: string, share: string, by: string): boolean {
    return this.guests.endShare(holder, share, by);
  }

  guestRead(pass: GuestPass, req: GuestRequest): Record<string, unknown> | null {
    return this.guests.guestRead(pass, req);
  }

  guestWrite(pass: GuestPass, req: GuestWrite): Written | null {
    return this.guests.guestWrite(pass, req);
  }

  walks(client: Client): Record<string, WalkCounts> {
    return this.guests.walks(client);
  }

  shareRecord(client: Client, share: string, ended: number, cursor?: string): WalkRecord | null {
    return this.guests.shareRecord(client, share, ended, cursor);
  }

  sharePreview(client: Client, scope: string, cursor?: string): Record<string, unknown> | null {
    return this.guests.sharePreview(client, scope, cursor);
  }

  shareActivity(client: Client, share: string): { day: string; at: string; what: string; times: number; notes: number; id: string | null; label: string | null }[] {
    return this.guests.shareActivity(client, share);
  }

  shareReads(client: Client, shares: string[]): Record<string, { day: string; reads: number; last: string }[]> {
    return this.guests.shareReads(client, shares);
  }
}
