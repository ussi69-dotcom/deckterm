# Host monitor: the detail of a run and of a card: design

Date: 24 December 2026. Builds on [the tabs](2026-12-24-host-monitor-tabs-design.md) and on the designs of the record of
runs, of their comparison and of the run records, all named `host-monitor` in this folder.

Since 29 December 2026 there are three tabs, and what is called Measuring here is Runs. A detail stands beside the
tab's content where the Monitor is at least 1100 px wide: see "A detail at the side" in [one screen](2026-12-29-host-monitor-one-screen-design.md). What is said here of the covered
tab, of "Back" and of a press on a tab holds below that width, and at every width for what the Monitor reads.

## What this is

DeckTerm is a terminal workspace in the browser. Its **Monitor** shows the server's GPU cards and the server itself, on
six tabs: Overview, Measuring, Services, Cards, Server and Events. A **holder** is a container or a process that has
memory on a card. A **run** is one holder from the first time the monitor saw it to the last. A **run record** is a
small file in which the program that started a run, its **harness**, wrote its purpose, its validity and its figures.

Today a row about a run or a card leads to another row. Now it leads to a **detail**: everything known of one run or one
card, in a fixed order, at an **address** that survives a reload and can be opened again.

It comes in **two slices**. The first has the addresses, the panel, both details from what the server already answers,
and one new read-only route. The second has the charts over a run's own time and a card's figures since its last
release; it is marked **[second slice]**, and all else is the first. Neither reads the cards or the server anew.

## What is there today

- The Monitor has no address, and nothing in `web/` listens for the browser's Back. The page reads one other parameter,
  `session`, at its start and removes it (`web/app.js`:16597). Opening the Monitor sets the range, the choice of cards
  and the open lists back (`web/host-monitor-view.js`:406, 1557).
- A run is answered with its usage, its steady part and its record (`services/host-monitor-types.ts`:428-483, 531-535),
  but only in a list of at most 200 runs of a range that ends now (`services/host-monitor-runs.ts`:39, 453).
- The history also ends now, whatever is asked (`services/host-monitor-store.ts`:423). Here and below `services/` is
  `backend/services/`, and line numbers are those of the code this was written against.

## Addresses

An address stands in the query of the page. The part behind a `#` would be lost at a sign-in, which brings back the path
and the query only (`web/app.js`:7764, `services/oidc-routes.ts`:249).

| Parameter | Value | Left out when |
|---|---|---|
| `monitor` | a tab's id, or `run`, or `card` | the Monitor is closed |
| `run` | the short reference of a run, only with `monitor=run` | |
| `card` | the card's position, only with `monitor=card` | |
| `from` | the tab under the detail | no detail is open |
| `range` | the chosen range in seconds, one of those the page offers | it is the usual one |
| `cards` | `summary`, or the position of the one chosen card | all cards are chosen |

For example `?monitor=run&run=3f9a0c51d2e7&from=measuring&range=86400`.

**When it is written.** Opening the Monitor or a change of the tab, the range or the choice of cards replaces the entry
in the browser's history. Opening a detail adds one, so the browser's Back and a phone's back gesture close it. Closing
the Monitor, in whatever way, removes the Monitor's parameters. All other parameters of the page stay as they are.

**When it is read.** Once the page has started, and when the browser goes back or forward. A value that is not in the
table counts as left out: an unknown tab is Overview, and a card that the first summary does not have gives way to all
cards; the page then replaces the entry, so that the address says what is shown. On a phone a `session` parameter wins, as the Monitor's sheet would cover the terminal: the Monitor stays closed,
its parameters go. On a desktop both are followed. Going back never opens a closed Monitor; older entries lose its
parameters.

**The way back.** The button "Back" in the detail goes one step back in the browser when the page itself added the
entry, which the entry says (so also after a reload). Else, as with an address opened from outside, it shows the tab in
`from` and replaces the entry. A press on a tab, on the line on top or on a figure of the toolbar also leaves the
detail; the chosen tab does the same as "Back".

## The short reference of a run

The key by which the page tells runs apart holds the holder's id, and that holds a container's id
(`services/host-monitor-holders.ts`:664, 693). It must not reach an address, a browser's history or a log of requests.
So every run in the answer of `GET /api/host/runs`, those known from their record alone included, gets one more field:

```
ref: the first 12 hexadecimal digits of SHA-256 over the run's key, as UTF-8
key: "<id>@<firstSeenS>" of a run that was seen; the id of a run known from its record alone
```

The first sight of a run never changes, so neither does its reference. The address carries the reference and nothing
else of the run. It is a name, not a secret: it gives no access, and whoever knows a key can work it out.

