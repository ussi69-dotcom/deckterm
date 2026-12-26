# Host monitor, slice 14: a run's own record: design

Builds on the record of runs
([2026-12-22-host-monitor-runs-design.md](2026-12-22-host-monitor-runs-design.md)) and the comparison of runs
([2026-12-23-host-monitor-compare-design.md](2026-12-23-host-monitor-compare-design.md)).
Delivery record: `2026-12-23-host-monitor-records.md`.

## What this is

The Monitor sees which engine held which card, from when to when, and compares runs by the settings it can see. A harness, such
as a tuning script or a benchmark, starts many runs one after another and changes one thing at a time. Often that is a thing the
Monitor cannot see: a flag outside its list, or an environment variable. All these runs then look like one configuration.

The harness knows better, and usually writes it down. This slice reads those notes, one small JSON file per run, and answers each
with the run the Monitor saw itself: what the harness called the run, whether it counts it as a measurement, what it varied, and the
figures it measured. A run to which no run in the Monitor's own record belongs is answered from its harness's record alone and marked as such.

It only reads. It starts no run, asks no engine and writes nothing into the harness's folder.

## The setting

`DECKTERM_HOST_MONITOR_RUN_RECORDS`: the absolute path of **one** folder. Unset or empty, which is the default, the part is off: nothing
is read, and the answers say `records: null`. A value that is not an absolute path is a configuration problem, and the server does not
start with it. Whether the folder is there is not checked at the start: a harness may make it later.

## The file

One folder per run, at most three folders deep below the named one, with a file named `run.json` in it. The named folder may be such a
folder itself. A made-up example:

```json
{
  "label": "16-02",
  "kind": "measured",
  "state": "final",
  "valid": true,
  "marks": ["one request was tried again"],
  "started_at": "2030-01-01T10:00:00Z",
  "ended_at": "2030-01-01T10:20:00Z",
  "container_id": "a1a1a1a1a1a1",
  "axis": "batch-size",
  "value": 16,
  "change": { "batch-size": 16 },
  "numbers": { "tokens_per_s": 1234.5, "first_token_s": 0.25 }
}
```

The file is a JSON object. Only these keys are read, and each may be missing:

| Key | Meaning |
|---|---|
| `label` | what the harness called the run; at most 80 characters |
| `kind` | its word for what the run was for; at most 24. None or `measured`: a measurement |
| `state` | `final`: the record is finished. Anything else: it is not |
| `valid` | `true` or `false`; anything else: the record does not say |
| `why` | a list of texts, the reasons why a run is not valid; the first 3, at most 160 characters each |
| `marks` | a list of texts, remarks on a run that still counts; the same |
| `started_at`, `ended_at` | ISO times with their zone: `Z`, or hours and minutes such as `+02:00`. Without a zone, with another form of it (`+02`, `+0200`), or on a day that does not exist it counts as no time. They tell which of several records is the latest, where the end counts when no start is given, and when a run was that is known from its record alone |
| `numbers` | an object of names and numbers, the harness's own figures; the first 12 |
| `axis` | what the harness varied in this series of runs; at most 60 characters |
| `value` | this run's value on that axis, a text or a number; at most 60 characters. Not told without an axis |
| `change` | there and `null`: nothing was changed, the run is the reference of its axis. Of any other content nothing is told |
| `reference` | `true`: the same, said directly |
| `container_id`, else `watch.container` | the container's id, whole or its first 12 characters or more, in small hex digits |

The words are text that somebody else wrote. The server takes control characters out of them and cuts them; a text of which nothing is
left counts as none. The name of a number begins with a letter and has at most 40 letters, digits, `_`, `.` and `-`; one with another
name, or whose value is not a finite number, is left out. So is a number whose size, on either side of zero, is over 1e15. The page shows all of it as text, never as markup.

## What is not read, and why

- **Any other key.** A record often holds the whole command line or the environment of the run, and these can carry a key. They are
  part of the file and so pass through the server's memory while it is parsed, but nothing of them is kept, logged or answered.
- **Any other file** of a record's folder, such as logs and raw results, and what lies in folders below it.
- **Whatever a link leads to.** A linked folder and a linked `run.json` are skipped, so a link in the folder cannot make the server read
  something else. Right before a record's file is read, the real path of its folder must lie below the real path of the named folder; a
  folder that was swapped for a link since it was listed is skipped as well. That is no failure: a link called "latest" is common. Only the
  named folder itself may be a link.

## Which run a record belongs to

By the container's id and by nothing else. The id of a run of the kind "container" is the container's own, and so is the record's; the
shorter of the two, of at least 12 characters, must be the beginning of the other. The "#2" that a run has when two folders of the
system carry one id does not count. Of several records for one container the one that started last is taken, by the times that are believed (below).

