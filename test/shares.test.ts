// SPDX-License-Identifier: MIT
// Cover (src/shares.ts, src/guest.ts, src/walk.ts): one project, one named colleague, until a date. Three people
// on the Node stand-ins with a sign-in proxy and no stem, over HTTP. A mistake here shows private notes to
// somebody else, so the tests look at whole answers for texts that must never be in one.
import { mkdtempSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { MemoryObject } from "../src/memory-object";
import { LocalBucket } from "../src/node/blobs";
import { LocalD1 } from "../src/node/d1";
import { LocalNamespace } from "../src/node/durable";
import type { Client } from "../src/scopes";
import { fakeEnv } from "./support/fake-do";

const HOST = "https://memory.example.com";
const SECRET = "p".repeat(32);
const DAY = 86_400_000;
const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url).href);
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const ADMIN = { authorization: "Bearer admin-token" };
const everything = { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] };
const web: Client = { id: "web:ana", userId: "ana", name: "memory explorer", agent: "web", provider: "rhizome", grants: everything };
const agent: Client = { ...web, id: "c1", name: "Claude", agent: "claude", provider: "anthropic" };

let dir: string;
let control: LocalD1;
let memory: LocalNamespace<never, MemoryObject>;
let env: Record<string, unknown>;
let ids: Record<string, string>;

