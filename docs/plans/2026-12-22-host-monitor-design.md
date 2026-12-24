# Host monitor: what the server and its GPUs are doing, at a glance and over time: design

Date: 22 December 2026. Delivery record: `2026-12-22-host-monitor.md`.

## What this is

DeckTerm shows three small figures in the desktop toolbar: CPU, RAM and disk, each a number from
`GET /api/stats`, with no history and nothing to click. On a server with GPUs that is too little:
whoever runs models there wants to see, without typing a command, whether the cards are busy, how
much memory they hold, how hot they are and how much power they draw, and how that changed over the
last minutes and days.

The **host monitor** adds that in slices:

1. this slice: one sampler on the server, a short history, routes under `/api/host`, a GPU group
   in the toolbar strip, and a switch that stops every query of the cards;
2. the Monitor window (a sheet on phones): one detail view for every figure, with charts over a
   chosen time range;
3. later slices: who holds the cards, the inference engines and their containers (read-only),
   alerts.

A host without cards, and every server where the monitor is not switched on, looks and behaves as
before.

## What it reuses

Nothing is installed on the server and no second product runs beside DeckTerm.

| Part | Built on | Why |
|---|---|---|
| Card figures | `nvidia-smi`, which the driver installs, in its own repeat mode | no new right, package or port; one process for all cards |
| Server figures | the operating system's counters (`/proc`, `os`) | readable by the service account |
| History | SQLite through `bun:sqlite`, DeckTerm's store already | no new dependency |
| Charts (slice 2) | uPlot, vendored through the asset build | small, no `eval`, fits the page's content security policy |
| Raw live view | the terminal itself: `htop`, `nvidia-smi dmon`, `nvtop` where installed | DeckTerm already is a terminal |

Layouts of comparable overviews (a four-card grid, a history page with a time range, an engine
list) informed the screens; no code was copied.

## Decisions

**Off unless switched on.** `DECKTERM_HOST_MONITOR` is `off` (the default), `auto` or
`synthetic`. With `off` no timer runs, no file is created and `/api/host/summary` answers
`{"enabled": false}`. `auto` samples the server's own counters and, where `nvidia-smi`
answers, the cards. A server that measures GPU workloads should decide for itself whether a
second reader of the cards may run, so the default never starts one. (A later slice can offer the
switch in Setup when it finds cards.)

**One sampler for all viewers.** A page never causes a query. The server samples every
`DECKTERM_HOST_MONITOR_INTERVAL_MS` (default 5000, from 1000 to 60000) and pages read the newest
sample from memory. Ten open tabs cost the cards exactly as much as none.

**The quiet switch.** An owner or administrator can stop the card reader with one click
(`POST /api/host/quiet`), for example while a benchmark runs that must not share the cards'
management interface with anyone. While quiet, the reader process is stopped, not idle: nothing
queries the cards. History shows a gap, the strip says "paused", and the server's own counters
keep being sampled (they do not touch the cards). The switch survives a restart and every flip
is an audit row.

"Paused" is a promise, so it is said only for a stop that is confirmed. The switch has four
states: `off`; `stopping`, from the request until the reader's process has really ended; `on`;
and `failed`, when the reader could not be stopped and may still run. The page words them apart
("pausing", "paused", "cannot stop"). The state is written down on every request; a request whose
state could not be written is answered with an error, because that pause would be gone after a
restart. When the server stops, it waits for the reader to end (a few seconds at most), so the
reader does not outlive it.

**"Not reported" is not zero.** Cards differ in what they report (fan speed and memory
temperature are often missing). Every figure may be null; null is drawn as "n/a" or as a gap,
never as 0. A reading above a limit is shown as it is: a card may draw a little more than its
power limit for a moment, and running at the limit is normal for some workloads.

**Busy is not load.** The cards' "utilisation" only says that something ran during the sample
window, and "memory used" is often reserved up front by an inference engine. The strip therefore
shows both, side by side, and the wording says "busy" and "memory held".

**Synthetic provider.** `synthetic` produces four example cards whose figures follow a fixed
function of time (idle, loading a model, serving, cooling down). It exists so that the monitor can
be developed, tested and shown on a machine without cards, so that browser tests have fixed data,
and so that development never has to query real cards. It is plainly labelled in the page.

**Who may read it.** The new routes are not open to every signed-in person the way `/api/stats`
is: per-card figures show what other people run. They use the same decision as Setup
(`decideSetupAccess`): a bootstrapped server lets owners and administrators in; a development
instance and the single-person tunnel mode let their one person in. A refused history read and a
refused flip of the switch are audited; an allowed read is not (the page polls). The summary is
asked by every page, so a person who may not read it gets the answer of a server without the
monitor, `{"enabled": false}`, with no audit row per poll and nothing told. One refusal is
different: while the server's setup is not finished (no owner exists yet), the summary answers
HTTP 503. The page takes that as a missed poll and asks again, where `{"enabled": false}` ends
its asking for good: the page that is open during the first sign-in would otherwise never show
the group. `/api/stats` is unchanged, so everyone keeps CPU, RAM and disk.

**History in a file of its own.** `host-monitor.sqlite` in the state folder (the synthetic
provider records into `host-monitor-synthetic.sqlite`, so example figures never mix with real
ones), not a table in `deckterm.db`: history is disposable, grows steadily, and does not belong in every state backup
and release trial. Losing the file loses charts, nothing else; the server recreates it.

| Tier | Step | Kept | Where |
|---|---|---|---|
| raw | the sample interval | 1 hour | memory |
| minutes | 1 minute (min, average, max) | 48 hours | the file |
| quarters | 15 minutes (min, average, max) | 30 days | the file |

