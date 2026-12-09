// SPDX-License-Identifier: LicenseRef-Proprietary
// An update follows the time things were said, not the order in which conversations are
// worked through: with a backlog, an import or two dreamer slots, the earlier conversation
// can be read second, and its fact must not replace the later one.
import { afterAll, describe, expect, it, vi } from "vitest";
import { EXTRACTION_PROMPT } from "../src/intel";
import { agent, byText, world, type Script, type World } from "./support/dreamers";

vi.spyOn(console, "error").mockImplementation(() => {});
let now = Date.UTC(2026, 11, 5, 12);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const MARCH = "The final files are due on 15 March 2027.";
const APRIL = "The final files are due on 30 April 2027.";
const day = (s: string) => Date.parse(`${s}T12:00:00Z`);

/** Each conversation states one due date, as an update of the due date it sees in memory. */
const model =
  (trust: { march: string; april: string }): Script =>
  (system, user) => {
    if (system !== EXTRACTION_PROMPT) return "{}";
    const [episode, memory = ""] = user.split("\n\nRelated memory:\n");
    const march = /15 March/.test(episode!);
    const i = memory.split("\n").findIndex((l) => /final files are due/.test(l));
    return JSON.stringify({
      facts: [{ statement: march ? MARCH : APRIL, kind: "fact", scope: "project", trust: march ? trust.march : trust.april, entities: [], ...(i < 0 ? {} : { relation: "update", related: i }) }],
      entities: [],
    });
  };

const S2 = { text: "The final files are due on 15 March 2027, the printer confirmed it.", t: "2026-11-22" };
const S4 = { text: "The deadline moved: the final files are due on 30 April 2027 now.", t: "2026-11-30" };

/** Reads the two conversations in the given order and returns the two notes. */
async function read(order: (typeof S2)[], trust = { march: "user_explicit", april: "user_explicit" }) {
  const w: World = world(model(trust), { RECORDS: "off", DREAMING: "off" });
  for (const s of order) {
    await w.mo.addEpisode(agent, { scope: "project:atlas", tEvent: day(s.t), messages: [{ role: "user", content: s.text }, { role: "assistant", content: "Noted." }] });
    for (let i = 0; i < 5; i++) {
      now += 5_000;
      await w.mo.alarm();
    }
  }
  const rows = w.db.prepare("SELECT id, content, status, superseded_by, trust, t_event, valid_from, valid_to FROM items WHERE kind = 'note'").all() as Record<string, unknown>[];
  const march = rows.find((r) => r.content === MARCH)!;
  const april = rows.find((r) => r.content === APRIL)!;
  const links = (w.db.prepare("SELECT src, dst, kind FROM links WHERE kind IN ('supersedes', 'contradicts')").all() as Record<string, unknown>[]).map(
    (l) => `${l.src === april.id ? "april" : "march"} ${l.kind} ${l.dst === april.id ? "april" : "march"}`,
  );
  const keys = (w.db.prepare("SELECT k.keys AS keys FROM chunk_keys k JOIN items i ON i.rowid = k.rowid WHERE i.kind = 'chunk'").all() as Record<string, unknown>[]).map((r) => String(r.keys)).sort(byText);
  return { rows, march, april, links, keys };
}

describe("the fact keys of the two conversations", () => {
  it("come out the same in both orders: the replaced fact finds no excerpt", async () => {
    const inOrder = await read([S2, S4]);
    const reversed = await read([S4, S2]);
    expect(reversed.keys).toEqual(inOrder.keys);
    expect(inOrder.keys.some((k) => k.includes("30 April"))).toBe(true);
    for (const { keys } of [inOrder, reversed]) expect(keys.some((k) => k.includes("15 March"))).toBe(false);
  });
});

describe("an update between two conversations", () => {
  it("ends with the later one current, whichever was read first", async () => {
    for (const order of [[S2, S4], [S4, S2]]) {
      const { rows, march, april, links } = await read(order);
      expect(rows).toHaveLength(2);
      expect(april).toMatchObject({ status: "active", superseded_by: null, valid_from: day("2026-11-30"), valid_to: null });
      // The earlier fact keeps its history: replaced by the later one, valid until that one starts.
      expect(march).toMatchObject({ status: "superseded", superseded_by: april.id, t_event: day("2026-11-22"), valid_from: day("2026-11-22"), valid_to: day("2026-11-30") });
      expect(links).toEqual(["april supersedes march"]);
    }
  });

  it("lets what the person said stand against a later guess, in both orders", async () => {
    for (const order of [[S2, S4], [S4, S2]]) {
      const { march, april, links } = await read(order, { march: "user_explicit", april: "agent_inference" });
      // A guess never replaces what the person said. Read in order, the guess is stored as disputed;
      // read the other way round, what the person said settles it.
      expect(march.status).not.toBe("superseded");
      expect(march.superseded_by).toBeNull();
      expect(links).toEqual([order[0] === S2 ? "april contradicts march" : "march supersedes april"]);
      expect(april.status).toBe(order[0] === S2 ? "disputed" : "superseded");
    }
  });

  it("does not let an earlier guess replace what the person said later", async () => {
    for (const order of [[S2, S4], [S4, S2]]) {
      const { march, april, links } = await read(order, { march: "agent_inference", april: "user_explicit" });
      expect(april).toMatchObject({ status: "active", superseded_by: null });
      expect(march).toMatchObject({ status: "superseded", superseded_by: april.id });
      expect(links).toEqual(["april supersedes march"]);
    }
  });
});
