# The shared reader's cap: a pipe log is read at most 1 MiB at a time

Status: built on branch `fix/shared-reader-cap` (from `c3b5a1f`, after 1.0.0-rc.8). Source: finding 1 of the review of
16 Dec 2026 (one read can take the whole accumulated pipe log into memory). Rulings: the operator's brief of the same
day (no plain cap; a cap with an immediate read-on, a skip for a reader far behind, and no hole read as text).

## Facts before the change

- A tmux terminal's pipe log is a file that tmux `pipe-pane` appends the pane's output to. The server reads it by
  offset for shell-integration markers, notification escapes, the window title and OSC 7501 status reports; a pipe
  chunk is never shown (every pipe read is processed with `emitOutput: false`).
- Readers: the pipe pump every 2 s (`TMUX_PIPE_PUMP_INTERVAL_MS`), one read 200 ms after live output
  (`services/output-pipe-read.ts`) and the session list's runtime sync, one reader at a time per terminal.
- The shared tmux server's reader (`TmuxTerminalBackend.readPipeDelta`) read everything from its offset to the size in
  one call. A live reader normally takes 2 s of output; a reader that comes back with an offset held across a detach
  takes its whole lag: about half the ceiling (8 MiB at the default `DECKTERM_PIPE_LOG_MAX_MB=16`), or without bound on
  a file system that cannot punch holes. Measured: a 7 MiB burst was one read of 7,340,044 bytes (6 ms).
- The trimmer (`services/pipe-log-trim.ts`) frees only below every live reader's offset; an offset held across a
  detach is protected only inside the newest half ceiling and raised past what is freed. A freed range reads as zeros.
- The per-user (brokered) reader already read at most 1 MiB per call and moved a reader more than 8 MiB behind to the
  newest MiB with `skipped: true`; `readTmuxPipeDeltaOnce` in `server.ts` already drops every carry on a skip.

## The rule

