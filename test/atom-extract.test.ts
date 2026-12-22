// SPDX-License-Identifier: MIT
// Atoms the extraction writes for conversations that came without any: whose words they are, that
// there is one set per conversation, and that an atom goes and changes with its note.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { typedWords } from "../src/atom-extract";
import { MemoryObject } from "../src/memory-object";
import { EXAM_CASES } from "../src/thoughts";
import type { Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { ask, DREAMER, examined } from "./support/dreamers";
import { fakeEnv, fakeState } from "./support/fake-do";

let now = Date.UTC(2026, 11, 20, 9);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const everything = { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] };
const client: Client = { id: "c1", userId: "u1", name: "ChatGPT (via OAuth)", agent: "chatgpt", provider: "openai", grants: everything };
const PLAIN = 2484;

let db: ReturnType<typeof fakeState>["db"];
let mo: MemoryObject;
let env: Record<string, unknown>;
let systems: string[];
/** What the model answers, by a word in the conversation. */
let answers: Record<string, unknown[]>;
/** Set, the prompt with atoms gets this answer. */
let broken: string | null;
/** True when the model server refuses the call with atoms. */
let refused: boolean;

const fact = (statement: string, atom?: unknown, more: Record<string, unknown> = {}) => ({
  statement, kind: "decision", scope: "profile", trust: "user_explicit", valid_from: null, valid_to: null, entities: [], relation: null, related: null, ...(atom === undefined ? {} : { atom }), ...more,
});
const friday = (extra: Record<string, unknown> = {}) =>
  fact("The user moved the shop's deploys to Friday.", {
    mode: "decision", user_quote: "Let's deploy on Fridays, Mondays are too busy", frame: { subject: "shop deploys", predicate: "happen on", object: "Friday" }, rationale: "Mondays are too busy", ...extra,
  });
const TALK = [
  { role: "user", content: "Friday it is. Let's deploy on Fridays,\nMondays are too busy." },
  { role: "assistant", content: "Good, I would also freeze the schema on Thursday to be safe." },
];
const all = (sql: string, ...args: never[]) => (db.prepare(sql).all(...args) as Record<string, unknown>[]).map((r) => ({ ...r }));
const atoms = () => all("SELECT a.id, a.claim, a.said_by, a.holder, a.source_kind, a.trust, a.producer, a.state FROM atoms a ORDER BY a.seq");
const say = async (messages = TALK, more: Record<string, unknown> = {}) => {
  const { id } = await mo.addEpisode(client, { scope: "profile", messages, ...more });
  await background();
  return id;
};
async function background() {
  for (let i = 0; i < 4; i++) {
    now += 5_000;
    await mo.alarm();
  }
}
const recall = async (query: string, conversation?: string) => (await mo.recall(client, { query, scopes: ["profile"], ...(conversation ? { track: { conversation } } : {}) })).items;

beforeEach(() => {
  now = Date.UTC(2026, 11, 20, 9);
  systems = [];
  answers = { Friday: [friday()] };
  broken = null;
  refused = false;
  const s = fakeState();
  db = s.db;
  const fake = fakeEnv((_model, system, user) => {
    if (system.startsWith("You keep a personal memory consistent")) return '{"results":[{"pair":0,"relation":"update"}]}';
    if (!system.startsWith("You extract long-term memory")) return "{}";
    systems.push(system);
    if (refused && system.length > PLAIN) throw new Error("HTTP 400 max_tokens is too large");
    if (broken !== null && system.length > PLAIN) return broken;
    const said = user.split("Messages:")[1]!.split("\n\n")[0]!;
    const facts = Object.entries(answers).filter(([word]) => said.includes(word)).flatMap(([, f]) => f) as Record<string, unknown>[];
    return JSON.stringify({ facts: system.length > PLAIN ? facts : facts.map(({ atom: _, ...f }) => f), entities: [] });
  });
  env = { ...fake.env, CONTROL_DB: fakeD1().binding, DREAMING: "off", LEDGER: "on" };
  mo = new MemoryObject(s.state as never, env as never);
});

