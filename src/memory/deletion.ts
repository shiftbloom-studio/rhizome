// SPDX-License-Identifier: MIT
//
// Deletion runs: many memories at once, by a selection, with a preview and a receipt (docs/deletion.md).

import { isAtomId } from "../atom-store";
import {
  batch,
  describe,
  type DryRun,
  find,
  type Listed,
  outcomeHash,
  RUN_TARGETS,
  type RunResult,
  type Selection,
  stateOf,
  type Target,
  type Why,
} from "../deletion";
import { type ForgetEqual, forgetEqual, leftovers, topOf } from "../forget";
import type { ChainEntry } from "../chain";
import { recoveryEnds, RECEIPT_MAX_ENTRIES, type Receipt } from "../receipts";
import { type Client, isOwner } from "../scopes";
import { type Dropped, chainEntry, iso, nothingDropped } from "./shared";
import { Part } from "./part";

/** What a deletion run did, or in a dry run would do. */
interface RunOutcome {
  dropped: Dropped;
  /** Keys of the raw conversations. */
  raw: string[];
  gone: Target[];
  /** The ones among them that went for their equal words. */
  also: string[];
  stays: { target: Target; why: Why }[];
  chain: [number, number] | null;
  /** Names the outcome: what goes, as it read before, and what stays. */
  hash: string;
}

/** Nothing was deleted, and the message says why. */
class RunRefused extends Error {}

const refsOf = (targets: Target[]) => targets.map((t) => `${t.kind}:${t.id}`);

function countsOf(list: Listed[]): RunResult["counts"] {
  const out: RunResult["counts"] = {};
  for (const l of list) {
    out[l.kind] = (out[l.kind] ?? 0) + 1;
    if (l.excerpts) out.excerpts = (out.excerpts ?? 0) + l.excerpts;
  }
  return out;
}

/** The same for a deletion run, which takes up to RUN_ROWS rows (src/deletion.ts) and what goes along with them. */
const CHAIN_RUN_BUDGET = 40_000;
/** Raw copies a deletion run deletes before it answers. Its jobs take the rest. */
const PURGE_NOW = 40;

export class DeletionRuns extends Part {
  /** Only the person or an admin starts a run: text in a conversation could talk an agent into one. */
  private requireOwner(client: Client): void {
    this.memory.userId(client);
    if (!isOwner(client)) throw new Error("only the person or an admin can start a deletion run");
  }

  /**
   * What a deletion run would do. The run is carried out and rolled back, so the lists are exact.
   * `texts: false` leaves every text out, for an admin.
   */
  async deletionPreview(client: Client, select: Selection, equal: ForgetEqual = forgetEqual(this.env.FORGET_EQUAL), texts = true, limit = RUN_TARGETS): Promise<DryRun | { status: 409; error: string }> {
    this.requireOwner(client);
    const { targets, kept } = find(this.sql, select);
    const now = batch(this.sql, targets, limit);
    let out: RunOutcome | null = null;
    if (now.length) {
      const undo = new Error("dry run");
      try {
        this.chainBeforeRun();
        this.ctx.storage.transactionSync(() => {
          out = this.runTargets(client, now, equal);
          throw undo;
        });
      } catch (e) {
        if (e instanceof RunRefused) return { status: 409, error: e.message };
        if (e !== undo) throw e;
      }
    }
    const { gone, stays, also, hash } = (out as RunOutcome | null) ?? { gone: [], stays: [], also: [], hash: outcomeHash([], equal, [], []) };
    const show = (t: Target, why: Why): Listed[] => {
      const l = describe(this.sql, t, why);
      if (l && !texts) delete l.text;
      return l ? [l] : [];
    };
    const asked = new Set(now.map((t) => t.id));
    const equals = new Set(also);
    const goes = gone.flatMap((t) => show(t, asked.has(t.id) ? "selected" : equals.has(t.id) ? "same_words" : "goes_along"));
    const listed = new Set([...gone.map((t) => t.id), ...stays.map((s) => s.target.id), ...targets.map((t) => t.id)]);
    const { near, byMeaning } = await this.memory.search.similarTo(select, listed);
    const left = leftovers(this.sql);
    this.memory.audit(client, "forget.preview", { goes: goes.length });
    return {
      hash,
      equal,
      targets: now,
      goes,
      stays: [...stays, ...kept.filter((k) => !listed.has(k.target.id))].flatMap((s) => show(s.target, s.why)),
      similar: near.flatMap((s) => show(s.target, s.why)),
      byMeaning,
      left: targets.length - now.length,
      counts: countsOf(goes),
      leftovers: { merged: left.merged.length, current: left.current.length, unknown: left.unknown.length },
    };
  }

