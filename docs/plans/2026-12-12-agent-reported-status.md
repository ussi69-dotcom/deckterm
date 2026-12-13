# Agent-reported status (OSC 7501): delivery record

Date: 12 December 2026. Design: `2026-12-12-agent-reported-status-design.md` (what OSC 7501 is,
what is trusted, the priority rule and its table, the limits). Specification followed: revision
0.4 of 10 October 2026 (<https://control-codes.page/proposals/osc-7501/>,
<https://www.superlogical.com/rex/docs/build/program-status>).

## What was built

- `backend/program-status.ts` (new): the OSC 7501 parser. Chunk-safe with a carry of at most
  4096 characters, strict about keys, states, `id`, `app` and `kind`, ignores the probe, checks
  `msg` and `title` against the specification's limits and drops them.
- `backend/agent-status.ts`: `applyAgentStatusReport` (a report commits at once, counts only for
  Codex under `app=codex`, keeps up to 64 records, the newest decides, `clear` only removes);
  `syncAgentStatusAgent` applies a report read up to 5 s before the agent was named; the screen
  evaluation keeps running and its blocked always wins (`screenBlocked`); the commit and its
  effects are one shared function (`commitStatus`) for the screen rules and the reports;
  `serializeAgentStatusRecord` (moved from `server.ts`) adds `agentStatusReported` and
  `agentStatusKind` to the payload.
- `backend/server.ts`: `processTerminalStatusReports` reads reports from the notification source
  right after the window title; the parser carry lives on the terminal, is handed on across a
  detach and is reset where the title carry is (new terminal, skipped pipe read).
- `web/agent-overview.js`: the tooltip says "reported by the agent" (with the blocked kind in plain
  words, or "the agent reported an error") instead of a rule id.
- Fixture `backend/fixtures/program-status/codex-0.177.1-session.bin`: only the 13 OSC 7501
  sequences of a real pipe log (Claude Code's probe and two Codex 0.177.1 runs), no screen text.

## Tests

- `backend/program-status.test.ts` (new, 21 tests): the real capture, every split position, one
  byte per read, ST and BEL, two reports in one chunk, an unterminated flood stays bounded,
  over-long sequences, the probe, unknown keys and states, `kind`, `app`, `id`, `msg` and
  `title`.
- `backend/agent-status.test.ts` (+32 tests): report over screen rule, screen ignored after a
  report, reset on a new agent, wrong `app` and `app=claude` dropped, inherited `app`, no grace
  or hold for a report, done after 20 s pushes and after 5 s does not, error shown as idle, the
  kind kept, a working report then a blocked screen (blocked, one push), the end of a
  screen-only blocked, skip keeps it, report and notification in both orders (one push), records
  and `clear`, the 64 cap, the real Codex run, the early report (applied at 1 s, dropped after
  5 s or for another agent), the payload.
- `backend/agent-report-untrusted.test.ts` (new, 9 tests): reported done, idle, error and clear
  never make the agent-done gate look at the process list (the control: DeckTerm's own done
  marker does); reports produce only badge, attention and push effects and no `msg` or `id`
  text; source pins on `server.ts` (what the report path may call, that the effects runner never
  touches the gate, the resume record or input, the gate's one caller, the carry reset).
- `web/agent-overview.test.js` (+3 tests): the tooltip words.

## What one screen evaluation costs today

Measured on this server (16 cores, idle): one evaluation is one `tmux capture-pane -p` client
process, 0.64 ms on average on a scratch tmux 3.8 server, plus the rule match, 0.025 ms on average
for the 14 Codex fixture screens (0.84 ms the slowest) and 0.054 ms for the 23 Claude ones; the
perf test bounds every pattern at 50 ms on adversarial 300 x 400 screens. It runs only when the
pane printed since the last evaluation, at most once per 2 s pump tick per terminal (plus the
700 ms re-check), four at a time. A brokered terminal's capture goes through the root helper and
costs more. Slowing the capture for a reporting agent would also slow how soon a screen-only
prompt shows, so it is left as it is.

## Not proven here

The whole path through tmux and a browser (a Codex run on a private instance and on the
development instance): the operator runs that trial. Codex and Claude were not started.

## The outside review and the live trial (13 December 2026)

One review of the code (text only): four points, all P2. Taken, each with a test that failed
first: a `clear` that names another program removes nothing; an `id` outside the value character
set drops the report instead of becoming the root record. Written down as limits in the design
note: only the latest report is kept before the agent is named; another program's records are not
remembered, so a child of one can count as the agent's.

Live, on a private instance of this tree with Codex 0.177.1 under tmux 3.8 (the operator's
trial, no model call): 0.4 s after the server named the agent the payload read blocked, rule
`osc7501`, reported `blocked`, kind `question` (Codex's update question), with the needs-input
attention; after the answer it read idle (for one sample by the screen rules, after the `clear`,
then by the report) with the done attention.

Seen on the development instance after the landing (same trial): once the screen rules had read
the same prompt as blocked they took the source over and the kind was lost from the payload. Fixed
in a follow-up commit, with a test that failed first: when the report says blocked too it stays
the source and keeps its kind; the screen wins only over a report that says something else.

## Follow-ups

- A real error status: the page has an Error row for an unseen error attention; a reported
  `error` could raise that attention once a report may raise more than a screen rule can.
- A card with the agent's question, using `agentStatusKind`.
- Claude Code once tmux answers the probe (tmux 3.9): add `claude` to `AGENT_REPORT_APPS`.
