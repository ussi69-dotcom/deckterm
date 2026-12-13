# Terminal clipboard and the resume record (S12b): delivery record

Design, findings and the rules: `docs/plans/2026-12-12-terminal-clipboard-design.md`. Branch
`feature/untrusted-s12b-clipboard`.

## What was built

| Part | Code |
| --- | --- |
| The clipboard rules | `web/terminal-clipboard.js` (new, a classic script in `web/index.html`): `parseOsc52`, `createTerminalCopyGate` (`decide`, `counts`, `forget`), the notice texts, `TERMINAL_COPY_MAX_BYTES` (200 KB), `TERMINAL_COPY_MIN_SPACING_MS` (1 s), `REFUSED_NOTICE_SPACING_MS` (1 min) |
| Where OSC 52 arrives | `web/app.js`: the per-terminal OSC 52 handler passes the terminal id to `ClipboardManager.handleTerminalCopy`, which asks the rules and copies (`copyTerminalText`); `handleOsc52` and `copyToClipboardOsc52` are gone; `handleReconnectLifecycle` marks a replay (`clipboardReplaying`) until xterm.js has parsed it; the side effect `applyProgramCopy` |
| The setting | `web/settings-schema.js`: `terminal.programCopy`, "Let programs copy to the clipboard", Terminal, on by default (the settings window renders it from the schema; the value is stored like every other setting) |
| tmux never answers a read | `backend/services/tmux-terminal-backend.ts` `ensureServerOptions`: `set-option -sq get-clipboard off` |
| The resume record | `backend/services/agent-resume-writes.ts`: intent `ended`, `createAgentResumeRecorder`; `backend/services/foundation-state.ts`: `clearAgentSessionOf`; `backend/server.ts`: every done marker of a primary terminal goes to the agent-done gate, whose verdict calls the task runner's bridge (unchanged) and the recorder |
| Documents | this record and the design; `docs/security-model.md` part 8.3; `web/feature-guide.js` ("Copy from programs" in Help's What's what); the setting's description; the `set-clipboard on` line of `CLAUDE.md`; two `CHANGELOG.md` lines under Security |

No root-helper change, no schema migration, no new route.

## Tests

| File | What it proves |
| --- | --- |
| `web/terminal-clipboard.test.js` (new, in `test:unit`) | 14 tests: a copy from the terminal in view is taken with its notice; from another terminal or a hidden page dropped, counted, one notice per terminal per minute with the try count; a second copy within a second dropped, the next one taken; the 200 KB bound (at it, one byte over, megabytes refused by length, multi-byte text); read requests in six forms never answered, setting on or off, with their notice; the setting off drops everything and only the terminal in view says so; replay dropped silently; empty, malformed and non-UTF-8 copies dropped silently; the terminal's name cleaned; the Copy notice; `forget`; the schema entry; the feature-guide line; app.js wiring (terminal id passed, no other OSC 52 path, replay mark, setting side effect) |
| `backend/services/tmux-server-options.test.ts` (one new test) | On a tmux with `get-clipboard`: DeckTerm's server has it `off`; a pane copies, then asks, and gets no answer while the paste buffer holds the copy. On tmux 3.4 the test only checks that session creation still works |
| `backend/untrusted-output-pace.test.ts` (two new tests) | The recorder with the real gate: forged done markers for the running agent and for another agent keep the record; the done marker after the agent ended clears it (`ended`); a start after the done keeps the new record; a fresh recorder passes the verdict with the agent's name |
| `backend/untrusted-output.test.ts` (one new test) | A real server and terminal: a process named `claude` prints forged done markers and runs 3 s; the record is still there 2 s later; after the real marker it is gone |

How each new test was seen to fail before the change:

- `web/terminal-clipboard.test.js`: first without the module (cannot find `./terminal-clipboard`). With the module but
  the unchanged `web/app.js`, `web/settings-schema.js` and `web/feature-guide.js` (the versions in `HEAD` written back
  for the run, then the new ones restored): 11 pass, 3 fail (the setting, the feature-guide line, the app.js wiring).
