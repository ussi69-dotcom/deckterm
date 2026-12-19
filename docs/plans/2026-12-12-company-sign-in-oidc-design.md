# Company sign-in with Microsoft Entra ID (generic OpenID Connect) — design and implementation plan

Date: 12 December 2026. Status: proposal for the operator session that builds DeckTerm on the
`dev` branch, revised after the independent review of 11 December (section 16) (review). Evidence is from the `dev` branch at commit `b38835d` (file and line numbers below
refer to that commit). Program context: `docs/plans/2026-07-02-enterprise-1.0-program.md` (Track C,
slice C1) and the identity design `docs/plans/2026-07-02-b1-identity-isolation-storage-design.md`
(called "B1" below).


## In plain words

Colleagues will open DeckTerm in the browser, click "Sign in", and use their normal company
Microsoft account; DeckTerm itself checks the answer from Microsoft, keeps a short server-side login
session, and lets in only people the DeckTerm owner has added by their company account's object ID, a
fixed identifier Entra gives every person (review). This is needed now because the owner
wants to run DeckTerm for a team on the company's new AI server, and today the only sign-in that works
for more than one person is Cloudflare Access, which that server is not assumed to have. The
recommendation is a generic OpenID Connect sign-in built into DeckTerm with one small, dependency-free
library (`oauth4webapi`), Microsoft Entra ID as the only provider documented and tested in version 1, a
company certificate as the only server credential, and a local test issuer so that everything is built
and tested without any Microsoft tenant; going live then needs only a handful of values from the
company's administrator (review). The biggest limit: sign-in decides *who* a person is, not *what their
shell can touch* — with OS isolation off every colleague's shell still runs as the one service account,
can read the sign-in credential and can rewrite the user database, so this plan recommends OS isolation
for every company install and keeps the isolation plan's guard: no second person without isolation unless
the install explicitly declares a trusted team (review).

### Words used in this plan

- **DeckTerm**: this product, a browser terminal workspace. Its server is `backend/server.ts`.
- **Foundation state**: DeckTerm's SQLite database of users, identities, grants and audit rows
  (`backend/services/foundation-state.ts`).
- **Actor**: the identity the server resolved for one request (`backend/services/foundation-actors.ts`).
- **User row / canonical id**: the `users` table row an actor maps to; new users get an opaque id
  `user_<hex>`.
- **Identity triple**: `(provider, issuer, subject)`, the key that maps a login to a user row (table
  `auth_identities`). Never the e-mail address.
- **Role**: `owner` (the first person, created by "bootstrap"), `admin`, `member`. **Grant**: a
  scoped permission such as "may open terminals" or "may use folder X" (a folder is called a **root**).
- **Bootstrap**: the one-time step that makes the first signed-in person the owner, today with a
  one-time token file in the state folder or an e-mail address from configuration.
- **OS isolation** (`DECKTERM_OS_ISOLATION=1`): each person's shells and file work run under their own
  Unix account through a small root-owned helper (the **broker**). Off by default.
- **Cloudflare Access mode** (`CF_ACCESS_REQUIRED=1`): Cloudflare signs the person in and DeckTerm
  verifies Cloudflare's signed token. The owner's own server uses it today.
- **Tunnel mode** (`DECKTERM_PUBLISH_MODE=cloudflare-tunnel`): DeckTerm trusts an e-mail header from
  the tunnel without verifying it; single-user only.
- **Legacy bypass** (`DECKTERM_LEGACY_NO_BOOTSTRAP=1`): development and test switch that skips
  permission checks; honoured only in development, CI and test environments.
- **Browser boundary**: three existing protections: the `Origin` check against `TRUSTED_ORIGINS`, the
  `X-DeckTerm-Request: 1` marker that every state-changing `/api/` call must carry (a cross-site form
  cannot add it), and the content security policy (CSP) that allows only DeckTerm's own scripts.
- **OpenID Connect (OIDC)**: the standard sign-in protocol on top of OAuth 2.0. The **issuer** (here
  Microsoft Entra ID) returns an **ID token**: a signed statement "this is person X, for application Y".
- **Authorization code flow with PKCE**: the browser is sent to the issuer, comes back with a one-time
  code, and the server exchanges that code for the ID token directly with the issuer. **PKCE** (Proof
  Key for Code Exchange) ties the code to the server that started the flow; **state** ties the answer to
  the browser that started it; **nonce** ties the ID token to that one sign-in attempt.
- **Tenant**: one company's Entra directory, identified by a GUID (`tid` claim). **oid**: Entra's
  immutable object id of a person inside one tenant. **sub**: the standard OIDC subject; in Entra it is
  different for every application ("pairwise").
- **Test issuer**: a small OIDC issuer written for the tests, with its own keys, that behaves like Entra
  and can be told to misbehave.
- **WebSocket (WS)**: the long-lived browser connection that carries terminal input and output
  (`/ws/terminals/:id`).
- **Object ID**: the `oid` value above, as the Entra admin center and DeckTerm's "not invited" page show it.
  In version 1 it is the only way to add a person (review).
- **Trusted team** (`DECKTERM_TRUSTED_TEAM=1`): a declaration, defined in the isolation plan, that an install
  without OS isolation may still have more than one person, because they all trust each other with the
  service account (review).

---

# Design

## 1. The situation today (evidence read on `dev` at `b38835d`)

**Only Cloudflare can identify a person.**

- `resolveActorFromAccessPayload` (`backend/services/foundation-actors.ts:186-239`) knows four actor
  sources: a verified Cloudflare Access token (`195-204`), the unverified tunnel e-mail header
  (`206-221`), and, in development/test, the shared `anonymous` actor (`231-238`). Anything else is
  a 401 (`223-229`). The `source` union has no `oidc` member (`6-7`), and `actorIdentityTriple`
  throws on an unknown source (`267-273`).
- The invite API refuses every provider but Cloudflare: "Provider 'oidc' is rejected until C1 wires real
  OIDC identity resolution" (`backend/server.ts:7155-7160`), and it demands the issuer equal
  `CF_ACCESS_TEAM_NAME` (`7164-7170`). The admin UI hard-codes `cloudflare_access`
  (`web/users-admin.js:159, 559`).
- The `nginx` publish profile authenticates nobody on its own (audit item S4; the 11 December audit
  probed it); the documented company path therefore has no supported sign-in.

**The identity model is ready for OIDC, with three traps.**

- `auth_identities` already has `UNIQUE(provider, issuer, provider_subject)`
  (`foundation-state.ts:248-259`) and users have `role` and `disabled` (`186-195`).
- Trap 1 — grandfathered rows: `resolveUserForActor` (`foundation-state.ts:2397-2555`) falls back to a
  row with issuer `''` and then silently writes the presented issuer into it (`2448-2513`). For an OIDC
  provider that would let a token from *any* issuer adopt an issuer-less row.
- Trap 2 — `users.id == actor.id`: the last fallback (`2515-2552`) matches a user row whose id equals
  the raw login id and creates an identity for it. An OIDC subject must never be compared with user ids.
- Trap 3 — bootstrap: `bootstrapFirstAdmin` (`foundation-state.ts:2557-2695`) stores the owner under
  the raw actor id (`2625-2635`) with an issuer-less identity (`2637-2670`), and the `env_admin` mode
  matches the owner by e-mail address (`821-829`, `2587-2595`), which audit item M12 rules out as an
  identity key.

**Sessions and WebSockets.**

- DeckTerm sets no cookie of its own in production; Cloudflare's cookie and token carry identity.
- The WebSocket upgrade checks the Origin first (`server.ts:12638-12640`), then
  `authenticateWebSocketRequest` (`4702-4822`), which only understands a Cloudflare token or a Bearer
  token (refused when no Cloudflare team is set, `4713-4720`). The per-socket data
  (`TerminalWsData`, `server.ts:460-476`) records the user but no login session.
- After the upgrade nothing re-checks identity except one post-open check (`validateLiveSocket`,
  `5696-5723`). Disabling a user does end everything at once (`killUserSessions`, `5636-5642`), but
  an expired or withdrawn login leaves an open terminal connected (audit item S6).

**The browser boundary already does most of the cross-site work.**

- `browserRequestAllowed` (`backend/services/browser-boundary.ts:7-30`) rejects an untrusted Origin,
  requires the `X-DeckTerm-Request` marker on unsafe methods (`25-29`), and refuses originless,
  cookie-only WebSocket upgrades (`16-23`). The CSP (`79-85`) allows scripts only from DeckTerm itself
  and has `form-action 'self'` and `frame-ancestors 'none'`.
- Public or proxy modes refuse to start without `TRUSTED_ORIGINS` (`server.ts:12353-12360`).

**Secrets do not reach shells if they are named `DECKTERM_*`.** Every spawned shell gets a scrubbed
environment; the deny-list strips the whole `DECKTERM_` prefix and `CF_ACCESS_`
(`backend/services/terminal-env.ts:43-61`).

**Config is read at import time in places.** `CF_ACCESS_REQUIRED` is a module constant
(`server.ts:577-579`); `resolveStateDir` (`580-592`) shows the pattern for values tests must set
after import. OIDC configuration must follow the function pattern.

**Runtime dependencies today:** `hono` 4.13.18, `@hono/cloudflare-access` 0.4.0, `web-push` 3.6.7
(`package.json`). Bun 1.3.5. `jose`, `oauth4webapi` and `openid-client` are not installed.

**Audit context.** The 11 December audit lists this work as M1 (a way for colleagues to sign in) and S4
(nothing outside Cloudflare can sign in), and asks for M6 (one identity key for per-user data), M12
(identity over time must not follow an e-mail address) and S6 (an open terminal outlives the login).

## 2. What the owner decided and what this plan must deliver

On 11 December 2026 the owner chose: "The company Microsoft account directly in DeckTerm: build sign-in
with the company account (Entra) on the development version with tests; going live then needs only the
values from the company's administrator." So:

1. Everything is buildable and testable with no Microsoft tenant.
2. The end state is a short, exact list of values the administrator provides (section 9).
3. Production (`main`) is not touched; nothing is installed on a real server by this work.
4. Today's single-owner install (Cloudflare Access sign-in, OS isolation off) behaves exactly as now:
   with `DECKTERM_OIDC_REQUIRED` unset no new code path runs at start-up and no request changes.

## 3. Options

Each option says what it means, its plus and minus, and in one line what it gives and costs the three
audiences: **U** = the person using DeckTerm, **D** = the developer who maintains it, **A** = an AI
agent session working on the server or in the repository.

### Option A — Remove: keep Cloudflare Access, with Entra as Cloudflare's identity provider

What it means: the company server sits behind Cloudflare Access; Cloudflare signs people in with their
Entra account (Cloudflare One supports Entra ID as an identity provider, configured with the
application id, tenant id and a client secret — Cloudflare One docs, "Microsoft Entra ID"); DeckTerm
keeps verifying Cloudflare's token as today.

- Plus: no new sign-in code; the strongest code path DeckTerm has.
- Minus: the company must run Cloudflare in front of its own AI server, which nobody has promised; the
  owner chose sign-in inside DeckTerm; inviting still needs Cloudflare's opaque subject id (audit G5).
- U: single sign-on works / costs a Cloudflare dependency on a company machine.
- D: nothing to build / costs nothing, but the company decision is outside the developer's control.
- A: one mode to test / costs nothing.

### Option B — Simplify DeckTerm: a reverse proxy does OIDC and passes an identity header

What it means: a proxy such as oauth2-proxy signs people in; DeckTerm trusts a header from it.

- Plus: DeckTerm itself does no OAuth.
- Minus: it is the same "trust a header" pattern that makes tunnel mode single-user only; it needs
  new verification code anyway (shared secret or mTLS from the proxy, audit report C, proposal P-B);
  session end and revocation live in the proxy, so DeckTerm cannot close a terminal when the login ends
  (S6); the company admin must run and patch one more component.
- U: works like single sign-on / costs: logout and disable do not reach open terminals.
- D: less protocol code / costs a new trust boundary plus a second product to configure and document.
- A: no OAuth code to touch / costs a harder-to-test setup (two processes, headers).

### Option C — Hono's OIDC middleware (`@hono/oidc-auth`)

What it means: add `@hono/oidc-auth` 1.10.0 (npm registry, 11 Dec 2026; its only dependency is
`oauth4webapi`). Its README describes "storage-less login sessions": a session cookie that is a JWT
signed with a symmetric key (`OIDC_AUTH_SECRET`), a refresh with the identity provider every 15 minutes
by default, and an IdP that must issue refresh tokens.

- Plus: least code to write.
- Minus: no server-side session, so logout or disable cannot end a session at once (fails the B1
  invariant "server-side revocation"); it keeps an IdP refresh token per user; a second signing secret
  to manage; its configuration names (`OIDC_*`) are not under the `DECKTERM_` prefix the shell
  scrubber strips; WebSocket authentication and the existing user/role model still have to be wired by
  hand; Entra is not in its list of tested providers.
- U: sign-in works / costs: "sign out" and "disabled" are not immediate.
- D: little protocol code / costs fighting a middleware whose session model is the opposite of ours.
- A: small surface / costs behaviour hidden in a dependency.

### Option D — Generic OIDC in DeckTerm, server-side sessions, low-level library (recommended)

What it means: DeckTerm gets an `oidc` actor source. Three routes run the authorization-code flow
with PKCE, state and nonce; the server keeps sessions in its own database; the browser holds only a
random session handle in an HttpOnly cookie. Protocol details are delegated to `oauth4webapi`
3.8.9 (MIT, no dependencies — npm registry, 11 Dec 2026; supports Bun — oauth4webapi README
"Supported Runtimes"). Entra ID is a documented "profile" of the generic mode (it adds the tenant and
`oid` checks). Admission is by invitation, keyed by the person's Entra object ID; only the Entra profile is
documented and tested in version 1, although the code is written as generic OIDC (review).

- Plus: meets every B1 invariant (state, nonce, PKCE, HttpOnly cookies, server-side revocation, no tokens
  in the browser); one sign-in model for HTTP and WebSocket; works behind nginx or any TLS proxy, which
  also closes S4; one new dependency with no transitive dependencies.
- Minus: the most code of all options (eight slices); DeckTerm owns a security-critical flow and
  must keep it reviewed.
- U: company sign-in, immediate sign-out and disable, terminals that close when the login ends / costs a
  re-sign-in at most twice a workday (usually a silent redirect, see 5.3).
- D: one supported multi-user sign-in that is tested without a tenant / costs about two to three weeks of
  slices and an owned protocol surface.
- A: everything runs in `bun test` with a local issuer, no ports or secrets / costs more invariants to
  respect when touching auth code.

### Library choice inside option D

| Candidate | What the docs say | Fit |
| --- | --- | --- |
| Hand-rolled on Hono (no new dependency) | Hono 4.13.18 ships `verifyWithJwks` (read in `node_modules/hono/dist/utils/jwt/jwt.js:84-131`) and a `jwk` middleware (Hono docs, "jwk"); WebCrypto is available (the Cloudflare middleware already imports RSA keys with `crypto.subtle`) | Signature checks only. Discovery, state, PKCE, nonce, token request, `azp`/`iat` rules would all be our own code. Rejected: more security code than a dependency costs. |
| `oauth4webapi` 3.8.9 | Zero dependencies; Bun listed; low-level functions `discoveryRequest`/`processDiscoveryResponse(expectedIssuer)`, `validateAuthResponse(expectedState)`, `authorizationCodeGrantRequest(... codeVerifier)`, `processAuthorizationCodeResponse({ expectedNonce, requireIdToken })`; ID token checks `iss`, `aud`, `exp`, `iat`, `sub`, `azp`, and the algorithm against `id_token_signed_response_alg` (oauth4webapi docs and source on Context7); `customFetch` lets tests answer requests in-process | **Chosen.** Reason for a new runtime dependency: it replaces roughly a thousand lines of protocol code we would otherwise own, and adds no transitive packages. |
| `openid-client` 6.9.1 | Higher-level wrapper; depends on `jose` ^6.2.18 and `oauth4webapi` ^3.8.9 (npm registry); `authorizationCodeGrant` checks `expectedNonce`, `expectedState`, `pkceCodeVerifier` (openid-client docs) | Named by the July program (decision D2). Not chosen: two packages for convenience we do not need. |
| `jose` 6.3.1 | Zero dependencies; Bun supported; `jwtVerify` never accepts `alg: none`; `generateKeyPair`/`exportJWK` (jose docs) | Not needed in production. Optional dev-only helper for the test issuer; WebCrypto is enough, so not added. |

