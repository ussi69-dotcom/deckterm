# Host monitor, slice 2: the Monitor window with charts over time: design

Since 29 December 2026 the cards stand on Overview, in "Running now", and their charts are one place with two
menus: see [one screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 22 December 2026. Builds on [2026-12-22-host-monitor-design.md](2026-12-22-host-monitor-design.md)
(slice 1: the sampler, the history and the GPU group in the toolbar). Delivery record:
`2026-12-22-host-monitor-view.md`.

## What this is

The toolbar's GPU group answers "is anything running right now". The **Monitor** answers the next
questions without a command being typed: on which card, since when, how hot, how much power, and
what the server itself did meanwhile. It is what `nvtop` or `btop` show at a glance, plus history
from five minutes to thirty days.

A click on any figure of the GPU group, on the CPU or RAM chip, or on the action "Monitor" (More
menu, tools sheet, command palette) opens it: a movable, resizable window on desktop, a
full-height sheet on phones. It is offered only to the people the summary route answers (owners
and administrators; see slice 1).

## Layout

Default window 960 x 680. From top to bottom, with one vertical scroll for the content:

1. **State line** (the first line of the view): "Live · 3 s ago", "GPU sampling paused", "Pausing",
   "Cannot stop the reader", "No fresh data for 40 s", "Example data"; on the right the switch
   "Pause GPU sampling" / "Resume GPU sampling" for those who may flip it.
2. **Controls** (stay in view while the content scrolls): what the GPU charts show (`Cards`, the
   default: one line per card; `Summary`: one line for all cards; or one chosen card), the range
   (5 min, 15 min, 1 h, 6 h by default, 24 h, 7 d, 30 d), the resolution in words ("5 s samples",
   "1 min averages", "15 min averages"), and the time under the cursor.
3. **One tile per card**: card number with its series mark, the busy share large, a bar for it;
   memory held of total with a thinner neutral bar; temperature and the temperature at which the
   card slows down; power and its limit. One to four cards share one row, five to eight make two
   rows. A click on a tile picks that card for all four GPU charts; a second click goes back to
   `Cards`. Hover or focus only highlights its lines.
4. **Four GPU panels**, two by two: busy share, memory held, temperature, power. Since
   [2026-12-23-host-monitor-energy-design.md](2026-12-23-host-monitor-energy-design.md) the energy of the range
   stands below them.
5. **The server**: a row with CPU, memory and load now, then three panels for their history. From
   a content width of 1280 px the server's panels form a third column beside the GPU panels.

Below 900 px of content width the tiles form two columns; below 720 px the charts form one
column, the range becomes a menu and the switch moves into a "more" menu; below 360 px the tiles
form one column too. The rules follow the width of the window itself (container queries), so
they also hold when the window is docked or narrow, and a phone gets them through its width.

## One panel for every figure

All charts use the same panel:

- **Header**: the figure's name, its value now (which stays current while the cursor moves
  through history), and a button that enlarges the panel to the whole content area (Escape goes
  back to the same scroll position and focus).
- **Chart**: straight segments, no smoothing. Raw samples as they are; for the minute and quarter
  tiers the line is the average and a translucent band joins minimum and maximum. A gap in the
  data is a gap in the line and in the band; nothing is interpolated, filled with zero or carried
  forward.
- **Limits**: a thin dashed neutral line with its name ("Limit 300 W", "Slows down at 90 °C",
  "Capacity 48 GiB"). A reading above a limit is drawn at its full height.
- **Legend**: one entry per line with its mark and the value under the cursor, or the newest
  value when there is no cursor; "n/a" where a card reports nothing or the cursor is in a gap.
- **One sentence** that says what the figure means.

| Panel | Value now | Vertical axis | Sentence |
|---|---|---|---|
| GPU busy | mean of the cards | 0 to 100 % | Share of time in which the card ran anything, however little. |
| GPU memory | held of total | 0 to the capacity shown | Memory can stay reserved while a card is idle. |
| Temperature | the hottest card | °C, with room above the slow-down point | A card slows itself down at the temperature it reports. |
| Power | all cards together | W from 0, above the limit when readings are | Running at the limit is normal; a short overshoot is too. |
| Server CPU | busy share | 0 to 100 % | Share of time all cores spent working. |
| Server memory | used of total | 0 to the total | Memory in use on the server, apart from the cards' own. |
| Load | 1-minute load | from 0, automatic top | Average number of tasks running or waiting. |

Axes with an automatic top get about a tenth of headroom; they grow at once and shrink only on
a new range.

## Reading several charts together

All charts share one time axis and one cursor: moving over any chart shows the same moment in
all of them, with each line's value in its legend and the time in the controls. In `Summary`
the charts draw the recorded totals (`gpus.*`): a sum of the cards' separate maxima is not the
maximum of their sum.

## Colour and marks

Each card keeps one colour, one mark and one dash pattern for as long as the Monitor is open, so
a card can be told apart without colour vision. Colour says which card, never how loaded it is:
a card at 100 % is normal for inference and is not painted as a problem. Amber stays reserved
for "needs you". Eight card tokens and one for the summary line are declared once in the design
tokens. The page has one theme today, the dark one, and only its values are declared; the light
values are kept here for the day a light theme exists:

| Token | Dark | Light | Mark | Line |
|---|---|---|---|---|
| `--chart-gpu-0` | `#59D9F9` | `#006985` | ● | solid |
| `--chart-gpu-1` | `#BAA0FF` | `#6D40B9` | ■ | long dashes |
| `--chart-gpu-2` | `#56DBAA` | `#007455` | ▲ | short dashes |
| `--chart-gpu-3` | `#FF93CC` | `#B12672` | ◆ | dash-dot |
| `--chart-gpu-4` | `#84AFFF` | `#1F55BE` | ✚ | solid |
| `--chart-gpu-5` | `#A8DC82` | `#427126` | × | long dashes |
| `--chart-gpu-6` | `#FF9B9B` | `#B73945` | ▼ | short dashes |
| `--chart-gpu-7` | `#B9C9E2` | `#4B607F` | ⬡ | dash-dot |
| `--chart-summary` | `#F0F3F8` | `#202936` | — | solid, thicker |

Card lines are 1.5 px, a highlighted line 2.5 px, the summary line 3 px. Grid, text, limits and
the cursor use the existing tokens.

## Data and load on the server

The Monitor reads what slice 1 records; it never causes a query of the cards.

| Range | Tier | Refresh while the Monitor is open and the page visible |
|---|---|---|
| 5 min, 15 min, 1 h | raw samples | every sample interval |
| 6 h, 24 h | minutes | every minute |
| 7 d, 30 d | quarters | every five minutes |

Tiles and the values in the headers come from the summary, read every sample interval while the
Monitor is open (the toolbar strip keeps its own slower rhythm when it is closed). History keys
are asked for in groups of at most 16 per request; the groups of one answer and the summary may
run side by side, but nothing is asked for again while its last answer is still on its way.
Closing the window ends every request of the Monitor; a hidden page starts none, and a page
that is seen again asks at once. The quiet switch is the exception: once pressed it is sent,
with a deadline, even when the window closes right after.

## States

- **Paused**: tiles show "n/a" for the live figures, history stays, the server's panels go on.
  "Paused" is said only for a stop the server confirms, and the live figures go the moment it
  does; "Pausing" and "Cannot stop the reader" are their own states and keep the last figures,
  because the reader may still run.
- **No fresh data**: neutral, dimmed, with the age; the last values stay with their time.
- **Example data**: a plain mark in the state line and on every tile; never looks real.
- **No cards on this host**: one line says so and the server's panels take the full width.
- **Loading**: panels in their final sizes with "Loading", only until the first answer for
  what is chosen; an answer with nothing in it says "No data in this range".
- **A range that cannot be read**: its charts are emptied and say so, and the request is tried
  again. Lines of the range shown before never stay under the controls of another one. A refresh
  of the same range that fails keeps the lines it has.
- **A card that disappeared**: its tile stays with "n/a" and the time of its last reading; its
  line ends there.

The switch asks once before pausing ("This pauses GPU readings for everyone and leaves a gap in
the history. The server's own figures go on."); resuming needs no question.

## Motion

A bar changes length in 160 ms; a highlight in 100 ms; a new range and the enlarged panel fade in
120 to 140 ms. Charts are redrawn when a sample arrives, without easing. With reduced motion every
one of these is instant.

## Reuse

- uPlot (MIT) draws the charts: one script and one stylesheet, vendored through the asset build
  with an entry in the third-party inventory. It needs no `eval` and fits the page's content
  security policy. A thin wrapper (`web/host-chart.js`) gives it the tokens, the shared cursor,
  bands, gaps and limit lines, so the rest of the page never talks to the library directly.
- The window, the sheet, the action, the palette entry and the guide lines follow the existing
  surfaces (Setup, Sessions).

## Limits of this slice

- Who holds a card (process, container, engine) is not shown yet; each tile keeps a line free for
  it, and the engines get their own tab in a later slice.
- A pause is a gap like any other in the history: the charts do not yet mark why data is missing.
- Disk had no history in this slice. It has one since
  [2026-12-23-host-monitor-disks-design.md](2026-12-23-host-monitor-disks-design.md), with three more panels, and
  its chip is a way into the Monitor.
- Who uses the processors and the memory was not shown either. Since
  [2026-12-23-host-monitor-groups-design.md](2026-12-23-host-monitor-groups-design.md) a part below all panels says it.
- The cursor follows the pointer; pinning it and moving it by keyboard come later. Every value is
  also in the page as text.
- On the phone sheet, Escape closes the sheet when its own close button has the focus, also
  while a chart is enlarged.
- On a host without cards the toolbar stops asking after its first answer. A person who loses
  the right to read the monitor after that keeps the action until the page is loaded anew; the
  Monitor then says that it has nothing to show them.

## Tests

- The pure parts: which keys and tier a range needs, grouping keys per request, merging the
  answers, the value under a cursor, axis tops, the state line's wording, tiles for one to eight
  cards, "n/a" for anything not reported.
- The wrapper: options handed to the library for bands, gaps, limits and dash patterns (the
  library itself is not tested).
- The view on a stand-in for the page, with an injected clock: the requests and their pace,
  picking a card, the enlarged panel and Escape, the quiet switch, and the paused, example-data
  and no-cards states.
- Browser, with fixed answers: a figure in the toolbar opens the Monitor; tiles and panels
  are there; a range change asks for that range; the quiet switch asks first; closing ends the
  requests; the CPU and RAM chips; a server without the monitor; the phone sheet.
