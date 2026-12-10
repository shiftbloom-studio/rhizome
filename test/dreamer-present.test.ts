// SPDX-License-Identifier: LicenseRef-Proprietary
// A dreamer that names no model (the sign-in check of a dreamer that has none yet) cannot do
// any work: it is not one of the person's dreamers, sits no exam and makes nobody's work wait.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EXAM_CASES, parseExchange, type ExchangeRequest } from "../src/thoughts";
import { agent, ask, DREAMER, examined, isExtraction, thinker, world, type Script, type World } from "./support/dreamers";

const T = Date.UTC(2026, 11, 10, 12);
let now = T;
vi.spyOn(Date, "now").mockImplementation(() => now);
vi.spyOn(console, "error").mockImplementation(() => {});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  now = T;
});

const rows = (w: World, q: string) => w.db.prepare(q).all() as Record<string, unknown>[];
const settle = async (w: World, rounds = 10) => {
  for (let i = 0; i < rounds; i++) {
    now += 5_000;
    await w.mo.alarm();
  }
};
const TEA: Script = (system) =>
  isExtraction(system) ? JSON.stringify({ facts: [{ statement: "The user drinks green tea every morning.", kind: "fact", scope: "profile", trust: "user_explicit", entities: [] }], entities: [] }) : "{}";
const talk = (w: World) =>
  w.mo.addEpisode(agent, { scope: "profile", tEvent: now, messages: [{ role: "user", content: "I drink green tea every morning." }, { role: "assistant", content: "Noted." }] });
const notes = (w: World) => rows(w, "SELECT content FROM items WHERE kind = 'note'").map((r) => r.content);
const memory = (mode: string) => world(TEA, { RECORDS: "off", DREAMING: "off", DREAMERS: mode });

/** The first call of a dreamer that has no model yet, as it comes off the wire. */
const LOOK = parseExchange({ protocol: 1, dreamer: { id: DREAMER.id, name: "box", version: "0.2.0" }, results: [], working: [], want: 0, leaving: false }) as ExchangeRequest;
const NO_MODEL = "this dreamer names no model: it is given no work, and its exam starts with the first exchange that names one";

describe("a dreamer that names no model", () => {
  it("is what the sign-in check of a dreamer sends", () => {
    expect(LOOK.dreamer).toMatchObject({ id: DREAMER.id, model: null, context: null, capacity: 1 });
  });

  it("gets a true answer and leaves nothing behind: no dreamer, no exam", async () => {
    const w = memory("on");
    const res = await w.mo.exchange(thinker, LOOK);
    expect(res).toMatchObject({ protocol: 1, thoughts: [], ignored: [], effects: [], done: false, queue: { jobs_waiting: 0, open: 0, by_class: {} } });
    expect(res.exam.state).toBe("pending");
    expect(Object.values(res.exam.classes)).toEqual([false, false, false, false, false, false]);
    expect(res.exam.note).toBe(NO_MODEL);
    expect(rows(w, "SELECT 1 FROM dreamers")).toEqual([]);
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
    expect(w.mo.stats(agent).compute).toMatchObject({ mode: "on", dreamers: [] });
  });

  it("with on, makes nobody's work wait: a conversation stored after it is read by the instance's own model", async () => {
    const w = memory("on");
    await w.mo.exchange(thinker, LOOK);
    await talk(w);
    await settle(w, 3);
    expect(w.chats()).toBeGreaterThan(0);
    expect(notes(w)).toEqual(["The user drinks green tea every morning."]);
    expect(rows(w, "SELECT 1 FROM jobs WHERE waiting = 1")).toEqual([]);
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
  });

  it("control: the same call with a model opens an exam, and the conversation waits for that dreamer", async () => {
    const w = memory("on");
    await w.mo.exchange(thinker, ask({ want: 0 }));
    await talk(w);
    await settle(w, 3);
    expect(w.chats()).toBe(0);
    expect(rows(w, "SELECT waiting FROM jobs WHERE kind = 'extract'")).toEqual([{ waiting: 1 }]);
  });

  it("does not take the waiting work into its exchange either, also when it asks for some", async () => {
    const w = memory("on");
    await talk(w);
    const res = await w.mo.exchange(thinker, { ...LOOK, want: 4 });
    expect(res.thoughts).toEqual([]);
    expect(rows(w, "SELECT waiting FROM jobs WHERE kind = 'extract'")).toEqual([{ waiting: 0 }]);
    await settle(w, 3);
    expect(notes(w)).toHaveLength(1);
  });

  it("sits the exam as a new dreamer does once it names a model", async () => {
    const w = memory("on");
    await w.mo.exchange(thinker, LOOK);
    now += 20 * 60_000;
    const res = await w.mo.exchange(thinker, ask({ want: 8 }));
    expect(res.exam).toEqual({ state: "pending", classes: { extract: false, records: false, reflect: false, settle: false, entities: false, dream: false } });
    expect(res.thoughts.map((t) => t.class)).toEqual(Array(8).fill("exam"));
    expect(rows(w, "SELECT 1 FROM thoughts WHERE class = 'exam'")).toHaveLength(EXAM_CASES.length);
    expect(rows(w, "SELECT model, first_seen FROM dreamers")).toEqual([{ model: DREAMER.model, first_seen: now }]);
    // From now on it is one of the person's dreamers.
    await talk(w);
    await settle(w, 3);
    expect(rows(w, "SELECT waiting FROM jobs WHERE kind = 'extract'")).toEqual([{ waiting: 1 }]);
  });

  it("with only, is not listed as a dreamer of the person: the work waits for one that has not connected yet", async () => {
    const w = memory("only");
    await talk(w);
    const res = await w.mo.exchange(thinker, LOOK);
    expect(res.exam.note).toBe(NO_MODEL);
    expect(res.queue).toEqual({ jobs_waiting: 1, open: 1, by_class: { extract: 1 } });
    expect(rows(w, "SELECT 1 FROM dreamers UNION ALL SELECT 1 FROM thoughts")).toEqual([]);
    await settle(w, 3);
    expect(w.chats()).toBe(0);
    expect(w.mo.stats(agent).compute).toMatchObject({ jobs_waiting: 1, dreamers: [], unserved: [{ class: "extract", open: 1, why: "no dreamer has connected yet" }] });
  });

  it("changes nothing about a dreamer of the same id that is at work: its row, its leases and its exam stay", async () => {
    const w = memory("only");
    examined(w.db);
    await talk(w);
    await settle(w, 3);
    const held = (await w.mo.exchange(thinker, ask({ want: 1 }))).thoughts[0]!;
    const before = rows(w, "SELECT * FROM dreamers");
    now += 60_000;
    const res = await w.mo.exchange(thinker, { ...LOOK, results: [{ id: held.id, text: "{}" }] });
    // A result needs a model that wrote it.
    expect(res.ignored).toEqual([held.id]);
    expect(rows(w, "SELECT * FROM dreamers")).toEqual(before);
    expect(rows(w, "SELECT state, dreamer FROM thoughts")).toEqual([{ state: "leased", dreamer: DREAMER.id }]);
    expect(w.mo.stats(agent).compute!.dreamers).toMatchObject([{ model: DREAMER.model, exam: "passed", holding: 1 }]);
    // Leaving still gives back what the id holds.
    await w.mo.exchange(thinker, { ...LOOK, leaving: true });
    expect(rows(w, "SELECT state FROM thoughts")).toEqual([{ state: "pending" }]);
  });

  it("another key cannot look in under a dreamer id that is not its own", async () => {
    const w = memory("only");
    examined(w.db);
    await expect(w.mo.exchange({ ...thinker, id: "c_other" }, LOOK)).rejects.toThrow();
  });
});

