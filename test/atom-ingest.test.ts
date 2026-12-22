// SPDX-License-Identifier: MIT
// Writing atoms: all or nothing, settling without a model, walls, grants and forgetting, through
// the MCP tool record and POST /v1/memory/atoms.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/auth";
import worker from "../src/index";
import { mcpResponse, type McpOptions, type MemoryApi } from "../src/mcp";
import { DEFAULT_REGISTRY } from "../src/atoms";
import { MemoryObject } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { fakeEnv, fakeState } from "./support/fake-do";

let now = Date.UTC(2026, 11, 20, 9);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const client: Client = { id: "c1", userId: "u1", name: "Claude Code (via OAuth)", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const web: Client = { ...client, id: "web:u1", agent: "web", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };
const on: McpOptions = { atoms: DEFAULT_REGISTRY };

type Structured = { atoms: { ref?: string; id: string; scope: string; outcome: string; others?: string[] }[]; walled?: string[] };
let db: ReturnType<typeof fakeState>["db"];
let mo: MemoryObject;
let env: Record<string, unknown>;
let control: ReturnType<typeof fakeD1>;

function memory(extra: Record<string, unknown> = { ATOMS: "on" }) {
  const s = fakeState();
  const fake = fakeEnv(() => JSON.stringify({ facts: [], entities: [] }));
  db = s.db;
  control = fakeD1();
  env = { ...fake.env, CONTROL_DB: control.binding, EXTRACTION: "off", DREAMING: "off", ...extra };
  mo = new MemoryObject(s.state as never, env as never);
  return fake;
}
async function rpc(method: string, params: Record<string, unknown>, opts = on, as = client) {
  const res = await mcpResponse(mo as unknown as MemoryApi, as, { jsonrpc: "2.0", id: 1, method, params }, "test", undefined, opts);
  return (await res.json()) as { result: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean; structuredContent?: Structured } };
}
async function record(args: Record<string, unknown>, as = client) {
  const { result } = await rpc("tools/call", { name: "record", arguments: args }, on, as);
  return { text: result.content![0]!.text, error: result.isError === true, atoms: result.structuredContent?.atoms ?? [], walled: result.structuredContent?.walled };
}
const all = (sql: string, ...args: never[]) => db.prepare(sql).all(...args) as Record<string, unknown>[];
const count = (table: string) => Number(all(`SELECT COUNT(*) AS n FROM ${table}`)[0]!.n);
const likes = (valence: number, extra: Record<string, unknown> = {}) => ({
  claim: valence > 0 ? "The user likes tabs." : "The user no longer likes tabs.",
  mode: "preference",
  said_by_user: true,
  frame: { subject: "user", predicate: "likes", object: "tabs" },
  valence,
  ...extra,
});

