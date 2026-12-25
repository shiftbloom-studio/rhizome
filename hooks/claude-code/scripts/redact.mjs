// SPDX-License-Identifier: MIT
//
// Masks what looks like a credential before text leaves the machine. Patterns cannot know every
// secret; the README says what gets through.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const MASK = "[redacted]";

// The parts around a name are counted, so that a long run of them cannot keep the search busy.
// Most count inside a longer name too, as in clientSecret or PGPASSWORD. Git's credential.helper
// names a tool, not a secret.
const SECRET_NAME = String.raw`(?:(?:api|access|private|account)[_-]?key|secret|token|passwd|password|passphrase|pwd|credentials?(?!\.helper\b)|(?<=[_-])pass|(?<![A-Za-z0-9])auth)(?:[_.-][A-Za-z0-9]+){0,10}`;

const RULES = [
  // Whole blocks, also when the end is cut off.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, MASK],
  // user:password@ in URLs and connection strings.
  [/\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@:]{0,200}:[^\s/@]{1,500}@/gi, `$1${MASK}@`],
  // Tokens that carry their maker's prefix.
  [
    /\b(?:sk-[\w-]{16,}|[srp]k_(?:live|test)_\w{10,}|whsec_[\w+/=]{16,}|rz[a-z]?_\w{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|xapp-[\w-]{10,}|npm_\w{20,}|pypi-[\w-]{20,}|hf_\w{20,}|ph[xs]_\w{20,}|hvs\.[\w-]{16,}|dop_v1_\w{20,}|SG\.[\w-]{10,}\.[\w-]{10,}|A(?:KIA|SIA)[A-Z0-9]{16}|AIza[\w-]{30,}|ya29\.[\w-]{20,}|AGE-SECRET-KEY-1\w{20,})/g,
    MASK,
  ],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, MASK],
  // Headers.
  [/\b((?:Bearer|Basic|Token)\s+)[\w.~+/=-]{12,}/gi, `$1${MASK}`],
  [/\b((?:Cookie|Set-Cookie|Authorization|X-[\w-]*(?:Key|Token|Secret))["']?\s*:\s*["']?)[^\r\n"']+/gi, `$1${MASK}`],
  // NAME=value, "name": "value", --name value.
  [new RegExp(String.raw`(${SECRET_NAME}["']?\s{0,3}(?:=|:|=>|:=)\s{0,3})(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s"',;)}\]]{6,})`, "gi"), `$1${MASK}`],
  // The end of `git-credential` is no option: what follows it is a command.
  [new RegExp(String.raw`((?<!\bgit)--?[\w.-]{0,40}?${SECRET_NAME}\s+)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"'-][^\s"']{3,})`, "gi"), `$1${MASK}`],
  // curl -u name:password, mysql -ppassword, sshpass -p password, signed URLs.
  [/(\s(?:-u|--user)[\s=]["']?[^\s:"']{1,100}:)[^\s"']{5,}/g, `$1${MASK}`],
  [/(\b(?:mysql|mariadb)\w*\s(?:[^\r\n|;]{0,200}?\s)?-p|\bsshpass\s+-p\s*)[^\s"']{4,}/g, `$1${MASK}`],
  [/([?&](?:X-(?:Amz|Goog)-Signature|signature|sig)=)[^\s&"'<>]+/gi, `$1${MASK}`],
  // "the password is hunter2", "with password hunter2", in English and German.
  [/\b((?:password|passphrase|passwort|kennwort)\s{1,3}(?:(?:is|was|ist|war|lautet)\s{0,3}:?\s{0,3})?["'`]?)(?=\S*[\d!@#$%^&*])[^\s"'`]{4,}/gi, `$1${MASK}`],
  [/\b((?:pin|api key|key|token|secret)\s{1,3}(?:is|was|ist|war|lautet)\s{0,3}:?\s{0,3}["'`]?)(?=\S*[\d!@#$%^&*])[^\s"'`]{4,}/gi, `$1${MASK}`],
];

const COUNT = { upper: /[A-Z]/g, lower: /[a-z]/g, digit: /\d/g };
/** Long and mixed like a generated key. Hashes and ids in lowercase hex, and names in code, are not. */
function looksGenerated(s) {
  const n = (re) => (s.match(re) ?? []).length;
  return n(COUNT.digit) >= 3 && n(COUNT.upper) >= 3 && n(COUNT.lower) >= 3 && !/[a-z]{7}/i.test(s.replace(/([a-z])(?=[A-Z])/g, "$1 "));
}

/** Masks credentials in a text. `known` are exact values to mask wherever they stand. */
export function redact(text, known = []) {
  let out = text;
  for (const value of known) out = out.replaceAll(value, MASK);
  for (const [pattern, by] of RULES) out = out.replace(pattern, by);
  return out.replace(/[A-Za-z0-9_+=-]{24,}/g, (s) => (looksGenerated(s) ? MASK : s));
}

const NAME = new RegExp(`${SECRET_NAME}$`, "i");

/**
 * Values this machine keeps under a secret's name, in the environment and in the working folder's
 * env files. They are only used to mask them, also where nothing about the text gives them away.
 */
export function knownSecrets(cwd, env = process.env) {
  const found = new Set();
  const add = (name, value) => {
    if (value && value.length >= 8 && !/^(true|false|undefined|null)$/i.test(value) && NAME.test(name)) found.add(value);
  };
  for (const [name, value] of Object.entries(env)) add(name, value);
  for (const file of cwd ? [".env", ".env.local", ".env.development", ".env.production", ".dev.vars"] : []) {
    try {
      for (const line of readFileSync(join(cwd, file), "utf8").split(/\r?\n/)) {
        const m = /^(?:export\s+)?([\w.-]+)\s*=(.*)$/.exec(line.trim());
        if (m) add(m[1], m[2].trim().replace(/^(["'])(.*)\1$/, "$2"));
      }
    } catch {}
  }
  // The longest first, so a value inside another one does not leave the rest standing.
  return [...found].sort((a, b) => b.length - a.length);
}
