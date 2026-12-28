# DeckTerm security model

## In plain words

DeckTerm runs shells, reads and writes files and runs git on the machine it is
installed on, so its security is about who can run what, as which Unix account.
This document says what DeckTerm defends against and, as plainly, what it does
not. The most important limit: the DeckTerm server process can see and type
into every terminal it hosts, so whoever controls that process or its Unix
account controls every live session. Per-user isolation (section 9) separates
the people who use DeckTerm from each other; it does not protect them from the
server itself. Items marked **(planned)** are not built yet.

For a shared company server, `docs/threat-model.md` is the one-page version for
administrators: who the attackers are, what DeckTerm does about each (with links
to the sections below) and what is left to the company. To report a
vulnerability, see `SECURITY.md`.

## 1. What DeckTerm is, security-wise

DeckTerm is a browser-based terminal workspace: it spawns shells, reads and writes files, runs
git, and executes tasks on the host it is installed on. That makes it a **host-shell and
filesystem tool**, and its security posture must be judged as such: the interesting question is
never "can the app be styled safely" but "who can execute what, as whom, on this machine".

## 2. Trusted computing base — stated plainly

**The DeckTerm web server process is part of the trusted computing base.**

- It owns the PTY master side of every terminal it spawns. It **can read and inject keystrokes
  and output on every user's terminal session**, regardless of Unix-account isolation.
- It holds the foundation database (users, grants, audit) and mediates every byte between
  browsers and shells.
- Therefore: **a compromise of the DeckTerm server process compromises the confidentiality and
  integrity of all live sessions it hosts.** Per-user isolation (below) limits what the _server
  executes on users' behalf_ and contains _user-vs-user_ attacks; it does not protect users
  from the server itself.

Anyone deploying DeckTerm for multiple users must treat the service host and the service
account (the Unix account DeckTerm runs under) as sensitive infrastructure: patch it, restrict
shell access to it, and monitor the audit log. The admin who controls the DeckTerm server can,
by construction, observe user sessions. This is inherent to the product category (as with any
web terminal or IDE gateway) and we choose to state it rather than imply otherwise.

The DeckTerm roles `owner` and `admin` are not such an admin: in DeckTerm they see other
people's sessions in a list and can end them, but cannot open, read or type into them, while a
person with root or the DeckTerm service account on the host still can.

## 3. Threat model

**Assets:** each user's files and credentials on the host; other users' terminal sessions;
the audit trail's integrity; the host itself.

In scope (defended):

| Threat | Defense |
| --- | --- |
| Authenticated user A reading or modifying user B's files through the terminal, explorer, editor, git, search, upload or replace | Per-user isolation: every such operation runs as A's own Unix account through the root helper, or is refused (§9). Unix file permissions are the boundary. Without isolation there is no such boundary, which is why a second person needs isolation or a declared trusted team (§5). |
| A member escalating through admin surfaces (rewriting the settings file in Setup, user management, grants) | Role-gated routes (`owner` / `admin`), deny-by-default capability checks, audited. Setup's changes (`POST /api/onboarding/apply` and `/remediate`) pass only `requireOnboardingAdmin` in `backend/server.ts`, whose decision is `decideSetupAccess` (`backend/services/setup-access.ts`: anyone under the legacy bypass; in edge-tunnel mode every login except a disabled person's; otherwise an enabled owner or administrator after bootstrap). The gate finds the caller's person the way every other gate does (the resolved person, `resolveCanonicalOwnerId`, so a person added after the first owner counts with their own role), and an identity conflict is refused. `GET /api/foundation/status` answers the same decision as `auth.maySetup`; the page's "Open Setup" button follows it as a courtesy, not as this protection. |
| Unauthenticated access | Actor resolution fails closed with 401; the bootstrap gate (no owner yet) refuses every capability until the owner is made with the setup token. |
| A disabled or revoked user continuing to act | Disabled wins over grants; disabling a person ends their sign-ins, terminals and connections, and under isolation stops their tmux server (§9.3). Every `/api` address, registered or not, answers such a person 403 `user_disabled` before a body is read or a route runs. Open are only `GET /api/health` and `GET /api/foundation/status`, and with company sign-in `GET /api/auth/me` and `POST /api/auth/logout`; there the session check answers 401 first. The routes keep their own checks right before a side effect (`backend/services/disabled-person-gate.ts`; rules and limits: `docs/plans/2026-12-26-turned-off-account.md`, §8). |
| Forged identity headers | `cloudflare-access` mode verifies the Access token server-side (issuer, audience, signature); company sign-in uses the authorization code flow with PKCE and a nonce and keeps sessions server-side. Header-trusting `cloudflare-tunnel` mode is for one person behind the tunnel only and **refuses to start on an address that is not loopback** outside development unless `DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS=1` is set. A loopback address does not keep out the server's own accounts and programs: each of them can reach the port and write the header itself. A request with no header is refused before any route or file (401; only reading `/api/health` stays open), which stops a browser or a scanner at a tunnel that has no Access application in front of it. It checks that a person is named, not that the name is true: a caller who writes the header is let in, also from outside where no Access application stands in front (DeckTerm cannot tell a header the edge added from one the visitor wrote). The mode therefore fits only a machine where nobody else has an account, behind a Cloudflare Access application (§5, §8). |
| A signed-in person making the server call an address inside its own network | A push subscription carries the address the server later sends its notification requests to. It is accepted only over https on the default port, with no user name or password, on a browser's push service or a host the administrator listed in `DECKTERM_PUSH_EXTRA_HOSTS` (`backend/services/push-endpoint-hosts.ts`). The check runs when the subscription is stored and again before every send, and what is sent is the address as the check read it. A refused subscription is an audit deny row with its host. |
| The Files and search panels handing out DeckTerm's own state folder (the database, the setup token file, backups, transcripts) with one request | Without isolation the file routes (read, download, write, rename, delete, tree, search, replace) refuse every path in the state folder, also when it lies inside an allowed root, which is the usual layout, and no git call starts in it. They also refuse to rename, move or delete a folder that holds the state folder (reason `holds_state_folder`; an allowed root itself is refused by the rule for roots), which would take the live folder along. The git routes refuse a repository whose work tree holds the state folder, unless the repository ignores the folder and tracks nothing in it (reason `git_state_folder`). Task worktrees in it stay reachable, and an allowed root that is the state folder or a folder in it opens what it names (`backend/services/state-folder-guard.ts`). A search from a folder above the state folder does not read it, except for those open parts; when going around it would take more than 4000 folder entries or paths, or more than 512 KB of paths, or when a folder on the way cannot be listed or has a secret-looking name and holds plain files, the search reads the state folder too and drops its matches afterwards. Under isolation the routes run as the person's own Unix account, which cannot enter the service account's folder. Without isolation this is a hurdle, not a boundary: a shell reads the folder, and a repository's own configuration decides what git reads and runs (§5, §8). |
| A link that leads out of the allowed folders (`ALLOWED_FILE_ROOTS`), or an answer that tells what is outside them | Without isolation the way of a path must stay in the allowed folders. The server follows a requested path name by name and reads a link only inside an allowed folder (`followPathWay` in `backend/forbidden-root.ts`). A path whose links lead it through a place outside is refused, also when it would end inside again; so is a path that begins outside, a link there that leads inside included, and a link to a name that is not valid UTF-8. The refusal is one answer, whatever is outside: it never says that something is missing there. A file cannot be saved, uploaded, created or renamed over a link that leads out. The rule holds for the files, search, replace and git routes, for the folder of a task and for the start folder of a terminal. An allowed folder may itself be set through links; where they lead is read once, when it is first needed after a start, so a later change of them counts after a restart. The home folder of the service may be a link into an allowed folder. An allowed folder that is set as a link inside another allowed folder is followed like every other link there, so its links must stay in the allowed folders too. The check comes before the file is opened, so a folder that another program replaces by a link in between is still followed (§5.1). Without isolation this is a hurdle, not a boundary: a shell goes anywhere, and a repository's own configuration decides what git reads and runs (§5, §8). Under isolation the root helper follows no link below the granted folder (§4). |
| A user tampering with their own session recording | Recordings captured server-side into a store the recorded user cannot write (planned). |
| Tampering with the audit trail through database write access | Hash-chained audit rows anchored outside the database (planned). |
| One user exhausting shared file-transfer resources | Terminal caps and rates apply separately. Uploads and downloads share a bounded two-per-actor, eight-global transfer budget; oversized or slow uploads are rejected before multipart parsing (§5.1). |
| CSRF and cross-origin WebSocket hijack | Mutating `/api/` requests require `X-DeckTerm-Request: 1` and the configured browser-origin boundary; WebSocket upgrades validate the same origin policy before authentication (§5.1). |

Out of scope (documented, not defended):

- **A malicious or compromised DeckTerm server** (see §2; it is the trusted computing base).
- **Kernel-level or container escape** between users: isolation is Unix accounts plus systemd
  units, not containers or virtual machines.
- Side channels between processes of different users on the same host (`/proc` visibility,
  shared `/tmp` conventions beyond what the OS enforces, timing).
- Protecting a user from processes they themselves choose to run.
- Secrets displayed in terminals appearing in scrollback or transcripts. Redacting recordings
  is planned and would be **best-effort, never a guarantee**.

## 4. The three boundaries (do not conflate them)

