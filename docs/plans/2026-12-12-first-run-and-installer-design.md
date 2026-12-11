# First run and installer: design and implementation plan

Date: 12 December 2026. Status: proposed, not started. Branch: work lands on `dev` only.
Based on the audit of 11 December 2026 (`docs/audits/2026-12-11-project-upgrade.md`, part (b)) and on a fresh
reading of the code at `dev` (HEAD `38b65ff`).

## In plain words

Today a new DeckTerm server greets its first visitor with "No terminals open" and a "New terminal" button that
cannot work yet, because nobody has been made the owner; finishing setup is hidden in a menu, and installing the
server takes about 24 manual steps with six to eight hand-edited files. This plan makes the first screen say what is
missing and lead to the first terminal, gives an installer one command that sets up a clean machine and is proven
by a test on a fresh machine in CI, and adds numbered releases with checksums so a company server can upgrade and
roll back without this repository's deployment pipeline. The recommendation is to do it in that order, in fourteen
small slices that each merge into `dev` alone. The biggest limit: outside development, DeckTerm can sign people in
only through Cloudflare today; the company's own sign-in (Entra ID, a separate plan) has to land before the company
server can go live, although everything here can be built and tested before it.

### Names used in this plan

- **Owner**: the first and most powerful DeckTerm account. Until one exists, DeckTerm refuses every terminal, file
  and git action.
- **Bootstrap**: the act of creating that first owner. **Bootstrap token**: a one-time secret DeckTerm writes into
  a private file in its state folder at start-up; whoever can read that file (so: someone with a shell on the
  server as the service account) pastes it into the page and becomes the owner.
- **State folder** (`DECKTERM_STATE_DIR`): DeckTerm's private folder with its database, the token file and tmux
  sockets.
- **Foundation state**: the SQLite database of users, permissions ("grants") and audit rows.
- **Publish mode** (`DECKTERM_PUBLISH_MODE`): how the server is reached and who vouches for the visitor's identity:
  `cloudflare-access` (DeckTerm checks Cloudflare's signed token itself), `cloudflare-tunnel` (DeckTerm trusts a
  header the tunnel adds; single-tenant only, see `docs/security-model.md` section 5), `nginx`, `local`,
  `direct`, and later `oidc`.
- **Launcher**: the panel DeckTerm shows when no terminal is open (`web/workspace-launcher.js`).
- **Setup panel / Setup wizard**: More > Setup in the toolbar; it runs the **doctor**, a set of configuration
  checks (`backend/onboarding-doctor.ts` in the product, `scripts/doctor.sh` on the command line).
- **Release driver**: `scripts/deploy_release.sh`. It copies a new version into its own folder, tests it on a spare
  "candidate" port against a copy of the database, switches the `current` link and restarts the service, and rolls
  back by itself when the check fails. `scripts/rollback_release.sh` goes back to an older folder.
- **Deploy Main**: the GitHub Actions workflow that deploys the `main` branch to the owner's own server
  (`.github/workflows/deploy-main.yml`). It is not touched by this plan.
- **Unit**: a systemd service definition. A **user unit** runs under the service account's own systemd ("systemctl
  --user"); a **system unit** runs under the machine's systemd and needs root to install.
- **Development flags**: `DECKTERM_RUNTIME_ENV=development` and `DECKTERM_LEGACY_NO_BOOTSTRAP=1`. They let a
  developer in without an identity or an owner. They are honoured only in development, CI and tests, and they are
  why CI never sees what a new installer sees.
- **Private tmux build**: tmux 3.8 compiled into a private folder on the owner's server; the operating system's
  tmux on Ubuntu 24.04 is 3.4.

---

# Design

## 1. The situation today (read on `dev`)

Line numbers below were read by the author of this plan unless marked "(audit)", which means the install reader of
the 11 December audit reproduced it and the lines were re-checked here.

### 1.1 The first screen

- The launcher always says "No terminals open" with a "New terminal" button
  (`web/workspace-launcher.js:184`, `:194-200`). It knows nothing about bootstrap.
- On page load, when the server lists no terminal, the client tries to create one by itself
  (`web/app.js:15578-15581`). The "New terminal" button calls the same `createTerminal()`
  (`web/app.js:6589`).
- `createTerminal()` reads the server's reason from a failed request (`web/app.js:17596-17639`) but ends in a
  bare `alert()` (`web/app.js:17860`). Browser automation dismisses such dialogs, and the alert ignores the
  structured `reason` field. The two awaits before its `try` (`web/app.js:17577-17580`) would turn any failure
  there into an unhandled rejection that only the console shows. The operator first reported "the click does nothing on
  screen"; that was the test browser dismissing the alert. A re-run with a dialog listener (11 December) shows the
  alert on page load and again on every click: "Failed to create terminal: DeckTerm foundation state exists, but no
  admin has completed bootstrap yet."
