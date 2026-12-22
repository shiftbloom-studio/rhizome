// SPDX-License-Identifier: MIT
//
// The example memory of the first visit (Example.tsx). Everything in it is invented: Maren runs a joinery workshop.
// It lives in this file only. No request carries it, so looking at it leaves nothing behind.

import type { Graph, GraphEdge, GraphNode } from "./types";

type Who = "said" | "confirmed" | "concluded";
/** id, project (null: about the person), kind, who, days ago, text, what it names. */
type Row = [id: string, project: string | null, kind: string, who: Who, days: number, text: string, names: string];

const ROWS: Row[] = [
  ["me-1", null, "preference", "said", 210, "I plan the week on Friday afternoon, never on Monday.", "Planning"],
  ["me-2", null, "preference", "said", 96, "Send me prices with VAT included. I mix them up otherwise.", "Prices"],
  ["me-3", null, "preference", "confirmed", 40, "Maren answers customers before ten in the morning.", "Customers"],
  ["me-4", null, "fact", "concluded", 18, "Maren seems to turn down jobs that need work on Saturdays.", "Planning"],
  ["me-5", null, "preference", "said", 150, "Offers go out on one page. Nobody reads the second.", "Prices"],
  ["me-6", null, "fact", "said", 260, "Tomas stands in for me when I am away.", "Tomas,Planning"],
  ["me-7", null, "preference", "said", 12, "Call customers about delays. Do not write to them.", "Customers"],
  ["me-8", null, "learning", "confirmed", 75, "A drawing settles more questions with a customer than an hour on the phone.", "Customers"],

  ["ki-1", "project:kitchen-lindgren", "decision", "said", 9, "The Lindgren kitchen gets oak fronts instead of ash.", "Oak,Fronts"],
  ["ki-2", "project:kitchen-lindgren", "fact", "said", 16, "The Lindgrens have two dogs. The lower fronts will be scratched every day.", "Fronts,Lindgren family"],
  ["ki-3", "project:kitchen-lindgren", "fact", "confirmed", 14, "Ash would arrive five weeks later than oak.", "Oak,Delivery"],
  ["ki-4", "project:kitchen-lindgren", "learning", "said", 120, "Oiled oak can be sanded and repaired on site. Lacquer cannot.", "Oak,Fronts"],
  ["ki-5", "project:kitchen-lindgren", "fact", "confirmed", 48, "The kitchen is due on 12 March.", "Delivery"],
  ["ki-6", "project:kitchen-lindgren", "fact", "said", 6, "The kitchen is due on 26 March, after the floor is done.", "Delivery"],
  ["ki-7", "project:kitchen-lindgren", "fact", "said", 33, "The worktop is 94 cm high. Both of them are tall.", "Lindgren family,Worktop"],
  ["ki-8", "project:kitchen-lindgren", "decision", "said", 30, "The worktop is ordered in stone, 20 mm.", "Worktop"],
  ["ki-9", "project:kitchen-lindgren", "fact", "concluded", 21, "The Lindgrens prefer handles over push-to-open doors.", "Lindgren family,Fronts"],
  ["ki-10", "project:kitchen-lindgren", "note", "said", 5, "Ask the electrician about the socket behind the oven.", "Delivery"],
  ["ki-11", "project:kitchen-lindgren", "fact", "confirmed", 28, "The stone needs two people and a van with a rack.", "Worktop,Delivery"],

  ["mo-1", "project:new-workshop", "decision", "said", 25, "We move into the hall on Mill Street in June.", "Mill Street,Move"],
  ["mo-2", "project:new-workshop", "fact", "confirmed", 60, "The lease on the old workshop ends on 31 July.", "Move,Lease"],
  ["mo-3", "project:new-workshop", "fact", "said", 52, "The hall on Mill Street has a loading door a lorry fits through.", "Mill Street"],
  ["mo-4", "project:new-workshop", "fact", "confirmed", 11, "The landlord says the hall may be used until 8 pm.", "Mill Street,Lease"],
  ["mo-5", "project:new-workshop", "fact", "concluded", 4, "The hall on Mill Street has to be quiet after 6 pm.", "Mill Street,Lease"],
  ["mo-6", "project:new-workshop", "fact", "said", 44, "The big saw needs a floor that carries 1.2 tonnes.", "Machines,Mill Street"],
  ["mo-7", "project:new-workshop", "learning", "said", 230, "At the last move the dust extraction took longest. Book it first.", "Machines,Move"],
  ["mo-8", "project:new-workshop", "note", "said", 20, "Get two offers for moving the machines.", "Machines,Move"],
  ["mo-9", "project:new-workshop", "fact", "confirmed", 38, "Electricity on Mill Street is laid for all four machines.", "Machines,Mill Street"],

  ["ap-1", "project:apprentices", "decision", "said", 35, "We take on two apprentices this year.", "Apprentices"],
  ["ap-2", "project:apprentices", "fact", "said", 70, "Tomas trains the apprentices. He has the certificate.", "Tomas,Apprentices"],
  ["ap-3", "project:apprentices", "learning", "confirmed", 200, "A trial week tells more than an interview.", "Trial week"],
  ["ap-4", "project:apprentices", "fact", "said", 15, "Three people come for a trial week in February.", "Trial week,Apprentices"],
  ["ap-5", "project:apprentices", "preference", "said", 190, "Every apprentice builds something of their own in the first month.", "Apprentices"],
  ["ap-6", "project:apprentices", "note", "said", 8, "Order safety shoes before the trial week.", "Trial week"],
  ["ap-7", "project:apprentices", "fact", "confirmed", 55, "Vocational school is on Tuesday and Wednesday.", "Apprentices"],
];

