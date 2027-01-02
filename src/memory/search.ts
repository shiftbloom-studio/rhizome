// SPDX-License-Identifier: MIT
//
// recall: finds what fits a question, by words and by vectors, and puts the answer together. The steps
// are in src/recall.ts.

import { DEFAULT_RERANK_MODEL } from "../env";
import { AiLimit } from "../ai-limit";
import { tellings } from "../atom-store";
import { longerWords, type Selection, SIMILAR_SHOWN, type Target, type Why } from "../deletion";
import { ATOM_CANDIDATES, type AtomFilter } from "../atom-read";
import { admitConversation, admitNamed } from "../walls";
import type { Client } from "../scopes";
import { estimateTokens, ftsQuery, quoted, rrf } from "../text";
import { logReads } from "../touches";
import {
  CARD_EPISODES,
  cardLines,
  confidence,
  diversify,
  fillCards,
  cardCost,
  joinExcerpts,
  keywordCoverage,
  keywordTerms,
  MAX_CARD_UNITS,
  NOTE_SOURCE_EPISODES,
  parseFeatures,
  shouldAbstain,
  shareUnits,
  SIMILARITY_FLOOR,
  splitTurns,
  turnUnits,
  standing,
  unitPriority,
  unitScore,
  type CardUnit,
  scopeGroups,
} from "../recall";
import { parseTimeWindow } from "../timewindow";
import { MAX_RECORD_ROWS, RECORD_BUDGET_SHARE, recordsSection, type RecordRow } from "../records";
import { TRUST_RANK, cosine, decodeVector, nearest } from "../intel";
import type { MemoryItem, RecallEvidence, RecallInput, RecallResult, RecordGroup } from "./types";
import { DAY_MS, MAX_CANDIDATES, iso, recallCondition } from "./shared";
import { Part } from "./part";

interface RecallWindow {
  from: number;
  to: number;
  source: "agent" | "query";
  text?: string;
}