One fact needs care: oauth4webapi does **not** check the ID token's signature by default when the token
comes straight from the token endpoint over TLS ("not mandatory since the TLS server validation is used
to validate the issuer" — oauth4webapi docs, `validateApplicationLevelSignature`). DeckTerm calls
`validateApplicationLevelSignature` anyway, so a token signed by the wrong key is refused even if the
token endpoint is impersonated; the test issuer proves it.

Not checked: that oauth4webapi 3.8.9 passes on exactly Bun 1.3.5. The README lists Bun without a
version; slice O2's first test answers it.

## 4. Recommendation: option D

Why not the smaller kinds of remedy first: removing (option A) does not solve the problem because it
depends on the company running Cloudflare, which the owner explicitly chose not to require. Simplifying
DeckTerm by moving sign-in to a proxy (option B) still needs new verification code in DeckTerm and gives
up the ability to end a terminal when the login ends. A ready-made middleware (option C) is the
"optimise" choice, but its stateless session cannot be revoked. Only building the flow inside DeckTerm,
on a small library, meets the invariants.

The recommendation deliberately **simplifies the July B1 session design** in five places, each recorded
here so a reviewer can check it:

1. **One session cookie instead of two.** B1 §1.3 planned a 15-minute session cookie plus a 7-day
   refresh cookie with rotation and replay detection. That design protects stateless or long-lived
   tokens. Here every request looks the session up in the database, so revocation is already immediate;
   a second cookie and a refresh path would double the attack surface for no gain.
2. **No second CSRF token.** B1 planned an `X-DeckTerm-CSRF` header. The existing marker plus the
   Origin check plus `SameSite=Lax` already stop cross-site writes (audit report C, Q5: "Correct CSRF
   defence for browsers"). The sign-in callback is protected by state, nonce and PKCE instead.
3. **`oauth4webapi` instead of `openid-client`** (reason in the table above).
4. **No directory groups or app roles in version 1.** The July program text for C1 asked for group
   mapping with overage handling. Entra leaves out the `groups` claim above 200 groups in a JWT and
   expects a Microsoft Graph call instead (Microsoft Learn, "Groups overage claim"); that means a stored
   token and Graph permissions. Section 6.3 explains why invitations by object ID plus Entra's
   "Assignment required" setting are enough (review).
5. **One sign-in method per instance.** B1 §1.2 allowed Cloudflare Access and OIDC side by side. Running
   both doubles every test matrix; the company server needs only OIDC and the owner's server only
   Cloudflare. Start-up refuses both at once (invariant I10).

## 5. The sign-in flow

### 5.1 Routes

| Route | Method | Who | What it does |
| --- | --- | --- | --- |
| `/auth/login` | GET | anyone, rate-limited | Seals a new sign-in in progress into the sign-in cookie (nothing is stored on the server), redirects to the issuer. Optional `return_to` (a same-site path). (review: no invitation parameter) |
| `/auth/callback` | GET | the issuer's redirect, rate-limited | Opens the sign-in cookie of its own request, takes it once, runs the code exchange and all checks, resolves the person, creates the session and redirects to `return_to`, or answers with the "not invited" page (5.2 step 6). |
| `/api/auth/logout` | POST | signed-in | Revokes the session server-side, clears the cookie, returns `{ redirect }` with the issuer's sign-out address. Needs the `X-DeckTerm-Request` marker like every unsafe `/api/` call. |
| `/api/auth/me` | GET | signed-in | Display name, e-mail (display only), role, session expiry. Never tokens. Does not count as activity. |
| `/auth/signed-out` | GET | anyone | Static "you are signed out" page; also the post-logout redirect target registered in Entra. |
| `/signin.html`, `/signin.js` | GET | anyone | Static pages for "account disabled", "sign-in failed", "too many attempts" and, before bootstrap only, the bootstrap token form. No inline script (CSP). |

`/auth/*` routes are outside `/api/`, so the marker rule does not apply to them; they are GET-only and
change nothing a cross-site page can exploit (the callback is bound to the browser's own sign-in cookie).

**Hygiene on every `/auth/*` and `/api/auth/*` response (review):** `Cache-Control: no-store` and
`Referrer-Policy: no-referrer` (this overrides the global `same-origin` policy,
`browser-boundary.ts:83`). RFC 9700 §4.2 ("Credential Leakage via Referer Headers") names this header
as a countermeasure: "the header Referrer-Policy: no-referrer in the response completely suppresses the
Referer header in all requests originating from the resulting document", and also says the state value
"SHOULD be invalidated by the client after its first use", which 5.2 step 3 does. The callback never
logs its query string, on success or failure; errors log only the reason code. The administrator guide
tells the operator of the reverse proxy not to log query strings on `/auth/callback`. That proxy advice
is this plan's own reasoning (the code is single-use and bound to PKCE, but it should not sit in log
files); RFC 9700 §4.2 does not speak about proxy logs.

**Limits on the sign-in routes (review):**

- **Attempts per client key:** at most 20 `/auth/login` requests per key per minute, and 20
  `/auth/callback` requests per key per minute that are about to ask the issuer (5.2 step 3). Above that
  `/auth/login` answers 429 with the "too many attempts" page, and the callback redirects to
  `/signin.html?reason=rate_limited` (so the code and state leave the address bar). The callback asks for
  its allowance only after the sign-in cookie has been opened and its state, expiry and configuration
  fingerprint checked, and before the replay list takes the state: a callback refused before that point
  (no cookie, another state, an old or foreign cookie) costs no more than any request without a session
  and uses none of the allowance, and a callback refused for the allowance keeps its cookie and its
  state: the refusal does not end the sign-in, and after the minute the same callback is let through to
  the issuer (whether its code is still good then is the issuer's rule; Microsoft's codes are
  short-lived). The key is the client address
  below, in one canonical form (an IPv6 address compared by value, an IPv4-mapped IPv6 address as its
  IPv4 address, and an address in the well-known translation prefix `64:ff9b::/96` of RFC 6052, section
  2.1, as the IPv4 address it carries): an IPv4 address counts as itself, an IPv6 address by its /64 prefix (written as the
  prefix, for example `2001:db8:1:2::/64`, never as one address), so a client cannot take a new key for
  every request from the addresses of its own /64. Each route keeps its own table of at most 10,000 keys,
  in the order in which their windows started (a window that ends and starts again moves to the end), so
  a sweep for room drops ended windows from the front and stops at the first one that still runs; while a
  route's table is full of running windows, new keys share that route's one bucket. The address is the
  connection's peer (Hono's `getConnInfo` from `hono/bun`, which reads Bun's `server.requestIP` —
  Hono docs, "ConnInfo helper"; Bun docs, `server.requestIP`; `server.ts:12841` already passes the
  server to Hono). Behind a reverse proxy on the same machine every peer is the loopback address, so in
  `DECKTERM_PUBLISH_MODE=nginx` with a loopback peer the **rightmost** `X-Forwarded-For` entry (the one
  the local proxy appended) is used, never the leftmost. In every other mode except `cloudflare-tunnel`
  (refused, section 7) start-up warns outside development, CI and tests: DeckTerm does not terminate TLS,
  so the peer is some proxy and everyone would share one bucket. A forged header can only shift a rate-limit
  bucket, never an identity. The counters live in memory, like the existing terminal rate limiter
  (`backend/services/terminal-rate-limiter.ts`). **Behind a gate** in front of the local proxy (a second
  proxy, such as the connectors of the Microsoft Entra application proxy, which add the client address
  they saw at the end of `X-Forwarded-For`), the rightmost entry is the gate host's own address, and the
  whole company would share one bucket. `DECKTERM_SIGNIN_GATE_ADDRESSES` lists the gate hosts' exact
  addresses (at most 16; a malformed list refuses the start, a list outside `nginx` mode is a warning):
  when the rightmost entry equals one of them by value, the entry directly before it counts, the one the
  gate appended, without a port and in canonical form; when there is no such entry or it is not an
  address, the gate host's own address counts. Never further left and never twice, so a client still
  cannot pick its bucket; a listed host is trusted to append honestly. With the list empty the rule is
  exactly the one above.
- **A returning person's extra allowance.** When a key's own allowance on a route is spent, DeckTerm
  looks at the session cookie the request brings (`__Host-deckterm_session`, 5.3). If its handle finds a
  row in `auth_sessions` that has a person, in any state (live, past its idle or absolute expiry, revoked;
  ended rows are kept for 30 days), the request may use that person's extra allowance: 20 a minute per
  route, counted against the person, so all browsers of one person share it. The person is kept in the
  limiter only as the SHA-256 of their issuer and subject. Anything else is refused as before: no cookie,
  two of them, a value that is not a handle, an unknown handle, a waiting session without a person, or a
  database error during the lookup. The lookup is made only for a request whose key is already spent, so
  an ordinary request costs none; deny rows and their caps still count by key. Each route keeps its persons
  in a table of its own, at most 10,000, in the order of their windows like the key tables; while that
  table is full of running windows a new person gets no extra, because a bucket shared by persons is
  exactly what one party could use up. **When a browser has the cookie:** the session cookie lives until
  the session's absolute lifetime ends (its `Max-Age`, 12 hours by default) and sign-out clears it; an
  idle expiry, a revoke, "end all sessions" or a configuration change end the session but leave the cookie
  in the browser. So a browser that signed in within the absolute lifetime has the extra, also after its
  session ended; a browser whose last sign-in is older (usually the first sign-in of a working day), a new
  browser, a private window and a browser that signed out have none. **What it stops:** one party at a
  shared key using up the allowance of the people who signed in before in their browsers; and everyone at
  one key signing in again within the same minute after their sessions ended at once. **What it does not
  stop:** a browser without the cookie still shares its key's allowance with everyone at that key; and
  whoever holds a handle of a person (an ended one too, while its row is kept) can spend that person's
  extra from any address, but only the extra. **Why an extra, not a replacement:** if a request that brings
  a person's cookie counted only against that person, the holder of one of the person's handles could use
  up the person's allowance from anywhere, and the person's own browsers, which bring a cookie too, would
  then be refused at every address. As an extra, a person's browser at a key whose own allowance has room
  is never affected by what is done with their handles elsewhere.
- **What the limits do not do.** People who share one counted key (an office behind one NAT address,
  one IPv6 /64, everyone behind a proxy whose address DeckTerm sees) share its 20 starts and 20 exchanges
  with the issuer a minute, so one of them can use the allowance up for the others; only a browser that
  brings the session cookie of a person DeckTerm has seen has more, that person's extra 20 (above). The
  holder of a person's handle can use up that person's extra, never the key allowance the person has
  elsewhere. People on one IPv6 /64 share one key, where each of their addresses had its own allowance before; an
  IPv4 client behind a translator with the well-known prefix `64:ff9b::/96` counts as its IPv4 address, but a
  translator with a prefix of its own still makes all its IPv4 clients one key. A client that holds more than one /64 has one key per /64. Past 10,000 keys a minute on one
  route, newcomers on that route share one bucket; past 10,000 persons a minute on one route, a person new
  in that minute gets no extra.
- **Only a navigation is sent to sign in.** Without a good session, a request outside `/api/` whose
  `Sec-Fetch-Mode` names a mode that is not a navigation (`cors`, `no-cors`, `same-origin`,
  `websocket`: a script, a picture, a stylesheet, the service worker's file, a fetch) is answered 401
  with a short plain-text body and `no-store`, with no redirect and no cookie. A redirect would start a
  sign-in nobody sees, count against the start allowance and set a new sign-in cookie, which would replace
  the cookie of a sign-in under way in another tab of the same browser (derived from the code and the RFC
  below, not observed in a browser). W3C Fetch Metadata Request Headers,
  section 2.2: the header carries the request's mode, among the values `cors`, `navigate`, `no-cors`,
  `same-origin` and `websocket`; a browser sets it only for potentially trustworthy URLs, and a server
  should ignore a value it does not know. RFC 6265 section 3: a user agent must process `Set-Cookie` in
  any response other than a 1xx one, so a cookie on the answer to a script request is stored. A
  navigation, a request without the header (an older browser, a command-line client, plain HTTP) and a
  value that is not one of the five are redirected as before; `/api/` answers are unchanged.
- **A sign-in in progress lives in an encrypted cookie; the server keeps nothing per start.** State,
  nonce, PKCE verifier, `return_to`, the configuration fingerprint (5.6) and the expiry (10 minutes)
  are sealed with AES-256-GCM into `__Host-deckterm_signin` (`backend/services/signin-cookie.ts`). The
  key is made with Web Crypto at the first sign-in after start, is not extractable and lives only in the
  process's memory, never on disk, in the database or in a backup; it is replaced every hour and the
  previous key still opens, so no sign-in breaks at a replacement. Every cookie gets a fresh random
  12-byte IV, and the key id plus a fixed label are authenticated with it, so any changed byte is
  refused. The callback reads only its own request's cookie, so nothing another browser does can end a
  person's sign-in in progress. Earlier releases kept each sign-in in progress as a row of the table
  `oidc_login_transactions`, at most 1,000 at once, and a full table made room by dropping the oldest
  row: someone who started sign-ins from many addresses could push out another person's sign-in before
  it finished. That table is no longer written or read; it stays in the schema, and the revoke tool, the
  start-up steps and the retention sweep still delete rows an earlier release left in it. The cookie
  with its name and attributes is about 550 bytes, and about 3.3 KB with the longest `return_to` (2,048
  characters), under the 4,096 bytes a browser keeps for one cookie.
- **Single use:** a cookie cannot be deleted on the server, so the callback keeps an in-memory list of the
  states it has taken (their SHA-256 only, at most 200,000; on each add, expired entries at its front go
  first, then the oldest). The list is a first refusal inside this process: while a state is on it, a
  second use of that cookie is refused without a request to the issuer, and check and add are one step,
  so two callbacks with one cookie at the same moment end in at most one code exchange. It can only
  refuse a state it was given, and it is bounded: the callback lets 20 callbacks a minute per key reach
  the list, and 20 more per person whose session cookie the browser brings (the extra allowance above),
  so pushing out a state that is still valid takes about 200,000 further sign-ins taken within the ten
  minutes a sign-in lives, some 1,000 keys and persons at the full rate; at its limit the list holds
  about 33 MB. A restart empties the list and also replaces the key, so no earlier cookie opens. What
  holds without the list is the issuer's rule: it accepts an authorization code once (RFC 6749 §4.1.2 and
  §10.5 require that a code used a second time is denied; Microsoft Entra answers one with the error
  AADSTS54005, "Authorization code was already redeemed", Microsoft Learn, error codes reference),
  redeemable only with DeckTerm's certificate and the PKCE verifier sealed in the cookie, and the state
  and the nonce must match, so the same answer never makes a second session. What the list no longer keeps once it
  has forgotten a state: with a new code, which only the issuer gives, to a browser that signs in there
  again for the same request, that cookie completes one more sign-in within its ten minutes, and
  DeckTerm makes a session for the person the issuer names, as for a sign-in started again.
- **Audit growth:** failed sign-ins write a deny row only for the first 5 failures per key per minute
  and at most 60 deny rows per minute overall; beyond that DeckTerm counts and writes one
  `auth.signin.suppressed` row per minute with the number suppressed. So failed attempts add at most
  about 61 audit rows a minute however hard someone hammers the routes. This follows the existing
  pattern for high-volume isolation denials, which are aggregated instead of written row by row
  (`foundation-state.ts:50-53`). Successful sign-ins, sign-outs and revocations are always audited.

### 5.2 Step by step

1. **Start.** `GET /auth/login` needs the issuer's metadata, which DeckTerm keeps for one hour; after a
   read that failed it answers the same failure for ten seconds without asking again, so sign-ins that
   arrive while the issuer fails do not each send it a request (the callback reads the same metadata).
   It then creates fresh random values for state, nonce and the PKCE code
   verifier (oauth4webapi's `generateRandomCodeVerifier` and `calculatePKCECodeChallenge` for PKCE;
   state and nonce from the same kind of 32-byte random value) and seals them, with `return_to`, the
   configuration fingerprint (5.6) and the expiry, into `__Host-deckterm_signin` (HttpOnly, Secure,
   `SameSite=Lax`, `Path=/`, `Max-Age=600`, no `Domain`; 5.1). A `return_to` of the allowed length
   that makes the sealed value too long for the cookie (one full of characters JSON escapes) is
   dropped: the sign-in goes on and ends on `/`. Nothing is written to the database
   except deny rows within the caps of 5.1. A browser that still holds `__Host-deckterm_login`, the
   cookie of earlier releases, has it cleared. Redirect to the issuer's
   authorization endpoint with `client_id`, `response_type=code`, `response_mode=query`,
   `scope=openid profile` (`oid` needs the `profile` scope — Microsoft Learn, token claims reference),
   `code_challenge` with `S256`, `state`, `nonce`, and the configured `redirect_uri` (review: the
   request carries `client_id`).
2. **Why `response_mode=query`.** Microsoft recommends `form_post` in some cases, and the default for a
   code-only request is `query` (Microsoft Learn, authorization code flow). A `form_post` answer is a
   cross-site POST, and a `SameSite=Lax` cookie is sent cross-site only on top-level navigations
   (MDN, Set-Cookie: SameSite), so the sign-in cookie would be missing. `query` is a top-level GET
   and keeps the cookie. RFC 9700 §4.2 lists `form_post` as one further measure against Referer leaks;
   here `Referrer-Policy: no-referrer` and a code the issuer accepts only once cover that risk (review).
3. **Return.** `GET /auth/callback` reads exactly one `__Host-deckterm_signin` and opens it. In order:
   no cookie is `state_invalid`, or `server_restarted` when the browser still holds
   `__Host-deckterm_login` (a sign-in started before an upgrade; that cookie is cleared); a sign-in cookie
   that is there but is not one usable value (empty, or two of that name) gets the same answer and is
   cleared; a value of a key this process does not hold (most likely DeckTerm restarted since the start,
   which the value alone cannot prove) is `server_restarted`, any other value
   that does not open is `state_invalid`, and both clear the cookie; a `state` in the answer that is not
   the cookie's own (compared in constant time) is `state_invalid` and leaves the sign-in and its cookie
   alone, so another tab's answer or an address someone made up does not end it; past the 10-minute
   expiry is `transaction_expired`, another configuration fingerprint `config_changed`, each clearing the
   cookie. Only now does the callback use one of its key's 20 callbacks a minute (5.1); when none is left
   it is `rate_limited`, and the sign-in and its cookie stay as they are. Then a state already taken (5.1,
   single use) is `state_invalid` and clears the cookie. From then on the cookie is cleared
   whatever happens, and the callback calls `validateAuthResponse(as, client, url, state)` (review:
   fingerprint).
4. **Exchange.** `authorizationCodeGrantRequest` with the cookie's code verifier and the certificate
   client assertion (section 8), then `processAuthorizationCodeResponse` with `expectedNonce` and
   `requireIdToken`, then `validateApplicationLevelSignature` against the issuer's published keys
   (review: certificate only).
5. **Profile checks (Entra, the only profile in version 1) (review).** `aud` must be exactly one value,
   equal to the client ID (a one-element array is accepted); `azp`, when present, must equal the client
   ID too. Microsoft says the ID token's `aud` "should be validated" and the token rejected "if it fails
   to match your app's Application ID" (Microsoft Learn, ID token claims reference); the single-audience
   rule is DeckTerm's own, stricter policy, because oauth4webapi checks `azp` only when there is more
   than one audience (oauth4webapi source, `validateIdTokenAuthorizedParty`). `tid` must equal the
   configured tenant id, `iss` must equal `https://login.microsoftonline.com/{tid}/v2.0` for that
   `tid` (Microsoft Learn, "Validate the issuer"), and the subject is `oid` (missing `oid` = refused).
6. **Resolve the person** (section 6). The IdP's tokens are dropped here: nothing from the token response
   is stored except the claims named in section 6.1. **After bootstrap, a person with no DeckTerm account
   gets no session at all (review):** the callback answers 403 with the "not invited" page, rendered by
   the server with the person's display name and object ID (HTML-escaped, inside the response only), a
   "Copy" button (external `signin.js`) and the sentence "Send this object ID to the DeckTerm owner, who
   can add you." Nothing about that person is stored: no session, no user row, no identity row; its audit
   row (subject to the limits in 5.1) records only the reason `user_unknown` and the time, not the name,
   e-mail or object ID. The values are never put in a URL, so they cannot end up in a log or the browser
   history.
7. **Session.** Create a fresh session (never reuse a handle presented before sign-in). The insert runs
   in one database transaction that first re-checks that the user is still enabled and that the identity
   row still maps this triple to the same user; if either changed since step 6, nothing is inserted and
   the sign-in fails (review). Then set `__Host-deckterm_session`, clear the sign-in cookie, write
   an `auth.signin` audit row, and redirect to `return_to` if it is a relative path starting with a
   single `/` (no `//`, no backslash, no scheme), otherwise to `/`.

Every other failure ends on `/signin.html?reason=<code>` with an audit row within the limits of 5.1
(`auth.signin`, decision `deny`, reason such as `state_invalid`, `server_restarted`,
`transaction_expired`, `nonce_mismatch`, `token_invalid`, `audience_invalid`, `tenant_mismatch`,
`user_disabled`, `config_changed`, `rate_limited`) (review).
Audit rows never contain codes or tokens.

### 5.3 Where the session lives

- **Cookie:** `__Host-deckterm_session`, value = 32 random bytes, base64url. Attributes: `Secure`,
  `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`, no `Max-Age` beyond the absolute lifetime.
  The `__Host-` prefix makes the browser refuse the cookie unless it is Secure, host-only and on
  `Path=/` (MDN, Set-Cookie: cookie prefixes). Hono's `setCookie` supports `prefix: 'host'`,
  `httpOnly`, `secure`, `sameSite`, `maxAge` (Hono docs, cookie helper). `Lax` rather than
  `Strict`: with `Strict` the first page load after the issuer's redirect, and every link opened from
  chat or a push notification, would arrive without the cookie. Cookies, the `__Host-` ones included,
  are not separated by port: RFC 6265 §8.5 says "Cookies do not provide isolation by port", so any other
  service on another port of the same host name can read them; DeckTerm must not share its host name
  with a service it does not trust, and the rehearsal (section 11) uses separate host names (review).
- **Server:** table `auth_sessions` stores the SHA-256 of the handle (never the handle), the user id
  (nullable only for the pre-bootstrap session, below), the identity triple, display e-mail, the
  configuration fingerprint (5.6), `created_at`, `last_activity_at`, `idle_expires_at`, `expires_at`,
  `revoked_at`, `revoke_reason`, and a short user-agent string (review: fingerprint and idle columns).
- **Lifetime:** absolute 12 hours from sign-in (`DECKTERM_SESSION_MAX_HOURS`), idle 2 hours
  (`DECKTERM_SESSION_IDLE_MINUTES`); both lengths stay owner decisions (section 13).
- **What counts as activity (review).** Only real input extends the idle time:
  - on a terminal WebSocket, `input` messages (keystrokes, pasted text and pointer input the terminal
    sends as input); not `resize`, `ping`, scroll or resume messages, and never terminal output;
  - over HTTP, only requests that carry `X-DeckTerm-Active: 1`. `web/api-client.js` (which already adds
    the request marker) records the time of the last trusted input event (`keydown`, `pointerdown`,
    `touchstart`, checked with `event.isTrusted`) and adds the header only within 60 seconds of it. The
    page's own polling (release watch, server stats, git status) therefore extends nothing once the person
    stops using the page. The header changes no permission; the server uses it only to decide whether to
    extend the idle time.
- **The touch is one atomic check (review).** Extending the idle time is a single statement:
  `UPDATE auth_sessions SET last_activity_at = ?, idle_expires_at = ? WHERE id = ? AND revoked_at IS NULL
  AND expires_at > ? AND idle_expires_at > ? AND (user_id IS NULL OR user_id IN (SELECT id FROM users WHERE
  disabled = 0))`. It succeeds only for a session that is live, not expired, not idle and whose user is
  enabled; zero changed rows means the session has ended, and the request or input that triggered it is
  refused. It runs at most once a minute per session. Validity itself is checked at every use, never only
  by the sweep: every HTTP request looks the session up with the same conditions.
- **Someone who only watches an agent for hours (review)** types nothing, so after the idle time their
  session ends: the terminal and the agent keep running, the page closes its terminal connections and shows
  "Your sign-in has ended — Sign in again". Clicking it is usually a silent redirect through Entra while the
  Entra session lives (Microsoft Learn: without `prompt`, the issuer signs in the sole current user), and
  the terminal re-attaches with its output caught up. If the owner finds this too short for such use, the
  idle setting is the knob.
- **Rotation:** a new handle at every sign-in and when the pre-bootstrap session becomes the owner's; the
  old row is revoked. No timed rotation: with a server-side lookup a stolen handle is ended by revocation,
  and timed rotation would add races between tabs and WebSocket reconnects.
- **Revocation:** `revoked_at` set ⇒ the next HTTP request is 401 and the WebSockets of that session are
  closed at once (5.4). Causes: sign-out, user disabled, admin "end all sessions" (primitive only in this
  plan), idle or absolute expiry, configuration change (5.6), the command-line tool (7.1).
- **Pre-bootstrap session only (review).** Before DeckTerm has an owner, a person who signed in
  successfully gets a session with `user_id = NULL`. It can call only `/api/auth/logout`, `/api/bootstrap`
  and `/api/foundation/status`; every other route (`/api/auth/me` included) answers 403. Bootstrap turns it into the owner's
  session (with rotation) and revokes every other pre-bootstrap session. After bootstrap no such session
  is ever created (5.2 step 6). This also closes, for OIDC mode, the audit finding that uninvited
  identities reach settings and other routes (report B, F11).

### 5.4 WebSocket authentication and what happens to an open terminal (S6)

- **At upgrade:** the Origin check stays first (`server.ts:12638`). In OIDC mode
  `authenticateWebSocketRequest` reads `__Host-deckterm_session` from the upgrade request, runs the same
  session lookup as HTTP (live, not expired, not idle, user enabled, not a pre-bootstrap session) and
  refuses otherwise. Bearer tokens stay refused (no Cloudflare team is configured in OIDC mode,
  `server.ts:4713-4720`). Browsers send same-site cookies on the upgrade, and originless cookie-only
  upgrades are already refused (`browser-boundary.ts:16-23`).
- **What the browser sees when the upgrade is refused (review).** A connection refused during the
  handshake reaches page script as close code 1006 with no reason: the WHATWG WebSockets standard lists a
  server "that did not complete the opening handshake" among the cases where "the WebSocket connection
  close code would be 1006", so that scripts cannot probe the network. The page therefore cannot tell
  "signed out" from "network down" by the close code: after a failed connect it asks `GET /api/auth/me`;
  401 means "Sign in again", 200 means the normal reconnect logic.
- **Binding:** `TerminalWsData` gains `authSessionId` (the row id, not the handle).
- **Race after registration (review).** After a socket is added to its session's socket list, the session
  is checked once more and the socket closed if the session ended in between. This is the same pattern as
  the existing re-checks around socket registration: the pre-side-effect disabled re-check
  (`server.ts:12805-12819`, described for create, attach and upgrade in the comment at `5630-5634`) and the
  post-registration check `validateLiveSocket` (`12889-12932`).
- **Input on an ended session (review).** Each socket's session state (revoked, `expires_at`,
  `idle_expires_at`) is kept in memory and updated by every code path that writes those columns (one
  process owns the state folder). Input that arrives after the session has ended is **not delivered** to
  the terminal; the socket is closed with code 4401 instead. The throttled atomic touch (5.3) runs before
  delivery when it is due; zero changed rows also closes the socket without delivering.