/** How two notes belong together, read from the first to the second. */
const LINKS: [from: string, kind: "supports" | "supersedes" | "contradicts", to: string][] = [
  ["ki-2", "supports", "ki-1"],
  ["ki-3", "supports", "ki-1"],
  ["ki-4", "supports", "ki-1"],
  ["mo-2", "supports", "mo-1"],
  ["mo-3", "supports", "mo-1"],
  ["mo-9", "supports", "mo-1"],
  ["ap-2", "supports", "ap-1"],
  ["ki-6", "supersedes", "ki-5"],
  ["mo-5", "contradicts", "mo-4"],
];

/** Places to begin: each opens one note. */
export const QUESTIONS: { asks: string; note: string }[] = [
  { asks: "Why oak for the kitchen?", note: "ki-1" },
  { asks: "When is the kitchen due?", note: "ki-6" },
  { asks: "How late may the new hall be used?", note: "mo-4" },
];

const TRUST: Record<Who, string> = { said: "user_explicit", confirmed: "user_confirmed", concluded: "agent_inference" };
const SAYS: Record<Who, string> = { said: "Maren wrote this", confirmed: "An assistant noted this and Maren confirmed it", concluded: "An assistant concluded this. Maren has not confirmed it" };

export interface ExampleNote {
  id: string;
  text: string;
  /** Who it comes from, as a sentence without its period. */
  source: string;
  at: number;
  links: { says: string; id: string; text: string }[];
}

const DAY = 86_400_000;
const entity = (name: string) => `about:${name}`;

export function exampleMemory(now: number): { graph: Graph; notes: ReadonlyMap<string, ExampleNote> } {
  const replaced = new Set(LINKS.filter(([, kind]) => kind === "supersedes").map(([, , to]) => to));
  const disputed = new Set(LINKS.filter(([, kind]) => kind === "contradicts").flatMap(([from, , to]) => [from, to]));
  const text = new Map(ROWS.map(([id, , , , , t]) => [id, t] as const));
  const nodes: GraphNode[] = ROWS.map(([id, project, kind, who, days, label]) => ({
    id, type: "note", label, scope: project ?? "profile", kind, trust: TRUST[who], status: replaced.has(id) ? "superseded" : disputed.has(id) ? "disputed" : "active",
    importance: kind === "decision" ? 0.8 : 0.5, agent: null, provider: null, t: new Date(now - days * DAY).toISOString(), weight: 1,
  }));
  const edges: GraphEdge[] = LINKS.map(([source, kind, target]) => ({ source, target, kind, weight: 1 }));
  const names = new Map<string, number>();
  for (const [id, , , , , , named] of ROWS) {
    for (const name of named.split(",")) {
      names.set(name, (names.get(name) ?? 0) + 1);
      edges.push({ source: id, target: entity(name), kind: "mentions", weight: 1 });
    }
  }
  for (const [name, weight] of names) nodes.push({ id: entity(name), type: "entity", label: name, scope: null, kind: "topic", trust: null, status: null, importance: 0.5, agent: null, provider: null, t: null, weight });

  const linksOf = (id: string) =>
    LINKS.flatMap(([from, kind, to]) => {
      if (from !== id && to !== id) return [];
      const other = from === id ? to : from;
      const says = kind === "contradicts" ? "This note says something else" : kind === "supersedes" ? (from === id ? "It took the place of" : "Replaced by") : from === id ? "A reason for" : "Because";
      return [{ says, id: other, text: text.get(other)! }];
    });
  const notes = new Map(ROWS.map(([id, , , who, days, t]) => [id, { id, text: t, source: SAYS[who], at: now - days * DAY, links: linksOf(id) }] as const));
  return { graph: { nodes, edges, truncated: false }, notes };
}
