# The company install proven end to end, and the root helper's freshness

Delivery record, 2026-12-14. Branches `feature/iso-install-ci`, `fix/root-helper-freshness`,
`fix/helper-refusal-exit-status` and `fix/helper-followups`. Released as 1.0.0-rc.4.

## In plain words

A company server runs DeckTerm with company sign-in and per-user isolation: every colleague's
terminals, files and git run under their own Unix account. Until this change no automated check
installed DeckTerm that way through the installer, and after an upgrade nothing but the Setup
panel told an administrator that one root-owned program was left at the older release. Now a CI
job installs the company's exact setup on a clean machine each time the code changes, upgrades it
and rolls it back, and the three commands an administrator runs (`upgrade.sh`, `rollback.sh`, the
installer) say whether a step is left and print it. None of them runs anything as root.

Words used here. The **root helper** is the set of three root-owned programs in
`/usr/local/lib/deckterm` (`deckterm-broker`, `deckterm-capture`, `deckterm-fs-helper`) that
start each person's programs as that person; a release does not carry it into place. The **root
step** is `scripts/install-root.sh --isolation`, run by an administrator from a root-owned copy of
a release; it installs the root helper. A **kept release** is one still in
`~/apps/deckterm/releases`. The **stand-in issuer** is the in-process fake of Microsoft Entra ID
that the sign-in CI pass already uses.

## 1. The finding

The work started from one question: after an upgrade, does anything tell an administrator that
the installed root helper is the older release's copy? Only the Setup panel's doctor did, to a
person who opens it. A release that needs a newer helper protocol refuses to start; a release
that only ships a changed helper program keeps running with the old one, silently.