- A shared explainer for refusals exists, `web/access-denied.js` (it already knows `bootstrap_required`,
  `missing_capability` and root denials), and the Files, Git, editor and search panels use it
  (`web/file-explorer.js:132`, `web/git-error.js:23`, `web/file-editor.js:314`, `web/search-view.js:518`).
  Terminal creation does not. `web/app.js` still has eight `alert(` calls.
- The server's refusal is already structured: `403` with `reason: "bootstrap_required"`
  (`backend/server.ts:2066-2074`) and a plain message (`backend/server.ts:2138-2144`).
- "Finish setup" exists, but only inside the doctor report of the Setup panel (`web/app.js:9282-9315`), so it
  appears only after the doctor has run (operator's reproduction: More > Setup > Check).

### 1.2 The bootstrap token

- Written at start-up only when the file is missing (`backend/services/foundation-state.ts:838-846`), mode 0600.
  With `DECKTERM_BOOTSTRAP_ADMIN_EMAIL` set, no token is written and the named identity can finish setup with one
  click ("env_admin" mode, `foundation-state.ts:821-828`).
- Valid for one hour from the file's modification time (`foundation-state.ts:2610-2616`, setting
  `DECKTERM_BOOTSTRAP_TOKEN_TTL_MS`). An expired file is never replaced, so a restart does not help, yet the panel
  says "restart the service to mint a new one" (`web/setup-bootstrap.js:31`). Reproduced (audit).
- The status route tells the page where the token file is, never the token itself (`backend/server.ts:4991-5000`).
  No start-up log line mentions setup at all (audit, step 5).
- Recovering a lost owner is deliberately a manual database edit with no API path
  (`docs/upgrade-and-backup-runbook.md` section 6). This plan keeps that.

### 1.3 Configuration checks

- Start-up checks throw on the first problem: `CF_ACCESS_TEAM_NAME`, then `CF_ACCESS_AUD`, then
  `TRUSTED_ORIGINS` (`backend/server.ts:12336-12379`), so an installer learns one missing key per restart, each
  with a stack trace (`backend/index.ts:10` prints the Error object).
- Outside development, a visitor gets an identity only from a Cloudflare Access token or the tunnel header;
  otherwise every request is `401` (`backend/services/foundation-actors.ts:206-229`). So `local`, `nginx` and
  `direct` start happily on a server and can sign in nobody (audit, F1). The install guide offers them
  (`docs/install-dedicated-server.md:48-56`).
- An unknown publish mode (a typo) is "not local" for the start-up gate, "not tunnel" for sign-in, and "local" for
  the doctor (`backend/onboarding-doctor.ts:261-276`).
- The doctor's port: the product doctor prefers the environment file over the running process and falls back to
  4174 (`backend/onboarding-doctor.ts:328-337`); the status route also falls back to 4174
  (`backend/server.ts:4982`). The port the server really listens on is the argument of `startWebServer`
  (`backend/index.ts:3`, `:8`) and is not reported anywhere. The command-line doctor reads `.env` in the current
  folder, defaults to 4174 and probes whatever answers there (`scripts/doctor.sh:4`, `:15-17`, `:133`);
  reproduced: it called a different instance healthy (audit, step 21). It reads the environment file with bash
  rules, which differ from the rules systemd uses for the same file. It writes a fixed shared path,
  `/tmp/deckterm-health.json` (`:133`).
- Three readers of the same rules disagree: `server.ts` start-up, `onboarding-doctor.ts` and `doctor.sh`.

### 1.4 Installation files

- The guide is a checkout install with a hand-written user unit (`docs/install-dedicated-server.md:72-94`, no
  `Environment=PATH`), a hand-edited `.env` with placeholders the server and doctor accept
  (`:40-41`; `scripts/doctor.sh:100-103` checks only "not empty"), and no backups, upgrades, rollback or
  uninstall.
- The shipped production example is a **system** unit (`deploy/systemd/deckterm-prod.service.example:16`
  `User=`, `:35` `WantedBy=multi-user.target`), but the release driver and rollback restart with
  `systemctl --user` (`scripts/deploy_release.sh:369`, `:386`; `scripts/rollback_release.sh:130`), and the
  runbooks describe user units. `deploy/README.md:33-36` and `:76-79` describe a tmux system unit. The Setup
  wizard writes a third unit, without `KillMode=process` (`backend/onboarding-doctor.ts:832-853`; still open
  from the November sweep as R9).
- Nine of ten files under `deploy/` and `ops/` hard-code one host's home folder; `.env.example` defaults to
  `cloudflare-tunnel` (`:16`) while the guide uses `cloudflare-access` (`:36`).
- The release driver cannot do a first install: it always takes a backup first (`scripts/deploy_release.sh:261-266`)
  and the backup tool stops at "state DB not found" (audit, step 22). With no earlier release there is no rollback
  (`:360-364`), and a failed first attempt burns the release name (`:218-221`).
