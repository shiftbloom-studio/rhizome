// SPDX-License-Identifier: MIT
// Working-memory blocks: writes that name the version they replace, the history of earlier
// values, reflection keeping its hands off blocks it did not write, forget and export.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { createClient } from "../src/auth";
import { PROFILE_PROMPT } from "../src/intel";
import { MemoryObject } from "../src/memory-object";
import { MIGRATIONS } from "../src/schema";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { fakeEnv, fakeState } from "./support/fake-do";

let now = Date.UTC(2026, 11, 1, 9);
vi.spyOn(Date, "now").mockImplementation(() => now);
afterAll(() => vi.restoreAllMocks());

const claude: Client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS };
const profileOnly: Client = { ...claude, id: "c2", grants: { read: ["profile"], write: ["profile"] } };
const web: Client = { id: "web:u1", userId: "u1", name: "explorer", agent: "web", provider: "rhizome", grants: { read: ["profile", "project:*", "agent:*"], write: ["profile", "project:*", "agent:*"] } };

// The profile digest names how many notes it was written from, so each rewrite differs.
let reflections = 0;
/** Runs while the model "thinks", e.g. to write the block or forget a note mid-call. */
let duringCall: (() => void) | null = null;
function generate(_model: string, system: string, user: string): string {
  if (system === PROFILE_PROMPT) {
    reflections++;
    if (duringCall) {
      duringCall();
      duringCall = null;
    }
    return `## Profile\n- written from ${user.split("\n").length} notes`;
  }
  return "{}";
}

async function settle(mo: MemoryObject) {
  for (let i = 0; i < 20; i++) {
    now += 5_000;
    await mo.alarm();
  }
}

function setup() {
  const s = fakeState();
  const fake = fakeEnv(generate);
  const mo = new MemoryObject(s.state as never, { ...fake.env, EXTRACTION: "off", DREAMING: "off" } as never);
  return { mo, db: s.db };
}

const put = (mo: MemoryObject, value: string, extra: { label?: string; scope?: string; ifVersion?: number; client?: Client } = {}) =>
  mo.putBlock(extra.client ?? claude, { scope: extra.scope ?? "profile", label: extra.label ?? "working-style", value, ifVersion: extra.ifVersion });

describe("block writes with ifVersion", () => {
  let mo: MemoryObject;
  beforeEach(() => ({ mo } = setup()));

  it("create with 0, replace the version that was read, refuse a stale one", async () => {
    expect((await put(mo, "Short replies.", { ifVersion: 0 })).version).toBe(1);
    await expect(put(mo, "Long replies.", { ifVersion: 0 })).rejects.toThrow(/block changed: working-style is at version 1, not 0/);
    expect((await put(mo, "Short replies, result first.", { ifVersion: 1 })).version).toBe(2);
    await expect(put(mo, "Long replies.", { ifVersion: 1 })).rejects.toThrow(/block changed/);
    expect(mo.listBlocks(claude, ["profile"])[0]).toMatchObject({ value: "Short replies, result first.", version: 2 });
    // Without ifVersion the last write wins, as before.
    expect((await put(mo, "Long replies.")).version).toBe(3);
  });

  it("refuse a version for a block that does not exist yet", async () => {
    await expect(put(mo, "x", { ifVersion: 3 })).rejects.toThrow(/is at version 0, not 3/);
    expect(mo.listBlocks(claude, ["profile"])).toEqual([]);
  });
});

