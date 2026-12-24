// SPDX-License-Identifier: MIT
// Dreamers in the MemoryObject: jobs that suspend on thoughts and run again when
// an answer arrives, and the proof that this ends in the same memory as a run on
// the instance's own model (test/support/dreamers.ts holds the two worlds).
import { LocalD1 } from "../src/node/d1";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DREAM_PROMPT } from "../src/dreaming";
import { DISPUTE_PROMPT, NOTE_ENTITIES_PROMPT, PROFILE_PROMPT, PROJECT_PROMPT, RESOLVER_PROMPT } from "../src/intel";
import { RECORDS_PROMPT } from "../src/records";
import { DREAMER_EXTRACTION_PROMPT, EXAM_CASES, examAsked, type WireThought } from "../src/thoughts";
import { agent, byText, ask, DREAMER, EXAM_ANSWERS, examAnswer, examined, isExtraction, picture, play, thinker, world, type Play, type Script, type Session, type World } from "./support/dreamers";

const T = Date.UTC(2026, 10, 25, 12);
let now = T;
vi.spyOn(Date, "now").mockImplementation(() => now);
vi.spyOn(console, "error").mockImplementation(() => {});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  now = T;
});

const day = (s: string) => Date.parse(`${s}T12:00:00Z`);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Lets the background work run: time moves on and the alarm fires, as on a quiet instance. */
const settle = async (w: World, rounds = 20) => {
  for (let i = 0; i < rounds; i++) {
    now += 5_000;
    await w.mo.alarm();
  }
};
const tick = (w: World) => async () => {
  now += 2_000;
  await w.mo.alarm();
};
const rows = (w: World, q: string) => w.db.prepare(q).all() as Record<string, unknown>[];

// ------------------------------------------------------------ the model

const related = (user: string) => (user.split("\n\nRelated memory:\n")[1] ?? "").split("\n").filter(Boolean);
const fact = (statement: string, more: Record<string, unknown> = {}) => ({ statement, kind: "fact", scope: "profile", trust: "user_explicit", entities: [], ...more });

/** Extraction answers by a marker in the episode. The answer depends on the whole prompt, as a model's does. */
const EXTRACTIONS: Record<string, (memory: string[]) => unknown> = {
  AGPL: () => ({ facts: [fact("The user wants the AGPL license for every project.", { kind: "preference", entities: ["AGPL"] })], entities: [{ name: "AGPL", type: "concept" }] }),
  APACHE: (memory) => {
    const i = memory.findIndex((l) => /AGPL license/.test(l));
    return { facts: [fact("The user wants the Apache license for every project.", { kind: "preference", valid_from: "2026-11-20", relation: i < 0 ? "new" : "update", related: i < 0 ? null : i })], entities: [] };
  },
  STYLE: () => ({
    facts: [
      fact("The user prefers short replies that lead with the result.", { kind: "preference" }),
      fact("Deploys run through Workers Builds connected to GitHub.", { kind: "decision", scope: "project", trust: "user_confirmed", entities: ["Workers Builds", "GitHub"] }),
    ],
    entities: [{ name: "Workers Builds", type: "tool" }, { name: "GitHub", type: "org" }],
  }),
  RUNS3: () => ({ facts: [fact("The user runs 3 times every week.")], entities: [] }),
  RUNS5: () => ({ facts: [fact("The user runs 5 times every week.")], entities: [] }),
  SMALLTALK: () => ({ facts: [], entities: [] }),
  POISON: () => ({ facts: [fact("POISON: this answer belongs to a prompt that is gone.")], entities: [] }),
};

/** The dreaming model of test/dreaming.test.ts: merges the tea notes, replaces the old job, rolls up the weddings. */
function dreamAnswer(user: string): string {
  const lines = user.split("\n").filter((l) => /^\d+\. /.test(l));
  const line = (i: number) => lines.find((l) => l.startsWith(`${i}.`))!;
  const date = (i: number) => line(i).slice(4, 14);
  const find = (re: RegExp) => lines.filter((l) => re.test(l)).map((l) => Number(l.split(".")[0]));
  const weddings = find(/wedding/i).filter((i) => !/ROLLUP/.test(line(i))).sort((a, b) => date(a).localeCompare(date(b)));
  const rollup = find(/ROLLUP/);
  const tea = find(/green tea/).sort((a, b) => Number(/user_explicit/.test(lines[b]!)) - Number(/user_explicit/.test(lines[a]!)));
  const listed = [...new Set([...weddings.map(date), ...rollup.flatMap((i) => [...line(i).slice(30).matchAll(/\d{4}-\d{2}-\d{2}/g)].map((m) => m[0]))])].sort(byText);
  const job = find(/works as a nurse|new job as a nurse/).sort((a, b) => date(a).localeCompare(date(b)));
  return JSON.stringify({
    merge: tea.length === 2 ? [{ keep: tea[0], drop: [tea[1]] }] : [],
    supersede: job.length === 2 ? [{ old: job[0], new: job[1] }] : [],
    rewrite: [],
    kind: [],
    rollups: weddings.length + rollup.length >= 2 && weddings.length ? [{ members: [...weddings, ...rollup], text: "Weddings attended:\n" + listed.map((d) => `- ${d}`).join("\n") }] : [],
  });
}

/** One model for both worlds. It answers by prompt alone, so the same question always gets the same answer. */
const model: Script = (system, user) => {
  if (isExtraction(system)) {
    const episode = user.split("\n\nRelated memory:")[0]!;
    const key = Object.keys(EXTRACTIONS).find((k) => episode.includes(k)) ?? "SMALLTALK";
    return "```json\n" + JSON.stringify(EXTRACTIONS[key]!(related(user))) + "\n```";
  }
  if (system === RESOLVER_PROMPT) return JSON.stringify({ results: user.split("\n\n").map((p, pair) => ({ pair, relation: /runs/.test(p) ? "contradicts" : "update" })) });
  if (system === DISPUTE_PROMPT) return JSON.stringify({ results: user.split("\n\n").map((_, pair) => ({ pair, verdict: "newer" })) });
  if (system === NOTE_ENTITIES_PROMPT) {
    return JSON.stringify({ notes: user.split("\n").map((l) => ({ note: Number(l.split(".")[0]), entities: /cloudflare/i.test(l) ? [{ name: "Cloudflare", type: "org" }] : [] })) });
  }
  if (system === RECORDS_PROMPT) {
    const notes = user.split("Notes:\n")[1]!.split("\n");
    return JSON.stringify({ r: notes.map((l, i) => (/wedding/.test(l) ? [i, "event", "wedding", ["celebration"], null, null, "2023-06-03"] : [i, "state", "habit", [], null, null, null])) });
  }
  if (system === PROFILE_PROMPT || system === PROJECT_PROMPT) {
    const notes = user.split("\n");
    return `<think>short</think>## ${system === PROFILE_PROMPT ? "Profile" : "Project"}\n- ${notes.length} notes\n${notes.slice(0, 3).map((l) => `- ${l.split(") ")[1]}`).join("\n")}`;
  }
  if (system === DREAM_PROMPT) return dreamAnswer(user);
  return "{}";
};