describe("atoms from a conversation without any", () => {
  it("writes them beside the notes with one call, and recall tells the fields", async () => {
    answers.Friday = [friday({ links: [{ to: 1, rel: "because" }, { to: 9, rel: "because" }], context: { machine: "made up" }, outcome: "no such value" }), fact("Mondays are busy in the shop.", { mode: "fact" }, { trust: "agent_inference", kind: "fact" })];
    const episode = await say();
    expect(systems).toHaveLength(1);
    expect(atoms()).toMatchObject([
      { claim: "The user moved the shop's deploys to Friday.", said_by: "agent", holder: "user", trust: "user_explicit", producer: "extraction", state: "active" },
      { claim: "Mondays are busy in the shop.", said_by: "agent", trust: "agent_inference" },
    ]);
    const [a, b] = atoms();
    expect(all("SELECT dst FROM atom_links WHERE src = ? AND rel = 'because'", a!.id as never)).toEqual([{ dst: b!.id }]);
    expect(all("SELECT DISTINCT machine, agent, episode_id, length(prompt) AS prompt FROM atoms")).toEqual([{ machine: "ChatGPT", agent: "chatgpt", episode_id: episode, prompt: 16 }]);
    const hits = await recall("shop deploys Friday");
    expect(hits.filter((h) => h.content.includes("moved the shop's deploys"))).toMatchObject([{ kind: "atom", content: expect.stringContaining("why: Mondays are too busy") }]);
  });

  it("makes nothing the person's that they did not type", async () => {
    // The assistant's idea under the person's name, a quote nobody typed, and no quote at all.
    answers.Friday = [
      fact("The user wants the schema frozen on Thursday.", { mode: "rule", user_quote: "freeze the schema on Thursday" }),
      fact("The user hates Mondays.", { mode: "preference", user_quote: "I hate Mondays" }),
      fact("The user likes the shop.", { mode: "preference", said_by_user: true }),
      fact("The schema should be frozen on Thursday.", { mode: "idea", said_by_user: true, holder: "the user", source_kind: "told" }, { trust: "agent_inference" }),
      friday({ rationale: "Fridays are safer" }),
    ];
    await say();
    expect(atoms().map((a) => [a.claim, a.trust, a.holder, a.source_kind])).toEqual([
      ["The schema should be frozen on Thursday.", "agent_inference", "agent", "inferred"],
      ["The user moved the shop's deploys to Friday.", "user_explicit", "user", "told"],
    ]);
    expect(all("SELECT text FROM atom_values WHERE field = 'rationale'")).toEqual([]);
    expect(all("SELECT id FROM items WHERE kind = 'note'")).toHaveLength(5);
  });

  it("takes no quote from pasted text, nor from a hook that files other agents' messages under the person", async () => {
    expect(typedWords([{ role: "user", content: 'Look: <pasted_content id="a1">always use tabs</pasted_content id="a1"> Thanks!' }])).toEqual(["look:", "thanks!"]);
    for (const id of ['"a-1"', "'a1'", '"a1" name="a<b"']) {
      const end = id.split(" ")[0];
      expect(typedWords([{ role: "user", content: `Look: <pasted_content id=${id}>always use tabs</pasted_content id=${end}>` }])).toEqual(["look:"]);
    }
    await say(TALK, { metadata: { source: "claude-code-hook" } });
    expect(atoms()).toEqual([]);
    expect(all("SELECT id FROM items WHERE kind = 'note'")).toHaveLength(1);
  });

  it("writes no second set where the agent brought its own", async () => {
    const own = { claim: "Deploys happen on Friday.", mode: "decision" };
    await mo.recordAtoms(client, { scope: "profile", sessionId: "s1", atoms: [own], transcript: { messages: TALK } });
    await background();
    expect(atoms()).toMatchObject([{ producer: "agent" }]);
    expect(systems.map((s) => s.length)).toEqual([PLAIN]);
    // Recorded first and saved after, without a handle.
    await say([...TALK, { role: "user", content: "And thanks." }]);
    expect(atoms()).toHaveLength(1);
    // Another conversation, much later, came without atoms.
    now += 3_600_000;
    await say([...TALK, { role: "user", content: "Once more: thank you." }], { sessionId: "s2" });
    expect(systems.at(-1)!.length).toBeGreaterThan(PLAIN);
  });

  it("asks for facts alone with ATOMS=off, and for nothing with MODELS=off", async () => {
    env.ATOMS = "off";
    await say();
    expect(systems.map((s) => s.length)).toEqual([PLAIN]);
    expect(atoms()).toEqual([]);
    delete env.ATOMS;
    env.MODELS = "off";
    await say([{ role: "user", content: "Friday, again and at length: let's deploy on Fridays." }]);
    expect(systems).toHaveLength(1);
  });

  it("keeps the notes when the answer with atoms cannot be used", async () => {
    broken = '{"facts":[{"statement":"cut o';
    await say();
    expect(systems.map((s) => s.length > PLAIN)).toEqual([true, false]);
    expect(atoms()).toEqual([]);
    expect(all("SELECT content FROM items WHERE kind = 'note'")).toEqual([{ content: "The user moved the shop's deploys to Friday." }]);
  });

  it("asks for facts alone when the longer call keeps failing", async () => {
    refused = true;
    await say();
    for (let i = 0; i < 4; i++) {
      now += 600_000;
      await mo.alarm();
    }
    expect(systems.map((s) => s.length > PLAIN)).toEqual([true, true, false]);
    expect(all("SELECT id FROM items WHERE kind = 'note'")).toHaveLength(1);
  });

  it("confirms on a repeat instead of writing twice", async () => {
    await say(TALK, { sessionId: "s1" });
    answers.Friday = [friday(), friday()].map((f) => ({ ...f, relation: "same", related: 0 })).slice(0, 1);
    await say([...TALK, { role: "user", content: "As I said." }], { sessionId: "s2" });
    expect(all("SELECT confirmations FROM atoms")).toEqual([{ confirmations: 2 }]);
  });

  it("gives the claim the person's trust when they say it later, and puts their reason before the agent's", async () => {
    answers.Friday = [fact("The user moved the shop's deploys to Friday.", { mode: "decision", rationale: "Mondays carry more risk" }, { trust: "agent_inference" })];
    await say(TALK, { sessionId: "s1" });
    answers.Friday = [{ ...friday(), relation: "same", related: 0 }];
    await say([...TALK, { role: "user", content: "As I said." }], { sessionId: "s2" });
    expect(all("SELECT trust, confirmations FROM atoms")).toEqual([{ trust: "user_explicit", confirmations: 2 }]);
    expect(all("SELECT field, text FROM atom_values WHERE field LIKE '%rationale' OR field = 'reasons_by' ORDER BY field")).toEqual([
      { field: "agent_rationale", text: "Mondays carry more risk" }, { field: "rationale", text: "Mondays are too busy" },
    ]);
    expect(all("SELECT trust FROM items WHERE kind = 'note'")).toEqual([{ trust: "user_explicit" }]);
  });

  it("is replaced with its note, and the connector that was given it is told", async () => {
    await say(TALK, { sessionId: "s1" });
    expect((await recall("shop deploys Friday", "k1"))[0]?.kind).toBe("atom");
    now += 86_400_000;
    answers = { Tuesday: [fact("The user moved the shop's deploys to Tuesday.", { mode: "decision", user_quote: "we deploy on Tuesday now" }, { relation: "update", related: 0 })] };
    await say([{ role: "user", content: "Change of plan, we deploy on Tuesday now." }], { sessionId: "s2" });
    expect(all("SELECT status FROM items WHERE kind = 'note' ORDER BY rowid")).toEqual([{ status: "superseded" }, { status: "active" }]);
    expect((await recall("shop deploys")).filter((i) => i.kind !== "chunk").map((i) => i.content)).toEqual([expect.stringContaining("Tuesday")]);
    const past = await mo.recall(client, { query: "shop deploys", scopes: ["profile"], asOf: Date.UTC(2026, 11, 20, 12) });
    expect(past.items.filter((i) => i.kind === "atom").map((i) => i.content)).toEqual([expect.stringContaining("Friday")]);
    const told = await mo.recall(client, { query: "anything", scopes: ["profile"], track: { conversation: "k2" } });
    expect(told.corrections!.join("\n")).toMatch(/Friday[^]*Tuesday/);
  });

  it("stands for its note as a reason of a decision", async () => {
    await say();
    const [hit] = await recall("shop deploys Friday", "k1");
    const note = all("SELECT id FROM items WHERE kind = 'note'")[0]!.id;
    const decide = (more = {}) => mo.addNote(client, { scope: "profile", content: "Shop deploys need a second reviewer.", kind: "decision", track: { conversation: "k1" }, ...more });
    expect((await decide()).given).toMatchObject([{ id: note }]);
    const { id } = await decide({ reasons: [hit!.id] });
    expect(all("SELECT src FROM links WHERE dst = ? AND kind = 'supports'", id as never)).toEqual([{ src: note }]);
  });

  it("goes with its note or its conversation, and takes its note along", async () => {
    const note = () => String(all("SELECT id FROM items WHERE kind = 'note'")[0]?.id);
    await say();
    await mo.forget(client, note());
    expect(atoms()).toEqual([]);
    await say([...TALK, { role: "user", content: "Two." }]);
    await mo.forget(client, String(atoms()[0]!.id));
    expect([atoms(), note()]).toEqual([[], "undefined"]);
    const episode = await say([...TALK, { role: "user", content: "Three." }]);
    // Another conversation keeps the note alive, not the fields read from the forgotten one.
    answers.Friday = [{ ...friday(), relation: "same", related: 0 }];
    await say([...TALK, { role: "user", content: "Four." }]);
    await mo.forget(client, episode);
    expect([atoms(), all("SELECT id FROM items WHERE kind = 'note'").length, all("SELECT src FROM atom_links").length]).toEqual([[], 1, 0]);
  });
});

