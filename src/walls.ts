// SPDX-License-Identifier: MIT
//
// Walls keep one client's projects apart from another's. A wall is a name and a
// list of project scopes, set by the person in the explorer. Walls are off by
// default: a project outside every wall behaves exactly as without walls.
//
// Rule 1: a walled project is searched only when the call names it. A recall
// that names no project leaves walled projects out and says so.
// Rule 2: a conversation that was given memory from one wall gets nothing from
// another. Conversations are told apart by a handle (minted by get_context or the
// agent's own session id). Without one, the connector counts as inside a wall for
// WINDOW_MS after it was last given memory from it. So does a session that is saved under
// an id of its own, except for what other sessions of the same kind were given (`apart`).
// Rule 3: a fact from a walled conversation stays in its project. Where it wanted
// to go (usually the profile) is kept as a held promotion until the person
// releases or dismisses it in the explorer.

import { newId } from "./ids";
import { isValidSlug } from "./scopes";

/** Wall name -> its project scopes. */
export type Walls = Record<string, string[]>;

export const WALL_LIMIT = 50;
/** Without a handle a connector counts as inside a wall this long after it was last given memory from it. */
export const WINDOW_MS = 30 * 60_000;
/** Reads recorded under a handle are kept this long. */
export const HANDLE_TTL_MS = 30 * 86_400_000;

/** Marks a call that comes from an agent's conversation (MCP), optionally with its handle. */
export interface Tracked {
  conversation?: string;
  /** Also count what the connector was given within WINDOW_MS (for a handle that may not have been used for reads). */
  window?: boolean;
}

/** In front of the handles get_context mints. A handle without it was chosen by the client. */
const MINTED = "rhizome:";
export const mintHandle = (): string => MINTED + newId();
/** Such a handle says nothing about the session a client saves later under an id of its own. */
export const isMinted = (handle: string): boolean => handle.startsWith(MINTED);

/** The same in SQL, for a column that holds a handle. */
export const mintedHandle = (column: string): string => `substr(${column}, 1, ${MINTED.length}) = '${MINTED}'`;
/** For SQL, 1 when a writer has a name of its own and none that rhizome minted, which would tell it apart exactly. */
export const ownName = (...handles: (string | null | undefined)[]): 0 | 1 => {
  const names = handles.filter((h) => h !== undefined && h !== null);
  return names.length > 0 && !names.some(isMinted) ? 1 : 0;
};

/**
 * Two sessions that name themselves in the same way, `claude-code:<id>` for one, but are not the same: what
 * one was given says nothing about the other. Any other pair of handles can belong to one conversation.
 */
export function apart(a: string, b: string): boolean {
  const kind = (h: string) => h.slice(0, h.indexOf(":") + 1);
  return a !== b && kind(a) !== "" && kind(a) === kind(b);
}

/** Wall name -> the scope of that wall this conversation was last given memory from, and when. */
export type Seen = Map<string, { scope: string; at: number }>;
export const LEFT_OUT_NOTICE = "Walled projects were left out. Name the project to search one.";

export function isValidWallName(name: string): boolean {
  return isValidSlug(name);
}

/** Only projects can be walled: the profile and agent scopes are not one client's. */
export function isWallableScope(scope: string): boolean {
  const [kind, slug, ...rest] = scope.split(":");
  return kind === "project" && rest.length === 0 && slug !== undefined && isValidSlug(slug);
}

export function wallOf(scope: string, walls: Walls): string | null {
  for (const [name, scopes] of Object.entries(walls)) if (scopes.includes(scope)) return name;
  return null;
}

/**
 * Which of the requested scopes a call may search. `named` lists the scopes the
 * call named; undefined means every requested scope was named (explicit scope
 * lists over the REST API, the explorer).
 */
export function admitNamed(scopes: string[], named: string[] | undefined, walls: Walls): { scopes: string[]; notices: string[] } {
  if (named === undefined || Object.keys(walls).length === 0) return { scopes, notices: [] };
  const out = scopes.filter((s) => wallOf(s, walls) === null || named.includes(s));
  return { scopes: out, notices: out.length < scopes.length ? [LEFT_OUT_NOTICE] : [] };
}

/**
 * Rule 3: a fact said in a walled conversation stays inside that wall. Returns the
 * scope the fact wanted to go to when it has to be held instead, else null.
 */
export function heldTarget(episodeScope: string, target: string, walls: Walls): string | null {
  const from = wallOf(episodeScope, walls);
  if (from === null || target === episodeScope || wallOf(target, walls) === from) return null;
  return target;
}

/**
 * Rule 2: drops walled scopes of another wall than the one this conversation was
 * already given memory from, and says why.
 */
export function admitConversation(scopes: string[], seen: Seen, walls: Walls): { scopes: string[]; notices: string[] } {
  if (seen.size === 0) return { scopes, notices: [] };
  const out: string[] = [];
  const notices: string[] = [];
  for (const scope of scopes) {
    const wall = wallOf(scope, walls);
    const other = wall === null ? undefined : [...seen.keys()].find((w) => w !== wall);
    if (other === undefined) {
      out.push(scope);
      continue;
    }
    notices.push(`Not searched: ${scope} is behind a wall and this conversation has already been given memory from "${other}". Use a new conversation for it.`);
  }
  return { scopes: out, notices };
}

/** The wall this conversation was given memory from most recently, if any. */
export function latestWall(seen: Seen): { wall: string; scope: string } | null {
  let best: { wall: string; scope: string; at: number } | null = null;
  for (const [wall, r] of seen) if (!best || r.at > best.at) best = { wall, ...r };
  return best ? { wall: best.wall, scope: best.scope } : null;
}
