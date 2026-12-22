// SPDX-License-Identifier: MIT
//
// What waits for the person's word: what colleagues asked in a handover walk, decisions whose reason was replaced or forgotten, and what dreaming
// would not decide alone because it would overrule them. The header names their number while there are any.

import { type ColleagueActs, ColleagueCard } from "./ColleagueQuestions";
import { day, describeQuestion, ReasonQuestion } from "./Journal";
import type { ColleagueQuestion } from "./sharing";
import type { DreamChange } from "./types";

interface Props {
  asked: DreamChange[];
  /** Questions of colleagues without an answer. */
  colleagues: ColleagueQuestion[];
  acts: ColleagueActs;
  onSelect: (id: string) => void;
  /** The person's yes (apply) or no to a question of dreaming. */
  onAnswer: (seq: number, apply: boolean) => void;
  /** A changed reason: keep the decision (no text), or put these words in its place. */
  onAnswerReason: (seq: number, content?: string) => void;
  onJournal: () => void;
  onClose: () => void;
}

export function Questions({ asked, colleagues, acts, onSelect, onAnswer, onAnswerReason, onJournal, onClose }: Props) {
  const questions = asked.filter((c) => c.action !== "reason");
  const reasons = asked.filter((c) => c.action === "reason");
  return (
    <section className="results journal" aria-label="Questions for you">
      <header>
        <span className="label">questions for you</span>
        <button className="close" onClick={onClose} aria-label="Close questions">×</button>
      </header>
      {asked.length + colleagues.length === 0 && <p className="muted">No open questions. Your answers are in the <button className="link" onClick={onJournal}>dream journal</button>.</p>}
      {colleagues.length > 0 && (
        <div className="asks">
          <h4 className="label">{colleagues.length === 1 ? "a colleague asks you" : `colleagues ask you · ${colleagues.length}`}</h4>
          <ol>
            {colleagues.map((q) => <li key={q.id}><ColleagueCard q={q} {...acts} /></li>)}
          </ol>
        </div>
      )}
      {reasons.length > 0 && (
        <div className="asks">
          <h4 className="label">{reasons.length === 1 ? "a decision asks you" : `decisions ask you · ${reasons.length}`}</h4>
          <ol>
            {reasons.map((c) => <li key={c.seq}><ReasonQuestion change={c} onSelect={onSelect} onAnswer={onAnswerReason} /></li>)}
          </ol>
        </div>
      )}
      {questions.length > 0 && (
        <div className="asks">
          <h4 className="label">{questions.length === 1 ? "dreaming asks you" : `dreaming asks you · ${questions.length}`}</h4>
          <ol>
            {questions.map((c) => {
              const words = describeQuestion(c);
              return (
                <li key={c.seq}>
                  <article>
                    <p className="did">
                      <span className="label">{day(c.at)} · {c.scope}</span>
                      {words.would}
                    </p>
                    {c.reason && <p className="why">{c.reason}</p>}
                    {c.blocked && <p className="held-back">Dreaming did not decide this alone: {c.blocked}.</p>}
                    {c.before && (
                      <button onClick={() => onSelect(c.note)}>
                        <span className="label">{words.before}</span>
                        <span className="text">{c.before}</span>
                      </button>
                    )}
                    {c.after && (
                      <button onClick={() => onSelect(c.other ?? c.note)}>
                        <span className="label">{words.after}</span>
                        <span className="text">{c.after}</span>
                      </button>
                    )}
                    {c.can_answer ? (
                      <p className="foot-line answer">
                        <button className="btn" onClick={() => onAnswer(c.seq, true)}>Yes, do it</button>
                        <button className="btn ghost" onClick={() => onAnswer(c.seq, false)}>No, leave it</button>
                      </p>
                    ) : (
                      <p className="muted">This can no longer be answered here: the notes changed since it was asked, or this part of the memory is not yours to change.</p>
                    )}
                  </article>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
