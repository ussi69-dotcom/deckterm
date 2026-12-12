---
status: active
updated: 2026-12-12
next: review fixes of isolation I4 and I5 and installer slice 8 (three agents), then ONE Codex re-check, merge, gate, dev; I6 and slice 9 run; sign-in O3; his answers on the look.
---

# Operator state: DeckTerm audit, then installation, multi-user and security for the company server

State file of `deckterm-operator` (skill `autonomous-orchestrator`), started 11 December 2026 by `myclaude-operator` on the owner's word.

**Status (12 Dec 2026, 04:00 UTC):** Phase 1 (the audit, `docs/audits/2026-12-11-project-upgrade.md`; S, M and R are its items) is closed. `origin/main` = `b834134` (production, untouched). Phase 2: `dev` code = `bec7e51` (sign-in O1 and O2 added), gated (gate 28); the Log below the card says what it holds.

## Goal in the owner's words (each with its check)

Owner, 11 December 2026 20:45 UTC; the whole message is below the card.

| His words | Check, and where it stands |
| --- | --- |
| "audit a da navrhy na opravy, refaktory, zrychleni, optimalizace, zlepseni ux a nove funkce", "podle naseho upgrade skillu", "herdr ... nebo jeste T3 code" | Met by the report. No second Codex round. |
| "minimalne lepsi instalaci na novy server" | Open: a first-time install on a clean machine passes from one documented command, proven by a test. |
| "dotahnout tu multiuserovost" | Open: M1 to M13 of part (c), each closed with tests. |
| "zabezpecovaci vrstvu" | Open: S1 to S12 of part (d), slices with tests and one Codex review. |
| "ve firme na novem AI serveru ... maturitni a hodny enterprisu" | Open: every line of the checklist in part (e) met. |
| "polish, vic moderni iface, lepsi ux, logo, nejaky motions prvky" | Three pictures sent. Open: each change goes to him as a picture and lands after his click. |
| "longterm session co to vypiluje na neco, co byste chteli i vy na serveru" | Open: this operator works the queue below. |
| 12 Dec 00:06 UTC, reaching the company server from outside: "Myslim ze se interne domluvim na B (pokud to bude safe) Ale at jsem schopen rychle reagovat" (B = Microsoft Entra application proxy) | Plan on `dev` (`docs/plans/2026-12-12-company-server-exposure-design.md`). Open: the company's test; two slices (queue 4). |

## Constraints in force (authority: launch prompt of 11 Dec 2026 unless named)

- `main` is production: no push or merge to `main` without his word for that one promotion. Never restart `deckterm.service`. Nothing on R9700 or the company server.
- No Workflow tool. Agent subagents only, `model` ('opus' or 'haiku'; 'sonnet' is blocked until 14 Jan 2027) and `effort` on every call, each prompt ending "Do not call the advisor tool."
- Phase 2 without asking: installation, multi-user, security. Branch flow `feature/*` to `dev`, validated on 4174, plan document and tests per larger slice. All else waits for his click.
- Security code: one Codex review and one re-check per change; `codex-budget status` first (12 Dec 03:44 UTC: 29 % of the week). Give Codex the text only and say "do not read the repository".
- Interface, logo and motion: pictures first; Codex is named for design proposals (owner, 22:50 UTC), one brief per question; no paid image generation.
- The Slack question about the push key is October bookkeeping, not an open decision.
- While a weekly sweep unit (`op-upkeep-upgrade-deckterm*`) runs: no e2e suite, no restart of `deckterm-dev.service`. Do not repeat its items.
- An approved proposal: do exactly what `upkeep take` printed, then `done --say` and `announce`.
- Shared host: nothing heavy beside my gate; tests against 4174 only. Secrets never in a prompt, log or diff.
- `.omo/` is untracked and not mine. `web/preview/` is my untracked preview (excluded): remove it once the look is settled.

**Host slots:** unit gate (3 min); a private instance on 4291-4299 when needed.

## Running jobs

Audit folder (briefs, reports, Codex outputs, pictures): `~/.local/state/deckterm-operator/2026-12-11-audit/`.

- Listener (background task): restart after every event with `listener.cmd`.
- Look slices 2 to 5: built and gated, NOT merged; top of the stack `feature/look-s05-rest` (tree `look-s05`). They wait for his answers bf3954d9 and 77444c6f.
- Subagents (Opus, high; briefs `_brief-<name>.md`, reports `<name>-report.md` in the audit folder; trees under `/home/deploy/deckterm_wt/`):
  - Sign-in O1, O2 and the R1 fixes (`dff9861`) are on `dev` (`bec7e51`, gate 28). Next there: O3
  - Isolation: review fixes run in two trees: `iso-i04` A1-A6 (`ad2ac8bb3177ba36b`), `iso-i05` B1-B5 (`a3332bbbb6637e2f9`); `iso-i06` I6 runs (`a2a005235154696f5`)
  - Installer: `inst-s08` review fixes C1-C9 run (`a5845c1028a4f83ee`); `inst-s09` slice 9 runs (`a7628e3cbec606b02`). Then ONE Codex re-check of the P1s of I4, I5 and slice 8
- What to do when each returns: "Running work in detail" below the card.

## Open owner questions

Open: bf3954d9 (look slice 2: `all` recommended, `green`, `no`); 77444c6f (look slices 3 to 5: `yes` recommended, `no`). Waiting on him: one command, `~/.local/bin/deckterm-deploy-keys copy`, before the next promotion. To carry out: look direction (da6e9d30: yes, in parts, each shown first); `ack` when the first part lands. Decided for him and NOT yet reported: the list is in "Running work in detail" below the card.

All 15 audit proposals are approved and taken by me (list below the card).

## Queue