  /**
   * Deletes the list of a dry run, in one transaction. `hash` says what it may delete: when anything else
   * would go or stay by now, or something on the list reads differently, nothing is deleted. A list that is gone already answers its earlier result.
   */
  async deletionRun(client: Client, targets: Target[], equal: ForgetEqual, hash: string): Promise<RunResult | { status: 409; error: string }> {
    this.requireOwner(client);
    const before = this.deletionDone(hash);
    if (before) return { ...before, repeated: true };
    let out: RunOutcome;
    try {
      this.chainBeforeRun();
      out = this.ctx.storage.transactionSync(() => {
        const counts = countsOf(targets.flatMap((t) => describe(this.sql, t, "selected") ?? []));
        const o = this.runTargets(client, targets, equal);
        if (o.hash !== hash) throw new RunRefused("the memory changed since the dry run, so this would delete something else; make a new dry run");
        for (const t of o.gone) if (t.kind !== "conversation" && !targets.some((x) => x.id === t.id)) counts[t.kind] = (counts[t.kind] ?? 0) + 1;
        this.memory.audit(client, "forget.run", { hash, equal, counts, chain: o.chain });
        if (o.gone.some((t) => t.kind === "order")) this.memory.orders.bumpOrders();
        this.memory.notes.dropOrphanEntities(o.dropped);
        this.memory.thoughts.dropThoughts();
        return o;
      });
    } catch (e) {
      if (e instanceof RunRefused) return { status: 409, error: e.message };
      throw e;
    }
    this.memory.forgetting.afterDrop(out.dropped, targets.map((t) => t.id));
    for (const key of out.raw.slice(0, PURGE_NOW)) await this.memory.forgetting.purge(key);
    await this.memory.jobs.kick();
    return { ...this.deletionDone(hash)!, repeated: false };
  }

  /** The receipt over everything a deletion run deleted, by its hash. */
  async deletionRunReceipt(client: Client, hash: string): Promise<{ receipt: Receipt } | { status: 404 | 409; error: string }> {
    this.requireOwner(client);
    const run = this.deletionEntry(hash);
    if (!run) return { status: 404, error: "no deletion run with this hash" };
    const last = this.lastDeleted(run.chain);
    if (!last) return { status: 404, error: "the write chain has no entries for what this run deleted" };
    const receipt = this.memory.writeChain.deletionReceipt(last);
    if (!receipt) return { status: 409, error: `more than ${RECEIPT_MAX_ENTRIES} writes followed on the same day, too many for one receipt` };
    this.memory.audit(client, "receipt", { run: hash });
    return { receipt };
  }

  private deletionEntry(hash: string): { at: number; counts: RunResult["counts"]; chain: [number, number] | null } | null {
    const r = this.sql.exec("SELECT at, detail FROM audit WHERE action = 'forget.run' AND json_extract(detail, '$.hash') = ? ORDER BY seq DESC LIMIT 1", hash).toArray()[0];
    return r ? { at: Number(r.at), ...(JSON.parse(String(r.detail)) as { counts: RunResult["counts"]; chain: [number, number] | null }) } : null;
  }

