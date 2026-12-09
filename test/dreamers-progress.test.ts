// SPDX-License-Identifier: LicenseRef-Proprietary
// Dreamers with more than one slot: jobs wait at the same time and write into the same
// neighbourhood. A finished answer is not thrown away because another job made progress;
// it is unusable only where the note it points at has itself moved.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DREAM_PROMPT } from "../src/dreaming";
import { NOTE_ENTITIES_PROMPT, PROFILE_PROMPT, RESOLVER_PROMPT } from "../src/intel";
import { RECORDS_PROMPT } from "../src/records";
import { DREAMER_EXTRACTION_PROMPT, type WireThought } from "../src/thoughts";
import { agent, byText, ask, DREAMER, examined, isExtraction, thinker, world, type Script, type World } from "./support/dreamers";

const T = Date.UTC(2026, 10, 25, 12);
let now = T;
vi.spyOn(Date, "now").mockImplementation(() => now);
vi.spyOn(console, "error").mockImplementation(() => {});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  now = T;
});

const MINUTE = 60_000;
const day = (s: string) => Date.parse(`${s}T12:00:00Z`);
const SECOND = { ...DREAMER, id: "dr_test0002", name: "attic" };
/** The second dreamer, with its exam passed. */
const SECOND_EXAMINED = (w: World) => {
  examined(w.db, SECOND);
  return SECOND;
};
const rows = (w: World, q: string) => w.db.prepare(q).all() as Record<string, unknown>[];
const settle = async (w: World, rounds = 10) => {
  for (let i = 0; i < rounds; i++) {
    now += 5_000;
    await w.mo.alarm();
  }
};
const related = (user: string) => (user.split("\n\nRelated memory:\n")[1] ?? "").split("\n").filter(Boolean);
const shown = (line: string) => line.replace(/^\d+\. /, "").replace(/ \(since \d{4}-\d{2}-\d{2}\)$/, "");
const fact = (statement: string, more: Record<string, unknown> = {}) => ({ statement, kind: "fact", scope: "profile", trust: "user_explicit", entities: [], ...more });
const talk = (w: World, text: string, t: string) =>
  w.mo.addEpisode(agent, { scope: "profile", tEvent: day(t), messages: [{ role: "user", content: text }, { role: "assistant", content: "Noted, I will keep that in mind." }] });
const said = (w: World, content: string, t: string) => w.mo.addNote(agent, { scope: "profile", content, kind: "fact", trust: "user_explicit", tEvent: day(t) });
const current = (w: World) => rows(w, "SELECT content FROM items WHERE kind = 'note' AND status IN ('active', 'disputed')").map((r) => String(r.content)).sort(byText);
const note = (w: World, like: string) => rows(w, `SELECT id, content, status, superseded_by FROM items WHERE kind = 'note' AND content LIKE '%${like}%'`)[0]!;
const asks = (w: World) => rows(w, "SELECT class, state, system, user FROM thoughts WHERE class != 'exam' ORDER BY created_at, id");

// ------------------------------------------------- many conversations at once

/** Twelve conversations on four topics. Two say the same thing; the others are close to their topic's other notes. */
const FACTS = [
  "The user grows tomatoes and basil in the garden behind the house.",
  "The user rides the red gravel bike to work every morning.",
  "The user reads one science fiction novel every month in the evening.",
  "The user brews filter coffee with a hand grinder every morning.",
  "The user grows tomatoes and beans in the garden behind the house.",
  "The user rides the blue gravel bike to work every morning.",
  "The user reads one history novel every month in the evening.",
  "The user brews filter coffee with a hand grinder every morning.",
  "The user grows tomatoes and peppers in the garden behind the house.",
  "The user rides the green gravel bike to work every morning.",
  "The user reads one crime novel every month in the evening.",
  "The user brews filter coffee with an electric grinder every morning.",
];

/** Says "same" when memory already holds the statement, and lets every close pair stand as two notes. */
const calm: Script = (system, user) => {
  if (isExtraction(system)) {
    const statement = FACTS[Number(/conversation (\d+)\b/.exec(user)![1])]!;
    const i = related(user).findIndex((l) => shown(l) === statement);
    return JSON.stringify({ facts: [fact(statement, i < 0 ? {} : { relation: "same", related: i })], entities: [] });
  }
  if (system === RESOLVER_PROMPT) return JSON.stringify({ results: user.split("\n\n").map((_, pair) => ({ pair, relation: "new" })) });
  return "{}";
};

async function seeded(): Promise<World> {
  const w = world(calm, { RECORDS: "off", DREAMING: "off", DREAMERS: "only" });
  examined(w.db);
  examined(w.db, SECOND);
  for (const [k, statement] of FACTS.entries()) await talk(w, `This is conversation ${k}. ${statement.replace("The user", "I").replace(/\b(grows|rides|reads|brews)\b/, (v) => v.slice(0, -1))}`, `2026-11-${String(k + 1).padStart(2, "0")}`);
  return w;
}

interface Way {
  capacity: number;
  /** Which of the thoughts it holds the dreamer answers next. */
  pick: (held: number, turn: number) => number;
  /** The first dreamer is never heard of again once it was handed this many thoughts; a second one goes on. */
  vanishAfter?: number;
}

/** A dreamer with several slots that hands in one answer per exchange, so the others are out while jobs write. */
async function work(w: World, way: Way) {
  let me = DREAMER;
  let held: WireThought[] = [];
  let results: { id: string; text: string }[] = [];
  const seen = new Set<string>();
  let lost = 0;
  let rebuilt = 0;
  for (let turn = 0; turn < 400; turn++) {
    now += 2_000;
    await w.mo.alarm();
    const res = await w.mo.exchange(thinker, ask({ results, working: held.map((t) => t.id), want: way.capacity - held.length }, me));
    expect(res.ignored).toEqual([]);
    held.push(...res.thoughts);
    for (const t of res.thoughts) seen.add(t.id);
    // Nothing went to waste and nobody lost a try, at any point.
    expect(rows(w, "SELECT id FROM thoughts WHERE state = 'void'")).toEqual([]);
    expect(rows(w, "SELECT kind, attempts, voided, last_error FROM jobs WHERE attempts > 0 OR voided > 0")).toEqual([]);
    results = [];
    if (way.vanishAfter !== undefined && me === DREAMER && seen.size >= way.vanishAfter) {
      lost = held.length;
      // A conversation's prompt that was out and never answered is built again at the next hand-out.
      rebuilt = held.filter((t) => isExtraction(t.system)).length;
      held = [];
      me = SECOND;
      now += 16 * MINUTE; // its leases run out
      continue;
    }
    if (!held.length) {
      if (res.done) break;
      continue;
    }
    const t = held.splice(way.pick(held.length, turn), 1)[0]!;
    results = [{ id: t.id, text: calm(t.system, t.user) }];
  }
  return { thoughts: seen.size, lost, rebuilt };
}

