// SPDX-License-Identifier: MIT
//
// Before you hand over: what somebody else would find in one project, and what they would miss. Only
// the person whose memory it is sees this. A few findings at a time, one thing to do for each, no score.

import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import type { ChecklistPage, Finding, FindingKind } from "./types";

/** Findings shown per list, and with "Show more". */
const FEW = 3;
const MANY = 50;

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });
const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const nameOf = (scope: string) => scope.replace(/^project:/, "");

const LISTS = [
  ["names", "named, never explained"],
  ["source", "known from one place only"],
  ["open", "still open"],
  ["conflict", "says two things"],
] as const;

/** What a finding asks, and the words on its one button. */
export function askOf(f: Finding): { asks: string; button: string } {
  switch (f.kind) {
    case "name": return { asks: `What is ${f.text}? ${count(f.notes ?? 0, "note names", "notes name")} it, none says what it is.`, button: "Explain it" };
    case "why": return { asks: "Why was this decided? Only the outcome is written down.", button: "Write the reason" };
    case "reported": return { asks: "Is this right? An agent reported it, and you have not confirmed it.", button: "Yes, it is right" };
    case "loop": return { asks: "How does this stand?", button: "Answer" };
    case "reason": return { asks: "Does this decision still stand? One of its reasons changed.", button: "Look at it" };
    case "quiet": return { asks: `Where do things stand? The newest note here is from ${f.at ? day(f.at) : "a while ago"}.`, button: "Write it down" };
    case "conflict": return { asks: f.other ? "Which of these holds?" : "Does this hold? It contradicts another note.", button: "It holds" };
  }
}

interface Props {
  /** The project to look at; null for the one written to last. */
  scope: string | null;
  onScope: (scope: string) => void;
  onSelect: (id: string) => void;
  /** Something was written or confirmed: the map is out of date. */
  onChanged: (message: string) => void;
  onError: (message: string) => void;
  onClose: () => void;
}

