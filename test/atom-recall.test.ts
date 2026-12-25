// SPDX-License-Identifier: MIT
// Recall, get_context and the ledger with atoms: what an agent is given, and what must never reach it.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryObject, type RecallInput } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { fakeEnv, fakeState } from "./support/fake-do";

const DAY = 86_400_000;
let now = 0;
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const client: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const web: Client = { ...client, id: "web:u1", agent: "web", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };
const track = (conversation: string) => ({ conversation });

let mo: MemoryObject;
let db: ReturnType<typeof fakeState>["db"];
let env: Record<string, unknown>;
const record = async (atom: Record<string, unknown>, more: { scope?: string; project?: string; sessionId?: string; conversation?: string } = {}) => {
  const res = await mo.recordAtoms(client, { atoms: [atom], scope: more.scope ?? "profile", project: more.project, sessionId: more.sessionId, ...(more.conversation ? { track: track(more.conversation) } : {}) });
  if (!res.ok) throw new Error(JSON.stringify(res.errors));
  return res.atoms[0]!;
};
const recall = (query: string, more: Partial<RecallInput> = {}) => mo.recall(client, { query, scopes: ["profile"], ...more });
const ids = async (query: string, more: Partial<RecallInput> = {}) => (await recall(query, more)).items.map((i) => i.id);
const tabs = (valence: number) => ({ claim: valence > 0 ? "The user likes tabs." : "The user is done with tabs.", mode: "preference", said_by_user: true, frame: { subject: "user", predicate: "likes", object: "tabs" }, valence });
async function background() {
  for (let i = 0; i < 3; i++) {
    now += 5_000;
    await mo.alarm();
  }
}

