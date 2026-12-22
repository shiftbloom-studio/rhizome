// SPDX-License-Identifier: MIT
// The agents this person allowed on the consent page, and the way to disconnect one.
import { useCallback, useEffect, useState } from "react";
import { call } from "./api";

/** As src/oauth.ts lists it. Times are epoch ms. */
interface Connection {
  id: string;
  apps: string[];
  agent: string;
  provider: string;
  grants: { read: string[]; write: string[]; compute?: boolean };
  connectedAt: number;
  lastSeenAt: number;
  otherKeys: number;
}

const day = (ms: number) => new Date(ms).toLocaleDateString();

const PLACES: Record<string, string> = { profile: "your profile", "project:*": "every project", "agent:self": "its own notes", "agent:*": "the notes of every agent" };
const places = (patterns: string[]) => new Intl.ListFormat("en").format(patterns.map((p) => PLACES[p] ?? p)) || "nothing";

function reach({ grants }: Connection): string {
  if (grants.compute) return "Dreams for you: it is sent parts of your memory to work on.";
  const [read, write] = [places(grants.read), places(grants.write)];
  return read === write ? `Reads and writes ${read}.` : `Reads ${read}. Writes ${write}.`;
}

export function Connections({ onNotice }: { onNotice: (msg: string) => void }) {
  const [list, setList] = useState<Connection[] | "failed" | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setList((await call<{ connections: Connection[] }>("GET", "/connections")).connections);
    } catch {
      setList("failed");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const disconnect = async (c: Connection) => {
    setBusy(true);
    try {
      await call("DELETE", `/connections/${encodeURIComponent(c.id)}`);
      onNotice(`${c.apps.join(", ")} is disconnected. The notes it wrote are still here.`);
    } catch (err) {
      onNotice(`Not disconnected: ${(err as Error).message}.`);
    }
    setAsking(null);
    await load();
    setBusy(false);
  };

  if (!list) return null;
  return (
    <section>
      <h2 className="label">connected agents</h2>
      {list === "failed" ? (
        <>
          <p className="muted small">Your connected agents could not be loaded.</p>
          <button type="button" className="link" onClick={() => void load()}>Try again</button>
        </>
      ) : list.length === 0 ? (
        <p className="muted small">None yet. Add <code style={{ overflowWrap: "anywhere" }}>{window.location.origin}/mcp</code> as a connector in Claude, ChatGPT or another app that speaks MCP.</p>
      ) : (
        <ul className="walls">
          {list.map((c) => {
            const name = c.apps.join(", ");
            return (
              <li key={c.id}>
                <div className="order-says">{name}</div>
                <p className="muted small">
                  {reach(c)} Connected {day(c.connectedAt)}, last active {day(c.lastSeenAt)}.
                </p>
                {asking === c.id && (
                  <p className="small" role="status">
                    {name} loses access at once. Its notes stay, and you can connect it again later.
                    {c.otherKeys > 0 && ` It also has ${c.otherKeys === 1 ? "an API key" : `${c.otherKeys} API keys`} issued by an admin, which will keep working.`}
                  </p>
                )}
                <div className="wall-head">
                  {asking !== c.id && <span className="label">{c.agent} · {c.provider}</span>}
                  {asking === c.id ? (
                    <span>
                      <button type="button" className="link" autoFocus disabled={busy} onClick={() => setAsking(null)}>Keep</button>
                      {" · "}
                      <button type="button" className="link" disabled={busy} onClick={() => void disconnect(c)}>Disconnect now</button>
                    </span>
                  ) : (
                    <button type="button" className="link" aria-label={`Disconnect ${name}`} onClick={() => setAsking(c.id)}>Disconnect</button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
