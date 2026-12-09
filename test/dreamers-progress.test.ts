// SPDX-License-Identifier: LicenseRef-Proprietary
// Dreamers with more than one slot: jobs wait at the same time and write into the same
// neighbourhood. A finished answer is not thrown away because another job made progress;
// it is unusable only where the note it points at has itself moved.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DREAM_PROMPT } from "../src/dreaming";
import { EXTRACTION_PROMPT, NOTE_ENTITIES_PROMPT, PROFILE_PROMPT, RESOLVER_PROMPT } from "../src/intel";
import { RECORDS_PROMPT } from "../src/records";
import type { WireThought } from "../src/thoughts";
import { agent, ask, DREAMER, examined, thinker, world, type Script, type World } from "./support/dreamers";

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
const current = (w: World) => rows(w, "SELECT content FROM items WHERE kind = 'note' AND status IN ('active', 'disputed')").map((r) => String(r.content)).sort();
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
  if (system === EXTRACTION_PROMPT) {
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
  return { thoughts: seen.size, lost };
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
      const { thoughts, lost } = await work(w, way);
      if (way.vanishAfter !== undefined) expect(lost).toBeGreaterThan(0);

      expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
      const done = rows(w, "SELECT detail FROM audit WHERE action = 'extract' ORDER BY seq").map((a) => JSON.parse(String(a.detail)) as { resolved: number; same: number; new: number });
      expect(done).toHaveLength(12);
      // The model calls that were needed: one extraction per conversation, and one comparison for
      // each conversation whose fact sat close to a note that was already there.
      const compared = done.filter((d) => d.resolved > 0).length;
      expect(compared).toBeGreaterThan(0);
      expect(thoughts).toBe(12 + compared);
      // Whatever the order: every statement is in memory once.
      expect(current(w)).toEqual([...new Set(FACTS)].sort());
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

// ------------------------------------------------------- a note really moves

const AGPL = "The user wants the AGPL license for every project.";
const MIT = "The user wants the MIT license for every project.";
const APACHE = "The user wants the Apache license for every project.";
const RUNS3 = "The user runs 3 times every week.";
const RUNS5 = "The user runs 5 times every week.";

/** Labels each fact as an update of the note it sees in the prompt, and calls a close pair an update (license) or a contradiction (runs). */
const moving: Script = (system, user) => {
  if (system === EXTRACTION_PROMPT) {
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
    await talk(w, "From now on I want the MIT license for every project.", "2026-11-10");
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
    expect(rows(w, "SELECT i.content FROM records r JOIN items i ON i.id = r.item_id WHERE r.type = 'state'").map((r) => r.content).sort()).toEqual([HABITS[0], HABITS[2]].sort());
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