Reading the tests first showed a larger gap. `isolation-e2e` proves the wall between two people,
but with the test harness's own setup of the helper. The four `fresh-install` jobs prove the
installer, but never with `--isolation`. So the path a company takes (the installer with
`--isolation`, the root step from a root-owned copy, the first owner, isolation switched on, a
colleague's Unix account linked) was written in the guide and run by nobody. That proof became
the main deliverable; the freshness lines came second and are tested inside it.

## 2. What changed, and the decisions

### 2.1 The CI job `fresh-install-isolation`

`bash scripts/fresh-install-e2e/run.sh --isolation`, on its own GitHub-hosted Ubuntu 24.04 machine,
25 minutes at most. Every command comes from the guide or from the installer's own output, read
with exact patterns; `steps.test.ts` checks that each guide command is really in the guide.

| Steps | What they prove |
|---|---|
| U01 to U08 | The service account, Bun, the release, the key and certificate; the installer with `--entra-*` and `--isolation` stops at the root step and prints it; the root-owned copy is made by the printed lines; the root step runs; the installer then installs and starts DeckTerm, with isolation not yet on. |
| U09 to U11 | The first person signs in at the stand-in issuer and becomes the owner with the setup token; isolation is switched on as the installer's last line says; the running server reports it. |
| U12 to U15 | Two colleagues get Unix accounts by the guide's three commands, are added and linked through the routes the Users panel uses, and each opens a terminal: the shell's own `id` and root's `ps` both name the colleague's account. One colleague cannot attach to the other's terminal, cannot list or read the other's files through DeckTerm, and gets "Permission denied" from their own shell. |
| U16, U17 | A restart of DeckTerm keeps a colleague's terminal, with the same shell under the same account. The Setup doctor says the helper's protocol fits and its files match. |
| U18 to U23 | A stand-in next release (a higher version, one changed helper program) is installed with the guide's offline upgrade command; the upgrade, the installer and the doctor each name the older helper; the root step runs again from a root-owned copy of the new release; after the printed restart the helper fits; a rollback says the helper is the newer release's copy and needs nothing. A colleague's terminal is still there after the upgrade, the root step and the rollback. |
| U99 | The job log, the journal and the helper's log hold no setup token, no session cookie and no line of the private key. It runs even after an earlier step broke. |

What it cannot show: a reverse proxy in front (the doctor's one failed line is "nginx is not
installed"), a real Entra tenant, and a release downloaded from GitHub (the archive is built
on the machine and copied in as root, as the guide says for a release that is not published).

### 2.2 The comparison

`scripts/root-helper-check.ts` reads the installed helper as data and never runs it. A program
**fits** when it is a regular file that root owns, that group and others cannot write, that
everybody may execute, and whose SHA-256 equals the release's copy; the helper fits when all
three do. The answer is one of: fits, missing, differs (with the names of the programs), or not
compared (the release's own copy cannot be read). When it differs, the copy of every kept
release is compared too, so the answer can name the release the installed helper **is**, and
whether that release is older or newer than the one asked about (by Semantic Version; the id of
a development checkout is never ordered).

Whose helper it is comes from the helper's settings file (`/etc/deckterm/broker.json`): this
account, another account, unknown, or unreadable.

### 2.3 What each command says

- **`upgrade.sh`**, after a success: "Checked" when the helper fits or is a newer kept release's
  copy; "One more step is left for an administrator" with the root step and the restart when it
  is an older kept release's copy; "One more step may be left" with a condition an administrator
  decides by a fact when it is no kept release's copy; "Not checked" with the reason when the
  comparison cannot run. The exit status stays 0. After a stopped upgrade it also says whether
  the helper can be the reason, and where the reason is (the lines above, or the service's log,
  with the `journalctl` command).
- **`rollback.sh`** says the same after a rollback; the usual case there is a newer helper,
  which needs nothing.
- **The installer**, run again on an installed server with isolation in its settings file,
  compares the helper with the **running** release: an older or missing helper ends with the
  root step and exit status 1 instead of "Nothing to do"; a newer one is "Nothing to do" with
  one more line.

### 2.4 Decisions

- **The tools print and never act.** None of them runs the root step or `sudo`. Dropped: an
  upgrade that reinstalls the helper itself (it would need root from the service account).
- **Name the release, do not hedge.** The first wording said "unless a newer helper was kept on
  purpose"; an administrator who did not do the rollback cannot answer that. The tools now say
  which kept release's copy it is. The condition remains only for a copy of no kept release.
- **A helper that serves another account is a refusal**, as is a settings file this account
  cannot read: one machine holds one root helper, and printing a root step there would rewrite
  the settings another DeckTerm uses. Dropped: two installs sharing one helper.
- **The installer compares with the running release**, not with the folder it is run from, so
  an installer kept from an older release never asks for an older helper.
- **A published release is recommended for per-user isolation**; for a development checkout the
  archive is built as root from a clone that root owns. No new mechanism was built for it.
- **The deploy's trial start still skips the helper.** That is a recorded decision of the
  release driver (the trial constructs no brokers) and was not changed.
- **The helper's refusals count only with its exit status.** The server showed a calm sentence
  for two refusal lines of the helper (a folder that is gone, a folder reached through a link
  another account could change) whenever the line appeared in the error output. It now also
  requires the helper's own exit status, 71.
- **Not built:** a walk through folder descriptors in the comparison (it only prints; what root
  runs is checked by the root step and the helper themselves); one root-owned folder per
  release; widening the comparison to the sudoers drop-in.

### 2.5 Two limits to know

- `upgrade.sh` and `rollback.sh` are the **running** release's, so these lines first appear one
  upgrade later: an upgrade from a release up to 1.0.0-rc.3 prints none of them. The guide and
  the changelog say so and point at the installer, which belongs to the new release.
- "A newer helper needs nothing" holds only while the helper serves every older protocol
  (`COMPATIBLE_FROM = 1` in `scripts/broker/deckterm-broker`). A test in
  `backend/broker-version.test.ts` pins that constant and names the three sentences to rewrite
  when it is raised.

## 3. The review

One outside review and one re-check of the security-relevant change, on the text only. The
review found three serious points and five smaller ones; all were taken except one part noted
under "Not built" above:

- the installer never asked whose the installed helper is (now a refusal for another account);
- three places still ordered a replacement where a newer helper needs none (now the tools name
  the kept release);
- `upgrade.sh` and `rollback.sh` could be stopped before they began by the optional helper
  lines (now the load is the condition itself, behind a regular-file test);
- a release copy that cannot be read was reported as "differs" (now "not compared");
- the size limit bounded the size seen, not the bytes read; "fits" ignored the execute bits; the
  running release was named from the folder's name alone.

The re-check closed one point, narrowed two (a settings file that exists but cannot be read; the
hedge an administrator cannot answer) and found three in the new text (a wait for ever on a
named pipe, an uncaught parse error, a rollback that could not compare and said nothing). All
were fixed in the third and last fix round. A later read found that a checkout whose version is
a pre-release was still ordered by text; fixed with a test seen to fail first.

## 4. Evidence

- The unit gate: 5,352 tests, no failure; type checks of `backend/` and `scripts/`, the test
  census and the release metadata check pass.
- CI on the landed commit: eight jobs green. The new job: 24 steps, under a minute of test time.
- `isolation-e2e`: 89 cases with the real helper, among them "a folder that does not exist
  answers 403 and one sentence", so the helper's exit status reaches the server.
- The full browser suite: 270 of 271. The one red test opens eight terminals; the development
  instance allows ten for everyone together and four were in use. No file of the page changed.

## 5. Leads, not built

- Every helper call writes three lines to the system journal (sudo's own line and two session
  lines); a sudoers default for the helper could leave one.
- Isolation is switched on by a hand edit of the settings file after the first owner; a command
  that runs the start-up checks first would spare the edit and its typos.
- The Setup doctor reads the helper only when DeckTerm starts, so a root step shows there after
  a restart.
- Making `fresh-install-isolation` a required check is a repository setting.