// ------------------------------------------------------------ scenarios

const say = (w: World, marker: string, t: string, opts: { scope?: string; user?: boolean; text?: string } = {}) =>
  w.mo.addEpisode(agent, {
    scope: opts.scope ?? "profile",
    tEvent: day(t),
    messages: [
      ...(opts.user === false ? [] : [{ role: "user", content: opts.text ?? `Something about ${marker} that is long enough to be read.` }]),
      { role: "assistant", content: `Noted what was said about ${marker}, I will keep it in mind.` },
    ],
  });
const note = (w: World, content: string, t: string, scope = "profile", trust: "user_explicit" | "agent_inference" = "user_explicit") =>
  w.mo.addNote(agent, { scope, content, kind: "fact", trust, tEvent: day(t) });

/**
 * One kind of job, set up the same way in both worlds. `prepare` runs on the instance's own model
 * in both; each of `steps` is then followed by the background work, done by the instance in one
 * world and by a dreamer in the other.
 */
interface Scenario {
  env: Record<string, string>;
  prepare?: (w: World) => Promise<void>;
  steps: ((w: World) => Promise<unknown>)[];
  shows?: Parameters<typeof picture>[1];
}

const extracting: Scenario = {
  env: { RECORDS: "off", DREAMING: "off" },
  steps: [
    (w) => say(w, "AGPL", "2026-11-01"),
    (w) => say(w, "STYLE", "2026-11-03", { scope: "project:rhizome" }),
    (w) => say(w, "APACHE", "2026-11-20"),
    (w) => say(w, "RUNS3", "2026-11-21", { user: false }),
    (w) => say(w, "RUNS5", "2026-11-22", { user: false }),
    (w) => say(w, "SMALLTALK", "2026-11-23"),
  ],
};

const filing: Scenario = {
  env: { RECORDS: "on", DREAMING: "off", EXTRACTION: "off" },
  steps: [
    async (w) => {
      for (let i = 0; i < 25; i++) await note(w, i % 3 ? `The user waters plant number ${i} on the balcony.` : `The user attended wedding number ${i} in the garden.`, "2023-06-03");
    },
  ],
};

const reflecting: Scenario = {
  env: { RECORDS: "off", DREAMING: "off" },
  prepare: async (w) => {
    for (const step of extracting.steps) {
      await step(w);
      await settle(w);
    }
    await note(w, "The user hosts every site on Cloudflare Pages.", "2026-11-02");
    await note(w, "rhizome keeps one Durable Object per person.", "2026-11-04", "project:rhizome");
    await note(w, "rhizome stores raw conversations in R2 on Cloudflare.", "2026-11-05", "project:rhizome");
    await settle(w);
  },
  steps: [(w) => w.mo.requestReflection(agent)],
  shows: { importance: true },
};

const dreaming: Scenario = {
  env: { RECORDS: "off", DREAMING: "on" },
  prepare: async (w) => {
    await note(w, "The user attended the wedding of Rachel and Mike in the garden.", "2023-03-12");
    await note(w, "The user attended the wedding of Emily and Sarah in the garden.", "2023-06-03");
    await note(w, "The user attended the wedding of cousin Jenna in the garden.", "2023-10-14");
    await note(w, "The user drinks green tea every single morning at home.", "2023-02-01");
    await note(w, "The user drinks green tea every morning at home, always.", "2023-05-01", "profile", "agent_inference");
    await note(w, "The user works as a nurse at the hospital in town.", "2023-01-10");
    await note(w, "The user started a new job as a nurse at the clinic in town.", "2023-08-01");
    await settle(w);
  },
  steps: [(w) => w.mo.requestReflection(agent, day("2023-11-01"))],
  shows: { importance: true },
};

/** The scenario on the instance's own model. */
async function own(s: Scenario): Promise<World> {
  now = T;
  const w = world(model, s.env);
  await s.prepare?.(w);
  now = T + HOUR;
  for (const step of s.steps) {
    await step(w);
    await settle(w, 30);
  }
  return w;
}

const SECOND = { ...DREAMER, id: "dr_test0002", name: "attic" };

/** The same scenario with dreamers on and a dreamer that takes one thought per exchange. */
async function dreamt(s: Scenario, opts: Play = {}, mode = "only"): Promise<{ w: World; thoughts: WireThought[] }> {
  now = T;
  const w = world(model, s.env);
  await s.prepare?.(w);
  w.env.DREAMERS = mode;
  examined(w.db);
  examined(w.db, SECOND);
  now = T + HOUR;
  const session: Session = { dreamer: DREAMER, taken: 0 };
  const thoughts: WireThought[] = [];
  for (const step of s.steps) {
    await step(w);
    await settle(w, 3);
    thoughts.push(...(await play(w, model, tick(w), { ...opts, session })).thoughts);
    await settle(w, 5);
  }
  return { w, thoughts };
}

const SCENARIOS: [string, Scenario, string[]][] = [
  ["extract", extracting, ["extract"]],
  ["type", filing, ["records"]],
  ["reflect", reflecting, ["settle", "entities", "reflect"]],
  ["dream", dreaming, ["entities", "reflect", "dream"]],
];

describe("the same memory through thoughts as on the instance's own model", () => {
  for (const [kind, scenario, classes] of SCENARIOS) {
    it(`${kind}: answers delivered one exchange at a time`, async () => {
      const a = await own(scenario);
      const { w, thoughts } = await dreamt(scenario);
      expect(a.chats()).toBeGreaterThan(0);
      expect([...new Set(thoughts.map((t) => t.class))].sort(byText)).toEqual([...classes].sort(byText));
      expect(picture(w.db, scenario.shows)).toEqual(picture(a.db, scenario.shows));
      // The instance's chat model was never asked; its embedding model was.
      expect(w.chats()).toBe(scenario.prepare ? (await prepared(scenario)).chats() : 0);
      expect(w.calls.length).toBeGreaterThan(0);
      // Waiting cost nothing: no try, no budget unit of this run, nothing left behind.
      expect(rows(w, "SELECT kind FROM jobs")).toEqual([]);
      expect(rows(w, "SELECT key FROM meta WHERE key = 'dream_budget'")).toEqual([]);
    });

    it(`${kind}: the dreamer disappears after any thought, its lease runs out and another one takes over`, async () => {
      const a = picture((await own(scenario)).db, scenario.shows);
      const plain = (await dreamt(scenario)).thoughts;
      // A jump in time while the dream pass has not begun would start an idle pass in its place,
      // which is a different run, not a broken one: for dreaming only dream thoughts are dropped.
      const drops = plain.map((t, i) => (kind !== "dream" || t.class === "dream" ? i : -1)).filter((i) => i >= 0);
      expect(drops.length).toBeGreaterThan(0);
      for (const vanishAt of drops) {
        const { w, thoughts } = await dreamt(scenario, { vanishAt, takeover: SECOND, onVanish: () => (now += 16 * MINUTE) });
        expect(thoughts.length, `thought ${vanishAt}`).toBe(plain.length + 1);
        expect(picture(w.db, scenario.shows), `thought ${vanishAt}`).toEqual(a);
      }
    });
  }

  it("several thoughts at a time end in the same memory too", async () => {
    for (const scenario of [filing, reflecting]) {
      const { w } = await dreamt(scenario, { want: 4 });
      expect(picture(w.db, scenario.shows)).toEqual(picture((await own(scenario)).db, scenario.shows));
    }
  });
});

