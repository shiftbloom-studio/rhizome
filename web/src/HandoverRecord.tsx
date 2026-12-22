// SPDX-License-Identifier: MIT
//
// What is left of a handover once it is over (docs/sharing.md): a page the holder keeps, to read, print or save as
// PDF. The server works it out as of the end of the share. It says how many notes were marked, never which.

import { useCallback, useEffect, useRef, useState } from "react";
import { plural, scopeLabel } from "./canopyData";
import { type HandoverRecord, isGone, longDay, type Purpose, sharing, shortDay } from "./sharing";
import "./project-paper.css";
import "./handover-record.css";

/** Pages of 500 notes. */
const MAX_PAGES = 40;
const WHY: Record<Purpose, string> = { absence: "To cover an absence", role_change: "Because of a change of role", shared_work: "To work on it together" };
const n = (x: number) => x.toLocaleString("en");

async function load(id: string): Promise<HandoverRecord> {
  const first = await sharing.record(id);
  const notes = [...first.notes];
  let next = first.next;
  for (let i = 1; next && i < MAX_PAGES; i++) {
    const page: HandoverRecord = await sharing.record(id, next);
    notes.push(...page.notes);
    next = page.next;
  }
  return { ...first, notes, next };
}

export function HandoverRecordPage({ id }: { id: string }) {
  const [record, setRecord] = useState<HandoverRecord | null>(null);
  const [error, setError] = useState<{ gone: boolean; text: string } | null>(null);
  const [withNotes, setWithNotes] = useState(true);
  const title = useRef<HTMLHeadingElement>(null);
  const get = useCallback(() => {
    setError(null);
    load(id).then(setRecord, (e) => setError({ gone: isGone(e), text: String((e as Error).message) }));
  }, [id]);
  useEffect(get, [get]);

  const project = record ? scopeLabel(record.scope) : "";
  useEffect(() => {
    if (!record) return;
    title.current?.focus({ preventScroll: true });
    // The browser offers the title as the name of the PDF.
    const was = document.title;
    document.title = `Handover of ${project} to ${record.guest.name}`;
    return () => {
      document.title = was;
    };
  }, [record, project]);

  const back = <a className="paper-back" href="#">Back to the map</a>;
  if (error || !record) {
    return (
      <main className="paper">
        <nav className="paper-bar">{back}</nav>
        {!error && <p role="status">Loading the record.</p>}
        {error && <h1>{error.gone ? "There is no record here" : "The record could not be loaded"}</h1>}
        {error?.gone && <p>You get a record once a project you shared is closed again.</p>}
        {error && !error.gone && <><p role="alert">The server answered: {error.text}</p><p><button className="btn" onClick={get}>Load it again</button></p></>}
      </main>
    );
  }

  const { counts: c, guest, reads } = record;
  const days = [...new Set(reads.map((r) => shortDay(r.last)))];
  const ended = { you: `${record.holder.name} ended it early.`, guest: `${guest.name} gave it back early.`, admin: "An admin ended it early." };
  return (
    <main className="paper handover">
      <nav className="paper-bar" aria-label="This page">
        {back}
        <button className="btn" onClick={() => window.print()}>Print or save as PDF</button>
        {record.notes.length > 0 && <label className="outside"><input type="checkbox" checked={withNotes} onChange={(e) => setWithNotes(e.target.checked)} /> List the notes</label>}
      </nav>
      <header>
        <h1 ref={title} tabIndex={-1}>{project}, handed to {guest.name}</h1>
        <p>{longDay(record.from) === longDay(record.closedAt) ? `On ${longDay(record.from)}` : `From ${longDay(record.from)} to ${longDay(record.closedAt)}`}. {record.endedBy ? ended[record.endedBy] : "It closed by itself on that day."}</p>
        <p>{WHY[record.purpose]}, from the memory of {record.holder.name}.</p>
      </header>

      <section>
        <h2>How far it got</h2>
        <dl>
          <div><dt>Notes handed over</dt><dd>{n(c.handedOver)}</dd></div>
          <div><dt>Marked as read by {guest.name}</dt><dd>{n(c.takenIn)}</dd></div>
          <div className="left"><dt>Left open</dt><dd>{n(c.open)}</dd></div>
          {c.skipped > 0 && <div className="part"><dt>Skipped</dt><dd>{n(c.skipped)}</dd></div>}
          {c.changed > 0 && <div className="part"><dt>Replaced after {guest.name} had read them</dt><dd>{n(c.changed)}</dd></div>}
          {c.open > c.skipped + c.changed && c.skipped + c.changed > 0 && <div className="part"><dt>Never marked</dt><dd>{n(c.open - c.skipped - c.changed)}</dd></div>}
        </dl>
        <p>
          {days.length === 0 ? `${guest.name} never opened the project.`
            : days.length === 1 ? `${guest.name} opened the project on one day, ${days[0]}.`
            : `${guest.name} opened the project on ${days.length} days, first on ${days.at(-1)} and last on ${days[0]}.`}
        </p>
      </section>

      {withNotes && record.notes.length > 0 && (
        <section>
          <h2>What was handed over</h2>
          <ul>
            {record.notes.map((x) => (
              <li key={x.id}>
                <p className="says" dir="auto">{x.text}</p>
                <div className="margin"><span>{shortDay(x.t)}</span><span>{x.kind}</span></div>
              </li>
            ))}
          </ul>
          {record.next && <p>The list shows the first {plural(record.notes.length, "note", "notes")}.</p>}
        </section>
      )}

      <footer>
        <p>
          Everything here is as of {longDay(record.closedAt)}. Notes written later are not in it. Notes that were deleted or moved out of the project since are missing, from the counts too.
          Which notes {guest.name} marked is not listed. A mark means that {guest.name} pressed the button, not that a note was understood.
        </p>
      </footer>
    </main>
  );
}
