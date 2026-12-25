# Host monitor, slice 18, second step: the pause from the host (delivery record)

Design: [2026-12-25-host-monitor-host-pause-design.md](2026-12-25-host-monitor-host-pause-design.md). It builds on the first
step, [what the Monitor reads](2026-12-24-host-monitor-reads.md).

**State of this record: written and read, not run.** No type check, no test and no browser ran on this step when this was
written. Everything below under "Tests" is what was written, not what passed; the section "Not verified" says where a
first run should look first. This paragraph and those sections are rewritten when the step has run.

## What was built

A host that measures on the same machine can pause DeckTerm's reading by a file, without stopping the service.

1. **The setting** `DECKTERM_HOST_MONITOR_QUIET_FILE` (`backend/settings-check.ts`: a new sort of setting, one file by its
   absolute path in its normal form; its value is never shown).
2. **The look and the state file** (`backend/services/host-monitor-pause.ts`, new): one look is `lstat` of the path and,
   only where nothing is there, `stat` of its folder, both within 2 seconds, counted as a read of the kind `pause-file`.
   Present, absent, or not to be told, which counts as a pause. `host-monitor-reader.json` in the state folder tells a
   script when the pause is in force; it is written synchronously and replaced as a whole.
3. **The monitor** (`backend/services/host-monitor.ts`): two causes of a pause, the switch and the file, and one rule,
   that reading goes on only when both are gone. Nothing of the machine is read before the first look of a start has
   answered. While the file holds, the sample timer goes on and reads nothing: it writes only the mark that reads were
   counted, so the counts of that time are zeros and not unknown. No figure of the machine is recorded or told as of now,
   and the readers that compare two reads are made anew at the end. The end takes a second look, made after the state
   file has taken its word back. A request to end such a pause is refused.
4. **The history and the watch** (`host-monitor-store.ts`, `host-monitor-watch.ts`): counted time is the larger count
   per row of the server's reads and of the mark; no figure of a rarer series is carried over the moment a pause was
   asked for; the watch is told that reading is held back, keeps what was open, and neither begins nor ends anything by
   the silence.
5. **The readers of filesystems and health** keep a read open for as long as something in it hangs, so that "in force"
   can wait for it. Count, time and outcome come at the limit as before.
6. **The hold** (`backend/services/host-hold.ts`, new; one for the process): the monitor says here that the host holds
   reads back, and four places of the rest of DeckTerm ask before they read: the toolbar's figures, the list of all
   processes for the lists of a page, the look for operator sessions, git for the list of terminals. Each answers what
   was known before and says so. What had begun is let finish, and the pause is in force only after it.
7. **The server** (`backend/server.ts`): the hold is set before the server listens; `POST /api/host/quiet` answers a
   refused resume with 409 and an audit row; `GET /api/stats` has `pausedBy` and `ageMs` while held; `GET /api/operators`
   has `heldAgeMs` in its rows, or 503 where no list is known.
8. **The page**: the place "What the Monitor reads" says what is not read and what still is; the Server tab, the Overview
   and the charts' headers say that the server is not read instead of a figure; the load chips keep their last figures
   muted, with their age; the list of operator sessions stays; a tab keeps its worktree mark.

## Decided while building

- **In the host's pause the Monitor reads nothing of the machine but the look at the file.** The server's own figures,
  disks, network, filesystems and health stop too, and the charts have a gap for that time. A person's switch stays as
  it was: it stops the cards and what follows from them.
- **A gap, never a zero.** No figure is stored for that time; the counts of reads are true zeros and are told as such.
  The energy of a run or of a range is never filled over a pause by the file, and a stretch that lies in one but for
  less than a second has no energy at all.
- **"In force" is strict.** It is told only when the card reader has ended and no read that the pause ends is open, also
  one that hangs in the system and one of the four held places that began before the hold.
- **A pause that could only not be checked is never told as the host's.** Three states of the file have three sets of
  words: it is there; it could not be checked; it was not looked at yet.
- **In the Monitor's view no figure of a card stands as of now in a pause that is in force**, by either cause: a tile
  reads "n/a" with the time of the last reading. The server keeps the last reading in its summary for the toolbar, which
  shows it muted and without a level. Before this step the view cleared the figures only after a person's own click.