- **When the session ends** (sign-out, revoke, idle, absolute, configuration change): every socket of that
  session is closed with code 4401 and reason `session_ended`. 4401 is used only to close an
  **established** socket (review). Bun lets the server close with an application code in 3000-4999 (Bun
  docs, WebSockets, "Close WebSocket connection"). The terminal's process **keeps running**: a closed
  browser connection is a detach, consistent with the rule that tmux attach exits are detaches (CLAUDE.md,
  `backend/attach-exit-liveness.test.ts`). After signing in again the person re-attaches. The browser
  treats 4401 like a 401 (stop reconnecting, show "Sign in again").
- **Per-session timer (review).** Each session with open sockets has one timer set to the earlier of its
  idle and absolute expiry, moved when a touch extends the idle time. When it fires, the server re-reads
  the session and closes its sockets if it has ended.
- **When the person is disabled:** the existing `killUserSessions` path (`server.ts:5636-5642`) kills the
  person's terminals and closes all their sockets, and now also revokes all their sessions in the same
  call.
- **Backstop only:** a sweep every 60 seconds re-validates the session of every open socket and closes the
  ones whose session is gone, expired or idle. The eager close on revoke and the per-session timers meet
  the "under 5 seconds" target of the July program; the sweep only catches what a missed timer would
  leave (review).
