// SPDX-License-Identifier: MIT
//
// get_context: what an agent is told at the start of its work.

import { tellings } from "../atom-store";
import { admitConversation, admitNamed, mintHandle, WINDOW_MS, type Tracked } from "../walls";
import type { Client } from "../scopes";
import { estimateTokens } from "../text";
import { logReads } from "../touches";
import { dueSection, loopsEnabled } from "../loops";
import { TRUST_RANK, entityKey } from "../intel";
import type { Block, MemoryItem } from "./types";
import { DAY_MS, HOLDS, OWN_WORDS, fnv1a, iso } from "./shared";
import { Part } from "./part";

/** Newest notes of a project that lead its part of get_context. */
const LATEST_NOTES = 5;
/** Share of the room for notes that a project's own may take before the profile's had their turn. */
const OWN_SHARE = 0.6;
/** Notes of other projects about the one get_context is asked for: without a summary they have to say what it is. */
const ABOUT_NOTES = 8;
const ABOUT_BESIDE_SUMMARY = 3;

export class Briefing extends Part {
  /**
   * The cache-friendly core for a system prompt: blocks of the given scopes plus
   * the most trusted recent notes, without text of tools and other people (recall finds that
   * when it is asked for). Changes only when memory changes, so agents
   * keep their prompt cache.
   *
   * With `project`, what belongs to it comes first, with what was noted since its summary was
   * written on top. Notes of this agent about another project stay out, and notes that other
   * projects hold about this one come along.
   */
  context(
    client: Client,
    requested: string[],
    budgetTokens = 1500,
    opts: { track?: Tracked; project?: string } = {},
  ): { text: string; blocks: Block[]; notes: MemoryItem[]; version: string; notices?: string[]; conversation?: string; corrections?: string[] } {
    // Walls rule 2. With walls set, a conversation without a handle gets one here.
    const now = Date.now();
    let track = opts.track;
    let minted: string | undefined;
    let notices: string[] = [];
    let scopes = requested;
    if (track) {
      const walls = this.memory.projectWalls.walls();
      if (Object.keys(walls).length) {
        const seen = this.memory.projectWalls.seenWalls(client, track, now);
        const gate = admitConversation(requested, seen, walls);
        scopes = gate.scopes;
        notices = gate.notices;
        if (!track.conversation) {
          // Without a handle conversations cannot be told apart: the new handle starts
          // with what this connector was given within WINDOW_MS.
          track = { conversation: (minted = mintHandle()) };
          for (const [wall, r] of seen) this.memory.projectWalls.markRead(this.memory.projectWalls.conversationKey(client, track), wall, r.scope, r.at);
        }
      }
      if (!track.conversation) track = { conversation: (minted = mintHandle()) };
    }
    const blocks = this.memory.blocks.listBlocks(client, scopes);
    // Open loops that are due lead the context and come out of the same budget.
    const due = loopsEnabled(this.memory.flagEnv()) ? this.memory.loops.dueLoops(scopes, now) : { loops: [], total: 0 };
    const dueText = dueSection(due.loops, due.total);
    let used = blocks.reduce((n, b) => n + estimateTokens(b.value) + 8, 0) + (dueText ? estimateTokens(dueText) : 0);
    const scope = opts.project === undefined ? undefined : `project:${opts.project}`;
    const named = scope !== undefined && scopes.includes(scope);
    // For a project every scope is read on its own, so a long profile does not take the project's places.
    const groups = named ? scopes.map((s) => [s]) : scopes.length ? [scopes] : [];
    const standingNotes = (from: string[], order: string, limit: number) =>
      this.sql
        .exec(
          `SELECT * FROM items WHERE kind = 'note' AND status = 'active' AND scope IN (SELECT value FROM json_each(?1)) AND ${HOLDS} AND ${OWN_WORDS}
           ORDER BY ${order} LIMIT ${limit}`,
          JSON.stringify(from), now,
        )
        .toArray()
        .map((r) => this.memory.notes.item(r));
    const byTrust = "CASE trust WHEN 'user_explicit' THEN 0 WHEN 'user_confirmed' THEN 1 WHEN 'agent_inference' THEN 2 ELSE 3 END, importance DESC, t_event DESC";
    let candidates = groups.flatMap((g) => standingNotes(g, byTrust, 200));
    if (named) {
      const have = new Set(candidates.map((c) => c.id));
      candidates.push(...standingNotes([scope], "t_event DESC", LATEST_NOTES).filter((c) => !have.has(c.id)));
    }
    // Atoms stand in one order with the notes. What both say in the same words is told once.
    if (scopes.length && this.memory.writes.atomsOn) {
      const said = new Set(candidates.flatMap(tellings));
      const told = new Set(candidates.map((c) => c.id));
      const twin = (a: MemoryItem) => told.has(this.memory.atoms.noteOf(a.id) ?? "");
      candidates.push(...groups.flatMap((g) => this.memory.atomReader.standing(g, now, 200)).filter((a) => !tellings(a).some((t) => said.has(t)) && !twin(a)));
    }
    const rank = (n: MemoryItem) => TRUST_RANK[n.trust] ?? 0;
    candidates.sort((a, b) => rank(b) - rank(a) || b.importance - a.importance || b.tEvent.localeCompare(a.tEvent));
    const own = new Set<MemoryItem>();
    let about: MemoryItem[] = [];
    let since: { notes: number; last: number } | null = null;
    if (named) {
      const of = this.projectsOf(candidates.filter((c) => c.scope.startsWith("agent:")), opts.project!);
      candidates = candidates.filter((c) => of.get(c.id) !== "other");
      for (const c of candidates) if (c.scope === scope || of.get(c.id) === "this") own.add(c);
      const summary = blocks.find((b) => b.scope === scope && b.label === "summary");
      if (summary) {
        const at = Date.parse(summary.updatedAt);
        const r = this.sql.exec(`SELECT COUNT(*) AS n, MAX(created_at) AS last FROM items WHERE kind = 'note' AND status = 'active' AND scope = ? AND created_at > ? AND ${OWN_WORDS}`, scope, at).toArray()[0];
        if (Number(r?.n ?? 0) > 0) since = { notes: Number(r!.n), last: Number(r!.last) };
      }
      // What the summary cannot know yet comes first, whoever noted it: that is where the project stands.
      const written = summary ? Date.parse(summary.updatedAt) : 0;
      const latest = new Set([...own].filter((n) => Date.parse(n.tEvent) > written).sort((a, b) => b.tEvent.localeCompare(a.tEvent)).slice(0, LATEST_NOTES));
      candidates = [...latest, ...candidates.filter((n) => own.has(n) && !latest.has(n)), ...candidates.filter((n) => !own.has(n))];
      about = this.notesAbout(client, opts.project!, scopes, now, summary ? ABOUT_BESIDE_SUMMARY : ABOUT_NOTES);
    }
    // Atoms get at most half of the room at first, so many of them do not push the notes out; what is left goes to the best of the rest.
    // The project's own notes get at most OWN_SHARE of it at first, so the profile keeps a place.
    const picked = new Set<MemoryItem>();
    let forAbout = Math.floor((budgetTokens - used) / 3);
    for (const n of about) {
      const cost = estimateTokens(n.content) + 10;
      if (cost > forAbout) continue;
      used += cost;
      forAbout -= cost;
      picked.add(n);
    }
    let forAtoms = Math.floor((budgetTokens - used) / 2);
    let forOwn = Math.floor((budgetTokens - used) * OWN_SHARE);
    for (const spare of [false, true]) {
      for (const n of candidates) {
        const cost = estimateTokens(n.content) + 10;
        if (picked.has(n) || used + cost > budgetTokens || (!spare && ((n.kind === "atom" && cost > forAtoms) || (own.has(n) && cost > forOwn)))) continue;
        used += cost;
        if (n.kind === "atom") forAtoms -= cost;
        if (own.has(n)) forOwn -= cost;
        picked.add(n);
      }
    }
    about = about.filter((n) => picked.has(n));
    const mine = candidates.filter((n) => picked.has(n) && own.has(n));
    const rest = candidates.filter((n) => picked.has(n) && !own.has(n));
    const notes = [...about, ...mine, ...rest];
    const lines: string[] = [];
    if (dueText) lines.push(dueText);
    for (const b of blocks) {
      const newer = since && b.scope === scope && b.label === "summary"
        ? `\n(${since.notes} ${since.notes === 1 ? "note is" : "notes are"} newer than this summary, the last from ${iso(since.last).slice(0, 10)}. What it calls open or next may be done.)`
        : "";
      lines.push(`## ${b.label} (${b.scope}, written ${b.updatedAt.slice(0, 10)})\n${b.value}${newer}`);
    }
    const told = (n: MemoryItem) => `- [${n.scope}, ${n.noteKind}, ${n.trust}, ${n.tEvent.slice(0, 10)}] ${n.content}`;
    if (about.length) lines.push(`## About ${opts.project}, noted in other projects`, ...about.map(told));
    if (mine.length) lines.push(`## Notes of ${opts.project}`, ...mine.map(told));
    if (rest.length) lines.push("## Remembered notes", ...rest.map(told));
    if (notes.length) lines.push("Each note has its date. An order that was given for one task ended with that task.");
    const text = lines.join("\n\n");
    // Ledger: corrections first, then this call's notes count as given.
    const fixes = track && this.memory.ledger.ledgerOn ? this.memory.ledger.takeCorrections(client, scopes, now, track.conversation) : null;
    if (track && this.memory.ledger.ledgerOn) this.memory.ledger.recordDeliveries(client, notes, now);
    logReads(this.sql, client, notes, "context", track?.conversation, now);
    if (track) this.memory.projectWalls.recordReads(client, track, [...notes.map((n) => n.scope), ...blocks.map((b) => b.scope), ...(fixes?.scopes ?? []), ...due.loops.map((l) => l.scope)], now);
    return {
      text,
      blocks,
      notes,
      version: fnv1a(text),
      ...(notices.length ? { notices } : {}),
      ...(minted ? { conversation: minted } : {}),
      ...(fixes?.lines.length ? { corrections: fixes.lines } : {}),
    };
  }

