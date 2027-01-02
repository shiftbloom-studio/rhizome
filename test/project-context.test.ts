import { beforeEach, describe, expect, it, vi } from "vitest";
import { failure, mcpResponse, type McpOptions, type MemoryApi } from "../src/mcp";
import { MemoryObject } from "../src/memory-object";
import { DEFAULT_GRANTS, type Client } from "../src/scopes";
import { fakeD1 } from "./support/fake-d1";
import { embedText, fakeEnv, fakeState } from "./support/fake-do";

/** What an agent gets when it starts on one project of many, over MCP. */
const claude: Client = { id: "c1", userId: "u1", name: "Claude", agent: "claude", provider: "anthropic", grants: DEFAULT_GRANTS };
const DAY = 86_400_000;
let now = Date.UTC(2026, 11, 20, 9);
vi.spyOn(Date, "now").mockImplementation(() => now);

let mo: MemoryObject;
let db: ReturnType<typeof fakeState>["db"];
type Result = { content: { text: string }[]; isError?: boolean; structuredContent?: { context?: string; results: { content: string; held_until?: string }[]; records?: { total: number; rows: unknown[] }[] } };
async function tool(name: string, args: Record<string, unknown>, opts: McpOptions = {}, memory: unknown = mo): Promise<Result & { text: string }> {
  const res = await mcpResponse(memory as MemoryApi, claude, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, "test", undefined, opts);
  const { result } = (await res.json()) as { result: Result };
  return { ...result, text: result.content[0]!.text };
}
async function settle() {
  for (let i = 0; i < 10; i++) {
    now += 5_000;
    await mo.alarm();
  }
}
const project = (name: string) => ({ entities: [{ name, type: "project" }] });
const block = (scope: string, label: string, value: string, at: number) =>
  db.prepare("INSERT INTO blocks (scope, label, value, char_limit, updated_at, updated_by) VALUES (?, ?, ?, 2000, ?, 'system:reflection')").run(scope, label, value, at);

beforeEach(() => {
  now = Date.UTC(2026, 11, 20, 9);
  const s = fakeState();
  db = s.db;
  const env = { ...fakeEnv(() => JSON.stringify({ facts: [], entities: [] })).env, CONTROL_DB: fakeD1().binding, EXTRACTION: "off", DREAMING: "off", LEDGER: "on", ATOMS: "on", RECORDS: "on" };
  mo = new MemoryObject(s.state as never, env as never);
});

describe("get_context for a project", () => {
  it("says what the project is, leaves other projects out and hands out a handle", async () => {
    await tool("remember", { content: "stem is the studio's own sign-in service.", scope: "project", project: "studio", ...project("stem") });
    await tool("remember", { content: "The user wants stem reviews in one batch.", scope: "project", project: "stem" });
    await tool("remember", { content: "The user writes in German.", scope: "profile", said_by_user: true });
    await mo.recordAtoms(claude, { scope: "agent:claude", context: { project: "airplane" }, atoms: [{ claim: "Only the sounds are to be done.", mode: "rule", said_by_user: true }] });
    await mo.recordAtoms(claude, { scope: "agent:claude", context: { project: "some-folder", repo: "studio/stem" }, atoms: [{ claim: "Tokens last an hour.", mode: "fact" }] });

    const { text } = await tool("get_context", { project: "stem" });
    expect(text).toContain("## About stem, noted in other projects");
    expect(text).toContain("- [project:studio, note, agent_inference, 2026-12-20] stem is the studio's own sign-in service.");
    expect(text).toContain("Tokens last an hour.");
    expect(text).not.toContain("Only the sounds");
    // The project first, then the profile.
    expect(text.indexOf("reviews in one batch")).toBeLessThan(text.indexOf("writes in German"));
    expect(text).toMatch(/Conversation handle: rhizome:\w+\./);
    // Without a project nothing is foreign.
    expect((await tool("get_context", {})).text).toContain("Only the sounds");
  });

  it("does not hand out what a walled project noted about another", async () => {
    await tool("remember", { content: "stem is what the client pays for.", scope: "project", project: "client", ...project("stem") });
    mo.setWall({ ...claude, id: "web:u1", agent: "web" }, "client", ["project:client"]);
    expect((await tool("get_context", { project: "stem" })).text).not.toContain("client pays");
  });

  it("dates the summary and puts what came after it first", async () => {
    await tool("remember", { content: "The old plan is settled.", scope: "project", project: "stem", said_by_user: true });
    now += DAY;
    block("project:stem", "summary", "Next: build the flaps.", now);
    now += DAY;
    await tool("remember", { content: "The flaps are built.", scope: "project", project: "stem" });
    const { text } = await tool("get_context", { project: "stem" });
    expect(text).toContain("## summary (project:stem, written 2026-12-21)");
    expect(text).toContain("1 note is newer than this summary, the last from 2026-12-22.");
    expect(text.indexOf("The flaps are built.")).toBeLessThan(text.indexOf("The old plan is settled."));
  });

  it("drops a note after its last day, and recall says that it is over", async () => {
    await tool("remember", { content: "At most two helpers at once.", scope: "profile", said_by_user: true, valid_to: "2026-12-21" });
    expect((await tool("get_context", {})).text).toContain("two helpers");
    now += 2 * DAY;
    expect((await tool("get_context", {})).text).not.toContain("two helpers");
    expect((await tool("recall", { query: "how many helpers" })).structuredContent!.results[0]).toMatchObject({ held_until: "2026-12-21" });
    expect((await tool("remember", { content: "x", valid_to: "2026-12-01" })).text).toContain("must not be in the past");
    for (const day of ["2026-13-45", "2027-02-31"]) expect((await tool("remember", { content: "x", valid_to: day })).text).toContain("valid_to must be a day");
  });
});

