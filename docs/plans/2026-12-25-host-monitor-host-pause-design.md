# Host monitor, slice 18, second step: the pause from the host: design

Date: 25 December 2026. Builds on [what the Monitor reads](2026-12-24-host-monitor-reads-design.md) and its [delivery
record](2026-12-24-host-monitor-reads.md). It replaces the section "The pause from the host" there; where the two
differ, this one holds, and "Changed against the first design" names each difference. What was built, and where it
differs from this design: [the delivery record](2026-12-25-host-monitor-host-pause.md).

## What this is

DeckTerm is a terminal workspace in the browser. Its **Monitor** shows the server's GPU cards and the server itself. On
a machine where somebody measures, whoever runs the measurement needs the panel quiet for a while **without stopping its
service**: the open terminals must stay. This step adds a **pause file**: a file that a script of the host creates
before a measurement and removes after it. While it is there

- the Monitor reads nothing of the machine: not the cards, the driver, the processes that hold the cards, the engines,
  the run records and the control groups, and not the server's own figures, disks, network, filesystems and health. It
  only looks every 5 seconds whether the file is still there;
- the reads of the **rest of DeckTerm** that can be held back without breaking a terminal are held back too;
- the page says that the host paused, since when, and what still runs, and its own button cannot resume.

The charts then have a gap for that time. The counts of reads do not: they are zero, and are told as zero.

**Words.** The **switch** is the page's button "Pause GPU sampling". The **card reader** is the program that delivers
the cards' figures. A **look** is one check whether the pause file is there. **Asked** is a pause from the look that saw
the file; **in force** from the moment at which nothing that it ends is open any more. The **ledger** counts every read.
The **hold** is the new note "the host holds reads back now". The **marker** is a count that goes into the history with
every sample and says that reads were counted then (`reads.deckterm`). The **state file** is what DeckTerm writes for
the script's wait.

Line numbers are those of the code this was written against. `hm` stands for `backend/services/host-monitor`.

## What is there today

| What | Where |
|---|---|
| The switch is one variable, `quietSinceMs`; ten places ask it whether to read | hm.ts:1115; 1194, 1198, 1220, 1474, 1496, 1553, 1557, 1598, 1645, 1878 |
| The switch ends five kinds: cards, card-list, processes, engines, records | hm.ts:237 |
| In force: the reader has ended and none of these is open | hm.ts:1552-1560, 1579-1582 |
| The kind `pause-file` exists and is always "off"; pace 5 s and limit 2 s are set | hm.ts:240-242, 255, 1612, 1627 |
| `HostPaused` has `fileSinceMs` and `file`, always null and "none" | hm-types.ts:878-887; hm.ts:1563 |
| The list of pauses knows `by: "file"`; nobody begins one | hm-reads.ts:393, 419-432 |
| One function starts every read of the server itself: `sampleHost`, by one timer | hm.ts:1200-1221, 1840 |
| Whether time was counted is told by the count of `reads.server`; the marker is noted with each such read | hm-store.ts:73, 958-1002; hm-reads.ts:206 |
| No figure is a row that is not there: null is never written, and nothing writes a 0 in its place | hm-store.ts:1009 |
| The start is synchronous to its end: a sample, the timers, the reader | hm.ts:1815-1844 |
| `setQuiet` never refuses | hm.ts:2047-2079 |
| The page knows the words of a host's pause, hides the button and shows a 409 | web/host-monitor-reads.js:300-314; web/host-monitor-view.js:1212-1234 |
| The six other kinds are counted at one place each, and none is held back | host-read-counter.ts; hm-types.ts:850-855 |
| The server listens **before** the Monitor is made, with awaits between the two | backend/server.ts:22384, 22994, 23011, 23155 |

The last row matters: a page's request in that gap would read. So the hold is set before the server listens (part 1).

## 1. The setting and the look

**`DECKTERM_HOST_MONITOR_QUIET_FILE`**: the absolute path of one file. Unset or empty: no pause file, no look, no state
file, and nothing here changes anything.

`backend/settings-check.ts` gets a new sort of setting, `kind: "file"`, with `readFileSetting(env, name)` beside
`readFolderSetting` (:518-522). The server refuses to start (as for every checked setting, :467-481) unless the path,
without blanks around it,

- is absolute, and is its own normal form: no `.`, `..` or empty part, and no `/` at its end (so `/` alone is refused
  too).

Problem: "DECKTERM_HOST_MONITOR_QUIET_FILE is (value not shown), which is not the absolute path of one file." Fix:
"Write the absolute path of one file, which begins with "/" and has no "." or ".." in it, or remove the line to have no
pause file." `shownValue` (:375-379) never prints a value with a slash, so the path does not reach the log. Whether the
file or its folder is there is **not** checked at this point: that is what the look is for.

It is also refused, with the Monitor off too, when it is the path of DeckTerm's own state file,
`host-monitor-reader.json` in the state folder (part 2): DeckTerm writes that file itself, so as a pause file it would
never go. Only the paths are compared, so a link that leads there is not noticed. Problem:
"DECKTERM_HOST_MONITOR_QUIET_FILE is (value not shown), which is the file in which DeckTerm itself says whether reading
is paused." Fix: "Write the path of another file, which nothing else uses, or remove the line to have no pause file."

**What one look does** (new file `host-monitor-pause.ts`): `lstat` of the path; only when that says "does not exist",
`stat` of its folder. Both together have 2 seconds. The limit goes by a clock that nobody sets and not by its timer
alone: an answer that is heard after it is no answer, and whoever asks beside a look that is over its limit is told
`unknown`, also when its timer has not been heard yet. Nothing is opened, and the content is never read.

| What the system says | Seen as | Outcome in the ledger |
|---|---|---|
| Something is there: a file, a folder, a socket, a link, also one that leads nowhere | `present` | whole |
| Not there (`ENOENT`), and the folder is there and is a folder | `absent` | whole |
| Not there, and the folder is not there either, or could not be looked at | `unknown` | failed |
| No permission, a part of the path is no folder, any other error | `unknown` | failed |
| No answer after 2 s | `unknown` | failed at 2 s, and open until it returns |

- **`unknown` counts as a pause.** Only a clear "it is not there" means: read. One look is enough for it, not two in a
  row.
- "Failed" and not "missing" for a folder that is not there: "missing" would tell the kind as "Not there on this server"
  (hm.ts:1644), and the look goes on.
- **A look that hangs is not repeated** before it has come back. What it says then is dropped, as it is about an earlier
  time; the next look decides.
- The path never leaves the process. A log line has the error's code at most.

**The timer is its own**: `setRepeat(look, 5000)`, beside the samples' (hm.ts:1840), because samples can be a minute
apart. Every look is counted as one read of the kind `pause-file`. Two more are made without the timer: the first at the
start, and the second at the end of a pause (part 3).

**At the start of the service** nothing may be read before the first look has answered:

1. **Before the server listens** (backend/server.ts, just before :22384, long after it owns the state folder, :21967):
   the state file of an earlier process is removed, or replaced where it cannot be removed (part 2), whatever the
   settings say; and where the Monitor is on and a pause file is set, the hold is set with the reason `first-look`. This
   is one small exported function, `prepareHostPause`.
2. `start()` sets the cause `file: "unknown"`, `fileSinceMs: null` **before** anything else could begin, and writes the
   state file.
3. It goes on as today with what is DeckTerm's own: history, list of pauses, runs, remembered cards, the watch. Every
   place that asks "is reading paused" sees the cause, so `settleProvider()` (hm.ts:1842) starts nothing. **The first
   sample waits for the first look**, and so do the readers of the server's figures.
4. The first look. `absent`: reading begins **at once**. `present` or `unknown`: it does not begin, not for one sample.
5. Then one sample, a real one or one that reads nothing (3b), and only then the repeating timers. So the marker is
   written once per interval from the beginning. After the look `start()` asks whether the Monitor still runs: a stop
   may have come meanwhile.

`start()` resolves after the first look, 2 seconds at the latest. Without the setting there is no new await in it, so
its order and every test of today stay as they are. Building the card reader runs nothing: it looks whether the
program's file exists (hm-nvidia.ts:143-147).

- **After a crash and a restart with the file there**: the same five steps, so the reader never starts. The pause in the
  list goes on as the same entry.
- **After a restart with the file gone**: reading begins at once. The file is the only memory of this cause: nothing
  else keeps a host's pause. An entry of the list that was still open ends with the start, and `endUnseen` is true.

**With `DECKTERM_HOST_MONITOR=off`** nobody looks, and nothing is held back. The server says so once at its start:
"[host-monitor] a pause file is set, but the host monitor is off: nobody looks at it, and it pauses nothing." In the
example mode the look is real and the pause works, also for the rest of DeckTerm, whose reads are real.

## 2. The state file

`host-monitor-reader.json` in the state folder, mode 0600, replaced as a whole (a new file
`.host-monitor-reader.json.<pid>.<random>.tmp`, then a rename, as `runtime-file.ts`:48-65 does). It is written
**synchronously**: the order "written, then looked" (part 3) must not depend on a queue, and the history beside it is
written in the same way with every sample.

```ts
export type HostReaderState = {
  /** True only while the pause of the FILE is in force. The one field a script waits for. */
  pausedByFile: boolean;
  /** "none": this server has no cards that are read. */
  reader: "starting" | "running" | "stopping" | "stopped" | "cannot-stop" | "none";
  /** What pauses, as asked for: a file that cannot be checked counts as the file. */
  quiet: null | "switch" | "file" | "both";
  /** What the newest look saw; "unknown" also before the first one. */
  file: "absent" | "present" | "unknown";
  /** Since when the pause of the file is in force; null while pausedByFile is false. */
  sinceMs: number | null;
  /** The number of the card reader's process, up to 5 seconds old. */
  readerPid: number | null;
  /** The kinds that the pause waits for (HostPaused.stillOpen). */
  stillOpen: HostReadKind[];
  /** The kinds that go on in the host's pause: HOST_PAUSE_GOES_ON (a list in host-monitor-reads.ts), without what is off. */
  goesOn: HostReadKind[];
  /** The process that wrote this. */
  pid: number;
  writtenAtMs: number;
};
```

