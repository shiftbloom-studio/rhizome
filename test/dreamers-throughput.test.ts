// SPDX-License-Identifier: LicenseRef-Proprietary
// Dreamers at size: what a dreamer is asked without thinking, a dream pass that uses the
// slots a dreamer has, and a dreamer whose process was stopped hard and started again.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DREAM_PROMPT } from "../src/dreaming";
import { RESOLVER_PROMPT } from "../src/intel";
import { RECORDS_PROMPT } from "../src/records";
import { EXAM_CASES, examAsked, type WireThought } from "../src/thoughts";
import { agent, ask, byText, DREAMER, examined, isExtraction, thinker, world, type Script, type World } from "./support/dreamers";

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
const rows = (w: World, q: string) => w.db.prepare(q).all() as Record<string, unknown>[];
const settle = async (w: World, rounds = 10) => {
  for (let i = 0; i < rounds; i++) {
    now += 5_000;
    await w.mo.alarm();
  }
};
const said = (w: World, content: string, t: string) => w.mo.addNote(agent, { scope: "profile", content, kind: "fact", trust: "user_explicit", tEvent: day(t) });
const talk = (w: World, text: string, t: string) =>
  w.mo.addEpisode(agent, { scope: "profile", tEvent: day(t), messages: [{ role: "user", content: text }, { role: "assistant", content: "Noted, I will keep that in mind." }] });
const fact = (statement: string) => ({ statement, kind: "fact", scope: "profile", trust: "user_explicit", entities: [] });

// ------------------------------------------- records and the resolver

/** The exam's records question as it was before this branch (name, revision, fingerprint). */
const RECORDS_ASKED = "records:0:f9c927a60195a9cf";

/** Reads one conversation about a bike that is close to a stored note, and files records. */
const BIKES: Script = (system, user) => {
  if (isExtraction(system)) return JSON.stringify({ facts: [fact("The user rides the blue gravel bike to work every morning.")], entities: [] });
  if (system === RESOLVER_PROMPT) return JSON.stringify({ results: user.split("\n\n").map((_, pair) => ({ pair, relation: "update" })) });
  if (system === RECORDS_PROMPT) return JSON.stringify({ r: user.split("Notes:\n")[1]!.split("\n").map((_, i) => [i, "state", "bike", [], null, null, null]) });
  return "{}";
};

/** A memory with one note, then a conversation that changes it. `mode` is DREAMERS, or null for unset. */
async function bikes(mode: string | null) {
  const w = world(BIKES, { RECORDS: "on", DREAMING: "off" });
  await said(w, "The user rides the red gravel bike to work every morning.", "2026-11-01");
  await settle(w);
  const inputs: { system: string; max_tokens?: number; reasoning_effort?: string }[] = [];
  const ai = w.env.AI as { run: (model: string, input: Record<string, unknown>) => Promise<unknown> };
  const run = ai.run;
  ai.run = async (model, input) => {
    const messages = input.messages as { content: string }[] | undefined;
    if (messages) inputs.push({ ...(input as { max_tokens?: number; reasoning_effort?: string }), system: messages[0]!.content });
    return run(model, input);
  };
  if (mode) {
    w.env.DREAMERS = mode;
    examined(w.db);
  }
  await talk(w, "I ride the blue gravel bike to work now, every morning.", "2026-11-20");
  return { w, inputs };
}

/** Plays a dreamer with one slot until nothing comes any more. */
async function drain(w: World, script: Script, want = 1): Promise<WireThought[]> {
  const out: WireThought[] = [];
  let held: WireThought[] = [];
  for (let i = 0, quiet = 0; i < 80 && quiet < 3; i++) {
    now += 2_000;
    await w.mo.alarm();
    const res = await w.mo.exchange(thinker, ask({ results: held.map((t) => ({ id: t.id, text: script(t.system, t.user) })), want }));
    quiet = res.thoughts.length || held.length ? 0 : quiet + 1;
    held = res.thoughts;
    out.push(...held);
  }
  return out;
}

