// SPDX-License-Identifier: MIT
//
// "Delete everything about X" in one person's memory, on Cloudflare or self-hosted (docs/deletion.md).
//
//   RHIZOME_URL=https://memory.example.com ADMIN_TOKEN=... node scripts/forget.mjs --user <id> --name "Doctor Weber"
//
// It shows a dry run first and deletes nothing until you type the confirmation. Then it deletes exactly
// that list and writes a receipt. After a break-off run it again: what is gone is not deleted twice.
// Needs Node and nothing else.
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

const HELP = `Usage: node scripts/forget.mjs --user <id> <filters> [options]

Filters, which all have to match:
  --text <words>           these words, in this order
  --name <name>            the words, and everything the memory links to that name
  --scope <scope>          project:<slug>, profile or agent:<slug>
  --conversation <id>      one conversation, can be repeated
  --agent <name>           what this agent wrote
  --provider <name>        what agents of this provider wrote
  --connection <id>        what this connection wrote
  --from <time>, --to <time>   when it happened, such as 2026-03-01; up to and without --to
  --id <id>                adds one note, claim or conversation, can be repeated

Options:
  --equal keep|delete      whether the same words from another source go too (default: as the instance is set)
  --keep-conversations     delete notes and claims, list the conversations
  --dry-run                show and save the list, then stop
  --limit <n>              at most this many matches a round, 1 to 200 (default: 200)
  --plan <file>            delete the list of an earlier dry run
  --confirm <text>         the confirmation, for a run without a terminal; only with --plan
  --out <folder>           where the plan and the receipt go (default: here)

Environment:
  RHIZOME_URL              address of the instance
  ADMIN_TOKEN              a named admin's token (rza_...) or the instance's ADMIN_TOKEN
  RHIZOME_COOKIE           instead of both --user and ADMIN_TOKEN: the cookie header of your own signed-in
                           explorer session. Then the dry run also shows texts.`;

const WHY = {
  selected: "matches",
  goes_along: "goes along with it",
  same_words: "says the same words",
  same_words_elsewhere: "says the same words, from another source",
  also_from_elsewhere: "also comes from a conversation or note that stays",
  other_words: "was merged with one that goes, in other words",
  conversation_kept: "matches, but conversations are to be kept",
  edit_by_hand: "holds the words among others: edit it in the explorer",
  similar: "close by meaning",
  longer_word: "holds a longer form of the word",
};

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

let args;
try {
  args = parseArgs({
    options: {
      user: { type: "string" }, text: { type: "string" }, name: { type: "string" }, scope: { type: "string" }, conversation: { type: "string", multiple: true },
      agent: { type: "string" }, provider: { type: "string" }, connection: { type: "string" }, from: { type: "string" }, to: { type: "string" }, id: { type: "string", multiple: true },
      equal: { type: "string" }, "keep-conversations": { type: "boolean" }, "dry-run": { type: "boolean" }, limit: { type: "string" }, plan: { type: "string" }, confirm: { type: "string" },
      out: { type: "string", default: "." }, help: { type: "boolean", short: "h" },
    },
  }).values;
} catch (e) {
  fail(`${e.message}\n\n${HELP}`);
}
if (args.help) {
  console.log(HELP);
  process.exit(0);
}

const { RHIZOME_URL, ADMIN_TOKEN, RHIZOME_COOKIE } = process.env;
const saved = args.plan ? JSON.parse(readFileSync(args.plan, "utf8")) : null;
const user = args.user ?? saved?.user;
if (!RHIZOME_URL) fail(`RHIZOME_URL is not set.\n\n${HELP}`);
if (!RHIZOME_COOKIE && (!ADMIN_TOKEN || !user)) fail(`An admin needs ADMIN_TOKEN and --user.\n\n${HELP}`);
if (args.confirm !== undefined && !saved) fail("--confirm goes with --plan: look at the list of a dry run first.");
const site = new URL(RHIZOME_URL);
if (site.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(site.hostname)) fail("RHIZOME_URL must use https, or your token would travel in the clear.");
if (saved && saved.site !== site.origin) fail(`This plan was made for ${saved.site}, not for ${site.origin}.`);
const base = new URL(RHIZOME_COOKIE ? "/ui/api/deletions" : `/v1/admin/users/${encodeURIComponent(user)}/deletions`, site).href;
const headers = { "content-type": "application/json", ...(RHIZOME_COOKIE ? { cookie: RHIZOME_COOKIE, "x-rhizome": "1" } : { authorization: `Bearer ${ADMIN_TOKEN}` }) };

