// SPDX-License-Identifier: MIT
//
// The write chain: a hash chain over every write to a memory, and a seal per UTC day.
//
// Every row that holds memory (a note or excerpt, an atom, a summary block, a conversation's
// metadata) gets a random salt the first time it is chained. Its leaf is SHA-256 over that
// salt and the row's fields. The chain itself holds only refs, times, operations and hashes,
// never memory text. Forgetting a row deletes its salt with it: what is left in the chain
// can no longer be tied to any text, even by guessing, yet the chain still checks.
//
// The formats below are the contract for receipts and the offline checker, so they never
// change in place; a new format gets a new version tag.
import { createHash, randomBytes } from "node:crypto";

/** The `prev` of the first entry and of the first seal. */
export const ZERO_HASH = "0".repeat(64);

export type ChainKind = "item" | "block" | "episode" | "atom";
export type ChainOp = "start" | "present" | "add" | "change" | "delete";

export const CHAIN_OPS: readonly ChainOp[] = ["start", "present", "add", "change", "delete"];

/**
 * The columns a leaf covers, in order. Read-side bookkeeping (access counts, importance,
 * when dreaming last looked) is left out on purpose: it changes on every recall and says
 * nothing about what the memory held.
 */
export const CHAIN_FIELDS: Record<ChainKind, readonly string[]> = {
  item: [
    "kind", "episode_id", "scope", "content", "note_kind", "trust", "origin", "status", "superseded_by",
    "client_id", "agent", "provider", "model", "t_event", "valid_from", "valid_to", "expired_at",
  ],
  block: ["scope", "label", "value", "description", "char_limit"],
  episode: ["scope", "session_id", "client_id", "agent", "provider", "model", "t_event", "r2_key", "chars"],
  // `fields` is every value outside the columns, as JSON [field, place, name, number, text] in order (AtomStore.chained).
  atom: [
    "scope", "claim", "mode", "holder", "said_by", "source_kind", "trust", "sensitivity", "sphere", "machine", "occurred_at", "precision",
    "valid_from", "valid_to", "expired_at", "state", "superseded_by", "episode_id", "session", "client_id", "agent", "provider", "producer", "model", "fields",
  ],
};

export interface ChainEntry {
  seq: number;
  at: number;
  ref: string;
  op: ChainOp;
  /** Empty for `start` and `delete`. */
  leaf: string;
  hash: string;
}

export interface ChainSeal {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  first: number;
  last: number;
  /** Hash of the day's last entry. */
  head: string;
  seal: string;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function newSalt(): string {
  return randomBytes(16).toString("hex");
}

/** Fields as they go into a leaf: numbers stay numbers, NULL stays null, everything else is text. */
export function canonical(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "bigint") return Number(value);
  return String(value);
}

/**
 * leaf = SHA-256("rhizome.leaf.v1\n" + salt + "\n" + JSON([kind, ...fields]))
 * A note somebody else than the holder wrote: SHA-256("rhizome.leaf.v2\n" + salt + "\n" + JSON([kind, ...fields, author])).
 */
export function leafHash(salt: string, kind: ChainKind, row: Record<string, unknown>): string {
  const fields = CHAIN_FIELDS[kind].map((f) => canonical(row[f]));
  if (kind === "item" && row.author != null) return sha256(`rhizome.leaf.v2\n${salt}\n${JSON.stringify([kind, ...fields, String(row.author)])}`);
  return sha256(`rhizome.leaf.v1\n${salt}\n${JSON.stringify([kind, ...fields])}`);
}

/** hash = SHA-256("rhizome.entry.v1\n" + prev + "\n" + JSON([seq, at, ref, op, leaf])) */
export function entryHash(prev: string, e: Omit<ChainEntry, "hash">): string {
  return sha256(`rhizome.entry.v1\n${prev}\n${JSON.stringify([e.seq, e.at, e.ref, e.op, e.leaf])}`);
}

/** seal = SHA-256("rhizome.seal.v1\n" + previous seal + "\n" + JSON([day, first, last, head])) */
export function sealHash(prev: string, s: Omit<ChainSeal, "seal">): string {
  return sha256(`rhizome.seal.v1\n${prev}\n${JSON.stringify([s.day, s.first, s.last, s.head])}`);
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Checks entries page by page, in order, together with the seals. Needs no salt and no
 * memory text: anyone holding an export of the chain can run it.
 */
export class ChainWalk {
  readonly problems: string[] = [];
  private prev = ZERO_HASH;
  private prevAt = 0;
  private next = 1;
  private bySealEnd = new Map<number, ChainSeal>();
  private bySealStart = new Map<number, ChainSeal>();
  private sealOf: ChainSeal | undefined;

  constructor(seals: ChainSeal[]) {
    let prev = ZERO_HASH;
    let last = 0;
    let day = "";
    for (const s of seals) {
      if (s.seal !== sealHash(prev, s)) this.problem(`seal ${s.day} does not match its contents`);
      if (s.first !== last + 1 || s.last < s.first) this.problem(`seal ${s.day} does not start where the seal before it ended`);
      if (s.day <= day) this.problem(`seal ${s.day} is out of order`);
      this.bySealEnd.set(s.last, s);
      this.bySealStart.set(s.first, s);
      prev = s.seal;
      last = s.last;
      day = s.day;
    }
  }

  /** Feeds the next entries, in seq order. */
  add(entries: ChainEntry[]): void {
    for (const e of entries) {
      if (e.seq !== this.next) this.problem(`entry ${this.next} is missing (found ${e.seq})`);
      if (e.seq === 1 && e.op !== "start") this.problem("the chain does not begin with a start entry");
      if (!CHAIN_OPS.includes(e.op) || (e.op === "start" && e.seq !== 1)) this.problem(`entry ${e.seq} has an unknown operation`);
      if (e.at < this.prevAt) this.problem(`entry ${e.seq} is dated before the entry before it`);
      if (e.hash !== entryHash(this.prev, e)) this.problem(`entry ${e.seq} does not match its contents or the entry before it`);
      const seal = this.bySealEnd.get(e.seq);
      this.sealOf ??= this.bySealStart.get(e.seq);
      if (this.sealOf && utcDay(e.at) !== this.sealOf.day) this.problem(`entry ${e.seq} lies outside the day its seal covers (${this.sealOf.day})`);
      if (seal) {
        if (seal.head !== e.hash) this.problem(`seal ${seal.day} does not end on entry ${e.seq}`);
        this.sealOf = undefined;
      }
      this.prev = e.hash;
      this.prevAt = e.at;
      this.next = e.seq + 1;
    }
  }

  /** Entries walked so far, and the hash of the last one. */
  get tip(): { entries: number; hash: string } {
    return { entries: this.next - 1, hash: this.prev };
  }

  /** Call after the last page: a seal past the end means entries were cut off. */
  finish(): void {
    for (const s of this.bySealEnd.values()) if (s.last >= this.next) this.problem(`seal ${s.day} covers entries that are missing`);
  }

  problem(text: string): void {
    if (this.problems.length < 50) this.problems.push(text);
  }
}