In force, and the same pause a second earlier, when it was only asked for:

```json
{ "pausedByFile": true, "reader": "stopped", "quiet": "file", "file": "present", "sinceMs": 1800000001000, "readerPid": null,
  "stillOpen": [], "goesOn": ["pause-file", "process-list", "self-check", "own-tmux"],
  "pid": 4242, "writtenAtMs": 1800000001000 }
```
```json
{ "pausedByFile": false, "reader": "stopping", "quiet": "file", "file": "present", "sinceMs": null, "readerPid": 4711,
  "stillOpen": ["card-list"], "goesOn": ["pause-file", "process-list", "self-check", "own-tmux"],
  "pid": 4242, "writtenAtMs": 1800000000000 }
```

- **"Asked for" and "in force"**: `file` is "present" and `pausedByFile` false means that the file was seen and
  something is still open, which `stillOpen` and `reader` name. `pausedByFile` true means in force. `reader: "stopped"`
  alone says less: the switch can have stopped it, and that leaves the server's own figures and the rest of DeckTerm
  reading. For `process-list` in `goesOn` see part 4.
- **When it is written**: at every start, before the first look; then after every look and every change of a cause, of
  the reader or of what is open, but only when it says something else than before (`writtenAtMs` left out of the
  comparison). So it is not written every 5 seconds, and an old `writtenAtMs` is no sign of anything, unless it is
  earlier than the start of the process that runs now.
- **When it is removed**: before the server listens, and at a clean stop of the Monitor. Without the file nothing is
  promised.
- **One left by a crash** has the `pid` of a process that is gone. The next start removes it before it reads anything,
  so it can never say "stopped" for a reader that runs. Where it cannot be removed before the server listens, it is
  replaced by one with `pausedByFile` false; the log says it only when both failed.
- **How the script knows an old one**: it takes a "true" only from a state that was written by the process which runs
  now. That is so when `pid` is the number of the service's main process, which is alive, and `writtenAtMs` is not
  earlier than the start of that process, with two seconds of margin, as start times are often known only to the second.
  The number alone is not enough, as it can be used again. The script must not compare `writtenAtMs` with the time of
  its own pause file: a pause that already held is not written again, so a good "true" can be older than that file.
- **A write that fails** is logged without a path and tried again after the next look. At the start and at the end of a
  pause a failed write is followed by removing the file; when that fails too, **reading does not begin**, as an old
  "true" could still stand there. The next look tries again.
- **It is a help for waiting and never the proof.** DeckTerm says there what it knows of itself. That no such process
  runs is shown only by a look from outside, which stays with the script.

## 3. The order of events

Two causes, the switch and the file, and one rule: **reading goes on only when both are gone.** In hm.ts the question
"`quietSinceMs === null`" becomes `!isPaused()` at the reading places of the table above, with

```ts
const fileHolds = () => file === "present" || file === "unknown";
const isPaused = () => quietSinceMs !== null || fileHolds();
```

`quietSinceMs` stays the switch alone; it is what is saved. The summary's `quiet` is `isPaused()`, and its
`quietSinceMs` is since when either cause held without a break (a new variable, `pausedSinceMs`). `ENDED_BY_SWITCH`
stays. The lists for the file are

| List | Kinds |
|---|---|
| `ENDED_BY_FILE` | `cards`, `card-list`, `processes`, `engines`, `records`, `server`, `flows`, `volumes`, `groups`, `health`: every kind of the Monitor but the look itself |
| held back (part 4) | `toolbar`, `process-list`, `operators`, `list-git` |
| `HOST_PAUSE_GOES_ON` | `pause-file`, `process-list` (for its two events), `self-check`, `own-tmux` |

A test holds the three against `HOST_READ_KINDS`: each kind is in one of them, and only `process-list` in two.

### The file is seen (or could not be checked)

All of this happens in one turn, before anything is awaited:

1. **The hold is set.** From now on the four places of part 4 answer without reading.
2. `file`, `fileSinceMs` and, where nothing paused before, `pausedSinceMs` are set. The list begins an entry `by:
   "file"`.
3. **The server's own figures**: what is known of them is dropped, and their readers with it (3b), so an answer that is
   under way goes nowhere; the watch is told; and `sampleHost` reads nothing from its next turn on.
4. **Only where the switch did not pause already**: the pass over the run records ends (hm.ts:2058), and
   `settleProvider()` stops the provider: first the requests to the engines are given up (hm.ts:1483), then both
   programs that ask the driver get their signal before anything is awaited (hm-nvidia.ts:691-693), and a second, harder
   one after 1 second (hm-nvidia.ts:58, 492). An open "reader-silent" is **not** dropped here, as the switch does it
   (hm.ts:2060): 3b, "What needs a look".
5. The list of pauses and the state file are written: asked for, not in force.

Then, with every read that comes back and with the end of the reader, `pauseInForce()` runs, as today. It now asks for
each cause:

| Cause | In force when the reader has ended (phase "idle") and none of these is open |
|---|---|
| switch | cards, card-list, processes, engines, records |
| file | all ten of `ENDED_BY_FILE`, and what was under way at the four held places when the hold was set |

So one rule holds for both: no read that this pause ends is open. An agent's "done" during the pause also lists the
processes; it is not a read that the pause ends, so the hold keeps its own list of what is open (part 4) and the
ledger's count of `process-list` is not asked. `stillOpen` is the union over the causes that hold; `quietState` is "on"
only when it is empty and the phase is "idle".

**A read that was given up is still a read.** `server` and `flows` read in one turn and are never open afterwards
(hm.ts:925-948, hm-disks.ts:365-381). `groups` and `records` already stay open until everything in them has come back
(hm-groups.ts:458-466, hm-records.ts:443-445). Two do not: a filesystem that hangs is given up after 2 seconds and the
read is told as ended (hm-disks.ts:159-188), and the same holds for a file of the health (hm-health.ts:196-222, 508).
The kernel's answer is then still awaited, but nobody would see it. Both take over the way of the run records: when
something was given up, `gaveUp(outcome)` at that moment, so that count, time and outcome stay as today, and
`end(outcome)` when all of it has come back. Then such a read stands in `stillOpen`, and the pause is not in force.

**What goes on:** the look itself, and of the rest of DeckTerm `process-list` for its two events, `self-check` and
`own-tmux`. DeckTerm also goes on writing its own history file, with the counts of 3b.

**A reader that could not be stopped** ("failed") is not in force. Today only the next request tries again (hm.ts:1494);
nobody sends one in a host's pause, so every look that still sees the file calls `settleProvider()` again in that phase.

### The file is gone

1. A look says `absent`. **Nothing begins yet**, and the summary still says "paused".
2. The state file is written with `pausedByFile: false`, `file: "absent"`, `reader: "starting"` ("stopped" where the
   switch still pauses).
3. **A second look, at once.** `present` or `unknown`: the pause never ended, its entry goes on, the state file is
   written anew.
4. `absent` again: the entry ends now; `file: "absent"`, `fileSinceMs: null`; the hold is taken away; the server's own
   figures get **new** readers, so that nothing reaches over the pause (3b), and all of them are read with the next
   sample, at most one interval later. No sample is added for it: the marker would count twice. Where the switch is
   off, the old reading is dropped and the provider starts, as after a resume (hm.ts:2055-2066). Where it is on, the
   cards stay paused.
5. The list and the state file are written ("running").

**Why the second look.** The script writes first (its file) and reads then (the state file). DeckTerm does it the other
way round: it withdraws `pausedByFile: true` first and looks then. So one of the two always sees the other: a script
that made a new file just now and still read the old "true" did so before the withdrawal, and its file is seen by the
look after it. At a start the withdrawal is step 2 of part 1 and the first look comes after it, so one look is enough
there.

### What is told at each moment

| Moment | `paused` | `quietState` | The list | State file |
|---|---|---|---|---|
| Start, before the first look | file unknown, `fileSinceMs` null | on | an open entry goes on; no new one | starting, false |
| Asked for, reader still there | file present, since the look | stopping | asked, `stoppedMs` null | stopping, false |
| Reader ended, a filesystem hangs | `stillOpen: ["volumes"]` | stopping | the same | stopped, false |
| In force | `stillOpen: []` | on | `stoppedMs` | stopped, **true** |
| The switch is set too | both causes | on | a second entry, in force at once | quiet both, true |
| First "absent" | as in force | on | as in force | starting, false |
| Over, switch off | file absent | off | `endedMs` | running, false |
| Over, switch on | switch only | on | the file's entry ended, the switch's goes on | stopped, quiet switch, false |

"on" before the first look is true: nothing was started. `GET /api/host/reads` and the summary take `paused` from the
same function.

`paused.cardsStopped` in it is true while the process of the card reader has ended, or there is none, and no read of the
cards, the card list, the processes or the engines is open, whatever other reads do. `quietState` is about all that the
pause ends, so it can go back from "on" to "stopping" when the file comes while the switch has long stopped the cards
and another read is still open. The page takes the cards as at rest by `cardsStopped` (3b).

`paused.fileEndedMs` and `paused.switchEndedMs` are the moments at which the newest pause of that cause that is over
came to its end; null when none is known in the 30 days of the list. They are told also while nothing pauses, and while
a newer pause of that cause goes on they name the end of the one before it. An end that nobody saw counts with the
moment at which it was found. By them a page that missed a pause knows which steps of the history are from before it.

In the answer of the reads `server`, `flows`, `volumes`, `groups` and `health` are then `paused` with
`pausedBy: ["file"]`; the five kinds of the cards have the causes that hold, in the order switch, file. `paused` comes
before `failing`, as today (hm.ts:1645-1646), so a pause never reads as "failing since".

**The list of pauses.** `HostPauseSpan` gets one optional field:

```ts
  /** Of a pause by the file: whether the file was seen at least once in it. False: it could only not be checked. */
  seen?: boolean;
```

