# Company sign-in with Microsoft Entra ID: implementation plan

This is the second half of one plan. The design (the situation today, the options, the recommendation and the
security invariants, with every internal name explained) is in [2026-12-12-company-sign-in-oidc-design.md](./2026-12-12-company-sign-in-oidc-design.md); read it first.

## Implementation plan

Rules for every slice: `bun x tsc --noEmit` and `bun run test:unit` green, `bun run test:census` green
(every new test file listed in `test:unit`), `DECKTERM_OIDC_REQUIRED` unset ⇒ behaviour identical to
before. Pure tests go into the first `bun test` list of `test:unit`; tests that create foundation state
through `createWebApp()` each get their own `&& bun test ./backend/<file>` call (the foundation
singleton, CLAUDE.md) and pin `DECKTERM_STATE_DIR` to a temporary folder and delete
`DECKTERM_PUBLISH_MODE`, `DECKTERM_LEGACY_NO_BOOTSTRAP`, `DECKTERM_TRUSTED_TEAM`, `CF_ACCESS_*` and
`DECKTERM_OIDC_*` in setup. Schema changes add **new tables only** (the release driver refuses other
changes, `backend/foundation-schema-rollback.test.ts`); use the next free migration number (12 at
`b38835d`). Development-instance checks never use port 4173; the development service on 4174 keeps its
legacy bypass and is only regression-checked; OIDC itself is rehearsed on a private loopback instance
started from the development checkout with its own short state folder, with the issuer under a different
host name (section 11).

**Reviews (review).** The seven security slices are reviewed in **four independent reviews, each on one
combined diff** against section 10 (12.9). The slices of one review group are built on one feature branch
as separate commits (so each stays revertible on its own) and merged into `dev` together after that
group's review has passed and its findings are fixed; the next group starts from the merged result.

## 12.1 Slice O1 — configuration, start-up refusals and the test issuer [security, review R1] — size M

- **Goal:** parse and validate all `DECKTERM_OIDC_*` settings as a pure function, refuse unsafe
  combinations at start-up, register OIDC in the installation plan's table of sign-in sources, and ship the
  test issuer, without any route yet (review: sign-in source table).
- **Files:** new `backend/services/oidc-config.ts`, new `backend/oidc-test-issuer.ts`, `backend/server.ts`
  (one guarded call in `startOwnedWebServer` when `DECKTERM_OIDC_REQUIRED=1`), the installation plan's
  configuration-check module (one table row), `package.json`.
- **Settings (review):** `DECKTERM_OIDC_REQUIRED`, `DECKTERM_OIDC_PROFILE` (only `entra` accepted in
  version 1), `DECKTERM_OIDC_ISSUER`, `DECKTERM_OIDC_TENANT_ID`, `DECKTERM_OIDC_CLIENT_ID`,
  `DECKTERM_OIDC_CLIENT_KEY_FILE`, `DECKTERM_OIDC_CLIENT_CERT_FILE`, `DECKTERM_OIDC_REDIRECT_URI`,
  `DECKTERM_SESSION_MAX_HOURS` (12), `DECKTERM_SESSION_IDLE_MINUTES` (120), `DECKTERM_OIDC_DEV_ALLOW_HTTP`.
  No client-secret setting exists.
- **Tests that fail first:** `backend/services/oidc-config.test.ts` — one case per refusal in section 7
  (asserts the error names the setting), "`common`/`organizations`/`consumers` issuer refused", "issuer
  tenant differs from `DECKTERM_OIDC_TENANT_ID`", "profile other than entra refused", "key file mode 0644
  refused", "key in `BEGIN RSA PRIVATE KEY` form refused with the conversion command in the message",
  "http issuer refused outside development/test or off loopback", "flag unset returns null and reads no
  file", "fingerprint changes when issuer, tenant, client ID or claim kind changes and only then";
  `backend/oidc-test-issuer.test.ts` — "discovery, JWKS and token endpoint answer through a fetch
  function", "token endpoint rejects a wrong PKCE verifier", "token endpoint rejects a client assertion
  with a wrong thumbprint"; `backend/startup-failure.test.ts` (existing file, new case) — "OIDC with
  `DECKTERM_LEGACY_NO_BOOTSTRAP=1` refuses to start"; `backend/services/terminal-env.test.ts` (new case)
  — "`DECKTERM_OIDC_*` are stripped from a shell".
- **Verify on development:** unit suite; restart of 4174 shows unchanged health.
- **Undo:** revert the commit; nothing persistent was added.

## 12.2 Slice O2 — OIDC client core with the certificate credential [security, review R1] — size M

- **Goal:** one module that turns "start sign-in" into an authorization URL and "callback URL plus stored
  transaction" into verified claims, authenticating to Entra with the certificate, using `oauth4webapi`
  (review: the certificate slice is merged in; no client secret).
- **Files:** `package.json` and `bun.lock` (`oauth4webapi` pinned exactly at the version current when
  the slice starts, 3.8.9 on 11 Dec 2026), new `backend/services/oidc-client.ts`, `backend/oidc-test-issuer.ts`
  (assertion checks), `THIRD_PARTY_NOTICES.md`.
- **Contents:** cached discovery with `processDiscoveryResponse(expectedIssuer)`;
  `id_token_signed_response_alg: 'RS256'` on the client metadata; an authorization URL with `client_id`,
  S256 challenge, state and nonce; `completeCallback` = `validateAuthResponse` →
  `authorizationCodeGrantRequest` with `PrivateKeyJwt` (PS256, `x5t#S256`, `aud` = token endpoint via
  `modifyAssertion`) → `processAuthorizationCodeResponse({ expectedNonce, requireIdToken: true })` →
  `validateApplicationLevelSignature` → profile checks (section 5.2 step 5); returns
  `{ issuer, subject: 'oid:<value>', email, displayName, tenantId }` and nothing else.
- **Tests that fail first:** `backend/services/oidc-client.test.ts` with the test issuer through
  `customFetch`: happy path returns `oid:<value>` as subject; "authorization URL carries client_id, S256,
  state and nonce"; "wrong tenant issuer", "tid mismatch", "discovery issuer mismatch", "wrong audience",
  "two audiences including ours are refused", "azp present and different is refused", "expired", "future
  nbf", "an old, validly signed ID token inside a new, valid transaction is refused (nonce)", "state
  mismatch", "missing state", "alg none", "signed by unknown key", "missing oid", "assertion header is
  `alg: PS256`, `typ: JWT`, `x5t#S256` equal to the certificate's SHA-256 thumbprint", "assertion `aud`
  is the token endpoint, `iss` = `sub` = client id, `exp` at most 10 minutes", "token endpoint error is a
  typed failure, not a throw with the code in the message". The first test also proves oauth4webapi runs
  on Bun 1.3.5.
- **Verify on development:** unit suite only (no route exists yet).
- **Undo:** revert; remove the dependency from `package.json` and `bun.lock`.

## 12.3 Slice O3 — session and login-transaction store [security, review R2] — size M

