// SPDX-License-Identifier: MIT
// Older notes get atoms slowly: nothing counts twice or rises in trust, an atom goes with its note, a
// dreamer goes first, and the instance's own model stays inside a small share of the day.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKFILL_CHARS, BACKFILL_HEAD, backfillPrompt } from "../src/atom-backfill";
import { DEFAULT_REGISTRY } from "../src/atoms";
import { MemoryObject } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { ask, examined, thinker, world, type World } from "./support/dreamers";

const START = Date.UTC(2026, 11, 20, 1);
let now = START;
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const agent: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const web: Client = { ...agent, id: "web:u1", agent: "web", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };
const HOUR = 3_600_000;

let w: World;
let mo: MemoryObject;
/** The questions the instance's own model got. */
let asked: string[];
let reply: (user: string) => string;
const all = (sql: string, ...args: never[]) => (w.db.prepare(sql).all(...args) as Record<string, unknown>[]).map((r) => ({ ...r }));
const atoms = () => all("SELECT a.claim, a.trust, a.confirmations, a.scope, a.producer, a.occurred_at FROM atoms a ORDER BY a.seq");
const about = (user: string) =>
  JSON.stringify({ notes: [...user.matchAll(/^\[(\d+)\]/gm)].map((m) => ({ n: Number(m[1]), atom: { topics: ["shop"], rationale: "Mondays are busy", alternatives: ["made up"] } })) });

/** A memory from before atoms: the notes are written with atoms off. */
async function old(notes: [string, ("user_explicit" | "agent_inference")?, string?][], env: Record<string, string> = {}): Promise<string[]> {
  now = START;
  asked = [];
  reply = about;
  w = world((system, user) => (system.startsWith(BACKFILL_HEAD) ? (asked.push(user), reply(user)) : "{}"), { ATOMS: "off", DREAMING: "off", RECORDS: "off", DREAMERS: "off", ATOM_BACKFILL_DAILY: "", ...env });
  w.env.CONTROL_DB = fakeD1().binding;
  mo = w.mo;
  const ids: string[] = [];
  for (const [content, trust = "agent_inference", scope = "profile"] of notes) {
    ids.push((await mo.addNote(web, { scope, content, kind: "fact", trust, tEvent: START - 400 * 24 * HOUR } as never)).id);
    now += 1_000;
  }
  (w.env as unknown as Record<string, unknown>).ATOMS = "on";
  return ids;
}
async function quiet(hours: number): Promise<void> {
  for (let i = 0; i < hours * 12; i++) {
    now += HOUR / 12;
    await mo.alarm();
  }
}

