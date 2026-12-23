# Host monitor, slice 3: who holds the cards: design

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

The driver can name a process once more after it has ended. Without a rule for that, the end of a container's engine would look
like a new holder without a name, and would be recorded as a run that lasts one list. So a process of which the process table has
nothing any more, but which it could read in the list just before, is kept under the holder it had there, for **one list only**:

- What is remembered of a list are the processes that the table could read in it. A kept process is not among them: when the driver lists
  it once more and the table still has nothing of it, it is a holder of its own with the fields "n/a". That is then a real sign:
  something dead still holds memory on a card. The memory also ends with every pause, stop and failed read.
- A holder that has processes the table can read is built from those, as always. A kept process only adds its cards and its memory to it,
  so a container that was started again shows its settings of now. There is one exception: when those processes name no engine and the
  holder had one in the list before, the engine, the model and the settings stay as they were. The engine's main process then ended before
  its workers, and the run would otherwise be recorded without its engine. It holds only for a list in which the driver still names a
  process that has ended: when the workers end one list after another, each such list hands the engine on once more, and a worker that is
  listed with no ended process beside it is a holder without an engine. The record of runs keeps the run's engine all the same (see
  "Storage" in [2026-12-22-host-monitor-runs-design.md](2026-12-22-host-monitor-runs-design.md)).
- A holder made only of kept processes keeps the facts it had in the list before, with the cards and the memory as the driver says now.
  Only its engine's port and page of figures are left out: there is no engine behind it to ask, and its port must not stand in the way of the next
  engine on that port.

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
- Per-process busy share is not reported by the driver's process list; the table shows memory.
- Engines are recognised from their command lines; one started through an unknown wrapper is
  shown by its program name.
- In a container with nested control groups, an engine whose main process sits in a group where
  the driver lists no process (and not in the container's own group) is not recognised; the
  holder then shows its program name.
- A process id that another process takes over between two reads of one list is not detected;
  the wrong facts then last until the next list.
- A read of the process table that never returns ends the refreshes; the page then says that
  who holds the cards is not known.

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