describe("records and the resolver, asked of a dreamer", () => {
  it("the resolver goes out without thinking and with the room its answer needs; records go out as they always did", async () => {
    const { w, inputs } = await bikes("only");
    const thoughts = await drain(w, BIKES);
    const resolver = thoughts.filter((t) => t.system === RESOLVER_PROMPT);
    const records = thoughts.filter((t) => t.system === RECORDS_PROMPT);
    expect(resolver.length).toBeGreaterThan(0);
    expect(records.length).toBeGreaterThan(0);
    for (const t of resolver) expect(t).toMatchObject({ class: "extract", thinking: false, json: true, max_tokens: 400 });
    // Measured without thinking, one records thought in 18 was cut off and the filing got coarser.
    for (const t of records) expect(t).toMatchObject({ class: "records", thinking: true, json: true, max_tokens: 2000 });
    // The answers were used: the red bike is replaced, and the notes are filed.
    expect(rows(w, "SELECT status FROM items WHERE content LIKE '%red gravel%'")).toEqual([{ status: "superseded" }]);
    expect(rows(w, "SELECT 1 FROM records").length).toBeGreaterThan(0);
    expect(inputs).toEqual([]);
  });

  const OWN = [
    { system: RESOLVER_PROMPT, max_tokens: 1500, temperature: 0 },
    { system: RECORDS_PROMPT, max_tokens: 2000, temperature: 0 },
  ];
  const own = (inputs: { system: string }[]) => inputs.filter((i) => i.system === RESOLVER_PROMPT || i.system === RECORDS_PROMPT).map(({ ...i }) => {
    delete (i as { messages?: unknown }).messages;
    return i;
  });

  it("the instance's own model keeps its calls as they are with DREAMERS unset", async () => {
    const { w, inputs } = await bikes(null);
    await settle(w, 20);
    const calls = own(inputs);
    expect(calls.filter((c) => c.system === RESOLVER_PROMPT)).toEqual([OWN[0]]);
    expect(calls.filter((c) => c.system === RECORDS_PROMPT).length).toBeGreaterThan(0);
    for (const c of calls.filter((x) => x.system === RECORDS_PROMPT)) expect(c).toEqual(OWN[1]);
  });

  it("and with DREAMERS=on when the patience is over and it does the work itself", async () => {
    const { w, inputs } = await bikes("on");
    await settle(w, 3);
    expect(inputs).toEqual([]);
    now += 25 * 60 * MINUTE;
    await settle(w, 30);
    now += 25 * 60 * MINUTE;
    await settle(w, 30);
    const calls = own(inputs);
    expect(calls.filter((c) => c.system === RESOLVER_PROMPT)).toEqual([OWN[0]]);
    expect(calls.filter((c) => c.system === RECORDS_PROMPT).length).toBeGreaterThan(0);
    for (const c of calls.filter((x) => x.system === RECORDS_PROMPT)) expect(c).toEqual(OWN[1]);
  });

  it("the exam asks them the way the work does", () => {
    const of = (name: string) => EXAM_CASES.find((c) => c.name === name)!;
    expect(of("extract.resolve")).toMatchObject({ thinking: false, maxTokens: 400 });
    expect(of("records")).toMatchObject({ thinking: true, maxTokens: 2000 });
    expect(of("reflect").thinking).toBe(true);
    // The records question is the one dreamers answered before records were tried without thinking.
    expect(examAsked().find((a) => a.startsWith("records:"))).toBe(RECORDS_ASKED);
  });
});

// ------------------------------------------------------- a hard stop

