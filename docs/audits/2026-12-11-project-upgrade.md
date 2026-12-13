# Project upgrade of DeckTerm: audit and proposals (11 December 2026)

## 1. In plain words

DeckTerm is a browser-based terminal workspace: a web page that gives real shells, files and git on a server, with
sessions that survive disconnects and badges that show what coding agents are doing. On 11 December 2026 the owner
asked for an audit with proposals for fixes, refactors, speed, better UX and new features, because he wants to run
DeckTerm on his company's new AI server. One long-lived Claude Code session (the "operator") ran the sweep with
eight reading subagents and two web researchers, looked at the running product, and fixed what it could prove.

**Verdict.** For one owner, DeckTerm is healthy: its checks are green, and production has run the same release
since 29 November with a verified backup every night (no availability figure exists). For a shared
company server it is not ready yet. Three things stand between it and a pilot with colleagues, and they are the
three the owner named: an installation a stranger can finish, multi-user that is a real wall, and a few gaps in
the security layer.

**The three findings that matter most.**

1. **Multi-user is not yet a wall.** With per-user isolation off, which is how production runs, anyone who holds
   any grant has the power of the one service account. With it on, the wall holds in the tested scenarios, but
   every restart ends everybody's sessions. And only Cloudflare can sign people in. Parts (c) and (d).
2. **A new server's first screen answers with a bare browser alert in internal words and no way forward.** The install is about 24 manual steps, the
   release tooling cannot do a first install, there are no versioned releases, and no test proves a fresh install
   works. Part (b), with a picture of today and of the proposed first run.
3. **The product has no face of its own.** Its colours are GitHub's dark theme value for value, there is no logo
   on screen, no motion system, and almost no design tokens. Part (f), with a logo board and a picture of a
   proposed direction.

**One recommendation.** Build in this order: the small security gaps (days); the first run and the installer;
company sign-in and isolation that survives a restart, proven together on a clean machine; the admin screen and a
readable audit trail; the visual identity beside all of it, once the owner has picked a logo and a direction from
the pictures. The one answer needed first is how colleagues will sign in. Everything is built on the development
branch; nothing reaches production, another host or the repository's settings without the owner's word.

**How sure each claim is.** Three levels are used and named throughout. *Reproduced*: the operator or a reader ran
it and saw the result. *Read*: the operator read the deciding lines. *Reader's finding*: a reader reports it with
file and line, and nobody re-checked it. Sizes (S: under a day, M: days, L: a week or more) are rough estimates
without a breakdown.

**A second opinion.** On the owner's word, the draft of this report went once to Codex's advisor model (GPT-6.3
Astra), which saw only the text. What held after a check against the code is marked "(Codex)"; part 6 lists it.

**Counts.** Fixed: 2 defects in one commit. Decided for you: 5 small choices. For your review: the six answers the
owner asked for, five hierarchy and density problems (H1 to H5) and 23 numbered items (R1 to R23).

### Names used here

- **Operator**: the long-lived Claude Code session that ran this sweep and will build what follows.
- **Reader**: a read-only subagent that audited one area. Their full reports (A to H, and R1, R2 for the two
  researched products) are in the audit folder.
- **Audit folder**: `~/.local/state/deckterm-operator/2026-12-11-audit/` on the development host. It is outside
  this public repository on purpose: it holds the readers' reports, the screenshots and the private annex.
- **Private annex**: the reproduction detail of security findings that are not fixed yet.
- **OS isolation**: the mode in which each person's shells and files run under their own Unix account.
- **Broker**: the small root-owned helper that OS isolation needs.
- **Gate**: the repository's required checks, `bun x tsc --noEmit` and `bun run test:unit`.
- **dev** and **main**: the development branch (served on the development instance) and the production branch.

## 2. Scope

- **Model.** Claude Fable 5.2 ran the sweep and wrote this report; the subagents ran on Claude Opus 5.5.
- **Code read.** `dev` at `ee49f7c` (equal to `origin/dev`); production is `main` at `b834134`. After the sweep
  `dev` carries one fix commit and this report.
- **Who read what.** The operator read the instruction files, the gate and CI configuration, the entry point, the
  six handoffs (all consumed), the project's knowledge-base pages, the sweep of 13 November and the weekly round of
  11 December. Eight readers took disjoint areas: install, operations and CI (with a real dry-run install);
  multi-user; security; the server core; the routes and feature backends; `web/app.js`; the other web modules; the
  stylesheet and markup. Two researchers read herdr and T3 Code on the web.
- **How deep.** `backend/server.ts` (13,365 lines) and `web/app.js` (19,170 lines) were read by outline plus the
  hot paths in full, not line by line; each reader's report lists its line ranges. The generic line-by-line defect
  reading is the scheduled weekly sweep's job; it had not started when this was written.
- **Not read.** `web/vendor/` and generated files under `web/assets/` (vendored), lock files, the image evidence
  under `docs/audits/`, and every `.env` or key file (never read). Tests were read as statements of intent only.
- **Read the others first.** The November sweep's 16 items: R1 to R6, R11 and R12 are closed; R7, R8 (a) and (e),
  R9, R10 (a), R13 and R14 are still open and are folded into the parts below. All 16 earlier proposals for this
  project are closed and none was answered "no".
- **Model-release checklist.** No model name is pinned anywhere in the code. The only scheduled jobs are the backup
  timers. The one thing that goes stale with every agent release is the screen rules (R19).
- **Pages.** The product was opened on two private instances with synthetic data: 27 screenshots at 1440 x 900
  and 390 x 844 in `shots/` in the audit folder. The development service's own state was not touched. The phone
  views are an emulation in a desktop browser, not a physical phone.
- **What touched live systems.** The install reader's `scripts/doctor.sh` run sent one read-only health request to
  the development instance and overwrote the fixed file that script writes in `/tmp`. The security reader counted
  the rows of the production audit table through a read-only connection. Nothing else reached either instance.

**State machines found** (things that move through stages and whose stage outlives one function call):

