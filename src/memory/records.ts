// SPDX-License-Identifier: MIT
//
// Records: notes filed under the kinds of thing they are about, for questions that ask for all of them.
// Prompts and checks are in src/records.ts.

import { AiLimit } from "../ai-limit";
import { admitConversation, admitNamed, wallOf, type Tracked } from "../walls";
import type { Client } from "../scopes";
import { Waiting } from "../thoughts";
import {
  DEFAULT_RECORDS_MODEL,
  MAX_RECORD_ROWS,
  pickLabels,
  RECORDS_BATCH,
  RECORDS_PARALLEL,
  RECORDS_PROMPT,
  RECORDS_VOCABULARY,
  recordsInput,
  normalizeLabel,
  recordSums,
  validateRecords,
  type RecordOp,
  type RecordRow,
  type RecordSums,
  type RecordType,
  type TypedRecord,
} from "../records";
import { cosine, decodeVector, encodeVector, entityKey } from "../intel";
import type { RecordGroup } from "./types";
import { DAY_MS, type Pin, type PinRef, RECALLABLE, type Row, TYPE_IMPORTS, iso, recallCondition } from "./shared";
import { Part } from "./part";

const SYSTEM_RECORDS = "system:records";
/** Model call errors worth retrying (rate limits, overload, 5xx, network); anything else marks the batch failed. */
const TRANSIENT_AI_ERROR = /\b(429|5\d\d)\b|rate.?limit|too many requests|capacity|overloaded|timed? ?out|timeout|network|fetch failed|ECONN|unavailable/i;
/** Record labels embedded per filing run. */
const LABELS_PER_RUN = 500;