- The driver installs all dependencies, including development ones, from the registry at upgrade time
  (`scripts/deploy_release.sh:245-249`), and its copy step excludes `node_modules` (`:234`). The product needs
  three runtime packages (`package.json:27-31`).

### 1.5 Releases

- `package.json:3` says `1.0.0` and has never changed. There are no git tags, no changelog and no licence file
  (README says MIT). The only release archive is a workflow artifact of Deploy Main
  (`.github/workflows/deploy-main.yml:80-88`), named by commit, and Deploy Main serves exactly one host through
  repository secrets (`:121-175`).
- `/api/health` reports `release`: the `RELEASE_ID` marker the driver writes, or `dev` for every other install
  (`backend/server.ts:598-609`).

### 1.6 Tests and CI

- CI and Deploy Main start the app only with the development flags (`.github/workflows/ci.yml:92`,
  `deploy-main.yml:67`), so nothing in CI sees the first-run screen, the token or a missing identity.
- CI installs tmux from Ubuntu (3.4) (`ci.yml:37-38`), while the owner's server runs a private 3.8 build.
  The isolation job already runs privileged steps on a fresh hosted Ubuntu 24.04 machine
  (`ci.yml:119-151`, `scripts/isolation-e2e/run.sh`) and has a mock Cloudflare Access edge that signs real tokens
  (`scripts/isolation-e2e/mock-edge.ts`). That is the closest thing to an install test today, and it can be
  reused.
- The August field note of a real first install (an old local commit "Record what stopped a first-time installer
  on a new server") listed five blockers. Two are fixed (a "Finish setup" button exists; a root denial names the path
  and the setting), three are only partly fixed (token expiry, doctor reading the wrong file, settings revealed one
  at a time). See the audit report, part (b).

### 1.7 What comparable tools do

T3 Code installs with one script, then offers `t3 service install|status|restart|uninstall`, `t3 update` and
`t3 doctor`, with settings in a separate `service.env` that survives updates (source: the project's
`docs/user/install.md` and `docs/user/background-service.md` on GitHub, read 11 December 2026 by the audit's
researcher). herdr ships native apps and a headless runtime; its install path is not comparable for a shared
server. The pattern worth taking is T3's: one installer, one service command, one doctor, settings kept outside the
release.

## 2. Options

The order of preference is: remove, then simplify, then optimise, then automate. Each part says where its remedy
sits and why an earlier kind is not enough.

### 2.1 The first run inside the product

**Option 1A. Fix the texts only.** Replace `alert()` with the toast service, correct the false sentence about a
restart, raise the token lifetime.
- Plus: hours of work. Minus: the first screen still offers a button that cannot work; an expired token still needs
  a hand-deleted file.
- User: clearer errors, same dead end. Developer: almost nothing to maintain. Agent session: still cannot tell from
  the page what state the server is in.

**Option 1B. The launcher becomes a setup card; the token renews itself; start-up and the doctor list every
problem at once.** (Recommended.)
- Plus: the one thing a new owner must do is on the first screen; every refusal says why; an expired token is
  replaced at the next start or by one command; one place holds the configuration rules.
- Minus: about a week across five slices; the launcher gains a second mode that needs tests.
- User: sees "Finish setting up this server", pastes the token, gets a terminal. Developer: one validator and one
  launcher planner, both unit-tested. Agent session: the start-up log and the doctor say in one block what is
  missing, so an agent can fix a server without guessing.

**Option 1C. A separate set-up web page before the app.**
- Plus: room for a full wizard. Minus: a second front end next to the Setup panel, more routes reachable before
  any owner exists.
- User: a nicer first page. Developer: two set-up surfaces to keep in step. Agent session: no gain over 1B.

