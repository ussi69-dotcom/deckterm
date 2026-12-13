# Per-user isolation whose sessions survive a restart: implementation plan

This is the second half of one plan. The design (the situation today, the options, the recommendation and the
security invariants, with every internal name explained) is in [2026-12-12-isolation-survives-restart-design.md](./2026-12-12-isolation-survives-restart-design.md); read it first.

## Implementation plan

Rules for every slice:

- Merge each slice alone into `dev` through a `feature/*` branch; the unit gate, `bun x tsc --noEmit` and the CI
  `isolation-e2e` job must be green.
- Tests first: the named tests are written and seen failing before the change.
- A new `*.test.ts` goes into `package.json` `"test:unit"`. Tests that load the foundation state run as their own
  chained `bun test` call (as `foundation-users`, `foundation-os-isolation` do today); pure tests join the first list.
  Tests that use `mock.module` for the broker client also get their own call, since the mock is process-wide.
- "Security code: yes" means one independent review before it lands (per the operator's rules, one Codex review
  for a batch of small changes).
- Verification on the development instance (port 4174) can only show that legacy behaviour is unchanged: the
  instance runs without isolation and nothing may be installed on its host. For every slice: gate green; restart
  `deckterm-dev.service` with an open terminal running `sleep 3600` and check it is still there and attached
  afterwards; Settings > Users still loads. The isolation proof is the CI job.
- Undo: `git revert` of the slice's merge commit. New tables stay behind empty, which the release driver accepts.
  A newer broker stays compatible with older server code (`check` prints `ok`), so reverting server code never
  requires a broker reinstall.

### Slice I1. Guard: no second person without isolation unless a trusted team is declared (M2)

- Goal: with isolation off, adding a person, granting to a non-owner or re-enabling a user is refused unless
  `DECKTERM_TRUSTED_TEAM=1`.
- Security code: yes. Size: S.
- Files: `backend/services/team-guard.ts` (new), `backend/server.ts` (the three routes; boot audit row and log
  line), `.env.example`, `web/users-admin.js` (show the refusal sentence), `docs/security-model.md` (§5, one
  paragraph), `backend/foundation-users.test.ts` (one environment line, see 5.9), `package.json`.
- Tests that fail first:
  - `backend/services/team-guard.test.ts` (pure, first list): the full table of isolation on/off × declared or not
    × bypass on/off × action; refuses only with isolation off, not declared, bypass off.
  - `backend/foundation-team-guard.test.ts` (own call): isolation off, no declaration: `POST /api/users` answers
    409 `team_requires_isolation` and writes an audit deny row; a grant to a member and a re-enable are refused the
    same way; a member created before keeps creating terminals; with `DECKTERM_TRUSTED_TEAM=1` all three succeed
    and boot wrote `team.trusted_declared`; with `DECKTERM_OS_ISOLATION=1` the guard is not consulted.
- Development instance: unchanged (bypass on). Optionally a private instance on 4291-4299 without the bypass, to
  see the refusal sentence in Settings > Users.
- Undo: revert; no schema change.
- Note: planned in the small-security-gaps batch; skip if already landed there.

### Slice I2. Broker version handshake (M13)

- Goal: the server knows which broker protocol is installed and refuses to start under isolation when it is
  outside its range; file drift is reported.
- Security code: yes (broker). Size: S.
- Files: `scripts/broker/deckterm-broker` (constants, `check --json`), `backend/services/broker-client.ts`
  (`brokerCheckDetailed`, pure `decideBrokerCompatibility`), `backend/server.ts` (start-up, `server.ts:12385-12404`),
  `backend/onboarding-doctor.ts` (one check line), `package.json`.
- Tests that fail first:
  - `backend/broker-version.test.ts` (pure): broker `{protocol 2, from 1}` with server needing 2 passes; `{1,1}`
    refuses `broker_too_old`; `{3,3}` refuses `broker_too_new`; plain `ok` output reads as protocol 1; different
    hashes with a compatible protocol give "start, warn".
  - `backend/broker-version-schema.test.ts` (pure, loads the Python file): `check --json` has the keys, the hashes
    match files written to a temporary folder, and plain `check` still prints exactly `ok`.
  - Alice-and-Bob: new negative boot "isolation with a protocol-1 broker refuses (broker_too_old)".
- Development instance: no change (isolation off).
- Undo: revert; a protocol-2 broker still answers plain `check` with `ok`.

### Slice I3. Mapped homes reload from the database (part of M3, R7 c)

- Goal: after a restart under isolation a mapped member can open files and terminals in their home without the
  owner saving the mapping again, and deleting a mapping revokes the home grant after a restart.
- Security code: yes. Size: S.
- Files: `backend/services/foundation-state.ts` (migration: `os_mapping_roots`; load and backfill in
  `initializeFoundationState` when isolation is on), `backend/services/os-mapping-eligibility.ts` (home check as a
  pure function), `backend/server.ts` (mapping create records provenance; delete looks up the home root there),
  `scripts/isolation-e2e/harness.ts` (`restart()`; `ALLOWED_FILE_ROOTS` no longer lists the homes, comma
  separator), `scripts/isolation-e2e/alice-bob.e2e.test.ts`, `package.json`.
- Tests that fail first:
  - `backend/foundation-roots-reload.test.ts` (own call): isolation on, map a user, re-initialise: the home is in
    `state.roots`; a suspended mapping's home is not; a root dropped from `ALLOWED_FILE_ROOTS` does not return; a
    home that became group-writable is not loaded; with isolation off nothing extra loads; delete after re-init
    revokes the `root.use` grant.
  - Alice-and-Bob: "after a restart alice browses her home and opens a terminal without re-mapping".
- Development instance: no change (isolation off). Check the Files panel as usual.
- Undo: revert; the provenance table stays empty and unused.

### Slice I4. Broker protocol 3: server proof, fixed formats, fixed options

