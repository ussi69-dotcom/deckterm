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
   of the 90th percentile and the seventh-highest minute, so the work is found however long the run waited besides. `hostRunSteady` finds
   the part of a run and takes its figures by the arithmetic of what a run used, in one place for both. `fillSteady` does the same
   after a start for the runs that were recorded before.
3. **`backend/services/host-monitor-runs.ts`.** The record asks for the steady part once, when a run's end is written down, and keeps
   the run also when that fails. For an answer it works out whether another run of the whole record held one of the run's cards
   during the steady part (`shared`), with one read for all runs of the answer.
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
  `shared` with every case of the design, one read for all runs, nothing of it in the file.
- `backend/services/host-monitor-synthetic.test.ts`: the two settings, the scatter, the cycle that is apart, the count and the rate.
- `backend/host-monitor-api.test.ts`: the fields in the answer, `shared` for a short and a long range.

## Not verified: the server

- **The rule as it is built was not run over recorded runs**, only over invented figures of the same shape. A trial of the rule on
  recorded runs came before it was built.
- **How long the runs from before take on a large history** was not measured.
