# Host monitor: one screen for what runs, details at the side: design

Date: 29 December 2026. Builds on [the tabs](2026-12-24-host-monitor-tabs-design.md) and [the details](2026-12-24-host-monitor-details-design.md).

## Why

What runs on which cards, how fast, and what ran before stood on three tabs, and a cursor ends with a change of tab. So "what ran when the
throughput dipped" could not be answered on one screen, and the first tab had no chart at all.

## Three places

| Tab | Holds |
|---|---|
| Overview | what runs now by card, the lanes of the cards over time, tokens per second, the cards over time, the services that the host defines, the alerts, one line of the server |
| Runs | every run, and the comparison by configuration; before it was called Measuring |
| Server | the server's own figures, its health, who uses it, the processes on the cards, the energy |

The events are a detail at the side: the alerts, which are what needs a look now, then the event history of the range.
The charts of the cards are one place with two menus. Old addresses lead to the new places.

**Overview, from top to bottom.** *Running now*: a column per card, and above the cards of a model its name, engine, tokens per second,
queue, beginning. *What ran on the cards*: a lane per card, coloured by model. *Tokens per second*: a line per model in the same colours,
and below it "Which model ran when". *The cards over time*: their power together, or what its two menus choose. *Defined services*, only where
the server tells of them. The lanes and the charts share one time axis and one cursor. The usual range is 6 hours. Who has reserved the
cards stands above all of it where the server tells it, the alerts and the line of the server below.
On a page that is not narrow, the cards, the lanes and the tokens are in view without scrolling.

## Running now, in detail

- The columns are in the order of the cards' numbers. Those of a card that was seen before and is missing now, and of one that only the
  list of holders names, stay: their figures read "n/a".
- A head stands over the cards of one holder. When these do not lie side by side, it stands over each group of them and names all of its
  cards for who hears it. Two holders on one card have their heads one below the other, and the card has the colour of the first.
- The bar of a card has the colour of the model on it. A card without a head says why: "Free", "No process listed", "Busy, no process
  listed", or since when it is missing.
- Since when and for how long is told by the holder's run, and while the runs do not have it, by the holder's own start. A press on a
  head opens that run; without a known run it leads to the holder's row under "Processes on the cards" on Server, and from a server that
  sends no reference to the run under Runs.
- A card's title and its spoken text have its model and the temperature at which it slows down. A card whose figures are not of now says
  when they were read last. Pointing at a card makes its line stand out in the charts below.
- With no holder the part says "No run is going on" and when the last run ended, which opens it. While it is not known who holds the
  cards it says that and calls no card free; the heads of an older list stay, stepped back.
- In a narrow window (under 720 px) it is a list: a head, then its cards, two beside each other.

## The lanes and the charts

- Every card has a lane, whatever is chosen for the charts. A press on a segment opens its run at once. The segments
  keep the arrow keys of the band under Runs, whose code they share, and what was not read is hatched as there.
- The plots begin behind an axis of the same width in all charts, so that a moment is at one place in all of them and in the lanes.
- "Run history" on Runs is open as the Monitor opens; who closes it by its line keeps it closed until the Monitor is closed.
- "Tokens per second" and its table are there only while the server reads engines.
- An enlarged chart has the room for itself: every other part of the tab goes until it is brought back.

## The cards over time

One place with two menus in its head. *Figure*: Power, Busy, Memory, Temperature, All four. *Cards*: All together, Each card, or one of them.
The Monitor opens with the power of all together.

- Only the lines that are shown are asked for, together with the engines': one request has room for sixteen lines, and what does not fit
  comes with a second one. Four figures of four cards are sixteen by themselves.
- A figure of the toolbar, a sentence or an old address that means one of the charts chooses its figure.
- The choice of cards is one for the whole Monitor. Runs has a menu of it for its lanes and Server one at the energy; both have "All cards"
  in place of the first two, as a line for all of them together says nothing there.
- The energy told each card only with "Each card" chosen, and otherwise a sentence that sent there. Now it tells every card, or the chosen one.

**The menu** is one for all of these: a button that says what is chosen, with `aria-haspopup` and `aria-expanded`. The arrow keys open it and go
through it, Home and End too; Escape gives the keyboard back to the button, before it closes anything else; Tab or a press outside closes it.
One is open at a time, and none reaches over the Monitor's edge.

**The range** has a button each for 15 min, 1 h, 6 h and 24 h, and a menu beside them for 5 min, 7 days and 30 days; while one of these is
chosen the menu's button says so and none of the others does. In a Monitor under 720 px one menu has all seven.

**"More"** on the line on top has what is needed seldom: "Data sources", which is what the Monitor reads, and "Pause GPU sampling" for who
may. While it is paused, "Resume" stands on the line itself. The question before either, what it says about running jobs and who may answer it stayed as they were.

## The events, at the side

- They open from the line on top ("No alerts", or "+n more"), from "All n" on Overview, and from an
  alert that has no place of its own. The keyboard goes to the first alert.
- They are asked for while they are open, or a card's detail is, and else not at all.
- They are a detail as any other: an address, "Back", "Close", Escape, beside the tab or in its place, and they stay open over a change of
  tab. As the range is theirs too, its buttons stay where they cover the tab, and the range chosen there is kept on the way out.

## Addresses

New addresses name only the three tabs. An old one is read as the table says and written in the new form at once, in the same entry of the
browser's history.

