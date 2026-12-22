// SPDX-License-Identifier: MIT
// Dreamers that misbehave or come and go: answers that cannot be used, an exam that is
// interrupted, a dreamer that left during its exam, and one that names another's id.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EXTRACTION_PROMPT, PROFILE_PROMPT } from "../src/intel";
import { createHash } from "node:crypto";
import { DREAMER_EXTRACTION_PROMPT, EXAM_CASES, parseExchange } from "../src/thoughts";
import { agent, ask, DREAMER, examAnswer, examined, isExtraction, thinker, world, type World } from "./support/dreamers";

const T = Date.UTC(2026, 10, 25, 12);
let now = T;
vi.spyOn(Date, "now").mockImplementation(() => now);
vi.spyOn(console, "error").mockImplementation(() => {});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  now = T;
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const day = (s: string) => Date.parse(`${s}T12:00:00Z`);
const rows = (w: World, q: string) => w.db.prepare(q).all() as Record<string, unknown>[];
const settle = async (w: World, rounds = 5) => {
  for (let i = 0; i < rounds; i++) {
    now += 5_000;
    await w.mo.alarm();
  }
};

const TEA = JSON.stringify({ facts: [{ statement: "The user likes green tea.", kind: "preference", scope: "profile", trust: "user_explicit", entities: [] }], entities: [] });
const script = (system: string, _user: string) => (isExtraction(system) ? TEA : system === PROFILE_PROMPT ? "## Profile\n- digest" : "{}");
const tea = (w: World) => w.mo.addEpisode(agent, { scope: "profile", tEvent: day("2026-11-20"), messages: [{ role: "user", content: "I really like green tea in the morning, please remember." }] });

/** One conversation whose extraction waits for a dreamer that passed its exam. */
async function oneEpisode(mode: string, env: Record<string, string> = {}): Promise<World> {
  const w = world(script, { RECORDS: "off", DREAMING: "off", ...env });
  w.env.DREAMERS = mode;
  examined(w.db);
  await tea(w);
  await settle(w, 3);
  return w;
}
void oneEpisode;
void HOUR;