describe("block history", () => {
  let mo: MemoryObject;
  let db: ReturnType<typeof fakeState>["db"];
  beforeEach(() => ({ mo, db } = setup()));

  it("keeps the value an upsert replaced, newest first, and nothing for an unchanged value", async () => {
    await put(mo, "one");
    await put(mo, "two");
    await put(mo, "two");
    await put(mo, "three", { client: profileOnly });
    // INSERT ... ON CONFLICT DO UPDATE fires the UPDATE trigger.
    const versions = mo.blockVersions(claude, ["profile"], "working-style");
    expect(versions.map((v) => [v.version, v.value, v.updatedBy])).toEqual([
      [3, "two", "c1"],
      [1, "one", "c1"],
    ]);
    expect(versions[0]).not.toHaveProperty("charLimit");
    expect(mo.listBlocks(claude, ["profile"])[0]).toMatchObject({ value: "three", version: 4, updatedBy: "c2" });
  });

  it("keeps the last 20 earlier values", async () => {
    for (let i = 1; i <= 25; i++) await put(mo, `value ${i}`);
    const versions = mo.blockVersions(claude, ["profile"], "working-style");
    expect(versions).toHaveLength(20);
    expect(versions[0]).toMatchObject({ version: 24, value: "value 24" });
    expect(versions[19]).toMatchObject({ version: 5, value: "value 5" });
  });

  it("shows only scopes the reader asked for and may read", async () => {
    await put(mo, "profile one");
    await put(mo, "profile two");
    await put(mo, "project one", { scope: "project:site" });
    await put(mo, "project two", { scope: "project:site" });
    expect(mo.blockVersions(claude, ["project:site"], "working-style").map((v) => v.value)).toEqual(["project one"]);
    expect(mo.blockVersions(claude, ["profile", "project:site"], "working-style")).toHaveLength(2);
    expect(mo.blockVersions(claude, [], "working-style")).toEqual([]);
  });

  it("is part of the export, for the scopes the client may read", async () => {
    await put(mo, "profile one");
    await put(mo, "profile two");
    await put(mo, "project one", { scope: "project:site" });
    await put(mo, "project two", { scope: "project:site" });
    expect(mo.exportPage(claude).blockVersions.map((v) => v.scope).sort()).toEqual(["profile", "project:site"]);
    expect(mo.exportPage(profileOnly).blockVersions.map((v) => v.value)).toEqual(["profile one"]);
    // Like blocks, versions come on the first page only.
    expect(mo.exportPage(claude, "zzz").blockVersions).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM block_versions").get()).toEqual({ n: 2 });
  });
});

describe("schema migration 12", () => {
  it("adds the history to an object that has blocks already", () => {
    const { db, state } = fakeState();
    for (const m of MIGRATIONS.slice(0, 11)) db.exec(m);
    db.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '11'), ('user_id', 'u1')");
    db.exec("INSERT INTO blocks (scope, label, value, char_limit, version, updated_at, updated_by) VALUES ('profile', 'working-style', 'old', 2000, 4, 0, 'c1')");
    const mo = new MemoryObject(state as never, fakeEnv(() => "").env as never);
    // Later migrations run too: the object ends at the newest version.
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(12);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: String(MIGRATIONS.length) });
    db.exec("UPDATE blocks SET value = 'new', version = 5");
    expect(mo.blockVersions(claude, ["profile"], "working-style")).toMatchObject([{ version: 4, value: "old" }]);
  });
});

