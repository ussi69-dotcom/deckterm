# Host monitor, slice 18, first step: what the Monitor reads (delivery record)

Design: [2026-12-24-host-monitor-reads-design.md](2026-12-24-host-monitor-reads-design.md). This is the first of its two steps:
the counts, the route, the place in the page and a run's sentence, with the page's switch as the one cause of a pause; its last
section is the counting of what the rest of DeckTerm reads. The pause
from the host is the second step and is not built.

## What was built

Nothing is read anew or more often. The counts are taken where the reads are made.

1. **`backend/services/host-monitor-reads.ts`** (new). The ledger: `begin(kind)` for one read (`gaveUp`, `end`), `round(kind)` for
   reads that are judged together, `sample`, `readerStarted` and `readerEnded` for the program that reads the cards. For each
   kind it knows how many were made and failed, the time they took, the files that were read, the last one, since when it fails
   and how many are open. It also holds the list of pauses (`createHostPauses`) with since when that list is complete.
2. **Every reader reports to it**: the cards' program, the short questions to the driver, the look at a process's files, the
   engines' pages, the run records, the server's own figures, the flows, the volumes, the groups and the health.
3. **The store** writes the counts with the samples that are written anyway, as rows of fixed series in the two tables that are
   there (`record(atMs, values, reads)`), and answers a window from whole rows of one table (`readsBetween`). The time in which
   was counted is worked out by rows.
4. **The monitor**: `reads()` since its start and `readsWindow(fromS, toS)`; the state of a pause, which is in force only when
   the card reader has ended and the last read that the pause ends has come back; the summary says who paused and what is still
   open.
5. **`GET /api/host/reads`**, behind the same decision as the Monitor's other routes; with `fromS` and `toS` a window.
6. **`web/host-monitor-reads.js`** (new, pure): the place "What the Monitor reads" (`readsDetail`) and a run's section "What the
   Monitor read meanwhile" (`runReads`), as data. Every word a person reads of them is here.
7. **The view**: the place under the address `?monitor=reads`, three ways in (the line on top, the tab Server, a run's detail),
   and the requests, made only while the place or a run's detail is open.

## Decided while building

- **A pause is in force only when nothing that it ends is still open.** Until then the state is "stopping", the page says
  "Pausing" and names what is open. The moment it came into force is written down, and told beside the moment it was asked for.
- **The list of pauses says since when it is complete.** A window that begins before that, a list that had to be begun anew, one
  that contradicts itself and a pause that was recalled without the moment it came into force all give "whether it was paused is
  not known", never "it was not paused".
- **A pause whose end nobody saw is told as possible**, with what it lasted at most, rounded up.
- **The time in which was counted goes by whole rows.** A row that lacks one sample counts as a whole: a sample that comes late
  loses no count, since the counts wait for the next one. A row that lacks more counts the time of its samples.
- **Without a sample no count is told**, and the page does not guess why.
- **The state of the engines is that of a whole round.** A round that was cut short, or that asked nothing, says nothing.
- **"Failing since" only for what is tried again and again.** For a read that is made on occasion the page says that the last
  one failed, and when.
- **A process that ended before its files were read is no failure**; one that may not be read is. Only a file that was read
  counts as a file.
- **A run is asked for once more after its end**, and an older answer says up to where it reaches. A run whose end nobody saw is
  told until it was found gone; one of which nobody reads now, until now, with its last sight.
- **The example has no card reader**, and a run's section says that these are the turns of the example.
- **A monitor that is only built does not look at the clock.**

## Reviews

Two readings without a run, one of the server and one of the page: fifteen findings, all repaired. Then one review by a second
reviewer who saw the design and the diff of the source files: 25 findings. 21 were repaired; three are left for later and stand in
the design's "Limits" (the files of a read that was given up and came back in a later minute; a row in which the sampling interval
changed; counts dropped after the history could not be written for a long time); one was not followed (the page's scripts are
served so that the browser asks again each time, so a query string does not decide their freshness). Its second reading called 15
repairs closed and five partly, and named four new points; a third round repaired these nine. The second reviewer did not read
the third round.

## Tests

- `backend/services/host-monitor-reads.test.ts` (new): one read in every order of its calls, a round, the cards' program, the
  rows by minute, the list of pauses with every kind of saved text.
- New cases in the tests of the readers, the store and the monitor: what each reader counts, a read that hangs, the window at its
  edges and at the border between minutes and quarters of an hour, the time counted by rows, the pause that waits for an open
  read, a restart with the switch on, the route with its refusals.
- `web/host-monitor-reads.test.js` (new): every line and row of the place, every sentence of a run for each way a run is known,
  older answers, pauses that are certain, possible and unknown; one case builds the example server and hands its answers
  unchanged to the page's rules.
- New cases of `web/host-monitor-view.test.js`: what is asked, when, and never behind a closed Monitor.
- Seven browser cases with fixed answers (`tests/host-monitor-view.spec.ts`): the place from the line on top by the mouse and by
  the keyboard, a reload on its address, a server that does not tell it, a run's section with its way to the place and back, the
  way in from the question of the switch, a pause by the host as the page would show it, and the place inside a sheet of 320
  pixels.

## Not verified

- **A real server.** Everything was seen with fixed answers and with the example provider: no count of a real driver, engine or
  process table has been looked at.
- **In a browser:** the sentences of the second and third round of repairs have unit cases only.
- **A long time.** No window of more than a few minutes of real rows was read; the border between minutes and quarters of an hour
  has unit cases only.

## The other parts of DeckTerm, counted

A second part of the first step: what the rest of DeckTerm reads of the server is counted in the same ledger, route and window.

- **Six kinds**: the toolbar's processor, memory and disk figures; the list of all processes; DeckTerm's check of itself; the
  short programs that ask its own tmux server; the look for operator sessions; git for the list of terminals. Each is counted at
  the one place where it is made, around what is done anyway.
- **`backend/services/host-read-counter.ts`** (new): the sites ask here for a count. The server lends the Monitor's ledger to it
  from the Monitor's start to its stop; without the Monitor nothing is counted. A fault in the counting never reaches a site.
- **Nothing of a counted site changes.** The order of its steps, what it answers and what it throws are those of before; a review
  found three places where they were not, and they were put back.
- **A marker in the rows** says in which minutes the six were counted. For a time from before this, or across a return to an older
  version, their counts are not known, never 0.
- **No pause touches them** in this step, and they are never told as paused.
- **The page**: a fourth table, "Other parts of DeckTerm", a line that says whether alerts for operator sessions are on, and a
  second sentence in a run's section. With example data these six are told as the real reads they are. A server that does not
  count them keeps the words of before.
- **Not counted**: what a person starts by a click, but for its questions to DeckTerm's own tmux server; the server's start;
  DeckTerm's reads of its own logs and database; the questions that go through the helper where each person has an account of
  their own.

One review by the second reviewer: 13 findings. Ten were repaired; two were not followed (a question that its caller calls off
counts as incomplete, by design; a git program whose child keeps its output open hung before this change too, and its count
then stays open, which is true); one is left for later (the outcome of some git answers can be milder than the truth).

Tests: the counter with and without a ledger; each site with a ledger of the test's own, never with the real programs; the
window with and without the marker; the page's rows, lines and sentences for a new and an older server; three more browser cases.

## Left for the second step

The pause from the host: a file that the host sets, a state file, the refusal of the switch while the host pauses. It will also
hold back those reads of DeckTerm's other parts that can be held back without breaking a terminal.
