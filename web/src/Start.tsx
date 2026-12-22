// SPDX-License-Identifier: MIT
import { useEffect, useState } from "react";
import { App } from "./App";
import { paperIn } from "./paper";
import { ProjectPaper } from "./ProjectPaper";
import { sharedIn } from "./sharing";
import { SharedProject } from "./SharedProject";

/** The person's own memory, or what the address names: a project somebody opened to them, or one of their own as a page to read. */
export function Start() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const follow = () => setHash(window.location.hash);
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  const share = sharedIn(hash);
  if (share) return <SharedProject key={share} id={share} />;
  const paper = paperIn(hash);
  return paper === null ? <App /> : <ProjectPaper scope={paper} />;
}