| Thing | Where its state lives | What the ledger found |
|---|---|---|
| Terminal session | a database row, a tmux session, and memory | A tmux session can exist with no row when attach fails after creation, and nothing ends it (R17). Under isolation every row ends at restart ((c) M3) |
| Bootstrap token | a file with a creation time | "Expired" has no way out: a restart does not mint a new one, though the panel says it does ((b)) |
| Release on a host | the `current` and `previous` links | A failed first promotion leaves `current` on the unverified release ((b)) |
| Task | a status field with one table of allowed moves (made explicit in November) | The status "draft" is declared and shown, and nothing ever sets it (R13) |
| User, grant, OS mapping | database rows | A revoked grant leaves the person's own shells running ((d) S6). A user cannot be deleted |
| Connection of one terminal in the browser | two fields in `app.js` | The two can disagree; after ten failed attempts nothing ever retries (R4) |
| "Phone or desktop" | three different checks in JavaScript, five forms of the 768-pixel rule in CSS | At exactly 768 pixels both apply (R22) |
| Trash item | one documented state machine in `file-trash.ts` | Explicit; nothing found |

Making any of these explicit is a redesign and was not done here.

## 3. Fixed

One commit on `dev` (`fix(git): discard and log handle names and subjects git would quote`). Both defects were
found by the routes reader, reproduced by the operator on a private instance before the fix, covered by three new
test cases that fail before and pass after, and checked again on a private instance running the fixed code.

| Defect | Evidence before | After |
|---|---|---|
| "Discard changes" for a file whose name has a space or a non-ASCII character answered success and left the file | `{"ok":true,"discarded":{"untracked":["\"with space.txt\""]}}`, file still present; a plain name was deleted | Both test names are discarded |
| The git history route split fields on `\|`, so a commit subject containing it shifted author and date; a negative limit returned every commit | Subject `init\|pipe` came back as message `init`, author `pipe`, date `Dev` | Message `init\|pipe`, right author and date; a negative limit returns one commit |

The fix takes effect on the development instance at its next service restart. One `git revert` undoes it.

## 4. Decided for you

| What I chose | The alternative | How to change it |
|---|---|---|
| The history route keeps `\|` as its separator and reads the subject from both ends. What stays wrong: an author name that contains `\|` still shifts into the message (no test covers it) | A separator that cannot occur in a subject. The root-owned broker allows this exact format string, so changing it would break history under OS isolation until the broker is reinstalled | Change it together with the broker |
| A limit below 1 on the history route becomes 1 | Treat it as the default of 50 | One line |
| Screenshots and the install dry run used private instances on spare ports with synthetic data | Drive the development instance | Nothing to undo |
| This report carries no reproduction detail of unfixed security findings, because the repository is public | Put everything here | The detail is in the private annex in the audit folder |
| The October Slack question about the push-notification key was left as it is; the key was rotated on 23 October | Acknowledge it | `owner-decisions ack` |

## 5. For your review

Nothing leads this list as urgent: the gate is green and no pinned model is retired. First the five biggest
hierarchy and density problems on the pages, then the six answers the owner asked for, then the numbered items.

### Hierarchy and density: the five biggest problems on the pages

Ranked by how much a reader loses. Screenshots are in `shots/` in the audit folder.

