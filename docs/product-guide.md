# DeckTerm Product Guide

## Overview

DeckTerm is a browser terminal workspace for remote development. It is designed around persistent tmux sessions, multi-terminal workspaces, strong mobile ergonomics, and agent-driven coding workflows.

The current product is shaped by four influences:

- Ghostty: terminal polish, calm signals, tab ergonomics
- Termux: touch-first modifier and extra-key workflows
- VS Code: workspace and side-tool affordances
- Practical Codex and Claude usage on remote Linux servers

## Current Capabilities

### 1. Persistent terminal sessions

- PTY sessions run behind Bun and can be backed by tmux
- Existing tmux sessions are recovered on server startup
- Reconnect replay restores scrollback after transient disconnects
- Linked views allow multiple DeckTerm views into the same tmux session; a linked view does not come back after a server restart

### 2. Workspace-oriented terminal UI

- Each top tab is a workspace
- A workspace can contain one or more split terminals
- Tabs can be merged by drag and drop
- A command palette acts as a jump layer for workspace switching, recent workspace reopen, directory jumps, cwd reveal in Files, and branch checkout
- Desktop uses a compact top bar with primary actions for Files, Git, Palette, and More
- Mobile uses a bottom action bar with Files, Git, Paste, and More
- More opens the overflow surface for secondary utilities like Clipboard, Extra Keys, Wrap, Fullscreen, Fonts, and Help
- Workspace labels follow cwd; a session in which an agent runs is named after the title the agent gave it (cleaned on the server, at most 60 characters), on its tab, in the Agents panel, in the palette's `@` list and in notices, so several agents in one folder read apart. The folder stays in the tooltip and as the Agents group heading
- Workspace color is derived from cwd
- Workspace signals can show:
  - running activity
  - `Codex` or `Codex Responding`
  - exposed localhost ports
  - worktree status

### 3. Mobile-first interaction fixes

- Extra keys bar for modifiers and navigation keys
- Better focus restoration when returning to a terminal
- Virtual-keyboard-aware viewport handling
- Touch paste support for text and images
- Photos in the Compose sheet: the photo button opens the phone's camera or gallery, up to four pictures upload one after another, and Send types each saved path before the words. A photo over 3 MB or 3000 px is drawn smaller in the browser first (longer side 2560 px, JPEG)
- Select text (More, the command palette, or a long press on the terminal on a touch screen) shows what the terminal shows now as still text in a sheet, where the phone's own selection handles and Copy menu work; the terminal keeps running underneath. Copy all and Copy selection copy exactly that text. Under tmux (the usual mode) it copies one screen at a time: scroll the terminal back to older output first, then open Select text again; without tmux "Include earlier output" adds up to 500 earlier rows
- Clipboard failure paths degrade gracefully instead of crashing

### 4. Built-in file operations

- Desktop Files opens as a persistent right-side explorer sidebar
- Mobile Files opens as a full overlay explorer
- Explorer path and lightweight selection state are remembered per workspace
- Files and Git coordinate as mutually exclusive right-side shell surfaces
- Desktop Files and Git are surfaced directly from the top bar, while mobile keeps them in the bottom action bar
- Browse directories inside allowed roots
- Fallback to a valid root if a stored path becomes invalid
- Upload files
- Create folders
- Create a folder in the active cwd directly from the command palette
- Rename files
- Move files and directories to Trash, then use Undo or restore them from the Trash list after reloading the browser
- Restore without overwriting a replacement file; conflicts keep both versions available
- Upload onto a name that is taken: keep both (a free name such as "notes (1).txt") or replace with the old file moved to Trash; nothing is overwritten without asking
- Save onto a file that changed on disk: compare both versions side by side, then keep yours (the disk version goes to Trash), use the disk version, or save yours as a new file
- Unsaved editor text is not dropped without a question: closing the editor, opening another file in the editor window, and leaving or reloading the page ask first; text typed while a save runs stays marked as unsaved until it is saved too
- Undo a replace across files: earlier versions are kept in Trash for 7 days; a file changed again since is left alone with a reason
- Trash belongs to the original user and granted root. Items become eligible for cleanup after 30 days; a later delete processes a bounded batch. Permanent deletion remains explicit in Trash
- New File refuses to overwrite an existing filename
- Navigate file rows, breadcrumbs, editor tabs and command results with the keyboard
- Download files as bounded streams; uploads are limited to 25 MiB (2 MiB in brokered mode)
- With per-user isolation (brokered mode) every file operation runs as the person's own Unix account; a granted folder reached through a symbolic link (a folder in a home under a linked `/home`) works once the root helper of the running release is installed and only root or the person could have placed the link (otherwise the request is refused with a sentence that says to grant the folder by its real path), and a link inside a granted folder is never followed

