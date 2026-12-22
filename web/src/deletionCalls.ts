// SPDX-License-Identifier: MIT
//
// The calls of a deletion run (docs/deletion.md): the dry run, the run, its receipt.

import { call } from "./api";
import type { DryRun, Equal, RunResult, Selection } from "./deletionForm";

/** The call broke off without an answer from the memory: no connection, or the server stopped it. */
export const brokeOff = (e: unknown) => {
  const status = (e as { status?: number }).status;
  return (e as Error).message !== "signed out" && (status === undefined || status >= 500);
};

/** The dry run. One that is too heavy for the server is tried again with half as many matches; it changes nothing. */
export async function look(select: Selection, equal: Equal | undefined, limit: number, onSmaller: (limit: number) => void): Promise<{ dry: DryRun; limit: number }> {
  for (;;) {
    try {
      return { dry: await call<DryRun>("POST", "/deletions/preview", { select, limit, ...(equal ? { equal } : {}) }), limit };
    } catch (e) {
      if ((e as { status?: number }).status === undefined || !brokeOff(e) || limit === 1) throw e;
      limit = Math.floor(limit / 2);
      onSmaller(limit);
    }
  }
}

export type List = Pick<DryRun, "targets" | "equal" | "hash">;
/** Deletes exactly this list. Sent again after it is gone, it answers the first result and deletes nothing. */
export const run = ({ targets, equal, hash }: List) => call<RunResult>("POST", "/deletions", { targets, equal, hash });
export const receiptOf = (hash: string) => call<Record<string, unknown>>("GET", `/deletions/${hash}/receipt`);

/** Whether a list was deleted although the answer was lost. Asks for its receipt, which deletes nothing; throws when that gets no answer either. */
export async function wentThrough(hash: string): Promise<boolean> {
  try {
    await receiptOf(hash);
    return true;
  } catch (e) {
    const { status, message } = e as Error & { status?: number };
    if (status === 404 && message.startsWith("no deletion run")) return false;
    // It ran, only without a receipt to show.
    if (status === 404 || status === 409) return true;
    throw e;
  }
}
