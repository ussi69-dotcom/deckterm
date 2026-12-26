# Host monitor, slice 5: what a run used: design

Date: 22 December 2026. Builds on
[2026-12-22-host-monitor-runs-design.md](2026-12-22-host-monitor-runs-design.md) (the record of runs) and on
the history of the first slice ([2026-12-22-host-monitor-design.md](2026-12-22-host-monitor-design.md)).
Delivery record: `2026-12-22-host-monitor-run-usage.md`.

## What this is

The record of runs says who held which card from when to when. The history says what every card
did at every minute. Put together they answer the question asked of every run: **what did it
use?** How busy its cards were on average, how hot they got, how much power they drew and how
much energy that was.

Nothing new is read for this: no query of the cards and no question to an engine. It is
arithmetic over figures the monitor already keeps.

## The figures

For one run, over the cards it held and the time from its first sight to its end (or to now):

| Figure | How |
|---|---|
| Busy share, mean | the mean of its cards' busy share over that time |
| Power, mean | its cards' mean power, added up |
| Energy | each card's mean power times the run's length, added up, in watt-hours; a card the history covers for less than 90 % of the run counts only for its covered time |
| Hottest | the highest temperature one of its cards reported |
| Covered | how many seconds of the run the history has power figures for, on the card it covers least |

They are **the cards' figures, not the run's alone**: when two holders shared a card, each is
told the whole card's. The page says so where it shows them.

The history is kept by the minute for 48 hours and by the quarter of an hour for 30 days, so the
figures are exact to those steps: a run of a few seconds gets the figures of its minute.

## When they are worked out

- **A run that ended**: once, when its end is written, and kept with the run. They then outlive
  the finer history, and an answer costs no arithmetic for them.
- **A run that is still going**: with every answer, up to now. Few runs are open at a time.
- **A run recorded before this slice**, or one whose history could not be read: no figures; the
  page shows "n/a" and never a zero.

A run that ended while nothing was read (a pause, a restart) gets the figures up to its last
sight.

## The answer

`GET /api/host/runs` carries `usage` with every run: the five figures, or `null`. No new
route and no new right: who may read the runs reads this.

## The page

- **Earlier runs**: two more columns, the mean busy share and the energy; the hottest and the
  mean power are in the row's fuller text.
- **The band**: the text of the run pointed at says the same in one sentence.
- **Holders**: a holder that has a run still going shows its mean busy share and its energy so
  far, beside "Running".
- Energy under a kilowatt-hour is told in watt-hours. When the history covers less than 90 % of
  the run on one of its cards, the energy is "at least" that much and the text says how much of
  the run is covered. (A reader's samples come a little further apart than its interval, so a
  history without a gap covers slightly less than the whole: that is not "at least".)
- The question of the quiet switch adds one sentence while something holds the cards: switching
  the reader then changes the conditions inside a running job.

## Limits of this slice

- Shared cards: see above. What a run alone used is not known to the monitor.
- The server's own power (processors, fans, power supplies) is not in these figures: they are the
  cards' power as the driver reports it, a one-second average with an error of a few watts.
- The figures of a short run are those of the minutes it touched.
- A holder's process starts before it holds memory on a card, so a run's own start lies before
  the monitor's first sight of it. That head counts like any other time the history does not
  cover: the energy reads "at least" only when it makes the cover fall under 90 %. The energy of a
  run that began while the holders were not read is always "at least": how long it held a card
  before is not known.
- Covered time is counted in whole seconds, on the server and in the page alike.
- For a run that is still going the figures are worked out at most once a minute, and afresh at
  once when the holders stop being read: they never reach past what is known of the run.
- A row of the history is weighted by the sample interval that held in its minute; the monitor
  keeps the times at which its interval was changed. A stored row can count up to one sampling
  interval more than was read. A sample that slipped over the row's edge is made up for by the row
  beside it; after a change of the interval inside the row, or a clock that was set back and filled
  it twice, it is not, and a row that was read only in part can then count for its whole length and
  that one interval. A row in which sampling began or stopped can weigh a little wrong.
- The minute that is still being written covers no more than the time that has passed in it.
- With an interval that does not divide a minute, a stretch that begins or ends inside a minute
  can be credited up to one interval too little or too much; too little reads "at least" sooner
  than it must.
- What a run achieved for that energy (requests, tokens) needs the engines' own figures.

## Tests

- The store: means, maxima and covered seconds of a series over a stretch, from the minute and
  the quarter steps, with gaps, on a temporary file.
- The record: figures written once at the end, for a seen and an unseen end; none for a run
  without history; open runs worked out per answer; a file from before this slice.
- The page: both columns, "n/a", "at least", the holder's figures, on a stand-in page and in a
  browser with fixed answers.