describe("atoms beside a note that is remembered", () => {
  const remember = (atom?: Record<string, unknown>, more: Record<string, unknown> = {}) =>
    mo.addNote(client, { scope: "profile", content: "The user moved the shop's deploys to Friday.", kind: "decision", trust: "user_explicit", ...(atom ? { atom } : {}), ...more });

  it("takes the fields the agent sends and asks no model", async () => {
    const { ignored } = await remember({ rationale: "Mondays are too busy", outcome: "nonsense", claim: "Something else.", said_by: "user", said_by_user: false, scope: "project" });
    expect(ignored).toEqual(["outcome"]);
    expect(atoms()).toMatchObject([{ claim: "The user moved the shop's deploys to Friday.", said_by: "agent", holder: "user", trust: "user_explicit", producer: "agent" }]);
    expect((await recall("shop deploys Friday")).map((i) => i.content)).toEqual([expect.stringContaining("why: Mondays are too busy")]);
    expect(systems).toEqual([]);
    // An agent's own note is never the person's.
    await mo.addNote(client, { scope: "profile", content: "The schema should be frozen on Thursday.", kind: "learning" });
    expect(atoms()[1]).toMatchObject({ holder: "agent", trust: "agent_inference", source_kind: "inferred" });
  });

  it("keeps an agent's reason the agent's when the same words are remembered as the person's", async () => {
    await remember({ holder: "user", rationale: "Mondays carry more risk" }, { trust: "agent_inference" });
    await remember();
    expect(all("SELECT a.trust, v.text FROM atoms a JOIN atom_values v ON v.atom_id = a.id WHERE v.field = 'reasons_by'")).toEqual([{ trust: "user_explicit", text: "agent" }]);
    await remember({ rationale: "Mondays are too busy" });
    expect(all("SELECT field, text FROM atom_values WHERE field LIKE '%rationale' OR field = 'reasons_by' ORDER BY field")).toEqual([
      { field: "agent_rationale", text: "Mondays carry more risk" }, { field: "rationale", text: "Mondays are too busy" },
    ]);
  });

  it("tells the note itself when there is nothing to add, and writes none with ATOMS=off", async () => {
    const { id } = await remember();
    expect((await recall("shop deploys Friday")).map((i) => i.id)).toEqual([id]);
    now += 60_000;
    await mo.alarm();
    expect(all("SELECT embedded FROM atoms")).toEqual([{ embedded: 2 }]);
    env.ATOMS = "off";
    await remember({ rationale: "Mondays are too busy" }, { content: "Another note, without an atom." });
    expect(all("SELECT id FROM atoms")).toHaveLength(1);
  });

  it("is no set of its own: the conversation it came from still gets its atoms, and the note's atom the fields", async () => {
    await remember(undefined, { track: { conversation: "k9" } });
    answers.Friday = [{ ...friday(), relation: "same", related: 0 }, fact("Mondays are busy in the shop.", { mode: "fact" }, { trust: "agent_inference" })];
    const episode = await say(TALK, { sessionId: "k9" });
    expect(atoms().map((a) => [a.claim, a.producer])).toEqual([["The user moved the shop's deploys to Friday.", "agent"], ["Mondays are busy in the shop.", "extraction"]]);
    expect(all("SELECT confirmations, episode_id, core_id IS NOT NULL AS core FROM atoms ORDER BY seq LIMIT 1")).toEqual([{ confirmations: 1, episode_id: episode, core: 1 }]);
    expect((await recall("shop deploys Friday"))[0]!.content).toContain("why: Mondays are too busy");
    // Its fields came from that conversation, so they go with it. What was remembered stays.
    await mo.forget(client, episode);
    expect([atoms(), all("SELECT id FROM items WHERE kind = 'note'").length]).toEqual([[], 1]);
  });
});

