// SPDX-License-Identifier: MIT
// The person's own rules for agents (standing orders): write one, try it on a few calls, save it, switch
// it off again, and see which calls the rules applied to. A rule that stops too much holds up every agent,
// so saving waits until this version of the rule was tried. Trying stores nothing.
import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { MAX_SAMPLES, ruleOf, samplesOf, type RuleAction, type RuleDraft, type RuleKind } from "./ownRule";
import type { StandingOrder, Strike } from "./types";

const EMPTY: RuleDraft = { says: "", kind: "command", cases: "", tool: "", action: "deny" };
/** Calls shown before "Show all". */
const FEW = 5;

const KINDS: Record<RuleKind, { name: string; cases: string; hint: string; example: string; tries: string; tryHint: string; tryExample: string }> = {
  command: {
    name: "runs a command",
    cases: "Commands with these words",
    hint: "The words can stand in any order. Each line is another case.",
    example: "git push --force",
    tries: "Commands to try it on",
    tryHint: "One per line. Add some that should go through.",
    tryExample: "git push origin main --force\ngit push origin main",
  },
  file: {
    name: "writes a file",
    cases: "Files with this in their path",
    hint: "Each line is another case.",
    example: "migrations/",
    tries: "Files to try it on",
    tryHint: "One path per line. Add some that should go through.",
    tryExample: "db/migrations/0004.sql\nsrc/index.ts",
  },
  tool: {
    name: "uses another tool",
    cases: "Only when it is given these words (optional)",
    hint: "Each line is another case. Leave it empty to cover every use of the tool.",
    example: "production",
    tries: "Calls to try it on",
    tryHint: "One per line: the tool's name, then what it is given.",
    tryExample: "mcp__github__merge_pull_request production",
  },
};
const ACTIONS: Record<RuleAction, { name: string; tried: string; happened: string }> = {
  deny: { name: "Stop it", tried: "stopped", happened: "stopped" },
  ask: { name: "Ask me first", tried: "asks you first", happened: "had to ask you" },
  warn: { name: "Let it run and remind the agent", tried: "goes through with a reminder", happened: "reminded" },
};
const STATES: Record<StandingOrder["state"], string> = { active: "on", disabled: "off", proposed: "proposed by an agent, not on yet" };

