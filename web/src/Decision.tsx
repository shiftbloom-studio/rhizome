// SPDX-License-Identifier: MIT
//
// What a decision rests on, on its own card: the reasons, a way to pick more from the memory, and the
// question when one of them changed.

import { useEffect, useState } from "react";
import { api } from "./api";
import { ReasonQuestion } from "./Journal";
import type { Detail, MemoryItem } from "./types";

type Note = Extract<Detail, { type: "note" | "chunk" }>;

interface Props {
  detail: Note;
  onSelect: (id: string) => void;
  /** The reasons changed: read the card again. */
  onReload: () => void;
  /** Keep (no text) or Revise, for the question with this number. */
  onAnswer: (seq: number, content?: string) => void;
  onError: (message: string) => void;
}

export function DecisionCard({ detail, onSelect, onReload, onAnswer, onError }: Props) {
  const [picking, setPicking] = useState(false);
  const all = detail.reasons ?? [];
  const shown = all.filter((r) => !r.earlier);
  const current = detail.item.status !== "superseded";
  const save = async (ids: string[]) => {
    try {
      await api.setReasons(detail.item.id, ids);
      onReload();
    } catch (err) {
      onError((err as Error).message);
    }
  };
  return (
    <section className="decision" aria-label="Reasons">
      {(detail.questions ?? []).map((c) => (
        <div className="asks" key={c.seq}><ReasonQuestion change={c} open={false} onSelect={onSelect} onAnswer={onAnswer} /></div>
      ))}
      <h4 className="label">rests on</h4>
      {shown.length === 0 && <p className="muted">{current ? "No reasons yet. Pick the notes this decision rests on, and you are asked when one of them changes." : "No reasons were recorded."}</p>}
      <ul className="reasons">
        {shown.map((r) => (
          <li key={r.id}>
            <button className="reason" onClick={() => onSelect(r.id)}>
              <span className="label">{r.scope}{r.status === "superseded" ? " · replaced since" : r.status === "disputed" ? " · contradicts another memory" : ""}</span>
              <span className={r.status === "superseded" ? "before" : ""}>{r.content}</span>
            </button>
            {current && <button className="drop" onClick={() => void save(all.filter((x) => x.id !== r.id).map((x) => x.id))} aria-label={`Take out this reason: ${r.content.slice(0, 80)}`} title="Take out this reason">×</button>}
          </li>
        ))}
      </ul>
      {current && (picking
        ? <ReasonPicker taken={new Set([detail.item.id, ...all.map((r) => r.id)])} onPick={(n) => void save([...all.map((r) => r.id), n.id])} onClose={() => setPicking(false)} />
        : <button className="btn ghost pick" onClick={() => setPicking(true)}>Pick a reason</button>)}
    </section>
  );
}

/** The reasons of a decision that is still being written. */
export function ReasonDraft({ reasons, onChange }: { reasons: MemoryItem[]; onChange: (reasons: MemoryItem[]) => void }) {
  const [picking, setPicking] = useState(false);
  return (
    <div className="reason-draft">
      <span className="label">rests on</span>
      {reasons.length > 0 && (
        <ul className="reasons">
          {reasons.map((r) => (
            <li key={r.id}>
              <span className="reason">{r.content}</span>
              <button type="button" className="drop" onClick={() => onChange(reasons.filter((x) => x.id !== r.id))} aria-label={`Take out this reason: ${r.content.slice(0, 80)}`} title="Take out this reason">×</button>
            </li>
          ))}
        </ul>
      )}
      {picking
        ? <ReasonPicker taken={new Set(reasons.map((r) => r.id))} onPick={(n) => onChange([...reasons, n])} onClose={() => setPicking(false)} />
        : <button type="button" className="btn ghost pick" onClick={() => setPicking(true)}>Pick a reason</button>}
      {reasons.length === 0 && !picking && <p className="muted">You are asked again when one of its reasons changes.</p>}
    </div>
  );
}

/** Finds notes by their words and adds the one that is clicked. It also stands inside a form, which its Enter must not send. */
function ReasonPicker({ taken, onPick, onClose }: { taken: Set<string>; onPick: (note: MemoryItem) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<MemoryItem[] | null>(null);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setFound(null);
      return;
    }
    let live = true;
    const wait = setTimeout(() => {
      api.search(q).then((r) => live && setFound(r.items.filter((i) => i.kind === "note"))).catch(() => live && setFound([]));
    }, 250);
    return () => {
      live = false;
      clearTimeout(wait);
    };
  }, [query]);
  const free = found?.filter((i) => !taken.has(i.id) && i.status !== "superseded").slice(0, 8);
  return (
    <div className="picker">
      <div className="picker-head">
        <input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && e.preventDefault()} placeholder="Search your notes" aria-label="Search for a reason" autoFocus />
        <button type="button" className="btn ghost" onClick={onClose}>Done</button>
      </div>
      {free && free.length === 0 && <p className="muted">No other note matches.</p>}
      {free && free.length > 0 && (
        <ul className="neighbours">
          {free.map((i) => (
            <li key={i.id}>
              <button type="button" onClick={() => onPick(i)}>
                <span className="label">{i.noteKind} · {i.scope}</span>
                <span>{i.content}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
