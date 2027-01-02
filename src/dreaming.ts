// SPDX-License-Identifier: MIT
//
// Dreaming: a slow care pass over everything stored, not just what changed today.
// A cheap model reads small neighbourhoods of related notes and proposes edits:
// merge notes that say the same thing, mark notes that a later one replaced,
// rewrite unclear notes so they stand on their own, fix a note's kind, and write
// rollup notes that list every instance of one kind of thing (all weddings, all
// trips) with dates. The code below decides what of that is safe to apply; the
// Durable Object (memory/dreaming.ts) runs it from its alarm and writes an audit row
// per change. Nothing is deleted: merged and replaced notes keep their history.

import { cosine, DEFAULT_EXTRACTION_MODEL, TRUST_RANK } from "./intel";

/**
 * DeepSeek V4.1 Flash without thinking: about 1 s and 40 neurons per group of 9 to 16
 * notes in a test (2026-11-27). Gemma 4 ignores reasoning_effort and thinks for a minute.
 */
export const DEFAULT_DREAM_MODEL = DEFAULT_EXTRACTION_MODEL;
/** Notes per neighbourhood sent to the model. */
export const DREAM_GROUP = 16;
/** Neighbours must be at least this similar to the seed to join its neighbourhood. */
export const DREAM_NEIGHBOUR = 0.6;
/** Neighbourhoods per alarm run; the job comes back until the pass is done or the day's budget is spent. */
export const DREAM_GROUPS_PER_RUN = 6;
/** Default cap of neighbourhoods (model calls) per person and UTC day: DREAM_DAILY_LIMIT. */
export const DREAM_DAILY_LIMIT = 100;
/** Production waits this long after the last write or recall before dreaming. */
export const DREAM_IDLE_MS = 10 * 60_000;
/** A merge needs the two notes at least this close; a replacement at least this. */
export const MERGE_SIMILARITY = 0.8;
export const SUPERSEDE_SIMILARITY = 0.5;
/** Rollups have at least this many members and at most this many characters. A longer list goes on in another rollup (nextPage). */
export const ROLLUP_MIN = 2;
export const ROLLUP_CHARS = 1500;
/** Characters of rollups shown in one neighbourhood: the model writes them all again, and its answer has an end. */
export const ROLLUPS_SHOWN = 3 * ROLLUP_CHARS;

const KINDS = ["preference", "decision", "fact", "learning", "note"] as const;

export const DREAM_PROMPT = `You look after a personal memory that all AI agents of one person share. Below is a small group of related notes from it, each with a number, the date it refers to, its kind, who it comes from and its text. Notes marked ROLLUP are summaries written earlier by you, with the numbers of the notes they list.

Propose only changes that clearly make the memory better. Most groups need few or none. Never invent facts: every name, number and date you write must already be in the notes.

- "merge": notes that state the same fact (paraphrases, repeats). "keep" is the clearest one, "drop" the others. Not for notes that are merely about the same topic.
- "supersede": a later note replaces an earlier one because something changed (new job, moved, changed preference, a newer number). "old" and "new" are note numbers; "new" must be the later note.
- "rewrite": a note that cannot be understood on its own (missing subject, "it", "that thing", fragments). Give the full new text. Keep every fact, name, number and date. Not for notes that are fine.
- "kind": a note with the wrong kind (preference, decision, fact, learning, note).
- "rollups": when two or more notes are separate instances of one kind of thing the person did, owns, attended, bought, visited or counts (weddings, trips, purchases, pets, courses, books read, ...), write one rollup that lists every instance on its own line with the date shown for its note (YYYY-MM-DD, copied exactly), so a later question like "how many weddings did I attend" finds them together. Start with a short title line naming the category, for example "Weddings attended:". "members" are the note numbers listed. If a ROLLUP for that category is in the group, include it in "members" and write the updated full list. The date shown for a note is the date the note is from, which can be later than the event: when a note's text says when the event was ("last June", "two weeks earlier"), keep those words in its line. List only things that happened or are true, not plans: when a plan and its outcome are both there, list the outcome once. Do not roll up notes that are the same instance (merge those).

Give every proposal a "why": one short sentence in plain words that tells the person why you propose it. They read it next to the change and can undo it.

Output only JSON, with empty lists where nothing applies:
{"merge":[{"keep":0,"drop":[3],"why":"Both say the same thing."}],"supersede":[{"old":1,"new":4,"why":"..."}],"rewrite":[{"note":2,"text":"...","why":"..."}],"kind":[{"note":5,"kind":"preference","why":"..."}],"rollups":[{"members":[0,6,7],"text":"Weddings attended:\\n- ... (2023-03-12)\\n- ...","why":"..."}]}`;

