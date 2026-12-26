# Host monitor, slice 7: the server's disks and network (delivery record)

Design: [2026-12-23-host-monitor-disks-design.md](2026-12-23-host-monitor-disks-design.md). Built on
`feature/host-monitor-disks`, on top of the engines' own figures
([2026-12-22-host-monitor-engines.md](2026-12-22-host-monitor-engines.md)).

## What was built

1. **`backend/services/host-monitor-disks.ts`** (new). Two readers. `createVolumeReader` takes the filesystems out of
   the mount table (`volumeMounts`), asks each with one `statfs` that is given up after 2 seconds and not repeated
   while its device hangs, and names it for the history (`volumeId`). `createFlowReader` turns the kernel's counters of
   disks and adapters into four rates. The names of devices and adapters stay in this file.
2. **`backend/services/host-monitor-types.ts`.** Four rates in `HostReading` (`HostFlows`), `HostVolume` and
   `HostVolumes`, `volumes` in the summary, and the kind `bytesPerS` for a series.
3. **`backend/services/host-monitor.ts`.** The rates come with every sample of the server's own figures, the filesystems
   with the first sample of every minute; no new timer. The history gets `host.disk.read`, `host.disk.written`,
   `host.net.received`, `host.net.sent` and `host.vol.<id>.fill`. What a `statfs` says after a stop is dropped. The
   example mode does not call the readers.
4. **`backend/services/host-monitor-store.ts`.** A series that is recorded more rarely keeps its raw samples one of its
   intervals longer than the hour.
5. **`backend/services/host-monitor-synthetic.ts`.** Three example filesystems, one of them filling over a day, and
   traffic that fits the example cycle.
6. **`web/host-monitor-data.js`, `web/host-monitor-view.js`, `web/styles.css`.** The panels "Disk space", "Disk
   activity" and "Network" (`EXTRA_PANELS`), there while the summary carries their fields; a format for bytes per
   second and for a disk's sizes; a legend with a volume's sizes beside its share.
7. **`web/host-monitor.js`, `web/app.js`.** The Disk chip is a way into the Monitor while the summary gives
   filesystems.
8. **Documents.** `CHANGELOG.md`, `CLAUDE.md`, `docs/configuration.md` (the Disk chip), and the view's design, which
   counted seven charts.

## Decided while building

- **Once a minute is by the clock, not a minute after the read before.** Samples come a little late: with the
  latter, a row of the minutes would now and then be empty and the line would have a hole.
- **An id depends on its mount point alone.** With a hash only when two of the mounted ones clash, the id of one would
  change when the other is mounted, and its line would go on under another name. So every mount point that is more
  than small letters, digits and slashes carries the hash, and so does `/root`.
- **Of two mounts on one place the later one counts**: `statfs` answers for that one.
- **When a counter went down neither way has a rate.** It began again; the growth of the others would be a guess.
- **A read that failed does not end the measuring**: the next rate is a mean over the longer time, up to ten intervals.
- **The panel says the fullest filesystem, the legend all of them.** The header has room for one.
- **The sizes stand only beside the values of now**, never beside a moment of the past under the cursor.
- **The value now of the traffic is both ways together**; the legend has each.
- **The lines are in the server's colour with a pattern each**, because a card's colour says which card. Only from
  the fifth filesystem on do they take the next colours.
- **In a wide window the three panels are a row of their own.** Six in the column beside the cards' panels would be
  twice as high as those.
- **The panel the Disk chip asks for comes with the first answer**; the view remembers the wish until then.

## After the review

A second reader went through the change. Accepted, each with a test:

- **Ids.** The hash stands behind an underscore, so an id with one is never the plain id of another mount point; of two
  mount points whose hashes begin alike only the first is told.
- **Reads of the filesystems.** Only the newest read counts, not only those since the last stop. A hanging `statfs` is
  remembered by its device. A read carries the time of the sample that chose its minute. One that fails makes the
  filesystems unknown, and the log does not repeat the error's text. A list from the future of a clock that was set
  back does not count.
- **The mount table.** Nothing below a folder that was mounted over later is shown. The root is left out of this rule: on
  a usual system what was mounted during the start stands before it and can be reached.
- **Rates.** The counters are compared name by name and as whole numbers of 64 bits, so one that began again is noticed
  although the sum grew. A new name in the file is looked up at once. A file without an end of its last line was cut.
  A read stops at its bound. Every start has a new reader, so no rate is a mean over a stop.
- **The page.** Without the cursor the legends of the traffic come from the summary, as the headers do. The share of a
  filesystem is rounded up as `df` does.
- **The store's test** has a different figure in every minute and one minute without.

Not changed, and now among the design's limits: on a server without cards a Disk chip that became a way in stays one when
the filesystems cease to be told. The example mode's CPU, memory and load were still the machine's own in this slice; they
are example figures since [2026-12-23-host-monitor-groups.md](2026-12-23-host-monitor-groups.md), and only the toolbar's
own numbers stay the machine's.

A second look at the fixes found nothing new. It left one more limit: a device that is mounted under two of its names
counts as two filesystems. And one point stays as built: a row of the filesystems keeps the time of the sample that
asked for it, like the server's other figures of that sample, also when the clock was set back before the answer came.

## Tests

- `backend/services/host-monitor-disks.test.ts` (new): the mount table, `statfs`, ids and flows, from stand-in files, a
  stand-in `statfs` and a stand-in clock.
- `backend/services/host-monitor.test.ts`, `host-monitor-store.test.ts`, `host-monitor-synthetic.test.ts`: the summary's
  fields, the rhythm, no holes in the line for intervals of 1, 7, 25 and 60 seconds, old volumes, a late answer
  after a stop, the pause, readers that throw, the example mode, an hour of a series with one figure a minute.
- `backend/host-monitor-api.test.ts`: the new fields and series for those who may read, and for nobody else.
- `web/host-monitor-data.test.js`, `web/host-monitor-view.test.js`, `web/host-monitor.test.js`: the panels with and
  without the fields, the lines, the formats, the axis, a filesystem that comes and goes, the Disk chip.
- `tests/host-monitor-view.spec.ts`: the three panels with example data, the Disk chip, the phone sheet.

## Not verified

- **A real server.** The readers were written from the kernel's documentation of its files and tested on made-up ones;
  the first real read is to be checked by eye against `df` and `iostat`.
- The browser cases were written but not run while building, so the layout of the new panels was not seen.
- A hanging disk, only as a stand-in.

## Next

Container details (name, image, exit state) through a route the server's owner approves; alerts.
