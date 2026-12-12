# Isolated pipe log bound (S11b): design

Follow-up of limits S11 (`docs/plans/2026-12-12-runaway-limits-design.md`, part 1). Delivery record:
`docs/plans/2026-12-12-isolated-pipe-log-bound.md`.

## The problem

Every tmux terminal has a pipe log: a file that receives a copy of everything the terminal prints, which the server
reads by offset for shell-integration markers and notification escapes. S11 keeps that file small when DeckTerm runs
without per-user isolation: the server frees, with a punched hole, what every reader has read.

With per-user isolation on (`DECKTERM_OS_ISOLATION=1`, each person's shells run as their own Unix account) the log is
`/var/lib/deckterm/capture/<session>/pipe.log`. The root helper makes the folder (`2750 <person>:<service group>`)
and the file (`0640 <person>:<service group>`, no file attribute such as append-only), and the person's own tmux
runs `deckterm-capture` (a small root-owned program, executed as the person) to copy the pane's output into it. The
service account can read the file and cannot write it, and punching a hole needs a descriptor opened for writing, so
S11's trimmer skipped this case: one `yes` in one terminal still filled the disk for everyone.

## The design: the writer bounds its own file

`deckterm-capture` runs as the person for as long as the pane lives and is the only writer of the file it opened. It
now keeps that file bounded itself, through the descriptor it already holds:

- After each `CHECK_EVERY_BYTES` (1 MiB) copied, it asks `fstat` how much of the file is allocated on disk.
- When more than `TRIM_ABOVE_BYTES` (16 MiB) is allocated, it frees everything except the newest `KEEP_BYTES`
  (8 MiB), rounded down to a 4 KiB block, with `fallocate(fd, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, ...)`.
  Python's `os` module has no call that takes these flags, so the C library's `fallocate` is called through
  `ctypes`. It remembers how far it has freed and punches only the new range next time.
- "Not supported" (`EOPNOTSUPP`, or no `fallocate` or no `ctypes` at all) means this file system cannot free part
  of a file: it stops trying, writes one line to its error output and keeps copying. Any other refusal (an
  append-only file, an I/O error) writes the same one line once and is tried again at the next check. Nothing in
  the bound can stop the copy.

No new root-helper command, no sudo call, no protocol change and nothing the service account can ask for: the
person's own process frees the person's own file.

**The numbers and why.** 16 MiB is the default of `DECKTERM_PIPE_LOG_MAX_MB`, so a terminal uses the same disk with
isolation as without. Keeping 8 MiB (half) is what S11 keeps of a log no reader follows. 8 MiB is eight times what
the server reads in one pass (1 MiB per read, a read every 2 s and 200 ms after output), so a reader that keeps up
never reaches the freed part. One `fstat` per MiB copied is one system call per sixteen 64 KiB writes. At most
about 16 MiB + 1 MiB + one 64 KiB read are allocated per terminal; with the default caps that is about 170 MiB per
person (10 terminals) and about 680 MiB for the server (40 terminals).

**Why a constant.** The numbers are constants in the root-owned `deckterm-capture`, not values in `broker.json`. The
person can change neither, and nothing has to be handed to the program at run time (its only argument stays the
checked session id). A value in `broker.json` would have to reach the server's reader too (below), which needs the
two to agree; a constant on each side, compared by a test, keeps them equal without a protocol change. The server's
`DECKTERM_PIPE_LOG_MAX_MB` does not apply under isolation.

## What must be true, and where it is proven

**Same descriptor, nothing opened twice.** The descriptor punched is the one opened with `openat(..., O_NOFOLLOW)`
relative to the checked session folder and checked with `fstat` (regular file, owned by the caller). The program
opens nothing by path afterwards. Test: `backend/isolated-pipe-log-bound.test.ts` records every `os.open` and every
`fallocate` call: two opens (the folder, then `pipe.log`), and every punch on the `pipe.log` descriptor with
exactly `PUNCH_HOLE | KEEP_SIZE` on whole blocks.

**Size and offsets kept.** A hole keeps the file's size and every offset; the writer appends with `O_APPEND` and
never rewrites a byte. So the reader's rule "a file shorter than the offset starts again at 0" never fires. Test: a
64 MiB flood, then a second capture process adding 32 MiB, leaves the apparent size at exactly 64 and 96 MiB, at
most 18 MiB allocated, zeros at offset 0 and the newest 8 MiB byte for byte.

**A reader meeting the hole.** The writer does not know the server's offset. During a flood faster than the server
reads, the server falls behind and the part it has not read yet may be freed. Two things follow:

1. *Zeros are harmless where a pipe chunk goes.* Every pipe read (`readTmuxPipeDelta`) goes to
   `processShellIntegrationChunk` with `emitOutput: false` (the 2 s pump, the read after output, the session-list
   sync), so a pipe chunk never reaches the browser or the scrollback. That function feeds three parsers: shell
   markers (carry at most 8 KiB), notification escapes (carry at most 8 KiB) and window titles (carry at most 1 KiB).
   A NUL run is ordinary text to each: no throw, no event, the carry stays within its bound, and a marker after the
   run is still found. The agent output classifier sees zeros as plain output, as it sees any other. Tests in
   `backend/isolated-pipe-log-bound.test.ts`, including a source check that all three pipe calls pass
   `emitOutput: false`. Nothing there needed hardening.
2. *A reader far behind would read zeros for a long time.* At 1 MiB per read every 2 s, a reader 1 GiB behind
   would need more than half an hour of zeros to reach the end, and markers printed after the flood would wait that
   long. This needed a fix: `BrokeredTmuxBackend.readPipeDelta` now moves a reader that is further behind than
   `BROKERED_PIPE_KEEP_BYTES` (8 MiB, equal to `KEEP_BYTES`; a test compares them) to the newest 1 MiB. Only a
   flood puts a reader that far behind, and what it skips is output of that flood; the reader is at the end after
   that read. A reader within the newest 8 MiB reads every byte as before. The writer can add output and punch between
   the reader's `fstat` and its read, so after each read the reader asks `fstat` again on the same descriptor:
   the writer frees only `[0, sizeThen - 8 MiB)` with `sizeThen` no larger than the size seen after the read, so a
   chunk that starts within the newest 8 MiB of that size was never freed before it was read. A chunk that starts
   further back is thrown away and the reader moves to the newest MiB; after two such reads it returns nothing at the
   new offset. Tests in `backend/services/brokered-tmux-backend.test.ts` (a seam, `pipeFs`, lets a test change the
   file between the calls).
3. *A skip is a gap.* The delta says it skipped (`skipped` on `TmuxPipeDelta`), and `readTmuxPipeDeltaOnce` in
   `server.ts` then drops every partial escape carried from the pipe (the shell-marker carry, the notification
   parser's carry and pending kitty notification, the window-title carry), so none is completed by unrelated bytes.
   Test in `backend/brokered-runtime-sync.test.ts`.

Side effect: a terminal attached again after more than 8 MiB of output while detached resumes at the newest MiB
instead of replaying the old output for its markers; the first attach of a log over 8 MiB starts at its end.

## After an upgrade

The running copy of `deckterm-capture` is the one its pane started with; installing the new root helper does not
change a running process. A terminal becomes bounded when its pane's pipe is armed again with the new program: with
the protocol-3 root helper the server arms a pipe only when the pane reports none open, so in practice when the
terminal is closed and a new one opened (or after a reboot, which ends every session). Nothing re-arms the pipe: the
root helper only lets the server toggle it (`pipe-pane -o`), so a re-arm would close the pipe and open a new one in
two separate calls and lose the output between them, and the server cannot tell an old copy from a new one. The
changelog tells administrators to close and reopen long-lived terminals after the root step. The server's skip-ahead
works with the old copy too.

The version check still says to run the root step: `deckterm-capture` is in `INSTALLED_FILES` (root helper) and
`BROKER_INSTALLED_FILES` (server). Its hash changes with this release, so a server with the old copy starts with
the journal warning "the installed launch broker's files differ from this release's copy (deckterm-capture)" and the
Setup doctor's "installed files differ" line, both naming `scripts/broker/install-broker.sh`.

## Limits

- The bound covers the copy `deckterm-capture` makes. The person owns the folder and the file and runs their own tmux
  server, so they can write to the file themselves, or arm another pipe, as they can write anywhere their account may.
  This bounds runaway output, not a person who means to fill a disk; for that, the capture folder belongs on a file
  system with per-person quotas or apart from DeckTerm's database.
- On a file system without hole punching the log is not bounded. tmux sends the program's error output to
  `/dev/null`, so the one line is not seen in production; no doctor line reports it (ext4, xfs, btrfs and tmpfs all
  punch holes).
- The apparent size (`ls -l`) keeps growing; the disk use (`du`) is what is bounded.

## Dropped alternatives

- A new root-helper command that punches as the person's uid through one checked descriptor (protocol 4): more code
  running as root, a new request the service account can make, and the server would still have to choose the offset.
  Not needed, since the writer can do it.
- Truncating or rotating the file: moves every offset, needs the reader to follow, and loses what is written between
  the last read and the cut.
