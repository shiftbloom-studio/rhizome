// SPDX-License-Identifier: MIT
//
// A view as a link: what the map shows (view, reading, picked classes, scopes, depth, time, the open note,
// the journal, a search) travels in the fragment of the address. The fragment never reaches the server, so
// scope names, note ids and search words stay out of request logs. The link holds no memory content and
// grants nothing: whoever opens it signs in and sees what they may see.

export interface ViewState {
  view: "grove" | "graph";
  reading: string;
  /** Classes picked in the legend. */
  only: string[];
  /** Null shows every scope. */
  scopes: string[] | null;
  depth: number;
  /** Step of the time slider, or null for all time. */
  time: number | null;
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
  if (s.reading && s.reading !== "source") p.set("read", s.reading);
  if (s.only?.length) p.set("only", join(s.only));
  if (s.scopes) p.set("scopes", join(s.scopes));
  if (s.depth) p.set("depth", String(Math.round(s.depth * 100) / 100));
  if (s.time != null) p.set("time", String(Math.round(s.time)));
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
  const depth = Number(p.get("depth"));
  if (p.has("depth") && Number.isFinite(depth) && depth >= 0 && depth <= 1) out.depth = depth;
  const time = Number(p.get("time"));
  if (p.has("time") && Number.isInteger(time) && time >= 0) out.time = time;
  if (p.get("review") === "1") out.review = true;
  const note = p.get("note");
  if (note && NAME.test(note)) out.note = note;
  if (p.get("journal") === "1") out.journal = true;
  const q = p.get("q");
  if (q) out.q = q.slice(0, 500);
  return out;
}

const RETURN_KEY = "rhizome:return-view";

/** Before a sign-in takes the person away: sign-in pages drop the fragment, so it waits here for the way back. */
export function keepForReturn(hash: string): void {
  try {
    // Only what a link may hold is kept, written out again from its checked parts.
    const view = encodeView(decodeView(hash));
    if (view) sessionStorage.setItem(RETURN_KEY, view);
  } catch {
    // Private mode: the person lands on the plain view.
  }
}

/** The fragment of this visit, or the one a sign-in interrupted. */
export function openedHash(): string {
  if (typeof window === "undefined") return "";
  try {
    const kept = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    return window.location.hash.length > 1 ? window.location.hash : (kept ?? "");
  } catch {
    return window.location.hash;
  }
}
