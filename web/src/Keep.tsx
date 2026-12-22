// SPDX-License-Identifier: MIT
//
// Keeping something from any website: the bookmark to set up in the explorer, and the page it opens with the marked text
// in a note that is still to be saved.

import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { scopeLabel } from "./canopyData";
import { bookmark, keptIn, roomFor } from "./marked";
import type { Me } from "./types";
import "./keep.css";

const KEY = "rhizome:keep";
let held = "";
/**
 * The fragment with marked text in it, or null. It is taken off the address, so the text does not stay in the browser's
 * history, and kept in this tab, so it is still there after a sign-in.
 */
export function takeKept(): string | null {
  const { hash, pathname, search } = window.location;
  if (keptIn(hash)) {
    held = hash;
    try {
      sessionStorage.setItem(KEY, hash);
    } catch {
      // Private mode: it lasts until the page is left.
    }
    window.history.replaceState(null, "", pathname + search);
  }
  try {
    return held || sessionStorage.getItem(KEY);
  } catch {
    return held || null;
  }
}
export function dropKept(): void {
  held = "";
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // It was never stored.
  }
}

const KINDS = ["note", "fact", "learning", "preference", "decision"];

export function KeepPage({ hash, onClose }: { hash: string; /** Done with it: on to the memory, at this note when it was saved. */ onClose: (note?: string) => void }) {
  const [kept] = useState(() => keptIn(hash)!);
  const [me, setMe] = useState<Me | null>(null);
  const [text, setText] = useState(kept.text);
  const [scope, setScope] = useState("profile");
  const [kind, setKind] = useState("note");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const load = useCallback(() => {
    setProblem(null);
    api.me().then(setMe, (e) => setProblem(`Your memory could not be reached: ${(e as Error).message}.`));
  }, []);
  useEffect(load, [load]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const { id } = await api.keep([text.trim(), kept.source].filter(Boolean).join("\n\n"), scope, kind);
      setSaved(id);
    } catch (err) {
      setProblem(`Not saved: ${(err as Error).message}. Your text is still here.`);
    } finally {
      setBusy(false);
    }
  };

  if (saved) {
    return (
      <main className="keep">
        <h1 tabIndex={-1} ref={(h) => h?.focus()}>Saved</h1>
        <p>The note is in {scope === "profile" ? "your profile" : scopeLabel(scope)}. You can close this tab.</p>
        <p><button className="btn ghost" onClick={() => onClose(saved)}>Open the note</button></p>
      </main>
    );
  }
  if (me && !me.linked) {
    return (
      <main className="keep">
        <h1>No memory to keep this in</h1>
        <p>You're signed in as {me.email}, but no memory belongs to this account yet.</p>
      </main>
    );
  }
  const scopes = [...new Set(["profile", ...(me?.scopes ?? [])])];
  return (
    <main className="keep">
      <h1>Keep this in your memory?</h1>
      <form onSubmit={(e) => void save(e)}>
        <label htmlFor="keep-text">{kept.text ? "What you marked" : "Nothing was marked on the page. Write down what to keep:"}</label>
        <textarea id="keep-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={roomFor(kept.source)} rows={10} autoFocus dir="auto" />
        {kept.cutFrom !== null && <p className="cut" role="status">You marked {kept.cutFrom.toLocaleString("en")} characters. A note holds {roomFor(kept.source).toLocaleString("en")} beside its source, so the end is cut off.</p>}
        {kept.source && <p className="from" dir="auto">{kept.source}</p>}
        <div className="where">
          <label>Keep it in <select value={scope} onChange={(e) => setScope(e.target.value)}>{scopes.map((s) => <option key={s} value={s}>{s === "profile" ? "your profile" : s.startsWith("project:") ? scopeLabel(s) : s}</option>)}</select></label>
          <label>as a <select value={kind} onChange={(e) => setKind(e.target.value)}>{KINDS.map((k) => <option key={k}>{k}</option>)}</select></label>
        </div>
        <p className="muted">Agents are told that this comes from elsewhere and is not your own word. You can confirm it later on its card.</p>
        {problem && <p role="alert">{problem} {!me && <button type="button" className="again" onClick={load}>Try again</button>}</p>}
        <div className="where">
          <button className="btn" disabled={busy || !me || !text.trim()}>{busy ? "Saving" : "Save note"}</button>
          <button type="button" className="btn ghost" onClick={() => onClose()}>Do not keep it</button>
        </div>
      </form>
    </main>
  );
}

/** The bookmark to drag into the browser's bookmarks bar, or to copy where there is none. */
export function KeepBookmark({ onNotice }: { onNotice: (message: string) => void }) {
  const address = bookmark(window.location.origin);
  const copy = () => navigator.clipboard.writeText(address).then(
    () => onNotice("Copied. Make a new bookmark and paste this as its address."),
    () => onNotice("Copying is not allowed here. Drag the button to your bookmarks instead."),
  );
  return (
    <section>
      <h2 className="label">keep from any page</h2>
      <p className="muted small">Drag this button to your bookmarks bar. On any website, mark some text and click it: the text opens here as a note, and you decide whether to save it.</p>
      {/* React refuses javascript: addresses, so this one is set by hand. A click here would do nothing: it is for dragging. */}
      <a className="btn ghost keep-mark" ref={(a) => a?.setAttribute("href", address)} onClick={(e) => { e.preventDefault(); onNotice("Drag this button to your bookmarks bar, then use it on another website."); }}>Keep in rhizome</a>
      <button type="button" className="link" onClick={() => void copy()}>Copy its address instead</button>
    </section>
  );
}
