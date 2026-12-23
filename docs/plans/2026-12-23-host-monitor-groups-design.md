# Host monitor, slice 8: who uses the server: design

Date: 23 December 2026. Builds on the sampler and its history
([2026-12-22-host-monitor-design.md](2026-12-22-host-monitor-design.md)), the Monitor's charts
([2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md)) and the server's disks and network
([2026-12-23-host-monitor-disks-design.md](2026-12-23-host-monitor-disks-design.md)).
Delivery record: `2026-12-23-host-monitor-groups.md`.

## What this is

The Monitor shows the server's processors and memory as totals. Someone who sees "CPU 40 %" does not see **who** uses
them: which account, which service, which container. This slice adds one part to the Monitor, on a server with and
without cards, that says so, now and over time. It also catches programs that live only seconds, such as a build or a
test run.

## Why the control groups and not a list of processes

Linux puts every process into a control group: one per signed-in account, one per service, one per container. The kernel
counts for each group the processor time of **everything that ever ran in it**. The growth of that count between two
reads is exact, whatever started and ended in between.

A list of processes read now and then would miss exactly these short programs, would cost several files per process, and
would bring command lines into reach, which can carry a key. No list of processes is read in this slice.

## What is read

Only version 2 of the control groups: the root `/sys/fs/cgroup` has a file `cgroup.controllers`. Without it there is
no such part. These files can be read by any account; no program is started, nothing is written and no rights are needed.

| Folder | Kind | Shown as |
|---|---|---|
| `user.slice/user-<number>.slice` | account | the account's name from the account file, else the number |
| `system.slice/<runtime>-<id>.scope`, runtime one of `docker`, `cri-containerd`, `crio`, `libpod` | container | the first 12 characters of its id |
| any other `.service`, `.scope` or `.slice` directly in `system.slice` | service | the unit's name |
| `init.scope` | service | "init" |
| `docker/<id>` | container | the first 12 characters of its id |
| any other folder at the top with a `cpu.stat`, without a unit's ending that is no group | other | its name |

Each is read as one thing, because its count has everything below it already; no two of them contain each other. A unit
with another ending (`.mount`, `.socket`, `.swap`, `.device`, `.automount`, `.path`, `.timer`, `.target`) is no group,
in `system.slice` and at the top alike. A name is shown without control characters and with at most 80
characters.

Of each group: `cpu.stat` (the line `usage_usec`), `memory.current` and `pids.current`. A group whose `cpu.stat`
cannot be read is left out this time; another file that is missing makes its figure unknown. Of the root: `cpu.stat`,
the whole server's.

**How often.** With the sampler, with every third sample and not more often than every 15 seconds; there is no timer of
its own. Counted in samples, so that a sample that comes a little early or late does not move the next read by an
interval. The pause switch is for the cards and does not touch these figures.

**Bounds.** At most 512 groups a read, in the order of the table and by name; when there are more, the answer says so
and the others are in the rest. They are read 16 at a time without blocking the server. A read is given up as a whole
after 2 seconds, and none is started before the old one has come back. Every file is read up to a few KiB, the account
file up to 1 MiB.

## The figures

- **Processors in use**: the growth of a group's count over the time between its two reads, by a clock that nobody sets.
  1.0 is one processor fully busy. Not known (never zero) at the reader's first read, and when the time between is not
  positive or more than ten intervals.
- **A group that was made since the read before** counts from zero: all of its count is of the time since that read. It
  is taken for new when the read before listed the folder it is in without it, and was not cut at 512 groups. A count that
  went down is that of a new group under the same name, and counts from zero too. Where the folder could not be listed
  before (which is not the same as empty), or was not there, and after a cut read, the figure is not known once. Neither
  is one that would be more than the server's processors: then the group was not new.
- **Kernel and the rest**: the whole server's processors in use without the sum of the groups', never below zero. Not
  known when the whole or any group that was read is not known at this read.
- **Memory held**: what the system charges to the group.
- **Tasks**: the system's own count of processes and their threads. They are not called processes, because a program with
  50 threads is 50.