**Not by time.** The harness notes a start before the engine is there and an end after it is gone, while the Monitor sees a run from its first list to its
last, up to a quarter of a minute later. Runs follow each other within seconds, and two may go on at once on different cards. A
join by time would be right most of the time and would now and then put the figures of one run beside another, without anybody seeing
it. An id is right or not there.

## The answer

`GET /api/host/runs` has two new fields; no route is added, and who may read it does not change.

- `records`: null while the part is off. Else `readAtS`, when the last pass over the folder began (null before the first has ended), and
  `incomplete`: a folder or a file could not be read, or there were more than are looked at or kept. A named folder that is missing gives no records
  and `incomplete`; such a pass counts as one.
- Every run has `record` (`HostRunRecord`), or null when no record names its container.

Two more were added later, for the runs that only their records know of (an older server sends neither):

- `recorded`: a list of `HostRecordedRun`, oldest first: `id`, `startedAtS`, `endedAtS`, `container` and `record`. Empty while `records` is null.
- `recordedTruncated`: there were more than 200; those that started last are kept.

The record is joined when the answer is made. **The Monitor keeps no copy**: neither the history file nor the events know of it. The
member `label` of a run names a configuration and is not set from a record, whose label names one run.

## Runs known from their record alone

**What counts as not seen.** A record is answered in `recorded` when the Monitor's **whole** record of runs, not only the range that was asked,
holds no run of the container it names. The first 12 characters of the id decide. A run at any other time, or one with a "#2", is enough: the
record belongs to that run. A run of the kind "process" never counts. A record that names no container joins nothing and is answered here.

What the Monitor saw is not known while its history file cannot be used (it then keeps a history in memory only, which begins empty), nor when the
file cannot be asked. `recorded` is then empty and `recordedTruncated` false, also for records without a container: a run is not called unseen on a guess.

**When it was.** By the record's own times, since there are no others. When the end lies before the start both are null, whatever else is wrong with
them. Else a time that is no time by the table above, or lies before the year 2000 or more than a day after now, is null. A record overlaps the range by its two times; with only one it counts as a
moment. Of several records for one container the one that started last is taken, also when only an earlier one lies in the range. A record without a container is
never dropped for another one.

**What is told.** The times, the first 12 characters of the container's id, and the record as everywhere. No cards, no usage, no steady part, no
engine and no model: the record does not say them. No event is written for such a run. Its `id` is "r:c:" and the container's 12 characters, or
"r:p:" and 12 characters of a hash of the folder's path below the named one: two kinds that cannot meet, whatever a record names as its container.
It stays the same from read to read and never shows the path.

During a pause what was read before is still answered.

## How it is read

**When.** Once a minute with the sampler, or with every sample when those are rarer. Counted in samples; there is no timer of its own.
One pass at a time. The pause switch stops it, unlike the server's own figures: a pause is asked for so that nothing disturbs a
measurement, and the records lie where the harness works. A pass that goes on is ended and changes nothing; what was read before stays known. After a pause
the next pass comes within a minute. A stop ends the pass, and every start reads anew.

**How much.** A folder that holds a `run.json` is a record's folder and is not searched further.

- A finished record is read once. After that it is only looked for in the list of the folder above: when its own folder is gone from there, it is
  forgotten. Nothing else about it is noticed.
- One that is not finished is looked at in every pass (one `lstat`) and read again when its size or its time of change is another.
- A file that does not parse is skipped, makes the answer `incomplete` and is tried again in the next pass: the harness may be writing
  it. So is one larger than 256 KiB, and one that grew while it was read, also when what came of it parses.
- What was known of a record or of a sub-folder stays while it cannot be read. When the named folder itself cannot be listed, nothing is known.

**Bounds.** At most 4,000 folders are looked at in a pass, the named one among them and those of finished records too: level by level, the last by name first,
since names often begin with a date or a number. At most 2,000 records are kept, those that started last by the times
that are believed (the rule under "When it was"). A record without such a time comes after all that have one, so a wrong date pushes no other record out; while there is room it is kept
and still belongs to the run of its container. Of the sub-folders of one folder no more are taken
than the pass may still look at. Beyond any of these the answer is `incomplete`. Of a record beyond the 2,000 only its file's stamp and its times are remembered, so that it is not read
again and again. Every list, look and read is given up after 2 seconds, alone; one that has not answered is not asked again before it did,
also not by the reader of the next start in the same process, and while 64 of them hang nothing else is asked. The look at where a record's folder really lies shares
the 2 seconds of the read behind it. Should a pass fail for a reason of its own, what was known stays and the answer is `incomplete`.

## What the page does with it

A run **counts by its record** when the record is finished, says that the run is valid, and is of no kind or of the kind "measured". The
server gives the facts; the page works this out and finds the words. It shows the label and the harness's figures with the run, says why
a run does not count, and tells runs apart by the axis and the value where the harness varied something the Monitor cannot see. It shows
every word of a record as text.

