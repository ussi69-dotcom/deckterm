# Host monitor, slice 13: the server's health (delivery record)

Design: [2026-12-23-host-monitor-health-design.md](2026-12-23-host-monitor-health-design.md).

## What was built: the server

1. **`backend/services/host-monitor-health.ts`** (new). `createHostHealthReader` reads temperatures, software arrays, memory errors
   and pressure below a root folder. Every file has its own limit of 2 seconds. It keeps the totals of the pressure and the
   numbers of the devices between two reads.
2. **`backend/services/host-monitor-types.ts`.** `HostHealth`, `HostTemperature` and `HostArray`, `health` in the summary, five kinds of
   concern, and `array` and `sensor` in a concern's subject.
3. **`backend/services/host-monitor.ts`.** The health is read every 30 seconds with the sampler; no new timer. What a read brings
   after a stop is dropped. The history gets the eight series `health.*`.
4. **`backend/services/host-monitor-watch.ts`, `backend/services/host-monitor-store.ts`.** The five rules, and the subjects of their rows. The
   last count of corrected errors, the time it last grew, and the time of the concern's first growth with the count before it are one
   value beside the events (`memoryErrorsCorrected`).
5. **`backend/services/host-monitor-synthetic.ts`.** An example health that fits the example cards' cycle.
6. **`backend/settings-check.ts`, `backend/server.ts`.** `DECKTERM_HOST_MONITOR_HEALTH` is a checked choice, `auto` by default.
7. **Documents.** `CLAUDE.md`, `docs/configuration.md`, `.env.example`.

## Decided while building

- **What the system does not have is not incomplete.** Only a part that could not be listed or read as a whole is, and what the
  bounds leave out. A sensor that only refuses its temperature is listed without a figure, and the answer stays whole.
- **The class of a device goes before the name of its chip** when it says "network card": a chip need not be called like its driver.
  A device that was seen as one stays one, so its id does not change when that file does not come once.
- **The container of a firmware RAID and an md device without anything set up on it are no arrays.** Whether an inactive one runs
  is not known when it cannot be told whether it is a container.
- **A device keeps its number, and its id is made of the chip's own name and its device.** So it does not depend on another chip of
  the same device; only two chips with the same name on one device get a running number. Numbered by their place in each list,
  "Network card 2" would become the first one when that one is gone. The number is only in the name: with it in the id, another card could take
  over a concern after a start.
- **A chip whose class is there and cannot be read is left out** until its kind is known, whether the read hangs or fails at once: by
  its name alone it might be told as another kind first, with another id. Without a class file the name decides.
- **Reads that hang are remembered for the process**, so that a stop and a start do not open the same file again.
- **Limits that cannot be true are none.** Some NVMe devices report a maximum of more than 65,000 °C where they have none, other
  chips a critical temperature of about 20 °C.
- **A sensor's concern ends with the third read in a row under the edge**, so that a sensor that swings about it is one event, or with
  the first at least 7 degrees under the limit, so that one that is clearly cool is not told as hot.
- **A device that hangs is asked for one file only.** Each file that hangs takes a worker of the server's own.
- **Ten reads that say nothing end a concern as unseen**, as for a filesystem that is not in the answers.
- **An array that did not run and runs again ends its concern only when none is known to be missing**, or when its level can miss none.
  While an array is listed and that is not known, the concern holds, however long.
- **The hour of the corrected errors is kept over a restart**; without that every restart would begin it anew. The count is written
  before its concern, and a start that finds only the growth begins the concern with its figure. Once a concern
  is closed its growth is forgotten, so that no start begins it again. A start that finds a concern open which that value
  says is over closes it as unseen.
- **The lines of the temperatures have no limit**: the hottest sensor may be another one at every read, with another limit.
- **In the service the option is off unless it is given**; the setting's default `auto` is applied where the server reads it. So no
  test reads the machine by leaving it out.

## Checked

The service tests of the monitor, the routes, the stop of a real child server, both type checks and the census of test files.
Not tried on a real machine: every test used folders of its own.

## The page

