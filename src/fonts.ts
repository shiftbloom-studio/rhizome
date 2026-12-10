// SPDX-License-Identifier: MIT
//
// Brand fonts (Clash Display, General Sans, JetBrains Mono) are proxied
// through the Worker, so visitors never connect to Fontshare or Google.

import { faviconSvg } from "./bloom";

const FONT_CSS = [
  // Fontshare returns only the first family per request, so one URL per family.
  "https://api.fontshare.com/v2/css?f[]=clash-display@400,500,600&display=swap",
  "https://api.fontshare.com/v2/css?f[]=general-sans@400,500,600&display=swap",
  "https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&display=swap",
];
const FONT_HOSTS: Record<string, string> = { fs: "https://cdn.fontshare.com/", gs: "https://fonts.gstatic.com/" };
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

/** The Node build has no Cache API: there the CSS is kept in the process instead. */
let memo: string | null = null;

export async function fontCss(ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
  const cache = (globalThis as { caches?: { default: Cache } }).caches?.default ?? null;
  const key = new Request("https://rhizome.internal/fonts.css?v=1");
  const hit = cache ? await cache.match(key) : null;
  if (hit) return hit;
  const headers = { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=86400" };
  if (!cache && memo) return new Response(memo, { headers });
  const parts = await Promise.all(FONT_CSS.map((u) => fetch(u, { headers: { "user-agent": UA } }).then((r) => (r.ok ? r.text() : "")).catch(() => "")));
  const css = parts
    .join("\n")
    .replace(
      /url\((['"]?)(?:https?:)?\/\/(cdn\.fontshare\.com|fonts\.gstatic\.com)\/([^'")]+)\1\)/g,
      (_m, _q, host: string, path: string) => `url(/fonts/${host.startsWith("cdn") ? "fs" : "gs"}/${path})`,
    );
  const res = new Response(css, { headers });
  if (css.length > 100) {
    if (cache) ctx.waitUntil(cache.put(key, res.clone()));
    else memo = css;
  }
  return res;
}

export async function fontFile(kind: string, path: string): Promise<Response> {
  const base = FONT_HOSTS[kind];
  if (!base || path.includes("..") || !/^[A-Za-z0-9_\-/.]+$/.test(path)) return new Response("Not found", { status: 404 });
  const r = await fetch(base + path, { headers: { "user-agent": UA }, cf: { cacheEverything: true, cacheTtl: 2_592_000 } });
  if (!r.ok) return new Response("Not found", { status: 404 });
  return new Response(r.body, {
    headers: {
      "content-type": r.headers.get("content-type") || "font/woff2",
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}

/** Favicon: the solid bloom from shiftbloom.studio (brand rule: below 32 px the mark is drawn solid). */
export const FAVICON = faviconSvg();