- Goal: the broker can prove a tmux server is DeckTerm's own, answer the few pane questions DeckTerm needs, and
  start servers with DeckTerm's pinned options.
- Security code: yes (broker, root boundary). Size: M.
- Files: `scripts/broker/deckterm-broker` (`verify-server`; exact-format allowlist for `display-message`; fixed
  options when starting a server; `PROTOCOL = 3`), `backend/services/broker-client.ts` (`brokerVerifyServer`),
  `backend/services/brokered-tmux-backend.ts` (`sessionLiveness`; pipe armed only when `#{pane_pipe}` is 0;
  `getSessionInfo` through the allowed format, no hard-coded fallback path; drop the refused `history-limit` call),
  `package.json`.
- Tests that fail first:
  - `backend/broker-protocol-schema.test.ts` (pure, loads the Python file): `verify-server` accepts only positive
    integers; a cgroup line with `/deckterm-tmuxsrv-1003.scope` as a whole component passes and one with
    `deckterm-tmuxsrv-1003.scope-x` or another uid fails; a status text with another real uid fails;
    `display-message` accepts the three exact formats and refuses any other, including one containing `#(`.
  - `backend/services/brokered-tmux-backend.test.ts` gains: liveness is "missing" only when the scope is inactive
    or the verified server lacks the session, "unknown" on exit 71 or a timeout; the pipe is not re-armed when
    `#{pane_pipe}` is 1. (Adding tests to this file is allowed; existing tests stay.)
  - Alice-and-Bob: a marker printed by alice's shell after attach reaches the server (pipe stays open); history
    holds more than 2,000 lines.
- Development instance: no change.
- Undo: revert; the server code before this slice ignores the new requests.

### Slice I5. Revocation also ends sessions that are not attached

- Goal: disable, suspend, delete and drift end every active brokered row of the user and stop their scope, whether
  or not a terminal is attached in memory.
- Security code: yes. Size: S.
- Files: `backend/server.ts` (`killUserSessions` under isolation; the drift path at 6806-6809), `package.json`.
- Tests that fail first: `backend/foundation-isolation-revocation.test.ts` (own call, mocked broker client): an
  active brokered row with nothing in memory is ended and `kill --tmux-server` is called on disable; the same for
  drift; legacy mode calls neither.
- Development instance: no change (isolation off); the legacy disable path is unchanged.
- Undo: revert.

### Slice I6. Write the binding when a brokered terminal is created

- Goal: every new brokered terminal records who, which account, which mapping version and which tmux session.
- Security code: yes (identity data). Size: S.
- Files: `backend/services/foundation-state.ts` (migration: `brokered_session_bindings`; write and read
  functions; retention deletes bindings of ended rows), `backend/server.ts` (write after the post-registration
  re-check, `server.ts:8845-8884`), `backend/services/brokered-tmux-backend.ts` (read `session_created` after
  `new-session`), `package.json`.
- Tests that fail first: `backend/foundation-isolation-binding.test.ts` (own call, mocked broker client): a
  brokered create writes one binding with the mapping's `updated_at` and the creation time from `list-sessions`; a
  create refused by the re-check writes none; a legacy create writes none; retention removes the binding with the
  row.
- Development instance: no change (legacy creates write nothing).
- Undo: revert; the table stays.

### Slice I7. Adopt verified sessions at start-up (M3 core)

- Goal: after a restart under isolation every session that passes A1-A9 keeps running and reconnects; every other
  one is ended with a precise audit reason.
- Security code: yes. Size: L (split into a pure-module commit and a wiring commit if the review is easier).
- Files: `backend/services/isolation-adoption.ts` (new, pure decision), `backend/server.ts` (isolation branch of
  `reconcileSessionsOnStartup`; background attach after the port opens; brokered branch of
  `restoreRecordedTmuxSessionNow`; server requires protocol 3), `scripts/isolation-e2e/harness.ts` and
  `alice-bob.e2e.test.ts` (restart suite), `docs/security-model.md` (restart behaviour), `package.json`.
- Tests that fail first:
  - `backend/services/isolation-adoption.test.ts` (pure, first list): one case per line of the table in 5.4, plus
    pre-upgrade rows, a null creation time, and "two rows of one user, one replaced".
  - `backend/foundation-isolation-restart.test.ts` (own call, mocked broker client): a seeded active brokered row
    with a matching binding stays active and gets an `isolation_reconcile_adopted` row; the shared tmux backend is
    never asked about it; a broker timeout leaves the row active with no audit row; scopes are stopped only for the
    revocation reasons; a `GET /api/terminals` for an adopted row attaches through the per-user backend.
  - Alice-and-Bob `describe("restart")`: alice's shell survives (marker and shell process id); bob disabled while
    stopped: rows ended, scope gone; alice re-mapped while stopped: not adopted; a uid change on a third throwaway
    account: mapping suspended; a server bob started himself on his socket: not adopted, row ended, audit reason
    `isolation_reconcile_foreign_server`; rows written before the upgrade (no binding): ended once.
- Development instance: legacy restart behaves as before (the legacy branch is unchanged).
- Undo: revert; start-up returns to ending everything. The broker stays at protocol 3, which older code accepts.

### Slice I8. A brokered attach exit is a detach

- Goal: a dying attach client no longer ends a brokered row while its tmux session lives; the server re-attaches.
- Security code: yes (lifecycle). Size: S-M.
- Files: `backend/server.ts` (`closeAndRemoveTerminal` and `runTmuxReattach` use the per-user liveness),
  `package.json`.
- Tests that fail first: `backend/brokered-attach-exit.test.ts` (own call, mocked broker client): attach exit with
  the session alive keeps the row active and schedules a re-attach; with the session missing ends it; during
  shutdown does nothing. `backend/attach-exit-liveness.test.ts` stays green unchanged. Alice-and-Bob: kill alice's
  attach client process; the row stays active and the shell is reachable again.