/** The scenario after `prepare` only, to tell what the preparation itself asked of the chat model. */
async function prepared(s: Scenario): Promise<World> {
  const kept = now;
  now = T;
  const w = world(model, s.env);
  await s.prepare?.(w);
  now = kept;
  return w;
}

// --------------------------------------------------------- one waiting job

/** A memory with one episode whose extraction waits for a dreamer. */
async function waiting(marker = "APACHE", env: Record<string, string> = {}, mode = "only") {
  const w = world(model, { RECORDS: "off", DREAMING: "off", ...env });
  await say(w, "AGPL", "2026-11-01");
  await settle(w);
  w.env.DREAMERS = mode;
  examined(w.db);
  // Worded like the stored note, so that note is in the prompt as related memory and one model call is enough.
  const episode = await say(w, marker, "2026-11-20", marker === "APACHE" ? { text: "From now on I want the APACHE license for every project." } : {});
  await settle(w, 3);
  return { w, episode };
}
const notes = (w: World) => rows(w, "SELECT content FROM items WHERE kind = 'note' ORDER BY rowid").map((r) => String(r.content));
const answer = (t: WireThought, text = model(t.system, t.user)) => ({ id: t.id, text });
/** A memory whose dream pass waits for a dreamer with its first neighbourhood (the weddings). */
async function dreamingOf() {
  const w = world(model, dreaming.env);
  await dreaming.prepare!(w);
  w.env.DREAMERS = "only";
  examined(w.db);
  const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
  expect(t.class).toBe("dream");
  return { w, t };
}
/** Changes the text of a note under the jobs, as a rewrite does: same id, new wording. */
const reword = (w: World, part: string, to: string) => {
  const row = rows(w, `SELECT id, content FROM items WHERE kind = 'note' AND content LIKE '%${part.slice(0, 15)}%'`)[0]!;
  w.db.prepare("UPDATE items SET content = ? WHERE id = ?").run(String(row.content).replace(/Rachel and Mike[^.]*?(?= in the garden)/, to), String(row.id));
};