- tmux test, against the unchanged backend: failed on `get-clipboard` (`buffer`, expected `off`); a copy of the test
  without that line failed on the reply: the pane got `ESC ] 52 ; c ; Y29waWVkLXNlY3JldA==` (the copied secret) back.
- Recorder tests: failed before the recorder existed (the import). The server test, against the unchanged server:
  failed at the 2 s check (the record was already gone).

## Not proven

- No browser was available: that a real browser writes the clipboard, shows the notices and fires the replay
  callback in the right order is shown only by the pure module's tests and source checks of `web/app.js`. The
  "Copy" fallback when the page has no focus, two windows side by side, a phone, and the settings window's new toggle
  were not seen.
- The tmux behaviour was measured with tmux 3.8 and 3.4 on this host only.
- Per-user isolation (root helper) was not run; its tmux servers still answer a read (design, section 5).

## Round 1: tmux never answers a clipboard read, whatever it can do

| Part | Code |
| --- | --- |
| DeckTerm's own tmux servers | `backend/services/tmux-terminal-backend.ts` `ensureServerOptions`: `get-clipboard off` (quiet), `set-clipboard external`, then `if-shell -F '#{==:#{get-clipboard},off}' 'set-option -s set-clipboard on'` |
| The root helper's servers (isolation) | `scripts/broker/deckterm-broker`: `TMUX_SERVER_OPTIONS` became `TMUX_SERVER_COMMANDS` with the same three commands; protocol stays 3 (no new request; the "files differ" warning asks for the root step) |
| Saying what is lost | `backend/tmux-version.ts`: `askTmuxClipboardRefusal` (asks the program through a throwaway server), `tmuxClipboardFinding` / `tmuxClipboardMessage`; start-up (`backend/server.ts`, `backend/startup-config.ts`), the Setup panel's doctor (`backend/onboarding-doctor.ts`), the command-line doctor (`scripts/doctor.ts`) |
| Test helper | `backend/test-support/osc52-probe.ts`: the copy-then-ask probe and the tmux programs of the machine, sorted by whether they have `get-clipboard` (first tmux on PATH, `/usr/bin/tmux`, `DECKTERM_TEST_TMUX`) |
| Documents | design sections 3 (the known limit), 5 and 6 (measurements, the sequence, the protocol rule); `docs/security-model.md` 8.3; `docs/install-dedicated-server.md` section 7, checklist item 12; `CHANGELOG.md`; `CLAUDE.md` |

Tests and how each was seen to fail before round 1 (the round-0 files written back for one run, then restored):

- `backend/services/tmux-server-options.test.ts`: the tmux-without-`get-clipboard` test failed (`set-clipboard` "on",
  expected "external").
- `backend/broker-protocol-schema.test.ts` with the round-0 helper: `FIXED` failed; the with-option probe failed
  (reply `ESC ] 52 ; c ; Y29waWVkLXNlY3JldA==`); the without-option probe failed ("on", expected "external").
- `scripts/doctor.test.ts`, `backend/startup-config.test.ts`, `backend/tmux-version.test.ts` (panel): each new test
  failed (no line).
- `scripts/isolation-e2e/alice-bob.e2e.test.ts` ("clipboard read under isolation"): CI only, not run here.

Two existing assertions read `set-clipboard` as "on" with the tmux first on PATH
(`backend/services/tmux-server-options.test.ts`, first test; `backend/broker-protocol-schema.test.ts`, "a real tmux
started with that command sequence"). They pass with tmux 3.8 first on PATH and fail with tmux 3.4 first (as on the CI
runners), where DeckTerm now runs `external`. They were not changed (only `FIXED` was allowed); the proposed change
is a patch beside the slice report.

## Round 2: a tmux server that is already running

