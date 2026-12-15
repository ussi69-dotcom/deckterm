# Terminal clipboard and the resume record (S12b): design

Audit row S12 (`docs/security-model.md`, part 8.3) treats what a program prints into a terminal as untrusted input.
This slice closes the two things S12 left: a program's copy to the clipboard (the OSC 52 escape sequence), and the
one-tap resume record (the row that lets DeckTerm offer "resume this agent" after a crash), which a printed "agent is
done" marker could clear.

Words used here:

- **OSC 52**: the escape sequence `ESC ] 52 ; <selection> ; <text in base64> BEL` by which a program asks the terminal
  to put text on the clipboard. With `?` in place of the text it asks the terminal to send the clipboard's content
  back to the program: a **read request**.
- **tmux paste buffer**: tmux's own copy store. With `set-clipboard on`, every OSC 52 copy made in any pane of a tmux
  server lands there too.
- **Agent-done gate** (`backend/services/agent-done-gate.ts`, from S12): before an "agent is done" marker acts, the
  server looks at the terminal's process list and passes the marker on only when no process of that agent runs.
- **Resume record**: the row in `terminal_agent_sessions` that names the agent alive in a session (slice S3).

## 1. What was true before this slice

### The clipboard

- **Where OSC 52 arrives.** `web/app.js` `createXtermInstance(id)` (line 17663, called for a new terminal at 16673 and
  on reconnect at 18740) registered `terminal.parser.registerOscHandler(52, …)` (17723-17729), which called
  `ClipboardManager.handleOsc52(data)` (2988-3011). xterm.js itself does nothing with OSC 52: the clipboard add-on is
  not loaded (it is not in `web/vendor/`) and `web/vendor/xterm.min.js` has no clipboard code.
- **What it accepted.** Writes only. `handleOsc52` split `c;<base64>`, decoded it (`atob` + UTF-8) and called
  `copyToClipboardOsc52` (3014-3027): `navigator.clipboard.writeText`, the clipboard history, a "Clipboard updated by
  terminal" notice (debounced to one per 2 s, so a quick second copy had none), or "Click to copy" when the browser
  refused. A read request (`c;?`) made `atob("?")` throw, so the page answered nothing. An empty text (`c;`) wrote an
  empty string: it cleared the clipboard.
- **Which terminals.** Every terminal open in the page, in view or not, and output replayed after a reconnect: on the
  raw backend the server keeps raw output, escapes included (`backend/server.ts` `appendScrollback`, 7293), and sends
  it again when a page reconnects (`replay-start`, 18948-18955), so an old copy was made again.
- **Bounds.** 200 KB of text (`maxItemSize`, 2914 and 3001); a larger copy offered the program's text as a file
  download. No rate limit, no focus check, no setting.
- **The read defect (the first defect).** DeckTerm's tmux runs with `set-clipboard on`
  (`backend/services/tmux-terminal-backend.ts` 971-999; for per-user servers `scripts/broker/deckterm-broker`
  `TMUX_SERVER_OPTIONS`, 657-663). With it, **tmux itself answers a read request** with its newest paste buffer:
  tmux 3.8's `get-clipboard` option defaults to `buffer` (tmux(1): "if buffer, tmux responds with the newest paste
  buffer"), and tmux 3.4 has no such option and answers as well. Measured on this host with a private tmux server: a
  pane printed a copy of `secret-from-A`, then a read request, and got `ESC ] 52 ; c ; c2VjcmV0LWZyb20tQQ==` back, on
  3.8 and on 3.4. The paste buffers belong to the whole tmux server, so a program can read what another terminal of
  the same tmux server copied. A program that runs on that machine as the same account could already read the buffers
  with `tmux show-buffer`; the new reach is a program **behind** the terminal that has no such access: a shell on
  another machine over `ssh`, a container, a program reading a file of escape codes. The browser clipboard itself
  was never readable.

### The resume record

- **Who writes it.** `backend/server.ts` `recordAgentResumeEvents` (1288-1312), called for every parsed chunk (1267),
  through `createAgentResumeWriter` and `queueAgentResumeEvents` (`backend/services/agent-resume-writes.ts`, 24-72):
  the agent start marker records the agent (`recordAgentSession`).
