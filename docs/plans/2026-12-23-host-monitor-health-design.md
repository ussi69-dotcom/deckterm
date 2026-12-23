# Host monitor, slice 13: the server's health: design

Date: 23 December 2026. Builds on the sampler and its history
([2026-12-22-host-monitor-design.md](2026-12-22-host-monitor-design.md)), who uses the server
([2026-12-23-host-monitor-groups-design.md](2026-12-23-host-monitor-groups-design.md)), whose rhythm and switch it follows, and
what needs a look ([2026-12-23-host-monitor-watch-design.md](2026-12-23-host-monitor-watch-design.md)).
Delivery record: `2026-12-23-host-monitor-health.md`.

## What this is

The Monitor says how busy the server is, not whether the machine itself is well. A disk that dropped out of a mirror, memory
that makes errors or a network card close to its limit are known to the system and seen by nobody until something fails.
This slice reads what the system reports about the machine, shows it, and tells what of it needs a look.

It only reads, without root, and starts no program.

## What is read, and why these

| What | Where | Why |
|---|---|---|
| Temperatures | `/sys/class/hwmon/hwmon*/`: `name`, the link `device`, the device's `class`, and of one input `temp<N>_input`, `_label`, `_crit`, `_max` | heat is what slows a machine down first, and the device itself says where its limit is |
| Software arrays | `/sys/block/md*/md/`: `level`, `raid_disks`, `degraded`, `array_state`, `metadata_version`, `sync_action`, `sync_completed` | a degraded array works as before, until the next device fails |
| Memory errors | `/sys/devices/system/edac/mc/mc*/`: `ce_count`, `ue_count` | the only sign of a memory module that is going |
| Pressure | `/proc/pressure/cpu`, `memory`, `io` | how much of the time work **waited**, which a busy share does not say |

**How often.** Every 30 seconds with the sampler, or with every sample when those are rarer. Counted in samples; there is no
timer of its own. The pause switch is for the cards and does not touch these figures. A stop drops what has not come back, and
every start has a new reader.

**Bounds.** Every file, link and folder is given up after 2 seconds, alone: the others are told without it. One that has not
answered is not asked again before it did, also not by the reader of the next start in the same process, and a device whose temperature hangs is not asked for its limit either. At most 32
sensors (of at most 256 chips), 16 md devices and 64 memory controllers are read, and 4 KiB of a file. While 256 reads hang
nothing else is asked. The kinds and numbers of at most 512 devices are remembered, each for a day after it was last seen.
Nothing is thrown.

**What is missing and what cannot be read** are two things. A folder or a file that the system does not have is an answer: no
sensors, no arrays, errors that are not counted, a level that can miss no device. A part that could not be listed or read as a
whole makes the answer `incomplete`, also when a file of it was given up; so does more than the bounds allow. Every system
lists its disks, so without that list the arrays are not known. **A sensor that only refuses its temperature**, as some network
cards do while they are switched off, is listed without a figure and does not make the answer `incomplete`; nor does the limit
of such a sensor. The same holds for a temperature whose read was given up: it reads as not known.
A chip whose kind cannot be told is left out and makes the answer `incomplete`, so that it never appears under another kind's id
first: its class file is there but could not be read, at once or within the 2 seconds, and its kind is not known from a read
before. When the read brings nothing, the list of the device's folder says whether there is such a file; when that list cannot be
read either, the chip is left out too. A device without a class file is told by the name of its chip.

## The figures

The summary has `health` (`HostHealth`): `atMs`, `incomplete` and four parts.

**`temperatures`**: one entry per chip that has a temperature. A chip without one, such as a power meter, is no sensor and no file of
it is read.

- The input is the one labelled "Composite" (NVMe), "Tctl" or "Package id <n>" (processors), else the first one.
- A chip whose device has a PCI class (the file `device/class`) that begins with `0x02` is a network card, `nic`, whatever the chip is
  called, and stays one when that file cannot be read later. For all others the kind comes from the chip's name: `cpu` for
  `k10temp` and `coretemp`, `nvme` for `nvme`, `nic` for the names of network cards in a fixed list, `other` for all else.
- The limit is the critical temperature the device names, else its maximum. One under 40 °C or above 200 °C counts as none: that
  is what drivers write where they have none, and devices work at 40 °C all the time. When the critical one is there
  and cannot be read, the limit is not known: the maximum is not the same.
