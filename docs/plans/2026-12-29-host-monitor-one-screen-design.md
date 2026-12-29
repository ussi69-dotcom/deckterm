# Host monitor: one screen for what runs, details at the side: design

Date: 29 December 2026. Builds on [the tabs](2026-12-24-host-monitor-tabs-design.md) and [the details](2026-12-24-host-monitor-details-design.md).

## Why

What runs on which cards, how fast, and what ran before stood on three tabs, and a cursor ends with a change of tab. So "what ran when the
throughput dipped" could not be answered on one screen, and the first tab had no chart at all.

## Three places

| Tab | Holds |
|---|---|
| Overview | what runs now by card, the lanes of the cards over time, tokens per second, power, one line of the server; the services that the host defines |
| Runs | every run, and the comparison by configuration |
| Server | as it is, with the energy |

Events becomes a panel behind the line of what needs a look. The charts per card move into a choice at the lanes and at the power chart.
Old addresses lead to the new places.

**Overview, from top to bottom.** *Running now*: a column per card, and above the cards of a model its name, engine, tokens per second,
queue, beginning. *What ran on the cards*: a lane per card, coloured by model. *Tokens per second*: a line per model in the same colours,
and below it "Which model ran when". *Power, all cards*. The lanes and the two charts share one time axis and one cursor. The usual range is
6 hours. Who has reserved the cards stands above all of it where the server tells it, what needs a look and the line of the server below.
On a page that is not narrow, the cards, the lanes and the tokens are in view without scrolling.

## Running now, in detail

- The columns are in the order of the cards' numbers. Those of a card that was seen before and is missing now, and of one that only the
  list of holders names, stay: their figures read "n/a".
- A head stands over the cards of one holder. When these do not lie side by side, it stands over each group of them and names all of its
  cards for who hears it. Two holders on one card have their heads one below the other, and the card has the colour of the first.
- The bar of a card has the colour of the model on it. A card without a head says why: "Free", "No process listed", "Busy, no process
  listed", or since when it is missing.
- Since when and for how long is told by the holder's run, and while the runs do not have it, by the holder's own start. A press on a
  head opens that run; without a known run it leads to the holders under Services, and from a server that sends no reference to the run
  under Measuring.
- With no holder the part says "No run is going on" and when the last run ended, which opens it. While it is not known who holds the
  cards it says that and calls no card free; the heads of an older list stay, stepped back.
- In a narrow window (under 720 px) it is a list: a head, then its cards, two beside each other.

## The lanes and the charts

- Every card has a lane, whatever is chosen for the charts of the other tabs. A press on a segment opens its run at once. The segments
  keep the arrow keys of the band under Measuring, whose code they share, and what was not read is hatched as there.
- The first plot begins behind an axis of the same width in both charts, so that a moment is at one place in all three.
- "Tokens per second" and its table are there only while the server reads engines. They stood under Services, and whatever led there
  leads to Overview.
- An enlarged chart has the room for itself: every other part of the tab goes until it is brought back.

## One rule for a press

A press opens the thing at the side: a model or a segment its run, a card the card, a moment in a chart who was on each card then.
It never filters by itself. The page narrows only by "Only this model / card / time" in that panel, by the menu Filter, or by dragging over
a chart; each filter is a chip that can be taken away. What runs now and what needs a look are never filtered, so that a
forgotten filter cannot hide a running model. Below 1100 px the panel takes the content's place.

## A detail at the side

- While the Monitor is at least 1100 px wide, its scrollbar included, an open detail is a panel of 440 px on the right, at every tab. The
  tab beside it goes on as without it: requests, cursor, marks, range, an enlarged chart. The charts are resized once. In a narrower
  Monitor the detail covers the content, which then asks for nothing. The width decides at any time, and the detail stays open.
- The tab and the panel follow the rules for a narrow window by the width that each has itself: the charts of a detail lie one
  below the other, and the tab beside it can have one column of charts too.
- The tab scrolls with the view as before, and the panel by itself; the bar on top stays over both.
- **A press on another row** in the tab shows that one in the same panel and replaces the entry in the browser's history. A way that
  leads on inside the panel, from a run to its card, adds one. The row, segment or head whose detail is open has a frame, a name is in
  strong text, and both have `aria-current`. The open one pressed again leads to the beginning of its detail.
- **The way out** is "Close" (an x), which leaves every detail at once, or "Back" while another detail is behind this one, one step. Both,
  and Escape, keep the tab, the range and the choice of cards of now, and the entry that is reached gets them. The browser's own Back goes
  to what the entry before says. The keyboard goes back to the row that was pressed last; when it is in the tab by then, it stays there.
- **A press in the tab while another detail is behind** the open one replaces only the open one: "Back" still leads to the one behind.
- **Another tab** keeps the detail beside it where it has rows of its kind: a run and a card on Overview, Measuring, Services and Cards, a
  service on Services. On the others it closes. An address can still name any tab under a detail.
- **What the Monitor reads** has wide tables and covers the content at every width. "Back" leads to the detail beside the tab again.

## A colour is a model

Cards and models shared one set of colours. A model gets its colour by the order in which the models of the range began, the same one
in the lanes, the chart and the table; cards are told apart by number and place. Where a card's own line is drawn, its mark stays.

- A model is its full name with its engine. One that is on the cards and in no run yet comes behind those of the runs. A program without a
  model has a colour by its name, as it has segments too.
- One model on two ports has two lines in one colour, each with a pattern of its own. More models than colours begin the colours again
  with other patterns.
- A line of which nobody knows whose it is has the server's look.
- The order is that of the shown range: with another range, or when the oldest run leaves it, a colour can change, everywhere at once.
- A run's own detail draws its line in the same colour. The band under Measuring keeps the colours of the cards.

## Steps

1. Overview gets the map of the cards, the lanes, the tokens and the power, with the range, which is 6 hours when the Monitor is opened.
   All tabs stay.
2. The detail at the side of the content on a wide page. It ships alone: before it the tab under a detail was always hidden and asked for
   nothing. The Monitor's window opens 960 px wide, so the panel is at the side once somebody makes it wider.
3. Three tabs, the menus, plainer labels, old addresses.
4. Filters, and a stretch of time chosen in a chart.
5. The choice of figure at the charts (queue, time to first token, cache; busy, memory, temperature), and the panel of a moment.

## Decided against

A press that filters (content would vanish without a word why), tiles that can be moved, a tab for the services, and calling one run
better than another: the comparison says how configurations lie to each other and no more.

## What it asks for

Nothing new is read from the cards or the engines. Overview gains one request for the history at the range's own pace: the
engines' lines and the total power, within the sixteen lines of one request, so at most fifteen ports. Services has no history any more
and asks for none.
