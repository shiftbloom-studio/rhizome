# rhizome for Claude Code

A Claude Code plugin that starts your sessions with what rhizome knows about the project, and saves them to rhizome when they end. When your rhizome takes [atoms](../../docs/atoms.md) (the default, unless `ATOMS=off`), it also has Claude write down the claims worth keeping: what was decided and why, what you asked for, what failed and what was learned.

Saving never holds Claude Code up. The hook starts a copy of itself in the background and returns; on our machine that took about 40 ms. Network, model and errors stay in the background, and what happened is in `~/.claude/rhizome-hook.log`.

**Atoms cost model calls on your own Claude account**, one for most saves. That only happens while your rhizome takes atoms (`ATOMS=on`, the default). One setting stops it: switch off "Record atoms" under `/plugin`, or set `RHIZOME_ATOMS=off`. Sessions are saved either way.

## What runs when

| Hook | Without atoms | With atoms |
| --- | --- | --- |
| `SessionStart` | loads the context | the same |
| `SessionEnd` | saves the conversation | saves the conversation with its atoms |
| `PreCompact` | nothing | the same, for what is new since the last save |
| `Stop` | nothing, unless "Save after every turn" is on | the same, once 20 tool calls have come together, or after every turn with that option |

Each run takes up where the last one ended, so nothing is sent twice. If rhizome cannot be reached, nothing is marked as saved and the next event of that session tries again. If the model gives no usable answer, the conversation is saved without atoms when the session ends. A session that ends while rhizome is away is saved when you resume it, not before.

`SessionStart` runs for a new session, after `/clear` and after compaction. It calls `get_context` and puts the answer in front of Claude, so the memory is there without Claude having to think of it. The project is the one you set, else the name of the git repository, else the folder's name, written as a slug (`My.App` becomes `my-app`); without notes on that project you get your profile. This is the one hook that Claude Code waits for, four seconds at most. If rhizome does not answer, the session starts without the context and says so. The same goes for a rhizome that does not list `sessions` under `features` in `GET /v1/memory/me`: with [walls](../../README.md) it could not tell what one session read from what another did, and would save sessions in the wrong project. Update it first. Switch it off with "Load context at the start" or `RHIZOME_CONTEXT=off`.

Whether the server takes atoms is asked before any model runs. A server that does not is asked again after an hour.

## How atoms are written

The background copy starts `claude -p` with your own sign-in, without tools, hooks, MCP servers or project settings, in the temp folder. It gets your messages, Claude's replies, and one line per command or edit with "ok" or "failed". It answers in the schema of your instance's own fields. This counts towards your Claude plan or API bill, one call per save; the log names Claude Code's estimate of the cost. A stretch without a tool call and under 600 characters costs no call of its own: it waits and is read together with what follows. When the session ends, what is left is read if you typed something in it, however short, so a decision in one sentence is not lost. A short prompt given to `claude -p`, as scripts do, is saved without that call.

Before anything is sent:

- An atom that holds something like a credential is dropped.
- An atom that claims to be your words must quote them, and the quote has to be in a message you typed; what you pasted, and messages from other agents or channels, do not count. Otherwise it is dropped. This proves that you wrote the quote, not that the claim says the same.
- Such an atom keeps a reason, a rejected alternative or an obstacle only if it stands in that quote. Claude's reasons are left out of it, or come as an atom of their own that counts as reported by the agent.
- If the server finds fault with single atoms, those are left out and the rest is sent.

A model writes these claims, so some will be trivial, half right or soon out of date. They are filed as reported by an agent, never as typed by you.

## What leaves the machine

To rhizome at the start of a session: the project's name and the session id. To rhizome when it saves: the text of your messages and Claude's replies, the atoms, the folder's name, `owner/name` of the git remote (never its URL), the session id and the model's name. Commands and file paths go to the model only, though an atom can mention them. Tool output (also of commands you run with `!`), file contents, thinking and sub-agents are never read into either. What you paste is part of your message.