export function Checklist({ scope, onScope, onSelect, onChanged, onError, onClose }: Props) {
  const [page, setPage] = useState<ChecklistPage | null>(null);
  const [all, setAll] = useState(false);
  const load = useCallback(async () => {
    try {
      setPage(await api.checklist(scope, all ? MANY : FEW));
    } catch (err) {
      onError(String((err as Error).message));
    }
    // onError is a new function on every render of the page around it.
  }, [scope, all]);
  useEffect(() => {
    void load();
  }, [load]);

  const project = page?.project;
  /** Runs one step and reads the lists again. `said` tells the person what came of it, when notes changed. */
  const run = async (step: Promise<unknown>, said?: string) => {
    try {
      await step;
      if (said) onChanged(said);
    } catch (err) {
      onError(`Not saved: ${(err as Error).message}.`);
    }
    await load();
  };
  const settle = (kind: FindingKind, ref: string, how: "answer" | "hand" | "dismiss" | "reopen", text?: string) => api.settleFinding(project!.scope, kind, ref, how, text);
  const shown = project ? LISTS.filter(([id]) => project.lists[id].items.length > 0) : [];

  return (
    <section className="results journal checklist" aria-label="Before you hand over">
      <header>
        <span className="label">before you hand over</span>
        <button className="close" onClick={onClose} aria-label="Close">×</button>
      </header>
      {page && page.projects.length === 0 && <p className="muted">There is no project in this memory yet. Notes in a project are what somebody else could take over; your profile is not.</p>}
      {project && (
        <>
          <select value={project.scope} onChange={(e) => { setAll(false); onScope(e.target.value); }} aria-label="Project">
            {page.projects.map((s) => <option key={s} value={s}>{nameOf(s)}</option>)}
          </select>
          <Finds project={project} onSaid={nameOf(project.scope)} />
          <p className="muted">Only you see this page. Opening it shares nothing.</p>
          {shown.length === 0 && <p>Nothing stands out as missing.</p>}
          {shown.map(([id, title]) => (
            <div key={id}>
              <h4 className="label">{title}</h4>
              <ol>
                {project.lists[id].items.map((f) => (
                  <li key={`${f.kind}/${f.ref}`}>
                    <Item
                      finding={f}
                      onSelect={onSelect}
                      onConfirm={(note) => run(api.confirm(note), "Confirmed.")}
                      onAnswer={(text) => run(settle(f.kind, f.kind === "name" ? f.text : f.ref, "answer", text), "Saved as a note in your words.")}
                      onHand={() => run(settle(f.kind, f.ref, "hand"))}
                      onDismiss={(why) => run(settle(f.kind, f.ref, "dismiss", why))}
                    />
                  </li>
                ))}
              </ol>
            </div>
          ))}
          {!all && LISTS.some(([id]) => project.lists[id].more) && <button className="btn ghost" onClick={() => setAll(true)}>Show more</button>}
          {project.settled.length > 0 && (
            <details>
              <summary className="label">set aside</summary>
              <ul className="aside">
                {project.settled.map((s) => (
                  <li key={`${s.kind}/${s.ref}`}>
                    <span className="label">{s.as === "handed" ? "left for the next person" : `not needed: ${s.why}`}</span>
                    <span className="text">{s.text}</span>
                    <button className="link" onClick={() => void run(settle(s.kind, s.ref, "reopen"))}>Put it back</button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}

function Finds({ project: { finds, newest }, onSaid }: { project: NonNullable<ChecklistPage["project"]>; onSaid: string }) {
  const why = finds.decisions === 0 ? "" : `, among them ${count(finds.decisions, "decision", "decisions")}, ${finds.withReasons === finds.decisions ? (finds.decisions === 1 ? "with its reason" : "all with their reasons") : `${finds.withReasons.toLocaleString()} with ${finds.withReasons === 1 ? "its reason" : "their reasons"}`}`;
  return (
    <p className="finds">
      In {onSaid}, somebody else would find {count(finds.notes, "note", "notes")}{why}.
      {finds.from && finds.to && (day(finds.from) === day(finds.to) ? ` All are from ${day(finds.to)}.` : ` They run from ${day(finds.from)} to ${day(finds.to)}.`)}
      {finds.topics.length > 0 && ` Most are about ${finds.topics.join(", ")}.`}
      {newest && ` The lists below come from the newest ${newest.toLocaleString()} notes.`}
    </p>
  );
}

interface ItemProps {
  finding: Finding;
  onSelect: (id: string) => void;
  onConfirm: (note: string) => Promise<void>;
  onAnswer: (text: string) => Promise<void>;
  onHand: () => Promise<void>;
  onDismiss: (why: string) => Promise<void>;
}

function Item({ finding: f, onSelect, onConfirm, onAnswer, onHand, onDismiss }: ItemProps) {
  const [mode, setMode] = useState<"rest" | "answer" | "dismiss">("rest");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const words = askOf(f);
  const act = async (step: Promise<void>) => {
    setBusy(true);
    await step;
    setBusy(false);
  };
  const back = () => {
    setMode("rest");
    setText("");
  };
  const main = () => {
    if (f.kind === "reported" || f.kind === "conflict") void act(onConfirm(f.ref));
    else if (f.kind === "reason") onSelect(f.ref);
    else setMode("answer");
  };
  const onNote = f.kind !== "name" && f.kind !== "loop";
  return (
    <article>
      <p className="did">{words.asks}</p>
      {onNote && <button onClick={() => onSelect(f.ref)} title="Open this note"><span className="text">{f.text}</span></button>}
      {f.kind === "loop" && <p className="why">{f.text}</p>}
      {f.other && mode === "rest" && <p className="foot-line answer"><button className="btn ghost" disabled={busy} onClick={main}>This one holds</button></p>}
      {f.other && <button onClick={() => onSelect(f.other!.id)} title="Open this note"><span className="text">{f.other.text}</span></button>}
      {mode === "rest" && (
        <>
          <p className="foot-line answer">
            {f.other
              ? <button className="btn ghost" disabled={busy} onClick={() => void act(onConfirm(f.other!.id))}>This one holds</button>
              : <button className="btn ghost" disabled={busy} onClick={main}>{words.button}</button>}
          </p>
          <p className="foot-line else">
            <button className="link" disabled={busy} onClick={() => void act(onHand())}>Leave it for the next person</button>
            <button className="link" disabled={busy} onClick={() => setMode("dismiss")}>Not needed</button>
          </p>
        </>
      )}
      {mode !== "rest" && (
        <form
          className="revise"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) void act(mode === "answer" ? onAnswer(text.trim()) : onDismiss(text.trim()));
          }}
        >
          {mode === "answer"
            ? <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={7000} aria-label="Your answer" placeholder="In your own words" autoFocus />
            : (
              <>
                <input value={text} onChange={(e) => setText(e.target.value)} maxLength={300} aria-label="Why it is not needed" placeholder="Why not?" list="not-needed" autoFocus />
                <datalist id="not-needed"><option value="Everyone here knows this" /><option value="It no longer matters" /></datalist>
              </>
            )}
          <p className="foot-line answer">
            <button className="btn" type="submit" disabled={busy || !text.trim()}>{mode === "answer" ? "Save note" : "Set aside"}</button>
            <button className="btn ghost" type="button" onClick={back}>Cancel</button>
          </p>
        </form>
      )}
    </article>
  );
}
