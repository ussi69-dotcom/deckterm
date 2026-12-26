# Host monitor, slice 14: a run's own record (delivery record)

Design: [2026-12-23-host-monitor-records-design.md](2026-12-23-host-monitor-records-design.md).

## What was built: the server

1. **`backend/services/host-monitor-records.ts`** (new). `createRunRecordsReader` reads the `run.json` files below a folder, pass by pass,
   and finds the record that names a run's container.
2. **`backend/services/host-monitor-types.ts`.** `HostRunRecord` and `HostRunRecordsState`, `records` in `HostRuns` and `record` in
   `HostRunAnswer`.
3. **`backend/services/host-monitor.ts`.** The reader is made at a start when a folder is named, driven with the sampler and ended by a
   pause and a stop. `runs` joins the records into its answer.
4. **`backend/services/host-monitor-runs.ts`.** Only a type: what the record of runs answers has no field of a harness's record.
5. **`backend/services/host-monitor-synthetic.ts`.** Example records for the runs of the first example engine.
6. **`backend/settings-check.ts`, `backend/server.ts`.** `DECKTERM_HOST_MONITOR_RUN_RECORDS` is a checked setting of a new kind, a folder.
7. **`backend/services/host-monitor-holders.ts`, `host-monitor-nvidia.ts`.** A repair of its own: a process that the driver still lists and
   the process table no longer has stays with the holder it was under in the list before, for one list only and only when the table could
   read it in that list. After that it is a holder of its own. Replaced since: a process is read once and keeps its holder
   while it is listed; see "Added later: a process is read once" in the design of the holders.
8. **Documents.** `CLAUDE.md`, `docs/configuration.md`, `.env.example`, the design of the holders.

## Decided while building

- **The pause ends a pass** that goes on, not only the next ones, so nothing of the folder is read once the switch is asked for, except a read that is under way.
- **What cannot be read stays as it was known.** A file the harness is just writing would otherwise lose its label for a minute. The named
  folder is the exception: without it there is nothing.
- **A pass over a folder that is missing counts as a pass**: `readAtS` moves on. Null would read as "not looked yet" for ever.
- **A link is no failure.** It is skipped by rule, and `incomplete` stays false. The same holds for a folder that became one since it was
  listed: the real path of a record's folder is looked at right before its file is read, within the same 2 seconds, because the flag that
  refuses a link when a file is opened guards only the last part of the path.
- **A file that grew while it was read is not a whole record**, also when what came of it parses: a finished one would never be read again.
- **The sub-folders of one folder are cut to what the pass may still look at** before they are put together, so that a very large folder
  cannot make a pass fail.
- **A pass that fails leaves `incomplete` true** and keeps what was known, with the time of the pass before.
- **The folders of finished records count towards the 4,000**, or the bound would move with every pass.
- **The time of change is the system's own (`ctime`)**: a file with an older date that is moved into place is noticed too.
- **The start of a record falls back to its end** where only that is given; a record without either comes last.
- The next three points, and the one on a failed list, held until then (the change named in point 7 above).
- **A holder's facts come from the processes that can be read**, when it has any; a process that is only kept adds its cards and its memory. Taking
  the facts of the list before instead would show a container that was started again with its old settings.
- **Except the engine, the model and the settings, where those processes name no engine** and the holder had one in the list before: these
  stay. When the engine's main process ends before its workers and the driver still names it, the run keeps its engine and stays in the
  comparison. The processes of a container that was started again name an engine, so it still shows its settings of now.
- **A holder of kept processes alone keeps its facts, but names no engine port and no page of figures**: no engine is there to ask, and the
  next one may have that port already.
- **A number over 1e15 in size is left out** like one that is not finite.
- **A list of holders that failed leaves no memory** for the next one: the list before is then not known.

Tests: `host-monitor-records.test.ts` (the reader and the join, on folders of its own), new cases in the tests of the service, the
example, the settings, the graceful stop, the route, the holders and the card reader.

## The page

What was built:

- **What a record says of a run** (`web/host-monitor-data.js`): `whyNotByRecord` says why a run does not count by its own record ("its
  record is not finished", 'its record says "warm-up"', "its record says not valid: ...") or null. The record's label leads in the run's
  text and in "Earlier runs"; a run that does not count says so in a few words; the full text has one sentence with the label, the axis
  and value, whether it counts, the numbers and the marks.
- **The comparison** groups by model and axis: a model's runs without an axis first, then one table per axis, with the axis in the heading
  and in the table's name. Axis and value are part of a configuration's key, and its label ends with the value, unless a setting that
  the label tells already has that value ("max-num-seqs 16", not "max-num-seqs 16 · 16"). The reference of a group, until another is
  chosen, is the first configuration that the records call the reference and in which a run counts for the records' figures (it has ended,
  the record is finished, measured and valid, and it is the run of its container that counts); without such a one the oldest in which a
  run counts that way; without that the oldest. So a configuration of warm-ups only is never the reference while another has a run that
  counts. Only a reference that the records name stands first in the table of an axis, also when another was chosen; the others keep their
  order.
- **The records' numbers are figures to compare**, before the fixed ones and marked "(run record)". The first of them for which a run
  counts is shown first. They need an end, a record that counts and the number, and no steady part. 12 are offered, those in the records of runs
  that count by their record first, then the others, each in the order first seen; one sentence says how many more the records name.
