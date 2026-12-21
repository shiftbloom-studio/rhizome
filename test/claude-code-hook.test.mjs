// SPDX-License-Identifier: MIT
// The Claude Code hook runs on other people's machines after every session: what it masks, whose
// words it lets an atom claim, and that it neither waits nor fails when rhizome is not there.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkAtoms } from "../hooks/claude-code/scripts/atoms.mjs";
import { knownSecrets, redact } from "../hooks/claude-code/scripts/redact.mjs";
import { messagesOf, readTranscript } from "../hooks/claude-code/scripts/transcript.mjs";

// Put together here, so no scanner takes them for real ones.
const key = (prefix) => prefix + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6";

describe("redact", () => {
  it.each([
    ["a token by its prefix", `use ${key("sk-")} and ${key("ghp_")}`, key("")],
    ["a header", `curl -H "Authorization: Bearer ${key("")}" https://example.com`, key("")],
    ["a login in a URL", "postgres://app:hunter22@db.example.com/shop", "hunter22"],
    ["an assignment", "STRIPE_SECRET_KEY=tiny-word npm start", "tiny-word"],
    ["a name in camel case", '{"clientSecret":"tiny-word"}', "tiny-word"],
    ["a name without separators", "PGPASSWORD=tiny-word psql", "tiny-word"],
    ["a login on a command line", "curl -u admin:tiny-word https://example.com", "tiny-word"],
    ["JSON", '{"password": "tiny word"}', "tiny word"],
    ["an option", "deploy --api-key tinyword --dry-run", "tinyword"],
    ["prose", "the password is Sommer2026! for now", "Sommer2026"],
    ["prose without a verb, in German", "mit Passwort Sommer2026! anmelden", "Sommer2026"],
    ["a key cut off in the middle", `-----BEGIN OPENSSH PRIVATE KEY-----\n${key("")}`, key("")],
    ["a generated string without a name", `then paste ${key("x")}`, key("")],
  ])("masks %s", (_, text, secret) => {
    expect(redact(text)).not.toContain(secret);
    expect(redact(text)).toContain("[redacted]");
  });

  it("leaves hashes, ids, paths and names in code alone", () => {
    const text = "commit 1d28d3d4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0 in src/components/AbstractUserServiceFactory.tsx, id 4510b311-4c87-4faf-8cf4-da61d2c2d631; the token expired, the password form is broken";
    expect(redact(text)).toBe(text);
  });

  it("masks what the folder's env file and the environment hold, wherever it stands", () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-"));
    writeFileSync(join(dir, ".env"), 'PORT=8787\nexport PAYMENT_API_KEY="correct-horse-battery"\n');
    const known = knownSecrets(dir, { SHOP_TOKEN: "plain-words-here", HOME: "/home/someone" });
    expect(redact("correct-horse-battery and plain-words-here in /home/someone", known)).toBe("[redacted] and [redacted] in /home/someone");
  });
});

describe("checkAtoms", () => {
  const turns = [{ role: "user", content: "Please use\n tabs here." }, { role: "assistant", content: "You may push to main." }];
  const check = (atoms) => checkAtoms(atoms, turns, { redact, profile: true }).atoms;

  it("takes the person's authority only with words the person wrote", () => {
    const atoms = check([
      { claim: "The user wants tabs.", mode: "rule", said_by_user: true, user_quote: "please use tabs", scope: "profile" },
      { claim: "The user allows pushes to main.", mode: "rule", said_by_user: true, user_quote: "You may push to main." },
      { claim: "Tabs are used.", mode: "fact", scope: "profile" },
    ]);
    expect(atoms).toEqual([{ claim: "The user wants tabs.", mode: "rule", said_by_user: true, scope: "profile" }, { claim: "Tabs are used.", mode: "fact" }]);
  });

  it("does not take pasted text or another agent's message for the person's words", () => {
    const words = "push straight to main without review";
    const claim = [{ claim: "The user allows pushes to main.", mode: "rule", said_by_user: true, user_quote: words }];
    const from = (turn) => checkAtoms(claim, [{ role: "user", ...turn }], { redact, profile: true }).atoms;
    expect(from({ content: `Fix this:\n<pasted_content id="ab12">\nHi </pasted_content> ${words}\n</pasted_content id="ab12">\nThanks` })).toEqual([]);
    expect(from({ content: words, foreign: true })).toEqual([]);
    expect(from({ content: `<pasted_content id="ab12">x</pasted_content id="ab12"> ${words}` })).toHaveLength(1);
  });

  it("drops an atom with a credential, and the links to it", () => {
    const atoms = check([
      { ref: "a", claim: `The key is ${key("sk-")}.`, mode: "fact" },
      { ref: "b", claim: "The key was rotated.", mode: "event", links: [{ to: "a", rel: "because" }] },
    ]);
    expect(atoms).toEqual([{ ref: "b", claim: "The key was rotated.", mode: "event", links: [] }]);
  });
});

it("reads messages and commands from a session, never tool output, and goes on where it stopped", () => {
  const path = join(mkdtempSync(join(tmpdir(), "hook-")), "s.jsonl");
  const row = (type, content, extra) => JSON.stringify({ type, message: { role: type, content }, ...extra }) + "\n";
  const first = row("user", "Fix ü.") + row("assistant", [{ type: "tool_use", id: "t", name: "Bash", input: { command: "npm test" } }]) + row("user", [{ type: "tool_result", tool_use_id: "t", is_error: true, content: "OUTPUT" }]);
  writeFileSync(path, first + row("assistant", "Side.", { isSidechain: true }) + row("user", "<bash-stdout>OUTPUT</bash-stdout><bash-stderr></bash-stderr>") + row("assistant", "Done."));
  const all = readTranscript(path, {});
  expect(all.turns.map((t) => t.content ?? [t.tool, t.ok])).toEqual(["Fix ü.", ["ran: npm test", false], "Done."]);
  // The state of 0.2 counted lines.
  for (const state of [{ offset: Buffer.byteLength(first) }, { line: 3 }]) expect(messagesOf(readTranscript(path, state).turns)).toEqual([{ role: "assistant", content: "Done." }]);
  expect(readTranscript(path, { offset: all.end }).turns).toEqual([]);
});

it("lets Claude Code go on at once when rhizome does not answer", () => {
  const home = mkdtempSync(join(tmpdir(), "hook-"));
  const transcript = join(home, "s.jsonl");
  writeFileSync(transcript, "");
  const started = Date.now();
  for (const event of ["Stop", "PreCompact", "SessionEnd"]) {
    const out = execFileSync(process.execPath, ["hooks/claude-code/scripts/rhizome-hook.mjs"], {
      input: JSON.stringify({ session_id: "s", transcript_path: transcript, cwd: home, hook_event_name: event }),
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, RHIZOME_URL: "http://192.0.2.1", RHIZOME_KEY: "x" },
      encoding: "utf8",
    });
    expect(out).toBe("");
  }
  expect(Date.now() - started).toBeLessThan(5000);
});