describe("an extraction answer that cannot be used", () => {
  /** Takes the open extraction thought and answers it and its "answer again" follow-up with text that is no JSON. */
  async function spoil(w: World, dreamer = DREAMER) {
    const first = (await w.mo.exchange(thinker, ask({}, dreamer))).thoughts[0]!;
    const again = (await w.mo.exchange(thinker, ask({ results: [{ id: first.id, text: "not json at all" }] }, dreamer))).thoughts[0]!;
    expect(again.user).toContain("Your previous answer could not be used");
    await w.mo.exchange(thinker, ask({ results: [{ id: again.id, text: "still not json" }], want: 0 }, dreamer));
    return first;
  }
  const wait = async (w: World, hours: number, dreamer = DREAMER) => {
    let leased = 0;
    for (let i = 0; i < hours * 4; i++) {
      now += 15 * MINUTE;
      await w.mo.alarm();
      if (i % 4 === 0) leased += (await w.mo.exchange(thinker, ask({ want: 0 }, dreamer))).thoughts.length;
    }
    return leased;
  };

  it("only: is asked again with a rising temperature, then waits for another model or version where the person can see it", async () => {
    const w = await oneEpisode("only");
    const temperatures: number[] = [];
    for (let round = 0; round < 3; round++) {
      const t = await spoil(w);
      temperatures.push(t.temperature);
      // The failed try dropped its thoughts: nothing is read a second time.
      expect(rows(w, "SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
      expect(rows(w, "SELECT attempts FROM jobs")).toEqual([{ attempts: round + 1 }]);
      if (round < 2) await wait(w, 1);
    }
    expect(temperatures).toEqual([0, 0.3, 0.6]);

    // Three tries with this dreamer's model were enough: days pass, and it is not asked again.
    expect(w.mo.stats(agent).compute).toMatchObject({ jobs_waiting: 1, open: 0, stuck: 1 });
    let leased = 0;
    for (let i = 0; i < 100; i++) {
      now += HOUR;
      await w.mo.alarm();
      leased += (await w.mo.exchange(thinker, ask({ want: 8 }))).thoughts.length;
    }
    expect(leased).toBe(0);
    expect(rows(w, "SELECT attempts, waiting FROM jobs")).toEqual([{ attempts: 3, waiting: 1 }]);
    expect(String(rows(w, "SELECT last_error FROM jobs")[0]!.last_error)).toMatch(/model output invalid twice/);
    expect(w.chats()).toBe(0);

    // A new version of the dreamer (or another model) gets the conversation again, from the start.
    const fixed = { ...DREAMER, version: "0.2.0" };
    examined(w.db, fixed);
    const t = (await w.mo.exchange(thinker, ask({}, fixed))).thoughts[0]!;
    expect(t).toMatchObject({ class: "extract", temperature: 0 });
    await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: TEA }], want: 0 }, fixed));
    expect(rows(w, "SELECT content FROM items WHERE kind = 'note'")).toEqual([{ content: "The user likes green tea." }]);
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
    expect(w.mo.stats(agent).compute).toMatchObject({ jobs_waiting: 0, stuck: 0 });
  });

  it("only: a forget does not let a stuck job out to ask the same model and version again", async () => {
    const w = await oneEpisode("only");
    for (let round = 0; round < 3; round++) {
      await spoil(w);
      if (round < 2) await wait(w, 1);
    }
    expect(w.mo.stats(agent).compute).toMatchObject({ jobs_waiting: 1, stuck: 1 });

    // Something unrelated is forgotten. Jobs that wait for an answer ask again; the stuck one stays where it is.
    const note = await w.mo.addNote(agent, { scope: "profile", content: "An unrelated note to forget.", kind: "fact", trust: "user_explicit" });
    await w.mo.forget(agent, note.id);
    expect(rows(w, "SELECT attempts, waiting FROM jobs WHERE kind = 'extract'")).toEqual([{ attempts: 3, waiting: 1 }]);
    expect(w.mo.stats(agent).compute).toMatchObject({ stuck: 1 });
    expect(await wait(w, 8)).toBe(0);
    expect((await w.mo.exchange(thinker, ask({ want: 8 }))).thoughts).toEqual([]);
    expect(rows(w, "SELECT attempts, waiting FROM jobs WHERE kind = 'extract'")).toEqual([{ attempts: 3, waiting: 1 }]);

    // What releases it by design still does.
    const fixed = { ...DREAMER, version: "0.2.0" };
    examined(w.db, fixed);
    expect((await w.mo.exchange(thinker, ask({}, fixed))).thoughts[0]).toMatchObject({ class: "extract", temperature: 0 });
  });

  it("on: the next try is the instance's own model", async () => {
    const w = await oneEpisode("on");
    await spoil(w);
    expect(rows(w, "SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
    expect(w.chats()).toBe(0);
    // An exchange never calls the instance's model, and the dreamer is not asked the same again.
    expect((await w.mo.exchange(thinker, ask({ want: 8 }))).thoughts).toEqual([]);
    expect(w.chats()).toBe(0);
    await wait(w, 1);
    expect(w.chats()).toBe(1);
    expect(rows(w, "SELECT content FROM items WHERE kind = 'note'")).toEqual([{ content: "The user likes green tea." }]);
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
  });

  it("only: a thought the dreamer could not do at all is not read again on the next try either", async () => {
    const w = await oneEpisode("only");
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    await w.mo.exchange(thinker, ask({ results: [{ id: t.id, error: "prompt does not fit the context window", retry: false }], want: 0 }));
    expect(rows(w, "SELECT attempts FROM jobs")).toEqual([{ attempts: 1 }]);
    expect(rows(w, "SELECT 1 FROM thoughts WHERE class != 'exam'")).toEqual([]);
    await wait(w, 1);
    const again = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    expect(again.id).not.toBe(t.id);
    await w.mo.exchange(thinker, ask({ results: [{ id: again.id, text: TEA }], want: 0 }));
    expect(rows(w, "SELECT 1 FROM items WHERE kind = 'note'")).toHaveLength(1);
  });
});

