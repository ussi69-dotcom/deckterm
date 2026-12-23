# Host monitor, slice 10: energy over time (delivery record)

Design: [2026-12-23-host-monitor-energy-design.md](2026-12-23-host-monitor-energy-design.md). Built on
`feature/host-monitor-energy`, on top of what needs a look
([2026-12-23-host-monitor-watch.md](2026-12-23-host-monitor-watch.md)).

## What was built

1. **`backend/services/host-monitor.ts`, `host-monitor-types.ts`, `host-monitor-store.ts`.** `hostEnergy` works out every stretch, every
   card and the total from the history, with the rule a run's energy has; `parseHostEnergyQuery` checks the request. `figuresIn`
   can be told until when the running minute was sampled. The sum of the cards' power is over every card that reports its power.
2. **`backend/server.ts`.** `GET /api/host/energy`, behind the same decision as the history.
3. **`web/host-monitor-data.js`.** `energyEdges` makes the edges of a range by the browser's clock; `energyPanel` puts an answer
   into words, heights and labels.
4. **`web/host-monitor-view.js`, `web/app.js`, `web/styles.css`.** The panel below Power: its request, its value, the bars, the line
   below them, the cards.
5. **Documents.** `CHANGELOG.md`, `CLAUDE.md`, `docs/configuration.md`, the Monitor's line in the guide, a pointer in the design
   of the Monitor's window.

## Decided while building

- **The server works it out, not the page.** The history's answer has one mean per step and not how much of the step was read. The
  page would have to guess that, and "at least" could then be more than was measured.
- **One rule for runs and for this panel**, in one place: from nine tenths on a figure stands for the whole time.
- **The total is a figure of the whole range by that rule, not the sum of the bars.** The bars that are whole stand for all of their
  time; added up, they could say "at least" more than was read.
- **A stretch ends at the newest sample while the next one is not overdue.** Otherwise every new hour would read "at least" for its
  first seconds. The running minute is measured up to the same moment; measured up to now, a part of it would seem not read.
- **The running minute is in the figures**: every sample is written to its minute at once, and a row that is still being written
  counts for the time that has passed in it, as at the end of a run.
- **A finished row counts for no more than its own length and one interval.** Its samples all have the weight of the interval at its
  start; without the limit a quarter of an hour in which the interval was made shorter could count for hours, and a day that was read
  in part would pass for whole. Without the one interval a sample that slips over a full minute would be cut from its row while the gap
  in the row beside it stays, and what was read all the time would say "at least".
- **The total is the server's own line of all cards**, whatever is chosen above the charts. The cards are not added up in its place.
- **A card without a power limit is in the server's line.** Before, only cards that report both were added up. The limit of all cards
  together, in the summary, in the toolbar and as the line in
  the Power chart, is told only when every card that reports its power has one; while no card is read, only when every card has one. The
  sum of the memory had the same rule and follows the new one.
- **Figures of another range go when the chosen one cannot be read**, as the charts' lines do; those of the same range stay.
- **An hour is called by the clock**: when the clock goes back, two bars have the same name.
- **Energy from 100 kWh on has no decimals**, now also in the list of runs, which had one.
- **No button to enlarge the panel**: it has the whole width already and no chart in it.
- **It is a panel of its own beside the charts' list** (`PANELS`), because it has neither a chart nor a value of now.

## Tests

- `backend/services/host-monitor.test.ts`, `host-monitor-store.test.ts`: the energy between edges, the query, the running minute, the
  sums with a card without a limit.
- `backend/host-monitor-api.test.ts`: the route.
- `web/host-monitor-data.test.js`, `web/host-monitor-format.test.js`: the edges, the panel's words, the formats.
- `web/host-monitor-view.test.js`, `web/host-monitor.test.js`: the panel and its request on the stand-in page.
- `tests/host-monitor-view.spec.ts` (browser, fixed answers): the desktop, energy read in part, a failure, the phone.

## Not verified

- **How the panel looks** is checked by the browser cases only as far as they measure it.
- **Real cards.** No figure was compared with a meter.

## Next

Nothing else is planned for this panel.
