// SPDX-License-Identifier: MIT
// Standing orders in the side panel: how many rules are on, what an agent proposed, and the way to the
// panel where the person writes them (Rules.tsx). Hidden while STANDING_ORDERS is off.
import { useEffect, useState } from "react";
import { api } from "./api";
import type { StandingOrder } from "./types";

export function Orders({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const [orders, setOrders] = useState<StandingOrder[] | null>(null);
  // Read again when the panel closes: the rules may have changed in it.
  useEffect(() => {
    if (!open) api.orders().then((r) => setOrders(r.orders), () => setOrders(null));
  }, [open]);

  const on = orders?.filter((o) => o.state === "active").length ?? 0;
  const proposed = orders?.filter((o) => o.state === "proposed").length ?? 0;
  return (
    <section>
      <h2 className="label">your rules for agents</h2>
      <p className="muted small">
        Say what no agent may do. Where an agent's hook asks rhizome, a call that breaks a rule is stopped before it runs.
        {on > 0 && ` ${on} ${on === 1 ? "rule is" : "rules are"} on.`}
      </p>
      {proposed > 0 && <p className="label red">{proposed} proposed by an agent · not on yet</p>}
      <button type="button" className="btn ghost" aria-pressed={open} onClick={onToggle}>{open ? "Close the rules" : orders?.length ? "Open your rules" : "Write a rule"}</button>
    </section>
  );
}