**`GET /api/host/run?ref=3f9a0c51d2e7`** answers one run, behind the same decision and with the same refusals as
`/api/host/runs` (`backend/server.ts`:13371-13391). It looks at the stored runs, at those the file does not have yet, at
those still going (`services/host-monitor-runs.ts`:329-344), and at the runs known from a record alone.

- **The answer has the shape of `/api/host/runs`** with one run in it, so every rule of the page takes it as it is. Its
  range goes from the run's beginning to now. One field is added: `unique`.
- **Not kept:** status 200 and no run in it. The detail says "No run with this address is kept here. Runs are kept for
  up to 30 days after their end." When not every run record could be read, the answer says so, and the detail says "No
  run with this address was found; not every run record could be read." A 404 stays the word for "the monitor is off"
  and for an older server.
- **A reference made from a record** is answered with the run of that record's container once the monitor has seen one,
  the newest when there are several. That run has its own reference, and the page puts it into the address in place of
  the record's.
- **Two runs with one reference:** the one that began later is answered, and `unique` is false. The detail then says
  "Another run has the same address; this is the newer one." A record without a beginning counts by its end, one without
  both as the oldest. Even with all that is kept at most, such a pair has a chance of one in ten million.
- **Not 12 hexadecimal digits:** 400, `invalid_ref`. **Runs that cannot be read:** 503, also before the run records
  were read for the first time; this is never told as "not kept".

The store hashes the keys of its at most 5,000 runs and reads the one row; the file gets no new column. The page asks
only for a run that the newest answer for the runs does not have, or has twice.

## The panel

A detail is a panel inside the Monitor's surface, in place of the tab's content, in the desktop window and in the
phone's sheet alike. The line on top and the list of tabs stay, and the tab under the detail stays the chosen one. The
controls (range, choice of cards, resolution) are hidden.

**The tab under it** is only hidden. Its range, choice of cards, open lists, chosen figure and reference stay as they
are. The detail keeps how far the tab was scrolled and which row was pressed. Pointer marks, a cursor and an enlarged
chart end when a detail opens, as with a change of tab.

**What it asks for.** The covered tab asks for nothing of its own. The summary is asked for as always, and the runs at
their pace and for the chosen range; the detail of a card also asks for the events. The route for one run is asked once,
and again at the pace of the runs while that run goes on. A closed detail asks for nothing, and an answer on its way to
it is given up. The tab is then filled as on any return to it: what it kept is drawn, and what is due is asked for.

**Keyboard.** Opening a detail puts the focus on its heading. Closing gives it back to the pressed row, found by its
key, not by its element, since rows are drawn anew; without that row, to the chosen tab. Escape closes the innermost of
these: the open question about pausing, the switch's menu, an enlarged chart, the detail, then the window or the sheet.

**From detail to detail.** A run's cards lead to their details, a card's runs to theirs; "Back" goes one step each time.

## The detail of a run

A run is known in one of three ways, and the detail says which in its first line:

| Case | First line | What is missing |
|---|---|---|
| seen and recorded | "Seen by the Monitor, with a record of its own" | nothing in principle |
| recorded only | "From the record only: no run the Monitor recorded belongs to it" | cards, engine, model, usage |
| seen only | "Seen by the Monitor; no record is known now" | validity, the varied value, the harness's figures |

"No record is known now" is never "it had none": records are read from files and not stored, so one that was there can
be gone. Why none is known is one of three texts. On a server that reads none: "This server reads no run records." For a
container: "No record that is known now names this run's container." For a process: "A record is matched by its
container, and this run is a process outside one." If not every record could be read, it says so.

At the top stand its label, engine, model, cards, account, beginning, end and length. Then these sections, always in
this order; one with nothing to say gives its reason in one line:

1. **Result.** The harness's own figures, when the record has any. Then the monitor's figures of the **steady part**,
   the longest stretch at working power: tokens per second, power, busy share, hottest, and from when to when. A run
   without one says so. A run that still goes on says "Not over yet".
2. **Valid or not, and why.** The rule of the comparison (`whyNotByRecord`, `web/host-monitor-data.js`:1619): "It counts
   by its record", or "Not counted" with the reason, then the record's marks. Without a record: "Nothing says whether
   this run is valid", with the text above. An end or a beginning that nobody saw is said here too.
3. **What was varied.** The record's axis and this run's value on it, and whether it is the reference there. Below it
   the settings the engine was started with, as the holders' table shows them.
4. **Against the reference.** The run's value, the reference by name, the middle and the range of its runs, how far this
   run is from that middle, and whether it lies above, below or within. The figure is the one chosen under Measuring.
   The sentence names the range ("among the runs of the last 24 h"): another one can have another reference. A run that
   is not compared says why, for instance that it does not count or lies outside the range. When the server left runs
   out of its answer, every sentence here speaks of "the runs that were answered" and never of the whole range.
