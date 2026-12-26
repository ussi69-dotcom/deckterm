# Host monitor, slice 18, second step: the pause from the host (delivery record)

Design: [2026-12-25-host-monitor-host-pause-design.md](2026-12-25-host-monitor-host-pause-design.md). It builds on the first
step, [what the Monitor reads](2026-12-24-host-monitor-reads.md).

**State of this record: built, run, reviewed a second time and repaired.** "Tests" says what was run, "Not verified"
what is still to be seen on a real server.

## What was built

A host that measures on the same machine can pause DeckTerm's reading by a file, without stopping the service.

1. **The setting** `DECKTERM_HOST_MONITOR_QUIET_FILE` (`backend/settings-check.ts`: a new sort of setting, one file by its
   absolute path in its normal form; its value is never shown).
2. **The look and the state file** (`backend/services/host-monitor-pause.ts`, new): one look is `lstat` of the path and,
   only where nothing is there, `stat` of its folder, both within 2 seconds, counted as a read of the kind `pause-file`.
   Present, absent, or not to be told, which counts as a pause. DeckTerm's own state file is refused
   as the pause file. `host-monitor-reader.json` in the state folder tells a
   script when the pause is in force; it is written synchronously and replaced as a whole. One that an earlier process
   left is removed at a start, or replaced where it cannot be removed.
3. **The monitor** (`backend/services/host-monitor.ts`): two causes of a pause, the switch and the file, and one rule,
   that reading goes on only when both are gone. Nothing of the machine is read before the first look of a start has
   answered. While the file holds, the sample timer goes on and reads nothing: it writes only the mark that reads were
   counted, so the counts of that time are zeros and not unknown. No figure of the machine is recorded or told as of
   now, and the readers that compare two reads are made anew at the end. The end takes a second look, made after the
   state file has taken its word back. A request to end such a pause is refused, with a text that says whether the pause
   is in force. The summary's `paused` says by itself whether the cards have stopped (`cardsStopped`), and when the
   newest pause of each cause ended (`fileEndedMs`, `switchEndedMs`).
4. **The history and the watch** (`host-monitor-store.ts`, `host-monitor-watch.ts`): counted time is the larger count
   per row of the server's reads and of the mark; no figure of a rarer series is carried over the moment a pause was
   asked for; the watch is told that reading is held back, keeps what was open, and neither begins nor ends anything by
   the silence.
5. **The readers of filesystems and health** keep a read open for as long as something in it hangs, so that "in force"
   can wait for it. Count, time and outcome come at the limit as before.
6. **The hold** (`backend/services/host-hold.ts`, new; one for the process): the monitor says here that the host holds
   reads back, and four places of the rest of DeckTerm ask before they read: the toolbar's figures, the list of all
   processes for the lists of a page, the look for operator sessions, git for the list of terminals. Each answers what
   was known before and says so. What had begun is let finish, and the pause is in force only after it; no request of
   the pause waits for a git call that is under way, and none longer than 10 seconds for a look for operator sessions.
7. **The server** (`backend/server.ts`): the hold is set before the server listens; `POST /api/host/quiet` answers a
   refused resume with 409 and an audit row; `GET /api/stats` has `pausedBy` and `ageMs` while held; `GET /api/operators`
   has `heldAgeMs` in its rows, or 503 where no list is known.
8. **The page**: the place "What the Monitor reads" says what is not read and what still is; the Server tab, the
   Overview and the charts' headers say that the server is not read instead of a figure; the load chips keep their last
   figures muted, with their age; the list of operator sessions stays; a tab keeps its worktree mark. After the pause
   what needed a look stays in the words of the past until it was read again.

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

Nobody looks, nothing is held, and no state file is written; a state file left by an earlier run is removed at a start,
and only where it cannot be removed it is replaced by one that says that no pause is in force.
What differs from before this step all the same:

- The default reader of the server's own figures is made at each start: the first processor share after a stop and a
  start in one process is not known, where it was a mean over the stop.
- Every answer of the switch has two more fields, `refused` and `paused`, and `paused` has `cardsStopped`, `fileEndedMs`
  and `switchEndedMs` everywhere.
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
- A second review after the first run, and one more look at its repairs. Their section is next.

## The second review

It looked for orders of events that the first checks had not gone through. **What it found, and what was repaired:**

- The refusal of a resume and the log said "paused" while the pause was only asked for. The refusal now says which of
  the two it is, and that the switch still pauses the cards where it is on; the log says "pause asked for".
- The energy and the history left a pause out only while it was among the 200 pauses that a page gets. The start and the
  end of every pause by the file are now kept for 30 days.
- The energy of a range counted what a row of a minute lends to a stretch that lies in a pause, and a run that lies in
  one had figures. Such a stretch adds nothing now, such a run has no figure at all, and no more is told as covered than
  could be read.
- Cards that the switch had stopped showed their last figures again when the pause file came while another read of the
  server was open. The server now says by itself whether the cards have stopped.
- A state file left by a crash that could not be removed kept its old word. It is replaced now where that is possible.
- An answer to a look that was heard after the limit still counted. The limit goes by a clock now, not by its timer
  alone.
- The state file itself could be named as the pause file. The settings check refuses it.
- In a pause a git call that hangs, or a first look for operator sessions that hangs, kept requests waiting. The list of
  terminals no longer waits, and the list of operators waits only as long as such a look may take.
- A slow read of the toolbar's figures could replace newer ones, one that came back in the pause did not say so, and
  after a pause the processor share of before could be told again. None of this happens any more.
