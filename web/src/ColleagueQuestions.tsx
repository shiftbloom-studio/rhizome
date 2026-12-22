// SPDX-License-Identifier: MIT
//
// What colleagues asked in a handover walk (docs/sharing.md), for the person whose project it is: under the
// questions that wait, answered in the journal, and on the note itself. The words always stand under the
// colleague's name. They are no note, and no agent reads them.

import { useState } from "react";
import { day } from "./Journal";
import { type ColleagueQuestion, MAX_ANSWER } from "./sharing";

export interface ColleagueActs {
  onSelect: (id: string) => void;
  onAnswer: (id: string, answer: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
}

const nameOf = (q: ColleagueQuestion) => q.from ?? "A former colleague";

export function ColleagueCard({ q, note = true, onSelect, onAnswer, onRemove }: ColleagueActs & { q: ColleagueQuestion; /** Show the note's text (not on the note's own card). */ note?: boolean }) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  const name = nameOf(q);
  const send = async (what: () => Promise<void>) => {
    setBusy(true);
    await what();
    setBusy(false);
  };
  return (
    <article className="colleague">
      <p className="did">
        <span className="label">{day(q.answeredAt ?? q.askedAt)} · {q.scope}</span>
        {q.answer === null ? `${name} asks you` : `${name} asked, and you answered`}
      </p>
      <blockquote>{q.question}</blockquote>
      {note && q.noteText && (
        <button onClick={() => onSelect(q.note)}>
          <span className="label">about this note</span>
          <span className="text">{q.noteText}</span>
        </button>
      )}
      {q.answer !== null ? (
        <p className="said"><span className="label">you</span>{q.answer}</p>
      ) : q.open ? (
        <form
          className="revise"
          onSubmit={(e) => {
            e.preventDefault();
            if (draft.trim()) void send(() => onAnswer(q.id, draft.trim()));
          }}
        >
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={3} maxLength={MAX_ANSWER} aria-label={`Your answer to ${name}`} placeholder="Your answer" />
          <p className="muted small">{name} reads it next to the note. Agents do not see it: what they should know goes into the note.</p>
          <p className="foot-line answer"><button type="submit" className="btn" disabled={busy || !draft.trim()}>Send to {name}</button></p>
        </form>
      ) : (
        <p className="muted">{name} can no longer read this note, so an answer would not arrive.</p>
      )}
      <p className="foot-line">
        <button className="link" disabled={busy} onClick={() => (sure ? void send(() => onRemove(q.id)) : setSure(true))} onBlur={() => setSure(false)}>
          {sure ? "Remove it for both of you" : q.answer === null ? "Remove the question" : "Remove question and answer"}
        </button>
      </p>
    </article>
  );
}
