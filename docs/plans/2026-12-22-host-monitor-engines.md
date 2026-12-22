# Host monitor, slice 6: the engines' own figures (delivery record)

Design: [2026-12-22-host-monitor-engines-design.md](2026-12-22-host-monitor-engines-design.md). Built on
`feature/host-monitor-engines`, on top of what a run used
([2026-12-22-host-monitor-run-usage.md](2026-12-22-host-monitor-run-usage.md)).

## What was built

1. **`backend/services/host-monitor-engines.ts`** (new). Three parts that are tested apart: `parsePage` takes the
   wanted numbers out of a page of figures in either form of the text format, by a table of names per engine (vLLM,
   SGLang); `figuresOf` makes figures of two reads (per-series differences added up, no rate over a restart, no
   mean time to first token without a request); the reader asks each engine's page once after a list of holders:
   one `GET /metrics` on the local address, no key, no proxy, no redirect, 2 seconds, 2 MiB, at most 8 at once,
   abandoned by a stop and after 10 seconds for the whole round. A page is worked out once per port and told to each
   holder on it; the read before is the page's too, and counts only while the same holders are on the port.
2. **`backend/services/host-monitor-holders.ts`.** Where engines are read, a holder says its engine's port on this
   server (`enginePort`): the engine's own port (its `--port`, else its default) when its process shares the
   server's network, else the host port of the runtime's port forwarder for the address and port of the engine's
   own network. All of it from the process table; nothing is read for it where engines are not read. An SGLang
   without `--enable-metrics` has no page and so no port.
3. **`backend/services/host-monitor.ts`.** The setting `engines` (`off` or `auto`); the pages are read only with
   `auto` on the real card reader, right after a list of holders, never while the quiet switch is on. The summary
   carries `engines`; each round goes into the history as `engine.<port>.out`, `.in`, `.running`, `.waiting`,
   `.first`, `.cache`, once per port. Figures of a holder that is not in the newest list are neither told nor
   recorded. `hostRunUsage` adds the mean of the rates of a run's engine.
4. **`backend/services/host-monitor-store.ts`, `host-monitor-runs.ts`.** A series that is recorded more rarely
   than the others is weighted and drawn by its own interval. The record of runs takes each round's count of written
   tokens (`tokensOutTotal`) for the open runs and writes it with a run's end. A run's row keeps `enginePort`,
   `tokensOut`, `tokensOutAtS` (when the count was last read) and `tokensOutPerS`; rows from before them read as
   "not known".
5. **`backend/services/host-monitor-synthetic.ts`.** Example figures for the example engine that would be read,
   following its load curve, with a count of tokens that grows with them; none for the example llama.cpp holder. The example provider never sends a request.
6. **`backend/settings-check.ts`, `backend/server.ts`.** `DECKTERM_HOST_MONITOR_ENGINES` is a checked choice
   (`off`, `auto`): another value is a configuration problem and the server does not start.
7. **`web/host-monitor-data.js`, `web/host-monitor-view.js`, `web/styles.css`.** A line under a holder's row
   (requests running and waiting, tokens per second out and in, first token, cache), a "Tokens per second" panel
   with a line per engine port, named after who was on the port in the range, and for an ended run its tokens, its
   mean tokens per second and its tokens per watt-hour ("at least", and no tokens per watt-hour, when the engine may
   have written more). A run whose end nobody saw shows its energy with "at least" as well. A server that does not send the fields gets the page as it
   was.

## Decided while building

- **The port of an engine's page is not its port setting.** A container's port setting is a port of the
  container's own network, and an engine started without one listens on its default. The first version read the
  setting and would have asked nobody, or somebody else. The port on the server now comes from the process table:
  the network addresses of the engine's process against the monitor's own, and the forwarder's command line.
- **A default port only when nothing else can have set it**: not with a settings file (`--config`) and no
  `--port`, not with a socket file in place of a port.
- **A command line that was cut names no port at all**, also when one stands before the cut: a later one, or a socket
  file, may stand behind it. A port forwarder whose command line was cut is none, for the same reason.
- **Holders are put together by port before anyone asks which engine is read**: otherwise an engine that must not be
  read could be asked because another one names the same port.
- **A run's tokens are the engine's own count, not the mean rate times the covered time.** The first version worked
  them out from the history and lost what was written between a first read, a failed read or a last read and the
  run's end. A count that goes down means the engine was started again: what was counted before is added. That sum is
  kept in memory only; after a restart of the server the engine's page tells its count again.
- **A run is told its count and its cards' figures at the same moment**, at most once a minute while it goes on, so
  that its tokens per watt-hour are never made of two different times.
- **When the history cannot be read a run has no usage at all**, also when its count is known.
- **Several reporters of one series: the highest counts**, and one that is no number makes the series unknown.
- **A number is read without a pattern**: the pattern of the first version took 16 seconds for one page of long
  lines.
- **A forwarder is a process of the system account** with that name; anyone can take the name.
- **A run keeps its last known port** when a later list has none.
- **"Two lists" is told by the server.** The runs' answer says how far apart the lists of holders are, so that
  "at least" in front of a run's tokens does not hang on a fixed number of seconds.
- **No default port for an engine whose default differs between its versions.** Such an engine without a
  `--port` is on a port nobody knows.
- **llama.cpp is never read**: a read of its page resets two of its figures for the next reader.
- **The KV-cache of several engines behind one page is the fullest**, not a sum.
- **The engines' setting is separate from the monitor's** and a typo in it stops the start: on a server where
  engines are measured nobody should find out later that they were, or were not, read.
- **One line per port in the chart**, not per run: ports are few and stay, runs come and go.

## Tests

- `backend/services/host-monitor-engines.test.ts`: the parser on constructed pages of both engines and both forms;
  the arithmetic; the reader against a stand-in page server (the request's exact shape, the limits, a redirect,
  never two at once, never after a stop, never for an engine outside the table or without a port on the server, never
  on a port that an engine outside the table shares; the end of a round; two holders on one page; a page of long
  numbers within half a second; thousands of rounds that leave nothing behind).
- `backend/services/host-monitor-holders.test.ts`: the engine's own port from the command line (flag, default,
  settings file, socket file, a cut line) and its port on the server from stand-in process tables (the server's
  network, a container with one, two, no or a foreign forwarder, a forwarder with a cut line, a network that cannot be
  read, nothing read where it is not asked for); SGLang with and without its metrics switch.
- `backend/services/host-monitor.test.ts`, `host-monitor-store.test.ts`, `host-monitor-runs.test.ts`,
  `host-monitor-synthetic.test.ts`: off by default, no request with the example provider or while paused, the
  series recorded once per port, a holder that went during a round, a start in a pause (and that the same start
  without it does ask), a run's tokens (the newest count, a restart of the engine, a restart of the server) and port,
  old rows.
- `backend/settings-check.test.ts`: the setting's values.
- `web/host-monitor-data.test.js`, `web/host-monitor-view.test.js`, `tests/host-monitor-view.spec.ts`: the
  holder's line, the panel and its names, one rate per port in its sum, a run's figures, "at least", "n/a", an older
  server.

## Not verified

- **A real page.** The names and forms were written from the engines' source code; no page of a running engine was
  read. The first real read is to be checked by eye against what the engine's own page shows.
- **The port on the server** was checked read-only against one real container with a published port; other
  layouts (several containers, the host's network, a runtime without the forwarder) only in stand-in folders.
- SGLang's pipeline-parallel mode, which is refused.

## Next

Container details (name, image, exit state) through a route the server's owner approves; alerts.
