// SPDX-License-Identifier: MIT
//
// Reads PDF, Word and mail files into the Markdown a folder import takes (FolderImport.tsx). All of it
// happens in the browser; only text goes to the server. The parsers load when the first such file comes.
//
// These files come from anywhere, so nothing in them is run or fetched. PDFs are read in a worker of
// their own that is ended after each file or when it hangs. HTML mail goes through DOMParser, whose
// documents run no scripts and load nothing, and only its text is kept. Sizes are checked before
// anything is unpacked.

/** One text to send: a whole document, a part of a long one, or one message of a mailbox. */
export interface Part {
  content: string;
  /** The document's own date, in ms. The server prefers a date in the file name over it. */
  modified?: number;
}

/** Why a file could not be read, worded to follow its name. */
export class Unreadable extends Error {}

const MB = 1024 * 1024;
const MAX_PDF_BYTES = 200 * MB;
const MAX_PDF_PAGES = 3000;
const MAX_WORD_BYTES = 200 * MB;
/** Of the unpacked text parts of a Word file. Pictures are never unpacked. */
const MAX_WORD_XML_BYTES = 80 * MB;
const MAX_MESSAGE_BYTES = 50 * MB;
const MAX_MESSAGES = 20_000;
/** One message, without the header line. */
const MAX_MESSAGE_CHARS = 40_000;
const STEP_TIMEOUT_MS = 60_000;
/** Tables inside tables. */
const MAX_TABLE_DEPTH = 12;
/** Lines of a PDF are joined into a paragraph up to this length: joining takes longer the longer it is. */
const MAX_PARAGRAPH_CHARS = 20_000;

/** A part stays below what the server reads of one file (MAX_IMPORT_CHARS and MAX_IMPORT_ENTRIES in src/importers.ts). */
const PART_CHARS = 150_000;
const PART_BLOCKS = 400;
/** The server cuts a note at 2,000 characters; longer paragraphs are divided before. */
const PIECE_CHARS = 1800;

/** Files that need a parser. Keep in step with FOLDER_FILE in src/importers.ts. */
export const DOCUMENT = /\.(pdf|docx|eml|mbox)$/i;

/** The parts of a PDF, Word or mail file. Returns what was left out on purpose, as sentences. */
export function readDocument(path: string, file: File): AsyncGenerator<Part, string[]> {
  if (/\.pdf$/i.test(path)) return readPdf(file);
  if (/\.docx$/i.test(path)) return readWord(file);
  return /\.eml$/i.test(path) ? readMail(file) : readMailbox(file);
}

// ---------------------------------------------------------------- text