- **H1. A new server's first screen offers the one thing that cannot work.** (`f01`, `f04`, `f07`.) Before the
  owner account exists, the page shows "No terminals open" and a green "New terminal". On load, and again on
  every click, the browser shows a bare alert ("Failed to create terminal: DeckTerm foundation state exists, but no
  admin has completed bootstrap yet.") and the page itself says nothing. What matters there, finishing setup, sits under More > Setup and appears only after "Check".
  Recommendation: the launcher shows the setup state and the one action that completes it (picture sent to the owner).
- **H2. The toolbar gives sixteen controls the same weight.** (`d02`.) Panel toggle, New, layout, sounds, the
  tabs, the working-folder box, a folder button, Files, Git, Palette, More, IDE and three server meters share one
  row. The sessions, which are the point of the screen, get the least room, and nothing says which product this
  is. Recommendation: three groups (identity and New; sessions; tools), meters as quiet text, the folder box moved
  to the session it belongs to.
- **H3. Two sessions in one folder cannot be told apart.** (`d03`, `p04`.) Tabs, the Agents panel and the phone
  Sessions sheet all show the folder name, so both read "projekt" with the same path and the same "just now".
  Recommendation: show the agent's own session title, which the server already stores, and fall back to the
  running command.
- **H4. The Git panel leads with emptiness.** (`d06`, `p06`.) A dark empty "Diff" band and a History list with
  most of the height; the changed files, which are why the panel was opened, get a strip at the top.
  Recommendation: changes take the height; the diff area appears when a file is chosen; history collapses.
- **H5. Settings and Setup are nearly empty windows.** (`d09`, `d10`.) Settings > Appearance holds one control in a
  window of about 810 x 680 pixels. Setup opens with a selector, a field and two green buttons, and no sentence on
  what it is for or what "Apply safe settings" will change. Recommendation: group Settings into fewer, fuller
  pages; give Setup a one-line purpose and say what each button does before it is pressed.

Also seen, smaller: on a phone the terminal is by default about twice as wide as the screen, so long lines are cut
at the right edge and the first visible row is cut in half (`p01`); whether that default is intended is not
recorded. The first terminal of a fresh account printed Ubuntu's sudo hint three times (`d01`), not investigated.

### (a) herdr and T3 Code: what DeckTerm should adopt

**herdr** is an open-source terminal workspace manager for AI agents. DeckTerm compared itself with it in October
(`docs/research/2026-10-22-herdr-feature-review.md`) and adopted its screen-based agent detection, an Agents panel and
one-tap resume. **T3 Code** is an open-source "control plane for coding agents" from T3 Tools (repository
`pingdotgg/t3code`, MIT, first release in February 2026). It had never been compared with DeckTerm. Both were read
from their public pages and repositories on 11 December 2026; the full research with every link is in the audit
folder (`R1-herdr.md`, `R2-t3code.md`).

**What is new in herdr since October.**

| New since 22 October | Evidence | DeckTerm today |
|---|---|---|
| herdr is now three products: the terminal app, a desktop app (`herdr-app`) and a headless session keeper (`herdr-core`), plus phone apps | Both new repositories were created on 16 Oct 2026; the terminal app has had no stable release since v0.9.5 (14 Oct) | A web page: nothing to install on any device |
| **The agent reports its own status** with an invisible terminal code (OSC 7501: working, waiting for you, done, error) instead of the tool reading the screen | herdr PR #6349 "honor osc 7501 program status", merged 5 Dec; Codex sends the code since its PR #52725, merged 9 Oct | Missing: no `7501` anywhere in the code. Status comes only from screen rules |
| A signed "how to resume me" report from the agent (OSC 7577) | herdr-core 0.1.23; Codex supports it, Claude Code does not (researcher's reading of the binaries, not verified by a run) | Own resume wrapper; two Codex sessions in one folder resume the same conversation |
| Tab and row named after the agent's own session title | herdr-app 0.1.16 and 0.1.19 | The title is already stored on the server; rows and tabs show the folder name |
| Attach a photo or screenshot when writing to an agent from the phone | herdr's mobile page | The phone Compose sheet takes text only; the image route already exists |
| Peek at a waiting agent without switching to it; pin agents in the list | herdr-app 0.1.5 | Missing |

Everything DeckTerm rejected in October (an agent-control API without permissions, plugins, telemetry) is still
rightly rejected: herdr-core's own security page says it has no per-client permission check.

**What T3 Code is.** A server on the machine that holds the code, with desktop, web and phone clients. It drives
agents through their own programming interfaces, not through a terminal, and shows the work as chat threads. It has
no multi-user model: every paired device acts as the one operating-system user. Its core design is not worth
copying into a terminal-first product. Seven of its ideas are:

| Idea from T3 Code | What DeckTerm would build | Size |
|---|---|---|
| A "needs you" card that shows the agent's real question with labelled buttons | Read the question and option labels from the screen; today's phone chips say only 1, 2, 3, Enter, Esc | M |
| "Limited until 14:00" as a session status, with an optional resume at reset | Detect the usage-limit screens of Claude and Codex | S-M |
| Settle, snooze and pin sessions, each with a five-second Undo | Agents panel | S-M |
| An admin policy file with ceilings, and a per-user list of signed-in devices with revoke | Company deployments | M |
| Read-only live share of one session | Share with a named colleague, expiring, audited (T3's links are anonymous; do not copy that) | M |
| One-command install, a service command (`install`, `status`, `doctor`) and a warning when the host runs out of memory or disk | See (b) | M-L |
| A threat-model page listing every kind of caller and how each gets in | Documentation | S |

**Options.** (1) Adopt nothing and keep re-recording screen rules after every agent update. (2) Adopt the three
items that remove a recurring cost or serve daily use. (3) Chase feature parity with both products.

**Recommendation: option 2.**

1. **Status from the agent itself, screen rules as the fallback.** The screen rules were re-recorded on
   22 November for Claude Code 2.1.330 and Codex 0.171; this host already runs 2.1.346 and 0.177.1, and herdr has an
   open fix for a footer that Claude 2.1.339 changed. For Codex, read its OSC 7501 report. For Claude Code, use its
   hooks now (Codex): DeckTerm already ships an opt-in hook script (`scripts/deckterm-agent-hook.sh`) that writes a
   display-only marker through the terminal, and the same channel can carry "waiting for you" and "done"; OSC 7501
   follows when tmux 3.9 is released. This should end the re-recording treadmill; it starts with a trial of the
   whole path through tmux and the browser on the development instance, because that path has not been run yet.
2. **The "needs you" card with the real question**, on the phone first. It is the moment the owner uses DeckTerm
   for. Two conditions (Codex): what a program prints is untrusted, so a status or a card never triggers an action
   by itself; and a button re-checks that the question on screen is still the one it was drawn for before it sends
   its key.
3. **The install pattern** (one script, one service command, one doctor), built as part of (b).

One reordering from the consult (Codex): resuming the right conversation when two sessions share a folder is worth
more than another status badge, so the exact resume moves ahead of pinning.

Next in line, each small: the agent's session title in tabs and rows (it also fixes H3 below), a photo in the phone
Compose sheet, and pinning. The sharing and policy ideas belong to (c) and (e).

**Where DeckTerm is ahead of both**, for the next "you basically wrote herdr": nothing to install on a phone or a
desktop; push alerts while the page is closed; users, permissions, an audit trail and optional per-user operating-system
isolation (herdr-core and T3 Code both trust everything under one account); status for agents that report nothing;
attach-only views of sessions started outside DeckTerm; sessions that survive a restart of the service.

**Limits of this answer.** Neither product was installed or run. The dates of herdr's phone apps and the tmux 3.9
dependency come from the researcher's reading of public pages and commits; I verified the repositories, release
dates, licences and the two pull requests myself.

### (b) Installation on a new server

**What I did.** A subagent installed dev from scratch in an empty folder, following `docs/install-dedicated-server.md`
and `deploy/README.md` literally (no root, no systemd, a spare port), and I walked the first run in a browser on a
second clean instance. The field note of 23 August 2026, "Record what stopped a first-time installer on a new
server", was the starting point. That commit is not on `main`: it exists only in an old local checkout, so its
five findings were never in this repository.

**The five August findings today.**

| August finding | Today | Evidence |
|---|---|---|
| No button finishes setup | Fixed, but hidden | A "Finish setup" button exists in More > Setup, and only after "Check" is pressed |
| The one-time token expires silently | Partly | The panel now says it is valid one hour. An expired token is never replaced; the panel says a restart mints a new one, and it does not (reproduced) |
| The doctor reads the wrong configuration | Partly | The in-product doctor reads the service's file; `scripts/doctor.sh` with no argument checked a different instance and called it healthy (reproduced) |
| The home folder is not an allowed root | Fixed | Falls back to the first allowed root; the error names the path and the setting |
| Requirements appear one restart at a time | Partly | The doctor lists all; server start-up still reveals one missing key per restart, each with a stack trace |

**What a first-time installer hits now.**

1. **The first screen lies by omission (H1 below).** On a new server the page shows the ordinary "No terminals
   open / New terminal". On load, and again on every click of the button, the browser shows a bare alert in internal
   words ("... no admin has completed bootstrap yet"); nothing on the page points to the setup that would fix it.
   (The first version of this report said the button fails with no message. That was wrong: the test browser had
   dismissed the alert. A re-run with a dialog listener on 11 December shows it.)
2. **About 24 manual steps and 6 to 8 hand-edited files** from a bare Ubuntu 24.04 to a published instance with
   backups; 8 need root, 4 happen in the Cloudflare dashboard, and the token must be used within an hour of the
   first start. The guide does not cover backups, upgrades, rollback, uninstall or the isolation helper.
3. **Outside development, only Cloudflare can sign anyone in.** The guide offers nginx and "local" modes; in the
   dry run every call in those modes answered 401. The code recognises a user only from a Cloudflare Access token,
   the Cloudflare tunnel header, or the development flags (`backend/services/foundation-actors.ts`). See (c).
4. **The release driver cannot do a first install.** It stops at "state DB not found", and the deploy workflow
   refuses a host with no current release. This host was bootstrapped by hand in September.
5. **The shipped unit files disagree.** The example production unit is a system unit; the deploy and rollback
   scripts, the runbook and the real units are user units. The unit that the Setup wizard generates still lacks
   `KillMode=process`, so sessions would die on every restart (open since the November sweep).
6. **A second server cannot get upgrades.** The deploy workflow targets one host through repository secrets. There
   are no version tags, no releases, no changelog; the version is a constant "1.0.0".
7. **No test proves a fresh install works.** CI always starts the app with the two development flags that hide
   items 1 and 3.
8. **tmux.** A new Ubuntu 24.04 brings tmux 3.4. The private instances in this audit started and opened
   terminals on both 3.4 and 3.8, and CI runs on 3.4; recovering sessions after a restart was not tried on 3.4. The
   guide does not say which version is supported or why this host moved to 3.8, and the server never checks.

**Options.**

| Option | What it means | Plus | Minus |
|---|---|---|---|
| A. An install script and a first-run that finishes itself | One idempotent `scripts/install.sh` with checks; the launcher shows what setup still needs; a fresh-install test in CI; then versioned release archives and an `upgrade` command for a server that pulls releases itself | Uses the release layout and driver that already exist; each step is small and testable | Three slices of work |
| B. A container image | Ship DeckTerm as an image | Familiar to operations teams | The product's job is the host's shells, users and tmux; a container fights all three |
| C. A system package (.deb) | Native install and upgrade | The most "enterprise" form | Largest effort; needs a package repository; premature before A |
| D. Fix the guide only | Rewrite the documents | Cheapest | The dead-end first screen and the missing first-install path stay |

**Recommendation: A, in three slices.** (1) The first run inside the product: the launcher says what is missing and
lets the owner finish (picture below), failed actions say why, start-up reports every missing setting at once, and
an expired token is replaced on restart only while no owner exists, with the old one made invalid (Codex). (2) `scripts/install.sh`, one unit template, a first-install mode of the
release driver, and a CI test that replays this audit's dry run in about 30 seconds. (3) Versioned release archives
with checksums and an upgrade script for a server that is not deployed from this repository's workflow. It needs
no answer from the owner to start.

**Limits of this answer (Codex).** The dry run used an empty folder on a development server that already has Bun,
git and tmux, with no root and no real service. The proof that counts is a clean machine: a real service, a restart
of the operating system, a second person signing in, and the installer run twice. The CI test of slice 2 runs on a
fresh hosted Ubuntu machine for that reason. Slice 3 should also sign the archives and test an install that is
interrupted halfway and a rollback across a database change.

### (c) Multi-user: what is missing to finish it

**How it works today.** A person is recognised by their Cloudflare Access login. An owner or admin invites them,
gives them a role (owner, admin, member) and grants: permission to create, attach to or type into terminals, and
permission to use a folder ("root"). Optionally each person is mapped to their own Unix account, and a small
root-owned helper (the "broker") then starts their shells and file operations under that account. That option is
called OS isolation (`DECKTERM_OS_ISOLATION=1`). Production runs with it off.

**The two modes are very different.**

| | OS isolation off (production today) | OS isolation on |
|---|---|---|
| What separates two colleagues | Only the interface. Every shell runs as the one service account, can reach every other session through the shared tmux socket and can rewrite the user database | Their own Unix accounts. A test in CI (Alice and Bob) proves one cannot read or attach to the other's files, git, search or terminals |
| Sessions across a restart | Survive | **All end.** Start-up deliberately ends every session and stops each user's tmux server; the recovery was postponed in July and never built. Mapped home folders are also not reloaded, so members cannot open a terminal until the owner saves their mapping again |
| Not available | Everything works | Tasks, git push/pull/fetch, quick-open, preview of untracked files, uploads over 2 MiB, operator views; pasting an image is broken; history is 2,000 lines |

So with isolation off, "multi-user" means separate views for people who trust each other with the service
account. With it on, the boundary holds in the scenarios the Alice-and-Bob run covers (it does not cover restarts,
tasks, the clipboard, uploads or offboarding), and nobody could work on it through a deploy.

**What is missing, in order.**

| # | Gap | Evidence (reader report B unless noted) | Size | Needs |
|---|---|---|---|---|
| M1 | A way for company colleagues to sign in. Cloudflare Access is the only identity that works; the invite API refuses every other provider | F4; my reading of `foundation-actors.ts` | M-L | the owner's answer on identity |
| M2 | Isolation as the mode for more than one person: refuse member grants while it is off, unless the install declares a trusted team | F1, reader C item 1 | S | product decision (recommended: yes) |
| M3 | Sessions that survive a restart under isolation, and mapped homes that reload | F2; `server.ts:1377-1411` read by me | M | root on the server |
| M4 | An admin screen a company admin can use: invite by e-mail, pick folders from a list, map a Unix account, see who is on, end one session, offboard, read the audit trail | F5, reader G items 2-3 | M | |
| M5 | The features missing under isolation, or a clear "not here" for each | F9 list | M | |
| M6 | One identity key for per-user data (settings use the raw login id, everything else the resolved user); saved commands and recent folders move from the browser to the user, so that two people on one browser do not share them (Codex) | F8, reader F | S | |
| M7 | Limits for a team: the global cap of 10 terminals equals the per-user cap, so one person can use up the server; a typo in a limit silently removes it. A terminal count limits neither CPU, memory, GPU nor processes; the per-user scope the broker already creates is the place for such limits (Codex; whether any is set was not checked) | F10, reader D item 4 | S-M | |
| M8 | Denial messages for all refusal reasons (4 of about 12 have one), pointing at Settings > Users, not Setup | F5, reader G item 2 | S | |
| M9 | Tests for what the Alice-and-Bob run skips: restart, offboarding, caps, uploads and Trash under isolation | Q5 | S-M | |
| M10 | Whether an admin may type into a member's terminal. Today the admin role implies attach and write everywhere, also into isolated shells | F12 | S | product decision |
| M11 | Under isolation the real wall is each account's Unix permissions, not DeckTerm's allowed folders: groups, shared directories and network mounts on the company server have to match the grants (Codex) | by construction; not checked on any host | S | the server's admin |
| M12 | Identity over time: a changed e-mail, a reused Unix account or a re-mapped user must not inherit the predecessor's history, settings or Trash (Codex) | no such test found; not checked further | S-M | |
| M13 | The server never compares its own version with the installed broker's, so the two can drift apart unnoticed (reader's finding; detail in the annex). Upgrade and rollback with different versions need a test (Codex) | F-list item 10 | S | |

The nine access-layer items of the November sweep (R7 a to i) are all still open and are folded into M1 to M9.

**Three facts about the company server decide the design:** which identity provider it may use; whether root is
available to install the broker; whether colleagues already have Unix accounts (directory accounts work; accounts
with sudo are refused and would need a second, unprivileged one).

**Options.**

| Option | What it means | Plus | Minus |
|---|---|---|---|
| A. Trusted team | Isolation stays off; finish the admin screen and limits | Small; everything works | Not a security boundary: every colleague can read every other's files and keys |
| B. Per-user Unix isolation as the company mode | Finish M2, M3, M5 and the admin screen on top of what CI already proves | A real boundary with the pieces that exist | Weeks; needs root once at install |
| C. A container or virtual machine per user | New architecture | Strongest separation | Rejected in the July programme; months |

**Recommendation: B.** Three questions go to the owner now. The first is A or B itself, since it decides who has to
trust whom on the company server; either answer also brings the M2 guard (no second person without isolation unless
the install declares a trusted team). The second is identity (M1). The third is M10, because an admin who can type
into anyone's shell changes the whole security model (Codex); for M10 I recommend that an admin sees who runs what
and can end a session, and can neither read nor type into a member's terminal. What each audience
gets: the user keeps sessions through deploys and gets a real wall between colleagues; the developer gets one
supported multi-user mode instead of two half-supported ones; an agent session gets a home that other people's
sessions cannot read. Option A costs the user the wall; C costs the developer the whole design.

### (d) The security layer: what a company server still needs

**What holds.** In the Cloudflare Access mode, which production uses, the server checks the login token's
signature and audience itself and refuses to start with an incomplete configuration. Disabling a user ends their
access. The browser boundary is strict (origin checks, a marker on every unsafe request, a policy that allows only
self-hosted scripts). Shells no longer inherit the service's keys. The dependency audit is clean.

**What is missing.** Reproduction detail of unfixed items is deliberately not in this public repository; it is in
the audit folder on the host (`private-annex.md`, items S1 to S12).

| # | Gap | Why it matters on a shared server | Size |
|---|---|---|---|
| S1 | One feature that opens a shell skips the terminal permission, the disabled-user check and the audit row (verified in the source) | A person with file access only gets a shell | S |
| S2 | With OS isolation off, any grant, even file-only, can be turned into the service account's power | The security guide warns only about terminal grants | S (a guard), then (c) |
| S3 | The "Cloudflare tunnel" publishing mode takes the user's identity from a request header, and the shipped example configuration defaults to that mode | On a single-user box only the tunnel reaches the port. On a shared server every local account does | S |
| S4 | Outside Cloudflare nobody can sign in, although the guide offers nginx and local modes | A company without Cloudflare has no supported way in | with M1 |
| S5 | The audit trail cannot be read or exported, is kept forever, has no tamper evidence, and misses rows (access allowed by a scoped grant; git commit, checkout, stash, discard). The security guide describes a start-up check that no code implements | An auditor's first question | M |
| S6 | An open terminal outlives the login: the connection never re-checks the token, and revoking a grant leaves the person's own shells running | Offboarding | S-M |
| S7 | The deploy pipeline is less protected than the repository's settings allow (read with the GitHub API; detail in the annex), and the deploy step takes the host's key on trust (open since November) | The path from a push to production | S |
| S8 | Two routes show folder paths and the state folder to people the settings route hides them from | Information for the next step of an attack | S |
| S9 | Local hardening for a machine with other accounts: file modes of the state, a fixed path in `/tmp`, and how one script reads the configuration file (detail in the annex) | Other accounts on the same machine | S |
| S10 | Supply chain: the terminal library (xterm 5.3.0) is a CDN build outside the asset manifest and outside the dependency audit; no `SECURITY.md`; Dependabot security updates are off | Vulnerability handling | S |
| S11 | Resource exhaustion: terminal output is appended to per-session files that nothing ever trims, on the same disk as the database; a stuck tmux server freezes the session list and start-up; a slow client silently loses output | One runaway command can stop the service for everyone | S-M |

| S12 | What a program prints in a terminal is untrusted, yet titles, agent status and (in the proposals of (a)) reply buttons are derived from it (Codex) | A status or a button must never act by itself; test with crafted output | S, with (a) |

One more item is the owner's privacy, not the company's: two committed documents in this public repository contain
personal e-mail addresses.

**Options.** (A) Close the small gaps now: S1, the S2 guard, S3, S7, S8, S9. (B) A, then the audit trail (S5),
session lifetime (S6) and the resource limits (S11). (C) B, then an outside penetration test before the second
colleague is invited.

**Recommendation: C, in that order.** Phase 2 starts with A at once, before the installer (Codex): each change
small, on the development branch, with a test that fails first and one independent review before it lands. S7
changes the repository's settings and S2 changes what a grant means, so each gets the owner's click first. The
outside test is the owner's decision; it fits best after the identity decision, because it should test the way in
that the company will really use.

### (e) Maturity for a company

The owner wants DeckTerm on the company's new AI server. This is the checklist I would hold it to, with where it
stands. "Met" means I saw the evidence; the letter points at the part of this report that covers the gap.

| What a company deployment needs | Today | Evidence | Covered in |
|---|---|---|---|
| Colleagues sign in with the company identity | Not met | Only Cloudflare Access works | (c) M1 |
| A wall between colleagues that survives a deploy | Not met | Isolation ends all sessions at restart | (c) M3 |
| Install and upgrade without this repository's own pipeline | Not met | 24 manual steps; no first-install path; no releases | (b) |
| Versions, release notes, a licence | Not met | Version is a constant "1.0.0", no tags, no changelog; the readme says MIT, there is no licence file and GitHub shows none | R1 |
| An audit trail someone can read and export | Not met | Rows are written, nothing reads them | (d) S5 |
| Backups and a tested restore | Met on this host | Daily verified backup, copied to a second server; not in the install guide; no alert when it fails | (b) |
| Health, metrics and logs an operator can use | Not met | `/api/health` always answers "ok"; no metrics; 27 failure messages print only in debug mode | R2 |
| Graceful shutdown and validated configuration | Not met | The process exits in the same tick as the stop signal; limits are parsed without checks | R2 |
| Capacity for a team | Not known | Counted from code, never measured: with 20 users and 100 sessions the polling alone starts 45 to 85 child processes a second | R3 |
| Security documentation for admins | Partly | `docs/security-model.md` is good and partly stale (three sections); no threat-model page, no `SECURITY.md` | (d) S10, R9 |
| Accessibility | Partly | Five dialogs lack dialog markup; muted text is 3.3 to 4.1 to 1 against a required 4.5; many controls cannot be reached by keyboard | R8 |
| A test that proves a fresh install | Not met | CI always runs with the development flags | (b) |
| Automated tests of the product | Met | Unit gate green before and after; 48 browser specs; the isolation run in CI | Gate |
| One colleague cannot starve the others (Codex) | Not known | Only the number of terminals is limited; CPU, memory, GPU and process limits per person were not checked | (c) M7 |
| The whole service can be restored on a clean machine (Codex) | Not known | The database backup is restored and checked nightly; a restore with identities, mappings and configuration on another machine has not been exercised | R2 |
| It is written down which data leaves the server (Codex) | Not met | Read: the backend calls no fixed outside service; push notifications go to the browser vendors' push services with a generic text; everything passes Cloudflare. No document says so | R9 |
| A named admin, a deputy and an incident procedure (Codex) | The company's and the owner's to set | Not a code matter | - |

**Options.** (1) Take DeckTerm to the company as it is, for the owner alone. (2) A pilot for a few named
colleagues once a short list is met. (3) Wait for everything.

**Recommendation: option 2, with this pilot bar:** company sign-in decided and working; the install script and the
fresh-install test; the small security gaps of (d) closed; isolation on, with sessions that survive a restart; an
admin screen that can invite, see and offboard; an audit trail that can be exported; a real health check; version
numbers and a licence file. From the consult (Codex) the bar also takes: sessions that end with the login (S6), the
resource limits (S11, M7), the three file-loss fixes (R6) and one restore on a clean machine. Each line of the bar
needs its own proof when it is claimed met. Polish (f) and new features run beside it and do not gate the pilot.

### What agent sessions on the server need from DeckTerm

The owner asked for something "you would want on the server yourselves". Speaking as one of the long-lived agent
sessions that run here, and from the routes reader's report:

1. **An alert when an operator session is blocked.** Operator sessions (long-lived agent sessions started outside
   DeckTerm, shown in the Agents panel since November) get a status only while a page is polling and never a push.
2. **Status that the agent reports itself** ((a), OSC 7501), so that a tool update does not blind the panel.
3. **A read-only interface for agents:** list sessions with their state, read a screen as text, wait for "needs
   you". Today there are 83 HTTP routes and none of this; `AGENTS.md` documents 17 of them. The October review
   rejected an interface that can type into any terminal, and that still holds. Reading a screen is itself access
   to whatever is on it (Codex), so this needs a design with per-session consent, scoped tokens and audit rows
   before any code, and the owner's yes.
4. **"Limited until 14:00"** as a state, because that is what a blocked agent most often is.

### (f) Polish: a more modern interface, better UX, a logo, motion

**What I looked at.** The running product on a private instance with synthetic data, at 1440 x 900 and at phone
width (390 x 844), 27 screenshots: `shots/` in the audit folder. A subagent measured the stylesheet (11,505
lines) with a script. Three pictures go to the owner in Slack: a logo board, the main screen today against a
proposed direction, and the first run today against a proposed one. Nothing visual was changed in the repository.

**What the interface is today, in numbers.**

- **It wears GitHub's dark theme.** The nine core colours are GitHub's values (`#0d1117`, `#161b22`, `#58a6ff`,
  `#238636`, ...), the text face is the system default, and no logo or product name appears anywhere on screen. The
  app icon is the stock green tile with a prompt; the favicon is a different drawing of the same idea.
- **Almost no design tokens.** 26 CSS variables, none for spacing, radius, shadow, type size, layering or timing.
  Outside them: 20 font sizes, 25 radii, 43 shadows, 28 z-index values, 125 different `rgba()` strings.
- **Two palettes.** The IDE layout reads twelve variables that are defined nowhere, so its VS Code grey fallbacks
  always win. "Modified" in git is three different ambers in three places.
- **No motion system.** 44 transitions with 13 durations and almost only `ease`; 15 overlays (sheets, palette,
  dialogs, Settings) appear and vanish with no transition at all; tiles jump when a split opens or closes. Reduced
  motion is honoured in 5 places.
- **The "Accent colour" setting recolours only the Settings page** (10 declarations read it; the blue it should
  replace is hard-coded 161 times).
- **The loudest button is the wrong one.** The plain button style is a green gradient with a shadow; the primary
  one is flat. "Close" and "Retry" in the connection overlay therefore outshine "New terminal". That overlay also
  uses 48-pixel emoji, including a skull, for its states.

**Options.**

| Option | What it means | Plus | Minus |
|---|---|---|---|
| A. Tidy only | Remove dead CSS, fix the button order and the emoji overlay, honour reduced motion everywhere | Days, no design decision | Still GitHub's look, still no identity |
| B. An own identity on the present layout | A logo, an own palette and tokens, one motion system, calmer chrome; layout and features stay | The product becomes recognisable; every later change gets cheaper | About two weeks in slices; needs the owner's eye on pictures |
| C. A redesign of the layout | New navigation and panels | The biggest visible change | Breaks habits on the phone that were repaired in October; high risk |

**Recommendation: B, in this order**, each step shown to the owner as a picture before it lands:

1. **Logo.** Three directions are on the board: A "tiles", B "a D that is a terminal window with a prompt",
   C "signals" (three sessions and their states). I recommend B: it keeps today's prompt, gives it a shape of its
   own, and still reads at 16 pixels.
2. **Colour only means state.** Chrome goes quiet and neutral; the only saturated colours are the session states
   (amber: needs you, blue: working, green: done, red: error). One accent token replaces the hard-coded blue, so
   the accent setting finally works and a company colour needs no code change.
3. **Tokens** for spacing, radius, type and layering, applied surface by surface; the IDE layout joins the same palette.
4. **A small motion system:** three durations (120, 200, 320 ms), two easings (one for entering and moving, one for
   leaving), reduced motion as one switch. First ten places: phone sheets, the palette and dialogs, the connection
   overlay (with a 400 ms wait so short reconnects do not flash), toasts, state-colour changes, the needs-you dot,
   floating windows, sidebar collapse, tile split and close, tab enter and leave.
5. **The small repairs of option A** ride along: button order, icons instead of emoji, touch targets under 44
   pixels (the Agents chip is 32, "Next" is 28), the 768-pixel boundary that CSS and JavaScript define five ways.
6. **Say where you are (Codex).** Nothing on screen names the server or the signed-in account, and every
   instance has the page title "DeckTerm". With a development, a production and soon a company instance, the
   toolbar should show which one this is, so that a command is not typed into the wrong server.

Two acceptance rules from the consult (Codex): measure typing delay, repaint and memory after opening and closing
20 terminals before and after motion is added; and check the phone work on physical phones (keyboard, selection,
multi-line paste, rotation, return from sleep), since this audit only emulated one.

What each audience gets from B: the user gets a product that looks like itself and tells states apart at a glance;
the developer gets tokens instead of 125 colour strings; an agent working in the repository gets named values it
can reason about instead of magic numbers. It costs none of them a lasting worse experience; C would cost the user
relearned habits.

### Other findings and proposals

Each row names its evidence by reader report and item, so the detail is one file away. "Verified" means the
operator reproduced it or read the deciding lines; everything else is the reader's finding with code references.

**Do next without asking (Phase 2, the three areas the owner ordered):** on the development branch only:
everything in (b); M3 to M9 and M11 to M13; S1, S3 to S6 and S8 to S12; and the document corrections of R9 as each
area is touched. Nothing here reaches production without the owner's word for that promotion. Installing the broker
on any host, changing the repository's settings (S7), changing what a grant means (M2, S2), M10 and an outside
security test each wait for his answer (Codex: "without asking" was too broad).

**Waits for the owner's click:**

| # | Item | Evidence | Options | Recommendation | Size |
|---|---|---|---|---|---|
| R1 | No licence file, no versions, no changelog | Readme says MIT; no `LICENSE`; GitHub shows no licence; version constant "1.0.0"; no tags (verified) | Add a licence file and tag releases from the next promotion; or leave | Add both. Which licence is the owner's choice | S |
| R2 | An operator cannot see inside: health always "ok", no metrics, failures logged only in debug mode, the process exits in the same tick as the stop signal, settings are parsed without checks | D items 4 and 6 (health and caps verified) | A real health check, levelled logs, one validated configuration module, a graceful stop; or only the health check | All four, health first | M |
| R3 | Measure first (Codex), then fix. Polling does most of the server's idle work: every burst of terminal output triggers a full session-list poll, also in hidden tabs; one poll redraws every tab once per terminal; each listed row starts a git process; each live terminal is captured at 10,000 lines per poll | F items 1-2, E item 5, D item 9 (the output hook verified) | Use the change signal the server already pushes; render once; cache the git check | Do all three; measure before and after | S |
| R4 | After about three minutes offline every terminal needs its own Retry click; nothing listens for the network coming back | F item 5 | Retry on "online" and on tab focus, with spread | Do it | S |
| R5 | Page weight: 73 scripts, 2.65 MB (645 KB compressed); the whole icon set (429 KB) for a few dozen icons; a 2.5 MB symbol font; all terminals built in one blocking step at load; one WebGL context per terminal, never released | F items 6-8, G item 9, H item 10 (script count verified) | (1) Subset the icons in the existing asset build and load the IDE, diff, Setup and Tasks code on first use; (2) also bundle the scripts, which changes the recorded "no build step" rule | Option 1 now; option 2 is the owner's call | M |
| R6 | Three places where a file can be lost: an upload with an existing name replaces the file silently; saving a file that changed on disk only says "close and reopen"; replace-in-files has no undo | E item 1 (verified: the old content was gone), G items 6 and 8 | Refuse and offer "keep both" or "replace, old one to Trash"; show a compare on conflict; snapshot before replace | Fix all three | S each |
| R7 | Page-wide keyboard handlers act inside text fields: git shortcuts fire in the editor, Ctrl+Z is swallowed in every field; on a phone a latched Ctrl stays on while typing | F items 4 and 9 (not run in a browser) | One keyboard dispatcher that knows about editable targets | Do it | S-M |
| R8 | Accessibility and dialogs: five dialogs lack dialog markup, symbol-only buttons, rows the keyboard cannot reach, muted text below the contrast minimum, 14 native browser pop-ups | G items 5-6 | One in-app dialog and a pass over the five surfaces | Do it with the visual work of (f) | M |
| R9 | Documents that disagree with the code: `AGENTS.md` lists 17 of 83 routes; `docs/security-model.md` describes a start-up check that does not exist and an isolation gap that is closed; `deploy/README.md` describes a unit this host does not have; the Setup panel's hint about a new token is false; three stale code comments | A, C, D, E, G | Correct each with the area it belongs to | Do next, no answer needed | S |
| R10 | `backend/server.ts` is one file of 13,365 lines | D item 10, E item 10 | Staged split: git routes first (about 1,280 lines, no terminal state), settings and push, files, a validated configuration module, a terminal registry with one "end terminal" function, the lifecycle code last and word for word | Start with the git routes, after R3 is measured so that "nothing changed" can be shown (Codex). User: nothing changes. Developer: files that fit on a screen. Agent: files a model can hold at once. No audience pays | M per stage |
| R11 | `TerminalManager` in `web/app.js` is one class of about 13,000 lines and 451 methods; two test files test a hand-copied version of its code that has already drifted | F items 3 and 10 | Seven-stage extraction, dead code first (about 400 lines), then the copied tests replaced by imports | Replace the copied tests first (Codex): without them a refactor cannot show that behaviour is kept. They are protected, so that is the owner's yes. Same three-audience effect as R10 | M per stage |
| R12 | The API has no common error shape: 37 of 148 error answers carry a machine-readable reason; "already exists" is 400 in one route and 409 in two | E item 9 | One error helper, applied as each route group moves (R10) | With R10 | S-M |
| R13 | Tasks (give an agent a job, run checks, a second agent reviews) is hardly used: production holds 3 task records ever, the newest from 1 June 2026; it costs about 2,000 backend lines, 13 routes, 1,150 web lines, 3,160 test lines and a poll every 15 seconds on every open page | E item 6; the owner said in November he rarely uses it | Keep; freeze (fix its two open defects, poll only when open); fold into the Agents panel; remove | Freeze now. Fold or remove is the owner's decision | S to freeze |
| R14 | Git has two interfaces drawing the same data: the classic panel inside `app.js` and the IDE's source-control view; in the IDE the result of push and pull appears in the hidden classic panel | F item 10, G item 4 | Keep both; or one renderer for both layouts | One renderer (about 1,300 lines less). User: one behaviour to learn. Developer and agent: one place to change | M |
| R15 | A new colleague's first login lands in a bare shell; the launcher with tips appears only when no terminal is open | G item 1 | Show the launcher or a welcome once per user | Do it with (b) slice 1 | S |
| R16 | Team features the code makes cheap: share one session with a colleague (view, or view and type; the server already tells an owner from a guest); who else is watching; an admin activity view over the audit rows; saved commands shared per user; a count in the browser tab title; alerts to Slack or a webhook | G item 10 | Pick by need | Share and the activity view first, after (c) | M, S |
| R17 | Terminal correctness: characters split across output chunks become replacement characters (reader measured 5 in a 340 KB test); the first session after a tmux server start may keep 2,000 lines of history instead of 10,000 (not confirmed); a tmux session can run with no catalog row | D items 5, 7, 8 | Streaming decoder; DeckTerm's own tmux configuration file; show orphaned sessions to the owner, who adopts or ends them | Fix all three. Never end an orphan automatically: it may be running work (Codex) | S each |
| R18 | Code nothing uses: about 170 lines of CSS from the removed proxy feature and old buttons; about 400 lines in `app.js`; a helper with no caller outside tests; `shellQuote` defined three times; the HTML escaping helper copied six times | H item 9, F item 13, D item 10, G item 9 (usage checked by grep in each report) | Remove; or leave | Remove, one commit per file, after the owner's yes | S |
| R19 | The agent screen rules drifted again: recordings stop at Claude Code 2.1.330 and Codex 0.171; this host runs 2.1.346 and 0.177.1 (verified); six separate lists would each need a change to add an agent | E item 12, R1 item 2 | Re-record now and again after every release; or (a) recommendation 1 plus a version check in the Setup doctor | The second | S |
| R20 | An old local checkout holds 125 commits on an unpushed branch, 7 of which exist nowhere else (the August field note among them), and 10 uncommitted changes | verified with `git cat-file` | Archive it beside the project as in November, then remove; or leave | Archive | S |
| R21 | CI: the smoke run covers 3 of 48 browser specs; CI installs tmux 3.4 while both instances run 3.8 | A item 9 | Add the fresh-install test of (b); run the suite once on each tmux | With (b) | S |
| R22 | Phone details: file row actions appear only on hover; the terminal is wider than the screen by default; four kinds of control are under 44 pixels | G item 8, H item 10, screenshot `p01` | Fix with (f) | With (f) | S |
| R23 | Two committed documents in this public repository contain personal e-mail addresses | verified by count, not printed | Replace them in the current tree; or also rewrite history, which is destructive | Replace in the tree | S |

## 6. Gate and cost

| Check | Before (`ee49f7c`) | After (fix commit) |
|---|---|---|
| `bun x tsc --noEmit` | exit 0 | exit 0 |
| `bun run test:unit` | exit 0; 28 result lines, none with a failure | exit 0; 28 result lines, none with a failure |
| Browser suites | not run: nothing heavy beside other sessions on a shared host | not run |

Both runs used an empty environment, a scratch state folder and a short temporary folder, so the development
service's settings could not leak in.

| Subagent | Model, effort |
|---|---|
| Install, operations and CI reader (with the dry run) | Opus 5.5, high |
| Multi-user reader | Opus 5.5, xhigh |
| Security reader | Opus 5.5, xhigh |
| Server core reader | Opus 5.5, xhigh |
| Routes reader; `app.js` reader; web modules reader; look reader | Opus 5.5, high |
| herdr researcher; T3 Code researcher | Opus 5.5, high |
| Fix agent (the two git defects) | Opus 5.5, high |

The measured cost table (tokens by run and model) is in the audit folder (`cost.md`); it is kept out of this
public repository.

One advisor call was made before the fan-out, and one consult went to Codex on the owner's word (below).

### What the Codex consult added

The owner asked on 11 December that Codex's new advisor model add something to this audit. It read the draft once
(text only, no repository) and answered that it would not approve a pilot on this text; the pilot bar in (e) says
the same. What was kept, each after a check against the code or the evidence, is marked "(Codex)" above:

- the order of work: the small security gaps before the installer, and the admin-typing decision (M10) now;
- Claude Code's own hooks as a status source that works today, beside OSC 7501;
- three multi-user gaps (M11 to M13), one security principle (S12) and four lines of the company checklist;
- the conditions on the "needs you" card, on the read-only agent interface, on the token renewal and on orphaned
  sessions, where the draft's recommendation could have destroyed work or acted on stale content;
- softer wording where the draft claimed more than was shown: production "stable", isolation "real", tmux 3.4
  "works", OSC 7501 "ends" the upkeep, and the remaining gap in the git history fix;
- a tighter "do next without asking";
- the missing label for the server and account on screen, and two acceptance rules for the visual work.

Not adopted: timing whole workflows across herdr, T3 Code and DeckTerm. None of the three was run in this audit;
that is stated as a limit in (a).