Without it a folder without permission would stand in a record as "paused by the host". `begin(by, atMs, seen?)` sets
it, a new `saw()` makes it true, `pauseOf` (hm-reads.ts:419) lets it be missing. A new `openSince(by)` tells since when
an entry goes on, so that after a restart `fileSinceMs` and `pausedSinceMs` say the first moment and not the restart.
`recallPauses` (hm.ts:1590) ends an open entry of the file at once where no pause file is set, and leaves it to the
first look where one is.

The list for the page has the newest 200 pauses of both causes. Of a pause by the file that has to leave it for that
reason the two times are kept for 30 days (`olderByFile` in the saved list), as the energy and the carrying of figures
(3b) need every one.

### POST /api/host/quiet while the file holds

| Request | Answer | The switch | Audit row `host.quiet` |
|---|---|---|---|
| `{"quiet": false}`, file present, unknown, or not looked at yet | **409** | unchanged, also when it is on | deny, reason `paused_by_host`, data `{ quiet: false, file }` |
| `{"quiet": true}` | 200, as today | set and saved; it holds after the file is gone | allow, data as today, and `file` where a pause file is set |
| `{"quiet": false}`, file absent, the second look under way | 409: the pause has not ended | unchanged | deny |

```json
{ "error": "Reading is paused by the host. It goes on when the pause file is gone.", "reason": "paused_by_host",
  "quiet": true, "quietState": "on", "quietSinceMs": 1800000000000,
  "paused": { "switchSinceMs": null, "fileSinceMs": 1800000000000, "file": "present", "stillOpen": [],
    "cardsStopped": true, "fileEndedMs": null, "switchEndedMs": null } }
```

The decision is made in `setQuiet`, in the same turn in which it would change the switch, never in the route:
`HostQuietResult` gets `refused: "paused_by_host" | null` and `paused: HostPaused`; its `quiet` and `quietSinceMs` mean
the same as the summary's. The route answers a refusal with 409 and the text of a small pure function
`quietRefusedText(paused)` beside `quietNotSavedText` (hm.ts:878). The text is made from the whole state: it says that
reading is paused only when the pause is in force, and before that it says that the pause is asked for and not in force
yet. With the switch on it says that the switch still pauses the cards when the file is gone or, while the cards have
not stopped, only that the switch is on too and stays on. Part 5 has the texts.

**The file's own begin and end write no audit row**: no person acted, and the audit is about people. They stand in the
list of pauses, and in the log (a new option `logNote` of the monitor, `console.log` without it): "[host-monitor] pause
asked for: the pause file is there", "[host-monitor] pause asked for: the pause file could not be checked (EACCES)",
"[host-monitor] the pause file is gone: reading goes on" (or "…: the switch still pauses the cards"). The first two say
that the pause was asked for; that it is in force is said by the state file.

**A stop of the Monitor** ends the look's timer, drops the answer of a look that is under way, removes the state file
and leaves the entry of the file open: the next start decides. The hold stays as it is: the process is about to end, and
a request in that moment must not read. It also stays when the Monitor could not start: nobody looks then, and closed is
the safe side.

## 3b. The Monitor's own figures while the host pauses

All of this holds while `fileHolds()` is true, in each of its three states: the file is there, it could not be checked,
it was not looked at yet. **With the switch alone nothing here applies**: the server's figures go on as today. The one
exception is the legends of the cards and the engines where a pause file is set ("The charts" below).

### The tick that reads nothing

`sampleHost` (hm.ts:1200-1221) is the only place from which `server`, `flows`, `volumes`, `groups`, `health` and the
pass over the run records are started. Its timer goes on, and its first lines become

```ts
const atMs = now();
if (fileHolds()) {
  ledger.idleTick();            // notes one value of the marker, and no read
  recordWithCounts(atMs, {});   // the counts, and no figure
  return;
}
```

`idleTick()` is new in the ledger (hm-reads.ts). Today the marker is noted only with a read of `server`
(hm-reads.ts:206), and the store takes the count of `reads.server` as its measure of counted time
(`COUNTED_KEY`, hm-store.ts:73). In a pause both would be missing, and the window would answer "not known" for every
row (`sampledS` 0). The three other ways were left aside:

- *Count a read of `server` with 0 ms.* The row would then say that the server was read.
- *Take the time from the list of pauses.* The list does not know whether DeckTerm ran and counted in that time.
- *A new series for it.* The marker is that series already: a value of it says "reads were counted now".

**The store** takes, for each row of time, **the larger of the two counts**, that of `reads.server` and that of
`reads.deckterm`:

| Function | Today | Then |
|---|---|---|
| `countedS` (958-977) | sums the rows of `reads.server` | sums the larger count per row |
| `othersCounted` (980-992) | in every row of `reads.server` the marker is at least as high | in every row of either, the marker is at least as high as `reads.server` |
| `newestCountS` (995-1002) | the newest row of `reads.server` | the newest row of either |

- A row of an older version has no marker: it counts as today and says as today that the rest was not counted.
- The minute in which a pause begins has, for example, 5 reads and 12 markers: it is whole, with 5 reads.
- A history that was begun in a pause has no `reads.server` at all, which must not end these functions early.

So a window inside a pause answers 0 for every row but `pause-file` and what part 3 lets go on, with `sampledS` whole
and the other parts told as counted. The comments at hm-store.ts:72 and hm-reads.ts:131 and :335 say today that the
server is read with every sample "also in a pause"; they change with it.

`samplesOfRun` does not grow in a pause and is 0 at its end, so `groups`, `health` and the records are read with the
first sample after it. The filesystems are too, as `dropVolumes` forgets the minute (hm.ts:1339-1343).

### What the history holds for that time

| Series | "No figure" today | In the pause |
|---|---|---|
| `host.cpu`, `host.mem`, `host.load`, disks, network | no row: a null is left out (hm-store.ts:1009) | no row |
| filesystems, health, groups | no row, when nothing came or it was not read | no row |
| cards, engines | no row while the reader is stopped | no row, as with the switch |
| `reads.*` | no row where nothing was counted (hm-store.ts:1021) | rows of the marker, of the look and of what goes on |

**Nothing is written as 0 where nothing was read**, today or then. A stored 0 is always a figure that came.

No separate mark goes into the history: the missing rows are the gap, and the list of pauses has the reason. The answer
of the events tells such a time already, as it goes by the samples of `host.mem` (hm-store.ts:1297-1318): "Nothing was
watched from … to …: what happened then is not known." (web/host-monitor-data.js:2984). That is true for a host's pause;
one shorter than a minute is not in it.

### Figures made of two reads

| Figure | Its baseline | Without a change, after a pause | Then |
|---|---|---|---|
| processor share | `previous` in `createHostReader` (hm.ts:913, 927-928), one reader for the whole life of the monitor (:976) | the mean over the pause | a new reader |
| disks and network | `before` in `createRateReader` (hm-disks.ts:287, 313-319); dropped only after ten intervals (:197) | the mean, for a pause under ten intervals | a new reader by `createFlows` (hm.ts:1829) |
| pressure | `totals` (hm-health.ts:193, 453-454, 473-477); dropped only after ten intervals of 30 s | the mean, for a pause under five minutes | a new reader by `createHealth` |
| groups' rates | the reader's own | the mean | a new reader by `createGroups` |
| engines' rates | a new reader at every start of the provider (hm.ts:1405-1413) | nothing to change | as today |
| filesystems, temperatures, arrays, error counts | none: each read stands alone | nothing to change | as today |

- `dropOwnFigures()` at the pause's begin sets `latest.host = null` and calls `dropVolumes`, `dropGroups` and
  `dropHealth` (hm.ts:1339, 1296, 1259). `makeOwnReaders()` makes all four readers anew; `start()` and the end of a
  pause call it. A `readHost` or `readFlows` that a test gives is taken as it is.
- **The first figure of these after a pause comes with the second read**: until then it is not known, and is shown as
  that. That is one interval for the processor, disks and network, and half a minute for the pressure.
- A new health reader opens no file again that hangs: what hangs is known for the whole process (hm-health.ts:104-109).
  It numbers devices of one name anew, as after a restart (:314-320).
- A late answer is dropped by what is there today: another turn (hm.ts:1329), another reader (:1246, :1279).

### No figure is carried into a pause

A series that is recorded more rarely than the others has its figure also in the empty steps behind it, so that its line
does not fall apart into points: `carriedColumn` for the last hour (hm-store.ts:575-591), `carryOn` for the rows of
minutes and quarters (:594-600, 896-904). That draws the last fill of a disk for up to a minute, the health for half a
minute and the groups for some 15 seconds into a time in which nothing was read; with long intervals further.

**So the carrying ends where a pause by the file begins.** The least change: `createHostMonitorStore` gets one option,

```ts
/** The moments at which a pause by the file was asked for: no figure is carried over one. In milliseconds, the oldest first. */
stopsMs?: () => number[];
```

which the monitor answers from the times it keeps of these pauses. In both functions a figure of time `f` (the sample's
own; of a row its beginning) is not written into a step that begins at `s` when a stop lies between: `f <= stop && stop
<= s`. It holds for all columns, mean, lowest and highest. The times are kept for the same 30 days as the history, also
of a pause that the list for the page has no more room for, and survive a restart. Without the option, and for a pause
by the switch, everything is as today.

**The other thinning needs no change.** A row of a minute or of a quarter is the mean over the samples it has
(hm-store.ts:645-650), and steps of several rows weigh them by their samples (:884-886). No row means null (:889). On
the page `coarsen` and `mergeHistories` keep a null (web/host-monitor-data.js:299-350). A step that lies partly in a
pause shows the mean of what was read in it.

### The charts

**A missing stretch is a gap today, in every chart.** `createChart` is the only code that draws (web/host-chart.js:6,
"A reading that is missing is null and stays a gap"). It sets `spanGaps: false` for its lines (:165, 214), its own path
ends at a null (:84-101), and a lone reading becomes a point (:105-111). The charts of a run's and of a card's detail
are the same chart with the same input (web/host-monitor-view-charts.js:14, 104-124, 334-353).

