// SPDX-License-Identifier: MIT
// Interim notes, such as the state of a release, a block or an order for one task: for a while they are
// handed out like any other, then only to who asks about their time. Dreaming asks the person about none.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { holdsFor, INTERIM_DAYS, LOG_DAYS, markInterim } from "../src/interim";
import { MemoryObject, type NoteInput } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const DAY = 86_400_000;
const START = Date.parse("2027-01-04T09:00:00Z");
let now = START;
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const agent: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const person: Client = { ...agent, id: "web:u1", name: "Explorer", agent: "web", provider: "user" };
const scope = "project:atlas";
const STUCK = "The release pipeline of atlas is stuck because the runners are still blocked.";
const LASTS = "The release pipeline of atlas runs on the runners in Falkenstein.";

let s: ReturnType<typeof fakeState>;
let env: Record<string, unknown>;
let mo: MemoryObject;

const write = async (content: string, more: Partial<NoteInput> = {}, by = agent) => (await mo.addNote(by, { scope, content, kind: "fact", trust: "user_explicit", ...more })).id;
const settle = async () => {
  for (let i = 0; i < 6; i++) {
    now += 1_000;
    await mo.alarm();
  }
};
const recall = async (more: object = {}) => (await mo.recall(agent, { query: "How is the release pipeline of atlas, are the runners blocked?", scopes: [scope], ...more })).items.map((i) => i.content);
const given = () => mo.context(agent, [scope], 1500, { project: "atlas" }).text;
const fades = (id: string) => (s.db.prepare("SELECT fades_at FROM items WHERE id = ?").get(id) as { fades_at: number | null }).fades_at;
const atomOf = (id: string) => s.db.prepare("SELECT a.id, a.fades_at FROM atoms a JOIN atom_links l ON l.src = a.id AND l.rel = 'source' WHERE l.dst = ?").get(id) as { id: string; fades_at: number | null };

beforeEach(() => {
  now = START;
  s = fakeState();
  env = { ...fakeEnv(() => JSON.stringify({ facts: [], entities: [] })).env, EXTRACTION: "off", RECORDS: "off" };
  mo = new MemoryObject(s.state as never, env as never);
});

describe("what is interim", () => {
  it.each([
    ["The release pipeline of atlas is stuck and waits for the approval of the owner.", "fact"],
    ["The user asked the assistant to hold off on the deploy because a merge is currently in progress.", "decision"],
    ["PR #41 of atlas is still open and waits for a review.", "fact"],
    ["The tile counts of atlas were estimates, so they can only be compared from the next run on.", "learning"],
  ])("a state or an order for the task at hand: %s", (text, kind) => expect(holdsFor(text, kind)).toBe(INTERIM_DAYS));

  it.each([
    ["PR #41 was merged into main and the branch was deleted.", "fact"],
    ["Version 1.4.0 of atlas was released on 3 January 2027.", "fact"],
  ])("the log of work: %s", (text, kind) => expect(holdsFor(text, kind)).toBe(LOG_DAYS));

  it.each([
    ["The user prefers short answers.", "preference"],
    ["Releases of atlas always wait for the approval of the owner.", "decision"],
    ["A stuck pipeline is freed by restarting the runner.", "learning"],
    ["Atlas stores its tiles in object storage.", "fact"],
    ["Atlas builds with a temporary folder outside the repository.", "fact"],
    ["The user's sister lives in Kassel.", "fact"],
    [`What was measured in atlas: the parser is not yet tested with long names. ${"Tiles load in order of size. ".repeat(20)}`, "note"],
  ])("neither: %s", (text, kind) => expect(holdsFor(text, kind)).toBeNull());
});

describe("an interim note", () => {
  it("is left out of recall and get_context after its time, with its atom, and found by asking about its time", async () => {
    const stuck = await write(STUCK);
    await write(LASTS);
    await settle();
    expect(fades(stuck)).toBe(START + INTERIM_DAYS * DAY);
    expect(atomOf(stuck).fades_at).toBe(fades(stuck));
    expect(await recall()).toEqual(expect.arrayContaining([STUCK, LASTS]));
    expect(given()).toContain(STUCK);

    now = START + 8 * DAY;
    expect(await recall()).toEqual([LASTS]);
    expect(given()).toContain(LASTS);
    expect(given()).not.toContain(STUCK);
    expect(await recall({ from: START, to: START + DAY })).toContain(STUCK);
    expect(await recall({ asOf: START + DAY })).toContain(STUCK);
    // The person's own search finds everything.
    expect(await recall({ faded: true })).toContain(STUCK);
    expect(s.db.prepare("SELECT status FROM items WHERE id = ?").get(stuck)).toEqual({ status: "active" });
  });

  it("holds longer when it is said again", async () => {
    const stuck = await write(STUCK);
    await settle();
    now = START + 5 * DAY;
    await write(STUCK);
    await settle();
    expect(fades(stuck)).toBe(START + 12 * DAY);
    expect(atomOf(stuck).fades_at).toBe(START + 12 * DAY);
    now = START + 8 * DAY;
    expect(await recall()).toEqual([STUCK]);
  });

  it("lasts once the person confirms it, also when the rules change, and when they wrote it themselves", async () => {
    const stuck = await write(STUCK);
    const own = await write("The atlas deploy is currently blocked.", {}, person);
    await settle();
    expect(fades(own)).toBeNull();
    now = START + 8 * DAY;
    await mo.confirm(person, stuck);
    expect([fades(stuck), atomOf(stuck).fades_at]).toEqual([null, null]);
    s.db.prepare("UPDATE meta SET value = json_set(value, '$.rules', 0) WHERE key = 'interim_marked'").run();
    await settle();
    expect(fades(stuck)).toBeNull();
    expect(await recall()).toContain(STUCK);
  });

  it("holds until its own end date", async () => {
    const until = START + 20 * DAY;
    const stuck = await write(STUCK, { validTo: until });
    await settle();
    expect(fades(stuck)).toBe(until);
  });

  it("tells the agent that writes it", async () => {
    const track = { conversation: "one" };
    expect(await mo.addNote(agent, { scope, content: STUCK, kind: "fact", track })).toMatchObject({ fades: INTERIM_DAYS });
    expect(await mo.addNote(agent, { scope, content: LASTS, kind: "fact", track })).not.toHaveProperty("fades");
  });

  it("lasts with FADING=off", async () => {
    const stuck = await write(STUCK);
    await settle();
    env.FADING = "off";
    await settle();
    expect([fades(stuck), atomOf(stuck).fades_at]).toEqual([null, null]);
    now = START + 30 * DAY;
    expect(await recall()).toEqual([STUCK]);
  });
});

