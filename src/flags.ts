// SPDX-License-Identifier: MIT
//
// The flag vars below (LEDGER, STANDING_ORDERS, OPEN_LOOPS, DISPUTE_RESOLUTION, DREAMING, RECORDS, SHARING, ATOMS, FADING) default to ON.
// A var that is set ("on" or "off") always wins, so env stays the kill switch. An unset var takes the value
// of its flag in stem when STEM_FLAGS=on and the STEM service binding is there: stem's AppGateway answers
// flags() with what an operator set on stem's Flags page for this app. The names are in FLAGS ("ledger",
// "open-loops", ...): on -> "on", off -> "off".
//
// Without STEM_FLAGS, or when stem is unreachable, slow (over 1.5 s), or doesn't list the flag, the var is
// "on". A flag read never fails a request.
//
// Flags are one value for the whole deployment, not per person: the Worker lists tools and the Durable
// Object enforces them, and both must agree. Nothing about people is sent.

import { modelsOff } from "./env";

export const FLAGS = {
  LEDGER: "ledger",
  STANDING_ORDERS: "standing-orders",
  OPEN_LOOPS: "open-loops",
  DISPUTE_RESOLUTION: "dispute-resolution",
  DREAMING: "dreaming",
  RECORDS: "records",
  SHARING: "sharing",
  ATOMS: "atoms",
  FADING: "fading",
} as const;

export type FlagVar = keyof typeof FLAGS;

/** The one call of stem's AppGateway that flags need (stem: src/gateway.ts). */
export type StemFlags = { flags(): Promise<Record<string, boolean>> };
export type FlagEnv = { STEM_FLAGS?: string; STEM?: StemFlags; MODELS?: string } & { [K in FlagVar]?: string };

/** Flags whose feature calls a model. MODELS=off turns them off, whatever env or stem says. */
const NEED_MODELS: readonly FlagVar[] = ["DISPUTE_RESOLUTION", "DREAMING", "RECORDS"];
type Values = Partial<Record<FlagVar, boolean>>;

const TTL_MS = 60_000;
const TIMEOUT_MS = 1_500;

/** stem's flags(), or null when STEM_FLAGS is not "on" or the STEM binding is missing. */
export function stemFlags(env: FlagEnv): StemFlags | null {
  if ((env.STEM_FLAGS ?? "").trim().toLowerCase() !== "on") return null;
  return env.STEM ? env.STEM : null;
}

/** Reads stem's `{ key: boolean }`. Unknown flags and values that are not booleans are left out. */
export function parseFlags(body: unknown): Values {
  const out: Values = {};
  if (!body || typeof body !== "object") return out;
  for (const [v, key] of Object.entries(FLAGS) as [FlagVar, string][]) {
    const on = (body as Record<string, unknown>)[key];
    if (typeof on === "boolean") out[v] = on;
  }
  return out;
}

/** The env with every unset flag var resolved: the value from stem when there is one, otherwise "on".
 * Set vars and non-flag fields are untouched, except that MODELS=off turns off the flags that need a model. */
export function applyFlags<T extends FlagEnv>(env: T, values: Values | null): T {
  const from = stemFlags(env) ? values : null;
  let out: T | null = null;
  for (const v of Object.keys(FLAGS) as FlagVar[]) {
    if ((env[v] ?? "").trim() !== "") continue;
    out ??= { ...env };
    (out as FlagEnv)[v] = from?.[v] === false ? "off" : "on";
  }
  if (modelsOff(env)) {
    out ??= { ...env };
    for (const v of NEED_MODELS) (out as FlagEnv)[v] = "off";
  }
  return out ?? env;
}

/** Per-isolate cache: the first use waits for stem (at most 1.5 s), later ones refresh in the background. */
export class FlagCache {
  private values: Values | null = null;
  private at = -Infinity;
  private pending: Promise<void> | null = null;

  constructor(private now = () => Date.now()) {}

  /** One read of stem's flags. Rejects when it fails or takes longer than 1.5 s. */
  private async load(stem: StemFlags): Promise<Values> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("stem flags timed out")), TIMEOUT_MS); });
    try {
      return parseFlags(await Promise.race([stem.flags(), late]));
    } finally {
      clearTimeout(timer);
    }
  }

  /** Reads when stale. Never throws; a failed read keeps the last values and retries after the TTL. */
  refresh(env: FlagEnv): Promise<void> {
    const stem = stemFlags(env);
    if (!stem || this.now() - this.at < TTL_MS) return Promise.resolve();
    this.pending ??= this.load(stem)
      // stem lists every flag it has, so a flag removed there is back on its default.
      .then((values) => { this.values = values; })
      .catch(() => {})
      .finally(() => {
        this.at = this.now();
        this.pending = null;
      });
    return this.pending;
  }

  /** Waits only before the first answer; afterwards it refreshes in the background (waitUntil). */
  async ready(env: FlagEnv, bg?: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    if (!stemFlags(env)) return;
    if (this.at === -Infinity) return this.refresh(env);
    const p = this.refresh(env);
    if (typeof bg?.waitUntil === "function") bg.waitUntil(p);
  }

  apply<T extends FlagEnv>(env: T): T {
    return applyFlags(env, this.values);
  }
}