A sum of several groups is not known when one of its parts is not: a smaller number would look like a true one.

The summary has `groups` (`HostGroups`):

- `list`: at most 20 groups, each with at least 0.01 processors or 64 MiB: the 14 busiest by processors and, of the
  others, the 6 that hold the most memory. The busiest stand first;
- `more`: all others that were read, added up;
- `restProcessorsBusy`, `processors` (how many the server has) and `truncated`;
- `recorded`: the families the history has, each with its label (`{ family, label }`), see below.

It is null when it is switched off, where there is no such tree, before the first read, and when the newest read is older
than three of its intervals or, after the clock was set back, lies in the future.

## History

A line belongs to a **family**: what is the same thing gets one line, also when it has a new name at every start.

| Group | Family |
|---|---|
| account | `account-<name>` |
| all containers together | `containers` |
| service and other | `unit-<name>`, with every run of 8 or more hexadecimal characters and every run of 4 or more digits as one `x` |

The name is written in small letters, digits and hyphens, at most 40 characters. When something was lost by that, an
underscore and six digits of the SHA-256 of the name (after the replacement by `x`) follow, within the 40. So
`web.service` is `unit-web-service`, and `a.b.service` is not taken for `a-b.service`. A family is the same after a
restart.

The **label** is what a family's line is called:

| Family | Label |
|---|---|
| of an account | the account's name |
| of the containers | "Containers" |
| of a unit | its name with every run that was replaced as `*`, at most 80 characters: `job-20260101T000000Z.service` gives `job-*T*Z.service` |
| one that no group has had since the monitor was started | the family without `unit-` or `account-` and without the hash |

The labels are kept beside the reader for as long as the monitor runs, only for the families of the history, and are not
stored.

| Series | Kind |
|---|---|
| `group.<family>.cpu` | processors in use, no fixed top |
| `group.<family>.mem` | bytes, no fixed top |

- A family is written from the read on at which it uses 0.05 processors or holds 512 MiB, and for as long as it uses
  0.01 processors or holds 256 MiB. The gap between the two keeps a line from flickering.
- At most 16 families a read, by processors and then by memory.
- The history has at most 64 series of groups, which is 32 families; the store has room for 256 series of all kinds. The
  number is counted in the store at every read, so a restart changes nothing.

With an interval above 20 seconds these figures come more rarely than once a minute. In the minutes, too, a figure then
stands in the empty steps after it for as long as the next one may take; otherwise the line would be points.

## The setting