5. **What its cards did.** Busy share, power, energy, the hottest, how much of the run was read, the most memory, the
   tokens. The heading is "Its cards", because the figures are the whole cards', whoever else held them. Where the
   steady part was shared with another run, that stands beside it: "shared a card". A recorded-only run has none.
6. **Over its time.** First slice: "Charts over a run's own time are not here yet: the server answers history only up to
   now." The charts themselves are **[second slice]**.

## The detail of a card

1. **Who holds it now.** Each holder with engine, model, memory on this card and how long it has run. Each leads to its
   run once the runs have it. Free, in use without a listed process, missing from the reading and not known stay four
   different answers, by the rules of the tiles.
2. **After the last release.** The card was released when a run on it ended and no other run held it then. The detail
   names that run and when it ended, and says how the card reads now in the words of its tile: free, or in use with no
   process listed. It adds whether the server found it busy without a process since then, from the events. While
   somebody holds it: "Held now". Without a release in the range: "No release in this range". While the holders are not
   read: "Not known now". **[second slice]** Its busy share, memory, power and temperature since the release.
3. **Margins.** Temperature, power and memory, each with its distance "against the limit set now". Power may pass its
   limit for a moment, and is told so. A limit that the card does not report reads "limit not known", with no distance.
4. **Recent runs.** At most ten of the range that held this card, the newest first, then "All under Measuring". Each
   leads to its detail. Runs known from their record alone are not among them: nobody knows their cards.

## Ways in

| Element | Today | Then |
|---|---|---|
| Overview, a run | goes to the run on Measuring | opens the run |
| Overview, a card | goes to the tab Cards | opens the card |
| Measuring, a segment of the band | shows the run's row in the list | the same; "Details" below the lanes opens it |
| Measuring, an earlier run | a row with the focus and no press | its name is a button that opens the run |
| Measuring, a compared run | shows the run's row in the list | opens the run |
| Cards, a tile | chooses this card alone | the same; a button "Details" beside the tile opens the card |
| Services, a holder | no press | its name opens the run, its cards open the card |

"Details" below the lanes is for the segment pressed last and names its run; it does not follow the pointer or the
focus, which leave the segment on the way to the button. A tile is a button itself
(`web/host-monitor-view-cards.js`:11), so its "Details" stands beside it. The button of an earlier run takes over the
row's stop of the Tab key. A holder's name is plain text until the runs' answer has a run without an end for it.

## Files

- **`web/host-monitor-detail.js`** (new, pure, `HostMonitorDetail`): `parseAddress(search)`; `writeAddress(search,
  place)`, which keeps every foreign parameter; `runCase(run, answer)`, the case and its texts; `runDetail(...)` and
  `cardDetail(...)`, the sections in order as data.
- **`web/host-monitor-view-detail.js`** (new): the view part `detail`, a function like the other parts: it takes `view`
  (the state, and every function another file calls) and `kit` (what never changes), and returns its functions.
- **`web/host-monitor-view.js`**: the part in its list; `asks()` (468) answers for the detail while one is open; one
  more step in `onKeydown` (1516); `open()` takes a place, and a new function `goTo(place)` follows the browser. New
  options: `fetchRun(ref)` and `onPlace(place, { added })`. The view never touches the browser's history itself.
- **`web/app.js`**: writes and reads the address, listens for the browser's Back, and removes the parameters in
  `closeMonitorPanel` (10932), the one place through which every close goes.
- **`web/host-monitor-data.js`**: `compareRuns` also gives each run's own value and the reference's statistics; today it
  tells only how a configuration stands to the reference (2260). The detail makes no comparison of its own.
- **Server**: `ref` in the answers, the lookup, the route. **Page**: two scripts, the styles, the tests in `test:unit`.

## The second slice

**A span of history.** `/api/host/history` also takes `fromS` and `toS`, both or neither, in seconds, and not together
with `rangeS`. A span is at least one minute and at most 30 days long; an end in the future is cut at now. The answer
keeps its shape. All its steps come from one table: from the minutes while they are kept for the whole span (48 hours),
else from the quarters of an hour (30 days). Each line of such an answer also has its mean, its highest value and the
seconds that were read over the whole span, from the server (`figuresIn`, `services/host-monitor-store.ts`:80); the page
computes none.

**The charts of a run.** Busy share, memory, power and temperature of its cards, from its first to its last sight, and
the tokens per second where its engine's port is known. A run that ended is asked for once, one that goes on at the pace
of a range of its length. A drawn limit is named "limit set now". A run known from its record alone has no chart. Where
only quarters of an hour are left, it says so.

