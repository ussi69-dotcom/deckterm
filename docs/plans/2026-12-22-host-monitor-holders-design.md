# Host monitor, slice 3: who holds the cards: design

Since 29 December 2026 the table "Holders" is "Processes on the cards" on the tab Server, and a card's holder is
the head over it on Overview: see [one screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 22 December 2026. Builds on [2026-12-22-host-monitor-design.md](2026-12-22-host-monitor-design.md)
(the sampler and the toolbar's GPU group) and on
[2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md) (the Monitor with its
charts). Delivery record: `2026-12-22-host-monitor-holders.md`.

## What this is

The Monitor shows how busy each card is. It does not yet say **who** keeps it busy. On a shared GPU
server that is the next question, and today it takes a shell and three commands to answer: the
driver's process list, the process's container, the container's command line.

This slice answers it in the page, read-only: on every card's tile one line says who holds it
("vLLM · model name", "python · account", "Free"), and a short table below the tiles gives each
holder once, with its engine, model, start settings, account, container, age and the memory it
holds per card. Nothing is started, stopped or changed, and no engine is asked anything.

## What a holder is

A **holder** is whatever keeps memory on a card:

- the processes of one container, taken together, or
- one process that runs outside a container.

Several worker processes of one engine are one holder; an engine that spans two cards is one
holder with two cards. A holder keeps its identity for as long as it lives and gets a new one
when it is started again (container id; process id with its start time), so a later slice can
record runs without mixing two that reused a name or a port.

## Where the facts come from

| Fact | Source | Needs |
|---|---|---|
| Which process holds how much memory on which card | the driver's process list (`nvidia-smi --query-compute-apps`) | no right beyond the card query of slice 1 |
| The container of a process | the process's control-group path, which carries the container id | readable by any account on a host that does not hide other accounts' processes |
| The other processes of that container | the control group's process list | the same |
| Account, start time, program name, command line | the process's entries in `/proc` | the same |
| Container **name**, image, labels | the container runtime's API | NOT used: it needs rights that equal root |

So the page shows a container by the first 12 characters of its id, not by its name. Where the
host hides other accounts' processes, or a process ended between the two reads, the holder is
still listed with its cards and memory, and the fields that could not be read are "n/a".

The driver can name a process once more after it has ended. It then keeps the holder it was under: see "Added later: a process is read
once", which replaced an earlier rule that kept it for one list only.

### Engines, models and settings

The command lines of a holder's processes (for a container: of every process in its control
group, at most 64, because the process that holds the card is often a renamed worker) are matched
against a short list of known inference engines. A match gives the engine's name, the model it
was started with and the values of a **fixed list of flags** per engine: the ones that decide
how the cards are used (parallelism, context length, share of memory, data type, batch limits,
the port it listens on).

An engine is recognised only where a command line **starts** it (the program itself, or an
interpreter that runs it), never from the same words further along among another program's
arguments. A model without a flag is taken only from the one place the engine's own usage gives
it, right after the command; in any other order the model comes from its flag or is "n/a". A
model is shown only when it is a plain model id (names joined by "/", with an optional ":tag"),
or the last part of a path or of an address when that part is one; nothing behind a "?" or a
"#" is ever shown, and anything else reads "n/a".

What is never shown or stored:

- a whole command line or an argument that is not in that list (a command line can carry a key);
- anything from a process's environment (it is not even readable);
- a value longer than 96 characters, or one with control characters.

A process that matches no engine is shown by its program name alone.

## Load on the cards

The process list is a **second, rarer query** of the cards: one short run of the driver's tool
at most every 15 seconds, and never more often than the sample interval. It belongs to the same
provider as the figures, so everything that holds for the first query holds for it:

- off unless the host monitor is on; one reader for every viewer; pages never cause a query;
- the quiet switch stops it together with the figures, and "paused" still promises that nothing
  queries the cards;
- when the server stops, a run in flight is ended with it.

While paused, before the first read, after a failed read and on a host without cards, who holds
the cards is **not known**, which the page says as such; it never shows an old list as current.
An empty list is an answer of its own: the cards are free.

The example provider delivers example holders in its busy phase (two containers with engines and
one plain process), so the page, the tests and every picture work without a card.

## The page

- **Tile**: one line under Power. "Free" when nothing holds memory on the card; the holder's
  engine and model, or program and account, when one does; "2 holders" when several share the
  card; "n/a" when it is not known. "Free" needs the card's own figures to agree: a card that
  reports a gigabyte or more in use, or any busy share, while the driver names no process says
  "No process listed" (the list is read less often than the figures). The tile has little room, so
  it shows a model without what stands before its last "/"; the full name is in the table and in
  the line's tooltip. Hovering or focusing a tile highlights its holder's row.
- **Holders table** below the tiles, only while there is at least one holder: who (engine, or
  program), model, the cards with their marks and the memory held on each, account (marked when
  it is the account this server runs as), container, how long it has been running, and its
  settings as small labelled values (a column of their own on a wide window, a second line of
  the row otherwise). On a narrow window each holder is a small card instead of a row. A total
  is "n/a" when one of its cards does not report its memory, and a list that is no longer fresh
  is dimmed and says when it was read.
- The toolbar's GPU group is unchanged in this slice.

Only people who may read the host monitor get any of this (owners and administrators), through
the summary they already read; no new route.

## Limits of this slice

- No history of holders yet: the list is "now". Recording runs (who held which card from when
  to when) and marking them in the charts is the next slice.
- No container names, images or logs (see the table above), and no figures from the engines
  themselves (requests, tokens per second): both need a decision of the host's owner.
- Not tried on a card that is split into instances (MIG): how the driver lists the processes of
  such a card has not been looked at, so nothing is promised there.
- Per-process busy share is not reported by the driver's process list; the table shows memory.
- Engines are recognised from their command lines; one started through an unknown wrapper is
  shown by its program name.
- In a container with nested control groups, an engine whose main process sits in a group where
  the driver lists no process (and not in the container's own group) is not recognised; the
  holder then shows its program name.
- A process id that another process takes over between two reads of one list is not detected;
  the wrong facts then last for as long as that number is listed.
- A read of the process table that never returns ends the refreshes, also those after a pause;
  the page then says that who holds the cards is not known.

## Tests

- The process facts: fixtures of `/proc` and of control-group files in a temporary folder
  (container and plain process, a process that vanished, unreadable entries, a renamed worker
  whose engine is found through its container, flags inside and outside the list, an over-long
  value). No test reads the real process table for another account's processes.
- The reader: a stand-in for the driver's tool (rows for several cards, no rows, a failure, a
  run that hangs, stop during a run). The real tool is never run by a test.
- The service and the route: holders in the summary, "not known" in each of its cases, nothing
  after the quiet switch, who may read it.
- The page: tile lines and the table on a stand-in page, and in a browser with fixed answers.

## Added later: a process is read once

At first every list read the files of every listed process again. Now a process is read when the driver **first** lists it, and the
lists after that open no file for it: nothing under `/proc`, no control group, no account file, no network table. What changes from
list to list, the cards and the memory on each, is in the driver's list itself.

- A process is known by its number and its start time. One that leaves the list is forgotten.
- A new process of a container that is known already is read together with those processes of the container that were not read yet
  (at most 64). When they name an engine, it replaces the one before, so a container that was started again shows its settings of now.
  When they name none, the container keeps the engine it had.
  When a number that was read before is read anew and both start times are known and differ, the earlier process no
  longer counts for the container's start.
- After a pause, a failed list or a restart of the card reader, lists may have been missed. Then one file is read for each listed process
  that is known, for its start time. The same start time: what was known stays. Another one, or none: it is a new process and is read as one.
- What the first read could not tell stays "n/a" for as long as the process is listed: the container (the process is then a holder of its
  own), the start time, the engine, the model, the account, the engine's port. It is not asked again, also not when an engine stops.
  An answer that comes after the time limit of the list still counts as the first read.
- One exception: a process whose start time could not be read cannot be told from another one. It counts as new at the next check of the
  start times and is read again then. Such a check comes at most once per list, and a list that the driver fails opens nothing.
- A known process opens no file in a list that contains a new one either. A new process outside a container whose parent is known, with the
  same account, takes the engine and its port from what is known of the parent, and the search for port forwarders leaves the known processes out.
  A known parent inside a container hands on nothing, because its container's engine may be another account's.
- What is known is kept in the server's memory, by process, and is handed from one list to the next. It ends with the server. Nothing
  of it is written to the history file beyond what the record of runs has always kept.

These limits come with this rule:

- **A process that is dead but still listed by the driver keeps its holder, its engine and its port** for as long as it is listed, or until
  the start times are read again (after a pause, a failed list, or when the card reader was started again); it is then a holder of its own
  without an engine. Until then its run goes on, so the run's end, its busy share and its energy include the dead time. Before, such a
  process was kept for one list and then shown as something unknown that holds memory; that sign is lost. Its engine's page is still asked
  for, and another engine on the same port is not asked meanwhile.
- **A container keeps its engine and its port while one of its known processes stays listed**, also after the engine itself has ended. So the
  watch's rule that three lists without an engine end a concern can fire only once the holder has left the list or its processes were
  read anew ([the watch's design](2026-12-23-host-monitor-watch-design.md)).
- **A second engine started beside a living one in the same container takes over the holder's engine, model and settings** when it is read.
  Before, the oldest engine won.
- **A listed process beyond the 64th of a container gets no facts**, and counts as new after every pause or failed list.
- **A process number that another process gets between two lists is not noticed**: the new process is shown with the facts of the old one
  until the number leaves the list, or until the start times are read again.
- **When the first read fails, a long run has no engine and no model to its end**, unless the start time was missed too and a check has
  the process read again.

Known limits, left as they are:

- A container that is started again while a process of the instance before is still listed keeps that instance's engine,
  model and port, unless a new process names an engine, until none of its known processes is listed any more.
- A control group that cannot be read counts as an empty one, so a living process of it can lose its account and program
  for that holder.
- The control groups a holder ever had are all opened again when a new process of it appears.
- With a read of `/proc` that never returns, each pause and resume leaves one small waiting step, which ends with the
  server.

## The server's cards under each holder's row

A model that is spread over several cards was told by a column of small card names, and how much of the server it has had
to be counted. The row now says "4 of 4", and under it stand all cards of the server side by side over the whole width.
A card that this holder has shows how busy it is, the holder's memory on it and its power draw; the others keep their
place, dim, with who has them or "Free". So the cards stand in the same order in every row, and two models on two cards
each show at a glance which has which.

- Busy and power are the whole card's; the memory is this holder's. A card with two holders says "Shared with ...".
- A figure that is not reported is "n/a", never 0, and a card that is in no reading is never called free.
- Every place opens the card's detail, as the small names did. Nothing new is read for it: the figures are the summary's.
- On a narrow page the places stand two beside each other.
