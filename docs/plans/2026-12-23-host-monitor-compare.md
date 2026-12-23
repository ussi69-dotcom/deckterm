# Host monitor, slice 12: runs compared (delivery record)

Design: [2026-12-23-host-monitor-compare-design.md](2026-12-23-host-monitor-compare-design.md). Built on
`feature/host-monitor-compare`. This record has the server's half: the steady part of a run, and example figures that can be
compared. The page's half has a part of its own.

## What was built: the server

1. **`backend/services/host-monitor-store.ts`.** `minutesIn` reads the means of the whole minutes between two moments, a null for a
   minute without a row. A run's row keeps its steady part and is read back field by field: a part that does not fit is null and
   the run stays. `runsWithoutSteady` finds the ended runs whose row says nothing of one, `saveSteady` writes it into their rows
   and changes nothing else there. A label that is stored with a run is passed through; nothing stores one.
2. **`backend/services/host-monitor.ts`.** `steadyPart` is the rule, a pure function over the power per minute. Its bar is the higher
   of the 90th percentile and the seventh-highest minute, so work that at least seven minutes reach is found however long the run waited besides. `hostRunSteady` finds
   the part of a run and takes its figures by the arithmetic of what a run used, in one place for both. `fillSteady` does the same
   after a start for the runs that were recorded before.
3. **`backend/services/host-monitor-runs.ts`.** The record asks for the steady part once, when a run's end is written down, and keeps
   the run also when that fails. For an answer it works out whether another run of the whole record held one of the run's cards
   during the steady part (`shared`), with one read at most for all runs of the answer, and keeps that in memory: the next answer
   reads only for the parts that are new to it.
4. **`backend/services/host-monitor-types.ts`.** `HostRunSteady`, and `steady` and `label` of a run, as they are stored;
   `HostRunSteadyAnswer` and `HostRunAnswer`, as they are answered, with `shared`. `GET /api/host/runs` carries them without a change
   of the route.
5. **`backend/services/host-monitor-synthetic.ts`.** The cycles of the example differ in a fixed order of ten: the vLLM example has
   `max-num-seqs` 128 or 256, five times each and mixed, its tokens and the cards' power have a small factor per cycle, and one
   cycle in ten is well apart.
6. **Documents.** `CHANGELOG.md`, `CLAUDE.md`, `docs/configuration.md`.

## Decided while building: the server

- **The bar is the nearest minute, not one worked out between two**: of the known minutes in ascending order the one at nine tenths
  of their number, rounded up, or the seventh from the top where that is higher. With fewer than ten known minutes it is the highest.
  Seven is not a number of its own: it is the least length of a part and the two minutes at its ends.
- **`shared` is never stored**, and the types tell the stored part and the answered one apart. Another run was there from its first
  sight to its end, the end being the first list without it also when it ended unseen, as for the runs of a range.
- **What is known of `shared` is kept by the run and by the two ends of its part**, so a part that is filled in later is worked out
  by itself. It is dropped for the parts that a run reaches into which is new or gains a card, and as a whole when it is more than
  the 5,000 runs that the record keeps.
- **A minute exactly at three quarters of the bar works.** The comparison leaves room for one part in a thousand million, as the
  product of two such figures is not always the figure as it is written. No figure is rounded.
- **A run of more than 24 hours is told by its length in seconds**, before any minute is read.
- **`minutesIn` goes back only as far as `figuresIn` takes the rows of a minute**, to the first full quarter of an hour within 48
  hours, also when older rows are not deleted yet. So the figures of a part never come from the coarser rows.
- **"Not asked yet" and "has none" are told apart in the file**: a row without the field is asked after the next start, one with a
  null never again. In the answer both are null. A stored part is never worked out again, and as nothing with one was released before,
  no migration is needed.
- **The runs from before are worked out after the start**, five at a time with 50 ms between, at most 200 at one start, those that
  ended last first. A stop ends it. When it fails it is logged once and left for the next start.
- **A rate and the seconds it covers belong together**: a stored part with only one of the two does not fit.
- **The factor of the cards' power is that of all example cards**, so the runs of the other example engine scatter as well. What an
  engine reads follows the same factor as what it writes.

## Tests: the server

- `backend/services/host-monitor-store.test.ts`: whole minutes with cut ends, gaps, an unknown series and the 48 hours; the steady part
  in a row, every field that does not fit, a label; which runs say nothing of it, and what writing it leaves alone.