describe("atoms in recall", () => {
  beforeEach(() => {
    now = Date.UTC(2026, 11, 20, 9);
    const s = fakeState();
    db = s.db;
    env = { ...fakeEnv(() => JSON.stringify({ facts: [], entities: [] })).env, CONTROL_DB: fakeD1().binding, EXTRACTION: "off", DREAMING: "off", LEDGER: "on", ATOMS: "on" };
    mo = new MemoryObject(s.state as never, env as never);
  });

  it("finds an atom by its words, its meaning and its names, and says what the fields add", async () => {
    const a = await record({ claim: "The deploy stopped halfway.", mode: "event", outcome: "failure", rationale: "expired login", context: { machine: "laptop", tool: ["wrangler"] } });
    await background();
    const [hit] = (await recall("deploy halfway")).items;
    expect(hit).toMatchObject({ id: a.id, kind: "atom", noteKind: "event", claim: "The deploy stopped halfway.", content: "The deploy stopped halfway. (outcome: failure; why: expired login)" });
    // A scope that holds nothing but atoms is known, so whoever reads every scope finds them.
    expect(mo.scopes(web)).toEqual(["profile"]);
    expect((await recall("what broke with wrangler?")).items[0]?.content).toContain("tool: wrangler");
    expect(await ids("deploy", { features: ["turns"] })).toEqual([]);
    env.ATOMS = "off";
    expect(await ids("deploy halfway")).toEqual([]);
  });

  it("takes no candidate place from notes, and tells the same words once", async () => {
    const note = await mo.addNote(client, { scope: "profile", content: "Releases happen on Friday.", trust: "user_explicit" });
    const twin = await record({ claim: "Releases happen on friday", mode: "fact" });
    const other = await record({ claim: "Releases need two reviewers.", mode: "rule" });
    const got = await ids("releases");
    expect(got).toEqual(expect.arrayContaining([note.id, other.id]));
    expect(got).not.toContain(twin.id);
    // Notes leave the subject out. The opposite is not the same.
    const short = await mo.addNote(client, { scope: "profile", content: "Likes tabs.", trust: "user_explicit" });
    const [likes, done] = [await record(tabs(1)), await mo.addNote(client, { scope: "profile", content: "No longer likes tabs.", trust: "user_explicit" })];
    const told = await ids("tabs");
    expect(told).toEqual(expect.arrayContaining([likes.id, done.id]));
    expect(told).not.toContain(short.id);
    expect(mo.context(client, ["profile"], 2000).notes.map((n) => n.id)).not.toContain(likes.id);
    expect(mo.context(client, ["profile"], 2000).notes.map((n) => n.id)).toContain(short.id);
  });

  it("does not let a tool's text put what an agent said in dispute", async () => {
    const says = (claim: string, valence: number, more = {}) => record({ claim, mode: "preference", holder: "agent", frame: { subject: "shop", predicate: "prefers", object: "tabs" }, valence, ...more });
    const own = await says("The shop prefers tabs.", 1);
    const page = await says("The shop avoids tabs.", -1, { source_kind: "read" });
    const status = new Map((await recall("shop tabs")).items.map((i) => [i.id, i.status]));
    expect([status.get(own.id), status.get(page.id)]).toEqual(["active", "disputed"]);
    const agents = await says("The shop dislikes tabs.", -1);
    expect(agents.outcome).toBe("update");
  });

  it("answers for a past day with what held then", async () => {
    const old = await record(tabs(1));
    now += 10 * DAY;
    const next = await record(tabs(-1));
    now += DAY;
    expect(await ids("tabs")).toEqual([next.id]);
    expect(await ids("tabs", { asOf: now - 5 * DAY })).toEqual([old.id]);
    expect(await ids("tabs", { asOf: now - 30 * DAY })).toEqual([]);
  });

  it("keeps other scopes and walls out, also as a dispute, a link or a detail", async () => {
    mo.setWall(web, "acme", ["project:acme"]);
    const secret = await record({ claim: "Acme pays 60,000 euros for tabs.", mode: "fact" }, { project: "acme", scope: "project:acme" });
    const open = await record({ claim: "The office has tabs.", mode: "fact" });
    db.prepare("INSERT INTO atom_links (src, dst, rel, set_by, created_at) VALUES (?, ?, 'contradicts', 'server', 0)").run(secret.id, open.id);
    const own = await recall("tabs");
    expect(own.items.map((i) => [i.id, i.status])).toEqual([[open.id, "active"]]);
    // Not named, so the wall keeps it out although the connection may read the project.
    expect(await ids("tabs", { scopes: ["profile", "project:acme"], named: [], track: track("s1") })).toEqual([open.id]);
    // Given in one conversation, what it writes stays inside.
    expect(await ids("tabs", { scopes: ["project:acme"], named: ["project:acme"], track: track("s2") })).toEqual([secret.id]);
    expect((await record({ claim: "They pay well.", mode: "opinion" }, { conversation: "s2" })).scope).toBe("project:acme");

    const narrow: Client = { ...client, id: "c9", grants: { read: ["profile"], write: ["profile"] } };
    expect(await mo.detail(narrow, secret.id)).toBeNull();
    expect(JSON.stringify(await mo.detail(narrow, open.id))).not.toContain(secret.id);
    expect(JSON.stringify(await mo.detail(web, open.id))).toContain(secret.id);
  });

  it("tells a connector once when an atom it was given changed or was deleted", async () => {
    const old = await record(tabs(1));
    const gone = await record({ claim: "The user has a tabby cat.", mode: "fact" });
    await recall("tabs tabby", { track: track("s1") });
    now += DAY;
    const next = await record(tabs(-1));
    await mo.forget(client, gone.id);
    const told = (await recall("anything", { track: track("s2") })).corrections!.join("\n");
    expect(told).toContain(`it is: "The user is done with tabs." [${next.id}]`);
    expect(told).toContain(gone.id);
    expect(told).not.toContain("cat");
    expect((await recall("anything", { track: track("s2") })).corrections).toBeUndefined();
    expect(old.id).not.toBe(next.id);
  });

  it("knows when an agent only hands back what it was given", async () => {
    const a = await record({ ...tabs(1), said_by_user: false, holder: "user" }, { sessionId: "s1" });
    await recall("tabs", { track: track("s2") });
    const confirmations = () => Number(db.prepare("SELECT confirmations AS n FROM atoms WHERE id = ?").get(a.id)!.n);
    await record({ ...tabs(1), said_by_user: false, holder: "user" }, { sessionId: "s2" });
    expect(confirmations()).toBe(1);
    now += DAY;
    await record({ ...tabs(1), said_by_user: false, holder: "user" }, { sessionId: "s3" });
    expect(confirmations()).toBe(2);
    const echo = await record({ claim: "The user likes tabs a lot.", mode: "preference", holder: "user", frame: { subject: "user", predicate: "likes", object: "tabs" }, valence: 2 }, { sessionId: "s2" });
    const fresh = await record({ claim: "The user really likes tabs.", mode: "preference", holder: "user", frame: { subject: "user", predicate: "likes", object: "tabs" }, valence: 2 }, { sessionId: "s4" });
    expect(db.prepare("SELECT src, dst FROM atom_links WHERE rel = 'depends_on'").all().map((r) => ({ ...r }))).toEqual([{ src: echo.id, dst: a.id }]);
    expect(fresh.outcome).toBe("new");
    // Given under the handle rhizome minted, handed back by a hook that only knows its own session id.
    now += DAY;
    expect(mo.context(client, ["profile"], 1500, { track: {} }).notes.map((n) => n.id)).toContain(a.id);
    now += 60_000;
    await record({ ...tabs(1), said_by_user: false, holder: "user" }, { sessionId: "s5" });
    expect(confirmations()).toBe(2);
  });

  it("puts standing atoms into get_context, and nothing that is over, confidential or only happened", async () => {
    const note = await mo.addNote(client, { scope: "profile", content: "Prefers short replies.", trust: "agent_inference" });
    const rule = await record({ claim: "Never push to main.", mode: "rule", said_by_user: true });
    await record({ claim: "The build broke.", mode: "event" });
    await record({ claim: "The user plans to move.", mode: "plan", status: "done" });
    await record({ claim: "The user earns well.", mode: "fact", sensitivity: "confidential" });
    await record({ claim: "The user lived in Lisbon.", mode: "fact", time: { valid_from: "2020", valid_to: "2024" } });
    await record({ claim: "Only for this agent.", mode: "rule", scope: "private" });
    const res = mo.context(client, ["profile"], 1500, { track: track("s1") });
    expect(res.notes.map((n) => n.id)).toEqual([rule.id, note.id]);
    expect(res.text).toMatch(/- \[profile, rule, user_explicit, \d{4}-\d\d-\d\d\] Never push to main\./);
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM touches WHERE item_id = ? AND kind = 'read' AND via = 'context'").get(rule.id)!.n)).toBe(1);
  });
});
