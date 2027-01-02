// SPDX-License-Identifier: MIT
// Interim notes, such as the state of a release, a block or an order for one task: for a while they are
// handed out like any other, then only to who asks about their time. Dreaming asks the person about none.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeVector } from "../src/intel";
import { holdsFor, INTERIM_DAYS, LOG_DAYS, markInterim } from "../src/interim";
import { MemoryObject, type NoteInput } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { ask, examined, thinker, world } from "./support/dreamers";
import { embedText, fakeEnv, fakeState } from "./support/fake-do";

const DAY = 86_400_000;
const START = Date.parse("2027-01-04T09:00:00Z");
let now = START;
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const agent: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const person: Client = { ...agent, id: "web:u1", name: "Explorer", agent: "web", provider: "user" };
const scope = "project:atlas";
const STUCK = "The release pipeline of atlas is stuck because the runners are still blocked.";
const LASTS = "The release pipeline of atlas runs on the runners in Falkenstein.";

let s: ReturnType<typeof fakeState>;
let env: Record<string, unknown>;
let mo: MemoryObject;

const write = async (content: string, more: Partial<NoteInput> = {}, by = agent) => (await mo.addNote(by, { scope, content, kind: "fact", trust: "user_explicit", ...more })).id;
const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) {
    now += 1_000;
    await mo.alarm();
  }
};
const recall = async (more: object = {}) => (await mo.recall(agent, { query: "How is the release pipeline of atlas, are the runners blocked?", scopes: [scope], ...more })).items.map((i) => i.content);
const given = () => mo.context(agent, [scope], 1500, { project: "atlas" }).text;
const fades = (id: string) => (s.db.prepare("SELECT fades_at FROM items WHERE id = ?").get(id) as { fades_at: number | null }).fades_at;
const atomOf = (id: string) => s.db.prepare("SELECT a.id, a.fades_at FROM atoms a JOIN atom_links l ON l.src = a.id AND l.rel = 'source' WHERE l.dst = ?").get(id) as { id: string; fades_at: number | null };

beforeEach(() => {
  now = START;
  s = fakeState();
  env = { ...fakeEnv(() => JSON.stringify({ facts: [], entities: [] })).env, EXTRACTION: "off", RECORDS: "off" };
  mo = new MemoryObject(s.state as never, env as never);
});

