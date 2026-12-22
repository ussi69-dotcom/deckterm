# Host monitor, slice 1: sampler, history, routes and the GPU group in the toolbar (delivery record)

Design: [2026-12-22-host-monitor-design.md](2026-12-22-host-monitor-design.md). Built on `feature/host-monitor`.

## What was built

1. **`backend/services/host-monitor-types.ts`.** The shapes the parts share: a card reading, the server's own
   figures, the provider interface, the summary the strip reads and the aligned columns of a history answer.
2. **`backend/services/host-monitor-synthetic.ts`.** Four example cards whose figures are a fixed function of time
   (idle, a model loads, serving, cooling down, in a 20-minute cycle). For development, tests and pictures.
3. **`backend/services/host-monitor-nvidia.ts`.** The card reader: one long-lived `nvidia-smi` in its repeat mode,
   a fixed path, arguments as a list, a reduced environment. A field-by-field parser (`[N/A]` reads as null), samples
   delivered when the cards' lines stop for a moment, a restart with a growing pause, and a fallback for a driver
   that does not know the slow-down temperature field.
4. **`backend/services/host-monitor-store.ts`.** The history: one hour of raw samples in memory, minutes for 48 hours
   and quarters for 30 days in `host-monitor.sqlite` in the state folder, at most 256 series, aligned answers of
   at most 720 steps, pruning in batches.
5. **`backend/services/host-monitor.ts`.** The service: off, auto or synthetic; one sampler for every viewer; the
   quiet switch, which stops the reader's process and survives a restart; the last known cards are remembered so
   that a paused monitor still names them; a stop that hangs shows as "still stopping".
6. **`backend/server.ts`, `backend/settings-check.ts`.** `GET /api/host/summary`, `GET /api/host/history`,
   `POST /api/host/quiet` behind the Setup decision; the monitor starts with the server and its reader ends with
   it; a new setting kind, "choice", with `DECKTERM_HOST_MONITOR`, and `DECKTERM_HOST_MONITOR_INTERVAL_MS`.
7. **`web/host-monitor-format.js`, `web/host-monitor.js`, `web/index.html`, `web/styles.css`, `web/app.js`.** The
   GPU group beside the load chips: busy share with one bar per card, memory held, the hottest card, power. It
   polls every 10 seconds while the page is visible, ends for good when the server says the monitor is off or
   not for this person, and takes no room then.
8. **Documents.** `docs/configuration.md` ("Host monitor"), the checked-settings table of the operations guide,
   `.env.example`, `CHANGELOG.md`.

## Tests

- `backend/services/host-monitor-synthetic.test.ts`, `-nvidia.test.ts`, `-store.test.ts`, `host-monitor.test.ts`:
  the providers, the parser, the tiers and the service, with injected clocks, timers and a stand-in for the
  reader's process. The real `nvidia-smi` is never run by a test.
- `backend/host-monitor-api.test.ts`: who may read and who may not, the audit rows, the quiet switch, the query
  checks, a development instance, a switch whose reader does not stop in time.
- `backend/settings-check.test.ts`: the choice kind and the interval's bounds.
- `web/host-monitor-format.test.js`, `web/host-monitor.test.js`: wording, levels, "n/a" for a figure that is not
  reported, polling, the end for good, drawing on a small stand-in for the page.
- `tests/host-monitor-strip.spec.ts` (browser, the development instance, fixed answers): the group and its bars,
  the paused state, a refusal and a monitor that is off.

## Not verified

- The card reader against real cards over hours: whether the tool sends each sample through a pipe at once, and
  what the reader costs beside a running workload.
- The toolbar's look on a touch tablet and with many workspace tabs open.

## Next

Slice 2: the Monitor window (a sheet on phones) with one detail view per figure and charts over a chosen range;
the figures in the strip open it.
