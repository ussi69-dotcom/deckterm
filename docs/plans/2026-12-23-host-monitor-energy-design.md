# Host monitor, slice 10: energy over time: design

Since 29 December 2026 the panel stands on the tab Server with a menu of its own for the cards, and tells every
card at once: see [one screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 23 December 2026. Builds on the Monitor's charts
([2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md)) and follows the rules of a run's energy
([2026-12-22-host-monitor-run-usage-design.md](2026-12-22-host-monitor-run-usage-design.md)). Delivery record:
`2026-12-23-host-monitor-energy.md`.

## What this is

The Monitor draws the cards' power as lines and says what each run used. The panel **Energy** answers a question neither
of them does: how much energy did the cards take today, yesterday, or in each hour of the last day?

It is arithmetic on the server over the history the monitor keeps anyway, as a run's energy is. The cards are not asked for
it, and there is no timer and no table for it. The server does it and not the page, because only the server knows how much of
each stretch was read.

## The figures

The page names the moments between which it wants the energy, the **edges**. For each stretch between two neighbouring edges
the history gives the mean power of a line and the seconds that were read. The rule is that of a run's energy, from the same
code (`COVERED_PERCENT` in `host-monitor.ts`):

| The history covers | The figure |
|---|---|
| at least 90 % of the stretch | the mean power times the whole stretch; it is **whole** |
| less | the mean power times the time that was read: "at least" that much |
| nothing | not known: "n/a", or "not known" at a bar; never 0 |

So "at least" is what the readings give, as exact as the limits below say. Cards that were read and drew nothing are a real
zero.

- **The total of the range** is a figure of the whole range by the same rule: its mean is over all that was read, and its time is
  that of all stretches. It is not the sum of the bars, and the bars need not add up to it: a bar that is whole stands for all of
  its own hour, while a total that is "at least" has only what was read of that hour.
- **All cards together** are the server's own line, the power of the cards that report it, added up at each sample. A card that is
  gone, or that the page does not know of, is in it for as long as it was read.
- **Each card** has its own line and its own time that was read.

### Where the last stretch ends

A stretch never goes on beyond now. While the cards are being read it ends at the newest sample: the seconds since then
are not missing, the next sample is only not due yet. A sample stands for the interval that follows it, up to that end. When the
newest sample is two sampling intervals old or older, or the reader is paused, the stretch ends now, and the time since the last
sample shows as not read. An hour or day that has no sample yet is empty and has no bar until its first sample comes or is
overdue.

## The request

`GET /api/host/energy?edges=1800000000,1800003600&cards=0,1`, open to those who may read the history, with the same audit row for
a refusal and none for a read.

- `edges`: 2 to 64 whole seconds since the epoch, ascending, at most 31 days and an hour from the first to the last, the first not
  more than 31 days ago (the history keeps 30).
- `cards`: the cards to be told one by one, at most 32, or none.
- Anything else is a 400 with a short reason.

The answer (`HostEnergy` in `host-monitor-types.ts`) has for every stretch its beginning and end, and for all cards and for each
card that was asked for `energyWh`, `coveredS` (the seconds that were read) and `whole`; and the same for the range, with
`lengthS`.

## Hours and days

| Range | Bars |
|---|---|
| 5 min to 6 h | none, only the total |
| 24 h | one per hour of the clock |
| 7 d, 30 d | one per day of the calendar |

The clock and the calendar are those of the browser, so the page makes the edges:

- The first is the start of the range on the next full quarter of an hour, or on the next full minute in a range without bars. The
  rows of the history begin there: none is cut, and nothing before the range counts.
- Then every start of an hour or a day on the wall clock. The calendar is asked again at each hour and never counted in
  seconds, so a day of 23 or 25 hours is one bar with its own length and shifts no other. An hour that comes twice when the clock is
  set back is two bars.
- The last is now.

The first and the last bar of a range are usually only a part of an hour or day. They say so, with the time from which or
until which they count.

## The panel

It stands below the four panels of the cards, over the whole width, in the window and on the phone sheet, and only on a
server with cards.

- **Value**: the total of the range: "Total 3.42 kWh", "at least 3.42 kWh", "n/a". Not a value of now, unlike in the other panels.
  It is the same whatever is chosen above the charts.
- **Bars** of plain elements, each as high as its energy beside the highest one. A bar that is "at least" is striped and has a
  dashed top, also when that is at least zero and the bar has no height; a stretch that is not known is a gap with a question mark. Every bar has its stretch and its figure as name
  and tooltip: "13:00 to 14:00: at least 120 Wh, read for 30 min of 1 h", "Mon 14 Dec: 3.20 kWh". The row is one stop for the Tab key, with the arrow
  keys, Home and End inside it, as in the band of runs. The line below says the bar that is pointed at, also to a finger; else it says
  how long was read when the total is "at least", and which bars are only a part.
- **Labels** under some of the bars: every sixth hour, every other day of a week, one day a week of a month.
- **Every card** with its mark, its colour and its energy when "Cards" is chosen above the charts; how long it was read is in the
  title of one that is "at least". With "Summary" or one card a text says where they are. When the cards' figures differ from the
  total by more than a hundredth of it, one sentence says so and what may be the reason: a card may have been read for less of
  the time, or the server has a card that is not listed.
- **One sentence**: an estimate from the cards' own power figures at the Monitor's sampling pace, without the rest
  of the server, and what a plain figure and "at least" mean.

Energy is told as in the list of runs: watt-hours below 1000, then kilowatt-hours with two decimals below 10, one below 100 and
none above.

The page asks when the panel is in view: at once for another range, another choice of cards or a new card, then every 30 seconds
for a range with bars and as often as the range has new points for the others. It asks nothing behind a closed Monitor, on a
hidden page or while another chart is enlarged. The answer to an older question is dropped. When a request fails the panel says so;
the last good figures stay if they are of the chosen range.

The panel has no button that enlarges it. The large view is made for a chart with a shared cursor; the bars have the whole
width already, and nothing more would be seen in them.

## Limits of this slice

- It is an estimate from sampled power, not the reading of a meter. A sample stands for one sampling interval, so what is read at
  the edge of a pause is exact to one interval.
- The minute that is being written counts its newest sample in its mean although that sample's interval has only begun, so the
  newest stretch can be off by one sample's worth for at most a minute.
- The cards' own power figures only. Processors, memory, fans and the losses of the power supplies are not in it.
- With a sampling interval that does not divide a minute a short range can read "at least" although nothing is missing: the time
  before the first sample in the range counts as not read. The usual 5 seconds divide it.
- The history keeps rows of a minute, and of a quarter of an hour for what is older than 48 hours, and a row does not say which of
  its seconds were read. A stored row can count up to one sampling interval more than was read. A sample that slipped over the
  row's edge is made up for by the row beside it, and so is one too many with an interval that does not divide the row. After a
  change of the interval inside a row, or a clock that was set back and filled it twice, it is not; when only a part of such a row
  was read, the row can still count for its whole length and that one interval.
- A stretch that was read for less than nine tenths counts only the time that was read; one that was read for nine tenths or more
  is taken as a whole, at the mean of what was read.
- The total is of the cards that reported their power. That one of them was not read for a while shows in its own figure, not in
  the total.
- No price.
- A certain day cannot be chosen, only one of the Monitor's ranges.
- The edges are of the browser's clock. The server cuts them at its own time.

## Tests

No test reads the machine it runs on.

- The service: reading that began late and stopped before now, a pause across an edge, the nine tenths beside a run's, the total by
  the same rule (twelve hours of 24 not read, two days of 30 not read, no more than the time that was read), a day in which the interval was
  changed, each card and one that
  is not asked for, a real zero, a stretch that has not begun, every second of a new hour at every phase of the sampling, a reader
  that falls silent, a pause.
- The query's bounds; the route's answer on example data, its refusals and its audit rows.
- The edges: every range, quarters and minutes, days of 23 and 25 hours, an hour that comes twice, a zone that is half an hour off.
- The panel's words, heights, labels and keys, "at least" with the time that was read, n/a, and the sentence about the cards' figures.
- The view on a stand-in page: when it asks and when not, an older answer, a failure, a server without the route, bars, the keyboard,
  the text of the bar pointed at.
- In the browser, with fixed answers: a total for 15 minutes and bars for 24 hours on a desktop, energy read in part, a failure, the
  summary and one card, the mark of "at least" zero, and inside the screen of a phone.
