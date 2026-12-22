// SPDX-License-Identifier: MIT
//
// "What changed since ...": one project and a day, for someone who was away. A page to read or print like the project
// itself (ProjectPaper.tsx), whose look it shares. No agent, no model; since.ts compares the two days.

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { scopeLabel } from "./canopyData";
import { addDays, dayOf, endOfDay } from "./moment";
import { type PaperData, type PaperNote, paperHash, whoSaid } from "./paper";
import { count, day, KIND, Margin } from "./ProjectPaper";
import { askAbout, changesHash, changesOf } from "./since";
import type { Me } from "./types";
import "./project-paper.css";

/** The server answers for this many ids at once (MAX_NODES in src/map.ts). */
const IDS = 100;
const AT_ONCE = 6;

/** Which of these notes stood on the map on that day, by what rhizome knew then: the same question the time dial asks. */
async function stoodOn(ids: string[], on: string): Promise<Set<string>> {
  const pages = Array.from({ length: Math.ceil(ids.length / IDS) }, (_, i) => ids.slice(i * IDS, (i + 1) * IDS));
  const stood = new Set<string>();
  const work = async () => {
    for (let page = pages.pop(); page; page = pages.pop()) for (const n of (await api.nodes(page, { past: { day: on, clock: "known" }, since: null })).nodes) stood.add(n.id);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return stood;
}

interface Loaded extends PaperData { at: number }

export function Changes({ scope, day: asked }: { scope: string; day: string | null }) {
  const today = dayOf(Date.now());
  /** A day that is not over has no end to compare with. */
  const since = asked && asked < today ? asked : addDays(today, -7);
  const [me, setMe] = useState<Me | null>(null);
  const [data, setData] = useState<Loaded | null>(null);
  const [then, setThen] = useState<{ of: string; ids: Set<string> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  const [addedTo, setAddedTo] = useState<string | null>(null);
  const outside = addedTo === scope;
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    (async () => {
      const who = await api.me();
      if (!live) return;
      setMe(who);
      if (!who.linked) return;
      const [memory, questions] = await Promise.all([api.exportAll(["memory", "links"]), api.questions()]);
      const { items = [], links = [], loops = [], walls = [] } = memory as unknown as Partial<PaperData>;
      if (live) setData({ items, links, loops, walls, questions: questions.changes, at: Date.now() });
    })().catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [tries]);

  const projects = useMemo(() => (me?.scopes ?? []).filter((s) => s.startsWith("project:")).sort((a, b) => scopeLabel(a).localeCompare(scopeLabel(b))), [me]);
  const known = projects.includes(scope);
  const key = `${since} ${scope}`;
  useEffect(() => {
    if (!data || !known) return;
    let live = true;
    stoodOn(askAbout(data.items, scope, endOfDay(since)), since).then((ids) => live && setThen({ of: key, ids }), (e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [data, known, key]);

  const changes = useMemo(() => (data && then?.of === key ? changesOf(data, then.ids, scope, outside, endOfDay(since), data.at) : null), [data, then, key, outside]);
  const name = scopeLabel(scope);
  useEffect(() => {
    if (!known) return;
    const before = document.title;
    document.title = `${name} since ${day(endOfDay(since))}`;
    return () => {
      document.title = before;
    };
  }, [known, key]);
  const ready = changes !== null;
  useEffect(() => {
    if (ready && !["SELECT", "INPUT"].includes(document.activeElement?.tagName ?? "")) title.current?.focus({ preventScroll: true });
  }, [ready]);

  const back = <a className="paper-back" href="#">Back to the map</a>;
  if (error || !me || !known) {
    return (
      <main className="paper">
        <nav className="paper-bar">{back}</nav>
        {error ? (
          <>
            <h1>The changes could not be loaded</h1>
            <p role="alert">The server answered: {error}</p>
            <p><button className="btn" onClick={() => setTries(tries + 1)}>Load them again</button></p>
          </>
        ) : !me ? <p role="status">Reading your memory. A large one takes a moment.</p> : (
          <>
            <h1>{scope ? "This project is not in your memory" : projects.length ? "Which project were you away from?" : "No project to look at yet"}</h1>
            {projects.length === 0 && <p>A project appears here with its first note.</p>}
            <ul className="paper-projects">{projects.map((s) => <li key={s}><a href={changesHash(s, asked ?? undefined)}>{scopeLabel(s)}</a></li>)}</ul>
          </>
        )}
      </main>
    );
  }

  const go = (to: string, on: string) => window.location.replace(changesHash(to, on));
  const bar = (
    <nav className="paper-bar" aria-label="This page">
      {back}
      <label>Project <select value={scope} onChange={(e) => go(e.target.value, since)}>{projects.map((s) => <option key={s} value={s}>{scopeLabel(s)}</option>)}</select></label>
      <label>Since <input type="date" value={since} max={addDays(today, -1)} required onChange={(e) => { if (e.target.value && e.target.value < today) go(scope, e.target.value); }} /></label>
      <a href={paperHash(scope)}>The whole project</a>
      {changes && <button className="btn" onClick={() => window.print()}>Print or save as PDF</button>}
      {changes && changes.outside > 0 && (
        <label className="outside">
          <input type="checkbox" checked={outside} onChange={(e) => setAddedTo(e.target.checked ? scope : null)} />
          Add {count(changes.outside, "note")} from outside this project
        </label>
      )}
    </nav>
  );
  const heading = <h1 ref={title} tabIndex={-1}>{name} since {day(endOfDay(since))}</h1>;
  if (!data || !changes) return <main className="paper">{bar}{heading}<p role="status">Comparing with the end of that day.</p></main>;

  const owner = me.email.split("@")[0] || me.email;
  const place = (n: PaperNote) => (n.scope === scope ? "" : n.scope === "profile" ? `from ${owner}'s profile` : `from ${n.scope.replace(":", " ")}`);
  /** Something that happened before the day can still be news to the memory. */
  const state = (n: PaperNote) => (n.validTo && Date.parse(n.validTo) <= data.at ? `until ${day(n.validTo)}` : !then!.ids.has(n.id) && Date.parse(n.tEvent) <= endOfDay(since) ? "noted here later" : "");
  const entry = (n: PaperNote, more?: ReactNode, says = state(n)) => (
    <li key={n.id}>
      <p className="says" dir="auto">{n.content}</p>
      <Margin when={day(n.tEvent)} who={whoSaid(n, owner)} place={place(n)} state={says} />
      {more && <div className="more">{more}</div>}
    </li>
  );
  const was = (n: PaperNote) => <p key={n.id}>Before: <span dir="auto">{n.content}</span></p>;
  const section = (heading: string, list: ReactNode[], className?: string, lead?: string) => list.length > 0 && (
    <section>
      <h2>{heading}</h2>
      {lead && <p className="lead">{lead}</p>}
      <ul className={className}>{list}</ul>
    </section>
  );
  const { decided, asked: open, replaced, disputes, ended, added, opened, closed, reworded, merged } = changes;
  const nothing = !decided.length && !open.length && !replaced.length && !disputes.length && !ended.length && !added.length && !opened.length && !closed.length && !reworded.length;

  return (
    <main className="paper">
      {bar}
      <header>
        {heading}
        <p>{nothing ? "Nothing changed in this project" : "What this memory learned, replaced and left open"} between the end of that day and {day(data.at)}, from the memory of {me.email}.</p>
      </header>

      {section("Decided", decided.map((d) => entry(d.note, (
        <>
          {d.before.map(was)}
          {d.note.status === "disputed" && <p>Another note contradicts this.</p>}
          {d.reasons.length + d.leftOut > 0 ? (
            <>
              <p className="because">Because</p>
              <ul>
                {d.reasons.map(({ note, holds }) => (
                  <li key={note.id}>
                    <p className={holds ? "says" : "says was"} dir="auto">{note.content}</p>
                    <Margin when={day(note.tEvent)} who={whoSaid(note, owner)} place={place(note)} />
                    {!holds && <p className="more">This no longer holds.</p>}
                  </li>
                ))}
                {d.leftOut > 0 && <li className="left"><p>{d.leftOut === 1 ? "A reason" : `${d.leftOut} reasons`} from outside this project {d.leftOut === 1 ? "is" : "are"} left out.</p></li>}
              </ul>
            </>
          ) : <p>No reason was noted.</p>}
        </>
      ))), "decided")}

      {section("Does this still stand?", open.map((n) => entry(n)), undefined, "A reason for these decisions changed, and nobody has said yet whether they still stand.")}

      {section("Replaced", replaced.map(({ note, now, leftOut }) => entry(
        note,
        now ? <p>Now: <span dir="auto">{now.content}</span>{place(now) && ` (${place(now)})`}{state(now).startsWith("until") && `, ${state(now)}`}</p>
          : <p>{leftOut ? "What replaced it stands outside this project and is left out here." : "What replaced it is gone."}</p>,
        note.expiredAt ? `replaced ${day(note.expiredAt)}` : "",
      )), "past")}

      {section("Disputed", disputes.map((d) => (
        <li key={d.note.id}>
          <ul>{[d.note, ...d.others].map((n) => entry(n))}</ul>
          {d.leftOut > 0 && <p className="more">{d.others.length ? "Another note" : "The note"} against it stands outside this project and is left out here.</p>}
        </li>
      )), "disputed", "These notes contradict each other, and nobody has settled which one is right.")}

      {section("Ran out", ended.map((n) => entry(n)))}
      {added.map(({ kind, notes }) => <div key={kind}>{section(kind === "decision" ? "Decided and run out again" : `New: ${KIND[kind]!.toLowerCase()}`, notes.map((n) => entry(n)))}</div>)}

      {section("Left to do", opened.map((l) => (
        <li key={l.id}><p className="says" dir="auto">{l.content}</p><Margin when={l.dueAt ? `due ${day(l.dueAt)}` : `since ${day(l.createdAt)}`} who={`${l.agent} wrote it down`} /></li>
      )))}
      {section("Done", closed.map((l) => (
        <li key={l.id}><p className="says" dir="auto">{l.content}</p><Margin when={day(l.closedAt!)} who={`${l.agent} wrote it down`} />{l.outcome && <p className="more" dir="auto">{l.outcome}</p>}</li>
      )))}

      {section("Said in other words", reworded.map(({ note, now }) => entry(now, was(note), "")))}

      <footer>
        {merged > 0 && <p>{count(merged, "duplicate was", "duplicates were")} folded into a note that was there already.</p>}
        <p>A note counts from the day it came into this memory. Forgotten notes are not on this page, and it cannot say whether there were any.{Boolean(me.stats?.atoms) && " What agents recorded only as claims is not on it either."}</p>
      </footer>
    </main>
  );
}
