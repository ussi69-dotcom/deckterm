# Host monitor, slice 5: what a run used (delivery record)

Design: [2026-12-22-host-monitor-run-usage-design.md](2026-12-22-host-monitor-run-usage-design.md). Built on
`feature/host-monitor-usage`, on top of the record of runs
([2026-12-22-host-monitor-runs.md](2026-12-22-host-monitor-runs.md)).

## What was built

1. **`backend/services/host-monitor-types.ts`.** `HostRunUsage` (mean busy share, mean power, energy, the hottest
   temperature, covered seconds, length) and `usage` on every run, null when it is not known.
2. **`backend/services/host-monitor-store.ts`.** One read, `figuresIn`: mean, maximum and covered seconds of a
   series over a stretch, from the minute rows where they still reach and the quarter rows before that, split on a
   full quarter so that no moment counts twice; a row at the edge counts for the part inside the stretch. Reads go
   by primary key. A run's row keeps its usage, read back field by field like the rest of the row.
3. **`backend/services/host-monitor.ts`.** The arithmetic, `hostRunUsage`: the cards' busy share weighted by
   covered time, their mean power added up, energy, the highest of the maxima. Handed to the record inside the
   file's usual guard, so a failure is logged and gives "not known".
4. **`backend/services/host-monitor-runs.ts`.** The figures are worked out once when a run ends and written with
   the end (for an unseen end: up to the last sight); for a run that is still going, with every answer and never
   written. An end is written also when the figures cannot be worked out.
5. **`web/host-monitor-data.js`, `web/host-monitor-view.js`, `web/styles.css`.** "Busy" and "Energy" in the list
   of earlier runs, the same for a holder whose run still goes ("Energy so far"), one sentence in the text of the
   run pointed at, and one that says whose figures these are. A server that does not send the field gets the page
   as it was.
6. **The quiet switch's question** says when something is running on the cards, or when that is not known, that
   switching the reader changes the conditions inside a running job, in both directions.

## Decided while building

- **Energy counts the whole run when the history covers at least 90 % of it** on a card, and only the covered time
  below that. A reader's samples come a little further apart than its interval, so a history without a gap covers
  slightly less than the whole; counting only covered seconds would make every real run a little too low.
- **"Covered" is the least-covered card's**, by its power figures, so "at least" is said exactly when some card's
  energy is partial.
- **Rows are weighted by the time they cover**, so energy equals mean power times covered time.
- **The minute still being written covers no more than the time that has passed in it.** Its newest sample stands
  for time that has not come yet; counted in full it would fill a gap that lies before it.
- **An open run's figures never reach past what is known of it.** When the holders stop being read, what was worked
  out past their last list is dropped at once, not after its minute.
- **A stored usage with a busy share over 100 % or with only one of power and energy does not fit** and reads as
  none; its run is kept.
- **Watt-hours under 1000, kilowatt-hours from there.**
- **A run that began before the monitor first saw it** is told "at least": its figures start at the first sight
  while its duration counts from its own start, or, when it began while the holders were not read, from a
  moment nobody knows.
- **A holder without figures shows "n/a" only while another holder has some**; before the first answer about the
  runs, and without the route, the two columns are not there.
- **Resuming asks too.** After a pause the page does not know whether something runs, and a resume in the middle of
  a job is as much a change as a pause.

## Tests

- `backend/services/host-monitor-store.test.ts`: the read across the minute and quarter steps, gaps, a key
  without rows, weights, the stretch's edges, never more covered seconds than the stretch; usage in a row, and a
  row from before this slice.
- `backend/services/host-monitor.test.ts`: the arithmetic on a small fixed history (two cards with different
  cover, the 90 % border, a card without power or temperature, nothing recorded) and the example provider's runs.
- `backend/services/host-monitor-runs.test.ts`: written once at a seen and at an unseen end; null when it cannot
  be worked out; open runs per answer and never written.
- `web/host-monitor-data.test.js`, `web/host-monitor-view.test.js`: formats, "n/a", "at least", the holder's
  figures, an older server, the switch's question in its three cases and both directions.
- `tests/host-monitor-view.spec.ts` (browser, fixed answers): the columns, "n/a", "at least", the holder's
  figures, an older server, the switch's sentence.

## Not verified

- **Real cards under load.** The figures of a real run (how well the history covers it, how the energy compares
  with a meter) were not seen: tests and pictures use the example provider and fixed answers.
- The cards' power as the driver reports it against the server's own power meter.

## Next

What a run achieved for that energy: the engines' own figures (requests, tokens per second), first on example
data.