Trash needs a private `.deckterm-trash` directory in each allowed root. It is deliberately
owned `0700`: two different mapped Unix users sharing one writable root cannot share that
Trash, so the later user receives an unavailable error and the source remains unchanged.
DeckTerm never falls back to permanent deletion in that case.

### 5. Clipboard workflow

- OSC52 clipboard ingestion from terminal tools
- Clipboard history panel
- Large paste warning
- Async clipboard API support
- Native DOM paste fallback on touch devices
- Image clipboard upload to server-side temp storage

### 6. Git workflow

DeckTerm includes git-focused backend APIs and UI support for lightweight repo operations:

- status
- diff
- stage / unstage
- commit
- branches
- explicit branch checkout from the command palette
- checkout
- log
- show

This is intended as a terminal-adjacent helper, not a full graphical git client. When Git opens, it takes over the same right-side shell slot used by Files.

### 7. Agent-aware workspace state

Every session carries one state, shown as a shape on its tab and in the Agents panel:
working, needs you, done or error. A plain running command shows as running.

- Codex reports its own state through the terminal (an invisible status code); DeckTerm
  reads that report first.
- Claude Code's state is read from its screen with recorded rules; the same rules are
  the fallback for Codex. A screen that says the agent is blocked always wins.
- When an agent asks a question, the phone shows a "needs you" card with the question
  and one button per answer. A button checks that the question is still on screen
  before it sends its key.

#### Agent tool telemetry (opt-in)

Each terminal can carry a small, display-only ring buffer (last 50) of recent
agent tool activity, shown in the workspace tab's tooltip alongside the
existing agent/running/port/worktree signals — for example `Bash · ls -la`.
This is opt-in: nothing is captured unless you wire up the emitter script as
a Claude Code hook.

