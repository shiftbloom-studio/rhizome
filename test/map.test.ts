// SPDX-License-Identifier: MIT
// The server-side map (src/map.ts, migration 18): counts kept by triggers on every write, stable
// cells and sites, topics placed by reflection, paged notes and locate.
import { describe, expect, it } from "vitest";
import { buildingCell, cellNotes, districtRows, locate, mapCells, nodeRows, placeScopes, rebuildMap, scopeCell, topicCell } from "../src/map";
import { MIGRATIONS } from "../src/schema";
import { fakeState } from "./support/fake-do";

function memory(upTo = MIGRATIONS.length) {
  const s = fakeState();
  for (const m of MIGRATIONS.slice(0, upTo)) s.state.storage.sql.exec(m);
  const sql = s.state.storage.sql as unknown as SqlStorage;
  let k = 0;
  const note = (scope: string, kind = "fact", t = Date.UTC(2026, 10, 1), over: Record<string, unknown> = {}) => {
    const id = over.id ? String(over.id) : `n${k++}`;
    s.db
      .prepare(
        `INSERT INTO items (id, kind, scope, content, note_kind, trust, client_id, agent, provider, t_event, created_at)
         VALUES (?, 'note', ?, ?, ?, ?, 'c1', 'claude-code', 'anthropic', ?, ?)`,
      )
      .run(id, scope, `note ${id}`, kind, String(over.trust ?? "user_explicit"), t, t);
    return id;
  };
  const entity = (id: string, name: string) =>
    s.db.prepare("INSERT INTO entities (id, key, name, type, mentions, first_seen, last_seen) VALUES (?, ?, ?, 'tool', 0, 0, 0)").run(id, name.toLowerCase(), name);
  const mention = (ref: string, entity: string) => s.db.prepare("INSERT INTO mentions (ref, entity_id) VALUES (?, ?)").run(ref, entity);
  return { ...s, sql, note, entity, mention };
}

const NOW = Date.UTC(2026, 11, 17);