describe("a dreamer whose process was stopped hard and started again", () => {
  const SECOND = { ...DREAMER, id: "dr_test0002", name: "attic" };
  /** Notes that have a record, by a word of their text. */
  const filed = (w: World) => rows(w, "SELECT i.content FROM records r JOIN items i ON i.id = r.item_id ORDER BY i.rowid").map((r) => String(r.content).split(" ")[3]);
  const leased = (w: World) => rows(w, "SELECT id, class, dreamer FROM thoughts WHERE state = 'leased' ORDER BY class, id");
  /** A memory where a records thought and a conversation are out with the dreamer. */
  async function held() {
    const { w } = await bikes("only");
    await said(w, "The user waters the plants on the balcony every Sunday.", "2026-11-21");
    await settle(w, 3);
    const first = (await w.mo.exchange(thinker, ask({ want: 2 }))).thoughts;
    expect(first.map((t) => t.class).sort(byText)).toEqual(["extract", "records"]);
    return { w, extract: first.find((t) => t.class === "extract")!, records: first.find((t) => t.class === "records")! };
  }

  it("goes on with its next exchange: what it held and does not name comes back to it at once", async () => {
    const { w, extract, records } = await held();
    // The process ended without a goodbye. Three seconds later a new one of the same sign-in asks.
    now += 3_000;
    const res = await w.mo.exchange(thinker, ask({ working: [], want: 2 }));
    expect(res.thoughts.map((t) => t.class).sort(byText)).toEqual(["extract", "records"]);
    // The records thought is the same one. The conversation's prompt is built again, as after any hand-out that came back.
    expect(res.thoughts.find((t) => t.class === "records")!.id).toBe(records.id);
    const again = res.thoughts.find((t) => t.class === "extract")!;
    expect(again.id).not.toBe(extract.id);
    expect(again.user).toBe(extract.user);
    expect(leased(w)).toHaveLength(2);
    // It is no time-out, and no try of a job.
    expect(w.mo.stats(agent).compute!.dreamers).toMatchObject([{ holding: 2, timed_out: 0 }]);
    expect(rows(w, "SELECT attempts FROM jobs")).toEqual([{ attempts: 0 }, { attempts: 0 }]);

    // Nothing is read or written twice: the work ends as if nothing had happened.
    await w.mo.exchange(thinker, ask({ results: res.thoughts.map((t) => ({ id: t.id, text: BIKES(t.system, t.user) })), want: 0 }));
    await drain(w, BIKES);
    expect(rows(w, "SELECT content, status FROM items WHERE kind = 'note' ORDER BY rowid")).toEqual([
      { content: "The user rides the red gravel bike to work every morning.", status: "superseded" },
      { content: "The user waters the plants on the balcony every Sunday.", status: "active" },
      { content: "The user rides the blue gravel bike to work every morning.", status: "active" },
    ]);
    expect(filed(w)).toEqual(["the", "the", "the"]);
    expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts")).toEqual([]);
  });

  it("keeps what it names under working, and what it answers", async () => {
    const { w, extract, records } = await held();
    now += 3_000;
    const res = await w.mo.exchange(thinker, ask({ working: [extract.id], results: [{ id: records.id, text: BIKES(records.system, records.user) }], want: 0 }));
    expect(res.ignored).toEqual([]);
    expect(leased(w)).toEqual([{ id: extract.id, class: "extract", dreamer: DREAMER.id }]);
    expect(filed(w)).toEqual(["the", "the"]);
  });

  it("a late answer of the old process is taken while nobody was handed the work", async () => {
    const { w, records } = await held();
    now += 3_000;
    // The new process asks for nothing yet (its model is still loading).
    await w.mo.exchange(thinker, ask({ working: [], want: 0 }));
    expect(leased(w)).toEqual([]);
    const res = await w.mo.exchange(thinker, ask({ results: [{ id: records.id, text: BIKES(records.system, records.user) }], want: 0 }));
    expect(res.ignored).toEqual([]);
    expect(filed(w)).toEqual(["the", "the"]);
  });

  it("leaves the thoughts of another dreamer alone", async () => {
    const { w, extract, records } = await held();
    examined(w.db, SECOND);
    now += 3_000;
    const res = await w.mo.exchange(thinker, ask({ working: [], want: 2 }, SECOND));
    expect(res.thoughts).toEqual([]);
    expect(leased(w).map((t) => t.id).sort(byText)).toEqual([extract.id, records.id].sort(byText));
  });

  it("two processes on one sign-in take each other's work: the one that asks last holds it, and the first answer counts", async () => {
    const { w, records } = await held();
    // A second process with the same dreamer id asks, naming nothing: it is handed what the first one holds.
    const other = (await w.mo.exchange(thinker, ask({ working: [], want: 2 }))).thoughts;
    expect(other.find((t) => t.class === "records")!.id).toBe(records.id);
    // Both answer the records thought. The first answer is taken, the second is in `ignored`.
    const text = BIKES(records.system, records.user);
    expect((await w.mo.exchange(thinker, ask({ working: other.map((t) => t.id), results: [{ id: records.id, text }], want: 0 }))).ignored).toEqual([]);
    expect((await w.mo.exchange(thinker, ask({ working: other.map((t) => t.id), results: [{ id: records.id, text }], want: 0 }))).ignored).toEqual([records.id]);
    expect(filed(w)).toEqual(["the", "the"]);
  });
});

