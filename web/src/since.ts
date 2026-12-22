// SPDX-License-Identifier: MIT
//
// What rhizome learned about one project after a day (Changes.tsx). It compares two pictures of the project: the
// notes that stood on the map at the end of that day, as the time dial shows them, and today's. So a note counts
// from when rhizome had it, not from when it happened, and what was forgotten is in neither picture.

import { isDay } from "./moment";
import { type Decision, KINDS, type PaperData, type PaperLoop, type PaperNote, type Paper, paperOf, readerOf } from "./paper";

export interface Replaced {
  note: PaperNote;
  /** What holds instead. Null when that is not shown or gone. */
  now: PaperNote | null;
  /** Its successor stands in another part of the memory and was left out. */
  leftOut: boolean;
}
export interface Changes {
  /** Decisions that are new, with the ones they took the place of. */
  decided: (Decision & { before: PaperNote[] })[];
  /** Old decisions with a reason that changed since. */
  asked: PaperNote[];
  replaced: Replaced[];
  disputes: Paper["disputes"];
  /** Notes that held then and have run out since. */
  ended: PaperNote[];
  added: { kind: string; notes: PaperNote[] }[];
  opened: PaperLoop[];
  closed: PaperLoop[];
  /** The same said in other words. */
  reworded: { note: PaperNote; now: PaperNote }[];
  /** Duplicates that were folded into a note that was there already. */
  merged: number;
  /** Notes from other parts of the memory that these point to and that may be added. */
  outside: number;
}

/** The notes that may have stood on a past day: whether they did, the server says (`then` below). */
export const askAbout = (items: readonly PaperNote[], scope: string, since: number): string[] =>
  items.filter((i) => i.kind === "note" && i.scope === scope && i.status !== "archived" && !(i.status === "superseded" && !(i.expiredAt && Date.parse(i.expiredAt) > since))).map((i) => i.id);

/** `then`: the ids of the project's notes that stood on the map at `since`, the last moment of the day. */
export function changesOf(data: PaperData, then: ReadonlySet<string>, scope: string, outside: boolean, since: number, today: number): Changes {
  const { own, byId, replaced, holds, foreign, shown, into, from, latest } = readerOf(data, scope, outside, today);
  const paper = paperOf(data, scope, outside, today);
  const after = (at: string | null | undefined) => Boolean(at) && Date.parse(at!) > since;

  /** Whether every step from a note to the one that stands for it today only changed the wording. */
  const sameThing = (n: PaperNote): boolean => {
    const seen = new Set<string>();
    for (let at = n; replaced(at); ) {
      const next = byId.get(at.supersededBy ?? "");
      if (!next || seen.has(at.id)) return false;
      seen.add(at.id);
      const same = (from.get(at.id) ?? []).some((l) => l.kind === "merged_into" && l.dst === next.id) || (into.get(at.id) ?? []).some((l) => l.kind === "reworded_from" && l.src === next.id);
      if (!same) return false;
      at = next;
    }
    return true;
  };

  const gone: Replaced[] = [];
  const reworded: Changes["reworded"] = [];
  let merged = 0;
  for (const note of own) {
    if (!then.has(note.id) || !replaced(note)) continue;
    const now = latest(note);
    if (sameThing(note)) {
      if (then.has(now.id)) merged++;
      else if (shown(now)) reworded.push({ note, now });
      continue;
    }
    const known = now !== note && !replaced(now);
    const visible = known && shown(now);
    gone.push({ note, now: visible ? now : null, leftOut: known && !visible });
  }

  const inOtherWords = new Set(reworded.map((r) => r.now.id));
  const isNew = (n: PaperNote) => !then.has(n.id) && !inOtherWords.has(n.id);
  const decided = paper.decisions.filter((d) => isNew(d.note) && d.note.status !== "archived").map((d) => ({ ...d, before: gone.filter((g) => g.now?.id === d.note.id).map((g) => g.note) }));
  const decidedIds = new Set(decided.map((d) => d.note.id));
  const disputes = paper.disputes.filter(({ note }) =>
    [...(from.get(note.id) ?? []), ...(into.get(note.id) ?? [])].some((l) => {
      const other = byId.get(l.src === note.id ? l.dst : l.src);
      return l.kind === "contradicts" && after(l.at) && other !== undefined && holds(other);
    }));
  const replacedNotes = gone.filter((g) => !(g.now && decidedIds.has(g.now.id)));

  // Said once: what stands above does not come again among the new notes.
  const above = new Set([
    ...decided.flatMap((d) => [d.note.id, ...d.reasons.map((r) => r.note.id)]),
    ...replacedNotes.flatMap((g) => (g.now ? [g.now.id] : [])),
    ...disputes.flatMap((d) => [d.note.id, ...d.others.map((o) => o.id)]),
  ]);
  const added = Map.groupBy(own.filter((n) => !replaced(n) && n.status !== "archived" && isNew(n) && !above.has(n.id)), (n) => (n.noteKind === "decision" || KINDS.includes(n.noteKind ?? "") ? n.noteKind! : "note"));
  const waiting = new Set(data.questions.filter((q) => q.action === "reason" && after(q.at)).map((q) => q.note));
  const loops = data.loops.filter((l) => l.scope === scope);
  return {
    decided,
    asked: own.filter((n) => waiting.has(n.id) && holds(n) && !decidedIds.has(n.id)),
    replaced: replacedNotes,
    disputes,
    ended: own.filter((n) => then.has(n.id) && !replaced(n) && after(n.validTo) && Date.parse(n.validTo!) <= today),
    added: ["decision", ...KINDS, "note"].flatMap((kind) => (added.has(kind) ? [{ kind, notes: added.get(kind)! }] : [])),
    opened: loops.filter((l) => after(l.createdAt) && !l.closedAt),
    closed: loops.filter((l) => after(l.closedAt)),
    reworded,
    merged,
    outside: foreign.size,
  };
}

// ---- the address of this page: the project and the day. It names them only; the signed-in person's own memory is read.

export const changesHash = (scope: string | null, day?: string) => `#changes=${scope ? encodeURIComponent(scope) : ""}${day ? `&since=${day}` : ""}`;
/** The project ("" for the list) and day the address asks for, or null when it asks for something else. */
export function changesIn(hash: string): { scope: string; day: string | null } | null {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const scope = p.get("changes");
  const day = p.get("since") ?? "";
  return scope === null ? null : { scope, day: isDay(day) ? day : null };
}
