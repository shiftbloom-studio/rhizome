// SPDX-License-Identifier: MIT
//
// The explanation layer: what a part of the map holds, in sentences. Someone who did not build the memory
// opens a crown, a topic or a building and reads what is in it, where it came from, what needs a look and
// how old it is. Everything is counted from the nodes on the map; nothing is asked of a model.

import type { Floor, GraphNode, MapCell } from "./types";

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** "a", "a and b", "a, b and c". */
const listed = (parts: string[]) => (parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const KINDS: [string, string, string][] = [
  ["decision", "decision", "decisions"],
  ["preference", "preference", "preferences"],
  ["fact", "fact", "facts"],
  ["learning", "learning", "learnings"],
];

/** What a top-level region is, by its scope. */
export function scopeKind(scope: string): string {
  if (scope === "profile") return "what holds for you everywhere";
  if (scope.startsWith("project:")) return "a project";
  if (scope.startsWith("agent:")) return "an agent's own memory";
  return "a part of the memory";
}

/** The sentences with what stands on the floors above put right behind the count of notes. */
export function withFloors([first, ...rest]: string[], count: (floor: Floor) => number): string[] {
  const summaries = count("summary") + count("statement"), key = count("statement");
  if (first === undefined || summaries === 0) return first === undefined ? [] : [first, ...rest];
  return [first, `${plural(summaries, "of them is a summary", "of them are summaries")} that dreaming wrote from the others${key ? `, and ${plural(key, "is the key statement of its topic", "are the key statements of their topics")}` : ""}.`, ...rest];
}

/** What is counted about a part of the map. */
interface Facts {
  notes: number;
  talks: number;
  trust: Map<string, number>;
  kinds: Map<string, number>;
  disputed: number;
  replaced: number;
  agents: [string, number][];
  span: [number, number] | null;
}

/** The sentences for a set of nodes, most telling first. An empty set has none. */
export function explain(nodes: GraphNode[], date: (ms: number) => string): string[] {
  const notes = nodes.filter((n) => n.type === "note");
  const count = (list: GraphNode[], pick: (n: GraphNode) => string | null) => {
    const m = new Map<string, number>();
    for (const n of list) {
      const k = pick(n);
      if (k) m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  };
  const times = nodes.map((n) => (n.type !== "entity" && n.t ? Date.parse(n.t) : Number.NaN)).filter(Number.isFinite);
  return tell(
    {
      notes: notes.length,
      talks: nodes.filter((n) => n.type === "episode").length,
      trust: count(notes, (n) => n.trust),
      kinds: count(notes, (n) => n.kind),
      disputed: notes.filter((n) => n.status === "disputed").length,
      replaced: notes.filter((n) => n.status === "superseded").length,
      agents: [...count(nodes, (n) => (n.type === "entity" ? null : n.agent))].sort((a, b) => b[1] - a[1] || Number(a[0] > b[0]) - Number(a[0] < b[0])),
      span: times.length ? [Math.min(...times), Math.max(...times)] : null,
    },
    date,
  );
}

/** The same sentences for a cell of a large memory, from the server's counts over all its notes. */
export function explainCell(c: MapCell, date: (ms: number) => string): string[] {
  const facts = { notes: c.notes, talks: 0, trust: new Map(Object.entries(c.sources)), kinds: new Map(Object.entries(c.kinds ?? {})), disputed: c.states.disputed ?? 0, replaced: c.states.superseded ?? 0, agents: [], span: [Date.parse(c.from), Date.parse(c.to)] as [number, number] };
  return tell(facts, date);
}

function tell({ notes, talks, trust, kinds, disputed, replaced, agents, span }: Facts, date: (ms: number) => string): string[] {
  if (notes + talks === 0) return [];
  const out: string[] = [];
  out.push(`${capital(listed([notes ? plural(notes, "note", "notes") : "", talks ? plural(talks, "conversation", "conversations") : ""].filter(Boolean)))}.`);

  if (notes) {
    const said = trust.get("user_explicit") ?? 0;
    const confirmed = trust.get("user_confirmed") ?? 0;
    const concluded = trust.get("agent_inference") ?? 0;
    const tool = trust.get("tool") ?? 0;
    const from = [
      said ? `you said ${said === notes ? (said === 1 ? "it" : "all of it") : said.toLocaleString()} yourself` : "",
      confirmed ? `you confirmed ${confirmed.toLocaleString()}` : "",
      concluded ? `${plural(concluded, "is", "are")} what an agent concluded` : "",
      tool ? `${plural(tool, "comes", "come")} from a tool` : "",
    ].filter(Boolean);
    if (from.length) out.push(`Of the notes, ${listed(from)}.`);

    const named = KINDS.filter(([k]) => kinds.get(k)).map(([k, one, many]) => plural(kinds.get(k)!, one, many));
    if (named.length) out.push(`${capital(listed(named))}.`);

    out.push(
      disputed
        ? `${plural(disputed, "note contradicts", "notes contradict")} another memory and ${disputed === 1 ? "waits" : "wait"} for your look.`
        : "Nothing here contradicts another memory.",
    );
    if (replaced) out.push(`${plural(replaced, "note was", "notes were")} replaced by a newer one and ${replaced === 1 ? "is" : "are"} kept as history.`);
  }

  if (agents.length) {
    const top = agents.slice(0, 3).map(([a, n]) => `${a} (${n.toLocaleString()})`);
    out.push(`Written down by ${listed(top)}${agents.length > 3 ? ` and ${plural(agents.length - 3, "other agent", "other agents")}` : ""}.`);
  }

  if (span) {
    const [first, last] = [date(span[0]), date(span[1])];
    out.push(first === last ? `All from ${first}.` : `The oldest is from ${first}, the newest from ${last}.`);
  }
  return out;
}