- **Who clears it.** The same function: the agent-done marker became a "done" write that called
  `clearAgentSession` (`backend/services/foundation-state.ts` 1723-1728) at once. The person's own close
  (`forgetAgentResumeOnUserClose`, 1355-1361) clears it too, which is not a marker and stays.
- **On which signals.** The markers `agent;<name>;start` and `agent;<name>;done` parsed from the output
  (`backend/telemetry.ts`). The agent-done gate (1036-1040, fed at 1260-1262) stood only in front of the task
  runner. So any program could print the done marker while the agent ran and remove the record: after a crash the
  session would offer no Resume. A done marker for another agent (`agent;codex;done` while Claude runs) did the same.

## 2. Clipboard rules

All in one pure module, `web/terminal-clipboard.js` (no DOM, no clipboard; tested by `web/terminal-clipboard.test.js`).
`ClipboardManager.handleTerminalCopy(terminalId, data)` in `web/app.js` asks it and acts on the answer. The OSC 52
handler, registered once per terminal, passes the terminal's id and returns `true` (handled), so nothing else in the
page sees the sequence; nothing in this path ever writes to a terminal.

The checks, in this order (the first that fails decides):

1. **Replay.** Output replayed after a reconnect is old output: dropped, silently. The page marks a terminal at the
   server's `replay-start` and clears the mark at `ready` through the callback of an empty `terminal.write`, which
   xterm.js runs only after everything written before it (the replay) has been parsed. Each replay gets a number on
   the terminal's record (`beginReplay` / `endReplay`, round 3): a callback clears the mark only when no newer
   replay started meanwhile.
   *Limit (review point 4, accepted as it is):* a replay that ends inside an OSC 52 sequence can be completed by live
   output after the mark is down. The end of that sequence is then printed now by the program the person is looking
   at, so it is a copy by that program under every other rule here (the terminal in view, the size, one a second,
   the notice); that program could print the whole sequence now anyway, and xterm.js has no public call to cancel a
   sequence in flight. The re-check added that the program which wrote the unfinished sequence may have ended, and a
   later byte of another program (the shell's prompt) then ends it. That is equally so in a page that never lost its
   connection: the copy is made for the first time when the sequence ends, by output that arrives now, in the
   terminal in view, under the size, the rate and the notice. A replay adds nothing to it: had the sequence ended
   before, its end would be inside the replay and the mark would drop it. And only the raw backend replays bytes at
   all; the tmux backend replays a screen capture.
2. **Read request.** Any `?` in the text part (base64 never has one) makes it a read request. It is never answered,
   whatever the setting: the module returns no text for it, and app.js has no code that answers. tmux is told not to
   answer either, by what the running tmux can do (section 6): `get-clipboard off` with `set-clipboard on` where
   tmux has that option, `set-clipboard external` where it has not.
3. **The setting.** `terminal.programCopy`, "Let programs copy to the clipboard", Settings, Terminal, default **on**
   (as before). Off: every copy is dropped. What a person loses with it off: a copy made in a tmux running inside a
   DeckTerm terminal, in vim or another program over `ssh`, or by a tool that copies by itself, stays in that program
   and never reaches the browser; copying a selection in DeckTerm itself (mouse, Copy button, "Copy on select") is not
   affected.
4. **The terminal in view.** Taken only from the terminal the person is looking at: the active terminal of a page
   whose `document.visibilityState` is `visible` (`getActiveVisibleTerminalId`). From any other terminal, or while
   the page is hidden, it is dropped.
5. **Form.** A selection field other than `c p q s 0-7` (or none), text that is not base64, or bytes that are not UTF-8:
   dropped, silently. Every selection name goes to the one clipboard the page has.
6. **Size.** At most **200 KB (204,800 bytes) of decoded text**: the cap DeckTerm's clipboard history already keeps
   per entry. It holds thousands of lines (a copy from a tmux inside a terminal is far smaller), and it stops a
   program from pushing megabytes into the clipboard or making the page decode them: the decoded size is computed
   from the base64 length and its padding, and a copy over the bound is refused before anything is decoded (round 3:
   273,068 characters without padding are 204,801 bytes and are refused undecoded); the decoded bytes are checked
   again after decoding. (tmux itself forwards at most its `input-buffer-size`,
   1 MiB by default.) The old offer to download an oversized copy as a file is gone: it handed the program's text to
   the person as a file.
7. **Empty.** An empty text is dropped: a program cannot clear the clipboard.
8. **Rate.** At most one taken copy a second per terminal; a dropped copy does not move the second on. Checked right
   after the size, before decoding (round 3), so a flood of large copies inside the closed second costs no decoding;
   the empty and the malformed checks (5 and 7) therefore come after it in the code.

### Notices (through the toast service)

- **Taken:** one notice under the clipboard's own key `clipboard`, so a new one replaces the last instead of
  stacking, shown for every taken copy (not debounced: copies are already at most one a second):
  "Terminal “proj” copied 1,234 characters to your clipboard". The name is the terminal's folder as its tab shows it,
  with control and direction characters removed and at most 40 characters. When the browser refuses the write (the
  page did not have the focus): "Terminal “proj” wants to copy 1,234 characters: press Copy to take it", with a Copy
  button.
- **Dropped:** at most one quiet notice (kind info, 4 s, key `clipboard-refused`) **per terminal per minute**:
  - from a terminal not in view: "Terminal “proj” tried to copy to your clipboard. Only the terminal you are looking at
    may copy. Nothing was copied (3 tries)." (the count when more than one try since the last notice);
  - a read request, from any terminal: "Terminal “proj” asked to read your clipboard. DeckTerm never answers that: the
    program got nothing.";
  - setting off, only for the terminal in view: "Copying from programs is turned off. Terminal “proj” tried to copy.
    Turn it on in Settings, Terminal.";
  - too large: "Terminal “proj” tried to copy more than 200 KB. Nothing was copied. A program may copy at most 200 KB at
    a time.";
  - too fast: "Terminal “proj” copies more than once a second. This copy was not taken. Wait a second and copy again."
  - a replay, a malformed or an empty copy says nothing;
  - the same text again inside the second says nothing either (added 14 December 2026): a program in a tmux prints its
    own sequence and tmux prints one for its buffer, so one selection arrived twice and the second, already on the
    clipboard, was refused as "too fast" with the notice. It is counted as `repeat`. Another text inside the second is
    still refused with the notice.
- **Counted:** the gate counts taken copies and each reason for a drop (`counts()`), for tests and for a later look in
  the browser console (`terminalManager.clipboardManager.terminalCopyGate.counts()`).

### Hunting the rules for a way around them

- *A copy from a background terminal, made again later.* Raw-backend replay is the one path where old output arrives
  as new; it is dropped while the replay mark is up (check 1). The tmux backend replays a screen capture, which holds
  no OSC 52.
- *A read through tmux.* Closed on every tmux, DeckTerm's own servers and the root helper's alike (section 6): a tmux
  with `get-clipboard` runs with it off, a tmux without it runs with `set-clipboard external`. Measured on tmux 3.8
  and 3.4 (section 6).
- *A read through the page.* No code path answers; a read is dropped before the setting is even looked at.
- *Another clipboard escape.* xterm.js has no other clipboard sequence; DeckTerm registers only OSC 52.
- *A linked view* (two terminals on one tmux session) gets the copy twice; only the one in view takes it.
- *Two visible pages* (two windows side by side) each have a terminal in view; the browser writes the clipboard only
  for the window that has the focus, the other gets the Copy notice.
- *What stays allowed on purpose:* a program in the terminal the person is looking at can replace the clipboard once a
  second, with a notice each time. That is what copying from a tmux inside a terminal needs; the setting turns it off.

## 3. The resume record

The agent-done marker no longer clears the record by itself. The same agent-done gate S12 put in front of the task
runner now decides for the record too; no second gate, and the task runner's side is unchanged (its bridge is called
from the same verdict exactly as before).

