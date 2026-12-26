# Host monitor, slice 4: runs over time (delivery record)

Design: [2026-12-22-host-monitor-runs-design.md](2026-12-22-host-monitor-runs-design.md). Built on
`feature/host-monitor-runs`, on top of slices 1 to 3 ([2026-12-22-host-monitor.md](2026-12-22-host-monitor.md),
[2026-12-22-host-monitor-view.md](2026-12-22-host-monitor-view.md),
[2026-12-22-host-monitor-holders.md](2026-12-22-host-monitor-holders.md)).

## What was built

1. **`backend/services/host-monitor-types.ts`.** The shapes: a run (the holder's description as last seen, every
   card it held memory on, its own start, the first and the last list it was in, its end, whether it ended while
   nothing was read, the most memory it held) and the route's answer (the range, the runs, a mark when more runs
   overlap the range than one answer carries, the unread stretches).
2. **`backend/services/host-monitor-runs.ts`.** The rules of the record. It has no timer: time comes with the
   lists of holders. A new run, other cards, another description and an end are written at once; a run that only
   goes on is written at most once a minute, and so is the time of the last list. That time goes into the same
   transaction as every write, so a gap told after a crash never begins before a change that is in the file. What
   could not be written is still answered and goes out with the next list; a clean stop writes the rest.
3. **`backend/services/host-monitor-store.ts`.** Two tables in the monitor's own file, `runs` and `unread`,
   pruned in the same small batches as the history: 30 days after the end, at most 5000 runs, a run without an end
   never.
4. **`backend/services/host-monitor.ts`, `backend/server.ts`.** Every list of holders that was read goes into
   the record; a list that could not be read says nothing about any run. `GET /api/host/runs` sits behind the
   history's decision. When the record cannot be read, the answer says that the whole range is unread, which is
   not "no run".
5. **`backend/services/host-monitor-synthetic.ts`.** The example holders get new ids in every cycle, as if they
   were started anew, so the example data has runs that begin and end.
6. **`web/host-monitor-data.js`, `web/host-monitor-view.js`, `web/styles.css`, `web/app.js`.** The "Runs"
   panel between the holders and the charts: the band (lanes, segments, the hatching of unread time, the charts'
   cursor as a line, the full text of the run pointed at) and under it "Earlier runs", opened on request. The
   runs are asked together with the history, at most every 15 seconds; a server without the route gets the page
   as it was and is not asked again.

## Decided while building

- **The time before the first list ever is unread.** Nobody knows who held the cards then.
- **Unread stretches that touch are one, and an answer carries at most 200.** Of more, those with the shortest
  reads between them are told as one, starting with reads too short for any band to show. None is dropped: a
  dropped stretch would read as free cards.
- **Of more than 200 runs those that ended last stay**, and a run that is still going is never left out, however
  long ago it began: its card would look free.
- **A run keeps the first start its holder reported.** Later the holder's oldest process may be another one.
- **The list of earlier runs is closed until asked for.** A table between the holders and the charts pushed the
  charts off the first screens, most of all on a phone; the band already shows every run of the range.
- **Start and duration count from the holder's own start** when that is older than the first sight, so they agree
  with "Running" in the holders table. The segment still begins at the first sight. A run that began while the
  holders were not read counts from its first sight and says "at least".
- **A run that is still open while nothing is read ends, in the band, where the unread stretch begins**, and its
  text says that nothing was read since: "still running" would be a guess.
- **A run that ended unseen** ends at its last sight; the list says "after" that time and "at least" that long.
- **Two runs on one card at the same time** lie below each other in its lane.
- **The band is one stop for the Tab key.** A range can hold two hundred runs.
- **"Still going" has a limit of 45 seconds** past the newest answer, counted by the page's clock (longer on
  ranges that are asked for less often); beyond it the time is hatched, because a run that nobody has confirmed
  is not known to be going.
- **A cut answer makes no claim that there was no run**, and a row of the file that cannot be read is left out
  instead of failing the answer.

## Tests

- `backend/services/host-monitor-runs.test.ts`: on an injected clock and a temporary file: appear, go on,
  disappear; cards and memory collected; an id that comes back; a clock set back; gaps with and without the holder
  coming back; a short and a long restart, a crash; what is written when; writes that fail; the caps of the
  answer.
- `backend/services/host-monitor-store.test.ts`, `backend/services/host-monitor.test.ts`,
  `backend/services/host-monitor-synthetic.test.ts`, `backend/host-monitor-api.test.ts`: the rows and their
  pruning, the record behind the service (a failed list, the quiet switch, a stop), the example runs, who may
  read the route, the range check, the audit row.
- `web/host-monitor-data.test.js`, `web/host-monitor-view.test.js`: lanes, segments and their places, runs that
  began before the range or still go on, unread stretches, one card chosen, the list and "Show more", the cursor
  line, the keys, a server without the route.
- `tests/host-monitor-view.spec.ts` (browser, fixed answers): the band, the list behind its line, the highlight
  both ways, the phone sheet.

## Not verified

- **Real cards and real runs.** Every test and picture uses the example provider, stand-ins or fixed answers. A
  real engine that is stopped and started again, and a real restart of the server in the middle of a real run,
  were not seen.
- A range with hundreds of real runs in a real browser.

## Next

What a run achieved: the engines' own figures (requests, tokens per second) beside each run. That asks the
engines themselves, which is a decision of the host's owner.