const WAYS: [string, Way][] = [
  ["two slots, answers in the order they were asked", { capacity: 2, pick: () => 0 }],
  ["two slots, the newest answer first", { capacity: 2, pick: (held) => held - 1 }],
  ["four slots, answers in the order they were asked", { capacity: 4, pick: () => 0 }],
  ["four slots, the newest answer first", { capacity: 4, pick: (held) => held - 1 }],
  ["four slots, answers interleaved", { capacity: 4, pick: (held, turn) => (turn * 3) % held }],
  ["four slots, the dreamer vanishes in the middle and another goes on", { capacity: 4, pick: (held, turn) => (turn % 2 ? 0 : held - 1), vanishAfter: 7 }],
];

describe("twelve conversations on overlapping topics, worked through at the same time", () => {
  for (const [name, way] of WAYS) {
    it(`${name}: one extraction per conversation, and no answer is wasted`, async () => {
      const w = await seeded();
      const { thoughts, lost, rebuilt } = await work(w, way);
      if (way.vanishAfter !== undefined) expect(lost).toBeGreaterThan(0);

      expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
      const done = rows(w, "SELECT detail FROM audit WHERE action = 'extract' ORDER BY seq").map((a) => JSON.parse(String(a.detail)) as { resolved: number; same: number; new: number });
      expect(done).toHaveLength(12);
      // The model calls that were needed: one extraction per conversation, and one comparison for
      // each conversation whose fact sat close to a note that was already there.
      const compared = done.filter((d) => d.resolved > 0).length;
      expect(compared).toBeGreaterThan(0);
      expect(thoughts).toBe(12 + compared + rebuilt);
      // Whatever the order: every statement is in memory once.
      expect(current(w)).toEqual([...new Set(FACTS)].sort(byText));
      expect(done.reduce((n, d) => n + d.same, 0)).toBe(1);
      expect(w.chats()).toBe(0);
    });
  }

  it("does not embed the conversation again when the job runs again", async () => {
    const w = await seeded();
    // With notes in memory, the first run embeds the conversation to find the related ones.
    await said(w, "The user keeps two beehives at the edge of the garden.", "2026-10-01");
    await settle(w, 3);
    const embedded = () => w.calls.filter((m) => /bge|embed/i.test(m)).length;
    const first = (await w.mo.exchange(thinker, ask({ want: 1 }))).thoughts[0]!;
    const before = embedded();
    // The answer comes in: the job runs again, embeds its one fact, and is done.
    await w.mo.exchange(thinker, ask({ results: [{ id: first.id, text: calm(first.system, first.user) }], want: 0 }));
    expect(embedded() - before).toBe(1);
  });
});

// ------------------------------------------- a backlog, read one after another

const RENT40 = "The user pays 40 euros a month for the studio desk.";
const RENT55 = "The user pays 55 euros a month for the studio desk.";
const WINDOW = "The studio desk of the user stands at the north window.";
const BIKE = "The atlas project has a cargo bike for deliveries.";

/** Labels the new rent as an update of the old one when the prompt shows it; otherwise it says nothing about relations. */
const rent: Script = (system, user) => {
  if (isExtraction(system)) {
    const episode = user.split("\n\nRelated memory:")[0]!;
    const i = related(user).findIndex((l) => shown(l) === RENT40);
    if (/40 euros/.test(episode)) return JSON.stringify({ facts: [fact(RENT40)], entities: [] });
    if (/55 euros/.test(episode)) return JSON.stringify({ facts: [fact(RENT55, i < 0 ? {} : { relation: "update", related: i })], entities: [] });
    if (/north window/.test(episode)) return JSON.stringify({ facts: [fact(WINDOW, { relation: "new", related: null })], entities: [] });
    if (/cargo bike/.test(episode)) return JSON.stringify({ facts: [fact(BIKE, { scope: "project" })], entities: [] });
    return JSON.stringify({ facts: [], entities: [] });
  }
  if (system === RESOLVER_PROMPT) return JSON.stringify({ results: user.split("\n\n").map((_, pair) => ({ pair, relation: "update" })) });
  return "{}";
};

/** Three conversations on one topic, stored while no dreamer is there. */
async function backlog(mode = "only"): Promise<World> {
  const w = world(rent, { RECORDS: "off", DREAMING: "off", DREAMERS: mode });
  if (mode === "on") examined(w.db);
  await talk(w, "I pay 40 euros a month for my desk in the studio, please remember that.", "2026-11-01");
  await talk(w, "The rent went up: I pay 55 euros a month for my desk in the studio now.", "2026-11-10");
  await talk(w, "My desk in the studio stands at the north window, which I like a lot.", "2026-11-12");
  await settle(w, 4);
  return w;
}