**Option 1D. Remove the token: the installer names the owner's sign-in identity** (the existing env_admin mode).
- Plus: nothing to copy from the server. Minus: an e-mail address is not a stable identifier once company sign-in
  arrives (the OIDC plan's item M12), and a typo leaves the server with nobody able to finish setup.
- User: one click instead of a paste. Developer: no new code. Agent session: must know the owner's identity.
- Verdict: keep as an installer option for Cloudflare Access installs, not as the default.

Where 1B sits: mostly **remove** (the false text, the auto-created terminal before bootstrap, the alert, the
duplicated rules) and **simplify** (one validator); the token renewal is a small **automation** because "delete a
private file by hand" is exactly the step strangers do not find.

### 2.2 One command that installs on a clean machine

**Option 2A. An installer script that reuses the release layout and driver.** (Recommended.)
`scripts/install.sh` checks the machine, writes the settings file from flags (refusing placeholders), installs
one user unit, performs the first release through a first-install mode of the existing driver, and prints the next
step. Root is needed once, for a short list of commands it prints in full before anything runs.
- Plus: one supported layout, the same one upgrades and rollback already use; each part is testable; a CI job can
  run it on a fresh machine.
- Minus: about two weeks across five slices; a script to keep in step with the docs.
- User: one command and one root step instead of a day of edits. Developer: one install path to test, proven by
  CI. Agent session: a single command and a single place (`shared/install.json`, see 3.2) that says how this host
  was installed.

**Option 2B. The Setup wizard writes units and settings from the browser.**
- Plus: no shell needed. Minus: it needs a signed-in owner first (the chicken-and-egg of the first run), and it
  widens what a web request may write on the host.
- User: convenient once running. Developer: a web route that edits system files. Agent session: harder to audit.

**Option 2C. Release archive plus a unit generator, no script.**
- Plus: smaller. Minus: ordering, checks and the first release stay manual.
- User: still about 15 steps. Developer: less code. Agent session: still reconstructs the order from prose.

**Option 2D. A container image.**
- Plus: familiar to operations teams. Minus: DeckTerm's job is the host's shells, Unix users, home folders and
  tmux; per-user isolation starts processes as other users through a root helper and systemd. A container fights
  all of it.
- User: shells inside a container, not on the server. Developer: a second runtime to support. Agent session: works
  in the wrong file system.

**Option 2E. A Debian package.**
- Plus: native install, upgrade and removal. Minus: needs a package repository and signing; a root-owned install
  conflicts with today's per-user service model. Premature before 2A works.
- User: `apt install`. Developer: packaging work for one distribution. Agent session: standard tooling.

**Option 2F. Rewrite the guide only.**
- Plus: cheapest. Minus: the 24 steps stay 24; the driver still cannot do a first install; nothing proves it.

Where 2A sits: it starts with **removal** (the wrong system-unit example, the wizard's own unit text, development
dependencies on servers, fixed `/tmp` paths) and **simplification** (one unit that uses systemd's `%h` home
specifier, so it needs no per-host editing at all). It ends in **automation**, because the audit's count shows the
manual path itself is the defect: every hand step was a trap for somebody, and option 2F leaves them all in place.

### 2.3 Versioned releases and upgrades for a server outside Deploy Main

**Option 3A. Tagged releases on GitHub with checksums and provenance; a local upgrade command.** (Recommended.)
A tag `vX.Y.Z` builds `deckterm-X.Y.Z.tar.gz` with the three runtime packages already inside, a
`SHA256SUMS` file and a GitHub artifact attestation; `scripts/upgrade.sh` verifies and hands the folder to the
**active** release's driver, which judges the incoming one exactly as today.
- Plus: works on a server that GitHub cannot reach; works offline from a copied archive; one command each for
  upgrade and rollback. Minus: a release habit (tag plus changelog entry).
- User: knows which version runs and what changed. Developer: one release workflow, one changelog. Agent session:
  can compare `/api/health` `version` with the latest release and read the changelog.

**Option 3B. Deploy Main pushes to more hosts.**
- Minus: the company server would have to accept SSH from GitHub's runners and hold keys in this repository's
  secrets; unlikely to be allowed, and it ties a company server to a personal repository's pipeline.

**Option 3C. `git pull` in a checkout** (how a second server is updated today).
- Minus: no candidate check, no rollback, no version.

**Option 3D. An apt repository.** Same minus as 2E.

Where 3A sits: **simplify** (one archive with its dependencies, no registry access at upgrade) and **automate**
(a release workflow), because a number that never changes and an artifact that expires in a workflow cannot be
fixed by removal.

## 3. Recommendation

Build 1B, then 2A, then 3A, in the slice order of the implementation plan. Specific choices:

### 3.1 First run

1. **The launcher asks for what is missing.** Before an owner exists, the launcher shows "Finish setting up this
   server" with two numbered steps: (1) paste the one-time token, with the file's location, its expiry time and
   how to get a new one; or, in env_admin mode, one button naming the expected identity; (2) "Open your first
   terminal", enabled once step 1 succeeds. When the page has no identity at all (`401`), the launcher says "This
   server could not sign you in" with the reason code and a pointer to the doctor, instead of offering a button.
   The page no longer creates a terminal by itself while setup is pending.
2. **Every refusal is on the screen.** Terminal creation, linked views and the other `alert()` sites use the
   toast service with the text from `describeAccessDenied`, extended for `401` (no identity), `429` (rate limit)
   and the terminal cap. A refusal that the person can fix offers the action (Open Setup, Finish setup, Retry).
3. **The token rule.**
   - A token is valid for one hour after it is written (unchanged default).
   - While no owner exists, a missing or expired token file is replaced by a new one at the next start; the old one
     stops working because the file is replaced.
   - `bun scripts/setup-token.ts`, run as the service account, writes a new token at once, without a restart.
     It prints the file location and expiry; it prints the token itself only with `--show` and only when its output
     is a terminal, never into a pipe or a log.
   - Once an owner exists no token is ever written, the command refuses, and a lost owner is recovered only by the
     manual database procedure (runbook section 6).
   - The web page never creates, shows or extends a token. The start-up log names the file and the expiry, never the
     token. The token is compared in constant time.
4. **One configuration check.** A single module, used by start-up, the product doctor and the command-line doctor,
   returns the full list of problems for the chosen publish mode. Start-up prints them as one plain list and exits;
   the doctor shows them all. An unknown publish mode is an error. Outside development, a configuration with no
   sign-in source (today: `local`, `nginx`, `direct` without Cloudflare Access; later: without OIDC) refuses to
   start with a sentence that names the modes that can sign people in. Such a server answers `401` to everything
   today, so refusing changes nothing that works.
5. **The doctor reports the real port.** The running server writes a small `runtime.json` (0600) into its state
   folder: process id, host, port, publish mode, release, start time. The product doctor uses the port it is
   bound to; the command-line doctor reads `runtime.json` and never falls back to 4174. Both show "configured"
   next to "running" and flag a difference. The command-line doctor reads the environment file as data, with the
   same quoting rules systemd uses, and checks the tmux version.

### 3.2 Installer

1. **Layout** (the driver's own defaults, under the service account's home):
   `~/apps/deckterm/{releases/<version>, current, previous, shared/.env, shared/install.json, shared/schema-contracts}`,
   state in `~/.deckterm`. The settings file keeps the name the driver expects (`shared/.env`, mode 0600), so
   tools that guard credential files treat it as one. `shared/install.json` records what was installed: version,
   port, candidate port, unit name, publish mode, tmux path, install time. Upgrade, rollback, uninstall and agents
   read it instead of asking a person to remember environment variables.
2. **One unit template**, `deploy/systemd/deckterm.service`, a user unit that uses `%h` for every path, so it is
   copied, never edited: `WorkingDirectory=%h/apps/deckterm/current`,
   `EnvironmentFile=%h/apps/deckterm/shared/.env`, `Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin`,
   `ExecStart=%h/.bun/bin/bun run start`, `Restart=on-failure`, `KillMode=process`, `NoNewPrivileges=true`,
   `WantedBy=default.target`. The Setup wizard renders its unit text from this same file. The system-unit example
   is removed. The separate tmux-server unit stays available as an optional user-unit template for installs that
   use it, not installed by default. (`KillMode=process` is a deliberate trade-off: systemd's own documentation
   calls it "not recommended" because processes outlive their service; DeckTerm needs exactly that for tmux, and
   production has run it since June. See section 6 for sources.)
3. **The script's steps**, as the service account (`scripts/install.sh` checks Bun, then runs
   `bun scripts/install.ts`):
   1. Refuse to run as root.
   2. Preflight, reporting every failure at once: Linux with systemd; the user manager reachable; Bun exactly the
      pinned version; tmux present and at least 3.4; `flock`, `rsync`, `ss`, `curl` present; the chosen port and
      candidate port free; lingering enabled; no existing state database, settings file, `current` link or unit
      (unless `--adopt`, see below). When the root step has not run yet, preflight prints it and stops.
   3. Write `shared/.env` from flags (`--public-origin`, `--publish-mode`, `--cf-team`, `--cf-aud`,
      `--port`, `--allowed-roots`, `--owner-email`); refuse placeholders and unknown modes; run the shared
      configuration check on the result before going on.
   4. Copy the unit, `systemctl --user daemon-reload`, enable without starting.
   5. Run the active driver with `--first-install` on the release folder (a release archive, or this checkout).
   6. Write `shared/install.json`; optionally install the backup timer pair (`--with-backup`).
   7. Print the next step: the URL to open and the command that shows the token (`bun scripts/setup-token.ts
      --show`), not the token.
   - `--uninstall` stops and removes the unit and timers and the release folders; it keeps the state folder and
     settings file unless `--purge` is also given, and asks for the folder's path to be typed back before purging.
   - `--adopt` registers an existing install (existing state folder) without touching its state: the driver then
     runs in its normal mode, with a backup first.
