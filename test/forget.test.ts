// SPDX-License-Identifier: MIT
// Forgetting leaves no copy: notes Dreaming merged, the same words as a note and an atom, and what
// the answer, the receipt, the search index, the export and the write chain say afterwards.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryObject } from "../src/memory-object";
import type { Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { fakeEnv, fakeState } from "./support/fake-do";

let now = 0;
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const everything = { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] };
const client: Client = { id: "c1", userId: "u1", name: "ChatGPT", agent: "chatgpt", provider: "openai", grants: everything };
const code: Client = { ...client, id: "c2", name: "Claude Code", agent: "claude-code", provider: "anthropic" };

let db: ReturnType<typeof fakeState>["db"];
let mo: MemoryObject;
/** What the extraction takes from a conversation, by a word in it. */
let facts: Record<string, string>;

const all = (sql: string, ...args: string[]) => (db.prepare(sql).all(...args) as Record<string, unknown>[]).map((r) => ({ ...r }));
const background = async () => {
  for (let i = 0; i < 5; i++) {
    now += 5_000;
    await mo.alarm();
  }
};
/** Saves a conversation the extraction takes one note from, and answers both ids. */
const talk = async (word: string, statement: string) => {
  facts[word] = statement;
  const { id } = await mo.addEpisode(client, { scope: "profile", messages: [{ role: "user", content: `${word}, and that is all there is to say about it today.` }] });
  await background();
  return { episode: id, note: String(all("SELECT id FROM items WHERE kind = 'note' AND content = ?", statement)[0]!.id) };
};
/** What dreaming does with a merge its guards allowed. */
const merge = (keep: string, drop: string) => {
  const plan = { merge: [{ keep, drop: [drop], why: "Both say the same." }], supersede: [], rewrite: [], kind: [], rollups: [], rejected: [], ask: [] };
  now += 1_000;
  (mo.dreaming as unknown as { applyDream(...a: unknown[]): unknown }).applyDream(plan, [keep, drop], "profile", "m", now);
};
/** What dreaming does with a clearer wording its guards allowed. */
const reword = (id: string, content: string, why = "Clearer.") => {
  now += 1_000;
  const plan = { merge: [], supersede: [], rewrite: [{ id, content, why }], kind: [], rollups: [], rejected: [], ask: [] };
  (mo.dreaming as unknown as { applyDream(...a: unknown[]): unknown }).applyDream(plan, [id], "profile", "m", now);
};
/** What dreaming does with a summary of several notes, which can take the place of earlier ones. */
const rollUp = (members: string[], content: string, replaces: string[] = []) => {
  now += 1_000;
  const plan = { merge: [], supersede: [], rewrite: [], kind: [], rollups: [{ members, replaces, content, t: now, why: `About ${content}` }], rejected: [], ask: [] };
  (mo.dreaming as unknown as { applyDream(...a: unknown[]): unknown }).applyDream(plan, members, "profile", "m", now);
  return String(all("SELECT id FROM items WHERE content = ? AND status = 'active'", content)[0]!.id);
};
const status = (id: string) => all("SELECT status FROM items WHERE id = ?", id)[0]?.status;
const sources = (id: string) => all("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from' ORDER BY dst", id).map((l) => l.dst);
const recall = async (query: string) => (await mo.recall(client, { query, scopes: ["profile"], rerank: false } as never)).items.map((i) => i.content);
/** Every table that holds this word, the search indexes included. */
const holding = (word: string) =>
  all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts_%' AND name NOT LIKE 'sqlite_%'")
    .map((t) => String(t.name))
    .filter((t) => (t.endsWith("_fts") ? all(`SELECT rowid FROM ${t} WHERE ${t} MATCH ?`, word).length > 0 : JSON.stringify(all(`SELECT * FROM ${t}`)).toLowerCase().includes(word.toLowerCase())));

beforeEach(() => {
  now = Date.UTC(2026, 11, 20, 9);
  facts = {};
  const state = fakeState();
  db = state.db;
  const { env } = fakeEnv((_model, system, user) => {
    if (system.startsWith("You keep a personal memory consistent")) return '{"results":[{"pair":0,"relation":"new"}]}';
    if (!system.startsWith("You extract long-term memory")) return "{}";
    const said = user.split("Messages:")[1]!;
    return JSON.stringify({
      facts: Object.entries(facts).filter(([word]) => said.includes(word)).map(([, statement]) => ({ statement, kind: "fact", scope: "profile", trust: "user_explicit", valid_from: null, valid_to: null, entities: [], relation: null, related: null })),
      entities: [],
    });
  });
  mo = new MemoryObject(state.state as never, { ...env, CONTROL_DB: fakeD1().binding, DREAMING: "off" } as never);
});

