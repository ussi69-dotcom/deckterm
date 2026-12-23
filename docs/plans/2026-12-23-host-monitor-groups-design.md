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
| any other folder at the top, without a unit's ending that is no group | other | its name |

Each is read as one thing, because its count has everything below it already; no two of them contain each other. A unit
with another ending (`.mount`, `.socket`, `.swap`, `.device`, `.automount`, `.path`, `.timer`, `.target`) is no group,
in `system.slice` and at the top alike. A name is shown without control characters and with at most 80
characters.

Of each group: `cpu.stat` (the line `usage_usec`), `memory.current` and `pids.current`. A group whose `cpu.stat`
cannot be read is left out this time, and the read is incomplete; another file that is missing makes its figure unknown.
Of the root: `cpu.stat`, the whole server's.

**An incomplete read.** What a group uses that is not among the groups must not show as "Kernel and the rest". So the
rest is not known when the `cpu.stat` of a listed group could not be read, when a folder that is there could not be
listed, and when a listing was cut (see the bounds). A folder that is not there has no groups; that is complete. Without
the list of the root there is no read at all.

The sums of several groups follow the same rule, but not for a cut:

| At this read | Families in the history | The sums of `more` |
|---|---|---|
| the `cpu.stat` of a listed group could not be read | its family is not written, the others are | not known |
| a folder that is there could not be listed | none is written | not known |
| a listing was cut, or there are more than 512 groups | written, of what was read | of what was read; `truncated` is true |

A family that is not written for this reason has a gap of one read in its line. It counts as written all the same: at the
next read it goes on without having to reach the first threshold again, and until then it keeps its place among the 16.

**Account names** come from the last account file that could be read, so one failed read gives no account a second line.

**How often.** With the sampler, with every third sample and not more often than every 15 seconds; there is no timer of
its own. Counted in samples, so that a sample that comes a little early or late does not move the next read by an
interval. The pause switch is for the cards and does not touch these figures.

**Bounds.** At most 4096 entries of a folder are looked at; a listing that was cut makes the read incomplete, and the
answer says that there are more groups. Of the groups found at most 512 are read, in the order of the table and by name;
when there are more, the answer says so and the others are in the rest. Only a group that is read gets its label and its
family. They are read 16 at a time (48 files) without blocking the server. A read is given up as a whole after 2 seconds:
the folders are listed one after the other, and one that has been given up goes on neither to the next folder nor to the
next 16 groups. None is started before the old one has come back. Every file is read up to a few KiB, the account
file up to 1 MiB.

## The figures

- **Processors in use**: the growth of a group's count over the time between its two reads, by a clock that nobody sets.
  1.0 is one processor fully busy. Not known (never zero) at the reader's first read, and when the time between is not
  positive or more than ten intervals.
- **A group that was made since the read before** counts from zero: all of its count is of the time since that read. It
  is taken for new when the read before listed the whole folder it is in without it, and was not cut at 512 groups. A count
  that went down is that of a new group under the same name, and counts from zero too. Where the folder could not be
  listed before (which is not the same as empty), was cut or was not there, and after a read that was cut at 512 groups,
  the figure is not known once.
- **More than the server's processors** is not known either: then the group was not new, or its name is now that of
  another group whose count is higher.
- **A count that could not be read** is not bridged: the next figure of that group, or of the whole server, is not known
  either. A mean over two intervals does not fit figures over one.
- **Kernel and the rest**: the whole server's processors in use without the sum of the groups', never below zero. Not
  known when the whole or any group is not known at this read, and when the read is incomplete.
- **Memory held**: what the system charges to the group.
- **Tasks**: the system's own count of processes and their threads. They are not called processes, because a program with
  50 threads is 50.

A sum of several groups is not known when one of its parts is not: a smaller number would look like a true one.

The summary has `groups` (`HostGroups`):

- `list`: at most 20 groups, each with at least 0.01 processors or 64 MiB: the 14 busiest by processors and, of the
  others, the 6 that hold the most memory. The busiest stand first;
