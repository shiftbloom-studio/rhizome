// SPDX-License-Identifier: MIT
// Dreaming relates atoms: only links are added, each can be taken back, the person is asked where it
// would overrule them, forgetting leaves nothing behind, and only a dreamer is ever asked to think.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { planRelations, RELATE_PROMPT, spelled, type Claim } from "../src/atom-relations";
import { MemoryObject } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { ask, examined, thinker, world, type World } from "./support/dreamers";

let now = Date.UTC(2026, 11, 20, 9);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const agent: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const web: Client = { ...agent, id: "web:u1", agent: "web", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };
const HOUR = 3_600_000;

let w: World;
let mo: MemoryObject;
const start = (env: Record<string, string> = {}) => {
  now = Date.UTC(2026, 11, 20, 9);
  w = world(() => "{}", { ATOMS: "on", DREAMING: "on", EXTRACTION: "off", ...env });
  w.env.CONTROL_DB = fakeD1().binding;
  mo = w.mo;
};
const all = (sql: string, ...args: never[]) => w.db.prepare(sql).all(...args) as Record<string, unknown>[];
const links = () => all("SELECT src, dst, rel, set_by FROM atom_links WHERE rel != 'source' ORDER BY rel, src, dst");
const atoms = () => all("SELECT id, claim, mode, holder, trust, pole, state, confirmations, core_id, superseded_by, valid_to FROM atoms ORDER BY seq");
const cores = () => all("SELECT * FROM cores ORDER BY id");

async function write(atom: Record<string, unknown>, session: string, project?: string): Promise<string> {
  const out = await mo.recordAtoms(agent, { atoms: [atom], sessionId: session, scope: project ? `project:${project}` : "profile", ...(project ? { project } : {}) });
  if (!out.ok) throw new Error(JSON.stringify(out.errors));
  now += 60_000;
  return out.atoms[0]!.id;
}
/** Hours later, with nobody there: the alarm runs until it has nothing to do. */
async function dream(): Promise<void> {
  now += HOUR;
  for (let i = 0; i < 6; i++) {
    await mo.alarm();
    now += 2_000;
  }
}
const deploys = (claim: string, object: string, extra: Record<string, unknown> = {}) => ({ claim, mode: "preference", holder: "agent", frame: { subject: "deploy script", predicate: "prefers", object }, ...extra });