**No mark is drawn** for the paused time: there is none for the switch's pause either. The gap, the line on top and the
list of pauses say it.

One thing does claim too much. The legend of a chart shows the newest value of the last **three steps**
(`newestIndex`, web/host-monitor-data.js:365-371). A step of a long range is minutes or hours, so the last figure of the
server would stand there as if it were of now. While the host pauses, a legend without a cursor shows "n/a" for **every
line of a figure of the machine**: the server's, the groups', and the cards' and the engines' as well (no legend
shows a last figure of a card unmarked in the host's pause). The lines of the reads' counts stay:
they are of now. Under the cursor a legend shows what was read then, as today.

Where a pause file is set, the legends of the cards and the engines have no newest value in a pause by the switch alone
either. After a pause a step that begins before the end of the pause is not the newest value, so a long range can show
"n/a" until its next step; the header has the value of now. The page takes the end of the last pause from the summary
(`paused.fileEndedMs`, and for the cards and the engines `paused.switchEndedMs` too), so this also holds for a page that
was opened after the pause or saw nothing of it. The charts in the detail of a run or of a card do not go by it.

### What is told as "now"

From the pause's first moment the summary answers `host` with `NO_HOST_READING` (hm.ts:1895: every field null), and
`volumes`, `groups` and `health` null. Nothing waits for the rules for an old reading, which would take three intervals
(hm.ts:1264-1267, 1301-1305, 1345-1350): 90 seconds for the health and three minutes for the filesystems.

**The cards**: the summary keeps the last reading (`gpus`, `totals`, `atMs`) through a pause, by either cause, and
holders and engines are null. The toolbar shows those figures muted and without a level, with "These are the last
figures read." in the tooltip. **The Monitor's view shows no figure of a card as of now in a pause that is in force**,
by the switch, by the file or by both: every summary of such a pause is taken without the cards' figures, so a tile
reads "n/a" with "Last reading 10:00:02", and "On the cards now" says that it is not known. While a pause is only
asked for the figures stay, as the reader may still deliver. Where a pause file is set, "in force" is for the cards
`paused.cardsStopped`: cards that the switch has stopped stay without figures while another read of the server is still
open. In a pause by the file that is in force the headers of
the cards' charts and of the engines' chart say the same words as the server's ("Paused by the host", "Paused", "Not
read yet"); in a pause by the switch alone they say what they say for cards without figures.

| Place | With a null today | In the host's pause |
|---|---|---|
| Server row and the headers of the server's charts (view.js:1667-1676) | "n/a" | "Paused by the host" |
| Charts of filesystems, disks, network | stay, with "n/a" in header and legend (data.js:488, 509) | stay; header "Paused by the host" |
| Health (view.js:705) and "Who" (:704) | the whole part goes, with its charts | goes too; one new line on the Server tab says why (part 5) |
| Overview, the server's line (overview.js:102-111) | "The server's health is not known" | "The server is not read while the host pauses" |
| Overview, what needs a look (view-overview.js:163) | "What needs a look is not known now" | "Not read while the host pauses" |
| Line on top of Events | goes when nothing is known | the same; the header beside it says the pause |
| Header of the window, on a server without cards (data.js:928-930) | "No cards found on this server" | the pause comes first: "Paused by the host since 10:00" |
| Toolbar: the Disk chip's link to its chart (web/host-monitor.js:155-160) | taken away when no filesystem is listed | stays as it was |
| Toolbar: the load chips | their figures are the toolbar's own | part 4 |
| Runs that go on now (view-overview.js:125) | "Runs are not known now" | the same, as with the switch |

"n/a" means elsewhere that the server does not report something. Here it is known why there is no figure, so the place
says it. The page asks one new function, `hostPauses(summary)`, beside `pauseCause` in `web/host-monitor-format.js`:
true while `paused.file` is "present" or "unknown". It goes by that and not by `quietState`, as the figures are gone
from the moment the pause is asked for.

### What needs a look

The watch (`host-monitor-watch.ts`) judges readings, and "a figure that is not known neither begins nor ends a concern"
(:8-9). **What silence does today**, when no reading comes and nothing is told to it:

| Concern | Judged by | Silence today | In the host's pause |
|---|---|---|---|
| `card-hot`, `card-gone`, `card-unheld` | `cards` (430-488) | nothing: "gone after" counts answers, not time | stays open; none begins |
| `reader-silent` | `reader` (513-528), with every sample of the server | **begins** after some samples in which an answer was due; **ends** when none is due (515-517), and when the switch is set (hm.ts:2060) | not told of samples, and not dropped: stays open; none begins. A person who sets the switch in the host's pause drops it, as the switch always does: that is a person's own word that no answer is expected |
| `memory-low` | `memory` (530-537) | nothing | stays open; none begins |
| `volume-full` | `volumes` (539-562) | nothing: counts reads | stays open; none begins |
| `array-degraded`, `sensor-hot`, `memory-uncorrected`, `memory-pressure` | `health` (565-609) | nothing: counts reads | stays open; none begins |
| `memory-corrected` | `health` | nothing until the next read, which ends one whose last growth is an hour old | stays open; that read is the first after the pause |
| `engine-waiting` | `engines` (620-685) | nothing: counts lists | stays open; none begins |
| a run began, a run ended | the record of runs | nothing until the next list | told by the first list after the pause, as "unseen", as with the switch |

So no concern ends or begins by silence, but for `reader-silent`, and its two ways are both closed by telling the watch
nothing. **What is still wrong is around it**, and one new method of the watch mends it, called when a pause by the file
begins and at a start in which it holds: `hostPauses(atMs)`.

1. It forgets the readings in a row that have not become a concern (`pending`, the samples without an answer): readings
   from before and after a pause are not in a row, however short it was.
2. For every open concern it forgets the last reading and the row by which it would end. The first good reading after
   the pause then ends it as one **whose end nobody saw** ("ended unseen"), which is what the watch does after a gap
   (277-286) and what `readerStarts` does for the cards (502-507). Without it a pause under three intervals would tell
   an end at a moment, which nobody saw.
3. It sets the number of samples and of the cards' answers to 0. "Nothing needs a look" is said only after enough new
   ones (914-917). Today they stay, so `now()` (967-972) would say it all through the pause.
4. It saves what is not saved, and sets the time of the newest reading where there is none: after a restart in a pause
   the open concerns would else not be told at all (:970).

Then `now()` answers the open concerns, or null where there are none.

**Nothing goes out for it.** Concerns are shown in the page and sent nowhere; for the alerts of operator sessions see
part 4 of this design. A pause is no concern and no happening, and it adds to no count of failures.

**On the page** an open concern is told in the words for the past, which claim nothing of now, with the reason behind:
"GPU 1 was hot, up to 88 °C · not read while the host pauses". The words for the present would be wrong: some take the
card's last figure as that of now (web/host-monitor-data.js:2694-2703), and one says "being checked again" (:2727, and
in the tile :1055-1059). The length "for 12 min" is left out, as it would stand still (:2911). In the table of events
the last column says "not read now" in place of "still" (:2936).

**After the pause** a concern stays in the words of the past, with "not read again yet" and without a length, until what
it is about was read again. Each goes by its own read first: a card by the cards' reading, a filesystem by the read of
the filesystems, an engine by the list of holders, the health by its read, and the memory pressure by its first share of
time, which comes with the second read. The first sample of the server counts only for its memory and for a silent
reader. Cards for which the switch was on already as the file went stay in the words of the past until the switch goes
off. The last column of the events says "not read yet" for as long.

A count says "1 thing needed a look when last read" for as long as one of the things it counts was not read again. The
Overview's line of the server counts only those of the Server tab. Without an open one nothing is said until the first
sample.

### Health and filesystems, before and after

- **In the pause** their rows among the reads say "Paused by the host", never "Failing since", and nothing says that
  they are fine: "The server reads healthy" needs a health and a line of the watch (overview.js:102-111), and both are
  missing.
- **After it** the health is read with the first sample. What was open and still holds goes on as the same concern. What
  is good then has ended unseen. Nothing is told as recovered at a moment that nobody saw.
- Memory errors that were corrected, or not, during the pause are found by the first read after it: the system goes on
  counting. The concern then begins at that read, which is late and true (part 6).

### A run across a pause

| What | How it comes out |
|---|---|
| mean busy share, mean power, hottest | over the time that was read (hm.ts:597-645); `coveredS` says how much that is |
| energy | mean power over the time that was read. Today, where at least 90 % of a stretch was read, the mean is taken for all of it (hm.ts:580-588; the same in the energy of a range, :735-780). **The time of a pause by the file is never filled.** `hostRunUsage` and `hostEnergy` get one optional argument, `heldS?: (fromS: number, toS: number) => number`, the seconds of pauses by the file that lie in a stretch, answered by the monitor from the times it keeps of them (asked for to ended; an open one until now). With `readableS = max(0, lengthS - heldS)`: the rule of 90 % is asked against `readableS`, the energy is the mean times `readableS` where that is whole and times `coveredS` else, and a stretch with `heldS > 0` is never told as whole (`whole: false` in the energy of a range). `lengthS` is told as today, and `coveredS` is never more than `readableS`. A stretch of a range that lies in such pauses but for less than a second has no figure (null, and nothing covered), whatever a row of a minute lends it from before, and adds nothing to the sum of the range. A run of which nothing was readable has no figure at all, and `coveredS` 0. Without the argument, for every other gap and for a pause by the switch, nothing changes |
| the steady part | minutes without a figure are not work; up to two in a row are taken as a short stall, more end the part (hm.ts:674-698) |
| tokens | the engine's own count, told again after the pause; as with the switch |
| the record of runs | a stretch in which the holders were not read, from 45 seconds on; a run that began or ended in it is "unseen" |
| the detail of a run | its charts with the gap; "Read for …" where not nearly all was read; the sentence of its pauses (part 5) |

No figure of the server is part of what a run used, so the change of this version adds nothing here: for the cards a
pause by the host is what a pause by the switch is today. The rule of 90 % is an estimate that exists and holds for
every other gap; over a pause by the file nothing is filled (the row above), and no figure of today changes by that,
as no such pause exists today.