**A sync key of their own.** All charts of the Monitor share one cursor today (`web/host-monitor-data.js`:26, 890). The
detail's charts get another key, so that a pointer on them moves nothing on the covered tab, whose steps are other ones.

**A card since its last release.** The same request from the first full minute after the release to now: four lines, and
for each the mean and the highest value. When less than 90 % of the time was read, it says how much.

**As built.** Where the lines above were silent:

- The minutes end where the figures say they do: a span is answered from the rows of a minute only when it begins at or
  after the first full quarter of an hour whose minutes are all still there, the border `figuresIn` uses. So the steps
  and the figures of one answer never disagree about it.
- `t` has the start of every row the span touches: the first step may begin before `fromS`, by up to a minute or a
  quarter of an hour. Steps are never merged; an answer has at most 2,880 of them for a series.
- A span that cannot be read is no answer: status 503 with `history_unreadable`, so that the page asks again instead of
  saying that nothing was recorded. A span is cut where the quarters of an hour are no longer kept, as it is cut at now, and
  the answer's `fromS` says so; the page then says that the time is older than the history is kept, or from when on it
  is drawn.
- After a failed request an older answer stays drawn and says how far it reaches.
- A card's figures since its release wait until the runs know the end of the holder that the lists showed last on it;
  with a cut answer for the runs that holds none of that holder's, they say that there is none among the runs answered.
- A span is asked from the whole minute of a run's first sight to the end of the whole minute of its last one, so it is
  never under a minute. A run that goes on is asked again at the pace of a range of its length and never more often than
  once a minute, the shortest step of an answer. A run that has just ended is asked once more, for its end.
- A span longer than 30 days is cut to its last 30 days, and the detail says so.
- One request for each chart of a run, with at most 16 of its cards; with more, the detail says how many are not drawn.
  A card's four lines since its release are one request.
- A server that ignores `fromS` and `toS` answers without them: such an answer is never drawn as a run's time, the
  first slice's sentence stands, and nothing more is asked.
- The detail's charts cannot be enlarged, and the moment under the cursor stands beside each chart's title.

## Not in it

- Any action on a run or a card: nothing is started, stopped, labelled or reserved.
- A detail of a service, a model or an event, and a second window.
- Anything that reads the cards or the server anew, and any new thing that is recorded.

## Limits

- A card is known by its position only: after a change of the card, its history goes on under the same position.
- Limits are not recorded: a past figure is told against the limit set now, which may have been another one then.
- A run keeps every card it ever held, not when it let one go: one given back early counts as released at its end.
- Sharing is known for the steady part only. A run without one says "not known whether its cards were shared".
- A reference chosen on the page is lost with a reload, and so are open lists, the scroll place and the pressed row.
- A run known from its record alone is not found any more once the record is removed. A seen run that is no longer kept,
  but whose record is, is listed from the record with another reference.
- After a detail was left by another tab, the browser's Back shows the tab it was opened from. After it was left by the
  line on top or by a link to the tab it was opened from, the next Back changes nothing that is seen: the entry of the
  detail was replaced by a copy of the one before. With no detail open, Back
  leaves the page, as before. A window that becomes too narrow closes the Monitor, as before (`web/app.js`:15823).
- An older server sends no `ref`: its rows lead where they lead today.
- A server that starts while it is paused has not read the run records yet, and a pause stops that reading too. Until
  someone resumes it, the request for one run is answered 503 and a run outside the chosen range cannot be opened; the
  runs of the range are shown from their list as always.

## Tests

No test reads the machine it runs on.

- **The pure file:** addresses there and back, unknown values, foreign parameters, no holder's id in any address; the
  three cases and three texts; every reason not to count or to compare; a card in each state; a limit not known.
- **The view** (`harness`, `web/host-monitor-view.test.js`:212): the order of the sections, what is asked with a detail
  open and after it, a late answer, the scroll place, the focus with and without its row, Escape, every way in.
- **The page's glue** (`pageHarness`, `web/host-monitor.test.js`): replace and add, Back with the Monitor open and
  closed, every way to close it, a session parameter on a phone and on a desktop.
- **The server** (`backend/host-monitor-api.test.ts`): the reference of both kinds of run; a run stored, going on, not
  in the file yet, from a record, not kept; two with one reference; a wrong one; every refusal.
- **The browser, with fixed answers** (`tests/host-monitor-view.spec.ts`): each way in by mouse and keyboard, a reload
  on a detail, Back and forward, a run that is not kept, the sheet at 320 pixels.
- **[second slice]** Spans in minutes, in quarters and across 48 hours, wrong spans, a span's figures, two cursors.