describe("without a model", () => {
  beforeEach(() => start());

  it("links what the frames show under other spellings, and changes nothing else", async () => {
    const first = await write(deploys("The deploy script prefers Node.js.", "Node.js", { valence: 1 }), "s1");
    const more = await write(deploys("The deploy script prefers Node.js on the build server.", "nodejs", { valence: 1 }), "s2");
    const against = await write({ ...deploys("The deploy script avoids Node.js.", "node-js", { valence: -1 }), frame: { subject: "deploy-script", predicate: "prefers", object: "node-js" } }, "s3");
    const before = [atoms(), cores()];
    await mo.alarm();
    expect(links()).toEqual([]); // somebody was here a minute ago
    await dream();
    expect(links()).toEqual(
      [
        { src: against, dst: first, rel: "contradicts", set_by: "dreaming" },
        { src: against, dst: more, rel: "contradicts", set_by: "dreaming" },
        { src: more, dst: first, rel: "refines", set_by: "dreaming" },
      ].map((l) => expect.objectContaining(l)),
    );
    expect([atoms(), cores()]).toEqual(before);
    expect(mo.dreams(web).map((c) => [c.action, c.relation, c.before, c.can_undo])).toContainEqual(["relate", "refines", "The deploy script prefers Node.js on the build server.", true]);
    expect(w.chats()).toBe(0);
  });

  it("does not make a link again that was taken back", async () => {
    await write(deploys("The deploy script prefers Node.js.", "Node.js"), "s1");
    await write(deploys("The deploy script prefers Node.js on the build server.", "nodejs"), "s2");
    await dream();
    const [row] = mo.dreams(web);
    expect(await mo.undoDream(web, row!.seq)).toEqual({ undone: true });
    expect(links()).toEqual([]);
    w.db.exec("DELETE FROM meta WHERE key = 'relate_state'");
    await dream();
    expect(links()).toEqual([]);
  });

  it("asks before it calls something the person said contradicted", async () => {
    await write({ claim: "The user likes dark mode.", mode: "preference", said_by_user: true, frame: { subject: "user", predicate: "likes", object: "dark mode" }, valence: 1 }, "s1");
    await write({ claim: "The user dislikes dark mode.", mode: "preference", holder: "user", frame: { subject: "user", predicate: "likes", object: "dark-mode" }, valence: -1 }, "s2");
    await dream();
    expect(links()).toEqual([]);
    const [question] = mo.questions(web);
    expect(question).toMatchObject({ action: "relate", relation: "contradicts", can_answer: true });
    expect(await mo.answerDream(web, question!.seq, true)).toMatchObject({ answered: true });
    expect(links()).toMatchObject([{ rel: "contradicts", set_by: "dreaming" }]);
    expect(atoms().map((a) => a.state)).toEqual(["active", "active"]);
  });

  it("links a reason that is a claim of its own, but not an agent's reason for what the person said", async () => {
    const reason = await write({ claim: "Mondays are too busy for deploys.", mode: "observation" }, "s1");
    const decision = { claim: "The shop deploys on Fridays.", mode: "decision", holder: "user", rationale: "Mondays are too busy for deploys" };
    const id = await write(decision, "s2");
    await dream();
    expect(links()).toMatchObject([{ src: reason, dst: id, rel: "supports" }]);

    start();
    await write({ claim: "Mondays are too busy for deploys.", mode: "observation" }, "s1");
    await write(decision, "s2");
    await write({ claim: decision.claim, mode: "decision", said_by_user: true }, "s3");
    await dream();
    expect(links()).toEqual([]);
  });

  it("stays inside one scope, and forgetting an atom takes its links and journal rows along", async () => {
    const first = await write(deploys("The deploy script prefers Node.js.", "Node.js"), "s1", "shop");
    await write(deploys("The deploy script prefers Node.js on the build server.", "nodejs"), "s2", "blog");
    await dream();
    expect(links()).toEqual([]);
    await write(deploys("The deploy script prefers Node.js on the build server.", "nodejs"), "s3", "shop");
    await dream();
    expect(links()).toHaveLength(1);
    await mo.forget(web, first);
    expect(links()).toEqual([]);
    expect(all("SELECT * FROM dream_changes")).toEqual([]);
  });

  it("takes the links and journal rows of an atom away when its note is moved, and when the move is taken back", async () => {
    const noted = () =>
      mo.addNote(web, { content: "The deploy script prefers Node.js.", kind: "preference", scope: "project:shop", trust: "agent_inference", atom: { mode: "preference", holder: "agent", frame: { subject: "deploy script", predicate: "prefers", object: "Node.js" } } } as never) as Promise<{ id: string }>;
    const more = deploys("The deploy script prefers Node.js on the build server.", "nodejs");
    const related = () => all("SELECT scope FROM dream_changes WHERE action = 'relate'");
    const { id } = await noted();
    now += 60_000;
    await write(more, "s1", "shop");
    await dream();
    expect([links().length, related()]).toEqual([1, [{ scope: "project:shop" }]]);
    const moved = (await mo.moveToProfile(web, id)) as { change: number };
    expect([links(), related()]).toEqual([[], []]);
    await write(more, "s2");
    await dream();
    expect([links().length, related()]).toEqual([1, [{ scope: "profile" }]]);
    await mo.undoDream(web, moved.change);
    expect([links(), related()]).toEqual([[], []]);
  });

  it("does nothing with DREAMING=off", async () => {
    start({ DREAMING: "off" });
    await write(deploys("The deploy script prefers Node.js.", "Node.js"), "s1");
    await write(deploys("The deploy script prefers Node.js on the build server.", "nodejs"), "s2");
    await dream();
    expect(links()).toEqual([]);
  });
});

