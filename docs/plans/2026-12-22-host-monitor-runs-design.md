# Host monitor, slice 4: runs over time: design

Since 29 December 2026 the band stands on the tab Runs, and "Earlier runs" is "Run history": see [one
screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 22 December 2026. Builds on
[2026-12-22-host-monitor-holders-design.md](2026-12-22-host-monitor-holders-design.md) (who holds the cards
now) and on [2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md) (the Monitor's
charts). Delivery record: `2026-12-22-host-monitor-runs.md`.

## What this is

The holders table says who holds the cards now. The charts say how busy the cards were. What
connects the two is missing: **which engine and model was on a card when** that curve was drawn.
On a server where runs follow each other, sometimes every few minutes, that is the question
asked of every chart: "what was running at 14:20?".

This slice makes the monitor keep its own record of **runs** and shows it in two places:

- a **band above the charts**, one lane per card on the same time axis as the charts, with one
  segment per run;
- a **list of earlier runs** under the band, opened on request: who, model, cards, from when to
  when, how long, and the most memory held.

Nothing is asked of a container runtime or a scheduler: a run is what the monitor itself saw.

## What a run is

A run is one holder (see the previous slice) from the first list of holders it appeared in to the
last. Its identity is the holder's: a container id, or a process id with its start time, so two
runs that reuse a name or a port are two runs.

| Moment | What is written down |
|---|---|
| A holder appears in a list | a new run: first seen now; the holder's own start time when it reports one |
| It is in the next list too | last seen now; its cards are added to the run's set; the most memory so far is kept; when the list names no engine for it, the engine, the model and the settings the run had stay |
| It is missing from a list | the run ends at the time of that list |
| No list for a while (a pause, a restart of the server, failed reads) | nothing: open runs stay open |
| The first list after such a gap | holders still there go on as the same run; the others end at the time of that list, marked "ended unseen"; new ones are marked as begun unseen (`beganUnseen`), as are those in the first list ever |

A run's times are therefore exact to one interval of the holders' list (15 seconds by default),
and a run that came and went between two lists is not recorded at all. Both are said in the page.

## Storage

Runs live beside the history, in the same file of the state folder (`host-monitor.sqlite`; the
example provider's in its own file), in one table. A run keeps the holder's descriptive fields
as last seen: the same fields the summary already shows, and nothing more (no command line, no
argument outside the fixed list). The engine, its model and its settings are those of the last list
that named an engine: a list that names none takes nothing away, and one that names an engine replaces
all three. While an engine ends, its main process can be gone before its renamed workers, and the run
would otherwise be stored without its engine, missing from the comparison of runs and listed without a
name. The limit: a container that goes on for long with something that is no engine keeps the name of
the engine it had.

- Kept for 30 days after their end, like the coarsest tier of the history; at most 5000 runs,
  the oldest ended ones go first.
- Stretches without a list of holders are kept too, so that the page can tell "nobody was read"
  from "the cards were free".
- Writing is one small statement per change of a run, not per list: a run that just goes on is
  written at most once a minute.

## The route

`GET /api/host/runs?rangeS=...` answers with the runs that overlap the range (oldest first, at
most 200, the newest kept when there are more) and with the unread stretches (at most 200: of
more, those with the shortest reads between them are told as one, so none is dropped). It sits behind the
same decision as the history: owners and administrators, a refusal is written to the audit log.
The ranges are those of the history.

## The page

- **One panel, "Runs", between the holders and the charts**, so that the charts stay within
  reach and the band's cursor line is seen while a chart is pointed at.
- **Band.** One lane per card with its mark, the time axis of the chosen range. A segment is a
  run on that card: its label is the engine and the model (or the program) when the segment is
  wide enough; pointing at it or focusing it writes who, from when to when and for how long
  under the lanes, and its screen-reader text says the same. A run that is still going reaches
  the right edge. An unread stretch is hatched in a neutral tone over the lanes, also over a
  run that was seen before and after it; a run that ended unseen ends at its last sight. Two
  runs on one card at the same time lie below each other in its lane. The band follows the
  range of the charts and their refresh: the runs are asked with the history, at most every 15
  seconds while the range stays and at once for another range (the answer comes from the record
  and causes no query of the cards). The moment under the charts' cursor is a line across the
  lanes. The band is one stop for the Tab key; the arrow keys move between its segments.
- **"Earlier runs".** A line under the band with the number of ended runs in the range; opened,
  it lists them newest first: who, model, cards, started, ended, duration, the most memory
  held. Ten rows, then "Show more". Choosing an ended run in the band opens the list and
  highlights its row; choosing a row highlights its segment.
- **Times.** A run's start and duration count from the holder's own start when that is older
  than the monitor's first sight of it; the segment begins at the first sight. A run that ended
  unseen is told as "after" its last sight and "at least" that long. For a run that began unseen the
  holder's own start is no date, because a container can be up for days before it takes a card: it is
  told as begun "before" its first sight, and its length counts from there and reads "at least", here
  and in the events.
- **How fresh.** A run is drawn as still going only while the newest answer about the runs is
  at most 45 seconds old by the page's own clock. After that its segment ends at that answer
  and the time since is hatched; a failed request says so in the panel's text line. On ranges
  over an hour, where the runs are asked for every one or five minutes, the limit is 45 seconds
  past the next regular request (90 seconds up to 48 hours, 330 seconds beyond) while no
  request has failed.
- **One card chosen** (the mode menu): the band shows that card's lane only.
- With no run and no unread stretch in the range, the band says "No run in this range" in one
  line and the list is not offered. On a server that does not have the route, the panel does not
  appear, and the page does not ask again.

Colour: a segment has its card's colour, as everything of a card does; different runs on one
lane are told apart by their labels and by a gap between segments, not by colour.

## Limits of this slice

- A run shorter than one interval of the holders' list can be missed, and the ends of a run are
  exact to that interval.
- What a run achieved (requests, tokens per second) is not known to the monitor; that needs
  the engines' own figures and a decision of the host's owner.
- The band shows which run held a card, not how much of the card's busy share was its own when
  several holders shared the card.
- A run is drawn on every card it held memory on at some time, for its whole length. A holder that
  moved from one card to another is shown on both; when it took or left a card is not recorded.
- A run recorded before the mark `beganUnseen` was kept counts from its holder's own start, also when it
  began while the holders were not read.
- A container that takes a card while the holders are read is told with its own start, however long it was
  up before.
- While the file cannot be written, the record goes on in memory and is written when it can be
  again; of more than a thousand runs that ended in that time the oldest are lost.
- The example provider's runs repeat with its cycle.

## Tests

- The record: appear, go on, disappear, a gap with and without the holder coming back, a restart
  of the server in the middle of a run, a holder that changes cards, pruning by age and by count,
  the write-at-most-once-a-minute rule, on an injected clock and a temporary file.
- The route: who may read, the range check, the cap and its mark, the audit row.
- The page: segments and their places for a range, a run that began before the range or is still
  going, unread stretches, one card chosen, the table and "Show more", the cursor line, on a
  stand-in page and in a browser with fixed answers.