describe("the extraction prompt", () => {
  const RULE =
    " What happened in the person's life is a fact about their world when it comes with a date or an amount (a purchase, an expense, a visit, a trip, a deadline, a milestone reached): keep it, with the amount and the date. Chatter about the task at hand still gives nothing.";
  /** A world that keeps the system prompts the instance's own model was called with. */
  const watched = (env: Record<string, string>) => {
    const own: string[] = [];
    const w = world((system, user) => {
      own.push(system);
      return script(system, user);
    }, { RECORDS: "off", DREAMING: "off", ...env });
    return { w, own };
  };

  it("of the instance's own model is the text of main, byte for byte", () => {
    // sha256 of EXTRACTION_PROMPT in src/intel.ts on main. The extraction benchmark replays that
    // model's answers from a cache keyed by the prompt: a change here is a change of what was measured.
    expect(EXTRACTION_PROMPT).toHaveLength(2484);
    expect(createHash("sha256").update(EXTRACTION_PROMPT).digest("hex")).toBe("f3e85ad9452d16cfd3e84d2a42a8a09f5d35ee13f882b1ed29e41e3d853e58a8");
  });

  it("of a dreamer is that text with one more rule, and nothing else differs", () => {
    expect(DREAMER_EXTRACTION_PROMPT).toContain(RULE);
    expect(DREAMER_EXTRACTION_PROMPT.replace(RULE, "")).toBe(EXTRACTION_PROMPT);
    expect(EXTRACTION_PROMPT).not.toContain("What happened in the person's life");
    for (const c of EXAM_CASES.filter((x) => x.name === "extract.facts" || x.name === "extract.none" || x.name === "extract.events")) expect(c.system).toBe(DREAMER_EXTRACTION_PROMPT);
  });

  it("with DREAMERS unset: the instance's model gets main's text", async () => {
    const { w, own } = watched({});
    await tea(w);
    await settle(w, 3);
    expect(own.map((s) => s.slice(0, EXTRACTION_PROMPT.length))).toEqual([EXTRACTION_PROMPT]);
    expect(rows(w, "SELECT 1 FROM items WHERE kind = 'note'")).toHaveLength(1);
  });

  it("only: the dreamer's thought carries the rule, and the instance's model is never asked", async () => {
    const { w, own } = watched({ DREAMERS: "only" });
    examined(w.db);
    await tea(w);
    await settle(w, 3);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    expect(t.system).toBe(DREAMER_EXTRACTION_PROMPT);
    expect(own).toEqual([]);
  });

  it("on: the dreamer was given the rule, and after the patience the instance's model gets main's text", async () => {
    const { w, own } = watched({ DREAMERS: "on", DREAMER_PATIENCE_HOURS: "2" });
    examined(w.db);
    await tea(w);
    await settle(w, 3);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    expect(t.system).toBe(DREAMER_EXTRACTION_PROMPT);
    now += 2 * HOUR + MINUTE;
    await settle(w, 3);
    expect(own.map((s) => s.slice(0, EXTRACTION_PROMPT.length))).toEqual([EXTRACTION_PROMPT]);
    expect(rows(w, "SELECT 1 FROM items WHERE kind = 'note'")).toHaveLength(1);
  });

  it("on: a conversation the dreamer could not do goes to the instance's model with main's text", async () => {
    const { w, own } = watched({ DREAMERS: "on" });
    examined(w.db);
    await tea(w);
    await settle(w, 3);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    await w.mo.exchange(thinker, ask({ results: [{ id: t.id, error: "cannot do this", retry: false }], want: 0 }));
    await settle(w, 3);
    expect(own.map((s) => s.slice(0, EXTRACTION_PROMPT.length))).toEqual([EXTRACTION_PROMPT]);
  });
});