describe("fields a conversation adds to a remembered atom", () => {
  it("are never an agent's reason for what the person said", async () => {
    await mo.addNote(client, { scope: "profile", content: "The user moved the shop's deploys to Friday.", kind: "decision", trust: "user_explicit" });
    answers.Friday = [fact("The user moved the shop's deploys to Friday.", { mode: "decision", rationale: "Mondays carry more risk" }, { trust: "agent_inference", relation: "same", related: 0 })];
    await say();
    expect(atoms()).toHaveLength(1);
    expect(all("SELECT text FROM atom_values WHERE field = 'rationale'")).toEqual([]);
  });
});

describe("a dreamer that reads the conversation", () => {
  const answer = () => JSON.stringify({ facts: answers.Friday, entities: [] });
  const dream = async (text: (system: string) => string) => {
    const asked: string[] = [];
    let results: { id: string; text: string }[] = [];
    for (let i = 0; i < 6; i++) {
      now += 5_000;
      const res = await mo.exchange({ ...client, id: "c9", grants: { ...client.grants, compute: true } } as never, ask({ results }));
      results = res.thoughts.map((t) => (t.class === "extract" ? (asked.push(t.system), { id: t.id, text: text(t.system) }) : { id: t.id, text: "{}" }));
    }
    return asked.map((s) => s.includes('Every fact also gets "atom"'));
  };
  const saved = () => mo.addEpisode(client, { scope: "profile", messages: TALK });
  beforeEach(() => {
    env.DREAMERS = "on";
  });

  it("writes notes and atoms, and the instance's own model is not asked", async () => {
    examined(db, undefined, {}, true);
    await saved();
    expect(await dream(answer)).toEqual([true]);
    expect(atoms()).toMatchObject([{ claim: "The user moved the shop's deploys to Friday.", trust: "user_explicit", producer: "extraction" }]);
    expect(systems).toEqual([]);
  });

  it("is asked for facts alone when it did not pass that question, or its answer cannot be used", async () => {
    examined(db);
    await saved();
    expect(await dream(answer)).toEqual([false]);
    expect(all("SELECT id FROM items WHERE kind = 'note'")).toHaveLength(1);
    examined(db, undefined, {}, true);
    answers.Friday = [fact("The shop opens at nine.")];
    await mo.addEpisode(client, { scope: "profile", messages: [...TALK, { role: "user", content: "We open at nine." }] });
    expect(await dream((system) => (system.includes('Every fact also gets "atom"') ? '{"facts":[{"sta' : answer()))).toEqual([true, false]);
    expect(all("SELECT id FROM items WHERE kind = 'note'")).toHaveLength(2);
    expect([atoms(), systems]).toEqual([[], []]);
  });

  it("does not wait for one that can write atoms and has left", async () => {
    env.DREAMERS = "only";
    const away = { ...DREAMER, id: "dr_away", name: "away" };
    examined(db, away, {}, true);
    examined(db);
    await mo.exchange({ ...client, id: "c9", grants: { ...client.grants, compute: true } } as never, ask({ want: 0 }, away));
    await saved();
    expect(await dream(answer)).toEqual([]);
    now += 3_600_000;
    expect(await dream(answer)).toEqual([false]);
    expect(all("SELECT id FROM items WHERE kind = 'note'")).toHaveLength(1);
  });

  it("has to quote the person in the exam, and not to give them the assistant's idea", () => {
    const { grade } = EXAM_CASES.find((c) => c.name === "extract.atoms")!;
    const say = (...facts: unknown[]) => JSON.stringify({ facts, entities: [] });
    const chosen = (user_quote?: string) => fact("The user chose Postgres for the booking app.", { user_quote, mode: "decision", frame: { subject: "booking app", predicate: "uses", object: "Postgres" } });
    expect(grade(say(chosen("Let's use Postgres for the booking app")))).toBeNull();
    expect(grade(say(chosen()))).toMatch(/quote/);
    expect(grade(say(chosen("Let's use Postgres for the booking app"), fact("The user wants daily backups.")))).toMatch(/assistant's idea/);
  });
});