### Example data

With the example the Monitor reads nothing of the server today: all figures are made from the clock
(`host-monitor-synthetic.ts`; hm.ts:1204, 1208, 1238, 1271, 1316). Real are the look at the pause file and the other
parts of DeckTerm. In the host's pause the example's turns stop at the same place, so its charts have the same gap and
its counts the same zeros. Its figures are not made afterwards either.

## 4. The hold: the rest of DeckTerm

One small module, `backend/services/host-hold.ts`, one for the process, as `host-read-counter.ts` is:

```ts
export type HostHeldKind = "toolbar" | "process-list" | "operators" | "list-git";
/** "host": the file is there. "unchecked": it could not be checked. "first-look": not looked at yet. */
export type HostHoldReason = "host" | "unchecked" | "first-look";
export type HostHold = {
  /** The monitor says it, at the moment a pause is asked for and at its end. */
  set(why: HostHoldReason | null): void;
  why(): HostHoldReason | null;
  /** How often a hold has ended: whoever keeps something across reads sees by it that one lay between. */
  ends(): number;
  /** Held: whenHeld() alone, and nothing is read. Else read(), which is open here until it settles. */
  run<T>(kind: HostHeldKind, read: () => Promise<T>, whenHeld: () => T | Promise<T>): Promise<T>;
  /** What began before the hold and has not come back, in the order above. */
  open(): HostHeldKind[];
  whenOneEnds(tell: () => void): void;
};
export function createHostHold(): HostHold;
/** The one of this process. */
export const hostHold: HostHold;
```

- The server gives `hostHold` to `createHostMonitor({ …, pauseFile, hold: hostHold })`. Without that option a monitor
  has one of its own, which nobody asks, so a unit test holds nothing back.
- `run` calls `read()` in the same turn, so a counted place keeps the order of its steps. `tell` never throws into a
  place.
- **A read that began before the hold is let finish**, as a whole: a look for operators with its list of processes, git
  with its second program. It is in `open()` until then, so the pause is not in force before it. After that none can
  begin.
- **The count stays honest by its place**: `run` stands **around** the counted read, so a held request never reaches
  `countHostRead` and is no read. In a window over the pause the three kinds have 0, and `process-list` has what its two
  events cost.

### The four places

| Kind | Place | While held |
|---|---|---|
| `toolbar` | `readToolbarStats`, backend/server.ts:3967-4020 | the last answer, marked, with its age |
| `process-list` | `createLazyOnce(readProcessSnapshot)` of `GET /api/terminals`, :16681 | an empty table |
| `operators` | `createOperatorDiscoveryCache`, operator-sessions.ts:436-467; the timer, server.ts:23070-23075; the route, :17098-17135 | the last list with its age; the timer does nothing |
| `list-git` | both detectors, backend/telemetry.ts:703-714 and 779-791 | what was known of the folder, however old |

**The toolbar.** `readToolbarStats` keeps the newest figures and when they were taken; a slow read never replaces those
of one that began after it. Held, `GET /api/stats` answers 200 with

```json
{ "cpu": { "usage": 12 }, "memory": { "percent": 75, "availableBytes": 256000, "freeBytes": 102400, "totalBytes": 1024000 },
  "disk": { "percent": 60 }, "pausedBy": "host", "ageMs": 252000 }
```

- `pausedBy` is the hold's reason; an answer without the field is a fresh one, as today. `ageMs` is worked out by the
  server, as the browser's clock can differ; null when the clock was set back. The age counts from when the figures were
  taken.
- A read that began before the pause and comes back in it answers with `pausedBy` too, with the newest figures there
  are.
- A read that began before a pause and comes back after its end leaves out each figure that it asked for before that end
  (`"cpu": {}`, `"memory": {}`, `"disk": {}`). It is counted as a part, and it is not kept as the newest figures.
- **Nothing was read since the service started**: the three figures are **left out**, never null: `{ "pausedBy": "host",
  "ageMs": null }`. A null would be shown as "0%" (`Number(null)`, web/server-stats-format.js:31-34); a field that is
  missing gives "--%".
- This route is open to every signed-in person, so all of them learn that the host pauses. It tells no path and no time
  of its end.
- **The first processor figure after the pause.** The meter tells the share since its last sample (cpu-usage.ts:51-66):
  the mean of the whole pause. So the meter gets `restart()`, which forgets that sample, and `readToolbarStats` calls it
  when `hostHold.ends()` is another number than at its last read. The figure is then measured over 200 ms, as the first
  one of a fresh service is (:52-54). It is one read and is counted as one. `restart()` forgets the last share as well,
  and a measurement that is still under way: until two samples say a new share it is left out of the answer (`"cpu":
  {}`).

**The list of all processes, for the lists.** The line becomes `createLazyOnce(() => hostHold.run("process-list",
readProcessSnapshot, () => NO_PROCESSES))`, an empty table and no error. That is a case the code has: an empty tree
becomes null, "not known" (server.ts:11778-11784), a sample that neither counts nor clears an agent
(telemetry.ts:415-426), and the attached operator stays (server.ts:11841). Agents are still told by their own marker and
by the name of the pane's program (telemetry.ts:303-306).

**Never held:** `readTerminalProcessTree` (server.ts:11667), by which an agent's "done" is believed, as without a list
that word is **lost** and not late (agent-done-gate.ts:86-100); and the lists when a session is taken up again (:2467,
:3457). They call `readProcessSnapshot` directly, as today, and are counted.

**The look for operator sessions.** The cache takes the hold as an option. While held `get()` answers

1. the last list, however old (`invalidate()` makes it old and no longer forgets it);
2. else the look that began before the hold and is still under way, for at most 10 seconds from its beginning;
3. else it rejects with `OperatorsHeld`: **no empty list**, as that would say that there are no operators, and it would
   end every "blocked" episode of the alerts (operator-alerts.ts:76-78), each of which would be pushed again later.

- **The timer** of 20 seconds returns at once while held, beside its two reasons of today (server.ts:23071). The
  episodes stay as they are, so an operator that waited before the pause and waits after it is not announced twice. One
  that begins to wait in the pause is announced after it.
- **The route** answers the rows it has, each with `"heldAgeMs": 252000`; for case 3 it answers 503 with `"reason":
  "paused_by_host"`. Who may not see operators gets an empty list as today: that check comes first (:17114).
- Opening a view of an operator is a person's click and is not held.

**git for the list of terminals.** While held, a detector answers the value it has for the folder although it is old,
and throws no old one away. A look that is under way is not waited for in a pause: the last answer that came back is
given, or null. For a folder it knows nothing of it answers **null, and keeps nothing**, so the first
request after the pause looks. `WorktreeDetector` and `isWorktree` become `boolean | null`; `projectRoot` is `string |
null` already. `run` stands around `detect` as a whole, which can be two programs.

### Who copes on the page

| Answer | What the page does |
|---|---|
| `/api/stats` with `pausedBy` | the figures stay, in the muted colour and without a warning colour; the tooltip says how old they are and why (part 5) |
| … without figures | "--%", and the tooltip says that none was read |
| `/api/operators` 503 `paused_by_host` | keeps the list it has; today every refusal empties it (web/app.js:16566) |
| rows with `heldAgeMs` | the row's tooltip says how old it is |
| `isWorktree: null` | the tab keeps its mark; today the line makes it false (web/app.js:14738) |
| `projectRoot: null` | the session is grouped by its folder, as today without git (web/agent-overview.js:361) |

### In the answer of the reads

For the four kinds `state` is `paused` with `pausedBy: ["file"]` from the moment the pause is **asked** for; one that is
still open is in `stillOpen` and reads "Pausing". `off` comes first, as today. `process-list` is `paused` too, and the
page says that this holds for the lists only: the two events are the same for every server, so that is a word of the
page and no field. No new field tells that a server can hold back: `paused.file` other than "none" says it, as only such
a server sends that.

## 5. The words

"New" is a line that is not there today; "changed" replaces one.

**The place, its first line** (web/host-monitor-reads.js:300-330)

| When | Text |
|---|---|
| In force by the host; both; by the switch | as today |
| Not looked at yet (`unknown`, `fileSinceMs` null), new | "Reading has not begun: DeckTerm is looking whether the pause file is there." |
| Could not be checked | "Paused: the pause file could not be checked. Nothing reads the cards." (as today) |
| Asked for by the host, changed | "Pausing for the host. Still open: a short question to the cards' driver." |
| Asked for by the host, the reader still there, changed | "Pausing for the host. The card reader has not ended yet." |
| Asked for, not by the host | as today |

**What is held back and what still runs**, two new lines behind the first one, only while a pause by the file is in
force:

- "Not read either while the host pauses: processor time, memory and load; what goes to the disks and over the network;
  how full the filesystems are; who uses the server; temperatures, software arrays, memory errors and pressure. And, of
  the other parts of DeckTerm: the toolbar's figures, the list of all processes for the lists of a page, the look for
  operator sessions, and git for the list of terminals."
- "Still read by the Monitor: only whether the pause file is there. Still read by the other parts of DeckTerm: the list
  of all processes when an agent says that it is done and when a session is taken up again, DeckTerm's check of itself,
  and questions to its own terminal server."

What is off or not there is left out of both, by the states in the answer. While the file could not be checked, the
first begins "Not read either until the file can be checked:".

**The states of rows**

| Row | While the file holds |
|---|---|
| The five kinds of the cards | "Paused by the host"; "Paused by the host and on this page"; "Pausing" while open |
| `server`, `flows`, `volumes`, `groups`, `health`, `toolbar`, `operators`, `list-git` | "Paused by the host", also where the switch is on too; "Pausing" while open |
| `process-list` | "Paused by the host for the lists of a page; still read when an agent says that it is done and when a session is taken up again" |
| All of these with `file: "unknown"`, new | "Paused: the pause file could not be checked"; before the first look "Not begun: the pause file is being looked for" |
| `pause-file` | "Reading"; "Failing since 10:02"; without the setting "No pause file is set" (all as today) |