export class Records extends Part {
  /**
   * Files notes without a record (src/records.ts): RECORDS_PARALLEL calls of RECORDS_BATCH
   * notes each, with the categories in use so the model keeps to them. A note whose text
   * changed while the model ran is left for the next run. Queues itself again while notes
   * are left. With a daily model volume, imported notes have a run of their own (importsApart). The notes of a call that failed twice are marked failed, so one bad batch
   * cannot keep the queue busy, and get another try a day later.
   */
  async fileRecords(ref: string): Promise<void> {
    if (!this.memory.models.recordsOn) return;
    const mine = ref === TYPE_IMPORTS ? "i.origin = 'import'" : this.memory.models.importsApart ? "i.origin != 'import'" : "1";
    // The job's own time: a run that waited for thoughts picks the same notes as its first run.
    const at = this.memory.jobs.run?.at ?? Date.now();
    this.sql.exec("DELETE FROM records WHERE model LIKE '%#failed' AND created_at < ?", at - DAY_MS);
    // A run after a wait for a dreamer files the batches it asked for then (see `asked`), not the
    // notes that have no record now: a note merged away or added since would shift every batch and
    // leave the answers without their prompts. A note that moved since is left for the next run.
    const held = Array.from({ length: Number(this.memory.jobs.memo.batches ?? 0) }, (_, n) => this.memory.thoughts.pinned(`type:${n}`));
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
      if (!this.memory.models.ingestsByDreamer) await this.embedLabels();
      return;
    }
    const model = this.env.RECORDS_MODEL ?? DEFAULT_RECORDS_MODEL;
    // Walls: a batch holds notes of one wall (or none), and the model only sees categories used there.
    const walls = this.memory.projectWalls.walls();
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
          .exec("SELECT id, scope, content, COALESCE(valid_from, t_event) AS at FROM items WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify([...this.memory.thoughts.unmoved(p!.refs)]))
          .toArray()
          .map((r): [string, Note] => [String(r.id), { id: String(r.id), scope: String(r.scope), content: String(r.content), at: Number(r.at) }]);
        const byId = new Map(still);
        batches.push({ key: "", notes: p!.refs.map(([id]) => byId.get(id) ?? null), prompt: p!.user, refs: p!.refs });
      }
    } else {
      const pinning = this.memory.jobs.run !== null && this.memory.models.dreamers !== "off";
      const pins = this.memory.jobs.memo.pins as Record<string, Pin> | undefined;
      for (const name of Object.keys(pins ?? {})) if (name.startsWith("type:")) delete pins![name];
      for (const [key, g] of groups) {
        for (let i = 0; i < g.length; i += RECORDS_BATCH) {
          const b = g.slice(i, i + RECORDS_BATCH);
          batches.push({ key, notes: b, prompt: recordsInput(vocabularyOf(key), b), refs: pinning ? this.memory.thoughts.pinRefs(b.map((n) => n.id)) : [] });
        }
      }
      if (pinning) this.memory.jobs.memo.batches = batches.length;
    }
    const total = batches.reduce((k, b) => k + b.notes.length, 0);
    let full = null as AiLimit | null;
    const asked = await Promise.all(
      batches.map(({ notes: b, prompt, refs }, n) =>
        this.memory.thoughts.asked(`type:${n}`, refs, () => this.memory.models.generateJson(model, RECORDS_PROMPT, prompt, (raw) => validateRecords(raw, b.length), 2000)).catch((err) => {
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
          if (this.putRecord(note.id, note.content, r, records ? this.memory.thoughts.author(model) : `${this.memory.thoughts.author(model)}#failed`, now)) filed++;
        });
      });
      const failed = answers.reduce((k, a, n) => k + (a === null ? batches[n]!.notes.length : 0), 0);
      this.sql.exec("INSERT INTO audit (at, client_id, action, detail) VALUES (?, ?, 'records', ?)", now, SYSTEM_RECORDS, JSON.stringify({ model: this.memory.thoughts.author(model), notes: total, filed, failed, transient }));
    });
    // INGESTION=dreamer: the records are filed. A query finds them by label once the label has a vector.
    if (!this.memory.models.ingestsByDreamer) await this.embedLabels();
    // Labels no record uses any more (notes rewritten or deleted) leave the query matching.
    this.sql.exec("DELETE FROM record_labels WHERE label NOT IN (SELECT category FROM records) AND label NOT IN (SELECT label FROM record_tags)");
    this.labelCache = null;
    // Calls that did not go through: the job backs off and the notes are tried again.
    if (full) throw full;
    if (transient) throw new Error(`records: ${transient} of ${batches.length} batches did not reach the model`);
    if (total === RECORDS_BATCH * RECORDS_PARALLEL) this.memory.jobs.enqueue("type", ref);
    // Notes that came in while this run waited for a dreamer, or moved under it, were left out of it: they get their own run.
    else if (
      this.memory.jobs.run?.resumed &&
      this.sql
        .exec(
          `SELECT 1 FROM items i WHERE i.kind = 'note' AND i.status IN ${RECALLABLE} AND ${mine}
             AND NOT EXISTS (SELECT 1 FROM records r WHERE r.item_id = i.id)
             AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src = i.id AND l.kind = 'rolls_up') LIMIT 1`,
        )
        .toArray().length
    ) {
      this.memory.jobs.enqueue("type", ref);
    }
  }

  /** Files one note, only while it still says `content` (null: whatever it says). `r` null: nothing to count. True when it has a record now. */
  putRecord(id: string, content: string | null, r: TypedRecord | null, model: string, now: number): boolean {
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
        this.memory.models.embeddingModel, LABELS_PER_RUN,
      )
      .toArray()
      .map((r) => String(r.label));
    if (missing.length === 0) return;
    const vecs = await this.memory.models.embed(missing);
    missing.forEach((label, i) => this.saveLabel(label, vecs[i]!));
  }

  saveLabel(label: string, vector: number[]): void {
    this.sql.exec(
      "INSERT INTO record_labels (label, model, vec) VALUES (?, ?, ?) ON CONFLICT (label) DO UPDATE SET model = excluded.model, vec = excluded.vec",
      label, this.memory.models.embeddingModel, encodeVector(vector),
    );
  }

  /** Label embeddings of the current model, kept per instance until the next filing run changes them. */
  labelCache: { model: string; labels: { label: string; kind: "category" | "tag"; vec: Float32Array }[] } | null = null;

  /** The labels a query asks for, from the stored label embeddings (src/records.ts pickLabels). */
  labelsFor(query: string, qvecs: number[][]): string[] {
    if (qvecs.length === 0) return [];
    if (this.labelCache?.model !== this.memory.models.embeddingModel) {
      const labels = this.sql
        .exec(
          `SELECT l.label, l.vec, EXISTS (SELECT 1 FROM records r WHERE r.category = l.label AND r.type != 'none') AS cat
           FROM record_labels l WHERE l.model = ?`,
          this.memory.models.embeddingModel,
        )
        .toArray()
        .map((r) => ({ label: String(r.label), kind: (Number(r.cat) ? "category" : "tag") as "category" | "tag", vec: decodeVector(r.vec as ArrayBuffer) }));
      this.labelCache = { model: this.memory.models.embeddingModel, labels };
    }
    const scored = this.labelCache.labels.map((l) => ({ label: l.label, kind: l.kind, similarity: Math.max(...qvecs.map((q) => cosine(q, l.vec))) }));
    return pickLabels(scored, query);
  }

  /** Labels without the names of projects, people and organisations: "What is stem?" asks about one thing, not for a list of everything filed under it. A project counts by its scope too, since its entity may be on file as a tool. */
  kindsOnly(client: Client, labels: string[]): string[] {
    if (!labels.length) return labels;
    const names = new Set(
      this.sql
        .exec("SELECT key FROM entities WHERE type IN ('project', 'person', 'org') AND key IN (SELECT value FROM json_each(?))", JSON.stringify(labels.map(entityKey)))
        .toArray()
        .map((r) => String(r.key)),
    );
    for (const s of this.memory.explorer.scopes(client)) if (s.startsWith("project:")) names.add(entityKey(s.slice("project:".length)));
    return labels.filter((l) => !names.has(entityKey(l)));
  }

  /**
   * Records filed under any of the labels (category or tag), or every record without labels, in
   * the given scopes, oldest first or `newest` first: at most `limit` rows. The total, the scopes
   * and the sums per unit (`sum`) cover every match, and a note under two labels counts once. A
   * window limits by when the thing happened (the record's date, else the note's). As of a past
   * time only notes true then count, as in recall. `faded` counts interim notes that have faded too.
   * Notes in `skip` are left out.
   */
  private recordQuery(
    labels: string[] | null,
    scopes: string[],
    opts: { window?: { from: number; to: number }; asOf?: number; faded?: boolean; type?: RecordType; skip?: string[]; newest?: boolean; sum?: boolean; limit: number },
  ): { rows: RecordRow[]; total: number; scopes: string[]; sums?: RecordSums } {
    const cond = recallCondition("i", undefined, opts.asOf, opts.faded);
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
  recordGroups(labels: string[], scopes: string[], window: { from: number; to: number } | undefined, asOf: number | undefined, faded = false): RecordGroup[] {
    const seen: string[] = [];
    const groups: RecordGroup[] = [];
    for (const label of labels) {
      const { rows, total } = this.recordQuery([label], scopes, { window, asOf, faded: faded || window !== undefined, skip: seen, limit: MAX_RECORD_ROWS });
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
    this.memory.userId(client);
    const now = Date.now();
    const walls = this.memory.projectWalls.walls();
    const gate = admitNamed(input.scopes, input.named ?? [], walls);
    // Walls rule 2, as in recall: nothing from a second wall for a conversation that was given one.
    const second = input.track && Object.keys(walls).length ? admitConversation(gate.scopes, this.memory.projectWalls.seenWalls(client, input.track, now), walls) : null;
    const scopes = second ? second.scopes : gate.scopes;
    const notices = [...gate.notices, ...(second?.notices ?? [])];
    const told = notices.length ? { notices } : {};
    const none = { labels: [], rows: [], total: 0, ...(input.op === "sum" ? { sums: recordSums([]) } : {}), ...told };
    if (scopes.length === 0) return none;
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const window = input.from !== undefined || input.to !== undefined ? { from: input.from ?? 0, to: input.to ?? Number.MAX_SAFE_INTEGER } : undefined;
    let labels: string[] = [];
    if (input.category) labels = [normalizeLabel(input.category)].filter(Boolean);
    else if (input.query) labels = this.labelsFor(input.query, await this.memory.models.embed([input.query], "search").catch(() => [] as number[][]));
    const all = !input.category && !input.query;
    if (!labels.length && !all) {
      this.memory.audit(client, "records.query", { scopes, labels, rows: 0, total: 0 });
      return none;
    }
    // Counts and sums are about everything that happened.
    const match = { window, faded: true, type: input.type };
    const { rows, total, scopes: read, sums } = this.recordQuery(all ? null : labels, scopes, { ...match, newest: input.op === "latest", sum: input.op === "sum", limit });
    // Labels are shared across scopes: only name the ones with rows this call may read.
    labels = labels.filter((l) => (labels.length === 1 ? total : this.recordQuery([l], scopes, { ...match, limit: 0 }).total) > 0);
    this.memory.audit(client, "records.query", { scopes, labels, rows: rows.length, total });
    if (input.track) {
      // A count or a sum tells of rows that are not listed too: every scope behind it was read.
      this.memory.projectWalls.recordReads(client, input.track, read, now);
      if (this.memory.ledger.ledgerOn) this.memory.ledger.recordDeliveries(client, rows, now);
    }
    return { labels, rows, total, ...(sums ? { sums } : {}), ...told };
  }
}