const whereOf = (scope: string) => (scope === "profile" ? "everywhere" : scope.replace(/^project:/, ""));
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function Rules({ hidden, scopes, onNotice, onClose }: { hidden: boolean; scopes: string[]; onNotice: (msg: string) => void; onClose: () => void }) {
  const [list, setList] = useState<{ orders: StandingOrder[]; strikes: Strike[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [all, setAll] = useState(false);

  const load = useCallback(async () => {
    try {
      setList(await api.orders());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (what: Promise<unknown>, done: string) => {
    try {
      await what;
      onNotice(done);
    } catch (err) {
      onNotice(`Not changed: ${(err as Error).message}.`);
    }
    await load();
  };
  const says = new Map(list?.orders.map((o) => [o.id, o.says]));

  return (
    <section className="results journal rules" hidden={hidden} aria-label="Your rules for agents">
      <header>
        <span className="label">your rules for agents</span>
        <button className="close" onClick={onClose} aria-label="Close">×</button>
      </header>
      <RuleForm projects={scopes.filter((s) => s.startsWith("project:"))} onSaved={() => { onNotice("Saved. The rule is on."); void load(); }} />

      <h3 className="label">your rules</h3>
      {failed && <p>Your rules could not be loaded. <button type="button" className="link" onClick={() => void load()}>Try again</button></p>}
      {!list && !failed && <p className="muted">Loading</p>}
      {list?.orders.length === 0 && <p className="muted">None yet.</p>}
      {list && list.orders.length > 0 && (
        <ul className="rule-list">
          {list.orders.map((o) => (
            <li key={o.id} className={o.state === "active" ? undefined : "off"}>
              <span className="text">{o.says}</span>
              <span className="muted">
                {ACTIONS[o.action].name}, {whereOf(o.scope)}. This rule is {STATES[o.state]}.
                {o.strikes > 0 && ` It applied to ${o.strikes.toLocaleString()} ${o.strikes === 1 ? "call" : "calls"}.`}
              </span>
              <span className="acts">
                {o.state === "active" ? (
                  <button type="button" className="link" aria-label={`Turn off: ${o.says}`} onClick={() => void run(api.setOrderState(o.id, "disabled"), "The rule is off.")}>Turn off</button>
                ) : (
                  <button type="button" className="link" aria-label={`Turn on: ${o.says}`} onClick={() => void run(api.setOrderState(o.id, "active"), "The rule is on.")}>Turn on</button>
                )}
                <button type="button" className="link" aria-label={`Delete: ${o.says}`} onClick={() => void run(api.deleteOrder(o.id), "Rule deleted.")}>Delete</button>
              </span>
            </li>
          ))}
        </ul>
      )}

      {list && (
        <>
          <h3 className="label">what they stopped</h3>
          {list.strikes.length === 0 ? (
            <p className="muted">
              No call yet. Rules can only stop calls of agents that ask rhizome first. <a href="https://github.com/shiftbloom-studio/rhizome/blob/main/docs/standing-orders.md#hooks" target="_blank" rel="noreferrer">Set that up for your agent</a>
            </p>
          ) : (
            <>
              <ul className="rule-list">
                {list.strikes.slice(0, all ? undefined : FEW).map((s, i) => (
                  <li key={`${s.at}/${i}`}>
                    <span>{s.agent ?? "An agent"} {ACTIONS[s.action].happened}: <code>{s.tool}</code></span>
                    <span className="muted">{when(s.at)}</span>
                    {says.has(s.order) ? <span className="muted">{says.get(s.order)}</span> : (
                      // A project without notes is not among the person's projects, but its rules still hold.
                      <span className="muted">
                        A rule of a project that holds no notes.{" "}
                        <button type="button" className="link" onClick={() => void run(api.setOrderState(s.order, "disabled"), "The rule is off.")}>Turn it off</button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              {!all && list.strikes.length > FEW && <button type="button" className="btn ghost" onClick={() => setAll(true)}>Show all {list.strikes.length}</button>}
              <p className="muted small">The last 50 calls, kept for 90 days. rhizome notes the tool, the agent and the time, and never what the call contained.</p>
            </>
          )}
        </>
      )}
    </section>
  );
}

function RuleForm({ projects, onSaved }: { projects: string[]; onSaved: () => void }) {
  const [draft, setDraft] = useState(EMPTY);
  const [scope, setScope] = useState("profile");
  const [samples, setSamples] = useState("");
  const [tried, setTried] = useState<{ key: string; lines: { line: string; action: RuleAction | null }[] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const kind = KINDS[draft.kind];
  const rule = ruleOf(draft);
  // What the try-out was about. New words for the agent change nothing about which calls the rule stops.
  const key = typeof rule === "string" ? null : JSON.stringify([rule.action, rule.when]);
  const fresh = tried !== null && tried.key === key;
  const change = (part: Partial<RuleDraft>) => {
    setDraft({ ...draft, ...part });
    setProblem(null);
  };

  const attempt = async (step: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await step();
    } catch (err) {
      setProblem(`That did not work: ${(err as Error).message}.`);
    } finally {
      setBusy(false);
    }
  };
  const tryOut = (e: React.FormEvent) => {
    e.preventDefault();
    if (typeof rule === "string") return setProblem(rule);
    const calls = samplesOf(draft.kind, samples);
    if (!calls.length) return setProblem("Add a call to try the rule on.");
    if (calls.length > MAX_SAMPLES) return setProblem(`Try at most ${MAX_SAMPLES} calls at a time.`);
    void attempt(async () => {
      const { results } = await api.tryOrder(rule, calls.map((c) => c.call));
      setTried({ key: key!, lines: calls.map((c, i) => ({ line: c.line, action: results[i] ?? null })) });
    });
  };
  const save = () => {
    if (typeof rule === "string") return setProblem(rule);
    void attempt(async () => {
      await api.addOrder(scope, rule);
      setDraft(EMPTY);
      setScope("profile");
      setSamples("");
      setTried(null);
      onSaved();
    });
  };

  return (
    <form className="rule-form" onSubmit={tryOut}>
      <label>
        <span>The rule, in your words</span>
        <textarea rows={2} maxLength={500} value={draft.says} onChange={(e) => change({ says: e.target.value })} placeholder="Never force-push. Ask me instead." />
        <small className="muted">Agents read this sentence.</small>
      </label>
      <label>
        <span>It is about an agent that</span>
        <select value={draft.kind} onChange={(e) => { change({ kind: e.target.value as RuleKind, cases: "" }); setSamples(""); setTried(null); }}>
          {Object.entries(KINDS).map(([id, k]) => <option key={id} value={id}>{k.name}</option>)}
        </select>
      </label>
      {draft.kind === "tool" && (
        <label>
          <span>The tool's name, or part of it</span>
          <input value={draft.tool} onChange={(e) => change({ tool: e.target.value })} placeholder="merge_pull_request" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        </label>
      )}
      <label>
        <span>{kind.cases}</span>
        <textarea className="mono" rows={2} value={draft.cases} onChange={(e) => change({ cases: e.target.value })} placeholder={kind.example} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        <small className="muted">{kind.hint}</small>
      </label>
      <label>
        <span>What happens then</span>
        <select value={draft.action} onChange={(e) => change({ action: e.target.value as RuleAction })}>
          {Object.entries(ACTIONS).map(([id, a]) => <option key={id} value={id}>{a.name}</option>)}
        </select>
        {draft.action === "ask" && <small className="muted">Agents that cannot ask are stopped and told to ask you.</small>}
      </label>
      {projects.length > 0 && (
        <label>
          <span>Where it holds</span>
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="profile">Everywhere</option>
            {projects.map((p) => <option key={p} value={p}>Only in {whereOf(p)}</option>)}
          </select>
        </label>
      )}
      <label>
        <span>{kind.tries}</span>
        <textarea className="mono" rows={2} value={samples} onChange={(e) => { setSamples(e.target.value); setProblem(null); }} placeholder={kind.tryExample} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        <small className="muted">{kind.tryHint}</small>
      </label>

      <div role="status">
        {problem && <p className="problem">{problem}</p>}
        {fresh && (
          <ul className="tried">
            {tried.lines.map((t, i) => (
              <li key={i}>
                <code>{t.line}</code>
                <strong className={t.action ? "hit" : undefined}>{t.action ? ACTIONS[t.action].tried : "goes through"}</strong>
              </li>
            ))}
          </ul>
        )}
        {fresh && tried.lines.every((t) => !t.action) && <p>The rule applies to none of these calls. Check its words before you save it.</p>}
        {tried && !fresh && !problem && <p className="muted">You changed the rule. Try it again before you save it.</p>}
      </div>
      <div className="acts">
        <button type="submit" className={`btn${fresh ? " ghost" : ""}`} disabled={busy}>Try it</button>
        <button type="button" className={`btn${fresh ? "" : " ghost"}`} disabled={busy || !fresh} onClick={save}>Save rule</button>
        {!tried && <small className="muted">You can save it once you tried it.</small>}
      </div>
    </form>
  );
}