describe("notes dreaming merged", () => {
  it("go with their own conversation, everywhere, and no undo brings them back", async () => {
    const a = await talk("ALPHA", "The user has a peanut allergy since childhood.");
    const b = await talk("BETA", "The user has a severe peanut allergy, diagnosed by Doctor Weber.");
    const trust = () => all("SELECT trust, confirmations FROM items WHERE id = ?", a.note);
    const before = trust();
    merge(a.note, b.note);
    const res = await mo.forget(client, b.episode);
    await background();
    expect(holding("Weber")).toEqual([]);
    expect(mo.dreams(client)).toEqual([]);
    expect(status(a.note)).toBe("active");
    expect(sources(a.note)).toEqual([a.episode]);
    expect(trust()).toEqual(before);
    // The receipt lists the merged note, and the chain still checks out.
    const receipt = (await mo.receipt(client, b.episode)) as unknown as { receipt: { refs: string[] } };
    expect(receipt.receipt.refs).toContain(`item:${b.note}`);
    expect(receipt.receipt.refs).not.toContain(`item:${a.note}`);
    expect(res.receipt!.rows).toBe(receipt.receipt.refs.length);
    expect(await mo.chainVerify(client)).toMatchObject({ ok: true });
    expect(JSON.stringify([mo.exportPage(client), await mo.exportSection(client, "dreams"), await mo.exportSection(client, "links")])).not.toContain(b.note);
  });

  it("stand for themselves again when the note they went into is the one to go", async () => {
    const a = await talk("ALPHA", "The user has a peanut allergy since childhood.");
    const b = await talk("BETA", "The user has a severe peanut allergy, diagnosed by Doctor Weber.");
    merge(a.note, b.note);
    await mo.forget(client, a.episode);
    await background();
    expect(holding("childhood")).toEqual([]);
    expect(status(b.note)).toBe("active");
    expect(sources(b.note)).toEqual([b.episode]);
    expect(await recall("peanut allergy")).toContain("The user has a severe peanut allergy, diagnosed by Doctor Weber.");
    await mo.forget(client, b.episode);
    expect(holding("Weber")).toEqual([]);
  });

  it("are told apart over several merges", async () => {
    const a = await talk("ALPHA", "The user rides a red bicycle to work.");
    const b = await talk("BETA", "The user rides a scarlet bicycle to work.");
    const c = await talk("GAMMA", "The user rides a crimson bicycle to work.");
    merge(b.note, c.note);
    merge(a.note, b.note);
    expect(sources(a.note)).toHaveLength(3);
    await mo.forget(client, b.episode);
    await background();
    expect(holding("scarlet")).toEqual([]);
    expect([status(a.note), status(c.note)]).toEqual(["active", "active"]);
    expect([sources(a.note), sources(c.note)]).toEqual([[a.episode], [c.episode]]);
    await mo.forget(client, c.episode);
    expect(holding("crimson")).toEqual([]);
    expect(status(a.note)).toBe("active");
  });

  it("take the place of the note that goes, for what that one had replaced", async () => {
    const old = await talk("OMEGA", "The user lives in Linz.");
    const a = await talk("ALPHA", "The user lives in Graz near the river.");
    const b = await talk("BETA", "The user lives in Graz close to the Mur.");
    (mo.notes as unknown as { supersede(...x: unknown[]): void }).supersede(old.note, a.note, now);
    merge(a.note, b.note);
    await mo.forget(client, a.episode);
    expect(status(b.note)).toBe("active");
    expect(all("SELECT status, superseded_by FROM items WHERE id = ?", old.note)).toEqual([{ status: "superseded", superseded_by: b.note }]);
  });

  it("take an earlier wording along that nothing else says, when the note stays for its newer one", async () => {
    const a = await talk("ALPHA", "He keeps it at Doctor Weber's.");
    // As a later pass over older notes reads fields from one.
    const { atoms } = (await mo.recordAtoms(client, { scope: "profile", sessionId: "s9", atoms: [{ claim: "Doctor Weber keeps it.", mode: "fact" }] } as never)) as unknown as { atoms: { id: string }[] };
    db.prepare("UPDATE atoms SET producer = 'backfill', prompt = '1' WHERE id = ?").run(atoms[0]!.id);
    db.prepare("INSERT INTO atom_links (src, dst, rel, set_by, created_at) VALUES (?, ?, 'source', 'server', ?)").run(atoms[0]!.id, a.note, now);
    const c = await talk("GAMMA", "The user has a cat.");
    const summary = rollUp([a.note, c.note], "Cat, card at Doctor Weber's.");
    // A name only this wording had, which the map shows.
    db.prepare("INSERT INTO entities (id, key, name, type, first_seen, last_seen) VALUES ('en_w', 'doctor weber', 'Doctor Weber', 'person', ?, ?)").run(now, now);
    db.prepare("INSERT INTO mentions (ref, entity_id) VALUES (?, 'en_w')").run(a.note);
    db.prepare("UPDATE items SET topic = 'en_w' WHERE id = ?").run(a.note);
    db.prepare("UPDATE map_cells SET top = '[\"Doctor Weber\"]' WHERE topic = 'en_w'").run();
    db.prepare("INSERT INTO dream_changes (at, action, note, scope, reason, detail, refs, state) VALUES (?, 'rewrite', ?, 'profile', 'Unclear.', '{\"content\":\"Doctor Weber keeps the card.\"}', ?, 'declined')").run(now, a.note, JSON.stringify([a.note]));
    const about = db.prepare("INSERT INTO dream_changes (at, action, note, scope, reason, detail, refs, state) VALUES (?, ?, ?, 'profile', ?, ?, ?, ?)");
    about.run(now, "reason", a.note, null, "{}", JSON.stringify([a.note]), "asked");
    about.run(now, "missing", a.note, "Fine as it is.", '{"kind":"why"}', JSON.stringify([a.note]), "dismissed");
    reword(a.note, "The user keeps the vaccination card at the practice.", "It did not say what Doctor Weber keeps.");
    // The next summary keeps what the first one said, and is written after the new wording.
    rollUp([a.note, c.note], "A cat, and the card is at Doctor Weber's.", [summary]);
    expect(mo.dreams(client).find((d) => d.action === "rewrite" && !d.blocked && d.after === "The user keeps the vaccination card at the practice.")).toMatchObject({ can_undo: true });
    facts = { BETA: "The user keeps the vaccination card at the practice." };
    const b = await mo.addEpisode(client, { scope: "profile", messages: [{ role: "user", content: "BETA, and that is all there is to say about it today." }] });
    await background();
    expect(sources(a.note)).toEqual([a.episode, b.id].sort());
    // Taken back, the note would say something the second conversation never did.
    expect(mo.dreams(client).find((d) => d.action === "rewrite" && !d.blocked && d.after === "The user keeps the vaccination card at the practice.")).toMatchObject({ can_undo: false, undo_blocked: "the new wording has been said since" });
    await mo.forget(client, a.episode);
    await background();
    expect(holding("Weber")).toEqual([]);
    expect([status(a.note), status(c.note)]).toEqual(["active", "active"]);
    // What is open or settled about the note itself stays with it.
    expect(all("SELECT action, reason, state FROM dream_changes WHERE action IN ('reason', 'missing') ORDER BY action")).toEqual([
      { action: "missing", reason: "Fine as it is.", state: "dismissed" },
      { action: "reason", reason: null, state: "asked" },
    ]);
    expect(await recall("vaccination card")).toContain("The user keeps the vaccination card at the practice.");
    expect(await mo.chainVerify(client)).toMatchObject({ ok: true });
  });

  // Fixed seeds: conversations that share facts, merges over merges, replacements, new wordings, summaries and undos in any order.
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])("stay exactly as long as a conversation says them, in any order (%i)", async (seed) => {
    let state = seed * 7919;
    const random = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
    const pick = <T>(from: T[]): T => from[Math.floor(random() * from.length)]!;
    const said = new Map<string, string[]>();
    const steps: string[] = [];
    /** The conversations each note was taken from, and for each new wording what its note was taken from. */
    const own = new Map<string, Set<string>>();
    const reworded = new Map<string, { from: Set<string> }>();
    const sentence = (name: string) => `The user keeps ${name} in the ${name.startsWith("word") ? "shed" : "garage"}.`;
    /** What a note was taken from, with the notes joined to it for their equal wording. */
    const from = (note: string): string[] => [
      ...(own.get(note) ?? []),
      ...all("SELECT l.src FROM links l WHERE l.dst = ? AND l.kind = 'merged_into' AND NOT EXISTS (SELECT 1 FROM dream_changes c WHERE c.note = l.src AND c.other = l.dst AND c.action = 'merge' AND c.undone_at IS NULL)", note).flatMap((l) => from(String(l.src))),
    ];
    let n = 0;
    const say = async (names: string[]) => {
      const word = `W${++n}W`;
      facts = Object.fromEntries(names.map((name, i) => [word + i, sentence(name)]));
      const { id } = await mo.addEpisode(client, { scope: "profile", messages: [{ role: "user", content: `${Object.keys(facts).join(" ")}, and that is all there is to say about it today.` }] });
      said.set(id, names);
      steps.push(`say ${names}`);
    };
    for (let i = 0; i < 24; i++) {
      const op = i < 4 ? "say" : i > 16 ? "forget" : pick(["say", "again", "merge", "merge", "merge", "merge", "replace", "reword", "reword", "roll up", "echo", "echo", "undo", "forget"]);
      const active = all("SELECT id, content FROM items WHERE kind = 'note' AND status = 'active' AND origin != 'reflection'");
      const [one, other] = active.length ? [pick(active), pick(active)] : [];
      now += 60_000;
      if (op === "say") await say([`thing-${i}-a`, `thing-${i}-b`]);
      else if (op === "again" && said.size) await say([pick([...said.values()].flat())]);
      else if (op === "roll up" && one && one.id !== other!.id) {
        // It can take the place of an earlier one, and then lists its notes and keeps what it said.
        const [old] = all("SELECT id, content FROM items WHERE origin = 'reflection' AND status = 'active' ORDER BY id");
        const listed = old ? all("SELECT dst FROM links WHERE src = ? AND kind = 'rolls_up'", String(old.id)).map((l) => String(l.dst)) : [];
        rollUp([...new Set([String(one.id), String(other!.id), ...listed])], [one.content, other!.content, old?.content, `Summary ${i}.`].join(" "), old ? [String(old.id)] : []);
        steps.push(`roll up ${one.content} ${other!.content}`);
      } else if (op === "echo" && reworded.size) await say([pick([...reworded.keys()])]);
      else if (op === "undo") {
        const open = mo.dreams(client).filter((c) => c.can_undo);
        if (open.length) steps.push(`undo ${JSON.stringify(await mo.undoDream(client, pick(open).seq))}`);
      } else if (op === "forget" && said.size) {
        const [id, names] = pick([...said]);
        await mo.forget(client, id);
        said.delete(id);
        steps.push(`forget ${names}`);
      } else if (op === "reword" && one) {
        const word = `word-${i}-c`;
        reworded.set(word, { from: new Set(from(String(one.id))) });
        reword(String(one.id), sentence(word));
        steps.push(`reword ${one.content} ${word}`);
      } else if ((op === "merge" || op === "replace") && one && one.id !== other!.id) {
        if (op === "merge") merge(String(one.id), String(other!.id));
        else (mo.notes as unknown as { supersede(...x: unknown[]): void }).supersede(String(one.id), String(other!.id), now);
        steps.push(`${op} ${one.content} ${other!.content}`);
      }
      const last = [...said.keys()].at(-1);
      await background();
      if (last && !own.has(last)) {
        own.set(last, new Set());
        for (const l of all("SELECT src FROM links WHERE dst = ? AND kind = 'derived_from'", last)) own.set(String(l.src), (own.get(String(l.src)) ?? new Set()).add(last));
      }
      const stored = JSON.stringify([all("SELECT content FROM items WHERE kind = 'note'"), all("SELECT * FROM dream_changes"), all("SELECT * FROM atoms")]);
      const direct = [...said.values()].flat();
      // A wording that was taken back stays in the journal as long as its note.
      const back = new Set(all("SELECT detail FROM dream_changes WHERE action = 'rewrite' AND undone_at IS NOT NULL").flatMap((c) => String(c.detail).match(/word-\d+-c/g) ?? []));
      const backed = [...reworded].filter(([, w]) => [...w.from].some((e) => said.has(e))).map(([word]) => word);
      const settled = (names: Iterable<string>) => [...new Set(names)].filter((name) => direct.includes(name) || !back.has(name)).sort();
      expect(settled(stored.match(/(thing|word)-\d+-[abc]/g) ?? []), steps.join(" > ")).toEqual(settled([...direct, ...backed]));
      expect(all("SELECT id FROM items WHERE status = 'superseded' AND superseded_by NOT IN (SELECT id FROM items)"), steps.join(" > ")).toEqual([]);
    }
    expect(await mo.chainVerify(client)).toMatchObject({ ok: true });
  });

  it("do not come back as current when what they were merged into was replaced since", async () => {
    const a = await talk("ALPHA", "The user lives in Graz near the river.");
    const b = await talk("BETA", "The user lives in Graz close to the Mur.");
    const c = await talk("GAMMA", "The user moved to Vienna.");
    merge(a.note, b.note);
    (mo.notes as unknown as { supersede(...x: unknown[]): void }).supersede(a.note, c.note, now);
    await mo.forget(client, a.episode);
    expect(holding("river")).toEqual([]);
    expect(all("SELECT status, superseded_by FROM items WHERE id = ?", b.note)).toEqual([{ status: "superseded", superseded_by: c.note }]);
  });

  it("are counted, by id, when they have no conversation of their own any more", async () => {
    const a = await talk("ALPHA", "The user has a peanut allergy since childhood.");
    const b = await talk("BETA", "The user has a severe peanut allergy, diagnosed by Doctor Weber.");
    merge(a.note, b.note);
    expect(mo.forgetLeftovers(client)).toEqual({ merged: [], current: [], unknown: [] });
    const lose = (e: string) => {
      db.prepare("DELETE FROM links WHERE dst = ?").run(e);
      db.prepare("DELETE FROM episodes WHERE id = ?").run(e);
    };
    lose(b.episode);
    expect(mo.forgetLeftovers(client)).toEqual({ merged: [b.note], current: [], unknown: [] });
    lose(a.episode);
    expect(mo.forgetLeftovers(client)).toEqual({ merged: [b.note], current: [a.note], unknown: [] });
    db.prepare("DELETE FROM dream_changes").run();
    expect(mo.forgetLeftovers(client).unknown).toEqual([b.note]);
    expect(all("SELECT id FROM items WHERE kind = 'note'")).toHaveLength(2);
  });
});

