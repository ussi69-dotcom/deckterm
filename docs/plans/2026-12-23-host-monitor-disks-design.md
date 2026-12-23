# Host monitor, slice 7: the server's disks and network: design

Date: 23 December 2026. Builds on the sampler and its history
([2026-12-22-host-monitor-design.md](2026-12-22-host-monitor-design.md)), the Monitor's charts
([2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md)) and the series that are recorded
more rarely than the others ([2026-12-22-host-monitor-engines-design.md](2026-12-22-host-monitor-engines-design.md)).
Delivery record: `2026-12-23-host-monitor-disks.md`.

## What this is

Someone who watches a model being downloaded and loaded sees the cards, the CPU and the memory, but
not the two things that decide how long it takes and whether it fits: **how hard the disks and the
network work, and how full the disks are**. The toolbar's Disk chip knows only "/", and has no
history.

This slice adds three panels to the Monitor, for a server with and without cards:

| Panel | Lines | Now | Sentence |
|---|---|---|---|
| Disk space | one per filesystem, named by its mount point, 0 to 100 % | the fullest one; in the legend each one's share, used and total size | How full each of the server's filesystems is. |
| Disk activity | read, written; bytes per second | both together | What is read from and written to all disks together. |
| Network | received, sent; bytes per second | both together | What all network adapters together receive and send. |

There is no new setting: the figures belong to the server's own, like its CPU and memory. The pause
switch is for the cards and does not touch them.

## What is read

Only what the operating system lets any account read. No program is started, nothing is written,
and no rights are needed. Which filesystems, disks and adapters count follows what common monitors
(`df`, `iostat`, the usual exporters) do.

### Filesystems, once a minute and at the start

From the mount table (`/proc/self/mounts`):

- lines whose device begins with `/dev/`, without `/dev/loop`;
- not the types `squashfs`, `iso9660`, `udf` (images, always full);
- not `/boot`, anything below it, or `/efi` (small parts that only start the server);
- one per device, its shortest mount point, of equals the first: two mounts of one device are one
  room;
- of two mounts on one place only the later one, which is the one that can be reached; so nothing below
  a folder that a later line of the table mounted over. The root is no such folder: what was mounted
  while the system started can stand before it in the table;
- sorted by mount point, at most 12.

Each is asked with one `statfs`, all side by side. The share is the one `df` shows: used, of used
and what an ordinary account can still use. The summary and the history keep it with two decimals. The sizes are
the filesystem's whole and what is used of it.

**Bounds.** The mount table is read up to 1 MiB; a table that reaches it was cut and says nothing. A
`statfs` is given up after 2 seconds: a disk that does not answer holds nothing up. That call cannot
be taken back, so the device is not asked again until the old call has come back, also when its shortest
mount point is another one by then: at most one hanging call per device. One that fails, is late or has
no blocks is left out this time.

**Only the newest read counts.** An older one that comes back later, or after a stop, is dropped. When the
newest one fails as a whole the filesystems are not known, and the log says that without the error's own text,
which could name a mount point.

**"Once a minute" is by the clock**: with the first sample of every minute. Samples come a little
later than their interval, so "a minute after the read before" would now and then leave a minute of
the history without a figure, and a hole in the line. A read carries the time of the sample that asked for it.

### Flows, with every sample of the server

- **Disks**: the sectors read and written in `/proc/diskstats`, 512 bytes each whatever the disk's
  own sector is, added up over the whole disks: the names that have a `device` in
  `/sys/block/<name>/`. Partitions, device-mapper volumes and software RAID have none, so nothing is
  counted twice.
- **Network**: the bytes received and sent in `/proc/net/dev`, added up over the adapters that have a
  `device` in `/sys/class/net/<name>/`. The loopback, bridges, container pairs, tunnels, bonds and
  VLANs have none.

Which names have a device is looked up at most once a minute, and at once when the file has a name that was
not there at the last look; a name that went away needs none. Each file is read up to 1 MiB.

The counters have 64 bits, more than a JavaScript number holds exactly, so the growth of each one is taken in
whole numbers of any size. A rate is the sum of these growths over the time between two reads, by a clock that
nobody sets. There is none ("not known", never zero):

- at the first read, also the first one after a stop: every start has a new reader;
- when any counter of a disk or an adapter went down: it began again, and the sum of the others could hide that.
  Neither way has a rate then, and the next one counts from here;
- when a disk or an adapter came or went;
- when the time between is not positive or more than ten intervals;
- when the file cannot be read, was cut (it reaches 1 MiB, or its last line has no end) or does not fit. The
  read before stays, so the next rate is a mean over the longer time;
- when there is no such disk or adapter at all.

Disks that are there and do nothing have a rate of 0.

## What leaves the reader, and what never does

| Leaves | Stays |
|---|---|
| the mount point of a filesystem, its sizes and its share | its device, its type, its mount options |
| the four rates | the names of disks and adapters, their number, the counters |

The summary and the history carry them to the people who may see the Monitor (the Setup decision) and
to nobody else. No route changes, and `GET /api/stats` with the chip's own number stays as it is.

- `HostReading` has `diskReadBytesPerS`, `diskWrittenBytesPerS`, `netReceivedBytesPerS`,
  `netSentBytesPerS`.
- The summary has `volumes`: `{ atMs, list }` with `id`, `mount`, `totalBytes`, `usedBytes` and
  `fillPercent` each. Null before the first read, where the mount table cannot be read, after a read that
  failed, and when the newest read is older than three minutes or, after the clock was set back, lies in the future.