**The line above the fourth table**

| `paused.file` | Text |
|---|---|
| "none", also from an older server | "Read by DeckTerm outside the Monitor. No pause stops these." (as today) |
| "absent" | "Read by DeckTerm outside the Monitor. The switch on this page stops none of these. A pause by the host holds back the toolbar's figures, the list of all processes for the lists of a page, the look for operator sessions, and git for the list of terminals." |
| "present", "unknown" | "Read by DeckTerm outside the Monitor. Some of these are held back now; the state of each says so." |

**Below it**, where alerts are on and the file holds, changed: "Alerts for operator sessions are on, but nobody looks
for operator sessions while the host pauses. One that begins to wait for an answer meanwhile is announced after the
pause."

**In a kind still open** (`openText`): `toolbar` "the toolbar's figures"; `process-list` "the list of all processes for
a page"; `operators` "a look for operator sessions"; `list-git` "git for the list of terminals".

**"Not counted here"**, first sentence, changed for every server that counts the other parts of DeckTerm, with a pause
file or without one: "Not counted, and stopped by no pause: what a person starts by a click
(git, search, files, tasks, Setup), but for its questions to DeckTerm's own terminal server, which are counted above;
git that a page starts by itself (its view of changes when the folder changes, and fetching by a timer where a person
has set one); the start of the server; and DeckTerm's reads of its own logs and database." The second one stays.

**With example data** and a pause file: "These are the turns of the example: the Monitor itself reads nothing of this
server but whether the pause file is there, and while the host pauses the turns stop too. The other parts of DeckTerm,
below, are counted as they are." The sentence in a run (web/host-monitor-reads.js:258) gets the same "but whether the
pause file is there".

**In the place of a figure of the server** (3b), short, as the place is narrow:

| `paused` | Text | Title and spoken name |
|---|---|---|
| file present | "Paused by the host" | "Server CPU, not read while the host pauses" |
| file unknown | "Paused" | "Server CPU, not read until the pause file can be checked" |
| not looked at yet | "Not read yet" | "Server CPU, not read yet: DeckTerm is looking whether the pause file is there" |

**On the Server tab**, one new line where health and "who" are missing, for those of them that this server reads (by the
states in the answer of the reads; without that answer the line is "The server is not read while the host pauses."):
"Temperatures, software arrays, memory errors
and pressure, and who uses the server, are not read while the host pauses. They and their charts come back after it."

**What needs a look**

| Place | In the host's pause |
|---|---|
| The count, on the page and at the toolbar (`lookText`, web/host-monitor-format.js:315) | "2 things needed a look when the host paused"; without any nothing is said, and never "Nothing needs a look" |
| A concern | the words of the past, and " · not read while the host pauses" |
| Overview, what needs a look, none open | "Not read while the host pauses" |
| Overview, the server's line | "The server is not read while the host pauses"; with open ones: "1 thing on the server needed a look when the host paused" |
| Table of events, last column of an open one | "not read now" |
| A card's tile, for "read busy with no process listed on it" | without "being checked again" |

After the pause, until what it is about was read again:

| Place | Text |
|---|---|
| The count, until all that it counts was read again | "2 things needed a look when last read"; without any nothing is said until the first sample |
| Overview, the server's line, until all that it counts was read again | "1 thing on the server needed a look when last read" |
| A concern | the words of the past, and " · not read again yet" |
| Table of events, last column of an open one | "not read yet" |

With `file: "unknown"` "while the host pauses" reads "until the pause file can be checked", and "when the host paused"
reads "when reading paused".

**The pauses:** "By the host: …" as today. With `seen: false`: "The pause file could not be checked: 24 Jan 10:00:02 to
10:00:12".

**The line on top** (web/host-monitor-data.js:909-944): "Paused by the host since 10:00", "Paused by the host and on
this page" and "Paused: the pause file could not be checked" as today. New: "Looking for the pause file" before the
first look; "Pausing for the host" in place of "Pausing GPU sampling" where the file pauses.

**The tooltip of the GPU figures** (web/host-monitor-format.js:208-229): as today; new, before the first look: "Reading
has not begun: DeckTerm is looking whether the pause file is there". `pauseCause` gets the answer `"first-look"` for
`file: "unknown"` with `fileSinceMs` null, and the view counts it among the causes that no button ends
(web/host-monitor-view.js:96).

**The toolbar's chips** (web/server-stats-format.js). All in one line: what stands behind a line break is rewritten by
the toolbar (web/app.js:8453).

| When | Tooltip |
|---|---|
| `pausedBy: "host"` | "CPU: 12% busy, read 4 min ago. Paused by the host." · "Memory: 75% in use (…), read 4 min ago. Paused by the host." · "Disk: 60% full, read 4 min ago. Paused by the host." |
| … `ageMs` null with a figure | "CPU: 12% busy, read earlier. Paused by the host." |
| … no figure | "CPU: not known, as none was read before the pause. Paused by the host." |
| `pausedBy: "unchecked"` | the same with "Paused: the pause file could not be checked." at the end |
| `pausedBy: "first-look"` | the same with "Not read yet: DeckTerm is looking for the pause file." |

The age: "42 s ago", "4 min ago", "3 h ago", "2 days ago", rounded down. The value itself stays "12%".
`describeServerStats` gives each chip `old: true`; the page sets the attribute `data-old` for the muted colour, the look
that the GPU figures have in a pause (web/styles.css:4270-4277), and no warning colour, as that would speak of now.

**An operator's row**, its tooltip, behind the words it begins with: "as of 4 min ago, as reading is paused"; "as of
earlier, as reading is paused" where the age is not known. The row carries no cause, so it never says that the host
pauses.

**A run.** The sentence of the pause stays as it is: "It read nothing of the cards for 12 min 3 s: paused by the host
from 10:10:02 to 10:22:05." With `seen: false` "by the host" reads "by a failed check of the pause file", also in "It
was paused by a failed check of the pause file for all of this run." The sentence of the other parts stays, as its
counts are true. New, behind the pauses, once, where a pause by the file that is certain lies in the run:

> While the host paused, DeckTerm also read nothing of the server itself, and held back the toolbar's figures, the list
> of all processes for the lists of a page, the look for operator sessions, and git for the list of terminals. Its look
> for the pause file, the list of all processes at an agent's end and at a session's return, its check of itself and the
> questions to its own terminal server went on.

Where every such pause has `seen: false` it begins "While the pause file could not be checked,". For a pause whose end
nobody saw it is left out.

**The answers with a refusal**

| Where | Text |
|---|---|
| 409, present, in force | "Reading is paused by the host. It goes on when the pause file is gone." |
| 409, present, not in force yet | "The host has asked for a pause of reading, which is not in force yet. The pause ends when the pause file is gone." |
| 409, unknown, in force | "Reading is paused, as the pause file could not be checked. It goes on when a check says that the file is not there." |
| 409, unknown, not in force yet | "A pause of reading is asked for, as the pause file could not be checked, and is not in force yet. The pause ends when a check says that the file is not there." |
| 409, one of these four with the switch on | the first sentence as above, then, when the cards have stopped, "The switch pauses the cards too, and still does when the pause file is gone.", else "The switch is on too, and stays on when the pause file is gone." (unknown: both end "… when a check says that the file is not there.") |
| 409, not looked at yet | "Reading has not begun: DeckTerm is looking whether the pause file is there. Try again in a few seconds." |
| 503 of `/api/operators` | "Nobody looks for operator sessions while reading is paused, and no list is known from before the pause." (the same for all three states of the file, and for a look that began before the pause and failed or took too long) |

**With an older server** everything reads as today: `paused.file` is "none", no answer has `pausedBy`, `heldAgeMs`,
`seen` or 503 `paused_by_host`, and none of the new lines comes. **A page from before this step** that is still open
shows the old toolbar figures as if they were new, tells an open concern as if it were of now, says "n/a" for the
server's figures, and calls the first look "could not be checked", until it is loaded again; the page asks for that by
itself when the server's build changed.

## 6. What cannot be told, and what is not built

**For "Limits":**

- Up to 5 seconds pass before the file is seen, 7 when a look hangs; then the reader ends, killed after 1 second. After
  the file is gone it is the same.
- **One look that fails stops the reader**, also when the disk was only slow. It is a pause of some seconds, a gap in
  the figures and one more start of the reader.
- Something that hangs keeps the pause from being in force for as long: a read of the process table, a filesystem that
  does not answer, a file of a sensor, a list of all processes (it has no limit), or a git program whose child keeps its
  output open. `stillOpen` names it; if it never comes back, only a restart of DeckTerm clears it, and until then no
  pause is told as in force. Only filesystems on the server's own devices are asked (hm-disks.ts:77-78), so a network
  share that hangs is not among them.
- **The server's charts have a gap for the time of a pause**: what the server did then is not known to DeckTerm, and
  nothing brings it back. Whoever needs its load during a measurement records it another way.
- After a pause the first figures of the processor, the disks and the network come with the second sample, the pressure
  half a minute later.
- A pause that is shorter than a step of a chart is not seen in it. A step that lies partly in a pause shows the mean of
  what was read.
- What happened to the server in a pause is found after it, with the time of the first read: a disk that filled up,
  memory errors that were counted meanwhile. What came and went is not found at all.
- **The energy of a run or of a range is filled over a short gap, but never over a host's pause**: where at least nine
  tenths of the time outside such pauses was read, the mean stands for that time; the time of a host's pause adds
  nothing, and the figure is told as not whole. A pause by the switch is a gap like any other, as before; `coveredS`
  tells how much was read.
- The history file is still written once per interval in a pause, with the counts.
- After a crash of DeckTerm its old card reader can outlive it for a moment, and nothing here knows of it.
- The state file says what DeckTerm knows of itself. When it can be neither written nor removed, reading does not begin,
  and the page's words are those of a file that could not be checked; the log has the real reason.
- A state file left by a crash stays wrong only where it can be neither removed nor replaced. The log says so, and the
  script knows such a file by its `pid` and `writtenAtMs` (part 2). Both times of that comparison are those of the wall
  clock: after the clock was set, it can refuse a good "true" or, where the number is used again too, take an old one.