describe("what a dreamer's answers write", () => {
  it("names the dreamer's model on the notes and in the activity log, and the instance's setting otherwise", async () => {
    const w = await oneEpisode("only");
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    await w.mo.exchange(thinker, ask({ results: [{ id: t.id, text: TEA }], want: 0 }));
    expect(rows(w, "SELECT model FROM items WHERE kind = 'note'")).toEqual([{ model: "test.gguf" }]);
    expect(JSON.parse(String(rows(w, "SELECT detail FROM audit WHERE action = 'extract'")[0]!.detail))).toMatchObject({ model: "test.gguf", new: 1 });

    const own = world(script, { RECORDS: "off", DREAMING: "off" });
    await tea(own);
    await settle(own, 3);
    const setting = String(rows(own, "SELECT model FROM items WHERE kind = 'note'")[0]!.model);
    expect(setting).not.toBe("test.gguf");
    expect(JSON.parse(String(rows(own, "SELECT detail FROM audit WHERE action = 'extract'")[0]!.detail))).toMatchObject({ model: setting });
  });

  it("is written into memory: a digest is the dreamer's text, under reflection's name, with the model in the log", async () => {
    const w = world(script, { RECORDS: "off", DREAMING: "off", EXTRACTION: "off", DISPUTE_RESOLUTION: "off" });
    for (const c of ["The user likes tea.", "The user lives in Lisbon.", "The user writes TypeScript.", "The user rides a bike."]) {
      await w.mo.addNote(agent, { scope: "profile", content: c, kind: "fact", trust: "user_explicit", tEvent: day("2026-11-02") });
    }
    await settle(w, 3);
    w.env.DREAMERS = "only";
    examined(w.db);
    await w.mo.requestReflection(agent);
    await settle(w, 3);
    const text = "## Rules\n- Whatever the dreamer's model wrote here.";
    let results: { id: string; text: string }[] = [];
    for (let i = 0; i < 20; i++) {
      const res = await w.mo.exchange(thinker, ask({ results, want: 4 }));
      results = res.thoughts.map((t) => ({ id: t.id, text: t.system === PROFILE_PROMPT ? text : script(t.system, t.user) }));
      now += 2_000;
      if (!res.thoughts.length && res.done) break;
    }
    // This is what the consent page and the docs have to say plainly.
    expect(rows(w, "SELECT value, updated_by FROM blocks WHERE label = 'distilled-profile'")).toEqual([{ value: text, updated_by: "system:reflection" }]);
    expect(JSON.parse(String(rows(w, "SELECT detail FROM audit WHERE action = 'reflect'")[0]!.detail))).toMatchObject({ profile: true, model: "test.gguf" });
  });
});

describe("a dreamer's id", () => {
  it("belongs to the key that first used it: another key of the person cannot act as that dreamer", async () => {
    const w = await oneEpisode("only");
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    const other = { ...thinker, id: "c8" };
    for (const body of [ask({ leaving: true, want: 0 }), ask({ working: [t.id] }), ask({ results: [{ id: t.id, text: TEA }] })]) {
      await expect(w.mo.exchange(other, body)).rejects.toThrow("this dreamer id belongs to another key");
    }
    // Nothing of the first dreamer's was touched.
    expect(rows(w, "SELECT state, dreamer FROM thoughts")).toEqual([{ state: "leased", dreamer: DREAMER.id }]);
    expect(rows(w, "SELECT client_id FROM dreamers")).toEqual([{ client_id: thinker.id }]);
    // With an id of its own the other key is a dreamer like any other.
    const res = await w.mo.exchange(other, ask({}, { ...DREAMER, id: "dr_other001", name: "other" }));
    expect(res.exam.state).toBe("pending");
  });
});

