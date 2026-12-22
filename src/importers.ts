// SPDX-License-Identifier: MIT
//
// Turns memory files of other agents into notes:
//   claude-md   CLAUDE.md and similar instruction files (AGENTS.md, GEMINI.md)
//   hermes      Hermes Agent MEMORY.md / USER.md, entries separated by a line with "§"
//   markdown    any other Markdown list or prose
//   chatgpt     what ChatGPT or Gemini remembers about a person, copied out as text (parseMemoryList)
//   gemini      the same shapes
// Each bullet or paragraph becomes one note. A heading is kept as context, so
// "- run npm test" under "## Testing" becomes "Testing: run npm test".

import { trimEndChars } from "./text";
import { visible } from "./visible";

export type ImportFormat = "claude-md" | "hermes" | "markdown" | Assistant;
export const IMPORT_FORMATS: ImportFormat[] = ["claude-md", "hermes", "markdown", "chatgpt", "gemini"];
/** Assistants whose list of saved memories can come in. */
export type Assistant = "chatgpt" | "gemini";
export const isAssistant = (v: unknown): v is Assistant => v === "chatgpt" || v === "gemini";

export const MAX_IMPORT_CHARS = 200_000;
export const MAX_IMPORT_ENTRIES = 500;
/** Memories of an assistant shown and saved at once. */
export const MAX_MEMORIES = 2000;
export const MAX_ENTRY_CHARS = 2000;
const MIN_ENTRY_CHARS = 8;

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;
// The closing "#"s of a heading are stripped in headingText, not here: a regex for them backtracks on long lines.
const HEADING = /^(#{1,6})\s(.*)$/;
const FENCE = /^\s*(```|~~~)/;

/** How far an imported file is believed. What an assistant wrote down about the person is not their word until they confirm it. */
export const importTrust = (format: ImportFormat) => (isAssistant(format) ? "tool" : format === "hermes" ? "agent_inference" : "user_confirmed");

/** Splits a memory file into note texts, in file order, without duplicates. */
export function parseMemoryFile(content: string, format: ImportFormat): string[] {
  if (isAssistant(format)) return parseMemoryList(content.slice(0, MAX_IMPORT_CHARS)).entries.slice(0, MAX_IMPORT_ENTRIES).map((e) => e.text);
  const text = visible(content.slice(0, MAX_IMPORT_CHARS)).replace(/\r\n?/g, "\n");
  const entries = format === "hermes" && text.split("\n").some(isHermesSeparator) ? hermesEntries(text) : markdownEntries(text);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of entries) {
    const entry = clean(raw);
    if (entry.length < MIN_ENTRY_CHARS || seen.has(entry.toLowerCase())) continue;
    seen.add(entry.toLowerCase());
    out.push(entry.length > MAX_ENTRY_CHARS ? `${entry.slice(0, MAX_ENTRY_CHARS - 1)}…` : entry);
    if (out.length >= MAX_IMPORT_ENTRIES) break;
  }
  return out;
}

function hermesEntries(text: string): string[] {
  const entries: string[] = [];
  let current: string[] = [];
  for (const line of text.split("\n")) {
    if (isHermesSeparator(line)) {
      entries.push(current.join("\n").trim());
      current = [];
    } else current.push(line);
  }
  entries.push(current.join("\n").trim());
  return entries;
}

/** A line that holds only "§", with optional whitespace around it. */
function isHermesSeparator(line: string): boolean {
  return line.trim() === "§";
}

function markdownEntries(text: string): string[] {
  const out: string[] = [];
  const headings: string[] = [];
  let current: string[] = [];
  let inFence = false;

  const flush = () => {
    const body = current.join("\n").trim();
    current = [];
    if (!body) return;
    // The top heading is usually the file title ("CLAUDE.md", "Memory"), so it adds nothing.
    const context = headings.slice(1).filter(Boolean).join(" / ");
    out.push(context ? `${context}: ${body}` : body);
  };

  for (const line of text.split("\n")) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (inFence) {
      current.push(line);
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      const level = h[1]!.length;
      headings.length = level;
      headings[level - 1] = headingText(h[2]!);
      for (let i = 0; i < level - 1; i++) headings[i] ??= "";
      continue;
    }
    if (BULLET.test(line) && leadingSpaces(line) < 2) {
      flush();
      current.push(line.replace(BULLET, ""));
      continue;
    }
    if (!line.trim()) {
      // A blank line ends the current entry.
      flush();
      continue;
    }
    current.push(BULLET.test(line) ? `; ${line.replace(BULLET, "").trim()}` : line.trim());
  }
  flush();
  return out;
}

function leadingSpaces(line: string): number {
  return line.length - line.trimStart().length;
}

function clean(s: string): string {
  const lines = s.split("\n");
  const fenced = lines.some((l) => FENCE.test(l));
  // Prose collapses to one line; code blocks keep their line breaks.
  return (fenced ? lines.map((l) => l.trimEnd()).join("\n") : lines.map((l) => l.trim()).join(" ")).replace(/ ; /g, "; ").replace(/([.!?:]); /g, "$1 ").replace(/[ \t]{2,}/g, " ").trim();
}

/** A heading's text without trailing whitespace and closing "#"s, like "Title ##". */
function headingText(raw: string): string {
  return trimEndChars(raw.trimEnd(), "#").trim();
}

// ---------------------------------------------------------------- folders
//
// A folder of Markdown and text files, brought in by a person (explorer). Every entry of a file
// becomes a note that names the file it came from and carries the file's date.

/**
 * File types a folder import takes. Everything else in the folder is left out. PDF, Word and mail
 * files arrive as the text the browser read out of them (web/src/documents.ts), a long document in
 * several parts and a mailbox message by message, all under the path of their file.
 */
export const FOLDER_FILE = /\.(md|markdown|mdx|txt|text|pdf|docx|eml|mbox)$/i;
/** Files that hold mail. */
export const FOREIGN_FILE = /\.(pdf|docx|eml|mbox)$/i;
/** Files per page of a folder import: a larger folder arrives in several pages. */
export const MAX_FOLDER_FILES = 50;
/** Characters per page of a folder import, all files together. */
export const MAX_FOLDER_PAGE_CHARS = 1_000_000;
const MAX_PATH_CHARS = 300;

const FRONT_MATTER = /^---\n([\s\S]*?)\n(?:---|\.\.\.)\n?/;
/** Takes the whole value, quotes and trailing spaces included: a pattern that also cut quotes and spaces off took half a minute for 4,000 spaces. */
const FRONT_DATE = /^(?:date|created|updated):\s*(?=\S)(["']?[^"'\n]+(?:["'][^\S\n]*)?)$/im;
const NAME_DATE = /(?:^|[^0-9])((?:19|20)\d\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?![0-9])/;

/** A file path as the person sees it: forward slashes, no leading "./" or "/", no control characters. */
export function cleanPath(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const path = visible(raw).replace(/\\/g, "/").replace(/[\u0000-\u001f\u007f]/g, "").replace(/^(?:\.\/|\/)+/, "").trim();
  return path.length > MAX_PATH_CHARS ? `…${path.slice(-(MAX_PATH_CHARS - 1))}` : path;
}

/**
 * Splits one file of a folder into note texts and finds its date: a `date:` (or `created:`,
 * `updated:`) in the front matter, else a YYYY-MM-DD in the file name, else `modified` (what the
 * browser says), else null. A date in the future or before 1970 does not count. Each note starts
 * with the file's path in brackets, so it names where it came from.
 */
export function parseFolderFile(path: string, content: string, modified?: number, now = Date.now()): { date: number | null; notes: string[] } {
  let text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let date: number | null = null;
  const front = FRONT_MATTER.exec(text);
  if (front) {
    text = text.slice(front[0].length);
    const d = FRONT_DATE.exec(front[1]!);
    if (d) date = plausible(Date.parse(d[1]!.trim().replace(/^["']|["']$/g, "").trim()), now);
  }
  if (date === null) {
    const n = NAME_DATE.exec(path.split("/").pop() ?? "");
    if (n) date = plausible(Date.UTC(Number(n[1]), Number(n[2]) - 1, Number(n[3])), now);
  }
  if (date === null && modified !== undefined) date = plausible(modified, now);
  const notes = parseMemoryFile(text, "markdown").map((n) => `[${path}] ${n}`);
  return { date, notes };
}

function plausible(ms: number, now: number): number | null {
  return Number.isFinite(ms) && ms > 0 && ms <= now + 86_400_000 ? ms : null;
}

// ---------------------------------------------------------------- memories of an assistant
//
// Neither ChatGPT nor Gemini has an export for what it remembers (checked 2026-12), so people copy it: the
// list of saved memories, one per line; the memory summary, which is prose under headings; or the answer to a question for
// everything saved, usually a code block with "[2025-03-01] - text" lines.

export interface ListedMemory {
  text: string;
  /** The day in front of the entry, in ms UTC, or null. */
  at: number | null;
  /** The entry was longer than a note of an import may be. */
  cut?: true;
}
export interface MemoryList {
  entries: ListedMemory[];
  /** Lines that would not become a note, with the reason. */
  left: { text: string; why: string }[];
}

const BULLET_MARK = /^[-*+•◦▪‣·–—]\s+(?:\[[ xX]\]\s+)?/;
const NUMBER_MARK = /^(\d{1,4})[.)]\s+/;
/** "12. März": the number is the day, not a place in the list. */
const MONTH_NAME = /^(?:jan(?:uary?|uar)?|feb(?:ruary?|ruar)?|mar(?:ch)?|märz|mrz|apr(?:il)?|may|mai|june?|juni|july?|juli|aug(?:ust)?|sept?(?:ember)?|o[ck]t(?:ober)?|nov(?:ember)?|de[cz](?:ember)?)(?![\p{L}\p{N}])/iu;
const NO_DATE = /^[[(](?:unknown|unknown date|date unknown|no date|undated|n\/a|not available|date not available)[\])]\s*(?:[:|–—-]\s+)?/i;
const ISO_DAY = /^([[(]?)(\d{4})-(\d\d)-(\d\d)(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?/;
const DOTTED_DAY = /^([[(]?)(\d{1,2})\.(\d{1,2})\.(\d{4})/;
const MONTH = "(jan|feb|mar|mär|mrz|apr|may|mai|jun|jul|aug|sep|oct|okt|nov|dec|dez)\\p{L}{0,6}\\.?";
const MONTH_FIRST = new RegExp(`^([[(]?)${MONTH} (\\d{1,2}),? (\\d{4})`, "iu");
const DAY_FIRST = new RegExp(`^([[(]?)(\\d{1,2})\\.? ${MONTH},? (\\d{4})`, "iu");
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, mär: 3, mrz: 3, apr: 4, may: 5, mai: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, dez: 12 };

/** Splits a pasted list of memories into one entry per line, and names every line that is left out. */
export function parseMemoryList(content: string): MemoryList {
  const entries: ListedMemory[] = [];
  const left: MemoryList["left"] = [];
  const seen = new Set<string>();
  const lines = visible(content)
    .split(/\r\n?|\n|\u2028|\u2029/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    // Blank lines, rulers and the fences of a code block hold nothing to name.
    .filter((l) => /[\p{L}\p{N}]/u.test(l) && !FENCE.test(l));
  const counted = countedLines(lines);
  for (const [i, line] of lines.entries()) {
    if (isListHeading(line)) {
      left.push({ text: line, why: "a heading" });
      continue;
    }
    const { text, at } = readEntry(line, counted.has(i));
    const key = text.toLowerCase();
    if (!text) left.push({ text: line, why: "only a date" });
    else if (text.length < MIN_ENTRY_CHARS) left.push({ text: line, why: "too short" });
    else if (seen.has(key)) left.push({ text, why: "twice in the list" });
    else {
      seen.add(key);
      entries.push(text.length > MAX_ENTRY_CHARS ? { text: `${text.slice(0, MAX_ENTRY_CHARS - 1).toWellFormed()}…`, at, cut: true } : { text: text.toWellFormed(), at });
    }
  }
  return { entries, left };
}

/** The lines whose number counts the list: it goes on from the numbered line before, or the next one goes on from it. */
function countedLines(lines: string[]): Set<number> {
  const counted = new Set<number>();
  let before: { line: number; n: number } | null = null;
  for (const [i, line] of lines.entries()) {
    const m = NUMBER_MARK.exec(line);
    if (!m) continue;
    const n = Number(m[1]);
    if (n === 1) counted.add(i);
    if (before && n === before.n + 1) counted.add(before.line).add(i);
    before = { line: i, n };
  }
  return counted;
}

/** One line without its bullet, its number in the list and its date. A number that could belong to the sentence stays. */
function readEntry(line: string, counted: boolean): { text: string; at: number | null } {
  const entry = line.replace(BULLET_MARK, "");
  let day = takeDay(entry);
  if (day.rest === entry && counted) {
    const rest = entry.replace(NUMBER_MARK, "");
    day = takeDay(rest);
    if (day.rest === rest && MONTH_NAME.test(rest)) return { text: entry, at: null };
  }
  return { text: (day.rest === entry ? entry : day.rest.replace(BULLET_MARK, "")).trim(), at: day.at };
}

/** "## Work", "**Work**" or "Work:" on a line of its own. */
function isListHeading(line: string): boolean {
  if (HEADING.test(line)) return true;
  if (line.length > 80 || BULLET_MARK.test(line) || NUMBER_MARK.test(line)) return false;
  return line.endsWith(":") || /^\*\*[^*]+\*\*:?$/.test(line);
}

/**
 * Takes a day off the front of an entry. It has to stand in brackets or before a separator: in
 * "2025-03-01 is the wedding day" it belongs to the sentence. "03/04/2025" stays too, since it names two days.
 */
function takeDay(line: string): { rest: string; at: number | null } {
  const none = NO_DATE.exec(line);
  if (none) return { rest: line.slice(none[0].length), at: null };
  let m: RegExpExecArray | null;
  let ymd: [number, number, number];
  if ((m = ISO_DAY.exec(line))) ymd = [Number(m[2]), Number(m[3]), Number(m[4])];
  else if ((m = DOTTED_DAY.exec(line))) ymd = [Number(m[4]), Number(m[3]), Number(m[2])];
  else if ((m = MONTH_FIRST.exec(line))) ymd = [Number(m[4]), MONTHS[m[2]!.toLowerCase()]!, Number(m[3])];
  else if ((m = DAY_FIRST.exec(line))) ymd = [Number(m[4]), MONTHS[m[3]!.toLowerCase()]!, Number(m[2])];
  else return { rest: line, at: null };
  const rest = line.slice(m[0].length);
  const end = m[1] ? /^[\])]\s*(?:[:|–—-]\s+)?/.exec(rest) : /^\s*(?:[:|–—-]\s+|$)/.exec(rest);
  const at = Date.UTC(ymd[0], ymd[1] - 1, ymd[2]);
  const real = new Date(at).toISOString().startsWith(`${String(ymd[0]).padStart(4, "0")}-${String(ymd[1]).padStart(2, "0")}-${String(ymd[2]).padStart(2, "0")}`);
  if (!end || !real) return { rest: line, at: null };
  return { rest: rest.slice(end[0].length), at: plausible(at, Date.now()) };
}
