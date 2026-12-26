# Host monitor, slice 9: what needs a look (delivery record)

Design: [2026-12-23-host-monitor-watch-design.md](2026-12-23-host-monitor-watch-design.md). Built on
`feature/host-monitor-watch`, on top of who uses the server
([2026-12-23-host-monitor-groups.md](2026-12-23-host-monitor-groups.md)).

## What was built

1. **`backend/services/host-monitor-watch.ts`** (new). `WATCH_RULES` has the numbers. `createWatchRules` is given one
   reading at a time and answers what began and what ended; `createHostWatch` writes that down and answers for the page.
2. **`backend/services/host-monitor-types.ts`.** `HostConcern`, `HostHappening`, `HostWatchNow`, `HostEvents`, and `watch`
   in the summary.
3. **`backend/services/host-monitor-store.ts`.** The table `events` with its cap, and the stretches without samples from
   the history's own rows.
4. **`backend/services/host-monitor-runs.ts`.** The record of runs tells when a run is first seen and when it is found gone.
5. **`backend/services/host-monitor.ts`, `backend/server.ts`.** Every reading also goes to the watch; `GET /api/host/events`
   sits behind the decision of the runs.
6. **`backend/services/host-monitor-synthetic.ts`.** The first example card gets hot at the end of the serving time.
7. **`web/host-monitor-data.js`, `web/host-monitor-view.js`, `web/styles.css`.** The line, its sentences, and "Events".
8. **`web/host-monitor.js`, `web/host-monitor-format.js`, `web/app.js`.** The sign on the GPU group or on the CPU chip.
9. **Documents.** `CHANGELOG.md`, `CLAUDE.md`, `docs/configuration.md`, the guide's lines for the Monitor.

## Decided while building

- **Each rule counts the readings of its own source**: the cards' answers, the server's samples, the filesystems' minute, the
  rounds of the engines. So "three samples in a row" means the same whatever comes in between.
- **A beginning is the first reading of the row**, not the one that completed it. A silence begins with the first sample that had no answer.
- **A concern that is between its two rules at a restart goes on.** Without the restart it would have, too.
- **A pause ends a silence as unseen.** Whether the reader would have answered nobody knows.
- **A card that is gone is no longer told as hot**; that concern is closed as unseen.
- **A filesystem that ten answers in a row do not name is closed as unseen.** The list leaves out one that did not answer and one that is
  not mounted any more, and does not say which. Without this rule an unmounted disk would be told as full for ever.
- **Nothing waits at an engine whose holder is gone from the list, or is listed with another engine or model**: that is an end
  that was seen, and so are three lists in a row that have the holder without any engine or with one that has no page of
  figures. One or two are none: the command line may only not have been read, and an engine that hangs completely would never
  be told again. A list that only does not know its port or model is none. The engine's own figures count also when the list
  does not name its model.
- **An engine that is listed and whose figures are not known keeps its concern**, however long. Ending it after some lists would say
  "Nothing needs a look" of an engine that hangs so completely that its page does not answer either. The sentence says that the page does
  not answer only when it was asked: the reader of the pages tells whom it asked in vain (`unanswered`).
- **A wait that is no concern yet has its engine's name too.** It starts anew with another engine or model and goes with its holder, so
  that nobody is told as waiting for the time of the one before, and no wait is kept for a container that is gone.
- **What a concern learns about its engine is written at once**, not with the next minute's worst figures: a crash in that minute left the
  model unknown in the file, and another model in the same container then took the concern over.
- **After a pause of the cards' reader the first answer ends as unseen what is over by then**, for the engines as for the cards: their
  lists come from the same reader.
- **A card that is given up is not hot any more either.** That end is unseen; only the end of being gone has the mark of its own.
- **What waits is bounded before anything is written**, so that no failing write keeps the bound from being applied.
- **A concern keeps the name it began with.** Taking it from the newest list would say of a new engine what was true of the old one.
- **A missing card stays in the monitor's list of cards for 7 days**, with the time it was last seen. A list rewritten from every answer
  forgot a lost card with the next restart, and the line then said that nothing needs a look. The list stays readable by the code before it.
- **After 7 days the concern ends as seen, with a mark of its own** (`noLongerExpected`): nothing was missed, the monitor gave the card up.
- **An open row of a card that is not in that list at all is closed at a start**: nobody would ever read that card again.
- **Three samples are enough for "Nothing needs a look"**, with three answers in a row of the cards' reader where there is one, since its last
  start: with fewer a hot or missing card could not have been told yet. Only the rules counted in samples decide that; to wait
  for the two minutes of the engines' rule would hide the line for as long after every start.
- **A run that began unseen is told when it was first seen**, and at its end how long it went since then, "at least". The start of its
  container can lie days before, where the lists were read and did not have it. The run itself carries the mark, because the row of its
  beginning may lie before the range that is asked for.