const mo = () => memory.get(memory.idFromName("user:ana"));
const db = (who = "ana") => (memory as unknown as { live: Map<string, { storage: { db: DatabaseSync } }> }).live.get(`user:${who}`)!.storage.db;
const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(HOST + path, init), env as never, ctx);
/** A request as the sign-in proxy passes it on for one person. */
const as = (who: string, path: string, method = "GET", body?: unknown) =>
  call(`/ui/api${path}`, {
    method,
    headers: { "remote-email": `${who}@example.com`, "x-rhizome-proxy-secret": SECRET, "x-rhizome": "1", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const json = async <T = Record<string, never>>(r: Response | Promise<Response>) => (await (await r).json()) as T;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();
const share = async (body: Record<string, unknown> = {}) => {
  const r = await as("ana", "/shares", "POST", { scope: "project:billing", email: "ben@example.com", purpose: "absence", until: inDays(14), ...body });
  expect(r.status).toBe(201);
  return (await json<{ id: string }>(r)).id;
};
/** The status of each of the four reads. */
const reads = async (who: string, id: string) => [
  (await as(who, `/shared/${id}`)).status,
  (await as(who, `/shared/${id}/notes?cell=${encodeURIComponent("t/project:billing/~")}`)).status,
  (await as(who, `/shared/${id}/note?id=${ids.invoice}`)).status,
  (await as(who, `/shared/${id}/search`, "POST", { query: "invoices" })).status,
];
const OPEN = [200, 200, 200, 200];
const SHUT = [404, 404, 404, 404];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "rhizome-"));
  control = new LocalD1(join(dir, "control.sqlite"));
  control.migrate(MIGRATIONS);
  await control.prepare("INSERT INTO users (id, name, created_at, email) VALUES ('ana', 'Ana', 1, 'ana@example.com'), ('ben', 'Ben', 2, 'ben@example.com'), ('cem', 'Cem', 3, 'cem@example.com')").run();
  memory = new LocalNamespace(join(dir, "memory"), MemoryObject as never, () => env as never);
  env = {
    ...fakeEnv(() => "{}").env, EPISODES: new LocalBucket(join(dir, "episodes")), CONTROL_DB: control, MEMORY: memory, EXTRACTION: "off", MODELS: "off", ADMIN_TOKEN: "admin-token",
    AUTH_MODE: "proxy", PROXY_AUTH_HEADER: "Remote-Email", PROXY_AUTH_SECRET: SECRET, SESSION_SECRET: "s".repeat(32),
  };
  const note = async (scope: string, content: string, by = web) => (await mo().addNote(by, { scope, content, kind: "fact" })).id;
  ids = {
    invoice: await note("project:billing", "Invoices go out on the first of the month."),
    dunning: await note("project:billing", "Dunning letters follow the invoices after 14 days."),
    profile: await note("profile", "SECRET-profile: invoices make Ana tired."),
    agent: await note("agent:claude", "SECRET-agent: invoices tool is flaky.", agent),
    other: await note("project:hiring", "SECRET-other: invoices for the recruiter."),
    archived: await note("project:billing", "SECRET-archived invoices of 2019."),
    held: await note("project:billing", "SECRET-held: Ana sees a doctor before invoices."),
    wording: await note("project:billing", "SECRET-wording: Ana has a doctor's date, then invoices."),
    double: await note("project:billing", "SECRET-double: doctor, invoices, Ana."),
    rollup: await note("project:billing", "SECRET-rollup: invoices, dunning, the doctor."),
  };
  // Atoms of the project, linked to the shared note: the colleague reads notes only.
  const recorded = await mo().recordAtoms(agent, { atoms: [{ claim: "SECRET-atom: Ana wants invoices reviewed.", mode: "preference", links: [{ to: ids.invoice!, rel: "because" }] }, { claim: "Invoices go out early.", mode: "fact", rationale: "SECRET-reason: the doctor." }], scope: "project:billing" });
  if (!recorded.ok) throw new Error(JSON.stringify(recorded.errors));
  ids.atom = recorded.atoms[0]!.id;
  // One the extraction wrote beside that note, with fields the note does not tell.
  ids.extracted = recorded.atoms[1]!.id;
  db().prepare("UPDATE atoms SET producer = 'extraction' WHERE id = ?").run(ids.extracted);
  db().prepare("INSERT INTO atom_links (src, dst, rel, set_by, created_at) VALUES (?, ?, 'source', 'server', 1)").run(ids.extracted, ids.invoice!);
  const conversation = await mo().addEpisode(agent, { scope: "project:billing", text: "SECRET-conversation: we talked about invoices for a long while today." });
  ids.conversation = conversation.id;
  const d = db();
  ids.chunk = String((d.prepare("SELECT id FROM items WHERE kind = 'chunk'").get() as { id: string }).id);
  const link = d.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, ?, 1, 1)");
  d.prepare("UPDATE items SET status = 'archived' WHERE id = ?").run(ids.archived!);
  // A held note as walls leave it, with an earlier wording, a merged duplicate and a rollup that quotes it.
  d.prepare("INSERT INTO promotions (item_id, from_scope, to_scope, via, created_at) VALUES (?, 'project:billing', 'profile', 'remember', 1)").run(ids.held!);
  link.run(ids.held!, ids.wording!, "reworded_from");
  link.run(ids.double!, ids.held!, "merged_into");
  d.prepare("UPDATE items SET status = 'superseded', superseded_by = ? WHERE id IN (?, ?)").run(ids.held!, ids.wording!, ids.double!);
  d.prepare("UPDATE items SET origin = 'reflection' WHERE id = ?").run(ids.rollup!);
  for (const member of [ids.dunning!, ids.held!]) link.run(ids.rollup!, member, "rolls_up");
  // Links from the shared note to everything that must stay closed, and to one note that may be seen.
  for (const to of [ids.profile!, ids.agent!, ids.other!, ids.archived!, ids.held!, ids.chunk, ids.conversation, ids.dunning!]) link.run(ids.invoice!, to, "supports");
  link.run(ids.invoice!, ids.conversation, "derived_from");
  d.prepare("INSERT INTO blocks (scope, label, value, char_limit, updated_at, updated_by) VALUES ('project:billing', 'summary', 'SECRET-summary: Ana has a doctor.', 1500, 5, 'system:reflection'), ('project:billing', 'scratch', 'SECRET-scratch', 1500, ?, 'c1')").run(Date.now() + DAY);
  d.prepare("INSERT INTO entities (id, name, key, type, mentions, first_seen, last_seen) VALUES ('e1', 'SECRET-doctor', 'x', 'person', 4, 1, 1)").run();
  d.prepare("UPDATE items SET topic = 'e1' WHERE id IN (?, ?)").run(ids.held!, ids.invoice!);
  d.prepare("INSERT INTO mentions (ref, entity_id) VALUES (?, 'e1')").run(ids.invoice!);
  d.prepare("UPDATE map_cells SET top = '[\"SECRET-top\"]', top_at = 5 WHERE scope = 'project:billing'").run();
  await mo().openLoop(web, { scope: "project:billing", content: "Ask the bank about SEPA." });
  await mo().openLoop(web, { scope: "profile", content: "SECRET-loop: call the doctor." });
  d.prepare("INSERT INTO loops (id, scope, content, client_id, agent, provider, created_at, wanted) VALUES ('loop_w', 'project:billing', 'SECRET-walled loop', 'c1', 'claude', 'anthropic', 1, 'profile')").run();
});

