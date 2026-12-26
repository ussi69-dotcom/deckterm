# Host monitor, slice 15: a line on top, six tabs and an overview (delivery record)

Design: [2026-12-24-host-monitor-tabs-design.md](2026-12-24-host-monitor-tabs-design.md).

## What was built

A change of the page only: no route, no kind of request and no read is new.

1. **`web/host-monitor-tabs.js`** (new, pure). `TABS`, `tabsFor`, `tabOf`, `asksOf`: which tabs there are, on which one a part
   stands, and what each asks the server for. `cardsPart` and `lookPart`: the words of the line on top. `knowsHolders`: the one rule
   for "who holds the cards is not known" (no list, a paused reader, old figures).
2. **`web/host-monitor-overview.js`** (new, pure). `overview`: the first tab's four parts from a summary and a runs' answer.
3. **`web/host-monitor-view.js`.** `build()` still builds every part once and puts it on the panel of its tab; `showTab` shows one panel
   and hides the others. What `tick()`, `askHistory()` and the other senders ask follows the shown tab. Every jump shows the tab of its
   place first. `open()` takes `{ series, tab }`.
4. **`web/styles.css`.** The line, the tab list, the panels and Overview's rows. What stays on top is one block (the line, the
   question about pausing, the tabs, the controls) whose height is `--host-monitor-top`.
5. **`web/host-monitor-data.js`.** Only exports that the two new files need.
6. **`web/app.js`.** One line: the first control of a panel that gets the keyboard is one in the tab order.
7. **`web/index.html`, `package.json`, `web/feature-guide.js`.** The two scripts, their tests in `test:unit`, and the Monitor's two lines of
   the guide.

## Decided while building

- **Built once, shown by hiding.** One file per tab, with a tab built when it is first shown, is a later step: the tests of the view
  and the browser cases count on every part being there after `open()`.
- **Two panels moved.** The engines' chart stands with the holders on Services, the energy on Server. The choice of cards shows where a
  part follows it: Measuring (the band's lanes), Cards and Server (the energy).
- **"What needs a look" in full stands on Events** and no longer stays on top; the line on top carries its first sentence and how many
  more there are.
- **The server on Overview is one sentence**, never a row of gauges. It counts what needs a look and has its place on the Server tab.
- **"No run is going on"**, not "nothing runs on the cards": a card can read busy while no run is recorded.
- **What is not known is said as not known in one way.** The line on top, Services and "Running now" use one rule, so a pause never
  leaves "No run is going on" or "No process is listed on the cards" standing.
- **A tab keeps its history.** Coming back draws what is kept and asks again only when it is due, or when the range, the choice of
  cards or the keys changed. A held arrow key moves one tab.
- **In a long range Overview asks for the runs again when the list of holders is another one**, at most every 15 seconds: "Running
  now" would be minutes old otherwise.
- **A tab none of whose parts is there says why in one line.**
- **A change of tab** scrolls to the top and ends an enlarged chart and a chart's cursor.
- **A run opened from Overview whose lane a choice of one card hides** sets the choice back to all cards.
- **The tab chosen last is kept while the page lives**; it is no setting.
- **The Monitor's intro is one short sentence.** On a phone three lines pushed the content down.

## Reviews

One reading of the change without running it, and one review by a second reviewer who saw only the diff and the design. Of their sixteen
findings one was told by both and one was not accepted; the other fourteen were repaired, among them: Overview told the present from an old answer during a pause; every return to a
tab with charts asked for its whole history again; the engines' chart could wait minutes for a line after a quick change of range and tab;
a tab that went while it had the keyboard lost it. One finding was not accepted: a cached older script beside a new one cannot happen,
since a web file that is not a page is asked for again at every load.

## Tests

- `web/host-monitor-tabs.test.js`, `web/host-monitor-overview.test.js` (new) and the new cases of `web/host-monitor-view.test.js`: the list
  of tabs by press and by keyboard, the requests of each tab counted, a history that is kept, a jump from a hidden tab, a tab that goes,
  a chart that was built hidden, the line's parts and Overview's rows and where each leads.
- Every case of `web/host-monitor-view.test.js` and of the two browser files from before the tabs still proves what it proved, on the
  tab its part stands on. Where a proof had to be restated the reason is the layout: the sentence that stays on top is now the line's,
  the events are open at first, and parts that stood together are counted per tab.
- Browser cases with fixed answers (`tests/host-monitor-view.spec.ts`, `tests/host-monitor-strip.spec.ts`): Overview's sections and
  where each row leads, every tab by press and by keyboard, the requests of Overview, Events and Server counted over ten seconds, the
  line on top, servers without holders, runs or cards, the remembered tab, a pause, a history that is not asked for twice, a range that
  waits for its runs, the phone's row of tabs, a long label at 320 pixels.

## Not verified

- **A real server.** Everything was seen with fixed answers and with the example provider.
- **A small phone.** What stays on top (the sheet's head, the state, the line, the tabs and on some tabs the controls) takes much
  of a small screen. It was looked at in pictures and not changed further.
- **The chart library after a hidden move of the pointer.** A tab left by keyboard while the pointer rests on a chart, and a pointer that
  then moves away while that chart is hidden: the library may report the old place once when the tab is shown again.

## Added later: one file per tab

The view was one file of about 3,500 lines, one closure in which some 190 functions shared about 70 variables. It is now a core and
eight parts. Nothing it does has changed.

- `web/host-monitor-view.js` keeps the requests and their timers, the state line, the line on top, the tabs, the controls and
  `open()` and `close()`.
- `web/host-monitor-view-dom.js` has the element helpers, `web/host-monitor-view-charts.js` the chart panels that several tabs share,
  and each tab has a file: `-overview`, `-measuring`, `-services`, `-cards`, `-server`, `-events`.
- Two objects join them. `view` holds everything that changes and every function that another file calls. `kit` holds what never
  changes: the options, the data module, the constants and the element helpers. A part is a function of the two: it defines its
  functions and returns those that others call. The core puts them on `view` and refuses a name that is already there.
- A call across files reads `view.fn()`. Inside a file no call changed.

It was done in two steps, each proven by itself. First the variables became the properties of `view`, in place. Then the functions
moved. After each step every function's body was compared with its body before, with the `view.` prefix taken out: they are equal.
No test was changed, and a check of the type checker over the nine files reports no name that is used and declared nowhere.

Not done, and on purpose: a tab is still built when the Monitor opens, not when it is first shown, and nothing is destroyed when a
tab is left. What the tabs do rests on every part staying alive: a history that is kept, a chart built while its tab is hidden, a
jump from a hidden tab.

## Next

An address for a tab and for a detail of a run and of a card.
