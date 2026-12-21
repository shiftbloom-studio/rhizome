// SPDX-License-Identifier: MIT
// The map as of any day (src/as-of.ts, migration 23): the counts kept by triggers agree with the notes
// themselves on every day and both clocks, whatever wrote, changed or deleted them.
import { describe, expect, it } from "vitest";
import { type Clock, mapCellsAsOf, mapTime, markChanged } from "../src/as-of";
import { buildingCell, cellNotes, districtRows, mapCells, nodeRows, rebuildMap, scopeCell, topicCell } from "../src/map";
import { MemoryObject } from "../src/memory-object";
import { MIGRATIONS } from "../src/schema";
import { fakeEnv, fakeState } from "./support/fake-do";

const DAY = 86_400_000;
const T0 = Date.UTC(2025, 0, 1);

function memory(upTo = MIGRATIONS.length) {
  const s = fakeState();
  for (const m of MIGRATIONS.slice(0, upTo)) s.state.storage.sql.exec(m);
  const sql = s.state.storage.sql as unknown as SqlStorage;
  const note = (id: string, created: number, over: Record<string, string | number | null> = {}) => {
    const row: Record<string, string | number | null> = {
      id, kind: "note", scope: "project:a", content: `text of ${id}`, note_kind: "fact", trust: "user_explicit", client_id: "c1", agent: "a", provider: "p",
      t_event: created, created_at: created, ...over,
    };
    const keys = Object.keys(row);
    s.db.prepare(`INSERT INTO items (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]!));
  };
  const contradicts = (a: string, b: string, at: number) =>
    s.db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, 'contradicts', 1, ?)").run(a, b, at);
  const ids = (at: number, clock: Clock, cell = topicCell("project:a", "~")) =>
    (cellNotes(sql, cell, ["project:a"], { asOf: { at, clock }, limit: 500 })?.notes ?? []).map((n) => n.id).sort();
  return { ...s, sql, note, contradicts, ids };
}

describe("map as of a day", () => {
  it("agrees with the notes on any day and both clocks after random writes", { timeout: 30_000 }, () => {
    let seed = 11;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
    const time = () => T0 + Math.floor(rnd() * 400 * DAY);
    const m = memory();
    const N = 1500;
    const alive = new Set<string>();
    for (let i = 0; i < N; i++) {
      const from = rnd() < 0.1 ? null : time();
      m.note(`n${i}`, rnd() < 0.3 ? T0 + 200 * DAY + i : time(), {
        scope: pick(["project:a", "project:b"]), note_kind: pick(["fact", "decision", null]), trust: pick(["user_explicit", "agent_inference"]),
        t_event: time(), valid_from: from, valid_to: rnd() < 0.2 ? time() : null,
      });
      alive.add(`n${i}`);
    }
    const set = (id: string, sets: string, ...args: (string | number | null)[]) => m.db.prepare(`UPDATE items SET ${sets} WHERE id = ?`).run(...args, id);
    for (let i = 0; i < N; i++) {
      const id = pick([...alive]);
      const op = rnd();
      if (op < 0.3) set(id, "status = 'superseded', expired_at = ?, valid_to = COALESCE(valid_to, ?)", time(), rnd() < 0.5 ? time() : null);
      else if (op < 0.4) set(id, "status = 'active', expired_at = NULL, valid_to = NULL");
      else if (op < 0.5) set(id, "known_from = ?", time());
      else if (op < 0.6) set(id, "topic = ?, scope = ?", pick(["~", "~"]), pick(["project:a", "project:b"]));
      else if (op < 0.7) set(id, "status = 'disputed'");
      else if (op < 0.75) set(id, "status = 'archived'");
      else if (op < 0.8) m.contradicts(id, pick([...alive]), time());
      else if (op < 0.95) {
        m.db.prepare("DELETE FROM items WHERE id = ?").run(id);
        alive.delete(id);
      }
    }
    type Item = { id: string; scope: string; kind: string; status: string; created_at: number; known_from: number | null; expired_at: number | null; valid_from: number | null; valid_to: number | null; t_event: number; trust: string };
    const rows = m.db.prepare("SELECT id, scope, COALESCE(note_kind, 'note') AS kind, status, created_at, known_from, expired_at, valid_from, valid_to, t_event, trust FROM items").all() as unknown as Item[];
    const links = m.db.prepare("SELECT src, dst, created_at FROM links").all() as { src: string; dst: string; created_at: number }[];
    const holds = (r: Item, at: number, clock: Clock) =>
      r.status !== "archived" &&
      (clock === "known"
        ? (r.known_from ?? r.created_at) <= at && (r.status !== "superseded" || (r.expired_at !== null && r.expired_at > at))
        : (r.valid_from ?? (r.valid_to === null ? r.t_event : -Infinity)) <= at && (r.valid_to ?? Infinity) > at && (r.status !== "superseded" || r.valid_to !== null));
    let seen = 0;
    for (let i = 0; i < 60; i++) {
      const at = time();
      for (const clock of ["known", "true"] as const) {
        const want = rows.filter((r) => holds(r, at, clock));
        const ids = new Set(want.map((r) => r.id));
        const disputed = new Set(links.filter((l) => ids.has(l.src) && ids.has(l.dst) && l.src !== l.dst && (clock === "true" || l.created_at <= at)).flatMap((l) => [l.src, l.dst]));
        const cells = mapCellsAsOf(m.sql, ["project:a", "project:b"], { at, clock });
        expect(cells.reduce((n, c) => n + (c.level === "scope" ? c.notes : 0), 0)).toBe(want.length);
        for (const c of cells) {
          const here = want.filter((r) => r.scope === c.scope && (!c.kind || r.kind === c.kind));
          expect(c.notes).toBe(here.length);
          expect(c.ages.month + c.ages.half + c.ages.year + c.ages.older).toBe(here.length);
          expect(c.sources.user_explicit ?? 0).toBe(here.filter((r) => r.trust === "user_explicit").length);
          if (!links.some((l) => l.src === l.dst)) expect(c.states.disputed ?? 0).toBe(here.filter((r) => disputed.has(r.id)).length);
          expect(Date.parse(c.to)).toBeLessThanOrEqual(at);
        }
        expect(m.ids(at, clock)).toEqual(want.filter((r) => r.scope === "project:a").map((r) => r.id).sort().slice(0, 500));
        seen += want.length;
        if (i % 4) continue;
        const inA = want.filter((r) => r.scope === "project:a");
        const district = districtRows(m.sql, "project:a", 2000, { asOf: { at, clock } });
        expect(district.notes.map((n) => n.id).sort()).toEqual(inA.map((r) => r.id).sort());
        if (!links.some((l) => l.src === l.dst)) expect(district.notes.filter((n) => n.status === "disputed").map((n) => n.id).sort()).toEqual(inA.filter((r) => disputed.has(r.id)).map((r) => r.id).sort());
        const some = rows.slice(i, i + 100);
        expect(nodeRows(m.sql, ["project:a"], some.map((r) => r.id), { asOf: { at, clock } }).notes.map((n) => n.id).sort()).toEqual(some.filter((r) => r.scope === "project:a" && ids.has(r.id)).map((r) => r.id).sort());
      }
      const now = mapCells(m.sql, ["project:a"]);
      markChanged(m.sql, now, ["project:a"], at);
      const fresh = rows.filter((r) => r.scope === "project:a" && holds(r, 9e15, "known") && (r.known_from ?? r.created_at) > at);
      expect(now.find((c) => c.id === scopeCell("project:a"))!.changed).toBe(fresh.length);
    }
    expect(seen).toBeGreaterThan(1000);
    // Nothing is left of a memory whose notes are all gone.
    m.db.prepare("DELETE FROM items").run();
    expect(m.db.prepare("SELECT COUNT(*) AS n FROM map_spans").get()).toEqual({ n: 0 });
  });

  it("the clocks differ where the dates do, and a forgotten note is gone from past days", () => {
    const m = memory();
    // Learned in March that the office moved in January; the old address was known since 2024.
    m.note("old", T0 - 300 * DAY, { status: "superseded", superseded_by: "new", expired_at: T0 + 70 * DAY, valid_to: T0 + 10 * DAY });
    m.note("new", T0 + 70 * DAY, { valid_from: T0 + 10 * DAY });
    expect(m.ids(T0 + 40 * DAY, "known")).toEqual(["old"]);
    expect(m.ids(T0 + 40 * DAY, "true")).toEqual(["new"]);
    expect(m.ids(T0 + 71 * DAY, "known")).toEqual(["new"]);
    m.db.prepare("DELETE FROM items WHERE id = 'old'").run();
    expect(m.ids(T0 + 40 * DAY, "known")).toEqual([]);
    expect(mapCellsAsOf(m.sql, ["project:a"], { at: T0 + 40 * DAY, clock: "known" })).toEqual([]);
  });

  it("migration 23 gives every earlier wording its own time", () => {
    const m = memory(22);
    const reworded = (id: string, at: number) => {
      m.note(id, T0, { status: "superseded", superseded_by: "n", expired_at: at });
      m.db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES ('n', ?, 'reworded_from', 1, ?)").run(id, at);
    };
    m.note("n", T0);
    reworded("w1", T0 + 30 * DAY);
    reworded("w2", T0 + 60 * DAY);
    m.state.storage.sql.exec(MIGRATIONS[22]!);
    expect([10, 40, 70].map((d) => m.ids(T0 + d * DAY, "known"))).toEqual([["w1"], ["w2"], ["n"]]);
    expect(mapCellsAsOf(m.sql, ["project:a"], { at: T0 + 40 * DAY, clock: "known" }).find((c) => c.id === buildingCell("project:a", "~", "fact"))!.notes).toBe(1);
  });

  it("keeps an earlier wording and a merged duplicate in the district of their note", () => {
    const m = memory();
    m.db.prepare("INSERT INTO entities (id, key, name, type, mentions, first_seen, last_seen) VALUES ('e', 'e', 'E', 'tool', 0, 0, 0)").run();
    for (const id of ["n", "n2", "n3", "n4"]) {
      m.note(id, T0);
      m.db.prepare("INSERT INTO mentions (ref, entity_id) VALUES (?, 'e')").run(id);
    }
    m.note("wording", T0, { status: "superseded", superseded_by: "n", expired_at: T0 + 30 * DAY });
    m.note("twin", T0, { status: "superseded", superseded_by: "n", expired_at: T0 + 30 * DAY });
    m.db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES ('n', 'wording', 'reworded_from', 1, 0), ('twin', 'n', 'merged_into', 1, 0)").run();
    m.db.prepare("UPDATE items SET known_from = ? WHERE id = 'n'").run(T0 + 30 * DAY);
    expect(rebuildMap(m.sql)).toBe(6);
    expect(m.ids(T0 + 10 * DAY, "known", topicCell("project:a", "e"))).toEqual(["n2", "n3", "n4", "twin", "wording"]);
    expect(rebuildMap(m.sql)).toBe(0);
  });

  it("draws a past day without the notes, things and links that came later, and marks what is new since a time", () => {
    const m = memory(0);
    // The memory object brings its own schema up to date.
    const mo = new MemoryObject(m.state as never, fakeEnv(() => "").env as never);
    const client = { id: "web", userId: "u1", name: "explorer", agent: "explorer", provider: "human", grants: { read: ["project:*"], write: [] } };
    m.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('user_id', 'u1')").run();
    for (const e of ["early", "late"]) m.db.prepare("INSERT INTO entities (id, key, name, type, mentions, first_seen, last_seen) VALUES (?, ?, ?, 'tool', 9, 0, ?)").run(e, e, e, T0 + 90 * DAY);
    const mention = (ref: string, e: string) => m.db.prepare("INSERT INTO mentions (ref, entity_id) VALUES (?, ?)").run(ref, e);
    m.note("a", T0, { dreamed_at: T0 + 50 * DAY, known_from: T0 + 60 * DAY });
    m.note("a-before", T0, { status: "superseded", superseded_by: "a", expired_at: T0 + 60 * DAY });
    m.db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES ('a', 'a-before', 'reworded_from', 1, ?)").run(T0 + 60 * DAY);
    m.note("b", T0 + DAY);
    m.note("c", T0 + 80 * DAY);
    mention("a", "early");
    mention("c", "late");
    m.contradicts("a-before", "b", T0 + 20 * DAY);
    const at = (day: number) => mo.graph(client, ["project:a"], 900, { asOf: { at: T0 + day * DAY, clock: "known" } });
    const ids = (g: ReturnType<typeof at>) => g.nodes.map((n) => n.id).sort();
    expect(ids(at(10))).toEqual(["a-before", "b", "early"]);
    expect(at(10).nodes.map((n) => n.status).filter(Boolean)).toEqual(["active", "active"]);
    expect(at(10).edges).toEqual([{ source: "a-before", target: "early", kind: "mentions", weight: 0.5 }]);
    expect(at(10).nodes.find((n) => n.id === "early")).toMatchObject({ weight: 1, t: null });
    expect(at(30).nodes.filter((n) => n.status === "disputed").map((n) => n.id).sort()).toEqual(["a-before", "b"]);
    expect(ids(at(85))).toEqual(["a", "b", "c", "early", "late"]);
    const then = { asOf: { at: T0 + 10 * DAY, clock: "known" as const } };
    expect(ids(mo.mapDistrict(client, "project:a", undefined, then)!)).toEqual(["a-before", "b", "early"]);
    expect(ids(mo.mapNodes(client, ["project:a"], ["a", "c", "b"], then))).toEqual(["b"]);
    const since = mo.graph(client, ["project:a"], 900, { since: T0 + 40 * DAY });
    expect(since.nodes.filter((n) => n.changed).map((n) => n.id).sort()).toEqual(["a", "c"]);
  });

  it("reads the question's time", () => {
    expect(mapTime("2026-11-03", undefined, undefined)).toEqual({ asOf: { at: Date.UTC(2026, 10, 4) - 1, clock: "known" } });
    expect(mapTime("2026-11-03T12:00:00Z", "true", "")).toEqual({ asOf: { at: Date.UTC(2026, 10, 3, 12), clock: "true" } });
    expect(mapTime(undefined, undefined, "2026-11-03")).toEqual({ since: Date.UTC(2026, 10, 3) });
    for (const bad of [mapTime("soon", undefined, undefined), mapTime("2026-11-03", "heard", undefined), mapTime("2026-11-03", undefined, "2026-11-01")]) expect(bad).toBeTypeOf("string");
  });
});