- The order is processors, NVMe devices, network cards, others, each by its device. The `id` is `cpu-0`, `nvme-<chip>-<device>`,
  `nic-<chip>-<device>`, `other-<chip>-<device>`; the name is "CPU 1", "NVMe <device>", "Network card 1" or the chip's own.
  `<chip>` is the chip's own name, `<device>` the last part of its device link: the name of an NVMe controller, the address of a
  card on its bus. So a chip keeps its id when another chip of the same device goes. Only of two chips with the same name on one
  device the second has "-2" behind it, and loses it when the first goes. Only processors, in the system's order, and chips without such a link have a running number instead.
  A device keeps its id also when another one is gone, when its driver is loaded anew and over a start, so a concern
  goes on after a start only for the same device. The number in a name may be another one then.

**`arrays`**: name, level, how many devices it should have, how many are missing, whether it runs (not when its state is
`inactive` or `broken`), what it is doing in the system's own word, and how far that is (0 to 1). An empty list: there is none.
Two kinds of md devices are no arrays and are left out:

- the container of a firmware RAID, which is always `inactive`. Its `metadata_version` begins with `external:` and has no "/" after
  it; that of its members, which are arrays, has one (`external:/md127/0`). When that file cannot be read, whether an
  `inactive` one runs is not known.
- a device in the state `clear`: nothing is set up on it.

**`memoryErrors`**: corrected and uncorrected, since the system started, added up over all controllers. When one cannot be read the
sum is not known: a smaller number would look like a true one. Null where the system does not count them.

**`pressure`**: percent of the time since the read before in which **some** work waited, and in which **all** of it did (`full`). It is the
growth of the kernel's totals over the time between the two reads, by a clock that nobody sets. The kernel's own averages are
over windows that do not fit the reads. Not known at the first read, when a total went back, when it was not read the time before,
and over more than ten intervals. Null where the system does not measure it.

`health` is null when it is switched off, before the first read, and when the newest read is older than three of its intervals
or, after the clock was set back, lies in the future. An older server sends no such field, and the page then shows no such part.

## History

| Series | Kind |
|---|---|
| `health.temp.cpu`, `health.temp.nvme`, `health.temp.nic` | °C, the hottest sensor of that kind that is known |
| `health.pressure.cpu.some`, `health.pressure.memory.some`, `.full`, `health.pressure.io.some`, `.full` | percent, top 100 |

They are recorded at every read, each figure for one interval of these reads, through the existing history. A kind
without a sensor has no series. A line has no limit of its own: every sensor has another one.

## What needs a look

Five kinds are added to the watch, with their numbers in `WATCH_RULES`. They are kept, told and closed like the others.

| Kind | Subject | Begins | Ends | Figure |
|---|---|---|---|---|
| `array-degraded` | the array | a device is missing, or it does not run | it is known to run and none is missing | most missing devices; none when only "not running" is known |
| `memory-uncorrected` | none | the count is above 0 | it is 0 | the highest count |
| `memory-corrected` | none | the count grew between two reads | an hour after it last grew | how many were counted while it held |
| `sensor-hot` | the sensor's id and name | at most 5 degrees under its limit | at least 7 degrees under it, or further than 5 for 3 reads in a row | the highest temperature |
| `memory-pressure` | none | all work waited for memory for at least 10 % of the time, 3 reads in a row | under 10 %, 3 reads in a row | the highest percent |

- **A rule judges a figure as it is answered**, rounded as the summary carries it: 9.9967 % is answered as 10.0 % and counts as 10. The
  mark in the page's table uses the same answered figures, so the two agree.
- **What is not known changes nothing**, as with the other rules. But after ten reads in a row that said nothing of what a concern
  is about (the array is gone, the sensor has no figure any more), it is closed as ended unseen: it must not be told for ever.
- **An array's concern holds while it is not known to be whole.** One that runs again while its count of missing devices cannot be
  read may run without one of them. That count is not waited for at the levels that can miss none (`raid0`, `linear`). The ten
  reads count only for an array that is not listed.
