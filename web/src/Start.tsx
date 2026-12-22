// SPDX-License-Identifier: MIT
import { useEffect, useState } from "react";
import { App } from "./App";
import { sharedIn } from "./sharing";
import { SharedProject } from "./SharedProject";

/** The person's own memory, or, when the address names a share, the project somebody opened to them. */
export function Start() {
  const [share, setShare] = useState(() => sharedIn(window.location.hash));
  useEffect(() => {
    const follow = () => setShare(sharedIn(window.location.hash));
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  return share ? <SharedProject key={share} id={share} /> : <App />;
}
