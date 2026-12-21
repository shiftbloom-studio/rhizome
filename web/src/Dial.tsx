// SPDX-License-Identifier: MIT
//
// The time dial: a day to see the memory as of, on one of two clocks, and the marks for what changed since the last visit.
import { useEffect, useState } from "react";
import { addDays, type Clock, dayOf, daysBetween, isDay, type Moment, sayDay } from "./moment";

/** The map follows the dial once it rests this long. */
const REST_MS = 180;
const CLOCKS: { id: Clock; name: string; says: string }[] = [
  { id: "known", name: "known then", says: "What this memory held that day, in the words it had then." },
  { id: "true", name: "true then", says: "What held in the world that day, by everything known now." },
];

interface Props {
  /** The earliest day of each clock. */
  first: Record<Clock, string | null>;
  moment: Moment | null;
  onMoment: (m: Moment | null) => void;
  /** The map still shows another day. */
  waiting: boolean;
  /** The end of the last visit, and how many notes are new or reworded since; null while that is not counted. */
  since: string | null;
  changed: number | null;
  marking: boolean;
  onMarking: (on: boolean) => void;
}

export function Dial({ first, moment, onMoment, waiting, since, changed, marking, onMarking }: Props) {
  const [clock, setClock] = useState<Clock>(moment?.clock ?? "known");
  const today = dayOf(Date.now());
  /** The day under the hand, ahead of the map while the dial turns. Null follows today, also past midnight. */
  const [set, setSet] = useState(moment?.day ?? null);
  const day = set ?? today;
  const setDay = (d: string) => setSet(d >= today ? null : d);
  /** What is in the date field while someone types: a half-written year is no day yet. */
  const [typed, setTyped] = useState<string | null>(null);
  useEffect(() => {
    if (set === (moment?.day ?? null) && (set === null || clock === moment?.clock)) return;
    const t = setTimeout(() => onMoment(set === null ? null : { day: set, clock }), REST_MS);
    return () => clearTimeout(t);
  }, [set, clock, moment, onMoment]);

  const start = first[clock] ? dayOf(Date.parse(first[clock])) : null;
  // A day before the first one stays where it is when the clock or the scopes change: the map says that nothing was there.
  const from = start && start < day ? start : day;
  const past = set !== null;
  return (
    <div className="dial">
      {(past || (start && start < today)) && (
        <>
          <label>
            <span className="label">{past ? `as of ${sayDay(day)}` : "as of today"}{waiting ? " · loading" : ""}</span>
            <input type="range" min={0} max={daysBetween(from, today)} step={1} value={daysBetween(from, day)} onChange={(e) => setDay(addDays(from, Number(e.target.value)))} aria-label="Day to see the memory as of" aria-valuetext={past ? sayDay(day) : "today"} />
          </label>
          <div className="dial-row">
            <input type="date" value={typed ?? day} max={today} onBlur={() => setTyped(null)} onChange={(e) => {
              setTyped(e.target.value);
              if (isDay(e.target.value) && e.target.value >= "1000") setDay(e.target.value);
            }} aria-label="Pick a day" />
            {past && <button type="button" className="link" onClick={() => setDay(today)}>Back to today</button>}
          </div>
          {past && (
            <>
              <div className="chips" role="group" aria-label="Which clock the day is read on">
                {CLOCKS.map((c) => (
                  <button key={c.id} type="button" className={`chip${clock === c.id ? " on" : ""}`} aria-pressed={clock === c.id} onClick={() => setClock(c.id)}>{c.name}</button>
                ))}
              </div>
              <p className="muted small">{CLOCKS.find((c) => c.id === clock)?.says} Forgotten notes are gone from past days too.</p>
            </>
          )}
        </>
      )}
      {!past && since && (
        <button type="button" className={`review${marking ? " on" : ""}`} aria-pressed={marking} onClick={() => onMarking(!marking)}>
          <i className="rim" aria-hidden="true" /> {marking && changed !== null ? (changed === 0 ? "Nothing changed since your last visit" : `${changed.toLocaleString()} changed since your last visit`) : "Since your last visit"}
          <span className="muted">{new Date(since).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} on this device · {marking ? "hide the marks" : "mark what changed"}</span>
        </button>
      )}
    </div>
  );
}