afterEach(() => {
  vi.restoreAllMocks();
  memory.close();
  control.db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("what a colleague can read", () => {
  it("is the shared project and nothing else, by any id, cell or search", async () => {
    const id = await share();
    const seen: string[] = [];
    const get = async (r: Response | Promise<Response>) => {
      const text = await (await r).text();
      seen.push(text);
      return JSON.parse(text) as Record<string, any>;
    };

    const overview = await get(as("ben", `/shared/${id}`));
    expect(overview).toMatchObject({ scope: "project:billing", holder: { name: "Ana" }, purpose: "absence", notes: 2, summary: null });
    expect(overview.loops.map((l: { content: string }) => l.content)).toEqual(["Ask the bank about SEPA."]);
    // Counted without what is hidden, on every level; the topic is there but not named.
    const cells = overview.cells as { id: string; level: string; label: string | null; top: string[]; notes: number; states: Record<string, number> }[];
    expect(cells.find((c) => c.level === "scope")).toMatchObject({ notes: 2, states: { active: 2 } });
    expect(cells.find((c) => c.id === "t/project:billing/e1")).toMatchObject({ notes: 1, label: null, top: [] });

    const listed: string[] = [];
    for (const c of cells.filter((x) => x.level === "topic")) listed.push(...(await get(as("ben", `/shared/${id}/notes?cell=${encodeURIComponent(c.id)}`))).notes.map((n: { id: string }) => n.id));
    expect(listed.sort()).toEqual([ids.invoice, ids.dunning].sort());

    // The whole project in one list, in pages.
    const first = await get(as("ben", `/shared/${id}/notes?cell=s/project:billing&limit=1`));
    const second = await get(as("ben", `/shared/${id}/notes?cell=s/project:billing&limit=1&cursor=${first.next}`));
    expect([...first.notes, ...second.notes].map((n: { id: string }) => n.id).sort()).toEqual([ids.invoice, ids.dunning].sort());
    expect(second.next).toBeNull();

    const note = await get(as("ben", `/shared/${id}/note?id=${ids.invoice}`));
    expect(note).toMatchObject({ content: "Invoices go out on the first of the month.", author: null, fromConversation: true });
    expect(note.links.map((l: { id: string }) => l.id)).toEqual([ids.dunning]);
    expect((await get(as("ben", `/shared/${id}/search`, "POST", { query: "invoices doctor SECRET", limit: 50 }))).notes.map((n: { id: string }) => n.id).sort()).toEqual([ids.invoice, ids.dunning].sort());

    for (const [name, closed] of Object.entries(ids)) {
      if (name === "invoice" || name === "dunning") continue;
      const r = await as("ben", `/shared/${id}/note?id=${closed}`);
      expect(r.status, name).toBe(404);
      seen.push(await r.text());
    }
    for (const cell of ["s/profile", "s/project:hiring", "t/profile/~", "b/profile/~/fact", "t/project:hiring/~", "t/agent:claude/~"]) {
      expect((await as("ben", `/shared/${id}/notes?cell=${encodeURIComponent(cell)}`)).status, cell).toBe(404);
    }
    // A cell that holds hidden notes only looks like one that does not exist.
    db().prepare("UPDATE items SET note_kind = 'preference' WHERE id = ?").run(ids.held!);
    expect((await as("ben", `/shared/${id}/notes?cell=${encodeURIComponent("b/project:billing/e1/preference")}`)).status).toBe(404);

    // The holder's preview is the same view, and leaves no trace of a read.
    const preview = await get(as("ana", `/shared/${id}`));
    expect(preview.notes).toBe(2);
    expect(seen.join("\n")).not.toContain("SECRET");
  });

  it("stays out of the colleague's own memory, and out of reach of agents and keys", async () => {
    const id = await share();
    const key = async (userId: string) =>
      (await json<{ apiKey: string }>(call("/v1/admin/clients", { method: "POST", headers: ADMIN, body: JSON.stringify({ userId, agent: "claude", provider: "anthropic", grants: everything }) }))).apiKey;
    const auth = { authorization: `Bearer ${await key("ben")}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const tool = (name: string, args: unknown) => call("/mcp", { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const own = [
      await as("ben", "/me"), await as("ben", "/graph"), await as("ben", "/map"), await as("ben", "/export"), await as("ben", "/blocks"),
      await as("ben", "/search", "POST", { query: "invoices", scopes: ["project:billing"] }), await as("ben", `/items/${ids.invoice}`),
      await tool("recall", { query: "invoices", project: "billing" }), await tool("get_context", { project: "billing" }),
      await call("/v1/memory/export", { headers: auth }),
    ];
    for (const r of own) expect(await r.text()).not.toMatch(/first of the month|14 days/);
    // Keys open none of the routes, not even the holder's own.
    for (const a of [auth, { ...auth, authorization: `Bearer ${await key("ana")}` }]) {
      expect((await call(`/ui/api/shared/${id}`, { headers: a })).status).toBe(401);
      expect((await call("/ui/api/shares", { method: "POST", headers: { ...a, "x-rhizome": "1" }, body: "{}" })).status).toBe(401);
    }
    await expect(mo().openShare(agent, { share: "x", guest: "ben", scope: "project:billing", startsAt: 1, endsAt: Date.now() + DAY })).rejects.toThrow(/only the person/);
    await expect(mo().changeShare(agent, id, Date.now() + 2 * DAY)).rejects.toThrow(/only the person/);
  });

  it("shows the summary and names again only once they were written after the note left the project", async () => {
    const id = await share();
    const d = db();
    const held = d.prepare("SELECT seq FROM promotions WHERE state = 'held'").get() as { seq: number };
    await mo().decideHeld(web, held.seq, "release");
    // Its earlier wording, its duplicate and the rollup are still in the project and still quote it.
    expect(JSON.stringify([await json(as("ben", `/shared/${id}`)), await json(as("ben", `/shared/${id}/search`, "POST", { query: "doctor SECRET" }))])).not.toContain("SECRET");
    for (const x of [ids.wording!, ids.double!, ids.rollup!]) await mo().forget(web, x);
    const after = await json<{ cells: { id: string; label: string | null; top: string[] }[] }>(as("ben", `/shared/${id}`));
    expect(after).toMatchObject({ notes: 2, summary: null });
    // The topic still stands on a note that may be seen, so it is named again; names counted before the decision are not shown.
    expect(after.cells.find((c) => c.id === "t/project:billing/e1")).toMatchObject({ label: "SECRET-doctor", top: [] });
    const later = Date.now() + 1000;
    d.prepare("INSERT INTO blocks (scope, label, value, char_limit, updated_at, updated_by) VALUES ('project:billing', 'summary', 'Invoices, then dunning.', 1500, ?, 'system:reflection') ON CONFLICT DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(later);
    expect(await json(as("ben", `/shared/${id}`))).toMatchObject({ summary: { text: "Invoices, then dunning." } });
  });

  it("keeps closed what was tied to a held note after the tie is gone", async () => {
    const id = await share();
    const d = db();
    const held = d.prepare("SELECT seq FROM promotions WHERE state = 'held'").get() as { seq: number };
    const earlier = (await mo().addNote(web, { scope: "project:billing", content: "SECRET-earlier: Ana sees the doctor on Tuesday, invoices later." })).id;
    d.prepare("UPDATE items SET status = 'superseded', superseded_by = ? WHERE id = ?").run(ids.held!, earlier);
    d.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, ?, 'supersedes', 1, 1)").run(ids.held!, earlier);
    d.prepare("INSERT INTO dream_changes (at, scope, action, note, other, detail, state) VALUES (1, 'project:billing', 'merge', ?, ?, '{}', 'done')").run(ids.double!, ids.held!);
    const { seq } = d.prepare("SELECT MAX(seq) AS seq FROM dream_changes").get() as { seq: number };
    const check = async (step: string, ...closed: string[]) => {
      const seen = [await json(as("ben", `/shared/${id}`)), await json(as("ben", `/shared/${id}/search`, "POST", { query: "doctor invoices SECRET", limit: 50 }))];
      expect(JSON.stringify(seen), step).not.toContain("SECRET");
      for (const x of closed) {
        expect(d.prepare("SELECT status FROM items WHERE id = ?").get(x), step).toEqual({ status: "active" });
        expect((await as("ben", `/shared/${id}/note?id=${x}`)).status, step).toBe(404);
      }
    };
    expect(await mo().undoDream(web, seq)).toEqual({ undone: true });
    await check("the merge is undone", ids.double!);
    await mo().decideHeld(web, held.seq, "release");
    await mo().forget(web, ids.held!);
    // Forgetting the note in the profile makes the version it had replaced current again.
    await check("the note is forgotten", ids.double!, earlier);
  });

  it("leaves one audit row per read and changes nothing else in the holder's memory", async () => {
    const id = await share();
    const d = db();
    const dump = () => {
      const out: Record<string, string> = {};
      for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all() as { name: string }[]) {
        if (/^(audit|chain|sqlite_sequence|items_fts|_node_alarm)/.test(name)) continue;
        out[name] = JSON.stringify(d.prepare(`SELECT * FROM "${name}"`).all());
      }
      return out;
    };
    const before = dump();
    const from = Number((d.prepare("SELECT MAX(seq) AS n FROM audit").get() as { n: number }).n);
    expect(await reads("ben", id)).toEqual(OPEN);
    expect((await as("ben", `/shared/${id}/note?id=${ids.profile}`)).status).toBe(404);
    expect(await reads("ana", id)).toEqual(OPEN);
    expect(dump()).toEqual(before);
    const rows = d.prepare("SELECT client_id, action, detail FROM audit WHERE seq > ? ORDER BY seq").all(from) as { client_id: string; action: string; detail: string }[];
    expect(rows.map((r) => r.action)).toEqual(["guest.overview", "guest.notes", "guest.note", "guest.search", "guest.note"]);
    expect(new Set(rows.map((r) => r.client_id))).toEqual(new Set(["guest:ben"]));
    expect(JSON.parse(rows[2]!.detail)).toEqual({ share: id, id: ids.invoice, n: 1 });
    // No search words, and nothing about a note that is not there.
    expect(JSON.parse(rows[3]!.detail)).toEqual({ share: id, n: 2 });
    expect(JSON.parse(rows[4]!.detail)).toEqual({ share: id, n: 0 });
    // The holder sees counts per day; the rows themselves are in the audit export.
    const { given } = await json<{ given: { reads: { reads: number }[] }[] }>(as("ana", "/shares"));
    expect(given[0]!.reads.map((r) => r.reads)).toEqual([5]);
    expect(await (await as("ana", "/activity")).text()).not.toContain("guest.note");
    expect(await (await as("ana", "/audit/export")).text()).toContain("guest.search");
    expect((await mo().chainVerify(web)).problems).toEqual([]);
  });
});

describe("what the holder sees", () => {
  it("before sharing: the same notes a colleague will get, and what stays closed as counts", async () => {
    const LONG = `${"Dunning goes on. ".repeat(20)}The end counts too.`;
    const long = (await mo().addNote(web, { scope: "project:billing", content: LONG })).id;
    const r = await as("ana", "/shares/preview?scope=project:billing");
    const text = await r.text();
    const p = JSON.parse(text) as { notes: number; list: { id: string; content: string }[]; loops: { content: string }[]; summary: null; kept: unknown };
    expect(p.list.map((n) => n.id).sort()).toEqual([ids.invoice, ids.dunning, long].sort());
    expect(p.kept).toEqual({ profile: 1, agents: 1, projects: [{ scope: "project:hiring", notes: 1 }], conversations: 1, held: 4, archived: 1 });
    expect(text).not.toContain("SECRET");
    const id = await share();
    const seen = await json<{ notes: number; loops: unknown; summary: unknown }>(as("ben", `/shared/${id}`));
    expect({ notes: p.notes, loops: p.loops, summary: p.summary }).toEqual({ notes: seen.notes, loops: seen.loops, summary: seen.summary });
    expect((await json<{ notes: unknown }>(as("ben", `/shared/${id}/notes?cell=s/project:billing`))).notes).toEqual(p.list.map(({ content: _, ...n }) => n));
    expect(p.list.find((n) => n.id === long)!.content).toBe(LONG);
    for (const scope of ["profile", "agent:claude", "project:nowhere", ""]) expect((await as("ana", `/shares/preview?scope=${scope}`)).status, scope).toBe(404);
    // Somebody else's project is not theirs to preview, shared with them or not.
    expect((await as("ben", "/shares/preview?scope=project:billing")).status).toBe(404);
    await expect(mo().sharePreview(agent, "project:billing")).rejects.toThrow(/only the person/);
  });

  it("the name behind an address, and afterwards what was read, also once it ended", async () => {
    expect(await json(as("ana", "/shares/person", "POST", { email: " Ben@example.com" }))).toEqual({ name: "Ben", email: "ben@example.com" });
    expect((await as("ana", "/shares/person", "POST", { email: "nobody@example.com" })).status).toBe(404);
    const id = await share();
    await reads("ben", id);
    await as("ben", `/shared/${id}/note?id=${ids.invoice}`);
    await as("ana", `/shares/${id}`, "DELETE");
    const { reads: seen } = await json<{ reads: { what: string; times: number; label: string | null }[] }>(as("ana", `/shares/${id}/activity`));
    expect(seen.find((r) => r.what === "note")).toMatchObject({ times: 2, label: "Invoices go out on the first of the month." });
    expect(new Set(seen.map((r) => r.what))).toEqual(new Set(["overview", "notes", "note", "search"]));
    for (const who of ["ben", "cem"]) expect((await as(who, `/shares/${id}/activity`)).status).toBe(404);
  });
});

describe("when a share opens and ends", () => {
  it("ends on its date to the millisecond, with nothing having run", async () => {
    const id = await share();
    const { ends_at } = (await control.prepare("SELECT ends_at FROM shares").first<{ ends_at: number }>())!;
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(ends_at - 1);
    expect(await reads("ben", id)).toEqual(OPEN);
    now.mockReturnValue(ends_at);
    expect(await reads("ben", id)).toEqual(SHUT);
    expect(await reads("ana", id)).toEqual(SHUT);
    expect((await json<{ received: unknown[] }>(as("ben", "/shares"))).received).toEqual([]);
    expect((await as("ana", `/shares/${id}`, "PATCH", { until: new Date(ends_at + DAY).toISOString() })).status).toBe(404);
  });

  it("needs both the row in the control database and the memory's own entry, and takes the earlier date", async () => {
    const id = await share();
    const d = db();
    const entry = d.prepare("SELECT * FROM guests").get() as Record<string, string | number>;
    d.exec("DELETE FROM guests");
    expect(await reads("ben", id)).toEqual(SHUT);
    const put = (e: Record<string, unknown>) => {
      d.exec("DELETE FROM guests");
      d.prepare("INSERT INTO guests (share, guest, scope, starts_at, ends_at) VALUES (?, ?, ?, ?, ?)").run(...([e.share, e.guest, e.scope, e.starts_at, e.ends_at] as never[]));
    };
    for (const wrong of [{ guest: "cem" }, { scope: "project:hiring" }, { scope: "profile" }, { ends_at: Date.now() }, { starts_at: Date.now() + DAY }]) {
      put({ ...entry, ...wrong });
      expect(await reads("ben", id), JSON.stringify(wrong)).toEqual(SHUT);
    }
    put(entry);
    expect(await reads("ben", id)).toEqual(OPEN);
    for (const sql of ["UPDATE shares SET guest_id = 'cem'", "UPDATE shares SET guest_id = 'ben', scope = 'profile'", "UPDATE shares SET scope = 'project:billing', ends_at = 1", "DELETE FROM shares"]) {
      await control.prepare(sql).run();
      expect(await reads("ben", id), sql).toEqual(SHUT);
      expect(await reads("cem", id), sql).toEqual(SHUT);
    }
  });

  it("is closed to third people, before it starts, and to a suspended colleague, but not when the holder is suspended", async () => {
    const id = await share();
    expect(await reads("cem", id)).toEqual(SHUT);
    expect((await as("cem", `/shares/${id}`, "DELETE")).status).toBe(404);
    expect((await as("ben", `/shares/${id}`, "PATCH", { until: inDays(20) })).status).toBe(404);
    await control.prepare("UPDATE users SET suspended_at = 1 WHERE id = 'ana'").run();
    expect(await reads("ben", id)).toEqual(OPEN);
    await control.prepare("UPDATE users SET suspended_at = 1 WHERE id = 'ben'").run();
    expect(await reads("ben", id)).toEqual([403, 403, 403, 403]);
    await control.prepare("UPDATE users SET suspended_at = NULL").run();
    const planned = await share({ email: "cem@example.com", from: inDays(1) });
    expect(await reads("cem", planned)).toEqual(SHUT);
    expect(await reads("ana", planned)).toEqual(OPEN); // the holder's preview
  });

  it("can be ended by either side and by an admin, who sees metadata only", async () => {
    for (const [end, by] of [
      [(id: string) => as("ana", `/shares/${id}`, "DELETE"), "you"],
      [(id: string) => as("ben", `/shares/${id}`, "DELETE"), "guest"],
      [(id: string) => call(`/v1/admin/shares/${id}`, { method: "DELETE", headers: ADMIN }), "admin"],
    ] as const) {
      const id = await share();
      expect(await reads("ben", id)).toEqual(OPEN);
      expect((await end(id)).status).toBe(200);
      expect(await reads("ben", id)).toEqual(SHUT);
      expect((db().prepare("SELECT ended_at FROM guests WHERE share = ?").get(id) as { ended_at: number }).ended_at).toBeGreaterThan(0);
      expect((await json<{ given: { endedBy: string }[] }>(as("ana", "/shares"))).given[0]!.endedBy).toBe(by);
    }
    const list = await (await call("/v1/admin/shares", { headers: ADMIN })).text();
    expect(JSON.parse(list).shares).toHaveLength(3);
    expect(list).toContain("project:billing");
    expect(list).not.toMatch(/SECRET|Invoices|reads/);
    expect((await call("/v1/admin/shares")).status).toBe(401);
  });

  it("ends with the holder's memory and with the colleague's account", async () => {
    const id = await share();
    await call("/v1/admin/users/ana", { method: "DELETE", headers: ADMIN, body: JSON.stringify({ confirm: "delete Ana" }) });
    expect(await reads("ben", id)).toEqual(SHUT);
    await control.prepare("DELETE FROM users WHERE id = 'ben'").run();
    expect((await control.prepare("SELECT COUNT(*) AS n FROM shares").first<{ n: number }>())!.n).toBe(0);
  });

  it("is refused for anything but a project, an unknown address or a date too far ahead", async () => {
    const post = async (body: Record<string, unknown>) =>
      (await as("ana", "/shares", "POST", { scope: "project:billing", email: "ben@example.com", purpose: "absence", until: inDays(14), ...body })).status;
    for (const scope of ["profile", "agent:claude", "project:*", "project:", "s/project:billing", undefined]) expect(await post({ scope }), String(scope)).toBe(400);
    for (const scope of ["profile", "agent:claude"]) {
      await expect(mo().openShare(web, { share: "x", guest: "ben", scope, startsAt: 1, endsAt: Date.now() + DAY })).rejects.toThrow(/only a project/);
    }
    expect(await post({ scope: "project:nowhere" })).toBe(404);
    expect(await post({ email: "nobody@example.com" })).toBe(404);
    expect(await post({ email: "ana@example.com" })).toBe(400);
    expect(await post({ purpose: "emergency" })).toBe(400);
    for (const until of [undefined, "2027-01-14", inDays(93), inDays(-1)]) expect(await post({ until }), String(until)).toBe(400);
    expect((await control.prepare("SELECT COUNT(*) AS n FROM shares").first<{ n: number }>())!.n).toBe(0);
    const id = await share();
    expect(await post({})).toBe(409);
    expect((await as("ana", `/shares/${id}`, "PATCH", { until: inDays(93) })).status).toBe(400);
    expect((await as("ana", `/shares/${id}`, "PATCH", { until: inDays(30) })).status).toBe(200);
    expect(await reads("ben", id)).toEqual(OPEN);
  });

  it("closes with SHARING=off", async () => {
    const id = await share();
    env = { ...env, SHARING: "off" };
    expect(await reads("ben", id)).toEqual(SHUT);
    expect((await as("ana", "/shares")).status).toBe(404);
    expect((await json<{ sharing: boolean }>(as("ana", "/me"))).sharing).toBe(false);
  });
});

describe("the handover walk", () => {
  type Walk = { stops: { id: string; state: string }[]; counts: Record<string, number> };
  const walk = (id: string, who = "ben") => json<Walk>(as(who, `/shared/${id}/walk`));
  const mark = (who: string, id: string, note: string, m: unknown = "read") => as(who, `/shared/${id}/walk/mark`, "PUT", { id: note, mark: m });
  const counts = async () => (await json<{ counts: Record<string, Record<string, number>> }>(as("ana", "/shares/walks"))).counts;

  it("lets a guest mark visible notes, and write nothing else in the holder's memory", async () => {
    const id = await share();
    const dump = () => {
      const out: Record<string, string> = {};
      for (const { name } of db().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all() as { name: string }[]) {
        if (!/^(audit|chain|sqlite_sequence|items_fts|_node_alarm|walk_)/.test(name)) out[name] = JSON.stringify(db().prepare(`SELECT * FROM "${name}"`).all());
      }
      return out;
    };
    const before = dump();
    expect((await walk(id)).stops.map((s) => s.id).sort()).toEqual([ids.invoice, ids.dunning].sort());
    expect((await mark("ben", id, ids.dunning!, "skipped")).status).toBe(200);
    // Notes that are closed to the colleague answer like notes that do not exist.
    for (const closed of [ids.profile, ids.agent, ids.other, ids.archived, ids.held, ids.wording, ids.double, ids.rollup, ids.chunk, ids.conversation, ids.atom, "nothing"]) {
      expect((await mark("ben", id, closed!)).status).toBe(404);
    }
    for (const bad of ["deleted", "WORDS-of-ben", 1, ""]) expect((await mark("ben", id, ids.invoice!, bad)).status).toBe(400);
    // The holder and third people mark nothing through the share.
    for (const who of ["ana", "cem"]) expect((await mark(who, id, ids.invoice!)).status).toBe(404);
    expect(dump()).toEqual(before);
    expect(db().prepare("SELECT item_id, mark FROM walk_marks").all()).toEqual([{ item_id: ids.dunning, mark: "skipped" }]);
    expect(await (await as("ana", "/audit/export")).text()).toContain("walk.mark");
    expect((await mo().chainVerify(web)).problems).toEqual([]);
  });

  it("counts right after a mark, a new version, a new note and a forgotten one", async () => {
    const id = await share();
    const is = async (handedOver: number, takenIn: number, skipped = 0) => {
      expect((await walk(id)).counts).toEqual({ handedOver, takenIn, open: handedOver - takenIn, skipped });
      expect((await counts())[id]).toEqual({ handedOver, takenIn, open: handedOver - takenIn, skipped });
    };
    const stateOf = async (note: string) => (await walk(id)).stops.find((s) => s.id === note)?.state;
    await is(2, 0);
    await mark("ben", id, ids.dunning!);
    await mark("ben", id, ids.invoice!, "skipped");
    await is(2, 1, 1);
    // Looking at it as Ben does, Ana does not learn which notes he has read.
    expect((await walk(id, "ana")).stops.map((s) => s.state)).toEqual(["open", "open"]);
    await mark("ben", id, ids.invoice!, null);
    await is(2, 1);
    // A note that was read and then replaced is open again, and says so.
    const { note: newer } = await json<{ note: string }>(as("ana", `/items/${ids.dunning}/revise`, "POST", { content: "Dunning letters follow after 21 days." }));
    expect(await stateOf(newer)).toBe("changed");
    await is(2, 0);
    await mark("ben", id, newer);
    await mo().addNote(web, { scope: "project:billing", content: "The bank is closed on Fridays.", kind: "fact" });
    await is(3, 1);
    // Forgetting a note forgets its marks.
    await as("ana", `/items/${newer}`, "DELETE");
    await as("ana", `/items/${ids.dunning}`, "DELETE");
    expect(db().prepare("SELECT COUNT(*) AS n FROM walk_marks").get()).toEqual({ n: 0 });
    await is(2, 0);
  });

  it("keeps a record for the holder as of the end, which nothing written later changes", async () => {
    type Rec = { counts: Record<string, number>; notes: { id: string; text: string }[]; closedAt: string; holder: { name: string }; next: string | null };
    const record = (id: string, who = "ana") => as(who, `/shares/${id}/record`);
    const pause = () => new Promise((r) => setTimeout(r, 5));
    const add = async (content: string) => (await mo().addNote(web, { scope: "project:billing", content, kind: "fact" })).id;
    const bank = await add("The bank is closed on Fridays.");
    const vat = await add("VAT is filed every quarter.");
    const byHand = await share();
    const byDate = await share({ email: "cem@example.com" });
    for (const [who, id] of [["ben", byHand], ["cem", byDate]] as const) {
      await mark(who, id, ids.invoice!);
      await mark(who, id, ids.dunning!);
      await mark(who, id, bank, "skipped");
    }
    await pause();
    await as("ana", `/items/${ids.dunning}/revise`, "POST", { content: "Dunning letters follow after 21 days." });
    expect((await record(byHand)).status).toBe(404);
    await pause();
    // The same moment, once as a date that passes and once by hand.
    db().prepare("UPDATE guests SET ends_at = ? WHERE share = ?").run(Date.now(), byDate);
    await control.prepare("UPDATE shares SET ends_at = ? WHERE id = ?").bind(Date.now(), byDate).run();
    expect((await as("ana", `/shares/${byHand}`, "DELETE")).status).toBe(200);
    await pause();

    const first = await json<Rec>(record(byHand));
    expect(first.counts).toEqual({ handedOver: 4, takenIn: 1, open: 3, skipped: 1, changed: 1 });
    expect(first.notes.map((n) => n.text).sort()).toEqual(["Dunning letters follow after 21 days.", "Invoices go out on the first of the month.", "The bank is closed on Fridays.", "VAT is filed every quarter."]);
    const same = async () => {
      for (const id of [byHand, byDate]) {
        const { counts: c, notes } = await json<Rec>(record(id));
        expect({ counts: c, notes }).toEqual({ counts: first.counts, notes: first.notes });
      }
    };
    await same();

    // Written, replaced, reworded, archived and decided after the end.
    await add("Written after the end.");
    await as("ana", `/items/${ids.invoice}/revise`, "POST", { content: "Invoices go out on the fifth." });
    const d = db();
    d.prepare(`INSERT INTO items (id, kind, scope, content, note_kind, trust, client_id, agent, provider, t_event, created_at, origin, updated_at, status, superseded_by, expired_at)
      SELECT 'before', kind, scope, content, note_kind, trust, client_id, agent, provider, t_event, created_at, origin, ?, 'superseded', id, ? FROM items WHERE id = ?`).run(Date.now(), Date.now(), bank);
    d.prepare("INSERT INTO links (src, dst, kind, weight, created_at) VALUES (?, 'before', 'reworded_from', 1, ?)").run(bank, Date.now());
    d.prepare("UPDATE items SET content = 'Reworded after the end.', updated_at = ?1, known_from = ?1 WHERE id = ?2").run(Date.now(), bank);
    d.prepare("UPDATE items SET status = 'archived' WHERE id = ?").run(vat);
    d.prepare("UPDATE promotions SET state = 'dismissed', decided_at = ?").run(Date.now());
    d.prepare("UPDATE items SET scope = 'project:billing', updated_at = ? WHERE id = ?").run(Date.now(), ids.other!);
    await same();

    // Nothing that was closed to the colleague is in it, and nobody but the holder gets it.
    const text = await (await record(byHand)).text();
    expect(text).not.toMatch(/SECRET|after the end/);
    for (const [who, id] of [["ben", byHand], ["cem", byDate], ["cem", byHand]] as const) {
      expect((await record(id, who)).status).toBe(404);
      expect((await as(who, `/shared/${id}/walk`)).status).toBe(404);
    }
    // A forgotten note leaves the record too.
    await as("ana", `/items/${vat}`, "DELETE");
    expect((await json<Rec>(record(byHand))).counts).toEqual({ handedOver: 3, takenIn: 1, open: 2, skipped: 1, changed: 1 });
    env.SHARING = "off";
    expect((await record(byHand)).status).toBe(404);
  });

  it("takes nothing any more once the share is over, on both sides", async () => {
    const id = await share();
    const shut = async () => {
      expect((await as("ben", `/shared/${id}/walk`)).status).toBe(404);
      expect((await mark("ben", id, ids.dunning!)).status).toBe(404);
    };
    await control.prepare("UPDATE users SET suspended_at = 1 WHERE id = 'ben'").run();
    expect((await mark("ben", id, ids.dunning!)).status).not.toBe(200);
    await control.prepare("UPDATE users SET suspended_at = NULL WHERE id = 'ben'").run();
    env.SHARING = "off";
    await shut();
    env.SHARING = "on";
    // Each of the two places alone closes it: the memory's own date first, then the control database's row.
    const { ends_at: ends } = db().prepare("SELECT ends_at FROM guests").get() as { ends_at: number };
    db().prepare("UPDATE guests SET ends_at = ?").run(Date.now());
    await shut();
    db().prepare("UPDATE guests SET ends_at = ?").run(ends);
    expect((await mark("ben", id, ids.dunning!)).status).toBe(200);
    expect((await as("ana", `/shares/${id}`, "DELETE")).status).toBe(200);
    await shut();
    expect(await counts()).toEqual({});
  });
});