describe("record", () => {
  beforeEach(() => {
    now = Date.UTC(2026, 11, 20, 9);
    memory();
  });

  it("stores a linked set in the project, under the connection's name", async () => {
    const r = await record({
      project: "site",
      model: "some-model",
      atoms: [
        { ref: "a1", claim: "The login had expired.", mode: "fact" },
        { ref: "a2", claim: "The deploy failed.", mode: "event", outcome: "failure", links: [{ to: "a1", rel: "because" }] },
        { claim: "The user prefers short replies.", mode: "preference", said_by_user: true, scope: "profile" },
      ],
    });
    expect(r.error).toBe(false);
    expect(r.atoms.map((a) => [a.ref, a.scope, a.outcome])).toEqual([["a1", "project:site", "new"], ["a2", "project:site", "new"], [undefined, "profile", "new"]]);
    expect(all("SELECT src, dst, rel FROM atom_links").map((l) => ({ ...l }))).toEqual([{ src: r.atoms[1]!.id, dst: r.atoms[0]!.id, rel: "because" }]);
    expect(all("SELECT DISTINCT machine, agent, model, sphere FROM atoms WHERE scope = 'project:site'").map((l) => ({ ...l }))).toEqual([{ machine: "Claude Code", agent: "claude-code", model: "some-model", sphere: "work" }]);
  });

  it("stores nothing when one atom is wrong, and names every problem", async () => {
    const r = await record({
      atoms: [
        { claim: "Fine.", mode: "fact" },
        { ref: "b", claim: "Not fine.", mode: "guess" },
        { claim: "Nowhere to go.", mode: "fact", scope: "project" },
      ],
    });
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/atom 2 \(b\), mode:/);
    expect(r.text).toMatch(/atom 3, scope:/);
    const dangling = await record({ atoms: [{ claim: "Fine.", mode: "fact", links: [{ to: "atom_none", rel: "source" }] }] });
    expect(dangling.error).toBe(true);
    expect(count("atoms") + count("vocab") + count("contexts")).toBe(0);
  });

  it("confirms a repeat, replaces a stance that turned and keeps what the person said against an agent", async () => {
    const [first] = (await record({ atoms: [likes(1)], conversation: "s1" })).atoms;
    expect((await record({ atoms: [likes(1)], conversation: "s1" })).atoms[0]).toMatchObject({ id: first!.id, outcome: "same" });
    expect(all("SELECT confirmations FROM atoms")[0]!.confirmations).toBe(1);
    await record({ atoms: [likes(1)], conversation: "s2" });
    expect(all("SELECT confirmations FROM atoms")[0]!.confirmations).toBe(2);

    now += 86_400_000;
    const guess = (await record({ atoms: [likes(-1, { said_by_user: false, holder: "user", claim: "The user seems to dislike tabs." })] })).atoms[0]!;
    expect(guess).toMatchObject({ outcome: "contradiction", others: [first!.id] });
    now += 86_400_000;
    const turned = (await record({ atoms: [likes(-1)] })).atoms[0]!;
    expect(turned).toMatchObject({ outcome: "update", others: [first!.id] });
    expect({ ...all(`SELECT state, superseded_by FROM atoms WHERE id = '${first!.id}'`)[0] }).toEqual({ state: "superseded", superseded_by: turned.id });
    expect(all("SELECT pole, flips FROM cores").map((c) => ({ ...c }))).toEqual([{ pole: "-", flips: 1 }]);
  });

  it("counts a later conversation once, however often its hook sends the claim", async () => {
    const send = (sessionId: string) => mo.recordAtoms(client, { atoms: [likes(1)], scope: "profile", sessionId, transcript: { text: "user: tabs please" } });
    for (const s of ["s1", "s2", "s2", "s3", "s2"]) await send(s);
    expect(all("SELECT confirmations FROM atoms")[0]!.confirmations).toBe(3);
  });

  it("counts what an agent files as reported, also when it says the person said it", async () => {
    await record({ atoms: [likes(1)] });
    expect({ ...all("SELECT said_by, trust, holder, source_kind FROM atoms")[0] }).toEqual({ said_by: "agent", trust: "user_explicit", holder: "user", source_kind: "told" });
    expect((await record({ atoms: [{ claim: "Typed.", mode: "fact", said_by: "user" }] })).text).toMatch(/said_by: is set by rhizome/);
    expect(count("atoms")).toBe(1);
  });

  it("gives a claim the person repeats their trust, and the reason in it stays an agent's", async () => {
    const claim = { claim: "The user prefers deploys on Friday.", mode: "preference", holder: "user", frame: { subject: "user", predicate: "prefers", object: "Friday deploys" }, valence: 1 };
    const saved = async (atom: object, sessionId: string, text: string) => (await mo.recordAtoms(client, { atoms: [atom], scope: "profile", sessionId, transcript: { text } })) as { atoms: { id: string }[]; episode: string };
    const [first] = (await saved({ ...claim, rationale: "Mondays carry more risk" }, "s1", "assistant: Friday, Mondays carry more risk")).atoms;
    expect((await record({ atoms: [{ ...claim, said_by_user: true }] })).atoms[0]).toMatchObject({ id: first!.id, outcome: "same" });
    expect(all("SELECT trust FROM atoms").map((a) => a.trust)).toEqual(["user_explicit"]);
    const { items } = await mo.recall(client, { query: "deploys on Friday", scopes: ["profile"] });
    expect(items[0]?.content).toContain("why, says an agent: Mondays carry more risk");
    // Their own reason takes the place, and the agent's stays beside it.
    const { episode } = await saved({ ...claim, rationale: "Mondays are too busy", said_by_user: true }, "s2", "user: Fridays, Mondays are too busy");
    expect((await mo.recall(client, { query: "deploys on Friday", scopes: ["profile"] })).items.map((i) => i.content).join()).toContain("why: Mondays are too busy");
    const reasons = () => all("SELECT field, text FROM atom_values WHERE field LIKE '%rationale' OR field = 'reasons_by' ORDER BY field").map((v) => `${v.field}: ${v.text}`);
    expect(reasons()).toEqual(["agent_rationale: Mondays carry more risk", "rationale: Mondays are too busy"]);
    expect((await mo.chainVerify(web)).problems).toEqual([]);
    // It goes with the conversation they said it in.
    await mo.forget(client, episode);
    expect(reasons()).toEqual(["rationale: Mondays carry more risk", "reasons_by: agent"]);
    expect((await mo.chainVerify(web)).problems).toEqual([]);
    // What an agent concludes later does not replace what the person confirmed.
    now += 86_400_000;
    const guess = { ...claim, claim: "The user avoids deploys on Friday.", valence: -1 };
    expect((await record({ atoms: [guess] })).atoms[0]).toMatchObject({ outcome: "contradiction", others: [first!.id] });
  });

  it("keeps a reason an agent hands back the agent's, and forgets reasons with their conversation", async () => {
    const claim = { claim: "The user prefers deploys on Friday.", mode: "preference", holder: "user" };
    const saved = async (atom: object, sessionId: string, text: string) => (await mo.recordAtoms(client, { atoms: [{ ...claim, ...atom }], scope: "profile", sessionId, transcript: { text } })) as { episode: string };
    const reasons = () => all("SELECT field, text FROM atom_values WHERE field LIKE '%rationale' OR field = 'reasons_by' ORDER BY field").map((v) => `${v.field}: ${v.text}`);
    const { episode } = await saved({ rationale: "Mondays carry more risk" }, "s1", "assistant: Mondays carry more risk");
    await record({ atoms: [{ ...claim, said_by_user: true }] });
    await record({ atoms: [{ ...claim, said_by_user: true, rationale: "Mondays carry more risk" }] });
    expect(reasons()).toEqual(["rationale: Mondays carry more risk", "reasons_by: agent"]);
    await saved({ rationale: "Mondays are too busy", said_by_user: true }, "s2", "user: Mondays are too busy");
    await record({ atoms: [{ ...claim, said_by_user: true, rationale: "Mondays carry more risk" }] });
    await mo.forget(client, episode);
    expect(reasons()).toEqual(["rationale: Mondays are too busy"]);
    expect((await mo.chainVerify(web)).problems).toEqual([]);
  });

  it("tells the person's newest reason by when it was said, and the one before it once that is forgotten", async () => {
    const claim = { claim: "The user prefers deploys on Friday.", mode: "preference", holder: "user", said_by_user: true };
    const saved = async (rationale: string, occurred_at: string, sessionId: string) =>
      ((await mo.recordAtoms(client, { atoms: [{ ...claim, rationale, time: { occurred_at } }], scope: "profile", sessionId, transcript: { text: `user: ${rationale}` } })) as { episode: string }).episode;
    const reasons = () => all("SELECT field, text FROM atom_values WHERE field LIKE '%rationale' ORDER BY field, pos").map((v) => `${v.field}: ${v.text}`);
    const first = await saved("Mondays are too busy", "2026-03-01", "s1");
    const newer = await saved("The team is complete", "2026-05-01", "s2");
    // Read late, said before the newest.
    await saved("Customers are quiet", "2026-04-01", "s3");
    expect(reasons()).toEqual(["earlier_rationale: Mondays are too busy", "earlier_rationale: Customers are quiet", "rationale: The team is complete"]);
    // The same reason from a second conversation survives the first one.
    const again = await saved("The team is complete", "2026-05-02", "s4");
    await mo.forget(client, first);
    await mo.forget(client, newer);
    expect(reasons()).toEqual(["earlier_rationale: Customers are quiet", "rationale: The team is complete"]);
    // Handed back without a conversation it is no source of its own.
    await record({ atoms: [{ ...claim, rationale: "The team is complete" }] });
    await mo.forget(client, again);
    expect(reasons()).toEqual(["rationale: Customers are quiet"]);
    expect((await mo.recall(client, { query: "deploys on Friday", scopes: ["profile"] })).items.map((i) => i.content).join()).toContain("why: Customers are quiet");
    expect((await mo.chainVerify(web)).problems).toEqual([]);
  });

  it("writes only where the connection may, and links only to what it may read", async () => {
    const other: Client = { ...client, id: "c2", agent: "other", name: "Other", grants: { read: ["profile"], write: ["profile"] } };
    const [hidden] = (await record({ project: "site", atoms: [{ claim: "Internal.", mode: "fact" }] })).atoms;
    expect((await record({ project: "site", atoms: [{ claim: "Mine.", mode: "fact" }] }, other)).text).toMatch(/may not write to project:site/);
    expect((await record({ atoms: [{ claim: "Mine.", mode: "fact", links: [{ to: hidden!.id, rel: "source" }] }] }, other)).text).toMatch(/nothing found under/);
    expect(await mo.forget(other, hidden!.id)).toEqual({ deleted: 0 });
    expect(count("atoms")).toBe(1);
  });

  it("keeps what work in a walled project shows inside the wall", async () => {
    mo.setWall(client, "acme", ["project:acme"]);
    const r = await record({ project: "acme", atoms: [{ claim: "The budget is 60,000 euros.", mode: "fact", scope: "profile" }] });
    expect(r.atoms[0]!.scope).toBe("project:acme");
    expect(r.walled).toEqual(["profile"]);
    // The project can also stand in the atom alone.
    const named = await record({ atoms: [{ claim: "The deadline is in May.", mode: "fact", context: { project: "Acme" } }] });
    expect(named.atoms[0]!.scope).toBe("project:acme");
  });

  it("lets the person release what a wall kept, and settles it where it goes", async () => {
    mo.setWall(client, "acme", ["project:acme"]);
    const away = (claim: string, extra = {}) => ({ claim, mode: "preference", said_by_user: true, scope: "profile", ...extra });
    const frame = { subject: "user", predicate: "likes", object: "tabs" };
    const [known] = (await record({ atoms: [likes(1, { claim: "The user likes tabs." }), away("The user likes tea.")] })).atoms;
    now += 86_400_000;
    const kept = (await record({ project: "acme", atoms: [away("The user has had enough of tabs.", { frame, valence: -1 }), away("The user likes tea."), away("Not for others.")] })).atoms;
    const held = mo.listHeld(web);
    expect(held.map((h) => [h.itemId, h.from, h.to, h.kind])).toEqual(kept.map((k) => [k.id, "project:acme", "profile", "preference"]));

    await mo.decideHeld(web, held[0]!.id, "release");
    await mo.decideHeld(web, held[1]!.id, "release");
    await mo.decideHeld(web, held[2]!.id, "dismiss");
    const row = (id: string) => ({ ...all(`SELECT scope, state, superseded_by FROM atoms WHERE id = '${id}'`)[0] });
    expect(row(kept[0]!.id)).toEqual({ scope: "profile", state: "active", superseded_by: null });
    expect(row(known!.id)).toMatchObject({ state: "superseded", superseded_by: kept[0]!.id });
    // The profile already said so: one of the two stands.
    expect(row(kept[1]!.id)).toMatchObject({ scope: "profile", state: "superseded" });
    expect(row(kept[2]!.id)).toMatchObject({ scope: "project:acme", state: "active" });
    expect(mo.listHeld(web)).toEqual([]);
  });

  it("logs, chains and exports atoms like notes", async () => {
    const [a] = (await record({ conversation: "s1", atoms: [likes(1, { quantity: 0.1, artefacts: [{ type: "pr", id: "#7" }] })] })).atoms;
    now += 86_400_000;
    const [b] = (await record({ atoms: [likes(-1, { links: [{ to: a!.id, rel: "refines" }] }), { claim: "Scratch.", mode: "thought", scope: "private" }] })).atoms;
    const touches = (id: string) => all(`SELECT kind, session, via FROM touches WHERE item_id = '${id}' ORDER BY seq`).map((t) => ({ ...t }));
    expect(touches(a!.id)).toEqual([{ kind: "write", session: "s1", via: "agent" }, { kind: "update", session: null, via: "superseded" }]);
    expect(await mo.chainVerify(web)).toMatchObject({ ok: true, rows: 3, pending: 0 });
    db.exec("UPDATE atom_values SET num = 0.2 WHERE field = 'quantity'");
    expect((await mo.chainVerify(web)).problems).toEqual([`atom:${a!.id}: the row was changed outside the chain`]);

    const other: Client = { ...client, id: "c2", agent: "cursor" };
    const page = (await mo.exportSection(other, "atoms")) as unknown as { atoms: { id: string; links: unknown[] }[]; registries: unknown[] };
    expect(page.atoms.map((x) => x.id)).toEqual([a!.id, b!.id]);
    expect(page.atoms[0]).toMatchObject({ state: "superseded", fields: { object: ["tabs"], quantity: [0.2], artefacts: [{ type: "pr", id: "#7" }] } });
    expect(page.atoms[1]!.links).toEqual([{ to: a!.id, rel: "refines", setBy: "agent" }]);
    expect(page.registries).toHaveLength(1);

    await mo.forget(client, a!.id);
    expect(touches(a!.id)).toEqual([]);
    expect(all(`SELECT op FROM chain WHERE ref = 'atom:${a!.id}' ORDER BY seq`).map((r) => r.op)).toEqual(["add", "change", "delete"]);
  });

  it("forgets atoms with the note or conversation they came from, unless another one says so too", async () => {
    const note = await mo.addNote(client, { scope: "profile", content: "Is allergic to nuts." });
    await record({ atoms: [{ claim: "The user is allergic to nuts.", mode: "fact", links: [{ to: note.id, rel: "source" }] }] });
    await mo.forget(client, note.id);
    expect(count("atoms") + count("vocab")).toBe(0);

    const say = async (sessionId: string) => {
      const res = await mo.recordAtoms(client, { atoms: [likes(1)], scope: "profile", sessionId, transcript: { text: "user: tabs please" } });
      return res.ok ? res.episode! : "";
    };
    const [first, second] = [await say("s1"), await say("s2")];
    await mo.forget(client, first);
    expect(count("atoms")).toBe(1);
    await mo.forget(client, second);
    expect(count("atoms") + count("vocab") + count("atom_links")).toBe(0);
  });

  it("forgets an atom with its names, core, links and vectors, and brings back what it replaced", async () => {
    const [old] = (await record({ atoms: [likes(1)] })).atoms;
    now += 86_400_000;
    const [next] = (await record({ atoms: [likes(-1, { context: { place: "Lisbon" }, links: [{ to: old!.id, rel: "refines" }] })] })).atoms;
    for (let i = 0; i < 3; i++) {
      now += 5_000;
      await mo.alarm();
    }
    expect(count("atom_vectors")).toBe(2);
    expect(await mo.forget(client, next!.id)).toEqual({ deleted: 1 });
    expect({ ...all("SELECT id, state, superseded_by, valid_to FROM atoms")[0] }).toEqual({ id: old!.id, state: "active", superseded_by: null, valid_to: null });
    expect(all("SELECT pole, flips FROM cores").map((c) => ({ ...c }))).toEqual([{ pole: "+", flips: 0 }]);
    expect(all("SELECT text FROM vocab WHERE text = 'Lisbon'")).toEqual([]);
    await mo.forget(client, old!.id);
    for (const t of ["atoms", "atom_values", "atom_links", "atom_vectors", "cores", "core_flips", "vocab", "contexts"]) expect([t, count(t)]).toEqual([t, 0]);
  });
});