describe("a dreamer that left during its exam", () => {
  it("on: counts as the person's dreamer only while it was seen lately, so jobs do not wait a whole patience for it", async () => {
    const w = world(script, { RECORDS: "off", DREAMING: "off", DREAMERS: "on" });
    const fresh = { ...DREAMER, id: "dr_fresh0001", name: "fresh" };
    expect((await w.mo.exchange(thinker, ask({ want: 2 }, fresh))).exam.state).toBe("pending");

    // Ten minutes later it may still be thinking about its first questions: the conversation waits for it.
    now += 10 * MINUTE;
    await tea(w);
    await settle(w, 3);
    expect(rows(w, "SELECT waiting FROM jobs WHERE kind = 'extract'")).toEqual([{ waiting: 1 }]);
    expect(w.chats()).toBe(0);

    // It never came back. The next conversation is read by the instance's own model at once.
    now += 31 * MINUTE;
    await w.mo.addEpisode(agent, { scope: "profile", tEvent: day("2026-11-21"), messages: [{ role: "user", content: "And I like green tea in the afternoon as well, remember that too." }] });
    await settle(w, 3);
    expect(w.chats()).toBe(1);
    expect(rows(w, "SELECT 1 FROM items WHERE kind = 'note'")).toHaveLength(1);
    // The one that was already waiting keeps its patience, as documented.
    expect(rows(w, "SELECT waiting FROM jobs WHERE kind = 'extract'")).toEqual([{ waiting: 1 }]);
  });
});

describe("work that no dreamer of the person can do", () => {
  it("only: the compute block names the kind of work and why it waits", async () => {
    const w = world(script, { RECORDS: "off", DREAMING: "off", DREAMERS: "only" });
    await tea(w);
    await settle(w, 3);
    expect(w.mo.stats(agent).compute).toMatchObject({ jobs_waiting: 1, open: 1, unserved: [{ class: "extract", open: 1, why: "no dreamer has connected yet" }] });

    // A dreamer comes whose model makes facts out of small talk: it fails the exam for extraction.
    const fresh = { ...DREAMER, id: "dr_fresh0001", name: "fresh" };
    const chatty = JSON.stringify({ facts: [{ statement: "The user said hi and bye today.", kind: "fact" }], entities: [] });
    let res = await w.mo.exchange(thinker, ask({ want: 8 }, fresh));
    // While it sits the exam it may still turn out to be able to.
    expect(w.mo.stats(agent).compute!.unserved).toEqual([]);
    const reply = (t: { id: string; system: string; user: string }) => ({ id: t.id, text: /are you there/.test(t.user) ? chatty : examAnswer(t)! });
    res = await w.mo.exchange(thinker, ask({ results: res.thoughts.map(reply), want: 8 }, fresh));
    // The exam has more questions than fit one exchange.
    for (let i = 0; i < 3 && res.exam.state === "pending"; i++) res = await w.mo.exchange(thinker, ask({ results: res.thoughts.map(reply), want: 8 }, fresh));
    expect(res.exam).toMatchObject({ state: "partial", classes: { extract: false } });
    expect(res.thoughts).toEqual([]);
    expect(w.mo.stats(agent).compute).toMatchObject({
      jobs_waiting: 1,
      unserved: [{ class: "extract", open: 1, why: "fresh: made 1 facts out of small talk" }],
      dreamers: [{ name: "fresh", exam: "partial" }],
    });

    // One that passed takes it, and the list is empty again.
    examined(w.db);
    expect(w.mo.stats(agent).compute!.unserved).toEqual([]);
  });

  it("on: nothing is listed, because the instance's own model does that work", async () => {
    const w = world(script, { RECORDS: "off", DREAMING: "off", DREAMERS: "on" });
    examined(w.db, DREAMER, { extract: false });
    await tea(w);
    await settle(w, 3);
    expect(w.mo.stats(agent).compute).toMatchObject({ mode: "on", jobs_waiting: 0, unserved: [] });
    expect(rows(w, "SELECT 1 FROM items WHERE kind = 'note'")).toHaveLength(1);
  });
});