export class Search extends Part {
  async recall(client: Client, input: RecallInput): Promise<RecallResult> {
    const userId = this.memory.userId(client);
    const started = Date.now();
    const walls = this.memory.projectWalls.walls();
    const gate = admitNamed(input.scopes, input.named, walls);
    // Walls rule 2: nothing from a second wall for a conversation that was given one.
    const second = input.track && Object.keys(walls).length ? admitConversation(gate.scopes, this.memory.projectWalls.seenWalls(client, input.track, started), walls) : null;
    const scopes = second ? second.scopes : gate.scopes;
    if (scopes.length === 0) {
      const notices = gate.notices.length || second?.notices.length ? { notices: [...gate.notices, ...(second?.notices ?? [])] } : {};
      return { items: [], text: "", tookMs: 0, sources: {}, ...notices };
    }
    // Ledger: told once, for calls from an agent's conversation about the present (not as of a past time).
    const fixes = input.track && input.asOf === undefined && this.memory.ledger.ledgerOn ? this.memory.ledger.takeCorrections(client, scopes, started, input.track.conversation) : null;
    if (fixes?.scopes.length && input.track) this.memory.projectWalls.recordReads(client, input.track, fixes.scopes, started);
    const brief = input.track && input.asOf === undefined ? this.memory.briefing.brief(client, scopes, input.named ?? [], input.track, started) : [];
    if (brief.length) this.memory.projectWalls.recordReads(client, input.track!, brief.map((b) => b.scope), started);
    const told = {
      ...(fixes?.lines.length ? { corrections: fixes.lines } : {}),
      ...(brief.length ? { brief: brief.map((b) => `## ${b.label} (${b.scope}, written ${b.updatedAt.slice(0, 10)})\n${b.value}`).join("\n\n") } : {}),
    };
    const notices = { ...(gate.notices.length || second?.notices.length ? { notices: [...gate.notices, ...(second?.notices ?? [])] } : {}), ...told };
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
    const budget = input.budgetTokens ?? 2000;
    const features = parseFeatures(input.features ?? this.env.RECALL_FEATURES);
    // One JSON parameter for all scopes: Cloudflare allows 100 parameters per query.
    const scopeList = JSON.stringify(scopes);
    // Sub-queries from the calling agent (other wordings, parts of a question) widen the candidate pool.
    const queries = [input.query, ...(input.queries ?? [])].map((q) => q.trim()).filter(Boolean).slice(0, 5);
    const terms = queries.map(keywordTerms);

    // Time window: given by the agent, or (feature "time") read from the query. A window from the
    // query is a hint: when nothing falls inside it, recall runs without it.
    let window: RecallWindow | undefined;
    if (input.from !== undefined || input.to !== undefined) {
      window = { from: input.from ?? 0, to: input.to ?? Number.MAX_SAFE_INTEGER, source: "agent" };
    } else if (features.has("time")) {
      const parsed = parseTimeWindow(input.query, input.referenceTime ?? input.asOf ?? started);
      if (parsed) window = { from: parsed.from, to: parsed.to, source: "query", text: parsed.text };
    }

    const queryVectors = this.memory.models.embed(queries, "search").catch(() => [] as number[][]);
    const vectorIds = queryVectors.then((vs) =>
      Promise.all(vs.map((v) => this.vectorSearch(userId, v, scopes).catch(() => [] as string[]))),
    );

    const asOf = input.asOf;
    const search = (w: RecallWindow | undefined) => {
      const cond = recallCondition("items", w, asOf, input.faded);
      const fts = queries.map((q) => {
        const match = ftsQuery(q);
        return match
          ? this.sql
              .exec(
                `SELECT items.id AS id FROM items_fts JOIN items ON items.rowid = items_fts.rowid
                 WHERE items_fts MATCH ? AND items.scope IN (SELECT value FROM json_each(?)) AND ${cond.sql}
                 ORDER BY bm25(items_fts) LIMIT 50`,
                match,
                scopeList,
                ...cond.args,
              )
              .toArray()
              .map((r) => String(r.id))
          : [];
      });
      // Feature "keys": excerpts found through the facts extracted from them.
      const keys = features.has("keys")
        ? queries.map((q) => {
            const match = ftsQuery(q);
            return match
              ? this.sql
                  .exec(
                    `SELECT items.id AS id FROM chunk_keys JOIN items ON items.rowid = chunk_keys.rowid
                     WHERE chunk_keys MATCH ? AND items.kind = 'chunk' AND items.scope IN (SELECT value FROM json_each(?)) AND ${cond.sql}
                     ORDER BY bm25(chunk_keys) LIMIT 50`,
                    match,
                    scopeList,
                    ...cond.args,
                  )
                  .toArray()
                  .map((r) => String(r.id))
              : [];
          })
        : [];
      const recent = this.sql
        .exec(`SELECT id FROM items WHERE scope IN (SELECT value FROM json_each(?)) AND ${cond.sql} ORDER BY t_event DESC LIMIT 10`, scopeList, ...cond.args)
        .toArray()
        .map((r) => String(r.id));
      return { fts: [...fts, ...keys], recent };
    };

    let { fts: ftsLists, recent: recentIds } = search(window);
    const vecLists = await vectorIds;
    const qvecs = await queryVectors;
    // Inside a window the stored embeddings are scored exactly: the vector index
    // can neither filter by time nor see writes of the last minute or so.
    // The same holds for recall as of a past time.
    const exact = (w: RecallWindow | undefined) => (w || asOf !== undefined ? qvecs.map((v) => this.exactSearch(v, scopes, recallCondition("i", w, asOf, input.faded))) : []);
    let windowVecLists: string[][] = exact(window);
    if (window?.source === "query" && ftsLists.every((l) => l.length === 0) && windowVecLists.every((l) => l.length === 0)) {
      window = undefined;
      ({ fts: ftsLists, recent: recentIds } = search(undefined));
      windowVecLists = exact(undefined);
    }

    // VECTOR_FILTERS: Vectorize itself filtered to the window's days, which reaches past the
    // exact search's cap. Needs the `day` metadata index (see README).
    if (window && this.memory.models.vectorFiltersOn && qvecs.length) {
      const w = window;
      windowVecLists.push(...(await Promise.all(qvecs.map((v) => this.vectorSearch(userId, v, scopes, w).catch(() => [] as string[])))));
    }

    // Step "records": when the query asks for a kind of thing, every note filed under it,
    // not only the most similar ones (src/records.ts).
    const recordGroups = features.has("records") && this.memory.models.recordsOn ? this.memory.records.recordGroups(this.memory.records.kindsOnly(client, this.memory.records.labelsFor(input.query, qvecs)), scopes, window, asOf, input.faded) : [];
    // In the fusion the rows rank by how close they are to the query, not by date.
    const recordVecs = this.storedVectors(recordGroups.flatMap((g) => g.rows.map((r) => r.id)));
    const closeness = (id: string) => {
      const v = recordVecs.get(id);
      return v && qvecs.length ? Math.max(...qvecs.map((q) => cosine(q, v))) : 0;
    };
    const recordIds = recordGroups.flatMap((g) => g.rows.map((r) => r.id)).sort((a, b) => closeness(b) - closeness(a));

    // Superseded or merged memories are replaced by their current version, unless
    // recall runs as of a past time: then the version that was true back then counts.
    const current = (ids: string[]) => (asOf !== undefined ? ids : ids.map((id) => this.memory.notes.currentVersion(id)).filter((id) => !faded.has(id)));
    // The vector index does not know which interim notes have faded: they must take no places.
    const found = asOf !== undefined || window || input.faded ? [] : [...vecLists, ...ftsLists].flat().map((id) => this.memory.notes.currentVersion(id));
    const faded = new Set(found.length ? this.sql.exec("SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?)) AND fades_at <= ?", JSON.stringify(found), started).toArray().map((r) => String(r.id)) : []);
    // Atoms join with places of their own, so they push no note and no excerpt out of the candidates.
    const atomFilter: AtomFilter | null = features.has("atoms") && this.memory.writes.atomsOn ? { scopes, asOf, ...(window ? { window } : {}), ...(input.faded ? { faded: true } : {}) } : null;
    const atomRanks = atomFilter ? [...rrf(this.memory.atomReader.search(queries, qvecs, this.memory.models.embeddingModel, atomFilter)).entries()].sort((a, b) => b[1] - a[1]).slice(0, ATOM_CANDIDATES) : [];
    const fused = rrf([...vecLists.map(current), ...windowVecLists.map(current), ...ftsLists.map(current), recentIds.slice(0, 5), ...(recordIds.length ? [recordIds.slice(0, 50)] : [])]);
    const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24);
    const vectorCount = vecLists.reduce((n, l) => n + l.length, 0) + windowVecLists.reduce((n, l) => n + l.length, 0);
    const ftsCount = ftsLists.reduce((n, l) => n + l.length, 0);
    const sources = { vector: vectorCount, fts: ftsCount, recent: recentIds.length, ...(atomRanks.length ? { atoms: atomRanks.length } : {}), ...(recordGroups.length ? { records: recordIds.length } : {}) };
    const asOfOut = asOf !== undefined ? { asOf: iso(asOf) } : {};
    const windowOut = window && { from: iso(window.from), to: window.to >= Number.MAX_SAFE_INTEGER ? null : iso(window.to), source: window.source, ...(window.text ? { text: window.text } : {}) };
    if (ranked.length === 0 && atomRanks.length === 0) {
      return { items: [], text: "", tookMs: Date.now() - started, sources, ...(features.has("abstain") ? { abstained: true } : {}), ...(windowOut ? { window: windowOut } : {}), ...asOfOut, ...notices };
    }

