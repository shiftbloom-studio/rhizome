// SPDX-License-Identifier: MIT
//
// The health check opens a memory for real, because the Worker can answer while no memory starts
// (a migration that fails, for example). It has a memory of its own for this, always empty and
// linked to no person, so it never opens anyone's notes. That memory lives on between releases,
// so it goes through every migration like the others do.
import type { Env } from "./env";

/** People's memories are named "user:<id>", so no person can ever get this one. */
const CHECK_MEMORY = "health-check";
/** The route is public: one check per isolate in this time, however often it is asked. */
const KEEP_MS = 30_000;
/** Below the 5 seconds the Docker health check waits. */
const TIMEOUT_MS = 4_000;

let last: { at: number; ok: boolean } | undefined;

/** Whether a memory starts and answers. The reason for a failure goes to the log only. */
export async function memoryOpens(env: Env): Promise<boolean> {
  const now = Date.now();
  if (last && now - last.at < KEEP_MS) return last.ok;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ok = false;
  try {
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer after ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS); });
    await Promise.race([env.MEMORY.get(env.MEMORY.idFromName(CHECK_MEMORY)).ping(), late]);
    ok = true;
  } catch (e) {
    console.error("health check: the memory does not open:", e);
  } finally {
    clearTimeout(timer);
  }
  last = { at: now, ok };
  return ok;
}