describe("a backlog of conversations on one topic that was stored before a dreamer came", () => {
  it("is read one after another: each prompt is built from memory as it is when it is handed out", async () => {
    const w = await backlog();
    // Nothing was asked yet, and nothing is pinned against the empty memory.
    expect(asks(w)).toEqual([]);
    expect(rows(w, "SELECT kind, waiting, attempts FROM jobs")).toEqual(Array(3).fill({ kind: "extract", waiting: 1, attempts: 0 }));
    expect(w.alarms.filter((t) => t > now)).toEqual([]);

    examined(w.db);
    const seen: WireThought[] = [];
    let results: { id: string; text: string }[] = [];
    for (let i = 0; i < 10; i++) {
      now += 2_000;
      const res = await w.mo.exchange(thinker, ask({ results }));
      expect(res.ignored).toEqual([]);
      seen.push(...res.thoughts);
      results = res.thoughts.map((t) => ({ id: t.id, text: rent(t.system, t.user) }));
      if (res.done && !results.length) break;
    }
    // One question per conversation, in the order they came, and none of them twice.
    expect(seen.map((t) => t.system)).toEqual([DREAMER_EXTRACTION_PROMPT, DREAMER_EXTRACTION_PROMPT, DREAMER_EXTRACTION_PROMPT]);
    expect(seen.map((t) => /(40 euros|55 euros|north window)/.exec(t.user.split("\n\nRelated memory:")[0]!)![1])).toEqual(["40 euros", "55 euros", "north window"]);
    // The first had nothing to look at. The second lists what the first brought, the third what both brought.
    expect(related(seen[0]!.user)).toEqual([]);
    expect(related(seen[1]!.user).map(shown)).toEqual([RENT40]);
    expect(related(seen[2]!.user).map(shown)).toEqual([RENT55]);
    // The change was labelled by the extraction itself: no comparison was asked.
    const done = rows(w, "SELECT detail FROM audit WHERE action = 'extract' ORDER BY seq").map((a) => JSON.parse(String(a.detail)) as Record<string, number>);
    expect(done.map((d) => [d.related, d.labelled, d.resolved, d.update])).toEqual([[0, 0, 0, 0], [1, 1, 0, 1], [1, 0, 0, 0]]);
    expect(note(w, "40 euros")).toMatchObject({ status: "superseded", superseded_by: note(w, "55 euros").id });
    expect(current(w)).toEqual([WINDOW, RENT55].sort(byText));
    expect(rows(w, "SELECT id FROM thoughts WHERE state = 'void'")).toEqual([]);
    expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
    expect(w.chats()).toBe(0);
  });

  it("does not depend on how many slots the dreamer has: the next conversation of a scope waits for the one before it", async () => {
    const w = await backlog();
    await w.mo.addEpisode(agent, { scope: "project:atlas", tEvent: day("2026-11-13"), messages: [{ role: "user", content: "For the atlas project we now have a cargo bike for deliveries." }] });
    await settle(w, 2);
    examined(w.db);
    const first = await w.mo.exchange(thinker, ask({ want: 4 }));
    // One conversation per scope is out; the free slots are not filled with prompts that could not see each other.
    expect(first.thoughts.map((t) => /(40 euros|55 euros|north window|cargo bike)/.exec(t.user)![1]).sort(byText)).toEqual(["40 euros", "cargo bike"]);
    // What still waits is counted although it has no thought yet.
    expect(first.queue).toMatchObject({ jobs_waiting: 4, open: 4, by_class: { extract: 4 } });
    expect(first.done).toBe(false);

    const seen = [...first.thoughts].sort((a, b) => (/40 euros/.test(a.user) ? -1 : /40 euros/.test(b.user) ? 1 : 0));
    let results = first.thoughts.map((t) => ({ id: t.id, text: rent(t.system, t.user) }));
    for (let i = 0; i < 10; i++) {
      now += 2_000;
      const res = await w.mo.exchange(thinker, ask({ results, want: 4 }));
      seen.push(...res.thoughts);
      results = res.thoughts.map((t) => ({ id: t.id, text: rent(t.system, t.user) }));
      if (res.done && !results.length) break;
    }
    expect(seen).toHaveLength(4);
    expect(seen.every((t) => t.system === DREAMER_EXTRACTION_PROMPT)).toBe(true);
    expect(related(seen[2]!.user).map(shown)).toEqual([RENT40]);
    expect(current(w)).toEqual([BIKE, WINDOW, RENT55].sort(byText));
    expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
  });

  it("builds a prompt again that was handed out and never answered", async () => {
    const w = await backlog();
    examined(w.db);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    expect(related(t.user)).toEqual([]);
    // The dreamer is never heard of again. Meanwhile an agent writes the fact down itself.
    await said(w, RENT40, "2026-11-01");
    await settle(w, 2);
    now += 16 * MINUTE;
    await w.mo.alarm();
    // Its lease ran out. At the next hand-out the prompt is built again, from memory as it is now,
    // and no try was used.
    expect(rows(w, "SELECT waiting, attempts, voided FROM jobs ORDER BY seq LIMIT 1")).toEqual([{ waiting: 1, attempts: 0, voided: 0 }]);
    const again = (await w.mo.exchange(thinker, ask({}, SECOND_EXAMINED(w)))).thoughts[0]!;
    expect(again.id).not.toBe(t.id);
    expect(again.user.split("\n\nRelated memory:")[0]).toBe(t.user);
    expect(related(again.user).map(shown)).toEqual([RENT40]);
    // A late answer to the old one is ignored.
    expect((await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: rent(t.system, t.user) }], want: 0 }))).ignored).toEqual([t.id]);
    expect(rows(w, "SELECT id FROM thoughts WHERE state = 'void'")).toEqual([]);
    expect(rows(w, "SELECT attempts, voided FROM jobs WHERE attempts > 0 OR voided > 0")).toEqual([]);
  });

  it("takes the answer of a dreamer that was only slow: its prompt is not built again under it", async () => {
    const w = await backlog();
    examined(w.db);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    now += 16 * MINUTE; // the lease ran out, nobody else came
    await w.mo.alarm();
    // Still working on it: the lease is its again.
    expect((await w.mo.exchange(thinker, ask({ working: [t.id], want: 0 }))).ignored).toEqual([]);
    expect(rows(w, "SELECT state FROM thoughts WHERE id = '" + t.id + "'")).toEqual([{ state: "leased" }]);
    now += 16 * MINUTE;
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: rent(t.system, t.user) }] }));
    expect(res.ignored).toEqual([]);
    expect(current(w)).toEqual([RENT40]);
    expect(res.thoughts.map((x) => related(x.user).map(shown))).toEqual([[RENT40]]);
  });

  it("is shown as waiting work before any dreamer came", async () => {
    const w = await backlog();
    expect(w.mo.stats(agent).compute).toMatchObject({
      mode: "only", jobs_waiting: 3, stuck: 0, open: 3,
      unserved: [{ class: "extract", open: 3, why: "no dreamer has connected yet" }],
    });
  });

  it("on: a conversation that no dreamer came for is read by the instance's own model after the patience, counted from when it arrived", async () => {
    const w = await backlog("on");
    expect(w.chats()).toBe(0);
    expect(asks(w)).toEqual([]);
    expect(w.mo.stats(agent).compute).toMatchObject({ mode: "on", jobs_waiting: 3, open: 3 });
    // The alarm is set for the end of the patience, and for nothing before it.
    expect(Math.max(...w.alarms)).toBeGreaterThan(T + 23 * 60 * MINUTE);
    now = T + 24 * 60 * MINUTE + 5 * MINUTE;
    await settle(w, 6);
    expect(w.chats()).toBe(3);
    expect(current(w)).toEqual([WINDOW, RENT55].sort(byText));
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
  });
});

// ------------------------------ a conversation that cannot be handed out

/** A dreamer on a small machine: an ordinary conversation fits its context window, a long one does not. */
const SMALL = { ...DREAMER, id: "dr_small001", name: "nook", context: 6_000 };
const LONG = `I pay 40 euros a month for my desk in the studio, please remember that. ${"And then we talked about the weather for a long while. ".repeat(180)}`;
const subject = (t: { user: string }) => /(40 euros|55 euros|north window)/.exec(t.user.split("\n\nRelated memory:")[0]!)?.[1];
const reads = (t: WireThought) => ({ id: t.id, text: rent(t.system, t.user) });

/** The backlog of three, with a first conversation that is too long for a small dreamer when `long` is set. */
async function three(mode = "only", long = false): Promise<World> {
  const w = world(rent, { RECORDS: "off", DREAMING: "off", DREAMERS: mode });
  if (mode === "on") examined(w.db);
  await talk(w, long ? LONG : "I pay 40 euros a month for my desk in the studio, please remember that.", "2026-11-01");
  await talk(w, "The rent went up: I pay 55 euros a month for my desk in the studio now.", "2026-11-10");
  await talk(w, "My desk in the studio stands at the north window, which I like a lot.", "2026-11-12");
  await settle(w, 4);
  return w;
}

