// SPDX-License-Identifier: MIT
//
// The write chain of a memory (docs/write-chain.md): every write gets an entry, every day a seal, and a
// delete a receipt. Formats and hashes are in src/chain.ts and src/receipts.ts.

import {
  canonical,
  ChainWalk,
  entryHash,
  leafHash,
  newSalt,
  sealHash,
  utcDay,
  CHAIN_FIELDS,
  ZERO_HASH,
  type ChainEntry,
  type ChainKind,
  type ChainOp,
  type ChainSeal,
} from "../chain";
import {
  recoveryDays,
  recoveryEnds,
  RECEIPT_FORMAT,
  RECEIPT_MAX_ENTRIES,
  walkEntry,
  type DeletionNotice,
  type Receipt,
  type ReceiptWalk,
} from "../receipts";
import type { Client } from "../scopes";
import { CHAIN_FLUSH_BATCH, CHAIN_PAGE, chainEntry, iso } from "./shared";
import { Part } from "./part";

/** Chain entries one alarm writes before it hands over to the next. */
const CHAIN_ALARM_BUDGET = 20_000;
/** Chain entries a forget writes itself, so its receipt is whole when it answers. */
const CHAIN_FORGET_BUDGET = 5_000;

export class WriteChain extends Part {
  /**
   * Turns pending writes (noted by triggers, migration 18) into chain entries: per row one
   * entry with the row's salted leaf, `delete` (and the salt dropped) once the row is gone,
   * nothing when the tracked fields did not change. Seals finished days first. Never throws:
   * a write must not fail because of its receipt; what is left stays pending for the next run.
   * Returns how many pending rows it took.
   */
  chainFlush(limit: number): number {
    if (this.memory.wiper.wiping) return 0;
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
  async chainDrain(): Promise<void> {
    for (let done = 0; done < CHAIN_ALARM_BUDGET; ) {
      const n = this.chainFlush(CHAIN_FLUSH_BATCH);
      if (n < CHAIN_FLUSH_BATCH) return;
      done += n;
    }
    await this.memory.jobs.kick(1_000);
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
    if (kind === "atom") return { kind, id, row: this.memory.atoms.chained(id) };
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

  chainSeals(limit = -1): ChainSeal[] {
    return this.sql
      .exec("SELECT day, first_seq, last_seq, head, seal FROM chain_seals ORDER BY last_seq DESC LIMIT ?", limit)
      .toArray()
      .map((r) => ({ day: String(r.day), first: Number(r.first_seq), last: Number(r.last_seq), head: String(r.head), seal: String(r.seal) }))
      .reverse();
  }

  /** Chains what is pending, up to `budget` rows, inside the caller's transaction. True when nothing is left. */
  chainCatchUp(budget: number): boolean {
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
  chainedForget(act: () => void, budget = CHAIN_FORGET_BUDGET): [number, number] | null {
    const clean = this.chainCatchUp(budget);
    const before = this.chainTip()?.seq ?? 0;
    act();
    const whole = this.chainCatchUp(budget);
    const after = this.chainTip()?.seq ?? 0;
    return clean && whole && after > before ? [before + 1, after] : null;
  }

  recoveryDays(): number {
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
  deletionNotice(id: string): DeletionNotice | null {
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
    this.memory.userId(client);
    this.chainFlush(CHAIN_FLUSH_BATCH);
    const last = this.chainLast(id);
    if (!last) return { status: 404, error: "the write chain has no entry for this id" };
    const tooLong = { status: 409 as const, error: `more than ${RECEIPT_MAX_ENTRIES} writes followed on the same day, too many for one receipt` };
    const base = { format: RECEIPT_FORMAT, issuedAt: Date.now(), ref: last.ref } as const;
    if (last.op === "delete") {
      const receipt = this.deletionReceipt(last);
      if (!receipt) return tooLong;
      this.memory.audit(client, "receipt", { id });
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
    this.memory.audit(client, "receipt", { id });
    return { receipt };
  }

  /** The receipt over everything that went in the same act as `last`. Null when it is too long. */
  deletionReceipt(last: ChainEntry): Receipt | null {
    const gone = this.chainDeletions(last);
    const walk = this.receiptWalk(gone[0]!.seq);
    if (!walk) return null;
    const deletedAt = gone[gone.length - 1]!.at;
    const days = this.recoveryDays();
    return { format: RECEIPT_FORMAT, issuedAt: Date.now(), ref: last.ref, type: "deletion", refs: gone.map((g) => g.ref), deletedAt, recoveryDays: days, recoveryEnds: recoveryEnds(deletedAt, days), walk };
  }

  /** Where the chain stands: its length and tip, writes not chained yet, and the latest seals. */
  async chainStatus(client: Client) {
    this.memory.userId(client);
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
    this.memory.userId(client);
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
    this.memory.audit(client, "chain.verify", { entries, ok: walk.problems.length === 0 });
    return { ok: walk.problems.length === 0, entries, tip: hash, seals: this.chainSeals().length, rows: heads, pending, problems: walk.problems };
  }
}