Add a `PreToolUse` hook in your Claude Code `settings.json` that pipes the
hook payload into `scripts/deckterm-agent-hook.sh`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/deckterm/scripts/deckterm-agent-hook.sh"
          }
        ]
      }
    ]
  }
}
```

The script writes a terminal OSC marker (`\033]9;9;deckterm;tool;...\007`)
to `/dev/tty` and always exits 0, so it never blocks the tool call. It only
works when the session is attached to a controlling terminal — that means
the **tmux terminal backend** (`TMUX_BACKEND=1`, the deployed default). The
raw backend has no controlling tty, so the marker is silently dropped there.

### 8. Completion alerts

- Four synthesized completion tones with Always, Only when unfocused, and Off modes
- Normal, Loud, and Maximum in-page volume levels
- Per-device Web Push for completed commands and agent turns
- Generic lock-screen wording that does not expose a command, working directory, or terminal output
- Desktop and Android browser support through standards-based Web Push
- iPhone/iPad support when DeckTerm is installed as a Home Screen web app and permission is granted from that installed app
- The bell in the toolbar remains the quick sound toggle; push enrollment lives in **Settings → Notifications** because browser permission must follow a direct user action

### 9. Settings and everyday navigation

Tools groups workspace actions, terminal utilities, and preferences; Edit layout remains available below those actions. Mobile uses a compact two-column arrangement. Settings focuses its search field on open, closes with Escape, and preserves a visible focus target across responsive layout changes. Server diagnostics live under Advanced.

A server can carry a short name (`DECKTERM_INSTANCE_NAME`, for example `dev` or `Company`). It shows in the browser tab title (`dev · DeckTerm`, with the number of sessions waiting for you in front), beside the brand mark on a desktop and under the titles of the tools and Sessions sheets, so a command is not typed into the wrong server.

Scrollback, window snapping, Git diff layout, auto-fetch, reconnect policy and destructive confirmation now control their advertised behavior. Formerly inert stored auto-fetch/confirmation choices require a safe reactivation, and historical scrollback is preserved during migration. Auto-fetch stays off until explicitly selected. Local pinned icons, fonts and diff assets load without runtime CDN requests.

## User Interface Inventory

Primary toolbar actions in the current product:

- new workspace terminal
- workspace tabs
- working directory input
- directory browser
- desktop Files / Git / Palette / More actions
- mobile Files / Git / Paste / More actions
- linked tmux view
- server CPU / RAM / disk stats

Secondary navigation surfaces:

- desktop files explorer as a persistent right-side sidebar
- mobile files explorer as a full overlay
- command palette for jump-layer navigation, folder creation, cwd reveal in Files, and branch checkout
- overflow surface behind More for clipboard and utility actions

Modal and support surfaces:

- directory picker
- large paste confirmation
- search bar
- clipboard panel
- git panel
- debug panel

## API Surface

Core endpoints currently present:

### Terminal APIs

- `GET /api/health`
- `GET /api/stats`
- `POST /api/terminals`
- `POST /api/terminals/:id/linked-view`
- `GET /api/terminals` (a session whose automatic end failed and is tried again has `endFailed: true`)
- `DELETE /api/terminals/:id` (ends a session, also one that no terminal in the server is attached to; may take up to 55 seconds)
  - 200 `{"ok":true}`: the session has ended; with `"sessionKept":true` only this terminal has, because another view uses the session
  - 503 `session_stop_failed`: the stop is not proven and nothing changed; `detail` is `no_answer`, `still_running`, `unknown`, `account_unavailable`, `process_remains` or `revocation_unproven`
  - 503 `end_not_recorded`: the end could not be written down; ask again
  - 404: the session has ended or was never recorded
- `POST /api/terminals/:id/close-later` (schedules the end of a closed tab's session and answers `terminationScheduledAt`, which is null with `preservedByOtherClient` when another page has the terminal open) and `DELETE /api/terminals/:id/close-later` (cancels it); 404 when the session has ended or was never recorded
- `POST /api/terminals/:id/resize` (answers 502 `Resize failed` when the server could not confirm that the terminal took the new size; the log then has a line `[terminal] resize failed for <id>`)
- `WS /ws/terminals/:id` (503 when the session is running but cannot be opened right now, 404 when it has ended or was never recorded)

### People and session APIs

For the owner and administrators; the two reviews and the suspend are for the owner only.

- `GET /api/users` (`activeSessionCount`: how many sessions of the person are running, with or without a terminal in the server)
- `GET /api/admin/sessions` (every running session; `connected` is false for one that no terminal in the server belongs to, which comes with only what its record holds)
- `PATCH /api/users/:id` with `{"disabled":true}`, `POST /api/users/:id/review` and `POST /api/grants/review` with the decision `disable`, and `POST /api/os-mappings/:userId/suspend` take a person's access away and answer 200 with `revocation`:
  - `stopped`: every stop the request asked for is proven
  - `keptSessions`: how many sessions of the person are still recorded as active after the request; with isolation off, a session started under isolation is not counted
  - `retry`: `automatic` when the server tries again by itself (a disabled person, without per-user isolation), else `manual`: send the request again (after `POST /api/grants/review` send `PATCH /api/users/:id` instead)

### File APIs

- `GET /api/browse`
- `GET /api/files/download`
- `POST /api/files/upload`
- `POST /api/files/mkdir`
- `DELETE /api/files`
- `GET /api/files/trash`
- `POST /api/files/trash/restore`
- `POST /api/files/trash/purge`
- `POST /api/files/rename`

### Git APIs

- `GET /api/git/status`
- `GET /api/git/diff`
- `POST /api/git/stage`
- `POST /api/git/unstage`
- `POST /api/git/commit`
- `GET /api/git/branches`
- `GET /api/git/log`
- `POST /api/git/checkout`
- `GET /api/git/show`

### Clipboard API

- `POST /api/clipboard/image`

### Notification APIs

- `GET /api/notifications/push`
- `POST /api/notifications/push`
- `DELETE /api/notifications/push`

> The API surface above is a partial inventory (terminal/file/git/clipboard). It
> has grown since this list was written — foundation (`/api/foundation/status`,
> `/api/bootstrap`), settings (`/api/settings`, `/api/settings/env-info`), tasks
> (`/api/tasks*`), onboarding (`/api/onboarding/*`), plus additional file/git
> routes (`/api/files/content`, `/api/files/search`, `/api/git/stash`,
> `/api/git/discard`, `/api/git/commit-files`, `/api/git/branch`) are not listed
> here. TODO: full API reference refresh — Track E5,
> `docs/plans/2026-07-02-enterprise-1.0-program.md`.

## Runtime Topology

### Development

- port: `4174`
- service: `deckterm-dev.service`
- checkout: [`/home/deploy/deckterm_dev`](/home/deploy/deckterm_dev)
- branch: `dev`

### Production

- port: `4173`
- service: `deckterm.service`
- runtime source: release symlink under `/home/deploy/apps/deckterm/prod/current`
- source branch: `main`

## Security Model

DeckTerm supports Cloudflare Access JWT validation and origin restriction.

Important controls:

- `CF_ACCESS_REQUIRED`
- `CF_ACCESS_TEAM_NAME`
- `CF_ACCESS_AUD`
- `TRUSTED_ORIGINS`
- `ALLOWED_FILE_ROOTS`
- per-user terminal ownership limits
- administrators (roles `owner` and `admin`) see everyone's sessions in the Users screen and can end one, but cannot open another person's terminal or type into it
- rate limiting on terminal creation

## What Is No Longer Part of the Product Story

- OpenCode is no longer promoted as a first-class UI feature
- Production is no longer expected to run from a mutable git checkout
- The old mental model of "edit live prod checkout and restart it" is obsolete

## Recommended Usage Model

1. Build and test on `4174`
2. Keep product changes in `dev`
3. Promote to `main` only when `dev` is validated
4. Let GitHub Actions package and deploy production
