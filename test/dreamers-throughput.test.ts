// SPDX-License-Identifier: LicenseRef-Proprietary
// Dreamers at size: what a dreamer is asked without thinking, a dream pass that uses the
// slots a dreamer has, and a dreamer whose process was stopped hard and started again.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DREAM_PROMPT } from "../src/dreaming";
import { RESOLVER_PROMPT } from "../src/intel";
import { RECORDS_PROMPT } from "../src/records";
import { EXAM_CASES, type WireThought } from "../src/thoughts";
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
  it("go out without thinking and with the room their answers need", async () => {
    const { w, inputs } = await bikes("only");
    const thoughts = await drain(w, BIKES);
    const resolver = thoughts.filter((t) => t.system === RESOLVER_PROMPT);
    const records = thoughts.filter((t) => t.system === RECORDS_PROMPT);
    expect(resolver.length).toBeGreaterThan(0);
    expect(records.length).toBeGreaterThan(0);
    for (const t of resolver) expect(t).toMatchObject({ class: "extract", thinking: false, json: true, max_tokens: 400 });
    for (const t of records) expect(t).toMatchObject({ class: "records", thinking: false, json: true, max_tokens: 1200 });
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
    expect(of("records")).toMatchObject({ thinking: false, maxTokens: 1200 });
    // What still thinks: the digests of a reflection.
    expect(of("reflect").thinking).toBe(true);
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
