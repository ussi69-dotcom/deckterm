# Isolated pipe log bound (S11b): delivery record

Design, numbers and invariants: `docs/plans/2026-12-12-isolated-pipe-log-bound-design.md`. Branch
`feature/limits-s11b-isolated-trim`.

## What was built

| Part | Code |
| --- | --- |
| The writer bounds its own log | `scripts/broker/deckterm-capture`: constants `TRIM_ABOVE_BYTES` (16 MiB), `KEEP_BYTES` (8 MiB), `CHECK_EVERY_BYTES` (1 MiB); `_fallocate` (C library through `ctypes`, loaded on first use); `_Bound`, called after each write on the checked descriptor |
| The reader skips a hole | `backend/services/brokered-tmux-backend.ts`: `BROKERED_PIPE_KEEP_BYTES`; `readPipeDelta` moves a reader further behind than that to the newest 1 MiB |
| Documents | the isolation paragraph of `docs/plans/2026-12-12-runaway-limits-design.md` and the "Not proven" line of its delivery record; `docs/security-model.md` §9.9; the `DECKTERM_PIPE_LOG_MAX_MB` rows in `README.md` and `docs/operations-guide.md`; `CHANGELOG.md`; the comment on `trimTmuxPipeLogs` in `backend/server.ts` |

No new root-helper command, no protocol change, no new setting. `deckterm-capture` stays in the installed-file hash
list, so a server with the old copy warns that the root helper's files differ.

## Tests

| File | What it proves |
| --- | --- |
| `backend/isolated-pipe-log-bound.test.ts` (new, in `test:unit`) | The program from this tree, loaded with `SourceFileLoader` and its capture root pointed at a temporary folder (a module variable set by the test driver, no change to the program): a 64 MiB flood and a second 32 MiB run keep the apparent size exact (64, then 96 MiB), at most 18 MiB allocated, zeros at offset 0 and the newest 8 MiB byte for byte; punches only on the `pipe.log` descriptor opened after the folder, with `PUNCH_HOLE | KEEP_SIZE` on whole blocks; "not supported" costs one line and one call, every byte copied; a refusal (`EPERM`) costs one line and is tried again; a 4 MiB log is never touched; the numbers, and the reader's constant equals the writer's. A 1 MiB NUL run after an open marker, notification or title: no event, carry within its bound, a marker after the run still found; every pipe read in `server.ts` passes `emitOutput: false` |
| `backend/services/brokered-tmux-backend.test.ts` (two tests) | A sparse log (12 MiB hole, 8 MiB output): a reader at 0, 4 KiB or 11 MiB gets the newest 1 MiB, no NUL, ends at the file's end; a reader exactly 8 MiB behind reads every byte |
| `scripts/isolation-e2e/alice-bob.e2e.test.ts` ("isolated pipe log bound") | CI only, with the root helper installed fresh: alice prints 48 MiB; her log grows by at least that, at most 18 MiB allocated; she still answers; a notification printed after the flood reaches the session list; bob's log keeps its size and allocation |

How each new test was seen to fail before the change:

- Capture tests, run against the unchanged program: the flood test failed on the allocated size (67108864, expected at
  most 18874368); the descriptor, "not supported" and refusal tests failed with no `fallocate` call made (0); the
  constants test failed (no constants). The 4 MiB test passed before, as a guard that small logs stay untouched.
- Reader test, run against the unchanged `readPipeDelta`: failed (the chunk was 1 MiB of zeros, offset 1 MiB, not
  the file's end). The "within the newest part" test passed before, as a guard.
- NUL-run and source-check tests passed before: they prove nothing there needed hardening.
- The end-to-end case was not run here (the root helper on this host is an old protocol-1 test fixture).

## Not proven

- The end-to-end case runs only in CI, on a throwaway machine.
- Hole punching was exercised on ext4 only; "not supported" was simulated by replacing `_fallocate` in the test.
- A capture process started before the upgrade keeps the old code until its terminal is closed (design, "After an
  upgrade"); nothing re-arms it.
- A person can still fill the disk on purpose by writing their own log directly (design, "Limits").

## Fix round 1 (outside review)

- `readPipeDelta` checks the descriptor's size again after each read; a chunk that may hold bytes freed during the
  read is thrown away (twice at most). Seam for tests: `pipeFs` in `BrokeredTmuxBackendOptions`.
- `TmuxPipeDelta.skipped`; `readTmuxPipeDeltaOnce` drops the pipe's partial escapes after a skip.
- Tests: three in `backend/services/brokered-tmux-backend.test.ts` (a race freeing the head between fstat and read;
  a writer outrunning every read; `skipped` set only on a skip), one in `backend/brokered-runtime-sync.test.ts` (a
  split marker and notification join without a skip and are dropped after one).
