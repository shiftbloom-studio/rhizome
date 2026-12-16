// SPDX-License-Identifier: MIT
// scripts/bench-cloud.mjs: the Wrangler command each `npm run bench:cloud` line becomes.
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script without types
import { params, plan } from "../scripts/bench-cloud.mjs";

describe("bench:cloud", () => {
  it("reads key=value pairs as run params", () => {
    expect(params(["sample=10", "features=none", "extraction=true", "conversations=[1,2]", "vars.DREAMING=off", "baseline=run-1"])).toEqual({
      sample: 10,
      features: "none",
      extraction: true,
      conversations: [1, 2],
      vars: { DREAMING: "off" },
      baseline: "run-1",
    });
    expect(() => params(["sample"])).toThrow(/key=value/);
  });

  it("starts, watches, reads and stops a run of either workflow", () => {
    expect(plan(["start", "smoke", "sample=2"])).toEqual(["workflows", "trigger", "rhizome-bench", '{"sample":2}', "--id", "smoke", "-c", "wrangler.bench.jsonc"]);
    expect(plan(["start", "beam-smoke", "--beam", "conversations=[1]"])).toEqual(["workflows", "trigger", "rhizome-bench-beam", '{"conversations":[1]}', "--id", "beam-smoke", "-c", "wrangler.bench.jsonc"]);
    expect(plan(["status", "smoke"])).toEqual(["workflows", "instances", "describe", "rhizome-bench", "smoke", "-c", "wrangler.bench.jsonc"]);
    expect(plan(["stop", "smoke", "--beam"])).toEqual(["workflows", "instances", "terminate", "rhizome-bench-beam", "smoke", "-c", "wrangler.bench.jsonc"]);
    expect(plan(["results", "smoke"])).toEqual(["r2", "object", "get", "rhizome-bench/runs/smoke/summary.md", "--remote", "--pipe", "-c", "wrangler.bench.jsonc"]);
    expect(plan(["results", "smoke", "results.jsonl"])[3]).toBe("rhizome-bench/runs/smoke/results.jsonl");
    expect(plan(["results", "beam-smoke", "--beam"])[3]).toBe("rhizome-bench/runs/beam-smoke/beam.md");
  });

  it("refuses ids and files that would leave the run's folder", () => {
    expect(() => plan(["start", "../x"])).toThrow(/run id/);
    expect(() => plan(["results", "smoke", "../other/summary.md"])).toThrow(/not a file/);
    expect(() => plan(["start"])).toThrow(/bench:cloud/);
  });
});