    const cond = recallCondition("items", window, asOf, input.faded);
    const rows = new Map(
      this.sql
        .exec(
          `SELECT * FROM items WHERE id IN (SELECT value FROM json_each(?)) AND +scope IN (SELECT value FROM json_each(?)) AND ${cond.sql}`,
          JSON.stringify(ranked.map(([id]) => id)),
          scopeList,
          ...cond.args,
        )
        .toArray()
        .map((r) => [String(r.id), this.memory.notes.item(r)] as const),
    );
    const vecs = this.storedVectors([...rows.keys()]);
    let candidates = ranked.flatMap(([id, s]) => {
      const item = rows.get(id);
      if (!item) return [];
      const vec = vecs.get(id) ?? null;
      const similarity = vec && qvecs.length ? Math.max(...qvecs.map((q) => cosine(q, vec))) : null;
      const coverage = Math.max(...terms.map((t) => keywordCoverage(t, item.content)));
      return [{ ...item, score: s, similarity, coverage, vec: vec as ArrayLike<number> | null }];
    });
    if (atomFilter) {
      // A note that was split into atoms gives its place to them.
      const splits = this.memory.atomReader.splits(candidates.filter((c) => c.kind === "note").map((c) => c.id), atomFilter);
      const scores = new Map(atomRanks);
      for (const c of candidates) for (const id of splits.get(c.id) ?? []) scores.set(id, Math.max(scores.get(id) ?? 0, c.score));
      const atoms = this.memory.atomReader.items([...scores.keys()], atomFilter, started, queries.join("\n"));
      const atomVecs = this.memory.atomReader.vectors([...atoms.keys()], this.memory.models.embeddingModel);
      const added = [...atoms.values()].map((item) => {
        const vec = atomVecs.get(item.id) ?? null;
        return {
          ...item, score: scores.get(item.id)!, similarity: vec && qvecs.length ? Math.max(...qvecs.map((q) => cosine(q, vec))) : null,
          coverage: Math.max(...terms.map((t) => keywordCoverage(t, item.content))), vec: vec as ArrayLike<number> | null,
        };
      });
      // The same words as a note and as an atom are told once, by the one that is trusted more.
      const rank = (i: MemoryItem) => TRUST_RANK[i.trust] ?? 0;
      const byWords = new Map(added.flatMap((a) => tellings(a).map((t) => [t, a] as const)));
      const twinOf = (n: MemoryItem) => tellings(n).map((t) => byWords.get(t)).find((a) => a && rank(a) >= rank(n));
      const notes = candidates.filter((c) => c.kind !== "note" || (!splits.has(c.id) && !twinOf(c)));
      const kept = new Set(notes.filter((c) => c.kind === "note").flatMap(tellings));
      candidates = [...notes, ...added.filter((a) => !tellings(a).some((t) => kept.has(t)))];
    }

