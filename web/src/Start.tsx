// SPDX-License-Identifier: MIT
import { useEffect, useState } from "react";
import { App } from "./App";
import { Deletion } from "./Deletion";
import { isKeeping, KeepPage } from "./Keep";
import { paperIn } from "./paper";
import { ProjectPaper } from "./ProjectPaper";
import { sharedIn } from "./sharing";
import { SharedProject } from "./SharedProject";

/** The person's own memory, or what the address names: text they marked elsewhere and may want to keep, a project somebody opened to them, or one of their own as a page to read. */
export function Start() {
  const [keeping, setKeeping] = useState(isKeeping);
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const follow = () => {
      // Once open, it stays until the person is done with it, wherever the website that opened it sends this tab.
      setKeeping((k) => k || isKeeping());
      setHash(window.location.hash);
    };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  if (keeping) {
    // The memory starts afresh, at the note.
    const close = (note?: string) => {
      window.history.replaceState(null, "", `${window.location.pathname}${note ? `#note=${encodeURIComponent(note)}` : ""}`);
      window.location.reload();
    };
    return <KeepPage onClose={close} />;
  }
  if (hash === "#delete") return <Deletion />;
  const share = sharedIn(hash);
  if (share) return <SharedProject key={share} id={share} />;
  const paper = paperIn(hash);
  return paper === null ? <App /> : <ProjectPaper scope={paper} />;
}