## History

| Series | Kind | How often |
|---|---|---|
| `host.disk.read`, `host.disk.written`, `host.net.received`, `host.net.sent` | bytes per second, no fixed top | every sample |
| `host.vol.<id>.fill` | percent, top 100 | once a minute |

**The id** of a volume is made from its mount point alone: `root` for `/`, else the mount point in lower
case with hyphens (`/mnt/models` is `mnt-models`), at most 32 characters. When the mount point is more
than plain small letters, digits and slashes, or is too long, an underscore and six digits of its SHA-256
follow (`/Data` is `data_d33637`); so do they for `/root`. No plain id has an underscore, so one with a hash is
never the plain one of another mount point. An id is the same after a restart, whatever else is mounted then.
Two hashes can begin with the same six digits: of two such mount points only the first one is shown, so that
there are never two figures under one key.

A series that comes once a minute uses what the engines' figures use: in the raw hour a figure also
stands in the steps after it for as long as the next one may take. Its samples are kept a minute
longer than the hour, so that the line of an hour begins at the left edge and a request that asks only
for such series is still answered from the samples. In the minutes and quarters every row has a
figure, because there is a read in every minute.

## The page

- The panels stand behind Load. In a wide window (from 1280 px), where the server's panels are a
  column beside the cards', the three are a row of their own below both.
- A panel is there when the summary carries its field, so an older server has none of them. A figure
  that is null reads "n/a".
- The share of a filesystem as text is rounded up to a whole percent, as GNU `df` does: 71.23 reads "72%", 0 reads
  "0%". So it is in the header, in the legend and under the cursor.
- Sizes and rates have at most three digits before the point ("5.2 / 7.3 TiB", "1.5 GiB/s"); the axis of
  a rate has one unit for all its labels.
- The lines have no mark; the legend shows each line's own pattern, as in the engines' panel. They are in the
  server's colour; from the fifth filesystem on in the next colours of the set, so that no two look the
  same.
- A filesystem that comes or goes changes the lines, as an engine's port does. While the server cannot
  say how full they are, the lines and their names stay and the values read "n/a".
- Without the cursor the legends of the three panels show what the summary says, as the headers do, so that the two
  never disagree. Under the cursor they show the history: the share or the rate of that moment, without the sizes,
  which are those of now.
- The toolbar's **Disk chip** opens the Monitor at "Disk space", like the CPU and RAM chips, but only while the
  summary gives at least one filesystem.

## Example figures

With `DECKTERM_HOST_MONITOR=synthetic` the figures of this slice are a fixed function of time and never this server's own: three
filesystems, of which `/data` fills slowly over a day; the model is read from disk while the example
cards load it, and its answers go over the network while they serve.

## Limits of this slice

- Filesystems that are not on a `/dev` device are not shown: network ones and pooled ones (ZFS).
- Of more than 12 filesystems the first 12 by mount point are shown.
- A filesystem that was unmounted has no line, though its history is kept.
- Two filesystems that share a pool of storage (thin volumes) are told each by its own size.
- A device is told by the name the mount table gives it. One that is mounted in two places under two names of the
  same device is shown as two filesystems, and each of them can have a hanging `statfs` of its own.
- Inside a container there may be no adapter with a device, and then no network figures; a disk may be
  named by a file that was mounted from it.
- A disk that is reached over several paths which the kernel lists as disks of their own beside it
  (native NVMe multipath) can be counted on both.
- The rates are means over one sample interval; a shorter peak is not seen.
- On a server without cards the toolbar asks once. When that one answer comes before the first read
  of the filesystems, the Disk chip stays a plain chip until the page is loaded anew. The other way round, a chip
  that became a way in stays one when the filesystems cease to be told later.
- In the example mode the toolbar's own CPU, RAM and Disk numbers (`GET /api/stats`) are the machine's. The Monitor's
  CPU, memory and load were too in this slice; since
  [2026-12-23-host-monitor-groups-design.md](2026-12-23-host-monitor-groups-design.md) they are example figures.

## Tests

No test reads the machine it runs on: files and folders stand in for `/proc` and `/sys`, `statfs` and the clock
are the tests' own, and every mount point, disk and adapter in them is made up.

- The mount table: every rule above, escapes, a covered mount, a covered folder above one, a cut table, 13
  filesystems.
- `statfs`: a worked example, late, failing, without blocks, one that is still pending, also at another mount point.
- Ids: root, slashes, other characters, too long, mount points that look alike, two with the same id.
- Flows: the first read, steady growth, a counter that went down, also where the sum hides it, very large counters,
  names that changed, a long gap, no file, a cut one, the bound, no hardware, partitions and virtual adapters not
  counted, when the names are looked up.
- The service: the summary's fields, the rhythm, a line without holes for several intervals, old volumes and ones
  from the future, reads that come back in another order or fail, nothing written after a stop, no rate at a new
  start, the pause, and an example mode that never calls the real readers.
- The store: an hour of a series with one figure a minute; fifteen different figures with one minute left out, in
  the samples, the minutes and the quarters.
- The routes: told to those who may read, to nobody else.
- The page: the panels with and without the fields, lines per filesystem, the formats, one that comes and
  goes, the Disk chip; in the browser the three panels with example data, on a desktop and on a phone.