- **One record is one measurement.** A container that lets its cards go and takes them again, or that is listed twice for two control-group
  folders ("c:..." and "c:...#2"), makes two runs with one record: the rule goes by the container, which is the run's id before a "#". For a record's
  figure only the run that lasted longest counts (of equal ones the later); the others stay in the list with "not counted: its record counts
  with another run of this container". For the Monitor's own figures each of them counts, because each has its own steady part.
- **A run that does not count by its record counts for no figure.** It stays in the list with its reason.
- **A percent that is not finite** (a reference next to zero) reads "n/a", against the reference and in the spread, and no run is told apart
  by it.
- **A row that a new answer moves keeps the keyboard**, in the whole panel of the runs.
- **The view** (`web/host-monitor-view.js`): the column "Label" in an opened configuration, there only while a compared run has a record.
  Every word of a record is written as text.
- `web/styles.css`: the grid with the new column; on a narrow Monitor a long name of a figure takes two lines within a finger's height,
  and long words in the list of runs and under the band break.
- The Monitor's line in `web/feature-guide.js` names the records, and `CHANGELOG.md` has an entry.

Decisions:

- **A finished record that does not say whether the run was valid** (`valid` null) does not count: "its record does not say that it is
  valid". The rule asks for valid to be true.
- **The order of the reasons**: still running, then the record's (not finished, its kind, not valid), then the steady part's. A warm-up
  without a steady part is told as a warm-up.
- **The segments of the band keep their short name** (engine and model); the label leads in their text and title.
- **Which run a record counts with** is chosen among the runs that have ended, whatever the figure and also across configurations: a longer
  one that is still running does not take the place of one that has ended.
- **The rule for the reference by the records** holds for the group without an axis too: there a configuration with a run that counts by
  its record goes before an older one without records. The order of that table stays as it was.
- **Two configurations that only the value on the axis tells apart** keep it at the end of their labels, even where both would leave it out.
- **An axis without a value** reads "n/a" and is a configuration of its own.
- **A reference chosen in one group does not count in another.** Every group's key is the same kind of text, of the model and the axis or
  null, so that no model's name can be taken for another group. The choices live only in the page's memory: no saved one had to be kept.
- **`records.incomplete`** adds one sentence to the comparison: "Not every run record could be read or kept: a run may lack its own here."
- **Percent of a base below zero** is taken of its size, so that more is always "+". The other figures are never below zero.
- **A choice's internal name** is `record:` and the number's name, so that a number called "power" does not hide the Monitor's own.

Limits:

- When a record with an axis arrives after its run was already listed, the run moves to another configuration; one that was opened for it
  can close.
- A label leaves the value out when any setting it tells has the same value, also one that is not what the harness varied; the title has
  the axis with its value.
- The list "Earlier runs" says of each run what its record says: of two runs with one record both titles read "it counts". Only the
  comparison tells which of them counts.

Tests: every function above, among them that an answer without records gives the same comparison as before; the drawing on the stand-in
page (a table per axis, a reference per group, the column that comes and goes, the keyboard's place when the choices change, a label with
markup shown as its characters); the narrow layout in the style sheet; and four browser cases with fixed answers (a group with an axis and
a warm-up left out, the labels in the list of runs, a server that reads no records, a phone with the longest words there can be). The
browser cases were written and not run by their author.

## Added later: runs known from their record alone

Design: the part "Runs known from their record alone" of the design above.

What was built, the server:

1. **`host-monitor-records.ts`.** `recordedIn`: the records that overlap a range by the times that are believed, of several records for one
   container the latest only, each with an id that stays the same from read to read.
2. **`host-monitor-store.ts`, `host-monitor-runs.ts`.** `containersWithRuns` and `containersSeen`: which of the named containers have a run in
   the whole record of runs, by one read that uses the key, and those that are not written to the file yet.
3. **`host-monitor.ts`, `host-monitor-types.ts`.** `runs` answers `recorded` (`HostRecordedRun`: at most 200, the newest, oldest first) and
   `recordedTruncated`. None is told while the history file cannot be used or cannot be asked.
4. **`host-monitor-synthetic.ts`.** Two example records of containers that no example run has, one valid and one not.

The page:

- **The band** has a lane "Recorded only" for these runs. **"Earlier runs"** lists them with a line "Run record" under the row and "n/a" for the
  cards.
- **The comparison** keeps them in tables of their own, "Model not known · " and the axis. None is compared with a run that the Monitor saw.
- **An answer that was cut** is told under the list, at the lane and at those tables.

Decided while building:

- **A run is not called unseen on a guess.** With a history that is kept in memory only, every record would read as unseen.
- **The page does not say that the Monitor did not watch**, only that no run it recorded belongs to the record.
- **The model is never taken from a seen run with the same axis.** A record of another experiment could otherwise become the reference of a
  model's table.
- **A time is believed or it is null.** The order under the bounds goes by the believed times, so a record with a wrong date pushes no other out.
- **The two kinds of id cannot meet**, whatever a record names as its container.

Tests: new cases in `host-monitor-records.test.ts`, `host-monitor-store.test.ts`, `host-monitor-runs.test.ts`, `host-monitor.test.ts`,
`host-monitor-synthetic.test.ts`, `host-monitor-api.test.ts`, `web/host-monitor-data.test.js` and `web/host-monitor-view.test.js`; three browser
cases with fixed answers (the lane, the rows and the place along the axis; more of them than are answered; a phone).

Beyond the tests: the reader of this version was run once over a folder of a harness's real records. Every record to which no recorded run
belonged was answered once, with both of its times, and no id carried a path.