describe("the instance's own model", () => {
  it("adds fields and nothing else: no confirmation, no higher trust, no invented reason", async () => {
    await old([["Deploys moved to Friday because Mondays are busy.", "user_explicit"], ["The shop uses tabs."]]);
    await mo.recordAtoms(agent, { atoms: [{ claim: "The shop uses tabs.", mode: "fact", topics: ["code"] }], sessionId: "s1", scope: "profile" });
    await mo.alarm();
    expect(asked).toEqual([]); // somebody was here a minute ago
    await quiet(3);
    expect(asked).toHaveLength(1);
    expect(atoms()).toMatchObject([
      { claim: "The shop uses tabs.", trust: "agent_inference", confirmations: 1 },
      { claim: "Deploys moved to Friday because Mondays are busy.", trust: "user_explicit", confirmations: 1, producer: "extraction", occurred_at: START - 400 * 24 * HOUR },
    ]);
    expect(all("SELECT text FROM atom_values WHERE field IN ('rationale', 'alternatives')")).toEqual([{ text: "Mondays are busy" }]);
    expect(all("SELECT rel FROM atom_links WHERE rel != 'source'")).toEqual([]);
    expect(JSON.parse(String(all("SELECT value FROM meta WHERE key = 'atom_backfill'")[0]!.value))).toMatchObject({ done: true });
  });

  it("keeps to its few questions a day, one scope at a time, and goes on where it stopped", async () => {
    await old([...Array.from({ length: 25 }, (_, i) => [`Note ${i} of the profile.`] as [string]), ["A note of the shop.", "agent_inference", "project:shop"]], { ATOM_BACKFILL_DAILY: "2" });
    await quiet(12);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("A note of the shop.");
    expect(asked[0]).not.toContain("profile");
    mo = new MemoryObject((mo as unknown as { ctx: never }).ctx, w.env as never); // evicted in between
    await quiet(48);
    expect(atoms()).toHaveLength(26);
    expect(new Set(asked.join("\n").match(/Note \d+ of/g)).size).toBe(25);
    expect(asked).toHaveLength(4);
  });

  it("stops at its share of the day's volume and holds up nothing else", async () => {
    await old([["The shop uses tabs."]], { AI_DAILY_NEURONS: "8000" });
    const day = (n: number) => (w.env.CONTROL_DB as ReturnType<typeof fakeD1>["binding"]).prepare("INSERT INTO settings (key, value, updated_at) VALUES ('ai_neurons', ?1, 0) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(`2026-12-20|${n}`).run();
    await day(2_300);
    await quiet(6);
    expect([asked, all("SELECT kind FROM jobs WHERE kind = 'backfill'"), all("SELECT 1 FROM meta WHERE key = 'ai_chat_wait'")]).toEqual([[], [], []]);
    await quiet(20);
    expect(atoms()).toHaveLength(1);
  });

  it("passes over a group it never gets a usable answer for", async () => {
    await old([["The shop uses tabs."]]);
    reply = () => "no json";
    await quiet(48);
    expect([asked.length, atoms()]).toEqual([3, []]);
  });

  it("forgets the atom with the note, and is off with EXTRACTION, ATOMS or its own setting off", async () => {
    const [id] = await old([["The shop uses tabs."]]);
    await quiet(2);
    expect(atoms()).toHaveLength(1);
    await mo.forget(web, id!);
    expect([atoms(), all("SELECT * FROM atom_values"), all("SELECT * FROM atom_links")]).toEqual([[], [], []]);
    for (const env of [{ EXTRACTION: "off" }, { ATOM_BACKFILL_DAILY: "off" }, { ATOM_BACKFILL_DAILY: "0" }, { EXTRACTION_DAILY_LIMIT: "0" }, { MODELS: "off" }]) {
      await old([["The shop uses tabs."]], env as unknown as Record<string, string>);
      await quiet(3);
      expect([asked, atoms()]).toEqual([[], []]);
    }
  });
});

describe("a dreamer", () => {
  it("goes first, and the own model only takes over once it stayed away", async () => {
    await old([["The shop uses tabs."], ["A note of the shop.", "agent_inference", "project:shop"]], { DREAMERS: "on" });
    examined(w.db, undefined, {}, true);
    await mo.alarm();
    const [t] = (await mo.exchange(thinker, ask())).thoughts;
    expect(t).toMatchObject({ class: "dream" });
    expect(t!.system.startsWith(BACKFILL_HEAD)).toBe(true);
    const [next] = (await mo.exchange(thinker, ask({ results: [{ id: t!.id, text: about(t!.user) }] }))).thoughts;
    expect(atoms()).toMatchObject([{ claim: "A note of the shop.", scope: "project:shop", trust: "agent_inference" }]);
    expect(next!.user).toContain("The shop uses tabs.");
    await quiet(20);
    expect(asked).toEqual([]);
    await quiet(30);
    expect([asked.length, atoms().length]).toEqual([1, 2]);
  });

  it("is not asked when it did not pass the exam question about fields", async () => {
    await old([["The shop uses tabs."]], { DREAMERS: "on" });
    examined(w.db);
    expect((await mo.exchange(thinker, ask())).thoughts).toEqual([]);
  });

  it("has room for the longest question with the shipped fields", () => {
    expect(backfillPrompt(DEFAULT_REGISTRY).length + 7_000).toBeLessThan(BACKFILL_CHARS);
  });
});