- Development instance: legacy attach-exit behaviour unchanged.
- Undo: revert.

### Slice I9. Isolation tests for what Alice and Bob skip (M9)

- Goal: CI covers offboarding, caps, uploads and Trash under isolation.
- Security code: no (tests only). Size: S-M.
- Files: `scripts/isolation-e2e/alice-bob.e2e.test.ts`, `scripts/isolation-e2e/setup-accounts.sh` (a third
  account if not added in I7).
- Tests (new, must pass): disabling a user with an attached and a detached session ends both and stops the scope;
  per-user and global caps with two people; an upload over 2 MiB is refused with the named limit; delete into Trash
  and restore as the mapped account; a member cannot read another member's Trash.
- Development instance: not applicable.
- Undo: revert.

### Slice I10. Agent signals, history and copy under isolation (M5, first)

- Goal: badges, "needs you" alerts and the live folder work for brokered terminals.
- Security code: no (uses requests added in I4). Size: M.
- Files: `backend/server.ts` (`syncTmuxRuntimeState`, `getTmuxSessionInfo` and `captureTmuxPane` take the
  terminal's backend), `package.json`.
- Tests that fail first: `backend/brokered-runtime-sync.test.ts` (own call, mocked broker client): runtime sync of
  a brokered terminal asks its own backend for pane info and capture and never the shared one; an empty answer
  never overwrites the recorded folder. Alice-and-Bob: running a known agent-like command in alice's shell sets the
  running state.
- Development instance: legacy badges unchanged (a terminal running an agent still shows its badge).
- Undo: revert.

### Slice I11. Pasting an image under isolation (M5)

- Goal: a pasted image lands where the person's agent can read it.
- Security code: yes (a write path). Size: M.
- Files: `backend/server.ts` (clipboard route: known, enabled user; under isolation write through the file helper
  into a fixed folder in the person's home), `backend/services/fs-executor.ts`, `package.json`.
- Tests that fail first: `backend/foundation-clipboard-isolation.test.ts` (own call): under isolation the image is
  written through the brokered executor into the person's folder and the returned path is inside their home; an
  uninvited or disabled actor is refused; legacy mode is unchanged. Alice-and-Bob: alice pastes, her shell can read
  the file, bob cannot.
- Development instance: pasting an image in a legacy terminal still works.
- Undo: revert.

### Slice I12. A clear "not available here" for every remaining gap (M5)

- Goal: no button under isolation leads to an unexplained 403.
- Security code: no. Size: S-M.
- Files: `backend/server.ts` (`/api/foundation/status` lists unavailable surfaces), `web/access-denied.js`
  (sentences for `os_isolation_unsupported` and `os_isolation_pending` per surface), the buttons for tasks, git
  network actions, operators, quick-open and upload, `web/feature-guide.js`, `package.json` only if a new test file.
- Tests that fail first: `web/access-denied.test.js` gains one case per surface (allowed: adding tests); a status
  test asserts the list is empty with isolation off.
- Development instance: no change visible (isolation off; the list is empty).
- Undo: revert.

### Slice I13. Documents that match

- Goal: an administrator can read what isolation does, what survives a restart, and how to reinstall the broker.
- Security code: no. Size: S.
- Files: `docs/security-model.md` (§3 statuses, §8.1, restart behaviour, one isolation instance per machine),
  `.env.example` (stale isolation comment at lines 56-60, trusted team), `README.md` configuration table,
  `AGENTS.md` (runtime configuration table).
- Tests: none; the docs follow the code merged in I1-I12.
- Undo: revert.

### Slice I14. A granted folder reached through a link; git under the broker speaks English

- Goal: file operations work in a granted folder whose own path goes through a symbolic link (a folder in a home
  under a linked `/home`), with the same safety as git and search; links below the granted folder stay refused. The
  broker starts git with `LC_ALL=C`, so "not a repository" is read correctly whatever language `broker.json` sets.
  Design: section 5.13 of the design document.
- Security code: yes (broker and file helper). Size: S.
- Files: `scripts/broker/deckterm-broker` (the two root spellings for the file helper; `LC_ALL=C` for git),
  `scripts/broker/deckterm-fs-helper` (uses the broker's resolution for the root it was made for),
  `backend/onboarding-doctor.ts` and `backend/server.ts` (a doctor line for a linked granted folder with an installed
  root helper that is not this release's copy), `backend/git-readonly.ts` (comment), `scripts/isolation-e2e/`
  (`setup-accounts.sh`, `harness.ts`, `alice-bob.e2e.test.ts`), `docs/security-model.md`,
  `docs/install-dedicated-server.md`, `docs/product-guide.md`, `CHANGELOG.md`, `package.json`.
- Tests that fail first:
  - `backend/fs-helper-contract.test.ts` gains: with the broker's two spellings a linked granted folder is listed,
    read, written and moved; a link inside it is still refused; a resolution to `/` is refused; a resolution named
    for another root is not used. The existing "refuses a symlinked ROOT" case stays as it is: without the broker the
    helper follows no link.
  - `backend/broker-child-env.test.ts` (pure, first list): `spawn` with the `fs` profile records both spellings in
    the child's environment, other profiles do not; git's environment has `LC_ALL=C` with any configured language.
  - `backend/broker-version.test.ts` gains the doctor line's cases.
  - Alice-and-Bob: git status and branches in a folder of alice's that is not a repository answer "not a repository",
    and a path call there gets git's own error; a granted folder reached through a root-made link is listed, read,
    written and trashed, and a link inside it is refused.
- Fix round 1 (the independent review's P1, a link another account can place): for git, search and the file helper
  the broker resolves the granted folder by its own trusted walk (`resolve_granted_path`) instead of
  `os.path.realpath` and refuses a link that anyone but root or the person could have put there or could replace
  (`cwd_link_untrusted`, 403 with one sentence in the file, git and search routes); the legacy executor strips the two
  root variables. Tests: `backend/broker-granted-walk.test.ts` (pure, first list), `backend/foundation-link-untrusted.test.ts`
  (own call, mocked broker client), new cases in `broker-child-env`, `fs-executor`, `broker-version`; Alice-and-Bob "a
  granted folder that another account replaced with a link".
- Fix round 2: the server never resolves a link the broker would refuse. Under isolation the allowed-folder list
  (root and the service account trusted) and a person's home (root and the person) are resolved, when stored, by
  `backend/services/trusted-path.ts` (the broker's rule on path names); a folder behind an untrusted link is stored as
  spelled, marked `link_untrusted`, and named by the Setup doctor. Tests: `backend/trusted-path.test.ts` (pure, both
  walks over one table in `backend/test-support/granted-walk-cases.ts`), `backend/foundation-trusted-roots.test.ts`
  (own call); Alice-and-Bob "a link swapped in before a start"; the I14 linked-folder case now uses a link in
  dtalice's own home.
- Development instance: no change (isolation off).
- Undo: revert. The broker protocol stays 3, so a server before this slice works with the new broker and the new
  broker with it.

Order and dependencies: I1 (independent) · I2 → I4 → I7 · I3 (independent, needs the harness restart helper it
adds) · I5 before I7 · I6 before I7 · I8 after I7 · I9 after I8 · I10 after I4 · I11, I12, I13 last. All broker
changes (I2, I4) land before anyone installs the broker on the company server, so the administrator installs it
once.

# Needs a person

| What | Who | Recommendation | What can be built and tested before it arrives |
|---|---|---|---|
| Accept Option A (adopt after verification) over B | Owner | A; B does not meet his decision that sessions survive a restart. | Everything; the plan is written for A. |
| Grant changes and adoption (Q1) | Owner | Same rule as the running server: own sessions survive a grant removal; disable and mapping changes end them. | Everything; the stricter variant is a one-line change in the decision table. |
| The trusted-team declaration (M2): name and default | Owner | `DECKTERM_TRUSTED_TEAM=1`, default off, set only by the administrator in the environment. | Slice I1 complete. |
| Whether an admin may type into a member's terminal (M10) | Owner | Already asked in the audit; this plan does not depend on it, but an adopted session follows the same attach rules as a live one. | All slices. |
| Install the broker once on the company server (root), add colleagues to `deckterm-users`, give each colleague their own Unix account without `sudo`, homes owned by them and not group- or world-writable | Company administrator | Install only after I2-I7 are merged (protocol 3), with the installer from the installation plan; one isolation-mode DeckTerm per machine. | All of it, proven in CI on a GitHub machine. |
| Where colleagues' accounts come from (local or a directory service) and whether uids are ever re-used | Company administrator | Never re-use a uid of a former colleague; DeckTerm suspends such a mapping anyway (A5). | Drift tests run in CI. |
| Groups, shared folders and network mounts that match the grants (M11) | Company administrator | Give shared project folders a group per project; never make a home group-writable. | A doctor check can list each mapped account's home mode and groups (later, small). |
| tmux and systemd on the company server | Company administrator | systemd is required; tell us the tmux version so `broker.json` `tmux_path` is set at install. | CI uses Ubuntu 24.04's tmux. |
| Optional: run `scripts/isolation-e2e/run.sh` by hand on a disposable virtual machine | Anyone with root on a throwaway machine | Only if a CI run is unclear; never on a shared or production host. | Not needed for any slice. |

Nothing here needs production. The new tables are created, empty, in production's database at the next owner-
approved promotion of `dev` to `main` (additive migrations, which the release driver accepts); production behaviour
does not change, because it runs with isolation off.

# Out of scope

- Company sign-in with Entra ID (OIDC), which has its own plan. Today isolation trusts only Cloudflare Access
  identities (`foundation-authorization.ts:166-170`); the OIDC plan must add its source there. Adoption itself does
  not depend on the sign-in source, because it checks the stored user, not a request.
- Containers or virtual machines per person (rejected in July for 1.0).
- Surviving a reboot of the machine (section 5.12).
- Tasks under isolation, network git through the broker, recordings, per-person CPU and memory limits beyond the
  broker's scope properties (M7), the admin screen (M4), settings and Trash keyed by identity (M6, the rest of M12).
- Two isolation-mode DeckTerm instances on one machine (scope names are per uid, not per instance).
- Installing or changing anything on a real server, including the development host's own broker installation.
- Production (`main`) and its service.

# Open questions

1. **Q1. Should a grant removed while DeckTerm was stopped end the person's sessions at adoption?** Recommended:
   no. The running server keeps a person's own sessions when a grant is removed; adoption should not be stricter
   than a running server, or a restart would change outcomes. Disable and mapping changes end sessions in both.
2. **Q2. Broker files differ from the release but the protocol fits: warn or refuse?** Recommended: warn (log,
   audit row, doctor line). Refuse only when the protocol does not fit; an administrator may run a locally patched
   broker, and a refusal would end everyone's access.
3. **Q3. Attach adopted sessions at once or only when someone opens them?** Recommended: verify before the port
   opens, attach in the background after it opens, four at a time, so agent alerts keep flowing for sessions
   nobody is watching.
4. **Q4. Sessions created before the upgrade have no binding. Adopt them on uid alone?** Recommended: no. End them
   once at the first start after the upgrade with `isolation_reconcile_unbound` and say so in the release notes.
   No company colleague uses isolation yet, so nothing real is lost.
5. **Q5. Declare a trusted team in the environment or in the database?** Recommended: environment
   (`DECKTERM_TRUSTED_TEAM=1`). It is an installation decision by whoever runs the machine, not a button an admin
   can press in the browser, and it is audited at every boot.
6. **Q6. Refuse to start when isolation is off and more than one person already exists without the declaration?**
   Recommended: no; log and doctor warning only. A start-up refusal would lock existing installs out; the guard on
   adding people is enough to stop the problem growing.
7. **Q7. Name the server scope per DeckTerm instance so two instances can share a machine?** Recommended: not now.
   Document one isolation instance per machine; revisit when the broker protocol next changes for another reason.

## Delivery record

- **Slice I2, 12 December 2026.** Built as written, with these differences. A third test file,
  `backend/broker-version-startup.test.ts`, runs the real entry point with a stand-in `sudo` and broker, so the
  start-up path is proven without root. The refusal prints as plain lines, like a configuration refusal, through its
  own error class. The doctor line reports what start-up found and does not call the broker again. A file that either
  side could not hash counts as differing: a warning, never a refusal. The start-up broker calls have a 10 second
  limit. Consequence for a server with isolation on: this release needs protocol 2 and a broker installed before it
  counts as protocol 1, so run `scripts/broker/install-broker.sh` again as root BEFORE the server moves to this
  release (the new broker still answers older servers with `ok`). No server runs with isolation on today. One
  independent review (Codex, text only): no P1; the new Alice-and-Bob case now restores the broker after a failed
  install too. That case needs root and runs only in CI.
- **Slice I2 in CI, 12 December 2026.** The Alice-and-Bob suite ran 60 cases with none failing, the new
  protocol-1 refusal among them.
- **Slice I3, 12 December 2026.** Built as written, with these differences. Start-up also requires the exact
  `root.use` grant and that the stored path still resolves to itself (no symbolic link on the way). A record is
  written only with isolation on; databases from before the migration, and mappings made with isolation off, are
  recorded by a backfill from the `root.provision` audit rows at every start with isolation on. The home check
  moved to `os-mapping-eligibility.ts`, one rule for the mapping route and start-up. The end-to-end harness no
  longer lists the homes in `ALLOWED_FILE_ROOTS` (the old value used a colon and named no real folder), and gains
  `restart()`. One independent review (Codex, text only), four findings fixed with tests: the backfill ignores
  audit rows older than the current mapping; the delete route removes the mapping, revokes the home grants and
  removes the records in one transaction, and start-up revokes the grant of a record whose mapping is gone; every
  mapping is backfilled whatever its status; the mapping route checks and provisions the home's real path. Open
  follow-ups: a mapping suspended across a restart gets its home back only at the next start after it is
  reactivated; the delete route's second source (the account's current home) compares paths as written, so a home
  behind a linked parent is found only through its record. The new restart case runs only in CI: its first run
  failed on its last line (it expected one `os_mapping.create` audit row where one mapping writes two) while
  everything it is about passed; with the count taken before and after the restart, the suite ran 61 cases with
  none failing.
- **Slice I4, 12 December 2026.** Built as written, with these differences. The broker (the root helper that starts
  each person's shells as their own Unix account) now speaks protocol 3, and the server sends the new requests only
  when the start-up handshake read 3 or newer; with an older broker everything behaves as before. `verify-server`
  became a proof the broker owns: a request that may start a person's tmux server takes a per-account lock, starts the
  server in its scope (the systemd unit that holds that person's tmux server) and records the listening process (from
  the kernel's peer credentials, with its start time and the boot id) in a root-only file. `verify-server --uid N`
  takes no pid for the proof; it answers proven, not proven or "cannot tell", never turning "cannot tell" into proven.
  The fixed options are the five DeckTerm pins on its own servers, not three. `display-message` accepts four exact
  formats (the pane path is read last and whole). A tmux value ending in `;` is refused, every scope gets a 3-second
  stop timeout with SIGHUP, and a start that cannot be recorded is stopped again. One approved assertion changed
  (protocol 2 to 3). One independent review (Codex, text only) and one re-check. A1 (a person can replace their own
  tmux server inside their own scope) was rejected as an accepted limit, because every consumer of the "proven" answer
  touches only that same account's own terminals (liveness, the capture pipe, later adoption); slice I7's brief must
  keep that rule. Fixed in the slice: A2 (the process's control group must equal the unit's, exactly) and A4 (every
  `#` of a folder name is doubled, so tmux opens it literally and runs nothing); the smaller A5 and A6 were fixed too.
  A3 (a tmux server that starts outside its scope) went to hardening H1. Known limits: the proof holds at one moment,
  because the socket folder is the person's own; a host with only cgroup v1 always answers "cannot tell". The two new
  Alice-and-Bob cases (the CI suite that runs real accounts as root) check that the capture pipe stays open and that
  history keeps more than 2,000 lines.
- **Slice I5, 12 December 2026.** Built as written, with these differences. Under isolation, disable, mapping suspend,
  mapping delete and drift (DeckTerm finds the person's Unix account changed) now end every recorded active brokered
  session of the person, also those with no terminal in memory, and ask the broker (the root helper that runs each
  person's shells as their own Unix account) to stop the person's tmux server scope (the systemd unit that holds their
  shells). A stop that fails still ends the rows, and writes a deny audit row `scope_stop_failed` and one log line; a
  success also writes an allow row. The suspend and delete routes changed too, so the scope is stopped once, with the
  uid read before the mapping changed. Added after the first report: mapping a person who already has another account
  (another name, uid or gid) is refused with 409 `mapping_exists`, and an account still held by another person's
  mapping with 409 `account_held`; the broker's `kill` no longer reports a failed stop as success; the server's kill
  call has a 10-second limit. One independent review (Codex, text only) raised B1 to B5; the slice fixed them (a stop
  counts only when systemd says inactive or failed and the control group is empty on a cgroup v2 host; delete blocks
  the mapping before its first wait and deletes only after a proven stop; units of raw-mode sessions (terminals
  without tmux) are stopped one by one; only rows really ended are counted). The re-check closed B5 and found further
  cases of B1 to B4, which went to hardening H1. Known limits: a broker installed before this slice still reports a
  failed stop as success and the server cannot tell, so reinstall the broker from this release; after a failed stop
  the person's tmux server may run on until the next revocation or a reboot; in raw mode the idle reaper still leaves
  a row active.
- **Slice I6, 12 December 2026.** Built as written, with these differences. Every new brokered terminal (isolation on,
  tmux backend) gets one row in the new table `brokered_session_bindings` (migration 13, a new table only, so a
  rollback still works), written in one guarded statement after the post-registration re-checks. The binding records
  who made the terminal, the Unix account, the mapping version and the tmux session; slice I7 will read it to decide
  which sessions to adopt after a restart. The table also stores the tmux session name, which the design left
  implicit. When the creation time cannot be read, no row is written (the design wrote a row with an empty time); the
  terminal keeps working and will not be adopted. `broker_protocol` may be empty, because the start-up handshake does
  not run in CI, tests or preflight. The creation time is asked only of a protocol-3 broker, so no binding is written
  where the handshake is skipped; the Alice-and-Bob harness (the CI suite that runs real accounts as root) builds its
  own environment, so the handshake runs there, and I7 must keep it so. The mapping version must be unchanged from
  before the spawn to the write. Retention deletes a binding with its ended row. Raw (non-tmux) brokered terminals and
  linked views get no binding. No broker change was needed. Two smaller notes of the re-check are kept for slice I7's
  brief: a session renamed between `new-session` and `list-sessions`, and `parseSessionCreated` with a malformed
  second line. The Alice-and-Bob job in CI ran green on the merged stack.
- **Isolation hardening H1, 12 December 2026.** The follow-up to the review of slices I4 and I5 (its points A3 and B1
  to B4). In the broker (the root helper that starts each person's shells as their own Unix account): a controlled
  start of a person's tmux server that fails is undone under the same lock; a stop counts as proven only on an explicit
  answer (a status without a `ControlGroup` line, or a group without `populated 0`, is "cannot tell"); a registry
  entry that exists but cannot be read is a refusal; the pipe command is handed to tmux literally, percent signs too.
  In the server: revocation stops first and ends a session row only after every stop that covers it is proven, so a
  row whose stop failed stays active and the next attempt finds it; a row without a binding gets its own unit stop
  whatever today's backend setting is; terminal creates in flight are counted per person and a revocation waits for
  them (at most 10 seconds) before it stops; one lock per Unix account runs around a mapping delete, a mapping create
  and every other revocation, so a late stop never reaches an account already given to someone else; with isolation
  on, a mapping delete goes through the revocation itself and keeps the mapping suspended until the stop is proven
  (delete again retries); a create refused after registration stops its own unit and keeps its row. Existing tests
  changed: the slice I5 tests that expected a row `ended` after a failed stop now expect `active` (the same
  unreleased slice); the broker test for a missing registry entry now also asks systemd; and the part of
  `backend/foundation-os-isolation.test.ts` that reaches a broker installed on the machine runs only when that broker
  speaks protocol 3. One independent review (Codex, text only) found one serious and two smaller points. Serious: a
  person can start something under their account outside DeckTerm's units through the system's own tools (their
  service manager, at, cron), and it survived a mapping delete. The broker has a new read-only request, `uid-idle`,
  and a mapping delete asks it after the stops are proven: processes found answer 409 `account_has_processes`, "could
  not find out" (also a broker older than this release) answers 409 `account_idle_unproven`; the mapping stays
  suspended either way. Smaller, both fixed: `kill` with a missing registry entry now checks the unit derived from
  the session id; both refusals after registration keep the row of every brokered terminal. The one re-check closed
  the two smaller points and found two faults in `uid-idle`, both fixed: a process name could show a false `Uid`
  line, and a name that is not valid UTF-8 made every delete answer 409 (the status file is now read as bytes, split
  on the newline only, and must hold exactly one `Uid` line). Its third point was ruled a stated limit, not fixed:
  the look is one moment, and a chain of short-lived processes can slip past it. Evidence for the ruling: a job
  scheduled for later (one crontab line) leaves no process at all, so even a count the kernel keeps atomically could
  not make a used account safe to hand over; disable, the real off-boarding step, does not ask the question; and
  `docs/security-model.md` now says that an account one person used is never given to another person. A count
  through the kernel's per-user task limit stays a possible later slice with a review of its own. The Alice-and-Bob
  suite in CI (real accounts, as root) ran 64 cases with none failing, among them the new one: a job started through
  the person's own service manager blocks the delete until root ends it. Known limits: a row kept active after a
  failed stop has no terminal in memory, and slice I7 decides what start-up does with it; disable and suspend answer
  200 when a stop was not proven (an audit row and a log line say so, and the person stays blocked); with no mapping
  no scope is stopped and the rows stay active; a process of another tenant of the machine under the same number (a
  container without user namespaces) is counted too, which only blocks; with isolation off, a delete does not wait
  for a stop (a server without a broker must still be able to delete a mapping). For a server with isolation on:
  install the broker again from this release before the server moves to it, or every mapping delete answers
  `account_idle_unproven`.
- **Slice I7, 12 December 2026.** Under isolation a restart no longer ends every session and stops every person's
  tmux server. Each recorded session is judged by a pure decision module (`backend/services/isolation-adoption.ts`):
  it is given back and attached in the background only when it is brokered, has its binding, the person exists and is
  not disabled, the mapping is exactly the one the binding recorded, the account still has that uid and gid and is
  eligible, the broker proves the tmux server is its own, and that server lists the session once, well formed, with
  the recorded creation time. Every other row is ended with one `isolation_reconcile_*` reason; a scope is stopped
  only for a revocation reason, through the existing revocation path; a row the broker cannot tell about stays active
  and unattached and is judged again when it is next opened. A brokered row is never asked about on the shared tmux
  server. The server now requires broker protocol 3 under isolation (an older broker refuses start-up with
  `broker_too_old`), so "an older broker leaves every row unknown" cannot happen after a successful start. Differences
  from the plan: the test harness keeps its port across a restart (session names follow the port); the background
  attach starts when the start-up step returns; a missing or changed mapping never stops a scope; a session named on
  two lines or on a malformed line is ended as replaced without a kill. One independent review (Codex, text only)
  found no way a session reaches another person, and five points. Fixed: decisions that need no broker answer are
  applied before the first broker question and each account's rows as soon as that account answers, so one slow
  account no longer holds back taking access away from another person; the session list is indexed once and a list
  over 1 MiB reads as unreadable; a row with no binding has its own broker unit stopped first and is ended only on
  proof; a person found disabled at start-up also loses their sign-in rows. Rejected and written into
  `docs/security-model.md` as a limit: a person who renames their own sessions right after the check can make their
  own row show another of their own sessions, as they can on a running server at any time. The one re-check confirmed
  the fixes and the ruling and found one more case, fixed: two paths that prove the stop of the same row's unit ended
  it twice in the audit log. Checks: the decision module 42 cases, the restart file 17, the Alice-and-Bob suite in CI
  70 cases with none failing (six new restart cases with real accounts, all passing on their first run). Known limits:
  rows left unknown are retried only when someone opens them; a session ended as "mapping changed" keeps running
  unreachable in the person's own server until their next revocation or a reboot; an attach client that dies still
  ends its row (slice I8); after a restore the runtime sync still asks the shared tmux server for pane details of a
  brokered terminal (slice I10); the session namespace must stay the same across a restart. For a server with
  isolation on: install the broker of this release before the server moves to it.
- **Slice I8, 12 December 2026.** Under isolation the exit of a terminal's attach client (a kill, the memory killer, a
  detach) no longer ends the session. `closeAndRemoveTerminal` asks the person's own tmux server through that
  account's backend: only a session proven missing ends the row; alive, no answer, a timeout or a failed probe
  detaches, and the server re-attaches through slice I7's adoption decision (after 1 s, 5 s and 30 s, then it waits
  for a browser). During shutdown nothing is ended or re-attached; with isolation off nothing changed; the shared
  tmux server is never asked. A second defect was found on the way and fixed here: a revocation removes a terminal
  and keeps its row until the stop of the person's processes is proven, but the attach client it kills then exited
  and that exit ended the row anyway. After a failed stop nothing retried, and the row could end before its
  `terminal.revoked` audit row was written (the earlier hardening tests never fired that exit). The exit now leaves
  such a row to the revocation. One independent review (Codex, text only) and one re-check. Fixed: a refused
  re-attach no longer resets its retry count while the row stays active (it used to retry every second for as long as
  the root helper failed); a handle replaced by a newer one can no longer act on an empty slot (every handle takes a
  number when it registers); a revocation marks all of the person's brokered terminals before its first wait, and the
  exit reads the mark at the exit and again at the database write (the second read came from the re-check and is a
  second line with no test that fails without it: the write follows the exit at once); a re-attach in flight when
  shutdown begins changes nothing; a restore repeats its local checks after the pane reads. Rejected: a person who swaps their own tmux
  server between the root helper's proof and the session list can make their own session look gone (the re-check
  disagreed; it decides only that person's own row, gives them nothing they could not do by ending the session, and a
  revocation stops their scope whatever the rows say; written into `docs/security-model.md` beside the limit it
  belongs to); and swapping one's own sessions after the adoption check, slice I7's stated limit (the re-check
  agreed). Checks: `brokered-attach-exit` 15 cases (a new file, in which the mocked kill fires the exit),
  `attach-exit-liveness` 14 unchanged, the restart file 17, hardening 10, revocation 20, and one new Alice-and-Bob
  case in CI that kills a real attach client as root. Also in that suite: the case where a person replaces their own
  server failed once in CI on a documentation-only commit, because `kill-server; new-session` back to back can
  reach the dying server; the script now retries and logs, a failure prints that log, and a failed "while stopped"
  step starts the server again so later cases are not taken down with it. Known limits: each server-side re-attach
  writes one audit row; after the three retries a row kept by an unproven stop stays active and unattached until
  someone opens or lists it, a later revocation or the next start; a handle whose attach was already being started
  when shutdown begins or a revocation lands is not chased further; a brokered row without a binding goes the way of
  the adoption decision when its attach dies (its unit stopped, the row ended); raw-mode brokered terminals and
  linked views still end on exit; the runtime sync still asks the shared server for pane details (slice I10). For
  slice I9: the new Alice-and-Bob case leaves one more active terminal of the first test person, and killing the
  attach client as root is an easy way to make the detached session the disable case needs.
- **Slice I9, 12 December 2026.** Five cases for the Alice-and-Bob suite (the CI job that runs DeckTerm with per-user
  isolation, real Unix accounts and root) cover what it skipped: an upload over the 2 MiB limit of isolation is
  refused and writes nothing, and a small one lands as the person's own file; a deleted file goes to the person's own
  Trash as their account and comes back on restore; another person cannot list, restore, purge or read that Trash;
  disabling a person ends their attached and their detached session, closes their socket and stops their tmux server
  while the other person's terminal keeps running; the per-person and the server-wide terminal caps hold with two
  people, and an ended terminal frees its place. The harness gained `bootEnv` (extra settings for one start), which
  the caps case sets and resets. No product code changed. The cases run only in CI.
- **Slice I10, 12 December 2026.** Under isolation the runtime state of a terminal (the folder its shell is in,
  whether a command or an agent runs, the screen the agent badge reads) is asked of the person's own tmux server
  through that account's backend. Before, the shared server was asked and knew nothing, so such a terminal showed no
  agent state and a stale folder. Everything that server answers is the person's claim and is treated so: the claimed
  folder is kept apart (`reportedCwd`), only shown, never used for an access check, and only after the same sync
  also got a usable screen capture; a folder that is not absolute, is longer than 4096 characters or holds a control
  character (C0, DEL, C1) is ignored; the service account runs no git command in a claimed folder (the git detectors
  are skipped for these terminals and rows); an attached operator session is not looked for; the process list is
  read only when `/proc/<pane pid>` belongs to the person, and anything else reads as "cannot tell". Every answer of
  the root helper has a byte limit (16 MiB for the history capture, 1 MiB for the visible screen, 256 KiB
  otherwise); past it both reads stop at once, the helper gets SIGTERM and, two seconds later, SIGKILL, and a
  timeout escalates the same way. The pace: one sync, which is three runs of the root helper, at most every 10
  seconds while the terminal prints and every 60 seconds otherwise. With isolation off nothing changed. One
  independent review (Codex, text only) and one re-check. Fixed after the review: the shown folder is written only
  after a usable capture; C1 characters are refused; the restore path reads a pane process that is not the person's
  as "cannot tell", like the sync; going over a limit stops both reads and ends the helper for certain; the limited
  read keeps one buffer that doubles up to the limit; the visible-screen capture has its own smaller limit. Fixed
  after the re-check, in a small follow-up with its own review (it rode with slice I11's): with a limit on one
  stream only, both reads can still be stopped; a limited read that goes over cancels its own source, also when the
  caller's callback throws; the limit test's cleanup ends only a process that still runs its stand-in. Worded: the
  pace counts syncs, not helper runs. Rejected: the owner check of the pane process and the process list are read
  at different moments, so a reused process id could put another account's process into the list (the re-check
  disagreed without naming a wrong fact; what the list can add to a person's own terminal is an agent name, an agent
  state and an agent session id, never a command line; reading the owner from the same process list is queued).
  Checks: `brokered-runtime-sync` 11 cases, `broker-exec-limit` 11, `brokered-sync-pace` 6,
  `brokered-tmux-backend` 30, and one Alice-and-Bob case in CI (a known agent command in the first person's shell
  sets the running state, and her live folder follows her shell). Known limits: SIGKILL reaches the `sudo` process
  only, so a helper child that ignored SIGTERM would stay until it ended by itself (the helper is the project's own
  program and does not ignore it); the screen capture the agent badge's screen rules take is not paced by this
  slice; the answers of the file helper and of the git helper have no byte limit yet; three helper runs per sync
  show in the sudo log.
- **Slice I11, 12 December 2026.** Under isolation a pasted image lands where the person's shell, and the agent in
  it, can read it: `<home>/.deckterm-clipboard/`, written by the file helper as that person (folder 0700 when
  DeckTerm creates it, file 0600, never replacing anything); nothing goes into the service's folder. Before anything
  is written the route applies the gates of a file upload (a known, enabled person with an active Unix account link;
  every refusal audited), and the account's home must be a registered root the person may use. Before this slice the
  route had no access check at all. After a paste, the person's own images there that were older than an hour when
  the folder was listed are removed as that person, at most 20 per paste, only names the route gives. A second,
  separate fix rode along: with isolation off the route also had no check, so an identity that passed the edge but
  was never invited, or was disabled, could write up to 10 MiB into the service's folder; it now needs the legacy
  bypass (CI, tests, development), the edge-protected tunnel mode (where a disabled known person is still refused)
  or a known, enabled person, and each refusal is audited. One independent review (Codex, text only, together with
  installer slice 13) and one re-check. Fixed: the cleanup's name check allows at most six characters after the
  time, as the route writes them. Rejected, and the re-check agreed: a person who swaps a file in their own
  clipboard folder between the listing and the removal can lose that file (the folder is theirs, the removal runs as
  them, nobody else's file is reachable). Checks: `foundation-clipboard-isolation` 16 cases (path and modes, every
  helper call as the person, a planted link refused, each refusal with its audit row, isolation off for an
  uninvited, a disabled and a known person, the tunnel mode, the legacy bypass) and one Alice-and-Bob case in CI
  (her shell reads the file, his gets "Permission denied", the service's folder gains nothing). Known limits: the
  transfer middleware in front of every `/api` route has read the request body (at most 10 MiB, one transfer per
  person at a time) before any route check runs, so a refused caller can hold that much memory briefly; old images
  are removed only at the next paste; the folder's mode is not tightened when the person made the folder
  themselves; a disable that lands while a paste is in flight does not stop that paste; the 10 MiB limit stays
  under isolation, where a file upload is capped at 2 MiB.
- **Slice I12, 12 December 2026.** Built as written, with these differences. The one list of what does not work under
  isolation is `backend/services/isolation-surfaces.ts`: tasks, network git (push, pull, fetch), operator views,
  quick-open's file list and uploads over the root helper's 2 MiB limit, each with the reason its refusal sends. Both
  deny functions accept only a surface of that list with their own reason (a type check, so a new refusal cannot
  miss the list), the network-git refusal, the operator attach and the upload limit read their entry, and
  `GET /api/foundation/status` answers it as `runtime.unavailableSurfaces` for everyone (empty with isolation off;
  under `runtime` because the status keeps its top-level keys for people who are not the owner). The operator attach
  now refuses through the unsupported deny (reason `os_isolation_unsupported`, counted and audited, was
  `os_isolation_operator`), and the brokered upload refusal (still 413) names its surface and limit. The files
  refusal inside the file-access check stays a backstop that no route reaches under isolation and is not listed.
  The page keeps the list from the status answers it already fetches (no new request) and `web/access-denied.js`
  has one sentence per surface. Buttons: Pull, Push and Fetch are disabled with the sentence as their hint (like
  Pull without an upstream) and auto-fetch stops; the Tasks panel shows the sentence in its status line and asks the
  server nothing, and the task badge stops polling; operator rows stay hidden (the server lists none) and a refused
  attach shows the sentence in its toast; quick-open shows one row that explains, through a toast, instead of files
  (a new line in `web/feature-guide.js`); an upload over the limit is explained through the explorer's own failure
  notice before anything is sent. With isolation off nothing changes. Known limit: the diff preview of an untracked
  file under isolation is still empty, without a sentence.