let limit = args.limit === undefined ? 200 : Number(args.limit);
if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail("--limit must be a whole number from 1 to 200.");

/** Calls the API. Every call can be repeated: a list that is gone answers its earlier result. */
async function call(path, body, tries = 4) {
  for (let attempt = 1; ; attempt++) {
    let res;
    let problem;
    try {
      res = await fetch(base + path, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body), redirect: "manual" });
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch { json = null; }
      if (res.ok && json) return json;
      problem = `${res.status} ${json?.error ?? "no JSON answer"}`;
    } catch (e) {
      problem = e.cause?.message ?? e.message;
    }
    if ((res && res.status < 500 && res.status !== 429) || attempt === tries) {
      const e = new Error(problem);
      // No answer, or the server gave up: a smaller round may get through.
      e.brokeOff = !res || (res.status >= 500 && res.status !== 501);
      throw e;
    }
    console.error(`${problem}. Trying again.`);
    await new Promise((r) => setTimeout(r, attempt * 2_000));
  }
}

const sum = (counts) => Object.entries(counts).map(([k, n]) => `${n} ${k === "summary" && n > 1 ? "summaries" : n === 1 ? k.replace(/s$/, "") : k.replace(/s?$/, "s")}`).join(", ") || "nothing";
/** Memory text is foreign text: a control character in it could hide or rewrite lines of the list on the terminal. */
const plain = (text) => text.replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "");
const line = (x) => `  ${x.kind.padEnd(12)} ${plain(x.id.replace("\n", " / "))}  ${x.at?.slice(0, 10) ?? ""}  ${plain(x.scope)}  (${WHY[x.why] ?? x.why})${x.text ? `\n      ${plain(x.text)}` : ""}`;
const show = (title, list) => list.length && console.log(`\n${title}\n${list.map(line).join("\n")}`);
const phrase = (plan) => `delete ${plan.goes}`;
const file = (name) => `${args.out.replace(/\/$/, "")}/${name}`;
/** Files are for the owner alone, and hold no text of the memory. */
const save = (name, data) => {
  writeFileSync(file(name), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  return file(name);
};

/** Halves the round after a break-off, from what it held when that is known. False when it is as small as it gets. */
function smaller(held = limit) {
  if (held === 1) return false;
  limit = Math.floor(held / 2);
  return true;
}

let done = 0;
async function dryRun(select) {
  let d;
  while (!d) {
    try {
      d = await call("/preview", { select, limit, ...(args.equal ? { equal: args.equal } : {}) }, 2);
    } catch (e) {
      if (!e.brokeOff || !smaller()) throw e;
      console.error(`The dry run broke off: ${e.message}. It changes nothing. Trying with at most ${limit} matches.`);
    }
  }
  const all = done + d.targets.length + d.left;
  if (d.targets.length && all > d.targets.length) console.log(`\nMatches ${done + 1} to ${done + d.targets.length} of ${all}${done ? `, ${done} are deleted` : ""}.`);
  show("Would go:", d.goes);
  show("Would stay:", d.stays);
  if (!d.byMeaning) console.log("\nThe search by meaning did not answer, so there may be more in other words.");
  show("Not part of this, but look at them. Add what belongs here with --id:", d.similar);
  const l = d.leftovers;
  if (l.merged + l.current + l.unknown) console.log(`\nFrom deletions of an earlier version, not part of this: ${l.merged + l.current} notes without a conversation, ${l.unknown} of unknown origin (GET /v1/memory/forget/leftovers).`);
  console.log(`\nWould delete: ${sum(d.counts)}.${d.left ? ` ${d.left} more matches follow in another round.` : ""}`);
  if (!d.targets.length) return null;
  const plan = { site: site.origin, ...(RHIZOME_COOKIE ? {} : { user }), hash: d.hash, equal: d.equal, targets: d.targets, goes: d.goes.length };
  console.log(`Saved this list, without texts: ${save(`deletion-${d.hash.slice(0, 12)}.plan.json`, plan)}`);
  return { plan, left: d.left };
}

async function confirmed(plan) {
  if (args.confirm !== undefined) return args.confirm === phrase(plan);
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`\nThis cannot be undone. Type "${phrase(plan)}" to go on: `);
  rl.close();
  return answer.trim() === phrase(plan);
}

