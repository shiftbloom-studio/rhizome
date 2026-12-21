// SPDX-License-Identifier: MIT
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { MemoryObject } from "../src/memory-object";
import { LocalNamespace } from "../src/node/durable";
import { fakeEnv } from "./support/fake-do";

const dir = mkdtempSync(join(tmpdir(), "rhizome-health-"));
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("answers 503 while memories do not start, says nothing about why, and recovers", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const base = fakeEnv(() => "").env as object;
  /** A fresh namespace on the same files, as after a deploy. */
  const health = async () => {
    now += 60_000;
    const MEMORY = new LocalNamespace(dir, MemoryObject as never, () => base as never);
    const res = await worker.fetch(new Request("https://memory.example/v1/health"), { ...base, MEMORY } as never, { waitUntil() {}, passThroughOnException() {} } as never);
    const body = (await res.json()) as Record<string, unknown>;
    MEMORY.close();
    return { status: res.status, body };
  };
  const version = (change: number) => {
    const db = new DatabaseSync(join(dir, "health-check.sqlite"));
    db.prepare("UPDATE meta SET value = CAST(value AS INTEGER) + ? WHERE key = 'schema_version'").run(change);
    db.close();
  };

  expect(await health()).toMatchObject({ status: 200, body: { ok: true } });
  expect(readdirSync(dir).filter((f) => f.endsWith(".sqlite"))).toEqual(["health-check.sqlite"]);

  version(-1); // the last migration runs again and fails, as in the outage of 2026-12-17
  const down = await health();
  expect(down.status).toBe(503);
  expect(down.body).toEqual({ ok: false, version: expect.any(String), error: "the memory does not open" });
  expect(String(log.mock.calls[0]?.[1])).toMatch(/already exists|duplicate column name/);

  // One server that keeps running: it starts without the broken memory, and opens it once it is repaired.
  const running = new LocalNamespace(dir, MemoryObject as never, () => base as never);
  expect(await running.resumeAll()).toBe(0);
  const memory = () => running.get(running.idFromName("health-check")) as unknown as { ping(): Promise<true> };
  await expect(memory().ping()).rejects.toThrow(/already exists|duplicate column name/);
  version(1);
  expect(await memory().ping()).toBe(true);
  running.close();

  expect((await health()).status).toBe(200);
});