  /**
   * Which project notes and atoms in an agent's own scope belong to: "this" one or an "other". Read from
   * the project and repository of an atom, else from the projects a note names. No entry: nothing says so.
   */
  private projectsOf(items: MemoryItem[], project: string): Map<string, "this" | "other"> {
    const key = entityKey(project);
    const ids = JSON.stringify(items.map((i) => i.id));
    const names = new Map<string, string[]>();
    const add = (id: SqlStorageValue | undefined, name: string) => names.set(String(id), [...(names.get(String(id)) ?? []), entityKey(name)]);
    if (this.memory.writes.atomsOn) {
      for (const r of this.sql
        .exec(
          `SELECT x.atom_id AS id, x.field, COALESCE(c.text, v.text) AS name FROM atom_values x JOIN vocab v ON v.id = x.vocab_id LEFT JOIN vocab c ON c.id = v.canonical
           WHERE x.field IN ('project', 'repo') AND x.atom_id IN (SELECT value FROM json_each(?))`,
          ids,
        )
        .toArray()) add(r.id, r.field === "repo" ? String(r.name).split("/").at(-1)! : String(r.name));
    }
    for (const r of this.sql
      .exec("SELECT m.ref AS id, e.key FROM mentions m JOIN entities e ON e.id = m.entity_id WHERE e.type = 'project' AND m.ref IN (SELECT value FROM json_each(?))", ids)
      .toArray()) add(r.id, String(r.key));
    return new Map([...names].map(([id, list]) => [id, list.includes(key) ? "this" : "other"] as const));
  }