describe("a dreamer row without a model, as instances wrote them before", () => {
  /** What the sign-in check left behind: a row with no model and an open exam. */
  const left = (w: World) => {
    w.db.prepare("INSERT INTO dreamers (id, client_id, name, model, version, exam, first_seen, last_seen) VALUES (?, ?, 'box', NULL, '0.2.0', '{}', ?, ?)").run(DREAMER.id, thinker.id, now, now);
    for (const c of EXAM_CASES) {
      w.db
        .prepare("INSERT INTO thoughts (id, key, class, slot, system, user, max_tokens, extra, state, dreamer, created_at) VALUES (?, ?, 'exam', 0, ?, ?, ?, ?, 'pending', ?, ?)")
        .run(`th_${c.name}`, `exam:${DREAMER.id}:${c.name}`, c.system, c.user, c.maxTokens, JSON.stringify({ json: c.json, thinking: c.thinking, temperature: 0, exam: c.name, model: " 0.2.0" }), DREAMER.id, now);
    }
  };

  it("does not count as a dreamer of the person: with on the instance's own model reads, and its exam is cleared away", async () => {
    const w = memory("on");
    left(w);
    await talk(w);
    await settle(w, 3);
    expect(w.chats()).toBeGreaterThan(0);
    expect(notes(w)).toHaveLength(1);
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
    expect(w.mo.stats(agent).compute!.dreamers).toEqual([]);
  });

  it("with only, is not listed, and the reason says that no dreamer has connected", async () => {
    const w = memory("only");
    left(w);
    await talk(w);
    await settle(w, 3);
    expect(w.mo.stats(agent).compute).toMatchObject({ dreamers: [], unserved: [{ class: "extract", open: 1, why: "no dreamer has connected yet" }] });
  });

  it("becomes a dreamer again with the exchange that names a model", async () => {
    const w = memory("on");
    left(w);
    const res = await w.mo.exchange(thinker, ask({ want: 8 }));
    expect(res.thoughts.map((t) => t.class)).toEqual(Array(8).fill("exam"));
    expect(w.mo.stats(agent).compute!.dreamers).toMatchObject([{ model: DREAMER.model, exam: "pending" }]);
  });
});
