# Host monitor, slice 18: what the Monitor reads, and a pause from the host: design

Since 29 December 2026 the place is called "Data sources", and its button is in the menu "More" of the line on top:
see [one screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 24 December 2026. Builds on [the host monitor](2026-12-22-host-monitor-design.md), on [the
details](2026-12-24-host-monitor-details-design.md), whose way of opening a place it uses, and on the designs of the
holders, engines, disks, groups, health and run records, all named `host-monitor` in this folder.

## What this is

DeckTerm is a terminal workspace in the browser. Its **Monitor** shows the server's GPU cards and the server itself.
Whoever measures something on that server must be able to say what the Monitor did there meanwhile, and to stop it. This
slice adds one place that says every kind of read with its pace, its state and its counts; the same counts between two
times, and from them a sentence for one run; and a **pause from the host**: a file on the server that stops the reads.

A **holder** is a container or a process that has memory on a card; a **run** is one holder from its first sight to its
last. The **switch** is the button "Pause GPU sampling". A **harness** is a program that starts runs to measure them.

Nothing here reads the cards or the server anew or more often. The one new look is whether the pause file is there, and
where it is not, whether its folder is.

## What is there today

Line numbers are those of the code this was written against. `hm` stands for `backend/services/host-monitor`.

| Kind | What is really done | How often | Limit | Where |
|---|---|---|---|---|
| `cards` | one `nvidia-smi` that repeats by itself | each sample, 5 s | none | host-monitor-nvidia.ts:250, 306 |
| `card-list` | short runs of the same program | 15 s after the last ended | 5 s | host-monitor-nvidia.ts:418, 468, 528 |
| `processes` | process table, control groups, accounts, network table | a new process | 5 s | host-monitor-holders.ts:639 |
| `engines` | one GET to the local address per engine | after a list | 2 s, round 10 s | host-monitor-engines.ts:283, 444 |
| `records` | small files that a harness wrote | 60 s | 2 s per file | host-monitor-records.ts:387 |
| `server` | processor times, memory, load | each sample | none | host-monitor.ts:796, 1054 |
| `flows` | two files of counters: disks, network | each sample | none | host-monitor-disks.ts:288, 320 |
| `volumes` | mount table, `statfs` | once a minute | 2 s each | host-monitor-disks.ts:167, host-monitor.ts:1164 |
| `groups` | control groups: who uses the server | 15 s or more | 2 s | host-monitor-groups.ts:434, host-monitor.ts:1069 |
| `health` | sensors, arrays, memory errors, pressure | 30 s | 2 s per file | host-monitor-health.ts:485 |

- **A sample** comes every 5 seconds, or every 1 to 60 by a setting (`backend/settings-check.ts`:322).
- **No page causes any of these.** The GET routes answer from memory and from the history (host-monitor.ts:1603-1739).
- **The switch** ends both queries of the driver and what follows from them (host-monitor.ts:1318-1351), and the run records
  (1072, 1749). The server's own figures, disks, groups and health go on. It survives a restart (1408-1436).
- **"Paused" is said when the reader's processes have ended** (host-monitor.ts:1396). A look at the process table that is still
  open is not waited for (host-monitor-nvidia.ts:542).
- **The summary** tells `quiet`, `quietState`, `quietSinceMs`, `stale` and `error`, all of the card reader. Of the
  others it has only the field itself: `groups` and `health` are null when off, not there, failed or old alike
  (host-monitor-types.ts:891-902).
- **What is kept of a pause** is a stretch without lists, and only one longer than three of them, 45 seconds
  (host-monitor-runs.ts:33, 246). Neither its cause nor its exact times are kept. No read is counted anywhere.
- **The page** says "GPU sampling paused" on top (`web/host-monitor-data.js`:920), and nothing of the other reads.

## The counts

**`host-monitor-reads.ts`** (new) is a ledger, one per Monitor, handed to every reader. A read is counted **where it is made**:

```ts
type HostReadKind = "cards" | "card-list" | "processes" | "engines" | "records"
  | "server" | "flows" | "volumes" | "groups" | "health" | "pause-file";
type HostReadOutcome = "whole" | "part" | "failed" | "missing"; // missing: this server has no such thing
type HostReadsLedger = {
  /** One read begins. gaveUp: its time limit is over, but it has not come back. */
  begin(kind: HostReadKind): { gaveUp(): void; end(outcome: HostReadOutcome, files?: number): void };
  sample(): void;                     // the cards' program delivered one
  readerStarted(pid: number | null): void;
  readerEnded(failed: boolean): void;
};
```

- **What one read is.** For `cards` a sample that arrived; for `card-list` one short run of the program; for `engines`
  one request; for all others one pass, however many files it opens. A pass of `processes` counts when it tried a
  file, and says how many it read; one that was gone or could not be read is none. `readFile` of `HolderSystem` is
  wrapped in `host-monitor-nvidia.ts`; `host-monitor-holders.ts` only says why a file did not come.
- **The program for the cards repeats by itself**, so its samples are seen and not its queries, and no duration: null.
- **Failed**: it could not be made, was given up after its limit, or brought nothing. "Part" is no failure, and neither
  is a read that a pause or a newer list ends. One that is given up fails at once and stays **open** until it returns.
- Durations come from a clock that nobody sets. Every reader takes the ledger as an option; without one nothing counts.

**In the history file.** With every sample of the server, in the same transaction, the reads that ended since the sample
before are written as rows of the two tables that are there, minutes and quarters of an hour. No new table:

| Series | Value of one read | From a row come |
|---|---|---|
| `reads.<kind>` (11) | its milliseconds; 0 for `cards` | how many, the total, the longest (`max`) |
| `reads.<kind>.failed` (at most 11) | 1 | how many failed |
| `reads.processes.files` | files read | their sum |
| `reads.cards.starts` | 1 | how often the program was started |

`record(atMs, values, reads?)` of the store gets the third argument: `{ atS, key, count, total, max }[]`, by the minute
in which each read ended. These rows go only to the file, never to the samples in memory. A write that fails is tried
again with the next sample.

- **What it costs.** A series has at most 2,880 rows of minutes (48 hours) and as many of quarters (30 days). Usually 12
  to 14 series exist: about 80,000 rows, some 3 MB by the size of a row (worked out, not measured). A sample writes 6 to
  10 rows more; with four cards it writes about 54 today. The program for the cards does nothing more.
- **The limit of 256 series** guards against names without end. These 24 are a fixed list, so they are let in beside it
  and left out of `seriesCount()`: no count is lost on a full file, and the groups' share stays what it is.

## The route

**`GET /api/host/reads`** stands behind the same decision as `/api/host/runs`; a refusal is audited as `host.read`. It
never has a path, a command line, an account, a port, a device's name or the text of an error. A person whose account is
turned off is answered 403 by the server's early answer before this route runs
(`docs/plans/2026-12-26-turned-off-account.md`).

```ts
type HostPaused = {
  switchSinceMs: number | null;
  fileSinceMs: number | null;          // since when the file was seen, or could not be looked at
  /** "none": no such file is set. "unknown": it cannot be looked at, which counts as there. */
  file: "none" | "absent" | "present" | "unknown";
  stillOpen: HostReadKind[];           // reads that the pause ends and that have not come back yet
};
type HostRead = {
  kind: HostReadKind; of: "driver" | "engine" | "files";
  state: "off" | "not-there" | "paused" | "failing" | "reading";
  pausedBy: Array<"switch" | "file">;  // empty unless paused
  failingSinceMs: number | null;       // the first failure since the last good read
  partly: boolean;                     // the newest one lacked something
  everyMs: number | null;              // null for "processes": it has no pace of its own
  limitMs: number | null;              // null: none
  lastAtMs: number | null;             // null: none has ended yet
  open: number; times: number; failures: number; totalMs: number | null; longestMs: number | null;
  files: number | null;                // null for all but "processes"
};
type HostPauseSpan = { by: "switch" | "file"; askedMs: number; stoppedMs: number | null; endedMs: number | null;
  endUnseen: boolean };
type HostReads = {
  atMs: number; sinceMs: number; example: boolean;  // sinceMs: the start of the Monitor, from which it counts
  quietState: QuietState; paused: HostPaused;
  reads: HostRead[];                   // all eleven, in the order of HostReadKind
  cardReader: { pid: number | null; startedAtMs: number | null; intervalMs: number; starts: number } | null;
  pauses: HostPauseSpan[];             // the newest ten, the newest first
};
```

**The states**, the first that fits: `off` by a setting; `not-there` (no program for the cards, or the last outcome was
"missing"); `paused`; `failing`; `reading`. The cards also fail while their program runs and is silent for three
intervals. `card-list`, `processes` and `engines` are not there without the cards. The summary gets the same `paused`,
nothing else; `quiet` is true for either cause and `quietSinceMs` is since when either held without a break.

**Between two times.** `GET /api/host/reads?fromS=1800000000&toS=1800003600`, both or neither, up to 30 days apart:

```ts
type HostReadsWindow = {
  fromS: number; toS: number;          // what was counted; equal when no whole row lies inside
  stepS: 60 | 900;
  sampledS: number;                    // the seconds of it in which the Monitor ran and counted
  reads: Array<{ kind: HostReadKind; of: HostRead["of"]; times: number | null; failures: number | null;
    totalMs: number | null; longestMs: number | null; files: number | null }>;
  readerStarts: number | null;
  pauses: HostPauseSpan[];             // those that touch what was asked for, oldest first
  pausesCut: boolean;                  // older ones were dropped: there may have been more
};
```

- **Only whole rows inside the window count.** 10:00:20 to 11:00:40 is answered as 10:01 to 11:00. Sharing a minute out
  would invent counts, and taking it whole would show reads from before a quiet time in it. So a window inside a pause
  answers **zeros** for all that was paused. Its end is also cut at the last minute that is written completely.
- **One table for all of it**, by the border of `answeredSpan` (host-monitor-store.ts:174): minutes, else quarters of an hour.
- **0 or not known.** `server` is read with every sample, also in a pause, so its rows say when the Monitor counted:
  `sampledS` adds up its whole rows: a row that lacks at most one sample (and one more for every hundred that are due in
  it) counts as a whole, because a sample that comes late loses no count: the counts wait for the next one. A row that
  lacks more counts the time of its samples. With 0 seconds every count is null; else a kind without a row has 0.
- **Errors**: 400 `invalid_span`; 503 `history_unreadable`; 404 where the Monitor is off, as for the other routes.

**The pauses** are kept as a list under the key `pauses` of the table `state`, beside the switch: the newest 200 of the
last 30 days, written when one is asked for, is in force and ends. A pause by the switch that is on at a restart goes
on. One by the file goes on when the file is still there; else its end is the start of the Monitor, with `endUnseen`.

## The place in the page

**It is a place of its own, like a detail**: a panel instead of the tab's content, with "Back" and the address
`?monitor=reads&from=server`. Not a seventh tab: it is needed for a minute and from every tab, and an address can stand
in the record of a measurement. An older page shows its first tab for that address.

**Ways in:** the button "What is read" (`host-monitor-line-reads`) in the line on top, beside the pause button, on every
tab and also while nobody may pause; the same words in the question that the pause button asks; and "What the Monitor
reads now" in a run's detail. They are there only when the summary has `paused`: an older server is not asked in vain.

It is asked for when it opens, every 15 seconds while it is open and the page is visible, and at once after the server's
answer to the switch, from which the 15 seconds begin anew; closed, never. After that answer, also a refusal or none that
came through, nothing is kept of what the place said before: a request on its way is given up, the place says "Loading"
until the new counts are here, and one that fails does not bring the old words back.

**Heading:** "What the Monitor reads". Below it one of these lines:

- "Reading. Nothing is paused."
- "Paused on this page since 10:00:02: nothing reads the cards.", or "Paused by the host since 10:00:02: nothing reads
  the cards.", or for both "Paused by the host since 10:00:02, and on this page: nothing reads the cards."
- The time is that from which the pause is in force: `stoppedMs` of its open entry in `pauses`. Where it was asked for a
  second or more before, that is said too: "Paused on this page since 10:00:37 (asked for 10:00:00): nothing reads the
  cards." Without that entry only the request is known, and it is told as that: "Paused on this page (asked for 10:00:00):
  nothing reads the cards."
- "Paused: the pause file could not be checked. Nothing reads the cards."
- Not in force yet: "Pausing. Still open: a short question to the cards' driver." This also where a server says "on"
  and names something that is still open.
- "Cannot stop the reader: it may still be reading the cards."

Then: "Counted since the Monitor started, 24 Dec 08:12. Open pages do not change the Monitor's own counts; those of the
other parts of DeckTerm follow the pages that are open." With example data: "These are the turns of the example: the
Monitor itself reads nothing of this server. The other parts of DeckTerm, below, are counted as they are." An older
server counts only the Monitor's own reads: "Open pages do not change these counts.", and "These are the turns of the
example: nothing of this server is read."

**The card reader:** "Process" 4711 (or "none now"; "not known" where one was started and its number is not known),
"Started", "Interval", "Started so often". The example has no card reader and no such section. **Then three tables**, so
that reads of the driver stand apart: "Asks the cards' driver", "Asks the engines", "Reads files of the server".

| Kind | What it reads | How often |
|---|---|---|
| `cards` | Busy share, memory, power and temperature of the cards | every 5 s, by one program that keeps running |
| `card-list` | Short questions to the cards' driver: who holds memory on the cards, and at the start which card is which | 15 s after the last answer |
| `engines` | The engines' own figures, one page per engine | after every list of holders |
| `processes` | Account, start, program, engine settings of such a process | once each; its start again after a pause |
| `records` | The run records in the folder that is set | every 60 s |
| `server` | Processor time, memory and load | every 5 s |
| `flows` | What goes to the disks and over the network | every 5 s |
| `volumes` | How full the filesystems are | once a minute |
| `groups` | Who uses the processors and the memory | every 15 s |
| `health` | Temperatures, software arrays, memory errors, pressure | every 30 s |
| `pause-file` | Whether the pause file is there | every 5 s |

**A fourth table, "Other parts of DeckTerm"**, stands before the pauses, where the server counts these. The line above its
rows: "Read by DeckTerm outside the Monitor. No pause stops these."

| Kind | What it reads | How often |
|---|---|---|
| `toolbar` | Processor, memory and disk figures for the toolbar | every 10 s for each page that is in view |
| `process-list` | The list of all processes, by which DeckTerm tells which agent runs in a terminal | for the lists of an open page, when an agent says that it is done, when a session is taken up again, and for alerts when an operator session is found |
| `self-check` | DeckTerm's check of itself: the free space of its own folder, a trial write, a question to its own terminal server | every 60 s; a request for its health starts one more only when none is under way and none of the last 5 s can answer |
| `own-tmux` | Questions to DeckTerm's own terminal server, a short program each | for each terminal in which an agent prints, and when a terminal is attached, resized or ended |
| `operators` | The look for operator sessions | with the lists of an open page |
| `list-git` | git for the folders in the list of terminals | each folder is looked at once a minute at most, which can take several short programs, while a page asks for the list |

The line below them comes from `operatorAlerts`: "Alerts for operator sessions are on: a timer of 20 seconds
makes DeckTerm look for operator sessions, also while no page is open, unless a look is under way or a fresh one can answer; a
look that finds one reads the list of all processes.", or "Alerts for operator sessions
are off." A server that does not say it has no such line.

The columns: "What", "How often" (with its limit: "at most 2 s per file", "no limit"), "State", "Last", "Times" ("1,204
· 12 a minute", over the whole time, pauses included), "Failed", "Time taken" ("63 s, the longest 0.24 s").

**The words of a state:** "Off by the deployment"; "Not there on this server"; "Paused on this page", "Paused by the
host", "Paused by the host and on this page"; "Pausing"; "Stop not confirmed"; "Failing since 10:02"; "The last
read failed (10:02)"; "A read of the last round failed (10:02)"; "Nothing read yet"; "Reading", or "Reading; the last one
was incomplete". `pause-file` without the setting reads "No pause file is set". What is off has no pace: "not read". A part of
DeckTerm that is not there reads "Not in this DeckTerm". `lastAtMs` null is "none yet", any other null "not known".

- **Paused** is only what the pause has really ended. While a kind is in `stillOpen` it reads "Pausing", whatever
  `quietState` says. So do the cards until their reader has ended: with "on" it has; with "stopping" only where something
  else is still open and `cardReader` has neither a number nor a start. With "failed" the cards read "Stop
  not confirmed": the reader can have ended without anybody seeing it.
- **"Failing since"** says that it still fails. It is for a kind with a pace (`everyMs`) whose last read is not older than
  three of them, and always for the cards: their program sends by itself, and that nothing comes is the failure. Any other
  failure reads "The last read failed", with the later of `lastAtMs` and `failingSinceMs`: a process that could not be
  read says nothing about the hours without a new one. The `engines` are judged by their rounds, and the last read of a
  round that failed can be a good one, so theirs reads "A read of the last round failed".
- **"Nothing read yet"**: `reading` with `lastAtMs` null, also while the first read is open.

**Pauses:** "By the host: 24 Dec 10:00:02 to 11:00:07", "still going on", "over by 11:00:07, nobody saw the end"; one
of which it is not known either whether it came into force, "asked for 24 Dec 10:00:01, over by 11:00:07, nobody saw
whether it was in force". **Not counted here**, two sentences: "Not counted: what a person starts by a click (git,
search, files, tasks, Setup), but for its questions to DeckTerm's own terminal server, which are counted above; the start of
the server; and DeckTerm's reads of its own logs and database." and "Where each
person has an account of their own on the server, the questions that go through a helper to that person's own
terminal server are not counted; those to DeckTerm's shared one are." With an older server, which counts nothing of the rest of DeckTerm, five sentences instead: that other parts of DeckTerm read the
server too and no pause stops them; the toolbar's processor, memory and disk figures, every 10 seconds for a page that is in
view; the list of all processes, for the lists of an open page (also one that is not in view), when an agent says that it is
done, when a session is taken up again, and, where alerts for operator sessions are switched on, when a look for them, which
a timer asks for every 20 seconds, finds one; DeckTerm's check of itself once a minute, and when its health is asked for and no
fresh check can answer, with the free space of its own folder; and the short programs it starts by itself: questions to
its own terminal server for each terminal in which an agent prints, and git for the folders in the list of terminals.

## The sentence for one run

A run's detail gets a last section, "What the Monitor read meanwhile". It is **worked out from the window, and nothing
is written with a run**. It asks from the run's first sight to its end, or to now while it goes on; for a run known from
its record alone from the record's start to its end, so a run during a pause has its sentence too. A pause begins after
the last sight of a run, so the time does not end with that sight:

- **Nobody saw its end:** until it was found gone, "the 47 whole minutes of this run until 10:48, when the run was found
  gone".
- **Nobody reads now whether it goes on:** until now, with its last sight, "the 49 whole minutes of this run so far
  (last seen 10:41)".

> Between 24 Dec 10:01 and 10:41 (UTC+1), the 40 whole minutes of this run, the Monitor read: the cards 480 times, short
> questions to the cards' driver 157 times, processes 2 times (11 files), engines 157 times, run records 40 times, and the
> server's own files 1,240 times. None failed. It was not paused.

- **The server's own files** are `server`, `flows`, `volumes`, `groups` and `health` added up; facts above the sentence
  tell each kind with its pace, count, failures, total and longest time. The look at the pause file is told there only.
- **The other parts of DeckTerm** have a fact each, behind the Monitor's, and a second sentence behind the Monitor's: "Other
  parts of DeckTerm meanwhile: the toolbar's figures 24 times, the list of all processes 9 times, its check of itself 4
  times, questions to its own terminal server 120 times, looks for operator sessions 0 times, and git for the list of
  terminals 3 times. None of these failed.", or "3 of these failed: the toolbar's figures 1 time, git for the list of
  terminals 2 times." The pauses come after both and are the Monitor's alone, so they name it there: "The Monitor was not
  paused." Of a time in which nobody counted the six, also only in a part of it, their facts read "not known" and the second
  sentence is "What the other parts of DeckTerm read in this time is not known: for at least a part of it they were not
  counted." With an older server there is no second sentence and the rest stays as above.
- **Without a read** a kind still tells what there is: its files, "processes 0 times (8 files)", as a read that was given up
  can come back in a later minute, and in the facts its failures, "0 times, 3 failed".
- **Paused:** "It read nothing of the cards for 12 min 3 s: paused by the host from 10:10:02 to 10:22:05." The time is
  that in which either cause was in force, counted once, added up in milliseconds and rounded only as a sum. For the whole
  run: "It was paused by the host for all of this run."
- **A pause whose end nobody saw** is certain only for the moment at which it came into force: "It may have been paused for
  up to 41 min 20 s: a pause by the host began 09:00:00 and nobody saw its end (it was over by 11:00:00)." It never makes
  "all of this run". Beside pauses that are certain it has a sentence of its own: "It may have been paused for longer, up
  to 19 min 58 s in all: ..." What it was at most is rounded up. Where the list of pauses is cut, that is the most only of
  those that are kept: "It may have been paused for longer, of the pauses that are kept, up to 19 min 58 s in all: ..."
- **Paused, but not known:** where the list of pauses does not reach back to the beginning of the run and has none in
  it, "Whether it was paused is not known", never "It was not paused"; where it has one, that there may have been more.
- **Not counted all the time:** "For 1 min 30 s of these 3 minutes the Monitor has no samples, so its counts can be
  incomplete." Why is not said, as it is not known: the Monitor can have been off, or its samples could not be written; the
  counts of such a time can be written later, with the next sample, and are then among those that are told. Behind the
  second sentence it reads "so these counts can be incomplete", as it holds for both. What is missing
  is the length of the window less `sampledS` (which takes a row that lacks one sample as a whole: "The route"), and the
  page explains no share of it away: under two intervals of the samples, at most a minute, nothing is said, as so much can
  be missing at the ends without a gap; from there it is told in minutes and seconds.
- **No count at all:** "Not known: the Monitor has no samples for this time, so its counts are not told." · "This run is
  too short: no whole minute lies inside it." · "No whole quarter of an hour lies inside this run, and minutes are kept for 48 hours only." · "Its
  record gives no usable times." The pauses are told all the same, as their times are exact.
- **Example data:** the note ends with "The Monitor's own counts are the turns of the example: it reads nothing of this
  server. The other parts of DeckTerm are counted as they are.", the last sentence only where a count of them is known; with
  an older server "These are the turns of the example:
  nothing of this server is read.", and no start of a card reader is told.

**An answer holds only as far as it knows.** Its counts reach to its `toS`, its pauses to the second until which it was
asked for, or to `pausesToS` where that is earlier. "So far" and "for all of this run" are said only when that is all of the
run's time. An older answer, because the next requests failed or have not come, says until when it holds, in each
sentence, as it can be quoted alone: "the 4 whole minutes of this run until 10:05" and "Up to 10:05:43 it was not paused."
Once a whole minute is missing a note adds: "What the Monitor read after 10:05 is not known yet, nor whether it was paused
after 10:05:43.", and where the answer has no whole minute at all: "What the Monitor read in the whole minutes of this run
is not known yet, nor whether it was paused after 10:00:40."

**A run longer than 30 days** is asked for only in its last 30 days, and its pauses are told of that part alone: "In this
part of the run it was not paused." Without counts, which name the part, the sentence does: "In the part of this run from
4 Jan 10:50:00 on it was not paused."

A run that goes on, or of which nobody reads now whether it does, is asked for again at the pace of its other figures,
at most once a minute. One that has ended is asked for once more **after** its end, also when its last whole minute was
there before: a pause can lie in the part of a minute behind it. An answer is the last one when it was asked for after the
end, for that very end, has the last whole minute, and `pausesToS`, where the server sends it, reaches the end. Until then
a note says "Whether it was paused after 10:41:10 is not known yet.", and nothing where all is here and only the last
request is on its way. An answer that counts more than the run, from while it
was taken to go on, is not shown.

**What each choice cannot tell.** The window: the part of a minute at each end, and after 48 hours all but whole
quarters of an hour. Counts written with a run's end: any other window, a quiet time in which no run was seen, and older
runs. The unread stretches that are kept today: no count, no cause, and no pause under 45 seconds.

## The counts never depend on who looks

The routes only read the ledger and the file. A test drives one hour of a clock of its own, three times: with no viewer,
with one, and with ten that ask every GET route in turn, this one in both forms too, and change tabs.

- **Stand-in readers** (`setup` and `fakeProvider` in `host-monitor.test.ts`, `harness` in `host-monitor-nvidia.test.ts`): they count their
  own calls. Those counts **and** the ledger's are the same in all three. The ledger alone would only prove itself.
- **The example provider**, made with the ledger as the real one is: the same hour, the same three counts.
- **In the browser**, on the example: a minute with no Monitor open and one with three pages that change tabs differ by
  at most one read of a kind. No test runs the real program for the cards.

## The other parts of DeckTerm, counted

The rest of DeckTerm reads the server too. These reads are counted in the same ledger, told by the same route and kept in
the same window, as six more kinds after the eleven, with `of: "deckterm"`: seventeen in all, with 37 series. **They are
only counted.** Nothing is read anew or more often, and no pause ends them in this step: they are never "paused" and never
in `stillOpen`.

| Kind | What one read is | Where it is counted | Failed |
|---|---|---|---|
| `toolbar` | one request of `GET /api/stats`: processor, memory, disk | `readToolbarStats`, `backend/server.ts` | no processor figure; where a figure is a stand-in or no number it is "part" |
| `process-list` | one run of the program that lists all processes | `takeProcessSnapshot`, `backend/server.ts`, for all its callers | not started, an exit code other than 0, or an empty list |
| `self-check` | one real run of the health checks; an answer that is shared is none | `createHealthMonitor`, `health-checks.ts` | the run broke off; a check that finds a fault has read |
| `own-tmux` | one program that asks DeckTerm's own tmux server | `tmux-terminal-backend.ts` (two places), `backend/tmux-client-size.ts`, `backend/tmux-version.ts` | not started, or killed; any exit code is an answer |
| `operators` | one round of looking for operators' sessions; a list that is shared is none | `discoverOperators`, `operator-sessions.ts` | no socket answered; some did not: "part" |
| `list-git` | one git program for the list of terminals | `runGitCommand`, `backend/telemetry.ts` | not started, killed, or no list of worktrees; "no repository" is an answer |

- **The way to the ledger** is `host-read-counter.ts`: the server puts the Monitor's ledger there when the Monitor starts
  and takes it back at its stop, or when its start failed. Without one nothing is counted. An error of the counting never reaches the place that reads.
- **Not counted is not 0.** With every read of `server` a row of the series `reads.deckterm` says that the six were counted
  too. Where a row of a window lacks it, also only in part, as an older version writes none, every figure of the six is null.
- **Called off is not failed.** A question to tmux that its caller calls off counts as incomplete, not as failed.
- **A git program whose child keeps its output open** hangs as it did before, and its count stays open for as long.
- **The outcome of a git answer can be milder than the truth**: a fault that git tells like "no repository", or an empty
  list without an error, counts as an answer.
- **Pace and limit.** Only `self-check` has a pace, 60 seconds; a page or a script that asks for the health can add runs.
  The others are made for pages, events and timers: `everyMs` is null. Limits: 2 s per check, 5 s for most questions to tmux,
  2 s per question to an operator's, 3 s for git, and none for the toolbar and the list of processes.
- **Off** are `own-tmux` and `operators` without the tmux back end, and `operators` where its list is not available. A
  failure reads as for the other kinds.
- **`operatorAlerts`** in the answer says whether the timer that looks for operators every 20 seconds does anything here: it
  needs the list and the keys for push messages. It is a yes or no, never a key.
- **These counts do depend on who looks**: a page that is open asks for the toolbar's figures and for the lists. What the
  section before this one says is about the eleven.
- **With example cards** these six are real all the same.
- **One thing can count twice**: a self-check asks the own tmux server, and a round of `operators` can start a list of all
  processes. Each is a read of its kind.

**Not counted:** what a person starts by a click (git, search, files, tasks, Setup), but where that asks the own tmux server
the question is; the attached client of a terminal, which lives as long as the terminal; the server's start, up to the
start of the Monitor; DeckTerm's reads of its own logs and its database; and, where people have separate accounts on the
server, everything that goes through the root helper, their tmux servers above all: there `own-tmux` has only what is asked of
the shared one.

## The pause from the host

**Replaced by [the second step's design](2026-12-25-host-monitor-host-pause-design.md)**, which was written when the
pause was built: where the two differ, that one holds. In short, what changed: in the host's pause the Monitor reads
nothing of the machine but the look at the pause file (the server's own figures stop too), and the rest of DeckTerm
holds back what can wait. What follows is the first design, kept as it was.

**`DECKTERM_HOST_MONITOR_QUIET_FILE`**: an absolute path, none by default. Without it there is no look and nothing here
happens, except that a state file left from before is removed at the start. With another value the server does not
start.

**The look** (`host-monitor-pause.ts`, new) asks only whether something is there (`lstat`: a file, a folder, also a link that
leads nowhere). Its content is never read, and the path never leaves the process: answers and log lines say "the pause
file".

- **Every 5 seconds, on a timer of its own**: samples can be a minute apart. At most 2 seconds; one that hangs is not
  repeated before it came back.
- **Closed is the safe side.** Only "it does not exist" in a folder that is there means: read. "Does not exist" is also
  the system's answer when the **folder** is missing, so the folder is looked at then. No folder, no permission, any
  other error and no answer in time all count as a pause (`unknown`), and the page says so.

**What it stops:** all that the switch stops, **and `groups`**, which reads control groups. The rest goes on, as with
the switch. Afterwards nothing is caught up, and `groups` starts with a new reader, so no rate reaches over the pause.

| Switch | File | Cards and what follows | Groups | The line on top | Button |
|---|---|---|---|---|---|
| off | absent | read | read | Live | Pause GPU sampling |
| on | absent | paused | read | GPU sampling paused | Resume GPU sampling |
| off | there | paused | paused | Paused by the host since 10:00 | none |
| on | there | paused | paused | Paused by the host and on this page | none |
| either | unknown | paused | paused | Paused: the pause file could not be checked | none |

The page stays up over the kept history. The toolbar's tooltip begins "Paused by the host" in place of "Paused".

**Every cause must be gone.** The file's end does not undo the switch, nor the switch's end the file. While the file is
there or unknown, `POST /api/host/quiet` with `false` changes nothing: 409, "Reading is paused by the host. It goes on
when the pause file is gone.", audited as refused (`paused_by_host`). With `true` it is taken, and holds after the file
is gone.

**In force** means: the card reader's process has exited, and no read that the pause ends is still open by the ledger.
Until then `quietState` is "stopping". This holds for the switch too, whose "on" gets that much stricter.

**The answer for the host:** `host-monitor-reader.json` in the state folder, replaced as a whole (a new file, then a
rename, mode 0600, as `runtime-file.ts`:48 does) at every start and with every change:

```json
{ "pausedByFile": true, "reader": "stopped", "quiet": "file", "sinceMs": 1800000002000, "readerPid": null,
  "stillOpen": [], "writtenAtMs": 1800000002000 }
```

`reader` is `starting`, `running`, `stopping`, `stopped` or `cannot-stop`; `quiet` is null, `switch`, `file` or `both`,
where a file that cannot be checked counts as the file. **A script waits for `pausedByFile`**: true only when the file's
pause is in force. "Stopped" alone can be the switch's, which leaves `groups` going. It is a help for waiting and no
proof: that stays a look at the processes from outside.

**At a start, and before reading goes on after a pause**, the order is: write `starting`; look; write `running`; **look
again**; read. So a file left by a crash says "stopped" for no longer than it takes to begin, and a script that made its
file and still found the old answer is seen by the second look. Before the first answer the cause is `unknown`: with the
file there at a start **the reader never starts**, not for one sample. Without the file reading begins at once: the file
is the only memory of this cause. When the state file can be neither written nor removed, the cause stays `unknown`.

**For the documentation** (`docs/configuration.md`): whoever can make that file decides when the Monitor reads. Take a
file for this alone, never one that other programs hold too, such as a lock: it would blind the Monitor whenever one of
them runs, and could change the conditions of a measurement without anybody having decided it. Take a folder that a
restart of the host clears; on a disk that keeps the file the Monitor stays paused until somebody removes it. The folder
itself must be there again after a restart, or the Monitor stays paused as well. DeckTerm's account must be able to look
into it, and a script needs the rights of that account to read the state file. The setting changes a running service and
what is read on the server: whoever measures there is told before.

## Not in it

- A change of what is asked of the driver, of any pace or limit, or of the rules for what needs a look.
- A pause of the toolbar's figures, of the list of processes for the terminals, or of the server's own figures.
- A schedule, a reason or a name for a pause, and anything that reads what is in the pause file.
- A copy of a run's counts in its row or in a harness's record, and a button that copies the sentence.

## Limits

- Up to 5 seconds pass before the file is seen, 7 when the look hangs; then the reader ends, killed after one second. A
  read of the process table that hangs keeps the state at "stopping" for as long as it hangs.
- A file of `volumes` or `health` that hangs is given up alone at its limit. Since the second step such a read stays
  open until the system has come back with it, and the host's pause ends these two kinds as well.
- A stop of the Monitor that is shorter than about two samples cannot be seen in `sampledS`.
- Where the process table hides the processes of other accounts altogether, a process that may not be seen looks like one
  that has ended, and the look at the processes reads as whole.
- After a crash of DeckTerm its old card reader can outlive it for a moment, and the new one knows nothing of it.
- The start-up's search for the program and the Monitor's writes to its own files are not counted.
- A window in quarters of an hour drops up to a quarter at each end; after 48 hours a run of under half an hour can have
  no counts. A crash loses the counts since the last sample. A clock that is set back counts two times into one minute.
- A window cannot tell which process, engine or file was read, nor the pace that was set then.
- During the host's pause "Who uses the server" goes from the tab Server, as when it is switched off, and the history of
  the groups has a gap. The runs' own `unknown` stays as it is, so a pause under 45 seconds shows only here.
- More than 200 pauses in 30 days: the oldest are forgotten, and `pausesCut` says so.
- The files of a read that was given up and came back in a later minute are counted in that later minute.
- A row in which the sampling interval was changed can count as less than its length in `sampledS`.
- A window that touches a time of an older version tells none of the counts of the other parts of DeckTerm, also not those of
  the rest of it.
- When the history cannot be written for longer than the ledger keeps counts, an hour, the oldest go, and a minute of
  which a part was written before can then count as whole.

## Tests

No test reads the machine it runs on: stand-in processes, fixture folders and the example provider only.

- **Server, the counts:** every reader with whole, part, failed, missing, given up and late reads; none without a new
  process; a run's window against the stand-ins' own counts; whole minutes only; the border at 48 hours; zeros in a
  pause and null while the Monitor was off; a failed write; a full file; the three hours with 0, 1 and 10 viewers.
- **Server, the pause, each a test of its own:** (1) the file is there **at the start**: no process is started, for an
  hour, after a clean stop and after a crash; (2) no permission, a missing folder, a look that hangs: **paused**, and
  said so.
- **Server, the pause:** a link that leads nowhere; the file while a query, and while a read of a process, is open; both
  causes in every order, with a restart in each; resume refused; a state file from a crash; a script between the two
  looks; a write that fails; no setting, no look; a path that is not absolute is refused at the start.
- **The route:** who may read it, one audit row per refusal, wrong windows, and no path, account or port in any answer.
- **Rules:** every state's words, null never as 0, the three tables, the sentence for each case above, the address there
  and back, an older server, the line on top for both causes.
- **View:** each way in by mouse and keyboard, Back and Escape, what is asked while it is open, hidden and closed, no
  button to resume while the host pauses, a 409 while the question is open.
- **Browser, on the example:** the place at desktop width and at 320 pixels, a reload on its address, a pause by a file
  in a temporary folder and its end, a run's sentence, the pages that change no count.

## The parts

Three writers can work at once: the types above are the contract, and the pages' tests take fixtures of those shapes.

1. **Server**: `host-monitor-reads.ts` and `host-monitor-pause.ts` (new); `host-monitor.ts` and the other `host-monitor-*.ts` but holders, runs and watch;
   `backend/server.ts`, `backend/settings-check.ts`; the tests of all these with `backend/host-monitor-api.test.ts`;
   `docs/configuration.md`, `.env.example`. It must not touch `web/` and `tests/`.
2. **Rules**: `web/host-monitor-reads.js` (new), `web/host-monitor-detail.js`, `-data.js` and `-format.js`, each with
   its test. It must not touch the view, `web/app.js` and the server.
3. **View**: `web/host-monitor-view.js` with its test, `-view-detail.js`, `web/app.js`, `web/index.html`,
   `web/styles.css`, `tests/host-monitor-view.spec.ts`. It must not touch the rules and the server.

- **Rules** gives `HostMonitorReads`: `readsDetail(answer, { failed })` with title, lines, facts and sections as the
  details have them, and `runReads(run, times, { answer, failed })` with the section and the window to ask for.
  `parseAddress` and `writeAddress` take the kind `reads`; `runDetail` takes `reads` and puts the section last.
- **View** adds the options `fetchReads()` and `fetchReadsWindow(fromS, toS)`, one request for each, and the columns of
  the three tables. `nameOf` (`web/host-monitor-view.js`:1603) must know a detail without a reference or a position.
- **Afterwards, by whoever joins them:** `package.json`, `CLAUDE.md`, the icon words and the delivery record.

## Decided on the six open points

1. **The pause file stops `groups` too.** A pause from the host means that nothing of the Monitor asks the driver, the
   process table of the cards' holders, the control groups or the engines. The switch of the page stays as it is and
   leaves the groups going.
2. **The file is looked at every 5 seconds, on a timer of its own**, not with the samples, which can be a minute apart.
3. **A missing folder counts as a pause.** Closed is the safe side. A deployment whose folder is cleared by a restart
   makes it again at the service's start; the documentation says so.
4. **A run's counts are not written with its end.** The window answers them; a record is quoted within the two days
   in which the minutes are kept.
5. **The other reads of DeckTerm are counted in this step, and held back by the host's pause in the next**: "The other
   parts of DeckTerm, counted" names them.
6. **"Paused" has one meaning for both causes**: the card reader's process has exited and no read that the pause ends
   is still open. The switch gets that much stricter.

**Built in two steps.** First the counts, the route, the place and the sentence, with the switch as the one cause of a
pause (`paused.file` is "none"); then the pause from the host on top of the counts, which it needs to know what is
still open.
