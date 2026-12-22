// SPDX-License-Identifier: MIT
//
// Bringing in what ChatGPT or Gemini remembers about the person. Neither has an export for it, so the person copies it
// there and pastes it here. The server reads the list and answers what would be kept; nothing is stored until the
// person has seen that and saves it.

import { useEffect, useRef, useState } from "react";
import { type Assistant, api, type MemoryPreview } from "./api";
import { ASSISTANT } from "./assistants";
import { scopeLabel } from "./canopyData";

/** Same limit as the server's (MAX_IMPORT_CHARS). */
const MAX_CHARS = 200_000;

/** The menus as of December 2026. */
const WHERE: Record<Assistant, string> = {
  chatgpt: "In ChatGPT, open Settings, Personalization, Memory. Copy your saved memories or the memory summary and paste them here.",
  gemini: "In Gemini, open Settings, Personal Intelligence, Instructions for Gemini. Copy what stands there and paste it here.",
};

/** Asks an assistant for the whole list in a shape that parseMemoryList (src/importers.ts) reads. */
const QUESTION = "List everything you have saved in memory about me, including the instructions I gave you. Put it in one code block, one entry per line, as [YYYY-MM-DD] text, or [unknown] text when you do not know the date. Keep the saved wording. Leave nothing out, and add nothing that is not saved.";

interface Draft {
  from: Assistant;
  scope: string;
  text: string;
  preview: MemoryPreview | null;
  /** Entries the person does not want, by position. */
  off: ReadonlySet<number>;
  confirmed: boolean;
}
const BLANK: Draft = { from: "chatgpt", scope: "profile", text: "", preview: null, off: new Set(), confirmed: false };
/** Outlives the panel, which gives way when a note is opened on the map. */
let kept = BLANK;

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" });

interface Props {
  scopes: string[];
  onClose: () => void;
  onDone: (added: number) => void;
}