/** A paragraph, list item or heading (level 1 is the title) of a document. */
interface Block {
  text: string;
  level?: number;
  item?: boolean;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Divides a long text at the ends of sentences, else at spaces. */
function pieces(text: string, max = PIECE_CHARS): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const stop = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
    const space = head.lastIndexOf(" ");
    const at = stop > max / 2 ? stop + 1 : space > max / 2 ? space : max;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** Text that must not be read as Markdown: a leading "#" or code fence is the document's own. */
const plain = (s: string) => s.replace(/^(?:`{3,}|~{3,})\s*/, "").replace(/^(?=#{1,6}\s)/, " ");

/** Blocks as Markdown, in parts the server reads whole. Each part starts with the headings it stands under. */
function* toParts(blocks: Iterable<Block>, modified: number | undefined): Generator<Part> {
  const trail: string[] = [];
  let lines: string[] = [];
  let chars = 0;
  let texts = 0;
  // The blank line in front keeps a document that starts with "---" from being taken for front matter.
  const part = (): Part => ({ content: `\n${lines.join("\n\n")}\n`, ...(modified === undefined ? {} : { modified }) });
  for (const b of blocks) {
    const text = oneLine(b.text);
    if (!text) continue;
    if (b.level) {
      trail.length = Math.min(trail.length, b.level - 1);
      trail[b.level - 1] = `${"#".repeat(b.level)} ${text.slice(0, 200)}`;
      lines.push(trail[b.level - 1]!);
      continue;
    }
    for (const p of pieces(text)) {
      if (texts >= PART_BLOCKS || (texts && chars + p.length > PART_CHARS)) {
        yield part();
        lines = trail.filter(Boolean);
        chars = 0;
        texts = 0;
      }
      lines.push(b.item ? `- ${p}` : plain(p));
      chars += p.length;
      texts++;
    }
  }
  if (texts) yield part();
}

/** Gives up on a step that hangs. */
async function within<T>(step: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      step,
      new Promise<never>((_, fail) => {
        timer = setTimeout(() => fail(new Unreadable("took too long to read")), STEP_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- PDF

interface Line {
  text: string;
  y: number;
  size: number;
}

/** Symbol fonts put their bullets into the private use area. */
const LIST_MARK = /^(?:[•◦▪‣●○■·∙\ue000-\uf8ff]|[-–*](?=\s))\s*/;
const NUMBERED = /^\d{1,3}[.)]\s/;

async function* readPdf(file: File): AsyncGenerator<Part, string[]> {
  if (file.size > MAX_PDF_BYTES) throw new Unreadable(`is larger than ${MAX_PDF_BYTES / MB} MB`);
  const { openPdf } = await import("./pdf");
  const pdf = await openPdf();
  try {
    const data = new Uint8Array(await file.arrayBuffer());
    const doc = await within(pdf.open(data)).catch((err: Error) => {
      if (err instanceof Unreadable) throw err;
      throw new Unreadable(err.name === "PasswordException" ? "is protected with a password" : "is damaged or not a PDF");
    });
    const left: string[] = [];
    const count = Math.min(doc.numPages, MAX_PDF_PAGES);
    if (doc.numPages > count) left.push(`Only the first ${count.toLocaleString()} of ${doc.numPages.toLocaleString()} pages were read.`);
    const pages: Line[][] = [];
    let broken = 0;
    for (let n = 1; n <= count; n++) {
      try {
        const page = await within(doc.getPage(n));
        pages.push(pdfLines((await within(page.getTextContent())).items));
        page.cleanup();
      } catch (err) {
        if (err instanceof Unreadable) throw err;
        broken++;
      }
    }
    if (broken) left.push(`${broken.toLocaleString()} ${broken === 1 ? "page is" : "pages are"} damaged and stayed out.`);
    if (!pages.some((p) => p.length)) throw new Unreadable(broken ? "is damaged" : "holds no text, only pictures of pages. Run text recognition (OCR) on it first");
    const info = await within(doc.getMetadata()).then((m) => m.info as { CreationDate?: unknown; ModDate?: unknown }).catch(() => ({}) as { CreationDate?: unknown; ModDate?: unknown });
    yield* toParts(pdfBlocks(pages), pdfDate(info.CreationDate) ?? pdfDate(info.ModDate) ?? file.lastModified);
    return left;
  } finally {
    pdf.close();
  }
}

/** The text runs of a page, put together into lines. */
function pdfLines(items: readonly object[]): Line[] {
  const lines: Line[] = [];
  let cur: Line | null = null;
  for (const item of items as { str?: string; transform?: number[]; height?: number; hasEOL?: boolean }[]) {
    if (item.str === undefined || !item.transform) continue;
    const y = item.transform[5]!;
    const size = item.height || Math.hypot(item.transform[2]!, item.transform[3]!);
    if (item.str) {
      if (cur && item.str.trim() && Math.abs(cur.y - y) > Math.max(cur.size, size) * 0.6) {
        lines.push(cur);
        cur = null;
      }
      if (!cur) cur = { text: "", y, size: 0 };
      cur.text += item.str;
      if (item.str.trim()) cur.size = Math.max(cur.size, size);
    }
    if (item.hasEOL && cur) {
      lines.push(cur);
      cur = null;
    }
  }
  if (cur) lines.push(cur);
  return lines.map((l) => ({ ...l, text: oneLine(l.text) })).filter((l) => l.text);
}

/** Lines into paragraphs, list items and headings, by the gaps between them and the size of their type. */
function pdfBlocks(pages: Line[][]): Block[] {
  // Running headers and footers: the same first or last line, page numbers aside, on most pages.
  const edge = (l: Line) => l.text.replace(/\d+/g, "#");
  const seen = new Map<string, number>();
  for (const p of pages) for (const k of new Set([p[0], p.at(-1)].filter((l) => l !== undefined).map(edge))) seen.set(k, (seen.get(k) ?? 0) + 1);
  const running = (l: Line) => (l.text.length <= 60 && /^\W*#\W*$/.test(edge(l))) || (pages.length > 2 && (seen.get(edge(l)) ?? 0) > pages.length / 2);
  // The size most of the text is set in.
  const sizes = new Map<number, number>();
  for (const p of pages) for (const l of p) sizes.set(Math.round(l.size * 2) / 2, (sizes.get(Math.round(l.size * 2) / 2) ?? 0) + l.text.length);
  const body = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;

  const out: Block[] = [];
  let last: Line | null = null;
  for (const page of pages) {
    const lines = page.filter((l, i) => !((i === 0 || i === page.length - 1) && running(l)));
    for (const [i, l] of lines.entries()) {
      const heading = l.size > body * 1.15 && l.text.length <= 150 && /\p{L}/u.test(l.text);
      const mark = LIST_MARK.exec(l.text);
      const text = mark ? l.text.slice(mark[0].length) : l.text;
      const cur = out.at(-1);
      const sameSize = last !== null && Math.abs(last.size - l.size) <= Math.max(last.size, l.size) * 0.12;
      const jump = last === null || i === 0 || last.y <= l.y;
      // Across a page or column break a sentence goes on when it did not end and the next line starts small.
      const goesOn = jump
        ? !heading && last !== null && /[\p{Ll},-]$/u.test(last.text) && /^\p{Ll}/u.test(text)
        : last !== null && last.y - l.y <= Math.max(last.size, l.size) * 1.7;
      const joins = cur && last && cur.text.length < MAX_PARAGRAPH_CHARS && goesOn && !mark && !NUMBERED.test(text) && sameSize && Boolean(cur.level) === heading;
      if (joins) cur.text = /\p{L}-$/u.test(last!.text) && /^\p{Ll}/u.test(text) ? cur.text.slice(0, -1) + text : `${cur.text} ${text}`;
      // Level 1 would be dropped as the file's title.
      else out.push({ text, ...(heading ? { level: l.size > body * 1.5 ? 2 : 3 } : {}), ...(mark ? { item: true } : {}) });
      last = l;
    }
  }
  return out;
}

/** "D:20250304101500+01'00'" as ms. */
function pdfDate(raw: unknown): number | undefined {
  const m = typeof raw === "string" ? /^(?:D:)?(\d{4})(\d\d)?(\d\d)?(\d\d)?(\d\d)?(\d\d)?(?:([+-])(\d\d)'?(\d\d)?)?/.exec(raw) : null;
  if (!m) return undefined;
  const n = (i: number, or: number) => (m[i] === undefined ? or : Number(m[i]));
  const offset = (n(8, 0) * 60 + n(9, 0)) * 60_000 * (m[7] === "-" ? -1 : 1);
  return sane(Date.UTC(n(1, 0), n(2, 1) - 1, n(3, 1), n(4, 0), n(5, 0), n(6, 0)) - offset);
}

/** A date a file may carry: after 1970 and not in the future. */
function sane(ms: number): number | undefined {
  return ms > 0 && ms <= Date.now() + 86_400_000 ? ms : undefined;
}

// ---------------------------------------------------------------- Word

async function* readWord(file: File): AsyncGenerator<Part, string[]> {
  if (file.size > MAX_WORD_BYTES) throw new Unreadable(`is larger than ${MAX_WORD_BYTES / MB} MB`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Word puts a protected document into the container format of old Office files.
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Unreadable("is protected with a password, or is an old .doc file. Save it as .docx without a password");
  const { unzipSync } = await import("fflate");
  let room = MAX_WORD_XML_BYTES;
  let tooLarge = false;
  let files: Record<string, Uint8Array>;
  try {
    // fflate unpacks no more than the size a file states, and copies one that is stored without compression by its packed size.
    files = unzipSync(bytes, {
      filter: (f) => {
        if (!/^(?:_rels\/\.rels|docProps\/core\.xml|word\/(?:document\d*|styles\d*|footnotes\d*|endnotes\d*)\.xml)$/.test(f.name)) return false;
        room -= Math.max(f.size, f.originalSize);
        if (room < 0) tooLarge = true;
        return !tooLarge;
      },
    });
  } catch {
    throw new Unreadable("is damaged or not a Word document");
  }
  if (tooLarge) throw new Unreadable("holds more text than can be read at once");
  const xml = (name: string): Document | null => (files[name] ? parseXml(files[name]) : null);
  const target = [...(xml("_rels/.rels")?.getElementsByTagName("Relationship") ?? [])].find((r) => /\/officeDocument$/.test(r.getAttribute("Type") ?? ""))?.getAttribute("Target");
  const doc = xml(target?.replace(/^\//, "") ?? "") ?? xml("word/document.xml");
  if (!doc) throw new Unreadable("is damaged or not a Word document");
  const named = (kind: string) => xml(Object.keys(files).find((n) => n.startsWith(`word/${kind}`)) ?? "");
  const styles = wordStyles(named("styles"));
  const blocks: Block[] = [];
  for (const d of [doc, named("footnotes"), named("endnotes")]) if (d) wordBlocks(d.documentElement.children, styles, blocks);
  if (!blocks.some((b) => b.text.trim())) throw new Unreadable("holds no text");
  const core = xml("docProps/core.xml");
  const date = (name: string) => sane(Date.parse(core?.getElementsByTagNameNS("*", name)[0]?.textContent ?? ""));
  yield* toParts(blocks, date("modified") ?? date("created") ?? file.lastModified);
  return [];
}

function parseXml(bytes: Uint8Array): Document {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  const text = new TextDecoder(utf16).decode(bytes);
  // Word writes no DTD. One could only be there to blow up entities.
  if (/<!DOCTYPE/i.test(text)) throw new Unreadable("is damaged or not a Word document");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Unreadable("is damaged");
  return doc;
}

interface WordStyle {
  level?: number;
  item?: boolean;
}

const child = (el: Element | undefined, name: string) => [...(el?.children ?? [])].find((c) => c.localName === name);
const val = (el: Element | undefined) => el?.getAttributeNS(el.namespaceURI, "val") ?? undefined;

/** What each paragraph style is: a heading of a level, or a list. Styles build on others. */
function wordStyles(doc: Document | null): Map<string, WordStyle> {
  const raw = new Map<string, { on?: string; own: WordStyle }>();
  for (const s of doc?.getElementsByTagNameNS("*", "style") ?? []) {
    const id = s.getAttributeNS(s.namespaceURI, "styleId");
    if (!id) continue;
    const name = val(child(s, "name")) ?? "";
    const props = child(s, "pPr");
    const outline = val(child(props, "outlineLvl"));
    const level = /^title$/i.test(name) ? 1 : outline !== undefined && Number(outline) < 9 ? Number(outline) + 2 : Number(/^heading (\d)$/i.exec(name)?.[1] ?? -1) + 1;
    raw.set(id, { on: val(child(s, "basedOn")), own: { ...(level > 0 ? { level: Math.min(level, 6) } : {}), ...(child(props, "numPr") ? { item: true } : {}) } });
  }
  const out = new Map<string, WordStyle>();
  for (const id of raw.keys()) {
    let style: WordStyle = {};
    let at: string | undefined = id;
    for (let i = 0; at && i < 12; i++) {
      const s = raw.get(at);
      style = { ...s?.own, ...style };
      at = s?.on;
    }
    out.set(id, style);
  }
  return out;
}

/** Deleted text, field codes, and the copy of a text box for older versions of Word. */
const WORD_SKIP = new Set(["del", "moveFrom", "instrText", "delText", "Fallback", "pPr", "rPr", "sectPr"]);

/** The cells of a table row. Word wraps some in content controls; the cells of a table inside a cell are not the row's. */
function rowCells(row: Element, out: Element[] = []): Element[] {
  for (const c of row.children) {
    if (c.localName === "tc") out.push(c);
    else if (c.localName !== "tbl" && !WORD_SKIP.has(c.localName)) rowCells(c, out);
  }
  return out;
}

function wordBlocks(els: Iterable<Element>, styles: Map<string, WordStyle>, out: Block[], tables = 0): void {
  if (tables > MAX_TABLE_DEPTH) throw new Unreadable("holds too many tables inside each other");
  for (const c of els) {
    if (WORD_SKIP.has(c.localName)) continue;
    if (c.localName === "p") {
      const boxes: Element[] = [];
      const text = wordText(c, boxes);
      const props = child(c, "pPr");
      const style = styles.get(val(child(props, "pStyle")) ?? "") ?? {};
      const list = child(props, "numPr");
      // numId 0 takes a paragraph out of its style's list.
      const item = list ? val(child(list, "numId")) !== "0" : style.item;
      out.push({ text, ...(style.level ? { level: style.level } : item ? { item: true } : {}) });
      for (const b of boxes) wordBlocks(b.children, styles, out, tables);
    } else if (c.localName === "tr") {
      const cells: string[] = [];
      for (const cell of rowCells(c)) {
        const inner: Block[] = [];
        wordBlocks(cell.children, styles, inner, tables + 1);
        const text = oneLine(inner.map((b) => b.text).join(" "));
        if (text) cells.push(text);
      }
      out.push({ text: cells.join(" | ") });
    } else wordBlocks(c.children, styles, out, tables);
  }
}

/** The text of a paragraph. Text boxes anchored in it are handed back, to follow it. */
function wordText(el: Element, boxes: Element[]): string {
  let s = "";
  for (const c of el.children) {
    if (WORD_SKIP.has(c.localName)) continue;
    if (c.localName === "t") s += c.textContent ?? "";
    else if (c.localName === "tab" || c.localName === "br" || c.localName === "cr") s += " ";
    else if (c.localName === "noBreakHyphen") s += "-";
    else if (c.localName === "txbxContent") boxes.push(c);
    else s += wordText(c, boxes);
  }
  return s;
}

// ---------------------------------------------------------------- mail

type Parser = typeof import("postal-mime").default;
type Address = import("postal-mime").Address;

async function* readMail(file: File): AsyncGenerator<Part, string[]> {
  if (file.size > MAX_MESSAGE_BYTES) throw new Unreadable(`is larger than ${MAX_MESSAGE_BYTES / MB} MB`);
  const { default: PostalMime } = await import("postal-mime");
  const mail = await parseMessage(PostalMime, new Uint8Array(await file.arrayBuffer()), file.lastModified).catch(() => null);
  if (!mail || !mail.part) throw new Unreadable("is damaged or holds no mail");
  yield mail.part;
  return [];
}

async function* readMailbox(file: File): AsyncGenerator<Part, string[]> {
  const { default: PostalMime } = await import("postal-mime");
  let messages = 0;
  let broken = 0;
  let binned = 0;
  let large = 0;
  let more = false;
  for await (const m of mailboxMessages(file)) {
    if (messages >= MAX_MESSAGES) {
      more = true;
      break;
    }
    messages++;
    if (!m.bytes) {
      large++;
      continue;
    }
    // Mailboxes put the day of delivery on the line before each message.
    const mail = await parseMessage(PostalMime, m.bytes, sane(Date.parse(/\S+\s+(.*)$/.exec(m.from.slice(5))?.[1] ?? "")) ?? file.lastModified).catch(() => null);
    if (mail?.binned) binned++;
    else if (mail?.part) yield mail.part;
    else broken++;
  }
  if (!messages) throw new Unreadable("is damaged or not a mailbox in mbox format");
  const count = (n: number) => `${n.toLocaleString()} ${n === 1 ? "message" : "messages"}`;
  return [
    ...(more ? [`Only the first ${count(MAX_MESSAGES)} were read. Split the mailbox to bring in the rest.`] : []),
    ...(binned ? [`${count(binned)} in spam or trash stayed out.`] : []),
    ...(large ? [`${count(large)} over ${MAX_MESSAGE_BYTES / MB} MB stayed out.`] : []),
    ...(broken ? [`${count(broken)} could not be read or had no text.`] : []),
  ];
}

const CHUNK = 4 * MB;
const NEWLINE = 10;
/** "From someone@example.com Tue Mar  4 10:15:00 2025": the time tells it from a sentence that starts with "From". */
const FROM_LINE = /^From .*\d\d:\d\d/;

/** The messages of a mailbox, read in chunks so that one of many gigabytes fits. A message that is too large comes without its bytes. */
async function* mailboxMessages(file: Blob): AsyncGenerator<{ from: string; bytes: Uint8Array | null }> {
  const ascii = new TextDecoder("latin1");
  let buf = new Uint8Array(0);
  let from: string | null = null;
  let start = 0; // where the message begins in buf
  let line = 0; // the first line not looked at yet
  let dropped = false;
  for (let at = 0; ; at += CHUNK) {
    const end = at >= file.size;
    if (!end) {
      const next = new Uint8Array(await file.slice(at, at + CHUNK).arrayBuffer());
      const joined = new Uint8Array(buf.length - start + next.length);
      joined.set(buf.subarray(start));
      joined.set(next, buf.length - start);
      buf = joined;
      line -= start;
      start = 0;
    }
    for (;;) {
      const nl = buf.indexOf(NEWLINE, line);
      if (nl < 0) break;
      if (nl - line > 20 && buf[line] === 70 && buf[line + 4] === 32) {
        const text = ascii.decode(buf.subarray(line, Math.min(nl, line + 400))).trimEnd();
        if (FROM_LINE.test(text)) {
          if (from !== null) yield { from, bytes: dropped ? null : buf.slice(start, line) };
          from = text;
          start = nl + 1;
          dropped = false;
        }
      }
      line = nl + 1;
      // The first line of a mailbox is such a line.
      if (from === null) return;
    }
    if (from !== null && line - start > MAX_MESSAGE_BYTES) dropped = true;
    if (dropped) start = line;
    if (end) break;
    // A line without an end: not mail.
    if (buf.length - line > MAX_MESSAGE_BYTES) return;
  }
  if (from !== null) yield { from, bytes: dropped ? null : buf.slice(start) };
}

const BINNED = /^(?:spam|trash|papierkorb)$/i;

async function parseMessage(PostalMime: Parser, bytes: Uint8Array, arrived: number): Promise<{ part: Part | null; binned?: true }> {
  const mail = await PostalMime.parse(bytes, { maxNestingDepth: 50, maxPartCount: 1000, maxRfc822NestingDepth: 3, maxForwardedAddresses: 200 });
  const labels = mail.headers.find((h) => h.key === "x-gmail-labels")?.value ?? "";
  if (labels.split(",").some((l) => BINNED.test(l.trim()))) return { part: null, binned: true };
  const subject = oneLine(mail.subject ?? "").slice(0, 300);
  if (!mail.from && !subject && !mail.date) return { part: null };
  const html = mail.text?.trim() ? "" : (mail.html ?? "");
  const body = oneLine(ownWords(html ? htmlText(html) : (mail.text ?? ""))).slice(0, MAX_MESSAGE_CHARS);
  if (!body && !subject) return { part: null };
  const to = people([...(mail.to ?? []), ...(mail.cc ?? [])]);
  const head = oneLine(`Mail${mail.from ? ` from ${people([mail.from])}` : ""}${to ? ` to ${to}` : ""}${subject ? `, "${subject}"` : ""}`);
  const texts = body ? pieces(body, PIECE_CHARS - head.length) : [""];
  const sent = sane(Date.parse(mail.date ?? ""));
  // The date of a message is in front matter, because a date in the name of the mailbox would win over `modified`.
  return {
    part: {
      content: `---\ndate: ${new Date(sent ?? arrived).toISOString()}\n---\n\n${texts.map((t, i) => `${head}${i ? ` (${i + 1})` : ""}${t ? `: ${t}` : ""}`).join("\n\n")}\n`,
      modified: sent ?? arrived,
    },
  };
}

/** Names, or addresses where there is no name. The first three; the rest are counted. */
function people(list: Address[]): string {
  const flat = list.flatMap((a) => a.group ?? [a]);
  const names = flat.map((a) => oneLine(a.name || a.address || "").slice(0, 100)).filter(Boolean);
  return names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
}

/** The message without the mail it answers and without the signature. */
function ownWords(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const signature = lines.findIndex((l, i) => i > 0 && l === "-- ");
  const kept = signature > 0 ? lines.slice(0, signature) : lines;
  // Whether the next line with text is a quote, for every line.
  const quoteNext: boolean[] = [];
  for (let i = kept.length - 1, next = false; i >= 0; i--) {
    quoteNext[i] = next;
    if (kept[i]!.trim()) next = kept[i]!.startsWith(">");
  }
  const out: string[] = [];
  for (const [i, l] of kept.entries()) {
    if (/^>+From /.test(l)) out.push(l.slice(1));
    else if (l.startsWith(">")) continue;
    // "On Tuesday Anna wrote:" in front of a quote, in any language.
    else if (quoteNext[i] && l.trimEnd().endsWith(":")) continue;
    else out.push(l);
  }
  return out.join("\n");
}

const HTML_SKIP = "script, style, head, template, noscript, svg, object, iframe, blockquote, .gmail_quote, [hidden]";
const HTML_HIDDEN = /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d]*[1-9])|opacity\s*:\s*0(?![.\d]*[1-9])/i;

/** The text a reader of an HTML mail sees. */
function htmlText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const el of doc.querySelectorAll(HTML_SKIP)) el.remove();
  for (const el of doc.querySelectorAll("[style]")) if (HTML_HIDDEN.test(el.getAttribute("style") ?? "")) el.remove();
  // Words of neighbouring cells and lines must not run together.
  for (const el of doc.querySelectorAll("br, p, div, tr, td, th, li, h1, h2, h3, h4, h5, h6")) {
    el.before(" ");
    el.after(" ");
  }
  return (doc.body?.textContent ?? "").replace(/[\u00ad\u200b-\u200f\u034f\ufeff]/g, "");
}