The fix takes effect on a running instance at the service's next start, without ending any session: start-up applies
the option sequence to DeckTerm's own tmux server when it is already running
(`TmuxTerminalBackend.applyServerOptionsIfRunning`, called in `backend/server.ts` beside the session recovery, also
with no recovered session; bounded, it starts no server and logs one line when tmux does not answer). Under per-user
isolation a person's tmux server keeps its old setting until it stops. Tests (`backend/services/tmux-server-options.test.ts`):
a server started with tmux's own defaults plus `set-clipboard on` gets `get-clipboard off` (or `set-clipboard
external` on a tmux without the option), keeps its session and answers no read; with no server the method starts
none and returns `no_server`. Seen to fail with the call left out ("buffer" for "off"; "on" for "external").

## Round 3: after the outside review

- **Options when something goes wrong (point 1).** The three clipboard commands come first in
  `TMUX_SERVER_OPTION_COMMANDS` (`backend/services/tmux-terminal-backend.ts`, now exported) and in the root helper's
  `TMUX_SERVER_COMMANDS`; `FIXED` in `backend/broker-protocol-schema.test.ts` follows. `ensureServerOptions` reads
  the exit code: one error line until the options are next applied, the terminal still created.
  `retryServerOptions` tries a failed start-up application again every 30 s, at most 10 times, and stops early when it
  or a terminal's creation applied the options or no server runs; one line at the end. `backend/server.ts` starts it
  in the background when the start-up application got no answer or a refusal.
- **Replay numbers (point 2).** `beginReplay` / `endReplay` in `web/terminal-clipboard.js`; `web/app.js` numbers
  each replay and its "ready" callback clears only its own.
- **The resume recorder (point 3).** Per agent, the number of starts seen when its done marker arrived; a verdict
  clears only when no start came since.
- **Size and rate before decoding (point 7).** `decodedSize` from the length and the padding; the one-a-second check
  before decoding; the decoded bytes are still checked.
- **Limit (point 4, rejected):** written in the design note (check 1) and `docs/security-model.md` 8.3.

## After the re-check (branch `fix/s12b-recheck`)

The one re-check of the P1 points called point 2 closed, found no new P1, and left two interleavings open. Both are
closed here; point 4 stays rejected, with one more reason in the design note.

- **A failed question is not "no server" (point 1).** `applyServerOptionsIfRunning` took every failed
  `list-sessions` for "no server", so a question that failed for another reason while an old server ran ended the
  retry before it began. Now "no server" needs proof: the socket file is missing, or tmux's own words about a stale
  socket (`isTmuxNoServerError`). Anything else is "failed" and is tried again.
- **The number travels with the check (point 3).** A second done marker of the SAME agent, printed while the first
  check still read the process list, overwrote the recorder's per-agent note, and the late verdict then cleared the
  record of the agent started again. The per-agent note is gone: `output()` returns a number for each done marker,
  `edge()` of the agent-done gate takes it, a round answers the newest edge that waited when it began, and
  `forward` hands the number back to `agentEnded`. `server.ts` lets the recorder read a read's markers before the
  gate gets its done edges.

Tests, each seen to fail first: the failed question with the socket there (expected "failed", got "no_server"); the
same-agent sequence through the real gate, run against the old calls first (the record was cleared). Added as guards:
"no server" with proof still says so; a short run whose start and done arrive in one read is still cleared; the gate
hands each verdict the number of the newest edge that waited when its round began.

This small change had its own review (one point, P2, taken): only "no such file" proves the socket missing; a socket
path that cannot be read proves nothing and the question stays a failure. Its test (a link to itself) failed first.

Tests, each seen to fail first: the order (export missing, then `FIXED` "toEqual" failed on the old order); the
retry tests (no such method); the once-only error line (no line before); the replay numbers (no such export); the
recorder sequence "A ends, A starts again, B done, late verdict about A" (the record was cleared before); size and
rate before decoding (`atob` called 1 and 5 times before, 0 after).