  private lastDeleted(chain: [number, number] | null): ChainEntry | null {
    const r = chain && this.sql.exec("SELECT seq, at, ref, op, leaf, hash FROM chain WHERE seq BETWEEN ? AND ? AND op = 'delete' ORDER BY seq DESC LIMIT 1", chain[0], chain[1]).toArray()[0];
    return r ? chainEntry(r) : null;
  }

  private deletionDone(hash: string): Omit<RunResult, "repeated"> | null {
    const run = this.deletionEntry(hash);
    if (!run) return null;
    const days = this.memory.writeChain.recoveryDays();
    const count = (query: string) => Number(this.sql.exec(query).toArray()[0]!.n);
    return {
      hash, deletedAt: iso(run.at), counts: run.counts, recoveryDays: days, recoveryEnds: recoveryEnds(run.at, days), receipt: this.lastDeleted(run.chain) !== null,
      pending: { raw: count("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'purge'"), vectors: count("SELECT COUNT(*) AS n FROM outbox WHERE op = 'delete'") },
    };
  }

  /** Deletes these targets inside the caller's transaction and says what went and what stays because of another source. */
  private runTargets(client: Client, targets: Target[], equal: ForgetEqual): RunOutcome {
    const now = Date.now();
    const dropped = nothingDropped();
    const of = (kind: Target["kind"]) => targets.filter((t) => t.kind === kind).map((t) => t.id);
    const conversations = of("conversation");
    // What was taken from these conversations, to tell what stays of it.
    const taken = this.sql
      .exec("SELECT DISTINCT i.id FROM links l JOIN items i ON i.id = l.src AND +i.kind = 'note' WHERE l.kind = 'derived_from' AND l.dst IN (SELECT value FROM json_each(?))", JSON.stringify(conversations))
      .toArray().map((r) => String(r.id));
    const excerpts = new Set(this.sql.exec("SELECT id FROM items WHERE kind = 'chunk' AND episode_id IN (SELECT value FROM json_each(?))", JSON.stringify(conversations)).toArray().map((r) => String(r.id)));
    const near = this.mergedAround([...taken, ...of("note")]);
    const raw: string[] = [];
    const gone: Target[] = [];
    const scopes = new Set<string>();
    let also: string[] = [];
    // How the ones that are not in the chain read before they go. Of the others the chain has it.
    const states = new Map(targets.map((t) => [`${t.kind}:${t.id}`, stateOf(this.sql, t)]));
    const summaries = () => this.sql.exec("SELECT scope, label FROM blocks").toArray().map((b): Target => ({ kind: "summary", id: `${b.scope}\n${b.label}` }));
    const written = summaries().map((t) => ({ t, state: stateOf(this.sql, t) }));
    const act = () => {
      for (const id of conversations) {
        const e = this.sql.exec("SELECT scope, r2_key FROM episodes WHERE id = ?", id).toArray()[0];
        if (!e) continue;
        scopes.add(String(e.scope));
        raw.push(String(e.r2_key));
        this.memory.forgetting.dropEpisode(client, id, String(e.r2_key), now, dropped, (act) => act());
      }
      this.memory.forgetting.dropExactly(client, of("note"), of("claim"), now, dropped);
      for (const kind of ["loop", "summary", "order"] as const) for (const id of of(kind)) if (this.dropPlain(kind, id)) gone.push({ kind, id });
      if (equal === "delete") also = this.memory.forgetting.dropEqual(client, [...scopes], now, dropped);
    };
    const chain = this.memory.writeChain.chainedForget(() => this.memory.guests.keepWithheld(act), CHAIN_RUN_BUDGET);
    // What reflection had written about a project goes with any note of it, and is written again from what is left.
    const leftOver = new Set(summaries().map((t) => t.id));
    for (const { t, state } of written) {
      if (leftOver.has(t.id) || gone.some((g) => g.kind === "summary" && g.id === t.id)) continue;
      gone.push(t);
      states.set(`summary:${t.id}`, state);
    }
    if (this.sql.exec("SELECT 1 FROM chain_pending LIMIT 1").toArray().length) throw new RunRefused("this is too much for one run; select less");
    if (chain) {
      for (const r of this.sql.exec("SELECT ref FROM chain WHERE seq BETWEEN ? AND ? AND op = 'delete' ORDER BY seq", chain[0], chain[1]).toArray()) {
        const ref = String(r.ref);
        const id = ref.slice(ref.indexOf(":") + 1);
        // Its last entry before the run changes with every change of the row.
        const read = this.sql.exec("SELECT leaf FROM chain WHERE ref = ? AND seq < ? ORDER BY seq DESC LIMIT 1", ref, chain[0]).toArray()[0];
        states.set(ref, String(read?.leaf ?? ""));
        if (ref.startsWith("episode:")) gone.push({ kind: "conversation", id });
        else if (ref.startsWith("atom:")) gone.push({ kind: "claim", id });
        // An excerpt is one row of its conversation, which is listed itself.
        else if (ref.startsWith("item:") && !excerpts.has(id)) gone.push({ kind: "note", id });
      }
    }
    const stays = new Map<string, RunOutcome["stays"][number]>();
    const stay = (id: string, why: Why) => stays.has(id) || stays.set(id, { target: { kind: isAtomId(id) ? "claim" : "note", id }, why });
    for (const e of this.memory.forgetting.equalTo(dropped.said)) stay(e.id, "same_words_elsewhere");
    const here = (ids: string[]) => this.sql.exec("SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)).toArray().map((r) => String(r.id));
    const went = new Set(gone.map((g) => g.id));
    for (const id of here(taken)) stay(id, "also_from_elsewhere");
    for (const tree of near) if (tree.some((id) => went.has(id))) for (const id of here(tree)) stay(id, "other_words");
    const all = [...stays.values()];
    const goes = [...refsOf(gone), ...[...states].map(([ref, state]) => `${ref}=${state}`)];
    return { dropped, raw, gone, also, stays: all, chain, hash: outcomeHash(targets, equal, goes, refsOf(all.map((x) => x.target))) };
  }

  /** Brings the chain up to date and keeps that, so a dry run and its run see the same entries. */
  private chainBeforeRun(): void {
    if (!this.ctx.storage.transactionSync(() => this.memory.writeChain.chainCatchUp(CHAIN_RUN_BUDGET))) throw new RunRefused("earlier writes are still being written to the chain; try again in a minute");
  }

  /** The notes merged with each of these, one list per tree. */
  private mergedAround(notes: string[]): string[][] {
    const out: string[][] = [];
    for (const top of new Set(notes.map((n) => topOf(this.sql, n)))) {
      const tree = [top];
      for (let i = 0; i < tree.length; i++) {
        for (const r of this.sql.exec("SELECT l.src FROM links l JOIN items i ON i.id = l.src WHERE l.dst = ? AND l.kind = 'merged_into' AND i.status = 'superseded' AND i.superseded_by = l.dst", tree[i]!).toArray()) {
          if (!tree.includes(String(r.src))) tree.push(String(r.src));
        }
      }
      if (tree.length > 1) out.push(tree);
    }
    return out;
  }

  /** Deletes a loop, a summary or a standing order. False when it was not there. */
  private dropPlain(kind: "loop" | "summary" | "order", id: string): boolean {
    if (kind === "summary") {
      const [scope, label] = id.split("\n");
      return this.memory.blocks.dropBlock(scope!, label ?? "");
    }
    if (kind === "order") {
      this.sql.exec("DELETE FROM order_strikes WHERE order_id = ?", id);
      return this.sql.exec("DELETE FROM orders WHERE id = ? RETURNING id", id).toArray().length > 0;
    }
    this.memory.journal.dropJournalOf(id);
    return this.sql.exec("DELETE FROM loops WHERE id = ? RETURNING id", id).toArray().length > 0;
  }
}