describe("reflection and blocks", () => {
  let mo: MemoryObject;
  let db: ReturnType<typeof fakeState>["db"];
  const digest = () => db.prepare("SELECT value, version, updated_by FROM blocks WHERE scope = 'profile' AND label = 'distilled-profile'").get();
  const note = (content: string) => mo.addNote(claude, { scope: "profile", content, kind: "preference", trust: "user_explicit" });
  async function reflect() {
    await mo.requestReflection(web);
    await settle(mo);
  }
  beforeEach(async () => {
    ({ mo, db } = setup());
    reflections = 0;
    await note("The user writes chat messages in German.");
    await note("The user prefers short replies that lead with the result.");
    await note("The user wants the AGPL license for every project.");
    await settle(mo);
  });

  it("leaves a digest label alone that a person or an agent wrote", async () => {
    await put(mo, "My own profile.", { label: "distilled-profile" });
    await reflect();
    expect(reflections).toBe(0);
    expect(digest()).toMatchObject({ value: "My own profile.", version: 1, updated_by: "c1" });
  });

  it("rewrites its own digest and keeps the value it replaced", async () => {
    await reflect();
    expect(digest()).toMatchObject({ value: "## Profile\n- written from 3 notes", version: 1, updated_by: "system:reflection" });
    await note("The user drinks green tea every morning.");
    await reflect();
    expect(digest()).toMatchObject({ value: "## Profile\n- written from 4 notes", version: 2 });
    expect(mo.blockVersions(claude, ["profile"], "distilled-profile")).toMatchObject([
      { version: 1, value: "## Profile\n- written from 3 notes", updatedBy: "system:reflection" },
    ]);
    // Once a person edits it, it is theirs: the next reflection keeps out.
    await put(mo, "Edited by hand.", { label: "distilled-profile", ifVersion: 2 });
    await note("The user cycles to work.");
    await reflect();
    expect(digest()).toMatchObject({ value: "Edited by hand.", version: 3, updated_by: "c1" });
  });

  it("forgetting a note deletes the digest of its scope and its earlier values, not blocks people wrote", async () => {
    await reflect();
    const tea = await note("The user drinks green tea every morning.");
    await reflect();
    await put(mo, "one");
    await put(mo, "two");
    expect(mo.blockVersions(claude, ["profile"], "distilled-profile")).toHaveLength(1);

    await mo.forget(claude, tea.id);
    expect(digest()).toBeUndefined();
    expect(mo.blockVersions(claude, ["profile"], "distilled-profile")).toEqual([]);
    expect(mo.listBlocks(claude, ["profile"]).map((b) => b.value)).toEqual(["two"]);
    expect(mo.blockVersions(claude, ["profile"], "working-style")).toHaveLength(1);

    // The next reflection writes it again from the notes that are left.
    await reflect();
    expect(digest()).toMatchObject({ value: "## Profile\n- written from 3 notes", version: 1 });
    expect(mo.blockVersions(claude, ["profile"], "distilled-profile")).toEqual([]);
  });

  it("keeps a block a person writes during the model call, new or replacing its digest", async () => {
    let written: Promise<unknown> | undefined;
    duringCall = () => void (written = put(mo, "Mine.", { label: "distilled-profile" }));
    await reflect();
    await written;
    expect(reflections).toBe(1);
    expect(digest()).toMatchObject({ value: "Mine.", version: 1, updated_by: "c1" });

    await mo.deleteBlock(claude, "profile", "distilled-profile");
    await reflect();
    expect(digest()).toMatchObject({ updated_by: "system:reflection", version: 1 });
    await note("The user drinks green tea every morning.");
    duringCall = () => void (written = put(mo, "Mine again.", { label: "distilled-profile" }));
    await reflect();
    await written;
    expect(digest()).toMatchObject({ value: "Mine again.", version: 2, updated_by: "c1" });
    expect(mo.blockVersions(claude, ["profile"], "distilled-profile")).toMatchObject([{ version: 1, updatedBy: "system:reflection" }]);
  });

  it("drops a digest written from a note forgotten during the model call", async () => {
    await reflect();
    const tea = await note("The user drinks green tea every morning.");
    let forgotten: Promise<unknown> | undefined;
    duringCall = () => void (forgotten = mo.forget(claude, tea.id));
    await reflect();
    await forgotten;
    expect(digest()).toBeUndefined();
    expect(mo.blockVersions(claude, ["profile"], "distilled-profile")).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'digest:%'").get()).toEqual({ n: 0 });
    // The next reflection writes it from the notes that are left.
    await reflect();
    expect(digest()).toMatchObject({ value: "## Profile\n- written from 3 notes", version: 1 });
  });
});