describe("the same words as a note and an atom", () => {
  const claim = "The shop closes on Mondays.";
  const record = async (transcript = true, by = code) => {
    const res = await mo.recordAtoms(by, { scope: "profile", sessionId: "s9", atoms: [{ claim, mode: "fact" }], ...(transcript ? { transcript: { text: "user: ok" } } : {}) } as never);
    await background();
    return (res as unknown as { atoms: { id: string }[] }).atoms[0]!.id;
  };
  const remember = async () => {
    const { id } = await mo.addNote(client, { scope: "profile", content: claim, track: { conversation: "another one" } } as never);
    await background();
    return id;
  };

  it("are named in the answer when they stay for another source", async () => {
    const { note, episode } = await talk("ALPHA", claim);
    const atom = await record();
    expect((await mo.forget(client, note)).still).toEqual([atom]);
    expect(await mo.forget(client, atom)).toEqual({ deleted: 1 });
    expect(await recall(claim)).not.toContain(claim);
    await mo.forget(client, episode);
    const again = await talk("BETA", claim);
    const second = await record();
    expect(await mo.forget(client, second)).toEqual({ deleted: 1, still: [again.note] });
    expect(await mo.forget({ ...client, grants: { ...everything, read: ["project:*"] } }, again.note)).not.toHaveProperty("still");
  });

  it("stay when another agent recorded them on its own, also without a transcript", async () => {
    const atom = await record(false);
    const note = await remember();
    expect((await mo.forget(client, note)).still).toEqual([atom]);
    expect(await recall("When does the shop close?")).toContain(claim);
  });

  it("are one memory when an agent recorded them first and remembered them after", async () => {
    const atom = await record(false, client);
    const note = await remember();
    expect(all("SELECT dst FROM atom_links WHERE src = ? AND rel = 'source'", atom)).toEqual([{ dst: note }]);
    expect(await mo.forget(client, note)).not.toHaveProperty("still");
    expect(holding("Mondays")).toEqual([]);
  });

  it("keep the conversation the claim was recorded from as a source of its own", async () => {
    const atom = await record(true, client);
    const note = await remember();
    expect((await mo.forget(client, note)).still).toEqual([atom]);
    expect(await recall("When does the shop close?")).toContain(claim);
  });
});