describe("what is interim", () => {
  it.each([
    ["The release pipeline of atlas is stuck and waits for the approval of the owner.", "fact"],
    ["The user asked the assistant to hold off on the deploy because a merge is currently in progress.", "decision"],
    ["PR #41 of atlas is still open and waits for a review.", "fact"],
    ["GitHub Actions is blocked for the whole organisation.", "fact"],
    ["GitHub Actions is not running in atlas, so CI never started on PRs #41 and #42.", "fact"],
    ["GitHub Actions has been stuck in the queue for days, so the required 'test' check was skipped.", "fact"],
    ["The CI of atlas does not start on any pull request because the runners are offline.", "fact"],
    ["It is open whether atlas gets a dark mode, and the user has not yet answered.", "fact"],
    ["The new name of atlas is proposed and awaits the user's decision.", "note"],
    ["Atlas still depends on tile-kit ^0.1.0.", "fact"],
    ["The user paused the agent's work on atlas.", "fact"],
    ["The tile counts of atlas were estimates, so they can only be compared from the next run on.", "learning"],
  ])("a state or an order for the task at hand: %s", (text, kind) => expect(holdsFor(text, kind)).toBe(INTERIM_DAYS));

  it.each([
    ["PR #41 was merged into main and the branch was deleted.", "fact"],
    ["Version 1.4.0 of atlas was released on 3 January 2027.", "fact"],
  ])("the log of work: %s", (text, kind) => expect(holdsFor(text, kind)).toBe(LOG_DAYS));

  it.each([
    ["The user prefers short answers.", "preference"],
    ["Releases of atlas always wait for the approval of the owner.", "decision"],
    ["A stuck pipeline is freed by restarting the runner.", "learning"],
    ["Atlas stores its tiles in object storage.", "fact"],
    ["Atlas builds with a temporary folder outside the repository.", "fact"],
    ["The user's sister lives in Kassel.", "fact"],
    // Addresses, numbers and versions of other things
    ["The Postgres of atlas runs on 10.0.0.5.", "fact"],
    ["The background colour of the build page of atlas is #111.", "fact"],
    ["The office of atlas is at 12 Mill Lane, #4008, Kassel.", "fact"],
    ["The heating in the office is at 21.5 degrees.", "fact"],
    ["The latest version of the will is at the notary in Kassel.", "fact"],
    // Wishes that came as an order, and somebody's life
    ["The user asked the assistant to answer in German.", "decision"],
    ["The user asked the assistant to write commit messages in English.", "fact"],
    ["The user approved pushing feature branches and opening PRs in atlas without GitHub Actions.", "decision"],
    ["Mira stopped smoking in 2024.", "fact"],
    ["Mira currently works as a release manager.", "fact"],
    ["Mira's mother is waiting for her test results.", "fact"],
    ["The user told the agent not to push to main.", "decision"],
    ["The user asked the assistant not to merge pull requests without a review.", "decision"],
    ["The user asked the agent to open pull requests as drafts.", "decision"],
    ["The user told Claude to merge pull requests by squash.", "decision"],
    ["The user told the assistant to check the visibility of a repository before a push.", "decision"],
    ["The user instructed the agent to review its own diff before it opens a pull request.", "fact"],
    ["The user approved the release process of atlas with trusted publishing.", "decision"],
    ["The user allowed the agent to push to feature branches.", "decision"],
    // What is done every time, or with all things of a kind
    ["If the user has not answered within a day, the agent goes on with the option it recommended.", "decision"],
    ["Deploys of atlas await the owner's go-ahead.", "decision"],
    ["The button is grey while atlas is waiting for the user's answer.", "fact"],
    ["When the runners are offline, atlas falls back to hosted ones.", "fact"],
    ["CI of atlas does not run on any branch that touches only Markdown.", "fact"],
    ["The user asked the assistant to push the branch and open a draft when a task is done.", "decision"],
    ["The user allowed the agent to merge the pull request itself after a clean review.", "decision"],
    ["Version 2.0.0 of atlas-core is never published from a laptop.", "fact"],
    // Numbers that only say where something comes from
    ["Atlas uses a weak map in its cache since PR #41 fixed the memory leak.", "fact"],
    ["The fix for the memory leak in atlas is a weak map, see PR #41.", "fact"],
    ["Atlas dropped support for Node 20 with release 2.0.0.", "fact"],
    ["The dependency tile-kit 4.0.4 is the last one that works in a Worker.", "fact"],
    // How a repository is set up, and why
    ["Atlas currently runs on Cloudflare Workers and deploys from main.", "fact"],
    ["Atlas deploys through Workers Builds because GitHub Actions is down too often.", "fact"],
    ["Direct pushes to main are blocked by branch protection.", "fact"],
    ["The package atlas-core is private and not published to npm.", "fact"],
    ["The deploy job waits for CI before it uploads.", "fact"],
    ["lerc stays at 4.0.4 in atlas because newer versions break the Worker.", "decision"],
    ["Atlas keeps its own date parser because of the time zone bug in issue #41.", "fact"],
    [`What was measured in atlas: the parser is not yet tested with long names. ${"Tiles load in order of size. ".repeat(20)}`, "note"],
  ])("neither: %s", (text, kind) => expect(holdsFor(text, kind)).toBeNull());
});

