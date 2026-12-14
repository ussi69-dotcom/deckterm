# First run and installer: implementation plan

This is the second half of one plan. The design (the situation today, the options, the recommendation and the
security invariants, with every internal name explained) is in [2026-12-12-first-run-and-installer-design.md](./2026-12-12-first-run-and-installer-design.md); read it first.

## Implementation plan

Rules for every slice: one slice, one commit (or a short series) on `dev`; tests that fail first; `bun x tsc
--noEmit` and `bun run test:unit` green; every new `*.test.ts`/`*.test.js` registered in `package.json`'s
`test:unit`; tests that need the foundation state run as their own chained `bun test` call and pin
`DECKTERM_STATE_DIR`, `DECKTERM_PUBLISH_MODE` and `DECKTERM_LEGACY_NO_BOOTSTRAP` in setup. "Verify on dev" means
a private instance on a spare port with its own short state folder, started with a clean environment and
**without** the development flags, never the development or production service. Slices marked **[security]** get
one independent review before they land. Production, real servers and repository settings are never touched.

## Part 1: the first run inside the product

### Slice 1. One start-up configuration check [security], size M

- **Goal:** start-up reports every configuration problem at once, rejects unknown publish modes, and refuses a
  configuration that cannot sign anyone in outside development.
- **Files:** new `backend/startup-config.ts` (pure `validateStartupConfig(env, {host, port})` returning a list of
  `{key, problem, fix}`, plus the table of publish modes and their sign-in sources); `backend/server.ts`
  (`startOwnedWebServer` calls it instead of the sequential throws at `:12336-12379`); `backend/index.ts` (prints
  the list as plain lines, exit 1, no stack trace for a configuration error); `README.md` and `.env.example`
  (publish-mode text).
- **Tests that fail first:**
  - new `backend/startup-config.test.ts`: `CF_ACCESS_REQUIRED=1` alone yields three problems naming
    `CF_ACCESS_TEAM_NAME`, `CF_ACCESS_AUD` and `TRUSTED_ORIGINS`; `DECKTERM_PUBLISH_MODE=cloudflare-acess`
    yields "unknown publish mode" listing the valid ones; `nginx` with trusted origins and no development flags
    yields "no sign-in source" naming `cloudflare-access`; the same with `DECKTERM_RUNTIME_ENV=development`
    yields none; a complete `cloudflare-access` set yields none; `cloudflare-tunnel` on `0.0.0.0` without the
    trust override yields the existing refusal; `DECKTERM_LEGACY_NO_BOOTSTRAP=1` outside development yields a
    warning, not a refusal (it is ignored there today, and a refusal could stop a server that carries a stale value).
  - `backend/startup-failure.test.ts`, new cases only: a process started with `CF_ACCESS_REQUIRED=1` alone exits
    1 and its stderr names all three keys and contains no stack frame; the release driver's preflight environment
    (`DECKTERM_PREFLIGHT=1` with a complete `cloudflare-access` set) still starts.
- **Verify on dev:** start a private instance three ways: `CF_ACCESS_REQUIRED=1` alone (one message, three keys),
  a typo in the mode (refused with the list), a complete `cloudflare-access` set with placeholder-free test values
  (starts).
- **Undo:** revert the commit; nothing is stored.

### Slice 2. The token renews itself and never leaks [security], size M

- **Goal:** while no owner exists, an expired or missing token is replaced at start-up or by one command; the page
  learns the expiry; logs name the file, never the token.
- **Files:** `backend/services/foundation-state.ts` (`ensureBootstrapToken`: replace an expired file atomically
  while no owner exists; `bootstrapFirstAdmin`: constant-time comparison; return `tokenExpiresAt`);
  `backend/server.ts` (status adds `tokenExpiresAt`; one start-up line
  `[setup] first owner not created yet: open <origin> and paste the token from <path> (valid until <time>)`, or the
  env_admin variant); new `scripts/setup-token.ts`; `web/setup-bootstrap.js` (correct recovery text, show the
  expiry); `docs/upgrade-and-backup-runbook.md` (the token rule).
- **Tests that fail first:**
  - new `backend/foundation-bootstrap-token.test.ts` (own `bun test` call): a token file older than the lifetime
    with no owner is replaced at initialisation, and the old value then answers `403 Invalid bootstrap token`; with
    an owner, initialisation writes no file; a group-readable file is still refused as today; the status payload
    has `tokenExpiresAt` and no field equal to the token; the start-up log line contains the path and not the token.
  - new `scripts/setup-token.test.ts`: refuses when an owner exists; writes mode 0600 in a 0700 folder; prints the
    path and expiry; with `--show` and a non-terminal output it refuses to print the token.
  - `web/setup-bootstrap.test.js`, new cases: the hint names `bun scripts/setup-token.ts` and the expiry time;
    an expired token produces "expired" wording with the renewal step.
- **Verify on dev:** private instance with `DECKTERM_BOOTSTRAP_TOKEN_TTL_MS=2000`: wait, restart, see a new file
  with a new modification time and the log line; the old value is refused, the new one works; `journalctl` is not
  involved (private process), so the test greps the instance's own log for the token value and finds nothing.
- **Undo:** revert; any token file written stays valid under the old rule until used or deleted.

### Slice 3. The launcher asks for what is missing, size M

- **Goal:** before an owner exists, the first screen is a two-step setup card; with no identity it explains why;
  the page no longer creates a terminal by itself while setup is pending.
- **Files:** `web/workspace-launcher.js` (pure `planLauncherSetup(status)` and its renderer branch);
  `web/app.js` (fetch `/api/foundation/status` before the launcher; skip the automatic first terminal at
  `:15578-15581` while bootstrap is pending; share one bootstrap call with the Setup panel's
  `finishSetupBootstrap`); `web/feature-guide.js` (one line for the card); `web/styles.css` or the launcher's
  style file.
- **Tests that fail first:** `web/workspace-launcher.test.js`, new cases: a token-mode status gives steps "Paste
  the one-time token" (with path and expiry) and a disabled "Open your first terminal"; an expired token gives the
  renewal step; env_admin gives one button naming the identity; a bootstrapped status gives no setup plan (the
  launcher is unchanged, so the existing cases stay green); a `401` gives the "could not sign you in" plan with the
  reason code and no New terminal button.
- **Verify on dev:** private instance in `cloudflare-access` mode behind the mock edge from the isolation e2e (or
  a browser session with a test token), fresh state folder: the first screen shows the card; paste the token;
  "Open your first terminal" opens one; reload shows the normal launcher. Screenshot at desktop and phone width.
- **Undo:** revert; no stored data.

### Slice 4. Every refusal on the screen, size S-M

- **Goal:** no refusal is silent or a bare dialog: terminal creation and the other `alert()` sites show the reason
  and the fixing action through the toast service.
- **Files:** `web/access-denied.js` (add `401` "no identity", `429` rate limit, terminal cap, keep existing
  cases); `web/app.js` (`createTerminal`: move the awaits at `:17577-17580` inside the `try`, replace
  `alert` at `:17860` and `:17888` with a toast that carries "Finish setup" or "Open Setup" when the explainer asks
  for it; the remaining `alert(` sites at `:4043`, `:4052`, `:10974`, `:11842`, `:11862`, `:19027`); the
  `setup_required` overlay's "Open Setup" leads to the launcher card when bootstrap is pending.
