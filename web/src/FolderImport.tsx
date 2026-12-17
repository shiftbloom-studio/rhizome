// SPDX-License-Identifier: MIT
//
// Bringing a folder in: the person drops a folder on the explorer or picks one, and its Markdown and
// text files arrive as notes that name their file and carry its date. The files go up in pages, so a
// folder of any size fits. The same folder again adds nothing. The import is one entry in the dream
// journal, where "Take back" deletes every note it added.

import { useRef, useState } from "react";
import { api } from "./api";

/** A file of the folder, with its path inside the folder. */
export interface Picked {
  path: string;
  file: File;
}

/** What the server reads; the rest of a folder is left out. Keep in step with FOLDER_FILE in src/importers.ts. */
const READABLE = /\.(md|markdown|mdx|txt|text)$/i;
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

/** The files of a folder picked with the folder picker (webkitRelativePath holds "folder/sub/file.md"). */
export function fromInput(list: FileList): { name: string; files: Picked[] } {
  const all = [...list].map((file) => ({ path: file.webkitRelativePath || file.name, file }));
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
  return { name: "dropped files", files };
}

/** A project scope named after the folder, e.g. "Meeting Notes" -> project:meeting-notes. */
export function scopeFor(name: string): string {
  const slug = name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|-+$/g, "").slice(0, 48);
  return slug ? `project:${slug}` : "profile";
}

interface Props {
  name: string;
  files: Picked[];
  onClose: () => void;
  /** The import finished; `added` notes arrived. */
  onDone: (added: number) => void;
}

export function FolderImport({ name, files: all, onClose, onDone }: Props) {
  const files = readable(all);
  const [scope, setScope] = useState(() => scopeFor(name));
  const [progress, setProgress] = useState<{ done: number; added: number; unchanged: number } | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The journal row of this import, kept across "Try again" so a retry adds to the same entry.
  const change = useRef<number | undefined>(undefined);
  const busy = progress !== null && result === null && error === null;

  const run = async () => {
    setError(null);
    setResult(null);
    let done = 0;
    let added = 0;
    let unchanged = 0;
    setProgress({ done, added, unchanged });
    try {
      for (let i = 0; i < files.length; ) {
        const page: { path: string; content: string; modified: number }[] = [];
        let chars = 0;
        while (i < files.length && page.length < PAGE_FILES) {
          const f = files[i]!;
          const content = (await f.file.text()).slice(0, FILE_CHARS);
          if (page.length && chars + content.length > PAGE_CHARS) break;
          page.push({ path: f.path, content, modified: f.file.lastModified });
          chars += content.length;
          i++;
        }
        const res = await api.importFiles({ scope, name, files: page, ...(change.current === undefined ? {} : { change: change.current }) });
        if (res.change !== null) change.current = res.change;
        done += page.length;
        added += res.added;
        unchanged += res.files.filter((f) => f.unchanged).length;
        setProgress({ done, added, unchanged });
      }
      setResult(
        added
          ? `Brought in ${added.toLocaleString()} ${added === 1 ? "note" : "notes"} from ${files.length.toLocaleString()} ${files.length === 1 ? "file" : "files"}. The dream journal lists the import; "Take back" there deletes it again.`
          : "Nothing new: every file was already here.",
      );
      onDone(added);
    } catch (err) {
      setError(`${(err as Error).message}. ${done ? `${done.toLocaleString()} files arrived before it stopped; bringing the folder in again adds only the rest.` : ""}`);
    }
  };

  return (
    <section className="results folder-import" aria-label="Bring in a folder">
      <header>
        <span className="label">bring in a folder · {name}</span>
        <button className="close" onClick={onClose} aria-label="Close">×</button>
      </header>
      {files.length === 0 ? (
        <p className="muted">This folder holds no Markdown or text files (.md, .markdown, .mdx, .txt). Hidden folders and node_modules are left out.</p>
      ) : (
        <>
          <p className="muted">
            {files.length.toLocaleString()} Markdown and text {files.length === 1 ? "file" : "files"}
            {all.length > files.length ? ` of ${all.length.toLocaleString()}; the rest are other kinds of files and stay out` : ""}. Every paragraph and list item becomes a note that names its file and carries the file's date.
          </p>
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