- **Goal:** the two new tables, the atomic touch, the fingerprint revocation and the command-line revoke
  tool, with no route using them yet (review: no invitation table; fingerprint, atomic touch and tool added).
- **Files:** `backend/services/foundation-state.ts` (one migration adding `auth_sessions` and
  `oidc_login_transactions`, both with a `config_fingerprint` column), new `backend/services/auth-sessions.ts`
  (`createSession` — one transaction that re-checks the user is enabled and the identity still maps to it,
  then inserts and returns the raw handle once; `lookupSession`; `touchSession` as the single atomic
  statement of 5.3; `revokeSession`; `revokeAllSessionsForUser`; `revokeAllSessions`;
  `revokeForeignFingerprints`; `sweepExpired`; `createLoginTransaction` with the 1,000-row cap;
  `consumeLoginTransaction`), new `scripts/auth-sessions-revoke.ts` (`--all`, takes the private-state lock,
  one audit row), `package.json`.
- **Tests that fail first:** `backend/services/auth-sessions-state.test.ts` (in-memory database) —
  "raw handle never stored (scan every column)", "lookup after revoke fails", "idle and absolute expiry
  with an injected clock", "touch on a revoked, expired, idle or disabled-user session changes nothing and
  reports it", "createSession refuses a disabled user and an identity re-mapped to another user, leaving no
  row", "a login transaction can be consumed once", "expired transaction refused", "transaction table cap:
  expired rows go first, then new transactions are refused", "start-up revokes sessions and deletes
  transactions with another fingerprint"; new `scripts/auth-sessions-revoke.test.ts` — "refuses while the
  state lock is held", "revokes every session and writes one audit row"; `backend/foundation-schema-rollback.test.ts`
  stays green (new tables only).
- **Verify on development:** restart 4174, confirm health and that the new tables exist in the
  development database (read-only schema query).
- **Undo:** revert; the empty tables may stay (additive, ignored by older code).

## 12.4 Slice O4 — the `oidc` actor source, identity resolution, adding by object ID, bootstrap [security, review R2] — size M

- **Goal:** DeckTerm knows an `oidc` actor, resolves it only by exact triple with the claim kind in the
  key, lets the owner add a person by object ID, and can bootstrap an OIDC owner safely (review).
- **Files:** `backend/services/foundation-actors.ts` (source union, actor carries issuer and subject,
  `actorIdentityTriple` case), `backend/services/foundation-state.ts` (`resolveUserForActor` exact-only
  for `oidc`; `createInvitedUser` accepts `oidc` with the configured issuer and an `oid:`-prefixed
  subject; `bootstrapFirstAdmin` OIDC path with opaque id and full triple, revoking other pre-bootstrap
  sessions), `backend/services/foundation-authorization.ts` (`isTrustedActorSourceForIsolation`),
  `backend/server.ts` (`POST /api/users` accepts `provider: 'oidc'` with a GUID object ID in OIDC mode and
  stores `oid:<guid>`; `/api/bootstrap` passes the triple), `package.json`.
- **Depends on:** the isolation plan's slice I1 (the guard) for the I17 test; if I1 has not landed, that one
  test is added when it does (review).
- **Tests that fail first:** `backend/foundation-actors.test.ts` new cases — "`oidc` triple is
  (oidc, issuer, 'oid:<value>')"; `backend/foundation-users-state.test.ts` new cases — the five I1 cases;
  "`createInvitedUser` refuses `oidc` with an empty or foreign issuer or an unprefixed subject"; new
  `backend/foundation-oidc-bootstrap.test.ts` (own `bun test` call) — "token bootstrap creates
  `user_<hex>` owner with full triple", "bootstrap revokes every other pre-bootstrap session",
  "`DECKTERM_BOOTSTRAP_ADMIN_EMAIL` refused in OIDC mode", "second bootstrap attempt is a no-op"; new
  `backend/foundation-oidc-users.test.ts` (own `bun test` call) — "owner adds a member by object ID",
  "admin cannot add an admin", "a non-GUID object ID is 400", "with isolation off and no trusted team,
  adding by object ID is 409 team_requires_isolation", "with `DECKTERM_TRUSTED_TEAM=1` it succeeds";
  `backend/foundation-users.test.ts` new case — "`POST /api/users` with provider oidc outside OIDC mode is
  still `provider_not_supported`".
- **Verify on development:** unit suite; 4174 unchanged (Cloudflare provider path untouched).
- **Undo:** revert; no data written unless OIDC mode ran.

## 12.5 Slice O5 — sign-in, sign-out and the HTTP session gate [security, review R3] — size L

Split into two merges inside the review group if the diff grows past one reviewable sitting: **O5a**
session middleware with the atomic touch and the activity header, logout, `/api/auth/me`,
disable-revokes-sessions, fingerprint revocation at start-up (sessions created by a test helper);
**O5b** `/auth/login`, `/auth/callback`, limits, hygiene headers, the "not invited" page, the
pre-bootstrap session and bootstrap page.

- **Goal:** with `DECKTERM_OIDC_REQUIRED=1` a browser can sign in, every request is bound to a session that
  is valid at that moment, an uninvited person gets no session, and sign-out and disable end it (review).
- **Files:** `backend/server.ts` (routes of 5.1; middleware before the static handler; `getCurrentActor`
  reads the session in OIDC mode; `killUserSessions` also calls `revokeAllSessionsForUser`;
  `X-DeckTerm-Active` in the CORS allow-list; `revokeForeignFingerprints` at start-up), new
  `backend/services/oidc-routes.ts` (route bodies kept out of `server.ts`; server-rendered "not invited"
  page), new `backend/services/signin-limits.ts` (per-address counters, address selection, audit caps),
  `web/signin.html`, `web/signin.js`, `package.json`.
