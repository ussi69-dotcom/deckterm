---
status: active
updated: 2026-12-11
next: land the security batch and the operator alert on dev after the last fix round; then the first-run card; the owner's answers arrive through the listener.
---

# Operator state: DeckTerm audit, then installation, multi-user and security for the company server

State file of `deckterm-operator` (skill `autonomous-orchestrator`), started 11 December 2026 by `myclaude-operator` on the owner's word.

**Status (11 Dec 2026, 23:20 UTC):** Phase 1 is closed. Report: `docs/audits/2026-12-11-project-upgrade.md` (the S, M and R numbers below are its items). `origin/main` = `b834134` (production, untouched). Phase 2 runs: three plans are on `dev`; the security batch is in its last fix round; the first-run card is committed; the look proposal is with him.

## Goal in the owner's words (each with its check)

Owner, 11 December 2026 20:45 UTC; the whole message is below the card.

| His words | Check, and where it stands |
| --- | --- |
| "audit a da navrhy na opravy, refaktory, zrychleni, optimalizace, zlepseni ux a nove funkce", "podle naseho upgrade skillu", "herdr ... nebo jeste T3 code" | Met by the report (with one Codex consult, his word of 21:05 UTC). No second Codex round. |
| "minimalne lepsi instalaci na novy server" | Open: a first-time install on a clean machine passes from one documented command, proven by a test. |
| "dotahnout tu multiuserovost" | Open: M1 to M13 of part (c), each closed with tests. |
| "zabezpecovaci vrstvu" | Open: S1 to S12 of part (d), slices with tests and one Codex review. |
| "ve firme na novem AI serveru ... maturitni a hodny enterprisu" | Open: every line of the checklist in part (e) met. |
| "polish, vic moderni iface, lepsi ux, logo, nejaky motions prvky" | Three pictures sent. Open: each change goes to him as a picture and lands after his click. |
| "longterm session co to vypiluje na neco, co byste chteli i vy na serveru" | Open: this operator works the queue below. |

## Constraints in force (authority: launch prompt of 11 Dec 2026 unless named)

- `main` is production: no push or merge to `main` without his word for that one promotion. Never restart `deckterm.service`. Nothing on R9700 or the company server.
- No Workflow tool. Agent subagents only, `model` ('opus' or 'haiku'; 'sonnet' is blocked until 14 Jan 2027) and `effort` on every call, each prompt ending "Do not call the advisor tool."
- Phase 2 without asking: installation, multi-user, security. Branch flow `feature/*` to `dev`, validated on 4174, plan document and tests per larger slice. All else waits for his click.
- Security code: one Codex review and one re-check per change (the batch has had both); `codex-budget status` first (11 Dec 23:10 UTC: 21 % of the week). Give Codex the text and say "do not read the repository": the re-check read the tree and took 2 million tokens.
- Interface, logo and motion: pictures first (`owner-decisions note --image-file`); Codex is named for design proposals (owner, 22:50 UTC), one brief per design question; no paid image generation.
- The Slack question about the push key is October bookkeeping (rotated 23 Oct 2026), not an open decision.
- While a weekly sweep unit (`op-upkeep-upgrade-deckterm*`) runs: no e2e suite, no restart of `deckterm-dev.service`. Tonight's ended; do not repeat its items.
- An approved proposal: do exactly what `upkeep take` printed, then `done --say` and `announce`.
- Shared host: nothing heavy beside my gate; tests against 4174 only. Secrets never in a prompt, log or diff.
- `.omo/` is untracked and not mine. `web/preview/` is my untracked preview page (in `.git/info/exclude`): remove it once the look question is settled.

**Host slots:** unit gate (3 min); a private instance on 4291-4299 when needed.

## Running jobs

Audit folder (briefs, reports, Codex outputs, pictures): `~/.local/state/deckterm-operator/2026-12-11-audit/`.

- Listener (background task): restart after every event with `listener.cmd`. It runs when `pgrep -f "^python3 /home/deploy/.claude/bin/operator-listen --session deckterm-operator "` prints a pid.
- Security batch: `/home/deploy/deckterm_wt/sec-gaps`, `feature/security-small-gaps` at `a4490a3`, gate green. The re-check (`codex-recheck-security-batch-1.txt`) left three points: a symbolic link can redirect a task's worktree, a task spawn falls back to the home folder, the checks do not look again between commands. Subagent `a4706ab3ea60c6560` fixes them, uncommitted (`_brief-S-round4.md`).
- Operator alert: `/home/deploy/deckterm_wt/op-alert`, `feature/operator-blocked-alert` at `09070b9`. Subagent `abe2dddb6f817413d` fixes the re-check's points (a person with an identity conflict still gets the alert; four robustness points), uncommitted (`_brief-operator-alert-round2.md`).
- Then, for both: I read the diff and commit; NO further Codex round. Merge into `dev`, full gate, push, restart the development service, check on 4174, milestone, `upkeep done` for `operator-blocked-alert`, `upkeep announce`.
- First-run card: committed, `5abd97e` on `feature/first-run-card` (`/home/deploy/deckterm_wt/first-run`), browser-checked. After the batch is on `dev`: rebase, add to the status route whether setup is required, gate, merge. He saw its picture (23:19 UTC).
- Look and motion: the Codex proposal runs as a preview page on the development instance (`/preview/session-signals/`); pictures and the question went out 23:19 UTC.

