// SPDX-License-Identifier: MIT
// Feature flags from stem or PostHog with env as fallback and override (src/flags.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyFlags, FlagCache, flagSource, flagsUrl, parseFlags, parseStemFlags, STEM_FLAG_KEYS } from "../src/flags";
import { MemoryObject } from "../src/memory-object";
import { DEFAULT_GRANTS } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const ON = { POSTHOG_FLAGS: "on", POSTHOG_KEY: "phc_testtoken1234567890", POSTHOG_HOST: "https://us.i.posthog.com" };
const answer = (flags: Record<string, unknown>) => new Response(JSON.stringify({ flags }), { headers: { "content-type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

describe("flag config", () => {
  it("is off unless POSTHOG_FLAGS=on with a project token and an https host", () => {
    expect(flagsUrl({})).toBeNull();
    expect(flagsUrl({ ...ON, POSTHOG_FLAGS: "off" })).toBeNull();
    expect(flagsUrl({ ...ON, POSTHOG_KEY: "phx_personal_key_000" })).toBeNull();
    expect(flagsUrl({ ...ON, POSTHOG_HOST: "http://us.i.posthog.com" })).toBeNull();
    expect(flagsUrl(ON)).toBe("https://us.i.posthog.com/flags?v=2");
  });
  it("reads enabled flags and skips unknown, failed or malformed ones", () => {
    expect(parseFlags({ flags: { "rhizome-ledger": { enabled: true }, "rhizome-open-loops": { enabled: false }, "rhizome-standing-orders": { enabled: true, failed: true }, other: { enabled: true } } }))
      .toEqual({ LEDGER: true, OPEN_LOOPS: false });
    expect(parseFlags(null)).toEqual({});
    expect(parseFlags({ flags: { "rhizome-ledger": { enabled: "yes" } } })).toEqual({});
  });
  it("fills only unset vars, so env stays the override and kill switch", () => {
    const env = { ...ON, LEDGER: "off", STANDING_ORDERS: "" };
    const out = applyFlags(env, { LEDGER: true, STANDING_ORDERS: true, OPEN_LOOPS: false });
    // A missing flag (DISPUTE_RESOLUTION) is on.
    expect(out).toMatchObject({ LEDGER: "off", STANDING_ORDERS: "on", OPEN_LOOPS: "off", DISPUTE_RESOLUTION: "on" });
    expect(env.STANDING_ORDERS).toBe("");
    // Without POSTHOG_FLAGS every unset var is on, whatever values are passed.
    expect(applyFlags({ LEDGER: undefined, OPEN_LOOPS: "off" }, { LEDGER: false })).toEqual({ LEDGER: "on", OPEN_LOOPS: "off", STANDING_ORDERS: "on", DISPUTE_RESOLUTION: "on", DREAMING: "on", RECORDS: "on" });
    const all = { LEDGER: "off", STANDING_ORDERS: "off", OPEN_LOOPS: "off", DISPUTE_RESOLUTION: "off", DREAMING: "off", RECORDS: "off" };
    expect(applyFlags(all, null)).toBe(all);
  });
});

describe("flag cache", () => {
  it("waits for the first answer, then refreshes only after a minute", async () => {
    let t = 0;
    const fetcher = vi.fn(async (_u: unknown, init?: RequestInit) => {
      expect(JSON.parse(String(init!.body))).toEqual({ api_key: ON.POSTHOG_KEY, distinct_id: "rhizome-deployment" });
      return answer({ "rhizome-open-loops": { enabled: true } });
    });
    const cache = new FlagCache(fetcher as never, () => t);
    await cache.ready(ON);
    expect(cache.apply(ON)).toMatchObject({ OPEN_LOOPS: "on" });
    await cache.ready(ON);
    expect(fetcher).toHaveBeenCalledTimes(1);
    t = 61_000;
    const waits: Promise<unknown>[] = [];
    await cache.ready(ON, { waitUntil: (p) => void waits.push(p) });
    await Promise.all(waits);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("turns unset vars on when PostHog fails, and sends nothing when off", async () => {
    const down = vi.fn(async () => { throw new Error("offline"); });
    const cache = new FlagCache(down as never, () => 0);
    await cache.ready(ON);
    expect(cache.apply(ON)).toMatchObject({ LEDGER: "on", STANDING_ORDERS: "on", OPEN_LOOPS: "on", DISPUTE_RESOLUTION: "on" });
    const off = vi.fn();
    await new FlagCache(off as never).ready({});
    expect(off).not.toHaveBeenCalled();
  });
});

describe("flags from stem", () => {
  const stem = (flags: () => Promise<Record<string, boolean>>) => ({ STEM_FLAGS: "on", STEM: { flags: vi.fn(flags) } });

  it("is off unless STEM_FLAGS=on with the binding, and wins over PostHog", () => {
    expect(flagSource({})).toBeNull();
    expect(flagSource({ STEM_FLAGS: "on" })).toBeNull();
    expect(flagSource({ STEM: { flags: async () => ({}) } })).toBeNull();
    expect(flagSource(ON)).toBe("posthog");
    expect(flagSource({ ...ON, ...stem(async () => ({})) })).toBe("stem");
  });
  it("uses stem's names and skips unknown flags and values that are not booleans", () => {
    expect(STEM_FLAG_KEYS).toEqual({ LEDGER: "ledger", STANDING_ORDERS: "standing-orders", OPEN_LOOPS: "open-loops", DISPUTE_RESOLUTION: "dispute-resolution", DREAMING: "dreaming", RECORDS: "records" });
    expect(parseStemFlags({ ledger: false, dreaming: true, "open-loops": "off", other: false })).toEqual({ LEDGER: false, DREAMING: true });
    expect(parseStemFlags(null)).toEqual({});
  });
  it("reads stem once a minute, never asks PostHog, and a flag removed in stem is on again", async () => {
    let t = 0;
    let answer: Record<string, boolean> = { records: false, dreaming: false, ledger: true };
    const env = { ...ON, ...stem(async () => answer) };
    const posthog = vi.fn();
    const cache = new FlagCache(posthog as never, () => t);
    await cache.ready(env);
    expect(cache.apply(env)).toMatchObject({ RECORDS: "off", DREAMING: "off", LEDGER: "on", OPEN_LOOPS: "on" });
    // A var set in env still wins.
    expect(cache.apply({ ...env, RECORDS: "on" })).toMatchObject({ RECORDS: "on", DREAMING: "off" });
    await cache.ready(env);
    expect(env.STEM.flags).toHaveBeenCalledTimes(1);
    answer = { records: false };
    t = 61_000;
    const waits: Promise<unknown>[] = [];
    await cache.ready(env, { waitUntil: (p) => void waits.push(p) });
    await Promise.all(waits);
    expect(env.STEM.flags).toHaveBeenCalledTimes(2);
    expect(cache.apply(env)).toMatchObject({ RECORDS: "off", DREAMING: "on" });
    expect(posthog).not.toHaveBeenCalled();
  });
  it("turns unset vars on when stem fails, and keeps the last answer when a later read fails", async () => {
    const down = stem(async () => { throw new Error("stem is not reachable"); });
    const first = new FlagCache(undefined, () => 0);
    await first.ready(down);
    expect(first.apply(down)).toMatchObject({ LEDGER: "on", STANDING_ORDERS: "on", OPEN_LOOPS: "on", DISPUTE_RESOLUTION: "on", DREAMING: "on", RECORDS: "on" });
    let t = 0;
    let fail = false;
    const env = stem(async () => { if (fail) throw new Error("gone"); return { ledger: false }; });
    const cache = new FlagCache(undefined, () => t);
    await cache.ready(env);
    fail = true;
    t = 61_000;
    await cache.refresh(env);
    expect(cache.apply(env)).toMatchObject({ LEDGER: "off" });
  });
  it("gives up on a stem that doesn't answer within 1.5 seconds", async () => {
    vi.useFakeTimers();
    try {
      const env = stem(() => new Promise(() => {}));
      const cache = new FlagCache(undefined, () => 0);
      const ready = cache.ready(env);
      await vi.advanceTimersByTimeAsync(1_500);
      await ready;
      expect(cache.apply(env)).toMatchObject({ LEDGER: "on", RECORDS: "on" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("in the memory object", () => {
  it("turns off open loops from PostHog when OPEN_LOOPS is unset, and env on wins", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer({ "rhizome-open-loops": { enabled: false } })));
    const client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS } as never;
    const make = async (vars: Record<string, unknown>) => {
      const s = fakeState();
      const mo = new MemoryObject(s.state as never, { ...fakeEnv(() => "{}").env, ...vars } as never);
      await new Promise((r) => setTimeout(r, 0));
      return mo;
    };
    const flagged = await make(ON);
    expect(() => flagged.openLoop(client, { scope: "profile", content: "Ask about the invoice." })).toThrow(/not allowed/);
    const forced = await make({ ...ON, OPEN_LOOPS: "on" });
    expect(() => forced.openLoop(client, { scope: "profile", content: "Ask about the invoice." })).not.toThrow();
    const fromStem = await make({ STEM_FLAGS: "on", STEM: { flags: async () => ({ "open-loops": false }) } } as never);
    expect(() => fromStem.openLoop(client, { scope: "profile", content: "Ask about the invoice." })).toThrow(/not allowed/);
    const plain = await make({});
    expect(() => plain.openLoop(client, { scope: "profile", content: "Ask about the invoice." })).not.toThrow();
  });
});
