// SPDX-License-Identifier: MIT
//
// Sharing in the explorer (docs/sharing.md): the calls, and the words both sides read.

import { call } from "./api";
import type { MapCell } from "./types";

export type Purpose = "absence" | "role_change" | "shared_work";
export const PURPOSES: { id: Purpose; says: string }[] = [
  { id: "absence", says: "I am away" },
  { id: "role_change", says: "My role changes" },
  { id: "shared_work", says: "We work on it together" },
];
export const purposeOf = (p: Purpose) => PURPOSES.find((x) => x.id === p)?.says ?? p;

export interface Given {
  id: string;
  scope: string;
  guest: { name: string; email: string | null };
  purpose: Purpose;
  from: string;
  until: string;
  state: "planned" | "open" | "ended";
  endedAt?: string;
  endedBy?: "you" | "guest" | "admin";
  /** Per UTC day, newest first, with the time of the last read. */
  reads: { day: string; reads: number; last: string }[];
}
export interface Received {
  id: string;
  scope: string;
  holder: { name: string };
  purpose: Purpose;
  from: string;
  until: string;
}

export interface SharedNote {
  id: string;
  label: string;
  kind: string;
  trust: string;
  status: string;
  agent: string;
  provider: string;
  t: string | null;
  topic: string | null;
  /** Who wrote it, when that was not the person whose memory it is. */
  author: string | null;
}
interface Contents {
  scope: string;
  notes: number;
  summary: { text: string; writtenAt: string } | null;
  loops: { id: string; content: string; dueAt: string | null; openedAt: string }[];
}
export interface Preview extends Contents {
  /** With the full text, so nothing is opened unseen. */
  list: (SharedNote & { content: string })[];
  next: string | null;
  kept: { profile: number; agents: number; projects: { scope: string; notes: number }[]; conversations: number; held: number; archived: number };
}
/** A name on the map can be held back: a topic is named after something the notes mention. */
export type GuestCell = Omit<MapCell, "label" | "scope" | "topic"> & { label: string | null };
/** The cells of a shared project as the map draws them. Their ids say which topic they belong to (src/map.ts). */
export function toCells(cells: readonly GuestCell[], scope: string): MapCell[] {
  const prefix = `t/${scope}/`;
  return cells.map((c) => {
    const topic = c.level === "scope" ? undefined : (c.level === "topic" ? c.id : (c.parent ?? "")).slice(prefix.length);
    return { ...c, scope, ...(topic === undefined ? {} : { topic }), label: c.label ?? "unnamed topic" };
  });
}
export interface Overview extends Contents {
  id: string;
  holder: { name: string };
  purpose: Purpose;
  from: string;
  until: string;
  cells: GuestCell[];
}
export interface SharedDetail {
  id: string;
  content: string;
  kind: string;
  trust: string;
  status: string;
  origin: string;
  agent: string;
  provider: string;
  author: { id: string; name: string } | null;
  t: string | null;
  validFrom: string | null;
  validTo: string | null;
  supersededBy: string | null;
  fromConversation: boolean;
  links: { id: string; kind: string; direction: "in" | "out"; label: string; status: string }[];
}
export interface Activity {
  day: string;
  at: string;
  what: "overview" | "notes" | "note" | "search" | "walk";
  times: number;
  notes: number;
  id: string | null;
  label: string | null;
}

/** Where a stop of the handover walk stands for the colleague (src/walk.ts). */
export type StopState = "open" | "changed" | "read" | "skipped" | "asked" | "answered";
export interface Stop {
  id: string;
  label: string;
  kind: string;
  topic: string;
  state: StopState;
}
/** `handedOver` = `takenIn` + `open`; the other three are part of `open`. */
export interface WalkCounts {
  handedOver: number;
  takenIn: number;
  open: number;
  skipped: number;
  asked: number;
  answered: number;
}
export interface WalkQuestion {
  id: string;
  note: string;
  question: string;
  askedAt: string;
  answer: string | null;
  answeredAt: string | null;
}
export interface Walk {
  stops: Stop[];
  next: string | null;
  counts: WalkCounts;
  questions: WalkQuestion[];
}
export interface WalkWritten {
  counts: WalkCounts;
  stop: { id: string; state: StopState };
  question?: WalkQuestion;
}
/** A colleague's question, for the holder. `open`: an answer would still reach them. `from` is null when their account is gone. */
export interface ColleagueQuestion extends WalkQuestion {
  share: string;
  scope: string;
  noteText: string;
  from: string | null;
  open: boolean;
}
export interface Walks {
  counts: Record<string, WalkCounts>;
  questions: ColleagueQuestion[];
}
/** As the server counts them (src/walk.ts). */
export const MAX_QUESTION = 1000;
export const MAX_ANSWER = 4000;