- **Corrected errors count by their growth**, not by their number: a machine that has been up for a year may have a few. The first
  count is only where the growth begins, and one that went back is a new beginning. The last count and the time it last grew are kept beside the
  events, with the count before the first growth of the concern and the time of that growth, so a restart neither makes the hour
  longer nor misses what was counted meanwhile. They are written in one value, before the concern. The figure is always the
  present count less the one before the first growth. A start that finds a growth within the last hour and no open concern
  of this kind begins one, from its first growth and with its figure.
- **The hour is judged before a new growth.** When it was over, the old concern ended at the end of that hour, as ended unseen if
  nothing was read then, and the new growth begins another one.
- **Pressure of the processors and of the disks is shown and never a concern.** A build makes work wait for processors and the
  loading of a model makes it wait for the disks, both as they should. Work that waits for memory means that the system
  is moving memory about instead of working, and that is never meant.
- **An array that is being checked or repaired on schedule is shown and is no concern.**

## The setting

`DECKTERM_HOST_MONITOR_HEALTH`: `auto` (the default: read where the monitor is on) or `off` (nothing of this is read or
recorded, the field is null, and a concern that was open is closed as unseen). Any other value is a configuration problem, and the
server does not start with it.

## What leaves the reader

The names of chips, NVMe controllers (`nvme1`) and arrays (`md0`), and numbers. The address of a device on its bus orders the
sensors and is a part of the id of a network card and of some others; no name shows it, unless an NVMe device has no other one. No serial number and no model is read. The summary and the history carry them to the people who may see the Monitor
and to nobody else; no route changes. A read that fails is logged without the error's own text.

## Example figures

With `DECKTERM_HOST_MONITOR=synthetic` the health is a fixed function of time and never this server's own: two processors without a
limit, three NVMe devices and a network card with one, warmer while the cards serve; one array in order; no memory errors; small
pressures, and a little more on the disks while a model is loaded. Nothing of it needs a look.

## What is left out

- **The power of the whole server, fans and voltages.** They come from the board's management controller and mostly need root.
- **Details of a disk's own health** (SMART). Reading them needs root.
- **Hardware RAID controllers.** Each has a program of its maker; only software arrays are read.
- **Figures per core** and further sensors of a chip: one temperature stands for the whole chip.

## Limits of this slice

- The thresholds are fixed. A sensor that is 7 degrees under its limit at one read, or more than 5 for three, and
  then close again makes a new event each time.
- A sensor whose device names no limit is never hot. That is so for many processors, and for a device whose true limit is under
  40 °C.
- "Nothing needs a look" does not wait for the three reads of the rule for memory pressure after a start, as it does not wait for
  the two minutes of the rule for engines.
- That a sensor refuses its temperature shows only in its own row, without a reason.
- An array of a level that can miss no device has no count of missing ones. That one of them broke shows only when the system says
  that the array is not running, or `broken`.
- The container of a firmware RAID is not shown, but it takes one of the 16 places.
- When the machine itself was started again and has counted more corrected errors than before, only the difference counts as growth.
- When a chip could not be read at the first read, the numbers in the names may be in another order than after another start. The ids
  do not depend on it, except those of processors and of chips without a device: a concern about one of these may go on for
  another one after a start.
- Processors are numbered in the system's order. After a day without a read in one process, or after a start, a number can go to
  another processor.
- A stop between the write of a new count of corrected memory errors and the write of the events, when the growth before was more
  than an hour ago, makes the next start end the old concern at the time of the new growth, not an hour after the old one.
- A clock that is set back after such a recovery can end a concern at a time that has not come yet.
- Reading a temperature asks the device itself, a small question every 30 seconds.
- Lists longer than the bounds are cut in the order above, and the answer is then `incomplete`.

## Tests

No test reads the machine it runs on: a folder of the test's own stands in for `/`, with made-up chips, arrays and counts.

- The reader: every kind of sensor, by class and by name, the choice of the input, limits, ids that stay; arrays in every state, and
  md devices that are none; sums; pressure from two reads; what is missing, what is refused, the bounds, and a read that hangs.
- The service: off, the rhythm, the stale rule, the eight series, a stop, the pause and the example mode, in which every
  real reader throws.
- The watch: every kind begins, holds and ends as the table says, with what is not known in between, and across a restart, also
  one after a power cut that left only the count.
- The route: told to those who may read, and to nobody else.