- **Unchanged:** Cloudflare Access sockets are not touched by the sweep or the timers. Closing them when
  the Cloudflare token expires is the Cloudflare half of S6; it changes the owner's production behaviour,
  so it is a separate decision (Open question 7).

### 5.5 Sign-out

`POST /api/auth/logout` revokes the session, clears the session cookie and the sign-in cookie (both
names: `__Host-deckterm_signin` and the `__Host-deckterm_login` of earlier releases), closes the
session's sockets and returns the issuer's `end_session_endpoint` with `post_logout_redirect_uri=<origin>/auth/signed-out`.
Entra requires the post-logout address to match one of the app's registered redirect URIs (Microsoft
Learn, OIDC protocol, "Send a sign-out request"), so the administrator registers it (section 9).
Front-channel logout (Entra calling DeckTerm in a hidden frame when the person signs out elsewhere) is
not used: DeckTerm's CSP forbids being framed, and the cross-site frame would not carry a `Lax` cookie.

### 5.6 Configuration fingerprint (review)

Every session records a fingerprint: the SHA-256 of the issuer, tenant id, client ID and subject-claim
kind (`oid` in version 1). A sign-in in progress carries the fingerprint inside its sealed cookie (5.1).
At start-up DeckTerm revokes every session (reason `config_changed`) whose fingerprint differs from the
current configuration, and deletes such rows an earlier release left in the old table of sign-ins in
progress. A configuration change needs a restart, and a restart makes a new cookie key, so a sign-in in
progress at that moment ends with `server_restarted`; the callback also refuses a cookie sealed under
another fingerprint (`config_changed`), a second guard that keeps this rule testable. So pointing an
install at another tenant or app registration can never leave sessions from the old one alive.

## 6. Identity, tenant, admission and roles

### 6.1 Which claim identifies a person over time (M12)

- **Identity triple:** `('oidc', <issuer>, 'oid:<object id>')`. The subject carries the claim kind as a
  prefix, so an identity recorded from `oid` can never match one recorded from `sub` (`'sub:<value>'`),
  even if the two values were equal (review). Version 1 uses `oid` only. Microsoft:
  `oid` is "the immutable identifier", the same for every application in the tenant (Microsoft Learn,
  token claims reference). `sub` is pairwise per application id, so if the company ever re-registers the
  app every `sub` changes; `oid` does not. A later generic profile would use `sub` (the only claim the
  standard guarantees), under its own prefix.
- **E-mail, `preferred_username`, `upn`** are display only. Microsoft: "Never use claims like
  `email`, `preferred_username` or `unique_name` to store or determine whether the user ... should
  have access" and `upn` "often changes" (Microsoft Learn, "Validate the subject"). They are stored on
  the session and refreshed on the identity row at every sign-in, never looked up.
- **The resolver for `oidc` uses only the exact triple.** No issuer-less fallback, no
  `users.id == subject` fallback (traps 1 and 2 in section 1). Unknown triple ⇒ unknown person.
- **Actor id for OIDC is the canonical user id.** For a signed-in session the actor's `id` is the
  `users.id`; so settings, tasks and transfer budgets, which today key on the raw actor id (audit M6,
  report B F4), key on the canonical id automatically for OIDC users. The pre-bootstrap session's actor id
  is `oidc_pending_<n>`, a shape no user row can have.
- **Changing the subject claim later** makes every existing identity unknown: people are refused, nobody
  inherits anyone, and the configuration fingerprint (5.6) ends every existing session (review).

### 6.2 How the tenant is pinned

- `DECKTERM_OIDC_ISSUER` must be the exact issuer URL:
  `https://login.microsoftonline.com/<tenant-id>/v2.0`; start-up refuses `common`, `organizations` and
  `consumers` (the multi-tenant endpoints, Microsoft Learn, "Validate the issuer") and refuses an issuer
  whose GUID differs from `DECKTERM_OIDC_TENANT_ID`.
