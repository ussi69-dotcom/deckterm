# Agent-reported status (OSC 7501), screen rules as the fallback: design

Date: 12 December 2026. Delivery record: `2026-12-12-agent-reported-status.md`.

## What this is

DeckTerm shows for every terminal whether its agent (Claude Code or Codex) is **working**,
**waiting for the person** ("blocked", shown as "Needs you") or **idle**. Until now that came only
from *screen rules*: text patterns over the visible screen and the window title
(`backend/agent-screen-rules.ts`, `backend/agent-rules/*.toml`), fed into the state machine in
`backend/agent-status.ts`. Every agent release can change its screen, so the rules go stale.

Agents now say it themselves with an invisible terminal code, **OSC 7501**, the "Program Status
Protocol" (revision 0.4 of 10 October 2026:
<https://control-codes.page/proposals/osc-7501/>,
<https://www.superlogical.com/rex/docs/build/program-status>). A report looks like

```
ESC ] 7501 ; state=blocked:app=codex:kind=permission ESC \
```

Fields are `key=value` pairs joined by `:`; the sequence ends with ST (`ESC \`) or BEL. The
states are `idle`, `working`, `blocked` (with a `kind`: `permission`, `question` or `auth`),
`done`, `error`, and `clear`, which is not a state but removes reports. A report may carry an
`id` (a `/`-separated path), so a terminal can hold several reports at once ("records"); one
without an `id` is the *root* record. `clear` with an `id` removes that record and the ones
below it; a bare `clear` (or an empty `id`) removes them all, and is what a program sends when
it leaves.

This slice reads that report as the **main source** of the status and keeps the screen rules as
the **fallback**. Codex 0.177.1 sends reports on its own; Claude Code sends them only after the
terminal answers its probe `ESC ] 7501 ; ? ST`, and tmux 3.8 does not answer, so Claude stays on
the screen rules.

## Where the report is read

tmux does not pass the code to the browser. The server reads it from the same raw source as the
notification escapes and the window title: the pipe log of a tmux terminal (`pipe-pane`), the
live stream of a raw terminal (`processTerminalNotifications` in `backend/server.ts`). Isolated
terminals read the same log through `BrokeredTmuxBackend`. The parser
(`backend/program-status.ts`) is chunk-safe and bounded:

- a sequence may be split across reads: the unfinished tail is carried to the next read, at most
  4096 characters (the specification's cap for a whole sequence); a longer or unterminated
  sequence is dropped, never buffered further;
- the body follows the specification: unknown keys and malformed pairs are skipped, a repeated
  key takes its last value, an unknown `state` or a bad `id` drops the whole report, an `app`
  or `kind` outside its set counts as absent, and the probe (a body starting with `?`) is
  ignored;
- `msg` and `title` (base64 text) are **checked and dropped**: a report whose `msg` or
  `title` breaks the size limits, is not base64 or decodes to a control character is dropped
  whole, as the specification says, and the decoded text is never kept;
- the carry is reset wherever the window-title carry is reset: when a terminal is created (or
  taken over from a detached handle, which hands its carry on) and when a pipe read skipped
  ahead over output it did not read (limits S11b).

**The probe is never answered.** An answer would be typed into the terminal's input on the word
of printed text.

## What is trusted and what is not

Any program in the terminal can print the code (`cat` of a file is enough), so a report is the
program's *claim*, exactly like screen text, the window title or a notification
(`docs/security-model.md` part 8.3). A report may:

- change the status badge of its own terminal, and
- raise the same attention mark and the same push a screen rule could raise (needs-input once
  per blocked episode, done after at least 15 s of work), with the same fixed push text.

It never types, never resumes, never ends a session or a task step. The "agent is done" gate of
S12 (`backend/services/agent-done-gate.ts`) is fed only by DeckTerm's own shell marker and the
process list; a reported `done` or `idle` does not reach it. `msg` and `id` are shown nowhere.

A report counts only when all of these hold:

1. DeckTerm itself sees an agent running in that terminal (`record.agentName`, from the shell
   marker or the process poll);
2. that agent is on the closed list of agents that report without being asked;
3. the report's `app` (or, for a record without one, the `app` of its nearest ancestor record)
   names that agent.

The list and the mapping of names (`AGENT_REPORT_APPS` in `backend/agent-status.ts`):

| DeckTerm agent name | OSC 7501 `app` | Reports without the probe |
|---|---|---|
| `codex` | `codex` | yes (Codex 0.163.0 and later) |
| `claude` | none | no: Claude Code reports only after the probe, which tmux 3.8 does not answer, so a report saying `app=claude` is not from Claude and is dropped |

A `clear` carries no `app` (a bare one never does). One without an `app`, or with the agent's own
name, is accepted in a terminal where rule 1 and 2 hold, because it can only take reports away,
and that hands the terminal back to the screen rules. A `clear` that names another program is that
program's: its reports are not read, so its `clear` removes nothing (the slice's review). An `id`
outside the value character set drops the report whole; skipping only that pair would turn a
`clear` for one record into "remove everything".

## The state machine

Mapping of a reported state to the shown status (there is no fourth status in this slice):

| Reported | Shown | Effects on the edge |
|---|---|---|
| `working` | working | none (a nudge for open pages) |
| `blocked` | blocked | needs-input attention, one push per blocked episode (10 s guard) |
| `idle` | idle | after working or blocked: done attention, the "agent" push only after 15 s of work in the turn |
| `done` | idle | the same as `idle` |
| `error` | idle | the same as `idle`; the record and the payload keep `error`, and the tooltip says "the agent reported an error" |

The page already has an "Error" row (an idle agent with an unseen *error* attention, look slice
8), but a screen rule never raises an error attention, and a report may raise only what a screen
rule could. A real error status is a follow-up.

### Which reports are in force

The terminal keeps the reports of the current agent run as a list, newest last, at most 64
(the specification's minimum; the oldest goes first). A report replaces the record with its
`id`; `clear` removes as described above. **The newest record still in force decides** what the
report says. So when an agent leaves a report behind and never clears it (a stray `blocked` with
an `id`), its next report replaces it as the newest.

### Priority over the screen rules

Before the first report of an agent run, everything is as before (Claude, operator sessions,
old Codex). Once a report is in force, it decides between working and idle, and the screen
rules' working and idle verdicts are ignored. A report commits at once: no 3 s start grace, no
700 ms working-to-idle hold.

**A report can raise "needs you", it can never silence it.** The screen capture and the screen
rules keep running for a terminal whose status is reported. A screen-rule *blocked* still wins
over a reported working or idle, with its badge, its attention and its one push per episode.
The table (report in force × latest screen verdict):

| Report in force | Screen verdict | Shown | Why |
|---|---|---|---|
| none | any | the screen rules, as before | fallback |
| working | working, idle, no match | working | the report decides between working and idle |
| idle, done, error | working, idle, no match | idle | the same |
| blocked | any | blocked, with the report as the source and its kind kept, also when a screen rule reads blocked too | the agent says it waits for the person |
| working, idle, done, error | blocked | blocked (screen rule) | a report never hides a prompt on the screen |
| any | skip or unknown | unchanged | as before: no verdict keeps the last one |

- **What ends a blocked that only the screen saw:** the screen's next verdict that is not blocked
  (any working, idle or no-match rule). Then the report decides again; from blocked to a reported
  idle that is the usual blocked-to-idle edge (done attention that replaces the needs-input).
  A new report does not end it: a printed `state=working` cannot hide a prompt.
- **When the screen flickers** (blocked, not blocked, blocked within a few seconds), it is the
  same as today: each blocked is an episode with its needs-input attention, and the push of the
  second one is held back by the 10 s input-push guard and the push pace.
- **A reported blocked that gets stuck** (the agent printed `blocked` and then nothing) cannot
  hide a later done for good: the agent's next report is newer and decides; the agent's exit
  (the shell marker or the process poll) resets the record, and the shell's own "command
  finished" path takes over; a bare `clear` removes it. Until then the badge says "Needs you",
  the safe direction.
- **A `clear` that leaves nothing in force** changes no status by itself. The read that carried
  it marked the screen as printed, so the screen rules decide at the next evaluation (at most one
  pump tick, 2 s).

### The report that arrives before the agent is named

DeckTerm names the agent from its shell marker (in the same stream, before the agent's first
byte) or from the process poll every 2 s (after it). Codex sends its first report in its first
half second, so on the poll path it arrives while no agent is named. The machine keeps the
**latest** such report with its arrival time, and applies it when an agent is named, if:

- the agent is named within **5 s** of the report (`AGENT_EARLY_REPORT_MS`): the pipe pump and
  the process poll each run every 2 s, so a report and the poll that names its agent are at most
  two ticks apart plus one `ps` run; 5 s covers that and is short against anything a person does
  by hand in the terminal;
- the named agent is the one the report names (the rules above), and the record had no agent
  before (a report kept under no agent never moves to a different agent).

It survives the reset `syncAgentStatusAgent` does at that moment, because that reset is what
applies it. A report kept longer, or a different agent, drops it.

### A report and the agent's own notification for the same prompt

Codex may print a notification escape (OSC 9) and a `blocked` report for the same prompt.
Either order gives one push: when the report comes first, the blocked episode has pushed and
the notification does not push again (`shouldSendNotificationInputPush`); when the notification
comes first, its push sets the last input-push time and the report's blocked edge does not
push within 10 s (`AGENT_INPUT_PUSH_GUARD_MS`). The attention mark is raised once as well (the
2 s priority window of the attention tracker).

## What the page sees

The terminal payload keeps its fields; one gets a new value and two are new:

- `agentStatusRule` is `"osc7501"` for a reported status (a rule id otherwise);
- `agentStatusReported` is the reported state (`idle`, `working`, `blocked`, `done`, `error`)
  when the status came from a report, else `null`;
- `agentStatusKind` is the blocked kind (`permission`, `question`, `auth`) of a reported
  blocked, else `null`, kept for the next slice (a card with the agent's question).

The Agents panel's tooltip says "reported by the agent" instead of naming a rule
(`web/agent-overview.js`). The attention mark of a reported edge has `source: "screen"` and
`rule: "osc7501"`, so nothing that reads the attention needs to change.

## Limits

- **Claude Code** stays on the screen rules until tmux answers the probe (tmux 3.9, unreleased:
  "CHANGES FROM 3.8a TO 3.9" on tmux master). DeckTerm does not answer it in its place.
- **Operator sessions** (agent sessions started outside DeckTerm, `backend/services/operator-sessions.ts`)
  are only read from their screen; they stay on the screen rules.
- **A report kept before the agent is named** lives in the handle's record; a re-attach of the
  tmux session inside those 5 s starts without it (the next report sets the status).
- **Records survive only the agent run.** The specification keeps `done` and `error` records
  after the process exits; DeckTerm resets them with the agent (the "command finished" path and
  the attention mark already show the end).
- **Only the latest report is kept before the agent is named.** When two arrive in those 5 s and
  the second has no `app` of its own (a child record that takes it from its parent), the second
  is dropped once the agent is named; the next report, or the screen rules, set the status. A
  real Codex puts its `app` on every report that is not a `clear`.
- **Another program's records are not remembered.** A report with a foreign `app` is dropped, so a
  later child of it that carries no `app` takes the agent's name from a higher record and counts
  as the agent's. No program gains anything by this that it could not do by naming the agent
  itself, which any program can.
- The screen capture keeps running for a reporting agent (the priority rule needs it). The
  delivery record says what one evaluation costs, so a later slice can decide whether to slow it
  down.