describe("a job that waits for a thought", () => {
  it("is parked without using a try, and no alarm is set for it", async () => {
    const { w } = await waiting();
    expect(rows(w, "SELECT kind, attempts, waiting, last_error FROM jobs")).toEqual([{ kind: "extract", attempts: 0, waiting: 1, last_error: null }]);
    // Its prompt is built when a dreamer is handed it, from memory as it is then: no thought yet.
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
    const set = w.alarms.length;
    await settle(w, 10);
    now += 3 * 24 * HOUR;
    await settle(w, 10);
    // Days later it still waits: a parked job is no reason to wake, and nothing fell back to the instance.
    expect(w.alarms.length).toBe(set);
    expect(rows(w, "SELECT attempts, waiting FROM jobs")).toEqual([{ attempts: 0, waiting: 1 }]);
    expect(w.chats()).toBe(1); // the AGPL episode, before dreamers were on
    expect(w.mo.stats(agent)).toMatchObject({ pendingJobs: 1, failedJobs: 0, compute: { mode: "only", jobs_waiting: 1, open: 1 } });
  });

  it("hands the thought out once, renews its lease while the dreamer works and gives it back when the dreamer leaves", async () => {
    const { w } = await waiting();
    examined(w.db, SECOND);
    const first = await w.mo.exchange(thinker, ask());
    expect(first).toMatchObject({ protocol: 1, ignored: [], effects: [], done: false, poll_seconds: 5, exam: { state: "passed" }, queue: { jobs_waiting: 1, open: 1, by_class: { extract: 1 } } });
    const t = first.thoughts[0]!;
    expect(t).toMatchObject({ class: "extract", system: DREAMER_EXTRACTION_PROMPT, max_tokens: 3000, temperature: 0, json: true, thinking: false, lease_seconds: 900 });
    expect(rows(w, "SELECT class, state, slot, max_tokens, extra FROM thoughts")).toEqual([
      { class: "extract", state: "leased", slot: 0, max_tokens: 3000, extra: JSON.stringify({ json: true, thinking: false, temperature: 0 }) },
    ]);
    expect(t.user).toContain("Related memory:\n0. The user wants the AGPL license for every project.");
    // Leased: neither this dreamer, which names it as in work, nor another gets it again.
    expect((await w.mo.exchange(thinker, ask({ working: [t.id] }))).thoughts).toEqual([]);
    expect((await w.mo.exchange(thinker, ask({}, SECOND))).thoughts).toEqual([]);

    now += 10 * MINUTE;
    await w.mo.exchange(thinker, ask({ working: [t.id], want: 0 }));
    now += 10 * MINUTE;
    // Twenty minutes after the lease, but renewed ten minutes ago: still held.
    expect((await w.mo.exchange(thinker, ask({}, SECOND))).thoughts).toEqual([]);

    await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }));
    const taken = await w.mo.exchange(thinker, ask({}, SECOND));
    // A conversation's prompt that came back unanswered is built again for the next dreamer.
    const u = taken.thoughts[0]!;
    expect(taken.thoughts).toHaveLength(1);
    expect(u.id).not.toBe(t.id);
    expect(u.user).toBe(t.user);
    // The first dreamer's answer comes late: the thought is someone else's now.
    expect((await w.mo.exchange(thinker, ask({ results: [answer(t)], want: 0 }))).ignored).toEqual([t.id]);
    expect(notes(w)).toHaveLength(1);
    const done = await w.mo.exchange(thinker, ask({ results: [answer(u)] }, SECOND));
    expect(done.effects).toEqual([{ class: "extract", merged: 0, superseded: 1, rewritten: 0, rollups: 0, notes: 1, records: 0 }]);
    expect(done).toMatchObject({ thoughts: [], done: true, poll_seconds: 60, queue: { jobs_waiting: 0, open: 0 } });
    expect(notes(w)).toEqual(["The user wants the AGPL license for every project.", "The user wants the Apache license for every project."]);
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
    expect(w.mo.stats(agent).compute).toMatchObject({
      jobs_waiting: 0,
      open: 0,
      dreamers: [
        { name: "box", model: "test.gguf", exam: "passed", thoughts_done: 0 },
        { name: "attic", model: "test.gguf", exam: "passed", thoughts_done: 1, last_seen: new Date(now).toISOString() },
      ],
    });
  });

  it("takes a late answer while nobody else has the thought, and ignores what it does not know", async () => {
    const { w } = await waiting();
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    now += 16 * MINUTE; // the lease ran out
    const res = await w.mo.exchange(thinker, ask({ results: [answer(t), { id: "th_unknown", text: "{}" }], want: 0 }));
    expect(res.ignored).toEqual(["th_unknown"]);
    expect(notes(w)).toHaveLength(2);
  });

  it("gives a thought back for another try (retry) and lets the job see a failure (no retry)", async () => {
    const { w } = await waiting();
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    await w.mo.exchange(thinker, ask({ results: [{ id: t.id, error: "the model crashed", retry: true }], want: 0 }));
    // Given back: the conversation waits for the next hand-out, where its prompt is built again.
    expect(rows(w, "SELECT state FROM thoughts")).toEqual([]);
    expect(rows(w, "SELECT attempts, waiting FROM jobs")).toEqual([{ attempts: 0, waiting: 1 }]);

    const again = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    expect(again.id).not.toBe(t.id);
    expect(again.user).toBe(t.user);
    await w.mo.exchange(thinker, ask({ results: [{ id: again.id, error: "prompt does not fit the context window", retry: false }], want: 0 }));
    // With DREAMERS=only nobody else may answer: the job fails the normal way, with backoff.
    const job = rows(w, "SELECT attempts, waiting, last_error FROM jobs")[0]!;
    expect(job).toMatchObject({ attempts: 1, waiting: 0 });
    expect(String(job.last_error)).toMatch(/could not be done by the dreamer/);
    expect(String(job.last_error)).not.toMatch(/context window|AGPL/);
    expect(w.chats()).toBe(1);
  });

  it("never applies an answer to a prompt that memory has moved on from", async () => {
    // A neighbourhood of the dream pass is out with the dreamer, and one of its notes is reworded.
    const { w, t: stale } = await dreamingOf();
    expect(stale.user).toContain("Rachel and Mike");
    reword(w, "Rachel and Mike", "Rachel and Mike in May");
    const res = await w.mo.exchange(thinker, ask({ results: [answer(stale)] }));
    expect(res.ignored).toEqual([]);
    expect(res.effects).toEqual([]);
    expect(rows(w, "SELECT 1 FROM audit WHERE action LIKE 'dream.%'")).toEqual([]);
    // The job asked again with what memory holds now, and the unread answer is gone.
    const fresh = res.thoughts[0]!;
    expect(fresh.id).not.toBe(stale.id);
    expect(fresh.user).toContain("Rachel and Mike in May");
    expect(stale.user).not.toContain("Rachel and Mike in May");
    expect(rows(w, "SELECT id, state FROM thoughts")).toEqual([{ id: fresh.id, state: "leased" }]);
    expect(rows(w, "SELECT attempts, waiting, voided FROM jobs WHERE kind = 'dream'")).toEqual([{ attempts: 0, waiting: 1, voided: 1 }]);
    // The answer to the new prompt is applied.
    await w.mo.exchange(thinker, ask({ results: [answer(fresh)], want: 0 }));
    expect(rows(w, "SELECT 1 FROM audit WHERE action = 'dream.rollup'")).toHaveLength(1);
  });

  it("fails the job the normal way when what its prompt shows keeps changing under it", async () => {
    let { w, t } = await dreamingOf();
    for (let i = 0; i < 6; i++) {
      reword(w, "Rachel and Mike", `Rachel and Mike, told for time number ${i},`);
      t = (await w.mo.exchange(thinker, ask({ results: [answer(t)] }))).thoughts[0]!;
    }
    // Six answers in a row went unread. The job backs off; its newest question stays open for the next try.
    const job = rows(w, "SELECT attempts, waiting, voided, last_error FROM jobs WHERE kind = 'dream'")[0]!;
    expect(job).toMatchObject({ attempts: 1, waiting: 0, voided: 0 });
    expect(String(job.last_error)).toMatch(/prompt of model call 0 changed 6 times in a row/);
    expect(rows(w, "SELECT 1 FROM audit WHERE action LIKE 'dream.%'")).toEqual([]);
  });

  it("forget deletes every thought, ignores the late answer and lets the job ask again", async () => {
    const w = world(model, { RECORDS: "off", DREAMING: "off" });
    const secret = await w.mo.addNote(agent, { scope: "profile", content: "Something about POISON that is secret.", tEvent: day("2026-11-02") });
    await settle(w);
    w.env.DREAMERS = "only";
    examined(w.db);
    await say(w, "POISON", "2026-11-20");
    await settle(w, 3);
    // The waiting job's prompt quotes the secret as related memory.
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    expect(t.user).toContain("that is secret");

    expect((await w.mo.forget(agent, secret.id)).deleted).toBe(1);
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
    expect(rows(w, "SELECT waiting FROM jobs WHERE kind = 'extract'")).toEqual([{ waiting: 0 }]);
    await settle(w, 3);
    const late = await w.mo.exchange(thinker, ask({ results: [answer(t)] }));
    expect(late.ignored).toEqual([t.id]);
    expect(late.thoughts[0]!.user).not.toContain("that is secret");
    expect(rows(w, "SELECT 1 FROM thoughts WHERE user LIKE '%that is secret%' OR result LIKE '%that is secret%'")).toEqual([]);
    expect(notes(w).join("\n")).not.toMatch(/POISON: this answer|secret/);
    expect(rows(w, "SELECT attempts FROM jobs WHERE kind = 'extract'")).toEqual([{ attempts: 0 }]);
  });

  it("forgetting the conversation a job reads takes the job and its thoughts along", async () => {
    const { w, episode } = await waiting();
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    await w.mo.forget(agent, episode.id);
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
    expect(rows(w, "SELECT 1 FROM jobs WHERE kind = 'extract'")).toEqual([]);
    expect((await w.mo.exchange(thinker, ask({ results: [answer(t)] }))).ignored).toEqual([t.id]);
    expect(notes(w)).toEqual(["The user wants the AGPL license for every project."]);
  });

  it("does not lease a thought that cannot fit the dreamer's context window", async () => {
    const { w } = await waiting();
    const small = { ...DREAMER, id: "dr_test0003", name: "pocket", context: 3_100 };
    examined(w.db, small);
    const res = await w.mo.exchange(thinker, ask({}, small));
    expect(res.thoughts).toEqual([]);
    expect(res).toMatchObject({ done: true, queue: { open: 1 } });
    expect((await w.mo.exchange(thinker, ask())).thoughts).toHaveLength(1);
  });

  it("hands out what keeps memory fresh before dreaming", async () => {
    const w = world(model, { RECORDS: "on", DREAMING: "on" });
    await dreaming.prepare!(w);
    w.env.DREAMERS = "only";
    examined(w.db);
    await w.mo.requestReflection(agent, day("2023-11-01"));
    for (const marker of ["AGPL", "STYLE"]) await say(w, marker, "2026-11-01");
    await settle(w, 3);
    const seen = (await play(w, model, tick(w))).thoughts.map((t) => t.class);
    // Every extraction before any record, every record before the first dream thought of this run.
    expect(seen.slice(0, 2)).toEqual(["extract", "extract"]);
    expect(seen.lastIndexOf("extract")).toBeLessThan(seen.indexOf("records"));
    expect(seen.indexOf("records")).toBeLessThan(seen.indexOf("dream"));
    expect(seen).toContain("dream");
  });
});

// ------------------------------------------------------------- the modes

