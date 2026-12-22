// The Node build as people run it: the bundled server as its own process behind a sign-in proxy
// (AUTH_MODE=proxy), two people, one shared project. The rules themselves are tested in shares.test.ts.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const SECRET = "p".repeat(32);
const ADMIN = { authorization: "Bearer admin-token" };
let dir: string;
let base: string;
let port: number;
let server: ChildProcess | undefined;

async function start() {
  let log = "";
  // In an empty folder, so a developer's own .env is not read.
  const child = spawn(process.execPath, [join(ROOT, "dist/node/server.mjs")], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, PORT: String(port), DATA_DIR: join(dir, "data"), MODELS: "off", ADMIN_TOKEN: "admin-token",
      AUTH_MODE: "proxy", PROXY_AUTH_HEADER: "Remote-Email", PROXY_AUTH_SECRET: SECRET, SESSION_SECRET: "s".repeat(32),
    },
  });
  server = child;
  await new Promise<void>((ok, fail) => {
    const read = (b: Buffer) => {
      log += b;
      if (log.includes("rhizome listening")) ok();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", () => fail(new Error(`the server stopped: ${log}`)));
  });
  // The line is printed a moment before the port accepts connections.
  for (let i = 0; i < 100 && !(await fetch(`${base}/v1/health`).catch(() => null)); i++) await new Promise((r) => setTimeout(r, 20));
}

async function stop() {
  if (!server || server.exitCode !== null) return;
  const gone = once(server, "exit");
  server.kill("SIGTERM");
  await gone;
}

const call = async (path: string, headers: Record<string, string>, body?: unknown, method = body ? "POST" : "GET") => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (await r.json().catch(() => null)) as any };
};
const as = (who: string, path: string, body?: unknown, method?: string) =>
  call(`/ui/api${path}`, { "remote-email": `${who}@example.com`, "x-rhizome-proxy-secret": SECRET, "x-rhizome": "1" }, body, method);

beforeAll(async () => {
  execFileSync(process.execPath, ["scripts/build-node.mjs"], { cwd: ROOT, stdio: "ignore" });
  dir = mkdtempSync(join(tmpdir(), "rhizome-node-"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  port = (probe.address() as { port: number }).port;
  probe.close();
  await once(probe, "close");
  base = `http://127.0.0.1:${port}`;
  await start();
}, 30_000);

afterAll(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

it("opens one project to a second person, nothing else, and closes it on the date also after a restart", async () => {
  for (const who of ["ana", "ben", "cem"]) {
    const made = await call("/v1/admin/users", ADMIN, { name: who });
    expect((await call(`/v1/admin/users/${made.body.id}`, ADMIN, { email: `${who}@example.com` }, "PATCH")).status).toBe(200);
  }
  const note = async (scope: string, content: string) => (await as("ana", "/notes", { scope, content })).body.id as string;
  const invoice = await note("project:billing", "Invoices go out on the first of the month.");
  const salary = await note("project:hiring", "Invoices from the recruiter are too high.");
  const tea = await note("profile", "Invoices make Ana nervous.");
  expect([invoice, salary, tea].every((id) => typeof id === "string")).toBe(true);

  const until = Date.now() + 5_000;
  const opened = await as("ana", "/shares", { scope: "project:billing", email: "ben@example.com", purpose: "absence", until: new Date(until).toISOString() });
  expect(opened.status).toBe(201);
  const id = opened.body.id as string;

  expect((await as("ben", "/shares")).body.received).toMatchObject([{ id, scope: "project:billing", holder: { name: "ana" } }]);
  expect((await as("ben", `/shared/${id}/note?id=${invoice}`)).status).toBe(200);
  for (const other of [salary, tea]) expect((await as("ben", `/shared/${id}/note?id=${other}`)).status).toBe(404);
  const found = await as("ben", `/shared/${id}/search`, { query: "invoices" });
  expect(found.body.notes.map((n: { id: string }) => n.id)).toEqual([invoice]);
  expect((await as("cem", `/shared/${id}`)).status).toBe(404);
  // The walk: Ben marks the note, Ana sees the count, and both are still there after a restart.
  const mark = () => as("ben", `/shared/${id}/walk/mark`, { id: invoice, mark: "read" }, "PUT");
  expect((await mark()).body).toEqual({ counts: { handedOver: 1, takenIn: 1, open: 0, skipped: 0 }, stop: { id: invoice, state: "read" } });
  expect((await as("ana", "/shares/walks")).body.counts[id]).toMatchObject({ takenIn: 1, open: 0 });
  // Without the proxy's secret the name in the header counts for nothing.
  expect((await call(`/ui/api/shared/${id}`, { "remote-email": "ben@example.com", "x-rhizome": "1" })).status).not.toBe(200);

  await stop();
  await start();
  expect((await as("ben", `/shared/${id}`)).status).toBe(200);
  expect((await as("ben", `/shared/${id}/walk`)).body).toMatchObject({ stops: [{ id: invoice, state: "read" }], counts: { takenIn: 1 } });
  expect(Date.now()).toBeLessThan(until);
  await new Promise((r) => setTimeout(r, until - Date.now() + 5));
  expect((await as("ben", `/shared/${id}`)).status).toBe(404);
  expect((await mark()).status).toBe(404);
  expect((await as("ben", "/shares")).body.received).toEqual([]);
  expect((await as("ana", "/shares")).body.given[0].reads[0].reads).toBeGreaterThanOrEqual(3);
}, 30_000);

it("lists what an agent did under its name, without the text of what was forgotten and without another person's agents", async () => {
  const people: Record<string, { person: string; key: Record<string, string> }> = {};
  for (const who of ["dora", "emil"]) {
    const made = await call("/v1/admin/users", ADMIN, { name: who });
    await call(`/v1/admin/users/${made.body.id}`, ADMIN, { email: `${who}@example.com` }, "PATCH");
    const agent = await call("/v1/admin/clients", ADMIN, { userId: made.body.id, name: `${who}'s agent`, agent: "test", provider: "test" });
    people[who] = { person: made.body.id, key: { authorization: `Bearer ${agent.body.apiKey}` } };
  }
  const { key } = people.dora!;
  const kept = (await call("/v1/memory/notes", key, { content: "The office opens at nine.", scope: "profile" })).body.id as string;
  const gone = (await call("/v1/memory/notes", key, { content: "The door code is on the shelf.", scope: "profile" })).body.id as string;
  await call("/v1/memory/notes", people.emil!.key, { content: "Emil keeps bees.", scope: "profile" });
  expect((await as("dora", `/items/${gone}`, undefined, "DELETE")).status).toBe(200);

  const log = (await as("dora", "/activity?limit=200")).body;
  expect(log.agents.map((a: { name: string }) => a.name)).toEqual(["dora's agent"]);
  expect(log.activity.map((r: { action: string }) => r.action)).toEqual(["forget.item", "note.add", "note.add", "key.issue", "link.changed"]);
  expect(log.texts).toEqual({ [kept]: "The office opens at nine." });
  expect(JSON.stringify(log)).not.toMatch(/door code|bees/);
});