export interface DreamNote {
  id: string;
  content: string;
  kind: string;
  trust: string;
  /** Event time, epoch milliseconds. */
  t: number;
  /** Stored embedding. */
  vec: ArrayLike<number>;
  /** Set for rollup notes: ids of the notes it lists. */
  rollupOf?: string[];
  /** Ids of the conversations the note was taken from, when it was extracted. */
  from?: string[];
}

/** Longest reason kept for a change (the model's "why"). */
export const WHY_CHARS = 240;

export interface DreamPlan {
  /** `why` is the model's reason in its own words, shown to the person in the dream journal. */
  merge: { keep: string; drop: string[]; why?: string }[];
  supersede: { old: string; new: string; why?: string }[];
  rewrite: { id: string; content: string; why?: string }[];
  kind: { id: string; kind: string; why?: string }[];
  /** `page`: the list goes on from a full one, so a single new entry is enough for it. */
  rollups: { members: string[]; replaces: string[]; content: string; t: number; why?: string; page?: true }[];
  /** Proposals the guards turned down, with the reason, for the audit log. */
  rejected: string[];
  /**
   * Proposals that are sound but not dreaming's to make, because they would overrule the person:
   * their own wording would be reworded, give way to another note's, or be replaced by a guess.
   * The person is asked instead. Each one is also in `rejected`.
   */
  ask: DreamAsk[];
}

export type DreamAsk = { why?: string; blocked: string } & (
  | { action: "merge"; keep: string; drop: string }
  | { action: "supersede"; old: string; new: string }
  | { action: "rewrite"; id: string; content: string }
  /** Two atoms (src/atom-relations.ts). */
  | { action: "relate"; from: string; to: string; rel: string }
);

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

const oneLine = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" | ");

/** The group as the model sees it. */
export function dreamInput(notes: DreamNote[]): string {
  const index = new Map(notes.map((n, i) => [n.id, i]));
  return notes
    .map((n, i) => {
      const of = n.rollupOf?.map((id) => index.get(id)).filter((x) => x !== undefined);
      const head = n.rollupOf ? `ROLLUP${of?.length ? ` of ${of.join(", ")}` : ""}` : `${n.kind}, ${n.trust}`;
      // One line per note: a rollup's lines are joined with " | ".
      return `${i}. (${day(n.t)}, ${head}) ${oneLine(n.content.slice(0, n.rollupOf ? ROLLUP_CHARS : 800))}`;
    })
    .join("\n");
}

const DATE = /\b\d{4}-\d{2}-\d{2}\b/g;

/**
 * Numbers in a text, without leading zeros, so "03" and "3" count as the same.
 * A date written as YYYY-MM-DD is one value: its parts are not numbers of their
 * own, so the parts of two dates cannot be put together into a third.
 */
export function numbers(text: string): Set<string> {
  const out = new Set<string>();
  const rest = text.replace(DATE, (d) => {
    out.add(d);
    return " ";
  });
  for (const m of rest.matchAll(/\d+(?:[.,]\d+)?/g)) out.add(m[0].replace(",", ".").replace(/^0+(?=\d)/, ""));
  return out;
}