- **Tests that fail first:** new `backend/services/signin-limits.test.ts` — "loopback peer in nginx mode
  uses the rightmost X-Forwarded-For entry", "non-loopback peer ignores X-Forwarded-For", "21st request
  per address per minute is refused", "deny audit rows: 5 per address and 60 overall per minute, then one
  suppressed-count row"; new `backend/foundation-oidc-http.test.ts` (own `bun test` call), driving
  `createWebApp().fetch` and the test issuer — "cookie is `__Host-deckterm_session`, Secure, HttpOnly,
  SameSite=Lax, Path=/, no Domain", "every /auth/* and /api/auth/* response has Cache-Control: no-store
  and Referrer-Policy: no-referrer", "callback logs no code or state on success or failure", "replayed
  callback fails and writes a deny row", "callback with another browser's transaction fails", "callback
  with a transaction from another configuration fails", "absolute, protocol-relative and backslash
  `return_to` fall back to /", "disabled user gets no session", "user disabled between resolve and insert
  gets no session", "identity re-mapped between resolve and insert gets no session", "uninvited person
  after bootstrap: 403 page with escaped name and object ID, no session row, no user row, audit row
  without subject", "pre-bootstrap session is 403 on settings, terminals, files and tasks", "logout
  without marker is 403", "old cookie after logout is 401", "idle and absolute expiry with an injected
  clock", "request without X-DeckTerm-Active does not move idle_expires_at, with it does", "unauthenticated
  HTML is 302 to /auth/login, API is 401 `signin_required`, `/api/health` is 200", "no token, code or key
  material in any response body, cookie or audit row", "disabling a user revokes all their sessions";
  existing `backend/health-allowlist.test.ts`, `browser-boundary.test.ts`, `foundation-c2.test.ts` stay
  green.
- **Verify on development:** private loopback instance from the dev checkout,
  `DECKTERM_RUNTIME_ENV=development`, OIDC mode against `scripts/oidc-dev-issuer.ts` on `127.0.0.1` with
  `DECKTERM_OIDC_DEV_ALLOW_HTTP=1`, DeckTerm opened at `http://localhost:<port>` (review: two host names):
  bootstrap with the token, sign out, sign in as a second test person (the "not invited" page shows their
  object ID and copies it), add them by object ID with `DECKTERM_TRUSTED_TEAM=1` set on this throwaway
  instance, sign in again, Playwright screenshot of each page. Then `bun run test:e2e:smoke` against 4174
  (unchanged).
- **Undo:** revert; with the flag unset nothing ran. Session rows written on the private instance stay
  in its throwaway state folder.

## 12.6 Slice O6 — WebSocket session binding, timers and the backstop sweep (S6) [security, review R4] — size M

- **Goal:** terminal WebSockets in OIDC mode require a valid session at upgrade, after registration and on
  every input; they close with 4401 when it ends, through per-session timers, with a 60-second sweep only
  as the backstop (review).
- **Files:** `backend/server.ts` (`authenticateWebSocketRequest` OIDC branch, `TerminalWsData.authSessionId`,
  the post-registration session re-check, the in-memory session state and per-message check before input
  delivery, `closeSocketsForSession`, per-session timers, the sweep interval next to the existing ones,
  throttled atomic touch on `input` messages only), `package.json`.
- **Tests that fail first:** new `backend/foundation-oidc-ws.test.ts` (own `bun test` call) using an
  extracted, unit-testable `validateSocketSession` (the `validateLiveSocket` pattern,
  `server.ts:5685-5723`) — "revoked session ⇒ close 4401", "input after expiry is not delivered and closes
  the socket", "session ended between upgrade and registration ⇒ socket closed right after registration",
  "timer closes sockets at idle expiry with the sweep disabled", "timer moves when input extends the idle
  time", "resize, ping and output do not extend, input does", "disable kills terminals and closes
  sockets", "Cloudflare-mode sockets are never touched by timers or the sweep"; `backend/ws-auth-boundary.test.ts`
  new cases — "OIDC WS without cookie is 401", "OIDC WS with untrusted Origin is 403 before any session
  lookup", "Bearer is refused in OIDC mode".
- **Verify on development:** private instance: open a terminal, run a long command, sign out in another
  tab; the terminal shows "Sign in again" within a second, typing in it delivers nothing, and after signing
  in the same terminal re-attaches with its command still running. With the idle setting lowered to a few
  minutes on that instance, leave a terminal producing output untouched and watch it end at the idle time.
- **Undo:** revert; sockets go back to upgrade-time checks only.

## 12.7 Slice O7 — browser experience — size M (its security-relevant parts are in review R4)

- **Goal:** the signed-in person sees who they are and can sign out; an ended session shows one clear
  "Sign in again" action instead of a reconnect loop; the "not invited" page lets a colleague copy their
  object ID; the owner can add a person by object ID; only real input marks activity (review).
- **Files:** `web/api-client.js` (records the last trusted input event and adds `X-DeckTerm-Active: 1` within
  60 seconds of it), `web/app.js` (user menu entry; 401 `signin_required` and close 4401 handled through
  `toast-service`; after a failed WebSocket connect, which arrives as 1006 with no reason, ask
  `/api/auth/me` before deciding), `web/reconnect-classify.js`, `web/users-admin.js` (object ID field and
  role when the server reports OIDC mode; provider no longer hard-coded), `web/access-denied.js` (texts for
  `not_invited`, `user_disabled`, `signin_required`, `team_requires_isolation`), `web/feature-guide.js` (one
  line per new action), `web/signin.js` (copy button), `package.json`.
- **Security-relevant parts for review R4:** the activity header logic, the 1006 → `/api/auth/me` decision,
  the "not invited" page script, and that no page script reads or stores anything from the session cookie.
- **Tests that fail first:** new `web/api-client.test.js` — "header only within 60 s of a trusted input
  event", "untrusted (script-made) events do not count", "the marker header is unchanged";
  `web/reconnect-classify.test.js` — "close code 4401 is blocked", "1006 then /api/auth/me 401 is
  blocked, 1006 then 200 reconnects"; `web/users-admin.test.js` — "OIDC mode shows the object ID form and
  rejects a non-GUID", "Cloudflare mode form unchanged"; `web/access-denied.test.js` — one case per new
  reason; new `web/signin.test.js` — "reason codes map to plain sentences", "copy button copies the object
  ID from the page", "bootstrap form posts with the marker".
- **Verify on development:** private instance walk-through with Playwright at desktop and phone widths;
  4174 smoke e2e unchanged.
- **Undo:** revert; the server keeps working, only the pages get plainer.

## 12.8 Slice O8 — documentation and the doctor — size S

- **Goal:** a first-time administrator can configure company sign-in from the docs alone.
- **Files:** `docs/security-model.md` (§5 table: `oidc` row implemented, Entra only in version 1, the
  honest limit of section 8), `docs/operations-guide.md` or the admin guide when it exists (an "Entra ID
  sign-in" section with section 9 as a checklist, the exact Entra steps, the `openssl` command of section 8,
  "do not log query strings on `/auth/callback`", "offboarding: disable in DeckTerm first", and the
  procedure of 7.1), `.env.example` (commented OIDC block), `backend/onboarding-doctor.ts` (an "nginx +
  OIDC" profile and its checks, and the trusted-team sentence of 6.3 word for word when
  `DECKTERM_TRUSTED_TEAM=1` is set in OIDC mode), `README.md` configuration table (review).
- **Tests that fail first:** `backend/onboarding-api.test.ts` — "OIDC profile reports missing values by
  name and never echoes key material", "trusted team in OIDC mode shows the exact warning sentence" (review).
- **Verify on development:** follow the new guide on a fresh private instance with the development
  issuer, start to first added colleague, and run the 7.1 procedure once.
- **Undo:** revert the docs.

## 12.9 The four reviews (review)

| Review | Combined diff | Checks against |
| --- | --- | --- |
| R1 | O1 configuration + O2 client core | I2, I3, I4, I10, I11, I12 |
| R2 | O3 store + O4 actor source, adding by object ID and bootstrap | I1, I5, I6 (store part), I7 (insert re-check), I14, I15, I17 |
| R3 | O5 sign-in, sign-out and the HTTP gate | I3, I5-I9, I11, I13, I15, I16 (HTTP part), I18 |
| R4 | O6 WebSocket binding + the security-relevant parts of O7, **and the integrated result** of all slices on `dev` | I6, I7, I9 (WebSocket part), I16, and one end-to-end pass of section 10 |

Each review is done by an independent reviewer (a separate reviewer session or a person); findings are fixed
before the group merges.

## 12.10 After the administrator's values arrive (not a slice of this work)

This happens in the company-server installation plan, on that server, with the owner's go-ahead: make the key
and certificate with the section 8 command and send the certificate to the administrator, put the files in
place, set the section 9 values, start, and run the rehearsal: owner bootstrap through Entra, check the
`auth.signin` audit row, have one colleague sign in, copy their object ID from the "not invited" page and add
them, sign out (Entra returns to `/auth/signed-out`), disable the colleague and watch their terminal close
within five seconds (review). Rollback is the procedure of 7.1.

## 12.11 Order and size

R1: O1 (M) → O2 (M). R2: O3 (M) → O4 (M). R3: O5a/O5b (L). R4: O6 (M) → O7 (M). Then O8 (S).
About two to three weeks of slices for one operator session (review: eight slices, four reviews). Within a
group the slices are sequential; O3 can start in parallel with R1's review (disjoint files).

## 13. Needs a person

| Item | Who | Recommendation | Can be built and tested before it arrives? |
| --- | --- | --- | --- |
| Approve the new runtime dependency `oauth4webapi` | owner | Accepted by the operator; zero transitive dependencies | Yes |
| Session lifetimes (absolute 12 h, idle 2 h, idle counts only real input) | owner | Accept; both are settings (review: activity rule) | Yes, all slices |
| Admission by object ID only in version 1 (no invitation links, no auto-accounts) | owner | Yes (review) | Yes |
| OS isolation for every company install; a trusted team only as an explicit, documented exception | owner | Isolation; never declare a trusted team on the company server (review) | Yes; the guard comes with the isolation plan |
| Directory groups or app roles do not drive DeckTerm roles in version 1 | owner | Yes; revisit with one required app role if asked | Yes |
| Offboarding always disables the person in DeckTerm; no promise about how fast Entra-side removal takes effect | owner | Accept (review) | Yes |
| Certificate as the only credential in version 1 | owner, then administrator | Yes (review) | Yes (tests use a self-made certificate) |
| Four independent reviews (R1-R4, 12.9) | a reviewer session or person | As planned (review) | — |
| Tenant id, client id, certificate upload, redirect URIs, single tenant, assignment required, admin consent, host name, no query-string logging on the callback (section 9) | company administrator | Ask once, with section 9 as the form (review) | Everything except the final rehearsal |
| TLS reverse proxy and host name on the company server; where the key file lives | administrator with root (installation plan) | nginx with TLS; key file 0600 or systemd `LoadCredential=` | Yes; the private instance stands in |

## 14. Out of scope

1. OS isolation work and the guard itself (isolation plan, slice I1; audit M2). This plan only relies on the
   guard and tests that it applies to adding people by object ID (review).
2. Closing Cloudflare Access sockets when the Cloudflare token expires (the Cloudflare half of S6) —
   changes production behaviour; Open question 7.
3. Ending a member's own shells when a root grant is revoked (the other half of S6 in the audit) — a
   separate authorization slice with its own product decision.
4. Directory groups, app roles, Microsoft Graph, SCIM provisioning, front-channel and back-channel logout.
5. An admin "sessions" view with per-session revoke (July program C3); only the primitives
   `revokeAllSessionsForUser` and `revokeAllSessions` are built here.
6. Running Cloudflare Access and OIDC on one instance at the same time.
7. Personal Microsoft accounts and multi-tenant sign-in.
8. Storing IdP access or refresh tokens, or calling any Microsoft API on the person's behalf.
9. Whether admins may type into members' terminals (audit M10) — unchanged by sign-in.
10. Any change on `main`, on the production server, or on the company server.
11. **Invitation links (review).** A forwarded or leaked link could be redeemed by any account eligible to
    sign in, including for an admin role. Adding people by object ID needs no secret to travel.
12. **A client-secret credential and a certificate generator in the product (review).** One credential kind
    keeps one code path; the guide's `openssl` command replaces the generator.
13. **A generic (non-Entra) OIDC profile (review).** The code keeps the generic shape, but no other profile is
    configured, documented or tested in version 1.

## 15. Open questions (each with a recommended answer)

1. **Are 12 hours absolute and 2 hours idle right, with only real input counting?** Recommended: yes. A
   person who only watches an agent sees "Sign in again" after the idle time while the agent keeps running;
   re-sign-in is usually a silent redirect (Microsoft Learn: without `prompt`, the issuer signs in the sole
   current user) (review).
2. **Should DeckTerm notice an Entra-side removal during a session?** Recommended: not in version 1. It needs
   a stored refresh token and periodic calls; offboarding always disables the person in DeckTerm (review).
3. **Are the sign-in limits right (20 attempts per address per minute per route, 1,000 stored transactions,
   5 and 60 deny rows per minute)?** Recommended: yes, as constants first; settings only if a real install
   hits them (review).
4. **Allow B2B guests?** Recommended: no special handling; only people the owner adds get in.
5. **Is a certificate acceptable to the company's administrator?** Recommended: yes; Microsoft recommends
   it over secrets. If the administrator insists on a secret, that is a new, separately reviewed slice
   (review).
6. **Should the subject be `oid` or `sub` for Entra?** Recommended: `oid` (stable if the app is ever
   re-registered); fixed per install, and part of the fingerprint.
7. **Should Cloudflare Access sockets also close at token expiry (S6 for the owner's server)?**
   Recommended: yes, as its own small slice after O6, with the owner's explicit go-ahead because it
   changes production behaviour.
8. **Should the dev service on 4174 ever run OIDC?** Recommended: no; it keeps the legacy bypass, and OIDC
   refuses to run with it. Rehearse on a private instance with two host names (review).
9. **Which migration number?** Recommended: the next free one when O3 starts (12 at `b38835d`);
   coordinate with the isolation and installation plans, which may add tables too.
10. **Should invitation links come back later?** Recommended: only with a design that binds a link to an
    expected object ID or e-mail-verified domain and never grants admin; not before a real need (review).

## 16. Changes after the independent review of 11 December

1. Admission is by Entra object ID only; the invitation-link slice and table are gone (Out of scope 11).
2. The "not invited" page shows the person's name and object ID with a copy button; nothing is stored for them.
3. After bootstrap an uninvited person gets no session; a session without a user exists only before bootstrap.
4. Sign-in limits: per-address attempts per minute, a 1,000-row transaction cap, and capped deny audit rows with one summary row per minute.
5. In OIDC mode the isolation plan's guard applies; the doctor names what a declared trusted team means; isolation is recommended for every company install.
6. Session validity is checked at every use: atomic touch, per-message check before input delivery, per-session expiry timers; the sweep is only a backstop.
7. Races closed: session creation re-checks user and identity in the insert's transaction; sockets are re-checked after registration.
8. A configuration fingerprint on sessions and transactions revokes them after a configuration change; the identity key carries the claim kind (`oid:`).
9. Sign-in routes send `Cache-Control: no-store` and `Referrer-Policy: no-referrer`; the callback never logs its query string; the guide covers proxy logs (RFC 9700 §4.2 cited only for the Referer header).
10. Only real input extends the idle time (terminal input and an activity header within 60 s of a trusted input event); polling does not.
11. New procedure "Switching sign-in off or back" (7.1) with a command-line revoke tool; no sign-in source means no start.
12. Corrected facts: 12 h is DeckTerm's session lifetime, not an offboarding bound; cookies are not separated by port; a refused handshake shows as 1006 and the page asks `/api/auth/me`; `client_id` in the request; exactly one audience; `azp` checked when present; the nonce test uses an old token in a new transaction.
13. Version 1 is smaller: certificate credential only, merged into the client-core slice; no secret path or generator; only the Entra profile is documented and tested.
14. Security reviews are four combined reviews (R1-R4), the last one also covering the integrated result; slices renumbered O1-O8.

## 17. Delivery record

### Slices O1 and O2 with review R1 (12 December 2026)

Both slices are on `dev` (merge `bec7e51`). No sign-in route exists yet: a complete company sign-in
configuration still refuses to start (the constant `OIDC_SIGN_IN_READY` in `backend/services/oidc-config.ts`)
until slice O5 ships the routes, so nothing changes for a server that does not set `DECKTERM_OIDC_*`.

- **O1** (`1fa971c`): `backend/services/oidc-config.ts` reads and checks every sign-in setting at start-up and
  lists every problem at once; `backend/oidc-test-issuer.ts` plays Entra in tests and is never imported by the
  server (a test pins that). Shells started in terminals never see `DECKTERM_OIDC_*`. Other children of the
  server (git, the task runner) inherit them; they hold paths and ids only, and a client secret in the
  environment is refused at start-up.
- **O2** (`d7fad6f`): `backend/services/oidc-client.ts` on top of `oauth4webapi` 3.8.9 (MIT, no dependencies of
  its own, pinned exactly; the one new runtime dependency, accepted by the operator and reported to the owner).
  Decided here: clock tolerance 30 seconds; the certificate assertion lives 5 minutes; every refusal is one
  reason from a fixed list; the ID token's signature is checked although it arrives over TLS.
- **Review R1** (one independent review, text only; no P1, nine P2, all fixed in `dff9861`, each with a test
  that failed before): the certificate file must hold only the certificate; a client secret in the environment
  is refused; a `TRUSTED_ORIGINS` with no usable origin no longer skips the redirect check; a redirect address
  over 256 characters is refused; the bytes read from the key and certificate files are wiped in the buffer
  that was read; a read error becomes a problem line; plain http reaches the library only for a loopback
  issuer in development with the explicit flag (new reason `issuer_insecure`), which settles the open point
  for the browser rehearsal of design section 11; the key-download cap counts only real key downloads; a body
  of endless empty chunks cannot outrun the deadline.
- **Checks:** `oidc-config` 36 pass, `oidc-client` 51, `oidc-test-issuer` 9, `startup-config` 19,
  `startup-failure` 15, `terminal-env` 30; on the merged tree `tsc` 0, the unit gate 0 with 38 lines
  "0 fail", the test census 0, and a trial start with the development settings.
- **For the next slices:**
  - O5 builds the callback address it hands to the client from the configured redirect address plus the
    request's query string, never from the request's Host header (the client compares it with the configured
    address).
  - The installer (installer plan, slice 8) sets up only the two Cloudflare modes; it gains flags for company
    sign-in when O5 lands.
  - The key and certificate text passes through a JavaScript string while it is parsed; a string cannot be
    wiped, only the byte buffers are.

### Slices O3 and O4 with review R2 (12 December 2026)

Both slices are on `dev` (merge `69d4de3`). Still no sign-in route: nothing creates a session row and nothing
produces an `oidc` actor until slice O5, and a complete configuration still refuses to start.

- **O3** (`6d6d13e`): `backend/services/auth-sessions.ts` and migration 14 (`auth_sessions`,
  `oidc_login_transactions`, both with the configuration fingerprint; `return_to` added to the transaction
  row). The raw handle is returned once and only its hash is stored; the touch is one atomic statement; a
  sign-in in progress can be consumed once; at most 1,000 are in progress. `scripts/auth-sessions-revoke.ts
  --all` ends every session from the command line under the private-state lock, with one audit row. Decided
  here: ended session rows are kept 30 days (the default for ended terminal sessions), then the retention
  sweep removes them; audit rows are separate.
- **O4** (`68e9a27`): a new actor source `oidc` that carries its issuer, its subject
  `oid:<lower-case object ID>` and the row id of its session; no request header, cookie, query or body can
  make one. `resolveUserForActor` finds such a person only by the exact identity row with the configured
  issuer; no issuer-less row, no `users.id` fallback, no e-mail, and the lookup writes nothing. `POST
  /api/users` with provider `oidc` takes the Entra object ID (`objectId`, a bare GUID) and always takes the
  issuer from the configuration. Bootstrap with company sign-in needs the setup token plus a signed-in person;
  every refusal is checked before the token is read. Decided here: a second bootstrap attempt answers 409;
  bootstrap revokes the person's own waiting sessions as `rotated` (O5 then issues the owner's session) and
  everyone else's with the new reason `bootstrap_complete`; adding a Cloudflare identity while in OIDC mode
  follows the unchanged Cloudflare path; an `oidc` actor counts as server-verified for per-user isolation.
- **Review R2** (one independent review, text only; one P1, three P2, all fixed in `542a724`, each with a
  test that failed before; the P1 was re-checked: fixed). P1: bootstrap was tied to "some live session of this
  identity", so a request through a session revoked meanwhile could still make the owner while another session
  of the same person was live, and the fingerprint was ignored; both checks now require the exact session row
  the request came through and the current fingerprint. P2: the final transaction reads the clock again; one
  rule for the subject in `createSession`; the revoke tool on a partly restored database ends what exists,
  names the missing table and exits 1.
- **Checks:** `auth-sessions-state` 13 pass, `auth-sessions-revoke` 6, `foundation-oidc-bootstrap` 8,
  `foundation-oidc-users` 8, `foundation-actors` 16, `foundation-users-state` 32, `foundation-users` 35,
  `foundation-authorization` 22; on the merged tree `tsc` 0, the unit gate 0 with 41 of 41 test calls at
  "0 fail", the test census 0, and a trial start with the development settings.
- **For the next slices:**
  - O5 fills `actor.sessionId`, `issuer` and `subject` from the session row its lookup returned, never from
    the request, and passes the validated configuration's fingerprint to bootstrap.
  - O5 creates the owner's session after a successful bootstrap (the waiting one was revoked), and calls
    `revokeForeignFingerprints` at start-up.
  - When a session ends between the token check and the write, bootstrap is refused after the token was used
    up: the administrator prints a new token. O8 says so in the guide.
  - In OIDC mode `getCurrentActor` must produce only `oidc` actors.


### Slice O5 with review R3 (12 December 2026)

Company sign-in now works end to end over HTTP: a browser is sent to the issuer, comes back and gets a session,
or a plain page that says why not. The readiness switch (`OIDC_SIGN_IN_READY`) is on, so a server with a
complete configuration starts. Terminal connections are refused in this mode until slice O6 binds them to a
session, so the mode is not yet usable for work. No server sets these settings.

- **O5a** (`a8ff8a8`): `backend/services/oidc-routes.ts` holds the session gate (before every route and the
  static handler), the session cookie (`__Host-deckterm_session`), `/api/auth/me` and
  `/api/auth/logout`. In OIDC mode the actor comes only from the session row the gate found. Disabling a
  person ends their sessions; start-up ends sessions of another configuration. Decided here: OIDC mode is fixed
  when the app is built (like the Cloudflare Access middleware); the activity header must have the value `1`;
  the owner's new session after bootstrap keeps the absolute expiry of the sign-in it replaces; `/assets/*`
  needs no session; the status answer no longer echoes the session row id.
- **O5b** (`084164c`): `/auth/login`, `/auth/callback`, `/auth/signed-out`, the limits
  (`backend/services/signin-limits.ts`), the pages (`web/signin.html`, `web/signin.js`, the server-rendered
  "not invited", "too many attempts", "busy" and "signed out" pages), sign-out with the issuer's sign-out
  address, and the wiring of the O2 client at start-up. Decided here: before the first owner exists a
  successful sign-in always lands on the setup token form; `/styles.css`, `/signin.html` and `/signin.js`
  need no session; `return_to` is kept only when it is printable ASCII; the minute of a limit starts with the
  first request it counts; the token form sets the request marker itself; a person waiting for bootstrap sees
  the roots by id only, with no folder path and no token path. Three existing tests changed to the new truth
  (the server now imports the client; a complete configuration starts; the start-up test checks a healthy
  child and no key material in its output), and `backend/foundation-oidc-users.test.ts` now uses real
  sessions.
- **Review R3** (one independent review, text only: four P1, four P2; fixes in `a09eacd`, each with a test
  that failed before; one re-check).
  - Fixed and confirmed by the re-check: a sign-in refused because 1,000 are in progress now leaves a deny row;
    every start WITHOUT company sign-in ends every sign-in session and deletes every sign-in in progress, so
    none comes back when sign-in is switched on again with the same configuration (design 7.1 keeps its manual
    step for "at once"); a person waiting for bootstrap reaches exactly `/api/auth/logout`,
    `/api/bootstrap` and `/api/foundation/status`; the setup token request names its own origin; each
    route has its own shared allowance when the table of addresses is full.
  - Fixed: a sign-in in progress is taken only when both the browser's cookie and the state of the answer
    match, so another tab's answer or a made-up callback address no longer ends it.
  - Ruled, not fixed further. The issuer's code and state stay in the address of the "not invited" page when
    its script does not run: that page must be a direct answer (the person's name and object ID are never put
    in a URL or stored), the code there is already used, and it was never usable without the verifier kept on
    the server and the client's certificate; invariant I5 is about tokens. A rate-limited callback, where the
    code is still unused, now redirects to the sign-in page, and the script cleans the address where it runs.
    Two smaller points go to the backlog: a second sign-in started in another tab during the half second of a
    callback loses its cookie (the person is signed in by the first; design 5.2 step 7 deletes the cookie),
    and a sign-out's audit row is written after the sign-out, not in one transaction with it (so is every
    audit row in the product).
- **Development issuer** (`73afef4`): `scripts/oidc-dev-issuer.ts` is a small stand-in for the company
  issuer, for a rehearsal on one machine: it listens on loopback only, lists two test people to choose from,
  and prints the settings DeckTerm needs. It is a development tool and refuses to bind any other address.
- **Browser rehearsal** (12 December 2026, a private instance beside the development issuer, a real browser):
  eight steps, all passed, run before and after the page change below. No session opens the issuer's page; the
  first person gets the setup token form; the token makes them the owner and opens DeckTerm; sign-out goes
  through the issuer and ends on the signed-out page; a second person gets the "not invited" page with their
  object ID and has no session; the sign-in page turns a reason code into a sentence; the 21st sign-in start
  in a minute is refused; the owner signs in again without the form. DeckTerm's log had no warning or error
  line. Seen and expected: the terminal of a new owner says "Reconnecting" until O6, and the app has no
  sign-out control until O7.
- **Page change after the rehearsal:** on the "not invited" page the object ID has a line of its own (it was cut
  in the middle), one click selects all of it, and a failed copy is said beside the Copy button, which keeps its
  name. Looked at in the browser at desktop width and at two phone widths.
- **Checks:** `foundation-oidc-signin` 27 pass, `foundation-oidc-http` 14, `foundation-oidc-users` 8,
  `auth-sessions-state` 14, `signin-limits` 5, `oidc-client` 52, `oidc-config` 36,
  `startup-failure` 18, `ws-auth-boundary` 2, `web/signin` 8, `oidc-dev-issuer` 12; `tsc` 0 and the
  test census 0 on the branch merged with `dev`.
- **Known limits:** the limits live in memory and a restart forgets them; the "suppressed" audit row of a
  minute is written when the next sign-in request arrives; signing in again leaves the browser's older session
  valid on the server until it expires or is signed out.
- **For the next slices:**
  - O6 replaces the refusal at the top of `authenticateWebSocketRequest` with the session binding (read the
    session cookie, the same lookup as HTTP, refuse a waiting session, carry the session row id on the
    socket), keeps it before every other actor source, and closes the sockets of a session ended by sign-out
    or disable with 4401.
  - O7 adds the activity header and the "your sign-in has ended" handling to the app, and a sign-out control
    that follows the `redirect` the sign-out answer names.
  - O8 tells the operator of the reverse proxy not to log query strings on `/auth/callback`, and describes
    the development issuer for a browser rehearsal.

### Slice O6 with its review (12 December 2026)

In company sign-in mode a terminal now connects: a WebSocket upgrade gets its actor only from the sign-in session,
and the socket lives only as long as that session. The mode is usable for work on a private instance; the app's own
sign-out control and its "sign in again" notice are slice O7. No server sets these settings.

- **What it does:** the upgrade reads the session cookie and looks the session up as the HTTP gate does; no Bearer
  token, Cloudflare header, tunnel header or development actor is considered, and a session without a person gets
  403 `bootstrap_required`. The socket carries the session's row id only. The session is checked again right after
  the socket is registered and before every message. Input after the session ended is not delivered; only input
  extends the idle time, at most once a minute. A session that ends closes its sockets with 4401 `session_ended`:
  at once on sign-out and when the person is disabled, by one timer per session at idle or absolute expiry, and by a
  60-second sweep as the backstop. A closed socket is a detach: the terminal keeps running and is there again after
  the next sign-in. New module `backend/services/oidc-socket-sessions.ts`; `lookupSessionById` reuses the gate's
  query and reasons.
- **Review** (one independent review, text only, and one re-check; the plan's R4, done for O6 alone so that it
  could land; O7's security-relevant parts ride with the next review). One P1, fixed and confirmed: the session
  check came after the filter that discards a read-only socket's input, so such a message did not close the socket
  of a session that had just expired; the check now comes first and a read-only socket's message never counts as
  input. Two smaller points were ruled not worth a change, and the re-check agreed: a failed registration refreshes
  the terminal's own last-detached time, and HTTP activity and socket input can each write the activity time within
  one minute.
- **Checks:** `oidc-socket-sessions` 12 pass, `foundation-oidc-ws` 5 (a real server: sign-out closes the socket
  within a second, the command keeps running and the terminal re-attaches after signing in again), `ws-auth-boundary`
  3, `foundation-oidc-signin` 27; two tests that described the old refusal now state the new rule.
- **Known limits:** a session ended by a direct database edit while the server runs is noticed at the next
  once-a-minute input check, the session's timer or the sweep; between two touches input is allowed on the state held
  in memory; terminal output keeps flowing to an open socket until it is closed.
- **For slice O7:** the browser must treat close code 4401 like a 401 (stop reconnecting, show "Sign in again"), ask
  `GET /api/auth/me` after a failed connect (a refused upgrade arrives as 1006 with no reason), and send the
  activity header only within a minute of real input.

### Slice O7 with its review (12 December 2026)

In company sign-in mode the app itself now handles the sign-in: a person can sign out from the app, is told once when
their sign-in has ended and can sign in again, and an owner adds a colleague by their Entra object ID in Settings. With
this the mode can be used for a whole working day on a private instance; the administrator's guide and the Setup
doctor's profile are slice O8. No server sets these settings.

- **What it does:** every same-origin `/api/` request carries `X-DeckTerm-Active: 1` only within 60 seconds of a
  real key, pointer or touch event (`event.isTrusted`); the minute is measured on the wall clock and on the monotonic
  clock, which must both say "within the minute" and agree with each other to within five seconds
  (`web/api-client.js`). A 401 `signin_required` raises one window event. A socket closed with 4401 stops the
  reconnect loop; a connect that never opened asks `GET /api/auth/me` once before deciding
  (`web/reconnect-classify.js`, wired in `web/app.js`). The app shows one notice, "Your sign-in has ended", with
  "Sign in again"; terminals keep running. "Sign out" is in the More sheet and the command palette, says who is signed
  in and follows the address the sign-out answer names. Settings, Users has "Add a person" for company sign-in: object
  ID (anything that is not a GUID is refused in the form), e-mail, name and role (`web/users-admin.js`).
- **Review:** the two security-relevant files (the activity header and the socket-close decision) went with the
  review of installer slice 12: one independent review, text only, and one re-check. One P1, fixed in two steps. The
  minute was measured on the wall clock alone, so a clock set backwards made every poll count as the person's
  activity; it is now measured on two clocks. The re-check then showed a sleep combined with a clock correction that
  each clock alone accepted, so the two must also agree with each other. Two points were rejected and the re-check
  agreed: the reviewer had not seen `web/app.js`, where the close decision is wired to the socket's close handler
  and where a probe that got no answer passes status 0.
- **Checks:** `api-client` 5 pass, `reconnect-classify` 14, `users-admin` 18, `access-denied` 25,
  `feature-guide` 15; a real-browser walk-through against the development issuer on a private instance, 13 steps at
  desktop and phone width (sign-out from the app; adding a colleague by object ID; a sign-in that ended elsewhere
  gives one notice, and "Sign in again" brings the same terminal back with its earlier output), and one step that
  watches the requests in a real browser: the one right after a key press carries the activity header, and after a
  minute without input neither a new request nor the app's own polling does.
- **Still owed:** the plan's fourth review also promises one independent look at the integrated result of all
  sign-in slices and one end-to-end pass of design section 10. Neither is done; both are on the checklist before a
  promotion to production.
- **Known limits:** time that neither browser clock saw pass (a sleep and a clock correction that cancel out to
  within five seconds) cannot be noticed by a browser; the activity header is sent in every access mode and the
  server uses it only in company sign-in mode; a colleague who was just added can sign in but can open no terminal
  until an owner grants a folder, and the notice names the missing permission with an internal id; in Settings, Users
  the table is cut off on the right at the default window width.
- **For slice O8:** describe the Sign out control, the notice and adding a person, and say truthfully what a newly
  added member can do at once.

### Slice O8 (12 December 2026)

An administrator who has never seen DeckTerm can switch company sign-in on from one place, and the Setup doctor (the
health check behind More, Setup) checks the sign-in settings by name. With this slice the sign-in plan's slices are all
built; what is still owed before a promotion is listed at the end.

- **What it does:** a new section 8 of `docs/install-dedicated-server.md`: the checklist to send to the company's
  Entra administrator with the exact portal steps, the key and certificate command, every setting with what it is
  for, the reverse proxy lines (no access log on the callback address, the headers that must pass), the first owner
  and the setup token, adding a colleague and what they can do at once, sessions and signing out, offboarding
  (disable in DeckTerm first), switching back, a rehearsal with the development issuer, and every reason code of the
  sign-in page with what to do. The Setup doctor has the profile "nginx reverse proxy + company sign-in (Entra ID)":
  it reports each missing or malformed setting by name with the start-up check's own words, never shows key,
  certificate, secret or token material, shows the trusted-team sentence of design 6.3 word for word when a trusted
  team is declared with isolation off, and warns when nobody but the owner can be added. The Setup wizard never
  writes a sign-in setting. `docs/security-model.md` says the mode is implemented; `README.md` and
  `.env.example` list the settings.
- **Where the plan and the code differ (the code wins):** the guide lives in the install guide, not in the
  operations guide (which is this project's own runbook); the trusted-team sentence is shown only with isolation off
  (with it on, the sentence would be false); when a setup token is used up without making an owner, the
  administrator restarts DeckTerm (`setup-token.ts` refuses while a server runs without a token file); switching
  back to another sign-in method is meant for a server that used that method before, because an owner made under
  company sign-in has only an Entra identity.
- **Checks:** `onboarding-api` 18 pass (two new cases, both fail before the change); a walk-through by the guide on
  a private instance with the development issuer, in a real browser: first owner, the "not invited" page, adding a
  colleague, sign-out, the doctor's profile (the "settings are complete" line, the trusted-team sentence, the nginx
  block, no key material) and the procedure of 8.10 (the revoke tool refuses while DeckTerm runs and ends every
  sign-in once it is stopped). The Entra portal steps follow Microsoft's documentation and were not tried against a
  real tenant: that is the rehearsal of 12.10 on the company's server.
- **Known limits, each queued:** the one-command installer cannot set up company sign-in (the guide sends the
  administrator to the hand install); the command-line doctor does not check the sign-in settings; with per-user
  isolation no screen links a person to their Unix account; an owner whose own Entra account stops working has no
  supported way to hand the owner role over (the runbook's manual database step is all there is); the sign-in page's
  sentence for a used-up token points at a command that refuses in that case.
- **Still owed before a promotion:** the independent look at the integrated result of all sign-in slices and one
  end-to-end pass of design section 10 (plan 12.9, R4), which will also read this slice's doctor code.

### Slice O9 with its review (12 December 2026)

The owner role can now be handed to another person with one command on the server, and the sign-in page tells the truth about a setup token that was used up without making an owner. Three of the limits listed under slice O8 are closed: this one and the used-up token here, the screen for Unix accounts by users slice U1 (`docs/plans/2026-12-12-users-admin-company-server.md`).

- **What it does:** `scripts/owner-transfer.ts`, run by the account that owns the state folder while DeckTerm is stopped (it takes the lock a running server holds). `--list` shows everyone; `--to <user id>` makes that person the owner; `--to-object-id <object ID>` adds a company sign-in person under the rules of "Add a person" and makes them the owner. Without `--yes` nothing changes. With it, one transaction leaves exactly one enabled owner, makes the previous owner a reviewed admin without wildcard grants, ends every sign-in session and every sign-in in progress, and writes one audit row `users.owner_transfer`. `POST /api/bootstrap` answers the reason `token_used_up` when the token matched and was deleted but the sign-in had ended; the page then says so and that a restart of DeckTerm makes a new token. The runbook's hand edit stays as the last resort.
- **Decided:** `--to-object-id` is refused, like "Add a person", while per-user isolation is off and no trusted team is declared; `--to` with someone who already exists still works there.
- **The one Codex review (three P1, three P2) and its one re-check:**

| Finding | Ruling |
| --- | --- |
| The command does not verify the server or the service account | Rejected, and the re-check agrees: whoever can write the state folder as its owner can edit the database directly. The wording now says "the account that owns the state folder". |
| The same object ID can get a second identity under another issuer | Not refused, and the re-check agrees: an identity is issuer plus object ID, and after a change of issuer this is the recovery the command is for. The command names each such record and its issuer, and the audit row lists them. After the re-check the note no longer advises disabling the record, which may hold another identity that still signs in. |
| A value pasted into `--name` is printed | Fixed: `--email` and `--name` are shape-checked and never repeated. The re-check added that `--list` shows the stored name afterwards: that is what the list is for, so the dry run now says the values are stored as typed and shown to administrators. |
| The setup token file is reported removed when the removal failed | Fixed. |
| The new owner may be unable to sign in and nothing warns | Fixed: the warning checks the issuer of the current settings, also for `--to`. |
| Control characters in stored names can forge lines of `--list` | Fixed: every stored value is made printable; the re-check added one direction mark (U+061C). |

- **Checks:** `owner-transfer` 19 pass, `foundation-oidc-bootstrap` 9, `signin` 9, `auth-sessions-revoke` 6, `setup-token` 12; the type checks of `backend/` and `scripts/` pass. The command was run against seeded state folders by its tests, not against a server in use.
- **Still owed before a promotion:** as under slice O8 (plan 12.9, R4); that look also reads this command.

### After the integrated pass (12 December 2026)

The independent look at the integrated result of all sign-in slices (plan 12.9, R4) found no broken invariant and seven
small points. Six are built here, on `fix/signin-after-r4`, each with a test. The tests of the socket tie, the doctor,
the revoke row, the bootstrap cap and the health answer fail without their change; those of the named tests and the
public route list pin behaviour that was already right, and each was shown to catch a deliberate break. The seventh
(the limits per address) is built together with reading the client's address behind a reverse proxy, in another slice.

- **The terminal connection fails closed:** in company sign-in mode an upgrade whose actor carries no sign-in session id
  is refused like an upgrade without a valid session (401 `signin_required`), and `open()` closes a socket without
  the tie with 4401. Today's upgrade always carries the id; now a change that loses it cannot leave an unchecked socket.
  With company sign-in off nothing changed.
- **The Setup doctor does not read the key again:** for a person who may not see everything in Setup, its sign-in
  check reports what start-up established (start-up's problem lines, kept without key material), never opens the key or
  certificate file and names no sign-in file. A person who may see everything still gets a fresh check of the settings
  file: the next start reads those settings, and they can differ from the ones this start read (a new certificate, an
  edited setting, the profile asked before switching on). The apply and remediate routes, which only an administrator
  reaches, keep the fresh check.
- **The revoke row names who disabled:** when an administrator disables a person (Settings, Users, the review of an
  admin and the review of a wildcard grant), the `auth.sessions.revoke` row carries that administrator's canonical id
  (invariant I18). Rows the system writes keep what they carried: a disable found by start-up's reconcile and the
  start-up revokes (another configuration, sign-in off) carry no actor; the revoke tool writes its own
  `auth.sessions.revoke_all` row with no actor and the reason `command_line`; the socket sweep writes none.
- **Bootstrap denials are capped:** before the first owner exists, wrong setup tokens leave at most five full deny rows
  a minute per waiting session and sixty in all, then one `bootstrap.admin.create.suppressed` row with the number held
  back, written by the next bootstrap request. It uses the sign-in routes' limiter (design 5.1, `signin-limits.ts`),
  in a separate instance. The token check is unchanged. With company sign-in off nothing changed.
- **The tests the design names:** the two that were missing exist (the env-info answer holds no sign-in key path or
  value; with the switch off, start-up makes no request), and the table in design section 10 names the tests as they
  are called today.
- **What an anonymous caller reaches:** a test lists every route registered under `/auth/` and fails on one that is
  not on its explicit public list; `/assets/` stays open by design (the app's versioned static files). With company
  sign-in on, `/api/health` answers only `status` and `release` without a valid sign-in session: that is all the
  release driver (behind the installer, the upgrade and the rollback) and the command-line doctor read; the wait loop
  needs only the 200, and the sign-in page does not ask. Version, build, terminal count, maximum and uptime are for
  signed-in people; the app's release watch reads `build` with its session. Cloudflare Access and the legacy modes
  answer as before.
- **Review round 2** (the second model's review of this pass): a waiting session (signed in before the first owner
  exists) gets only the short health answer, since it reaches nothing but sign-out, status and bootstrap (I8); only
  input that delivers at least one character counts as activity, and an input whose data is not text is dropped; a
  disable closes the person's sockets first and a failed sign-in revoke no longer stops the terminal kill (the request
  still fails); a sign-in, a sign-out, the revoke of a disable and the start-up revokes commit with their audit row in
  one transaction (I18); the audit data of the people routes holds a fixed vocabulary for role and disabled.
- **Checks:** every sign-in test file run alone, all green (`foundation-oidc-http` 17 pass, `foundation-oidc-signin`
  28, `oidc-socket-sessions` 13, `health-allowlist` 5, `foundation-env-info` 2, `startup-failure` 19, the others
  unchanged in count); `tsc`, the type check of `scripts/` and the test census 0. The whole unit gate was not run.
