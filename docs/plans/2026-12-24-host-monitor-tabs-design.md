# Host monitor, slice 15: a line on top, six tabs and an overview: design

Since 29 December 2026 there are three tabs: Overview, Runs (here Measuring) and Server. Services and Cards went
into Overview and Server, the events into a detail at the side; where each part went, and what an old address leads
to, is in [one screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 24 December 2026. Builds on the Monitor's view ([2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md))
and on every part that was added to it since: the holders, the runs and their comparison, the engines, the energy, the disks, who uses
the server, what needs a look, and the server's health.

## What this is

The Monitor is one page that grew with every slice, and whoever opens it scrolls past all of it to find one answer. It becomes:

- **a line on top** that is always there: whether figures are collected, who has the cards, and what needs a look;
- **six tabs**, one per question;
- **an Overview** as the first tab: one screen that says how things are now, each row of which leads to the tab that has more.

It is a change of the page only. The server gets no new route, the page sends no new kind of request, and nothing new is read. Every
part keeps what it says and how it works; it only stands on a tab.

## The tabs

| Tab | Holds |
|---|---|
| Overview | what is on the cards, what runs, what needs a look, how the server is |
| Measuring | the runs: the band over time, "Runs compared", "Earlier runs" |
| Services | who holds the cards, with settings, usage and the engine's own line, and the engines' chart |
| Cards | a tile per card and the cards' charts |
| Server | the server's figures now and its charts, disks and network, who uses it, its health, and the energy of the range |
| Events | everything that needs a look now, and the list of what happened, which is open when the tab is first shown |

Two panels move: the engines' chart stood among the cards' charts and now stands with the holders; the energy stood there too and now
stands on Server, with its heading.

**Which tabs there are.** Overview, Server and Events always. Cards when the server has a card or a provider that may still find one.
Services when the server tells of holders or engines, also when it says that they are not known. Measuring when it answers for its
runs. Before the first summary all are offered. When the chosen tab goes, Overview takes its place. A tab that goes with the
keyboard on it gives it to the chosen one, and one that comes to stand before the chosen one leaves that in sight.

**Which one is shown.** The Monitor opens on Overview. The tab chosen last is kept while the page lives; it is no setting and is not
stored. Whatever leads to a part (a figure in the toolbar, a sentence of what needs a look, a row of the Overview) shows the tab
of that part first, then goes to it with the keyboard's focus as before, also when that tab is the shown one already. A place that is not there
now leads to the top of its tab.

**One state for all tabs.** The range and the choice of cards are the same everywhere. The cursor of the charts ends with a change of
tab: the tab that is shown then says the values of now. The range's control is on every
tab but Overview, the choice of cards on Measuring, Cards and Server (the band's lanes, the charts and the energy follow it), the resolution and the time under the cursor on
the tabs that ask for history. A choice of one card also leaves only its lane in the band on Measuring.
An enlarged chart stays inside its tab, and a change of tab ends it.

## What a tab asks for

Every tab asks for the summary. Beside it:

| Tab | History | Runs | Events | Energy |
|---|---|---|---|---|
| Overview | no | yes | no | no |
| Measuring | no | yes | no | no |
| Services | the engines' lines only | yes | no | no |
| Cards | the cards' lines | yes | no | no |
| Server | the server's lines | yes | no | yes |
| Events | no | no | yes | no |

Showing a tab asks at once for what it needs and what is due. Leaving one causes no request. A key that is held down on the row of tabs
moves by one tab only.

Each tab with charts keeps its history when it is left. On the way back that is drawn, and asked for again only when it is due at the
range's own pace, or when the range, the choice of cards or the lines are other ones by then; lines of another range step back until the
new ones are here. An answer that is still on its way when the tab is left is given up, and asked for on the way back.

A tab without history waits for the runs alone: after a new range the band, the lists and the rows of "Running now" of the one before
step back until the runs of the new one are here. In a long range, whose runs are asked for every minute or more rarely, Overview asks for
them again as soon as the list of holders is another one, or is not known any more or known again, at most every 15 seconds.

The engines' lines on Services depend on the runs, which name the engines that are gone. When the runs come after the tab was shown and
name one that was not asked for, its line is asked for at once.

A tab none of whose parts is there says why in one line: nobody is listed on the cards, who holds them is not known (no list, an old
one, or a paused reader), the server has no card to read runs with, or it does not tell what happened.

All parts are built once and the panels of the other tabs are hidden. A chart that was built while hidden has no width, so the charts
of a tab are resized when it is shown, before they are drawn.

## The line on top

It stays in view with the tabs below it, on every tab. In this order:

1. **The collection**: the state in words, "Example data", an error, and the switch that pauses the reader, all as before.
2. **Who has the cards**, a button that leads to the holders or to the tiles:
   - "Cards free" only when every card's tile says so;
   - "3 of 4 cards held: vLLM · example-model +1": the holder with the most cards by its short name, the first by the cards'
     order among equals, and how many more holders are listed. Every holder's full text with its cards is in the title;
   - " · 1 with no process listed" behind it when other cards are in use without a listed process;
   - "2 of 4 cards in use, no process listed" when that is all there is;
   - "Who has the cards is not known" when the list is not known, the reader is paused, or the figures are old.
   Nothing is said when the server has no card or does not tell of holders.
3. **What needs a look**: the first sentence, which leads to its place, and "+2 more", which leads to the top of Events and puts the
   keyboard on the first sentence there. With nothing to look at, "Nothing needs a look". Nothing is said when it is not known.

Until when somebody has the cards is not known to the page, so it is neither shown nor guessed.

A card that the server says reads busy with no process listed is never among the free ones, also in the moments in which the
figures of now do not bear that out and it is checked again: its tile carries a mark then, and the line counts it as in use.

## The Overview

One screen without charts over time, a table of processes, settings, earlier runs or energy. Every row is a button that leads to
where the rest is.

1. **On the cards now**: per card its name, busy share, memory, power, temperature and who holds it, in the words of its tile. A card
   that was seen before and is missing from the newest reading keeps its row and says since when, as its tile does.
2. **Running now**: at most four runs that go on, those that began last first, with their label or engine, model, cards, beginning and
   length, then "and 2 more". A press selects the run on Measuring; a choice of one card that would hide its lane ends with it.
   With none: "No run is going on" and when the last run ended. While there is no answer for the runs, the
   answer is too old, or nobody reads who holds the cards: "Runs are not known now". That is said as soon as the summary has no list of
   holders, or is old or paused, whatever the last answer for the runs said.
3. **Needs a look**: at most three sentences, then "All 7", which leads to Events. "Nothing needs a look" is said only when the
   server says so, else "What needs a look is not known now".
4. **This server**: one sentence. "1 thing on the server needs a look" counts what holds now and has its place on the Server tab,
   and comes first: a full disk is told also where the server's health is not read. "The server reads healthy" needs both, a health that
   is read and an answer for what needs a look. "The server's health is not read here" only where the server's answer has no field
   for it, "The server's health is not known" where that field is empty (it is switched off, or there is no fresh reading: the page cannot
   tell which), and "The server's health is not known now" when the page got no answer for a while, or none for what needs a look.

A figure that is not known reads "n/a", never 0 and never the value of a neighbour. On a server without cards the first two sections are
not there, and on one that does not answer for its runs the second is not. Before the first summary there is one line in place of all.

## The pure parts

Two files, tested without a page. Both take every text and rule that exists from `web/host-monitor-data.js`.

- **`web/host-monitor-tabs.js`** (`HostMonitorTabs`): `TABS`; `tabsFor(summary, { tellsRuns })`, the ids that are offered;
  `tabOf(place)`, the tab of a panel's series or of a named place, or null; `asksOf(tab)`; `cardsPart(summary, { missedPolls })` and
  `lookPart(summary, { missedPolls })`, the two parts of the line; `cardLine(summary, gpu, { missedPolls })`, a tile's line of who
  holds the card; `knowsHolders(summary, { missedPolls })`, whether it is known now who holds the cards, the one rule for the line,
  "Running now" and Services.
- **`web/host-monitor-overview.js`** (`HostMonitorOverview`): `HEADINGS` and `overview(summary, runs, { missedPolls, nowMs, rangeS, lost })` with
  `cards`, `running`, `look` and `server`. `lost` are the cards that were seen before and are not in the reading, each
  `{ gpu, note }` with what its tile says of that. `runs` is null once the view no longer trusts what the answer says of the present, and
  `rangeS` is the range that answer was asked for. `running.known` and `look.known` tell "none" from "not known". An `id` of a run is
  its key in the band and in the list of earlier runs. All times are the server's, so `nowMs` changes nothing today.

## Names on the page

- The line: class `host-monitor-line`, role `group`, name "Now"; its buttons `host-monitor-line-cards`, `host-monitor-line-look` and
  `host-monitor-line-more`.
- The tabs: class `host-monitor-tabs`, role `tablist`, name "Monitor"; each a button of class `host-monitor-tab`, role `tab`, with the id
  `host-monitor-tab-<id>`, `data-tab`, `aria-selected` and `aria-controls`. Only the chosen one is in the tab order; the left and right arrow
  keys, Home and End move and choose.
- The panels: class `host-monitor-tabpanel`, role `tabpanel`, id `host-monitor-tabpanel-<id>`, named by their tab, with `data-tab`, hidden
  unless shown. The view carries `data-tab` with the shown id.
- The Overview: the sections `host-monitor-overview-cards`, `-running`, `-look` and `-server`, each named by its heading; the rows
  `host-monitor-overview-card`, `-run` and `-concern`; the buttons `host-monitor-overview-more-runs`, `host-monitor-overview-all` and
  `host-monitor-overview-server-line`.
- The view object gets `showTab(id)`, and `open()` takes `{ series, tab }`.

On a phone the row of tabs scrolls sideways inside the sheet and nothing else does, the chosen tab is scrolled into view, and the
line on top may take more than one row.

## Not in this step

- An address for a tab or for a detail.
- A page that says what the Monitor reads.
- A reservation of the cards.
- One file per tab: the view stays one file and one closure.

## Limits

- The line knows only the cards of the newest reading. A card that is missing from it keeps its tile on Cards and its row on Overview; in
  the line it is told by what needs a look, once that holds.
- The moment under a chart's cursor was drawn across the band, and a card that is pointed at marks its holders' rows. These stand on
  different tabs now, and a change of tab ends both, so neither is seen any more.
- "No run is going on" is said of the recorded runs. A card can read busy with no process listed at the same time; the line and
  the card's own row say that.
- The runs are asked for more rarely than the summary, so for some seconds a new holder can stand on a card and not yet under
  "Running now". How long a run lasts is as of the newest answer.
- Runs are asked for only where a card is known. On a server without one "Running now" has no answer.
- "The server reads healthy" says that nothing holds now that needs a look and has its place on Server. It does not say that
  every figure of its health could be read; the Server tab does.
- With a run known from its record alone the last end is the one the record gives; one without an end is left out.

## Tests

No test reads the machine it runs on.

- Which tabs are offered: no summary, no card, no provider, holders and engines absent and not known, with and without runs.
- The tab of every place and of every panel there is, and what each tab asks for.
- Who has the cards: free, one holder, several and their order, two on one card, cards in use without a listed process, a card that is
  checked again, a card that is not in the reading, no list, a paused reader, old figures, example data.
- What needs a look: not known, nothing, one, three.
- The Overview for the same summaries: no, one and six runs that go on, only runs that ended, an end nobody saw, runs from their record
  alone, runs not known; no, three and seven things that need a look; a server that is healthy, that has something to look at, and whose
  health is not read or not known.
- The page: what each tab asks for, a tab that was left and shown again, a new range on a tab without history, runs that come after
  Services was shown, a tab that comes or goes, a press that leads to the tab that is shown, and a pause while nobody is on the cards.
- The page loads both files after the data and before the view.