describe("POST /v1/memory/atoms", () => {
  let key: string;
  async function setup(extra?: Record<string, unknown>) {
    const fake = memory(extra);
    control.db.exec("INSERT INTO users (id, name, created_at) VALUES ('u1', 'Person', 0)");
    env = { ...env, MEMORY: { idFromName: (n: string) => n, get: () => mo } };
    key = (await createClient(env as never, { userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic" })).apiKey;
    return fake;
  }
  const post = (body: unknown) =>
    worker.fetch(
      new Request("https://memory.example.com/v1/memory/atoms", { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } }),
      env as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );

  it("is on by default, and ATOMS=off turns it off, with the tool", async () => {
    await setup({});
    expect((await post({ atoms: [{ claim: "A.", mode: "fact" }] })).status).toBe(201);
    env = { ...env, ATOMS: "off" };
    expect((await post({ atoms: [{ claim: "A.", mode: "fact" }] })).status).toBe(404);
    expect((await rpc("tools/list", {}, {})).result.tools!.map((t) => t.name)).not.toContain("record");
    expect((await rpc("tools/list", {})).result.tools!.map((t) => t.name)).toContain("record");
  });

  it("keeps the conversation as the source, and forgetting it takes the atoms along, with no model", async () => {
    const fake = await setup({ ATOMS: "on", MODELS: "off" });
    const res = await post({
      project: "site",
      session: { id: "s1", agent: "claude-code", model: "some-model" },
      context: { machine: "laptop", repo: "example/site" },
      transcript: { messages: [{ role: "user", content: "Use tabs please." }, { role: "assistant", content: "Done." }] },
      atoms: [likes(1)],
    });
    expect(res.status).toBe(201);
    const { episode, atoms } = (await res.json()) as { episode: string; atoms: { id: string }[] };
    expect({ ...all("SELECT id, episode_id, machine, session FROM atoms")[0] }).toEqual({ id: atoms[0]!.id, episode_id: episode, machine: "laptop", session: "s1" });
    await mo.alarm();
    await mo.forget(client, episode);
    expect(count("atoms") + count("vocab")).toBe(0);
    expect(fake.calls).toEqual([]);
  });

  it("answers 400 with every problem", async () => {
    await setup();
    const res = await post({ atoms: [{ claim: "", mode: "fact" }, { claim: "B.", mode: "nope" }] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: { atom: number }[] }).errors.map((e) => e.atom)).toEqual([0, 1]);
    expect((await post({ atoms: "x" })).status).toBe(400);
    expect((await post({ atoms: [{ claim: "B.", mode: "fact" }], context: { branch: "x" } })).status).toBe(400);
  });
});