const words = (text: string) => text.match(/\p{L}[\p{L}\p{M}'’-]*/gu) ?? [];
const plain = (word: string) => word.toLowerCase().replace(/['’]s?$/, "");

/** Words that often start a sentence without naming anyone. */
const STARTERS = new Set(
  (
    "a an the this that these those it its he she they we you i his her their our my your there here " +
    "user users person people someone everyone nobody " +
    "and but or so if when while after before since because then also yet still as at by for from in into of on to with about " +
    "is was are were has had have do does did will would can could should may might must " +
    "no not never yes maybe some all each every both many most one two " +
    "today yesterday tomorrow now later earlier recently usually always often sometimes once " +
    "what who where why how which " +
    "der die das ein eine einen dem den des er es sie wir ich du ihr man nutzer nutzerin benutzer " +
    "und aber oder wenn als am im in an auf mit von zu für bei nach seit heute gestern morgen"
  ).split(" "),
);

// A period after a title or an initial does not end a sentence ("Dr. Smith", "J. Smith").
const SENTENCE_END = /(?<!\b(?:Dr|Mr|Mrs|Ms|Mx|Prof|St|Sr|Jr|Mt|Nr|vs|etc|bzw|ca|\p{Lu}))(?<=[.!?:;])\s+|\n+/u;

/**
 * Words that name someone or something: capitalised, and as the first word of
 * a sentence or line also not a common starter and not found in lowercase in
 * the text. A rough test that errs towards finding too many (in German every
 * noun counts), which only makes the guards turn down more.
 */
export function names(text: string): Set<string> {
  const out = new Set<string>();
  const lower = new Set(words(text).filter((w) => !/^\p{Lu}/u.test(w)).map(plain));
  for (const sentence of text.split(SENTENCE_END)) {
    words(sentence).forEach((w, i) => {
      if (!/^\p{Lu}/u.test(w) || w === "I") return;
      const p = plain(w);
      if (i === 0 && (STARTERS.has(p) || lower.has(p))) return;
      out.add(p);
    });
  }
  return out;
}

const wordSet = (text: string) => new Set(words(text).map(plain));

/** True when the text says something is not so, or no longer so. */
export function negated(text: string): boolean {
  return /(?<![\p{L}])(?:no|not|never|none|neither|nor|without|cannot|stopped|quit|anymore|formerly|nicht|nie|niemals|ohne|kein\p{L}*)(?![\p{L}])|n['’]t(?![\p{L}])|(?<![\p{L}])used to(?![\p{L}])/iu.test(text);
}

const subset = (a: Set<string>, b: Set<string>) => [...a].every((x) => b.has(x));

/**
 * Turns the model's answer into changes that are safe to apply. Guards:
 * a note takes part in at most one merge, replacement or rewrite; merges need
 * close embeddings, and the dropped note may not carry a number or a name the
 * kept one lacks, nor be its negation (two weddings, "likes" and "no longer
 * likes" are close embeddings too); a replacement needs a later note that is
 * at least as trusted; a rewrite keeps exactly the numbers and names it had,
 * takes new names only from the group, keeps a negation a negation, and never
 * touches what the person said in their own words; a rollup may only use
 * numbers and whole dates found in its members. Rollups themselves are only
 * changed by a new rollup.
 */
export function planDream(raw: unknown, notes: DreamNote[]): DreamPlan {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const plan: DreamPlan = { merge: [], supersede: [], rewrite: [], kind: [], rollups: [], rejected: [], ask: [] };
  const at = (v: unknown): DreamNote | undefined => (Number.isInteger(v) ? notes[v as number] : undefined);
  const list = (k: string) => (Array.isArray(r[k]) ? (r[k] as unknown[]) : []);
  const used = new Set<string>();
  const rank = (n: DreamNote) => TRUST_RANK[n.trust] ?? 1;
  const reject = (why: string) => plan.rejected.push(why);
  // The reason is shown, never stored as memory: one line, cut to WHY_CHARS.
  const why = (v: unknown): { why?: string } => {
    const text = typeof (v as { why?: unknown })?.why === "string" ? oneLine((v as { why: string }).why).slice(0, WHY_CHARS) : "";
    return text ? { why: text } : {};
  };

  for (const m of list("merge") as { keep?: unknown; drop?: unknown }[]) {
    const keep = at(m?.keep);
    if (!keep || keep.rollupOf || used.has(keep.id)) continue;
    const drop: string[] = [];
    for (const d of Array.isArray(m.drop) ? m.drop : []) {
      const n = at(d);
      if (!n || n === keep || n.rollupOf || used.has(n.id)) continue;
      const sim = cosine(keep.vec, n.vec);
      if (sim < MERGE_SIMILARITY) {
        reject(`merge ${n.id} into ${keep.id}: similarity ${sim.toFixed(2)}`);
        continue;
      }
      // Merging keeps one wording; it must not lose a number only the other note has.
      // The model is asked for the same fact, but two instances of one kind of thing are just as close.
      const kept = wordSet(keep.content);
      const unsound = !subset(numbers(n.content), numbers(keep.content))
        ? "numbers differ"
        : [...names(n.content)].some((x) => !kept.has(x))
          ? "names differ"
          : negated(n.content) !== negated(keep.content)
            ? "one of them is negated"
            : null;
      // The kept wording takes over the higher trust: it must not be a guess standing in for the person's words.
      // That is the person's call, when nothing else speaks against the merge.
      if (rank(n) > rank(keep)) {
        reject(`merge ${n.id} into ${keep.id}: would replace more trusted wording`);
        if (!unsound) plan.ask.push({ action: "merge", keep: keep.id, drop: n.id, ...why(m), blocked: "the note that would go is more trusted than the one that would stay" });
        continue;
      }
      if (unsound) {
        reject(`merge ${n.id} into ${keep.id}: ${unsound}`);
        continue;
      }
      drop.push(n.id);
      used.add(n.id);
    }
    if (drop.length) {
      used.add(keep.id);
      plan.merge.push({ keep: keep.id, drop, ...why(m) });
    }
  }

  for (const s of list("supersede") as { old?: unknown; new?: unknown }[]) {
    const old = at(s?.old);
    const next = at(s?.new);
    if (!old || !next || old === next || old.rollupOf || next.rollupOf || used.has(old.id)) continue;
    // What one conversation says is one account: one sentence of it does not outdate another.
    // The proposal is turned down and nothing else happens: both notes stay current and no
    // link is made between them. They are not sent into a dispute either, because a pair the
    // model wanted to replace is not a pair that contradicts. If they really cannot both be
    // true, a later conversation settles it, as for any two notes.
    if (old.from?.some((id) => next.from?.includes(id))) {
      reject(`supersede ${old.id} by ${next.id}: both come from the same conversation`);
      continue;
    }
    if (next.t < old.t) {
      reject(`supersede ${old.id} by ${next.id}: replacement is older`);
      continue;
    }
    const far = cosine(old.vec, next.vec) < SUPERSEDE_SIMILARITY;
    if (rank(next) < rank(old)) {
      reject(`supersede ${old.id} by ${next.id}: replacement is less trusted`);
      if (!far) plan.ask.push({ action: "supersede", old: old.id, new: next.id, ...why(s), blocked: "the later note is less trusted than the one it would replace" });
      continue;
    }
    if (far) {
      reject(`supersede ${old.id} by ${next.id}: not about the same thing`);
      continue;
    }
    used.add(old.id);
    plan.supersede.push({ old: old.id, new: next.id, ...why(s) });
  }

  for (const w of list("rewrite") as { note?: unknown; text?: unknown }[]) {
    const n = at(w?.note);
    const text = typeof w?.text === "string" ? w.text.trim() : "";
    if (!n || n.rollupOf || used.has(n.id) || !text || text === n.content) continue;
    // Every number stays; the only new ones allowed are the note's own date, whole or in parts.
    const a = numbers(n.content);
    const b = numbers(text);
    const dated = new Set([...a, day(n.t), ...numbers(day(n.t).replaceAll("-", " "))]);
    // Every name stays, and a new one (the missing subject) must come from the group.
    const after = wordSet(text);
    const known = new Set(notes.flatMap((o) => [...wordSet(o.content)]));
    const unsound = !subset(a, b) || !subset(b, dated)
      ? "numbers changed"
      : [...names(n.content)].some((x) => !after.has(x)) || [...names(text)].some((x) => !known.has(x))
        ? "names changed"
        : negated(text) !== negated(n.content)
          ? "negation changed"
          : text.length < 8 || text.length > Math.max(2 * n.content.length, n.content.length + 200, 600)
            ? "length"
            : null;
    // What the person said in their own words is only reworded when they say so.
    if (n.trust === "user_explicit") {
      reject(`rewrite ${n.id}: the person's own words`);
      if (!unsound) plan.ask.push({ action: "rewrite", id: n.id, content: text, ...why(w), blocked: "these are your own words" });
      continue;
    }
    if (unsound) {
      reject(`rewrite ${n.id}: ${unsound}`);
      continue;
    }
    used.add(n.id);
    plan.rewrite.push({ id: n.id, content: text, ...why(w) });
  }

  for (const k of list("kind") as { note?: unknown; kind?: unknown }[]) {
    const n = at(k?.note);
    if (!n || n.rollupOf || used.has(n.id) || !KINDS.includes(k.kind as (typeof KINDS)[number]) || k.kind === n.kind) continue;
    plan.kind.push({ id: n.id, kind: String(k.kind), ...why(k) });
  }

  for (const u of list("rollups") as { members?: unknown; text?: unknown }[]) {
    const text = typeof u?.text === "string" ? u.text.trim() : "";
    const picked = [...new Set((Array.isArray(u?.members) ? u.members : []).map(at).filter((n): n is DreamNote => !!n))];
    const replaces = picked.filter((n) => n.rollupOf);
    const members = new Map<string, DreamNote | undefined>();
    for (const n of picked) if (!n.rollupOf) members.set(n.id, n);
    // An earlier rollup's members stay listed even when they are outside this group.
    for (const old of replaces) for (const id of old.rollupOf!) if (!members.has(id)) members.set(id, notes.find((n) => n.id === id));
    if (!text || (text.length > ROLLUP_CHARS && !replaces.length) || members.size < ROLLUP_MIN) {
      if (text) reject(`rollup: ${members.size} members, ${text.length} characters`);
      continue;
    }
    // A date must be one of its members' dates as a whole; of a member's date, only the year may stand alone.
    const allowed = new Set<string>();
    for (const n of [...picked, ...members.values()]) {
      if (!n) continue;
      for (const x of numbers(n.content)) allowed.add(x);
      allowed.add(day(n.t));
      allowed.add(day(n.t).slice(0, 4));
    }
    const unknown = [...numbers(text)].filter((x) => !allowed.has(x));
    if (unknown.length) {
      reject(`rollup: ${unknown.length} numbers not in its members`);
      continue;
    }
    // A replaced rollup's entries must all be in the new one (its dates and numbers are the check).
    const lost = replaces.find((old) => !keepsEntries(old.content, text));
    if (lost) {
      reject(`rollup: would drop entries of rollup ${lost.id}`);
      continue;
    }
    if (text.length > ROLLUP_CHARS) {
      const page = nextPage(text, replaces, picked, notes);
      if (page) plan.rollups.push({ ...page, ...why(u) });
      else reject(`rollup: ${members.size} members, ${text.length} characters`);
      continue;
    }
    const t = Math.max(...picked.map((n) => n.t));
    plan.rollups.push({ members: [...members.keys()], replaces: replaces.map((n) => n.id), content: text, t, ...why(u) });
  }
  return plan;
}

/** The title of a list without what marks it as a further part. */
const titleOf = (content: string) => content.trim().split("\n")[0]!.trim().replace(/(?: \(continued\))?:?$/, "");

/**
 * What to write when a list no longer fits: the lists it was to replace stay, and only the new
 * entries are written, into the shortest part of the list or, when that is full too, into a part of
 * its own. The parts are the lists the model named and the others of its group with the same title.
 * An entry is new when no part has the line and it belongs to a note with its date that no part has
 * an entry for. A line that fits no such note is an old entry in other words and is left out: the
 * parts keep theirs. Only notes that got an entry are listed, so the others can still get theirs.
 * Null when nothing is new.
 */
function nextPage(text: string, named: DreamNote[], picked: DreamNote[], notes: DreamNote[]): Omit<DreamPlan["rollups"][number], "why"> | null {
  const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  const titles = new Set([text, ...named.map((r) => r.content)].map((c) => titleOf(c).toLowerCase()));
  const parts = notes.filter((n) => n.rollupOf && (named.includes(n) || titles.has(titleOf(n.content).toLowerCase())));
  const old = new Set(parts.flatMap((r) => lines(r.content).map((l) => l.toLowerCase())));
  const unlisted = lines(text).slice(1).filter((l) => !old.has(l.toLowerCase()));
  const left = picked.filter((n) => !n.rollupOf && !parts.some((r) => r.rollupOf!.includes(n.id) && r.content.includes(day(n.t))));
  // Each line goes with one note. Where a day has several, the pair with the most words in common comes first.
  const pairs = unlisted.flatMap((line) => {
    const said = wordSet(line);
    return left.filter((n) => line.includes(day(n.t))).map((n) => ({ line, n, shared: [...wordSet(n.content)].filter((w) => said.has(w)).length }));
  });
  const entryOf = new Map<DreamNote, string>();
  const placed = new Set<string>();
  for (const { line, n } of pairs.sort((a, b) => b.shared - a.shared)) {
    if (entryOf.has(n) || placed.has(line)) continue;
    entryOf.set(n, line);
    placed.add(line);
  }
  const added = [...entryOf.keys()];
  if (!added.length) return null;
  const fresh = unlisted.filter((l) => placed.has(l));
  const last = parts.reduce((a, b) => (b.content.length < a.content.length ? b : a));
  const grown = [last.content, ...fresh].join("\n");
  const t = Math.max(...added.map((n) => n.t));
  if (grown.length <= ROLLUP_CHARS) {
    return { members: [...new Set([...(last.rollupOf ?? []), ...added.map((n) => n.id)])], replaces: [last.id], content: grown, t: Math.max(t, last.t), page: true };
  }
  const own = [`${titleOf(text)} (continued):`, ...fresh].join("\n");
  return own.length <= ROLLUP_CHARS ? { members: added.map((n) => n.id), replaces: [], content: own, t, page: true } : null;
}

/** True when every number and date of an earlier rollup is still in the new text. */
export function keepsEntries(oldContent: string, newText: string): boolean {
  return subset(numbers(oldContent), numbers(newText));
}

/** Number of changes in a plan. */
export function planSize(p: DreamPlan): number {
  return p.merge.reduce((n, m) => n + m.drop.length, 0) + p.supersede.length + p.rewrite.length + p.kind.length + p.rollups.length;
}