describe("only a conversation that is being read right now holds back the ones behind it", () => {
  it("its prompt fits no connected dreamer: the ones behind it are read without it, and the person is told what it needs", async () => {
    const w = await three("only", true);
    examined(w.db, SMALL);
    const seen: WireThought[] = [];
    let results: { id: string; text: string }[] = [];
    for (let i = 0; i < 10; i++) {
      now += 2_000;
      const res = await w.mo.exchange(thinker, ask({ results }, SMALL));
      seen.push(...res.thoughts);
      results = res.thoughts.map(reads);
      if (res.done && !results.length) break;
    }
    // The long one was never handed to it. The two behind it were, and are in memory.
    expect(seen.map(subject)).toEqual(["55 euros", "north window"]);
    expect(current(w)).toEqual([WINDOW, RENT55].sort(byText));
    // It waits with its prompt, unleased, and costs no try.
    expect(rows(w, "SELECT state, dreamer FROM thoughts WHERE class != 'exam'")).toEqual([{ state: "pending", dreamer: null }]);
    expect(rows(w, "SELECT waiting, attempts, voided FROM jobs")).toEqual([{ waiting: 1, attempts: 0, voided: 0 }]);
    const need = Number(rows(w, "SELECT (length(system) + length(user) + 2) / 3 + max_tokens AS n FROM thoughts WHERE class != 'exam'")[0]!.n);
    expect(need).toBeGreaterThan(6_000);
    expect(w.mo.stats(agent).compute).toMatchObject({
      jobs_waiting: 1, open: 1, stuck: 0,
      unserved: [{ class: "extract", open: 1, needs_context: need, largest_context: 6_000, why: `needs a context window of ${need} tokens; your dreamers offer nook: 6000; give a dreamer a larger context window` }],
    });

    // A larger dreamer comes and reads it. Its fact is the earlier one: it is stored as replaced.
    examined(w.db);
    const big = await w.mo.exchange(thinker, ask());
    expect(big.thoughts.map(subject)).toEqual(["40 euros"]);
    expect(w.mo.stats(agent).compute!.unserved).toEqual([]);
    results = big.thoughts.map(reads);
    for (let i = 0; i < 6 && results.length; i++) results = (await w.mo.exchange(thinker, ask({ results }))).thoughts.map(reads);
    expect(current(w)).toEqual([WINDOW, RENT55].sort(byText));
    expect(note(w, "40 euros")).toMatchObject({ status: "superseded", superseded_by: note(w, "55 euros").id });
    expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
  });

  it("its prompt is built and waits only for a free slot of this dreamer: the ones behind it wait", async () => {
    const w = await three();
    examined(w.db);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    // Built and not handed out yet, as when more answers came in than slots were free.
    w.db.prepare("UPDATE thoughts SET state = 'pending', dreamer = NULL, leased_until = NULL WHERE id = ?").run(t.id);
    const res = await w.mo.exchange(thinker, ask({ want: 2 }));
    // It fits this dreamer, so it is what this dreamer reads next; the second slot is not filled with the conversation behind it.
    expect(res.thoughts.map((x) => x.id)).toEqual([t.id]);
    expect(rows(w, "SELECT COUNT(*) AS n FROM thoughts WHERE class != 'exam'")).toEqual([{ n: 1 }]);
  });

  it("it is stuck after three unusable answers: it has no thought and holds nobody", async () => {
    const w = await three();
    examined(w.db);
    let results: { id: string; text: string }[] = [];
    for (let i = 0; i < 80; i++) {
      now += 10 * MINUTE;
      await w.mo.alarm();
      const res = await w.mo.exchange(thinker, ask({ results }));
      results = res.thoughts.map((t) => (subject(t) === "40 euros" || /previous answer could not be used/.test(t.user) ? { id: t.id, text: "not json at all" } : reads(t)));
      if (w.mo.stats(agent).compute!.stuck === 1 && !results.length && res.done) break;
    }
    expect(w.mo.stats(agent).compute).toMatchObject({ stuck: 1, jobs_waiting: 1 });
    expect(rows(w, "SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
    expect(current(w)).toEqual([WINDOW, RENT55].sort(byText));
  });

  it("it used up its tries: the ones behind it are read", async () => {
    const w = await three();
    examined(w.db);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    w.db.prepare("UPDATE jobs SET attempts = 16 WHERE seq = (SELECT job_seq FROM thoughts WHERE id = ?)").run(t.id);
    const res = await w.mo.exchange(thinker, ask({ working: [t.id] }));
    expect(res.thoughts.map(subject)).toEqual(["55 euros"]);
  });

  it("it is leased to a dreamer that went away: the wait ends with the lease, without an alarm", async () => {
    const w = await three();
    examined(w.db);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    const other = SECOND_EXAMINED(w);
    now += 10 * MINUTE;
    // The lease still runs: it is being read, and the one behind it waits.
    const early = await w.mo.exchange(thinker, ask({}, other));
    expect(early.thoughts).toEqual([]);
    now += 6 * MINUTE;
    // Sixteen minutes after the hand-out, and no alarm ran in between (a parked job sets none).
    const late = await w.mo.exchange(thinker, ask({}, other));
    expect(late.thoughts.map(subject)).toEqual(["40 euros"]);
    expect(late.thoughts[0]!.id).not.toBe(t.id);
  });

  it("on: it went to the instance's own model: the ones behind it are handed out meanwhile", async () => {
    const w = await three("on");
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    expect(subject(t)).toBe("40 euros");
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: t.id, error: "cannot do this", retry: false }] }));
    expect(res.thoughts.map(subject)).toEqual(["55 euros"]);
    expect(w.chats()).toBe(0);
    await settle(w, 3);
    expect(w.chats()).toBe(1);
    expect(current(w)).toEqual([RENT40]);
  });
});

// ------------------------------------------------------- a note really moves

const AGPL = "The user wants the AGPL license for every project.";
const MIT = "The user wants the MIT license for every project.";
const APACHE = "The user wants the Apache license for every project.";
const RUNS3 = "The user runs 3 times every week.";
const RUNS5 = "The user runs 5 times every week.";

