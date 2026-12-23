# Host monitor, slice 10: energy over time: design

Date: 23 December 2026. Builds on the Monitor's charts
([2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md)) and follows the rules of a run's energy
([2026-12-22-host-monitor-run-usage-design.md](2026-12-22-host-monitor-run-usage-design.md)). Delivery record:
`2026-12-23-host-monitor-energy.md`.

## What this is

The Monitor draws the cards' power as lines and says what each run used. The panel **Energy** answers a question neither
of them does: how much energy did the cards take today, yesterday, or in each hour of the last day?

It is arithmetic on the page over the history the Monitor asks for anyway. Nothing new is read on the server, and no route
and no type of an answer changes.

## The figures

The history gives the mean power of each card in every step. The energy of a stretch is the sum over its steps of that
mean times the length of the step.

- **A step without a figure** adds nothing and counts as not covered.
- **A step beside such a step** does the same. The history does not say how much of a step was read, and at the edge of a gap it
  may be a few minutes of an hour. A step between two steps with figures counts in full, and so does the first of the range when
  the second has a figure: the history went on before it.
- **The last step** is still going when the answer comes: it counts for the time that has passed in it.

Ordinary sampling leaves no gaps:

- **Steps at the end that wait for their first sample**, begun less than one and a half sampling intervals ago, are not time yet:
  neither covered nor missing. An hour or day that has only such steps has no bar.
- **A single step without a figure between two with figures** counts as read, with the mean of the two, where a step is shorter than
  two sampling intervals. There a sample may come a moment late. Two or more in a row are a gap.

### All cards together

The server records a line of its own for the power of all cards. The panel always has it, and what it is compared with depends on
what is chosen above the charts:

- **"Cards"**: the charts ask for a line per card, and the panel tells each card. Where a step has a figure in the server's line,
  that is its total: it is the mean of what was read at each sample, added up over the cards. A card that is gone, and that the page
  does not know of, is in it too. Only in a step without a figure there the total is the sum of the cards' lines. That sum can say
  more than was measured: one card at 100 W for a whole hour and a second at 200 W that was read for half of it add up to
  300 Wh, where 200 Wh were measured. Where both have a figure and differ by more than one percent, either way, something was
  not read all the time, or the page does not know of a card: the total and that hour or day say "at least".
- **"Summary" or one card**: the total is the server's line alone. In place of the cards one text says to choose "Cards" for each
  card's share.

So the panel asks for one line at most that no chart asks for. It is asked for together with the cards' power, so that
both sums are of the same moment.

## Hours and days

| Range | Bars |
|---|---|
| 5 min to 6 h | none, only the total |
| 24 h | one per hour of the clock |
| 7 d, 30 d | one per day of the calendar |

The clock and the calendar are those of the browser. A step belongs to the hour or day in which it begins. Which one that is
is asked of the calendar for every step and never counted in seconds, so a day of 23 or 25 hours is one bar with its own
length and shifts no other. An hour that comes twice when the clock is set back is two bars.

The first and the last bar of a range are usually only a part of an hour or day. They say so, with the time from which or
until which they count.

## What is not known

The same rules as for a run's energy, for every bar, every card and the total:

| The history covers | The figure |
|---|---|
| at least 90 % of the time | as it is |
| less, on one of the cards | "at least" that much |
| all, but the two sums of all cards differ | "at least" that much |
| nothing | not known: "n/a", or "not known" at a bar; never 0 |

The time is that part of the hour or day which lies inside the range. Cards that were read and drew nothing are a real zero.
When there are readings, but only at the edges of gaps, the panel says that they are too few for a figure. Unlike a run's energy, a figure that covers 90 % or more is not scaled up to the whole time.

## The panel

It stands below the four panels of the cards, over the whole width, in the window and on the phone sheet, and only on a
server with cards.

- **Value**: the total of the range: "Total 3.42 kWh", "at least 3.42 kWh", "n/a". Not a value of now, unlike in the other panels.
- **Bars** of plain elements, each as high as its energy beside the highest one. A bar that is "at least" is striped and has a
  dashed top, also when that is at least zero and the bar has no height; a stretch that is not known is a gap with a question mark. Every bar has its stretch and its figure as name
  and tooltip: "13:00 to 14:00: at least 120 Wh", "Mon 14 Dec: 3.20 kWh". The row is one stop for the Tab key, with the arrow
  keys, Home and End inside it, as in the band of runs. The line below says the bar that is pointed at, also to a finger.
- **Labels** under some of the bars: every sixth hour, every other day of a week, one day a week of a month.
- **Every card** the page knows with its mark, its colour and its energy, or where to find them. These figures are each card's own
  line, so where the two sums differ they may add up to more or less than the total. One sentence below them says so then: "The
  cards' figures need not add up to the total: not every card was read all the time."
- **One sentence**: an estimate from the cards' own power figures, which the Monitor records at its sampling pace, without the rest
  of the server, and what "at least" means.

Energy is told as in the list of runs: watt-hours below 1000, then kilowatt-hours with two decimals below 10, one below 100 and
none above.

The panel has no button that enlarges it. The large view is made for a chart with a shared cursor; the bars have the whole
width already, and nothing more would be seen in them.

## Limits of this slice

- It is an estimate from sampled power, not the reading of a meter.
- The cards only. Processors, memory, fans and the losses of the power supplies are not in it.
- No price.
- The steps of a range are 2 minutes for 24 hours, 15 minutes for 7 days and an hour for 30 days. Where an hour or a day does
  not begin with a step, its edge is off by up to one step.
- A step has one mean, whatever part of it was read. The steps at the edges of a gap are left out for that reason, so beside a gap
  up to two steps that were read are missing in the figure. A pause inside a single step, with figures in the steps around it, is not
  seen as missing time: the step counts in full, also for a card that alone was not read for a part of it. The exact answer would
  need the history to tell how much of each step was read. That is left for later.
- In a step without a figure in the server's line the total is the sum of the cards' lines, and a card that was read for a part of that
  step counts in full.
- The server's line adds up the cards that report both their power and their power limit. A card without a limit is told with its own
  figure and is missing in the total, which then says "at least".
- With "Summary" or one card chosen, nothing says that a card did not report: it is simply missing in the server's line.
- The end of the last step is told by the browser's clock. A clock that is wrong moves that end by at most one step.
- A card that never reports its power leaves the total at "at least" for good.
- A certain day cannot be chosen, only one of the Monitor's ranges.

## Tests

No test reads the machine it runs on.

- The arithmetic on worked examples: steady power, a monitor that began within an hour on all three long ranges, a pause inside a day,
  late and not yet taken samples, a card the summary does not list, a card read for a part of a step, the two sums alike and apart,
  a step without the server's line, gaps, nearly all, half and nothing, a real zero, parts of an hour and a day,
  days of 23 and 25 hours and the hours around them, steps that do not begin at midnight, each card and the sum.
- The formats at their edges.
- The panel's words, heights and labels, "at least", n/a, no cards, and the sentence about the cards' figures only where the sums differ.
- The view on a stand-in page: bars, labels, the keyboard, the text of the bar pointed at, a new range, a refresh, a failure, the lines
  that are asked for with eight cards.
- In the browser, with fixed answers: a total for 15 minutes and bars for 24 hours on a desktop, the summary and one card, the mark of
  "at least" zero, and inside the screen of a phone.
