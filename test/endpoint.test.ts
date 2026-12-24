// SPDX-License-Identifier: MIT
// AI_BASE_URL on a Worker: the generative work goes to that server, never to Workers AI.
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHECK_TEXTS, CHECK_VECTORS } from "../src/vectors";
import { MemoryObject } from "../src/memory-object";
import { LocalD1 } from "../src/node/d1";
import type { Client } from "../src/scopes";
import { examined } from "./support/dreamers";
import { fakeEnv, fakeState } from "./support/fake-do";

const grants = { read: ["profile"], write: ["profile"] };
const claude: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants };
const FACT = JSON.stringify({ facts: [{ statement: "The auditor sits in Vienna.", kind: "fact", scope: "profile", trust: "user_explicit", entities: [] }], entities: [] });
let now = Date.UTC(2026, 11, 17, 12);
let asked: { path: string; model: string; key: string | null; input?: string[] }[];
let down: boolean;
let vectorOf: (text: string) => number[];

const checkVector = (text: string) => {
  const i = CHECK_TEXTS.indexOf(text);
  return i < 0 ? Array.from({ length: 1024 }, (_, n) => Math.sin(n * (text.length + 1))) : [...new Int8Array(Buffer.from(CHECK_VECTORS[i]!, "base64"))];
};

beforeEach(() => {
  asked = [];
  down = false;
  vectorOf = checkVector;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body)) as { model: string; input?: string[]; messages?: { content: string }[] };
    asked.push({ path: new URL(url).pathname, model: b.model, key: new Headers(init.headers).get("authorization"), input: b.input });
    if (down) return new Response("overloaded", { status: 503 });
    if (b.input) return Response.json({ data: b.input.map((t, index) => ({ index, embedding: vectorOf(t) })) });
    return Response.json({ choices: [{ message: { content: /facts/.test(b.messages![0]!.content) ? FACT : "{}" } }] });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(host: string, env: Record<string, unknown>, fakes = fakeState()) {
  const { state, db } = fakes;
  const fake = fakeEnv(() => "{}");
  const d1 = new LocalD1(":memory:");
  d1.migrate("migrations");
  const vars = Object.assign(fake.env, { CONTROL_DB: d1, AI_DAILY_NEURONS: "8000", AI_BASE_URL: `https://${host}/v1`, AI_API_KEY: "k", AI_MODEL: "big", ...env });
  const mo = new MemoryObject(state as never, vars as never);
  return {
    mo, db, fakes, vars, calls: fake.calls,
    say: () => mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "the quarterly report waits for the auditor in Vienna" }] }),
    run: async (minutes: number) => {
      for (let i = 0; i < 6; i++) {
        now += (minutes * 60_000) / 6;
        await mo.alarm();
      }
    },
    notes: () => db.prepare("SELECT content, model FROM items WHERE kind = 'note'").all(),
    jobs: () => db.prepare("SELECT kind, attempts FROM jobs WHERE kind = 'extract'").all(),
  };
}

describe("an endpoint in place of Workers AI", () => {
  it("reads what no agent read, with INGESTION=dreamer after the agent had its time, and Workers AI is never asked", async () => {
    const w = setup("chat.test", { INGESTION: "dreamer" });
    expect(await w.say()).toMatchObject({ unread: true });
    await w.run(10);
    expect(asked).toEqual([]);
    await w.run(10);
    expect(w.notes()).toEqual([{ content: "The auditor sits in Vienna.", model: "big" }]);
    expect(asked.every((a) => a.path === "/v1/chat/completions" && a.model === "big" && a.key === "Bearer k")).toBe(true);
    expect(w.calls).toEqual([]);
  });

  it("works beside a dreamer, which has an hour to come first, also with DREAMERS=only", async () => {
    const w = setup("only.test", { DREAMERS: "only", INGESTION: "dreamer" });
    examined(w.db);
    await w.say();
    await w.run(50);
    expect(asked).toEqual([]);
    await w.run(20);
    expect(w.notes()).toEqual([{ content: "The auditor sits in Vienna.", model: "big" }]);
    expect(w.calls).toEqual([]);
  });

  it("takes over what waited for a dreamer before the endpoint was set", async () => {
    const only = { DREAMERS: "only", INGESTION: "dreamer" };
    const before = setup("later.test", { ...only, AI_BASE_URL: "", AI_MODEL: "" });
    examined(before.db);
    await before.say();
    await before.run(3 * 24 * 60);
    expect(before.notes()).toEqual([]);
    const after = setup("later.test", { ...only, EPISODES: before.vars.EPISODES }, before.fakes);
    await after.run(5);
    expect(after.notes()).toHaveLength(1);
    expect([...before.calls, ...after.calls]).toEqual([]);
  });

  it("a server that fails: the conversation waits, and Workers AI does not step in", async () => {
    const w = setup("down.test", { INGESTION: "dreamer" });
    down = true;
    await w.say();
    await w.run(20);
    expect(asked.length).toBeGreaterThan(0);
    expect(w.notes()).toEqual([]);
    expect(w.jobs()).toHaveLength(1);
    expect(w.calls).toEqual([]);
    down = false;
    await w.run(600);
    expect(w.notes()).toHaveLength(1);
  });

  it("keeps what a server answers out of the log and the job list: it may quote the memory", async () => {
    const w = setup("quotes.test", { INGESTION: "dreamer" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const answer of [() => Response.json({ detail: [{ input: "the auditor in Vienna" }] }, { status: 422 }), () => new Response("the auditor in Vienna")]) {
      vi.stubGlobal("fetch", async () => answer());
      await w.say();
      await w.run(60);
    }
    const jobs = JSON.stringify(w.db.prepare("SELECT last_error FROM jobs").all());
    expect(jobs).toContain("big: ");
    expect(logged).toHaveBeenCalled();
    expect(jobs + inspect(logged.mock.calls, { depth: 9 })).not.toContain("Vienna");
  });

  it("makes the vectors too when it has bge-m3, compared before the first use; another model is refused", async () => {
    const w = setup("embed.test", { INGESTION: "dreamer", AI_EMBEDDING_MODEL: "BAAI/bge-m3" });
    await w.mo.addNote(claude, { scope: "profile", content: "The report is due in March." });
    await w.run(1);
    const embeds = asked.filter((a) => a.path === "/v1/embeddings");
    expect(embeds[0]!.input).toEqual([...CHECK_TEXTS]);
    expect(embeds.slice(1).some((a) => a.input!.includes("The report is due in March."))).toBe(true);
    expect(w.mo.stats(claude)).toMatchObject({ pendingVectors: 0 });
    expect(w.calls).toEqual([]);

    const other = setup("other.test", { INGESTION: "dreamer", AI_EMBEDDING_MODEL: "some-model" });
    vectorOf = (t) => Array.from({ length: 1024 }, (_, n) => Math.cos(n + t.length));
    asked = [];
    await other.mo.addNote(claude, { scope: "profile", content: "The report is due in March." });
    await other.run(1);
    const tried = asked.filter((a) => a.path === "/v1/embeddings");
    expect(tried.length).toBeGreaterThan(0);
    expect(tried.every((a) => a.input!.length === CHECK_TEXTS.length)).toBe(true);
    expect(other.mo.stats(claude)).toMatchObject({ pendingVectors: 1 });
  });
});