// ---------------------------------------------------- the dream pass

/** Ten kinds of things the person did, three of each: ten neighbourhoods that share no note. */
const KINDS: [string, (x: string) => string, string[]][] = [
  ["wedding", (x) => `Attended wedding ceremony garden marquee quartet ${x}.`, ["Rachel", "Emily", "Jenna"]],
  ["museum", (x) => `Visited science museum exhibition rainy Sunday ${x}.`, ["Lisbon", "Porto", "Madrid"]],
  ["paperback", (x) => `Bought paperback novel station kiosk author ${x}.`, ["Atwood", "Borges", "Calvino"]],
  ["trail", (x) => `Hiked mountain trail summit ridge friends ${x}.`, ["Sintra", "Braga", "Evora"]],
  ["curry", (x) => `Cooked vegetable curry dinner weekend guest ${x}.`, ["Anna", "Bert", "Cleo"]],
  ["chain", (x) => `Repaired bicycle chain workshop downstairs owner ${x}.`, ["Dora", "Emil", "Finn"]],
  ["marathon", (x) => `Finished city marathon race under four hours ${x}.`, ["Berlin", "Vienna", "Zurich"]],
  ["lecture", (x) => `Gave guest lecture university students topic ${x}.`, ["compilers", "databases", "networks"]],
  ["ferry", (x) => `Took night ferry camper van island crossing ${x}.`, ["Corsica", "Sardinia", "Sicily"]],
  ["orchard", (x) => `Planted apple tree orchard spring sapling ${x}.`, ["Gus", "Hana", "Ivo"]],
];
const kindOf = (text: string) => KINDS.find(([word]) => text.includes(word))?.[0] ?? "?";
/** The numbered notes of a dream prompt, without the rollups among them. */
const lines = (user: string) => user.split("\n").filter((l) => /^\d+\. /.test(l));
const plain = (user: string) => lines(user).filter((l) => !/ROLLUP/.test(l));
const shown = (user: string) => plain(user).map((l) => l.replace(/^\d+\. \([^)]*\) /, ""));

/** Rolls up every neighbourhood of two or more notes; BROKEN in a note makes its answer unusable. */
const ROLLS: Script = (system, user) => {
  if (system !== DREAM_PROMPT) return "{}";
  if (user.includes("BROKEN")) return "this is not JSON";
  const all = lines(user);
  const members = all.filter((l) => !/ROLLUP/.test(l)).map((l) => Number(l.split(".")[0]));
  const old = all.filter((l) => /ROLLUP/.test(l)).map((l) => Number(l.split(".")[0]));
  const dates = [...new Set(all.flatMap((l) => [...l.matchAll(/\d{4}-\d{2}-\d{2}/g)].map((m) => m[0])))].sort(byText);
  return JSON.stringify({ merge: [], supersede: [], rewrite: [], kind: [], rollups: members.length + old.length >= 2 && members.length ? [{ members: [...members, ...old], text: `${kindOf(user)}:\n` + dates.map((d) => `- ${d}`).join("\n") }] : [] });
};

