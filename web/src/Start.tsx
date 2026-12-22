// SPDX-License-Identifier: MIT
import { useEffect, useState } from "react";
import { App } from "./App";
import { Deletion } from "./Deletion";
import { HandoverRecordPage } from "./HandoverRecord";
import { isKeeping, KeepPage } from "./Keep";
import { mayLeave } from "./leave";
import { paperIn } from "./paper";
import { ProjectPaper } from "./ProjectPaper";
import { recordIn, sharedIn } from "./sharing";
import { SharedProject } from "./SharedProject";
import { Changes } from "./Changes";
import { changesIn } from "./since";

/** The person's own memory, or what the address names: text they marked elsewhere and may want to keep, a project somebody opened to them, the record of a handover that is over, one of their own as a page to read, or what changed in it since a day. */
export function Start() {
  const [keeping, setKeeping] = useState(isKeeping);
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    let at = window.location.hash;
    const follow = () => {
      if (window.location.hash === at) return;
      if (!mayLeave()) return window.history.pushState(null, "", at || window.location.pathname);
      at = window.location.hash;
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
  const record = recordIn(hash);
  if (record) return <HandoverRecordPage key={record} id={record} />;
  const paper = paperIn(hash);
  if (paper !== null) return <ProjectPaper scope={paper} />;
  const changes = changesIn(hash);
  return changes === null ? <App /> : <Changes {...changes} />;
}