4. **The root step, once.** `scripts/install-root.sh` holds every command that needs root and nothing else:
   install `tmux curl rsync` from the distribution, `loginctl enable-linger <service account>`, install
   `deploy/needrestart/deckterm.conf`, and, when per-user isolation is wanted, the existing
   `scripts/broker/install-broker.sh` (owned by the isolation plan). `install.sh` prints the exact command with
   its arguments; the administrator runs it (or passes `--sudo` to let the installer run it with one `sudo` after
   showing it). Firewall, DNS, TLS, the tunnel or proxy and the identity provider stay manual (section 3.4).
5. **First-install mode of the driver.** `deploy_release.sh --first-install <id>` is allowed only when there is no
   `current` link and no state database. It skips the backup and the baseline contract, starts the candidate on an
   empty private state folder, records the new release's schema contract, promotes, starts the unit, and checks the
   live identity. If anything fails it removes the `current` link and the release folder it created, so the same
   release can be tried again. Without the flag, behaviour is unchanged.
6. **tmux.** Supported minimum 3.4 (Ubuntu 24.04's version, the one CI tests); start-up and the doctor read
   `tmux -V` from the service's own `PATH` and fail below the minimum; the doctor warns when the running tmux
   server is a different version from the client binary (a 3.4 client cannot talk to a 3.8 server, see
   `docs/plans/2026-10-13-tmux-3.8-upgrade.md`). The private build becomes an optional, documented
   `scripts/build-tmux.sh` with a pinned checksum; the installer records whichever binary it found in
   `install.json`. A default private build is not recommended: it needs compilers and development headers on the
   server and moves tmux security updates from the distribution to whoever rebuilds it.
7. **The CI test.** A new job on a fresh hosted Ubuntu 24.04 machine creates an ordinary user, runs the root step
   and `install.sh` exactly as documented, in `cloudflare-access` mode against the existing mock Access edge,
   then: reads the token with the token command, finishes setup as the signed-in person, opens a terminal and
   echoes through its WebSocket, restarts the unit and finds the session again, runs the installer a second time
   and sees "nothing to do", and checks the refusals (existing state, placeholders, a mode that cannot sign in).

**What the installer must never do:**
- never overwrite or delete an existing state folder, database, settings file, unit or `current` link, unless a
  named flag says so (`--adopt` registers, only `--uninstall --purge` with the typed path deletes state);
- never print, log or store the bootstrap token outside its 0600 file;
- never run as root itself, and never run anything as root beyond the printed root step;
- never bind a non-loopback address or open a firewall port by default;
- never choose `cloudflare-tunnel` unless `--single-tenant` is given, and never with per-user isolation;
- never accept placeholder values (`your-*`, `example.com`) or an unknown publish mode;
- never pipe a downloaded script into a shell; it reports a missing Bun with the documented command instead;
- never write fixed shared paths in `/tmp`;
- never touch another instance: it refuses a port, state folder or unit name that is in use;
- never copy secrets into `install.json`, release folders or logs.

### 3.3 Versioned releases

1. **Version**: Semantic Versioning (MAJOR.MINOR.PATCH, pre-releases such as `1.0.0-rc.1`; semver.org).
   `package.json` is the single source; `/api/health` gains `version` next to `release`. Recommendation: tag
   `v1.0.0-rc.1` at the next promotion to `main` after slice 11, and `v1.0.0` when the pilot bar of the audit
   (part (e)) is met.
2. **Changelog**: `CHANGELOG.md` in the Keep a Changelog format (an "Unreleased" section on top; entries grouped
   as Added, Changed, Deprecated, Removed, Fixed, Security; newest first; ISO dates; keepachangelog.com 1.1.0). A
   check fails a promotion pull request whose version has no changelog heading.
3. **Release archive**: a workflow triggered by a `v*` tag builds `deckterm-<version>.tar.gz` from the tagged
   commit (`git archive`) plus `node_modules` from `bun install --production` (no development packages; Bun
   documentation), a `VERSION` file and a manifest with each file's hash; publishes it with `SHA256SUMS` as a
   GitHub release; and creates a build-provenance attestation. The workflow deploys nothing.
4. **Driver**: when the incoming folder carries that manifest, the driver verifies it, copies the bundled
   `node_modules` and skips `bun install`, so an upgrade needs no registry access. Without a manifest (Deploy
   Main's commit archives) nothing changes.
5. **Upgrade**: `scripts/upgrade.sh <version>` downloads the archive and `SHA256SUMS` (or `--archive <file>
   --sums <file>` for a server without internet access), verifies the checksum, and the attestation when the
   GitHub CLI is available (it can verify offline with a downloaded bundle); unpacks into
   `~/apps/deckterm/incoming/<version>`; and runs the **active** release's driver with the values from
   `install.json`. A checksum file fetched from the same place as the archive only proves the download is
   complete; the attestation is what proves it was built by this repository's workflow. Nothing in the upgrade path
   runs code from the incoming archive before the active driver's candidate check.
6. **Rollback**: `scripts/rollback.sh [version]` reads `install.json` and calls the existing
   `rollback_release.sh`, which already refuses a rollback across an incompatible schema.
7. **Automatic updates**: none. A person starts every upgrade.

### 3.4 What stays manual on purpose

- The root step: reviewed and run by an administrator once (and again only for a broker update).
- Firewall rules, DNS, TLS certificates, the Cloudflare tunnel or reverse proxy, and the identity provider's
  application: they belong to the company's network and identity owners.
- Pasting the bootstrap token: it is the proof that the new owner controls the server.
- Recovering a lost owner: a manual database edit, never an API.
- Adding colleagues, their roles and their Unix account mappings (the isolation plan).
- Starting an upgrade and deciding a rollback.
- Building a private tmux, if wanted.

### 3.5 What the company administrator provides

- A Linux server with systemd (Ubuntu 24.04 is what CI tests), a dedicated service account, and someone with root
  to run the root step once.
- The public host name, DNS and TLS, and the way traffic reaches the loopback port (a Cloudflare tunnel, or a
  reverse proxy once company sign-in exists).
- The identity values: for Cloudflare Access, the team name and the application's audience tag (Cloudflare
  documentation: Zero Trust > Access controls > Applications > the application's "Application Audience (AUD) Tag");
  for Entra ID, the values the OIDC plan lists.
- Network rules: outbound access to GitHub releases (or a way to copy archives in), to the identity provider, and to
  wherever Bun 1.3.5 comes from (or Bun preinstalled).
- The Unix accounts for colleagues when isolation is on, and a backup destination.
- A named administrator and deputy (audit part (e)).

## 4. Security invariants

Each invariant names the test that holds it. "New" tests are specified in the implementation plan.

| # | Invariant | How it is tested |
|---|---|---|
| I1 | Before an owner exists, every terminal, file, git and task action is refused with `bootstrap_required`, in every publish mode the installer sets up for a team (`cloudflare-access` now, `oidc` later). | Existing `backend/foundation-bootstrap.test.ts`; new fresh-install CI job (step "terminal before setup is 403"). |
| I2 | Only someone who can read the state folder as the service account can obtain a token. No route creates, returns or extends a token. | New `backend/foundation-bootstrap-token.test.ts` (status payload never contains the token; no route writes the file); `scripts/setup-token.test.ts`. |
| I3 | Once an owner exists, no token is written and no API can create another owner. | New token test (owner present: start-up writes no file, the command refuses); existing bootstrap tests. |
| I4 | The token never appears in logs, the journal, installer output, `install.json` or CI logs. | Token test asserts the start-up log has the path and not the token; installer test scans its output; the CI job greps the journal and job log for the token value. |
| I5 | An expired or lost token is replaced only while no owner exists, and the old one stops working. | Token test: expired file + no owner -> new file, old value answers `403 Invalid bootstrap token`. |
| I6 | Start-up never becomes more permissive: every refusal that exists today still refuses (missing Access team or audience, missing trusted origins, tunnel on a public bind, isolation gates), and a configuration that cannot sign anyone in refuses too. | Existing `backend/startup-failure.test.ts` cases stay green unchanged; new validator tests. |
| I7 | The development bypass (`DECKTERM_LEGACY_NO_BOOTSTRAP`) still works only in development, CI and tests. | Existing `foundation-c1` and startup tests; new validator test "bypass outside development is a warning and grants nothing". |
| I8 | The installer never overwrites existing state, settings, units or links without a named flag, and creates the state folder 0700 and the settings file 0600. | New `scripts/install.test.ts`; fresh-install CI job runs it twice and checks modes. |
| I9 | Nothing runs as root except the printed root step; the installer refuses to run as root. | Installer test (EUID 0 refused; the root step's command list equals the printed list). |
| I10 | Defaults stay closed: loopback bind, no firewall change, `cloudflare-tunnel` only with `--single-tenant` and never with isolation. | Installer plan tests. |
| I11 | The environment file is read and written with one quoting rule that matches systemd's `EnvironmentFile=` parser, and every reader treats it as data. | New `backend/env-file.test.ts`: values with spaces, quotes and other shell-special characters are read back exactly as written; doctor test. |
| I12 | An upgrade refuses an archive whose checksum (or attestation, when checked) does not match before anything is unpacked into the deploy tree; the active release's driver judges the incoming one; a release with a non-additive schema change is still refused. | New `scripts/upgrade.test.ts`; existing `backend/deploy-release.test.ts` and `release-state.test.ts` stay green. |
| I13 | Refusal messages reveal no more than today to people who may not see roots or paths. | New `web/access-denied.test.js` cases use only fields the server already sends; server-side visibility stays under the rule of the small security slice S8 (separate brief). |
| I14 | The token comparison runs in constant time. | Token test calls the comparison helper; code review. |

## 5. Effects on today's installs

- **Production (the `main` branch, Cloudflare Access sign-in, isolation off):** nothing changes until the owner
  promotes `dev`. After promotion: the launcher looks the same for a server that has an owner; refusals appear as
  toasts instead of dialogs; start-up output becomes a list instead of a stack trace; `/api/health` gains
  `version`; `runtime.json` appears in the state folder. The release driver gains two opt-in paths
  (`--first-install` and archives with bundled packages); Deploy Main uses neither, and because the driver runs
  from the active release, a driver change takes effect one deploy after the one that ships it. The validator
  refuses only configurations that already sign in nobody; production's configuration should be checked once with
  the new doctor before promotion (section 7).
- **Development instance:** runs with the development flags, so the first-run card never shows there; first-run
  behaviour is verified on private instances and in CI.
- **The setup token on an existing server with an owner:** no change; no file is written.

## 6. Sources for library and platform facts

| Fact used in this plan | Source (checked 11 December 2026) |
|---|---|
| `KillMode=process` kills only the main process and is "not recommended" by systemd; the default is `control-group`. | systemd.kill(5), `man/systemd.kill.xml` in the systemd repository, via Context7 `/systemd/systemd` |
| Lingering starts the user manager at boot and keeps it after logout; "in the default configuration, users can enable lingering for themselves" (`loginctl enable-linger`). | systemd-run(1), `man/systemd-run.xml`, via Context7 |
| `EnvironmentFile=` quoting: unquoted, single-quoted (verbatim) and double-quoted forms; no shell expansion of the path, use `%h`. | systemd.exec(5), `man/systemd.exec.xml`, via Context7 |
| `%h` is resolved in `Environment=` and `EnvironmentFile=` to the home of the user the manager runs as. | systemd `src/core/unit-printf.c`, via Context7. That `%h` also works in `WorkingDirectory=` and `ExecStart=` is what systemd.unit(5)'s specifier table says; not re-checked here, so slice 6 verifies the rendered unit with `systemd-analyze verify --user`. |
| `bun install --production` skips devDependencies and implies `--frozen-lockfile`; `--ignore-scripts` disables lifecycle scripts. | bun.com/docs/pm/cli/install and bun.com/docs/pm/lifecycle, via Context7 `/websites/bun` |
| A specific Bun version installs with `curl -fsSL https://bun.com/install \| bash -s "bun-v1.3.3"` (the install guide still links bun.sh). | bun.com/docs/installation, via Context7 |
| Artifact attestations need `id-token: write` and `attestations: write`; public repositories sign through the Sigstore Public Good Instance; `gh attestation verify` also works offline with a downloaded bundle. | docs.github.com: "Using artifact attestations", "Verifying attestations offline", "Artifact attestations" concept page |
| Creating a release from a workflow needs `contents: write`; `gh release create` uploads assets. | docs.github.com workflow syntax (permissions) and the Rust publishing tutorial, via Context7 `/websites/github_en_actions` |
| Ubuntu 24.04 ships tmux 3.4 (3.4-1ubuntu0.3); 26.04 ships 3.6a. | launchpad.net/ubuntu/+source/tmux |
| The latest tmux release is 3.8a, a bug-fix release of 3.8, dated 9 December; no 3.9 is listed. | github.com/tmux/tmux/releases |
| Cloudflare Access tokens are validated with the team domain and the application's AUD tag; the token arrives in `Cf-Access-Jwt-Assertion`. | developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/ |
| Semantic Versioning rules. | semver.org |
| Keep a Changelog format. | keepachangelog.com/en/1.1.0/ |

**Not checked:** whether `systemctl --user` works for a freshly created user on GitHub's hosted Ubuntu runners
(slice 10 starts with a probe that fails loudly, like the isolation job); whether Playwright's extra HTTP headers
reach the WebSocket (slice 10 keeps the browser check optional for that reason); how a test-only Bun preload is best
added to the systemd service in CI (slice 10 tries a drop-in that adds `--preload` to `ExecStart`).

## 7. Risks

- **The company cannot go live on this alone.** Outside development only Cloudflare can sign people in until the
  OIDC plan lands. Mitigation: the installer and CI test use `cloudflare-access` with the mock edge; the OIDC
  slices add their mode to the validator's table of sign-in sources and to the installer's flags.
- **A refusal at start-up could stop a working server.** Mitigation: the validator refuses only what already signs
  in nobody; the owner runs the new doctor against production's settings once before promotion.
- **The driver is production code.** Mitigation: both new paths are opt-in; existing driver tests stay unchanged;
  independent review.
- **An existing test pins the old example unit.** `backend/deploy-artifacts.test.ts:12` reads the system-unit
  example. Slice 6 points that one line at the new template; the assertions themselves (`KillMode=process`, the
  `PATH` line) stay word for word. Existing tests are a protected surface, so this needs the operator's explicit
  approval in that slice's review.
- **Archives carry dependencies.** A vulnerable runtime package ships inside a release until the next one.
  Mitigation: Dependabot already watches the lock file; the changelog's Security section names such updates.

The implementation plan, with the slices, what needs a person, what is out of scope and the open questions, is in [2026-12-12-first-run-and-installer.md](./2026-12-12-first-run-and-installer.md).
