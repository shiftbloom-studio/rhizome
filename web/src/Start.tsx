// SPDX-License-Identifier: MIT
import { useEffect, useState } from "react";
import { App } from "./App";
import { dropKept, KeepPage, takeKept } from "./Keep";
import { sharedIn } from "./sharing";
import { SharedProject } from "./SharedProject";

/** The person's own memory, text they marked elsewhere and may want to keep, or, when the address names a share, the project somebody opened to them. */
export function Start() {
  const [kept, setKept] = useState(takeKept);
  const [share, setShare] = useState(() => sharedIn(window.location.hash));
  useEffect(() => {
    const follow = () => {
      setKept(takeKept());
      setShare(sharedIn(window.location.hash));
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
  return share ? <SharedProject key={share} id={share} /> : <App />;
}