- A pause path that reaches the state file through a linked folder is not noticed by the settings check.
- The times of pauses by the file are kept for 30 days and are not limited in number, so a script that pauses very often
  makes the saved list long.
- The legends in the detail of a run or of a card do not go by the end of the last pause: they can show a value from the
  step before it as the newest one.
- When the clock of the server is set back after a pause, the legends have no newest value until it has passed the end
  of that pause again.
- With the page's switch alone, on a server without a pause file, the legends are as they were before.
- The toolbar's GPU group goes by the joint state (`quietState` and `stillOpen`) and not by `cardsStopped`: when the
  file comes while the switch has stopped the cards and another read is open, it says "pausing" until that read is back.
- The self-check behind the health answer goes on in the pause: a write probe of DeckTerm's own database and state
  folder, the free space, and one question to DeckTerm's own tmux server. It runs once a minute, and also with requests
  of the health answer, at most every 5 seconds, so with a page open it can run more often than once a minute.
- What was read before the first look: the server's start takes up its sessions, and with that lists all processes once
  per session. This was agreed as not held back, and it is before the counting begins.
- In a pause an agent behind a wrapper gets no badge, one that ended without a marker keeps its badge, an operator's
  state is that of before the pause, and an operator that begins to wait is announced only afterwards.
- After a restart in a pause the toolbar has no figures, the list of operators is not known, and sessions are grouped by
  their folder.
- The toolbar's first processor figure after a pause is measured over 200 ms.
- git that a page starts by itself is neither counted nor held back: the view of changes when the folder changes while
  it is open, and fetching by a timer (off by default).
- Outside a pause a git call that hangs keeps the requests for the list of terminals waiting, as before.
- Where people have separate accounts, the questions through the helper go on and are not counted, with the one who owns
  a pane's process.
- A pause that was first an uncheckable file and then a real one is told as by the host from its beginning.
- With a pause under 45 seconds the record of runs has no unread stretch; the list of pauses has it.

**For "Not in it":**

- A pause of DeckTerm's check of itself and of the questions to its own tmux server.
- A pause of the server's own figures by the switch on the page: a person's switch stops the cards, as before.
- A mark in the charts for the time of a pause.
- A schedule, a reason, a name or an owner of a pause, more than one file, and anything that reads the file's content.
- A way to end the host's pause from the page, also for an owner.
- A count of the requests that were held back, a push message about a pause, and an audit row for the file.
- A pause of what a person starts by a click.

**Changed against the first design:** the server's own figures, disks, network, filesystems and health stop too in the
host's pause; one look at a start in place of two, as only the withdrawal before a look counts; a second look at the end
of every pause; `cardsStopped`, `fileEndedMs` and `switchEndedMs` in `paused`; three more fields in the state file
(`file`, `goesOn`, `pid`), and `sinceMs` is the file's pause alone; `seen` in the list; what was under way at the four
held places is waited for; the state file goes at a clean stop.

## 7. The documentation

A row of the table in `docs/configuration.md`, behind the run records (:112):

> `DECKTERM_HOST_MONITOR_QUIET_FILE` | none | The absolute path of one file by which the host pauses the monitor: while
> something is there under that path, or when that cannot be checked, the Monitor reads nothing of the machine, and some
> reads of the rest of DeckTerm are held back, see below. Unset or empty: there is no such file and nobody looks. A
> value that is not the absolute path of a file, or that is DeckTerm's own state file (`host-monitor-reader.json` in the
> state folder), is a configuration problem: the server says so and does not start.

And below, behind the paragraph on the pause of the card reader (:114-119), whose first line then says "**A person** can
pause …":

> **The host can pause it too**, for a measurement on the same machine (`docs/plans/…`). With
> `DECKTERM_HOST_MONITOR_QUIET_FILE` set, the server looks every 5 seconds whether that file is there; its content is
> never read. While it is there the Monitor reads nothing else of the machine: not the cards, the driver, the processes
> that hold the cards, the engines, the run records and the control groups, and not the server's own counters, its disks
> and network, its filesystems and its health. The charts have a gap for that time, and the counts of reads are zero.
> The toolbar's figures, the process list for the pages' lists, the look for operator sessions and git for the list of
> terminals are not read either: each answers what was known before, or that nothing is known. The toolbar's answer says
> so (`pausedBy`) and how old its figures are (`ageMs`). Still running are DeckTerm's check of itself, its questions to
> its own tmux server, and its list of the processes when an agent ends or a session is taken up again; the Monitor
> shows and counts all of that. No button ends this pause: a request to resume is answered with 409, and its text says
> whether the pause is in force or only asked for, and whether the switch pauses the cards too. It is a pause of
> reading, not a stop of the service.
>
> **Whoever can create that file decides when the monitor reads.** Take a path for this alone. A path that other
> programs use too, such as a lock file, blinds the monitor whenever one of them holds it, and starts and stops its
> reads inside other people's measurements without anybody having decided that. Put it into a folder that a restart of
> the host clears: on a disk that keeps it, the monitor stays paused until somebody removes the file. The folder itself
> must be there again after a restart, before DeckTerm starts, and DeckTerm's account must be able to look into it: a
> missing folder or a missing right counts as a pause, and the Monitor says so. Setting this on a running service
> changes what is read on that host: tell whoever measures there before.
>
> **A script** creates the file, waits until `host-monitor-reader.json` in the state folder has `"pausedByFile": true`
> and was written by the process that runs now: its `"pid"` is that of the running service, and its `"writtenAtMs"` is
> not earlier than the start of that process (allow two seconds). It does not compare that time with the time of its own
> file, as a pause that already held is not written again. It gives up after a time of its own, for example 30 seconds:
> `stillOpen` in the file names what is waited for. After the measurement it removes the file. It needs the rights of
> DeckTerm's account to read that state file. `"reader": "stopped"` is not enough, as the switch in the page stops the
> reader too. The state file is a help for waiting and no proof: check from outside that no reader runs. The log line
> "pause asked for" says only that the file was seen or could not be checked, not that the pause is in force. What was
> read in the time of the measurement tells `GET /api/host/reads?fromS=…&toS=…`.

In the same document the sentences "The pause of the card reader does not touch it" for the groups (:134) and for the
health (:143) both get "; the host's pause stops this too". In :114-115 "the server's own counters keep being sampled"
stays, as it is about a person's pause. `.env.example`, behind the run records:

```sh
# A file by which the host pauses the monitor, for a measurement on the same
# machine: while it is there, or cannot be checked, the monitor reads nothing of the
# machine, neither the cards nor the server's own figures. Take a path for this
# alone, in a folder that a restart of the host clears.
# DECKTERM_HOST_MONITOR_QUIET_FILE=/run/example/deckterm-quiet
```

## 8. The tests

Nothing here reads the machine it runs on: a clock of the test's own, stand-in providers and programs, a temporary
folder for the pause file and the state file.

**`backend/services/host-monitor-pause.test.ts` (new).** The look with stand-ins for `lstat` and `stat`: a file, a
folder, a link that leads nowhere; gone with its folder there; gone with the folder; the folder is a file; `EACCES`,
`ENOTDIR`, `EIO`; one that hangs: `unknown` at 2 s, no second one while it is open, its late answer dropped; an answer
that is heard after the limit before its timer is. Each with its count and outcome. A real temporary folder once for
present and absent. The state file: its exact text, mode 0600, replaced and never written in place, no path and no
command line in it, removed, and a folder that cannot be written. One left by an earlier process that cannot be removed
is replaced.

**`backend/services/host-hold.test.ts` (new).** Held and not; one that began before; one that fails; the order of
`open()`; `ends()`; `read()` is called in the same turn.

**`backend/services/host-monitor-reads.test.ts`.** Entries by the file, `seen` absent, false and made true, an old saved
list without it, `openSince`; the times of every pause by the file, also when the list had no more room for it.

**`backend/services/host-monitor.test.ts`**, a group of its own:

1. **The file is there at the start**: the provider is never started, no engine and no group is asked, for an hour of
   the clock; the counts are 0 and `starts` is 0; after a clean stop, after a crash (a store with an open entry, a state
   file that says "running"), and with the switch on as well. A test of its own.
2. The first look hangs, has no permission, or finds no folder: the same, and `unknown` is told.
3. The file is absent: the provider starts with the first look's answer, and not before it.
4. No setting: no look, no state file, no new await (the provider is started when `start()` returns, as today).
5. The file comes while a question to the driver, a request to an engine, a read of a process, of the groups, of the
   filesystems, of the health and of each held kind is open: each keeps the pause from being in force, and the list has
   both moments. The late answers of the groups, the filesystems and the health are neither recorded nor told.
6. Both causes in all orders of coming and going, with a restart in each state: what is read, `quietSinceMs` without a
   break, the readers of the server's figures new after each pause of the file and untouched by the switch.
7. The end: `starting` stands in the state file before the second look; the file comes back between the two looks: the
   provider is not started; the second look hangs.
8. The state file after a crash says `pausedByFile: true` and the file is gone: withdrawn before the provider starts. It
   can be neither written nor removed: the provider does not start, and does once it can be.
9. A script against the monitor, step by step in every order of its two steps and the monitor's two: never "true" read
   and a provider that starts after it.
10. A stop that failed is tried again with the next look. A resume is refused in all three states of the file and
    changes nothing; a pause that is asked for holds after the file is gone.
11. **A window inside the pause**: 0 in every row but `pause-file` and what goes on elsewhere, `sampledS` whole, the
    other parts counted. The same for a pause from the first moment of a new history, and in the rows of quarters. An
    hour with 0, 1 and 10 viewers has the same counts, with a pause in it.
12. **No figure for that time**: after a pause of 20 minutes the store has no row of any series but `reads.*` in its
    minutes, and no row with a 0 that no stand-in gave. The same with the example data.
13. **The switch alone, unchanged**: the server's figures, filesystems, groups and health are read and recorded all
    through it, with the same readers; the summary has them; the watch goes on.