    // Rows under a label the query asks for are an answer, also when the window holds no excerpt:
    // labels need real similarity (src/records.ts pickLabels), so this does not open on broad tags.
    if (features.has("abstain") && recordIds.length === 0 && shouldAbstain(candidates)) {
      this.memory.audit(client, "recall", { scopes, results: 0, abstained: true });
      return { items: [], text: "", tookMs: Date.now() - started, sources, abstained: true, ...(windowOut ? { window: windowOut } : {}), ...asOfOut, ...notices };
    }

    const maxRrf = Math.max(...candidates.map((c) => c.score ?? 0), 1e-9);
    if (input.rerank !== false && candidates.length > 1 && !this.memory.models.modelsOff) {
      try {
        const res = await this.memory.models.callAi<{ response?: { id: number; score: number }[] }>(
          "search",
          this.env.RERANK_MODEL ?? DEFAULT_RERANK_MODEL,
          { query: input.query, contexts: candidates.map((c) => ({ text: c.content.slice(0, 2000) })) },
        );
        // bge-reranker scores are tiny and skewed, so normalise against the best hit.
        const rerank = new Map((res.response ?? []).map((r) => [r.id, r.score]));
        const maxRerank = Math.max(...rerank.values(), 1e-9);
        candidates = candidates.map((c, i) => ({
          ...c,
          score:
            0.6 * ((rerank.get(i) ?? 0) / maxRerank) +
            0.3 * ((c.score ?? 0) / maxRrf) +
            0.1 * c.importance +
            standing(c, started),
        }));
      } catch {
        // reranker unavailable: keep fused order
      }
    }
    candidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    if (features.has("diversity")) candidates = diversify(candidates);

    // Records take up to RECORD_BUDGET_SHARE of the budget and half of the limit: the rows closest
    // to the query, shown oldest first. Items keep their own place, so a note can show in both.
    const near = new Set(recordIds.slice(0, Math.min(MAX_RECORD_ROWS, Math.floor(limit / 2))));
    const records: RecordGroup[] = [];
    let recordTokens = 0;
    let recordRows = 0;
    for (const g of recordGroups) {
      const rows: RecordRow[] = [];
      for (const r of g.rows) {
        const cost = estimateTokens(r.content) + 14;
        if (!near.has(r.id)) continue;
        if (recordTokens + cost > budget * RECORD_BUDGET_SHARE) break;
        recordTokens += cost + (rows.length ? 0 : 16);
        recordRows++;
        rows.push(r);
      }
      if (rows.length) records.push({ ...g, rows });
    }
    const itemBudget = Math.max(budget - recordTokens, 0);
    const itemLimit = limit - recordRows;