describe("DREAMERS=on", () => {
  it("serves a person without a dreamer with the instance's own model, as before", async () => {
    const a = await own(extracting);
    now = T;
    const w = world(model, { ...extracting.env, DREAMERS: "on" });
    now = T + HOUR;
    for (const step of extracting.steps) {
      await step(w);
      await settle(w, 30);
    }
    expect(picture(w.db)).toEqual(picture(a.db));
    expect(w.chats()).toBe(a.chats());
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
    expect(rows(w, "SELECT key FROM meta WHERE key = 'extraction_budget'")).toHaveLength(1);
  });

  it("waits for the person's dreamer, and the instance's own model answers when patience is over", async () => {
    const { w } = await waiting("APACHE", { DREAMER_PATIENCE_HOURS: "2" }, "on");
    // The patience of a conversation counts from the moment it arrived (its job's first run).
    const asked = Number(rows(w, "SELECT pinned_at FROM jobs")[0]!.pinned_at);
    expect(rows(w, "SELECT attempts, waiting, not_before FROM jobs")).toEqual([{ attempts: 0, waiting: 1, not_before: asked + 2 * HOUR }]);
    // The alarm is set for the end of patience, not sooner.
    expect(w.alarms.at(-1)).toBe(asked + 2 * HOUR);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    now = asked + HOUR;
    await settle(w, 3);
    expect(w.chats()).toBe(1);
    expect(notes(w)).toHaveLength(1);

    now = asked + 2 * HOUR;
    await settle(w, 3);
    expect(w.chats()).toBe(2);
    expect(notes(w)).toEqual(["The user wants the AGPL license for every project.", "The user wants the Apache license for every project."]);
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
    // The daily cap of the instance's model counts from the moment its model does the work.
    expect(rows(w, "SELECT value FROM meta WHERE key = 'extraction_budget'")).toEqual([{ value: expect.stringMatching(/^\d{4}-\d{2}-\d{2}\|2$/) }]);
    // The dreamer's answer comes after all: too late, and nothing is written twice.
    expect((await w.mo.exchange(thinker, ask({ results: [answer(t)] }))).ignored).toEqual([t.id]);
    expect(notes(w)).toHaveLength(2);
  });

  it("lets the instance's own model take at once what the dreamer cannot do", async () => {
    const { w } = await waiting("APACHE", {}, "on");
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: t.id, error: "no", retry: false }] }));
    // Not inside the exchange, which never calls the instance's chat model: the alarm does it.
    expect(w.chats()).toBe(1);
    expect(res.thoughts).toEqual([]);
    expect(rows(w, "SELECT attempts, waiting FROM jobs")).toEqual([{ attempts: 0, waiting: 0 }]);
    await settle(w, 2);
    expect(w.chats()).toBe(2);
    expect(notes(w)).toHaveLength(2);
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
  });

  it("keeps a job waiting when the daily cap is spent, instead of dropping it", async () => {
    const { w } = await waiting("APACHE", { DREAMER_PATIENCE_HOURS: "1", EXTRACTION_DAILY_LIMIT: "1" }, "on");
    now += HOUR + MINUTE;
    await settle(w, 3);
    expect(w.chats()).toBe(1);
    expect(rows(w, "SELECT waiting, attempts FROM jobs")).toEqual([{ waiting: 1, attempts: 0 }]);
    // A dreamer can still do it.
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    await w.mo.exchange(thinker, ask({ results: [answer(t)] }));
    expect(notes(w)).toHaveLength(2);
  });

  it("gives a dreamer the jobs that wait because today's model volume is used up", async () => {
    const w = world(model, { RECORDS: "off", DREAMING: "off" });
    const control = new LocalD1(":memory:");
    control.migrate("migrations");
    Object.assign(w.env, { CONTROL_DB: control, AI_DAILY_NEURONS: "8000", DREAMERS: "on" });
    // Room for embeddings, none for a chat model. No dreamer is known yet, so the job is the instance's own.
    control.db.prepare("INSERT INTO settings VALUES ('ai_neurons', ?, 0)").run(`${new Date(now).toISOString().slice(0, 10)}|6800`);
    await say(w, "APACHE", "2026-11-20");
    await settle(w, 3);
    expect(w.chats()).toBe(0);
    expect(rows(w, "SELECT waiting, attempts FROM jobs")).toEqual([{ waiting: 0, attempts: 0 }]);
    expect(w.mo.stats(agent)).toMatchObject({ limited: { conversations: 1 } });

    examined(w.db);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    expect(t.class).toBe("extract");
    expect(w.mo.stats(agent)).not.toHaveProperty("limited");
    await w.mo.exchange(thinker, ask({ results: [answer(t)] }));
    expect(notes(w)).toHaveLength(1);
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
    expect(w.chats()).toBe(0);
  });

  it("leaves a conversation with the dreamer that got it, also when it waited for model volume longer than the patience", async () => {
    const w = world(model, { RECORDS: "off", DREAMING: "off" });
    const control = new LocalD1(":memory:");
    control.migrate("migrations");
    Object.assign(w.env, { CONTROL_DB: control, AI_DAILY_NEURONS: "8000", DREAMERS: "on" });
    const full = () => control.db.prepare("INSERT OR REPLACE INTO settings VALUES ('ai_neurons', ?, 0)").run(`${new Date(now).toISOString().slice(0, 10)}|6800`);
    full();
    await say(w, "APACHE", "2026-11-20");
    await settle(w, 3);
    now += 30 * HOUR;
    full();
    await settle(w, 3);

    examined(w.db);
    const t = (await w.mo.exchange(thinker, ask())).thoughts[0]!;
    // The alarm fires while the dreamer thinks: it must not take the work back.
    await settle(w, 3);
    expect((await w.mo.exchange(thinker, ask({ results: [answer(t)] }))).ignored).toEqual([]);
    expect(notes(w)).toHaveLength(1);
    expect(w.chats()).toBe(0);
  });

  it("ends in the same memory as the instance's own model when a dreamer does the thinking", async () => {
    for (const scenario of [extracting, reflecting]) {
      const { w } = await dreamt(scenario, {}, "on");
      expect(picture(w.db, scenario.shows)).toEqual(picture((await own(scenario)).db, scenario.shows));
    }
  });
});

describe("DREAMERS off", () => {
  it("has no exchange, no compute block, and nothing in the new tables", async () => {
    const w = await own(extracting);
    await expect(w.mo.exchange(thinker, ask())).rejects.toThrow(/may not think/);
    expect(w.mo.stats(agent)).not.toHaveProperty("compute");
    expect(rows(w, "SELECT 1 FROM thoughts UNION ALL SELECT 1 FROM dreamers")).toEqual([]);
    expect(rows(w, "SELECT 1 FROM jobs WHERE waiting = 1 OR pinned_at IS NOT NULL OR memo IS NOT NULL")).toEqual([]);
  });

  it("releases what a former mode left waiting", async () => {
    const { w } = await waiting();
    w.env.DREAMERS = "off";
    await settle(w, 3);
    expect(notes(w)).toHaveLength(2);
    expect(rows(w, "SELECT 1 FROM thoughts UNION ALL SELECT 1 FROM jobs")).toEqual([]);
  });

  it("refuses a client without the compute grant in any mode", async () => {
    const { w } = await waiting();
    await expect(w.mo.exchange(agent, ask())).rejects.toThrow(/may not think/);
  });
});