/** A memory with the notes above and a dreamer that passed its exam. Nothing has dreamt yet. */
async function orchard(kinds = KINDS.length, extra: [string, string][] = []) {
  const w = world(ROLLS, { RECORDS: "off", DREAMING: "on" });
  let n = 0;
  for (let i = 0; i < 3; i++) for (const [, text, who] of KINDS.slice(0, kinds)) await said(w, text(who[i]!), `2024-0${1 + i}-${10 + (n++ % 18)}`);
  for (const [text, t] of extra) await said(w, text, t);
  await settle(w, 4);
  w.env.DREAMERS = "only";
  examined(w.db);
  return w;
}
const rollups = (w: World) => rows(w, "SELECT content FROM items WHERE kind = 'note' AND status = 'active' AND id IN (SELECT src FROM links WHERE kind = 'rolls_up') ORDER BY content").map((r) => String(r.content).split(":")[0]);
const walk = (w: World) => JSON.parse(String(rows(w, "SELECT value FROM meta WHERE key = 'dream_state'")[0]?.value ?? "{}")) as { flying?: unknown[]; doneAt?: number; visited: string[]; retry?: { id: string; n: number } };
const answerOf = (t: WireThought) => ({ id: t.id, text: ROLLS(t.system, t.user) });

/**
 * A dreamer with `slots` slots, as the real one runs: it hands in one answer per exchange, names
 * everything else it holds under `working` and asks for as many thoughts as it has free slots.
 */
async function dreamer(w: World, slots: number, held: WireThought[] = [], script: Script = ROLLS) {
  const log: { want: number; got: number; open: number; handedIn: boolean }[] = [];
  const seen: WireThought[] = [...held];
  for (let i = 0, quiet = 0; i < 200 && quiet < 3; i++) {
    now += 2_000;
    await w.mo.alarm();
    const done = held.shift();
    const want = slots - held.length;
    const res = await w.mo.exchange(thinker, ask({ results: done ? [{ id: done.id, text: script(done.system, done.user) }] : [], working: held.map((t) => t.id), want }));
    expect(res.ignored).toEqual([]);
    log.push({ want, got: res.thoughts.length, open: res.queue.open, handedIn: !!done });
    held.push(...res.thoughts);
    seen.push(...res.thoughts);
    quiet = res.thoughts.length || done ? 0 : quiet + 1;
  }
  return { log, seen };
}