## Open owner questions

1. Logo final set (`owner-decisions ask` 441c6879, 11 Dec 22:44 UTC): on yes, land the set on `dev`, then `ack`.
2. Look direction (`ask` da6e9d30, 23:19 UTC): on yes, adopt in parts (colours and type, agent states, the needs-you card, motion), each part shown to him on the real app before it lands, then `ack`.

All 15 audit proposals are approved and taken by me; the list and their state are below the card. Exact wording: `upkeep votes --scope project:deckterm --json`.

## Queue

1. Land the batch and the alert (above), then S12.
2. `deploy-secrets-lock`, `admin-typing-policy`: small security slices, one Codex review.
3. Installation plan (`docs/plans/2026-12-12-first-run-and-installer*.md`), then isolation I2 to I13 (`…isolation-survives-restart*.md`), then sign-in O1 to O8 (`…company-sign-in-oidc*.md`).
4. Features he approved, logo and look after his yes; the long list is below the card.

## While waiting

- Read the weekly sweep's report (`~/myclaude/docs/2026-12-11-project-upgrade-deckterm.md`) before `files-three-data-losses`.
- S12: tests with crafted terminal output.

## Command recipes

```
~/.claude/bin/operator-tmux check
cat ~/.local/state/deckterm-operator/listener.cmd   (the listener: ONE background command, new deadline)
~/.claude/bin/recovery-card register "$PWD/docs/handoffs/2026-12-11-enterprise-upgrade-operator.md"
~/.claude/bin/owner-decisions note --kind milestone --session deckterm-operator --title "<hook>" --text-file <f> [--image-file F --image-alt "…"]
~/.claude/bin/owner-decisions status-line --session deckterm-operator --text-file <f>
~/.claude/bin/upkeep votes|take|done|hold --key project:deckterm/<key> --by deckterm-operator …
~/.claude/bin/codex-caller review --base=dev security "<what to look for>"   (from the worktree)
```

Gate, outside the service environment:

```
cd /home/deploy/deckterm_dev && D=$(mktemp -d /tmp/dk.XXXX) && env -i HOME=$HOME LANG=C.UTF-8 TMPDIR=$D DECKTERM_STATE_DIR=$D/s PATH=/home/deploy/opt/tmux-3.8/bin:/home/deploy/.bun/bin:/usr/local/bin:/usr/bin:/bin bun run test:unit
bun x tsc --noEmit
```

Private instance: memory note `private-instance-recipe`.

<!-- recovery-card-end -->

## Relaunch command

```
~/.claude/bin/operator-tmux start deckterm-operator /home/deploy/deckterm_dev -- claude --dangerously-skip-permissions -n deckterm-operator --model fable --effort xhigh --autocompact 600000 "You are deckterm-operator, the long-term operator of DeckTerm on this server. This is a relaunch. Read docs/handoffs/2026-12-11-enterprise-upgrade-operator.md first. It is your state file with the mandate of the owner, the constraints, the queue and the command recipes. Run the first three recipes, then continue the queue."
```

## Approved proposals (all 15, 11 Dec 2026)

All 15 proposals of the audit are approved (11 Dec) and taken by me. The exact wording he approved: `upkeep votes --scope project:deckterm --json`. Each ends with `upkeep done --say`, then `announce`. Done: `public-repo-emails`. Open: `company-sign-in` (Entra), `company-unix-accounts` (isolation), `admin-typing-policy` (see and end only), `logo-direction` (B), `own-look-direction` (pictures first), `deploy-secrets-lock` (he moves the keys), `needs-you-card` (picture first), `agent-reports-own-status`, `operator-blocked-alert`, `files-three-data-losses`, `tasks-what-next` (freeze), `licence-and-versions` (versions still open), `speed-polling`, `old-checkout-archive`. The weekly sweep's two proposals in this scope: carry out once he approves them.

## Queue in full

1. Security batch (above), then S12. Merge into `dev`; restart the development service when no sweep runs; tell him.
2. `deploy-secrets-lock`, `admin-typing-policy`: small security slices, one Codex review.
3. Installation: `docs/plans/2026-12-12-first-run-and-installer*.md` (slices 3 and 4 in progress; S3 in slice 1, S9 in slice 5).
4. Isolation: `docs/plans/2026-12-12-isolation-survives-restart*.md`, I2 to I13.
5. Sign-in: `docs/plans/2026-12-12-company-sign-in-oidc*.md`, O1 to O8, four Codex reviews.
6. Features: `files-three-data-losses` (read the weekly sweep's report first), `agent-reports-own-status`, `needs-you-card`, `speed-polling`, `tasks-what-next`; `old-checkout-archive`.
7. Logo set on `dev` after his yes; the look in parts, as pictures.
8. M4, M6 to M9, M11; S5, S6 for Cloudflare, S10, S11.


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