describe("an interim note", () => {
  it("is left out of recall and get_context after its time, with its atom, and found by asking about its time", async () => {
    const stuck = await write(STUCK);
    await write(LASTS);
    await settle();
    expect(fades(stuck)).toBe(START + INTERIM_DAYS * DAY);
    expect(atomOf(stuck).fades_at).toBe(fades(stuck));
    expect(await recall()).toEqual(expect.arrayContaining([STUCK, LASTS]));
    expect(given()).toContain(STUCK);

    now = START + 8 * DAY;
    expect(await recall()).toEqual([LASTS]);
    expect(given()).toContain(LASTS);
    expect(given()).not.toContain(STUCK);
    expect(await recall({ from: START, to: START + DAY })).toContain(STUCK);
    expect(await recall({ asOf: START + DAY })).toContain(STUCK);
    // The person's own search finds everything.
    expect(await recall({ faded: true })).toContain(STUCK);
    expect(s.db.prepare("SELECT status FROM items WHERE id = ?").get(stuck)).toEqual({ status: "active" });
  });

  it("holds longer when it is said again", async () => {
    const stuck = await write(STUCK);
    await settle();
    now = START + 5 * DAY;
    await write(STUCK);
    await settle();
    expect(fades(stuck)).toBe(START + 12 * DAY);
    expect(atomOf(stuck).fades_at).toBe(START + 12 * DAY);
    now = START + 8 * DAY;
    expect(await recall()).toEqual([STUCK]);
  });

  it("lasts once the person confirms it, also when the rules change, and when they wrote it themselves", async () => {
    const stuck = await write(STUCK);
    const own = await write("The atlas deploy is currently blocked.", {}, person);
    await settle();
    expect(fades(own)).toBeNull();
    now = START + 8 * DAY;
    await mo.confirm(person, stuck);
    expect([fades(stuck), atomOf(stuck).fades_at]).toEqual([null, null]);
    s.db.prepare("UPDATE meta SET value = json_set(value, '$.rules', 0) WHERE key = 'interim_marked'").run();
    await settle();
    expect(fades(stuck)).toBeNull();
    expect(await recall()).toContain(STUCK);
  });

  it("holds until its own end date", async () => {
    const until = START + 20 * DAY;
    const stuck = await write(STUCK, { validTo: until });
    await settle();
    expect(fades(stuck)).toBe(until);
  });

  it("tells the agent that writes it", async () => {
    const track = { conversation: "one" };
    expect(await mo.addNote(agent, { scope, content: STUCK, kind: "fact", track })).toMatchObject({ fades: INTERIM_DAYS });
    expect(await mo.addNote(agent, { scope, content: LASTS, kind: "fact", track })).not.toHaveProperty("fades");
  });

  it("lasts with FADING=off", async () => {
    const stuck = await write(STUCK);
    await settle();
    env.FADING = "off";
    await settle();
    expect([fades(stuck), atomOf(stuck).fades_at]).toEqual([null, null]);
    now = START + 30 * DAY;
    expect(await recall()).toEqual([STUCK]);
  });
});

describe("a memory from before notes faded", () => {
  /** As if the notes had been written and the questions asked by an earlier version. */
  const before = async () => {
    env.FADING = "off";
    const stuck = await write(STUCK, { tEvent: START - 60 * DAY });
    const lasts = await write(LASTS, { tEvent: START - 60 * DAY });
    await settle();
    return { stuck, lasts };
  };

  it("loses its interim notes from recall at once, and no note from the memory", async () => {
    const { stuck, lasts } = await before();
    expect(await recall()).toEqual(expect.arrayContaining([STUCK, LASTS]));
    env.FADING = "on";
    await settle();
    expect(fades(stuck)).toBeGreaterThanOrEqual(START);
    expect(fades(lasts)).toBeNull();
    expect(await recall()).toEqual([LASTS]);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind = 'note' AND status = 'active'").get()).toEqual({ n: 2 });
  });

  it("drops the open questions about them, and keeps the others", async () => {
    const { stuck, lasts } = await before();
    const other = await write("The runners in Falkenstein have 64 GB of memory.");
    await settle();
    const face = (id: string) => {
      const r = s.db.prepare("SELECT content, trust, scope FROM items WHERE id = ?").get(id) as { content: string; trust: string; scope: string };
      return JSON.stringify([r.content, r.trust, r.scope]);
    };
    const ask = (note: string, by: string) =>
      s.db.prepare("INSERT INTO dream_changes (at, action, note, other, scope, detail, refs, state) VALUES (?, 'supersede', ?, ?, ?, ?, ?, 'asked')")
        .run(now, note, by, scope, JSON.stringify({ seen: { [note]: face(note), [by]: face(by) } }), JSON.stringify([note, by]));
    ask(stuck, lasts);
    ask(lasts, other);
    expect(mo.dreams(person).filter((c) => c.state === "asked")).toHaveLength(2);
    env.FADING = "on";
    await settle();
    expect(mo.dreams(person).filter((c) => c.state === "asked").map((c) => c.note)).toEqual([lasts]);
  });

  it("is looked at in steps", async () => {
    const { stuck } = await before();
    const columns = (s.db.prepare("SELECT name FROM pragma_table_info('items')").all() as { name: string }[]).map((c) => c.name).filter((c) => c !== "id");
    s.db.exec(`INSERT INTO items (id, ${columns.join(", ")}) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500) SELECT 'copy' || i, ${columns.join(", ")} FROM n, items WHERE id = '${stuck}'`);
    const sql = s.state.storage.sql as never;
    const steps = [];
    for (let more = true; more; ) {
      const r = markInterim(sql, now);
      steps.push(r.marked);
      more = r.more;
    }
    // Every copy and the note itself, then its atom. Nothing is left for the next run.
    expect(steps).toHaveLength(2);
    expect(steps[0]! + steps[1]!).toBe(2502);
    expect(markInterim(sql, now)).toEqual({ marked: 0, more: false });
  });
});