- Discovery is checked with `processDiscoveryResponse(expectedIssuer, …)`, and the ID token `iss` with
  oauth4webapi's issuer check, so the issuer must match exactly twice.
- DeckTerm also checks `tid` equals the configured tenant id, and that `iss` embeds that `tid`.
- The administrator registers the app as "Accounts in this organizational directory only"
  (`signInAudience` `AzureADMyOrg` — Microsoft Learn, supported account types).
- A person with the same e-mail address in another tenant has a different issuer and `oid`, so even a
  correctly signed token from that tenant fails the issuer check; and if it passed, its triple would not
  match any account.

### 6.3 Admission by object ID, first sign-in and roles

- **Who may even reach DeckTerm** is decided in Entra: the administrator sets "Assignment required? =
  Yes" on the enterprise application and assigns the colleagues (Microsoft Learn, "Restrict a Microsoft
  Entra app to a set of users"). Two documented caveats: with assignment required, user consent is not
  allowed, so the administrator grants tenant-wide admin consent; and "If the user is a Global
  Administrator, user assignment requirement will not be applicable". The second caveat is why DeckTerm
  does not rely on Entra alone.
- **Who has a DeckTerm account** is decided in DeckTerm, by the person's object ID only, in version 1
  (review). No auto-provisioning and no invitation links:
  1. The colleague opens DeckTerm and signs in with Entra. Because they have no account, the callback shows
     the "not invited" page with their name and object ID, a copy button and the sentence to send it to the
     DeckTerm owner (5.2 step 6). Nothing is stored for them.
  2. The owner (or an admin, for the `member` role) adds them: the existing `POST /api/users` accepts
     `provider: 'oidc'` with the configured issuer, the object ID (a GUID) and a role; `admin` stays
     owner-only, as today. The object ID can also be read in the Entra admin center.
  3. The colleague signs in again and gets their account.
  Invitation links are out of scope (section 14) because a forwarded or leaked link could be redeemed by
  any account eligible to sign in, including for an admin role (review).
- **The isolation plan's guard applies in OIDC mode (review).** Adding a person, granting to a member or
  re-enabling a user with isolation off is refused with 409 `team_requires_isolation` unless the install
  declares `DECKTERM_TRUSTED_TEAM=1` (isolation plan, slice I1). What a declared trusted team means in OIDC
  mode, in the words the doctor uses: "Trusted team declared: every member's shell runs as the service
  account, can read the sign-in credential and can rewrite the user database." This plan recommends OS
  isolation for every company install.
- **First person (bootstrap).** In OIDC mode only the existing one-time token works: the first person
  signs in (pre-bootstrap session), pastes the token from the state folder into the sign-in page, and
  becomes the owner with a new opaque `user_<hex>` id and an identity row carrying the full triple. The
  `DECKTERM_BOOTSTRAP_ADMIN_EMAIL` mode is refused at start-up in OIDC mode, because it would make an
  e-mail address the key to the owner role.
- **Roles stay in DeckTerm.** `owner`, `admin`, `member` and grants work exactly as today (the
  check-time role bundle, `backend/services/foundation-authorization.ts:30-46`). Directory groups and
  app roles do **not** drive roles in version 1: they need either a Graph call with a stored token (group
  overage) or an app-role design the administrator must maintain, and adding people by object ID already
  gives the owner per-person control. If the company later wants "remove from the Entra group and DeckTerm
  follows", the smallest safe step is one required app role checked at sign-in (Out of scope, item 4).
- **Disabled wins.** A disabled user completes sign-in at Entra, but DeckTerm creates no session and shows
  "account disabled". Existing sessions are revoked at disable time.
- **Offboarding always includes disabling the person in DeckTerm (review).** The 12 hours are the lifetime
  of DeckTerm's own session, not a bound on how fast a change in Entra takes effect: DeckTerm stores no IdP
  refresh token and does not ask Entra again during a session, and it cannot promise when Entra will refuse
  a removed or blocked person. Disabling the user in DeckTerm takes effect at once (sessions revoked,
  terminals killed). The admin guide puts "disable in DeckTerm" first in the offboarding checklist.
- **Guests.** A B2B guest signs in with the company tenant's `tid`, so the tenant pin does not exclude
  guests (the `acct` optional claim would — Microsoft Learn, optional claims reference). Because only
  added object IDs get an account, a guest gets in only if the owner adds them. No guest logic is added.

### 6.4 OS isolation

An `oidc` actor is server-verified, so `isTrustedActorSourceForIsolation`
(`foundation-authorization.ts:166-170`) accepts it next to `cloudflare_access`. That is the only change
to isolation code. Without isolation, every colleague's shell runs as the service account
(`docs/security-model.md` §4 item 2); OIDC does not change that. In OIDC mode the isolation plan's
guard (6.3) keeps a second person out unless isolation is on or a trusted team is declared, and this plan
recommends isolation for every company install (review).

## 7. How this sits beside the existing modes