- `createAgentResumeRecorder(writer)` (`backend/services/agent-resume-writes.ts`): `output(events)` hands the agent
  starts of a read to the existing writer (one write at a time, the newest only) and only notes a done marker;
  `agentEnded(name)` is the gate's verdict and becomes an `ended` write, unless an agent start came after the last
  done marker of that agent (that newer agent's record stays) or the recorded agent has another name. The recorder
  numbers each done marker (how many agent starts it had seen before it), the gate carries that number with the check
  and hands it back with its verdict, and the verdict clears only when no start came after the marker it answers
  (round 3 and its re-check). So neither a done marker for agent B nor a later done marker for A itself, forged and
  printed while the first check still reads the process list, can make a late verdict about an earlier end of A clear
  the record of A started again: a marker that arrives during a check waits for the next check with its own number.
- In `server.ts` every agent-done marker of a session's primary terminal goes to the gate (before, only while a task
  runner bridge was set; it always is in a running server), and the gate's `forward` calls the bridge as before and
  then `term.agentResumeRecorder.agentEnded(name)`.
- The `ended` write runs `clearAgentSessionOf(db, id, name)`: a DELETE that matches the agent's name too, so a verdict
  about one agent never removes another agent's record, also after a restart of the server, when the recorder knows
  no start yet.