export function MemoryPaste({ scopes, onClose, onDone }: Props) {
  const [draft, setDraft] = useState(kept);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const top = useRef<HTMLParagraphElement>(null);
  const change = (next: Partial<Draft>) => {
    kept = { ...kept, ...next };
    setDraft(kept);
  };
  const { from, scope, text, preview, off, confirmed } = draft;
  const name = ASSISTANT[from]!;
  const known = new Set(preview?.known);
  const chosen = preview?.entries.filter((_, i) => !known.has(i) && !off.has(i)) ?? [];
  const place = scope === "profile" ? "your profile" : scope.startsWith("project:") ? scopeLabel(scope) : scope;

  // The form gives way to the list, and the list to the result: whoever reads by ear or keyboard starts at its top.
  const step = result ? 2 : preview ? 1 : 0;
  const before = useRef(step);
  useEffect(() => {
    if (before.current !== step) top.current?.focus();
    before.current = step;
  }, [step]);

  const read = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      change({ preview: await api.previewMemories(scope, text), off: new Set(), confirmed: false });
    } catch (err) {
      setProblem(`The list could not be read: ${(err as Error).message}. Your text is still here.`);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const { added, skipped, waiting } = await api.saveMemories({ scope, from, confirmed, entries: chosen.map(({ text, at }) => ({ text, at })) });
      kept = { ...BLANK, from };
      setResult([
        added ? `Saved ${count(added, "note", "notes")} in ${place}. The dream journal lists them, and "Take back" there deletes them again.` : "Nothing new. All of it was already there.",
        added && skipped ? `${count(skipped, "was", "were")} there already.` : "",
        waiting ? `Search finds them by words now. ${count(waiting, "text still has", "texts still have")} to be prepared for search by meaning. That goes on in the background and takes at most the imports' share of the day's model volume.` : "",
      ].filter(Boolean).join(" "));
      onDone(added);
    } catch (err) {
      setProblem(`Not saved: ${(err as Error).message}. Your list is still here.`);
    } finally {
      setBusy(false);
    }
  };
  const copy = () => navigator.clipboard.writeText(QUESTION).then(() => setCopied("yes"), () => setCopied("no"));

  return (
    <section className="results folder-import memory-paste" aria-label="Bring in what an assistant remembers">
      <header>
        <span className="label">bring in · {name}</span>
        <button className="close" onClick={onClose} aria-label="Close">×</button>
      </header>
      {result ? (
        <>
          <p ref={top} tabIndex={-1} role="status">{result}</p>
          <p className="foot-line answer"><button className="btn ghost" onClick={onClose}>Close</button></p>
        </>
      ) : preview ? (
        <>
          <p ref={top} tabIndex={-1} className="finds">
            {preview.entries.length === 0
              ? "No memory was found in this text. Every line of at least 8 characters counts as one."
              : chosen.length === 0 && known.size === preview.entries.length
                ? `All ${preview.entries.length.toLocaleString("en")} are already in ${place}.`
                : `${count(chosen.length, "memory", "memories")} would be kept in ${place}. Nothing is saved yet.`}
          </p>
          {preview.over > 0 && <p>The list is longer: {count(preview.over, "entry is", "entries are")} not shown. Save these first, then paste the rest.</p>}
          {preview.entries.length > known.size && (
            <ul className="would-keep" aria-label="What would be kept">
              {preview.entries.map((e, i) => !known.has(i) && (
                <li key={i}>
                  <label>
                    <input
                      type="checkbox"
                      checked={!off.has(i)}
                      disabled={busy}
                      onChange={() => {
                        const next = new Set(off);
                        if (!next.delete(i)) next.add(i);
                        change({ off: next });
                      }}
                    />
                    <span dir="auto">{e.text}</span>
                    {(e.at !== null || e.cut) && <small>{[e.at !== null && day(e.at), e.cut && "too long for a note, the end is cut off"].filter(Boolean).join(" · ")}</small>}
                  </label>
                </li>
              ))}
            </ul>
          )}
          {known.size > 0 && (
            <details>
              <summary>{count(known.size, "is", "are")} already in {place}</summary>
              <ul className="left-out">{preview.known.map((i) => <li key={i} dir="auto">{preview.entries[i]!.text}</li>)}</ul>
            </details>
          )}
          {preview.left.length > 0 && (
            <details open={preview.entries.length === 0}>
              <summary>{count(preview.left.length, "line stays", "lines stay")} out</summary>
              <ul className="left-out">{preview.left.map((l, i) => <li key={i}><b dir="auto">{l.text}</b> {l.why}</li>)}</ul>
            </details>
          )}
          <div className="decide">
            {chosen.length > 0 && (
              <label className="true">
                <input type="checkbox" checked={confirmed} disabled={busy} onChange={(e) => change({ confirmed: e.target.checked })} />
                <span>I have read these, and they are true.<small>Without this, agents find them when they search, but they stay out of your summaries until you confirm them one by one.</small></span>
              </label>
            )}
            {problem && <p className="held-back" role="alert">{problem}</p>}
            <p className="foot-line answer">
              {preview.entries.length > known.size && <button className="btn" onClick={() => void save()} disabled={busy || chosen.length === 0}>{busy ? "Saving" : `Save ${count(chosen.length, "note", "notes")}`}</button>}
              <button className="btn ghost" onClick={() => { setProblem(null); change({ preview: null }); }} disabled={busy}>Back to the text</button>
            </p>
          </div>
        </>
      ) : (
        <form onSubmit={(e) => void read(e)}>
          <fieldset>
            <legend className="label">from</legend>
            {(Object.keys(WHERE) as Assistant[]).map((a) => (
              <label key={a}><input type="radio" name="assistant" checked={from === a} onChange={() => change({ from: a })} /> {ASSISTANT[a]}</label>
            ))}
          </fieldset>
          <p ref={top} tabIndex={-1}>{WHERE[from]}</p>
          <p>
            Or ask {name} for the list and paste its answer. <button type="button" className="again" onClick={() => void copy()}>{copied === "yes" ? "Question copied" : "Copy the question"}</button>
          </p>
          {copied === "no" && <p role="status">Copying is not allowed here. The question: “{QUESTION}”</p>}
          <label className="field">
            <span className="label">what {name} remembers</span>
            <textarea value={text} onChange={(e) => change({ text: e.target.value })} rows={9} dir="auto" />
          </label>
          {text.length > MAX_CHARS && <p role="status">This is {text.length.toLocaleString("en")} characters. {MAX_CHARS.toLocaleString("en")} fit at once, so paste it in parts.</p>}
          <label className="field">
            <span className="label">into</span>
            <select value={scope} onChange={(e) => change({ scope: e.target.value })}>
              {[...new Set(["profile", ...scopes])].map((s) => <option key={s} value={s}>{s === "profile" ? "your profile" : s.startsWith("project:") ? scopeLabel(s) : s}</option>)}
            </select>
          </label>
          {problem && <p className="held-back" role="alert">{problem}</p>}
          <p className="foot-line answer"><button type="submit" className="btn" disabled={busy || !text.trim() || text.length > MAX_CHARS}>{busy ? "Reading" : "See what would be kept"}</button></p>
        </form>
      )}
    </section>
  );
}
