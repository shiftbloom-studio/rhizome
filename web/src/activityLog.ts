// SPDX-License-Identifier: MIT
//
// The activity log in plain words: who did what, for the page "What your agents did" (Activity.tsx).
// The log holds ids, scopes and counts. A sentence is made of those alone: the text of a note comes with
// the answer only while the note exists (src/explorer.ts), so a deleted note has none here.

/** One row of GET /ui/api/activity. */
export interface Entry {
  at: string;
  client: string;
  action: string;
  detail: unknown;
}

/** An agent of the person, also one that is no longer connected. */
export interface Agent {
  id: string;
  name: string;
  connectedAt: number;
}

export interface ActivityLog {
  activity: Entry[];
  agents: Agent[];
  /** The first words of the notes and conversations the rows name, those that still exist. */
  texts: Record<string, string>;
  /** Set when there are older rows: the list goes back to here. */
  back?: string;
  /** Set when the starts of agents do not go back as far as the rest. */
  startsBack?: string;
}

/** A note an agent was given when it started, in its words of today (GET /ui/api/activity/given). */
export interface GivenNote {
  id: string;
  text: string;
  scope: string;
  past: boolean;
}

export type Did = "read" | "wrote" | "deleted";
export type Who = "agent" | "you" | "rhizome" | "colleague" | "admin";

type Detail = Record<string, unknown>;
const fields = (d: unknown): Detail => (d && typeof d === "object" && !Array.isArray(d) ? (d as Detail) : {});
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

/** The note or conversation a row is about, if it is about one. */
export function refOf(e: Entry): string | null {
  const d = fields(e.detail);
  return text(d.made) ?? text(d.id) ?? text(d.note) ?? text(d.episodeId) ?? text(d.keep) ?? text(d.new);
}

export function who(client: string): Who {
  if (client.startsWith("web:")) return "you";
  if (client.startsWith("system:")) return "rhizome";
  if (client.startsWith("guest:")) return "colleague";
  if (client.startsWith("admin:")) return "admin";
  return "agent";
}

const READS = new Set(["context", "recall", "records.query", "export", "ledger.correct", "receipt", "chain.verify", "extract.none", "forget.preview"]);

export function did(action: string): Did {
  if (READS.has(action)) return "read";
  return /^forget\b|\.(delete|remove)$/.test(action) ? "deleted" : "wrote";
}

export const place = (scope: string) =>
  scope === "profile" ? "your profile" : scope.startsWith("project:") ? scope.slice(8) : scope.startsWith("agent:") ? `${scope.slice(6)}'s own notes` : scope;

function places(scopes: string[]): string {
  if (scopes.length === 0) return "your memory";
  if (scopes.length > 4) return `${scopes.length} places in your memory`;
  return new Intl.ListFormat("en-GB").format(scopes.map(place));
}

