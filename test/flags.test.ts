// SPDX-License-Identifier: MIT
// Feature flags from stem with env as fallback and override (src/flags.ts).
import { describe, expect, it, vi } from "vitest";
import { applyFlags, FlagCache, FLAGS, parseFlags, stemFlags } from "../src/flags";
import { MemoryObject } from "../src/memory-object";
import { DEFAULT_GRANTS } from "../src/scopes";
import { fakeEnv, fakeState } from "./support/fake-do";

const stem = (flags: () => Promise<Record<string, boolean>>) => ({ STEM_FLAGS: "on", STEM: { flags: vi.fn(flags) } });
const ON = stem(async () => ({}));

describe("flag config", () => {
  it("is off unless STEM_FLAGS=on with the binding", () => {
    expect(stemFlags({})).toBeNull();
    expect(stemFlags({ STEM_FLAGS: "on" })).toBeNull();
    expect(stemFlags({ STEM: ON.STEM })).toBeNull();
    expect(stemFlags({ ...ON, STEM_FLAGS: "off" })).toBeNull();
    expect(stemFlags({ ...ON, STEM_FLAGS: " On " })).toBe(ON.STEM);
  });
  it("uses stem's names and skips unknown flags and values that are not booleans", () => {
    expect(FLAGS).toEqual({ LEDGER: "ledger", STANDING_ORDERS: "standing-orders", OPEN_LOOPS: "open-loops", DISPUTE_RESOLUTION: "dispute-resolution", DREAMING: "dreaming", RECORDS: "records", SHARING: "sharing", ATOMS: "atoms", FADING: "fading" });
    expect(parseFlags({ ledger: false, dreaming: true, "open-loops": "off", other: false })).toEqual({ LEDGER: false, DREAMING: true });
    expect(parseFlags(null)).toEqual({});
  });
  it("fills only unset vars, so env stays the override and kill switch", () => {
    const env = { ...ON, LEDGER: "off", STANDING_ORDERS: "" };
    const out = applyFlags(env, { LEDGER: true, STANDING_ORDERS: true, OPEN_LOOPS: false });
    // A missing flag (DISPUTE_RESOLUTION) is on.
    expect(out).toMatchObject({ LEDGER: "off", STANDING_ORDERS: "on", OPEN_LOOPS: "off", DISPUTE_RESOLUTION: "on" });
    expect(env.STANDING_ORDERS).toBe("");
    // Without STEM_FLAGS every unset var is on, whatever values are passed.
    expect(applyFlags({ LEDGER: undefined, OPEN_LOOPS: "off" }, { LEDGER: false })).toEqual({ LEDGER: "on", OPEN_LOOPS: "off", STANDING_ORDERS: "on", DISPUTE_RESOLUTION: "on", DREAMING: "on", RECORDS: "on", SHARING: "on", ATOMS: "on", FADING: "on" });
    const all = { LEDGER: "off", STANDING_ORDERS: "off", OPEN_LOOPS: "off", DISPUTE_RESOLUTION: "off", DREAMING: "off", RECORDS: "off", SHARING: "off", ATOMS: "off", FADING: "off" };
    expect(applyFlags(all, null)).toBe(all);
  });
});

describe("without stem flags", () => {
  it("lets every feature be switched by its own var, and asks no stem", async () => {
    const vars = Object.keys(FLAGS);
    for (const off of vars) {
      // A binding that is there for sign-in is still not asked when STEM_FLAGS is unset.
      for (const env of [{ [off]: "off" }, { [off]: "off", STEM: ON.STEM }]) {
        const cache = new FlagCache();
        await cache.ready(env);
        const out = cache.apply(env) as Record<string, unknown>;
        for (const v of vars) expect(out[v], `${v} with ${off}=off`).toBe(v === off ? "off" : "on");
      }
    }
    expect(ON.STEM.flags).not.toHaveBeenCalled();
  });
});

describe("flag cache", () => {
  it("waits for the first answer, reads stem once a minute, and a flag removed in stem is on again", async () => {
    let t = 0;
    let answer: Record<string, boolean> = { records: false, dreaming: false, ledger: true };
    const env = stem(async () => answer);
    const cache = new FlagCache(() => t);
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
  });
  it("turns unset vars on when stem fails, keeps the last answer when a later read fails, and asks nothing when off", async () => {
    const down = stem(async () => { throw new Error("stem is not reachable"); });
    const first = new FlagCache(() => 0);
    await first.ready(down);
    expect(first.apply(down)).toMatchObject({ LEDGER: "on", STANDING_ORDERS: "on", OPEN_LOOPS: "on", DISPUTE_RESOLUTION: "on", DREAMING: "on", RECORDS: "on", SHARING: "on" });
    let t = 0;
    let fail = false;
    const env = stem(async () => { if (fail) throw new Error("gone"); return { ledger: false }; });
    const cache = new FlagCache(() => t);
    await cache.ready(env);
    fail = true;
    t = 61_000;
    await cache.refresh(env);
    expect(cache.apply(env)).toMatchObject({ LEDGER: "off" });
    const off = { ...stem(async () => ({ ledger: false })), STEM_FLAGS: "" };
    await new FlagCache().ready(off);
    expect(off.STEM.flags).not.toHaveBeenCalled();
  });
  it("gives up on a stem that doesn't answer within 1.5 seconds", async () => {
    vi.useFakeTimers();
    try {
      const env = stem(() => new Promise(() => {}));
      const cache = new FlagCache(() => 0);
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
  it("turns off open loops from stem when OPEN_LOOPS is unset, and env on wins", async () => {
    const off = stem(async () => ({ "open-loops": false }));
    const client = { id: "c1", userId: "u1", name: "Claude Code", agent: "claude-code", provider: "anthropic", grants: DEFAULT_GRANTS } as never;
    const make = async (vars: Record<string, unknown>) => {
      const s = fakeState();
      const mo = new MemoryObject(s.state as never, { ...fakeEnv(() => "{}").env, ...vars } as never);
      await new Promise((r) => setTimeout(r, 0));
      return mo;
    };
    const flagged = await make(off);
    expect(() => flagged.openLoop(client, { scope: "profile", content: "Ask about the invoice." })).toThrow(/not allowed/);
    const forced = await make({ ...off, OPEN_LOOPS: "on" });
    expect(() => forced.openLoop(client, { scope: "profile", content: "Ask about the invoice." })).not.toThrow();
    const plain = await make({});
    expect(() => plain.openLoop(client, { scope: "profile", content: "Ask about the invoice." })).not.toThrow();
  });
});