Credentials are masked first, for rhizome and for the model: known token formats, private keys, logins in URLs and in `curl -u` or `mysql -p`, signatures of signed URLs, authorization headers and cookies, values given to names like `API_KEY`, `clientSecret`, `DB_PASS` or `--token`, "the password is …" when it has a digit or a special character, long random strings, and every value that the environment or the folder's `.env` and `.dev.vars` files keep under such a name.

**It cannot catch** a password made of plain words that stands somewhere without a name ("log in with bluebird"), short codes and PINs, secrets split over several messages, keys without a name in lowercase hex (they look like commit hashes) or broken up by slashes, and anything that is confidential without being a credential: customers, people, prices, plans. If a session must not leave the machine, switch the plugin off for it.

## Set up

Needs Node 20 or newer (26 recommended) and an API key of your Claude Code connector.

As a plugin, for one session: `claude --plugin-dir /path/to/rhizome/hooks/claude-code`. To keep it, add it to a plugin marketplace of your own and set the options under `/plugin`.

By hand, without the plugin: put the URL and key into `~/.claude/rhizome-hook.json` and the hooks into `~/.claude/settings.json`. Set up like this, a `Stop` hook saves after every turn, so leave it out unless you want that.

```json
{ "url": "https://memory.example.com", "key": "rz_…" }
```

```json
{
  "hooks": {
    "SessionStart": [{ "matcher": "startup|clear|compact", "hooks": [{ "type": "command", "command": "node /path/to/rhizome/hooks/claude-code/scripts/rhizome-hook.mjs", "timeout": 10 }] }],
    "PreCompact": [{ "hooks": [{ "type": "command", "command": "node /path/to/rhizome/hooks/claude-code/scripts/rhizome-hook.mjs", "timeout": 10 }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "node /path/to/rhizome/hooks/claude-code/scripts/rhizome-hook.mjs", "timeout": 10 }] }]
  }
}
```

| Plugin option | Environment | Key in the file | Default |
| --- | --- | --- | --- |
| rhizome URL | `RHIZOME_URL` | `url` | |
| API key | `RHIZOME_KEY` | `key` | |
| Project slug | `RHIZOME_PROJECT` | `project` | saves to the agent's own scope, loads the project named like the repository |
| Load context at the start | `RHIZOME_CONTEXT` | `context` | on; off as soon as one of the three says so |
| Save after every turn | `RHIZOME_SAVE_EVERY_TURN` | `saveEveryTurn` | off |
| Record atoms | `RHIZOME_ATOMS` | `atoms` | on; off as soon as one of the three says so |
| Model for atoms | `RHIZOME_ATOMS_MODEL` | `atomsModel` | `sonnet` |
| | `RHIZOME_SCOPE` | `scope` | overrides the project. Atoms need a project or the agent's own scope |
| | `RHIZOME_MACHINE` | `machine` | the name of the API key |
| | `RHIZOME_MIN_MESSAGES` | `minMessages` | 2 |
| | `RHIZOME_CLAUDE` | `claude` | the `claude` that runs the session, else the one in `PATH`; on Windows the program behind a package manager's launcher |

`RHIZOME_HOOK_DEBUG=1` prints what would be sent instead of sending it. It still asks the server and the model.

## From 0.3

Update your rhizome before the plugin; with an older one sessions are saved as before and start without context.

Sessions now start with what rhizome knows about you and the project. That text goes to Claude like anything else in the session and takes up to about 2,500 tokens of it. Switch off "Load context at the start" if you do not want that. Set up by hand, nothing changes until you add the `SessionStart` hook.

## From 0.2

Your key, options and state are used as they are, and a rhizome without atoms gets the same requests as before, with more credentials masked. Three things changed. While your rhizome takes atoms (`ATOMS=on`, the default), most saves cost a model call on your Claude plan or API bill, also for sessions that scripts start with `claude -p`; switch off "Record atoms" if you do not want that. There is no default URL any more, so set it if you relied on that. And a session's end no longer waits for the network, which used to cut some saves short. 0.2 itself keeps working.