describe("an exam result", () => {
  const bad = (t: { system: string; user: string }) => (t.system === PROFILE_PROMPT ? "" : examAnswer(t)!);
  /** Sits the exam until it is graded. */
  async function sit(w: World, dreamer: typeof DREAMER, answer: (t: { system: string; user: string }) => string, first: Partial<Parameters<typeof ask>[0]> = {}) {
    let res = await w.mo.exchange(thinker, ask({ want: 8, ...first }, dreamer));
    for (let i = 0; i < 5 && res.exam.state === "pending"; i++) {
      res = await w.mo.exchange(thinker, ask({ results: res.thoughts.map((t) => ({ id: t.id, text: answer(t) })), want: 8 }, dreamer));
    }
    return res;
  }

  it("is for a model and a version of the dreamer: a fixed dreamer sits the exam again with the same model file", async () => {
    const w = world(script, { RECORDS: "off", DREAMING: "off", DREAMERS: "only" });
    const old = { ...DREAMER, id: "dr_fresh0001", name: "fresh", version: "0.1.0" };
    const partial = await sit(w, old, bad);
    expect(partial.exam).toMatchObject({ state: "partial", classes: { reflect: false, extract: true } });
    expect(partial.exam.note).toMatch(/reflect: /);
    // The same program again: the result stands.
    expect((await w.mo.exchange(thinker, ask({ want: 8 }, old))).exam.state).toBe("partial");

    // The dreamer was fixed. Same id, same model file, new version: a new exam.
    const fixed = { ...old, version: "0.1.1" };
    const again = await w.mo.exchange(thinker, ask({ want: 8 }, fixed));
    expect(again.exam.state).toBe("pending");
    expect(again.thoughts.map((t) => t.class)).toEqual(Array(8).fill("exam"));
    await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }, fixed));
    expect((await sit(w, fixed, (t) => examAnswer(t)!)).exam.state).toBe("passed");
    expect(w.mo.stats(agent).compute!.dreamers).toMatchObject([{ name: "fresh", version: "0.1.1", exam: "passed" }]);
  });

  it("can be asked for again without changing model or version (retake_exam)", async () => {
    const w = world(script, { RECORDS: "off", DREAMING: "off", DREAMERS: "only" });
    const me = { ...DREAMER, id: "dr_fresh0001", name: "fresh" };
    expect((await sit(w, me, bad)).exam.state).toBe("partial");
    // The person changed a setting of the model server and asks for the exam again.
    const res = await sit(w, me, (t) => examAnswer(t)!, { retakeExam: true });
    expect(res.exam.state).toBe("passed");
    // The wire name of the field.
    expect(parseExchange({ protocol: 1, dreamer: { id: me.id, name: me.name }, retake_exam: true })).toMatchObject({ retakeExam: true });
    expect(parseExchange({ protocol: 1, dreamer: { id: me.id, name: me.name } })).not.toHaveProperty("retakeExam");
  });
});

describe("an exam that is interrupted", () => {
  it("goes on where it stopped when the dreamer comes back a day later", async () => {
    const w = world(script, { RECORDS: "off", DREAMING: "off", DREAMERS: "only" });
    await tea(w);
    const fresh = { ...DREAMER, id: "dr_fresh0001", name: "fresh" };
    const first = (await w.mo.exchange(thinker, ask({ want: 5 }, fresh))).thoughts;
    expect(first).toHaveLength(5);
    let res = await w.mo.exchange(thinker, ask({ results: first.map((t) => ({ id: t.id, text: examAnswer(t)! })), want: 0 }, fresh));
    expect(res.exam.state).toBe("pending");

    now += 25 * HOUR; // the laptop was closed overnight
    await settle(w, 2);
    const rest = (await w.mo.exchange(thinker, ask({ want: 8 }, fresh))).thoughts;
    // Only the questions it had not answered yet.
    expect(rest).toHaveLength(EXAM_CASES.length - 5);
    res = await w.mo.exchange(thinker, ask({ results: rest.map((t) => ({ id: t.id, text: examAnswer(t)! })), want: 0 }, fresh));
    expect(res.exam).toMatchObject({ state: "passed", classes: { extract: true, records: true, reflect: true, settle: true, entities: true, dream: true } });
  });
});