describe("dreaming", () => {
  it("does not read interim notes", async () => {
    const shown: string[] = [];
    const fake = fakeEnv((_model, _system, user) => (shown.push(user), JSON.stringify({ facts: [], entities: [] })));
    mo = new MemoryObject(s.state as never, { ...fake.env, RECORDS: "off" } as never);
    await write(STUCK);
    await write(LASTS);
    await write("The release pipeline of atlas runs on the runners in Falkenstein at night.");
    await settle();
    await mo.requestReflection(person, START);
    for (let i = 0; i < 30; i++) {
      now += 5_000;
      await mo.alarm();
    }
    const groups = shown.filter((t) => t.includes("Falkenstein at night"));
    expect(groups.length).toBeGreaterThan(0);
    expect(mo.dreams(person)).toEqual([]);
    const dreamed = s.db.prepare("SELECT content FROM items WHERE dreamed_at IS NOT NULL").all().map((r) => (r as { content: string }).content);
    expect(dreamed).toContain(LASTS);
    expect(dreamed).not.toContain(STUCK);
  });
});

describe("in the profile", () => {
  it.each(["The user's visa application is under review.", "The user's driving test is still pending.", "The user's book is not yet published."])("words of work are words of life: %s", (text) => {
    expect(holdsFor(text, "fact", "profile")).toBeNull();
  });
  it("what names a pull request still fades", () => expect(holdsFor("PR #41 of atlas is still open.", "fact", "profile")).toBe(INTERIM_DAYS));
  it("a note moved there lasts", async () => {
    const id = await write("The user's visa application is under review.");
    const pr = await write("PR #41 of atlas is still open.");
    await settle();
    expect(fades(id)).not.toBeNull();
    for (const n of [id, pr]) expect(await mo.moveToProfile(person, n)).toMatchObject({ to: "profile" });
    expect([fades(id), fades(pr) === null]).toEqual([null, false]);
  });
});

