// SPDX-License-Identifier: MIT
//
// The flag vars below (LEDGER, STANDING_ORDERS, OPEN_LOOPS, DISPUTE_RESOLUTION, DREAMING, RECORDS) default to ON.
// A var that is set ("on" or "off") always wins, so env stays the kill switch. An unset var takes the value
// of its flag from one of two places:
//
//   stem     STEM_FLAGS=on with the STEM service binding: stem's AppGateway answers flags() with what an
//            operator set on stem's Flags page. The names are STEM_FLAG_KEYS ("ledger", "open-loops", ...).
//   PostHog  POSTHOG_FLAGS=on (with POSTHOG_KEY and POSTHOG_HOST): the names are FLAGS ("rhizome-ledger", ...).
//
// stem wins when both are configured; PostHog is not asked then. Without either, or when the source is
// unreachable, slow (over 1.5 s), or the flag is missing or failed to evaluate, the var is "on". A flag read
// never fails a request.
//
// Flags are evaluated once for the whole deployment (one fixed distinct_id for PostHog, the app for stem),
// not per person: the Worker lists tools and the Durable Object enforces them, and both must agree.
// Nothing about people is sent.

export const FLAGS = {
  LEDGER: "rhizome-ledger",
  STANDING_ORDERS: "rhizome-standing-orders",
  OPEN_LOOPS: "rhizome-open-loops",
  DISPUTE_RESOLUTION: "rhizome-dispute-resolution",
  DREAMING: "rhizome-dreaming",
  RECORDS: "rhizome-records",
} as const;

export type FlagVar = keyof typeof FLAGS;

/** The same flags by their names in stem, where the app already says whose they are. */
export const STEM_FLAG_KEYS = Object.fromEntries(Object.entries(FLAGS).map(([v, key]) => [v, key.replace(/^rhizome-/, "")])) as Record<FlagVar, string>;

/** The one call of stem's AppGateway that flags need (stem: src/gateway.ts). */
export type StemFlags = { flags(): Promise<Record<string, boolean>> };
export type FlagEnv = { STEM_FLAGS?: string; STEM?: StemFlags; POSTHOG_FLAGS?: string; POSTHOG_KEY?: string; POSTHOG_HOST?: string } & { [K in FlagVar]?: string };
type Values = Partial<Record<FlagVar, boolean>>;

const DISTINCT_ID = "rhizome-deployment";
const TTL_MS = 60_000;
const TIMEOUT_MS = 1_500;

/** The flags endpoint, or null when PostHog flags are off or not configured. */
export function flagsUrl(env: FlagEnv): string | null {
  if ((env.POSTHOG_FLAGS ?? "").trim().toLowerCase() !== "on") return null;
  if (!/^phc_[A-Za-z0-9_-]{10,}$/.test(env.POSTHOG_KEY?.trim() ?? "")) return null;
  try {
    const url = new URL(env.POSTHOG_HOST?.trim() ?? "");
    return url.protocol === "https:" ? `${url.origin}/flags?v=2` : null;
  } catch {
    return null;
  }
}

/** stem's flags(), or null when STEM_FLAGS is not "on" or the STEM binding is missing. */
export function stemFlags(env: FlagEnv): StemFlags | null {
  if ((env.STEM_FLAGS ?? "").trim().toLowerCase() !== "on") return null;
  return env.STEM ? env.STEM : null;
}

/** Where flags come from: stem first, then PostHog, or null when neither is configured. */
export function flagSource(env: FlagEnv): "stem" | "posthog" | null {
  if (stemFlags(env)) return "stem";
  return flagsUrl(env) ? "posthog" : null;
}

/** Reads stem's `{ key: boolean }`. Unknown flags and values that are not booleans are left out. */
export function parseStemFlags(body: unknown): Values {
  const out: Values = {};
  if (!body || typeof body !== "object") return out;
  for (const [v, key] of Object.entries(STEM_FLAG_KEYS) as [FlagVar, string][]) {
    const on = (body as Record<string, unknown>)[key];
    if (typeof on === "boolean") out[v] = on;
  }
  return out;
}

/** Reads `{ flags: { key: { enabled } } }` (flags v2). Unknown or errored flags are left out. */
export function parseFlags(body: unknown): Values {
  const flags = (body as { flags?: Record<string, { enabled?: unknown; failed?: unknown }> } | null)?.flags;
  const out: Values = {};
  if (!flags || typeof flags !== "object") return out;
  for (const [v, key] of Object.entries(FLAGS) as [FlagVar, string][]) {
    const f = flags[key];
    if (f && typeof f.enabled === "boolean" && f.failed !== true) out[v] = f.enabled;
  }
  return out;
}

/** The env with every unset flag var resolved: the value from stem or PostHog when there is one, otherwise "on".
 * Set vars and non-flag fields are untouched. */
export function applyFlags<T extends FlagEnv>(env: T, values: Values | null): T {
  const from = flagSource(env) ? values : null;
  let out: T | null = null;
  for (const v of Object.keys(FLAGS) as FlagVar[]) {
    if ((env[v] ?? "").trim() !== "") continue;
    out ??= { ...env };
    (out as FlagEnv)[v] = from?.[v] === false ? "off" : "on";
  }
  return out ?? env;
}

/** Per-isolate cache: the first use waits for the source (at most 1.5 s), later ones refresh in the background. */
export class FlagCache {
  private values: Values | null = null;
  private at = -Infinity;
  private pending: Promise<void> | null = null;

  constructor(private fetcher: typeof fetch = (...a) => fetch(...a), private now = () => Date.now()) {}

  /** One read of the configured source. Rejects when it fails or takes longer than 1.5 s. */
  private async load(env: FlagEnv): Promise<Values | null> {
    const stem = stemFlags(env);
    if (stem) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("stem flags timed out")), TIMEOUT_MS); });
      try {
        return parseStemFlags(await Promise.race([stem.flags(), late]));
      } finally {
        clearTimeout(timer);
      }
    }
    const r = await this.fetcher(flagsUrl(env)!, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: env.POSTHOG_KEY!.trim(), distinct_id: DISTINCT_ID }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.ok) return parseFlags(await r.json());
    void r.body?.cancel();
    return null;
  }

  /** Reads when stale. Never throws; a failed read keeps the last values and retries after the TTL. */
  refresh(env: FlagEnv): Promise<void> {
    const source = flagSource(env);
    if (!source || this.now() - this.at < TTL_MS) return Promise.resolve();
    this.pending ??= this.load(env)
      .then((values) => {
        if (!values) return;
        // stem lists every flag it has, so a flag removed there is back on its default. PostHog answers are merged as before.
        this.values = source === "stem" ? values : { ...this.values, ...values };
      })
      .catch(() => {})
      .finally(() => {
        this.at = this.now();
        this.pending = null;
      });
    return this.pending;
  }

  /** Waits only before the first answer; afterwards it refreshes in the background (waitUntil). */
  async ready(env: FlagEnv, bg?: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    if (!flagSource(env)) return;
    if (this.at === -Infinity) return this.refresh(env);
    const p = this.refresh(env);
    if (typeof bg?.waitUntil === "function") bg.waitUntil(p);
  }

  apply<T extends FlagEnv>(env: T): T {
    return applyFlags(env, this.values);
  }
}