- A marker while the agent still runs changes nothing: the gate looks twice (a second apart) and drops it. A process
  list that cannot be read also drops it: the record stays, and the worst case is a Resume offer for an agent that had
  in fact ended (the person can ignore it).
- **A known limit, in the safe direction.** When the gate drops a real end (a helper process of the agent outlives both
  looks, a second apart, or the process list cannot be read), the record stays. If the session later dies (a crash, a
  reboot), the page can then offer to resume an agent that had already finished. That is the safe direction: the
  person sees an offer they can ignore; the opposite error, a record removed while the agent runs, would lose a
  Resume the person needs.

What this does not change: the agent **start** marker is still a claim that records (as decided in S3); a program can
still print a start for another agent and then a done for it, and so replace and then clear the record. The record is
only an offer the person taps, and the resume route checks every stored value again.

## 4. Tests

- `web/terminal-clipboard.test.js` (new): taken copy and its notice; unfocused and hidden-page copies dropped, counted,
  one notice per terminal per minute with the try count; two copies within a second; the size bound (at the bound,
  one byte over, megabytes refused by length, three-byte characters); read requests in every form, with the setting
  on and off; the setting off; replay; empty, malformed and non-UTF-8 copies; the cleaned name; the Copy notice; the
  setting's schema entry; the feature-guide line; and source checks that app.js passes the terminal id, keeps no other
  OSC 52 path, marks the replay and applies the setting.
- `backend/services/tmux-server-options.test.ts` (three new tests, round 1): DeckTerm's options on each real tmux
  program of the machine, sorted by what it can do; a pane copies and then asks: no answer on either, the copy kept
  only where tmux can refuse the read; and `askTmuxClipboardRefusal` tells the programs apart. A test whose kind of
  tmux is missing is skipped and its title says so.
- `backend/broker-protocol-schema.test.ts` (round 1): the exact command list (`FIXED`) and the same probe on the
  root helper's own command sequence, on each real tmux program.
- `backend/tmux-version.test.ts`, `backend/startup-config.test.ts`, `scripts/doctor.test.ts` (round 1): the answer
  that decides, the warning text, the start-up line and both doctors' lines, with stand-in tmux programs.
- `scripts/isolation-e2e/alice-bob.e2e.test.ts` (round 1, CI only): alice copies in one terminal, a program in her
  second terminal asks and gets nothing, bob's server holds no trace of the copy.
- `backend/untrusted-output-pace.test.ts` (two new tests): the recorder with the real gate keeps the record under a
  forged done marker for the agent and for another agent, and clears it after the real end; a start after the done
  keeps the new record; after a restart the verdict carries the agent's name.
- `backend/untrusted-output.test.ts` (one new test): a real server and a real terminal, a process named `claude` that
  prints forged done markers and runs on: the record stays; after it ends and the shell prints the real marker, the
  record goes.

## 5. Left open

Nothing of the read. The decisions of section 5 of the first round were taken in round 1 (section 6): the root
helper's servers follow the same rule, and a tmux without `get-clipboard` runs with `set-clipboard external`
instead of answering reads.

## 6. Round 1: decided by what the tmux can do

**Measured** on this machine, each on a private socket with a fresh server, an attached client (`script`, so that a
forwarded copy shows), and a pane that copies `secret-from-A` and then sends `ESC ] 52 ; c ; ?`:

| tmux, options | answer to the read | paste buffer | copy forwarded to the client |
| --- | --- | --- | --- |
| 3.4, `set-clipboard on` | `ESC ] 52 ; ; c2VjcmV0LWZyb20tQQ==` (the secret) | the secret | yes |
| 3.4, `set-clipboard external` | none | none | no |
| 3.4, `set-clipboard off` | none | none | no |
| 3.4, `get-clipboard` | "invalid option: get-clipboard" | | |
| 3.8, `set-clipboard on` + `get-clipboard off` | none | the secret | yes |
| 3.8, `set-clipboard external` | none | none | no |
| 3.4, DeckTerm's sequence below | none | none | no (`set-clipboard` ends `external`) |
| 3.8, DeckTerm's sequence below | none | the secret | yes (`set-clipboard` ends `on`) |

`external` is the value under which tmux 3.4 neither answers a read nor takes a program's write (it is also tmux's
default; tmux's own copy-mode copies still go to the outer terminal).

**The sequence**, the same for DeckTerm's own servers (`TmuxTerminalBackend.ensureServerOptions`) and the root
helper's (`TMUX_SERVER_COMMANDS` in `scripts/broker/deckterm-broker`), in one tmux invocation:

```
set-option -sq get-clipboard off
set-option -s set-clipboard external
if-shell -F '#{==:#{get-clipboard},off}' 'set-option -s set-clipboard on'
```

`if-shell -F` reads a tmux format and runs no shell; on a tmux without the option `#{get-clipboard}` is empty, so
`set-clipboard` stays `external`. Safe by default: `on` only when this tmux reports `get-clipboard off`. No version
number is parsed anywhere. These three come first in the sequence (round 3): tmux ends a sequence at the first command
that fails, so none of the other options can keep them from running. Both paths read the exit code:
`ensureServerOptions` logs one error line until the options are next applied and still creates the terminal (a server
DeckTerm started itself has tmux's own `set-clipboard external`); a start-up application that got no answer or a
refusal is tried again in the background every 30 s, at most 10 times, and stops once it, or a terminal's creation,
applied the options (`retryServerOptions`), with one log line at the end. The question whether a server runs
(`list-sessions`) counts as "no server" only with proof that nobody listens: the socket file is missing, or tmux says
so in its own words about a stale socket. Any other failed answer is a failure and is tried again in the same way
(the re-check), so a server that runs is never taken for none.

**Saying what is lost.** `askTmuxClipboardRefusal` (`backend/tmux-version.ts`) asks the tmux program, never
DeckTerm's own server: a throwaway server on a private socket in a new temporary folder runs `start-server ;
show-options -s get-clipboard` and, having no session, exits by itself; the folder is removed. "invalid option" means
the tmux cannot refuse a read. Then start-up logs one warning (setting `PATH`), and the Setup panel's doctor and the
command-line doctor each print one line: a copy made in a tmux (or vim, or over ssh) inside a DeckTerm terminal no
longer reaches the browser; to get it back, build a newer tmux without root with `scripts/build-tmux.sh` and put it
first on the service's PATH.

**The root helper.** Its protocol number stays 3. Per the handshake rule (`docs/plans/2026-12-12-isolation-survives-restart-design.md`, 5.2; `decideBrokerCompatibility` in `backend/services/broker-client.ts`) the protocol counts the
requests a server may send; this change adds none and changes no answer, so an older server works with the new helper
and the other way round. A helper whose files differ from the release's own copy is the existing "files differ"
warning (a log line, an audit row and a doctor line), which tells the administrator to run the root step again; the
install guide's isolation checklist (item 12) says so. A person's tmux server already running keeps its old settings
until it stops.

**When it takes effect on a running instance (round 2).** DeckTerm's own tmux server outlives a restart of the service,
so the start-up path (`backend/server.ts`, beside the session recovery) applies the sequence to that server when it is
already running (`TmuxTerminalBackend.applyServerOptionsIfRunning`, bounded, never starting a server): the fix takes
effect at the service's next start, without ending any session. Under per-user isolation a person's tmux server keeps
its old setting until it stops (suspend and reactivate the link, or a restart of the machine).