- A legend without a pointer showed a figure from before a pause as the newest one: of the cards and the engines in a
  pause by the switch, and of all after a pause. Where a pause file is set it does not any more.
- Right after a pause something that needed a look was told as of now, although nothing had been read since. It stays in
  the words of the past, with "not read again yet", until what it is about was read again.
- Until the server had said what it reads, the Server tab named parts that might not be there at all and promised their
  return. It names none until then.

**What was looked at and left as it is:**

- *The look-up of the card reader's program when the Monitor is made*, which is before the first look at the pause file.
  It only asks whether the program's file is there, once per process; it starts nothing and asks no driver. The Monitor
  knows by it whether the server has cards at all, and without it a server that starts into a pause could not say so.
- *The reads of the health and of the filesystems, of which several branches run side by side.* If one could throw, the
  others would be left open. None can: every question to the system goes through one function that catches each error.
- *A row of the history with fewer marks than reads*, in which the counted time would come out too short. Only a build
  from before the mark wrote such rows, and no such build was released.
- *The order of two callers that wait for the same read.* Without a pause the hold calls the read in the same turn and
  adds no timer, and no caller depends on what another one does with the answer.

**After the repairs the reviewer looked once more.** Six repairs were accepted, and so were the four things left as they
are. On seven points more was asked for, and one point was new:

- An old state file that can be neither removed nor replaced. Nothing in the code can help there, so the design now says
  how a script knows such a file: by the number of the process and by the time of writing, which must not be earlier
  than the start of that process.
- A look at the pause file that is over its limit by the clock told whoever asked beside it that one is under way. It
  answers "not known" now, also before the limit's timer is heard.
- A refused resume said that the switch pauses the cards also when they had not stopped. It then says only that the
  switch is on too and stays on when the file is gone.
- The engine's coverage of a run was not cut to the time that could be read. It is now, as the cards' is. This repair
  has no test of its own: no function that a test can call gives this number for a stretch with a pause, and no answer
  shows it, so no test could have failed before.
- A read for the toolbar that began before a pause and came back after it told its old figures as of now. It leaves out
  the figures it took before the end of the pause, and they are not kept as the newest.
- A page that did not see a pause knew nothing of it and could show a value from before it as the newest one. The
  summary tells when the newest pause of each cause ended, also while nothing pauses, and the page goes by that.
- The count of what needs a look turned to the present with the first sample of the server. It keeps the words of the
  past until everything that it counts was read again, on the Monitor's top line and in the Overview's line of the
  server.
- New: each thing that needs a look waited for the first sample of the server, also when it had been read again before.
  It goes by its own read now: a card by the cards' reading, a filesystem by the read of the filesystems. Memory
  pressure waits for its second read, as the first one after a pause has no figure for it, and the cards wait for the
  switch where it was on as the file went.

## Tests

What there is:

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

What was run, and all of it passed:

- Both type checks: `bun x tsc --noEmit` and `bun run typecheck:scripts`.
- Through `tests/unit-gate.sh`, every unit test file of the monitor, the operator sessions, the telemetry, the settings
  check, the processor meter and the page's monitor files.
- The cases added with the repairs of the second review, both times also against a copy of the code from before
  those repairs: they failed there, as they should, and they pass on the repaired code. Of the first repairs two test
  files of the page did not load on the older code at all, as they ask it for functions that the repairs added, so their
  new cases were not seen to fail one by one; those of the second repairs were.
- The browser sets: the Monitor's view (`tests/host-monitor-view.spec.ts`, 131 cases), the toolbar strip
  (`host-monitor-strip`), `operators-panel`, `agents-panel`, `frontend-assets`, and `terminal-basics` with the tmux back
  end.
- The whole browser suite once, on a private instance with the tmux back end. Three of its cases do not pass on such an
  instance, and did not before this change either: one wants a folder that only the development host has
  (`e2e-guard`), one refuses the instance's port by its own rule (`file-data-loss`), and one expects the search results
  in another order than this machine gives them (`ide-search`). One case of `agents-panel` passed at its second try.

**By hand**, on a private instance with the example cards and a pause file in a folder of its own (the file made and
removed, with the state file, the refused resume and the toolbar's answer, once more on the code after the last repairs):

| Step | What was seen |
|---|---|
| Started without the file | the state file says `pausedByFile` false |
| The file made | with the next look `pausedByFile` is true, the reader is stopped and nothing is still open; every kind of the Monitor, and `toolbar`, `process-list` and `list-git`, are told as paused |
| `GET /api/stats` in the pause | `pausedBy` "host"; no figures when none were taken before, else the older figures with their age |
| `POST /api/host/quiet` in the pause, to resume | 409 `paused_by_host` |
| `GET /api/operators` in the pause, with no list known | 503 `paused_by_host` |
| The file removed | reading goes on with the next look, and the list of pauses has the end; the history has no figure for the time of the pause, and the first sample after it has no processor share |
| Started with the file there | nothing is counted but the look, and no figure is told |
| A pause path whose folder is missing | counts as not known, and pauses |
| The tmux back end, with the file there | the `terminal-basics` set passes, and `toolbar`, `process-list` and `list-git` do not count on |

## Not verified

This was not run and stays to be seen on a real server:

- The process of a real card reader being stopped and started by the file: the instance had example cards, so there was
  no such process.
- A measurement script that waits for the state file.
- A pause file on a filesystem that hangs.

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
- The charts in the detail of a run or of a card do not ask whether their newest step is from before a pause, although
  the summary tells its end.