describe("a memory from before notes faded", () => {
  /** As if the notes had been written and the questions asked by an earlier version. */
  const before = async () => {
    env.FADING = "off";
    const stuck = await write(STUCK, { tEvent: START - 60 * DAY });
    const lasts = await write(LASTS, { tEvent: START - 60 * DAY });
    await settle();
    return { stuck, lasts };
  };

  it("loses its interim notes from recall at once, and no note from the memory", async () => {
    const { stuck, lasts } = await before();
    expect(await recall()).toEqual(expect.arrayContaining([STUCK, LASTS]));
    env.FADING = "on";
    await settle();
    expect(fades(stuck)).toBeGreaterThanOrEqual(START);
    expect(fades(lasts)).toBeNull();
    expect(await recall()).toEqual([LASTS]);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind = 'note' AND status = 'active'").get()).toEqual({ n: 2 });
  });

  it("drops the open questions about them, and keeps the others", async () => {
    const { stuck, lasts } = await before();
    const other = await write("The runners in Falkenstein have 64 GB of memory.");
    await settle();
    const face = (id: string) => {
      const r = s.db.prepare("SELECT content, trust, scope FROM items WHERE id = ?").get(id) as { content: string; trust: string; scope: string };
      return JSON.stringify([r.content, r.trust, r.scope]);
    };
    const ask = (note: string, by: string) =>
      s.db.prepare("INSERT INTO dream_changes (at, action, note, other, scope, detail, refs, state) VALUES (?, 'supersede', ?, ?, ?, ?, ?, 'asked')")
        .run(now, note, by, scope, JSON.stringify({ seen: { [note]: face(note), [by]: face(by) } }), JSON.stringify([note, by]));
    ask(stuck, lasts);
    ask(lasts, other);
    expect(mo.dreams(person).filter((c) => c.state === "asked")).toHaveLength(2);
    env.FADING = "on";
    await settle();
    expect(mo.dreams(person).filter((c) => c.state === "asked").map((c) => c.note)).toEqual([lasts]);
  });

  it("is looked at in steps", async () => {
    const { stuck } = await before();
    const columns = (s.db.prepare("SELECT name FROM pragma_table_info('items')").all() as { name: string }[]).map((c) => c.name).filter((c) => c !== "id");
    s.db.exec(`INSERT INTO items (id, ${columns.join(", ")}) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500) SELECT 'copy' || i, ${columns.join(", ")} FROM n, items WHERE id = '${stuck}'`);
    const sql = s.state.storage.sql as never;
    const steps = [];
    for (let more = true; more; ) {
      const r = markInterim(sql, now);
      steps.push(r.marked);
      more = r.more;
    }
    // Every copy and the note itself, then its atom. Nothing is left for the next run.
    expect(steps).toHaveLength(2);
    expect(steps[0]! + steps[1]!).toBe(2502);
    expect(markInterim(sql, now)).toEqual({ marked: 0, more: false });
  });
});

describe("dreaming", () => {
  it("does not read interim notes", async () => {
    const shown: string[] = [];
    const fake = fakeEnv((_model, _system, user) => (shown.push(user), JSON.stringify({ facts: [], entities: [] })));
    mo = new MemoryObject(s.state as never, { ...fake.env, RECORDS: "off" } as never);
    await write(STUCK);
    await write(LASTS);
    await write("The release pipeline of atlas runs on the runners in Falkenstein at night.");
    await settle();
    await mo.requestReflection(person, START);
    for (let i = 0; i < 30; i++) {
      now += 5_000;
      await mo.alarm();
    }
    const groups = shown.filter((t) => t.includes("Falkenstein at night"));
    expect(groups.length).toBeGreaterThan(0);
    expect(mo.dreams(person)).toEqual([]);
    const dreamed = s.db.prepare("SELECT content FROM items WHERE dreamed_at IS NOT NULL").all().map((r) => (r as { content: string }).content);
    expect(dreamed).toContain(LASTS);
    expect(dreamed).not.toContain(STUCK);
  });
});
