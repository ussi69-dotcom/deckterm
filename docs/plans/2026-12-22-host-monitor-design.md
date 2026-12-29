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

## Parts

The map of the whole monitor as it is today: every part with its files, its switch and its design.
Read a part's design before you change the part. What stands here under a part is a rule or a fact
that its design does not say. A server file without a folder is in `backend/services/`, a page file
in `web/`; designs are in this folder.

**Rules for every part.** What is not known is null, never 0. All routes `/api/host/*` stand behind
the Setup decision. A command line can carry a key: neither ever leaves the server, and each design
says what else stays. The switch of the monitor never turns on the reading of the engines' figures,
which has one of its own. In the example mode no reader of the machine is called, those of the
server's CPU, memory and load included. Tests never run the real `nvidia-smi` and never read the
real machine, a real engine or real records: they use the synthetic provider, stand-in processes and
fixture folders.

**On the server**

- **Sampler, history and quiet switch**: `host-monitor.ts` (the service), `host-monitor-nvidia.ts`
  (the card reader), `host-monitor-synthetic.ts` (the example provider), `host-monitor-store.ts`
  (the history file), `host-monitor-types.ts` (the contract). One sampler for every viewer. Switch:
  `DECKTERM_HOST_MONITOR`, off by default. Design: this file.
- **Who holds the cards**: `host-monitor-holders.ts`. A second, rarer query of the cards that names
  the process or container behind the memory in use. No switch of its own. Design:
  [2026-12-22-host-monitor-holders-design.md](2026-12-22-host-monitor-holders-design.md).
  - Of a command line only the model, the program's name and the flags in that file's engine table
    ever leave the file.
  - Its tests use fixture folders, never the real process table.
- **The record of runs**: `host-monitor-runs.ts`. Who held which card from when to when
  (`GET /api/host/runs`). No switch of its own. Design:
  [2026-12-22-host-monitor-runs-design.md](2026-12-22-host-monitor-runs-design.md); the short
  reference of a run and `GET /api/host/run?ref=`:
  [2026-12-24-host-monitor-details-design.md](2026-12-24-host-monitor-details-design.md).
  - It is built only from the lists of holders: it has no timer and no query of its own.
- **What a run used**: in `host-monitor.ts` and `host-monitor-store.ts`. Mean busy share, power and
  energy of a run. No switch of its own. Design:
  [2026-12-22-host-monitor-run-usage-design.md](2026-12-22-host-monitor-run-usage-design.md).
  - The type is `HostRunUsage`; the arithmetic is `figuresIn` in the store and `hostRunUsage` in the
    service.
- **A run's steady part**: in `host-monitor.ts` and `host-monitor-store.ts`. The time of a run that
  is compared with other runs. No switch of its own. Design:
  [2026-12-23-host-monitor-compare-design.md](2026-12-23-host-monitor-compare-design.md).
  - In the row of an ended run an absent steady part means "not asked yet", null means "has none".
- **Energy between edges**: `hostEnergy` in `host-monitor.ts`. The cards' energy per hour, per day
  and over a range (`GET /api/host/energy`). No switch of its own. Design:
  [2026-12-23-host-monitor-energy-design.md](2026-12-23-host-monitor-energy-design.md).
- **The engines' own figures**: `host-monitor-engines.ts`. Requests running and waiting, tokens per
  second and time to first token, from the page of each vLLM or SGLang engine. Switch:
  `DECKTERM_HOST_MONITOR_ENGINES`, off by default. Design:
  [2026-12-22-host-monitor-engines-design.md](2026-12-22-host-monitor-engines-design.md).
  - A page is never asked through a proxy.
  - The count of tokens a run wrote is kept by the record of runs.
  - An engine's port on the server is the field `enginePort` of a holder.
  - Its tests use a stand-in page server and fixture folders, never a real engine.