14. **The first figures after a pause** of one, of four and of twenty intervals, with stand-ins that count up steadily
    and make a jump in the pause: the processor share, disks, network, pressure and groups are null with the first read,
    and with the second the rate of the time since the first.
15. **"Now"**: with the look that sees the file the summary has `host` with nulls only, and `volumes`, `groups` and
    `health` null, in all three states and before any of them is old by its own rule; with the first sample after it
    they are back.
16. **What needs a look**, with every kind of concern once open, once with half the readings it needs, once not there:
    through a pause of one interval and of an hour nothing begins and nothing ends; `now()` has the open ones, and is
    null without any; the first good reading after it ends one as "ended unseen"; half the readings from before do not
    count; `reader-silent` stays; the same with a restart in the pause. No count of failures grows.
17. A stop during the first look, and during a pause: no sample and no timer after it.
18. **Energy across a pause** (`hostRunUsage`, `hostEnergy` and the routes that use them): a run and a range with a
    pause by the file of a twentieth of their time, all else read: the energy is the mean power times the time outside
    the pause, and the range is not whole; the same gap without a pause, and a pause by the switch, come out as today.

**`backend/services/host-monitor-store.test.ts`.** Counted time from rows with reads and marker, with reads alone (an
older version), with the marker alone, and mixed in one minute, in minutes and quarters. The carrying: a figure, a stop
before, at and behind the beginning of a step, in the raw hour and in rows, for mean, lowest and highest; without the
option as today. A stretch without rows is null in every step, also in steps of several rows.

**`backend/services/host-monitor-watch.test.ts`**: the new method alone, for each kind. **`host-monitor-disks.test.ts`,
`host-monitor-health.test.ts`**: with one that hangs the answer, its time and its count come at 2 seconds as today, and
the read stays open until it is back; the next read is not held up by it.

**`backend/settings-check.test.ts`**: every form of the path, DeckTerm's own state file, and that no message has it.

**`backend/host-monitor-api.test.ts`**: the 409 in the three states of the file with its audit row; a `true` in the
host's pause; no path in any answer. `prepareHostPause`: held before the server listens, the old state file is gone,
with the Monitor off nothing is held. The toolbar with the stand-ins that are there: held, not one of its sources is
asked and nothing is counted; the last figures with their age; without figures; the meter's `restart` once after a
pause. `/api/terminals` in raw mode answers while held.

**`backend/services/cpu-usage.test.ts`**: `restart()`. **`backend/operator-sessions.test.ts`**: the cache while held: an
old list, a look under way, none known, `invalidate`, after the end. **`backend/operator-alerts.test.ts`**: a blocked
operator before and after a pause is pushed once. **`backend/telemetry.test.ts`**: both detectors with a stand-in for
git: old values stay, null for a new folder is not kept, a second program of one that began goes on; an empty table
clears no agent.

**The page's rules** (`web/host-monitor-reads.test.js`, `-format.test.js`, `-data.test.js`,
`server-stats-format.test.js`, `agent-overview.test.js`): every text of part 5, each state of the file, with and without
what is off, a null never as 0, an older server word for word as today. Every place of the table "What is told as now"
in 3b, with the file present, unknown and not looked at, and with the switch alone as today but for the legends; the
legend without a cursor in a long range; every kind of concern in the pause, in the line, the list, the table and a
card's detail; the input of a chart with the gap, which has a null for each step of it and no 0. The tests of
`-overview`, `-tabs` and `web/host-monitor.js` get their part. **`web/host-monitor-view.test.js`**: no button in the
four causes of the host; the first look; a 409; health and "who" go and the line comes, and they come back.

**Browser, with fixed answers** (`tests/host-monitor-view.spec.ts`, `tests/host-monitor-strip.spec.ts`): the place in
the host's pause with both new lines, at desktop width and at 320 pixels; the Server tab with the words in place of its
figures, a gap in its charts and the new line; the Overview with one open concern and with none; the chips old and fresh
again; the chips without figures; a list of operators that stays with a 503. The groups' row, which the case of today
expects as "Paused by the host" only for the cards, is added there, and those of the server's own files.

**Seen once by hand, on an instance of its own with example cards** and a pause file in a temporary folder, when the
machine is free: the file, the wait for the state file, the place, the end.

## 9. How to build it without a run

Nothing can be run while somebody measures, so each part must be readable alone against the types in this design. Three
writers, no file in two hands.

**Fixed between them**, and changed by nobody alone: `HostHold` with its two names (part 4); that the summary's `host`
has nulls only and `volumes`, `groups` and `health` are null while `paused.file` is "present" or "unknown" (3b); the
options `pauseFile: string | null` and `hold` of `createHostMonitor`; `HostPaused` with the new fields `cardsStopped`,
`fileEndedMs` and `switchEndedMs`, and with `fileSinceMs` null before the first look; `HostPauseSpan.seen`;
`HostQuietResult.refused` and `.paused`, `quietRefusedText`; `HOST_PAUSE_GOES_ON`; `readFileSetting`;
`removeHostReaderState(dir)`; the JSON of `/api/stats`, of the 409 and of `/api/operators`; `isWorktree: boolean |
null`.

| | 1. The Monitor | 2. The server | 3. The page |
|---|---|---|---|
| Files | `backend/services/host-hold.ts`, `host-monitor-pause.ts` (new); `host-monitor.ts`, `-reads.ts`, `-types.ts`, **`-store.ts`, `-watch.ts`, `-disks.ts`, `-health.ts`**; `backend/settings-check.ts`; the tests of these ten | `backend/server.ts`, `backend/telemetry.ts`, `backend/services/operator-sessions.ts`, `cpu-usage.ts`; `backend/host-monitor-api.test.ts` and the tests of telemetry, operators, alerts and the meter; `docs/configuration.md`, `.env.example` | `web/host-monitor-reads.js`, `-format.js`, `-data.js`, `-view.js`, **`-overview.js`, `-view-overview.js`, `-view-server.js`, `-view-events.js`, `-tabs.js`, `web/host-monitor.js`**, `web/server-stats-format.js`, `web/agent-overview.js`, `web/app.js`, `web/styles.css`, `web/index.html`; their tests; the two browser specs |
| Must not touch | `server.ts`, `host-monitor-nvidia.ts`, `-groups.ts`, `-engines.ts`, `-records.ts`, `-runs.ts`, `-synthetic.ts`, `web/` | any `host-monitor*.ts`, `host-hold.ts`, `health-checks.ts`, the tmux back end, `web/` | `backend/` |
| Read alone by | parts 1 to 3b and the table of moments; the store, the watch and the two readers each against its table in 3b | part 4 with `host-hold.ts` open; every caller of `readProcessSnapshot` | part 5, text by text, and the table of "now" in 3b, place by place |

Writer 1 has the most. The store, the watch and the two readers can be written and read before the rest, each alone:
their new options and methods change nothing until `host-monitor.ts` uses them.

**The order:** 1, then 2, then 3; the texts of 3 can be written beside 1. Writer 1 begins with `host-hold.ts` and the
types, so that the others have them as code. Each part leaves a working tree: after 1 nobody sets a pause file; after 2
the pause works and the page of today says most of it; 3 adds the words and the old figures.

**What the reader of each part looks for:** (1) no way to `startProvider` or `askRecords` that does not ask
`isPaused()`, and none to a read of the server's figures but through `sampleHost` behind its first lines; the marker
exactly once per interval, also at the start and at the end of a pause; no baseline that lives through a pause of the
file; nothing of all this for the switch alone; the withdrawal is written before the look that ends a pause; nothing
awaited between "seen" and the signal to the reader. (2) the hold stands around the count; the two events do not go
through it; nothing empty where "not known" is meant. (3) no text says "by the host" for a file that could not be
checked; no place says "n/a", "fine", "healthy", "Nothing needs a look" or a last figure as if it were of now while the
host pauses.

**Whoever joins them:** the new tests in `package.json` (`host-hold.test.ts`, `host-monitor-pause.test.ts`),
`CLAUDE.md`, the first design's section and limits, the delivery record, and the icon words (`NOT_ICON_WORDS` in
`scripts/lucide-subset.ts`:117) for new quoted words of the page. **When the machine is free**, in this order: both type
checks, the unit gate, the asset test, the browser specs named above, the run by hand of part 8. The delivery record
says what was run and what was not.

## 10. Decided

1. **The Monitor's own reads of the server's files stop in the host's pause** (`server`, `flows`, `volumes`, `health`),
   and the gap in the charts is accepted. A person's switch leaves them on, as before.
2. **"In force" waits for what was under way at the four held places**, also for one that hangs.
3. **A pause file with the Monitor off** pauses nothing; the log says so once.
4. **git that a page starts by itself** is neither counted nor held back in this step; the Limits name it.

**What the code led to, beyond these four**

| Choice | Why | The other way |
|---|---|---|
| Counted time is the larger count of `reads.server` and the marker | zeros need a proof that somebody counted, and the server must not stand as read | a new series; the list of pauses |
| Filesystems and health keep a hanging read open | "true" would else be told while the kernel still works on one | leave it, and say that "in force" does not cover it |
| Health and "who" go from the Server tab with their charts, and one line says why | the page does so today when they are null; to keep the charts needs a second state for each part | keep the charts and empty the tables |
| The summary keeps the cards' last figures; the toolbar shows them muted, the Monitor's view shows none as of now in a pause that is in force | a tile with a figure and no mark reads as of now; the view said "n/a" with the time of the last reading only after a person's own click | marks on every place that shows a card's figure |
| An open concern is told in the words of the past | the words of the present use figures that are not of now | a third set of words |
| The energy is never filled over a pause by the file | no such pause exists today, so no figure of today changes; a figure for a time that nobody read is the false record this step is to prevent | fill it like every other gap |
| No legend shows a last figure as of now in the host's pause, a card's and an engine's neither | whoever measures needs no figure of the cards told as of now | only the server's lines |
| The first sample waits for the first look, up to 2 seconds | else the server would be read once under a pause file | none |