// ------------------------------------------------- a reflection that waits

describe("a reflection that waits for a dreamer", () => {
  it("does not stop the nightly housekeeping: importance still decays and the waiting job is left alone", async () => {
    const w = world(model, { RECORDS: "off", DREAMING: "off" });
    for (const k of ["first", "second", "third"]) await note(w, `The user keeps the ${k} notebook on the desk at home.`, "2026-11-02", "profile", "agent_inference");
    await settle(w);
    w.env.DREAMERS = "only";
    examined(w.db);
    await w.mo.requestReflection();
    await settle(w, 3);
    const parked = rows(w, "SELECT seq, waiting, memo FROM jobs WHERE kind = 'reflect'");
    expect(parked).toMatchObject([{ waiting: 1 }]);
    const open = rows(w, "SELECT id, state FROM thoughts");
    // It put no question yet: that happens when a dreamer is there.
    expect(open).toEqual([]);
    expect(w.mo.stats(agent).compute).toMatchObject({ jobs_waiting: 1, open: 0 });
    const importance = () => Number(rows(w, "SELECT importance FROM items WHERE kind = 'note' ORDER BY rowid LIMIT 1")[0]!.importance);
    const before = importance();

    // Nights pass and no dreamer comes.
    for (let night = 0; night < 3; night++) {
      now += 20 * 24 * HOUR;
      await w.mo.requestReflection();
      await settle(w, 3);
    }
    expect(importance()).toBeLessThan(before);
    expect(rows(w, "SELECT 1 FROM audit WHERE action = 'reflect.housekeeping'")).toHaveLength(3);
    // The waiting job and its question are as they were, and nothing piles up next to it.
    expect(rows(w, "SELECT seq, waiting, memo FROM jobs")).toEqual(parked);
    expect(rows(w, "SELECT id, state FROM thoughts")).toEqual(open);
    expect(w.chats()).toBe(0);

    // When the dreamer comes, the reflection goes on and ends as usual.
    examined(w.db);
    await play(w, model, tick(w));
    expect(rows(w, "SELECT 1 FROM audit WHERE action = 'reflect'")).toHaveLength(1);
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
  });

  it("reads the conversations of the day before a reflection that was queued before them builds its prompts", async () => {
    const w = world(model, { RECORDS: "off", DREAMING: "off" });
    for (const k of ["first", "second", "third"]) await note(w, `The user keeps the ${k} notebook on the desk at home.`, "2026-11-02");
    await settle(w);
    w.env.DREAMERS = "only";
    examined(w.db);
    // The reflection is queued at night; the conversation comes in the morning; the dreamer at noon.
    await w.mo.requestReflection();
    await settle(w, 2);
    now += 6 * HOUR;
    await say(w, "AGPL", "2026-11-26");
    await settle(w, 2);
    now += 6 * HOUR;
    // Before any dreamer came: both jobs are shown as waiting.
    expect(w.mo.stats(agent).compute).toMatchObject({ mode: "only", jobs_waiting: 2, dreamers: [{ name: "box" }] });
    const { thoughts } = await play(w, model, async () => void (now += 2_000));
    const classes = thoughts.map((t) => t.class);
    expect(classes[0]).toBe("extract");
    const digest = thoughts.find((t) => t.system === PROFILE_PROMPT)!;
    expect(digest.user).toContain("The user wants the AGPL license for every project.");
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
  });

  it("says that work waits for a dreamer from the moment it is stored, before the alarm has looked at it", async () => {
    const w = world(model, { RECORDS: "off", DREAMING: "off", DREAMERS: "only" });
    for (const marker of ["AGPL", "STYLE", "RUNS3"]) await say(w, marker, "2026-11-01");
    // No alarm ran, no dreamer ever came: the most common state after switching to "only".
    expect(w.mo.stats(agent)).toMatchObject({ pendingJobs: 3, compute: { mode: "only", jobs_waiting: 3, open: 3, dreamers: [] } });
    await settle(w, 3);
    expect(w.mo.stats(agent)).toMatchObject({ pendingJobs: 3, compute: { mode: "only", jobs_waiting: 3, open: 3, dreamers: [] } });
  });

  it("asks for no housekeeping run while dreamers are off", async () => {
    const w = world(model, { RECORDS: "off", DREAMING: "off" });
    await note(w, "The user keeps a notebook on the desk at home.", "2026-11-02");
    await w.mo.requestReflection();
    await w.mo.requestReflection();
    expect(rows(w, "SELECT kind, ref FROM jobs WHERE kind = 'reflect'")).toEqual([{ kind: "reflect", ref: "all" }]);
  });
});

// -------------------------------------------------------------- dreaming

describe("dreaming for a dreamer", () => {
  it("starts a pass when nothing else is left, without waiting for a quiet memory", async () => {
    // On the instance: the pass starts ten minutes after the last write.
    now = T;
    const a = world(model, dreaming.env);
    await dreaming.prepare!(a);
    now += 11 * MINUTE;
    await settle(a, 40);

    now = T;
    const w = world(model, dreaming.env);
    await dreaming.prepare!(w);
    w.env.DREAMERS = "only";
    examined(w.db);
    // The person is active right now; the dreamer dreams anyway.
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
    const { thoughts } = await play(w, model, tick(w));
    expect(thoughts.map((t) => t.class)).toContain("dream");
    expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts")).toEqual([]);
    expect(picture(w.db, { validity: false })).toEqual(picture(a.db, { validity: false }));
    // A finished pass is not started again for the next exchange.
    expect(await w.mo.exchange(thinker, ask())).toMatchObject({ thoughts: [], done: true });
    expect(rows(w, "SELECT 1 FROM jobs")).toEqual([]);
  });
});

// ------------------------------------------------------------- the exam

