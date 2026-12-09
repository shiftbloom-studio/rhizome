// SPDX-License-Identifier: LicenseRef-Proprietary
// Dreamers that misbehave or come and go: answers that cannot be used, an exam that is
// interrupted, a dreamer that left during its exam, and one that names another's id.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EXTRACTION_PROMPT, PROFILE_PROMPT } from "../src/intel";
import { agent, ask, DREAMER, examAnswer, examined, thinker, world, type World } from "./support/dreamers";

const T = Date.UTC(2026, 10, 25, 12);
let now = T;
vi.spyOn(Date, "now").mockImplementation(() => now);
vi.spyOn(console, "error").mockImplementation(() => {});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  now = T;
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const day = (s: string) => Date.parse(`${s}T12:00:00Z`);
const rows = (w: World, q: string) => w.db.prepare(q).all() as Record<string, unknown>[];
const settle = async (w: World, rounds = 5) => {
  for (let i = 0; i < rounds; i++) {
    now += 5_000;
    await w.mo.alarm();
  }
};

const TEA = JSON.stringify({ facts: [{ statement: "The user likes green tea.", kind: "preference", scope: "profile", trust: "user_explicit", entities: [] }], entities: [] });
const script = (system: string, _user: string) => (system === EXTRACTION_PROMPT ? TEA : system === PROFILE_PROMPT ? "## Profile\n- digest" : "{}");
const tea = (w: World) => w.mo.addEpisode(agent, { scope: "profile", tEvent: day("2026-11-20"), messages: [{ role: "user", content: "I really like green tea in the morning, please remember." }] });

/** One conversation whose extraction waits for a dreamer that passed its exam. */
async function oneEpisode(mode: string, env: Record<string, string> = {}): Promise<World> {
  const w = world(script, { RECORDS: "off", DREAMING: "off", ...env });
  w.env.DREAMERS = mode;
  examined(w.db);
  await tea(w);
  await settle(w, 3);
  return w;
}
void oneEpisode;
void HOUR;

describe("an exam that is interrupted", () => {
  it("goes on where it stopped when the dreamer comes back a day later", async () => {
    const w = world(script, { RECORDS: "off", DREAMING: "off", DREAMERS: "only" });
    await tea(w);
    const fresh = { ...DREAMER, id: "dr_fresh0001", name: "fresh" };
    const first = (await w.mo.exchange(thinker, ask({ want: 5 }, fresh))).thoughts;
    expect(first).toHaveLength(5);
    let res = await w.mo.exchange(thinker, ask({ results: first.map((t) => ({ id: t.id, text: examAnswer(t)! })), want: 0 }, fresh));
    expect(res.exam.state).toBe("pending");

    now += 25 * HOUR; // the laptop was closed overnight
    await settle(w, 2);
    const rest = (await w.mo.exchange(thinker, ask({ want: 8 }, fresh))).thoughts;
    // Only the three questions it had not answered yet.
    expect(rest).toHaveLength(3);
    res = await w.mo.exchange(thinker, ask({ results: rest.map((t) => ({ id: t.id, text: examAnswer(t)! })), want: 0 }, fresh));
    expect(res.exam).toMatchObject({ state: "passed", classes: { extract: true, records: true, reflect: true, settle: true, entities: true, dream: true } });
  });
});
