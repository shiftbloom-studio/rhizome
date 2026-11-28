// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { parseTimeWindow } from "../src/timewindow";

// Thursday, 26 November 2026, 10:00 UTC
const now = Date.UTC(2026, 10, 26, 10);
const day = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d);
const w = (q: string) => {
  const r = parseTimeWindow(q, now);
  return r && [new Date(r.from).toISOString().slice(0, 10), new Date(r.to - 1).toISOString().slice(0, 10)];
};

describe("parseTimeWindow", () => {
  it("returns null without a time expression", () => {
    expect(parseTimeWindow("which license do I use", now)).toBeNull();
    expect(parseTimeWindow("you may deploy with wrangler", now)).toBeNull();
    expect(parseTimeWindow("Node 26 in 2 repos", now)).toBeNull();
  });

  it("understands days in English and German", () => {
    expect(w("what did we decide yesterday")).toEqual(["2026-11-25", "2026-11-25"]);
    expect(w("was haben wir gestern entschieden")).toEqual(["2026-11-25", "2026-11-25"]);
    expect(w("vorgestern")).toEqual(["2026-11-24", "2026-11-24"]);
    expect(w("today's deploy")).toEqual(["2026-11-26", "2026-11-26"]);
    expect(w("3 days ago")).toEqual(["2026-11-23", "2026-11-23"]);
    expect(w("vor drei Tagen")).toEqual(["2026-11-23", "2026-11-23"]);
  });

  it("understands weeks, months and years", () => {
    expect(w("last week")).toEqual(["2026-11-16", "2026-11-22"]);
    expect(w("letzte Woche")).toEqual(["2026-11-16", "2026-11-22"]);
    expect(w("in der vergangenen Woche")).toEqual(["2026-11-16", "2026-11-22"]);
    expect(w("this week")).toEqual(["2026-11-23", "2026-11-26"]);
    expect(w("letzten Monat")).toEqual(["2026-10-01", "2026-10-31"]);
    expect(w("letztes Jahr")).toEqual(["2025-01-01", "2025-12-31"]);
    expect(w("vor einer Woche")).toEqual(["2026-11-16", "2026-11-22"]);
    expect(w("in the last 10 days")).toEqual(["2026-11-16", "2026-11-26"]);
    expect(w("in den letzten zwei Wochen")).toEqual(["2026-11-12", "2026-11-26"]);
    expect(w("in 2025")).toEqual(["2025-01-01", "2025-12-31"]);
  });

  it("understands month names and dates", () => {
    expect(w("im März")).toEqual(["2026-03-01", "2026-03-31"]);
    expect(w("in December")).toEqual(["2025-12-01", "2025-12-31"]);
    expect(w("March 2025")).toEqual(["2025-03-01", "2025-03-31"]);
    expect(w("am 14. März")).toEqual(["2026-03-14", "2026-03-14"]);
    expect(w("on March 14th, 2025")).toEqual(["2025-03-14", "2025-03-14"]);
    expect(w("2026-03-14")).toEqual(["2026-03-14", "2026-03-14"]);
    expect(w("am 14.03.2026")).toEqual(["2026-03-14", "2026-03-14"]);
    expect(w("2026-02")).toEqual(["2026-02-01", "2026-02-28"]);
    expect(parseTimeWindow("2026-02-30", now)).toBeNull();
  });

  it("understands weekdays", () => {
    expect(w("last Monday")).toEqual(["2026-11-23", "2026-11-23"]);
    expect(w("letzten Donnerstag")).toEqual(["2026-11-19", "2026-11-19"]);
    expect(w("am Donnerstag")).toEqual(["2026-11-26", "2026-11-26"]);
    expect(w("on friday")).toEqual(["2026-11-20", "2026-11-20"]);
  });

  it("stretches since and cuts before", () => {
    expect(w("since March")).toEqual(["2026-03-01", "2026-11-26"]);
    expect(w("seit letzter Woche")).toEqual(["2026-11-16", "2026-11-26"]);
    const before = parseTimeWindow("before March 2026", now)!;
    expect(before.from).toBe(0);
    expect(before.to).toBe(day(2026, 3, 1));
  });

  it("stretches after and reads an article before the date", () => {
    expect(w("what changed after March 3")).toEqual(["2026-03-03", "2026-11-26"]);
    expect(w("seit dem 3. März")).toEqual(["2026-03-03", "2026-11-26"]);
    expect(w("nach dem 14.03.2026")).toEqual(["2026-03-14", "2026-11-26"]);
    const before = parseTimeWindow("vor dem 3. März", now)!;
    expect([before.from, before.to]).toEqual([0, day(2026, 3, 3)]);
  });

  it("reads several dates as one range, not as the first day", () => {
    expect(w("How did my plans progress from 2026-10-01 to 2026-11-20?")).toEqual(["2026-10-01", "2026-11-20"]);
    expect(w("from July 1, 2023 to July 6, 2023")).toEqual(["2023-07-01", "2023-07-06"]);
    expect(w("between March 3 and May 20")).toEqual(["2026-03-03", "2026-05-20"]);
    expect(w("zwischen dem 3. März und dem 20. Mai")).toEqual(["2026-03-03", "2026-05-20"]);
    expect(w("vom 01.10.2026 bis 20.10.2026")).toEqual(["2026-10-01", "2026-10-20"]);
    expect(w("from March 2025 until June 2025")).toEqual(["2025-03-01", "2025-06-30"]);
    expect(w("between last Monday and yesterday")).toEqual(["2026-11-23", "2026-11-25"]);
    // Two expressions that are not a range still keep both days inside the window.
    expect(w("what did I say yesterday about the trip in March")).toEqual(["2026-03-01", "2026-11-25"]);
    // A range that reaches past now ends at now.
    expect(w("from 2026-11-01 to 2027-01-05")).toEqual(["2026-11-01", "2026-11-26"]);
    expect(parseTimeWindow("from 2027-01-05 to 2027-02-01", now)).toBeNull();
    expect(parseTimeWindow("from March 3 to May 20", now)!.text).toBe("march 3 … may 20");
  });

  it("gives a date without a year the year the range implies", () => {
    expect(w("from March 3 to May 20, 2025")).toEqual(["2025-03-03", "2025-05-20"]);
    expect(w("vom 3. März bis 20. Mai 2025")).toEqual(["2025-03-03", "2025-05-20"]);
    expect(w("from December 20 to January 5, 2026")).toEqual(["2025-12-20", "2026-01-05"]);
    // November 30 has not come yet this year, so the range is last year's.
    expect(w("from November 30 to December 5")).toEqual(["2025-11-30", "2025-12-05"]);
  });

  it("centres weeks, months and years ago on the day they point at", () => {
    const monday = Date.UTC(2026, 10, 23, 10);
    const at = (q: string) => {
      const r = parseTimeWindow(q, monday)!;
      return [new Date(r.from).toISOString().slice(0, 10), new Date(r.to - 1).toISOString().slice(0, 10)];
    };
    // 14 days before Monday the 23rd is the 9th: the week around it, not the calendar week from the 9th.
    expect(at("two weeks ago")).toEqual(["2026-11-06", "2026-11-12"]);
    expect(at("vor zwei Wochen")).toEqual(["2026-11-06", "2026-11-12"]);
    expect(at("a month ago")).toEqual(["2026-10-08", "2026-11-07"]);
    expect(at("a year ago")).toEqual(["2025-05-25", "2026-05-24"]);
    expect(at("3 days ago")).toEqual(["2026-11-20", "2026-11-20"]);
  });

  it("does not read version numbers or the verb may as dates", () => {
    expect(parseTimeWindow("is Python 3.11.24 still supported", now)).toBeNull();
    expect(parseTimeWindow("release 1.2.26 broke the build", now)).toBeNull();
    expect(parseTimeWindow("the address 10.1.2.26 is taken", now)).toBeNull();
    expect(parseTimeWindow("5 may be enough", now)).toBeNull();
    expect(w("am 14.3.26")).toEqual(["2026-03-14", "2026-03-14"]);
    expect(w("what did I do on 5 May")).toEqual(["2026-05-05", "2026-05-05"]);
    expect(w("the 5th May meeting")).toEqual(["2026-05-05", "2026-05-05"]);
    expect(w("5 May 2025")).toEqual(["2025-05-05", "2025-05-05"]);
  });

  it("treats recently as the last 30 days and never reaches past now", () => {
    const r = parseTimeWindow("what did I say recently about rhizome", now)!;
    expect(r.to).toBe(now + 1);
    expect(r.from).toBe(now - 30 * 86_400_000);
    expect(parseTimeWindow("neulich", now)).not.toBeNull();
    expect(parseTimeWindow("on 2027-01-05", now)).toBeNull();
  });
});