describe("recall over MCP", () => {
  it("keeps to the limit for the whole answer and lists no records for a project's name", async () => {
    await mo.addEpisode(claude, { scope: "profile", messages: [{ role: "user", content: "stem looks fine today" }] });
    for (let i = 0; i < 30; i++) await mo.addNote(claude, { scope: "profile", content: `stem release number ${i} went out.` });
    await tool("remember", { content: "stem is the studio's own sign-in service.", scope: "profile", said_by_user: true, ...project("stem") });
    const file = (category: string) => {
      db.exec("DELETE FROM records; DELETE FROM record_labels");
      db.exec(`INSERT INTO records (item_id, type, category, model, created_at) SELECT id, 'event', '${category}', 'm', 1 FROM items WHERE kind = 'note'`);
      const inside = mo.records as unknown as { labelCache: null; saveLabel(label: string, vector: number[]): void };
      inside.labelCache = null;
      inside.saveLabel(category, embedText(category));
    };
    await settle();
    for (const [category, listed] of [["stem", false], ["release", true]] as const) {
      file(category);
      const { structuredContent: out } = await tool("recall", { query: category === "stem" ? "What is stem?" : "every release", limit: 6 });
      const rows = (out!.records ?? []).flatMap((g) => g.rows);
      expect(rows.length > 0).toBe(listed);
      expect(rows.length + out!.results.length).toBeLessThanOrEqual(6);
      if (!listed) expect(out!.results[0]!.content).toContain("sign-in service");
    }
    // The extraction may have filed the project as a tool. Its scope still says that it is one.
    db.exec("UPDATE entities SET type = 'tool' WHERE key = 'stem'");
    file("stem");
    expect((await tool("recall", { query: "What is stem?", limit: 6 })).structuredContent!.records).toBeDefined();
    await tool("remember", { content: "Tokens last ten minutes.", scope: "project", project: "stem" });
    file("stem");
    expect((await tool("recall", { query: "What is stem?", limit: 6 })).structuredContent!.records).toBeUndefined();
  });

  it("brings the profile and the project's summary once to an agent that never called get_context", async () => {
    await tool("remember", { content: "Tests run with vitest.", scope: "project", project: "stem" });
    block("profile", "distilled-profile", "Answers in German.", now);
    block("project:stem", "summary", "stem signs people in.", now);
    now += 60 * 60_000;
    const first = await tool("recall", { query: "tests vitest", project: "stem" });
    expect(first.structuredContent!.context).toContain("stem signs people in.");
    expect(first.text).toContain("Answers in German.");
    expect((await tool("recall", { query: "tests vitest", project: "stem" })).structuredContent!.context).toBeUndefined();
    // Another conversation of the same connection has not seen it.
    expect((await tool("recall", { query: "tests vitest", conversation: "other" })).structuredContent!.context).not.toContain("stem signs");
  });
});

describe("a memory that does not answer", () => {
  const down = (e: object) => ({ context: async () => { throw Object.assign(new Error("Network connection lost."), e); }, addNote: async () => { throw Object.assign(new Error("Network connection lost."), e); } });

  it("is asked once more over a new connection, but only to read", async () => {
    const again = vi.fn(() => mo as unknown as MemoryApi);
    expect((await tool("get_context", {}, { again }, down({ retryable: true }))).isError).toBeUndefined();
    expect(again).toHaveBeenCalledTimes(1);
    expect((await tool("remember", { content: "x" }, { again }, down({ retryable: true }))).isError).toBe(true);
    expect((await tool("get_context", {}, { again }, down({ retryable: true, overloaded: true }))).text).toContain("too many requests");
    expect(again).toHaveBeenCalledTimes(1);
  });

  it("names the kind of cause and never the error's own words", () => {
    expect(failure(new Error("SQLITE_ERROR: near 'secret note'"), "abc")).toBe("The memory service failed: its storage did not answer. Try again. Reference: abc");
    expect(failure(new Error("something about a secret note"), "abc")).not.toContain("secret");
  });
});
