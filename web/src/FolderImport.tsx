// SPDX-License-Identifier: MIT
//
// Bringing a folder or single files in: the person drops them on the explorer or picks them, and the
// Markdown, text, PDF, Word and mail files among them arrive as notes that name their file and carry its
// date. PDF, Word and mail are turned into text here, in the browser (documents.ts). The files go up in pages, so a
// folder of any size fits. The same folder again adds nothing. The import is one entry in the dream
// journal, where "Take back" deletes every note it added.

import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { DOCUMENT, readDocument, Unreadable, type Part } from "./documents";

/** A file of the folder, with its path inside the folder. */
export interface Picked {
  path: string;
  file: File;
}

/** What the server reads; the rest of a folder is left out. Keep in step with FOLDER_FILE in src/importers.ts. */
const READABLE = /\.(md|markdown|mdx|txt|text|pdf|docx|eml|mbox)$/i;
/** Folders nobody means to import: tooling, dependencies, version control. */
const SKIPPED_DIR = /(^|\/)(\.[^/]*|node_modules)\//;
/** Same limits as the server's (MAX_FOLDER_FILES, MAX_FOLDER_PAGE_CHARS, MAX_IMPORT_CHARS). */
const PAGE_FILES = 50;
const PAGE_CHARS = 900_000;
const FILE_CHARS = 200_000;

/** Only the files the import reads, without hidden and dependency folders. */
export function readable(files: Picked[]): Picked[] {
  return files.filter((f) => READABLE.test(f.path) && !SKIPPED_DIR.test(f.path));
}

/** What the file picker offers. */
const ACCEPT = ".md,.markdown,.mdx,.txt,.text,.pdf,.docx,.eml,.mbox";

/** Loose files have no folder to name the import: one file does it itself. */
const looseName = (files: Picked[]) => (files.length === 1 ? files[0]!.path : "loose files");

/** The files of a folder picked with the folder picker (webkitRelativePath holds "folder/sub/file.md"), or picked one by one. */
export function fromInput(list: FileList): { name: string; files: Picked[] } {
  const all = [...list].map((file) => ({ path: file.webkitRelativePath || file.name, file }));
  if (!all.some((f) => f.path.includes("/"))) return { name: looseName(all), files: all };
  const name = all[0]?.path.split("/")[0] ?? "folder";
  return { name, files: all.map((f) => ({ ...f, path: f.path.split("/").slice(1).join("/") || f.path })) };
}

/** The files of a folder (or loose files) dropped on the page, walked through every subfolder. */
export async function fromDrop(dt: DataTransfer): Promise<{ name: string; files: Picked[] }> {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry()).filter((e): e is FileSystemEntry => Boolean(e));
  const files: Picked[] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
      files.push({ path: prefix + entry.name, file });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // readEntries answers in batches; an empty batch means the folder is done.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) break;
      for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
    }
  };
  const single = entries.length === 1 && entries[0]!.isDirectory ? entries[0]! : null;
  for (const e of entries) await walk(e, "");
  // One dropped folder: paths start inside it, and it names the import.
  if (single) return { name: single.name, files: files.map((f) => ({ ...f, path: f.path.slice(single.name.length + 1) })) };
  return { name: looseName(files), files };
}