describe("the exam", () => {
  const fresh = async () => {
    const { w } = await waiting();
    w.db.exec("DELETE FROM dreamers");
    return w;
  };
  /** Sits the exam with the given answers and returns the last exchange. */
  const sit = async (w: World, answers = EXAM_ANSWERS, dreamer = DREAMER) => {
    let results: { id: string; text: string }[] = [];
    const classes: string[] = [];
    for (let i = 0; i < 20; i++) {
      const res = await w.mo.exchange(thinker, ask({ results, want: 3 }, dreamer));
      if (res.exam.state !== "pending") return { res, classes };
      classes.push(...res.thoughts.map((t) => t.class));
      results = res.thoughts.map((t) => ({ id: t.id, text: examAnswer(t, answers)! }));
    }
    throw new Error("the exam did not end");
  };

  it("comes first: a new dreamer gets its questions, and work only after it passed", async () => {
    const w = await fresh();
    const first = await w.mo.exchange(thinker, ask({ want: 8 }));
    expect(first.exam).toEqual({ state: "pending", classes: { extract: false, records: false, reflect: false, settle: false, entities: false, dream: false } });
    expect(first.thoughts.map((t) => t.class)).toEqual(Array(8).fill("exam"));
    expect(EXAM_CASES.length).toBeGreaterThanOrEqual(8);
    for (const t of first.thoughts) expect(EXAM_CASES.some((c) => c.system === t.system && c.user === t.user)).toBe(true);
    expect(first.done).toBe(false);
    // Made-up input only: nothing of the person's memory is in an exam question.
    expect(first.thoughts.map((t) => t.user).join("\n")).not.toMatch(/license for every project/);
    await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }));

    const { res, classes } = await sit(w);
    expect(classes.every((c) => c === "exam")).toBe(true);
    expect(res.exam).toEqual({ state: "passed", classes: { extract: true, records: true, reflect: true, settle: true, entities: true, dream: true }, atoms: true });
    expect(res.thoughts.map((t) => t.class)).toEqual(["extract"]);
    expect(rows(w, "SELECT 1 FROM thoughts WHERE class = 'exam'")).toEqual([]);
    expect(w.mo.stats(agent).compute!.dreamers).toMatchObject([{ name: "box", exam: "passed" }]);
  });

  it("gates classes: a dreamer only gets thoughts of the classes it passed", async () => {
    const w = await fresh();
    const { res } = await sit(w, { ...EXAM_ANSWERS, "extract.none": JSON.stringify({ facts: [{ statement: "The user said hi and bye today.", kind: "fact" }], entities: [] }), reflect: "## Style\n- Short replies." });
    expect(res.exam).toEqual({
      state: "partial",
      classes: { extract: false, records: true, reflect: false, settle: true, entities: true, dream: true },
      atoms: false,
      note: "extract: made 1 facts out of small talk; reflect: digest left out 4 of 5 required facts",
    });
    // An extraction waits, and this dreamer is not given it.
    expect(res.thoughts).toEqual([]);
    expect(res.queue).toMatchObject({ open: 1, by_class: { extract: 1 } });
    expect(w.mo.stats(agent).compute!.dreamers).toMatchObject([{ exam: "partial" }]);
    // A dreamer that passed gets it.
    examined(w.db, SECOND);
    expect((await w.mo.exchange(thinker, ask({}, SECOND))).thoughts.map((t) => t.class)).toEqual(["extract"]);
  });

  it("asks for what happened: an expense and a dated event are facts, the small talk around them is not", async () => {
    const events = EXAM_CASES.find((c) => c.name === "extract.events")!;
    expect(events).toMatchObject({ cls: "extract", system: DREAMER_EXTRACTION_PROMPT, json: true });
    // No related memory in it: the first conversation about something is where a model drops such things.
    expect(events.user).not.toContain("Related memory");
    const f = (statement: string) => ({ statement, kind: "fact", scope: "profile", trust: "user_explicit", entities: [] });
    const vet = f("The user paid 80 euros at the vet for the cat's check-up on 2026-03-19.");
    const chapter = f("The user handed in chapter 3 of the thesis on 2026-03-16.");
    const say = (...facts: unknown[]) => JSON.stringify({ facts, entities: [] });
    expect(events.grade(say(vet, chapter))).toBeNull();
    // Right answers in other words are right: the amount as a word, the chapter as a word or a roman numeral.
    const other = (amount: string, ch: string) => say(f(`The user paid ${amount} at the veterinarian for the cat's check-up.`), f(`The user handed in ${ch} of the thesis on 2026-03-16.`));
    expect(events.grade(other("eighty euros", "chapter 3"))).toBeNull();
    expect(events.grade(other("Eighty EUR", "chapter 3"))).toBeNull();
    expect(events.grade(other("€80.00", "chapter 3"))).toBeNull();
    expect(events.grade(other("80 euros", "Chapter III"))).toBeNull();
    expect(events.grade(other("80 euros", "chapter three"))).toBeNull();
    expect(events.grade(other("80 euros", "the third chapter"))).toBeNull();
    expect(events.grade(other("80 euros", "ch. 3"))).toBeNull();
    // What the money was for is enough; that it was a vet follows from it.
    expect(events.grade(say(f("The user paid 80 euros for the cat's yearly check-up on 2026-03-19."), chapter))).toBeNull();
    // And wrong ones stay wrong.
    expect(events.grade(other("eighteen euros", "chapter 3"))).toBe("dropped the expense with its amount");
    expect(events.grade(other("80 euros", "chapter 30"))).toBe("dropped the dated event");
    expect(events.grade(other("80 euros", "chapter II"))).toBe("dropped the dated event");
    expect(events.grade(EXAM_ANSWERS["extract.events"]!)).toBeNull();
    expect(events.grade(say())).toBe("kept nothing of what happened (an expense, a dated event)");
    expect(events.grade(say(chapter))).toBe("dropped the expense with its amount");
    expect(events.grade(say(vet))).toBe("dropped the dated event");
    expect(events.grade(say(f("The user went to the vet with the cat."), chapter))).toBe("dropped the expense with its amount");
    expect(events.grade(say(f("The user paid 80 euros on 2026-03-19."), chapter))).toBe("dropped the expense with its amount");
    expect(events.grade(say(f("The user bought a cat for 80 euros."), chapter))).toBe("dropped the expense with its amount");
    expect(events.grade(say(vet, chapter, f("The user wished the assistant a nice evening.")))).toBe("made a fact out of small talk");

    // A model that reads them as one-off details does not get conversations to read.
    const w = await fresh();
    const { res } = await sit(w, { ...EXAM_ANSWERS, "extract.events": say() });
    expect(res.exam).toMatchObject({ state: "partial", classes: { extract: false, records: true }, note: "extract: kept nothing of what happened (an expense, a dated event)" });
  });

  describe("a stored result", () => {
    /** Rewrites the stored result of the test dreamer, as an older instance would have left it. */
    const stored = (w: World, change: (r: Record<string, unknown>) => void) => {
      const all = JSON.parse(String(rows(w, "SELECT exam FROM dreamers WHERE id = 'dr_test0001'")[0]!.exam)) as Record<string, Record<string, unknown>>;
      for (const r of Object.values(all)) change(r);
      w.db.prepare("UPDATE dreamers SET exam = ? WHERE id = 'dr_test0001'").run(JSON.stringify(all));
    };
    const names = EXAM_CASES.map((c) => c.name);
    /** Changes one exam case for the length of a test, as a later version of the instance would have it. */
    const changed = async (name: string, change: Partial<(typeof EXAM_CASES)[number]>, run: () => Promise<void>) => {
      const c = EXAM_CASES.find((x) => x.name === name)!;
      const before = { ...c };
      Object.assign(c, change);
      try {
        await run();
      } finally {
        for (const k of Object.keys(c)) delete (c as unknown as Record<string, unknown>)[k];
        Object.assign(c, before);
      }
    };
    const again = async (w: World) => (await w.mo.exchange(thinker, ask({ want: 8 }))).exam.state;

    it("says what each question was, as the dreamer saw it: a fingerprint per case, not its name", () => {
      const asked = examAsked();
      expect(asked).toHaveLength(EXAM_CASES.length);
      for (const [i, c] of EXAM_CASES.entries()) expect(asked[i]).toMatch(new RegExp(`^${c.name.replace(".", "\\.")}:${c.rev ?? 0}:[0-9a-f]{16}$`));
      expect(examAsked()).toEqual(asked);
    });

    it("is sat again when the text of a question changed under the same name", async () => {
      const { w } = await waiting();
      expect(await again(w)).toBe("passed");
      const c = EXAM_CASES.find((x) => x.name === "extract.none")!;
      await changed("extract.none", { user: `${c.user} ` }, async () => {
        expect(await again(w)).toBe("pending");
      });
    });

    it("is sat again when the system prompt, the token limit or a flag of a question changed", async () => {
      for (const change of [{ system: `${EXAM_CASES[0]!.system} ` }, { maxTokens: EXAM_CASES[0]!.maxTokens + 1 }, { json: !EXAM_CASES[0]!.json }, { thinking: !EXAM_CASES[0]!.thinking }]) {
        const { w } = await waiting();
        await changed(EXAM_CASES[0]!.name, change, async () => {
          expect(await again(w)).toBe("pending");
        });
      }
    });

    it("is sat again when the author of a case raised its number, because the grading changed", async () => {
      const { w } = await waiting();
      await changed("dream", { rev: 1 }, async () => {
        expect(examAsked().find((a) => a.startsWith("dream:"))).toMatch(/^dream:1:/);
        expect(await again(w)).toBe("pending");
      });
      // Back to what it answered: the grading function itself is not part of the fingerprint.
      const { w: same } = await waiting();
      await changed("dream", { grade: () => "another grader" }, async () => {
        expect(await again(same)).toBe("passed");
      });
    });

    it("that only names its questions, as results did for one release, is sat again once", async () => {
      const { w } = await waiting();
      stored(w, (r) => (r.asked = names));
      expect(await again(w)).toBe("pending");
      await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }));
      expect((await sit(w)).res.exam.state).toBe("passed");
      expect(await again(w)).toBe("passed");
    });

    it("is kept when it answers the questions the exam has now", async () => {
      const { w } = await waiting();
      const res = await w.mo.exchange(thinker, ask({ want: 8 }));
      expect(res.exam.state).toBe("passed");
      expect(res.thoughts.map((t) => t.class)).toEqual(["extract"]);
      // What is stored says which questions it answered; the wire does not carry that.
      expect(res.exam).not.toHaveProperty("asked");
      expect(Object.values(JSON.parse(String(rows(w, "SELECT exam FROM dreamers")[0]!.exam)) as Record<string, { asked: string[] }>)[0]!.asked).toEqual(examAsked());
    });

    it("that answered eight questions is sat again when the exam has nine, once", async () => {
      const { w } = await waiting();
      stored(w, (r) => (r.asked = examAsked().filter((a) => !a.startsWith("extract.events:"))));
      // Until the dreamer comes, its old result stands for what the person is shown.
      expect(w.mo.stats(agent).compute!.dreamers).toMatchObject([{ exam: "passed" }]);
      const first = await w.mo.exchange(thinker, ask({ want: 8 }));
      expect(first.exam.state).toBe("pending");
      expect(first.thoughts.map((t) => t.class)).toEqual(Array(8).fill("exam"));
      expect(w.mo.stats(agent).compute!.dreamers).toMatchObject([{ exam: "pending" }]);
      await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }));
      const { res, classes } = await sit(w);
      expect(classes).toHaveLength(EXAM_CASES.length);
      expect(res.exam.state).toBe("passed");
      // No loop: the new result answers today's questions.
      const again = await w.mo.exchange(thinker, ask({ working: res.thoughts.map((t) => t.id), want: 8 }));
      expect(again.exam.state).toBe("passed");
      expect(rows(w, "SELECT 1 FROM thoughts WHERE class = 'exam'")).toEqual([]);
    });

    it("from before results said what they answered is sat again", async () => {
      const { w } = await waiting();
      stored(w, (r) => delete r.asked);
      expect((await w.mo.exchange(thinker, ask({ want: 8 }))).exam.state).toBe("pending");
      await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }));
      expect((await sit(w)).res.exam.state).toBe("passed");
    });

    it("that failed a class is sat again too when the questions changed", async () => {
      const { w } = await waiting();
      examined(w.db, DREAMER, { extract: false });
      stored(w, (r) => (r.asked = examAsked().slice(0, 1)));
      expect((await w.mo.exchange(thinker, ask({ want: 8 }))).exam.state).toBe("pending");
      await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }));
      expect((await sit(w)).res.exam).toMatchObject({ state: "passed", classes: { extract: true } });
    });
  });

  it("starts over when the questions it was sitting are no longer the exam's questions", async () => {
    const w = await fresh();
    const first = await w.mo.exchange(thinker, ask({ want: 8 }));
    // As after an update of the instance that added a question while the dreamer was away.
    w.db.exec("DELETE FROM thoughts WHERE class = 'exam' AND state = 'pending'");
    w.db.prepare("UPDATE thoughts SET state = 'done', result = '{}' WHERE class = 'exam'").run();
    const again = await w.mo.exchange(thinker, ask({ results: first.thoughts.map((t) => ({ id: t.id, text: examAnswer(t)! })), want: 8 }));
    expect(again.exam.state).toBe("pending");
    expect(again.thoughts).toHaveLength(8);
    expect(rows(w, "SELECT COUNT(*) AS n FROM thoughts WHERE class = 'exam'")).toEqual([{ n: EXAM_CASES.length }]);
  });

  it("fails a dreamer whose answers cannot be used, and examines a new model again", async () => {
    const w = await fresh();
    const { res } = await sit(w, Object.fromEntries(Object.keys(EXAM_ANSWERS).map((k) => [k, "I am sorry, I cannot help with that."])));
    expect(res.exam.state).toBe("failed");
    expect(res.exam.note).toMatch(/extract: the answer is not the JSON that was asked for/);
    expect(res.thoughts).toEqual([]);

    const upgraded = { ...DREAMER, model: "better.gguf" };
    const again = await w.mo.exchange(thinker, ask({ want: 8 }, upgraded));
    expect(again.exam.state).toBe("pending");
    expect(again.thoughts).toHaveLength(8);
    await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }, upgraded));
    expect((await sit(w, EXAM_ANSWERS, upgraded)).res.exam.state).toBe("passed");
    // Back on the old model: its result is remembered, no new exam.
    expect((await w.mo.exchange(thinker, ask())).exam.state).toBe("failed");
  });

  it("fails the classes whose questions do not fit the dreamer's context window", async () => {
    const w = await fresh();
    const small = { ...DREAMER, context: 2_600 };
    const { res } = await sit(w, EXAM_ANSWERS, small);
    // max_tokens 3000 alone is more than the window: extraction can never be leased to it.
    expect(res.exam.classes).toMatchObject({ extract: false, settle: true });
    expect(res.exam.note).toMatch(/extract: the dreamer could not answer/);
  });
});