- **The unread stretches come from the record of runs**, unchanged, and are named for what they are: the holders' lists, not the cards' figures. The page leaves out of them what it says already as "nothing was watched".
- **The time without samples comes from the history**, not from a record of its own: the rows are there already, and one
  query per answer finds the holes.
- **The page's sentence has the figure of now while a concern holds.** "87 °C" beside "is hot" must be the present one; the worst is
  for what is over and for what is not known now.
- **On a server without cards the toolbar goes on asking**, once every 10 seconds as with cards, while the server says what
  needs a look. Before, one answer was enough, and the sign would never have come or gone. With it the Disk chip also ceases to be a way in when the
  filesystems cease to be told, which was a limit of the disks' slice.
- **The CPU chip names the sign as its description.** It is a button with a name of its own, so what is on it is not read out.
- **A click on the sign opens the Monitor at its top**, where the line is, not at a chart.
- **The line stays in sight only while something needs a look**, below the header and never over the title a toolbar figure leads
  to. Many sentences scroll inside it instead of being cut to "and N more": each of them is something to look at. The view measures the
  header and the line, because the header wraps into more rows on a narrow window.
- **The panel a toolbar figure leads to is scrolled to once more with the first answer**, which brings the line and the holders above it;
  not for somebody who has scrolled or enlarged a chart since the click, also when the panel comes only with that answer. A panel that
  is higher than the room left, with the margins of the jump, is shown from its title on.
- **When the sentences go while the keyboard is in them it goes to the chosen range**, as from the runs. Else Escape would no longer
  close the phone's sheet.
- **What a run used stands under its sentence** ("Its cards: busy 87% on average, 192 Wh."), because a phone has no title to show.
- **"Events (0) · not watched all the time"** when part of the range had no samples: the closed line must not read as "nothing happened".
- **The line and the events step aside for an enlarged chart**, as the tiles and the runs do.
- **The example's hot card** was chosen over a filesystem that fills up: a card that gets warm under load is an ordinary sight, and only
  the bound on the example temperatures in one test moved with it. Its highest temperature is now 88 °C, before it was 76.

## Tests

- `backend/services/host-monitor-watch.test.ts` (new): the rules and the record.
- `backend/services/host-monitor.test.ts`, `host-monitor-synthetic.test.ts`: the watch behind the service, a cycle of the example.
- `backend/host-monitor-api.test.ts`: the route and who may read it.
- `web/host-monitor-data.test.js`, `web/host-monitor-view.test.js`, `web/host-monitor.test.js`: the sentences, the line, the list,
  the sign.
- `tests/host-monitor-view.spec.ts`, `tests/host-monitor-strip.spec.ts` (browser, fixed answers): the line in both states, the events,
  the phone sheet, the sign and the group's width.

## Not verified

- **The browser cases passed before the last changes** (what is not known, the time in which the holders were not read, the line that stays in
  sight, the keyboard in the header) and have to be run again.
- **Real readings.** No concern of a real card, disk or engine was seen, and no real restart in the middle of one.

## Next

Settings for the thresholds, and the same events as notifications through the push service.

## Added later: a card that reads busy while no process is listed on it

Design: the paragraph of that name in the design above, and the row `card-unheld` of its table.

What was built:

- **`host-monitor-watch.ts`.** The rule `card-unheld` in `WATCH_RULES` with its ending rule. The watch is given every list of the holders
  (`takeHolders`); a list counts as known from one interval of the cards' reader before its own time until three of its intervals after it.
  The worst while the concern held is the highest power.
- **That something was read is kept apart from whether the rule could decide**, for every concern whose end needs several readings in a row.
- **`host-monitor.ts`, `host-monitor-store.ts`, `host-monitor-types.ts`.** The kind, its subject (a card), and that it counts as not read
  without a card reader.
- **The page** (`web/host-monitor-data.js`, `web/host-monitor-view.js`): the sentence ("GPU 2 reads busy, but no process is listed on it: 215 W"),
  the tile's line "Busy, no process listed", and, while later readings no longer agree with the open concern, the tile's ordinary line with a
  warning sign and "read busy with no process listed on it; being checked again".

Decided while building:

- **No condition on a holder before.** A monitor that starts into this state must still raise it.
- **The words say what was read**, not that nothing holds the card: the list names compute processes only.
- **A busy share that is known to be under 90 % starts the minute again**, whatever else is missing in that reading.
- **A list from the future is not known**, as after a clock that was set back. Good readings from before and after such a step are not in a row.
- **No example scenario.** The browser cases answer the summary themselves.

Tests: new cases in `host-monitor-watch.test.ts` and `host-monitor.test.ts`, in `web/host-monitor-data.test.js` and
`web/host-monitor-view.test.js`, and two browser cases with fixed answers (the Monitor's sentence and tile, the toolbar's sign).

Beyond the tests: the thresholds were replayed over the minute rows of a real server's history in which cards had read busy with no process
listed. The stretches known to be of this kind were flagged, and no other minute of more than a day.

Not verified: no such concern was seen raised by a running monitor on a real card.
