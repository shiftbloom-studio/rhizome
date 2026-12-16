<!-- SPDX-License-Identifier: MIT -->

# Signing in with stem

People sign in to rhizome with [stem](https://github.com/shiftbloom-studio/stem), the studio's sign-in service. stem handles passkeys and email codes; rhizome only ever sees who someone is and whether they may use rhizome. stem is optional: it is the default sign-in (`AUTH_MODE` unset or `stem`), and a rhizome without a stem signs people in with `AUTH_MODE=password`, `proxy` or `access` instead (see "Signing in" in the README). This page is about the stem mode.

Who may use rhizome is decided in stem. Everyone in an organization whose `app` is rhizome's app id (`STEM_APP`, default `rhizome`) gets a memory. Stem-wide teams don't count. Agents keep working as before: API keys and the admin API don't involve stem. Approving an MCP client or a dreamer over OAuth happens in the browser and needs a stem sign-in like the explorer; the tokens it gets don't involve stem after that.

## 1. Register rhizome in stem

The stem operator registers rhizome as a confidential client. The secret is shown once.

```sh
curl -X POST https://stem.example.com/api/v1/operator/clients \
  -H "authorization: Bearer $OPERATOR_TOKEN" -H "content-type: application/json" \
  -d '{
    "app": "rhizome",
    "name": "rhizome",
    "uri": "https://memory.example.com",
    "redirect_uris": ["https://memory.example.com/auth/callback"],
    "post_logout_redirect_uris": ["https://memory.example.com/"],
    "skip_consent": true
  }'
```

Keep `client_id` and `client_secret` from the answer. stem accepts only `https` return addresses on a real hostname for web clients, so plain `http://localhost` doesn't work, not even for a test at home.

## 2. Create the organization and add people

```sh
curl -X POST https://stem.example.com/api/v1/operator/orgs \
  -H "authorization: Bearer $OPERATOR_TOKEN" -H "content-type: application/json" \
  -d '{ "app": "rhizome", "name": "Example Studio", "slug": "example-studio", "owner_email": "owner@example.com" }'

curl -X PUT https://stem.example.com/api/v1/operator/orgs/$ORG_ID/members \
  -H "authorization: Bearer $OPERATOR_TOKEN" -H "content-type: application/json" \
  -d '{ "email": "someone@example.com", "role": "member" }'
```

An address stem doesn't know yet gets an account that is confirmed at its first sign-in. Every role counts; rhizome doesn't look at roles.

To take someone out, remove them through stem's directory API with rhizome's own credentials (the operator API has no removal):

```sh
TOKEN=$(curl -s -u "$CLIENT_ID:$CLIENT_SECRET" https://stem.example.com/api/auth/oauth2/token \
  -d grant_type=client_credentials -d scope=directory -d resource=https://stem.example.com/api/v1 | jq -r .access_token)
curl -X DELETE https://stem.example.com/api/v1/orgs/$ORG_ID/members/$STEM_USER_ID -H "authorization: Bearer $TOKEN"
```

## 3. Settings

| Variable | Where | Meaning |
| --- | --- | --- |
| `STEM_ISSUER` | variable | stem's origin, e.g. `https://stem.example.com`. Plain http only for a stem on localhost |
| `STEM_CLIENT_ID` | variable | `client_id` from step 1 |
| `STEM_CLIENT_SECRET` | secret | `client_secret` from step 1 |
| `STEM_APP` | variable | The `app` from step 1. Default `rhizome`. Two rhizome instances on one stem need an app id each: every member of an app's organizations gets a memory on every instance with that app id |
| `SESSION_SECRET` | secret | 32+ random characters. Protects the sign-in and encrypts the stem tokens kept for a session. Changing it ends every session at its next check |
| `STEM_SERVICE` | deploy variable | Optional. The name of the stem Worker when both run on one Cloudflare account. `npm run config` then adds the service binding `STEM` to stem's `AppGateway` entrypoint with `props: { "app": STEM_APP }`, and rhizome talks to stem through it instead of over the internet |

On Node, put them in `.env`. On Cloudflare, `STEM_ISSUER`, `STEM_CLIENT_ID`, `STEM_APP` and `STEM_SERVICE` are build variables (or `.env.deploy`) and the two secrets go in with `npx wrangler secret put`.

## 4. Switching an existing rhizome over

People who exist today have an email address and no stem account linked. They keep their memory: at their first sign-in, or in the first reconcile run, rhizome links them to the stem account with the same address, but only when stem says that address is verified. Signing in to stem once with an email code verifies it.

In this order:

1. `npm run migrate` applies `migrations/0005_stem.sql` (new columns `users.stem_sub` and `users.suspended_at`, a `sessions` table), `migrations/0006_stem_missing.sql` (`users.stem_missing_at`) and `migrations/0007_memory_pending.sql` (`users.memory_pending_at`). They only add; the code running now ignores them. On Node there is no separate step: the server applies new migrations itself when it starts, so this happens at step 3.
2. Register rhizome in stem and add everyone who should keep access to rhizome's organization (steps 1 and 2).
3. Set the variables and secrets (step 3) and deploy.
4. Look at the preflight before anyone signs in:

   ```sh
   curl https://memory.example.com/v1/admin/stem/preflight -H "Authorization: Bearer $ADMIN_TOKEN"
   ```

   Every person here gets an outcome: `linked`, `will-link` (a member in stem with the same verified address), `waits-for-verification` (same address, not verified in stem yet) or `not-a-member`. `newInstances` lists the stem members who get a new memory (`will-create`), and those whose address sits on a person linked to another stem account (`address-taken`, with that person's id in `addressOf`; see below). For someone whose address differs between the two, link them by hand:

   ```sh
   curl -X PUT https://memory.example.com/v1/admin/users/$USER_ID/stem \
     -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"sub":"<stem user id>"}'
   ```

   This is your word about whom the memory belongs to: the named stem account gets this person's memory at its next sign-in, with or without `move`. The answer names what it replaced: `previous` is the stem account that was linked before, and the same call with it puts that account back (with `move`, the same call for the person in `movedFrom`, with `"move": true`, puts the account back there). A first link (`previous: null`) has no call that takes it away, because a linked person's address follows the stem account and an unlinked row with that address would be linked to the same account again by the next run. To undo it, give the wrongly linked account a person of its own (`POST /v1/admin/users`, then this call for that person with `"move": true`) and set the first person's address again with `PATCH /v1/admin/users/$USER_ID` and `{"email": "…"}`; reconcile then leaves them alone, without a stem account, until a member of rhizome's organization has that address confirmed, and links them to that member. If the person was linked to another stem account before, that account's way into the memory ends in the same step: its explorer sessions, and every OAuth connection approved on this memory (MCP clients and dreamers, with their tokens). The answer counts them (`sessionsEnded`, `connectionsEnded`); the right person approves their agents again. API keys made with the admin API stay, because they never went through the wrong account; look at `GET /v1/admin/users/$USER_ID/clients` if one may have been handed out to the wrong person.

   **A stem account made again.** When someone's stem account is deleted and they are added again by address, the new account is a stranger to rhizome: an address never hands an existing memory to a new account, because an address can pass to another person. Preflight shows such a member as `address-taken` as long as stem has not confirmed the address for the new account. Signing in with an email code confirms it, so in practice the person's first sign-in already lands in a new, empty memory, and the old memory is suspended two runs later because its account is gone. (Only a sign-in while the address is still unconfirmed is refused, with a page that names both ways out.) Look at the preflight right after you add someone again by address. If the old memory is theirs, move the new account to it:

   ```sh
   curl -X PUT https://memory.example.com/v1/admin/users/$OLD_USER_ID/stem \
     -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"sub":"<new stem user id>","move":true}'
   ```

   In the same step the other person (usually the new, empty memory) loses the stem account and the address, and their explorer sessions and OAuth connections end (`movedFrom` in the answer counts them). Their memory and any admin-made API keys stay; nobody can sign in to it any more, and the person can be linked to an account by hand later. Without `"move": true` the call refuses a stem account that sits on another person.

5. Run reconcile once instead of waiting for the cron:

   ```sh
   curl -X POST https://memory.example.com/v1/admin/stem/sync -H "Authorization: Bearer $ADMIN_TOKEN"
   ```

6. If a Cloudflare Access application was in front of rhizome, delete it (and its Bypass application). rhizome does the sign-in itself now; Access in front would only ask for a second sign-in.

People who are `not-a-member` keep their memory and their agents' keys, but can't sign in until they are added in stem. Reconcile leaves people without a stem account alone; it only suspends people it linked.

## How it runs

- **Sign-in.** `/auth/login` sends the browser to stem (authorization code with PKCE, `state`, `nonce`, scopes `openid profile email offline_access`). `/auth/callback` exchanges the code, checks the ID token and asks stem whether the person is in one of rhizome's organizations. If so, rhizome links or creates them and sets its session cookie, `__Host-rz_session` (`rz_session` on plain http). The cookie holds 32 random bytes; stem's tokens stay in D1, encrypted.
- **Sessions.** 30 days at most. While a session is used, rhizome checks it with stem every 10 minutes: it redeems the refresh token (stem rotates them) and asks for the person. A refused refresh token (the person removed rhizome on their stem account page, deleted the account, or signed out at stem) or a lost membership ends the session. If stem can't be reached, the session keeps working for an hour after its last good check, then the person is asked to sign in again and sees that stem isn't reachable. Only one request per session does the check, so parallel requests never use up each other's refresh token.
- **Reconcile** runs every 10 minutes (Cron Trigger on Cloudflare, a timer on Node) and on `POST /v1/admin/stem/sync`. It reads the members of rhizome's organizations, creates a memory for anyone new, links existing people by verified address, suspends linked people who are in no organization any more and lifts the suspension for those who are back. It suspends nobody when one of its directory calls failed or stem lists no organization for `STEM_APP`, and never more than half of the active people at once when that is more than three; it logs an error instead, because that looks like a stem or configuration fault. Nobody is suspended by a single run: the first run that misses a person only marks them, and a later run suspends them if they are still missing and the mark is at least five minutes old, so two runs seconds apart (a sync right after the scheduled run, or the Node build's run at start-up) count as one look. Removing access takes up to 20 minutes (their open explorer sessions end within 10, when they are checked with stem). When someone has to be out now, run the sync with `{"suspendNow": true}`. A suspended or restored person's memory is paused or resumed at once; if that call fails, the row stays marked and every scheduled run tries again until the memory answered. The sync goes over every person's memory, so it brings everything in line by hand.
- **Suspended** means: no sign-in, API keys and OAuth tokens answer 403 (a dreamer's exchanges as well, with the code `suspended`), OAuth refresh tokens are refused without being used up, and the memory does no background work (no reflection, no dreaming). Nothing is deleted. Adding the person back in stem lifts it at the next run or their next sign-in. To delete a person's memory for good, remove them in stem first, then use `DELETE /v1/admin/users/:id` (README, "Deleting a person's memory"); a person whose memory is being deleted stays suspended, whatever stem says.
- **Sign-out** (`POST /auth/logout`) ends the session in rhizome, then sends the browser to stem's sign-out and back to rhizome's start page.

## What people see

- Opening rhizome while signed out goes straight to stem's sign-in page, and back to where they were afterwards.
- A stem account that isn't in rhizome's organization gets a page saying it has no access to rhizome yet and who can grant it, with a link to sign in with another stem account.
- A person who was removed is sent through stem's sign-in again and then sees that their access was removed in stem and that their memory is kept.
- A dreamer's or MCP client's consent page works the same way: signed out, it goes through stem's sign-in first. A stem account without access sees the page above, and its "Sign in again" returns to the consent page once access is granted.
- The explorer's footer links to the person's stem account page (passkeys, devices, apps with access) and has the sign-out.