/** Labels each fact as an update of the note it sees in the prompt, and calls a close pair an update (license) or a contradiction (runs). */
const moving: Script = (system, user) => {
  if (isExtraction(system)) {
    const episode = user.split("\n\nRelated memory:")[0]!;
    const lines = related(user);
    const at = (re: RegExp) => {
      const i = lines.findIndex((l) => re.test(l));
      return i < 0 ? {} : { relation: "update", related: i };
    };
    const facts = [];
    if (/MIT license/.test(episode)) facts.push(fact(MIT, at(/license/)));
    if (/Apache license/.test(episode)) facts.push(fact(APACHE, at(/license/)));
    if (/5 times/.test(episode)) facts.push(fact(RUNS5, /unlabelled/.test(episode) ? {} : at(/runs \d times/)));
    return JSON.stringify({ facts, entities: [] });
  }
  if (system === RESOLVER_PROMPT) return JSON.stringify({ results: user.split("\n\n").map((p, pair) => ({ pair, relation: /license/.test(p) ? "update" : "contradicts" })) });
  return "{}";
};
const reply = (t: WireThought) => ({ id: t.id, text: moving(t.system, t.user) });

/** A memory that holds the AGPL note and the runs note, with dreamers only from here on. */
async function memory(): Promise<World> {
  const w = world(moving, { RECORDS: "off", DREAMING: "off", DREAMERS: "only" });
  examined(w.db);
  await said(w, AGPL, "2026-11-01");
  await said(w, RUNS3, "2026-11-02");
  await settle(w);
  return w;
}
const BOTH = "From now on I want the Apache license for every project. And I run 5 times every week now.";

describe("a related note that moves while an answer is out", () => {
  it("replaced by another conversation: only the fact that pointed at it is compared again, the other label is applied", async () => {
    const w = await memory();
    await talk(w, BOTH, "2026-11-20");
    // Said in a project's conversation, so both are out at the same time: conversations of one
    // scope are handed out one after another, those of different scopes side by side.
    await w.mo.addEpisode(agent, { scope: "project:atlas", tEvent: day("2026-11-10"), messages: [{ role: "user", content: "From now on I want the MIT license for every project." }, { role: "assistant", content: "Noted, I will keep that in mind." }] });
    await settle(w, 2);
    const out = (await w.mo.exchange(thinker, ask({ want: 2 }))).thoughts;
    expect(out).toHaveLength(2);
    const both = out.find((t) => /Apache license/.test(t.user))!;
    const mit = out.find((t) => /MIT license/.test(t.user))!;
    expect(both.user).toContain(AGPL);
    expect(both.user).toContain(RUNS3);
    expect(mit.user).toContain("MIT license");

    // The MIT conversation is answered first and replaces the AGPL note.
    await w.mo.exchange(thinker, ask({ results: [reply(mit)], working: [both.id], want: 0 }));
    expect(note(w, "AGPL")).toMatchObject({ status: "superseded", superseded_by: note(w, "MIT").id });

    // The other answer says: Apache updates note 0 (AGPL), 5 runs update note 1 (3 runs).
    const res = await w.mo.exchange(thinker, ask({ results: [reply(both)], want: 1 }));
    expect(res.ignored).toEqual([]);
    // Its extraction answer was read, not asked again: the one new thought compares the license fact
    // with what memory holds now, and nothing else.
    expect(res.thoughts).toHaveLength(1);
    const again = res.thoughts[0]!;
    expect(again.system).toBe(RESOLVER_PROMPT);
    expect(again.user).toBe(`Pair 0\nEXISTING: ${MIT}\nNEW: ${APACHE}`);
    expect(rows(w, "SELECT attempts, voided FROM jobs")).toEqual([{ attempts: 0, voided: 0 }]);

    await w.mo.exchange(thinker, ask({ results: [reply(again)], want: 0 }));
    // Nothing was written against the old text: AGPL is still replaced by MIT, and MIT by Apache.
    expect(note(w, "AGPL")).toMatchObject({ status: "superseded", superseded_by: note(w, "MIT").id });
    expect(note(w, "MIT")).toMatchObject({ status: "superseded", superseded_by: note(w, "Apache").id });
    // The label that pointed at a note that did not move was applied as it came.
    expect(note(w, "3 times")).toMatchObject({ status: "superseded", superseded_by: note(w, "5 times").id });
    expect(current(w)).toEqual([RUNS5, APACHE]);
    expect(JSON.parse(String(rows(w, "SELECT detail FROM audit WHERE action = 'extract' ORDER BY seq DESC LIMIT 1")[0]!.detail))).toMatchObject({ update: 2, labelled: 1, resolved: 1 });
    expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
  });

  it("reworded in the meantime: the label is dropped and the fact is compared with the new wording", async () => {
    const w = await memory();
    await talk(w, BOTH, "2026-11-20");
    await settle(w, 2);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    // What a dream pass does when it rewrites a note: same id, new text.
    const reworded = "The user wants the AGPL license for every project they publish.";
    w.db.prepare("UPDATE items SET content = ? WHERE content = ?").run(reworded, AGPL);

    const res = await w.mo.exchange(thinker, ask({ results: [reply(t)] }));
    expect(res.thoughts.map((x) => x.user)).toEqual([`Pair 0\nEXISTING: ${reworded}\nNEW: ${APACHE}`]);
    await w.mo.exchange(thinker, ask({ results: [reply(res.thoughts[0]!)], want: 0 }));
    expect(current(w)).toEqual([RUNS5, APACHE]);
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
  });

  it("gone for good: the fact that pointed at it is a new note, and nothing points at the old one", async () => {
    const w = await memory();
    await talk(w, BOTH, "2026-11-20");
    await settle(w, 2);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    // Replaced by something unrelated, as a merge elsewhere would leave it.
    const other = await said(w, "The user plays the cello in an amateur orchestra.", "2026-11-03");
    w.db.prepare("UPDATE items SET status = 'superseded', superseded_by = ? WHERE content = ?").run(other.id, AGPL);

    const res = await w.mo.exchange(thinker, ask({ results: [reply(t)] }));
    expect(res.thoughts).toEqual([]);
    expect(note(w, "AGPL")).toMatchObject({ status: "superseded", superseded_by: other.id });
    expect(current(w)).toEqual(["The user plays the cello in an amateur orchestra.", RUNS5, APACHE]);
    expect(rows(w, `SELECT kind FROM links WHERE dst = '${note(w, "AGPL").id}' AND kind IN ('supersedes', 'contradicts')`)).toEqual([]);
  });
});