- **Disks and network**: `host-monitor-disks.ts`. How full the filesystems are, and the rates of all
  disks and of all adapters together. No switch of its own, and the quiet switch does not touch it.
  Design: [2026-12-23-host-monitor-disks-design.md](2026-12-23-host-monitor-disks-design.md).
  - The type of the rates is `HostFlows`.
  - A service test in mode `auto` must bring its own `readFlows` and `readVolumes`: the defaults
    read the real machine.
- **Who uses the server**: `host-monitor-groups.ts`. Accounts, services and containers, from the
  control groups. Switch: `DECKTERM_HOST_MONITOR_GROUPS`, `auto` by default. Design:
  [2026-12-23-host-monitor-groups-design.md](2026-12-23-host-monitor-groups-design.md).
- **The server's health**: `host-monitor-health.ts`. Temperatures, software arrays, memory errors
  and pressure. Switch: `DECKTERM_HOST_MONITOR_HEALTH`, `auto` by default. Design:
  [2026-12-23-host-monitor-health-design.md](2026-12-23-host-monitor-health-design.md).
  - In `createHostMonitor` it is off unless it is given.
  - A chip's power, fan and voltage files are never read.
- **A run's own record**: `host-monitor-records.ts`. The `run.json` files in which a harness
  describes the runs it started. Switch: `DECKTERM_HOST_MONITOR_RUN_RECORDS`, the path of one
  folder, nothing by default. Design:
  [2026-12-23-host-monitor-records-design.md](2026-12-23-host-monitor-records-design.md).
- **Who has reserved the cards**: `host-monitor-slot.ts`. One small text file in which somebody on the
  host says who has the cards, for what and until when; the field `slot` of the summary. Switch:
  `DECKTERM_HOST_MONITOR_SLOT_FILE`, the path of one file, nothing by default. Design:
  [2026-12-26-host-monitor-slot-design.md](2026-12-26-host-monitor-slot-design.md).
  - "Nobody" is said only after a clear "it is not there"; what cannot be read is null.
  - It is only shown: no run, no event and no action follows from it.
- **What needs a look**: `host-monitor-watch.ts`. Concerns and happenings, worked out from the
  readings above (`GET /api/host/events`). No switch of its own. Design:
  [2026-12-23-host-monitor-watch-design.md](2026-12-23-host-monitor-watch-design.md); the kinds
  about the server's health are in the design of that part.
- **What is read**: `host-monitor-reads.ts` (the ledger), `host-read-counter.ts` (the way to it for
  the rest of DeckTerm). How often each kind of read was made and how many failed
  (`GET /api/host/reads`). No switch of its own. Design:
  [2026-12-24-host-monitor-reads-design.md](2026-12-24-host-monitor-reads-design.md).
  - A reader that is added reports its reads there (`begin` and `end`, `round` for reads that are
    judged together). A new read by another part of DeckTerm is counted with `countHostRead(kind)`,
    or named in the place's "Not counted here".
  - A count never changes the steps, the answer or the errors of what it counts.
- **The pause from the host**: `host-monitor-pause.ts` (the look at the file), `host-hold.ts` (the
  hold for the rest of DeckTerm). While a file of the host's is there, or could not be checked, the
  Monitor reads nothing of the machine but that look. Switch: `DECKTERM_HOST_MONITOR_QUIET_FILE`,
  the path of one file, nothing by default. Design:
  [2026-12-25-host-monitor-host-pause-design.md](2026-12-25-host-monitor-host-pause-design.md).
  - Every read of the server's own figures starts in `sampleHost` behind `fileHolds()`; a read
    elsewhere that can wait goes through `hostHold.run`; any other is named in that design's list of
    what goes on.
  - What is held is answered with what was known, never with an empty answer.
  - The path never leaves the process, and a test that sets the hold takes it back.