describe("what an interim note may not take along", () => {
  const now8 = async () => ((now = START + 9 * DAY), await settle());
  const again = () => s.db.prepare("UPDATE meta SET value = json_set(value, '$.rules', 0) WHERE key = 'interim_marked'").run();

  it("a lasting note it replaced: then it stays itself", async () => {
    const lasting = await write("Atlas is published by trusted publishing from the release workflow.");
    await settle();
    const byHand = "Atlas is published by hand for now because the release workflow is stuck.";
    const r = await mo.addNote(agent, { scope, content: byHand, kind: "fact", trust: "user_explicit", sorting: { older: lasting, relation: "update", entities: [] } as never, track: { conversation: "one" } });
    expect(r).toMatchObject({ relation: "update" });
    expect(r).not.toHaveProperty("fades");
    await now8();
    expect(await recall()).toEqual([byHand]);
  });

  it("the same said in words that last", async () => {
    const older = await write("The release of atlas is waiting for approval by the owner.");
    await settle();
    expect(fades(older)).not.toBeNull();
    await mo.addNote(agent, { scope, content: "The release of atlas always waits for approval by the owner.", kind: "preference", trust: "user_explicit", sorting: { older, relation: "same", entities: [] } as never, track: { conversation: "one" } });
    expect(fades(older)).toBeNull();
    again();
    await now8();
    expect(fades(older)).toBeNull();
  });

  it("that it was said again, or by the person, when everything is looked at again", async () => {
    env.FADING = "off";
    const stuck = await write(STUCK, { tEvent: START - 20 * DAY });
    const blocked = await write("The atlas deploy is currently blocked.");
    await settle();
    now = START + DAY;
    await write(STUCK);
    await write("The atlas deploy is currently blocked.", {}, person);
    await settle();
    env.FADING = "on";
    await settle();
    const until = fades(stuck)!;
    expect(until).toBeGreaterThanOrEqual(START + 8 * DAY);
    expect(fades(blocked)).toBeNull();
    again();
    await settle();
    expect([fades(stuck), fades(blocked)]).toEqual([until, null]);
  });

  it("the turn of a note that got the row of a forgotten one", async () => {
    const wrong = await write(STUCK);
    await settle();
    await mo.forget(agent, wrong);
    const stuck = await write("The release pipeline of atlas is stuck again.");
    await settle();
    expect(fades(stuck)).not.toBeNull();
  });

  it("the places of notes that last, in recall", async () => {
    const wanted = await write(LASTS);
    const old: string[] = [];
    for (let i = 0; i < 30; i++) old.push(await write(`Run ${i} of the atlas release is currently stuck.`));
    for (let i = 0; i < 10; i++) await write(`Falkenstein room ${i} has ${i + 3} racks.`);
    await settle(20);
    // The index names the nearest 30 states first, and no word of the question is in the note that answers it.
    const question = "Where do maps live?";
    s.db.prepare("UPDATE embeddings SET vec = ? WHERE item_id = ?").run(new Uint8Array(encodeVector(embedText(question))), wanted);
    (env.VECTORS as { query: unknown }).query = async () => ({ matches: [...old, wanted].map((id, i) => ({ id, score: 0.9 - i / 100 })) });
    await now8();
    expect((await mo.recall(agent, { query: question, scopes: [scope] })).items.map((i) => i.content)).toContain(LASTS);
  });

  it("the places of atoms that last, in get_context", async () => {
    const record = (claim: string) => mo.recordAtoms(agent, { scope, project: "atlas", atoms: [{ claim, mode: "fact" } as never] } as never);
    for (let i = 0; i < 210; i++) await record(`Release ${i} of atlas is currently stuck and waits for a review.`);
    await record(LASTS);
    s.db.prepare("UPDATE atoms SET importance = 0.9 WHERE claim LIKE 'Release %'").run();
    await settle();
    await now8();
    expect(given()).toContain(LASTS);
  });
});

it("a summary of notes that have faded goes, also when too few are left for a new one", async () => {
  const fake = fakeEnv((_model, _system, user) => (user.startsWith("- (") ? "Where it stands: the release pipeline is stuck." : JSON.stringify({ facts: [], entities: [] })));
  mo = new MemoryObject(s.state as never, { ...fake.env, RECORDS: "off", DREAMING: "off" } as never);
  const reflect = async () => {
    await mo.requestReflection(person);
    for (let i = 0; i < 10; i++) { now += 5_000; await mo.alarm(); }
  };
  for (const text of [STUCK, "PR #41 of atlas is still open and waits for a review.", "The atlas deploy is currently blocked."]) await write(text);
  await settle();
  await reflect();
  expect(given()).toContain("Where it stands");
  now = START + 9 * DAY;
  await reflect();
  expect(given()).not.toContain("Where it stands");
});

it("a dreamer is not shown an interim note that came in since the last alarm", async () => {
  const w = world(() => JSON.stringify({ facts: [], entities: [] }), { DREAMERS: "only", RECORDS: "off" });
  const note = (content: string) => w.mo.addNote(agent, { scope, content, kind: "fact", trust: "user_explicit" });
  await note("The release pipeline of atlas runs on the runners in Falkenstein.");
  for (let i = 0; i < 6; i++) { now += 1_000; await w.mo.alarm(); }
  examined(w.db);
  await note(STUCK);
  now += 200;
  const r = (await w.mo.exchange(thinker, ask({ want: 2 }))) as { thoughts: { user: string }[] };
  expect(r.thoughts.filter((t) => t.user.includes(STUCK))).toEqual([]);
});