- `backend/services/host-monitor.test.ts`: the rule with every shape of the design; the figures of the part, also with nearly two hours
  of waiting after the work; a card that lacks a minute;
  24 hours; the runs from before, over a stop, a second start and a failure; the example provider's runs; the events.
- `backend/services/host-monitor-runs.test.ts`: once at a seen and an unseen end, never while a run goes on, kept over a restart;
  `shared` with every case of the design, one read for all runs, none for what is known, what is worked out anew, nothing of it in
  the file.
- `backend/services/host-monitor-synthetic.test.ts`: the two settings, the scatter, the cycle that is apart, the count and the rate.
- `backend/host-monitor-api.test.ts`: the fields in the answer, `shared` for a short and a long range.

## Not verified: the server

- **The rule as it is built was not run over recorded runs**, only over invented figures of the same shape. A trial of the rule on
  recorded runs came before it was built.
- **How long the runs from before take on a large history** was not measured.

## The page

What was built in `web/`:

1. **`web/host-monitor-data.js`.** Pure functions over the answer of `GET /api/host/runs`; the page asks for nothing more.
   `configurationKey` says which runs are of one configuration. `compareRuns` groups them, leaves out the parts of one engine and
   the runs without a known engine or model, and answers everything the page shows in words: the choices, a table per model, the
   strips' places, the runs of each configuration and the sentences.
2. **The line and the tables** (`web/host-monitor-view.js`, `web/styles.css`). "Runs compared (2 configurations)" stands between the
   band and the earlier runs and is closed at first. Behind it are the choice of the figure, one table per model with a strip per
   configuration, and the sentences. A server that sends no steady part has no such line.
3. **The opened configuration.** Its settings, the button "Compare against this" and its runs, the oldest first, each with its steady
   part and what is to be said of it. One is open at a time; choosing a run opens "Earlier runs" at its row.
4. **The lit runs.** `drawRunMarks` lights several runs: all of the configuration that is pointed at or has the focus, on the band
   and in the tables.
5. **The phone sheet.** Below 720 px every configuration and every run is a card, with the strip under the name and the ends of its
   scale below it. Between 720 and 899 px a configuration's name has a line of its own above its figures.
6. **The words around it.** The Monitor's intro in `web/feature-guide.js` names the comparison, and `CHANGELOG.md` has its entry.

Decided while building:

- **"Shared a card" is the server's word.** The steady part has `shared`, worked out over the whole record when the server answers.
  The answer holds only the runs of the range, so the page works nothing out from them; a steady part without the field reads as
  not shared.
- **No two configurations of one model read the same.** Those that the first three differing settings leave alike name as many more as
  each needs; the others keep the short name. Settings are held against those of the same engine only, because another engine's
  have other names.
- **A setting that was given several times** is one setting with all its values.
- **A configuration is there from its first ended run on.** One whose only run is still going is not counted in the line.
- **Tokens are offered as soon as one run has them, and shown first only when one counts with them.** A chosen figure that the
  runs of a new answer do not have gives way to the first they have.
- **A difference that rounds to nothing has no sign**, and values that are all the same stand in the middle of their strip.
- **The pointer goes before the focus**, a single run before its configuration. A configuration that is pointed at says nothing under the
  band: more lines there would move its row away from the pointer.
- **A configuration that leaves the answer loses the pointer and the focus before its row is removed**, so no run stays lit for it.
- **The reference's button stays in place** and reads "This is the reference", so the keyboard that pressed it stays there too.
- **A longer range is not proposed at 30 days**, the longest there is.

Tests:

- `web/host-monitor-data.test.js`: the key, the names, the parts of one engine, the figures, the statistics, which runs count, the
  reference and the sentences, as the design lists them.
- `web/host-monitor-view.test.js`: the line, the tables and strips, the choice, the opened configuration, the reference, the focus over a
  new answer, the lit runs also when their configuration leaves, a failed request, an older server.
- `web/styles-cascade.test.js`: the cards of a narrow window. `web/feature-guide.test.js`: the intro.
- `tests/host-monitor-view.spec.ts`, with fixed answers whose runs stay the same for a whole test: two configurations mixed in time, one
  run apart, no engine figures, the way to a run's row by keyboard, and the screen of a phone.