- **Tests that fail first:** `web/access-denied.test.js`, new cases for `401` with
  `reason: "cloudflare_access_required"`, `429`, and the terminal-cap message, each with its action flag; a new
  case in an existing web test (or a new `web/terminal-create-error.test.js` for a pure "plan the notice" helper)
  asserting that a `403 bootstrap_required` yields a notice with the "Finish setup" action and never an empty text.
  A census check: `grep -c "alert(" web/app.js` is 0 (added to `web/ci-config.test.js` style checks).
- **Verify on dev:** private instance before setup: click New terminal, see the toast with the action; exhaust the
  rate limit on a test instance and see the `429` text.
- **Undo:** revert.

### Slice 5. The doctor: all problems, the real port, one reader [security], size M

- **Goal:** the product doctor and the command-line doctor use the slice 1 check, report the port the server is
  really bound to, read the environment file as data, and check tmux.
- **Files:** new `backend/env-file.ts` (one parser and one writer with systemd's quoting rules; the Setup
  wizard's apply path at `backend/onboarding-doctor.ts:169-196` and `:1235-1320` uses it); new
  `scripts/doctor.ts`; `scripts/doctor.sh` becomes a short wrapper that runs it (the product still calls this
  path); `backend/onboarding-doctor.ts` (configured versus running port, tmux checks, unknown mode is an error);
  `backend/server.ts` (write `runtime.json` 0600 after binding; status reports the bound port instead of the
  fallback at `:4982`); `web/app.js` setup rows (show both ports when they differ); `docs/install-dedicated-server.md`
  verify section.
- **Tests that fail first:**
  - new `backend/env-file.test.ts`: values with spaces, quotes and other shell-special characters are written and
    read back exactly; the written form follows the single-quote rule of systemd.exec(5).
  - new `scripts/doctor.test.ts`: a file with `CF_ACCESS_TEAM_NAME=your-team-name` and a missing audience prints
    both as FAIL lines in one run; with no argument and no `runtime.json` it says so and does not probe port 4174;
    `DECKTERM_DOCTOR_ENV` is honoured; a tmux below 3.4 on `PATH` is a FAIL; it writes nothing under `/tmp` with a
    fixed name.
  - `backend/onboarding-api.test.ts`, new case: when the file says one port and the server is bound to another,
    `config.port` is the configured value, `runtime.port` the bound one, and a "port differs" warning exists.
- **Verify on dev:** private instance on a spare port with a settings file that names another port: the Setup panel
  and `bash scripts/doctor.sh` both show the difference; a placeholder file lists all problems in one run.
- **Undo:** revert; delete `runtime.json` from the private state folder (harmless if left).

## Part 2: one command that installs on a clean machine

### Slice 6. One unit template, size S

- **Goal:** one user-unit file that needs no editing replaces the hand-edited units, and the Setup wizard renders
  from it.
- **Files:** new `deploy/systemd/deckterm.service` (section 3.2 item 2); delete
  `deploy/systemd/deckterm-prod.service.example`; convert `deploy/systemd/deckterm-tmux.service.example` to an
  optional user unit with `%h` paths (not installed by default); `backend/onboarding-doctor.ts`
  (`buildSystemdSnippet` at `:832-853` returns the template's text); `backend/deploy-artifacts.test.ts` (line 12
  reads the new file; assertions unchanged; needs the operator's approval, see Design section 7);
  `deploy/README.md` (user units; correct layout; no tmux system unit); new user-unit backup pair
  `deploy/systemd/deckterm-backup.service` and `.timer` with `%h` paths for installer-made hosts (the
  `ops/systemd/` files keep describing the current production host and are not changed).
- **Tests that fail first:** new cases in `backend/deploy-artifacts.test.ts` (added, not changed): the new unit has
  no `User=` line, has `WantedBy=default.target`, `KillMode=process`, `NoNewPrivileges=true`, and contains no
  absolute home path; the wizard's snippet equals the template; the installer backup service uses `%h`. In CI, the
  fresh-install job (slice 10) runs `systemd-analyze verify --user` on the installed unit.
- **Verify on dev:** `systemd-analyze verify --user deploy/systemd/deckterm.service` from a scratch folder (no
  install, no enable).
- **Undo:** revert.

### Slice 7. First-install mode of the release driver [security], size M

- **Goal:** `deploy_release.sh --first-install <id>` installs the first release on a host with no state and no
  `current` link, and cleans up completely when it fails.
- **Files:** `scripts/deploy_release.sh` (flag parsing; the guarded branch described in Design 3.2 item 5; usage
  text); `deploy/README.md`.
- **Tests that fail first:** `backend/deploy-release.test.ts`, new cases only (it already runs the driver with
  fake `systemctl` and fake health): "first install on an empty host promotes, records a schema contract and starts
  the service"; "first install refuses when a state database exists"; "first install refuses when a current link
  exists"; "a failed first install removes current and the release folder, and the same id deploys on retry";
  "without the flag an empty host still fails at the backup as today" (pins the unchanged normal path).
- **Verify on dev:** in a scratch folder with `DEPLOY_ROOT`, `SHARED_ENV`, a spare `TARGET_PORT` and
  `CANDIDATE_PORT`, and a fake `SYSTEMCTL_BIN` that starts the server as a plain background process: first install
  succeeds; a second run without the flag performs a normal upgrade with a backup.
- **Undo:** revert. Production is unaffected: Deploy Main never passes the flag, and the driver change reaches
  production only through a later promotion.

### Slice 8. The installer and its root step [security], size L

- **Goal:** `scripts/install.sh` sets up a clean machine as described in Design 3.2, with `--uninstall`,
  `--purge`, `--adopt`, `--with-backup` and `--sudo`.
- **Files:** new `scripts/install.sh` (checks for Bun, then runs the TypeScript part); new
  `scripts/install.ts` (a pure `planInstall(facts, flags)` that returns the steps, plus the executor); new
  `scripts/install-root.sh`; `.env.example` (default `cloudflare-access`, no host paths); a new
  `.bun-version` or `package.json` `engines` field holding the pinned Bun version that CI, the installer and the
  doctor read.
- **Tests that fail first:**
  - new `scripts/install.test.ts` (pure plan): refuses EUID 0; refuses an existing state database, settings file,
    unit or `current` link (lists all that exist); `--adopt` plans no write to state; refuses `your-*` and
    `example.com` values and unknown modes; refuses `cloudflare-tunnel` without `--single-tenant` and with
    isolation; defaults `HOST=127.0.0.1`; picks a free port and candidate port; the root-step list is exactly
    `tmux curl rsync`, `loginctl enable-linger <user>`, the needrestart file (plus the broker only with
    isolation); the plan's printed text never contains a token; a second plan on an installed host is "nothing to do".
  - new `scripts/install-exec.test.ts` (executor in a temporary home with fake `systemctl`, `loginctl` and the
    driver): files land with modes 0700/0600; `install.json` has no secret keys; `--uninstall` keeps the state
    folder and settings; `--uninstall --purge` refuses unless the typed path matches.
- **Verify on dev:** run the executor in a scratch home (a temporary `HOME`) with fakes for `systemctl` and
  `loginctl`, as the tests do; no real unit is installed on the development host.
- **Undo:** revert; nothing is installed anywhere by this slice.

### Slice 9. tmux version check and optional private build, size S

- **Goal:** start-up and the doctor enforce tmux 3.4 or newer and warn about a client/server version split; a
  documented script reproduces the private build.
- **Files:** new `backend/tmux-version.ts` (parse `tmux -V`, including suffixes such as `3.8a`, `next-3.9`);
  `backend/startup-config.ts` (fail below 3.4 when `TMUX_BACKEND=1`); `backend/onboarding-doctor.ts` (version and
  split warning); new `scripts/build-tmux.sh` (the recipe of `docs/plans/2026-10-13-tmux-3.8-upgrade.md`, with the
  release checksum pinned in the script; no root); `docs/install-dedicated-server.md` (supported versions).
- **Tests that fail first:** new `backend/tmux-version.test.ts`: `tmux 3.4`, `tmux 3.8a`, `tmux next-3.9` parse;
  `tmux 3.3a` is below the minimum; garbage is "unknown" (a warning, not a crash); `startup-config.test.ts` new
  case for the minimum.
- **Verify on dev:** private instance with a `PATH` whose first tmux is 3.4, then 3.8: the doctor shows each;
  a fake `tmux` printing `tmux 3.2` makes start-up refuse.
- **Undo:** revert.

### Slice 10. A fresh-install test in CI, size M

- **Goal:** CI proves on a fresh hosted Ubuntu 24.04 machine that the documented install works end to end and
  survives a restart.
- **Files:** new `scripts/fresh-install-e2e/run.sh` and `scripts/fresh-install-e2e/fresh-install.e2e.test.ts`
  (reusing `scripts/isolation-e2e/mock-edge.ts` and its JWKS preload); `scripts/check-test-census.ts` (skip
  `fresh-install-e2e/` the way it skips `isolation-e2e/`; it is a privileged test with its own harness);
  `.github/workflows/ci.yml` (new job `fresh-install`, `needs: unit`, `ubuntu-24.04`, timeout 20 minutes).
- **The run:** probe that a freshly created user's `systemctl --user` works after `loginctl enable-linger`, and
  fail loudly if not; create the user; run `install-root.sh` and then `install.sh` from a `git archive` of the
  commit (from slice 12 on, from the built release archive) in `cloudflare-access` mode; add the test-only preload
  through a drop-in; then assert, in order: `systemd-analyze verify --user` passes; `KillMode` is `process`;
  an unauthenticated request is `401`; an authenticated terminal request before setup is `403 bootstrap_required`;
  `setup-token.ts --show` (run through a pseudo-terminal) gives a token that bootstraps the signed-in person; a
  terminal opens and echoes over its WebSocket; `systemctl --user restart deckterm.service`; the same terminal is
  listed and echoes again; a second `install.sh` reports nothing to do; `install.sh` on a host with state refuses;
  a `nginx` configuration without a sign-in source refuses to start with the slice 1 message; the job log and the
  user's journal do not contain the token value; `--uninstall` leaves the state folder.
- **Tests that fail first:** the job itself, added before slices 6-8 are merged on a branch, fails at "install.sh not
  found"; it goes green with them.
- **Verify on dev:** run `run.sh` only on CI (it creates users and needs passwordless sudo); locally, run its pure
  helper tests if any.
- **Undo:** revert the workflow job and the folder.
- **Optional extension (later, size S):** a second variant with the private tmux 3.8a build (cached), and a
  Playwright check of the first-run card if extra headers reach the WebSocket.

## Part 3: versioned releases

### Slice 11. Version number and changelog, size S

- **Goal:** the version is visible and changes with every release; every release has a changelog entry.
- **Files:** `package.json` (`1.0.0-rc.1` at the first tag, then per release); `backend/server.ts`
  (`/api/health` adds `version` from `package.json`; `release` unchanged); new `CHANGELOG.md` (Keep a
  Changelog, with an Unreleased section summarising this plan's slices); new `scripts/check-release-metadata.ts`
  and a CI step (unit job) that fails when `package.json`'s version has no heading in `CHANGELOG.md`;
  `docs/operations-guide.md` (how to cut a release).
- **Tests that fail first:** new `scripts/check-release-metadata.test.ts` (a missing heading fails, a present one
  passes, "Unreleased" alone is fine on `dev`); `backend/health-allowlist.test.ts` stays unchanged and green; a new
  case in an existing health test that `version` equals `package.json`'s version.
- **Verify on dev:** private instance: `/api/health` shows `version`.
- **Undo:** revert.

### Slice 12. Release workflow: archive, checksums, attestation [security], size M

- **Goal:** pushing a `v*` tag publishes `deckterm-<version>.tar.gz` with bundled runtime packages,
  `SHA256SUMS` and a provenance attestation; the driver can install from such an archive without the registry.
- **Files:** new `scripts/build-release.ts` (archive from `git archive` plus `bun install --production
  --frozen-lockfile --ignore-scripts` output, `VERSION`, a manifest of file hashes); new
  `.github/workflows/release.yml` (`on: push: tags: ['v*']`; permissions `contents: write`, `id-token: write`,
  `attestations: write`; runs the unit gate, builds, attests, `gh release create`; no deploy step);
  `scripts/deploy_release.sh` (when the incoming folder has the manifest: verify it, copy the bundled
  `node_modules`, skip `bun install`; otherwise unchanged).
- **Tests that fail first:** new `scripts/build-release.test.ts`: the archive has `node_modules` for exactly the
  three runtime packages and their dependencies and nothing from `devDependencies`; it has `VERSION` and the
  manifest; it has no `.env*`, `tests/`, `.github/` or `node_modules/.cache`; `SHA256SUMS` matches.
  `backend/deploy-release.test.ts`, new cases: "an archive with a manifest deploys without running bun install";
  "an archive whose manifest does not match its files is refused before promotion"; "a commit archive without a
  manifest installs dependencies as before".
- **Verify on dev:** build an archive locally into a scratch folder; deploy it with the slice 7 first-install into a
  scratch `DEPLOY_ROOT` with the network disabled for the driver step (for example `env -i` with no proxy and a
  bogus registry setting), and see it start.
- **Undo:** revert; delete any test tag and draft release (the owner decides whether a real tag is pushed).

### Slice 13. Upgrade and rollback for a server outside Deploy Main [security], size M

- **Goal:** one command upgrades a server from a release (downloaded or copied in) and one command rolls back,
  both reading `install.json`.
- **Files:** new `scripts/upgrade.sh` (download or `--archive/--sums`; verify checksum; verify attestation when
  `gh` exists, `--require-attestation` to make it mandatory; unpack into `incoming/<version>`; call the active
  release's driver); new `scripts/rollback.sh` (reads `install.json`, calls `rollback_release.sh`);
  `docs/upgrade-and-backup-runbook.md` (upgrade and rollback for installer-made hosts).
- **Tests that fail first:** new `scripts/upgrade.test.ts` (fake archive, fake driver): a wrong checksum refuses and
  leaves `incoming`, `releases` and `current` untouched; `--require-attestation` without `gh` refuses; a good
  archive calls the **active** release's driver (never the incoming one's) with the port, candidate port and unit
  from `install.json`; an already installed version is refused with a clear message; `rollback.sh` passes the right
  environment to `rollback_release.sh`.
- **Verify on dev:** in a scratch home: install release A with slice 8's executor and fakes, upgrade to B, roll back
  to A; every step leaves `current` where the output says.
- **Undo:** revert.

### Slice 14. Documentation sweep, size S

- **Goal:** the documents describe the one supported install and nothing host-specific.
- **Files:** `docs/install-dedicated-server.md` (rewritten around `install.sh`, the root step, the first-run card,
  the token rule, backups, upgrade, rollback, uninstall; Bun link to bun.com); `deploy/README.md` (installer layout
  first; Deploy Main as the owner's own path); `README.md` (remove the host-specific runtime section and absolute
  paths; publish-mode defaults match the code); `docs/operations-guide.md` (CI jobs list, branch protection text);
  `.env.example` (isolation comment, no host paths).
- **Tests that fail first:** `backend/deploy-artifacts.test.ts`, new cases: the install guide names
  `scripts/install.sh`, `setup-token.ts` and `upgrade.sh`; no file under `deploy/`, `docs/install-dedicated-server.md`
  or `.env.example` contains an absolute home path.
- **Verify on dev:** read-through by a fresh agent session following only the guide in a scratch home with fakes.
- **Undo:** revert.

### Slice 15. Company sign-in profile of the installer [security], size M

- **Goal:** one documented command, with the values the company's Entra administrator hands over, installs
  DeckTerm with company sign-in (Microsoft Entra ID through OpenID Connect, built in the company sign-in plan,
  slices O1 to O7) switched on; the installer never writes a settings file the server then refuses.
- **Files:** `scripts/install.ts` (options `--entra-tenant`, `--entra-client-id`, `--entra-key-file`,
  `--entra-cert-file`; the pure `companySignInSettings`; `gatherFacts` runs DeckTerm's own company sign-in check,
  `validateOidcConfig` of `backend/services/oidc-config.ts`, on the values and the real key and certificate files;
  the executor runs it again on the written file; the last lines); `docs/install-dedicated-server.md` (8.0 becomes
  the one command, the hand-made steps move to 8.0a); `scripts/fresh-install-e2e/` (a second CI pass);
  `.github/workflows/ci.yml` (job `fresh-install-signin`); `CHANGELOG.md`.
- **Tests that fail first:** `scripts/install.test.ts` (the settings written, every refusal of the options, the
  check's errors as refusals by option, the last lines); `scripts/install-exec.test.ts` (a temporary home with a real
  key made in memory: install, a missing, group-readable, linked or foreign key, a certificate of another key, the
  check of the written file, a second run, `--uninstall`, `--adopt`); `scripts/fresh-install-e2e/steps.test.ts`
  (the pure helpers of the CI pass); `scripts/upgrade.test.ts` (upgrade and rollback of such a server, a guard).
- **Verify on dev:** a private instance in production mode (no development flag) with the settings the installer
  writes, the test-only preload and the stand-in issuer of the CI pass: the short health answer, `/auth/login` to
  the configured issuer, a first sign-in, the setup token, a terminal echo.
- **Undo:** revert; nothing is stored. A server installed with the profile keeps running; `--uninstall` removes it
  as any other.

### Order and sizes at a glance

| # | Slice | Part | Size | Security review |
|---|---|---|---|---|
| 1 | One start-up configuration check | first run | M | yes |
| 2 | Token renews itself, never leaks | first run | M | yes |
| 3 | Launcher asks for what is missing | first run | M | no |
| 4 | Every refusal on the screen | first run | S-M | no |
| 5 | Doctor: all problems, real port, one reader | first run | M | yes |
| 6 | One unit template | installer | S | no |
| 7 | Driver first-install mode | installer | M | yes |
| 8 | Installer and root step | installer | L | yes |
| 9 | tmux version check, optional build | installer | S | no |
| 10 | Fresh-install CI job | installer | M | no |
| 11 | Version and changelog | releases | S | no |
| 12 | Release workflow and archive install | releases | M | yes |
| 13 | Upgrade and rollback commands | releases | M | yes |
| 14 | Documentation sweep | all | S | no |
| 15 | Company sign-in profile of the installer | installer | M | yes |

Slices 1-5 are independent of 6-14 except that 3 needs 2's `tokenExpiresAt`, 5 builds on 1, 8 needs 6 and 7,
10 needs 8, 12 needs 7, and 13 needs 12. Rough total: four to six weeks of slices.

## Needs a person

| What | Who | Recommendation | What can be built before it arrives |
|---|---|---|---|
| Approve that slice 6 points one line of `backend/deploy-artifacts.test.ts` at the new template (assertions unchanged) | Owner or operator | Approve: the test then guards the unit that installs actually use | Everything else in slice 6 |
| Run the new doctor once against production's settings before promoting slice 1 (agents may not read that file) | Owner | Do it at the promotion that carries slices 1 and 5 | All of part 1 |
| Version scheme and first number; who pushes release tags | Owner | SemVer; `v1.0.0-rc.1` at the next promotion after slice 11; the operator pushes tags only on the owner's word | Slices 11-13 with test tags in a fork or scratch repository |
| A licence file (README says MIT; there is none) | Owner | Add the MIT licence text the README already promises, before the first public release archive | Everything; the release workflow refuses to run without the file |
| Default first-owner method in the installer | Owner | The token (works in every mode and proves control of the server); `--owner-email` as an option for Cloudflare Access | Both are built in slices 2 and 8 |
| Dedicated service account on the company server | Owner with the company administrator | A dedicated account (for example `deckterm`) that runs only DeckTerm | Installer and CI use a freshly created user |
| Root on the company server, once | Company administrator | Run `install-root.sh` as printed; with isolation also the broker install from the isolation plan | The CI job runs the same root step on every change |
| Identity values | Company administrator | Entra ID values per the OIDC plan; for a Cloudflare rehearsal the Access team name and AUD tag | The mock Access edge in CI; the OIDC plan's mock provider |
| Host name, DNS, TLS, tunnel or proxy, firewall | Company administrator | Keep DeckTerm on loopback behind the company's proxy or tunnel | Nothing depends on them until go-live |
| Network rules: GitHub releases or copied archives; Bun source | Company administrator | Allow GitHub release downloads, or copy archives in and use `upgrade.sh --archive` | Offline upgrade is tested in slice 13 |
| tmux on the company server | Owner | Distribution tmux 3.4 first; the private build only if a 3.8 feature is needed | Slice 9 supports both |

## Out of scope

- Company sign-in (Entra ID through OIDC): its own plan. This plan only leaves a row for it in the validator's
  table of sign-in sources and an installer flag.
- Per-user isolation that survives a restart, the second-person guard and the broker: their own plan. The installer
  only calls the existing broker install in the root step when isolation is chosen.
- A container image, a Debian package or an apt repository.
- Deploying to more hosts from GitHub Actions; changing Deploy Main, production's units, layout or settings.
- Automatic updates.
- Moving the owner's current production server to the installer layout (possible later with `--adopt`; not part of
  this work).
- Signing archives with a project-held key (the GitHub attestation is used instead).
- Host-pressure protection and the service command family borrowed from T3 Code beyond install, upgrade, rollback,
  uninstall and doctor (audit item C6, later).

## Open questions

1. **Should `nginx` and `direct` stay as publish modes at all?** Recommended answer: keep `nginx` (it becomes
   useful with OIDC behind a company proxy) but refuse it at start-up without a sign-in source; drop `direct` from
   the installer and the wizard, and keep it only as a development value.
2. **Token lifetime: keep one hour?** Recommended answer: yes. With automatic renewal at start-up and a one-line
   renewal command, a longer lifetime gains nothing and keeps a usable secret on disk longer.
3. **Release identity for installer-made hosts: version or commit?** Recommended answer: the version string
   (`1.0.0-rc.1`) as the release folder name and `release` value, with the commit in `VERSION` and the changelog;
   Deploy Main keeps commit names, unchanged.
4. **Should Deploy Main later consume the release archive instead of its own commit archive?** Recommended answer:
   yes, after two releases have been installed on a test host through `upgrade.sh`; not in this plan, because it
   changes the production pipeline.
5. **Should the installer fetch Bun itself?** Recommended answer: no. It checks for the pinned version and prints the
   documented command; administrators often install runtimes their own way.
6. **Should `runtime.json` live in the state folder or the runtime folder?** Recommended answer: the state folder
   (0600), because the command-line doctor and agents already know where it is; it is rewritten at every start.
7. **Does the fresh-install CI job run on every push or only on `dev` and `main` and pull requests?** Recommended
   answer: on pull requests to `dev` and `main` and on pushes to `dev` and `main`, like the isolation job, to keep
   feature-branch CI fast.

## Delivery record

- **Slice 1, 12 December 2026.** Built as written, with these differences. The older mode name `cloudflare` stays
  valid (the README, `scripts/doctor.sh` and the Setup wizard's text still use it). Each problem carries a level
  (`error` refuses, `warning` is printed), so the warning about `DECKTERM_LEGACY_NO_BOOTSTRAP` travels in the same
  list. A mode that differs from a valid one only by case or spaces is refused like any unknown mode and is told its
  exact spelling, because the server matches the mode exactly everywhere else. One independent review (Codex, text
  only) and one re-check: the loopback rule now takes only a numeric `127.0.0.0/8` address, `localhost` or `::1`
  (a DNS name starting with `127.` passed before, in the old code too); a team name or audience made of spaces
  counts as missing; a value that does not look like a mode name is never printed. Accepted as designed: a server
  whose publish mode is an unknown string but which signs people in through Cloudflare Access works today (nothing
  reads the mode there) and is refused after this slice. The release driver's trial start refuses it before the
  switch, so the old release keeps running; a server updated by hand must run the check before its restart (slice
  13). Only start-up uses the check so far; the two doctors move to it in slice 5.
- **Slices 3 and 4, 11 December 2026** (`5abd97e`). Delivered together before this record existed: the empty
  workspace shows the two-step setup card, and every refusal that used a browser alert raises one toast with the
  reason and the fixing action. The card's expiry and renewal command came with slice 2.
- **Slice 2, 12 December 2026.** Built as written, with these differences. `tokenExpiresAt` is not stored: the status
  answer and the start-up line read it from the token file's time on each call, so a renewal shows at once. Start-up
  in `env_admin` mode removes a token file left over from token mode (an unused secret, and the sign the command
  uses to tell that a running server takes no token). A link or a folder at the token path is refused. The command
  needs an initialised state folder, and while a server runs it writes only when that server keeps a token file;
  otherwise it asks for a restart. The log and the command print UTC times; the page shows local time. The
  first-run card (`web/workspace-launcher.js`) shows the expiry and the renewal command, and asks for a new token
  once the time has passed. One independent review (Codex, text only): no P1; three P2s fixed (a setup request that
  had opened the old file refuses after a renewal instead of using up the new one, with a test that forces that
  order; the command checks for an owner again after writing; the command says when its expiry assumes the default
  lifetime).
- **Slice 5, 12 December 2026.** Built as written, with these differences. The Setup panel gets configuration
  problems from the command-line doctor's lines and calls the start-up check itself only for an unknown publish
  mode: calling it for every problem would turn an existing test red, and that test pins what the panel shows when
  the script is replaced. A placeholder value is the doctors' finding only; start-up still accepts it. The tmux
  rule (3.4 or newer) lives in `backend/doctor-rules.ts` until slice 9; the warning about a client and a server of
  different versions is left to slice 9. A missing `runtime.json` is a warning, so the doctor can run before the
  first start. One independent review (Codex, text only) found two serious and five smaller defects, all fixed with
  tests: programs are run only from the doctor's own `PATH`, never one the settings file sets; a rewrite keeps the
  file's owner and group or writes nothing; every rewrite is checked by parsing the result; a value that runs over
  several lines (an unclosed quote) is shown nowhere, and start-up lines print the bind host only when it looks like
  one; the health answer must name the release that `runtime.json` records; a link to a missing file is refused.
  The re-check closed both serious ones. Known limit: the doctor reports what systemd gives the service. Bun's own
  reader (the release driver's trial start, a development checkout) expands `$NAME` even inside single quotes and
  cuts an unquoted value at ` #`, so a value with `$` can read differently there. The installer (slice 8) must
  write values both readers take the same way.
- **Slice 7, 12 December 2026.** Built as written, with these differences, all on the side of refusing. Besides
  the plan's two conditions the mode refuses on: a `previous` link; any DeckTerm file in the state folder
  (`runtime.json` from slice 5 among them); any entry in the schema-contracts folder; something listening on the
  target port; a unit that is already active; a state folder that is not set in the settings file itself (it is
  never guessed, because the service may get another home folder than the driver); and a state folder that is the
  same as, inside or around a place the mode creates or removes. The unit is started with `start`, and stopped
  again after a failed or interrupted start. A release folder that was there before the run is never used or
  removed. "Verify on dev" was not run with the real backend (the driver installs packages from the registry);
  the test that installs and then upgrades with a backup covers the same sequence with stand-ins. One independent
  review (Codex, text only): one serious finding (a state folder inside the release folder would be removed by
  cleanup) fixed in two layers after the re-check, two smaller ones fixed. Not changed, with the reason: a release
  tree that plants a `RELEASE_ID` link and a racing rename of the release folder both need the release's own code
  or the service account; the order of `mkdir` and `chmod` before the checks and the candidate log dump are
  unchanged shared code of the normal path. Known limit: when the service started and wrote its state before the
  failure, a retry refuses until a person has looked at that state folder.
- **Slice 6, 12 December 2026.** Built as written, with one deliberate difference from the design: the unit does
  NOT set `NoNewPrivileges=true`. Every shell DeckTerm starts would inherit it, so `sudo` and other setuid programs
  would fail inside terminals, and per-user isolation reaches its root helper through `sudo` from the service
  itself, so a server with isolation could not start a shell. Neither running unit ever had the setting; only the
  removed example did. `deploy/README.md` shows the drop-in for a server that uses neither. Other differences: the
  unit also carries `Type=simple`, `RestartSec=3` and `TimeoutStopSec=10` (as the old units) and no
  `After=network-online.target` (a system target a user manager does not have); the optional tmux unit gets the
  same `PATH` line; the backup pair assumes the default state folder and says so (the installer must write a
  drop-in when another folder is used). The wizard shows the template whatever folder the server runs from, and one
  line naming the file when it cannot be read. The one approved change to an existing test: the line that read the
  removed example now reads the new unit, its two assertions word for word. For slice 8: the release driver's
  default deploy root is one account's fixed path, so the installer must always pass `DEPLOY_ROOT`; and
  `docs/install-dedicated-server.md` still carries a hand-written unit.
- **Slice 8, 12 December 2026.** Built as written, with these differences. `scripts/install.sh` (run as the service
  account, the Unix account DeckTerm runs under) refuses root, needs exactly the Bun named in the new `.bun-version`
  (one exact version, readable by plain bash, which `engines` is not) and starts `scripts/install.ts` without loading
  a `.env` or installing a package. The root step (`scripts/install-root.sh`, the only part that needs root) installs
  tmux, curl and rsync, turns on lingering and writes the needrestart exemption from text inside the script, so root
  reads nothing else from the release tree. The installer offers only `cloudflare-access` and, with `--single-tenant`,
  `cloudflare-tunnel`; `nginx`, `local` and `direct` sign nobody in and are refused. `--isolation` does not write
  `DECKTERM_OS_ISOLATION=1`, because start-up refuses isolation before an owner exists; it adds the broker (the root
  helper that starts each person's shells as their own Unix account) to the root step, which must then run from a copy
  of the release only root can write, and `--sudo` is refused for it. The unit name is fixed (`deckterm.service`, one
  install per account); `install.json` holds only non-secret facts; `--uninstall` refuses a host without that record,
  so a hand-made install cannot be removed by mistake. Setting values with `$`, quotes, a backtick, a backslash, a
  line break or ` #` are refused, not escaped, which closes slice 5's limit about the two settings readers.
  `.env.example` now defaults to `cloudflare-access` with `CF_ACCESS_REQUIRED=1`. One independent review (Codex, text
  only) of slices I4, I5 and 8 together raised C1 to C7 as serious and C8, C9 as smaller for the installer. The slice
  fixed all nine; the re-check found C2 (the root script's ownership walk) closed and C1 and C3 to C7 still open,
  which went to installer hardening H1 (below). Not run for real: the root step as root and the release driver (the
  script that copies and starts a release) against the package registry; the tests use stand-ins for systemctl,
  loginctl, sudo and the driver.
- **Slice 9, 12 December 2026.** Built as written, with these differences. `backend/tmux-version.ts` is now the one
  home of the minimum (3.4), the parser and the verdicts; `backend/doctor-rules.ts` no longer holds them. With
  `TMUX_BACKEND=1` start-up refuses an older tmux with one line under the key `PATH`, because the fix is which tmux
  comes first on the service's `PATH`; output it cannot read, or no answer within 2 seconds, is a warning. The version
  split (a tmux client and a running tmux server of different versions, which cannot always talk to each other) is a
  warning at start-up and in both doctors (the command-line and Setup-panel health checks); the server is asked on the
  instance's own socket only when the socket exists. The Setup panel shows the split line only where the server passes
  its socket; the command-line doctor skips the split check when the settings file sets `PATH`.
  `scripts/build-tmux.sh` reproduces the private tmux 3.8 build without root, compares the pinned checksum before
  unpacking, finds libevent with `find` instead of a fixed path, works on Debian and Ubuntu only, and prints the
  drop-in lines without writing them. Known limits: the server question was not tried against real 3.4 and 3.8
  servers, and the build script was run only with stand-ins (no download, no build). For promotion: a server with
  `TMUX_BACKEND=1` whose first tmux is older than 3.4 (3.2a on Ubuntu 22.04) refuses at its next start, and the
  release driver's trial start runs with `TMUX_BACKEND=0`, so it does not catch this before the switch.
- **Slice 10, 12 December 2026.** Built as written, with these differences. The CI job `fresh-install` (a test that
  installs DeckTerm on a clean hosted Ubuntu 24.04 machine) runs `scripts/fresh-install-e2e/run.sh`, which first
  proves on a throwaway account that a new account gets its own systemd once lingering is on, so a runner problem is
  never reported as an installer problem. It reaches the new account's systemd with `sudo -u` and a clean environment
  that sets `XDG_RUNTIME_DIR`, not `machinectl`, which would need a package the guide does not ask for. The run is 21
  named steps after the preflight, one per promise in the plan's order; after the first failure the later steps report
  which step broke. The root step runs as the two lines `install.sh` prints for a person. Three gaps the job met are
  now in `docs/install-dedicated-server.md`: how to make the service account, that Bun's install script needs `unzip`
  (the runner has it, so CI does not prove that sentence), and that the installer needs the account's own systemd,
  which a login starts and `su` or `sudo -u` do not. The test census skips only the privileged test file; its 22
  helper tests run in `test:unit`. The job runs on every push and pull request; the plan's open question 7 (only
  `dev`, `main` and pull requests) is still open, and whether `fresh-install` becomes a required status check is an
  open decision. The job passed on its first run and on every later commit of this stack. Known limit: the token leak
  check looks only for the token the test read, not the one the server wrote at its first start.
- **Doctor follow-ups, 12 December 2026.** Two follow-ups to slice 5's doctor (the health check on the command line
  and in the Setup panel), which read settings from the settings file only. First, `scripts/doctor.ts --unit <name>`
  also reads the unit's `Environment=` values (drop-ins included) from the account's own systemd, so a server whose
  unit sets the runtime environment no longer gets a false "no sign-in source". When both set a name, the settings
  file wins, as systemd documents. Second, per-user isolation with no-new-privileges (a process flag that makes `sudo`
  fail, and isolation reaches the broker, its root helper, through `sudo`) is said plainly: start-up refuses with one
  line naming the reason and the fix instead of the generic broker self-check failure, the Setup panel shows a failed
  check, and the command-line doctor with `--unit` reports it from the unit's `NoNewPrivileges=`. With isolation off
  the doctors only note that terminals cannot use `sudo`. The development and production units both report
  `NoNewPrivileges=no` and were not changed. Differences: start-up reads the flag only where the broker handshake runs
  (not in CI, tests or preflight); a tmux found only through the unit's `PATH` is run only when it is the same file as
  the doctor's own first tmux; two warnings were added (the unit names several settings files and none was given, or
  the given file is not the unit's); the doctor's first line now names what it read. Known limits: the reader of
  systemd's answer was checked against systemd 255 only (an older systemd is read as unreadable, not misread); the
  command-line doctor sees only an explicit `NoNewPrivileges=`, while the Setup panel reads the real process flag.
- **Installer hardening H1, 12 December 2026.** The follow-up to slice 8's review. C3 to C7 were fixed (a private
  primary group for group-writable unit folders, a check of every folder above what is written or removed, an install
  record that lists the files it created, the database and settings files kept out of the release folders, and the
  backup timer stopped before uninstall). C1 was kept as: `--sudo` runs exactly the two printed lines (copy the root
  script to a root-owned place, run the copy). One independent review (Codex, text only) of H1 found three serious
  points. (1) The folder check looked at the written path and the final path only, not at folders passed through a
  chain of links: fixed, the path is now walked one name at a time and every folder passed is checked. (2) A running
  session keeps a group it was removed from: ruled a stated limit, the same kind as directory-service groups; the
  guide tells the administrator to end that person's sessions first, because refusing every group-writable folder
  would lock out ordinary Ubuntu accounts. (3) The release the installer copies and runs as root was never checked:
  fixed for the root script and the unit files. The one re-check found two gaps in those fixes, both fixed: a link
  target that is not valid UTF-8 was read lossily (now read as bytes and refused), and only two kinds of files were
  checked while the release driver (the script that copies and starts a release) copies the whole checkout (the
  installer now walks everything the driver copies, with the same exclude list, kept equal by a test). Four smaller
  points were ruled outside the claim, because the actor in each is the trusted administrator, not another account: a
  file with identical content put at a recorded path, an empty drop-in folder, names starting with `.candidate-` in
  the shared folder, and a hand-made link that `systemctl disable` removes. Known limits: packages installed from the
  registry by the lock file are not checked; ACLs and directory-service groups are not read; the repository's type
  check covers `backend/` only, so `scripts/` is checked by a separate command for now (one type error in the
  uninstall plan was found that way and fixed).
- **Slice 11, 12 December 2026.** `/api/health` reports `version` from `package.json`; `CHANGELOG.md` starts with
  an Unreleased section in plain words; `scripts/check-release-metadata.ts` runs in the unit job and fails when the
  version in `package.json` has no heading in the changelog (before the first numbered release the Unreleased section
  alone passes); the operations guide says how to cut a release. Differences from the plan: the version stays
  `1.0.0` until the first tag (slice 12 sets `1.0.0-rc.1`); the start-up check's own health answer gets no
  `version` (a test pins its fields and the deploy gate does not need it). Only the installer reads the version
  today (the release folder name when a release has no `VERSION` file). For slice 12: a pushed tag must have its own
  heading, so the release workflow needs a strict mode, because "Unreleased only" passes this check. This slice also
  starts what the owner approved on 11 December (versions with a list of changes from the next promotion).
- **Slice 12, 12 December 2026.** A version tag can now produce a release that a server installs without the package
  registry. `scripts/build-release.ts` builds `deckterm-<version>.tar.gz` and `SHA256SUMS` from one named commit
  (`git archive`, never the working tree), with the runtime packages installed without their own scripts, a
  `VERSION` file and `MANIFEST.sha256` (every file with its SHA-256); `scripts/release-manifest.ts` is the
  manifest's format and its checker; the release driver, when the incoming folder has a manifest, checks every file
  before it creates anything and again on its copy, uses the bundled packages and does not run `bun install`;
  `.github/workflows/release.yml` runs on `v*` tags only (a strict tag-and-changelog check, the unit gate, the
  build, a provenance attestation, the GitHub release; no deploy step; pinned actions; only the publish job can
  write). Without a manifest the driver works as before. Differences from the plan: four runtime packages, not three
  (`oauth4webapi` came with sign-in; the set is read from `package.json`); the archive has one top folder and
  also leaves out `.claude/`, the two privileged test harnesses and every test file; two new settings of the
  driver, `REQUIRE_RELEASE_MANIFEST=1` (a folder without a manifest is refused) and `RELEASE_MANIFEST_SHA256`;
  the workflow repeats the unit job's steps instead of calling `ci.yml`; the version stays `1.0.0`, because
  cutting `1.0.0-rc.1` is the owner's release step. One independent review (Codex, text only) and one re-check.
  Fixed: a manifest inside an unpacked folder cannot stop someone who can write that folder from changing a file and
  its line together, so the driver takes `RELEASE_MANIFEST_SHA256` (the SHA-256 of the manifest as it is in the
  verified archive; slice 13's upgrade command computes and passes it) and both checks then also require the manifest
  itself to match; with a manifest both copies drop group and other write as they are made, so no installed file is
  ever writable by another account; the builder refuses when the install step added, changed or removed anything
  outside `node_modules` (content or executable bit), when `node_modules` is a link, when any `node_modules`
  folder holds a hidden entry, when a runtime package is not at the top level or a dependency does not resolve, and
  when the commit holds `RELEASE_ID`, `VERSION` or `MANIFEST.sha256`; the workflow builds outside the checkout
  and attests one exact path. Rejected, and the re-check agreed: a changelog heading inside a fenced code block (the
  changelog is written by the people who push the tag). Wording only: a hard link is a regular file, and the archive
  and the copy both make independent files. The three action pins were checked against the actions' own tags.
  Checks: `build-release` 17 cases, `release-manifest` 12, `deploy-release` 29, `check-release-metadata` 13,
  `ci-config` 19; a real build of a commit is reproducible (two builds, one checksum, repeated after the review's
  fixes). Before the review's fixes that archive was installed into a scratch deploy root with the registry
  unreachable, and a changed copy was refused before anything was touched; the driver's later changes are covered by
  its tests with fakes, not by a second real install. The tag run also type-checks `scripts/`. Known
  limits: the manifest holds content, not modes; a driver older than this slice ignores the manifest and installs
  from the registry, so archives become registry-free only once this slice is the running release; on a first
  install the driver and its checker come from the archive itself, so the archive's checksum and attestation must be
  checked before unpacking (slice 13); the workflow has never run, the first tag is its first run. For the owner
  before the first tag: cut `1.0.0-rc.1` (changelog heading and version in one commit), promote, push the tag;
  check once that the repository lets Actions create releases and attestations; decide whether a tag run should also
  run the end-to-end jobs.
- **Slice 13, 12 December 2026.** `scripts/upgrade.sh` moves a server that the installer set up to a published
  release, and `scripts/rollback.sh` takes it back to a release it still has. The upgrade gets the archive and
  `SHA256SUMS` (downloaded from the release page, or copied in with `--archive` and `--sums` on a server without
  internet access) into a private folder, checks the checksum, checks the provenance attestation when the GitHub
  command-line tool is installed and signed in to github.com (`--require-attestation` makes that mandatory), reads
  every name in the archive before unpacking (regular files and folders inside the one top folder only, no empty,
  "." or ".." part, no duplicate, `MANIFEST.sha256` present), unpacks into `incoming/<version>`, and hands over
  to the driver of the release that is running, from that release's folder and with a clean environment, with
  `REQUIRE_RELEASE_MANIFEST=1` and the SHA-256 of the manifest as it is in the checked archive. It only moves
  forward: an installed or older release is refused with a pointer to the rollback. Both commands read the port,
  the trial port and the unit from `install.json` through `scripts/install-record.ts`, which accepts only the
  installer's own record and rewrites its version after a verified switch. Differences from the plan: that third
  file; the record's version is updated; an older version is refused; and, decided for the owner, a failed
  attestation check refuses also without `--require-attestation` (only a missing or signed-out tool is "not
  checked"). One independent review (Codex, text only, together with isolation slice I11) and one re-check. Fixed:
  "signed in" is decided by a login for github.com, because the tool's overall status also fails for a stale second
  account and the check was then skipped although it could run (a tool too old for that question is asked for its
  status on github.com); a folder name with a second slash at its end is refused; the unpacked copy is made
  writable before it is removed, so an archive with a locked folder cannot block the next attempt; and the link to
  the running release is read again right before the hand-over. Rejected, and the re-check agreed: `install.json`
  reached through a linked parent folder (those folders belong to the account that runs the command and only it can
  write them; the record itself is refused when it is a link). Left as a stated limit although the re-check called
  it not fixed: between that last read and the driver taking the deploy lock, another upgrade or rollback by the
  same account could still switch the release, and the older driver would run (closing the moment needs the lock to
  be taken by the command and handed to the driver, a driver change). Checks: `scripts/upgrade.test.ts` 20 cases
  with stand-ins; an end-to-end walk in a scratch home with the real drivers: install 1.0.0, a
  refused upgrade, a driver call with a wrong manifest SHA-256 (refused before anything was switched), an upgrade
  to 1.0.1, a rollback to 1.0.0, each step checked against the link, the live health answer and the record. That
  walk ran on the tree as it was merged with `dev`, before the review's fixes changed `upgrade.sh`; the changed
  parts (the sign-in question, the name check, the last read of the link, the cleanup) lie before the hand-over or
  in the cleanup and are covered by the stand-in tests, not by a second walk. Known
  limits: `SHA256SUMS` comes from the same page as the archive, so it shows that the file is complete, not who
  built it (the attestation does; a company server should always pass `--require-attestation`); a server that
  cannot reach GitHub checks the attestation on another machine and copies the files in; only GNU tar is
  supported and a name that needs an escape is refused; the attestation flags have never run against a real
  release, because none is published yet; a server that holds a GitHub login but has no route to GitHub is refused
  (the check runs and fails), and the runbook names the way out; a server installed before this slice has no upgrade command in its
  running release and moves to one the way it was installed. For slice 14: the install guide should point to
  section 8 of the runbook, and the layout in `deploy/README.md` should name `incoming/`.
- **Slice 15, 12 December 2026.** Built as written, with these differences. The profile is chosen by its four
  options (`--entra-tenant`, `--entra-client-id`, `--entra-key-file`, `--entra-cert-file`) together with the
  existing `--public-origin`; there is no separate switch. It writes publish mode `nginx` with
  `DECKTERM_OIDC_REQUIRED=1` (the company sign-in design, section 7), not the publish mode `oidc` the design's word
  list foresaw: no such mode exists. The issuer (`https://login.microsoftonline.com/<tenant>/v2.0`) and the redirect
  address (`<public origin>/auth/callback`) are made from the values, so there is no option for them. Before anything
  changes, `gatherFacts` runs the server's own check (`validateOidcConfig`) on the values with the real key and
  certificate, and each of its errors becomes a refusal named by the option; the executor runs it again on the
  written settings file and removes what the run created if it refuses. The installer refuses besides: a missing
  option (with where its value comes from), an ID that is not a lower-case GUID, a multi-tenant name or a GUID of
  one repeated digit, a key or certificate value that is not an absolute path (never echoed), one file for both, a
  file inside the release, `~/apps/deckterm` or the state folder, and `--cf-team`, `--cf-aud`, `--owner-email`,
  `--single-tenant` or another `--publish-mode` with the profile. The CI proof is a second job,
  `fresh-install-signin`, on its own machine, not a second pass inside `fresh-install`: that job's 21 steps and its
  step budget (17 of 20 minutes) are pinned by tests. Its 21 steps (S01 to S21) follow guide 8.0 with a stand-in for
  Entra inside the test process (the in-process test issuer behind 127.0.0.1, reached through a test-only preload),
  DeckTerm in production mode with exactly the installer's settings, and script the first person's whole sign-in
  without a browser: `/auth/login`, the issuer's authorization step, the callback, the setup token, a terminal echo.
  Checks: `install.test.ts` 87 (12 new), `install-exec.test.ts` 81 (8 new), `fresh-install-e2e/steps.test.ts` 34
  (12 new), `upgrade.test.ts` 22 (2 new guards). The sign-in walk was rehearsed against a private instance in
  production mode with the stand-in and the preload; the CI jobs themselves have not run. Not decided here, and
  named in guide 8.0: the publish mode and the client address behind Microsoft's application proxy (the company
  server exposure design). Known limits: the key made by the guide's openssl command is exercised only in CI (the
  local rehearsal used a key made in memory); refusal lines from the server's check name the key's path, which the
  administrator typed.
  Fix round 1 after the independent review (Codex, text only): the executor now takes from the plan, not from the
  written file, that this is the company profile, requires the file to switch sign-in on with the planned tenant,
  client ID, issuer and redirect address, and always runs the sign-in check then; the key and certificate are
  compared with the release, `~/apps/deckterm` and the state folder also where every link leads, and as one file
  by device and inode (a hard link); `--public-origin` is also parsed as a URL (port 1 to 65535, an explicit
  `:443` refused, the value must be its own origin). Ruled not a defect: printing the installer's own fixed
  locations; a test now pins the output rule (no byte of the key, no ID or absolute path the administrator did not
  type, apart from the installer's own layout). Proven by a test, no change needed: DeckTerm's own check prints no
  file content and no resolved path for malformed files under a linked folder. Checks: `install.test.ts` 90,
  `install-exec.test.ts` 88.
- **Guided mode, 13 December 2026.** `bash scripts/install.sh --guide` asks the questions itself, for a first-time
  administrator who does not know which options are theirs: how people reach DeckTerm (a team behind Cloudflare
  Access, one person through a Cloudflare Tunnel, or a company with Microsoft Entra ID behind its own reverse proxy),
  the public address, what that way needs (never a secret: for Entra the paths of the key and certificate, with the
  paths of install guide 8.3 as defaults), per-user isolation for the two team ways, the daily backup (default yes),
  and whether to keep the default port, state folder and allowed folders. At most nine questions (Entra), four for a
  tunnel. It then prints the same install as one command and the installer's plan, and asks "Install now? [y/N]".
  The guide holds no rule of its own: after each answer the argument list so far goes through `parseArgs`,
  `gatherFacts` and `planInstall`; a refusal that names the question's option, or that only this answer brings in,
  is shown and the question asked again (three times at most); a refusal of a default it kept (the state folder is
  not empty) asks that question by itself; a key problem found once all four Entra values are known goes back to the
  key question. After the yes it calls `runInstaller` with that argument list, the same code path as the command.
  `--guide` stands alone (with any other argument, `--sudo` included, one line and exit 2), so the dialogue never
  leads to a root command; when the root step is needed the guide prints the plan and "After the root step, run
  this again:" with the command. An end of input (no terminal, a closed pipe) ends the guide with one line and nothing
  changed; an answer with a control character (an arrow key, a paste) is asked again; a pasted PEM key is read to its end, kept nowhere and the guide stops. A run with no arguments prints one
  line pointing to the guide first, then what it printed before; `--help` names the guide first. Stdin is read by a
  small line reader, because Bun's own line reading gave a last line without a newline again on every later call.
  `scripts/check-release-metadata.ts` now also fails when a release download line of the install guide or
  `README.md` names another version than `package.json`; section 1 of the guide starts with a "Which way in?"
  table and copyable lines that download release 1.0.0-rc.2 in the home folder, check it with `sha256sum -c` (and
  `gh attestation verify` with `upgrade.sh`'s options), unpack it and start the guide. Checks:
  `scripts/install-guide.test.ts` 20 cases with the installer's stand-ins (19 failed before the change, one is the
  guard that flag-driven runs print exactly the plan); among them, for each of the three ways the output after the
  yes equals a flag-driven run of the printed command byte for byte, with the same settings file and install record,
  and a "no" or an end of input at any question leaves the box unchanged with no command run but the reading calls.
  `check-release-metadata.test.ts` 19 (6 new, 4 failed before). A side-by-side run of the previous `install.ts`
  and this one over 24 flag-driven runs (the three ways installed, at the root step, with `--sudo`, installed
  twice; refusals; uninstall and purge; adopt; as root) gave identical output, exit codes, files and tool calls; only
  a run with no arguments, `--help` and a usage error differ, by the new first line and the usage text.
