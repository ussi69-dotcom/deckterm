# Host monitor, slice 19: who has reserved the cards (delivery record)

Design: [2026-12-26-host-monitor-slot-design.md](2026-12-26-host-monitor-slot-design.md).

**State of this record: built, reviewed once by an outside reader, repaired and run.** "Tests" says what was run, "Not
verified" what is still to be seen on a real server.

## What was built

With `DECKTERM_HOST_MONITOR_SLOT_FILE` set, the Monitor reads one small file every 15 seconds and says who has reserved the
cards, for what and until when. It is display only.

1. **The setting** (`backend/settings-check.ts`): one file by its absolute path; its value is never shown.
2. **The parser and the read** (`backend/services/host-monitor-slot.ts`, new): the keys `who`, `job`, `since`, `until`
   and `cards`; the safe read and the cleaning of foreign words come from the reader of run records.
3. **The monitor** (`backend/services/host-monitor.ts`): the read on the timer that is there already, the kind `slot` in
   the ledger of reads, the end by a pause from the host, and the field `slot` of `GET /api/host/summary`.
4. **The example** (`backend/services/host-monitor-synthetic.ts`): a reservation beside the example cards.
5. **The page** (`web/host-monitor-slot.js` for the words, `web/host-monitor-view-slot.js` for the part, both new): the
   part "Reserved" on the tabs Overview and Measuring, before their other parts.

## Decided while building

- **What cannot be read is "not known", never "nobody" and never "free".** Only a clear "it is not there", with its folder
  there, says that nobody has reserved the cards.
- **A file without any of the keys is a reservation all the same.** That the file is there is the agreement.
- **A list of cards with a gap or a foreign part is not said at all.** Half a list would name the wrong cards.
- **The end of a reservation is said and not judged.** Once it is past, the part says "was to end at", and the cards count as
  reserved until the file has gone.

## Reviews

One outside review of the whole change: ten findings, two repaired (a line also ends by the rarer line signs of Unicode; a
list such as "0,,2" is no list), eight rejected with a reason.

## Tests

At the last commit before this record, on top of 1.0.0-rc.21 and the repairs of the services' control:

- The whole gate: 10,208 passed, 11 skipped, 0 failed. Type checks of `backend/` and `scripts/`, and the asset check: clean.
- The whole browser suite against an instance with example data and the tmux back end: 496 passed, 15 skipped, 2 did not run,
  3 failed. The three (`e2e-guard.spec.ts:53`, `file-data-loss.spec.ts:175`, `ide-search.spec.ts:46`) fail on that machine
  without this change too: two by the machine's folder and port, one by the order of two files.
- The first run of the gate's named files had one failure: a test of the page's order of parts did not know the new part. The
  test was changed, not the page.
- Both tabs were looked at in pictures with the example reservation.

## Not verified

- The read of a real slot file on a server where a measurement takes and frees the cards.
- The end of this read by a real pause from the host.