What was built:

- **The panel "Server health"** (`web/host-monitor-view.js`), behind the panels of the disks and the network and before
  "Who uses the server". From top to bottom: a sentence per software array and one for the memory's errors, the table
  "Temperatures" (now, the limit, how far it is), and two charts, "Temperatures" and "Pressure", side by side and below
  720 px one under the other. It is there only while the summary carries `health`; without it none of its lines is asked for.
- **Its texts and figures** are pure functions in `web/host-monitor-data.js`: `healthFacts`, `sensorRows` and
  `HEALTH_PANELS`, beside the panels that were there.
- **Five more kinds of concern** have their sentences for the first line and for "Events". On the first line the sentence of
  every kind the page knows is a button that leads to its part, with the outline of a toolbar figure's jump and the
  keyboard's focus. A kind the page does not know reads "Something else needs a look" and leads nowhere.

Decisions:

- **Each kind names its part** in `CONCERN_TEXTS` (`panel`): the five new ones this panel; a hot card, a card that is gone and
  a silent reader the cards' tiles; a full filesystem "Disk space"; low memory "Server memory"; an engine that waits
  "Holders". Where the part is not there or is hidden, the sentence is plain text. The keyboard goes to the button of a
  chart's panel, and to the tiles, the holders and this panel themselves. When the tiles or the holders are
  hidden while the keyboard is in them, it goes on to the first chart there is.
- **"In order" is said only of an array known to run with all its devices.** One that runs without a known count of missing
  devices is "running": RAID 0 and linear can miss none and read "RAID 0, 4 devices, running"; at another level the count
  that is not known stays "n/a of 2 devices". One that does not run is "not running" whatever the count is, and the state is
  "n/a" only where it is not known whether it runs.
- **A share of the way is rounded down from the share itself**: 0.99997 reads "99 %", and only 1 reads "100 %".
- **Every line of the two charts has a colour of its own** from the cards' set and keeps its dash as a second sign; the legend
  shows both. A line's look goes by its place among all lines its chart can have, so a kind of sensor keeps it when
  another one comes or goes.
- **A row is marked by the rule of the concern**: at most 5 °C under its limit, by the figures the summary carries and their
  distance rounded to a hundredth of a degree, as the server rounds it, with a sign, strong text and the word "close"; at or past it the row says
  "reached". The rest is rounded up to whole degrees.
- **The first line says that a sensor "is close to its limit" only while its row is marked.** The concern can hold for up to two
  reads longer; the sentence is then "CPU 1 was close to its limit: 87 °C at most, now 84 °C", without the part that is not
  known. So it is, without "now", for a sensor that is not in the present answer. "Events" says the same of a concern that still
  holds; its sentence for one that is over is "was close to its limit: up to 87 °C".
- **All three kinds of temperatures and all five of pressure are asked for while the panel is there**, whichever sensors there are
  now, so a device that is gone still has its line in the range. A line the answer brings without any value is left out of
  the chart and its legend. Chips of no known kind are in the table and in no chart, as they have no series.
- **The pressure axis ends at 10 % at least and at 100 % at most**: a fraction of a percent does not fill the chart. Below ten a
  figure has one decimal, and a trace reads "under 0.1%".
- **An unknown part**: arrays or memory errors that are null read "n/a"; no array at all is not mentioned; a reading marked
  `incomplete` adds "Not everything could be read.". Without any sensor the table is not there. Without pressure its chart stays,
  with "n/a".
- **The history is asked for again** as soon as a summary brings lines the last request did not have, whatever the range, as it
  was for "Who uses the server".
- **An array's sentence names its full number of devices only from the reading of now**: the concern does not carry it, so past
  events say "ran without 1 of its devices".

Tests: every function above, the drawing on the stand-in page (order, rows that stay, enlarging, coming and going, the button and
the focus), the style sheet's rules for the jump and the narrow layout, and four browser cases with fixed answers (the panel, a
degraded array and the way to it, no health field, a phone), and one for the way from a hot card's sentence to the cards. The
browser cases were written and not run by their author.
