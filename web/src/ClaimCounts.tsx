// SPDX-License-Identifier: MIT
//
// Counts by field: pick what a claim can say about itself, such as its outcome, and see where on the map
// which value stands. A picked value also writes its number under every district (CanopyView).

import { useEffect, useState } from "react";
import { api } from "./api";
import { regionId, scopeLabel } from "./canopyData";
import type { ClaimPage, FieldCounts } from "./types";

/** A value that is shown on the map: region id -> what its caption says. */
export type Counted = ReadonlyMap<string, string>;

const words = (key: string) => key.replace(/_/g, " ");
const claims = (n: number) => `${n.toLocaleString()} ${n === 1 ? "claim" : "claims"}`;
/** The part of a scope that belongs to no topic. */
const REST = "~";
/** Places shown before the list is opened up. */
const PLACES = 8;

export function ClaimCounts({ scopes, onCount, onFocus, onSelect }: { scopes: string[] | null; onCount: (counted: Counted | null) => void; onFocus: (scope: string) => void; onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [field, setField] = useState<string | undefined>(undefined);
  const [data, setData] = useState<FieldCounts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [value, setValue] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [cell, setCell] = useState<string | null>(null);
  const wanted = scopes?.join(",");

  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(null);
    setCell(null);
    api.fieldCounts(wanted?.split(",").filter(Boolean), field)
      .then((d) => {
        if (!live) return;
        setData(d);
        setValue((v) => (d.values.some((x) => x.value === v) ? v : null));
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [open, wanted, field]);

  useEffect(() => {
    const picked = open && data ? data.values.find((v) => v.value === value) : undefined;
    if (!picked || !data) return onCount(null);
    const by = new Map<string, number>();
    for (const p of data.places) by.set(p.scope, (by.get(p.scope) ?? 0) + (p.counts[picked.value] ?? 0));
    onCount(new Map([...by].filter(([, n]) => n > 0).map(([scope, n]) => [regionId(scope), `${words(picked.label)}: ${n.toLocaleString()}`])));
  }, [open, data, value, onCount]);

  const places = data && value !== null ? data.places.filter((p) => p.counts[value]).sort((a, b) => b.counts[value]! - a.counts[value]!) : [];
  return (
    <section>
      <h2 className="label">claims by field</h2>
      <p className="muted small">Count what your claims say about themselves, for example where something failed.</p>
      <button className="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Close the counts" : "Count claims"}</button>
      {open && error && <p className="muted small claim-counts-says" role="alert">Not counted: {error}. Close the counts and open them again to retry.</p>}
      {open && !error && !data && <p className="label claim-counts-says">counting</p>}
      {open && !error && data && data.fields.length === 0 && <p className="muted small claim-counts-says">No claims in these scopes yet. Agents record them while they work.</p>}
      {open && !error && data?.field && (
        <div className="claim-counts">
          <select aria-label="Field to count by" value={data.field} onChange={(e) => { setValue(null); setAll(false); setField(e.target.value); }}>
            {data.fields.map((f) => <option key={f.key} value={f.key}>{words(f.key)}</option>)}
          </select>
          <p className="muted small">{data.fields.find((f) => f.key === data.field)?.description}</p>
          <ul className="legend pick" aria-label={`Values of ${words(data.field)}. Pick one to see where it stands.`}>
            {data.values.map((v) => (
              <li key={v.value}>
                <button aria-pressed={value === v.value} onClick={() => { setValue(value === v.value ? null : v.value); setAll(false); setCell(null); }}>
                  <span />
                  <span>{words(v.label)}</span>
                  <span className="label">{v.claims.toLocaleString()}</span>
                </button>
              </li>
            ))}
          </ul>
          {data.values.length === 0 && <p className="muted small">No current claim has this field.</p>}
          {data.others > 0 && <p className="muted small">{data.others.toLocaleString()} rarer {data.others === 1 ? "value is" : "values are"} not listed.</p>}
          {value !== null && places.length > 0 && (
            <>
              <h3 className="label">where</h3>
              <ul className="claim-places">
                {places.slice(0, all ? undefined : PLACES).map((p) => (
                  <li key={p.cell}>
                    <button aria-expanded={cell === p.cell} onClick={() => { if (cell !== p.cell) onFocus(p.scope); setCell(cell === p.cell ? null : p.cell); }}>
                      <span>{scopeLabel(p.scope)}{p.topic === REST ? "" : ` · ${p.label}`}</span>
                      <span className="label">{p.counts[value]!.toLocaleString()}</span>
                    </button>
                    {cell === p.cell && <Claims key={`${data.field}-${value}`} scope={p.scope} topic={p.topic} field={data.field!} value={value} total={p.counts[value]!} onSelect={onSelect} />}
                  </li>
                ))}
              </ul>
              {!all && places.length > PLACES && <button className="link" onClick={() => setAll(true)}>Show all {places.length.toLocaleString()} places</button>}
            </>
          )}
        </div>
      )}
    </section>
  );
}

/** The claims behind one number, newest first. */
function Claims({ scope, topic, field, value, total, onSelect }: { scope: string; topic: string; field: string; value: string; total: number; onSelect: (id: string) => void }) {
  const [page, setPage] = useState<ClaimPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.fieldClaims(scope, topic, field, value).then((p) => live && setPage(p)).catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [scope, topic, field, value]);
  if (error) return <p className="muted small" role="alert">Not loaded: {error}</p>;
  if (!page) return <p className="label">loading {claims(total)}</p>;
  return (
    <>
      <ul className="neighbours">
        {page.claims.map((c) => (
          <li key={c.id}>
            <button onClick={() => onSelect(c.id)}>
              <span className="label">{c.mode} · {new Date(c.at).toLocaleDateString(undefined, { dateStyle: "medium" })}</span>
              <span>{c.claim}</span>
            </button>
          </li>
        ))}
      </ul>
      {page.more && <p className="muted small">The newest {page.claims.length} of {claims(total)}.</p>}
    </>
  );
}
