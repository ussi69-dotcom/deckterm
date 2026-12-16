# Runaway limits (S11): design

Audit of 11 December 2026, row S11 of part (d) and the first half of row M7 of part (c)
(`docs/audits/2026-12-11-project-upgrade.md`). Goal for the company pilot: one colleague's runaway command, or one
stuck part, must not stop DeckTerm for everyone. Delivery record: `docs/plans/2026-12-12-runaway-limits.md`.

Four ways one person or one fault took the server from everyone, and what changes for each.

## 1. Pipe logs that never shrink

**What it is.** Every tmux terminal has a pipe log: tmux `pipe-pane` appends the pane's output to
`<state>/tmux/pipes/<session>.log`, and the server reads it by offset for shell-integration markers and notification
escapes (a command started or ended, "needs input", "done"). Readers: the 2 s pipe pump, the early read after output
(`services/output-pipe-read.ts`) and every session-list poll, all through `readTmuxPipeDelta` (one read at a time per
terminal; since 16 Dec 2026 `drainTmuxPipe`, which reads at most 1 MiB at a time and reads on at once while there is
more: `docs/plans/2026-12-16-shared-reader-cap.md`). Nothing shrank the file; only `kill()` and the start-up orphan prune remove it. A flood (`yes`, a runaway log)
filled the disk the database lives on.

**Writers and offsets.** One writer: `pipe-pane -o 'umask 077; exec cat >> <log>'`, armed once per session. An offset
lives in three places: the attached handle (`tmuxPipeOffset`), the hand-off kept across a detach (`tmuxPipeResume`, used
by the next attach of the same session as `min(stored, current end)`), and nowhere else. A restart keeps no offset: the
next attach starts at the end of the file. Linked views are more handles on the same file, each with its own offset.

**The bound.** A new setting `DECKTERM_PIPE_LOG_MAX_MB` (checked in `backend/settings-check.ts`, default 16 MiB, at
least 1). After each pump tick the server lists its namespace's logs; for each one holding more than the ceiling on disk
it frees, with `fallocate --punch-hole`, everything below the lowest offset its readers hold
(`services/pipe-log-trim.ts`). Readers are of two kinds. A live reader is a handle attached now (`tmuxPipeOffset`,
moved on by the pump every 2 s); its offset counts as it is, however far behind. (Since 16 Dec 2026 the reader itself
moves a reader more than half the ceiling behind to the newest MiB, so a live reader is never further behind than that.) A held offset is a hand-off kept
across a detach (`tmuxPipeResume`) until the terminal is attached again, which may never happen; it counts only down
to the newest half ceiling (`size - ceiling / 2`), so a held offset far behind cannot pin the log while a flood fills the
disk. A log no reader in this process follows keeps its newest half ceiling too. When the freed range ends above a held
offset, the trimmer tells the server the end before `fallocate` starts and the server raises that held offset to it, so
a re-attach (even one during the punch) resumes after the hole; that detached reader skips the output it had not read.
If the punch then fails, the raised offset stays. The readers' offsets are asked for after the file was measured and
right before `fallocate` starts, with no wait in between, so a reader that attaches during a trim is counted. Only
regular files are punched (`lstat`): a symbolic link or anything else in the pipe folder is left alone.

**Invariant it relies on.**
- The writer opened the file with `O_APPEND` (`>>`): it writes only at the current end and never rewrites an earlier byte.
- A punched hole frees the disk blocks of a range and keeps every offset and the file size; a hole reads as zeros.
- The freed range ends at or below the offset of every live reader of that file, and at or below every held offset
  inside the newest half ceiling, rounded down to a 4 KiB block. A held offset below the freed end is raised to it
  before the punch starts.