/** A project scope named after the folder, e.g. "Meeting Notes" -> project:meeting-notes. */
export function scopeFor(name: string): string {
  const slug = name.replace(READABLE, "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|-+$/g, "").slice(0, 48);
  return slug ? `project:${slug}` : "profile";
}

async function* readText(file: File): AsyncGenerator<Part, string[]> {
  yield { content: (await file.text()).slice(0, FILE_CHARS), modified: file.lastModified };
  return [];
}

interface Props {
  name: string;
  /** None yet: the panel offers the two pickers. */
  files: Picked[];
  onPick: (picked: { name: string; files: Picked[] }) => void;
  /** To the panel for what an assistant remembers (MemoryPaste.tsx). */
  onPaste: () => void;
  onClose: () => void;
  /** The import finished; `added` notes arrived. */
  onDone: (added: number) => void;
}

export function FolderImport({ name, files: all, onPick, onPaste, onClose, onDone }: Props) {
  const files = readable(all);
  const [scope, setScope] = useState(() => scopeFor(name));
  const [progress, setProgress] = useState<{ done: number; added: number } | null>(null);
  /** Files that could not be read, and what stayed out of the others. */
  const [left, setLeft] = useState<{ path: string; why: string }[]>([]);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The journal row of this import, kept across "Try again" so a retry adds to the same entry.
  const change = useRef<number | undefined>(undefined);
  const foreign = files.some((f) => DOCUMENT.test(f.path));
  const mail = files.some((f) => /\.(eml|mbox)$/i.test(f.path));
  const busy = progress !== null && result === null && error === null;

  const run = async () => {
    setError(null);
    setResult(null);
    let done = 0;
    let added = 0;
    let waiting = 0;
    let unread = 0;
    const out: { path: string; why: string }[] = [];
    let page: { path: string; content: string; modified?: number }[] = [];
    let chars = 0;
    const send = async () => {
      if (!page.length) return;
      const res = await api.importFiles({ scope, name, files: page, ...(change.current === undefined ? {} : { change: change.current }) });
      if (res.change !== null) change.current = res.change;
      added += res.added;
      waiting = res.waiting;
      page = [];
      chars = 0;
      setProgress({ done, added });
    };
    setLeft([]);
    setProgress({ done, added });
    try {
      for (const f of files) {
        const parts = DOCUMENT.test(f.path) ? readDocument(f.path, f.file) : readText(f.file);
        for (;;) {
          let next: IteratorResult<Part, string[]>;
          try {
            next = await parts.next();
          } catch (err) {
            // One bad file does not stop the others.
            if (!(err instanceof Unreadable)) console.error(err);
            out.push({ path: f.path, why: err instanceof Unreadable ? err.message : "could not be read" });
            unread++;
            setLeft([...out]);
            break;
          }
          if (next.done) {
            for (const why of next.value) out.push({ path: `${f.path}:`, why });
            if (next.value.length) setLeft([...out]);
            break;
          }
          if (page.length >= PAGE_FILES || (page.length && chars + next.value.content.length > PAGE_CHARS)) await send();
          page.push({ path: f.path, ...next.value });
          chars += next.value.content.length;
        }
        done++;
        setProgress({ done, added });
      }
      await send();
      const read = files.length - unread;
      setResult(
        added
          ? `Brought in ${added.toLocaleString()} ${added === 1 ? "note" : "notes"} from ${read.toLocaleString()} ${read === 1 ? "file" : "files"}. The dream journal lists the import, and "Take back" there deletes it again.${
              waiting ? ` Search finds ${added === 1 ? "it" : "them"} by words now. ${waiting.toLocaleString()} ${waiting === 1 ? "text still has" : "texts still have"} to be prepared for search by meaning, which goes on in the background.` : ""
            }`
          : read
            ? "Nothing new. Everything that could be read was already here."
            : "Nothing came in.",
      );
      onDone(added);
    } catch (err) {
      setError(`${(err as Error).message}. ${added ? `${added.toLocaleString()} notes arrived before it stopped. Trying again adds only the rest.` : ""}`);
      if (added) onDone(added);
    }
  };

  return (
    <section className="results folder-import" aria-label="Bring in files">
      <header>
        <span className="label">bring in{name ? ` · ${name}` : " files"}</span>
        <button className="close" onClick={onClose} aria-label="Close">×</button>
      </header>
      {all.length === 0 ? (
        <Pickers onPick={onPick} onPaste={onPaste} />
      ) : files.length === 0 ? (
        <p className="muted">Nothing here can be brought in. rhizome reads Markdown, text, PDF, Word (.docx) and mail files (.eml, .mbox). Hidden folders and node_modules are left out.</p>
      ) : (
        <>
          <p className="muted">
            {files.length.toLocaleString()} {files.length === 1 ? "file" : "files"}
            {all.length > files.length ? ` of ${all.length.toLocaleString()} (the rest are of other kinds and stay out)` : ""}. Every paragraph and list item becomes a note that names its file and carries the file's date.
          </p>
          {foreign && <p className="muted">Text from PDF, Word and mail files is marked as foreign. Agents find it when they search, but it does not go into your profile or the project summaries. A note you confirm does. PDF and Word files you wrote yourself are treated the same way.</p>}
          {mail && <p className="muted">Every mail becomes a note with its sender, subject and date. Attachments, signatures and quoted replies stay out.</p>}
          <label className="field">
            <span className="label">into</span>
            <input value={scope} onChange={(e) => setScope(e.target.value.trim())} disabled={busy || result !== null} aria-label="Scope to bring the notes into" />
          </label>
          {progress && !result && !error && (
            <p className="muted" role="status">
              {progress.done.toLocaleString()} of {files.length.toLocaleString()} files read, {progress.added.toLocaleString()} notes so far.
            </p>
          )}
          {result && <p role="status">{result}</p>}
          {left.length > 0 && (
            <ul className="left-out" aria-label="What stayed out">
              {left.map((l, i) => (
                <li key={i}>
                  <b>{l.path}</b> {l.why}
                </li>
              ))}
            </ul>
          )}
          {error && <p className="held-back" role="alert">{error}</p>}
          <p className="foot-line answer">
            {result === null ? (
              <button className="btn" onClick={() => void run()} disabled={busy || !scope}>{busy ? "Bringing in" : error ? "Try again" : "Bring in"}</button>
            ) : (
              <button className="btn ghost" onClick={onClose}>Close</button>
            )}
          </p>
        </>
      )}
    </section>
  );
}

/** Browsers pick either a folder or files, never both, so there are two buttons. */
function Pickers({ onPick, onPaste }: Pick<Props, "onPick" | "onPaste">) {
  const folder = useRef<HTMLInputElement>(null);
  const single = useRef<HTMLInputElement>(null);
  // React does not know the folder picker's attribute; set it on the element.
  useEffect(() => folder.current?.setAttribute("webkitdirectory", ""), []);
  const picked = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) onPick(fromInput(e.target.files));
    e.target.value = "";
  };
  return (
    <>
      <p className="muted">rhizome reads Markdown, text, PDF, Word (.docx) and mail (.eml, .mbox). You can also drop a folder or files anywhere on the page.</p>
      <p className="foot-line answer">
        <button className="btn" onClick={() => folder.current?.click()}>Pick a folder</button>
        <button className="btn ghost" onClick={() => single.current?.click()}>Pick files</button>
      </p>
      <p className="muted">If ChatGPT or Gemini already knows things about you, copy its list and see what would be kept.</p>
      <p className="foot-line answer"><button className="btn ghost" onClick={onPaste}>Paste from ChatGPT or Gemini</button></p>
      <input ref={folder} type="file" multiple hidden onChange={picked} />
      <input ref={single} type="file" multiple hidden accept={ACCEPT} onChange={picked} />
    </>
  );
}