1. The look in parts (above).
2. The weekly sweep's list for me (below the card): O13 next.
3. Admin rule: stop an administrator at other people's home roots (with isolation). The rest is in the promotion checklist.
4. Company-server plan: read the client address behind the connector (with sign-in's per-address limits); task checks answer at once (with `tasks-what-next`).
5. Installation (`docs/plans/2026-12-12-first-run-and-installer*.md`: 1 to 7 on `dev`, 8 built; then 9 to 14), isolation (I1 to I3 on `dev`, I4 built, I5 runs; then I6 to I13), sign-in (O1, O2 built; then O3 to O8).
6. Features he approved; the long list and the promotion checklist are below the card.

## While waiting

- Isolation on while the unit runs with no-new-privileges: say it plainly at start-up and in the doctor (small, mine).
- The command-line doctor does not see what a unit sets with `Environment=` (false "no sign-in source" on dev): let it take a unit name.

## Command recipes

```
~/.claude/bin/operator-tmux check
cat ~/.local/state/deckterm-operator/listener.cmd   (the listener: ONE background command, new deadline)
~/.claude/bin/recovery-card register "$PWD/docs/handoffs/2026-12-11-enterprise-upgrade-operator.md"
~/.claude/bin/owner-decisions note --kind milestone --session deckterm-operator --title "<hook>" --text-file <f> [--image-file F --image-alt "…"]
~/.claude/bin/owner-decisions status-line --session deckterm-operator --text-file <f>
~/.claude/bin/upkeep votes|take|done|hold --key project:deckterm/<key> --by deckterm-operator …
~/.claude/bin/codex-caller ask - security < prompt.txt   (text only, from <scratch>/codex-empty)
```

Gate, outside the service environment:

```
cd /home/deploy/deckterm_dev && D=$(mktemp -d /tmp/dk.XXXX) && env -i HOME=$HOME LANG=C.UTF-8 TMPDIR=$D DECKTERM_STATE_DIR=$D/s PATH=/home/deploy/opt/tmux-3.8/bin:/home/deploy/.bun/bin:/usr/local/bin:/usr/bin:/bin bun run test:unit
bun x tsc --noEmit
```

Private instance: memory note `private-instance-recipe`.

<!-- recovery-card-end -->

## Running work in detail (12 Dec 2026, 04:00 UTC)

Trees are under `/home/deploy/deckterm_wt/`. Briefs and reports are in the audit folder.

- Look, slice 2 (neutral colours): `feature/look-s02-neutrals` (`bb61ded`, tree `look-s02`), question bf3954d9 sent 00:42 UTC. Slices 3 to 5: `fce274d`, `82f84c2`, `1e421a7`; the top branch `feature/look-s05-rest` has `dev` merged (`16a85ed`) and passed gate 20 (`tsc` 0, unit 0). Picture `pictures-look-s35.png` and question 77444c6f sent 01:42 UTC (pictures taken again from both trees with the same demo repository: folder `look/s35`, script `<scratch>/look-run.sh`).
  - Both yes: merge `dev` into `feature/look-s05-rest` again, gate, run the end-to-end specs the plan names against 4174 (workspace-pane-ux, mobile-regressions, navigation-surface, git-panel, file-explorer-surface, settings-ui, ide-shell-smoke; not while a sweep unit runs), merge the top branch into `dev` (it carries slices 2 to 5), push, `ack` both, then `ack` da6e9d30.
  - Slice 2 `all`, slices 3 to 5 not answered or `no`: merge `dev` into `feature/look-s02-neutrals`, gate, merge only it.
  - Slice 2 `green`: put the green fill back on the primary button on the slice 2 branch (tokens `--primary-fill*`, `--primary-ink`; the five extra buttons follow), merge it up the stack, gate. Slice 2 `no`: leave all unmerged and ask what to change.
  - Then slice 6 (amber and the Accent setting; its owner list is in `web/design-tokens.test.js` on the slice 5 branch), again with pictures first.
- Security slices, state at 04:00 UTC (each brief `_brief-<name>.md`, each report `<name>-report.md`):
  - Sign-in O1 (`1fa971c`), O2 (`d7fad6f`) and the fixes of review R1 (`dff9861`; `codex-review-oidc-r1.txt`: no P1, nine P2, all fixed) are on `dev` by fast-forward to `bec7e51` (integration tree `integ-b`, branch `integration/2026-12-12-b`; gate 28: `tsc` 0, unit 0, 38 lines, census 0; trial start ok). Delivery record: section 17 of the sign-in plan. Tree `oidc-r1` can go once O3 has its own tree from `dev`.
  - Codex review of isolation I4 + I5 and installer slice 8 (`codex-review-i04-i05-s08.txt`, 03:52 UTC; prompt `<scratch>/codex-review-i04-i05-s08-prompt.txt`): it asks for A1-A4, B1-B4 and C1-C7 before these land. I checked each against the code (and confirmed on tmux 3.8 that `new-session -c` expands formats). Rulings sent to the three agents at 03:57 UTC:
    - I4, tree `iso-i04` (`97a5bbd`), agent `ad2ac8bb3177ba36b`: A1 the proof uses the listener's pid from the kernel and a root-only record made at the controlled start (pid, start time, boot id), no pid from the caller; A2 exact cgroup path from the system manager; A3 tmux `-N` on everything but the controlled start; A4 every `#` doubled where tmux expands a format; A5 a field layout a tab cannot shift; A6 the time limit ends the wait.
    - I5, tree `iso-i05` (`571fcfa`), agent `a3332bbbb6637e2f9`: B1 "stopped" needs ActiveState and an empty cgroup; B2 the delete route blocks the mapping before its first wait; B3 a mapping is deleted only when the stop is proven, and the broker's own stop has a time limit; B4 brokered terminals outside tmux, if they can exist; B5 no "allow" row with a count that is not true.
    - Slice 8, tree `inst-s08` (`e2f5402`), agent `a5845c1028a4f83ee`: C1 in part (the root step is printed as "copy the script to a root-owned place, read it, run it"; `--sudo` stays, with a plain warning), C2, C3, C4 in part (real-path and owner check right before a purge; no descriptor walk), C5 in part (install.json records the backup pair; adopt-then-uninstall removing releases is intended), C6, C7, C8 (a small record of a plain uninstall so purge still works), C9.
  - When they return: read each diff whole, run its tests, commit on its branch; merge `feature/iso-i04-broker-protocol-3` into `feature/iso-i05-revocation` (both touch the broker and `broker-client.ts`, different functions); ONE Codex re-check of the P1s only (text only; `codex-budget status` first: 30 % of the week at 03:52 UTC); then a fresh integration tree from `dev` with I4+I5 and slice 8 (`mergeUnitLine(<tree>)`, census), ONE full gate (38 lines "0 fail" today), the trial start (`<scratch>/dev-rehearsal.sh <tree>`), fast-forward `dev`, push, restart `deckterm-dev.service` (no sweep unit running), journal, CI (`isolation-e2e` is the only run of the Alice-and-Bob cases).
  - Stacked work that must take the fixes afterwards: I6 in tree `iso-i06` (agent `a2a005235154696f5`: merge the fixed I5 branch into its branch and resolve), slice 9 in tree `inst-s09` (agent `a7628e3cbec606b02`: merge the fixed slice 8 branch; it must not download or build tmux here).
- Decided for him and NOT yet reported (put them in the next milestone, in plain Czech): the shipped unit leaves no-new-privileges out (it would break sudo in terminals and the isolation helper; a hardening drop-in is documented); a complete company sign-in configuration refuses to start until the sign-in pages ship; re-mapping a person to another Unix account in place is refused (delete the mapping first); the sign-in code brings one new library (oauth4webapi, MIT, no dependencies); the isolation root step must run from a root-owned copy of the release; the installer sets up only the two Cloudflare modes until company sign-in ships.
- To write into the plans with the delivery records: installer plan: flags for company sign-in once slice O5 lands; `install-broker.sh` itself should make the same root-owned check (isolation I13) once CI's isolation job installs from a root-owned copy. Sign-in plan: O5 builds the callback address from the configured redirect address plus the query, never from the request's Host header; the O1 note that children other than shells inherit `DECKTERM_OIDC_*` (paths and ids only; a client secret is now refused). Isolation plan: a mapping suspended across a restart gets its home at the next start after reactivation; an older installed broker keeps answering 0 to a failed stop, so a server with isolation needs the broker reinstalled as root before a release with I2/I4/I5.
- Next briefs to write: isolation I6 (binding row at create; stacked on I5) and I7, installer slice 9 (tmux version check; stacked on slice 8) and 10 (fresh-install CI job), sign-in O3, look slice 6 (after his answers).
- Done on `dev`: `admin-typing-policy` (merges `2a66e08`, `b0583d9`; the doctor's admin check by role: `5d72def`), O1 (`5369ffd`), installer slices 1 (`f8f19a5`), 2 (`b26f0b9`), 5 and 7 and isolation I3 (one merge, `37cf9b0`), isolation I2 (`1fc311c`).

## Relaunch command

```
~/.claude/bin/operator-tmux start deckterm-operator /home/deploy/deckterm_dev -- claude --dangerously-skip-permissions -n deckterm-operator --model fable --effort xhigh --autocompact 600000 "You are deckterm-operator, the long-term operator of DeckTerm on this server. This is a relaunch. Read docs/handoffs/2026-12-11-enterprise-upgrade-operator.md first. It is your state file with the mandate of the owner, the constraints, the queue and the command recipes. Run the first three recipes, then continue the queue."
```

## Before a promotion to main (checklist)

- His word for that one promotion. Tell him then: on an install without separate Unix accounts the server now refuses to add a person until an administrator sets `DECKTERM_TRUSTED_TEAM=1`.
- The operator alert's identity rule first meets real data in production: check that his own user id passes `userIdentitiesResolveToUser`, and watch for one real alert on his phone.
- Versions and a changelog (`licence-and-versions`).
- `web/preview/` is untracked and does not ship; delete it when the look is settled.

- Deploy lock (commit `900df17` on `dev`, 12 Dec 2026). Already live on GitHub: the environment `production` accepts `main` only, and holds the secret `DEPLOY_KNOWN_HOSTS` (this server's three host keys under the alias `deckterm-prod`). The hardened workflow needs that secret: it is there. After the promotion's deploy is green and production is checked live: run `~/.local/bin/deckterm-deploy-keys finish` (it checks that the environment holds all four secrets, that `main` has the new workflow and that the newest deploy is green and newer than the secrets, then deletes the three repository-level copies after he types "ano"). Until then a workflow on any branch can still read the repository-level copies: the lock is not complete. At the same promotion ask him about requiring `isolation-e2e` on `main` (the helper and the documents name it; the live rule still lists `unit` and `smoke-e2e`).

- Admin rule (12 Dec 2026): production's database, read without writing, has two user rows: the owner, and a leftover admin row `anonymous` with a legacy identity. All five active sessions are the owner's, so he loses nothing; the start-up line gives the number per administrator and will show `anonymous=5` and 0 for him. The check after the promotion: every administrator who signs in shows 0 or was told first; a number on a leftover row nobody signs in with does not block, but settle that row first. Before the promotion decide with him what happens to that row (it may be what the deploy's health check signs in as: read `scripts/deploy_release.sh` first).
- Start-up check (installer slice 1, 12 Dec 2026): a server now refuses to start on an unknown `DECKTERM_PUBLISH_MODE` or when nothing can sign a visitor in. Production is protected by the release driver's trial start (a refusal stops the switch and the old release keeps running; then read the plain lines in the deploy log and tell him the one setting to change). A server updated by hand, R9700 among them, must run the same trial start before its restart: say so when its update comes up.
- Broker protocol (isolation I2, 12 Dec 2026): from this release on a server with isolation ON refuses to start with a broker installed before it. On such a server run `scripts/broker/install-broker.sh` as root BEFORE the server moves to the new release (the new broker still answers older servers). No server runs with isolation on today.
- Broker (12 Dec 2026): the fix of O1 reaches a server only when `scripts/broker/install-broker.sh` runs there again as root. This host has the old copy installed under `/usr/local/lib/deckterm/`; it is harmless while per-user accounts are off. Reinstalling needs his word.

## The weekly sweep's list O (for me, no click needed)

Source: `~/myclaude/docs/2026-12-11-project-upgrade-deckterm.md`, part 5, list O (line numbers of commit `b38835d`; each finder's text under `~/.local/state/project-upgrade/deckterm/2026-12-11/finders/`).

- O1: DONE 12 Dec (`a1de310`, `50c8141`, merge `5369ffd`): the root stage creates nothing under a person's home; the drop stage creates the socket folders as the person. One Codex review found the first version (by handle, still as root) insufficient; the rework passed its re-check. Reinstall of the helper: promotion checklist.
- O2: DONE 11 Dec (`fdf2a26`, merge `937efa3`): names and attention text reach the Sessions sheet and the folder picker as text; hostile-value tests also guard the Agents panel and the launcher.
- O3: the shell start-up file lives in the shared temporary folder and a failed write is kept for the life of the process. With S9.
- O4, O5, O12: helper limits under isolation (refused tmux options, capture log kept for ever, helper details). With the isolation plan.
- O6: NOT A DEFECT (checked 12 Dec): `setUserRole` deletes the wildcard rows in the same transaction since `5bb4ad8` (July 2026), and the `PATCH` route calls it; tests `backend/foundation-users.test.ts:401` and `backend/foundation-users-state.test.ts:445`.
- O7: the WebSocket upgrade restores a session before it checks the right to attach. With S6.
- O8, O11: caps counted after the slow create; settings and push rows unlimited per person. With M7.
- O9, O10: file gates answer differently for existing and missing paths; deny rows against other people's homes under isolation. With S8 and S5.
- O13: DONE 12 Dec (`900df17`): the input reaches the shell only through the environment and a dash-leading value is refused; the helper and documents name `isolation-e2e` (the live rule on `main` is the owner's at the next promotion).
- O14, O15, O18: the installer's checks (python3, release and backup scripts, locale). With the installation plan.
- O16, O17: Setup panel wording under isolation; a JSON null body answers 500 in ten routes. With M8 and R12.
- Its list R (13 items) is the owner's: two proposals wait in the upkeep backlog; I carry them out when he approves.

## Approved proposals (all 15, 11 Dec 2026)

All 15 proposals of the audit are approved (11 Dec) and taken by me. The exact wording he approved: `upkeep votes --scope project:deckterm --json`. Each ends with `upkeep done --say`, then `announce`.

- Done and announced: `public-repo-emails`, `operator-blocked-alert`, `logo-direction` (B), `old-checkout-archive`, `deploy-secrets-lock` (on `dev` and in GitHub's settings; he still moves the keys: promotion checklist), `admin-typing-policy` (on `dev`).
- Open: `company-sign-in` (Entra; plan O1 to O8), `company-unix-accounts` (isolation; I2 runs), `own-look-direction` (slices 2 to 5 wait for his answers), `needs-you-card` (picture first), `agent-reports-own-status`, `files-three-data-losses`, `tasks-what-next` (freeze), `licence-and-versions` (with a promotion), `speed-polling`.
- The weekly sweep's two proposals in this scope (`everyday-defects-2026-12-11`, `replace-hidden-files`) are in the backlog: carry them out once he approves them.

## Queue in full (12 Dec 2026, 01:50 UTC)

1. Installation (`docs/plans/2026-12-12-first-run-and-installer*.md`): slices 1, 3 and 4 are on `dev` (3 and 4 as `5abd97e`: check its leftovers against the plan before closing them); 2 runs; next 5 (the doctor, security, closes S9), 6 (one unit template), then 7 to 14. O14, O15, O18 of the sweep go with it.
2. Isolation (`docs/plans/2026-12-12-isolation-survives-restart*.md`): I1 is on `dev`; I2 runs; next I3 to I13. With it: O4, O5, O12, and stopping an administrator at other people's home roots.
3. Sign-in (`docs/plans/2026-12-12-company-sign-in-oidc*.md`): O1 to O8, four Codex reviews. With it from the company-server plan: read the client address behind the connector.
4. The look: his two answers, then slice 6 (amber, the Accent setting) to 16, each with pictures first.
5. Features: `files-three-data-losses` (read the weekly sweep's report first), `agent-reports-own-status`, `needs-you-card`, `speed-polling`, `tasks-what-next` (with it: task checks answer at once).
6. Left of the audit: M4, M6 to M9, M11; S5, S6 for Cloudflare, S10, S11, S12; of the sweep: O3, O7 to O11, O16, O17.

## The owner's message in full

> pojdme bomby kazdy projekt at operator udela audit a da navrhy na opravy, refaktory, zrychleni, optimalizace, zlepseni ux a nove funkce. kazdemu to rozdej podle naseho upgrade skillu, zacni deckterm, Komentoval jsem nejake youtube video, kde jsem o svem deckterm mluvil a rekli mi, ze jsem si  vpodstate napsal herdr, at se zameri i na to, co bychom si z nej mohli osvojit, nebo jeste T3 code. Urcite potrebuju minimalne lepsi instalaci na novy sercer, dotahnoput tu multiuserovost a zabezpecovaci vrstvu, nebot ho budu chtit ve firme na novem AI serveru. At je maturitni a hodny enterprisu. At mu da i nejaky polish, vic moderni iface, lepsi ux, logo, nejaky motions prvky, At na tom maka pak longterm session co to vypiluje na neco, co byste chteli  i vy na serveru :slightly_smiling_face:

## Log

- The owner's two messages: `~/.local/state/owner-decisions/messages/1797021951_459599.json` (mandate) and `1797023123_324769.json` (Codex consult).
- 2026-12-11 20:56 UTC: started; `operator-tmux check` passed; listener started. Its first run ended at once on the October question above (delivered once, then claimed as seen); the second run stays up.
- 2026-12-11 21:01 UTC: start milestone and pinned status line sent to #ovh-deckterm. Baseline gate green: `tsc` exit 0, `test:unit` exit 0 (28 result lines, 0 fail).
- 2026-12-11 21:11 UTC: ten Opus subagents started (eight reading areas, two web researchers: herdr, T3 Code). Briefs and results: `~/.local/state/deckterm-operator/2026-12-11-audit/`.
- The commit "Record what stopped a first-time installer on a new server" (`a8015b7`, 23 Aug 2026) is not on `main`: it sits only in the old checkout `/home/deploy/deckterm`, branch `feature/pr1-security-foundation`, unpushed.
- The repository is public (`gh repo view`): the in-repo report carries no host details and no reproduction detail of unfixed security findings; that part stays in the audit folder above.
- 2026-12-11: read `CLAUDE.md`, `AGENTS.md`, six handoffs (all consumed), OpenKnowledge readme, plan and agent memory, the sweep of 13 Nov and the round of 11 Dec. `upkeep votes`: 16 proposals, all closed.
- 2026-12-11 21:20 to 21:40 UTC: readers' reports in; one fix agent in a worktree; commit `968ff17` (git discard and log) with three tests; report `fa10592`; Codex consult (GPT-6.3 Astra, one call) folded in after a check against the code.
- 2026-12-11 21:46 UTC: fix-up `308648f` (two tables, 83 routes, 27 screenshots, one host detail moved to the annex). Gate on `308648f`: `tsc` exit 0, `test:unit` exit 0 (28 lines, 0 fail). Pushed `dev` (`ee49f7c..308648f`).
- 2026-12-11 21:49 UTC: milestone note with three pictures, two questions through `upkeep` (13 in the backlog: the host's 15 questions a day were used), pinned status line updated, two lines to `myclaude-operator`. The weekly status of this project was already posted at 20:14 UTC, so `upkeep send` posted none.
- 2026-12-11 21:50 UTC: private instances on 4291 and 4292 and their tmux server stopped by pid; worktree and branch `project-upgrade/2026-12-11` removed; `deckterm-dev.service` restarted (0 terminals before), `/api/git/log?limit=-5` returns one commit.
- Backlog keys, in rank order: `admin-typing-policy`, `logo-direction`, `own-look-direction`, `deploy-secrets-lock`, `needs-you-card`, `agent-reports-own-status`, `operator-blocked-alert`, `files-three-data-losses`, `tasks-what-next`, `licence-and-versions`, `speed-polling`, `old-checkout-archive`, `public-repo-emails`.
- Cost of Phase 1: in the audit folder, `cost.md` (not in this public repository).
- 2026-12-11 21:52 UTC: the owner answered both questions within three minutes, each with the recommended variant; both taken with `upkeep take`. Listener restarted.
- 2026-12-11 22:13 UTC: my own error corrected: the first-run button does not fail silently; the test browser (Playwright without a dialog listener) dismissed a browser alert. Report fixed (`ed8d648`), the owner told in a short note, knowledge base corrected.
- 2026-12-11 22:15 to 22:25 UTC: three plans on `dev` (`ac020b6`, `2f52fee`), each drafted by a read-only Opus agent and read by me. The sign-in plan got one Codex challenge on its text (`codex-oidc-challenge.txt` in the audit folder); twelve decisions folded in, marked "(review)".
- 2026-12-11 22:22 UTC: the owner (in another project's channel, message `1797027743_158529.json`): the daily number of questions is not to limit work he asked for. Proposals marked with `upkeep propose --requested <his message of 20:45>`.
- 2026-12-11 22:35 to 22:40 UTC: four more questions asked and answered within five minutes, each with the recommended variant; four more asked. Ledger ids are in `upkeep votes --scope project:deckterm --json`.
- 2026-12-11 22:38 UTC: the S1 and S8 agent returned three escalations; settled by me (brief `_brief-S1-S8-round2.md`): authorize on the project folder and spawn in the server's own worktree; tasks refuse when the two user ids differ; pre-bootstrap answers unchanged. The guard is committed on `feature/team-guard` (`bab202e`).
- 2026-12-11 22:42 to 22:47 UTC: the owner approved every remaining proposal (15 of 15). `public-repo-emails` done (`9112520`); licence file added (`87518a0`). Logo B final set sent as a picture with an approval question.
- 2026-12-11 22:49 UTC: S1 and S8 round 2 done; committed `a7a8333`, the guard merged (`f5ba3b8`).
- 2026-12-11 22:52 UTC: the Codex review of the batch: five P1, four P2 (`codex-review-security-batch-1.txt`). Seven fixed in round 3 (`a4490a3`), two answered with reasons in the commit message.
- 2026-12-11 23:01 UTC: operator alert built by a subagent; I set its interval to 20 s for this shared host.
- 2026-12-11 23:06 UTC: first-run card run in a real browser on a private instance: card, wrong token, right token, first terminal all work, no dialog. Round 2 asked for (toast noise, disabled look).
- 2026-12-11 23:10 UTC: gate on `a4490a3`: tsc 0, unit 0 (33 lines, all 0 fail). The Codex re-check: batch points 1 and 5 closed, 4 closed by decision, 2 and 3 open plus one new (worktree redirection); operator alert: one P1 (identity conflict), four P2. Two fresh subagents fix them; no further Codex round.
- 2026-12-11 23:19 UTC: first-run card rounds 2 and 3 checked in a browser and committed (`5abd97e`). Codex look proposal ("Session signals") cleaned (no network, file names out, phone overflow fixed), served from `web/preview/session-signals/` on the development instance, sent to him with two pictures and one question.
- 2026-12-11 23:23 UTC: round 4 of the batch (`150497d`) and round 2 of the alert (`6043433`) read by me and committed; merged with the first-run card in an integration worktree (`23c2024`); gate: tsc 0, unit 0 (33 lines, 0 fail), `test:push` 0; smoke under the development bypass on a private instance: two checks ran `[0, 0]`, a worktree task started and deleted cleanly.
- 2026-12-11 23:28 UTC: `dev` fast-forwarded to `23c2024`, pushed, development service restarted (no sweep, 0 terminals, 0 push subscriptions); 6 operators listed, journal clean, page loads with no dialog. Milestone sent; `upkeep done` and `announce` for `operator-blocked-alert`.
- 2026-12-11 23:24 and 23:25 UTC: he answered yes to the logo set and to the look direction. Logo and look-plan subagents started 23:32 UTC.
- 2026-12-11 23:44 UTC: logo B landed on `dev` (`f7b267d`, merge `5f80efe`; gate: tsc 0, unit 0, 33 lines 0 fail), picture sent, question 441c6879 acknowledged, `upkeep done` and `announce` for `logo-direction`. Done proposals so far: `public-repo-emails`, `operator-blocked-alert`, `logo-direction`.
- 2026-12-11 23:51 UTC: the escaping fix landed on `dev` (`fdf2a26`, `8f7fd2a`, merge `937efa3`): one Codex review on the diff text from an empty git folder (one hardening point, applied); the first gate caught a clash with the logo (a guard test refused the brand mark's markup), fixed in the test, second gate green; checked in a browser on a private instance. The look plan landed (`72f1c47`, merge `4b41531`).
- 2026-12-11 23:49 UTC: `old-checkout-archive` done: `/home/deploy/deckterm` archived to `/home/deploy/archive/deckterm-old-checkout-20261211/` (bundle with all refs and both stashes, 11 commits that exist nowhere else, patch, tarball, checksums, README), verified, removed; only its environment file and a note remain for him to delete. `upkeep done` and `announce`.

- **12 Dec 2026, 00:20 UTC. Deploy lock on `dev`; the owner chose how the company server is reached.** `feature/deploy-lock` (`900df17`, merge `758a06c`): actions pinned to commits, the deploy job accepts only the pinned host keys, a manual ref must be on `main`, the promotion input is guarded, the branch protection helper and documents name `isolation-e2e`. Gate: `tsc` 0, unit 0, 33 lines "0 fail"; the six new `ci-config` tests fail on the tree before. Codex review (text only, `codex-review-deploy-lock.txt`): P2 fixed; the conditional P1 rejected with evidence (one manual deploy run, 31 May 2026; a run can be re-run for 30 days; one collaborator), advisor agreed. Evidence that CI's SSH lands on this server's own sshd: two logins with the CI deploy key in the window of the 29 November deploy (`sudo -n journalctl -u ssh`, counted only). GitHub: environment policy set and read back (custom, `main`), `DEPLOY_KNOWN_HOSTS` stored in the environment. Helper for him: `~/.local/bin/deckterm-deploy-keys` (`copy` tried with `--dry-run`: the server accepted the deploy key at its detected public address with the pinned keys; that trial made one SSH login with the CI key from this host itself, which the host check may list). `upkeep done` and `announce` sent; milestone note sent. His two messages (23:59 and 00:06 UTC) about Cloudflare and exposure answered in the thread: Cloudflare is not needed on the company server; he leans to option B (Microsoft Entra application proxy) if it is safe, to be able to react quickly from anywhere.

- **12 Dec 2026, 00:30 UTC. Look slice 1 and the company-server plan on `dev`.** Slice 1 (`9ea0134`, merge `b9018bd`): gate `tsc` 0, unit 0, 33 lines "0 fail"; the pixel comparison re-run by me gives 0 in all 11 pictures; no rule or script read any of the new token names before. The company-server plan (`2a047cc`, merge `d310f24`) was written by an Opus subagent from 16 Microsoft pages; I re-read nine of its claims against the pages (WebSocket support and its two limits, the 85 and 180 s time limit, the licence, the connector's `X-Forwarded-For`, Windows Server 2016, connector version 1.5.612.0, three settings, the consent change of 30 June 2026): all hold. Milestone note with the link sent 00:28 UTC. O6 of the sweep's list is not a defect (see the list).

- **12 Dec 2026, 01:05 UTC. The admin rule (slices 1 to 5) and the broker fix on `dev`.** One Codex review, text only, of both diffs (`codex-review-admin-broker.txt`): the admin rule sound; P2 on the administrator's list (agent names from a fixed list, folder only as a plain label) and a note on the end notice, all fixed (`82ed582`); P1 on the broker (a root-owned empty directory could be moved into place between `mkdir` and the open), fixed by creating the folders after the privilege drop (`50c8141`); re-check: closed, nothing new (`codex-recheck-broker.txt`). Gates on the merged results: admin `tsc` 0, unit 0, 34 lines "0 fail"; broker the same. Two existing tests that asserted the replaced decision were changed on my decision (a member on another member's terminal now gets `foreign_person_terminal`; a legacy grant counts only on a terminal of no person). The count run read-only on both databases: development 0 and 0; production 5 sessions, all the owner's, seen from the leftover `anonymous` admin row (promotion checklist). Codex budget after the two calls: 27 % of the week, the 5-hour window at 99 %.

- **12 Dec 2026, 01:30 UTC. The admin rule is complete on `dev` (slices 6 and 7).** `45eff1a`, merge `b0583d9`: the Sessions list in Settings, Users with one End action behind a confirmation in the row, the wording of a `foreign_person_terminal` refusal, counts per administrator in the start-up line, the audit row and the doctor check, and the rule in the security model, the product guide and the operations guide. Built by an Opus subagent; I read the whole diff and the nine screenshots. Added on review: the doctor's `admin-see-and-end` check reaches only an actor that may see everything in Setup, because it names the administrators (new test, red when the check goes to everyone). Gate 19: `tsc` 0, unit 0, 34 lines "0 fail". `deckterm-dev.service` restarted 01:25 UTC; its journal shows the per-administrator line with 0 and 0. No Codex call for these two slices alone: their diff rides with the installer slice's review. `upkeep done`, `announce` and a milestone with a picture sent 01:27 UTC. Decided for him and reported there: sharing a terminal stays off; with per-user accounts an administrator also stops at other people's home roots (design section 12). Installer slice 1 started (subagent, tree `inst-s01`).

- **12 Dec 2026, 01:50 UTC. Installer slice 1 on `dev`; look slices 3 to 5 shown.** Installer slice 1 (`b818461`, merge `f8f19a5`): one start-up configuration check that reports every problem at once as plain lines; new refusals for an unknown publish mode and for a configuration that signs nobody in outside development. Built by an Opus subagent; I read the whole diff and checked its claim that no working configuration is refused against the code that gives a request its identity. One Codex review, text only, of this slice and of the admin screens' doctor change (`codex-review-inst-s01.txt`): P1 the loopback rule took a DNS name starting with `127.` (old code too), fixed to numeric addresses; P1 the doctor's admin check went to anyone in tunnel mode and before bootstrap, fixed to an enabled owner or admin (`5d72def`, with a tunnel-mode test that fails on the old gate); P2s fixed (blank team name, an unknown value is not printed, redaction reads the newest answer). Re-check: both closed, nothing new (`codex-recheck-inst-s01.txt`). Accepted as designed and recorded in the plan: an unknown mode string on a server that signs in through Cloudflare Access worked before and is refused now. Gate 21: `tsc` 0, unit 0, 34 lines "0 fail". A trial start with dev's own settings passed before the merge; `deckterm-dev.service` restarted 01:43 UTC, healthy. Look slice 5 (`1e421a7`): its two escalations settled by me (the ten terminal-box lines left slice 4's kept list; the last unowned colour literals go to slices 13 and 8); gate 20 on the stack with `dev` merged: green. Slices 3 to 5 sent as one picture with question 77444c6f. CI on `66e223b` (admin screens): success. Codex budget after two calls: 28 % of the week.

- **12 Dec 2026, 02:10 UTC. Installer slice 2 and isolation I2 on `dev`.** Slice 2 (`9c5d714`, `cf37821`, merge `b26f0b9`): while no owner exists the first-owner token renews itself at start-up or through `bun scripts/setup-token.ts`; the file is replaced by a rename, never followed through a link, compared in constant time; the status answer and one start-up line give its path and expiry, never the token (0 occurrences in all output of the private runs). I added the first-run card's expiry and renewal command (the agent's open point). I2 (`2c386ed`, `9155450`, merge `1fc311c`): the root helper answers `check --json` with its protocol and file hashes; start-up under isolation refuses outside the range and warns when only files differ; nothing changes with isolation off. Both built by Opus subagents; I read both diffs whole. One Codex review of both, text only (`codex-review-s02-i02.txt`): no P1; four P2s fixed (a setup request that read the old token refuses after a renewal, with a test that forces that order through the request's clock and fails without the check; the command re-checks the owner after writing; the command says when its expiry assumes the default lifetime; the end-to-end case restores the broker after a failed install). One gate for both on the combined tree, gate 22: `tsc` 0, unit 0, 36 lines "0 fail". The trial start with dev's own settings passed; `deckterm-dev.service` restarted 02:08 UTC, healthy. CI on `a11c387` (installer slice 1): success. Installer slice 5 and isolation I3 started (subagents).
- 2026-12-12 02:15 UTC: CI on `e7823a8` (the code of `1fc311c`): unit, smoke and `isolation-e2e` green; the Alice-and-Bob suite ran 60 cases, 0 failed, with I2's new case ("isolation with a protocol-1 broker refuses (broker_too_old)") passing. Milestone for installer slice 2 and isolation I2 sent, status line and knowledge base updated. Briefs written for installer slice 6 and isolation I4 (start when a lane frees). Sign-in slice O1 started as a third lane (subagent, tree `oidc-r1`); my decision in its brief: until slice O5 ships the sign-in routes, a server with a fully valid OIDC configuration still refuses to start (one constant, flipped by O5), so the gap between the slices cannot leave a server that starts with no working way in.
- 2026-12-12 02:40 UTC: installer slice 5 (`a1070ad`), isolation I3 (`61280c9`) and installer slice 7 (`81a24e4`) are built, read whole by me and committed on their branches; the combined tree is `feature/inst-s05-doctor` in tree `inst-s05` (the other two merged in). Gate 23 on it: `tsc` 0, unit 0, 37 lines "0 fail"; trial start with dev's settings passed. My own additions before the review: I3's delete route revokes recorded roots also when the account lookup throws; slice 7 refuses on a leftover schema contract, a busy target port and `runtime.json`. ONE Codex review of all three, text only (`codex-review-s05-i03-s07.txt`): P1s B1 (the doctor ran `tmux` found through a `PATH` the settings file sets), B2 (the atomic rewrite of the settings file lost a restricted group), C1 (a state folder inside the release folder would be removed by cleanup), and P2s A1 to A4, B3 to B7, C4, C6: all sent back to the three subagents as fixes with tests. Rejected with the reason: C2 (a release tree that plants a `RELEASE_ID` link is the code about to run as the service: trusted input), C3 (a racing rename of the release folder needs the service account itself), C5 and C7 (order of `mkdir`/`chmod` and a signal during `mkdir`: unchanged shared code of the normal path, the paths are the operator's own), C8 (a state-folder path in a refusal is not a secret; the candidate log dump is the normal path's). Decided on the agents' escalations: the Setup panel keeps getting configuration problems from the command-line doctor (no existing test changed); the unit tests that reach this host's installed broker for the throwaway account stay as they are. Next: read the three fix diffs, merge again, ONE gate, one Codex re-check of the P1s, merge into `dev`.
- 2026-12-12 03:00 UTC: installer slices 5 and 7 and isolation I3 are on `dev` (one merge, `37cf9b0`). All review findings fixed by the same subagents with tests and read by me: slice 5 `2471ae0`, I3 `006942a`, slice 7 `4bf7993` and `edbec24`. Codex re-check (`codex-recheck-s05-i03-s07.txt`): B1 and B2 closed, the two rejected findings accepted, no new P1; C1 still open in one made-up case (a state path through the future `current` link), closed in two layers with tests and my own reading, no third Codex call. My own change in slice 7: the unit is stopped also after a failed start. Gate 25 on the merged tree: `tsc` 0, unit 0, 37 lines "0 fail", census 0; trial start with dev's settings passed. Delivery records in both plans. Codex after two calls: 29 % of the week.
- 2026-12-12 03:10 UTC: installer slice 6 built (subagent); its escalation showed a conflict in the design: `NoNewPrivileges=true` in the service unit is inherited by every shell (no `sudo` in a terminal) and blocks the `sudo -n` call to the isolation broker, so an installer-made server with isolation could not start a shell. Both running units on this host have it off; only the old example had it on. Decided for him (to report): the shipped unit leaves it out, with a comment and a documented drop-in for servers that use neither. Follow-up for the isolation plan: start-up and the doctor should say plainly when isolation is on and the service runs with no-new-privileges (`NoNewPrivs: 1` in `/proc/self/status`). The sweep's O17 is built (`feature/o17-null-json-body`, 30 routes and the resize route; a JSON body that is not an object reads as an empty object), gate running. Brief for installer slice 8 written (`_brief-inst-s08.md`).
- 2026-12-12 03:16 UTC: installer slice 6 (`ab35107`), the sweep's O17 (`19e39eb`) and a fix of I3's restart case are on `dev` (merge `8b7154a`); gate 27: `tsc` 0, unit 0, 38 lines "0 fail", census 0; trial start passed. CI on `c4af326` had failed in `isolation-e2e` only: the new restart case passed everything it is about (home answered after the restart, terminal ran as her account, bob refused) and failed its last line, which assumed one `os_mapping.create` allow row where one mapping writes two; the case now counts the rows before and after the restart (`e4457af`). Unit and smoke were green. Read `isolation-e2e` on the new head.
- 2026-12-12 03:25 UTC: CI on `7c6ed9f` is green in all three jobs; the Alice-and-Bob suite ran 61 cases with none failing, the restart case among them. Isolation I4 is built, read by me and committed on its branch (`1ed0242`, tree `iso-i04`): protocol 3 approved (the one assertion of I2's test that pins the number changed from 2 to 3), plus my addition that the broker refuses a tmux argument ending in a semicolon. It waits for the next Codex review (with sign-in O1 and installer slice 8). Found by its agent, not changed: the broker refuses `set-option -t <name> status off`, so hiding the tmux status bar never worked under isolation (small follow-up for the isolation plan). The sign-in O1 subagent had stalled at 02:32 UTC on a shell command that never started; stopped (`TaskStop`) and resumed by a message at 03:24 UTC; its tree was intact and its tests pass. Installer slice 8 started (subagent `a5845c1028a4f83ee`).
- 2026-12-12 03:58 UTC: sign-in O1 and O2 with the fixes of review R1 on `dev` (`bec7e51`; gate 28: `tsc` 0, unit 0, 38 lines, census 0; trial start ok). Second Codex review (isolation I4 and I5, installer slice 8) asked for fixes before landing: three agents work on them. Isolation I6 and installer slice 9 started on stacked branches. Codex: 30 % of the week.

## Traps

- The owner's message carried a picture: his frontier-model credit, 30 % used, period ends 16 Dec 2026. It explains "pojdme bomby"; it is not a task.
- `systemctl --user` needs `XDG_RUNTIME_DIR=/run/user/1001`; the operators' units are system units (`systemctl list-units 'op-*'`).
- A background agent "ovh-operator stuck-task unblock" (blocked since 9 Nov) has this folder as its cwd; it writes nothing.
- `upkeep propose` refuses a button label over 40 characters and a `yes` line over 160; the host asks 15 questions a day across all scopes.
- `codex-caller` must run from the repository folder (a scratch folder is "not a trusted directory").
- No `playwright-cli` on this host: use `tests/node_modules/playwright` from a script.
- The isolation broker allows the git log format string verbatim (`scripts/broker/deckterm-broker`): changing the format needs a broker reinstall.
- The REPL context has no `Buffer`.
- Claude Code hooks (its documentation, read 11 Dec): `Notification` with `notification_type` `permission_prompt` or `idle_prompt`, `Stop` and `PermissionRequest` exist. How a hook writes to the terminal is not confirmed (a summary named an output field `terminalSequence` and said hooks cannot open `/dev/tty`): check it before `agent-reports-own-status` is built.
- Playwright dismisses a browser `alert()` unless the script listens for `dialog`: "nothing happened on screen" needs that listener before it is a finding.
- `pgrep -f "operator-listen --session deckterm-operator"` without the anchor matches this session's own command line (the launch prompt names the listener): it reported a dead listener as running.
- A shell chain that pipes a test or `tsc` through `tail` loses its exit code: I committed with a red type check and once with a failing test that way. Write the output to a file, read `$?` on the next command, and commit only on 0.
- `pgrep -f <path>` inside a shell command matches that shell too: I killed my own cleanup script with it. Find a private instance's processes by name: `pgrep -a tmux | grep -F <state dir>`, and the server by its port (`ss -ltnp`).
- The development server's own content policy blocks inline scripts: a preview page needs its script in a separate file under `web/`.
- A Codex call that can read the repository costs about fifty times a call on a text: state "do not read the repository" in the prompt.
- `systemctl --user` needs `XDG_RUNTIME_DIR=/run/user/$(id -u)` in this session.
- `/api/terminals` lists the catalog (old inactive rows too); the health route counts live terminals. A page load on 4174 opens a terminal for the anonymous actor: close it through the API afterwards.
- `codex-caller` needs a git folder: for a text-only review run it from an empty git repository in the scratchpad (`git init` plus an empty commit), with the text on stdin.
- A plain-string `$(...)` shell call does not quote JS values: pass owner-facing text through `$.escape()` (an unquoted Czech sentence with a semicolon ran its second half as a command).
- Two branches that are each green can clash: gate the merge result, not only the branches.
- A shell command started without `await` cannot save its output in a `.then` once the script has returned (the write is refused and the output is lost). Await `codex-caller` inside the script that saves its answer. A lost Codex answer is the last assistant message of the newest `~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl`.
- A subagent can stall on a shell command that never starts: its transcript (`readlink -f` of the task's `.output` file) stops growing while `ListAgents` still says running. After about 15 minutes without growth: `TaskStop` with its id, check its tree, then `SendMessage` to the same id resumes it from its transcript.
