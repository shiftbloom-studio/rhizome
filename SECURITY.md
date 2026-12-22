# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Write to **safety@shiftbloom.studio**, or use GitHub's private vulnerability reporting: **Security → Report a vulnerability** on this repository. We answer within a few days and credit reporters who want to be credited.

## How rhizome is protected

rhizome stores what AI agents learn about a person, so it treats every memory as private data.

* **API keys per agent.** Every agent client has its own key. Keys are random 32-character secrets, stored only as SHA-256 hashes in D1 and shown once at creation. A key can be revoked on its own.
* **People can disconnect their own agents.** Disconnecting in the explorer revokes the access and refresh tokens of that agent at once. A key issued by hand for the same agent keeps working until it is revoked.
* **Scopes are enforced on the server.** A client can only read and write the scopes its grants allow. Another agent's private `agent:<id>` scope is never returned, not by recall, not by export.
* **One Durable Object per person.** Memory of different people never shares a database. The Durable Object refuses calls for a client of another user.
* **Vectorize namespaces.** Every vector query is pinned to the person's namespace and filtered by the allowed scopes.
* **Admin API is off by default.** `/v1/admin/*` only exists when the `ADMIN_TOKEN` secret is set, and the token is compared in constant time.
* **People see their keys.** The explorer lists every key that opens a person's memory, and a key issued by an admin is noted in the person's own audit trail. With `COMPANY` set, such a key does nothing until the person approves it, and changing someone's address or stem account takes two named admins and can be stopped by the person ([README](README.md#admins-and-people)). Whoever runs the deployment, its database or the identity provider can still reach the stored data.
* **No second hostname.** `workers_dev` and preview URLs are disabled.
* **Sign-in is one mode at a time.** `AUTH_MODE` picks stem (the default), the built-in password sign-in, a sign-in proxy or Cloudflare Access. Without stem, the mode proves an email address and the person is the user with that address: the password is compared in constant time and its cookie is signed (HMAC-SHA-256, `__Host-`, HttpOnly, SameSite=Lax, 7 days) with a key that changes with the password; a proxy's email header counts only with `PROXY_AUTH_SECRET` or, on Node, from a TCP peer in `PROXY_TRUSTED_IPS`; an Access token's signature, audience, issuer and expiry are checked in the app. The points below are about stem.
* **With stem, people sign in with stem only.** OpenID Connect with PKCE, `state` and `nonce`, as a confidential client. Tokens are taken only from stem's token endpoint over TLS or a service binding, and the ID token's issuer, audience, expiry and nonce are checked. The browser gets a `__Host-` session cookie (HttpOnly, Secure, SameSite=Lax) holding 32 random bytes; D1 keeps only their SHA-256, and stem's refresh token is stored encrypted with AES-GCM under a key derived from `SESSION_SECRET`. No token goes into a cookie.
* **Sessions follow stem.** Every 10 minutes of use, one request per session redeems the rotating refresh token and asks stem whether the person still has access. A refused token or a lost membership ends the session. An unreachable stem doesn't, for up to an hour.
* **Removing someone in stem locks them out.** Reconcile suspends people who are in none of rhizome's organizations any more: sign-in, API keys and OAuth tokens are refused with 403, and nothing is deleted. It suspends nobody when a directory call failed or stem lists no organization for the app, nobody who was missing in only one run or in runs less than five minutes apart (unless the operator's sync asks for it), and never more than half of the active people at once when that is more than three.
* **Existing memories are linked only on a verified address.** A person from before stem is linked to a stem account only when stem says that account's address is verified.
* **Same-site only.** Sign-in returns only to paths on this site. The consent form carries a CSRF token keyed with the session's secret value, and cross-site form posts and sign-outs are refused.
* **Memories are data, not instructions.** Recall results carry their scope, source agent and trust level. Clients should present them to their model as quoted data.
* **Forget means delete.** `DELETE /v1/memory/items/:id` removes the item from SQLite, the full-text index, Vectorize and, for episodes, the raw copy in R2.

## Running it yourself on Node

* rhizome listens on `127.0.0.1` by default. Expose it through a reverse proxy with TLS, not directly.
* Only set `TRUST_PROXY=true` when a proxy is the only way in. rhizome then takes the client address from the last `X-Forwarded-For` entry, which is the one the proxy added.
* Changing `SESSION_SECRET` ends every session at its next check with stem, because the stored refresh tokens can't be opened any more. Sign-out ends the session here and at stem.
* `DATA_DIR` holds every memory in plain SQLite files and JSON. Protect it like a password store and encrypt its backups.

## Installation-specific values

`wrangler.jsonc` only contains placeholders. Hostname and D1 database id live in build variables or a local `.env.deploy`, which is git-ignored. None of these values is a credential, but they don't belong in a public template either.
