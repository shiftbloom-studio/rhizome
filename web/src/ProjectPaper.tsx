// SPDX-License-Identifier: MIT
//
// A project as a page to read, print or save as PDF: no map, no agent, no model. A page of its own (Start.tsx) and
// not a panel over the map, so the browser prints it like any document and a screen reader finds nothing else on it.

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { scopeLabel } from "./canopyData";
import { changesHash } from "./since";
import { type PaperData, paperHash, type PaperNote, paperOf, whoSaid } from "./paper";
import type { Me } from "./types";
import "./project-paper.css";

export const day = (at: string | number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
export const KIND: Record<string, string> = { fact: "Facts", preference: "Preferences", learning: "Learned along the way", note: "Other notes" };

interface Loaded extends PaperData { at: number }

export function ProjectPaper({ scope }: { scope: string }) {
  const [me, setMe] = useState<Me | null>(null);
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Notes of other scopes, such as the profile, come on the page only when the person adds them: it is made to be passed on. The project they were added to: another one starts without them. */
  const [addedTo, setAddedTo] = useState<string | null>(null);
  const outside = addedTo === scope;
  const title = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const who = await api.me();
      setMe(who);
      if (!who.linked) return;
      const [memory, asked] = await Promise.all([api.exportAll(["memory", "links"]), api.questions()]);
      const { items = [], links = [], loops = [], walls = [] } = memory as unknown as Partial<PaperData>;
      setData({ items, links, loops, walls, questions: asked.changes, at: Date.now() });
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const projects = useMemo(() => (me?.scopes ?? []).filter((s) => s.startsWith("project:")).sort((a, b) => scopeLabel(a).localeCompare(scopeLabel(b))), [me]);
  const known = projects.includes(scope);
  const paper = useMemo(() => (data && known ? paperOf(data, scope, outside, data.at) : null), [data, known, scope, outside]);
  const name = scopeLabel(scope);

  // The title names the PDF.
  useEffect(() => {
    if (!paper || !data) return;
    const before = document.title;
    document.title = `${name}, ${day(data.at)}`;
    return () => {
      document.title = before;
    };
  }, [paper, data, name]);
  // Reading starts at the title. The project list keeps the focus while someone goes through it.
  const ready = paper !== null;
  useEffect(() => {
    if (ready && document.activeElement?.tagName !== "SELECT") title.current?.focus({ preventScroll: true });
  }, [ready]);

  const back = <a className="paper-back" href="#">Back to the map</a>;
  if (error) {
    return (
      <main className="paper">
        <nav className="paper-bar">{back}</nav>
        <h1>The project could not be loaded</h1>
        <p role="alert">The server answered: {error}</p>
        <p><button className="btn" onClick={() => void load()}>Load it again</button></p>
      </main>
    );
  }
  if (me && (!known || !me.linked)) {
    return (
      <main className="paper">
        <nav className="paper-bar">{back}</nav>
        <h1>{scope ? "This project is not in your memory" : projects.length ? "Which project do you want to read?" : "No project to read yet"}</h1>
        {projects.length === 0 && <p>A project appears here with its first note.</p>}
        {scope && projects.length > 0 && <p>These are:</p>}
        <ul className="paper-projects">{projects.map((s) => <li key={s}><a href={paperHash(s)}>{scopeLabel(s)}</a></li>)}</ul>
      </main>
    );
  }
  if (!me || !data || !paper) {
    return (
      <main className="paper">
        <nav className="paper-bar">{back}</nav>
        {scope && <h1>{name}</h1>}
        <p role="status">Reading your memory. A large one takes a moment.</p>
      </main>
    );
  }

  const owner = me.email.split("@")[0] || me.email;
  const place = (n: PaperNote) => (n.scope === scope ? "" : n.scope === "profile" ? `from ${owner}'s profile` : `from ${n.scope.replace(":", " ")}`);
  const starts = (n: PaperNote) => (n.validFrom && Date.parse(n.validFrom) > data.at ? `holds from ${day(n.validFrom)}` : "");
  /** A note with its date and who said it in the margin. */
  const entry = (n: PaperNote, more?: ReactNode, until: string | null = null) => (
    <li key={n.id}>
      <p className="says" dir="auto">{n.content}</p>
      <Margin when={day(n.tEvent)} who={whoSaid(n, owner)} place={place(n)} state={until ? `until ${day(until)}` : starts(n) || (n.status === "archived" ? "not used for a year" : "")} />
      {more && <div className="more">{more}</div>}
    </li>
  );
  const { decisions, loops, disputes, rest, past } = paper;
  const asked = decisions.filter((d) => d.asked);
  const open = loops.length + asked.length;

  return (
    <main className="paper">
      <nav className="paper-bar" aria-label="This page">
        {back}
        <label>Project <select value={scope} onChange={(e) => window.location.replace(paperHash(e.target.value))}>{projects.map((s) => <option key={s} value={s}>{scopeLabel(s)}</option>)}</select></label>
        <a href={changesHash(scope)}>What changed since a day</a>
        <button className="btn" onClick={() => window.print()}>Print or save as PDF</button>
        {paper.outside > 0 && (
          <label className="outside">
            <input type="checkbox" checked={outside} onChange={(e) => setAddedTo(e.target.checked ? scope : null)} />
            Add {count(paper.outside, "note")} from outside this project
          </label>
        )}
      </nav>

      <header>
        <h1 ref={title} tabIndex={-1}>{name}</h1>
        <p>
          {paper.current === 0 ? "No note holds today" : `${count(paper.current, "note")} as ${paper.current === 1 ? "it stands" : "they stand"} on ${day(data.at)}`}, from the memory of {me.email}.
        </p>
      </header>

      {decisions.length > 0 && (
        <section>
          <h2>Decided</h2>
          <ul className="decided">
            {decisions.map((d) => entry(d.note, (
              <>
                {d.note.status === "disputed" && <p>Another note contradicts this, see “Disputed”.</p>}
                {d.asked && <p>A reason for this changed. Whether the decision still stands is open.</p>}
                {d.reasons.length + d.leftOut > 0 && (
                  <>
                    <p className="because">Because</p>
                    <ul>
                      {d.reasons.map(({ note, holds, now }) => (
                        <li key={note.id}>
                          <p className={holds ? "says" : "says was"} dir="auto">{note.content}</p>
                          <Margin when={day(note.tEvent)} who={whoSaid(note, owner)} place={place(note)} state={note.status === "disputed" ? "disputed" : starts(note)} />
                          {!holds && <p className="more">{now ? <>This no longer holds. Now: <span dir="auto">{now.content}</span></> : "This no longer holds."}</p>}
                        </li>
                      ))}
                      {d.leftOut > 0 && <li className="left"><p>{d.leftOut === 1 ? "A reason" : `${d.leftOut} reasons`} from outside this project {d.leftOut === 1 ? "is" : "are"} left out.</p></li>}
                    </ul>
                  </>
                )}
                {d.reasons.length + d.leftOut === 0 && !d.asked && <p>No reason was noted.</p>}
              </>
            )))}
          </ul>
        </section>
      )}

      {open > 0 && (
        <section>
          <h2>Still open</h2>
          <ul>
            {asked.map(({ note }) => (
              <li key={note.id}>
                <p className="says">Does this decision still stand? <span dir="auto">{note.content}</span></p>
                <Margin when="" who="a reason for it changed" />
              </li>
            ))}
            {loops.map((l) => (
              <li key={l.id}>
                <p className="says" dir="auto">{l.content}</p>
                <Margin when={l.dueAt ? `due ${day(l.dueAt)}` : `since ${day(l.createdAt)}`} who={`${l.agent} wrote it down`} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {disputes.length > 0 && (
        <section>
          <h2>Disputed</h2>
          <p className="lead">These notes contradict each other, and nobody has settled which one is right.</p>
          <ul className="disputed">
            {disputes.map((d) => (
              <li key={d.note.id}>
                <ul>{[d.note, ...d.others].map((n) => entry(n))}</ul>
                {d.others.length === 0 && <p className="more">{d.leftOut ? "The note against it stands outside this project and is left out here." : "The note against it is gone."}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {rest.map((g) => (
        <section key={g.kind}>
          <h2>{KIND[g.kind]}</h2>
          <ul>{g.notes.map((n) => entry(n))}</ul>
        </section>
      ))}

      {past.length > 0 && (
        <section>
          <h2>No longer true</h2>
          <ul className="past">
            {past.map((p) => entry(
              p.note,
              p.now ? <p>Now: <span dir="auto">{p.now.content}</span>{place(p.now) && ` (${place(p.now)})`}</p>
                : p.leftOut ? <p>What replaced it stands outside this project and is left out here.</p> : null,
              p.until,
            ))}
          </ul>
        </section>
      )}

      {(paper.wordings > 0 || Boolean(me.stats?.atoms)) && (
        <footer>
          {paper.wordings > 0 && <p>{count(paper.wordings, "earlier wording or duplicate is", "earlier wordings and duplicates are")} left out.</p>}
          {Boolean(me.stats?.atoms) && <p>This page is made of notes. What agents recorded only as claims is found by search in the explorer.</p>}
        </footer>
      )}
    </main>
  );
}

export function Margin({ when, who, place = "", state = "" }: { when: string; who: string; place?: string; state?: string }) {
  return <p className="margin">{when && <span>{when}</span>} <span>{who}</span>{place && <> <span>{place}</span></>}{state && <> <span>{state}</span></>}</p>;
}
