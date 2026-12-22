// SPDX-License-Identifier: MIT
//
// Text somebody marked on another website, on its way into a note. The bookmark (Keep.tsx) opens the explorer with the
// text behind the "#": that part of an address reaches no server and no request log. Nothing is saved by opening it.

/** The most characters a note holds (POST /ui/api/notes). */
export const NOTE_CHARS = 8000;
/** What the bookmark carries at most, so the address stays short enough for every browser. */
const CARRIED = 12_000;

export interface Kept {
  text: string;
  /** Where it was marked, as the note's last line. "" when the page has no web address. */
  source: string;
  /** How many characters were marked, when the note cannot hold them all. */
  cutFrom: number | null;
}

/** The bookmark's address. It reads the marked text, also in a text box, and the page's title and address without what follows "#". */
export function bookmark(origin: string): string {
  const code = `(()=>{const d=document,a=d.activeElement,l=location;let t=String(getSelection()).trim();if(!t&&a&&a.tagName==="TEXTAREA")t=a.value.slice(a.selectionStart,a.selectionEnd).trim();`
    + `const p=new URLSearchParams({keep:t.slice(0,${CARRIED}),length:t.length,title:d.title.slice(0,200),from:l.origin+l.pathname+l.search});`
    + `if(!open(${JSON.stringify(`${origin}/#`)}+p))alert("The browser blocked the new tab. Allow pop-ups for this page and try again.")})()`;
  return `javascript:void ${encodeURIComponent(code)}`;
}

/** What a fragment brings, or null when it brings nothing. Any website can write one, so only a web address is taken as the source. */
export function keptIn(hash: string): Kept | null {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const all = p.get("keep");
  if (all === null) return null;
  let from = "";
  try {
    const url = new URL(p.get("from") ?? "");
    if (/^https?:$/.test(url.protocol)) from = url.href.length <= 1000 ? url.href : url.origin;
  } catch {
    // A local file or a blank page has no address to name.
  }
  const title = (p.get("title") ?? "").replace(/[\s\p{C}]+/gu, " ").trim().slice(0, 200);
  const source = from && `From: ${title ? `${title}, ` : ""}${from}`;
  const room = roomFor(source);
  const text = all.slice(0, room).toWellFormed();
  const marked = Math.max(all.length, Number(p.get("length")) || 0);
  return { text, source, cutFrom: marked > room ? marked : null };
}

/** Characters left for the text beside its source. */
export const roomFor = (source: string) => NOTE_CHARS - (source ? source.length + 2 : 0);