describe("a dream pass with a dreamer that has several slots", () => {
  it("has as many neighbourhoods out as the dreamer asks for, and no note is in two of them", async () => {
    const w = await orchard();
    const first = (await w.mo.exchange(thinker, ask({ want: 4 }))).thoughts;
    expect(first.map((t) => t.class)).toEqual(["dream", "dream", "dream", "dream"]);
    const notes = first.flatMap((t) => shown(t.user));
    expect(notes).toHaveLength(12);
    expect(new Set(notes).size).toBe(12);
    expect(new Set(first.map((t) => kindOf(t.user))).size).toBe(4);
    expect(walk(w).flying).toHaveLength(4);
    expect(rows(w, "SELECT attempts, waiting FROM jobs WHERE kind = 'dream'")).toEqual([{ attempts: 0, waiting: 1 }]);
  });

  it("hands the next thought out in the exchange that brought an answer, also after a rollup was written", async () => {
    const w = await orchard();
    const first = (await w.mo.exchange(thinker, ask({ want: 4 }))).thoughts;
    const res = await w.mo.exchange(thinker, ask({ results: [answerOf(first[0]!)], working: first.slice(1).map((t) => t.id), want: 1 }));
    expect(res.effects).toEqual([{ class: "dream", merged: 0, superseded: 0, rewritten: 0, rollups: 1, notes: 0, records: 0 }]);
    expect(res.thoughts.map((t) => t.class)).toEqual(["dream"]);
    // A fifth kind of thing: not one of the three that are still out, nor the one just answered.
    expect(first.map((t) => kindOf(t.user))).not.toContain(kindOf(res.thoughts[0]!.user));
    expect(walk(w).flying).toHaveLength(4);
    // The rollup it wrote is embedded already, so a later neighbourhood can show it.
    expect(rows(w, "SELECT 1 FROM outbox")).toEqual([]);
  });

  it("reads the whole pass with every slot in use, and ends in the same memory as one slot does", async () => {
    const one = await orchard();
    const single = await dreamer(one, 1);
    const w = await orchard();
    const { log, seen } = await dreamer(w, 4);
    expect(seen.map((t) => t.class)).toEqual(Array(10).fill("dream"));
    // Every note was read once.
    const notes = seen.flatMap((t) => shown(t.user));
    expect(notes).toHaveLength(30);
    expect(new Set(notes).size).toBe(30);
    expect(rollups(w)).toEqual(KINDS.map(([word]) => word).sort(byText));
    const memory = (x: World) => rows(x, "SELECT content, status, note_kind FROM items WHERE kind = 'note' ORDER BY content, status");
    expect(memory(w)).toEqual(memory(one));
    expect(single.seen).toHaveLength(10);
    // While neighbourhoods were left to read, every exchange got what it asked for.
    const busy = log.slice(0, log.findIndex((l) => l.got < l.want));
    expect(busy.reduce((n, l) => n + l.got, 0)).toBe(10);
    // The pass is over: nothing is out, the walk is done, and the job is gone.
    expect(walk(w)).toMatchObject({ visited: [] });
    expect(walk(w).doneAt).toBeDefined();
    expect(walk(w).flying).toBeUndefined();
    expect(rows(w, "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM thoughts")).toEqual([]);
    const reports = rows(w, "SELECT detail FROM audit WHERE action = 'dream'").map((r) => JSON.parse(String(r.detail)) as { groups: number; rollups: number; failed: number });
    expect(reports.reduce((n, r) => n + r.groups, 0)).toBe(10);
    expect(reports.reduce((n, r) => n + r.rollups, 0)).toBe(10);
  });

  it("leaves a note that is close to two neighbourhoods to the one that is out first", async () => {
    // One note about a wedding and a museum is near both kinds of notes.
    const w = await orchard(2, [["Attended wedding ceremony garden marquee quartet, visited science museum exhibition rainy Sunday.", "2024-05-05"]]);
    const first = (await w.mo.exchange(thinker, ask({ want: 2 }))).thoughts;
    expect(first.map((t) => kindOf(t.user)).sort(byText)).toEqual(["museum", "wedding"]);
    const bridge = first.filter((t) => t.user.includes("quartet, visited"));
    expect(bridge).toHaveLength(1);
    const notes = first.flatMap((t) => shown(t.user));
    expect(new Set(notes).size).toBe(notes.length);
  });

  it("a pass that is stopped in the middle goes on where it stopped", async () => {
    const w = await orchard();
    const first = (await w.mo.exchange(thinker, ask({ want: 4 }))).thoughts;
    await w.mo.exchange(thinker, ask({ results: [answerOf(first[0]!)], leaving: true, want: 0 }));
    expect(rows(w, "SELECT state FROM thoughts WHERE state != 'done'")).toEqual([{ state: "pending" }, { state: "pending" }, { state: "pending" }]);
    now += 3 * 60 * MINUTE;
    await settle(w, 3);
    // It comes back: the three neighbourhoods it left are the first it gets, as they were asked.
    const back = (await w.mo.exchange(thinker, ask({ want: 4 }))).thoughts;
    expect(back.slice(0, 3).map((t) => t.id).sort(byText)).toEqual(first.slice(1).map((t) => t.id).sort(byText));
    const { seen } = await dreamer(w, 4, back);
    const notes = [first[0]!, ...seen].flatMap((t) => shown(t.user));
    expect(notes).toHaveLength(30);
    expect(new Set(notes).size).toBe(30);
    expect(rollups(w)).toHaveLength(10);
  });

  it("asks one neighbourhood again when a note of it changed, and applies the answers of the others", async () => {
    const w = await orchard();
    const first = (await w.mo.exchange(thinker, ask({ want: 4 }))).thoughts;
    const stale = first[1]!;
    const row = rows(w, "SELECT id, content FROM items WHERE kind = 'note'").find((r) => stale.user.includes(String(r.content)))!;
    w.db.prepare("UPDATE items SET content = ? WHERE id = ?").run(`${row.content} It rained.`, String(row.id));
    const res = await w.mo.exchange(thinker, ask({ results: first.map(answerOf), want: 4 }));
    expect(res.ignored).toEqual([]);
    expect(rollups(w)).toHaveLength(3);
    expect(rollups(w)).not.toContain(kindOf(stale.user));
    // Its neighbourhood is out again with the note as it is now, next to three new ones.
    const again = res.thoughts.filter((t) => kindOf(t.user) === kindOf(stale.user));
    expect(again).toHaveLength(1);
    expect(again[0]!.id).not.toBe(stale.id);
    expect(again[0]!.user).toContain("It rained.");
    expect(res.thoughts).toHaveLength(4);
    const { seen } = await dreamer(w, 4, res.thoughts);
    expect(rollups(w)).toHaveLength(10);
    expect([...first, ...seen]).toHaveLength(11);
  });

  it("forget takes back every neighbourhood that is out, and the pass reads them again", async () => {
    const w = await orchard();
    const first = (await w.mo.exchange(thinker, ask({ want: 4 }))).thoughts;
    const gone = rows(w, "SELECT id, content FROM items WHERE kind = 'note'").find((r) => first[0]!.user.includes(String(r.content)))!;
    expect((await w.mo.forget(agent, String(gone.id))).deleted).toBe(1);
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
    const res = await w.mo.exchange(thinker, ask({ results: first.map(answerOf), want: 4 }));
    expect(res.ignored.sort(byText)).toEqual(first.map((t) => t.id).sort(byText));
    expect(rollups(w)).toEqual([]);
    expect(res.thoughts).toHaveLength(4);
    expect(res.thoughts.map((t) => t.user).join("\n")).not.toContain(String(gone.content));
    const { seen } = await dreamer(w, 4, res.thoughts);
    const notes = seen.flatMap((t) => shown(t.user));
    expect(notes).toHaveLength(29);
    expect(new Set(notes).size).toBe(29);
    expect(rollups(w)).toHaveLength(10);
  });

  it("an answer that cannot be used is asked again after one and five minutes, then given up, while the others go on", async () => {
    const w = await orchard(4, [["Mended BROKEN porcelain teapot handle glue Gus.", "2024-04-01"], ["Mended BROKEN porcelain teapot handle glue Hana.", "2024-04-02"]]);
    const failed = () => rows(w, "SELECT detail FROM audit WHERE action = 'dream'").reduce((n, r) => n + Number((JSON.parse(String(r.detail)) as { failed: number }).failed), 0);
    /** Hands everything in, twice (the second time for the "answer again" of the broken one), and says what is out then. */
    const round = async (held: WireThought[]) => {
      let res = await w.mo.exchange(thinker, ask({ results: held.map(answerOf), want: 8 }));
      const broken = res.thoughts.filter((t) => t.user.includes("BROKEN"));
      expect(broken.length).toBeLessThanOrEqual(1);
      if (broken.length) res = await w.mo.exchange(thinker, ask({ results: res.thoughts.map(answerOf), want: 8 }));
      return res.thoughts;
    };
    const first = (await w.mo.exchange(thinker, ask({ want: 8 }))).thoughts;
    expect(first).toHaveLength(5);
    // The four good neighbourhoods are applied; the broken one failed once and waits a minute.
    expect(await round(first)).toEqual([]);
    expect(rollups(w)).toHaveLength(4);
    expect(walk(w).retry).toMatchObject({ n: 1 });
    now += 30_000;
    await w.mo.alarm();
    expect((await w.mo.exchange(thinker, ask({ want: 8 }))).thoughts).toEqual([]);
    now += 31_000;
    await w.mo.alarm();
    const second = (await w.mo.exchange(thinker, ask({ want: 8 }))).thoughts;
    expect(second.map((t) => t.user.includes("BROKEN"))).toEqual([true]);
    expect(await round(second)).toEqual([]);
    expect(walk(w).retry).toMatchObject({ n: 2 });
    now += 4 * MINUTE;
    await w.mo.alarm();
    expect((await w.mo.exchange(thinker, ask({ want: 8 }))).thoughts).toEqual([]);
    now += MINUTE + 1_000;
    await w.mo.alarm();
    const third = (await w.mo.exchange(thinker, ask({ want: 8 }))).thoughts;
    expect(third.map((t) => t.user.includes("BROKEN"))).toEqual([true]);
    expect(await round(third)).toEqual([]);
    // Given up for this pass, as on the instance's own model.
    expect(rows(w, "SELECT detail FROM audit WHERE action = 'dream.skipped'").map((r) => (JSON.parse(String(r.detail)) as { tries: number }).tries)).toEqual([3]);
    expect(walk(w).retry).toBeUndefined();
    expect(walk(w).doneAt).toBeDefined();
    expect(failed()).toBe(3);
    expect(rows(w, "SELECT attempts FROM jobs WHERE kind = 'dream'").every((j) => j.attempts === 0)).toBe(true);
  });

  it("a dream job that is lost for good takes its thoughts with it: answers to them are ignored, and the pass is read by a new job", async () => {
    const w = await orchard();
    const first = (await w.mo.exchange(thinker, ask({ want: 4 }))).thoughts;
    w.db.prepare("UPDATE jobs SET attempts = 16 WHERE kind = 'dream'").run();
    const res = await w.mo.exchange(thinker, ask({ results: first.map(answerOf), want: 4 }));
    expect(res.ignored.sort(byText)).toEqual(first.map((t) => t.id).sort(byText));
    expect(rollups(w)).toEqual([]);
    expect(rows(w, "SELECT 1 FROM thoughts WHERE job_seq IN (SELECT seq FROM jobs WHERE attempts >= 16)")).toEqual([]);
    // A new job reads the pass from where the walk stood, the four neighbourhoods first.
    expect(res.thoughts).toHaveLength(4);
    for (const t of res.thoughts) expect(first.map((f) => f.id)).not.toContain(t.id);
    const { seen } = await dreamer(w, 4, res.thoughts);
    const notes = seen.flatMap((t) => shown(t.user));
    expect(notes).toHaveLength(30);
    expect(new Set(notes).size).toBe(30);
    expect(rollups(w)).toHaveLength(10);
    expect(rows(w, "SELECT 1 FROM thoughts")).toEqual([]);
  });

  it("a thought of a job at the limit is not handed out, also before it is tidied away", async () => {
    const w = await orchard();
    const first = (await w.mo.exchange(thinker, ask({ want: 2 }))).thoughts;
    await w.mo.exchange(thinker, ask({ leaving: true, want: 0 }));
    w.db.prepare("UPDATE jobs SET attempts = 16 WHERE kind = 'dream'").run();
    const mo = w.mo as unknown as { leasable(me: unknown, exam: unknown, limit: number): unknown[] };
    const all = { state: "passed", classes: { extract: true, records: true, reflect: true, settle: true, entities: true, dream: true } };
    expect(rows(w, "SELECT 1 FROM thoughts WHERE state = 'pending'")).toHaveLength(first.length);
    expect(mo.leasable({ ...DREAMER, context: 32768 }, all, 8)).toEqual([]);
  });

  it("asks one neighbourhood at a time when the alarm runs the pass, as before", async () => {
    const w = await orchard();
    now += 11 * MINUTE;
    await settle(w, 3);
    expect(rows(w, "SELECT class, state FROM thoughts")).toEqual([{ class: "dream", state: "pending" }]);
  });
});
