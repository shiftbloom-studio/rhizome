// SPDX-License-Identifier: MIT
//
// Receipts taken from the write chain (src/chain.ts), for people and for the static checker
// page (web/public/check.html), which reads this format and shares no code with the server.
//
// A record receipt holds one row as it stands, its salt, and the chain entries from the row's
// latest write to the end of that day. A deletion receipt holds the `delete` entries of what
// went in one act, and never the salt, the text or a leaf of a deleted row.
import { utcDay, type ChainEntry, type ChainKind, type ChainOp, type ChainSeal } from "./chain";

export const RECEIPT_FORMAT = "rhizome.receipt.v1";

/** Entries one receipt may carry. A day with more writes after the row's own gets no receipt (the file would pass 15 MB). */
export const RECEIPT_MAX_ENTRIES = 100_000;

/** Cloudflare can restore a Durable Object's database to any moment of the past 30 days. */
export const PLATFORM_RECOVERY_DAYS = 30;

/** The stretch of the chain a receipt stands on. */
export interface ReceiptWalk {
  /** Hash of the entry before the first one here. */
  prev: string;
  /** [seq, at, ref, op, leaf]; the hashes are left out because the checker computes them. */
  entries: [number, number, string, ChainOp, string][];
  /** Seal of the sealed day before; zeros for the first. */
  prevSeal: string;
  /** The seal of the day the entries belong to, then every later one. Empty while that day is not over. */
  seals: ChainSeal[];
}

export interface RecordReceipt {
  format: typeof RECEIPT_FORMAT;
  type: "record";
  issuedAt: number;
  ref: string;
  kind: ChainKind;
  salt: string;
  fields: Record<string, string | number | null>;
  /** When the chain first saw the row, and how many entries it has. Reported by the server, not covered by the check. */
  history: { op: ChainOp; at: number; entries: number };
  walk: ReceiptWalk;
}

export interface DeletionReceipt {
  format: typeof RECEIPT_FORMAT;
  type: "deletion";
  issuedAt: number;
  ref: string;
  /** Every row that went in the same act, `ref` among them. */
  refs: string[];
  deletedAt: number;
  /** How far back the database can be restored, in days. 0: this server keeps no recovery copies itself. */
  recoveryDays: number;
  /** The day (UTC) on which the last recovery copy ends. Null when recoveryDays is 0. */
  recoveryEnds: string | null;
  walk: ReceiptWalk;
}

export type Receipt = RecordReceipt | DeletionReceipt;

/** What a forget answers right away: enough to know what was written down, without other rows' ids. */
export interface DeletionNotice {
  ref: string;
  /** Rows deleted together. */
  rows: number;
  deletedAt: number;
  recoveryDays: number;
  recoveryEnds: string | null;
}

export function recoveryEnds(deletedAt: number, days: number): string | null {
  return days > 0 ? utcDay(deletedAt + days * 86_400_000) : null;
}

/**
 * How many days back this instance's database can be restored. RECOVERY_DAYS says it for a server
 * whose operator keeps backups; on Cloudflare it can only raise the platform's own 30 days.
 */
export function recoveryDays(setting: string | undefined, onPlatform: boolean): number {
  const n = Math.ceil(Number(setting));
  const own = Number.isFinite(n) && n > 0 ? Math.min(n, 36_500) : 0;
  return onPlatform ? Math.max(PLATFORM_RECOVERY_DAYS, own) : own;
}

export const walkEntry = (e: Omit<ChainEntry, "hash">): ReceiptWalk["entries"][number] => [e.seq, e.at, e.ref, e.op, e.leaf];