describe("map", () => {
  it("counts every write path and leaves the cells and their sites in place", () => {
    const m = memory();
    const a = m.note("project:a", "fact", Date.UTC(2026, 11, 2));
    m.note("project:a", "decision", Date.UTC(2025, 0, 5));
    const b = m.note("project:b");
    let cells = mapCells(m.sql, ["project:a", "project:b"], NOW);
    const scopeA = cells.find((c) => c.id === scopeCell("project:a"))!;
    expect(scopeA).toMatchObject({ level: "scope", notes: 2, kinds: { fact: 1, decision: 1 }, ages: { month: 1, half: 0, year: 0, older: 1 } });
    expect(cells.find((c) => c.id === buildingCell("project:a", "~", "fact"))).toMatchObject({ level: "building", parent: topicCell("project:a", "~"), notes: 1 });
    const sites = new Map(cells.map((c) => [c.id, c.site]));

    // Status, kind and scope changes and deletes move the counts, whoever writes them.
    m.db.prepare("UPDATE items SET status = 'disputed' WHERE id = ?").run(a);
    m.db.prepare("UPDATE items SET note_kind = 'decision' WHERE id = ?").run(a);
    m.db.prepare("UPDATE items SET scope = 'project:a' WHERE id = ?").run(b);
    m.db.prepare("UPDATE items SET importance = 0.9").run();
    cells = mapCells(m.sql, ["project:a", "project:b"], NOW);
    expect(cells.find((c) => c.id === scopeCell("project:b"))).toBeUndefined(); // empty: not shown
    expect(cells.find((c) => c.id === scopeCell("project:a"))).toMatchObject({ notes: 3, states: { active: 2, disputed: 1 }, kinds: { decision: 2, fact: 1 } });
    m.db.prepare("DELETE FROM items WHERE id = ?").run(a);
    m.db.prepare("UPDATE items SET status = 'archived' WHERE id = ?").run(b);
    cells = mapCells(m.sql, ["project:a", "project:b"], NOW);
    expect(cells.find((c) => c.id === scopeCell("project:a"))).toMatchObject({ notes: 1, states: { active: 1, archived: 1 } });
    expect(m.db.prepare("SELECT SUM(n) AS n FROM map_counts").get()).toEqual({ n: 2 });

    // A cell that empties and fills again has the place it had.
    m.note("project:b");
    for (const c of mapCells(m.sql, ["project:a", "project:b"], NOW)) if (sites.has(c.id)) expect(c.site).toEqual(sites.get(c.id));
  });

  it("places notes on topics by reflection, keeps topics stable, and pages and locates notes", () => {
    const m = memory();
    m.entity("e_pg", "Postgres");
    m.entity("e_gh", "GitHub");
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = m.note("project:a", i % 2 ? "fact" : "decision", Date.UTC(2026, 10, 1 + i));
      m.mention(id, "e_pg");
      if (i < 4) m.mention(id, "e_gh");
      ids.push(id);
    }
    const loose = m.note("project:a");
    expect(rebuildMap(m.sql)).toBe(6);
    const cells = mapCells(m.sql, ["project:a"], NOW);
    const pg = cells.find((c) => c.id === topicCell("project:a", "e_pg"))!;
    expect(pg).toMatchObject({ level: "topic", label: "Postgres", notes: 6, top: ["GitHub"] });
    expect(cells.find((c) => c.id === topicCell("project:a", "~"))).toMatchObject({ notes: 1 });
    // A rerun moves nothing; a new note that mentions a topic goes there at once.
    expect(rebuildMap(m.sql)).toBe(0);
    m.mention(loose, "e_pg");
    expect(locate(m.sql, loose)?.path.map((p) => p.id)).toEqual([scopeCell("project:a"), topicCell("project:a", "e_pg"), buildingCell("project:a", "e_pg", "fact")]);

    // Pages: newest first, the cursor continues without repeats, other scopes stay closed.
    const first = cellNotes(m.sql, topicCell("project:a", "e_pg"), ["project:a"], { limit: 4 })!;
    const second = cellNotes(m.sql, topicCell("project:a", "e_pg"), ["project:a"], { limit: 4, cursor: first.next! })!;
    expect(first.notes.map((n) => n.id)).toEqual([ids[5], ids[4], ids[3], ids[2]]);
    expect([...first.notes, ...second.notes].map((n) => n.id).sort()).toEqual([...ids, loose].sort());
    expect(second.next).toBeNull();
    expect(cellNotes(m.sql, buildingCell("project:a", "e_pg", "decision"), ["project:a"])!.notes).toHaveLength(3);
    expect(cellNotes(m.sql, topicCell("project:a", "e_pg"), ["project:b"])).toBeUndefined();
  });

  it("loads a district with every topic in it and never a note of another scope", () => {
    const m = memory();
    m.entity("big", "Billing");
    m.entity("small", "Kafka");
    for (let i = 0; i < 300; i++) m.mention(m.note("project:a", "fact", Date.UTC(2026, 1, 1) + i), "big");
    for (let i = 0; i < 5; i++) m.mention(m.note("project:a", "fact", Date.UTC(2025, 1, 1) + i), "small");
    const old = m.note("project:a", "fact", Date.UTC(2020, 1, 1));
    m.db.prepare("UPDATE items SET status = 'disputed' WHERE id = ?").run(old);
    const secret = m.note("project:b", "fact", NOW);
    rebuildMap(m.sql, NOW);

    const district = districtRows(m.sql, "project:a", 60).notes;
    expect(district.length).toBeLessThan(90);
    expect(district.map((n) => n.id)).toContain(old); // old, but it waits for a look
    expect(new Set(district.map((n) => n.topic))).toEqual(new Set(["big", "small", "~"]));
    expect(district.map((n) => n.id)).not.toContain(secret);

    expect(nodeRows(m.sql, ["project:a"], [old, secret, "nope"]).notes.map((n) => n.id)).toEqual([old]);
  });

  it("keeps the first place a scope was drawn at, and only places that fit on a map", () => {
    const m = memory();
    for (const s of ["project:a", "project:b", "project:c"]) m.note(s);
    const scopes = ["project:a", "project:b"];
    expect(placeScopes(m.sql, scopes, { "project:a": [12.5, -40], "project:b": [Number.NaN, 1], "project:c": [1, 1] })).toBe(1);
    expect(placeScopes(m.sql, scopes, { "project:a": [90, 90], "project:b": [1e9, 0] })).toBe(0);
    const at = new Map(mapCells(m.sql, [...scopes, "project:c"], NOW).filter((c) => c.level === "scope").map((c) => [c.scope, c]));
    expect(at.get("project:a")).toMatchObject({ site: [12.5, -40], placed: true });
    expect(at.get("project:b")!.placed).toBeUndefined();
    expect(at.get("project:c")!.placed).toBeUndefined();
  });

  it("counts what the person typed or brought in, and never an agent's word for it", () => {
    const m = memory();
    const by = (id: string, client: string, origin: string) => m.db.prepare("UPDATE items SET client_id = ?, origin = ? WHERE id = ?").run(client, origin, id);
    const ids = Array.from({ length: 6 }, () => m.note("project:a"));
    by(ids[5]!, "web:u1", "website");
    by(ids[0]!, "web:u1", "user");
    by(ids[1]!, "web:u1", "import");
    by(ids[2]!, "c1", "user"); // a connector that says "user" is still an agent
    by(ids[3]!, "web:u1", "user");
    m.db.prepare("UPDATE items SET status = 'archived' WHERE id = ?").run(ids[3]!);
    const cells = mapCells(m.sql, ["project:a"], NOW);
    for (const id of [scopeCell("project:a"), topicCell("project:a", "~"), buildingCell("project:a", "~", "fact")])
      expect(cells.find((c) => c.id === id)!.said).toEqual({ user: 1, file: 1, website: 1, agent: 2 });
  });

  it("migration 18 maps a memory that already has notes", () => {
    const m = memory(17);
    m.note("profile", "preference");
    m.note("profile", "preference", Date.UTC(2024, 1, 1));
    for (const later of MIGRATIONS.slice(17)) m.state.storage.sql.exec(later);
    expect(mapCells(m.sql, ["profile"], NOW).map((c) => [c.id, c.notes])).toEqual([
      [scopeCell("profile"), 2],
      [topicCell("profile", "~"), 2],
      [buildingCell("profile", "~", "preference"), 2],
    ]);
  });
});
