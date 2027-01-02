// SPDX-License-Identifier: MIT
//
// The checklist of a project: what its memory does not say yet, and what the person did about it. Rules are
// in src/checklist.ts.

import { can, type Client } from "../scopes";
import { newId } from "../ids";
import { visible } from "../visible";
import { CHECKLIST, checklist, findingText, FINDINGS, type FindingKind, MAX_FINDINGS, nameKey, settledKey } from "../checklist";
import { loopsEnabled } from "../loops";
import type { Settle } from "./types";
import { ForbiddenError } from "./shared";
import { Part } from "./part";

export class Findings extends Part {
  /**
   * The person's own checklist for one project (src/checklist.ts): what somebody else would find
   * there, and what they would miss. Without a scope, the project with the newest note.
   */
  checklist(client: Client, scope?: string, limit = FINDINGS) {
    this.memory.userId(client);
    const newest = (s: string) => Number(this.sql.exec("SELECT MAX(t_event) AS t FROM items WHERE scope = ?", s).toArray()[0]?.t ?? 0);
    const projects = this.memory.explorer.scopes(client).filter((s) => s.startsWith("project:"));
    const chosen = scope ?? projects.map((s) => ({ s, t: newest(s) })).sort((a, b) => b.t - a.t)[0]?.s;
    if (chosen === undefined) return { projects, project: null };
    if (!projects.includes(chosen)) return null;
    const asked = this.sql
      .exec("SELECT * FROM dream_changes WHERE action = 'reason' AND state = 'asked' AND scope = ? ORDER BY seq", chosen)
      .toArray()
      .filter((c) => this.memory.reasons.reasonReadable(client, c) && this.memory.reasons.reasonOpen(c))
      .map((c) => String(c.note));
    const size = Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : FINDINGS, 1), MAX_FINDINGS);
    return { projects, project: checklist(this.sql, chosen, { limit: size, loops: loopsEnabled(this.memory.flagEnv()), asked: [...new Set(asked)], now: Date.now() }) };
  }

  /**
   * The person settles one finding. An answer becomes a note typed by them, in the same project; an
   * answer to an open loop closes it, and one to a decision without a reason becomes its reason.
   */
  async settleFinding(client: Client, scope: string, kind: FindingKind, given: string, input: Settle): Promise<{ settled: true; note?: string } | { settled: false; why: string } | null> {
    this.memory.userId(client);
    if (!scope.startsWith("project:") || !can(client, "read", scope)) return null;
    if (!can(client, "write", scope)) throw new ForbiddenError(scope);
    const ref = kind === "name" ? nameKey(given) : given;
    const now = Date.now();
    const clear = () => {
      for (const c of this.sql.exec("SELECT seq, detail FROM dream_changes WHERE action = ? AND scope = ? AND note = ?", CHECKLIST, scope, ref).toArray()) {
        const was = (JSON.parse(String(c.detail)) as { kind: FindingKind }).kind;
        if (settledKey(was, ref) === settledKey(kind, ref)) this.sql.exec("DELETE FROM dream_changes WHERE seq = ?", c.seq);
      }
    };
    if (input.do === "reopen") {
      // Setting a finding aside or taking that back changes no memory and is for the person alone, so the activity log says nothing of it.
      this.ctx.storage.transactionSync(clear);
      return { settled: true };
    }
    const about = findingText(this.sql, scope, kind, ref);
    if (about === null) return { settled: false, why: "this is no longer open" };
    const keep = (state: "answered" | "handed" | "dismissed", why: string | null, refs: string[]) => {
      clear();
      this.sql.exec(
        "INSERT INTO dream_changes (at, run, action, note, other, scope, reason, model, detail, refs, state) VALUES (?, NULL, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)",
        now, CHECKLIST, ref, scope, why, JSON.stringify({ kind }), JSON.stringify(refs), state,
      );
    };
    const self = kind === "name" ? [] : [ref];
    if (input.do !== "answer") {
      this.ctx.storage.transactionSync(() => keep(input.do === "hand" ? "handed" : "dismissed", input.do === "dismiss" ? input.why : null, self));
      return { settled: true };
    }
    // The other kinds are answered on the note itself: Confirm, or Keep and Revise.
    if (kind !== "name" && kind !== "why" && kind !== "loop" && kind !== "quiet") return { settled: false, why: "this one is answered on the note itself" };
    const words = visible(input.text).trim();
    if (!words) throw new Error("the answer is empty");
    const made = newId();
    const content =
      kind === "name" && !nameKey(words).includes(ref) ? `${given.trim()}: ${words}`
      // A loop's text is gone from the open list once it is closed, so its answer carries the question.
      : kind === "loop" ? `${about}\n\n${words}`
      : words;
    this.ctx.storage.transactionSync(() => {
      this.memory.writes.insertNote(client, made, { scope, content, kind: "note", trust: "user_explicit" }, now);
      if (kind === "why") {
        this.memory.notes.link(made, ref, "supports", 1, now);
        this.memory.reasons.askAboutReasons(ref, now);
      }
      if (kind === "loop") this.sql.exec("UPDATE loops SET closed_at = ?, closed_by = ?, outcome = ? WHERE id = ?", now, client.id, words, ref);
      // A closed loop and a project with a new note are settled by that. The others are remembered, as long as the answer exists.
      if (kind === "name" || kind === "why") keep("answered", null, [...self, made]);
      else clear();
      // Logged like any other note and closed loop, not as an answer to a finding.
      this.memory.audit(client, "note.add", { id: made, scope });
      if (kind === "loop") this.memory.audit(client, "loop.close", { id: ref });
    });
    await this.memory.jobs.kick();
    return { settled: true, note: made };
  }
}
