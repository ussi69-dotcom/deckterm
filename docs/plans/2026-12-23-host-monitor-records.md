# Host monitor, slice 14: a run's own record (delivery record)

Design: [2026-12-23-host-monitor-records-design.md](2026-12-23-host-monitor-records-design.md).

## What was built: the server

1. **`backend/services/host-monitor-records.ts`** (new). `createRunRecordsReader` reads the `run.json` files below a folder, pass by pass,
   and finds the record that names a run's container.
2. **`backend/services/host-monitor-types.ts`.** `HostRunRecord` and `HostRunRecordsState`, `records` in `HostRuns` and `record` in
   `HostRunAnswer`.
3. **`backend/services/host-monitor.ts`.** The reader is made at a start when a folder is named, driven with the sampler and ended by a
   pause and a stop. `runs` joins the records into its answer.
4. **`backend/services/host-monitor-runs.ts`.** Only a type: what the record of runs answers has no field of a harness's record.
5. **`backend/services/host-monitor-synthetic.ts`.** Example records for the runs of the first example engine.
6. **`backend/settings-check.ts`, `backend/server.ts`.** `DECKTERM_HOST_MONITOR_RUN_RECORDS` is a checked setting of a new kind, a folder.
7. **`backend/services/host-monitor-holders.ts`, `host-monitor-nvidia.ts`.** A repair of its own: a process that the driver still lists and
   the process table no longer has stays with the holder it was under in the list before.
8. **Documents.** `CLAUDE.md`, `docs/configuration.md`, `.env.example`, the design of the holders.

## Decided while building

- **The pause ends a pass** that goes on, not only the next ones, so nothing of the folder is read once the switch is asked for, except a read that is under way.
- **What cannot be read stays as it was known.** A file the harness is just writing would otherwise lose its label for a minute. The named
  folder is the exception: without it there is nothing.
- **A pass over a folder that is missing counts as a pass**: `readAtS` moves on. Null would read as "not looked yet" for ever.
- **A link is no failure.** It is skipped by rule, and `incomplete` stays false.
- **The folders of finished records count towards the 4,000**, or the bound would move with every pass.
- **The time of change is the system's own (`ctime`)**: a file with an older date that is moved into place is noticed too.
- **The start of a record falls back to its end** where only that is given; a record without either comes last.
- **A holder's facts are taken over whole**, also when other processes of the container can still be read: in that moment the engine is
  ending, and what can be read is already less than what was known.
- **A list of holders that failed leaves no memory** for the next one: the list before is then not known.

Tests: `host-monitor-records.test.ts` (the reader and the join, on folders of its own), new cases in the tests of the service, the
example, the settings, the graceful stop, the route, the holders and the card reader.