describe("a note that moves while its comparison is out", () => {
  const UNLABELLED = "An unlabelled remark: I run 5 times every week now.";

  it("is asked once more against the new wording, and then kept as new if it moves again", async () => {
    const w = await memory();
    await talk(w, UNLABELLED, "2026-11-20");
    await settle(w, 2);
    const extraction = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    const first = (await w.mo.exchange(thinker, ask({ results: [reply(extraction)] }))).thoughts[0]!;
    expect(first.user).toBe(`Pair 0\nEXISTING: ${RUNS3}\nNEW: ${RUNS5}`);

    w.db.prepare("UPDATE items SET content = ? WHERE content = ?").run("The user runs 4 times every week.", RUNS3);
    const second = (await w.mo.exchange(thinker, ask({ results: [reply(first)] }))).thoughts[0]!;
    // The verdict on the old wording was not applied; the pair is asked with what the note says now.
    expect(rows(w, "SELECT 1 FROM items WHERE status = 'disputed'")).toEqual([]);
    expect(second.user).toBe(`Pair 0\nEXISTING: The user runs 4 times every week.\nNEW: ${RUNS5}`);

    w.db.prepare("UPDATE items SET content = ? WHERE content = ?").run("The user runs 6 times every week.", "The user runs 4 times every week.");
    const last = await w.mo.exchange(thinker, ask({ results: [reply(second)] }));
    // No third question: the fact is a note of its own, with nothing written against the moved one.
    expect(last.thoughts).toEqual([]);
    expect(current(w)).toEqual([RUNS5, "The user runs 6 times every week.", AGPL]);
    expect(rows(w, "SELECT 1 FROM links WHERE kind IN ('contradicts', 'supersedes')")).toEqual([]);
    expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
    expect(asks(w)).toEqual([]);
  });

  it("is applied as it came when its note did not move, whatever else was written", async () => {
    const w = await memory();
    await talk(w, UNLABELLED, "2026-11-20");
    await settle(w, 2);
    const extraction = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    const pair = (await w.mo.exchange(thinker, ask({ results: [reply(extraction)] }))).thoughts[0]!;
    // Another note lands right next to it while the comparison is out.
    await said(w, "The user runs 5 times every week in summer.", "2026-11-05");
    await settle(w, 2);
    const res = await w.mo.exchange(thinker, ask({ results: [reply(pair)] }));
    expect(res.thoughts).toEqual([]);
    expect(rows(w, "SELECT status FROM items WHERE content = ?".replace("?", `'${RUNS5}'`))).toEqual([{ status: "disputed" }]);
    expect(rows(w, "SELECT COUNT(*) AS n FROM links WHERE kind = 'contradicts' AND dst = (SELECT id FROM items WHERE content = '" + RUNS3 + "')")).toEqual([{ n: 1 }]);
  });
});

// ------------------------------------------------------------ the other jobs

/** Files every note as a habit, tags nothing, writes a one-line digest and proposes no change when dreaming. */
const quiet: Script = (system, user) => {
  if (system === RECORDS_PROMPT) return JSON.stringify({ r: user.split("Notes:\n")[1]!.split("\n").map((_, i) => [i, "state", "habit", [], null, null, null]) });
  if (system === NOTE_ENTITIES_PROMPT) return JSON.stringify({ notes: user.split("\n").map((_, note) => ({ note, entities: [] })) });
  if (system === PROFILE_PROMPT) return `## Profile\n- ${user.split("\n").length} notes`;
  if (system === DREAM_PROMPT) return JSON.stringify({ merge: [], supersede: [], rewrite: [], kind: [], rollups: [] });
  return "{}";
};
const HABITS = ["The user waters the plants on the balcony every evening.", "The user waters the plants in the kitchen every morning.", "The user waters the plants in the hall every Sunday."];
const wasted = (w: World) => [...rows(w, "SELECT id FROM thoughts WHERE state = 'void'"), ...rows(w, "SELECT kind FROM jobs WHERE voided > 0 OR attempts > 0")];

/** A memory with three notes; dreamers only from here on. */
async function habits(env: Record<string, string>): Promise<World> {
  const w = world(quiet, { EXTRACTION: "on", ...env });
  // Records are filed as notes arrive, so for them the dreamer has to be there first.
  if (env.RECORDS === "on") w.env.DREAMERS = "only";
  for (const h of HABITS) await said(w, h, "2026-11-03");
  await settle(w);
  w.env.DREAMERS = "only";
  examined(w.db);
  return w;
}
/** Answers thoughts one at a time until one with this system prompt is out, and returns it unanswered. */
async function until(w: World, system: string): Promise<WireThought> {
  let results: { id: string; text: string }[] = [];
  for (let i = 0; i < 20; i++) {
    const t = (await w.mo.exchange(thinker, ask({ results }))).thoughts[0];
    if (!t) throw new Error("nothing left to think about");
    if (t.system === system) return t;
    results = [{ id: t.id, text: quiet(t.system, t.user) }];
  }
  throw new Error("the thought never came");
}

describe("answers of the other jobs while memory is written", () => {
  it("records: a batch is filed as it was asked, without the note that moved; what came since gets its own run", async () => {
    const w = await habits({ RECORDS: "on", DREAMING: "off", EXTRACTION: "off" });
    const t = await until(w, RECORDS_PROMPT);
    expect(t.user.split("Notes:\n")[1]!.split("\n")).toHaveLength(3);
    // While the batch is out: one of its notes is replaced, and a new note arrives.
    const late = await said(w, "The user repots the plants every spring.", "2026-11-04");
    w.db.prepare("UPDATE items SET status = 'superseded', superseded_by = ? WHERE content = ?").run(late.id, HABITS[1]!);
    await settle(w, 2);

    const res = await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: quiet(t.system, t.user) }] }));
    expect(res.ignored).toEqual([]);
    expect(wasted(w)).toEqual([]);
    // The answer was used for the two notes that are still what it read.
    expect(rows(w, "SELECT i.content FROM records r JOIN items i ON i.id = r.item_id WHERE r.type = 'state'").map((r) => r.content).sort(byText)).toEqual([HABITS[0], HABITS[2]].sort(byText));
    // The one new thought is the next run, for the note that came since.
    expect(res.thoughts.map((x) => x.user.split("Notes:\n")[1])).toEqual(["0. (2026-11-04) The user repots the plants every spring."]);
  });

  it("digest: a note written while the digest is out does not make its answer useless, and is in the next one", async () => {
    const w = await habits({ RECORDS: "off", DREAMING: "off" });
    await w.mo.requestReflection(agent);
    const t = await until(w, PROFILE_PROMPT);
    await said(w, "The user repots the plants every spring.", "2026-11-04");
    await settle(w, 2);
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: quiet(t.system, t.user) }] }));
    expect(wasted(w)).toEqual([]);
    expect(res.thoughts.filter((x) => x.system === PROFILE_PROMPT)).toEqual([]);
    expect(rows(w, "SELECT value FROM blocks WHERE label = 'distilled-profile'")).toEqual([{ value: "## Profile\n- 3 notes" }]);

    // The next reflection sees that the notes changed since that digest was asked.
    for (let i = 0; i < 5; i++) await w.mo.exchange(thinker, ask({ want: 0 }));
    now += 60 * MINUTE;
    await w.mo.requestReflection(agent);
    const next = await until(w, PROFILE_PROMPT);
    expect(next.user).toContain("repots the plants");
  });

  it("digest: a note reworded while the digest is out makes it ask again, and nothing is written from the old text", async () => {
    const w = await habits({ RECORDS: "off", DREAMING: "off" });
    // A digest that repeats what it was shown.
    const echo = (t: { user: string }) => `## Profile\n${t.user}`;
    await w.mo.requestReflection(agent);
    const t = await until(w, PROFILE_PROMPT);
    expect(t.user).toContain(HABITS[1]!);
    // Dreaming rewords a note in place: same id, still active, other text.
    w.db.prepare("UPDATE items SET content = ? WHERE content = ?").run("The user gave all the plants away in November.", HABITS[1]!);
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: echo(t) }] }));
    expect(rows(w, "SELECT value FROM blocks WHERE label = 'distilled-profile'")).toEqual([]);
    const again = res.thoughts.find((x) => x.system === PROFILE_PROMPT)!;
    expect(again.user).toContain("gave all the plants away");
    expect(again.user).not.toContain(HABITS[1]!);
    await w.mo.exchange(thinker, ask({ results: [{ id: again.id, text: echo(again) }], want: 0 }));
    const block = String(rows(w, "SELECT value FROM blocks WHERE label = 'distilled-profile'")[0]!.value);
    expect(block).toContain("gave all the plants away");
    expect(block).not.toContain(HABITS[1]!);
  });

  it("digest: a note that moved to another scope while the digest is out makes it ask again", async () => {
    const w = await habits({ RECORDS: "off", DREAMING: "off" });
    await w.mo.requestReflection(agent);
    const t = await until(w, PROFILE_PROMPT);
    w.db.prepare("UPDATE items SET scope = 'project:garden' WHERE content = ?").run(HABITS[1]!);
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: quiet(t.system, t.user) }] }));
    expect(rows(w, "SELECT value FROM blocks WHERE label = 'distilled-profile'")).toEqual([]);
    expect(res.thoughts.filter((x) => x.system === PROFILE_PROMPT).every((x) => !x.user.includes(HABITS[1]!))).toBe(true);
  });

  it("dreaming: a note written next to a neighbourhood that is out does not make its answer useless", async () => {
    const w = await habits({ RECORDS: "off", DREAMING: "on" });
    const t = await until(w, DREAM_PROMPT);
    expect(t.user.split("\n")).toHaveLength(3);
    await said(w, "The user waters the plants in the cellar every Monday.", "2026-11-04");
    await settle(w, 2);
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: quiet(t.system, t.user) }] }));
    expect(res.ignored).toEqual([]);
    expect(wasted(w)).toEqual([]);
    // The walk went on: the neighbourhood that was answered is not asked again.
    expect(res.thoughts.map((x) => x.user)).not.toContain(t.user);
    expect(rows(w, "SELECT id FROM thoughts WHERE id = ?".replace("?", `'${t.id}'`)).length + res.thoughts.filter((x) => x.id === t.id).length).toBeLessThanOrEqual(1);
  });
});