async function run(plan) {
  const body = { targets: plan.targets, equal: plan.equal, hash: plan.hash };
  let r = await call("", body);
  console.log(r.repeated ? `This list was deleted at ${r.deletedAt} already: ${sum(r.counts)}.` : `Deleted: ${sum(r.counts)}.`);
  // Raw copies and search vectors go in the background. Asking again changes nothing.
  for (let i = 0; i < 6 && r.pending.raw + r.pending.vectors > 0; i++) {
    console.log(`  in the background: ${r.pending.raw} raw copies and ${r.pending.vectors} search vectors to go`);
    await new Promise((s) => setTimeout(s, 5_000));
    try {
      r = await call("", body);
    } catch (e) {
      // The list is gone; only the background could not be asked.
      console.error(`No answer about the background: ${e.message}.`);
      break;
    }
  }
  if (r.pending.raw + r.pending.vectors) console.log(`Still being deleted in the background: ${r.pending.raw} raw copies, ${r.pending.vectors} search vectors. Run the same plan again to see where it stands.`);
  const name = `deletion-${plan.hash.slice(0, 12)}`;
  console.log(`Result: ${save(`${name}.result.json`, { site: site.origin, ...r })}`);
  if (r.receipt) {
    try {
      console.log(`Receipt, to check on ${site.origin}/check.html: ${save(`${name}.receipt.json`, await call(`/${plan.hash}/receipt`))}`);
    } catch (e) {
      console.error(`The receipt could not be fetched: ${e.message}. Run the same plan again later.`);
    }
  }
  console.log(r.recoveryEnds ? `Recovery copies of the database reach back to before this until ${r.recoveryEnds}.` : "This instance names no recovery copies. If you keep backups of it, they still hold what was deleted.");
  console.log("Not reached: exports, server logs, and what agents or colleagues were given before. See docs/deletion.md.");
}

/** Whether a round went through although its answer was lost: then its receipt is there. */
async function wentThrough(plan) {
  try {
    await call(`/${plan.hash}/receipt`);
    return true;
  } catch {
    return false;
  }
}

const select = Object.fromEntries(
  Object.entries({ text: args.text, name: args.name, scope: args.scope, conversations: args.conversation, agent: args.agent, provider: args.provider, connection: args.connection, from: args.from, to: args.to, ids: args.id, keepConversations: args["keep-conversations"] })
    .filter(([, v]) => v !== undefined),
);

try {
  if (saved) {
    if (args.limit) fail("--limit is for the dry run. A saved plan is deleted as a whole.");
    if (Object.keys(select).length || args.equal) fail("--plan already says what to delete; leave the filters out.");
    if (!(await confirmed(saved))) fail("Not confirmed. Nothing was deleted.");
    await run(saved);
  } else {
    for (let more = true; more; ) {
      const d = await dryRun(select);
      if (!d || args["dry-run"]) break;
      if (!process.stdin.isTTY) {
        console.log(`Nothing was deleted. To delete this list: --plan <file> --confirm "${phrase(d.plan)}"`);
        break;
      }
      if (!(await confirmed(d.plan))) fail("Not confirmed. Nothing was deleted in this round.");
      try {
        await run(d.plan);
      } catch (e) {
        // A round is one transaction: gone as a whole or not at all.
        if (!e.brokeOff) throw e;
        if (await wentThrough(d.plan)) {
          console.error(`The answer was lost: ${e.message}. The round went through.`);
          await run(d.plan);
        } else {
          if (!smaller(d.plan.targets.length)) throw e;
          console.error(`The round broke off: ${e.message}. Looking again, with at most ${limit} matches. If it went through after all, this fetches its result: --plan ${file(`deletion-${d.plan.hash.slice(0, 12)}.plan.json`)}`);
          continue;
        }
      }
      done += d.plan.targets.length;
      if (d.left) console.log(`\n${done} of ${done + d.left} matches are deleted.`);
      more = d.left > 0;
    }
  }
} catch (e) {
  fail(e.message);
}
