// SPDX-License-Identifier: MIT
//
// Why a claim is there and what followed from it, over several steps. Each step opens its own card.

import type { ClaimPath, PathStep } from "./types";

/** What a step is to the one it belongs to. */
const CAUSE: Record<string, string> = { because: "cause", led_to: "led to it", supports: "reason", blocked_by: "in its way" };
const RESULT: Record<string, string> = { because: "came of it", led_to: "came of it", supports: "rests on it", blocked_by: "held up by it" };

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

export function ClaimPathView({ path, onSelect }: { path: ClaimPath; onSelect: (id: string) => void }) {
  if (!path.causes.length && !path.results.length) return null;
  return (
    <>
      <Steps title="why" steps={path.causes} says={CAUSE} onSelect={onSelect} />
      <Steps title="what followed" steps={path.results} says={RESULT} onSelect={onSelect} />
      {path.more && <p className="muted small">There is more. Open a step to follow it further.</p>}
    </>
  );
}

function Steps({ title, steps, says, onSelect }: { title: string; steps: PathStep[]; says: Record<string, string>; onSelect: (id: string) => void }) {
  if (!steps.length) return null;
  return (
    <>
      <h4 className="label">{title}</h4>
      <ol className="claim-path">
        {steps.map((s) => (
          <li key={s.id} style={{ marginLeft: (s.depth - 1) * 14 }}>
            <button onClick={() => onSelect(s.id)}>
              <span className="what">
                {says[s.rel] ?? s.rel} · {day(s.at)}
                {s.status === "superseded" ? " · replaced since" : s.status === "disputed" ? " · contradicts another memory" : ""}
                {s.setBy === "dreaming" ? " · link found by dreaming" : ""}
              </span>
              <span className={s.status === "superseded" ? "before" : ""}>{s.label}</span>
            </button>
          </li>
        ))}
      </ol>
    </>
  );
}