// ------------------------------------------- a hand-out that is kept alive

describe("a hand-out can be kept alive for an hour, counted from when it was handed out", () => {
  const TEAS: Script = (system, user) => {
    if (isExtraction(system)) return JSON.stringify({ facts: [fact(/oolong/.test(user) ? "The user likes oolong tea." : "The user likes green tea.")], entities: [] });
    if (system === RESOLVER_PROMPT) return JSON.stringify({ results: user.split("\n\n").map((_, pair) => ({ pair, relation: "new" })) });
    return quiet(system, user);
  };
  const HUNG = { ...DREAMER, id: "dr_hung00001", name: "hung" };
  const GOOD = { ...DREAMER, id: "dr_good00001", name: "good" };
  const kind = (t: WireThought) => (isExtraction(t.system) ? "extract" : t.system === RESOLVER_PROMPT ? "compare" : t.system === PROFILE_PROMPT ? "digest" : t.class);
  const dreamer = (w: World, name: string) => w.mo.stats(agent).compute!.dreamers.find((d) => d.name === name)!;

  /** Three notes for a digest, then two conversations in one scope, with dreamers only. */
  async function teas(): Promise<World> {
    const w = world(TEAS, { RECORDS: "off", DREAMING: "off" });
    for (const h of HABITS) await said(w, h, "2026-11-03");
    await settle(w);
    w.env.DREAMERS = "only";
    examined(w.db, HUNG);
    examined(w.db, GOOD);
    await talk(w, "I really like green tea in the morning, please remember.", "2026-11-20");
    await talk(w, "I also like oolong tea, please remember.", "2026-11-21");
    await settle(w, 3);
    return w;
  }

  it("a dreamer that only ever sends `working` holds its scope for an hour, not for as long as it calls", async () => {
    const w = await teas();
    const t0 = now;
    const held = (await w.mo.exchange(thinker, ask({ want: 1 }, HUNG))).thoughts[0]!;
    await w.mo.requestReflection(agent);
    const got: { at: number; what: string }[] = [];
    for (let i = 0; i < 6 * 48; i++) {
      now += 10 * MINUTE;
      await w.mo.alarm();
      await w.mo.exchange(thinker, ask({ working: [held.id], want: 0 }, HUNG));
      if (now - t0 === 30 * MINUTE) {
        // While it holds the work the person can see who does, and since when.
        expect(dreamer(w, "hung")).toMatchObject({ holding: 1, holding_since: new Date(t0).toISOString(), timed_out: 0 });
        expect(dreamer(w, "good")).toMatchObject({ holding: 0, holding_since: null, timed_out: 0 });
      }
      const r = await w.mo.exchange(thinker, ask({ want: 4 }, GOOD));
      got.push(...r.thoughts.map((t) => ({ at: (now - t0) / MINUTE, what: kind(t) })));
      if (r.thoughts.length) await w.mo.exchange(thinker, ask({ results: r.thoughts.map((t) => ({ id: t.id, text: TEAS(t.system, t.user) })), want: 0 }, GOOD));
    }
    // For the first hour the conversation is the hung dreamer's and the one behind it waits. Then the
    // lease is over although it kept calling, and the other dreamer reads both and writes the digest.
    expect(got.filter((g) => g.what === "extract")).toEqual([{ at: 70, what: "extract" }, { at: 80, what: "extract" }]);
    expect(got.map((g) => g.what)).toContain("digest");
    expect(current(w)).toEqual([...HABITS, "The user likes green tea.", "The user likes oolong tea."].sort(byText));
    expect(rows(w, "SELECT 1 FROM blocks WHERE label = 'distilled-profile'")).toHaveLength(1);
    expect(rows(w, "SELECT kind FROM jobs")).toEqual([]);
    expect(dreamer(w, "hung")).toMatchObject({ holding: 0, holding_since: null, timed_out: 1 });
    // Its answer, when it comes at last, is to an id that is gone.
    expect((await w.mo.exchange(thinker, ask({ results: [{ id: held.id, text: TEAS(held.system, held.user) }], want: 0 }, HUNG))).ignored).toEqual([held.id]);
    expect(rows(w, "SELECT attempts FROM jobs WHERE attempts > 0")).toEqual([]);
  });

  it("control: a dreamer that goes quiet holds it for one lease time", async () => {
    const w = await teas();
    const t0 = now;
    await w.mo.exchange(thinker, ask({ want: 1 }, HUNG));
    const got: number[] = [];
    for (let i = 0; i < 6; i++) {
      now += 10 * MINUTE;
      const r = await w.mo.exchange(thinker, ask({ want: 4 }, GOOD));
      got.push(...r.thoughts.filter((t) => isExtraction(t.system)).map(() => (now - t0) / MINUTE));
      if (r.thoughts.length) await w.mo.exchange(thinker, ask({ results: r.thoughts.map((t) => ({ id: t.id, text: TEAS(t.system, t.user) })), want: 0 }, GOOD));
    }
    expect(got).toEqual([20, 30]);
    // A lease that simply ran out is not one that was kept alive to the end.
    expect(dreamer(w, "hung")).toMatchObject({ timed_out: 0 });
  });

  it("a slow dreamer that is alone loses nothing: its answer after the hour is taken while nobody else asked for the work", async () => {
    const w = await teas();
    const held = (await w.mo.exchange(thinker, ask({ want: 1 }, HUNG))).thoughts[0]!;
    for (let i = 0; i < 9; i++) {
      now += 10 * MINUTE;
      await w.mo.alarm();
      await w.mo.exchange(thinker, ask({ working: [held.id], want: 0 }, HUNG));
    }
    // Ninety minutes: the lease is over and is not taken up again, but the prompt is still there.
    expect(rows(w, "SELECT state FROM thoughts WHERE id = '" + held.id + "'")).toEqual([{ state: "pending" }]);
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: held.id, text: TEAS(held.system, held.user) }], want: 1 }, HUNG));
    expect(res.ignored).toEqual([]);
    expect(current(w)).toContain("The user likes green tea.");
    expect(res.thoughts.map(kind)).toEqual(["extract"]);
    expect(dreamer(w, "hung")).toMatchObject({ timed_out: 1 });
  });

  it("a second dreamer that only hands in results (want 0) takes nothing away from the slow one", async () => {
    const w = await teas();
    const held = (await w.mo.exchange(thinker, ask({ want: 1 }, HUNG))).thoughts[0]!;
    for (let i = 0; i < 8; i++) {
      now += 10 * MINUTE;
      await w.mo.alarm();
      await w.mo.exchange(thinker, ask({ working: [held.id], want: 0 }, HUNG));
      // The busy one calls too, with nothing to take: it asks for no work.
      expect((await w.mo.exchange(thinker, ask({ want: 0 }, GOOD))).thoughts).toEqual([]);
    }
    expect(rows(w, "SELECT state FROM thoughts WHERE id = '" + held.id + "'")).toEqual([{ state: "pending" }]);
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: held.id, text: TEAS(held.system, held.user) }], want: 0 }, HUNG));
    expect(res.ignored).toEqual([]);
    expect(current(w)).toContain("The user likes green tea.");
    expect(dreamer(w, "hung")).toMatchObject({ timed_out: 1 });
  });

  it("and the first dreamer that does ask for work after the hour gets it", async () => {
    const w = await teas();
    const held = (await w.mo.exchange(thinker, ask({ want: 1 }, HUNG))).thoughts[0]!;
    for (let i = 0; i < 8; i++) {
      now += 10 * MINUTE;
      await w.mo.exchange(thinker, ask({ working: [held.id], want: 0 }, HUNG));
      await w.mo.exchange(thinker, ask({ want: 0 }, GOOD));
    }
    const taken = (await w.mo.exchange(thinker, ask({ want: 1 }, GOOD))).thoughts;
    expect(taken.map(kind)).toEqual(["extract"]);
    expect(taken[0]!.id).not.toBe(held.id);
    expect((await w.mo.exchange(thinker, ask({ results: [{ id: held.id, text: "{}" }], want: 0 }, HUNG))).ignored).toEqual([held.id]);
  });

  it("the same dreamer asks for more after the hour: the conversation is built again for its free slot", async () => {
    const w = await teas();
    const held = (await w.mo.exchange(thinker, ask({ want: 1 }, HUNG))).thoughts[0]!;
    let again: WireThought[] = [];
    for (let i = 0; i < 7 && !again.length; i++) {
      now += 10 * MINUTE;
      again = (await w.mo.exchange(thinker, ask({ working: [held.id], want: 1 }, HUNG))).thoughts;
      if (i < 6) expect(again).toEqual([]);
    }
    expect(again).toHaveLength(1);
    expect(again[0]!.id).not.toBe(held.id);
    expect(again[0]!.user).toBe(held.user);
    expect((await w.mo.exchange(thinker, ask({ results: [{ id: held.id, text: "{}" }], working: [again[0]!.id], want: 0 }, HUNG))).ignored).toEqual([held.id]);
  });

  it("holds for the other kinds of work too: a digest that is renewed for ever goes to the next dreamer after the hour", async () => {
    const w = await habits({ RECORDS: "off", DREAMING: "off" });
    examined(w.db, GOOD);
    await w.mo.requestReflection(agent);
    const t = await until(w, PROFILE_PROMPT);
    const t0 = now;
    const got: number[] = [];
    for (let i = 0; i < 8 && !got.length; i++) {
      now += 10 * MINUTE;
      await w.mo.exchange(thinker, ask({ working: [t.id], want: 0 }));
      const r = await w.mo.exchange(thinker, ask({ want: 1 }, GOOD));
      got.push(...r.thoughts.filter((x) => x.id === t.id).map(() => (now - t0) / MINUTE));
    }
    expect(got).toEqual([70]);
    expect((await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: quiet(t.system, t.user) }], working: [t.id], want: 0 }))).ignored).toEqual([t.id]);
    expect(rows(w, "SELECT 1 FROM blocks WHERE label = 'distilled-profile'")).toEqual([]);
  });

  it("is counted from the hand-out: a thought handed out again has its hour again", async () => {
    const w = await teas();
    const first = (await w.mo.exchange(thinker, ask({ want: 1 }, HUNG))).thoughts[0]!;
    now += 50 * MINUTE;
    await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }, HUNG));
    const second = (await w.mo.exchange(thinker, ask({ want: 1 }, GOOD))).thoughts[0]!;
    expect(second.id).not.toBe(first.id);
    for (let i = 0; i < 5; i++) {
      now += 10 * MINUTE;
      await w.mo.exchange(thinker, ask({ working: [second.id], want: 0 }, GOOD));
    }
    // Fifty minutes after its own hand-out it is still held.
    expect(rows(w, "SELECT state FROM thoughts WHERE id = '" + second.id + "'")).toEqual([{ state: "leased" }]);
    expect(dreamer(w, "good")).toMatchObject({ holding: 1, timed_out: 0 });
  });
});
