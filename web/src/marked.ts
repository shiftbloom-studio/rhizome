// SPDX-License-Identifier: MIT
//
// Text somebody marked on another website, on its way into a note. The bookmark (Keep.tsx) opens the explorer at #keep,
// without the text: an address stays in the browser's history. The page then says it is ready, and the bookmark hands
// the text over with postMessage, addressed to the explorer's origin only.

import { visible } from "../../src/visible";

/** The most characters a note holds (POST /ui/api/notes). */
export const NOTE_CHARS = 8000;
/** What the opened page says to the bookmark. */
export const READY = "rhizome:ready";

export interface Kept {
  text: string;
  /** Where it was marked, as the note's last line. "" when the page has no web address. */
  source: string;
  /** How many characters were marked, when the note cannot hold them all. */
  cutFrom: number | null;
  /** The page did not hand anything over. */
  missed?: boolean;
}

/** The bookmark's address. It reads the marked text, also in a text box, and the page's title and address without what follows "#", and answers the page it opened once. */
export function bookmark(origin: string): string {
  const code = `(()=>{const d=document,a=d.activeElement,l=location,o=${JSON.stringify(origin)};let t=String(getSelection()).trim();if(!t&&a&&a.tagName==="TEXTAREA")t=a.value.slice(a.selectionStart,a.selectionEnd).trim();`
    + `const m={text:t.slice(0,${NOTE_CHARS}),length:t.length,title:d.title.slice(0,200),from:l.origin+l.pathname+l.search},w=open(o+"/#keep");`
    + `if(!w)return alert("The browser blocked the new tab. Allow pop-ups for this page and try again.");`
    + `const f=e=>{if(e.source===w&&e.origin===o&&e.data===${JSON.stringify(READY)}){removeEventListener("message",f);w.postMessage(m,o)}};addEventListener("message",f)})()`;
  return `javascript:void ${encodeURIComponent(code)}`;
}

/** What a page handed over, or null when it is something else. Any website can send it, so the source has to be on the origin the browser names. */
export function keptFrom(data: unknown, origin: string): Kept | null {
  const m = (data ?? {}) as { text?: unknown; length?: unknown; title?: unknown; from?: unknown };
  if (typeof m.text !== "string") return null;
  let from = "";
  if (/^https?:\/\//.test(origin)) {
    const url = typeof m.from === "string" && URL.canParse(m.from) ? new URL(m.from) : null;
    from = url?.origin === origin && url.href.length <= 1000 ? url.href : origin;
  }
  const title = (typeof m.title === "string" ? m.title : "").replace(/[\s\p{C}]+/gu, " ").trim().slice(0, 200).toWellFormed();
  const source = from && `From: ${title ? `${title}, ` : ""}${from}`;
  const room = roomFor(source);
  const text = visible(m.text);
  const marked = Math.max(text.length, Number.isFinite(m.length) ? Number(m.length) : 0);
  return { text: text.slice(0, room).toWellFormed(), source, cutFrom: marked > room ? marked : null };
}

/** Characters left for the text beside its source. */
export const roomFor = (source: string) => NOTE_CHARS - (source ? source.length + 2 : 0);