describe("with a dreamer", () => {
  const expired = { claim: "The login on the laptop had expired.", mode: "event" };
  const failed = { claim: "The deploy from the laptop failed.", mode: "event" };

  it("asks the dreamer only, links what it answers, and drops the question when a claim is forgotten", async () => {
    start({ DREAMERS: "on" });
    // Every text is close to every other here.
    const run = (w.env.AI as { run: (m: string, i: { text?: string[] }) => Promise<unknown> }).run;
    (w.env.AI as { run: unknown }).run = async (m: string, i: { text?: string[] }) => (i.text ? { data: i.text.map(() => [1, 0.5, 0.2]) } : run(m, i));
    const cause = await write(expired, "s1");
    const effect = await write(failed, "s1");
    await dream();
    expect(w.chats()).toBe(0);
    examined(w.db);
    const [t] = (await mo.exchange(thinker, ask())).thoughts;
    expect(t).toMatchObject({ class: "dream", system: RELATE_PROMPT });
    const at = (claim: string) => t!.user.split("\n").findIndex((l) => l.endsWith(claim));
    const text = JSON.stringify({ links: [{ from: at(failed.claim), to: at(expired.claim), rel: "because", why: "Without a login it could not deploy." }] });
    await mo.exchange(thinker, ask({ results: [{ id: t!.id, text }], want: 0 }));
    expect(links()).toMatchObject([{ src: effect, dst: cause, rel: "because", set_by: "dreaming" }]);

    w.db.exec("DELETE FROM meta WHERE key = 'relate_state'");
    const [again] = (await mo.exchange(thinker, ask())).thoughts;
    expect(again!.user).toContain(expired.claim);
    await mo.forget(web, cause);
    expect(all("SELECT * FROM thoughts")).toEqual([]);
    now += 48 * HOUR;
    for (let i = 0; i < 4; i++) await mo.alarm();
    expect(w.chats()).toBe(0);
  });

  it("lets the other groups go first when one gets no answer, and asks about it again a day later", async () => {
    start({ DREAMERS: "on" });
    const run = (w.env.AI as { run: (m: string, i: { text?: string[] }) => Promise<unknown> }).run;
    (w.env.AI as { run: unknown }).run = async (m: string, i: { text?: string[] }) => (i.text ? { data: i.text.map(() => [1, 0.5, 0.2]) } : run(m, i));
    for (const project of ["shop", "blog"]) {
      await write({ ...expired, claim: `The login of the ${project} had expired.` }, project, project);
      await write({ ...failed, claim: `The deploy of the ${project} failed.` }, project, project);
    }
    await dream();
    examined(w.db);
    const next = async (results: unknown[] = []) => (await mo.exchange(thinker, ask({ results: results as never }))).thoughts[0];
    const first = await next();
    expect(first!.user).toContain("shop");
    expect(await next([{ id: first!.id, error: "too hard" }])).toBeUndefined(); // the alarm takes it from here
    now += 2_000;
    await mo.alarm();
    const second = await next();
    expect(second!.user).toContain("blog");
    expect(await next([{ id: second!.id, text: '{"links":[]}' }])).toBeUndefined();
    now += 25 * HOUR;
    expect((await next())!.user).toContain("shop");
    expect(w.chats()).toBe(0);
  });

  it("holds an answer against its guards", () => {
    const claim = (id: string, over: Partial<Claim> = {}): Claim => ({ id, seq: 1, scope: "profile", claim: `Claim ${id}.`, mode: "fact", holder: "user", trust: "agent_inference", pole: null, at: 0, validTo: null, session: null, client: "c1", recordedAt: 0, producer: "agent", ...over });
    const claims = [claim("a"), claim("b", { at: 9 * 86_400_000 }), claim("c", { trust: "user_explicit" }), claim("d", { mode: "event" }), claim("e", { claim: "It costs 5 euros." }), claim("f", { claim: "It costs 7 euros." })];
    const plan = planRelations(
      {
        links: [
          { from: 0, to: 1, rel: "because", why: "The cause came later." },
          { from: 0, to: 3, rel: "contradicts", why: "One of them only happened." },
          { from: 4, to: 5, rel: "same_as", why: "Other numbers." },
          { from: 0, to: 9, rel: "supports", why: "There is no such claim." },
          { from: 0, to: 2, rel: "supports", why: "A reason for what the person said." },
          { from: 2, to: 0, rel: "led_to", why: "The same pair again." },
        ],
      },
      claims,
    );
    expect(plan.rejected).toBe(5);
    expect(plan.links).toMatchObject([{ from: "a", to: "c", rel: "supports", ask: expect.any(String) as string }]);
  });
});

it("tells spellings apart from other names", () => {
  expect(spelled("Deploy-script")).toBe(spelled("deploy script"));
  expect(spelled("1.5")).not.toBe(spelled("15"));
  expect(spelled("C++")).not.toBe(spelled("C#"));
});