- **The services that the host defines**: `host-services.ts` and its files `-contract` (the one
  parser), `-socket`, `-example` (a stand-in for the helper), `-routes` and `-types`. The list, a
  look at what an action would do, and start, stop and restart. Switch: `DECKTERM_HOST_SERVICES`,
  off by default, with `DECKTERM_HOST_SERVICES_SOCKET`. Design:
  [2026-12-25-host-monitor-services-design.md](2026-12-25-host-monitor-services-design.md).
  - An answer that got lost is "not known" until the helper's record says what became of it.
  - Its tests use the stand-in and sockets of their own, never a real helper.

**On the page**

- **The GPU group in the toolbar**: `host-monitor.js`, `host-monitor-format.js`. Stands beside the
  load chips. Design: this file, "The strip".
  - It is what says whether the Monitor is offered.
- **The Monitor**: `host-monitor-view.js` (the core), eleven part files `host-monitor-view-<part>.js`
  (`dom` with the one menu, `charts`, `slot`, `overview`, `cards`, `measuring` for Runs, `server`, `services` for
  the processes on the cards, `production`, `detail` and `events`) and `host-monitor-data.js`. A window on desktop, a
  sheet on phones. Design:
  [2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md).
  - The core and the part files are joined through two objects: `view` for the state and for every
    function another file calls, `kit` for what never changes. So a call across files reads
    `view.fn()`, and a new shared function is put on `view` by its part.
  - The view exists only while its surface is open.
  - The panels of the engines, the disks and the network, and the part "Who uses the server" with
    its switch and table, are there only while the summary has their fields. So are the alerts (the
    first in the line on top, three on Overview, all of them in the detail "Events"). The event history
    is there only where the server has the route.
- **The charts**: `host-chart.js`. The only code that talks to uPlot, which comes through the asset
  build. Design: [2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md),
  "Reuse".
- **The tabs, the line on top and the Overview**: `host-monitor-tabs.js`,
  `host-monitor-overview.js`, both pure. Three tabs (Overview, Runs, Server), each of which asks the
  server only for what it shows. Design:
  [2026-12-29-host-monitor-one-screen-design.md](2026-12-29-host-monitor-one-screen-design.md), with
  every place that moved, the old addresses and the names; the line on top and what each tab asks for
  are in [2026-12-24-host-monitor-tabs-design.md](2026-12-24-host-monitor-tabs-design.md).
- **The panel "Energy"**: `energyEdges` and `energyPanel` in `host-monitor-data.js`. Plain bars per
  hour or day between edges made by the browser's clock. Design:
  [2026-12-23-host-monitor-energy-design.md](2026-12-23-host-monitor-energy-design.md).
- **The detail of a run and of a card**: `host-monitor-detail.js` (pure),
  `host-monitor-view-detail.js`. A panel beside the tab, or in its place in a narrow Monitor, at an
  address of its own; only `app.js` touches the browser's history. Design:
  [2026-12-24-host-monitor-details-design.md](2026-12-24-host-monitor-details-design.md).
  - The pure file has every word of both details.
- **The place "Data sources"**, what the Monitor reads: `host-monitor-reads.js` (pure). Also a
  run's section on what was read meanwhile. Design:
  [2026-12-24-host-monitor-reads-design.md](2026-12-24-host-monitor-reads-design.md).
  - Every word of them is there, and no sentence may claim more than the answer knows.
- **The part "Reserved"**: `host-monitor-slot.js` (pure), `host-monitor-view-slot.js`. First on
  Overview and on Runs, with the same words. Design:
  [2026-12-26-host-monitor-slot-design.md](2026-12-26-host-monitor-slot-design.md).
- **The defined services**: `host-services.js` (pure), `host-monitor-view-production.js`. The list on
  Overview, a service's detail and the way from a button to the result. Design:
  [2026-12-25-host-monitor-services-design.md](2026-12-25-host-monitor-services-design.md).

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
the group. `/api/stats` is unchanged, so everyone keeps CPU, RAM and disk. A person whose account is
turned off is answered 403 by the server's early answer before any of these routes runs, the summary
included (`docs/plans/2026-12-26-turned-off-account.md`).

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
