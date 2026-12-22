// SPDX-License-Identifier: MIT
//
// A view as a link: what the map shows (view, reading, picked classes, scopes, depth, the day, the open note,
// the journal, a search) travels in the fragment of the address. The fragment never reaches the server, so
// scope names, note ids and search words stay out of request logs. The link holds no memory content and
// grants nothing: whoever opens it signs in and sees what they may see.

import type { Floor } from "./types";
import { isDay, type Moment } from "./moment";

export interface ViewState {
  view: "grove" | "graph";
  reading: string;
  /** Classes picked in the legend. */
  only: string[];
  /** Null shows every scope. */
  scopes: string[] | null;
  /** The floor being read, when it is not the ground floor. */
  floor: Floor | null;
  depth: number;
  /** The past day the map is read as of, and the clock; null for today. */
  past: Moment | null;
  review: boolean;
  /** The open note, conversation or entity. */
  note: string | null;
  journal: boolean;
  /** The search that is shown. */
  q: string;
}

/** Ids, scope names and class keys are short and made of these characters; anything else in a link is dropped. */
const NAME = /^[\w:.@/-]{1,200}$/;
const safe = (v: string): string => {
  try {
    return decodeURIComponent(v);
  } catch {
    return "";
  }
};
const list = (v: string | null): string[] => (v ? v.split(",").map(safe).filter((x) => NAME.test(x)).slice(0, 200) : []);
const join = (v: readonly string[]): string => v.map(encodeURIComponent).join(",");

/** The fragment for a view, without "#". What is as a fresh visit shows it is left out, so the plain view has none. */
export function encodeView(s: Partial<ViewState>): string {
  const p = new URLSearchParams();
  if (s.view && s.view !== "grove") p.set("view", s.view);
  if (s.reading && s.reading !== "glance") p.set("read", s.reading);
  if (s.only?.length) p.set("only", join(s.only));
  if (s.scopes) p.set("scopes", join(s.scopes));
  if (s.floor) p.set("floor", s.floor);
  if (s.depth) p.set("depth", String(Math.round(s.depth * 100) / 100));
  if (s.past) p.set("day", s.past.day);
  if (s.past?.clock === "true") p.set("clock", "true");
  if (s.review) p.set("review", "1");
  if (s.note) p.set("note", s.note);
  if (s.journal) p.set("journal", "1");
  if (s.q) p.set("q", s.q);
  return p.toString();
}

/** What a fragment asks for. Anything it does not name, or names badly, is absent: the caller keeps its own start. */
export function decodeView(hash: string): Partial<ViewState> {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const out: Partial<ViewState> = {};
  const view = p.get("view");
  if (view === "grove" || view === "graph") out.view = view;
  const read = p.get("read");
  if (read && NAME.test(read)) out.reading = read;
  if (p.has("only")) out.only = list(p.get("only"));
  if (p.has("scopes")) out.scopes = list(p.get("scopes"));
  const floor = p.get("floor");
  if (floor === "summary" || floor === "statement") out.floor = floor;
  const depth = Number(p.get("depth"));
  if (p.has("depth") && Number.isFinite(depth) && depth >= 0 && depth <= 1) out.depth = depth;
  const day = p.get("day") ?? "";
  if (isDay(day)) out.past = { day, clock: p.get("clock") === "true" ? "true" : "known" };
  if (p.get("review") === "1") out.review = true;
  const note = p.get("note");
  if (note && NAME.test(note)) out.note = note;
  if (p.get("journal") === "1") out.journal = true;
  const q = p.get("q");
  if (q) out.q = q.slice(0, 500);
  return out;
}

/** The fragment of this visit. */
export function openedHash(): string {
  return typeof window === "undefined" ? "" : window.location.hash;
}
