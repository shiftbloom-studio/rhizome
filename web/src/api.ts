// SPDX-License-Identifier: MIT
import type { ActivityLog, GivenNote } from "./activityLog";
import { graphPath } from "./graphPath";
import { sameOriginSignIn } from "./redirect";
import { type Asked, timeQuery } from "./moment";
import type { OwnRule, RuleAction, SampleCall } from "./ownRule";
import type { AccessKey, AccessKeys, Block, ChecklistPage, ClaimPage, Detail, FieldCounts, DreamChange, FindingKind, Graph, Me, SearchResult, Held, MapAnswer, MapLines, MovePreview, StandingOrder, Strike, Wall } from "./types";

/** One request to the explorer's API. An error carries the HTTP status. */
export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/ui/api${path}`, {
    method,
    credentials: "same-origin",
    headers: { "x-rhizome": "1", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    // The session ended: the server names its sign-in page (stem), and the person comes back here after.
    const { signIn } = (await res.json().catch(() => ({}))) as { signIn?: string | null };
    const target = sameOriginSignIn(signIn, window.location.origin, window.location.pathname + window.location.search);
    if (target) window.location.assign(target);
    else window.location.reload();
    throw new Error("signed out");
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { status: res.status });
  return data;
}

/** Changes of the dream journal fetched per call. */
export const DREAMS_PAGE = 50;

export type Assistant = "chatgpt" | "gemini";
export interface MemoryPreview {
  entries: { text: string; at: number | null; cut?: true }[];
  /** Lines that would not become a note. */
  left: { text: string; why: string }[];
  /** Entries the scope holds already, by position. */
  known: number[];
  /** Entries beyond what fits at once. */
  over: number;
}

type ExportPage = Record<string, unknown> & { next: string | null };

const EXPORT = ["memory", "conversations", "audit", "links", "dreams", "ledger", "chain", "atoms"];

/** Pages through the sections of the export, all of them unless some are named, and answers them as one document. */
async function exportAll(sections: readonly string[] = EXPORT): Promise<Record<string, unknown>> {
  const out: Record<string, unknown[]> = {};
  for (const section of sections) {
    let after = "";
    for (;;) {
      const { next, ...page } = await call<ExportPage>("GET", `/export?section=${section}&after=${encodeURIComponent(after)}`);
      for (const [key, rows] of Object.entries(page)) if (Array.isArray(rows)) (out[key] ??= []).push(...rows);
      if (!next) break;
      after = next;
    }
  }
  return { format: "rhizome-export", version: 1, exportedAt: new Date().toISOString(), ...out };
}

/** Saves the receipt for a note, or for its deletion: one HTML file that prints and checks itself offline. */
async function saveReceipt(id: string): Promise<void> {
  const res = await fetch(`/ui/api/items/${encodeURIComponent(id)}/receipt.html`, { credentials: "same-origin" });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "rhizome-receipt.html";
  a.click();
  URL.revokeObjectURL(url);
}

export const api = {
  exportAll,
  saveReceipt,
  me: () => call<Me>("GET", "/me"),
  graph: (scopes: string[] | undefined, time: Asked) => call<Graph>("GET", graphPath(scopes, timeQuery(time))),
  map: (scopes: string[] | undefined, time: Asked) => call<MapAnswer>("GET", `/map?${new URLSearchParams({ ...(scopes?.length ? { scopes: scopes.join(",") } : {}), ...timeQuery(time) })}`),
  /** What runs below ground on a large memory's map. */
  lines: (scopes: string[] | undefined, time: Asked) => call<MapLines>("GET", `/map/lines?${new URLSearchParams({ ...(scopes?.length ? { scopes: scopes.join(",") } : {}), ...timeQuery(time) })}`),
  /** Keeps where each scope is drawn, for the next visit. The first place of a scope wins. */
  place: (sites: Record<string, [number, number]>) => call<{ placed: number }>("POST", "/map/sites", { sites }),
  /** The notes, conversations and links to draw for one opened scope of a large memory. */
  district: (scope: string, time: Asked) => call<Graph>("GET", `/map/district?${new URLSearchParams({ scope, ...timeQuery(time) })}`),
  /** Named notes and conversations with their place on the map; on a past day only those that stood on it. */
  nodes: (ids: string[], time: Asked) => call<Graph>("GET", `/map/nodes?${new URLSearchParams({ ids: ids.join(","), ...timeQuery(time) })}`),
  /** How many claims stand where on the map, by one field; without a field, one that is in use. */
  fieldCounts: (scopes: string[] | undefined, field?: string) => call<FieldCounts>("GET", `/map/fields?${new URLSearchParams({ ...(scopes?.length ? { scopes: scopes.join(",") } : {}), ...(field ? { field } : {}) })}`),
  fieldClaims: (scope: string, topic: string, field: string, value: string) => call<ClaimPage>("GET", `/map/claims?${new URLSearchParams({ scope, topic, field, value })}`),
  search: (query: string, scopes?: string[]) => call<SearchResult>("POST", "/search", { query, scopes }),
  detail: (id: string) => call<Detail>("GET", `/items/${encodeURIComponent(id)}`),
  confirm: (id: string) => call<unknown>("POST", `/items/${encodeURIComponent(id)}/confirm`),
  /** New words take the place of a note; answers the new note's id. */
  revise: (id: string, content: string) => call<{ note: string }>("POST", `/items/${encodeURIComponent(id)}/revise`, { content }),
  /** The whole list of notes a decision rests on. */
  setReasons: (id: string, reasons: string[]) => call<{ id: string; reasons: string[] }>("PUT", `/items/${encodeURIComponent(id)}/reasons`, { reasons }),
  removeBackfill: () => call<{ removed: number; kept: number }>("DELETE", "/atoms/backfill"),
  forget: (id: string) => call<{ deleted: number; note?: string; still?: string[]; also?: string[]; receipt?: { recoveryEnds: string | null } | null }>("DELETE", `/items/${encodeURIComponent(id)}`),
  previewMove: (id: string) => call<MovePreview>("GET", `/items/${encodeURIComponent(id)}/move`),
  moveToProfile: (id: string) => call<{ change: number }>("POST", `/items/${encodeURIComponent(id)}/move`),
  remember: (content: string, scope: string, kind: string, reasons?: string[]) => call<{ id: string }>("POST", "/notes", { content, scope, kind, reasons }),
  /** A note with text from another website: it is kept as something read, not as the person's own word. */
  keep: (content: string, scope: string, kind: string) => call<{ id: string }>("POST", "/notes", { content, scope, kind, quoted: true }),
  blocks: () => call<{ blocks: Block[] }>("GET", "/blocks"),
  reflect: () => call<{ scheduled: boolean }>("POST", "/reflect"),
  /** Every question that still waits for an answer, however long ago it was asked. */
  questions: () => call<{ changes: DreamChange[] }>("GET", "/dreams?open=1"),
  dreams: (before?: number) => call<{ changes: DreamChange[] }>("GET", `/dreams?limit=${DREAMS_PAGE}${before === undefined ? "" : `&before=${before}`}`),
  /** One page of a folder import; pass the `change` of the first page that added notes with every later page. */
  importFiles: (body: { scope: string; name: string; files: { path: string; content: string; modified?: number }[]; change?: number }) =>
    call<{ scope: string; change: number | null; added: number; skipped: number; waiting: number; files: { path: string; added: number; skipped: number; unchanged?: true }[] }>("POST", "/imports", body),
  /** Reads a pasted list of memories and stores nothing. */
  previewMemories: (scope: string, text: string) => call<MemoryPreview>("POST", "/memories/preview", { scope, text }),
  saveMemories: (body: { scope: string; from: Assistant; confirmed: boolean; entries: { text: string; at: number | null }[] }) =>
    call<{ change: number | null; added: number; skipped: number; waiting: number }>("POST", "/memories", body),
  undoDream: (seq: number) => call<{ undone: boolean; left?: number }>("POST", `/dreams/${seq}/undo`),
  answerDream: (seq: number, apply: boolean) => call<{ answered: boolean; change?: number }>("POST", `/dreams/${seq}/answer`, { apply }),
  /** A reason of a decision changed: keep the decision, or replace it with new words. */
  answerReason: (seq: number, content?: string) =>
    call<{ answered: boolean; note: string }>("POST", `/dreams/${seq}/answer`, content === undefined ? { answer: "keep" } : { answer: "revise", content }),
  /** What somebody else would find in a project and what they would miss. Without a scope: the project written to last. */
  checklist: (scope: string | null, limit: number) => call<ChecklistPage>("GET", `/checklist?${new URLSearchParams({ limit: String(limit), ...(scope ? { scope } : {}) })}`),
  settleFinding: (scope: string, kind: FindingKind, ref: string, how: "answer" | "hand" | "dismiss" | "reopen", text?: string) =>
    call<{ settled: true; note?: string }>("POST", "/checklist", { scope, kind, ref, do: how, ...(text === undefined ? {} : { text }) }),
  /** The latest rows of the memory's log, with the names of the agents in it. */
  activity: (limit: number) => call<ActivityLog>("GET", `/activity?limit=${limit}`),
  /** The notes behind one start in that log. */
  given: (client: string, at: string) => call<{ notes: GivenNote[] }>("GET", `/activity/given?${new URLSearchParams({ client, at })}`),
  walls: () => call<{ walls: Wall[] }>("GET", "/walls"),
  setWall: (name: string, scopes: string[]) => call<Wall>("PUT", `/walls/${encodeURIComponent(name)}`, { scopes }),
  removeWall: (name: string) => call<Wall>("DELETE", `/walls/${encodeURIComponent(name)}`),
  held: () => call<{ held: Held[] }>("GET", "/held"),
  decideHeld: (id: number, decision: "release" | "dismiss") => call<{ id: number; scope: string }>("POST", `/held/${id}/${decision}`),
  keys: () => call<AccessKeys>("GET", "/keys"),
  approveKey: (k: AccessKey) => call<unknown>("POST", `/keys/${encodeURIComponent(k.client)}/${encodeURIComponent(k.prefix)}/approve`),
  endKey: (k: AccessKey) => call<unknown>("DELETE", `/keys/${encodeURIComponent(k.client)}/${encodeURIComponent(k.prefix)}`),
  stopChange: (id: string) => call<unknown>("POST", `/changes/${encodeURIComponent(id)}/stop`),
  orders: () => call<{ orders: StandingOrder[]; strikes: Strike[] }>("GET", "/orders"),
  /** What a rule would do to these calls, in their order; null: the call goes through. Nothing is stored. */
  tryOrder: (rule: OwnRule, calls: SampleCall[]) => call<{ results: (RuleAction | null)[] }>("POST", "/orders/try", { ...rule, calls }),
  addOrder: (scope: string, rule: OwnRule) => call<StandingOrder>("POST", "/orders", { scope, ...rule }),
  setOrderState: (id: string, state: "active" | "disabled") => call<StandingOrder>("POST", `/orders/${encodeURIComponent(id)}/${state}`),
  deleteOrder: (id: string) => call<{ deleted: number }>("DELETE", `/orders/${encodeURIComponent(id)}`),
};
