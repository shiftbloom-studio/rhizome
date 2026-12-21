// SPDX-License-Identifier: MIT
//
// The time the map is asked about: today, a past day on one of two clocks, or today compared with the last visit
// (src/as-of.ts answers these). A day is the reader's own calendar day and counts to its end.

export type Clock = "known" | "true";
/** A past day. Null in its place means today. */
export interface Moment {
  /** YYYY-MM-DD */
  day: string;
  clock: Clock;
}
export interface Asked {
  past: Moment | null;
  /** ISO time to compare today with. A past day has no such comparison. */
  since: string | null;
}

const DAY = 86_400_000;
const pad = (n: number, to: number) => String(n).padStart(to, "0");
const parts = (day: string) => day.split("-").map(Number) as [number, number, number];

export const dayOf = (t: number): string => {
  const d = new Date(t);
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`;
};
/** `n` days after a day (before it when negative). */
export const addDays = (day: string, n: number): string => {
  const [y, m, d] = parts(day);
  return dayOf(new Date(y, m - 1, d + n).getTime());
};
/** Calendar days from one day to another, also across a clock change. */
export const daysBetween = (from: string, to: string): number => {
  const [a, b] = [from, to].map((day) => {
    const [y, m, d] = parts(day);
    return Date.UTC(y, m - 1, d);
  }) as [number, number];
  return Math.round((b - a) / DAY);
};
/** The last millisecond of a day. */
export const endOfDay = (day: string): number => {
  const [y, m, d] = parts(day);
  return new Date(y, m - 1, d + 1).getTime() - 1;
};
export const isDay = (day: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(day) && addDays(day, 0) === day;
export const sayDay = (day: string): string => new Date(endOfDay(day)).toLocaleDateString(undefined, { dateStyle: "medium" });

/** The query parameters for a question about the map. */
export const timeQuery = ({ past, since }: Asked): Record<string, string> =>
  past ? { asOf: new Date(endOfDay(past.day)).toISOString(), clock: past.clock } : since ? { since } : {};

const VISIT_KEY = "rhizome:visit";
/** Someone who comes back after this long starts a new visit; a reload does not. */
const GAP = 30 * 60_000;
type Visit = { seen?: number; last?: number | null };

const readVisit = (): Visit => {
  try {
    return (JSON.parse(localStorage.getItem(VISIT_KEY) ?? "{}") as Visit | null) ?? {};
  } catch {
    return {};
  }
};
const writeVisit = (v: Visit) => {
  try {
    localStorage.setItem(VISIT_KEY, JSON.stringify(v));
  } catch {
    // Private mode: there is no last visit to compare with.
  }
};

/** When the visit before this one ended, on this device; null on the first one. Called when someone arrives. */
export function lastVisit(now = Date.now()): string | null {
  const { seen, last } = readVisit();
  const ended = typeof seen === "number" && now - seen > GAP ? seen : typeof last === "number" ? last : null;
  writeVisit({ seen: now, last: ended });
  return ended === null ? null : new Date(ended).toISOString();
}

/** The visit goes on: what happens until now is not news on the next one. */
export const stillHere = (now = Date.now()): void => writeVisit({ ...readVisit(), seen: now });