| Address | Leads to |
|---|---|
| `monitor=measuring` | `monitor=runs` |
| `monitor=cards` | `monitor=overview&cards=each&figure=all`; a card that it names stays chosen |
| `monitor=services` | `monitor=overview`, scrolled to the services, or at the top when there are none |
| `monitor=events` | `monitor=events&from=overview`, the events over Overview |
| `from=` one of these | the detail over the same new tab; closing it reaches that |

`cards` is `each` or the number of a card, and left out for all together; `cards=summary` of before means that too. An old address without
`cards` meant a line for each card, which is kept only for the tab Cards, as only there it was seen. `figure` is `busy`, `memory`,
`temperature` or `all`, and left out for the power.

## Where every part went

Nothing that the Monitor told is gone.

| Before | Now |
|---|---|
| Cards: a tile per card with busy share, memory, power, temperature | the card in "Running now" |
| — the temperature at which it slows down, its model | the card's title and spoken text, and its detail |
| — who holds it | the head over it; without one the words on the card |
| — "Last reading", "Missing since", "Example data" | the note on the card; that all of it is example data says the line on top |
| — "Details" beside a tile | a press on the card |
| — a tile pressed, to see that card alone | the menu Cards |
| — a tile pointed at, its line stands out | a card of "Running now" pointed at |
| — the choice Summary, Cards, one card | the menu Cards |
| — four charts, their limits, legends and enlarging | "The cards over time" |
| — no card known yet | a sentence on Overview |
| Services: the services that the host defines | Overview, below the charts; the line on top says how many are ready and leads there |
| — the table of the holders | Server, "Processes on the cards", behind who uses the server |
| — the strip of cards under a holder's row | the cards of "Running now"; what a holder has on each card is the title of its memory, and in the card's detail |
| — no process listed, or not known who holds the cards | the same sentences in that part |
| — a tile and a row that light each other | gone with the tiles; a row's cards lead to their details |
| Events: what needs a look, what happened, their empty sentences | the detail of the events |
| Overview: "Power, all cards" | "The cards over time" as it opens |

## The names

Only what is shown or read out changed; addresses, classes, fields and the names in the code stayed.

| Before | Now |
|---|---|
| Earlier runs; Runs compared (2 configurations) | Run history; Compare configurations (2) |
| Holders; Who holds the cards; the column Holder | Processes on the cards; on a card's detail "Processes on this card now"; the column Process |
| What is read; What the Monitor reads, as the title of that place | Data sources |
| From, To, Mean, Highest of a model's run | Started, Ended, Average, Peak |
| Mean power; "mean …, highest …" over a card's time | Average power; "average …, peak …" |
| Middle; Lowest to highest | Median; Lowest–highest |
| Energy so far | Energy used |
| 4 of 4 cards held: … · 1 with no process listed | 4 of 4 cards in use: … · 1 more with no process listed |
| Who has the cards is not known | Which cards are in use is not known |
| Needs a look; Nothing needs a look; 2 things need a look | Alerts; No alerts; 2 alerts, and "2 alerts when last read" where that is past |
| Events, as the name of the list of what happened | Event history |

Some words stayed, as the new one would say something else:

- "Mean 55%" of the cards' busy share, in the chart's value and legend and in the toolbar: that is a mean over the cards in one moment, and
  "Average" is the word for one over time.
- "Highest 12% · Memory" of the pressure: the highest of three lines now, not a peak over time.
- "Who has reserved the cards": a reserved card need not be in use.
- "Something else needs a look": the sentence for one alert of a kind that only a newer server knows.
- "What the Monitor read meanwhile" in a run's detail: that is about one stretch of time.
- "Its cards so far" of a run that goes on.

## One rule for a press

A press opens the thing at the side: a model or a segment its run, a card the card, a moment in a chart who was on each card then.
It never filters by itself. The page narrows only by "Only this model / card / time" in that panel, by the menu Filter, or by dragging over
a chart; each filter is a chip that can be taken away. What runs now and the alerts are never filtered, so that a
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
- **Another tab** keeps a run, a card and the events beside it, on every tab. A service stays on Overview, where its list is, and closes on
  the others. An address can still name any tab under a detail.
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
- A run's own detail draws its line in the same colour, and the band under Runs its segments. The lanes there have the marks of
  their cards, as the cards in the tables of that tab, and not their colours.

## Steps

1. Overview gets the map of the cards, the lanes, the tokens and the power, with the range, which is 6 hours when the Monitor is opened.
   All tabs stay.
2. The detail at the side of the content on a wide page. It ships alone: before it the tab under a detail was always hidden and asked for
   nothing.
3. Three tabs, the menus, plainer labels, old addresses, and the choice of busy, memory and temperature beside the power, which was a part
   of step 5: the tab Cards could not go without it.
4. Filters, and a stretch of time chosen in a chart.
5. The choice of figure at the engines' chart (queue, time to first token, cache), and the panel of a moment.

## Decided against

A press that filters (content would vanish without a word why), tiles that can be moved, a tab for the services, and calling one run
better than another: the comparison says how configurations lie to each other and no more.

## What it asks for

Nothing new is read from the cards or the engines. Overview asks for the history at the range's own pace: the engines' lines and those of
"The cards over time". As it opens that is one request, with the total power and at most fifteen ports. It asks for the services too, where
the server tells of them, and so does Server, which names them beside the processes.
