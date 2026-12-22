// SPDX-License-Identifier: MIT
// The floors and the lines of the map (src/floors.ts, migration 29): what stands above the ground is part of the
// building's own counts on every day, and a line never says more than the notes of the scopes asked for.
import { describe, expect, it } from "vitest";
import { mapCellsAsOf, type Clock } from "../src/as-of";
import { addFloors, floorsOf, mapLines as linesInParts } from "../src/floors";
import { buildingCell, mapCells, placeSummaries, rebuildMap } from "../src/map";
import { MIGRATIONS } from "../src/schema";
import { fakeState } from "./support/fake-do";

/** All parts at once. */
const mapLines = (...of: Parameters<typeof linesInParts>) => {
  const work = linesInParts(...of);
  let part = work.next();
  while (!part.done) part = work.next();
  return part.value;
};

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const NOW = Date.UTC(2026, 11, 17);

function memory() {
  const s = fakeState();
  for (const m of MIGRATIONS) s.state.storage.sql.exec(m);
  const sql = s.state.storage.sql as unknown as SqlStorage;
  const note = (id: string, scope: string, t: number, origin = "agent") =>
    s.db
      .prepare(
        `INSERT INTO items (id, kind, scope, content, note_kind, trust, client_id, agent, provider, t_event, created_at, origin)
         VALUES (?, 'note', ?, ?, 'fact', 'agent_inference', 'c1', 'a', 'p', ?, ?, ?)`,
      )
      .run(id, scope, `text of ${id}`, t, t, origin);
  const mention = (ref: string, entity: string) => {
    s.db.prepare("INSERT OR IGNORE INTO entities (id, key, name, type, mentions, first_seen, last_seen) VALUES (?, ?, ?, 'tool', 0, 0, 0)").run(entity, entity, entity.toUpperCase());
    s.db.prepare("INSERT INTO mentions (ref, entity_id) VALUES (?, ?)").run(ref, entity);
  };
  const summary = (id: string, scope: string, t: number, of: string[]) => {
    note(id, scope, t, "reflection");
    for (const n of of) s.db.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, 'rolls_up', 1, ?)").run(id, n, t);
  };
  return { ...s, sql, note, mention, summary };
}

/** Project a: ten notes on postgres and ten on kafka, two of the latter name both and stand on postgres; three summaries on postgres, one on kafka. Project b: five notes on kafka. */
function filled() {
  const m = memory();
  for (const topic of ["postgres", "kafka"]) for (let i = 0; i < 10; i++) {
    m.note(`${topic}${i}`, "project:a", T0 + i * DAY);
    m.mention(`${topic}${i}`, topic);
  }
  m.mention("kafka0", "postgres");
  m.mention("kafka1", "postgres");
  for (let i = 0; i < 5; i++) {
    m.note(`b${i}`, "project:b", T0 + i * DAY);
    m.mention(`b${i}`, "kafka");
  }
  m.summary("small", "project:a", T0 + 20 * DAY, ["postgres0", "postgres1"]);
  m.summary("big", "project:a", T0 + 30 * DAY, ["postgres0", "postgres1", "postgres2", "postgres3"]);
  m.summary("late", "project:a", T0 + 40 * DAY, ["postgres4", "postgres5", "postgres6"]);
  m.summary("alone", "project:a", T0 + 30 * DAY, ["kafka2", "kafka3"]);
  rebuildMap(m.sql, NOW);
  return m;
}

const at = (day: number, clock: Clock = "known") => ({ asOf: { at: T0 + day * DAY, clock } });

describe("floors", () => {
  it("puts a summary on its notes' topic and makes the one that rests on most notes the key statement", () => {
    const m = filled();
    expect(Object.fromEntries(floorsOf(m.sql, ["project:a"]))).toEqual({ small: "summary", big: "statement", late: "summary", alone: "summary" });
    expect(m.db.prepare("SELECT id, topic FROM items WHERE origin = 'reflection' ORDER BY id").all()).toEqual([
      { id: "alone", topic: "kafka" }, { id: "big", topic: "postgres" }, { id: "late", topic: "postgres" }, { id: "small", topic: "postgres" },
    ]);
    // Placed is placed: the next runs write nothing.
    expect(placeSummaries(m.sql)).toBe(0);
    m.db.prepare("UPDATE items SET status = 'superseded' WHERE id = 'big'").run();
    expect(floorsOf(m.sql, ["project:a"]).get("late")).toBe("statement");
  });

  it("counts them within the building, today and on past days", () => {
    const m = filled();
    const scopes = ["project:a", "project:b"];
    const today = mapCells(m.sql, scopes, NOW);
    expect(addFloors(m.sql, today, scopes, {}, NOW)).toEqual(["big"]);
    const building = today.find((c) => c.id === buildingCell("project:a", "postgres", "fact"))!;
    expect(building.notes).toBe(15);
    expect(building.floors).toMatchObject({ summary: { notes: 2, states: { active: 2 } }, statement: { notes: 1 } });

    for (const [day, floors] of [[10, undefined], [25, [1, 0]], [35, [1, 1]]] as const) {
      const then = mapCellsAsOf(m.sql, scopes, at(day).asOf);
      addFloors(m.sql, then, scopes, at(day), NOW);
      const c = then.find((x) => x.id === buildingCell("project:a", "postgres", "fact"))!;
      expect(c.floors && [c.floors.summary?.notes ?? 0, c.floors.statement?.notes ?? 0]).toEqual(floors);
      expect(c.notes).toBe(12 + (floors ? floors[0] + floors[1] : 0));
    }
  });
});

describe("lines", () => {
  it("joins topics that mention the same thing, and only in the scopes asked for", () => {
    const m = filled();
    const kafka = (scopes: string[], time = {}) => mapLines(m.sql, scopes, time).lines.find((l) => l.id === "kafka" || l.label === "KAFKA");
    expect(kafka(["project:a", "project:b"])!.stops.map((s) => s.scope)).toContain("project:b");
    const own = kafka(["project:a"])!;
    expect(own.stops.every((s) => s.scope === "project:a")).toBe(true);
    expect(own.notes).toBe(10);
    // One topic alone is no line, and neither is a scope that was not asked for.
    expect(mapLines(m.sql, ["project:b"]).lines).toEqual([]);
    expect(mapLines(m.sql, []).lines).toEqual([]);
  });

  it("knows only the notes of the day", () => {
    const m = filled();
    const line = mapLines(m.sql, ["project:a"], at(3)).lines.find((l) => l.label === "KAFKA")!;
    expect(line.notes).toBe(4);
    expect(mapLines(m.sql, ["project:a"], at(-5)).lines).toEqual([]);
    m.db.prepare("DELETE FROM items WHERE id IN ('kafka0', 'kafka1')").run();
    m.db.prepare("DELETE FROM mentions WHERE ref IN ('kafka0', 'kafka1')").run();
    expect(mapLines(m.sql, ["project:a"]).lines).toEqual([]);
  });

  it("samples every thing alike when all notes name the same things in the same order", () => {
    const m = memory();
    for (let i = 0; i < 2000; i++) {
      m.note(`n${i}`, i % 4 < 2 ? "project:a" : "project:b", T0);
      for (const thing of ["one", "two"]) m.mention(`n${i}`, thing);
    }
    rebuildMap(m.sql, NOW);
    const { lines, about } = mapLines(m.sql, ["project:a", "project:b"], {}, 1000);
    expect(about).toBe(true);
    expect(lines.map((l) => l.label).sort()).toEqual(["ONE", "TWO"]);
    for (const l of lines) expect(Math.abs(l.notes - 2000)).toBeLessThan(400);
  });
});
