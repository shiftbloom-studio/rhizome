// SPDX-License-Identifier: MIT
import { useEffect, useState } from "react";
import { App } from "./App";
import { dropKept, KeepPage, takeKept } from "./Keep";
import { paperIn } from "./paper";
import { ProjectPaper } from "./ProjectPaper";
import { sharedIn } from "./sharing";
import { SharedProject } from "./SharedProject";

/** The person's own memory, or what the address names: text they marked elsewhere and may want to keep, a project somebody opened to them, or one of their own as a page to read. */
export function Start() {
  const [kept, setKept] = useState(takeKept);
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const follow = () => {
      setKept(takeKept());
      setHash(window.location.hash);
    };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  if (kept !== null) {
    const close = (note?: string) => {
      dropKept();
      // The memory starts afresh, at the note.
      if (note) window.location.hash = `note=${encodeURIComponent(note)}`;
      window.location.reload();
    };
    return <KeepPage key={kept} hash={kept} onClose={close} />;
  }
  const share = sharedIn(hash);
  if (share) return <SharedProject key={share} id={share} />;
  const paper = paperIn(hash);
  return paper === null ? <App /> : <ProjectPaper scope={paper} />;
}
