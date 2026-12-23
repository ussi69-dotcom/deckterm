# Host monitor, slice 10: energy over time (delivery record)

Design: [2026-12-23-host-monitor-energy-design.md](2026-12-23-host-monitor-energy-design.md). Built on
`feature/host-monitor-energy`, on top of what needs a look
([2026-12-23-host-monitor-watch.md](2026-12-23-host-monitor-watch.md)).

## What was built

1. **`web/host-monitor-data.js`.** `energyOver` works out the total, every card and every hour or day from an answer of the
   history; `energyPanel` puts that into words, heights and labels; `energyKeys` names the lines it needs.
2. **`web/host-monitor-view.js`, `web/styles.css`.** The panel below Power: its value, the bars, the line below them, the cards.
3. **Documents.** `CHANGELOG.md`, `CLAUDE.md`, `docs/configuration.md`, the Monitor's line in the guide, a pointer in the design
   of the Monitor's window.
4. **`backend/services/host-monitor.ts`.** The sum of the cards' power is over every card that reports its power.

## Decided while building

- **The server's line of all cards is the total of every step in which it has a figure.** It is the mean of what was read at each
  sample, added up, and also has a card the page does not know of. The cards' own lines added up can say more than was measured,
  so they are the total only in a step without a figure in the server's. More than one percent between the two, either way, means
  that something was not read all the time: the total says "at least", and a sentence says that the cards' figures need not add up to it.
- **A card without a power limit is in the server's line.** Before, only cards that report both were added up, and with one such card
  the total would have said "at least" for good. The limit of all cards together, in the summary, in the toolbar and as the line in
  the Power chart, is told only when every card that reports its power has one; while no card is read, only when every card has one. The
  sum of the memory had the same rule and follows the new one.
- **A step beside a gap of the server's line does not count**, also where the cards' lines go on: it has a figure there, of which nobody
  knows how much was read.
- **One line at most is asked for beyond those of the charts**, the server's own of all cards. With "Summary" or one card chosen the
  total comes from it alone, and a text says where each card's share is.
- **The lines of the power come first in the request**, so that with up to 15 cards the two sums come in one answer. Two answers a
  moment apart could differ where nothing is missing.
- **"At least" goes by the least-covered card**, as for a run, and by the two sums.
- **The two sums are compared as they were recorded**, before the steps beside a gap are left out: leaving them out for one card is no
  sign that a figure is missing in them.
- **The steps beside a gap do not count.** How much of them was read is not known, and "at least" must not be more than was measured.
- **Readings that give no figure are said to be too few**, not to be missing: right after the first start the charts already have lines.
- **The step that is still going counts only for the time that has passed**, up to the moment the answer came. In the 30 days it
  would otherwise count up to an hour that has not been yet.
- **The figures change with the history, not with every redrawing**, and are worked out once per answer.
- **An hour is called by the clock**: when the clock goes back, two bars have the same name.
- **Energy from 100 kWh on has no decimals**, now also in the list of runs, which had one.
- **No button to enlarge the panel**: it has the whole width already and no chart in it.
- **It is a panel of its own beside the charts' list** (`PANELS`), because it has neither a chart nor a value of now.

## Tests

- `backend/services/host-monitor.test.ts`, `web/host-monitor-format.test.js`: the sums with a card without a limit, and what the toolbar says.
- `web/host-monitor-data.test.js`: the arithmetic, the formats, the panel's words, no limit line of all when a card has none.
- `web/host-monitor-view.test.js`: the panel on the stand-in page; the counts of panels and the keys that are asked for.
- `tests/host-monitor-view.spec.ts` (browser, fixed answers): the desktop, a card nobody read, the phone.

## Not verified

- **How the panel looks** is checked by the browser cases only as far as they measure it.
- **Real cards.** No figure was compared with a meter.

## Next

The history could tell how much of each step was read. Then the steps beside a gap would count for exactly that much, and a pause inside
a step would be seen. Nothing else is planned for this panel.
