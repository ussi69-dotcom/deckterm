# Host monitor, slice 17: the detail of a run and of a card (delivery record)

Design: [2026-12-24-host-monitor-details-design.md](2026-12-24-host-monitor-details-design.md). Its first slice comes first; the second
one (charts over a run's own time, a card since its last release) is the last section.

## What was built

No read of the cards or of the server is new, and nothing new is recorded.

1. **The server.** Every run that `GET /api/host/runs` answers has `ref`, 12 hexadecimal digits of SHA-256 over its key.
   `GET /api/host/run?ref=` answers the one run that has it, behind the same decision as the monitor's other routes. Before the run
   records were read for the first time it answers 503, never "not kept".
2. **`web/host-monitor-detail.js`** (new, pure). The address (`parseAddress`, `writeAddress`), the three ways in which a run is
   known (`runCase`), and both details as data (`runDetail`, `cardDetail`): sections in a fixed order, each with its facts, rows
   and sentences. Every word a person reads in a detail is here.
3. **`web/host-monitor-view-detail.js`** (new). The view's part that draws a detail, and what the tabs' lists need to lead to one
   and to get the keyboard back.
4. **`web/host-monitor-view.js`.** A place (`open`, `goTo`, `onPlace`, `onBack`), the request for one run that the runs' answer
   does not have, and one more step for Escape.
5. **The four tabs with ways in**: Overview's rows, "Details" below the lanes, the name of an earlier run, a compared run, "Details"
   beside a tile, a holder's name and its cards. A server that sends no reference keeps the old ways.
6. **`web/app.js`.** Writes and reads the address, listens for the browser's Back and Forward, and takes the Monitor's parameters
   away with every close.
7. **`web/host-monitor-data.js`.** `compareRuns` also gives each run's own value and the reference's statistics; the detail makes
   no comparison of its own.
8. **`web/index.html`, `web/styles.css`, `package.json`.** The two scripts, the styles, and the new test file in `test:unit`.

## Decided while building

- **The view never touches the browser's history.** It tells the page a place (`onPlace`) and asks to go back (`onBack`); only
  `web/app.js` writes entries, and it marks the ones it added, so "Back" knows after a reload too whether there is a step to go.
- **The address says what is shown.** Where the view cannot show a place as it is named (a card that is not there, a tab that is not
  offered), it tells the page the place it shows, and the page replaces the entry.
- **A browser that refuses a new entry** leaves the view on the place of the current one: a detail without an entry of its own does
  not open.
- **The run of a detail is asked for by itself only when the runs' answer lacks it**, or has two with its reference. Once a newer
  answer for the runs has it, an older answer for it alone is dropped.
- **An answer that the server cut proves nothing about what it lacks.** "None among the runs that were answered; the server left some
  out" stands where a whole answer would say "none in this range", and the comparison speaks of the answered runs only.
- **Whether the holders are known is asked apart from a card's own state.** A card that is missing from the reading names no last
  release while nobody knows who holds the cards.
- **A concern that only an older summary still holds does not count** for "after the last release": the summary must have been
  read after the release.
- **An answer for one run that was on its way** while the runs' answer had that run, and that comes without it, is not kept: the
  run is asked for anew as soon as the runs lack it.
- **A reference in capital digits is the same one**; what the page writes is in small ones.
- **The way back restores the scroll place and the pressed row**, also when the run it leads to has to be asked for first. An open
  detail whose run leaves the runs' answer and is asked for anew gets them back in the same way.
- **The terminal behind the Monitor leaves the keyboard there** when a reload opens the Monitor from the address.

## Reviews

Two readings of the change without running it, and one review by a second reviewer who saw only the design and the diff. The second
reviewer's ten findings: nine were repaired, and one is left for later (references and keys are worked out more than once per
request). Its second reading called three of the nine partly repaired; one more repair closed them, and a third reading confirmed it. The nine are the seven decisions above from "the address says what is shown" to "the way back restores", the status
before the records were read, and a concern without an end that only an older answer of the events still had.

## Tests

- `web/host-monitor-detail.test.js` (new): addresses there and back, unknown values, foreign parameters, no holder's id in any
  address; the three cases; every reason not to count or to compare; a card in each state; cut answers; limits that are not known.
- New cases of `web/host-monitor-view.test.js`: the order of the sections, what is asked with a detail open and after it, a late
  answer, an older answer that a newer one has overtaken, the scroll place and the focus with and without their row, Escape, every
  way in, a place the view cannot show.
