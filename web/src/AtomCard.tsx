// SPDX-License-Identifier: MIT
import { TRUST_COLOR } from "./colors";
import { ClaimPathView } from "./ClaimPath";
import type { Atom, ClaimPath } from "./types";

export const RELATION: Record<string, { out: string; in: string }> = {
  because: { out: "because of", in: "the cause of" },
  supports: { out: "a reason for", in: "rests on" },
  led_to: { out: "led to", in: "came from" },
  part_of: { out: "part of", in: "has as a part" },
  refines: { out: "makes more precise", in: "made more precise by" },
  contradicts: { out: "contradicts", in: "contradicted by" },
  same_as: { out: "the same as", in: "the same as" },
  blocked_by: { out: "blocked by", in: "blocks" },
  source: { out: "from", in: "the source of" },
  depends_on: { out: "written after reading", in: "read before writing" },
  replaces: { out: "replaces", in: "replaced by" },
  replaced_by: { out: "replaced by", in: "replaces" },
};

/** How exact a time is known, as the options that show no more than that. */
const PRECISION: Record<string, Intl.DateTimeFormatOptions> = {
  year: { year: "numeric" },
  month: { year: "numeric", month: "long" },
  day: { dateStyle: "medium" },
};
const when = (iso: string, precision = "day") =>
  // Days, months and years are stored as their first moment in UTC.
  new Date(iso).toLocaleString(undefined, PRECISION[precision] ? { ...PRECISION[precision], timeZone: "UTC" } : { dateStyle: "medium", timeStyle: "short" });
const words = (key: string) => key.replace(/_/g, " ");
const shown = (v: unknown) => (typeof v === "object" && v !== null ? Object.values(v).join(" ") : String(v));

/** One claim with everything its fields say, and what it is linked to. */
export function AtomCard({ atom, path, trust, givenTo, onSelect }: { atom: Atom; path: ClaimPath; givenTo: string[]; trust: string; onSelect: (id: string) => void }) {
  const until = atom.validTo ? ` until ${when(atom.validTo)}` : "";
  const told = new Set([...path.causes, ...path.results].map((s) => s.id));
  const linked = atom.linked.filter((l) => !told.has(l.id) || l.rel === "contradicts" || l.rel === "same_as");
  const rows: [string, string][] = [
    ["whose view", atom.holder],
    ["written by", `${atom.agent} · ${atom.provider}`],
    ["when", when(atom.occurredAt, atom.precision)],
    ...(atom.validFrom || atom.validTo ? [["holds", `${atom.validFrom ? `from ${when(atom.validFrom)}` : ""}${until}`.trim()] as [string, string]] : []),
    ...(atom.machine ? [["machine", atom.machine] as [string, string]] : []),
    ["sphere", words(atom.sphere)],
    ["sensitivity", words(atom.sensitivity)],
    ...Object.entries(atom.fields).map(([key, values]) => [words(key), values.map(shown).join(", ")] as [string, string]),
    ["confirmed", `${atom.confirmations}×`],
    ["recalled", `${atom.accessCount}×`],
    ...(givenTo.length ? [["given to", givenTo.join(", ")] as [string, string]] : []),
  ];
  return (
    <>
      <p className="label">{atom.mode} · {atom.scope}</p>
      <p className="content">{atom.claim}</p>
      {atom.state === "superseded" && <p className="status superseded">Replaced by a newer memory. Recall returns the newer one.</p>}
      <ClaimPathView path={path} onSelect={onSelect} />
      <dl className="facts">
        <dt>source</dt>
        <dd><i className="dot" style={{ background: TRUST_COLOR[atom.trust] }} />{trust}</dd>
        {rows.map(([name, value]) => [<dt key={name}>{name}</dt>, <dd key={`${name}-value`}>{value}</dd>])}
      </dl>
      {linked.length > 0 && (
        <>
          <h4 className="label">connected</h4>
          <ul className="neighbours">
            {linked.map((l) => (
              <li key={`${l.rel}-${l.direction}-${l.id}`}>
                <button onClick={() => onSelect(l.id)}>
                  <span className={`label${l.rel === "contradicts" ? " red" : ""}`}>{RELATION[l.rel]?.[l.direction] ?? words(l.rel)}</span>
                  <span>{l.label || l.id}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