describe("deleting a block", () => {
  let mo: MemoryObject;
  let db: ReturnType<typeof fakeState>["db"];
  beforeEach(() => ({ mo, db } = setup()));

  it("deletes the block and all its earlier values, and logs only scope and label", async () => {
    await put(mo, "one");
    await put(mo, "two");
    await put(mo, "kept", { label: "other" });
    expect(mo.deleteBlock(claude, "profile", "working-style")).toBe(true);
    expect(mo.listBlocks(claude, ["profile"]).map((b) => b.label)).toEqual(["other"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM block_versions WHERE label = 'working-style'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT detail FROM audit WHERE action = 'block.delete'").get()).toEqual({ detail: JSON.stringify({ scope: "profile", label: "working-style" }) });
    expect(mo.deleteBlock(claude, "profile", "working-style")).toBe(false);
  });

  it("refuses a scope the client cannot write", async () => {
    await put(mo, "notes", { scope: "project:rhizome" });
    expect(() => mo.deleteBlock(profileOnly, "project:rhizome", "working-style")).toThrow(/project:rhizome/);
    expect(mo.listBlocks(claude, ["project:rhizome"])).toHaveLength(1);
  });
});

describe("REST", () => {
  const HOST = "https://memory.example.com";
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  let env: Record<string, unknown>;
  let key: string;

  beforeEach(async () => {
    const d1 = fakeD1();
    d1.db.exec("INSERT INTO users (id, name, created_at) VALUES ('u1', 'Person', 0)");
    const { mo } = setup();
    env = { ...fakeEnv(generate).env, CONTROL_DB: d1.binding, MEMORY: { idFromName: (n: string) => n, get: () => mo } };
    key = (await createClient(env as never, { userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic" })).apiKey;
  });
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(HOST + path, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(init.headers ?? {}) } }), env as never, ctx);
  const putBlock = (label: string, body: unknown) => call(`/v1/memory/blocks/${label}`, { method: "PUT", body: JSON.stringify(body) });

  it("answers 409 for a stale ifVersion and 400 for a malformed one", async () => {
    expect((await putBlock("working-style", { scope: "profile", value: "one", ifVersion: 0 })).status).toBe(200);
    const stale = await putBlock("working-style", { scope: "profile", value: "two", ifVersion: 0 });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toMatch(/block changed: working-style is at version 1/);
    expect((await putBlock("working-style", { scope: "profile", value: "two", ifVersion: -1 })).status).toBe(400);
    expect((await putBlock("working-style", { scope: "profile", value: "two", ifVersion: 1.5 })).status).toBe(400);
    const ok = await putBlock("working-style", { scope: "profile", value: "two", ifVersion: 1 });
    expect(await ok.json()).toMatchObject({ value: "two", version: 2 });
  });

  it("lists earlier values of a block", async () => {
    await putBlock("working-style", { scope: "profile", value: "one" });
    await putBlock("working-style", { scope: "profile", value: "two" });
    const res = await call("/v1/memory/blocks/working-style/versions");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ versions: [{ scope: "profile", label: "working-style", value: "one", version: 1 }] });
    expect((await call("/v1/memory/blocks/Not_A_Slug/versions")).status).toBe(400);
    const exported = (await (await call("/v1/memory/export")).json()) as { blockVersions: unknown[] };
    expect(exported.blockVersions).toHaveLength(1);
  });

  it("deletes a block in a scope the key may write, 404 when absent, 403 elsewhere", async () => {
    await putBlock("working-style", { scope: "project:rhizome", value: "one" });
    await putBlock("working-style", { scope: "project:rhizome", value: "two" });
    const del = (q: string) => call(`/v1/memory/blocks/working-style${q}`, { method: "DELETE" });
    expect((await del("?scope=agent:someone-else")).status).toBe(403);
    expect((await del("")).status).toBe(404);
    const ok = await del("?scope=project:rhizome");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ deleted: 1, scope: "project:rhizome", label: "working-style" });
    expect(await (await call("/v1/memory/blocks/working-style/versions?scopes=project:rhizome")).json()).toEqual({ versions: [] });
    expect((await del("?scope=project:rhizome")).status).toBe(404);
    expect((await call("/v1/memory/blocks/Not_A_Slug?scope=profile", { method: "DELETE" })).status).toBe(400);
  });
});