1. **Per-user isolation (Unix accounts): the real boundary between people.** With
   `DECKTERM_OS_ISOLATION=1`, every surface that reads or writes the filesystem or runs commands
   for a person (terminals, files, editor save, upload and download, git, search, replace)
   runs as that person's own Unix account through a root-owned launcher with fixed argument
   lists (systemd units started with `systemd-run`). A person without a linked account is
   **refused**, never silently run as the service account. What user A can touch is what A's
   Unix account can touch. Linking is strict (§9.2) and owner-only. **Containment scope:** the
   hard guarantee is between user ids. File operations are additionally confined to the
   granted folder without following any link below it (the file helper resolves with
   `openat2(RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS)`); git and search start below the granted
   folder through a walk that follows no link. A link on the granted folder's own path (a
   home under a linked `/home`) is followed by the root helper, as root, before it drops to
   the person's account, only when nobody but root or the person could have put it there or
   replace it; the folder it leads to is then opened as the person by a walk that follows no
   link (§9.7). The **terminal start folder is bound only by Unix
   permissions**: a link the person owns inside their folder is followed by the launcher's
   `chdir` after it has dropped to the person's account, so a person can start their own shell
   wherever their account may `cd`. Confinement within one user id (a mount namespace or
   chroot) would need containers.
2. **App-level grants (the foundation layer): authorization and audit, inside the trusted
   computing base.** Roles (`owner` / `admin` / `member`), scoped capabilities (`terminal.*`,
   `root.use`), per-user allowed folders, deny-by-default route gates, audit rows on allow and
   deny. This layer decides _what the server agrees to do_; it is not, by itself, an isolation
   boundary. **Consequence for scoped terminal grants:** a member holding scoped
   `terminal.create` and `root.use` grants on a folder can open a shell in it. Under isolation
   that shell is their own Unix account (a real boundary); **without** isolation it runs as the
   DeckTerm **service account**, so grant terminal access only to people you would trust with
   the service account, or switch isolation on.
3. **Root (the root helper): the privilege pinch point.** The only privileged component is the
   root helper: root-owned, reached through one `sudo` rule pinned to its absolute path for the
   service account only, accepting only server-generated session ids, numeric uid and gid above
   a floor, canonical folders, and fixed programs, environments and unit properties per
   request kind. No shell interpolation, no user-chosen unit names, no arbitrary arguments. App
   code never runs as root and holds no setuid logic.

### 4.1 What is kept per person