    // Feature "turns": the turns of the best conversations compete for the budget.
    // Without the reranker, or when it fails, recall hands out the excerpts as before.
    const cards =
      features.has("turns") && input.cards !== false && input.rerank !== false
        ? await this.turnCards(input.query, candidates, terms, scopes, window, asOf, itemBudget, itemLimit).catch((err) => {
            if (!(err instanceof AiLimit)) console.error("turn cards failed, recall hands out plain excerpts", String(err));
            return null;
          })
        : null;
    const items: MemoryItem[] = cards?.items ?? [];
    let used = cards?.used ?? 0;
    if (!cards) {
      for (const c of candidates) {
        if (items.length >= itemLimit) break;
        const cost = estimateTokens(c.content) + 12;
        if (used + cost > itemBudget && items.length > 0) continue;
        used += cost;
        const { similarity, coverage, vec: _vec, ...item } = c;
        items.push({ ...item, score: Number((c.score ?? 0).toFixed(4)), confidence: confidence(similarity, coverage) });
      }
    }

    if (features.has("evidence")) {
      const shown = new Set(items.map((i) => i.id));
      for (const item of items) {
        const note = item.kind === "note" ? item.id : item.kind === "atom" ? this.memory.atoms.noteOf(item.id) : null;
        if (note === null) continue;
        const ev = this.bestEvidence(note, vecs.get(note) ?? null, qvecs, shown, scopes);
        if (!ev) continue;
        const cost = estimateTokens(ev.content) + 8;
        if (used + cost > itemBudget) continue;
        used += cost;
        shown.add(ev.id);
        item.evidence = ev;
      }
    }
    // Best first. Every line says when it was, so a later update can be told from what it changes.
    if (cards) items.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    const now = Date.now();
    const recordShown = records.flatMap((g) => g.rows);
    if (items.length || recordShown.length) {
      this.sql.exec(
        "UPDATE items SET access_count = access_count + 1, last_accessed = ? WHERE id IN (SELECT value FROM json_each(?))",
        now,
        // A note whose atom was handed out was used as well: else it would fade while its atom is read.
        JSON.stringify([...items.map((i) => (i.kind === "atom" ? (this.memory.atoms.noteOf(i.id) ?? i.id) : i.id)), ...recordShown.map((r) => r.id)]),
      );
      if (atomFilter) this.memory.atomReader.used(items.filter((i) => i.kind === "atom").map((i) => i.id), now);
      logReads(this.sql, client, items, "recall", input.track?.conversation, now);
    }
    this.memory.audit(client, "recall", { scopes, results: items.length });
    if (input.track) {
      const given = [...items.map((i) => i.scope), ...recordShown.map((r) => r.scope)];
      for (const i of items) {
        const source = i.evidence ? this.memory.notes.scopeOf(i.evidence.id) : null;
        if (source) given.push(source);
      }
      this.memory.projectWalls.recordReads(client, input.track, given, now);
    }
    if (input.track && asOf === undefined && this.memory.ledger.ledgerOn) {
      const given: { id: string; scope: string }[] = [...items, ...recordShown];
      for (const i of items) {
        const source = i.evidence ? this.memory.notes.scopeOf(i.evidence.id) : null;
        if (source) given.push({ ...i, id: i.evidence!.id, scope: source });
      }
      this.memory.ledger.recordDeliveries(client, given, now);
    }