1. **Cap.** One read takes at most `PIPE_LOG_READ_CAP_BYTES` = 1 MiB into memory
   (`services/pipe-log-drain.ts`; the brokered reader's `MAX_PIPE_DELTA_BYTES` is now the same constant). A read that
   leaves bytes behind says `more: true`. The cap falls anywhere, so a read stops before a character it would cut
   (`decodeLogBytes`, `completeUtf8Length`) and the next read takes it whole.
2. **Read on at once.** `drainTmuxPipe` in `server.ts` (the one place every pipe read of the shared server and the
   brokered backend goes through) reads, processes the piece, gives the event loop a turn (`setImmediate`) and reads
   again while `more` is set, at most `pipeLogReadsPerDrain(keep, cap)` reads per call: keep / cap + 1, so 9 at the
   default ceiling, at most 16. Why that number: one call takes a reader from the farthest it may be behind (the keep
   distance) to the end; the one read more takes what the others left when a cap fell inside a character (up to 3
   bytes each). Each piece is processed before the next read, so the memory held at one moment stays at one cap; the
   most one call does is 16 MiB of reading and parsing. A reader that still has more after that goes on at the next
   pump or early read and loses nothing.
3. **Skip a reader far behind.** A reader more than the keep distance behind the log's size moves to the newest 1 MiB
   and the delta says `skipped: true`. The keep distance is half the ceiling the server runs with,
   `max(1 MiB, pipeLogKeepBytes(ceiling))` = 8 MiB at the default, from the same function the trimmer uses for a held
   offset and for a log nobody reads. Why: the trimmer keeps exactly that newest half ceiling readable for an offset
   held across a detach, so a held offset inside it is read in full and one further back (which the trimmer may have
   freed, or which has no bound where nothing can be freed) skips; and since a live reader can no longer stay more than
   that far behind, the trimmer, which never frees past a live reader, keeps the disk bound during a flood. A reader
   exactly the keep distance behind is not a flood: it reads every byte. The jump lands on a character boundary: the
   read after it is decoded with `fromArbitraryOffset`, which drops the end of a character that began before it.
4. **Never read a hole.** The trimmer remembers where it freed each log up to (`freedEnd`, set once the punch worked);
   the reader is given it (`pipeLogFreedTo`) and moves an offset below it to it, with `skipped: true`. No reader the
   trimmer counts is ever below it, so this changes nothing for them; it catches a reader the trimmer did not count.
   Before, such a reader decoded the zeros as that many NUL characters, as many as its lag (the parsers take NUL runs
   without harm, `backend/isolated-pipe-log-bound.test.ts`, but they were still megabytes of text).
5. **Honest use unchanged.** A read under the cap returns exactly what it returned before (same chunk, same offset, no
   `skipped`, no `more`); a test compares the two readers on whole logs and logs that end inside a character.

On a skip, `readTmuxPipeDeltaOnce` (`server.ts`, the `if (delta.skipped)` block) starts again: the shell-marker carry
(`shellIntegrationCarry`, `parseShellIntegrationChunk` in `telemetry.ts`), the notification parser
(`notificationParse`, `parseTerminalNotifications`), the window-title parser (`oscTitleParse`, `parseLatestOscTitle`)
and the OSC 7501 parser (`programStatusParse`, `parseProgramStatusReports` in `program-status.ts`). The log decoder
keeps no state between reads (each read is decoded on its own and stops before an unfinished character), so there is
nothing of it to reset.

## Numbers measured

A 7 MiB burst ending in a notification, read by a live reader (scratch script against the real reader, and the test
"a 7 MiB burst's last marker arrives in the first call"):

| Reader | Calls until the last marker | Delay after the first read (2 s pump) | Largest piece in memory |
|---|---|---|---|
| Before (no cap) | 1 | 6 ms | 7,340,044 bytes |
| A plain cap (one read per call) | 7 to 8 | 12 to 14 s | 1 MiB |
| This rule | 1 (7 or 8 reads) | 7 to 14 ms | 1 MiB |

## Tests

`backend/services/shared-pipe-reader.test.ts` (new, in `test:unit`): the numbers; a small read equal to the old reader's;
a 3.5 MiB flood whole and in order in one call, four reads of at most 1 MiB; a 2-, 3- and 4-byte character at every
place across the cap; the 7 MiB burst (cap alone: 7 calls, the rule: 1); the skip on a character boundary, a reader
exactly the keep distance behind read in full, a smaller ceiling's distance; a hole freed by the trimmer near the end
never read; a hole of an earlier run skipped by distance; the server's single read path and its carry reset (a source
check; `brokered-runtime-sync.test.ts` proves the reset end to end through the same function). Changed:
`agent-screen-runner.test.ts` (the pump's `drain`), `isolated-pipe-log-bound.test.ts` (one pipe processing call).

## Fix round after the outside review (16 Dec 2026)

- **A replaced handle took a piece.** `readTmuxPipeDeltaOnce` checked the handle, moved its offset and returned; the
  drain processed the text after its own await, so a continuation queued in between could detach the terminal: the
  old object processed the piece and the new handle resumed past it. Now `drainPipeLog` does the handle check, the
  offset move (`advanceTmuxPipe`, which also drops the carries on a skip) and the processing in one synchronous step
  after the read's await. A failed read still gives nothing and ends the call; an error of the processing still
  reaches the pump.
- **A freed end of an earlier log.** The trimmer's record of where it freed a path survived a log emptied by hand
  (`: > log`: the path stays listed and readable, so nothing dropped the record) and a log removed and made again
  between two trim runs (a pipe re-armed by an attach after the file was removed). The reader then moved every reader of
  the new log to its end until the log outgrew the record, and the trimmer did not free the new log until then. Now a
  record larger than the file's size is of another log: the reader does not use it and the trimmer forgets it (in
  `freedEnd(path, size)` and before each trim). A log shorter than the reader's offset is read from 0 and says
  `skipped` (also when it is empty), so the carries start again.

## Second slice: the per-user reader (16 Dec 2026)

The per-user (brokered) reader (`brokered-tmux-backend.ts` `readPipeDelta`) now says `more` when the spool holds more
than its read took, so `drainTmuxPipe` reads on at once there too; before, a burst was caught up 1 MiB per pump or early
read until the reader skipped at 8 MiB (a notice up to about 14 s late). A brokered read is the service's own guarded read
of the spool (`open` with `O_NOFOLLOW`, `fstat`, `read` through `pipeFs`), with no root helper and no sudo; the root
helper runs only for the questions to the person's tmux server, and those are what `brokered-sync-pace.ts` paces (at
most one per 10 s, and without new output only one refresh a minute), and the pipe is drained before that pace is
asked, so the read is as cheap as the shared one and
gets the same rule and number: `BROKERED_PIPE_READS_PER_DRAIN` = 8 MiB keep over 1 MiB cap, plus one = 9. It uses the
spool's fixed 8 MiB, not half of `DECKTERM_PIPE_LOG_MAX_MB`, which does not apply under isolation. The reader's own inner
rule stays: one call makes at most three reads (one, and up to two that are thrown away because the capture program
freed their start meanwhile) and returns at most one piece; a give-up after two thrown-away reads returns nothing and no
`more`, because reading on at once would race the same flood again. So a drain makes at most 9 calls, at most 27 reads,
and holds one piece at a time. A spool shorter than the offset is read from 0 and says `skipped` (also when empty), as
the shared reader since the fix round.

## What stays open

- The hole check knows only what this process freed. After a restart every reader starts at the end, so only a reader
  that starts at offset 0 (a log that could not be measured at attach) within the keep distance of a log trimmed before
  the restart could still read zeros, at most the keep distance, 1 MiB at a time.
- Measured on file reads; the parsers' time for 7 MiB in a running server was not measured.