- New cases of `web/host-monitor.test.js` (the page's glue): replace and add, Back with the Monitor open and closed, every way to
  close it, a browser that refuses an entry, a session parameter on a phone and on a desktop.
- `backend/host-monitor-api.test.ts` and `backend/services/host-monitor.test.ts`: the reference of both kinds of run; a run stored,
  going on, from a record, not kept; two with one reference; a wrong one; every refusal; nothing answered before the records were read.
- Browser cases with fixed answers (`tests/host-monitor-view.spec.ts`): each way in by mouse and by keyboard, the three kinds of
  run, Back and Forward, a reload on a detail, a run that is not kept, what is asked over ten seconds, a server without `ref`, the
  sheet at 320 pixels, a run that is answered late on the way back, an address that names a card that is not there, an entry
  that is refused.

## Not verified

- **A real server.** Everything was seen with fixed answers and with the example provider.
- **A browser that refuses an entry by itself.** The cases put a `pushState` that throws in the page's place; a browser's own
  refusal was not provoked.
- **A small phone.** The top of a detail (the sheet's head, the line, the tabs, "Back" and the heading) takes about half of a small
  screen.

## The second slice: figures over time

Built after the first, on the same design (its section "The second slice", with what is said there under "As built").

### What was built

No read of the cards or of the server is new, and nothing new is recorded.

1. **The server.** `GET /api/host/history` takes a span, `fromS` and `toS`, beside the range that ends now. All steps of one
   answer come from one table, the rows of a minute or of a quarter of an hour, and every series also has its mean, its highest
   value and the seconds that have a value, from the code that works out what a run used. A span that cannot be read answers 503;
   one that reaches back beyond what is kept is cut, and the answer says where it begins.
2. **`web/host-monitor-detail.js`.** The section "time" of both details as data: what to ask (`asks`), what to draw (`charts`),
   when to ask (`askDue`), and every sentence a person reads there.
3. **The view.** One request for each ask, on the clock the view already has; the charts from the pieces of the Monitor's other
   charts, with a cursor of their own. The requests and the charts end with the detail.

### Decided while building

- **One table for an answer, chosen where the figures choose.** The minutes are used only for a span that begins where the figures
  take minutes too, so the steps and the figures of one answer never disagree, and both are of one moment of the clock.
- **Never more often than once a minute.** A run that goes on is asked again at the pace of a range of its length, but a span is
  answered in steps of a minute at the shortest.
- **A span that cannot be read is no answer.** Answered like an empty one, the page said that nothing was recorded and never asked
  again for a run that had ended.
- **An older answer says that it is one.** After a failed request, and for a run that has just ended, what is drawn stays and
  says how far it reaches.
- **What is said of a section stands without charts too**: cards that are not drawn, the last 30 days, a release nobody saw.
- **A card's release is the one of the holder that was shown last.** The lists of holders are ahead of the runs: until the runs
  know that holder's end, the section waits instead of counting from an older release. When the runs' answer was cut and holds no
  run of that holder, it does not wait: it says that there is none among the runs that were answered.
- **A time that is no longer kept says so**, instead of "Nothing was recorded".
- **The first and the last step can reach beyond the run**, since a step is a whole row; the section says so, and the tokens'
  chart says that it is what the port answered.
- **A limit holds for all cards of a chart only when all of them are known and agree.**
- **A server without spans is found out once**, and every detail then keeps the first slice's sentence.

### Reviews

One review by a second reviewer who saw the design's section and the diff of the source files: sixteen findings. Thirteen were
repaired, two are left for later (a long span reads its rows once for the steps and once for the figures; what was answered for
earlier releases stays while one card's detail is open) and one was not followed (the half interval of slack in the pace is the
page's own rule for its other charts). Its second reading called three of its seven most serious findings repaired and four
partly, and named three new ones. Of these, one part and two new ones were repaired in a second round; one was rejected by reading
the code (the range it feared missing is always there); and left for later are: two sightings of one holder within one second, a
chart that stays in minutes beside others in quarters after a failed request, and limits that differ by less than a unit. The
second reviewer did not read the second round.

### Tests

- `backend/services/host-monitor-store.test.ts`, `host-monitor.test.ts` and `backend/host-monitor-api.test.ts`: every refusal
  of a span, the cut at now and at what is kept, minutes against quarters at the border, a gap, figures equal to those of a run's
  stretch, an unreadable history, the route's refusals with their audit rows.
- `web/host-monitor-detail.test.js`: both kinds of run, a run that goes on, one under a minute, more than 16 cards, an older
  server, quarters only, nothing recorded, a time no longer kept, an older answer after a failure, a holder between two answers
  for the runs, a cut answer, limits.
- `web/host-monitor-view.test.js`: what is asked once, again and never; answers that come too late; the cursor of the detail's
  charts.
- Browser cases with fixed answers (`tests/host-monitor-view.spec.ts`): a run's four charts with their lines and a pointer that
  moves no chart behind, a card's figures since its release, a reload at a run's address, a detail that leaves no chart behind,
  five charts one below the other in a sheet of 320 pixels.

### Not verified

- **A real server.** Everything was seen with fixed answers and with the example provider.
- **In a browser:** a span of 30 days, a run with more than 16 cards, and the sentences of the second round of repairs. These have
  unit cases only.