    const lines = items
      .map((i) => {
        const head = `- [${i.scope} · ${i.kind === "chunk" ? "episode" : i.noteKind} · ${i.agent}/${i.provider} · ${i.tEvent.slice(0, 10)}${i.trust === "tool" ? " · tool" : ""}] ${quoted(i.content, i.trust)}`;
        return i.evidence ? `${head}\n  source (${i.evidence.tEvent.slice(0, 10)}): ${i.evidence.content}` : head;
      })
      .join("\n");
    const text = records.length ? [recordsSection(records), lines].filter(Boolean).join("\n\n") : lines;
    return {
      items,
      text,
      ...(records.length ? { records } : {}),
      tookMs: now - started,
      sources,
      ...(features.has("abstain") ? { abstained: false } : {}),
      ...(windowOut ? { window: windowOut } : {}),
      ...asOfOut,
      ...notices,
    };
  }

  /**
   * Turn cards (recall step "turns"). The conversations of the best candidates
   * (CARD_EPISODES: the conversation of an excerpt, and the conversations a note
   * was extracted from) are rebuilt from their stored excerpts and split into
   * turns; turns and the notes among the candidates are scored in one reranker
   * call (0.7 reranker, 0.3 keyword coverage) and the best fill the budget,
   * without a cap per conversation. `limit` caps conversations and notes together. Each conversation becomes one card with its picked turns in order;
   * a card carries the id and date of the conversation's best excerpt. Returns
   * null when there is nothing to build cards from, so recall falls back to
   * plain excerpts.
   */
  private async turnCards(
    query: string,
    candidates: (MemoryItem & { similarity: number | null; coverage: number })[],
    terms: string[][],
    scopes: string[],
    window: RecallWindow | undefined,
    asOf: number | undefined,
    budget: number,
    limit: number,
  ): Promise<{ items: MemoryItem[]; used: number } | null> {
    // Conversations in the order of the candidates. A note brings the conversations it was
    // extracted from: when the best hits are notes, their turns still compete.
    const lead = new Map<string, (typeof candidates)[number]>();
    const wanted: string[] = [];
    // Atoms come last here: their conversations only take places that are left. One that took the place
    // of its note keeps it.
    const later = (x: MemoryItem) => x.kind === "atom" && this.memory.atoms.noteOf(x.id) === null;
    for (const c of [...candidates.filter((x) => !later(x)), ...candidates.filter(later)]) {
      if (c.kind === "chunk") {
        if (!c.episodeId || lead.has(c.episodeId)) continue;
        lead.set(c.episodeId, c);
        if (!wanted.includes(c.episodeId)) wanted.push(c.episodeId);
        continue;
      }
      if (c.kind === "atom") {
        for (const ep of this.memory.atomReader.conversations(c.id, NOTE_SOURCE_EPISODES)) if (!wanted.includes(ep)) wanted.push(ep);
        continue;
      }
      for (const r of this.sql.exec("SELECT dst FROM links WHERE src = ? AND kind = 'derived_from' ORDER BY created_at LIMIT ?", c.id, NOTE_SOURCE_EPISODES).toArray()) {
        if (!wanted.includes(String(r.dst))) wanted.push(String(r.dst));
      }
    }
    if (wanted.length === 0) return null;
    const scopeList = JSON.stringify(scopes);
    // The whole conversation is rebuilt, also from excerpts that left recall on their own
    // (archived): a card with holes would join turns that never stood next to each other.
    // The time rules of recallCondition still hold.
    const when: string[] = [];
    const whenArgs: number[] = [];
    if (asOf !== undefined) {
      when.push("t_event <= ?");
      whenArgs.push(asOf);
    }
    if (window) {
      when.push("t_event >= ? AND t_event < ?");
      whenArgs.push(window.from, window.to);
    }
    const stored = `FROM items WHERE kind = 'chunk' AND +scope IN (SELECT value FROM json_each(?))${when.map((w) => ` AND ${w}`).join("")} AND episode_id IN (SELECT value FROM json_each(?))`;
    const found = new Set(
      this.sql
        .exec(`SELECT DISTINCT episode_id ${stored}`, scopeList, ...whenArgs, JSON.stringify(wanted))
        .toArray()
        .map((r) => String(r.episode_id)),
    );
    const episodes = wanted.filter((ep) => found.has(ep)).slice(0, CARD_EPISODES);
    if (episodes.length === 0) return null;
    const excerpts = new Map<string, string[]>();
    for (const r of this.sql.exec(`SELECT * ${stored} ORDER BY rowid`, scopeList, ...whenArgs, JSON.stringify(episodes)).toArray()) {
      const key = String(r.episode_id);
      excerpts.set(key, [...(excerpts.get(key) ?? []), String(r.content)]);
      // A conversation that came in through a note is carried by its first excerpt.
      if (!lead.has(key)) lead.set(key, { ...this.memory.notes.item(r), similarity: null, coverage: 0 });
    }

    // Notes keep their place; the conversations share the rest of the reranker call,
    // so one very long conversation cannot crowd out the others or the notes.
    const notes = new Map(candidates.filter((c) => c.kind !== "chunk").map((c) => [c.id, c] as const));
    const noteUnits: CardUnit[] = [...notes.values()].slice(0, MAX_CARD_UNITS).map((n) => ({ key: n.id, order: 0, text: n.content, rank: n.content }));
    const groups = episodes.map((ep) => {
      const parts = excerpts.get(ep) ?? [];
      const turns = splitTurns(joinExcerpts(parts));
      // Text without turns (an episode saved as plain text): its excerpts are the units.
      return turns.length ? turnUnits(ep, turns, terms) : parts.map((p, i) => ({ key: ep, order: i, text: p, rank: p }));
    });
    const units = [
      ...shareUnits(groups, MAX_CARD_UNITS - noteUnits.length, (u, i) => unitPriority(u, lead.get(episodes[i]!)!.content, terms)),
      ...noteUnits,
    ];
    if (units.length === 0 || this.memory.models.modelsOff) return null;

    const res = await this.memory.models.callAi<{ response?: { id: number; score: number }[] }>("search", this.env.RERANK_MODEL ?? DEFAULT_RERANK_MODEL, {
      query,
      contexts: units.map((u) => ({ text: u.rank.slice(0, 2000) })),
    });
    const rerank = new Map((res.response ?? []).map((r) => [r.id, r.score]));
    const maxRerank = Math.max(...rerank.values(), 1e-9);
    const scored = units.map((u, i) => ({
      ...u,
      score: unitScore(rerank.get(i) ?? 0, maxRerank, terms, u.text) + (notes.has(u.key) ? standing(notes.get(u.key)!, Date.now()) : 0),
    }));
    const picked = fillCards(scored, budget, limit);

    const byKey = new Map<string, typeof picked>();
    for (const u of picked) byKey.set(u.key, [...(byKey.get(u.key) ?? []), u]);
    const items: MemoryItem[] = [];
    let used = 0;
    for (const [key, list] of byKey) {
      const best = list[0]!.score;
      const note = notes.get(key);
      if (note) {
        const { similarity, coverage, vec: _vec, ...item } = note as typeof note & { vec?: unknown };
        used += cardCost(note.content, true);
        items.push({ ...item, score: Number(best.toFixed(4)), confidence: confidence(similarity, coverage) });
        continue;
      }
      const base = lead.get(key)!;
      const parts = cardLines(list);
      used += parts.reduce((n, p, i) => n + cardCost(p, i === 0), 0);
      const { similarity, coverage: _coverage, vec: _vec, ...item } = base as typeof base & { vec?: unknown };
      const cover = Math.max(...terms.map((t) => keywordCoverage(t, parts.join("\n"))));
      items.push({ ...item, content: parts.join("\n"), parts, score: Number(best.toFixed(4)), confidence: confidence(similarity, cover) });
    }
    return { items, used };
  }

  private async vectorSearch(userId: string, vector: number[], scopes: string[], window?: { from: number; to: number }): Promise<string[]> {
    // Days the window touches; recall checks the exact times on the rows afterwards.
    const day = window && { $gte: Math.floor(window.from / DAY_MS), $lte: Math.floor(Math.max(window.from, window.to - 1) / DAY_MS) };
    const found = await Promise.all(
      scopeGroups(scopes).map((group) => {
        const filter: VectorizeVectorMetadataFilter = { scope: group.length === 1 ? group[0]! : { $in: group }, ...(day ? { day } : {}) };
        return this.env.VECTORS.query(vector, { topK: 50, namespace: userId, filter });
      }),
    );
    const matches = found.flatMap((r) => r.matches);
    if (found.length > 1) matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, 50).map((m) => m.id);
  }

  /** Top 50 by exact cosine over the stored embeddings of the items that pass `cond` (on alias i). */
  private exactSearch(vector: number[], scopes: string[], cond: { sql: string; args: number[] }): string[] {
    const rows = this.sql
      .exec(
        `SELECT i.id, e.vec FROM items i JOIN embeddings e ON e.item_id = i.id AND e.model = ?
         WHERE i.scope IN (SELECT value FROM json_each(?)) AND ${cond.sql}
         ORDER BY i.t_event DESC LIMIT ?`,
        this.memory.models.embeddingModel,
        JSON.stringify(scopes),
        ...cond.args,
        MAX_CANDIDATES,
      )
      .toArray()
      .map((r) => ({ id: String(r.id), vec: decodeVector(r.vec as ArrayBuffer) }));
    return nearest(vector, rows, 50, SIMILARITY_FLOOR).map((n) => n.item.id);
  }

  /** Stored embeddings of the given items (current embedding model only). */
  private storedVectors(ids: string[]): Map<string, Float32Array> {
    if (ids.length === 0) return new Map();
    return new Map(
      this.sql
        .exec("SELECT item_id, vec FROM embeddings WHERE model = ? AND item_id IN (SELECT value FROM json_each(?))", this.memory.models.embeddingModel, JSON.stringify(ids))
        .toArray()
        .map((r) => [String(r.item_id), decodeVector(r.vec as ArrayBuffer)] as const),
    );
  }

  /**
   * The excerpt a note was extracted from that best supports it: among the chunks
   * of its source episodes, the one closest to the note and the query. Falls back
   * to keyword overlap with the note when embeddings are missing.
   */
  /**
   * The excerpt a note was extracted from. It lives in the conversation's scope, which
   * can differ from the note's (a profile fact said in a project conversation), so only
   * excerpts from scopes this recall may read are considered.
   */
  private bestEvidence(noteId: string, noteVec: Float32Array | null, qvecs: number[][], skip: Set<string>, scopes: string[]): RecallEvidence | null {
    if (scopes.length === 0) return null;
    const rows = this.sql
      .exec(
        `SELECT c.id, c.content, c.episode_id, c.t_event, e.vec FROM links l
         JOIN items c ON c.episode_id = l.dst AND c.kind = 'chunk'
         LEFT JOIN embeddings e ON e.item_id = c.id AND e.model = ?
         WHERE l.src = ? AND l.kind = 'derived_from' AND +c.scope IN (SELECT value FROM json_each(?)) LIMIT 200`,
        this.memory.models.embeddingModel,
        noteId,
        JSON.stringify(scopes),
      )
      .toArray()
      .filter((r) => !skip.has(String(r.id)));
    if (rows.length === 0) return null;
    const note = this.sql.exec("SELECT content FROM items WHERE id = ?", noteId).toArray()[0];
    const noteTerms = keywordTerms(String(note?.content ?? ""));
    let best: (typeof rows)[number] | null = null;
    let bestScore = -Infinity;
    for (const r of rows) {
      const vec = r.vec ? decodeVector(r.vec as ArrayBuffer) : null;
      const score =
        vec && noteVec
          ? cosine(noteVec, vec) + (qvecs.length ? Math.max(...qvecs.map((q) => cosine(q, vec))) : 0)
          : keywordCoverage(noteTerms, String(r.content));
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    if (!best) return null;
    return { id: String(best.id), episodeId: String(best.episode_id), content: String(best.content), tEvent: iso(best.t_event) };
  }

  /** What may be meant too: close by meaning, or with a longer form of the word. Only offered. */
  async similarTo(select: Selection, listed: Set<string>): Promise<{ near: { target: Target; why: Why }[]; byMeaning: boolean }> {
    const words = select.text ?? select.name;
    if (words === undefined) return { near: [], byMeaning: true };
    const out = new Map<string, Why>();
    for (const id of longerWords(this.sql, words)) if (!listed.has(id)) out.set(id, "longer_word");
    let near: string[] | null = null;
    try {
      const [vector] = await this.memory.models.embed([words], "search");
      const scopes = select.scope === undefined ? this.sql.exec("SELECT DISTINCT scope FROM items").toArray().map((r) => String(r.scope)) : [select.scope];
      near = vector ? await this.vectorSearch(this.memory.meta("user_id")!, vector, scopes) : null;
    } catch {
      // Without a model the dry run still stands, and says that this part is missing.
    }
    for (const r of this.sql.exec("SELECT x.value AS id, i.kind, i.episode_id FROM json_each(?) x JOIN items i ON i.id = x.value ORDER BY x.key", JSON.stringify(near ?? [])).toArray()) {
      const id = String(r.kind === "chunk" ? r.episode_id : r.id);
      if (!listed.has(id) && !out.has(id)) out.set(id, "similar");
    }
    const kind = (id: string) => (this.sql.exec("SELECT 1 FROM episodes WHERE id = ?", id).toArray().length ? "conversation" : "note");
    return { near: [...out].slice(0, SIMILAR_SHOWN).map(([id, why]) => ({ target: { kind: kind(id), id }, why })), byMeaning: near !== null };
  }
}