A *person* is a row in the `users` table; a *login* is how a request arrives (a Cloudflare Access
token, the tunnel's e-mail header, a company sign-in session, or the legacy development mode).
One person can have several logins. Everything below is keyed by the person the login resolves
to (`resolveUserForActor`), and by the login only where no person resolves:

- terminals, capability grants, push devices, the link to a Unix account, sign-in sessions;
- settings (`GET/PUT /api/settings`), including the **saved commands** and **recent folders** of
  the command palette. Since 12 December 2026 these are stored with the person, not in the
  browser, so two people who share a browser profile do not see each other's lists. The server
  stores them as data only and bounds their count, size and shape; it never runs a saved
  command or opens a recent folder. Only a request that resolves to the same person receives
  them, and the page types a saved command only when its person picks it in the palette. A
  recent folder is a suggestion: opening it goes through the usual folder and grant checks.
  Rows a login stored before that date are copied to its person once, and only when the login
  is the person's own id or the row was written after the login was linked to the person
  (design: `docs/plans/2026-12-12-one-identity-key-design.md`).

What one person (or one login with no person) keeps in settings is bounded in total, over all
requests, not only per request: at most 200 keys and 256 KiB of JSON text (the summed length of
each value's JSON text in characters, the unit of the 16 KiB bound on one value). A write that would leave more
than that and holds more keys or more text than before is refused with 400 `settings_full` and
writes nothing; a write that deletes or shrinks is always taken, so a store over the bound can be
made smaller. The page drops the refused change and says once that the settings are full
(`docs/plans/2026-12-22-settings-store-bounds.md`).

Still kept per browser, so shared by everyone who uses one browser profile: the palette's
recently used entries, the phone compose history, the tab order and the toolbar layout. The
settings page keeps an offline copy of the settings in the browser; it never holds the saved
commands or recent folders. A page left open by one person after another person signed in on the
same browser saves nothing more: every answer of the settings route names its owner, a page that
sees another owner stops, the server refuses its writes (409 `settings_owner_changed`) and the
page asks for a reload. A page changes the two lists only while it knows whose settings it holds,
and a refused request (401, 403) drops its unsent list changes. The one-time import of a browser's
old lists records whose import is under way, so a page of another person on the same browser
never takes them. Two tabs or devices of one person send only their own changes to a
list, and the server refuses a list write made on a list that changed since it was read (409
`settings_changed`), so the page re-reads and applies its change again.

## 5. Deployment modes and their trust assumptions

| Mode                                                     | Identity trust                                    | Multiuser?                                | Notes                                                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare-access`                                      | CF Access JWT verified by the app                 | **Yes**, with isolation or a declared trusted team | Required (or company sign-in) for isolation mode.                                                                                                   |
| `oidc` (company sign-in, `DECKTERM_OIDC_REQUIRED=1`)     | Entra ID token verified by the app; server-side session | **Yes**, with isolation or a declared trusted team | Implemented. Microsoft Entra ID is the only provider in version 1. Honest limit: with isolation off every shell runs as the service account, so it can read the sign-in key file and rewrite the user database (session handles are stored hashed and cannot be replayed); only per-user isolation protects them. Setup: `docs/install-dedicated-server.md` section 8. |
| `cloudflare-tunnel`                                      | Forwarded email header, **unverified by the app** | **No — trusted-proxy single-tenant only** | Safe only when the app binds loopback and is reachable solely through the tunnel. Every account and program on the same server can reach a loopback port and send the header itself. A request with no header is refused with 401 (until 18 December 2026 it was one default person, `tunnel`); a header the caller wrote is not told apart from one the edge added. So the tunnel's host name needs a Cloudflare Access application whose policy signs people in; a Bypass policy or a service token sends no e-mail. Isolation mode treats these actors as unmapped (deny). A login that belongs to a disabled person is refused by every terminal and by every `/api` route but the health answer and the status answer, and is shown no folder path; a login with no person row is let in. |
| development (`DECKTERM_RUNTIME_ENV=development`, CI, tests) | None (`anonymous`)                         | No                                        | Development and CI only; the `DECKTERM_LEGACY_NO_BOOTSTRAP=1` bypass works only there.                                                   |

**A second person needs isolation or a declared trusted team.** With `DECKTERM_OS_ISOLATION`
off, everyone DeckTerm serves runs as the one service account (§4), so the server refuses
anything that adds a person: inviting a user (`POST /api/users`), a grant to anyone but the
owner (`POST /api/grants`), and re-enabling a disabled user (`PATCH /api/users/:id`). Each
refusal is HTTP 409 with reason `team_requires_isolation` and an audit deny row, written
before any change. People who already exist keep working; disabling and revoking stay
allowed. An administrator who accepts that every person may act as the service account sets
`DECKTERM_TRUSTED_TEAM=1`; each boot with that setting writes one `team.trusted_declared`
audit row and a log line. The guard does not apply under isolation (each person has their own
Unix account) or under the development/CI legacy bypass (no authorization at all). Rule:
`backend/services/team-guard.ts`.

With isolation off, the rule that administrators see and end other people's sessions but never
open them holds in DeckTerm's own screens and API only: every shell runs as the service
account, so any shell can attach to the shared tmux server and read the pipe-log transcripts.

### 5.1 Browser, WebSocket and transfer boundary

This section describes current repository behavior. It is not a certification of an
installed production service or of its reverse proxy configuration.

- `TRUSTED_ORIGINS` accepts only exact HTTP(S) origins, without a path. The server derives
  the three standard loopback origins only for local loopback mode. A public or proxy bind,
  and Cloudflare Access mode, refuse startup unless explicit trusted origins are configured.
- `web/api-client.js` adds `X-DeckTerm-Request: 1` to unsafe same-origin `/api/` calls.
  The server checks the origin before route handling and rejects cross-site or opaque-origin
  mutations without that marker. The narrowly scoped originless compatibility path is only
  for the explicit loopback legacy-development configuration.
- CORS permits only a configured trusted origin when one exists, including the marker and
  authorization headers. Security headers include a self-hosted-assets CSP: scripts are
  `self`, while styles are `self` plus the UI's existing inline-style allowance; browser
  dependencies are served from the repository's local assets, not a CDN. It also sends
  `nosniff`, same-origin referrer policy, and frame denial headers.
- WebSocket upgrades apply the trusted-origin rule before terminal authorization. An
  originless upgrade needs either the explicit local compatibility condition or a Bearer
  credential. A Bearer credential is not trusted by syntax alone: when supplied, it is
  verified as a Cloudflare Access JWT using the configured team and audience; required
  Access mode rejects a missing or invalid token.
- A browser cannot read why an upgrade was refused, so the page may send one `POST` to the
  terminal socket's own URL after repeated failed connects. A refused upgrade itself answers with
  its status and a short plain text; the reason is in the answer to that `POST`. It passes the
  same origin rule and the same checks as the upgrade and answers the refusal's status and reason as JSON (`{ ok:
  true }` when the upgrade would pass). Like an upgrade it may record a missing session row and,
  once the caller has passed the attach decision (and, under per-user isolation, came with a
  sign-in that DeckTerm checked itself), bring a recorded session back into memory; it
  waits at most 2.5 seconds for that, an upgrade at most 8. Permission is asked again after that
  wait. After the last check it stops: it never opens a socket, writes no allow row and does not
  cancel a scheduled close. Its deny rows carry `{ "check": true }`. It tells the caller
  nothing the upgrade's own status did not.
- File uploads are limited to 25 MiB plus 64 KiB multipart overhead; clipboard images to
  10 MiB plus that overhead. The server counts actual request bytes before parsing a form,
  including chunked requests, and cancels an upload after 30 seconds without a byte, at its
  route's total (6 minutes for an image, 15 for a file; `backend/services/transfers.ts`
  explains why), or on client abort. Bun's own idle rule (`idleTimeout`, 10 seconds by
  default and not set) would drop an upload whose body pauses that long before DeckTerm can
  answer, so the two upload routes give their request 35 seconds instead. An upload's route
  makes every check that needs no body (the folder's grant, the path and `onExists`, the
  clipboard writer, the content type) before any byte of the body is read, so a refused upload
  is answered at once and holds neither memory nor its transfer slot; a declared length over
  the limit is refused even before those checks. The same checks run again once the body has
  arrived and the form is parsed and checked, right before the change is recorded and written,
  and the write uses that second answer, so a grant taken away, a person disabled or a folder
  replaced while a slow body arrives is noticed. Without per-user isolation the few steps
  between that answer and the write remain a window in which a folder replaced by a link is
  written through; only isolation closes it. The 35
  seconds are set before the route's checks (they can be slow under per-user isolation), which
  is harmless because a refusal is answered as soon as they are done; DeckTerm's own 408 still
  ends a silent body after 30 seconds, and the 35 seconds are only Bun's limit behind it. Every other request keeps Bun's 10
  seconds, except a few listed slow reads (`backend/services/slow-answers.ts`), which get
  theirs after their checks pass, right before their first slow call; the company sign-in
  callback gets its limit once the login transaction is proven, before the person is known. The
  shared transfer budget admits at most two transfers per actor and eight globally; downloads
  hold their slot through EOF, cancellation, or error. Brokered file upload remains capped at
  the 2 MiB editor-file limit.

## 6. Fail-closed rules

Security-relevant configuration fails **closed**:

- Isolation on and no active link to a Unix account (or an identity that is not verified by
  DeckTerm, such as the tunnel's header) ⇒ terminals and file, git and search operations are
  refused; never a fall-back to the service account.
- No verifiable identity outside development ⇒ 401 before any route logic. A configuration
  with no sign-in source at all refuses to start.
- No owner yet ⇒ capability checks deny with `bootstrap_required`.
- The root helper's validation fails (uid floor, folder, request kind, session id shape) ⇒
  nothing is started; the error is audited and the operation is not retried as anyone else.
- A linked account that changed or stopped meeting the rules at use time (uid reused, account
  renamed or removed, group change) ⇒ the link is suspended, the request refused and audited.
- A linked account that could not be checked (the system's account lookup failed, or gave no
  answer within 3 seconds) ⇒ only that request is refused, with 503 `os_account_unchecked`, and
  audited; the link and the running sessions stay as they are. A lookup that gave no answer in
  time is not started again for 10 seconds; an answer is never remembered, so every request
  checks the live account. Connecting to an open terminal answers 503 `session_unavailable` for
  it instead, and writes a log line and no audit row.
- `cloudflare-tunnel` mode outside development on an address that is not loopback without
  `DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS=1` ⇒ refuses to start.
- Isolation on with no owner, unreviewed admins, unreviewed wildcard grants, the legacy bypass,
  no-new-privileges, a missing root helper or one whose protocol does not fit ⇒ refuses to start.
  `scripts/isolation-on.sh`, the command that switches isolation on, runs the same checks with
  the same code first and writes nothing when one fails (install guide, section 7, step 4). It
  also reads the running service's own no-new-privileges flag and refuses when it cannot, and it
  is stricter than start-up where it cannot see a setting: a unit that does not list the settings
  file, another `EnvironmentFile=` of the unit, a non-empty `UnsetEnvironment=`, a variable of
  the account's systemd environment that the start-up check reads (or any `DECKTERM_` one) and
  that neither the unit nor the settings file sets, a `DECKTERM_STATE_DIR` that is not an
  absolute path, and `DECKTERM_LEGACY_NO_BOOTSTRAP=1` each refuse. It refuses to write when it
  sees that the settings file changed while it checked; a change in the last instant before its
  own write can still be lost.
- Public, proxy or Cloudflare Access mode with no explicit `TRUSTED_ORIGINS` ⇒ refuses to
  start. Local loopback mode derives only loopback browser origins; it is not a public CORS
  default.
- Not built, only designed (`docs/plans/2026-12-12-audit-trail-design.md`): a start-up refusal
  when isolation is on and no copy of the audit trail's hash chain is kept outside the database,
  and a refusal to prune audit rows that were not exported first. No code checks for an audit
  anchor at start-up today, and retention never deletes audit rows (§7.3).

## 7. Auditability

DeckTerm writes one **audit row** into its database (the `audit_events` table) for each
security-relevant decision and for each change a person makes to files, git or sessions through
DeckTerm. A row holds: when (`created_at`, UTC), who (`actor_user_id`, the person's id; empty
when nobody was signed in), what (`action`), on what (`resource_type` and `resource_id`),
allowed or refused (`decision`), why (`reason`, a fixed code), and a small JSON object of
details (`data_json`). Reading a file, a git status or a folder listing writes no row of its
own; the gate rows below record that the person was allowed into the folder.

### 7.1 Who reads and exports it

The owner and administrators, in Settings, **Audit trail**, or through the API (both use the
same gate as the people routes, `requireRole` in `backend/server.ts`; a member gets the same
refusal, `missing_role`, and the refusal is itself audited as `audit.read` or `audit.export`):

- `GET /api/audit`: the rows newest first, 50 per page by default and at most 200, with a cursor
  for the next page and filters for a time range (`from` inclusive, `to` exclusive), person,
  action (an action ending in `.`, such as `git.`, matches every action that starts with
  it), decision and resource. Each row comes with the person's display name beside the id.
  Reading writes no row, so paging through the trail does not grow it.
- `GET /api/audit/export?format=csv` or `format=jsonl`: the same filter as a download, CSV
  for a spreadsheet (a value that starts with `=`, `+`, `-` or `@`, also after leading white
  space or control characters, or that starts with a tab, carriage return or line feed, gets a
  leading apostrophe, so a spreadsheet shows it as text and never runs it) or JSON Lines for
  tools (one row per line). One export at a time per person and two for the whole server; a
  further request gets 429 `export_busy` and writes no row. A HEAD request for the export takes no slot and writes no row; it answers the export's headers without the row count. At most 50,000 rows per export; the answer's headers say
  how many rows it holds (`X-DeckTerm-Audit-Rows`), the limit (`X-DeckTerm-Audit-Limit`) and
  whether the limit left older rows out (`X-DeckTerm-Audit-Limit-Reached: 1`). Each export
  writes one `audit.export` row: who, the range and filter, the format and how many rows. The
  export covers the rows that existed when it started, so its own row is not in it.

Code: `backend/services/audit-trail.ts` (reader), `web/audit-trail.js` (screen). Design and the
next steps (how long rows are kept, tamper evidence): `docs/plans/2026-12-12-audit-trail-design.md`.

### 7.2 What the trail records

The action names in use, grouped. "Change rows" (marked \*) were added by the audit slice of
12 December 2026. Their details are fixed words, counts and ids of registered folders only
(the destination folder of a move between folders, say), checked at run time before the row is
written; never a path, a file's content, a commit message, a branch or remote name.

**A change row is written before the change.** If it cannot be written (a locked or broken
database), the change is not made and the request is answered 503 `audit_unavailable`: "The
change was not made because it could not be recorded. Try again." Its reason is `change`
(shown as "Change made"). If the change then fails, a second row for the same action with the
reason `change_failed` ("Change failed") follows it, tried up to five times 200 ms apart; if
every try fails, the server logs `[audit] could not record that <action> failed after 5 tries`
and answers the change's own error. So a `change` row without a
`change_failed` row after it means the change was made (see §7.3 for the one case it cannot
tell).

| Area | Actions | Allow and deny? |
| --- | --- | --- |
| Folder and terminal gates | `root.use`, `terminal.create`, `terminal.attach`, `terminal.write`, `terminal.manage`, `terminal.end`, `file.access`, `surface.access` | Both. An allow names why: `role_bundle` (owner or administrator), `scoped_grant` (a grant to this person on this folder; added 12 December 2026), `owner` (their own terminal), `granted`, `role_end`, `edge_trusted_tunnel`. |
| Terminals | `terminal.resume`, `terminal.revoked`, `terminal.operator_attach`, `tmux_server.stop`, `session.reconcile_adopted`, `session.reconcile_denied` | As each happens. |
| Files | `file.write` (editor save), `file.trash`, `file.trash.restore`, `file.trash.purge`, `files.replace`, `files.search`, `files.tree`, `clipboard.write`, `file.upload`\*, `file.mkdir`\*, `file.rename`\* | A change row (\*) is written before the change (`change`), with a `change_failed` row when it then fails; the older rows are written after the change. `files.replace`, `files.search` and `files.tree` also record their own refusals, `clipboard.write` records refusals only; the folder gate records the rest. |
| Git | `merge.resolve`, `git.stage`\*, `git.unstage`\*, `git.commit`\*, `git.checkout`\*, `git.branch`\*, `git.stash`\*, `git.discard`\*, `git.push`\*, `git.pull`\*, `git.fetch`\* | A change row before the change (`change`), a `change_failed` row when it then fails; the folder gate records refusals. |
| People and access | `users.list`, `users.create`, `users.update`, `users.review`, `grants.list`, `grants.create`, `grants.revoke`, `grants.review`, `sessions.list`, `os_mapping.list`, `os_mapping.create`, `os_mapping.suspend`, `os_mapping.reactivate`, `os_mapping.delete`, `root.provision`, `root.provision_skipped`, `root.revoke` | Both. |
| Sign-in and the owner | `auth.signin`, `auth.signin.suppressed`, `auth.signout`, `auth.sessions.revoke`, `bootstrap.admin.create`, `bootstrap.admin.create.suppressed` | Both. Refusals held back in a burst are counted in one `.suppressed` row. `auth.signin.evicted` is kept only in old rows: earlier releases wrote it when a new sign-in pushed sign-ins in progress out of a full table, which no longer exists (a sign-in in progress now lives in an encrypted cookie in the person's browser). |
| A turned-off account | `account.refused` | Refusals only, at a limited pace (below). |
| Setup and the server | `onboarding.apply`, `onboarding.remediate`, `team.trusted_declared`, `policy.admin_see_and_end`, `multiuser.gate`, `broker.version`, `retention.prune` | As each happens. |
| Tasks and push | `task.create`, `task.start`, `task.judge`, `task.run-checks`, `task.message`, `task.delete`, `push.subscribe`, `push.unsubscribe` | A task's refusals; a task that starts an agent records its terminal as `terminal.create`. `task.run-checks`, `task.message` and `push.subscribe` both (a subscription on a host that is no push service is a deny row with the host); `push.unsubscribe` allow. |
| The trail itself | `audit.read` (refusals only), `audit.export` | Refusals, and one allow row per export. |

`actor_user_id` is the person's id also where the sign-in has an id of its own; only a login that
belongs to no person, or whose identity is in conflict, is named by the login's id. Rows of
search, replace, the file list, the editor's save, folder access, resolved conflicts and isolation
refusals written by earlier releases can hold the login's id of an invited person.

A request of a person whose account is turned off is refused in front of every route and leaves an
`account.refused` row (resource type `route`). Its resource id is the route's pattern, such as
`POST /api/terminals/:id/resize`, never the address that was asked for; the value of the first
parameter in the address (an id or a name) stands in the details, at most 128 characters of it, and an
address without a route is recorded as `/api/ (no such route)`. A refused change has one row per person and route in 10 minutes; all refused
reads of a person share one row an hour. `suppressed` in the details counts the refusals since the
row before. Refused tries of such a person to open a terminal share one `terminal.attach` row in 10
minutes, with the same `suppressed`. The pace is kept in memory and forgotten at a restart. The
audit page calls the action "Use a turned-off account".

A new terminal that is refused after it has started leaves two rows: the refusal with its reason,
and `os_mapping_postcheck` for the terminal that was taken down, whose details name that reason
as `recheck`.

An end of a session that fails leaves two rows as well: the `terminal.end` row of the permission check, and a second
`terminal.end` row with the reason `change_failed`, whose details name the cause (`detail`) and whose session it is. A
successful end adds no second row. The timers that end closed, idle and detached sessions, and the end of a linked
view that is no longer connected (`linked-view`), have no permission check: they write one `change_failed` row for the
first failure of a session, naming the timer (`by`), and none for the tries that follow. This row is tried once; if it
cannot be written, the server logs `[sessions] audit write failed for <id>`.

A linked view that is refused after its client has started leaves a `terminal.create` deny row with the reason, and
its details name the terminal it was opened from (`linkedViewOf`). A session that a start under isolation found still
running after its terminal had ended (§9.4) gets one `terminal.end` allow row with the reason `session_left_behind`.
That row names the session's person, although DeckTerm stopped the session by itself.

Not recorded: a person's own display settings (`PUT /api/settings`), a task's status change
(edit, pause, reset), a terminal resize beyond its `terminal.write` gate row, a download (its
folder gate row only), and anything a person does inside a shell. A shell is a program the person
runs; DeckTerm records that the terminal was opened, attached and ended, not the commands typed
in it.

### 7.3 What the trail does not prove

- **It is not tamper-evident yet.** The rows live in the same SQLite file as everything else, so
  anyone who can write that file (root, the service account, and without per-user isolation any
  shell DeckTerm starts) can change or delete rows and nothing would show it. A hash chain with
  a copy outside the database is designed, not built (design note above).
- **It is kept for ever.** Nothing deletes audit rows today; how long to keep them, and recording
  a prune in the trail itself, is designed, not built.
- **It records DeckTerm's decisions, not what a shell did.** Commands typed in a terminal, and
  files a shell changes, are not in it.
- **Ids, not proofs of identity.** `actor_user_id` is the id DeckTerm resolved for the request.
  It is as strong as the sign-in mode (§5): in `cloudflare-tunnel` mode it is a header nobody
  verified.
- **No request metadata.** A row has no client address, browser or request id.
- **A change row says the change was started, not that it finished.** It is written before the
  change. When the change fails, a `change_failed` row follows; when the server stops in the
  middle of a change (a crash, a kill), neither the outcome nor a `change_failed` row is
  recorded, so a lone `change` row means "made, or interrupted".
- **A failure row can be missing.** When the database cannot be written for about a second right
  after a change failed (five tries, 200 ms apart), the `change_failed` row is missing, the lone
  `change` row over-states what happened, and the service's journal has the line
  `[audit] could not record that <action> failed after 5 tries`. The trail errs on the side of
  showing a change that was not made, never on the side of hiding one that was.

## 8. Residual risks and honest limitations

- The server can read and inject into any terminal (§2). Mitigation is operational: harden the
  host, restrict admin access, review the audit trail (Settings, Audit trail, or its export, §7.1).
- SQLite is the trust store; an attacker with the service account's file access can alter
  grants and audit rows. Detection through a hash chain kept outside the database is designed
  (§7.3), not built; until then nothing detects it.
- `cloudflare-tunnel` mode's header trust is a documented single-person convenience; the doctor
  warns when its loopback precondition is violated. It does not hold against another account or
  program on the same server, which can write the header itself. A request with no header is
  refused (401), which stops a visitor who sends none and nobody who writes one
  (`docs/plans/2026-12-17-security-scan-findings.md`).
- Without per-user isolation everyone DeckTerm serves can read its state folder (the database,
  the setup token file, backups, transcripts) and its settings file and key files, wherever the
  administrator put them. The file and search routes refuse the state folder (§3), which stops
  one request from fetching the database, and the git routes refuse a repository whose work
  tree holds it unless the repository ignores it. A terminal reads the folder with one command.
  A person with Files can write a repository's configuration, and that configuration decides
  what git reads and runs, so a repository set up on purpose still gets at it. The settings
  file and the key files are not covered by that rule. Only isolation keeps people out.
- Recordings and transcripts must be treated as sensitive, with their own retention.
- **A turned-off account** (`docs/plans/2026-12-26-turned-off-account.md`):
  - With Cloudflare Access or the tunnel sign-in, a turned-off person who still passes the sign-in
    in front of DeckTerm can load the page's public files, the health answer and the status answer.
    The status answer holds their own id and role, the fact that the account is off, and general
    facts about the server, but no folder. With company sign-in only the health answer and the
    sign-in pages with their files stay open.
  - The early answer looks at the start of a request. A request that is already under way when the
    person is turned off is stopped only by the checks right before its side effect.
  - Refusals are recorded at a limited pace, which is forgotten at a restart (§7.2). The last ones of
    a burst are counted only when another one follows.
  - To find the person, the early answer opens the database for every `/api` request that carries an
    identity, except on the open addresses, so with a broken database light routes such as
    `GET /api/stats` answer 500 as well.
- `GET /api/stats` (the processor, memory and disk figures of the toolbar) does not look at an
  identity conflict; the sign-in in front of it is its protection.
- A signed-in person who knows the id of somebody else's session can tell an active session (403)
  from one that has ended or never existed (404).
- A session that takes longer than 8 seconds to come back is answered 503 once or more while the
  attempt goes on, and the page tries again, once or twice after 3 seconds and then with 30 seconds
  between such tries. Bun's own 10-second limit does not end an upgrade (seen with Bun 1.4.5: still
  waiting after 20 seconds); DeckTerm's 8 seconds do.

### 8.1 Files, git and execution under isolation

Filesystem, editor, upload and download, browse, search, replace and **local** git all run as
the person's own account under isolation, or are refused:

- **Filesystem containment is fd-based** in a root-installed file helper: every operation
  resolves beneath the granted folder with
  `openat2(RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS)` (or an `O_NOFOLLOW` walk
  one name at a time), and writes are atomic and checked for owner, link count and mode. The
  server's own path check is policy only, never the boundary.
- **Git is a hardened execution surface, and its guarantee is isolation between user ids, not
  confinement inside the granted folder.** The root helper runs git with global and system
  configuration, pager, fsmonitor, hooks, external diff and textconv switched off, also for
  the diff of a submodule (`diff.submodule` stays at `short`), with no program for checking
  signatures in any call that only reads (a commit keeps the person's own), with no fetch in
  such a call either (`GIT_NO_LAZY_FETCH=1`: in a repository that was cloned only in part, a
  read that needs a missing object fails, and git in a terminal fetches it; the full promise
  needs a git that knows this variable, and an older one starts its own `git fetch`, which
  `GIT_ALLOW_PROTOCOL` with a name that is no protocol, `help.autocorrect=0` and an empty
  `fetch.bundleURI` keep from starting a transport program and from calling an address), and
  the repository search capped at the granted folder's parent (`GIT_CEILING_DIRECTORIES`),
  and rebuilds every argument list from a fixed schema (no `-c`, `--exec`, `--no-index` or pathspec magic). But changing into a folder is not a chroot: a determined repository configuration
  could still reach paths the _person's own account_ can read outside the granted folder. The
  hard boundary is that Alice's account cannot reach Bob's files.
- **Concurrency is capped** per person and for the whole server (`DECKTERM_ISOLATION_PER_UID_CAP`,
  `DECKTERM_ISOLATION_GLOBAL_CAP`; more answer `429`), so file, git and search requests cannot
  flood `sudo` and `systemd-run`.
- A newly linked person is given their **own home folder** as a folder they may use, when it
  passes the checks (a real folder, not a link, owned by them, not writable by group or others,
  not a shared or system path). That grant is **revoked when the link is removed**, so a later
  link to a different account cannot inherit the old home. If an administrator deletes the Unix
  account before removing the DeckTerm link, the grant may linger; the resolver still refuses the
  person, because the link no longer matches the account.
- What is unavailable under isolation is listed in §9.5.

### 8.2 Reversible file delete

The current source implements a same-root Trash for `DELETE /api/files`; it does not turn
filesystem deletion into a general recovery service.

- A Trash row is bound immutably to the canonical actor, authorized root, execution kind, Unix
  uid/gid/user, and source file identity. The item move, restore, and purge paths re-check that
  binding and file identity. Restore refuses an existing destination; general file APIs reserve
  `.deckterm-trash`, so it cannot be addressed as ordinary workspace content.
- The directory is created and revalidated as mode `0700` and owned by the bound uid. This is
  deliberate: if two mapped Unix users share one writable root, the first owner's private Trash
  cannot be used by the second uid. The second operation fails closed with its source unchanged;
  there is no permanent-delete fallback and no cross-user Trash visibility.
- Expired items are purged only in a bounded batch following a later authenticated delete, upload
  with "replace", "keep mine" save or replace across files.
  Explicit restore and purge actions retain the actor/root/mapping binding and audit the item id,
  not a filesystem path.
- Four other writers use the same Trash so that no content is lost without the person choosing
  it (audit item R6): an upload with `onExists=replace`, an editor save with
  `diskVersionToTrash` ("keep mine"), replace across files, and its Undo
  (`POST /api/files/replace/undo`). An upload onto a taken name without a choice is refused;
  `onExists=keep_both` creates a free numbered name without replacing anything. All four put new
  content where a file is in one way (`swapThroughTrash`, `backend/services/file-trash.ts`):
  move whatever is at the path into the Trash (one rename), check the thing that was moved (a
  regular file for the upload; the time, size and (when the page sends `expectedSha256`) the
  SHA-256 of the exact bytes the person was shown for "keep mine"; the SHA-256 the preview read for replace; the SHA-256 the replace wrote for Undo), put it back
  without replacing anything when the check fails (it stays in the Trash if something new has the
  name), and otherwise create the new content with an exclusive create that never replaces an
  entry. A file written by somebody else at any moment is therefore either refused and kept, or
  kept with the earlier version in the Trash; nothing is overwritten. **The path is absent for an
  instant between the move and the create**: that is the price of never overwriting. Undo also
  checks the earlier version's SHA-256 before it is put back. Every answer after a move names the
  Trash item (`trashItemId`); answers carry fixed reasons and sentences, never an internal error
  text. A successful swap or Undo purges nothing: what it moved stays in the Trash until its
  normal expiry (7 days for items of a replace and its Undo, the Trash's own time for the
  others). Earlier versions kept by a replace expire after 7 days, and only the latest 20 open
  replaces per person and root keep theirs (items of files already put back are not counted and
  live until their expiry); the bound is a count, not bytes (disk limits belong
  to audit item S11). Without per-user isolation the exclusive create (`createExclusive` in the
  file executor) works on the path the route resolved inside the granted root, like every other
  legacy file write: a folder above it swapped for a link by a concurrent writer is not a
  boundary in that mode, because every person's terminal already runs as the service account
  there. Under per-user isolation all of this runs as the person through the root helper, as the
  Trash does.
- What remains: a program that keeps a file open across a replace writes into the moved file,
  which is in the Trash; nothing it writes is deleted before that item expires, but it is not at
  the path. When such a program overwrites the earlier version inside the Trash after a replace,
  Undo refuses that file (`copy_changed`) and both versions are in the Trash for the person to
  choose from. This is how every tool that replaces a file by renaming behaves; the Trash makes it
  recoverable.
- Trash under per-user isolation relies on operations of the root helper's file part (identity,
  exact move, exact delete). The root helper is installed by root outside the release (§9.6); a
  release does not install or upgrade it. Do not infer Trash under isolation from behaviour with
  isolation off.

### 8.3 Terminal output is untrusted

What a program prints reaches DeckTerm as bytes, and anyone can put bytes there: a colleague's
file shown with `cat`, a tool printing what a web page said, an agent quoting untrusted text.
So DeckTerm treats everything in terminal output (its own shell markers `ESC ] 9 ; 9 ; deckterm
; …`, the notification escapes OSC 9, 777 and 99, progress OSC 9;4, the window title OSC 0/2,
the agent's own status report OSC 7501, links, OSC 7 and OSC 52, and the screen text the agent
status rules read) as the program's
claim. A status is the program's claim: the page may show it, never act on it.

Output may change only what is shown, as text, within a cap:

- the command and agent badges of its own terminal (running, exit code, agent name, thinking or
  responding, the status working, blocked or idle) and the one-tap Resume offer of its own
  session row, which acts only when the person taps it and is checked again by the server;
- the attention mark, toast and browser notification of its own session: the program's text is
  shown as text under the session's name and DeckTerm's own wording, with control and
  direction characters removed and at most 200 characters; one new mark per 2 s per terminal
  unless it ranks higher;
- a push to the person's phone, whose text is always DeckTerm's fixed wording, never the
  output: at most one "needs your input" per 10 s and one "finished" per 5 s per terminal;
- the progress bar (a known state, 0 to 100 %), the tool list (at most 20 a second, the last 50
  kept), the port badge (numbers from 1 to 65535, shown as text, never a link), and the signal
  that makes open pages refresh the session list (at most one per 500 ms per person);
- in the raw backend only (not the tmux one that servers run), the folder label of its own
  terminal and the page's list of recent folders through OSC 7; opening one of those is a
  click, checked by the server. Files and Git follow only the folder the server reads from
  tmux, and only inside the allowed roots.

A printed fake OSC 7501 status report (`cat` of a file that holds one is enough, while Codex runs
in that terminal) can flip the agent's badge and cause a "needs your input" or "finished"
notification, as printed screen text already can; it cannot hide a prompt the screen rules see, and
it never reaches the agent-done check, the Resume record or the terminal's input. DeckTerm never
answers the report's probe, so printed text cannot make it type a reply
(`docs/plans/2026-12-12-agent-reported-status-design.md`).

Output may never, by itself: type into any terminal, start, stop or end a session, start,
advance or end a task step, change a file, a grant or a setting, or raise anything for another person: session lists,
toasts and pushes follow only the person's own sessions.
The reply chips are DeckTerm's fixed list and send only on a tap. One edge used to act: the
agent-done marker ended a supervised task's judge step. The server now passes it on only after
it has checked that no process of that agent still runs in the terminal; a forged marker
printed while the agent runs is dropped (`backend/services/agent-done-gate.ts`). The same check,
and only it, removes the session's one-tap Resume record: a done marker printed while the agent
runs, or a done marker for another agent, leaves the record in place (the start marker still
records, as before). When the check drops a real end (a helper process of the agent outlives
both looks, or the process list cannot be read), the record stays, so after a later crash the
page can offer to resume an agent that had finished: the safe direction, an offer the person can
ignore. Database writes caused by markers are bounded too: at most one stored state
row per second per terminal, and one agent-row write at a time per terminal, for the newest
marker only.

On the terminal socket the page reads a text frame that is one JSON object as a message of the
server, and every other frame as output. The server therefore never sends output as such a frame:
output that is, apart from white space, one JSON object goes out as two frames, cut after its
opening brace (`backend/services/socket-output-flow.ts`). The terminal shows the same text, and a
printed line such as `{"type":"exit"}` stays a line of text. This holds for live output and for
what a page gets again after a reconnect.

Two effects act on a person's click, or without one, by design:

- A plain `https://` address in the output opens in a new tab on a click, without a question;
  an OSC 8 link first shows its real address in a confirmation.
- OSC 52 (a program's copy, also from a tmux inside a DeckTerm terminal, because DeckTerm runs
  tmux with `set-clipboard on`) writes the browser clipboard without a click, within these rules
  (`web/terminal-clipboard.js`, design `docs/plans/2026-12-12-terminal-clipboard-design.md`):
  only from the terminal the person is looking at (the active terminal of a visible page), never
  from output replayed after a reconnect, at most one copy a second per terminal (the same text
  arriving again inside that second is the one copy, dropped without a notice), at most 200 KB,
  never an empty copy, and only while the setting "Let programs copy to the clipboard" is on (the
  default). Each copy shows a notice naming the terminal and the number of characters; a copy
  refused from another terminal shows at most one quiet notice per terminal per minute, and every
  refusal is counted. A program in the terminal in view can still replace the clipboard: copying
  from a nested tmux or a remote shell depends on it, and the setting turns it off. A replay that ends inside an
  OSC 52 sequence can be completed by live output after the replay: that is a copy by the
  program the person is looking at, under every rule above.
- A program can never read the clipboard: the page answers no OSC 52 read request, and no tmux
  DeckTerm starts answers one with its paste buffer (DeckTerm's own and, under per-user
  isolation, the root helper's): a tmux that has the `get-clipboard` option runs with it off; a
  tmux without it cannot refuse a read, so it runs with `set-clipboard external` (then tmux
  takes no program's copy either, and a copy made in a tmux inside a terminal no longer reaches
  the browser; start-up and the doctors say so and name `scripts/build-tmux.sh`). The choice
  follows what the running tmux reports, not its version. Under isolation it needs the root
  helper of this release.

The terminal area itself is the program's: it can draw anything there, including text that
looks like DeckTerm. Tests with crafted output: `backend/untrusted-output.test.ts` (a real
terminal of a real server), `backend/untrusted-output-pace.test.ts` (pushes, database writes,
the agent-done check), `backend/services/socket-output-flow.test.ts` and a tmux case in `backend/attach-exit-liveness.test.ts`
(output that looks like a message of the server), `web/untrusted-output.test.js` (the page shows it as text), `web/terminal-clipboard.test.js` (the clipboard rules), and the
parser tests in `backend/telemetry.test.ts` and `web/live-cwd.test.js`.

### 8.4 Services of the host

With `DECKTERM_HOST_SERVICES=act` a button in DeckTerm can start and stop a model service of the host. DeckTerm has no
rights of its own for that. It talks to a helper that root runs, over a unix socket, and before every request it checks
that the socket belongs to root. The helper takes a verb, the name of a service it knows and the id of a look, never a
command, a path or an image. It decides by its own conditions, again at the moment of the action.

- Reading needs the same right as the Monitor. A look and an action need an enabled owner or administrator who signed in.
  A mode that lets people in without asking for their role (a development instance, the tunnel for one person) gives no
  such right by itself: only the role of the person who signed in counts, and who has no login has none.
- A look is bound to the person who asked for it, and is good for one minute and one action.
- At most 10 looks and 4 actions a minute per person, 30 and 8 in all.
- Audit: `host.service.start`, `.stop` and `.restart` get a row before anything is sent and a second one with the outcome;
  a refused read or look gets one as `host.service.read` or `host.service.preview`. The rows hold ids, card positions and words
  of fixed lists, never the host's free text.
- Whoever may connect to the socket can ask the helper without DeckTerm, and so without DeckTerm's audit row. The host
  gives that right to DeckTerm's account alone; terminals of that account have it too. What holds for them are the
  helper's own checks and its own record. Where several people work under that account, leave `act` off.

## 9. Per-user isolation

### 9.1 What it does and does not do

With `DECKTERM_OS_ISOLATION=1` every person's terminals, file operations, git and search run
as that person's own Unix account, started by the root helper inside systemd units that belong
to that account. A person can reach only what their own account can reach, so the Unix
permissions of each home and shared folder are the wall between people. It does **not**
protect anyone from the DeckTerm server process (§2), from root or the service account, or from
the person's own programs; it does not limit what a person's own account can read outside the
folders DeckTerm gave them (§8.1); and it does not survive a reboot of the machine (§9.4). How
much memory, CPU time and processes one person may take is bounded per person (§9.8). The
administrator keeps groups and shared folders in line with the grants: give shared project
folders a group of their own, and never make a home writable by its group. The checklist, and the
Setup doctor lines that show where grants and permissions disagree, are in
`docs/install-dedicated-server.md`, section 7, "Before the first colleague".

### 9.2 Account statuses

- **A person in DeckTerm** is `active` or `disabled`, with the role `owner`, `admin` or
  `member`. Disabling a person ends their sign-ins, terminals and connections; under isolation
  it also stops their tmux server. Turning a person on again counts as adding a person (§5).
- **The link to a Unix account** (shown in Settings → Users as "Unix account") is one of:
  - **none**: under isolation the person can sign in, but every terminal and file request is
    refused until the owner links an account;
  - **active**: requests run as that account;
  - **suspended**: requests are refused until the owner presses Reactivate. A link is suspended
    by the owner (Suspend), when the account changed on the server since it was linked (removed,
    or its user or group number changed), when the account no longer meets the rules (the
    refusal names the rule), or while a removal could not finish (Remove link again retries).
    A lookup that fails never suspends a link, and a link is neither made nor reactivated for an
    account that could not be checked (503 `account_unchecked`).
- **The rules an account must meet to be linked**: user id at least `DECKTERM_MIN_UID` (default
  1000) and not 0; primary group not 0; not the service account and not a member of its primary
  group; a member of `DECKTERM_OS_USERS_GROUP` (default `deckterm-users`); not a member of root's
  group, `sudo`, `wheel`, `admin` or a group in `DECKTERM_PRIVILEGED_GIDS`; a login shell; and
  unable to write DeckTerm's state folder, the root helper or its configuration. The same rules
  are checked when the link is made, at use, and by the root helper itself. One account belongs
  to one person: linking a person who already has another account answers `mapping_exists`, and
  an account held by someone else `account_held`.
- **Removing a link** is allowed only when that person's DeckTerm sessions are proven stopped and
  the root helper finds no process on the machine running as that account at that moment,
  including one the person started outside DeckTerm with the system's own tools. Otherwise the
  removal answers `account_has_processes` (or `account_idle_unproven` when the root helper could
  not tell, for example because it is older than this release), and the link stays blocked until
  an administrator ends those processes (for example `loginctl terminate-user <account>` as root).
  This is one look at one moment, not a proof: a chain of short-lived processes can slip past it,
  and it cannot see jobs scheduled for later (cron, at, timers of the person's own service
  manager) or files the person left behind (shell start-up files, keys). So an account one person
  has used is never given to another person: make a new account for the new person, and lock or
  remove the old one with the system's own tools. The removal does not wait for the account
  lookup: the home folders recorded for the link are revoked, and the server's log says when the
  account's home could not be looked up, because a folder given outside that record may then be
  left to the person.

### 9.3 Taking access away

Disabling a person, suspending or removing their link, and an account found changed first close
every page the person has open, on their own terminals and on other people's, before any session is
asked to stop. Then they end every active session of that person, also those nobody has open, and
under isolation ask the root helper to stop that person's tmux server unit. A session row ends only
after the stop is proven; when a stop cannot be proven, the row stays active, the person stays
blocked, and an audit row and a log line say so. Disable and suspend still answer 200, and the
answer's field `revocation` says whether every stop is proven (`stopped`), how many sessions are
recorded as active (`keptSessions`) and who tries again (`retry`); Settings, Users shows a warning.
Removing a link waits for the stop and keeps the link suspended until it is proven.

While a person's access is being taken away, none of their sessions is opened again, with and
without isolation: a page that reconnects is answered at once, with 403 for a disabled person and 503
`session_unavailable` for one whose link is being suspended. A disabled person is refused every `/api`
route but the open ones (§3), the list of their terminals included, and asking opens no session again.
They get 403 `user_disabled` for every terminal id, known or not, and nothing is looked up or brought
back for it.

Without isolation the person's sessions run in DeckTerm's own tmux server, and each one is stopped
there and its row ended on proof. What a disabled person still has running after that is tried again
by the server itself, after 1 minute, 5 minutes and then every 15 minutes, until it has ended or the
person is enabled again (`retry` is `automatic`), and it is not opened again meanwhile, also not at
a start. In every other case `retry` is `manual`: somebody has to send the request again. Without isolation a kept
session gets one `terminal.revoked` deny row per request, with the reason `session_stop_failed` (or
`session_record_failed` when it stopped but that could not be recorded) and the cause in `detail`;
the server's own tries add no row until the session has ended, which writes an allow row.

Under isolation neither an End nor a timer ends a session of a disabled person: only the stop of all their programs
does, because the end of one session proves less. An End of one of them asks nobody, changes nothing and answers 503
`session_stop_failed` with the detail `revocation_unproven`, whatever kind of session it is and also after a restart; the
timers leave it alone. The same holds for a session in the person's own tmux server whose row was kept because the stop
was not proven. "Disable again" in Settings, Users (or `PATCH /api/users/:id` with `{"disabled":true}`) repeats the stop.

Under isolation DeckTerm can also find by itself, at a start or when somebody who may open a recorded session asks for
it, that the person is disabled, their link is suspended or their account has changed. When somebody connects to an open
terminal it looks the account up as well, and finds one that has changed or stopped meeting the rules. It then takes the
access away once for all of their sessions. When that stop is not proven, the rows stay active, and while the access is
still taken away only a repeated request or the next start tries again: a page or a list that asks for such a session
asks nobody and writes nothing. A stop that DeckTerm started by itself looks again once it is its turn on the account: when the person is
enabled and their active link names the same account, it stops nothing and ends no row. An administrator's request is
always carried out.

A linked view is checked again once its client has started. When its person was disabled meanwhile, their active link
no longer names the same account, or their access is being taken away, the view is refused, only its own client is
taken down, and the terminal it was opened from goes on.

An End of anyone's session is asked as the account the session was started as, and only while the active link of the
person whose session it is names that account. The link is read again after the stop: when it was suspended, removed or
changed in the meantime, the answer given as the old account does not count, the row stays active and the End answers
503 with the detail `account_unavailable`, unless taking the access away has ended the row by then.

### 9.4 What survives a restart of DeckTerm, and what does not

Each person's tmux server runs in its own systemd unit and outlives a restart of the DeckTerm
service. At start-up DeckTerm gives a recorded session back ("adopts" it) only when all of these
hold: it was started under isolation and has the record written when it was created; the person
still exists and is not disabled; the person's link is active and is exactly the link that record
names (any re-link, even of the same account, breaks this); the Unix account still has the
recorded uid and gid and still meets the rules; the root helper proves that the tmux server on
that account's socket is the one it started and recorded; and that server lists the session under
its name with the recorded creation time. Every other session row is ended with one audit reason
(`isolation_reconcile_*`). For a session without a usable creation record, for a linked view and for
a session opened before isolation was switched on, the session is stopped first and the row ends only
when that is proven. Otherwise the row stays active, can be ended by hand, and the stop is tried again
when somebody who may open the session asks for it and at the next start.
A person's tmux server is stopped at start-up only for a revocation
reason (a disabled person, a suspended link, a changed account, which also suspends the link),
through the same path as on a running server. When the root helper gives no usable answer (a
timeout, a host with only cgroup v1) the row is left active and unattached and judged again when
it is next opened; it is never handed to anyone. A session whose account could not be checked at
start-up (the lookup failed) is left the same way. An account that the lookup shows as gone, or
with another user or group number than the link records, is acted on even when its groups could
not be looked up: the link is suspended and the sessions are ended. A session started with isolation off is never
brought back under isolation, and a session started under isolation is never looked up on
DeckTerm's own shared tmux server. Folders given as a person's home are loaded again from the
database at start-up, only when they still pass the home checks.

A linked view is never given back after a start, with and without isolation. It is judged after its person's
other sessions: while something else uses its tmux session, only the view's row ends; else the session is
stopped first, and the row ends on proof. When the stop is not proven, the server tries again by itself.

Without isolation, a start attaches the sessions that DeckTerm's own tmux server still has, except a disabled
person's. Apart from linked views it ends a row only when its session is proven missing. It does not end a
session that was started under isolation: that row stays active and the shared tmux server is asked nothing
about it.

A session can run on in a person's own tmux server although its row has ended. Under isolation each start
looks for such sessions once, after the port is open, on the server of every person who is enabled and has an
active link. It stops a session only when the root helper proves the server, the session has the name of an
ended row of that person that ran as the linked account, nothing uses it, and its creation time is the recorded
one, if one was recorded. At most 20 sessions of a person are asked to stop at one start.

When the connection to a terminal dies (its attach process is killed or exits), the session is
not ended: DeckTerm asks the person's own tmux server, ends the row only when the session is
proven gone, and otherwise attaches again (after 1, 5 and 30 seconds, then when a browser opens
it). A linked view is not attached again: it ends by the rule above.
While an end of that session runs, the exit waits for its result first. A session that cannot be
opened at the moment answers 503 `session_unavailable`, after the same permission check as an open one.
That check comes before any attempt to bring the session back, and once more after the wait for it.

What does not survive:

- **A reboot of the machine** ends every session: the systemd units and the root helper's
  records live in memory-backed `/run`. Agents can be resumed from the session list.
- Sessions that fail any of the checks above.
- A linked view, and what ran in its session when nothing else used it.
- A session ended as "mapping changed" is not given back. When the person's active link names the account
  the session ran as, the look for such sessions at a start stops it. Otherwise it keeps running,
  unreachable, in that account until a stop of that account's tmux server or a reboot.
- A session started before `PORT` or `TMUX_SESSION_NAMESPACE` was changed. Its name carries the earlier
  value. A start asks for it under the new name, finds none and ends the row, and the look for sessions
  left behind reads only names of the new value. The session keeps running, unreachable, in that account
  until a stop of that account's tmux server or a reboot. End the sessions before such a change.

Accepted limits: inside their own unit a person can replace their own tmux server or rename their
own sessions. What that server says is the person's own word and decides only that person's own
rows (a replaced server is never adopted, a renamed session is ended). The check is one moment: a
person who renames their own sessions right after it can make their own row show another of their
own sessions, as they can on a running server; it never reaches another person's row. The same
holds when DeckTerm asks whether a session still exists after its connection died: a person who
swaps their own server between the root helper's proof and the session list can make their own
session look gone. Its row then ends while the shell keeps running in their own unit, which gives
them nothing they could not do by ending the session themselves; taking a person's access away
stops their whole unit whatever the rows say.

**One isolation instance per machine.** Run only one DeckTerm with isolation on per machine: the
root helper names each person's tmux server unit by their user id
(`deckterm-tmuxsrv-<uid>.scope`), not by DeckTerm instance.

### 9.5 What is unavailable under isolation

These are refused with HTTP 403 today, and each refusal is counted and audited (the first and
every hundredth with a full audit row):

| Surface | Answer | Why |
| --- | --- | --- |
| Tasks (every `/api/tasks` route) | `os_isolation_unsupported` | Task workspaces live in the service account's state folder, which a person's account cannot write. |
| Git push, pull and fetch | `os_isolation_unsupported` | They need credential helpers and network access that the root helper's git does not offer; use them in the terminal, with your own credentials. |
| Attaching to an operator session (`POST /api/operators/:name/attach`) | `os_isolation_unsupported` | Operator sessions belong to the service account. |
| The quick-open file list (`GET /api/files/tree`) | `os_isolation_pending` | Not yet run through the root helper. |
| Any other file route without a form that runs through the root helper | `os_isolation_pending` | Refused rather than run as the service account. |

`GET /api/foundation/status` lists these surfaces for everyone (`runtime.unavailableSurfaces`, empty with
isolation off), so the page explains each one in a plain sentence, with what to use instead, before it
sends a request that would be refused.

Also different under isolation, without a 403:

- An untracked file shows in the git panel without an inline preview (the preview needs
  `git diff --no-index`, which the root helper's git refuses).
- An upload is limited to 2 MiB (the editor's file limit) instead of 25 MiB; a larger one answers 413
  with the reason `os_isolation_pending`, and the page says so before it sends anything.
- The Agents panel lists no operator sessions: they run as the service account.
- A pasted image goes into `.deckterm-clipboard/` in the person's own home, written as that
  person, instead of the service's folder.
- Search does not say how many files with secret-looking names it left out; with isolation off
  the answer carries that count.
- A search pattern that grep refuses reads as "No results"; with isolation off the answer says that
  the pattern is not valid.
- A symbolic link inside a granted folder is never followed by file operations, git or search; with
  isolation off, one that stays inside an allowed folder is. A link on the granted folder's own path
  (a folder in a home under a linked `/home`) works with the root helper of this release when only
  root or the person could have put it there; otherwise the request answers 403
  `cwd_link_untrusted` (§9.6, §9.7).

### 9.6 The root helper: install, and install again after an upgrade

The root helper is installed by root, outside any release: the installer's root step with
`--isolation` runs `scripts/broker/install-broker.sh`, which puts the programs into
`/usr/local/lib/deckterm/`, the configuration into `/etc/deckterm/broker.json`, a `sudo` rule
for the service account only into `/etc/sudoers.d/`, and creates the group `deckterm-users`.
The `sudo` rule is bound to the root helper's absolute path with `env_reset` and `!pam_session`:
sudo writes its own journal line for every call (`COMMAND=`, the record of who ran what as
root) but opens no PAM session, so the two `pam_unix(sudo:session)` lines per call are left
out. No PAM module sets anything the helper relies on: the per-person limits are systemd scope
properties (§9.8). The PAM session is off for the helper's command only, so whatever else a
site put into sudo's session stack (limits, namespaces, auditing modules) does not run for the
helper's calls; the `COMMAND=` line of every call stays. A site that needs that stack adds one
drop-in that sorts after the root step's, `Defaults!/usr/local/lib/deckterm/deckterm-broker
pam_session` (mode 0440, checked with `visudo -cf`): sudo reads `/etc/sudoers.d` in sorted
lexical order and uses the last matching `Defaults` entry. The root step never touches that
file. A server keeps its older rule until the root step runs again.
Because root runs these programs, the root step refuses unless it runs from a copy of the
release that only root can write (`docs/install-dedicated-server.md`, section 7).

An upgrade of DeckTerm does not change the root helper. After every upgrade (or, safer, right
before it) run the root step with `--isolation` again from a root-owned copy of the new release.
At every start with isolation on DeckTerm asks the root helper for its protocol version and the
hashes of its installed files:

- a protocol older than this release needs refuses the start (`broker_too_old`), naming the
  command that fixes it; a newer root helper still serves older releases;
- when the protocol fits but the installed files differ from the release's copy, DeckTerm starts,
  logs a warning that begins "[broker] warning: the installed launch broker's files differ from
  this release's copy", writes an audit row, and the Setup panel's doctor shows it.

A root helper whose installed files differ from this release's copy may refuse every file
operation in a granted folder whose own path goes through a symbolic link (§9.7), although its
protocol fits: only this release's copy opens such a folder. Installing the root helper of this
release again fixes it; until then the Setup panel's doctor names such folders (the line "granted
folder … is reached through a symbolic link") to an owner or admin, when the link is where the
service account can see it, as a linked `/home` is. The line also gives the advice for a link
another account could change (below).

### 9.7 Known limits

- **Links on the way into a folder.** Under isolation the root helper resolves a granted
  folder's own path for file operations, git and search itself, as root, before it drops to the
  person's account, one name at a time, and follows a link only when nobody but root or the
  person could have put it there or replace it: every folder from `/` down to the folder that
  holds the link belongs to root or the person and is not writable by its group or by others
  (no exception for the sticky bit or a private group), and the link itself belongs to root or
  the person. A linked `/home` made by root qualifies. A link in a shared or group-writable
  folder, or below one, or a link another account owns, is refused with 403
  `cwd_link_untrusted` and the sentence "This folder is reached through a link that another
  account could change. Ask an administrator to grant the folder by its real path." Nothing
  runs. The fix for an administrator: grant the folder by its real path, or make the folder that
  holds the link (and every folder above it) writable only by its owner. A path without a link
  is never refused by this rule, shared folders included. The folder the walk reaches is opened
  as the person by a walk from `/` that follows no link, so a link put there afterwards makes
  the request fail. Everything **below** the granted folder is opened without following any
  link, so a folder or file reached through a link inside the granted folder is refused for file
  operations, git and search. A terminal's start folder is not affected (it is resolved as before
  and bound by Unix permissions, §4). A root helper whose files differ from this release's copy
  may refuse file operations in a granted folder whose own path holds a link (§9.6).
- **Where DeckTerm resolves a link itself.** Under isolation DeckTerm resolves a link on a granted
  folder's path, when it stores the folder (the `ALLOWED_FILE_ROOTS` folders at every start, a
  person's home when their account is linked or loaded back), only if the root helper's rule
  would follow it; otherwise it keeps the folder as spelled, so the root helper refuses every
  request there (also an owner's or an administrator's) and the Setup doctor names the folder.
  Per request DeckTerm sends the stored spelling, so a link swapped in before or after a start is
  judged by the same rule.
- **A granted folder inside a folder that other accounts can rearrange.** A grant names a
  path, not one particular folder. In a parent folder that another account may write and that has
  no sticky bit, that account can rename the entries, yours included: it can put another folder
  where the granted one was, and your next save, git call or search runs in the folder that now
  has the name. This is what the parent's Unix permissions allow, and a shell in that folder
  meets the same; no link is involved, so the rule above does not refuse it. What reaches the
  other folder is still only what your own account may write. For an administrator: let only
  root write the folder that holds granted folders, or give it the sticky bit (as `/tmp` has), so
  that only an entry's owner can rename it. The review of slice I14 named this case; a Setup
  doctor line for it is planned and not built.
- **Search** under isolation does not report how many files with secret-looking names it left
  out (§9.5).
- **Stops that cannot be proven**: after a failed stop the person's tmux server may run on until
  the next revocation or a reboot; on a host with only cgroup v1 the root helper cannot prove that
  a tmux server is the one it started, so no session is given back after a restart there.
- **What an End proves.** An End marks a session as ended only after its stop is proven, within these
  limits (`docs/plans/2026-12-24-session-end-proof.md`):
  - under isolation it trusts the answer of the person's own tmux server, which that person controls;
    only taking the person's access away proves that everything they run through DeckTerm has stopped;
  - a program that detached itself from its tmux session or terminal survives an End;
  - without tmux, a session row that no terminal belongs to is ended without a stop, because the
    server has no process it could find; for an End of a session under isolation the root helper is
    asked, but a start without tmux ends every active row without a stop;
  - when the root helper cannot tell whether a session is still there, a failed stop stays failed, also
    when the session was already gone;
  - the timers' failed tries are counted in memory and forgotten at a restart;
  - nobody can mark a session as ended by hand when its stop is not proven, and no button forces an end.
- **A session that will not stop.** Press End again first. With isolation on, disable the person or suspend
  their link next: that stops everything they run through DeckTerm, and a stop that is not proven is reported.
  With isolation off, end the process in the session's pane on the server, or restart the shared tmux server,
  which ends everybody's sessions.
- **Rows that end without a stop under isolation**:
  - when a person has no link to a Unix account any more, or the link names another account than the one the
    session ran as, DeckTerm has no account to act as; what ran there has to be stopped on the server. This
    can arise when isolation was off, the link was removed, and isolation was switched on again;
  - when another tmux server than the one the root helper started answers on a person's socket, that server is
    asked nothing; what the person's first server still runs stays inside their account and its limits until
    their access is taken away.
- **Sessions whose row is gone**: the retention job deletes old ended rows together with their creation
  records. The look at a start (§9.4) only counts a session of DeckTerm that has no row; it does not stop it.
- **What taking access away does not end with isolation off**: a session that was started under
  isolation. Neither the timers nor a start nor an End end it in this mode either, and `keptSessions`
  does not count it. Settings, Users counts it while its row is active, so a disabled person's row can say that a
  session may still be running although "Disable again" does nothing for it. With isolation on again,
  disabling the person once more asks for the stop of their own tmux server, when they have a link to
  a Unix account, and ends the rows on that proof.
- **Groups of a running session**: a session keeps the groups it started with; removing a person
  from a group takes effect for new sessions only.
- **Pasted images**: old images are removed only at the next paste, and a disable that lands
  while a paste is in flight does not stop that paste.
- **Answer limits**: the answers of the file helper and of the git helper have no byte limit yet.
- **Account lookups**: a directory service that is down in a way that makes the system's lookup
  answer "not found" (or list fewer groups without an error) cannot be told from an account that
  is gone or changed: the link is then suspended and the sessions are ended, as for a real
  change. Only a lookup that fails or gives no answer is recognised as "could not be checked".
  The lookups run one after another and the server waits for each, for 3 seconds at most.
- **Account lookups when a terminal is opened.** Each connection to a terminal in the server's memory
  makes the same six lookups as a file request, one after another, and the server answers nobody while
  they run: about 3 ms with local accounts. A page with ten terminals makes sixty; with an account
  directory that takes 50 ms per lookup, a reload of such a page holds everybody up for about 3
  seconds. A lookup that hangs costs 3 seconds once and is then not started again for 10 seconds.
- **A page that is already connected** when its Unix account is changed or removed outside DeckTerm
  stays connected until its next connection, its person's next checked request, a revocation in
  DeckTerm or a restart. No timer looks at the account. To end it at once, disable the person or
  suspend their link.

### 9.8 Per-person limits

So that one person cannot take the machine's memory, its process table or most of its CPU time from the
others, the root helper starts every scope of a person (their tmux server, every tmux client, a raw terminal,
each file operation, git command and search) inside that person's own systemd slice, `deckterm-u<uid>.slice`
(all of them inside `deckterm.slice`), and before each start sets that slice's limits with
`systemctl set-property --runtime`. The limits therefore bound the person as a whole, however many sessions
they open. The values come only from the `person_limits` block of the root-owned `/etc/deckterm/broker.json`
(defaults: `CPUWeight=100`, `MemoryHigh=40%`, `MemoryMax=50%`, `TasksMax=10%`, and `OOMPolicy=continue` on
each scope); the server sends no limit and no slice name, and the root helper takes neither from its command
line. The root helper checks every value itself against a fixed list of property names and forms and sends only
its own spelling of it; a refused value stops its `check` and every request with one sentence, so a typo
never silently removes a limit. When the limits cannot be set, the request is refused and nothing starts. The
existing per-profile scope limits stay as a ceiling for each unit inside the person's ceiling.

What a person sees at a limit: under CPU contention their programs get an equal share, no less; above
`MemoryHigh` their programs slow down; at `MemoryMax` the kernel ends one of their programs (normally the
biggest; the shell prints `Killed`) and, with `OOMPolicy=continue`, the rest of their sessions keep running;
at `TasksMax` starting another process fails with "Resource temporarily unavailable". Other people see none of
it.

Limits of the limits:

- They cover only what DeckTerm starts. A person's SSH login, cron jobs or `systemd-run --user` units run in
  their own `user-<uid>.slice` outside these limits.
- A tmux server started by an older root helper (or with no `person_limits` block) runs outside the person's
  slice until it next starts; the Setup doctor names how many.
- Disk space, disk speed and network use are not limited, and a GPU cannot be limited this way. The one exception
  is the copy of a terminal's output DeckTerm keeps (§9.9).
- The settings live in `/run`, like the sessions: a reboot clears both, and the next start sets them again.

### 9.9 The capture spool (a terminal's output copy)

The server learns a terminal's markers and notifications (a command started or ended, "needs input") from a copy of
everything the terminal prints, its pipe log. Under isolation that copy is the capture spool:
`/var/lib/deckterm/capture/<session>/pipe.log`. The root helper creates the session folder (`2750 <person>:<service
group>`) and the file (`0640`, same owner and group) as root before the person's tmux starts, so the person cannot
plant either; it sets no file attribute. The person's own tmux runs the root-owned `deckterm-capture` as the person;
it opens the folder without following a link, opens `pipe.log` relative to it, checks with `fstat` that both are the
person's and the file is a regular file, and then only appends. The server reads the file through its group: it
opens it without following a link, without blocking, and reads only when `fstat` shows a regular file of the
person's with one link, at most 1 MiB per read. Pipe output is used for markers and notifications only and never
sent to a browser.

**Bounded by its writer.** The service account cannot write the file, so `deckterm-capture` keeps it bounded itself:
past 16 MiB on disk it frees all but the newest 8 MiB with a punched hole (the file keeps its size and every
offset; the freed part reads as zeros), through the same descriptor it checked. The numbers are constants of the
root-owned program, so the person cannot change them, and the server setting `DECKTERM_PIPE_LOG_MAX_MB` does not
apply. The server moves a reader that is more than 8 MiB behind to the newest MiB, checks again after each read that
what it read cannot have been freed meanwhile (else it moves again), and drops any partial escape it carried from
before such a skip; zeros would be plain text to every reader of a pipe chunk anyway. A terminal opened before the root
helper of this release was installed keeps the old program, and so an unbounded log, until it is closed. Design:
`docs/plans/2026-12-12-isolated-pipe-log-bound-design.md`.

**What the bound does not cover.** The person owns the folder, the file and their tmux server, so they can write to
the file themselves or arm another pipe, as they can write anywhere their account may: the bound stops runaway
output (`yes`, a log loop), not a person who means to fill a disk. For that, put the capture folder on a file system
with per-person quotas or apart from the disk that holds DeckTerm's database. On a file system without hole punching
(rare on Linux: ext4, xfs, btrfs and tmpfs have it) the log is not bounded and nothing reports it.
