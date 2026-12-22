// SPDX-License-Identifier: MIT
//
// What a person sees while their memory holds nothing: write a note, bring files in, connect an assistant, or look
// at an invented memory first. It gives way to the map as soon as something is there.

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { api, call } from "./api";
import { Example } from "./Example";
import exampleMap from "./example-map.webp";
import { scopeLabel } from "./canopyData";
import { longDay, type Received, sharedHash, sharing as shares } from "./sharing";
import type { Me } from "./types";
import "./first-visit.css";

/** Whether the memory holds nothing at all: no note and no conversation. */
export const isBlank = (me: Me | null): boolean => Boolean(me?.linked && me.stats && me.stats.notes + me.stats.episodes === 0);

interface Props {
  mark: ReactNode;
  /** The sharing button, where this server has sharing. */
  sharing: ReactNode;
  foot: ReactNode;
  onFiles: () => void;
  onPaste: () => void;
  /** Something is in the memory now. With `says`, the person did it here. */
  onFilled: (says?: string) => void;
  onSkip: () => void;
  reducedMotion: boolean;
}

export function FirstVisit({ mark, sharing, foot, onFiles, onPaste, onFilled, onSkip, reducedMotion }: Props) {
  const [example, setExample] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const [connected, setConnected] = useState<string[]>([]);
  /** Projects colleagues opened to this person: often the reason they came. Null until known, so the page does not jump. */
  const [received, setReceived] = useState<Received[] | null>(sharing ? null : []);
  const address = `${window.location.origin}/mcp`;
  const draft = useRef("");
  draft.current = text.trim();

  // An assistant is connected in another window. Coming back, the page looks whether it is, and whether it wrote something.
  const look = useCallback(async () => {
    if (sharing) shares.list().then((l) => setReceived(l.received), () => setReceived((r) => r ?? []));
    const [me, list] = await Promise.all([api.me().catch(() => null), call<{ connections: { apps: string[] }[] }>("GET", "/connections").catch(() => null)]);
    if (list) setConnected(list.connections.flatMap((c) => c.apps));
    if (me && !isBlank(me) && !draft.current) onFilled();
  }, [onFilled, sharing]);
  const looking = useRef(look);
  looking.current = look;
  useEffect(() => {
    const back = () => document.visibilityState === "visible" && void looking.current();
    back();
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, []);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setProblem(null);
    try {
      await api.remember(text.trim(), "profile", "note");
      onFilled("Saved. This is your map, with its first note.");
    } catch (err) {
      setProblem(`The note was not saved: ${(err as Error).message}. Your text is still here.`);
      setBusy(false);
    }
  };
  const copy = () => navigator.clipboard.writeText(address).then(() => setCopied("yes"), () => setCopied("no"));

  if (example) return <Example onClose={() => setExample(false)} reducedMotion={reducedMotion} />;
  return (
    <main className="first">
      <header className="first-bar">{mark}{sharing}</header>
      {received && received.length > 0 && (
        <section className="first-shared" aria-label="Open to you">
          {received.map((r) => (
            <div key={r.id}>
              <h2>{r.holder.name} opened {scopeLabel(r.scope)} to you</h2>
              <p>You can read this project until {longDay(r.until)}.</p>
              <a className="btn" href={sharedHash(r.id)}>Open {scopeLabel(r.scope)}</a>
            </div>
          ))}
        </section>
      )}
      {received && <div className="first-page">
        <div className="first-ways">
          <form onSubmit={(e) => void save(e)}>
            <h1 id="first-ask">What should rhizome remember?</h1>
            <p id="first-says">Write down something you would tell a new colleague. It becomes a note on your map.</p>
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={8000} aria-labelledby="first-ask" aria-describedby="first-says" placeholder="I plan the week on Friday afternoon." />
            <button type="submit" className="btn" disabled={busy || !text.trim()}>{busy ? "Saving" : "Save the note"}</button>
            {problem && <p className="first-problem" role="alert">{problem}</p>}
          </form>
          <section>
            <h2>Bring in files</h2>
            <p>Markdown, text, PDF, Word and mail become notes. You can also drop them on this page.</p>
            <button className="btn ghost" onClick={onFiles}>Choose files</button>
          </section>
          <section>
            <h2>Bring in what ChatGPT or Gemini knows</h2>
            <p>Copy the memories they saved about you and paste them here. You see what would be kept before anything is saved.</p>
            <button className="btn ghost" onClick={onPaste}>Paste memories</button>
          </section>
          <section>
            <h2>Connect an AI assistant</h2>
            <p>Claude, ChatGPT and others can read this memory and add to it. Give the assistant this address as a connector. You approve it before it reads anything.</p>
            <p className="first-address">
              <code>{address}</code>
              <button className="btn ghost" onClick={() => void copy()}>{copied === "yes" ? "Copied" : "Copy address"}</button>
            </p>
            {window.location.protocol !== "https:" && <p>This address works for programs that can reach this computer. Assistants on the web need one that starts with https.</p>}
            <div role="status">
              {copied === "no" && <p>Copying is not allowed here. Select the address instead.</p>}
              {connected.length > 0 && <p className="first-connected">{new Intl.ListFormat("en").format(connected)} {connected.length === 1 ? "is" : "are"} connected. Ask for something to be remembered, then come back here.</p>}
            </div>
          </section>
        </div>
        <section className="first-example">
          <button onClick={() => setExample(true)}>
            <img src={exampleMap} width={1258} height={1023} alt="" />
            <span>Look around an example</span>
          </button>
          <p>The memory of Maren, who runs a joinery workshop. She is invented, and nothing you open there is saved.</p>
        </section>
      </div>}
      <footer className="first-foot">
        <button className="link" onClick={onSkip}>Open the empty map</button>
        {foot}
      </footer>
    </main>
  );
}
