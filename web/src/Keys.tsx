// SPDX-License-Identifier: MIT
// Who can reach this memory: every key with its name, what it may read and who issued it. With COMPANY set
// on the server, a key an admin issued waits here for the person's yes, and so does a change of their sign-in.
import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import type { AccessKey, AccessKeys } from "./types";

const day = (ms: number) => new Date(ms).toLocaleDateString();

function reach(k: AccessKey): string {
  if (k.grants.compute) return "dreams for you: is sent parts of your memory to work on";
  const list = (patterns: string[]) => (patterns.length ? patterns.join(", ") : "nothing");
  return `reads ${list(k.grants.read)} · writes ${list(k.grants.write)}`;
}

export function Keys({ onNotice }: { onNotice: (msg: string) => void }) {
  const [access, setAccess] = useState<AccessKeys | null>(null);

  const load = useCallback(async () => {
    try {
      setAccess(await api.keys());
    } catch {
      setAccess(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!access || (!access.keys.length && !access.changes.length)) return null;

  const run = async (what: Promise<unknown>, done: string) => {
    try {
      await what;
      onNotice(done);
    } catch (err) {
      onNotice(String((err as Error).message));
    }
    await load();
  };
  const waiting = access.keys.filter((k) => k.waiting);
  const active = access.keys.filter((k) => !k.waiting);
  const row = (k: AccessKey) => (
    <li key={`${k.client}:${k.prefix}`}>
      <div className="order-says">{k.name}{k.label ? ` · ${k.label}` : ""}</div>
      <p className="muted small">
        {reach(k)}. {k.issuedBy ? `Issued by ${k.issuedBy}` : "Issued"} on {day(k.createdAt)}, {k.lastUsedAt ? `last used ${day(k.lastUsedAt)}` : "never used"}
        {k.expiresAt ? `, ends ${day(k.expiresAt)}` : ""}.
      </p>
      <div className="wall-head">
        <span className="label">{k.prefix}…</span>
        <span>
          {k.waiting && (
            <>
              <button type="button" className="link" onClick={() => void run(api.approveKey(k), "Approved. The key works now.")}>Approve</button>
              {" · "}
            </>
          )}
          <button
            type="button"
            className="link"
            onClick={() => {
              if (k.waiting || window.confirm(`End the key of ${k.name}? Whatever uses it loses access at once, and only a new key brings it back.`)) void run(api.endKey(k), k.waiting ? "Refused. The key will never work." : "Key ended.");
            }}
          >
            {k.waiting ? "Refuse" : "End"}
          </button>
        </span>
      </div>
    </li>
  );

  return (
    <section>
      <h2 className="label">keys</h2>
      {access.changes.map((c) => (
        <div className="held" key={c.id}>
          <h3 className="label red">change of your sign-in</h3>
          <p className="small">
            {c.requestedBy} asked on {day(c.requestedAt)} to {c.kind === "email" ? (c.value ? `change your address to ${c.value}` : "remove your address") : c.value ? "link this memory to another stem account" : "link your stem account to another memory"}.
            {" "}Whoever signs in that way then reads this memory. If you did not expect this, stop it.
          </p>
          <button type="button" className="link" onClick={() => void run(api.stopChange(c.id), "Stopped. Your sign-in stays as it is.")}>Stop it</button>
        </div>
      ))}
      {waiting.length > 0 && (
        <>
          <p className="label red">{waiting.length} waiting for you</p>
          <p className="muted small">An admin at {access.company} issued this. It does nothing until you approve it.</p>
          <ul className="walls">{waiting.map(row)}</ul>
        </>
      )}
      {active.length > 0 && (
        <details>
          <summary className="small">{active.length} {active.length === 1 ? "key opens" : "keys open"} this memory</summary>
          <ul className="walls">{active.map(row)}</ul>
          <p className="muted small">Connectors you allowed yourself on the consent page are under "connected agents".</p>
        </details>
      )}
    </section>
  );
}