- `more`: all others that were read, added up; its sums are not known at a read that failed in part (see "An incomplete
  read"), because what is missing could be one of them;
- `restProcessorsBusy`, `processors` (how many the server has) and `truncated`;
- `recorded`: the families the history has, each with its label (`{ family, label }`), see below.

It is null when it is switched off, where there is no such tree, before the first read, and when the newest read is older
than three of its intervals or, after the clock was set back, lies in the future.

## History

A line belongs to a **family**: what is the same thing gets one line, also when it has a new name at every start. Units
that differ only in a number are one family too: `web1.service` and `web2.service` are the line `web*.service`. The table
shows each of them.

| Group | Family |
|---|---|
| account | `account-<name>` |
| all containers together | `containers` |
| service and other | `unit-<name>`, with a `*` for every UUID as a whole, every run of 8 or more hexadecimal characters and every run of digits |

A UUID is found also when a letter or a digit stands directly before it, as in `job123e4567-e89b-42d3-a456-426614174000`.
Every number counts, also one inside a word: a time has many ways of being written (`2026-01-02T03-04-05Z`, `03h04m05s`,
hyphens escaped as `\x2d`), and one digit that stays would make a new family at nearly every start. What a person reads is
the label, below, which has the digits back.

The name is written in small letters, digits and hyphens, at most 40 characters. When something was lost by that, an
underscore and six digits of the SHA-256 of the name (with its `*`) follow, within the 40. So `web.service` is
`unit-web-service`, and `a.b.service` is not taken for `a-b.service`. A name with a `*` always has the hash, so
`job-2024.service` never shares the family of a real `job-x.service`. A family is the same after a restart.

The **label** is what a family's line is called:

| Family | Label |
|---|---|
| of an account | the account's name |
| of the containers | "Containers" |
| of a unit, when exactly one of the family is there at this read | its real name: `k3s.service`, `http2-proxy.service`, `job-20260101T000000Z.service` |
| of units, when there are more | the name with every run that was replaced as `*`: `web*.service`, `job-*T*Z.service` |
| one that no group has now | the one it had last |
| one that no group has had since the monitor was started | the family without `unit-` or `account-` and without the hash |

It has at most 80 characters. A read that may lack a group of the family (see "An incomplete read"), one with a listing that was
cut among them, makes no real name out of the one that is left: that one keeps its name if the line had it already, else the line has the pattern.

So a label may be another one at every read. It is for the page alone: the family, its hash and its series never depend on
it, and the page finds a line and its look by the family. The labels are kept beside the reader for as long as the monitor
runs, only for the families the history has, and are not stored.

| Series | Kind |
|---|---|
| `group.<family>.cpu` | processors in use, no fixed top |
| `group.<family>.mem` | bytes, no fixed top |

- A family is written from the read on at which it uses 0.05 processors or holds 512 MiB, and for as long as it uses
  0.01 processors or holds 256 MiB. The gap between the two keeps a line from flickering.
- At most 16 families a read, by processors and then by memory.
- The history has at most 64 series of groups, which is 32 families; the store has room for 256 series of all kinds. The
  number is counted in the store at every read, so a restart changes nothing.
- A new family begins only when both its series fit and at least 64 places of the store then stay free for the series
  that are not of groups. A family is never written with one of its two series because the store had no place for the
  other.
- A place is taken for as long as the history has rows of the series, which is up to 30 days after its last figure. With
  its pruning, and at its start, the store forgets every series, of whatever kind, that has no row left and no sample in
  memory. Its key may come back later as a new series.

With an interval above 20 seconds these figures come more rarely than once a minute. In the minutes, too, a figure then
stands in the empty steps after it, up to the step in which the next one is planned; otherwise the line would be points.
When that next one does not come, the gap begins at its step. How long that is follows from the interval the row was
recorded with, not from today's. The stored rows do not keep the second of their reading, so a series whose interval is
not a whole number of steps is carried up to the step in which its next reading may fall; a reading that failed can then
show the earlier figure for one step more.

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
  others come and go, until the history forgets one before it. When a line is wanted that the last request for the
  history did not have (a family is new, or the groups are known again), the page asks with that summary and does not
  wait for the range's next request.
- **The table**, of now: who, with the kind as a small word; processors in use; memory held; tasks. Sorted by the figure
  that is chosen, which also has the bar: the share of the server's processors, or of its memory. There is no bar where
  the server's memory or the group's is not known. Then "N others" and, for the processors, "Kernel and the rest". A
  figure that is not known reads "n/a".
- **What runs in a container**: when a holder of a card is the container with the same twelve characters, its row says the
  holder's engine and model after the word "container" ("vLLM · example-model-70b"), in the words of a card's tile, with
  the whole name of the model in the tooltip. It says nothing more when there is no such holder, when its engine is not
  known, or when nothing is known of the holders. The page puts the two parts of one answer together: nothing more is
  read, and the row has nothing that the holders' part does not show already to the same people.

Processors have two decimals below 1 and one from there on ("0.42", "6.4"). What would round to 0 reads "under 0.01". The
history has two decimals, so in the legend everything below 0.01 reads so, a true zero too.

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
- While a group's processors are not known (see "The figures"), neither are the rest and the sums it belongs to. That
  includes a group that ended between the listing and the read of its count.
- A group whose count could not be read, or whose folder could not be listed, has no row in the table at that read. No sum
  is shown or recorded without it: the line of its family has a gap, and the sums of the others read "n/a". The processors
  have the gap for one read more, because the next figure of that group is not known either.
- At a read that was cut the sums of the families and of the others are of the groups that were read, so they can be too
  low. The page says that there are more groups than are read.
- The runtime lists a folder in one go when its first entry is asked for. The bound of 4096 entries is on what is done
  with them; how long the listing takes is bounded only by the 2 seconds.
- An id of fewer than 8 characters that mixes letters and digits is not known as one: units that get such an id at every
  start are a new family each time.
- Names that are only alike share a family when they differ in nothing but numbers: `http2-proxy.service` and
  `http3-proxy.service` are the one line `http*-proxy.service` while both are there.
- A line covers all units its family had in the range, also those from before the one whose name it has now.
- A group that was made anew under its old name and has used more than the old one had is not told from the old one: its
  figure is then too low, and the difference is in the rest.
- With 32 families in the history no new one is recorded, though the table shows it, until the last rows of one are gone.
- The rates are means over about 15 seconds; a shorter peak is lower in them, but nothing of it is lost.

## Tests

No test reads the machine it runs on: folders of the tests' own stand in for the control groups and the account file, the
clock is the tests' own, and every account, unit and container is made up. In the service the option is off unless it is
given, so a test that does not name it reads nothing.

- The tree: every row of the table above, other endings, a tree of another version, 513 groups, names that must not be
  shown as they are.
- The figures: a worked example, a first read, a group that is new since the read before, one whose folder could not be
  listed before, one after a cut read, a count that went down, more than the server's processors, a long gap, files that
  are missing or broken, and the rest at each: also after a count that could not be read and after a listing that failed
  or was cut, at that read and at the next.
- Families: units with a time in every way of writing it, a UUID, an id or a number in their names, names that look alike, the length
  of a key, the same after a restart; their labels, with one group, several and none, after an incomplete read, and one line
  in the history while its label changes.
- The bounds: a read that hangs, a slow listing, 4096 entries, 16 groups and 48 files at a time, nothing is thrown.
- A read that failed in part: the family that is left out and the sums that are not known, then and at the read after; a
  cut read keeps its sums.
- The list and the lines: every threshold, 14 and 6 rows, 16 families, 64 series counted from the file, the places left
  to others, and in the store a series that is forgotten and comes back.
- The service: the field in each state, the rhythm, lines without holes for several intervals, nothing written after a
  stop, the pause, and an example mode in which every real reader throws.
- The routes: told to those who may read, to nobody else.
- The page: the part with and without the field, the switch, rows and their order, the bar with each choice, what runs in a
  container, lines that come and go, the formats;
  in the browser with example data, on a desktop and on a phone.
