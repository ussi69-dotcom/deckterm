# Host monitor, slice 3: who holds the cards (delivery record)

Design: [2026-12-22-host-monitor-holders-design.md](2026-12-22-host-monitor-holders-design.md). Built on
`feature/host-monitor-holders`, on top of slices 1 and 2 ([2026-12-22-host-monitor.md](2026-12-22-host-monitor.md),
[2026-12-22-host-monitor-view.md](2026-12-22-host-monitor-view.md)).

## What was built

1. **`backend/services/host-monitor-types.ts`.** The shapes: a holder (a container's processes together, or one
   process outside a container) with its account, start time, engine, model, settings and the memory it holds per
   card; the provider's second delivery, `onHolders`; the summary's `holders` field, which is null whenever the
   answer is not known.
2. **`backend/services/host-monitor-holders.ts`.** The driver's process rows turned into holders from what the
   operating system lets any account read: the container from the control-group path, the container's other
   processes from the group's process list, account and start time from `/proc`. Engines are one table of data
   (how each is started, where its model is named, which flags are shown). Only the values of those flags, the model
   and the program's own name leave the file; a model given as a path or an address is shown by its last part.
   Every read may fail without failing the list.
3. **`backend/services/host-monitor-nvidia.ts`.** The second query: one short run of the driver's tool for the
   process list, one at a time, with a limit of 5 seconds, the next one a full interval after the last has ended.
   The cards' positions are found once through their device ids, which stay in that file. `stop()` ends a run in
   flight together with the figures' reader, so the quiet switch covers both.
4. **`backend/services/host-monitor-synthetic.ts`.** Example holders that agree with the example figures: two
   containers with engines and one plain process.
5. **`backend/services/host-monitor.ts`.** The service asks for holders every 15 seconds, or every sample interval
   when that is longer, and reports them in the summary only while they can be true: not before the first read,
   not while the reader is stopped or stopping, not after a failed read, not when older than three of their
   intervals.
6. **`web/host-monitor-data.js`, `web/host-monitor-view.js`, `web/styles.css`.** One more row on every tile,
   "Held by", and a "Holders" table below the tiles (a card per holder on a narrow window), with highlighting
   between a tile and the rows of its holders in both directions. A server that does not send the field gets the
   page as it was.

## Decided while building

- **A model without a flag is taken only right after the command** (`vllm serve model ...`). In any other
  order a bare word could be the value of a flag that is not in the list, a key for example, so the model then
  comes from its flag or is "not known". An explicit model flag wins.
- **An engine is recognised only at the start of a command line**, not from the same words among another
  program's arguments.
- **A model is shown only when it looks like a model id**: names joined by "/", an optional ":tag"; for a path or
  an address, its last part. Anything else is "not known". The price: a model named with other characters is not
  shown.
- **A row of the process list that cannot be read makes the whole list "not known".** Dropping the row would show
  a busy card as free.
- **"Free" is said only for a card whose own figures agree**: under a gigabyte in use and no busy share. Otherwise
  the tile says "No process listed", because the list is read less often than the figures.
- **A card's memory is "not known" when one of the holder's processes on it does not report its share**; a partial
  sum would be too small.
- **Two control groups that carry the same container id are two holders.**
- **The tile shows a model without its prefix** (what stands before the last "/"); the table has the full name.
- **Settings have a column of their own only on a wide window**, and sit on a second line of the row otherwise.
- **The example holders keep their ids through every cycle**, although a real holder gets a new one when it is
  started again.

## Tests

- `backend/services/host-monitor-holders.test.ts`: fixtures of `/proc` and of control groups in a temporary
  folder: container and plain process, a renamed worker whose engine is found through its container, a process
  that ended between two reads, entries that cannot be read, flags inside and outside the list, a key next to the
  model, an over-long value, control characters, paths and addresses as models.
- `backend/services/host-monitor-nvidia.test.ts`: the second query with a stand-in for the tool: rows for several
  cards, no rows, a failure, a run that hangs, an unknown card, stop during a run, never two runs at once.
- `backend/services/host-monitor-synthetic.test.ts`, `backend/services/host-monitor.test.ts`,
  `backend/host-monitor-api.test.ts`: the example holders, every "not known" case of the summary, the quiet
  switch, who may read.
- `web/host-monitor-data.test.js`, `web/host-monitor-view.test.js`: every wording of the tile line and the table
  row, the field absent, null and empty, several holders on one card, one holder on two cards, a holder that
  disappears, the highlight both ways.
- `tests/host-monitor-view.spec.ts` (browser, fixed answers): the tile lines and the table, free cards and cards
  nobody knows about, a server that does not send the field.

## Not verified

- **Real cards and real containers.** The driver's real process list, the control-group path of a real
  container, and whether an engine's worker processes keep a readable command line were not seen: every test and
  picture uses stand-ins, fixtures or example data.
- **The engines' flag lists** were written from the engines' documented options and not checked against a running
  engine's own help.
- A host that hides other accounts' processes: the fields then read "n/a" by design, which no real host has shown.

## Next

Recording holders over time: who held which card from when to when, as a timeline under the charts.