/** What a row says after the name. `times`: how many rows in a line it stands for. */
export function says(e: Entry, times = 1): string {
  const d = fields(e.detail);
  const into = text(d.scope) ? ` in ${place(text(d.scope)!)}` : "";
  const again = times > 1 ? ` ${times} times` : "";
  switch (e.action) {
    case "context": return `started and was given ${count(num(d.notes), "note")}`;
    case "recall":
      return `searched ${places(list(d.scopes))}${again || (num(d.results) ? `, ${count(num(d.results), "result")}` : " and found nothing")}`;
    case "records.query":
      return `looked up entries in ${places(list(d.scopes))}${again || (num(d.rows) ? `, ${count(num(d.rows), "result")}` : " and found nothing")}`;
    case "export": return "saved a copy of your memory";
    case "ledger.correct": return `was told that ${count(num(d.replaced) + num(d.deleted), "note")} it had read changed or went away`;
    case "receipt": return "saved a receipt for a note";
    case "chain.verify": return "checked that nobody altered the record";
    case "episode.add": return `saved a conversation${into}`;
    case "note.add": return `wrote a note${into}`;
    case "note.confirm": return "confirmed a note";
    case "note.lasts": return "kept a note that would have faded";
    case "note.revise": return "reworded a note";
    case "note.move": return `moved a note${text(d.from) ? ` from ${place(text(d.from)!)}` : ""} to your profile`;
    case "notes.import": return `brought in ${count(num(d.added), "note")}${into}`;
    case "atoms.add": {
      const n = list(d.ids).length;
      return n ? `noted ${count(n, "fact")}` : "noted nothing new";
    }
    case "reasons.add": case "reasons.set": return "noted what a decision rests on";
    case "block.put": return `rewrote a summary${into}`;
    case "block.delete": return `deleted a summary${into}`;
    case "loop.open": return `noted something left to do${into}`;
    case "loop.close": return "marked something as done";
    case "forget.item": return "deleted a memory";
    case "forget.episode": return `deleted a conversation${num(d.notes) ? ` and ${count(num(d.notes), "note")} taken from it` : ""}`;
    case "forget.loop": return "deleted something left to do";
    case "forget.preview": return "looked at what a deletion would take, and deleted nothing";
    case "forget.run": return "deleted everything on a confirmed list";
    case "atoms.backfill.remove": return `deleted ${count(num(d.removed), "fact")} drawn from older notes`;
    case "wall": return "changed a wall between projects";
    case "held.release": return "let a note out from behind a wall";
    case "held.dismiss": return "kept a note behind a wall";
    case "order.add": return "wrote a rule for your agents";
    case "order.activate": return "turned a rule on";
    case "order.disable": return "turned a rule off";
    case "order.delete": return "deleted a rule";
    case "share.open": return `opened ${text(d.scope) ? place(text(d.scope)!) : "a project"} to a colleague`;
    case "share.change": return "changed how long a colleague can read a project";
    case "share.end": return "ended a colleague's access to a project";
    case "key.issue": return d.waiting ? "issued a key to your memory that waits for your approval" : "issued a key to your memory";
    case "key.approve": return "approved a key to your memory";
    case "key.revoke": return "ended a key to your memory";
    case "link.requested": return "asked to change how you sign in";
    case "link.changed": return "changed how you sign in";
    case "link.stopped": return "stopped a change of how you sign in";
    case "link.withdrawn": return "withdrew a change of how you sign in";
    case "dream.answer": case "reason.answer": return "answered a question";
    case "dream.undo": return "took a change back";
    case "extract": return times > 1 ? `took notes from ${count(times, "conversation")}` : "took notes from a conversation";
    case "extract.none": return times > 1 ? `read ${count(times, "conversation")} and found nothing to note` : "read a conversation and found nothing to note";
    case "atoms.backfill": return "drew facts from older notes";
    case "records": return "sorted notes into entries";
    case "reflect": case "reflect.housekeeping": return "did its nightly tidying";
    case "dream": return "looked through notes for repeats and changes";
    case "dream.merge": return "merged two notes that say the same";
    case "dream.supersede": return "marked a note as replaced by a newer one";
    case "dream.rewrite": return "reworded a note so it stands on its own";
    case "dream.kind": return "filed a note under another kind";
    case "dream.rollup": return `wrote a summary of ${count(list(d.members).length, "note")}`;
    case "dream.retire": return "stopped using a summary, because a note it lists was replaced";
    case "dream.restore": return "brought a summary back that is right again";
    case "dream.relate": case "dream.relations": return "linked memories that belong together";
    case "dream.ask": case "reason.ask": return "asked you a question";
    case "dispute.settle": return "settled a contradiction";
    // An action this page does not know yet keeps its own name, so nothing goes missing.
    default: return `did something listed as “${e.action.replace(/[._-]+/g, " ")}”${again}`;
  }
}

/** Rows that follow each other and say the same are one line. */
const FOLDED = new Set(["recall", "records.query", "export", "extract", "extract.none", "records", "reflect", "reflect.housekeeping", "dream"]);

export interface Line {
  entry: Entry;
  times: number;
  /** When the first of its rows was written; `entry` is the last. */
  since: string;
}

const dayOf = (at: string) => new Date(at).toDateString();

/** Newest first, one group per day of the reader's clock. */
export function days(entries: Entry[]): { day: string; lines: Line[] }[] {
  const out: { day: string; lines: Line[] }[] = [];
  for (const e of entries) {
    let group = out.at(-1);
    if (!group || dayOf(group.day) !== dayOf(e.at)) out.push((group = { day: e.at, lines: [] }));
    const last = group.lines.at(-1);
    const same = last && FOLDED.has(e.action) && last.entry.client === e.client && last.entry.action === e.action && String(list(fields(last.entry.detail).scopes)) === String(list(fields(e.detail).scopes));
    if (same) {
      last.times++;
      last.since = e.at;
    } else group.lines.push({ entry: e, times: 1, since: e.at });
  }
  return out;
}

/** A name for every agent; two of the same name carry the day they were connected. */
export function names(agents: Agent[]): Map<string, string> {
  const plain = (a: Agent) => a.name.replace(/ \(via OAuth\)$/, "");
  const seen = new Map<string, number>();
  for (const a of agents) seen.set(plain(a), (seen.get(plain(a)) ?? 0) + 1);
  return new Map(agents.map((a) => [a.id, seen.get(plain(a))! > 1 ? `${plain(a)}, since ${new Date(a.connectedAt).toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric" })}` : plain(a)]));
}
