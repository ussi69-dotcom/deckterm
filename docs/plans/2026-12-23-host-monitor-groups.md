# Host monitor, slice 8: who uses the server (delivery record)

Design: [2026-12-23-host-monitor-groups-design.md](2026-12-23-host-monitor-groups-design.md). Built on
`feature/host-monitor-groups`, on top of the server's disks and network
([2026-12-23-host-monitor-disks.md](2026-12-23-host-monitor-disks.md)).

## What was built

1. **`backend/services/host-monitor-groups.ts`** (new). `createGroupReader` finds the accounts, services and containers in
   the tree of control groups and turns their counts into processors in use, with memory and tasks. `groupFamily`
   names a group for the history, `createFamilyLabels` says what its line is called. `toldGroups` makes the summary's
   list, `createFamilyRecord` decides what is written.
2. **`backend/services/host-monitor-types.ts`.** `HostGroup`, `HostGroupLine` and `HostGroups`, `groups` in the summary, and the kind
   `processors` for a series.
3. **`backend/services/host-monitor.ts`.** The groups are read with every third sample or more rarely; no new timer. What a
   read brings after a stop is dropped, and every start has a new reader. The history gets `group.<family>.cpu` and
   `group.<family>.mem`. The example mode calls no reader of the machine any more.
4. **`backend/services/host-monitor-store.ts`.** `seriesKeys` tells which series of a kind there are. A series that comes
   more rarely than once a minute is a line in the minutes too, by the interval its rows were recorded with. A series of
   any kind with no row and no sample left is forgotten with the pruning and at the start.
5. **`backend/services/host-monitor-synthetic.ts`.** Example groups with the example engines' containers and a build of a
   minute in every cycle, and a CPU, a memory and a load that fit them.
6. **`backend/services/host-monitor-holders.ts`.** The look-up of account names is a function of its own, used by both. It
   says when the account file could not be read; the groups' reader then keeps the names it has.
7. **`backend/settings-check.ts`, `backend/server.ts`.** `DECKTERM_HOST_MONITOR_GROUPS` is a checked choice, `auto` by
   default.
8. **`web/host-monitor-data.js`, `web/host-monitor-view.js`, `web/styles.css`.** The part "Who uses the server" with its
   switch, chart and table (`GROUP_PANELS`).
9. **Documents.** `CHANGELOG.md`, `CLAUDE.md`, `docs/configuration.md`, `.env.example`, the guide's line for the Monitor,
   and the limit about the example mode in the documents of the disks' slice.

## Decided while building

- **The summary also names the families the history has** (`recorded`). Without it the page could draw only what is in the
  list now, and a build that ended ten minutes ago would have no line.
- **The hash of a family is of the name after its numbers were replaced.** Of the name itself it would be another one at
  every start, which is what a family is to prevent. What is replaced is a `*`, which no plain name has, so a pattern
  always has a hash and is never the family of a real name.
- **A number is replaced whatever its length**, because a counter begins at 1. The price: units that differ only in it, such as
  `web1.service` and `web2.service`, are one line. **Only up to three digits inside a word stay**, so that `http2-proxy.service`,
  `k3s.service`, `web2go.service` and `web1-worker.service` are called by their names: a letter directly before them, and behind
  them a letter or a hyphen with a word. The letter before is needed because of time stamps: in `backup-2026-01-02T03-04-05Z.service`
  the day stands before a `T` and the seconds before a `Z`, and each would make a new line. The word after the hyphen needs two
  letters because `run-p12-i34` has two counters.
- **A family's name with its hash has at most 40 characters together**, so that every key fits the 64 a history request
  allows, an account's too.
- **64 series are 32 families, and a family has the place of both of its series** from its first row on. A new one also
  leaves 64 places of the store free for series that are not of groups. One that waits for its second series is not
  written while the store is full. So none has its processors recorded and its memory not.
- **A place is taken as long as the history has rows of it.** The store forgets a series with nothing left, whatever it
  is of: an engine's port gives its place back too.
- **An incomplete read has no rest.** A folder at the top without a readable `cpu.stat` makes it incomplete too: every
  control group below the root has that file, so one without it could not be read.
- **A sum that may be missing a part is not known.** When a listed group's `cpu.stat` could not be read, its family is not
  written at that read and the sums of the others are null; when a folder that is there could not be listed, no family is
  written. Else "Containers" would dip for one read and look true. The family counts as written meanwhile, so its line
  goes on at the next read. A cut read keeps its sums: they are of what was read, and the page says that there are more.
- **A count that could not be read is dropped, the whole server's too.** Else the next figure would be a mean over a longer
  time than the figures it is compared with.
- **A sum with a figure that is not known is not known.** For the thresholds its known part counts, as the least it uses.
- **Every group's time is taken when its file was read**, not once for the whole read.
- **A group that was not there at one read begins anew**, whatever its count says when it is back.
- **A read that failed or was given up leaves the last list in place** until that is older than three intervals.
- **In the service the option is off unless it is given**; the setting's default `auto` is applied where the server reads
  it. So no test reads the machine by leaving it out.
- **The legend's values come from the history**, not from the summary as the volumes' do: a line is of a whole family, and
  the list may have only some of its members.
- **A group that is new since the read before counts from zero**, when that read listed the whole folder it is in without
  it and was not cut at 512 groups; so does one whose count went down. Else a unit that lives for one read would never have a
  figure, and the rest would be unknown whenever a unit starts. The time counts from when that folder was listed.
- **For a new group a folder that was not there counts as one that could not be listed**: the first group in it is then not
  known once. For the rest it does not: what is not there uses nothing.
- **The page asks for the history again only when a line is wanted that the last request did not have.** A line less needs
  no request.
- **The bound by the server's processors is only for a count from zero.** The growth between two reads of one group is
  measured, and on a server that is fully busy it can come out a little above the number of processors.
- **A unit that starts and ends between two reads is never seen as a group**: its use is in "Kernel and the rest".
- **The list has the 14 busiest and, of the others, the 6 that hold the most memory**, so that a group that only holds
  memory is in the table when that is sorted by memory.
- **Every family of the history is told with a label**, a unit's with `*` for what is new at every start. The page showed
  the key before, such as `web-service` for `web.service`. The labels live as long as the monitor runs. A unit's comes
  from its folder's name, as its family does, so the line of `init.scope` is "init.scope" and its row is "init".
- **Tasks, not processes.** The system's count has the threads in it.
- **The bar goes with the switch**: a share of the processors or of the server's memory, beside the figure it is of.
- **A container's row says which engine and model run in it** when a holder of a card is the same container. The page finds
  it in the answer it has; the row adds nothing the holders' part does not show already. Without a known engine it says
  nothing: a program's name alone would not say more than the holders' part.
- **The example containers are the example holders'**, so that the example shows this too.
- **The rows take no keyboard focus.** They lead nowhere, and there can be 22 of them.

## Checked

The service tests, the routes, the stop of a real child server, the page's tests with the icon guard, both type checks and
the census of test files. The browser cases were changed with the last round (labels, tasks, the bar, what runs in a
container) and have not been run since.