Each sample updates its minute and its quarter in one transaction, so a crash loses at most one
sample. Old rows are deleted in small batches. At most 256 series are recorded;
one with no row and no sample left gives its place back.

## Shapes

`backend/services/host-monitor-types.ts` is the contract: `GpuReading`, `HostReading`, the
`GpuProvider` interface, `HostSummary` (the strip's answer) and `HostHistory` (aligned columns
for charts). Series keys are plain: `gpu.<index>.util|mem|power|temp`, `gpus.util|mem|power|temp`
for all cards together, `host.cpu|mem|load`.

| Route | Answer | Who |
|---|---|---|
| `GET /api/host/summary` | the newest sample, totals, the switch, whether data is stale | the Setup decision |
| `GET /api/host/history?keys=…&rangeS=…` | aligned columns for the named series | the Setup decision |
| `POST /api/host/quiet` `{"quiet": true}` | the new state | the Setup decision, audited |

Instead of `rangeS`, which ends now, the history also takes a **span**: `fromS` and `toS`, both, in seconds since the
epoch, from one minute to 30 days long; anything else, or a span together with `rangeS`, is 400 `invalid_span`. An end
in the future is cut at now, and a beginning before the first full quarter that is still kept (30 days) is cut at that
quarter; what is left may be shorter than a minute or hold no step at all. All steps come from
one table of the file, never from memory: from the minutes (`stepS` 60) when the span begins at or after the first full
quarter whose minutes are all still kept, else from the quarters (`stepS` 900) for the whole span; `t` has the start of every row the span touches, and a series is null where nothing
was recorded. The answer also has `fromS` and `toS` as they were answered, and every series has `figures`: its mean
(`avg`), its highest value (`max`) and the seconds that have a value (`coveredS`) over that span, exact to a minute, or
to a quarter of an hour where the minutes no longer reach; null when it has nothing in it. An answer has at most 2,880
steps, as many as 30 days have quarters and 48 hours have minutes: 30 days up to now that begin inside a quarter are
answered from the next quarter on, and `fromS` and the figures follow. A span that cannot be read is no answer: 503
`history_unreadable`, where a range is answered without steps.

## The card reader

`nvidia-smi --query-gpu=… --format=csv,noheader,nounits -lms <interval>` runs as one child
process for as long as the monitor is on and not quiet. One long-lived process costs a fraction of
starting the tool for every sample. Rules:

- a fixed program path, arguments as a list (never a shell), an environment reduced to `PATH`
  and locale, standard input closed;
- lines are parsed field by field; `[N/A]`, `[Not Supported]` and an empty field read as null;
  a line that does not parse is dropped and counted, never guessed;
- the lines of one sample arrive together: the reader delivers a sample when the cards' lines
  stop for a moment;
- if the process exits it is started again with a growing pause (1 s to 60 s), and the strip
  shows "no answer" in the meantime;
- only fields every driver answers quickly are asked for. No XML output, no per-process
  accounting and no profiling query in this slice.

## The strip

The GPU group sits beside CPU, RAM and disk, on desktop only (the strip is hidden on phones; the
Monitor sheet is their entry point in slice 2):

- **busy**: mean of the cards, with one thin bar per card so that "one card at 100 %" and "all at
  25 %" look different;
- **memory held**: used of total, all cards;
- **hottest card**, and how close it is to slowing down;
- **power**: all cards together.

Each figure is a button; in this slice it explains itself in a tooltip, in slice 2 it opens its
detail view. When the newest sample is older than three intervals the group is dimmed and says
so; when the switch is on it says "paused".

**Room.** The group never makes the toolbar tighter. The toolbar is laid out as if only the three
load chips were there; the chips and the group then share the room the chips have, and tab-strip
space that no tab uses. A figure that is shown always carries its label. When room is short,
figures give way one at a time: power, temperature and memory of the cards, then Disk, RAM and
CPU; the busy figure with its bars and the caption "GPU" is the last to stay on a host with
cards. Before a figure goes, the load chips give up their boxes when that lets one more figure
show; the plan is one pure function of the room and of widths reserved for the longest value,
so changing numbers never change it. A chip that reaches 100 % is a few pixels wider than the
room kept for it: the tab strip gives those pixels and, once it is at its least width, the row
of buttons does (at most 21 pixels with all three chips at 100 %). What is hidden is named with its value in the tooltip of what is shown, and the Monitor has
all of it. The state of the quiet switch ("paused", "pausing", "cannot stop") comes before every
figure and is readable at every width. The mark of example figures is the whole word "demo" or
not shown; the group's title and accessible name then say it.

## Limits of this design

- The busy share comes from the driver's own sampling window, not from DeckTerm's interval.
- A second reader of the cards' management interface slows a concurrent one slightly; the quiet
  switch is the answer where that matters.
- The monitor shows the host DeckTerm runs on, not a fleet.
- With operating-system isolation on, the monitor still runs as the service account and shows the
  whole host to those who may read it.

## Tests

- Parser: real-shaped lines, `[N/A]` fields, a short line, a non-numeric field, per-sample grouping.
- Synthetic provider: the same time gives the same figures; figures stay inside their bounds.
- Store: minute and quarter roll-up, gaps stay gaps, retention, the series cap, a reopened file
  keeps its history.
- Service: off means no timer and no file; quiet stops the provider and survives a restart; a
  stale sample is reported as stale; a failing provider never throws into the server.
- Routes: off answers `{"enabled": false}`; a member gets that same answer from the summary and
  an audited refusal from the history and the switch; an administrator reads; a development
  instance reads; the quiet switch writes its audit row.
- Page: the strip's wording and levels as a pure module; a browser test with fixed answers.