- **An operator's row and the refusal of the operators' list name no cause**: the answer carries none.
- **The Server tab asks for the reads once while the file holds**, to name only what this server reads at all. That is a
  request to DeckTerm and no read of the machine.
- **"Not counted here" has its fuller first sentence for every server** that counts the other parts: it names git that a
  page starts by itself, and that no pause stops any of it.
- **A person who sets the switch in the host's pause** drops an open "reader silent", as the switch always does.

## Without a pause file

Nobody looks, nothing is held, and no state file is written; a state file left by an earlier run is removed at a start.
What differs from before this step all the same:

- The default reader of the server's own figures is made at each start: the first processor share after a stop and a
  start in one process is not known, where it was a mean over the stop.
- Every answer of the switch has two more fields, `refused` and `paused`.
- A read of the filesystems or of the health in which something hangs is told as open until it has come back.
- In the Monitor's view a pause by the switch that is in force shows no figure of a card as of now (above).
- A null figure of the toolbar shows as "--%", where it showed as "0%".
- "Not counted here" has its fuller sentence.

## Reviews

- Two reading checks by readers who had not written the code, one for the server's side and one for the page, each told
  to stand in for the compiler and the tests. Neither found a line that would not compile or would throw. They found:
  energy told as 0 where nothing was readable; no test of "exactly one mark per interval"; tests that claimed more than
  they proved; and, the main one, the cards' last figures unmarked in the Monitor's view during a pause, which the
  fixtures had hidden. All of these are repaired.
- No review by another provider yet: it follows the first run.

## Tests

Written, not run:

- `backend/services/host-hold.test.ts` and `backend/services/host-monitor-pause.test.ts` (new), and additions to the
  tests of the ledger, the store, the watch, the two readers and the settings check.
- `backend/services/host-monitor.test.ts`: a group "the pause from the host" with the design's eighteen cases, a count
  of the mark minute by minute, and the energy.
- `backend/host-monitor-api.test.ts`, `backend/operator-api.test.ts` (a server of its own under a pause file),
  `backend/operator-sessions.test.ts`, `backend/operator-alerts.test.ts`, `backend/telemetry.test.ts`,
  `backend/services/cpu-usage.test.ts`.
- The page's rules and views: `web/host-monitor-reads.test.js`, `-format`, `-data`, `-view`, `-overview`, `-tabs`,
  `web/host-monitor.test.js`, `web/server-stats-format.test.js`, `web/agent-overview.test.js`.
- Browser cases with fixed answers in `tests/host-monitor-view.spec.ts` and `tests/host-monitor-strip.spec.ts`.

## Not verified

All of it. Where a first run should look first, as the writers named it:

- The generic method of the hold; the state file's tests that compare inode numbers and put a folder in the file's
  place; error codes of the runtime for a path below a file.
- The store's three functions of counted time: a subquery with a grouping, and numbered parameters used twice.
- The monitor's test harness for the pause assumes that the reader's stop and both looks have ended after one turn of
  the timer queue; the counts in the test of the mark and the seconds in the energy test are worked out by hand.
- `backend/operator-api.test.ts` waits on a server that looks every 5 seconds, and its first case must stay the first.
- In the browser: a case that reads the end of a chart's line from its colour; a pointer at fixed places of a chart;
  the Server tab at 320 pixels; values in the long case of the cards that are worked out from the fixtures.
- Never seen: the pause on a running instance with a real file, a script's wait on the state file, and the end.

## Limits beyond the design's

- The 20-second timer that looks for operator sessions is not under a test while held, nor are the roles of who may see
  operators in that state.
- "Values now" stands above legends that say "n/a" in a pause.
- From the end of a pause to the first sample, one interval at most, the Server tab can show "n/a" and the line about
  what is not read is gone already.
- While a pause is only asked for, the cards' figures stay as of now: the reader may still deliver.
- After three missed polls in a pause the toolbar's group is told as stale, and a level of the last figures shows.
- A toolbar figure that was no number before the pause comes as null and shows as "--%".
- A look for operator sessions that has hung for more than ten seconds is not waited for while held: the answer is the
  refusal, and the look stays among what the pause waits for.