`DECKTERM_HOST_MONITOR_GROUPS`: `auto` (the default: read where the monitor is on and the tree is there) or `off`
(nothing of this is read or recorded, and the summary's field is null). Any other value is a configuration problem, and
the server does not start with it.

## What leaves the reader, and what never does

| Leaves | Never |
|---|---|
| account names, as the list of holders gives them | a command line, an environment |
| the names of units, as the system has them | a folder |
| twelve characters of a container's id | the rest of it, its name or its image |
| numbers | anything about one process |

The summary and the history carry them to the people who may see the Monitor (the Setup decision) and to nobody else. No
route changes. A read that fails is logged without the error's own text, which could name an account or a unit.

## The page

One part, "Who uses the server", below the server's other charts and as wide as all of them. It is there while the
summary has `groups`.

- **One sentence**: where the figures come from, that short programs are counted too, that 1.0 is one processor fully
  busy and how many the server has, and that a line is drawn only while a group uses enough to be recorded.
- **One switch**, "Processors" (the start) and "Memory", for the chart, the table and the value in the header together.
- **The chart**, over the Monitor's range: one line per family that has something in it. The page learns the families
  from `recorded`, so one that has ended is drawn too. A line is called by its label there; two of one label have the
  names of their families instead. Each line has the look of its place among all recorded families, so it keeps it when
  others come and go.
- **The table**, of now: who, with the kind as a small word; processors in use; memory held; tasks. Sorted by the figure
  that is chosen, which also has the bar: the share of the server's processors, or of its memory. There is no bar where
  the server's memory or the group's is not known. Then "N others" and, for the processors, "Kernel and the rest". A
  figure that is not known reads "n/a".
- **What runs in a container**: when a holder of a card is the container with the same twelve characters, its row says the
  holder's engine and model after the word "container" ("vLLM · example-model-70b"), in the words of a card's tile, with
  the whole name of the model in the tooltip. It says nothing more when there is no such holder, when its engine is not
  known, or when nothing is known of the holders. The page puts the two parts of one answer together: nothing more is
  read, and the row has nothing that the holders' part does not show already to the same people.

Processors have two decimals below 1 and one from there on ("0.42", "6.4").

## Example figures

With `DECKTERM_HOST_MONITOR=synthetic` the groups are a fixed function of time and never this server's own: a server with
64 processors and 512 GiB, the accounts `dev` and `lab`, three services, and the containers of the two example engines.
These are the example holders' own, by the same twelve characters: each is there while it holds a card and works while
the cards serve. Once in every cycle, outside that time, a build under `dev` takes eight processors for a minute.

The example server's CPU, memory and load now fit these groups and are example figures too. In this mode nothing of the
machine is read for the Monitor. `GET /api/stats` and the toolbar's own CPU, RAM and Disk numbers stay the machine's.

## What is reused

The account names and the bounded read of a file from the list of holders; the rare rhythm of a series in the store; the
names with a hash and the looks of the lines from the volumes; the panel, the table and the buttons of the Monitor.

## Limits of this slice

- Only control groups of version 2.
- A unit's name is chosen by whoever set the server up and is shown as it is to the people who may see the Monitor.
- Containers of other runtimes, or below other parents, count as "other", inside another group, or in the rest.
- Which program inside an account or a service it is, is not shown.
- Memory is what the system charges to a group, its file cache included, so it can be more than its programs hold. The sum
  of all groups is not the server's memory in use.
- Tasks count threads: a program with 50 threads is 50.
- A unit that starts and ends between two reads is never seen as a group. What it used is in "Kernel and the rest". So is
  what a group used after the last read that saw it.
- What a program used before it was moved to another group stays with the first one.
- Of more than 512 groups the later ones are only in the rest.
- With more than 20 groups worth a row, the list has the 14 busiest and 6 that hold much memory. One that is neither is
  among the others, also while the table is sorted by memory.
- While a new group's processors are not known (see "The figures"), neither are the rest and the sums it belongs to.
- A group that was made anew under its old name and has used more than the old one had is not told from the old one: its
  figure is then too low, and the difference is in the rest.
- The history keeps a family's place for good: after 32 families no new one is recorded, though the table shows it.
- The rates are means over about 15 seconds; a shorter peak is lower in them, but nothing of it is lost.

## Tests

No test reads the machine it runs on: folders of the tests' own stand in for the control groups and the account file, the
clock is the tests' own, and every account, unit and container is made up. In the service the option is off unless it is
given, so a test that does not name it reads nothing.

- The tree: every row of the table above, other endings, a tree of another version, 513 groups, names that must not be
  shown as they are.
- The figures: a worked example, a first read, a group that is new since the read before, one whose folder could not be
  listed before, one after a cut read, a count that went down, more than the server's processors, a long gap, files that
  are missing or broken, and the rest at each.
- Families: units with a time or an id in their names, names that look alike, the length of a key, the same after a
  restart; their labels, with and without a group in this run.
- The bounds: a read that hangs, batches, nothing is thrown.
- The list and the lines: every threshold, 14 and 6 rows, 16 families, 64 series counted from the file.
- The service: the field in each state, the rhythm, lines without holes for several intervals, nothing written after a
  stop, the pause, and an example mode in which every real reader throws.
- The routes: told to those who may read, to nobody else.
- The page: the part with and without the field, the switch, rows and their order, the bar with each choice, what runs in a
  container, lines that come and go, the formats;
  in the browser with example data, on a desktop and on a phone.