So a byte appended between a read and a trim lies above the reader's offset and is never freed; no live reader's offset
moves, so no live reader skips or re-reads a byte because of a trim (one that falls more than half the ceiling behind in
a flood skips by the reader's own rule, `docs/plans/2026-12-16-shared-reader-cap.md`); a held offset inside the newest half ceiling stays valid as it is,
and one further back is raised past the hole (its reader skips what it had not read, never reads zeros); and
`readPipeDelta`'s rule "a file shorter than the offset starts again at 0" never fires, because the size never shrinks.

**Dropped alternatives.** Truncating to 0 loses whatever the writer appends between the last read and the truncate (no
compare-and-truncate exists), and moves every stored offset. Rotation (rename, re-arm `pipe-pane` without `-o`, let the
reader drain the old file) is safe in principle but needs tmux calls on a hot path and a rule for when the old writer has
finished, which cannot be observed. The audit's "read at most 256 KB per tick" cap is not part of this slice: it would
drop markers by design.

**Limits of the bound.** The apparent size (`ls -l`) keeps growing; the disk use (`du`) is what is bounded. A file system
without hole punching (rare on Linux: ext4, xfs, btrfs and tmpfs have it) is reported once in the journal and not trimmed.

**Per-user isolation (bounded by the writer, slice S11b).** There the log is `<capture root>/<session>/pipe.log`, created
by the root helper as `<person's uid>:<service group> 0640` in a `2750` folder the person owns, and written by
`deckterm-capture` (`O_WRONLY|O_APPEND`). The server reads it itself (`brokered-tmux-backend.ts` `readPipeDelta`:
`O_NOFOLLOW`, an fstat check of owner and link count, at most 1 MiB per read). The service account may only read it,
and punching a hole needs a file opened for writing, so the server's trimmer above skips it. Instead
`deckterm-capture`, the only writer, keeps it bounded itself: past 16 MiB allocated it frees all but the newest 8 MiB
through the descriptor it checked, and the server's reader moves a reader further behind than 8 MiB to the newest
MiB. Those numbers are constants of the root-owned program; `DECKTERM_PIPE_LOG_MAX_MB` does not apply there. Design
and proofs: `docs/plans/2026-12-12-isolated-pipe-log-bound-design.md`.

## 2. One person could fill the server

`OPENCODE_WEB_MAX_TERMINALS` (whole server) and `MAX_TERMINALS_PER_USER` (per person) both default to 10. This slice
keeps the names and the per-person default (10; lowering it would cut what the owner of a single-owner server opens
today). The cap really applied per person is now the smaller of the two (`effectivePerPersonTerminalCap`). A per-person
value above the server-wide one is a **warning, never a refusal**: servers that run today may have that pair, and a
refusal would turn their next restart into a failed start. Start-up prints it once to the journal; both doctors show
it, since they run the same check (`settingRelationWarnings`, called from `validateStartupConfig`).

A refused new terminal keeps its two sentences word for word (the page and the isolation end-to-end suite match them)
and adds `reason`, `limit` and `hint`: which cap, and "close a terminal or ask an administrator". The page's per-person
text now also says "or ask an administrator to raise the limit".

**The server-wide default is 40.** `OPENCODE_WEB_MAX_TERMINALS` now defaults to 40 (it was 10): four people at their full per-person cap, the same 4x rule as the terminal-create rate limit. The per-person default stays 10, so a server with one person behaves as before, and one person can no longer fill a shared server. A server whose settings file names the value keeps its own number.

## 3. A tmux server that does not answer

Every tmux call on the session list, start-up and attach paths is now bounded (`TMUX_QUERY_TIMEOUT_MS`, 5 s; the client
is killed with SIGKILL, never the server, and its output is awaited for a bounded time after exit,
`services/bounded-command.ts`): `display-message` (session info, pipe check), `capture-pane`, `list-sessions`, `set-option`,
`resize-window`, `resize-pane`, `pipe-pane`, and `list-clients` in `tmux-client-size.ts`. No answer throws
`TmuxNoAnswerError`, so a caller never takes fallback values for the pane's own and a pipe is never toggled shut by
reading "no pipe".

- **Session list.** Each row's restore and runtime sync is awaited at most 2.5 s (`CATALOG_TMUX_WAIT_MS`). Past that, or
  when the sync failed, the row is answered with what the server knows and `stale: true`; the work goes on in the
  background (single-flight, now bounded, so a stuck flight ends and the next poll tries again).
- **Start-up.** Reconciliation asks `list-sessions` once, bounded by `DECKTERM_STARTUP_TMUX_TIMEOUT_MS`, instead of one
  5 s probe per row. The proof rule is unchanged: only an answering server without the name, or no server at all, ends a
  row; no answer leaves every row as it is. The steps that got no answer are reported once with the health check's tmux
  line (`checkTmuxServer`, the same line the Setup doctor shows).
- Nothing here ends or restarts a tmux server or marks a session ended because tmux did not answer: "cannot tell" is
  not "missing" (`backend/attach-exit-liveness.test.ts` still holds).

## 4. A slow client lost output silently

`broadcastTerminalOutput` ignored `send()`'s answer (bytes sent, -1 queued behind, 0 dropped past Bun's 16 MB default).
Now (`services/socket-output-flow.ts`) a socket whose queue passes 4 MiB, or whose frame was dropped, gets no more output
and is closed with **1013** ("Try Again Later", reason `output-overflow`). The page treats it as any dropped connection
(`web/reconnect-classify.js`: "retry"); the existing reconnect redraws the screen (a fresh pane capture after a clear for
tmux, the replay buffer otherwise), and input typed meanwhile waits in `web/input-queue.js`.

No new frame was needed. A close code was chosen over a plain close so logs and devtools say why; 1013 is a registered
code, so no private code was invented. Dropped alternative: pause and resend a capture on `drain` over the same socket,
which needs a new "reset your screen" frame the page does not know.