  /**
   * Notes about a project that stand in another project the client may read, e.g. what an app is, noted
   * in the studio's project. Walled projects are left out. The ones that begin with its name come first.
   */
  private notesAbout(client: Client, project: string, scopes: string[], now: number, limit: number): MemoryItem[] {
    const others = admitNamed(this.memory.explorer.scopes(client).filter((s) => s.startsWith("project:") && !scopes.includes(s)), [], this.memory.projectWalls.walls()).scopes;
    if (!others.length) return [];
    return this.sql
      .exec(
        `SELECT * FROM items WHERE kind = 'note' AND status = 'active' AND scope IN (SELECT value FROM json_each(?1)) AND ${HOLDS} AND ${OWN_WORDS}
           AND id IN (SELECT m.ref FROM mentions m JOIN entities e ON e.id = m.entity_id WHERE e.key = ?3)
         ORDER BY instr(lower(content), ?4) = 1 DESC, CASE trust WHEN 'user_explicit' THEN 0 WHEN 'user_confirmed' THEN 1 ELSE 2 END, importance DESC, t_event DESC
         LIMIT ?5`,
        JSON.stringify(others), now, entityKey(project), `${project.toLowerCase()} `, limit,
      )
      .toArray()
      .map((r) => this.memory.notes.item(r));
  }

  /**
   * The profile and the summary of the named project, when this conversation (or, without a handle, this
   * connection within WINDOW_MS) was given nothing
   * within a day (the log is indexed by time only). Many agents recall without ever calling get_context.
   */
  brief(client: Client, scopes: string[], named: string[], track: Tracked, now: number): Block[] {
    const known = track.conversation
      ? this.sql.exec("SELECT 1 FROM touches WHERE at > ? AND kind = 'read' AND client_id = ? AND session = ? LIMIT 1", now - DAY_MS, client.id, track.conversation)
      : this.sql.exec("SELECT 1 FROM touches WHERE at > ? AND kind = 'read' AND client_id = ? LIMIT 1", now - WINDOW_MS, client.id);
    if (known.toArray().length) return [];
    const from = scopes.filter((s) => s === "profile" || named.includes(s));
    return this.memory.blocks.listBlocks(client, from).filter((b) => (b.scope === "profile" ? b.label === "distilled-profile" : b.label === "summary"));
  }
}
