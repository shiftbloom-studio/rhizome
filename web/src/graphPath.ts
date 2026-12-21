// SPDX-License-Identifier: MIT
/** Notes the explorer asks for: the server's ceiling, so large topics hold enough notes to grow a city. */
export const GRAPH_LIMIT = 2000;

export function graphPath(scopes?: string[], time: Record<string, string> = {}): string {
  const q = new URLSearchParams({ limit: String(GRAPH_LIMIT), ...time });
  if (scopes?.length) q.set("scopes", scopes.join(","));
  return `/graph?${q}`;
}
