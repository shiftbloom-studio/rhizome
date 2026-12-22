// SPDX-License-Identifier: MIT
//
// The invented memory a new person can look around in. It is drawn from exampleMemory.ts with the map the own
// memory uses, and it calls no API: closing it leaves nothing behind.

import { useEffect, useMemo, useRef, useState } from "react";
import { CanopyView } from "./CanopyView";
import { exampleMemory, QUESTIONS } from "./exampleMemory";
import { readGraph } from "./readings";
import { shortDay } from "./sharing";

/** The map in rhizome's dark green, and its leaves at a glance. */
const THEME = {
  paper: "#0A211C", tones: ["#1A4238", "#1D483D", "#173B32", "#205244"] as [string, string, string, string], skirt: "#0D2721", plate: "#12302A", heart: "#245848",
  ink: "#F2F7F4", accent: "#FF2E52", runner: "#7FD1B9", trunk: "#7FA898", ground: "#0F2B25", footprint: "#14362E", hubFaint: "#3F6055", leaf: "#CC8497",
  light: { sky: "#bfe3d6", ground: "#0a211c", skyIntensity: 1.1, sun: "#d8ecff", sunIntensity: 1.3, shadow: 0.35 },
};
const LEAF: Record<string, string> = { disputed: "#FFC145", new: "#FF2E52", ordinary: "#B07F8B", superseded: "#5C8073", old: "#7F9A8F" };
const NONE: ReadonlySet<string> = new Set();

const wide = () => window.innerWidth > 900;

export function Example({ onClose, reducedMotion }: { onClose: () => void; reducedMotion: boolean }) {
  const [now] = useState(() => Date.now());
  const { graph, notes } = useMemo(() => exampleMemory(now), [now]);
  const reading = useMemo(() => {
    const r = readGraph(graph, "glance", now);
    return { ...r, swatches: r.swatches.map((s) => ({ ...s, color: LEAF[s.key] ?? s.color })) };
  }, [graph, now]);
  const [selected, setSelected] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [depth, setDepth] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const card = useRef<HTMLParagraphElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const note = selected ? notes.get(selected) : undefined;
  const guest = useMemo(
    () => ({ inset: { top: 16, right: note && wide() ? 420 : 16, bottom: 44, left: 16 }, byline: (id: string) => notes.get(id)?.source, theme: THEME }),
    [note, notes],
  );

  useEffect(() => heading.current?.focus(), []);
  useEffect(() => {
    if (selected) card.current?.focus();
  }, [selected]);
  const choose = (id: string | null) => {
    // Only notes have a card here; a name they share has none.
    const next = id && notes.has(id) ? id : null;
    if (next && !selected) opener.current = document.activeElement as HTMLElement | null;
    if (!next && opener.current?.isConnected) opener.current.focus();
    setSelected(next);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && choose(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <main className="first example">
      <header className="example-bar">
        <div>
          <h1 ref={heading} tabIndex={-1}>Maren's memory</h1>
          <p>An invented example. Nothing here goes into your memory.</p>
        </div>
        <button className="btn" onClick={onClose}>Start my own</button>
      </header>
      <nav className="example-asks" aria-label="Questions to begin with">
        <p>Maren runs a joinery workshop. Open a question:</p>
        {QUESTIONS.map((q) => <button key={q.note} aria-pressed={selected === q.note} onClick={() => choose(q.note)}>{q.asks}</button>)}
      </nav>
      <section className="example-map" aria-label="Map of the example">
        <CanopyView
          graph={graph}
          cells={[]}
          city={false}
          review={false}
          opened={null}
          wanted={focus}
          focus={focus}
          onFocus={setFocus}
          highlight={null}
          changed={null}
          selected={selected}
          onSelect={choose}
          reducedMotion={reducedMotion}
          rightPanel={false}
          depth={depth}
          onDepthChange={setDepth}
          marking={false}
          past={false}
          reading={reading}
          only={NONE}
          walls={[]}
          guest={guest}
        />
        <ul className="example-legend" aria-label="Colours">{reading.swatches.map((s) => <li key={s.key}><i style={{ background: s.color }} />{s.label}</li>)}</ul>
      </section>
      {note && (
        <aside className="example-note" aria-label="Note">
          <button className="close" onClick={() => choose(null)} aria-label="Close the note">×</button>
          <p className="text" ref={card} tabIndex={-1}>{note.text}</p>
          <p className="muted">{note.source}. {shortDay(new Date(note.at).toISOString())}.</p>
          {note.links.length > 0 && (
            <ul>
              {note.links.map((l, i) => (
                <li key={l.id}>
                  {l.says !== note.links[i - 1]?.says && <h2>{l.says}</h2>}
                  <button onClick={() => choose(l.id)}>{l.text}</button>
                </li>
              ))}
            </ul>
          )}
        </aside>
      )}
    </main>
  );
}
