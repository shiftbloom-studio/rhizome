// SPDX-License-Identifier: MIT
//
// pdf.js, in a chunk of its own that loads with the first PDF (documents.ts). It only reads text here:
// no page is drawn, no font is loaded and no script of a PDF is run.

import { getDocument, PDFWorker } from "pdfjs-dist";
import PdfThread from "pdfjs-dist/build/pdf.worker.min.mjs?worker";

/** Character tables for PDFs in Chinese, Japanese and Korean that do not bring their own. Fetched from this server, one by one, when a PDF names them. */
const TABLES = import.meta.glob<string>("../node_modules/pdfjs-dist/cmaps/*.bcmap", { query: "?url&no-inline", import: "default", eager: true });

class Tables {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const url = kind === "cMapUrl" ? TABLES[`../node_modules/pdfjs-dist/cmaps/${filename}`] : undefined;
    if (!url) throw new Error(`no ${filename}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${filename}: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

/** A reader with a thread of its own. `close` ends the thread, also when it hangs. */
export async function openPdf() {
  const thread = new PdfThread();
  const worker = PDFWorker.create({ port: thread });
  return {
    open: (data: Uint8Array) => getDocument({ data, worker, BinaryDataFactory: Tables, useWorkerFetch: false, useWasm: false, disableFontFace: true, useSystemFonts: true, enableXfa: false, verbosity: 0 }).promise,
    close: () => {
      worker.destroy();
      thread.terminate();
    },
  };
}