A record counts once per container, whose id is what stands before a "#". A container that lets its cards go and takes them again makes two
runs with one record: the record's figures then count with the longest of that container's ended runs that are compared. The Monitor's own
figures stay per run.

The reference of an axis by the records is the first configuration that the records call the reference and in which a run counts for the
records' figures. Without such a one it is the oldest configuration in which a run counts by its record, and without that the oldest.
Only a reference of the first kind stands first in its table; a fall-back, or one chosen on the page, keeps its place.

At most 12 of the records' figures are offered, those of runs that count by their record first.

A run of `recorded` is described as **known from its record only: no run the Monitor recorded belongs to it**. The page does not say that the
Monitor did not watch: it may have watched and seen nothing on a card, have seen the run under another id, or have forgotten it since.

Along an axis such a run is **never put into the row or the statistics of a configuration that the Monitor saw**. Its engine, model and settings are
not known, so nobody can say that it is the same configuration. Such runs form tables of their own, one per axis, named "Model not known · " and the
axis, and are compared only with each other. No seen run is compared against one of them, and none of them against a seen run.

When `recordedTruncated` says that not every such run is answered, the comparison and the lane of these runs say so too.

## Example records

With `DECKTERM_HOST_MONITOR=synthetic` no folder is read, whatever the setting says. Every run of the first example engine has a record that is a fixed
function of its container: the axis "batch-size" with "8", the reference, and "16" in turns, labels such as "8-03", two figures that differ by a few
percent from run to run and are a little better for "16", and one warm-up in seven. The second example engine has no record.

Two more example records name containers that no example run has: "32-01", which is valid, and "32-02", which is not and says why. They lie one to
eight hours back: every six hours of the clock two new ones take the place of the old. So a day always has both, and the last hour none.

## Limits of this slice

- Only runs in a container are joined. An engine that a harness starts as a plain process has no record here.
- A record without a container's id is joined to nothing. Where it is of a run that the Monitor did see, that run is told twice: as seen, and from
  its record alone.
- A record without a time that can be right, whose run the Monitor did not see, is not answered. A harness that writes its times without a zone
  has none.
- Of a run known from its record alone nothing of the cards is known, not even whether it used one.
- A run that the Monitor saw under another container's id than the record names is not recognised, and is told twice as well.
- The Monitor forgets a run 30 days after its end, and earlier when it has more than 5,000. A record that is still there is then told as one
  to which no recorded run belongs, while its times lie in the range.
- A run that has just begun is told from its record until the first list of holders that has it. One whose record gives only a start is a moment,
  also while it goes on.
- A container that holds a card, lets it go and takes it again makes two runs; both have the same record.
- A folder that is removed takes its labels and figures with it, also for runs that are still listed.
- A finished record is read once, so one that is corrected or replaced later is not seen again before its folder has another name or the
  monitor starts again. A start in the same process may still take the answer of a read that was under way at the stop, and then keeps
  what the file said before.
- A folder that is swapped for a link in the instant between the look at its real path and the read of its file is not excluded. The named
  folder is the administrator's: who may write below it decides what is read. The check asks only that the folder lies below the named
  one: a folder swapped for a link to another place inside it can bring in a `run.json` that lies below another record's folder.
- A very large folder is listed whole before it is cut to what a pass may look at: for that moment the reader holds the whole listing.
- Where the named folder is itself one record's folder, a record that is not finished stays known, and the answer is `incomplete`, while its
  file cannot be looked at. A finished one goes when the folder cannot be listed.
- A `run.json` that turns into a pipe after its folder was listed is opened, without waiting for a writer, and never read.
- A value on an axis is best written as a string. A number is told as JSON reads it, so two very large numbers can become the same.
- A change that leaves the size of an unfinished file as it is, within the few milliseconds in which the system's clock for files stands
  still, is not noticed.
- Up to a minute passes before a new record is known, and as long again when records beyond the 2,000 get a place.
- The Monitor believes the record. Whether the harness's figures are right is not checked.

## Tests

No test reads a real folder of records: each makes its own, with invented labels, figures and ids.

- The reader: where records are found and where not, links, a folder that becomes one, what is read again and what is not, files that do not
  parse, are too large or grow, the bounds, wrong dates among too many records, a read that hangs, a pass that is ended, a pass that fails, the cleaning of every word and number, the reference.
- The join: whole and short ids, "#2", another container, a process, several records for one container.
- The records of a range: both times, one, none, wrong and reversed ones, days that do not exist, zones, the edges of the range, ids that stay, tell no path and cannot be taken by another record.
- Which containers were seen: in the file, not yet in it, after a restart, "#2", a process, and a run from before the range.
- The service: off, on, the rhythm, the pause, a stop, a reader that fails, a history file that cannot be used, more than 200 runs known from records alone, the example mode.
- The route: the example records in the answer.