const at = (id: string) => `/shared/${encodeURIComponent(id)}`;
export const sharing = {
  list: () => call<{ given: Given[]; received: Received[] }>("GET", "/shares"),
  person: (email: string) => call<{ name: string; email: string }>("POST", "/shares/person", { email }),
  preview: (scope: string, cursor?: string) => call<Preview>("GET", `/shares/preview?${new URLSearchParams({ scope, ...(cursor ? { cursor } : {}) })}`),
  open: (s: { scope: string; email: string; purpose: Purpose; until: string }) => call<Given>("POST", "/shares", s),
  change: (id: string, until: string) => call<Given>("PATCH", `/shares/${encodeURIComponent(id)}`, { until }),
  end: (id: string) => call<{ ended: true }>("DELETE", `/shares/${encodeURIComponent(id)}`),
  activity: (id: string) => call<{ reads: Activity[] }>("GET", `/shares/${encodeURIComponent(id)}/activity`),
  overview: (id: string) => call<Overview>("GET", at(id)),
  notes: (id: string, cell: string, cursor?: string) => call<{ notes: SharedNote[]; next: string | null }>("GET", `${at(id)}/notes?${new URLSearchParams({ cell, limit: "500", ...(cursor ? { cursor } : {}) })}`),
  note: (id: string, note: string) => call<SharedDetail>("GET", `${at(id)}/note?${new URLSearchParams({ id: note })}`),
  search: (id: string, query: string) => call<{ notes: SharedNote[] }>("POST", `${at(id)}/search`, { query, limit: 50 }),
  walk: (id: string, cursor?: string) => call<Walk>("GET", `${at(id)}/walk${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
  mark: (id: string, note: string, mark: "read" | "skipped" | null) => call<WalkWritten>("PUT", `${at(id)}/walk/mark`, { id: note, mark }),
  ask: (id: string, note: string, question: string) => call<WalkWritten>("POST", `${at(id)}/walk/questions`, { id: note, question }),
  withdraw: (id: string, question: string) => call<WalkWritten>("DELETE", `${at(id)}/walk/questions/${encodeURIComponent(question)}`),
  walks: () => call<Walks>("GET", "/shares/walks"),
  answer: (question: string, answer: string) => call<{ answered: true }>("POST", `/shares/questions/${encodeURIComponent(question)}/answer`, { answer }),
  removeQuestion: (question: string) => call<{ removed: true }>("DELETE", `/shares/questions/${encodeURIComponent(question)}`),
};

/** Whether the server said that something is not there (or no longer). */
export const isGone = (e: unknown) => (e as { status?: number }).status === 404;

// ---- the address of a shared project. It names the share only; whoever opens it signs in and needs the share.

export const sharedHash = (id: string) => `#shared=${encodeURIComponent(id)}`;
export function sharedIn(hash: string): string | null {
  const id = new URLSearchParams(hash.replace(/^#/, "")).get("shared");
  return id && /^[\w-]{1,64}$/.test(id) ? id : null;
}

// ---- dates. A share ends at the end of a day where the holder is.

/** The server allows 92 days; the end of the last day has to lie within them. */
export const MAX_DAYS = 91;
const two = (n: number) => String(n).padStart(2, "0");
/** The day some days from now, as a date field writes it. */
export function dayFrom(now: Date, days: number): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
/** The last second of a day in this browser's time zone, or null when it is no date. */
export function endOfDay(day: string): string | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(day);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59);
  return d.getDate() === Number(m[3]) ? d.toISOString() : null;
}
/** The explorer speaks English, so its dates do too. */
export const longDay = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
export const shortDay = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
export const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
/** "Ends today", "3 days left". */
export function left(until: string, now: Date): string {
  const end = new Date(until);
  const days = Math.round((Date.UTC(end.getFullYear(), end.getMonth(), end.getDate()) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86_400_000);
  return days <= 0 ? "ends today" : days === 1 ? "ends tomorrow" : `${days} days left`;
}

/** Who wrote a note: the person, and the agent they wrote it with. `holder` is the person whose memory it is. */
export function writtenBy(n: { author: string | null; agent: string; provider: string }, holder: string): string {
  const person = n.author || holder;
  if (n.agent === "web") return person;
  // Roundups and summaries come from rhizome itself.
  return n.agent === "rhizome" ? `rhizome, from ${person === "you" ? "your" : `${person}'s`} notes` : `${person}, through ${n.agent}`;
}

const counted = (n: number, one: string, many: string) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
/** Why notes are still open, for either side: "2 skipped, 1 waiting for your answer". `answers` names whose answer. */
export function openBecause(c: WalkCounts, answers: string, reader: string): string {
  return [
    ...(c.skipped ? [`${c.skipped.toLocaleString("en")} skipped`] : []),
    ...(c.asked ? [`${c.asked.toLocaleString("en")} waiting for ${answers} answer`] : []),
    ...(c.answered ? [`${counted(c.answered, "answer", "answers")} ${reader} not read yet`] : []),
  ].join(", ");
}