| Setting | Cloudflare Access (owner's server, unchanged) | OIDC (company server) |
| --- | --- | --- |
| Switch | `CF_ACCESS_REQUIRED=1` + team + audience | `DECKTERM_OIDC_REQUIRED=1` + the OIDC values |
| Who signs the person in | Cloudflare | the OIDC issuer (Entra), verified by DeckTerm |
| Proxy in front | Cloudflare Tunnel | any TLS reverse proxy, typically nginx (`DECKTERM_PUBLISH_MODE=nginx`) |
| Session | Cloudflare's cookie and token | DeckTerm's `__Host-deckterm_session` |
| Add-a-person key | Cloudflare subject | Entra object ID (review) |

OIDC is added to the installation plan's table of sign-in sources, so its single configuration check
treats a configured OIDC mode as a way in, and the installer can set it (review).

Start-up refusals in OIDC mode: together with `CF_ACCESS_REQUIRED=1`; with
`DECKTERM_PUBLISH_MODE=cloudflare-tunnel`; with `DECKTERM_LEGACY_NO_BOOTSTRAP=1` (it would turn every
permission check into "allow"); with `DECKTERM_BOOTSTRAP_ADMIN_EMAIL`; with a profile other than `entra`
(review); without `TRUSTED_ORIGINS`; when the redirect URI's origin is not in `TRUSTED_ORIGINS`; when the
issuer or redirect URI is not `https` (exception: development or test runtime, loopback addresses, and
the explicit `DECKTERM_OIDC_DEV_ALLOW_HTTP=1`); when the key or certificate file is missing or the key file
is readable by group or others (the same rule the bootstrap token file uses, `foundation-state.ts:833-837`).

**The browser boundary needs no relaxation:**

- Origin check and CORS: unchanged. The redirect URI comes from configuration, never from the `Host` or
  forwarded headers (the rule in `browser-boundary.ts:6`).
- `X-DeckTerm-Request`: unchanged; `/api/auth/logout` goes through `web/api-client.js` like every
  other unsafe call. The new `X-DeckTerm-Active` header (5.3) is added to the CORS allow-list next to it
  and grants nothing (review).
- CSP: unchanged. The browser reaches the issuer by top-level navigation (a server redirect or
  `location.assign`), which `connect-src` and `form-action` do not govern; no form posts to the
  issuer; the token exchange is server-to-server. The sign-in and "not invited" pages use an external
  script only.
- Unauthenticated requests in OIDC mode: HTML navigation answers 302 to `/auth/login?return_to=…`; a request
  that says it is not a navigation answers a plain 401 (5.1, "Only a navigation is sent to sign in"); `/api/`
  answers 401 with `{ reason: "signin_required" }`; `/api/health` stays open (the deploy health gate
  needs it, `server.ts:6957-6961`); `/auth/*`, the sign-in page and `/assets/*` are open; every other
  static file needs a session.

### 7.1 Switching sign-in off or back (review)

1. Stop the service.
2. Revoke every session with the command-line tool: `bun run scripts/auth-sessions-revoke.ts --all`. It
   takes the same private-state lock as the server (`backend/services/state-ownership.ts`), so it refuses to
   run while the service is up, and it writes one audit row with the count.
3. Change the mode settings (for example unset `DECKTERM_OIDC_REQUIRED` and configure Cloudflare Access,
   or the reverse).
4. Start the service.

Step 2 matters for switching **back**: an unchanged configuration has an unchanged fingerprint (5.6), so
without it a session from before the switch could become valid again. Step 2 ends them at once; in addition,
every start of a server without company sign-in ends every sign-in session and deletes every sign-in in
progress (one audit row when anything ended), so a forgotten step 2 is caught at the next start. A server with no sign-in source
refuses to start (the installation plan's single configuration check: outside development "a
configuration with no sign-in source ... refuses to start"), so switching OIDC off without configuring
another source cannot fall back to an open server.

## 8. Secrets

- **Which secret (review).** The client credential the token endpoint requires. Version 1 supports exactly
  one kind: a **certificate** (`private_key_jwt`). Microsoft says client secrets "should **not be used**
  in production environments" (Microsoft Learn, "Add a credential to your application"), and one kind
  means one code path to review. DeckTerm signs a short assertion with the private key; header
  `alg: PS256`, `typ: JWT`, `x5t#S256` = base64url SHA-256 thumbprint of the certificate; claims `aud`
  = the tenant's token endpoint, `iss` = `sub` = client id, `jti`, `nbf`, `exp` (5-10 minutes),
  `iat` (Microsoft Learn, "certificate credentials"). oauth4webapi offers `PrivateKeyJwt` with a
  `modifyAssertion` hook to set such header fields and claims (oauth4webapi docs); a test asserts the
  exact header and `aud`. There is no client-secret path in the product.
- **Making the certificate (review).** The product ships no generator. The administrator guide gives one
  command for the server, from OpenSSL 3.0's `openssl-req` manual (`-x509` "outputs a certificate
  instead of a certificate request", `-newkey rsa:nbits` "generates an RSA key nbits in size", `-noenc`
  leaves the new key unencrypted, `-days n` sets the validity, default 30):

  ```
  openssl req -x509 -newkey rsa:3072 -noenc -days 365 -subj "/CN=DeckTerm sign-in" \
    -keyout deckterm-oidc-key.pem -out deckterm-oidc-cert.pem
  ```

  DeckTerm reads the key as PKCS#8 (`BEGIN PRIVATE KEY`). If a file says `BEGIN RSA PRIVATE KEY`, the
  guide converts it with `openssl pkcs8 -topk8 -nocrypt -in <old> -out <new>` (`openssl-pkcs8` manual:
  `-topk8` "reads a private key and writes a PKCS#8 format key", `-nocrypt` writes it unencrypted). Not
  checked: which of the two forms a given OpenSSL build writes by default; DeckTerm refuses the wrong form
  at start-up with a message naming the conversion. Only `deckterm-oidc-cert.pem` goes to the
  administrator.
- **Where it lives.** In files whose paths are in `DECKTERM_OIDC_CLIENT_KEY_FILE` and
  `DECKTERM_OIDC_CLIENT_CERT_FILE`; never the key itself in an environment variable (review: no secret
  file setting). The key file must be owned by the service account and not readable by group or others,
  or start-up refuses. It can be delivered by systemd: `LoadCredential=` passes a file to the unit's
  processes in a read-only directory exported as `$CREDENTIALS_DIRECTORY`, and the per-user service
  manager searches `$XDG_CONFIG_HOME/credstore/` and similar folders (systemd.exec(5), latest version).
  Not checked: the systemd version on the company server; a plain 0600 file works everywhere.
- **It never reaches a shell started by DeckTerm.** All configuration names start with `DECKTERM_`,
  which the shell scrubber strips (`terminal-env.ts:57-62`); the key itself is never in the environment,
  only its path. It is read once at start-up into memory, never logged, never written to audit rows, never
  shown by `/api/settings/env-info` or the setup doctor.
- **Honest limit.** With OS isolation off, every DeckTerm shell runs as the service account and can read
  any file that account can read, including the key file and the database (session handles are stored
  hashed, so they cannot be replayed, but the key can be copied and the user database rewritten). Only OS
  isolation protects them from colleagues' shells; with a declared trusted team the doctor says exactly
  that (6.3) (review).
- **What the administrator registers** (section 9): platform "Web", the redirect URI
  `https://<host>/auth/callback`, the post-logout address `https://<host>/auth/signed-out` as a
  second redirect URI, no front-channel logout URL, single-tenant account type, and our public
  certificate. Redirect URIs must be `https` (localhost excepted) and at most 256 characters (Microsoft
  Learn, "Redirect URI restrictions").

## 9. Values the company's administrator provides at the end

| # | Value | Where DeckTerm uses it |
| --- | --- | --- |
| 1 | Directory (tenant) ID — a GUID | `DECKTERM_OIDC_TENANT_ID` and the issuer `https://login.microsoftonline.com/<tenant-id>/v2.0` |
| 2 | Application (client) ID — a GUID | `DECKTERM_OIDC_CLIENT_ID` |
| 3 | Confirmation that our public certificate (made on the server with the command in section 8; the private key never leaves the server) is uploaded to the app registration (review) | `DECKTERM_OIDC_CLIENT_KEY_FILE`, `DECKTERM_OIDC_CLIENT_CERT_FILE` |
| 4 | Confirmation that the app is single tenant, platform "Web", with exactly these two redirect URIs: `https://<host>/auth/callback` and `https://<host>/auth/signed-out` | `DECKTERM_OIDC_REDIRECT_URI` |
| 5 | Confirmation that "Assignment required?" is Yes, the list of assigned colleagues or groups, and that admin consent was granted for `openid` and `profile` | no setting; checked in the go-live rehearsal |
| 6 | The public host name of the company server, that a TLS reverse proxy serves it, and that the proxy does not log query strings on `/auth/callback` (review) | `TRUSTED_ORIGINS`, redirect URI |

Nothing else is needed: no group ids, no app roles, no optional claims, no Graph permissions. Colleagues'
object IDs come from the colleagues themselves through the "not invited" page (review).

## 10. Security invariants and how each is tested

| # | Invariant | Test (slice) |
| --- | --- | --- |
| I1 | Identity is `('oidc', issuer, 'oid:<object id>')`; the claim kind is part of the key; e-mail is never a lookup key; the `oidc` resolver ignores issuer-less rows and `users.id` equality (review) | `foundation-users-state.test.ts`: "I1 (e-mail is never a lookup key): oidc e-mail changed keeps the same user", "I1 (e-mail is never a lookup key): same e-mail, different oid is unknown", "I1 (the resolver ignores issuer-less rows): issuer-less oidc row never matches", "I1 (no users.id fallback): users.id equal to subject never matches", "I1 (the claim kind is part of the key): a sub-kind identity never matches an oid-kind one with the same value" (O4) |
| I2 | Tenant pinned: exact discovery issuer, exact `iss`, `tid` and `iss`/`tid` consistency; multi-tenant issuers refused | `oidc-config.test.ts` refusals; `oidc-client.test.ts` "wrong tenant issuer", "tid mismatch", "discovery issuer mismatch" (O1, O2) |
| I3 | State bound to the browser and refused a second time while the replay list holds it (5.1, single use); nonce checked; PKCE S256; the authorization request carries `client_id` (review); a sign-in in progress is sealed in its own browser's cookie, and no other browser's requests can end it | `oidc-client.test.ts` "state mismatch", "verifier mismatch: PKCE is always sent and checked", "authorization URL carries client_id, S256, state and nonce", "an old, validly signed ID token inside a new, valid transaction is refused (nonce)" (review); `foundation-oidc-signin.test.ts` "replayed callback fails and writes a deny row", "callback with another browser's transaction fails", "two callbacks with the same cookie at the same time make at most one session and one token request", "a replay the replay list has forgotten is refused by the provider", "with a new code from the provider, a sign-in cookie is refused while the replay list holds its state and signs in once more after the list forgot it", "a changed byte in the cookie is refused with state_invalid before any call to the token endpoint", "a sign-in in progress survives a thousand newer sign-ins from fifty addresses" (and its case behind a gate); `signin-cookie.test.ts` "a changed byte at any position of a sealed value is refused", "the replay list never refuses a state it was not given" (O2, O5) |
| I4 | ID token: signature verified with the issuer's keys, `alg` pinned (never `none`), exactly one audience equal to the client ID, `azp` equal to the client ID when present, `exp`/`nbf` with the library's 30 s tolerance (oauth4webapi docs, `clockTolerance`) (review) | `oidc-client.test.ts` "alg none", "signed by unknown key", "wrong audience", "two audiences including ours are refused", "azp present and different is refused", "expired", "future nbf" (O2) |
| I5 | No tokens in the browser or the database: cookies hold a random handle or a value only the running server can open (the sealed sign-in in progress, whose key never leaves the process's memory); the DB stores only SHA-256 of handles; IdP tokens are discarded after the callback | `auth-sessions-state.test.ts` "raw handle never stored (scan every column)"; `foundation-oidc-http.test.ts` and `foundation-oidc-signin.test.ts` "no token, code or key material in any response body, cookie or audit row"; `signin-cookie.test.ts` "seal then open gives the same values back, with and without a return address", "the key is AES-GCM 256 and not extractable; every cookie gets a fresh random 12-byte IV and the key id plus a fixed label as additional data" (O3, O5) |
| I6 | Validity is checked at every use: every HTTP request, the atomic touch, and input on a socket; revocation is immediate for HTTP and WebSocket; per-session timers close sockets at expiry; the sweep is only a backstop (review) | `auth-sessions-state.test.ts` "touch on a revoked, expired, idle or disabled-user session changes nothing and reports it"; `foundation-oidc-http.test.ts` "old cookie after logout is 401"; `oidc-socket-sessions.test.ts` "revoked session ⇒ close 4401: at once through endSession, and by the sweep when another writer revoked it", "input after expiry is not delivered and closes the socket", "timer closes sockets at idle expiry with the sweep disabled", "in company sign-in mode an upgrade whose actor has no session id is refused (fail closed); with sign-in off nothing changes"; `foundation-oidc-ws.test.ts` "sign-out closes the session's sockets with 4401 within a second; the terminal keeps running and re-attaches after signing in again" (O3, O5, O6, integrated review) |
| I7 | Disabled wins: no new session, existing sessions revoked, terminals killed; enabling a person again ends, in the same transaction, any session left from before the disable; session creation re-checks enabled user and identity mapping in the insert's transaction (review) | `foundation-oidc-signin.test.ts` "disabled user gets no session", "user disabled between resolve and insert gets no session", "identity re-mapped between resolve and insert gets no session"; `foundation-oidc-ws.test.ts` "disable kills terminals and closes sockets", "a disable whose sign-in revoke fails still closes the person's sockets with 4401, ends their terminals and reports the failure", "enabling a person again ends the sign-in sessions left from before the disable, with the revoke row" (O5, O6, review round 2 and its re-check) |
| I8 | After bootstrap an uninvited person gets no session and nothing is stored about them; before bootstrap the only session without a user can reach only sign-out, status and bootstrap, and gets only the short health answer (status and release); anonymous requests cannot grow the database or the audit log without bound (rate limits, audit cap; a sign-in start writes nothing) (review) | `foundation-oidc-signin.test.ts` "uninvited person after bootstrap: 403 page with escaped name and object ID, no session row, no user row, audit row without subject", "21st login per address per minute is 429, and the callback has its own count", "deny audit rows are capped per address, then one auth.signin.suppressed row for the minute", "at an address whose 20 starts are used up, a browser that brings the cookie of an ended session still starts; a browser without one gets 429", "a revoked handle used from another address cannot lock its person out", "a made-up cookie of the right shape gets no extra", "the cookie of a session without a user gets no extra", "the extra works for the callback", "a database error while looking up the person refuses as without a cookie, with no error to the browser"; `foundation-oidc-http.test.ts` "pre-bootstrap session is 403 on settings, terminals, files and tasks", "before bootstrap, wrong setup tokens from one waiting session leave at most five deny rows a minute, then one count row (review of the integrated pass, F5)"; `signin-limits.test.ts` "deny audit rows: 5 per address and 60 overall per minute, then one suppressed-count row", "a spent key with a person: 20 more go through on the person's extra, the next is refused", "the person function is not called while the key has room", "two keys that bring the same person share one extra", "the same person has one extra per route", "a person table full of live windows gives no extra", "its sweep visits ended windows plus one", "without a person function, and with one that returns null, every answer is the key allowance's alone"; `auth-sessions-state.test.ts` "lookupSessionPerson names the person of a row in any state, and nothing else; it writes nothing"; `foundation-oidc-signin.test.ts` "a sign-in start stores nothing"; `signin-cookie.test.ts` "the replay list takes a state once, keeps at most 200,000 entries and forgets the oldest first"; `health-allowlist.test.ts` "company sign-in: only a session with a person gets the full health answer; a waiting, a revoked and an expired session get status and release, and both answers are no-store (review round 2)" (O3, O5, integrated review) |
| I9 | Browser boundary unchanged: Origin first, marker on unsafe `/api/` (including logout), CSP unchanged, WebSocket Origin before auth; `no-store` and `no-referrer` on sign-in routes; no query string in logs (review) | existing `browser-boundary.test.ts` and `ws-auth-boundary.test.ts` stay green; new cases `foundation-oidc-http.test.ts` "logout without marker is 403", "every /auth/* and /api/auth/* response has Cache-Control: no-store and Referrer-Policy: no-referrer"; `ws-auth-boundary.test.ts` "a server started in OIDC mode refuses every WebSocket upgrade without a sign-in session, whatever other actor source it carries (company sign-in, slices O5b and O6)", "OIDC mode: the upgrade needs the session cookie, the Origin check comes before any session lookup, and Bearer is refused (company sign-in, slice O6)"; `foundation-oidc-signin.test.ts` "callback logs no code or state on success or failure", "every route registered under /auth/ is on the explicit list of public sign-in routes" (O5, O6, integrated review) |
| I10 | Fail-closed configuration (refusals in section 7) | `oidc-config.test.ts` one case per refusal; `startup-failure.test.ts` "OIDC with DECKTERM_LEGACY_NO_BOOTSTRAP=1 refuses to start" (O1) |
| I11 | Secrets never reach shells, logs, audit or the env-info route | `terminal-env.test.ts` "DECKTERM_OIDC_* are stripped from a shell"; `foundation-env-info.test.ts` "GET /api/settings/env-info: no OIDC key path or value"; `foundation-oidc-http.test.ts` "no token, code or key material in any response body, cookie or audit row", "Setup doctor with company sign-in: a member's call opens no key or certificate file and no line names a sign-in file; the owner's still says what is wrong (review of the integrated pass, F3)" (O1, O5, integrated review) |
| I12 | Cloudflare Access and legacy installs unchanged; no OIDC work at start-up when the flag is unset, except ending sign-in sessions left in the database (I15) | full `bun run test:unit` green at every slice; `startup-failure.test.ts` "flag unset performs no discovery fetch: with company sign-in not switched on, start-up makes no request"; `oidc-config.test.ts` "flag unset returns null and reads no file" (every slice) |
| I13 | No open redirect: `return_to` is a same-site path only | `foundation-oidc-signin.test.ts` "absolute, protocol-relative and backslash return_to fall back to /" (O5) |
| I14 | Bootstrap in OIDC mode: token only; owner gets an opaque id and a full-triple identity | `foundation-oidc-bootstrap.test.ts` (O4) |
| I15 | A configuration change ends old sessions and sign-ins in progress (fingerprint, and a new cookie key at the restart) (review) | `auth-sessions-state.test.ts` "start-up revokes sessions and deletes rows of sign-ins in progress with another fingerprint"; `foundation-oidc-signin.test.ts` "a sign-in started before a restart ends with server_restarted"; `signin-cookie.test.ts` "the callback refuses a sign-in sealed under another configuration with config_changed, before any call to the identity provider" (O3, O5) |
| I16 | Only real activity extends the idle time: terminal input that delivers at least one character and requests carrying the activity header; polling does not (review) | `foundation-oidc-http.test.ts` "request without X-DeckTerm-Active does not move idle_expires_at, with it does"; `oidc-socket-sessions.test.ts` "resize, ping, output and empty input do not extend, input does (at most once a minute)", "only a message that delivers at least one character counts as input"; `foundation-oidc-ws.test.ts` "only input that delivers at least one character extends the session's idle time"; `web/api-client.test.js` "header only within 60 s of a trusted input event" (O5, O6, O7) |
| I17 | In OIDC mode the isolation plan's guard applies to adding people by object ID (review) | `foundation-oidc-users.test.ts` "with isolation off and no trusted team, adding by object ID is 409 team_requires_isolation" (O4, after isolation slice I1) |
| I18 | Every sign-in, sign-out, revoke and add-a-person step leaves one audit row with the canonical actor id; failures within the caps of 5.1; a sign-in, a sign-out, the revoke of a disable and the start-up revokes commit together with their audit row, in one transaction | assertions inside O4, O5, O6 tests; `foundation-oidc-http.test.ts` "the revoke row of a disable names the administrator who disabled the person (review of the integrated pass, F4)"; `foundation-oidc-signin.test.ts` "a sign-in whose audit row cannot be written leaves no session and sets no session cookie", "a start-up revoke whose audit row cannot be written changes nothing (one transaction)"; `foundation-oidc-ws.test.ts` "a sign-out whose audit row cannot be written answers 500, leaves the session as it was and still closes its sockets with 4401" |

**Known limits (review round 2 of the integrated pass):**

- Answers the terminal emulator sends by itself (cursor position, device attributes) travel as input and so count as activity: a program that asks in a loop keeps an unattended tab's session from going idle; the absolute lifetime still ends it.
- An older sign-in answer that completes while a second tab started a sign-in clears that tab's sign-in cookie; the second tab then starts again (no account is mixed up).
- The audit caps of 5.1 are per surface (the sign-in routes, bootstrap); a shared ceiling comes with the slice that reads the client's address behind the reverse proxy.
- A restart ends every sign-in in progress (`server_restarted`, "DeckTerm restarted while you were signing in. Sign in again."): the cookie key lives only in the process's memory. Entra usually signs the person in again without a prompt.
- The attempt limits of 5.1 count per key (an address, an IPv6 address by its /64), so everyone DeckTerm counts as one key shares one allowance: outside `nginx` mode, behind a gate whose hosts are not all in `DECKTERM_SIGNIN_GATE_ADDRESSES`, or behind one office address, 20 sign-in starts in a minute from that key make `/auth/login` answer 429 for all of them until the minute ends, and 20 callbacks from it that reach the step before the issuer is asked do the same for the callback. A browser that brings the session cookie of a person DeckTerm has seen has that person's extra 20 a minute on each route (5.1); a browser without one, such as a new or private window, has not.

## 11. Tests without a tenant

- **In-process test issuer** (`backend/oidc-test-issuer.ts`, test-only): generates RSA keys with
  WebCrypto, serves an Entra-shaped discovery document (issuer
  `https://login.microsoftonline.com/<test-tenant>/v2.0` on a fake host), a JWKS, an authorization step
  that returns a code, and a token endpoint that checks the PKCE verifier and the certificate client
  assertion and returns an ID token with `iss`, `aud`, `tid`, `oid`, `sub`, `nonce`,
  `preferred_username`, `exp`, `nbf`, `iat` (review: certificate assertion). It is reached through
  oauth4webapi's `customFetch` option (oauth4webapi docs, "customFetch"), so tests open **no port**, need
  no TLS certificate and never call the deprecated "allow insecure requests" switch. Knobs per test: other
  tenant, other audience, two audiences, a different `azp`, expired, future `nbf`, `alg: none`, unknown
  signing key, missing `oid`, changed e-mail, rotated keys, token endpoint error, and "answer this new
  code with a previously issued ID token" (review).
- **Negative cases required by the brief, mapped:** wrong tenant (I2), wrong audience (I4), expired (I4),
  replayed state (I3), replayed nonce — an old, validly signed ID token presented inside a new, valid
  transaction is refused because its nonce belongs to the old transaction (I3) (review), unsigned token
  (I4), disabled user (I7), e-mail changed (I1), same e-mail from another tenant (I1, I2).
- **Version 1 tests the Entra profile only (review).** The code keeps the generic shape (profile checks
  in one place, the claim kind in the key), but no generic profile is configured, documented or tested
  until a later slice adds one with its own tests.
- **Standalone development issuer** (`scripts/oidc-dev-issuer.ts`): the same issuer behind `Bun.serve`,
  with a tiny "choose a test person" page, used only for the browser rehearsal on a private development
  instance. **The rehearsal runs the issuer and DeckTerm under different host names, never two ports of
  one host (review):** DeckTerm at `http://localhost:<port>` and the issuer at `http://127.0.0.1:<port>`,
  because cookies are not separated by port (RFC 6265 §8.5). The `__Host-` cookie works on
  `http://localhost` because browsers ignore the `https` requirement for Secure cookies set by localhost
  (MDN, Set-Cookie: Secure). `DECKTERM_OIDC_DEV_ALLOW_HTTP=1` accepts both loopback names in development.
- **What only the real tenant can prove:** that the registration, consent, assignment and certificate are
  right. The go-live rehearsal (section 12.10) covers it in about fifteen minutes.

The implementation plan, with the slices, what needs a person, what is out of scope and the open questions, is in [2026-12-12-company-sign-in-oidc.md](./2026-12-12-company-sign-in-oidc.md).
