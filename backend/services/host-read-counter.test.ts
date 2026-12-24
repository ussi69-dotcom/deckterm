import { afterEach, expect, test } from "bun:test";
import { createHostReadsLedger } from "./host-monitor-reads";
import { countHostRead, setHostReadsLedger } from "./host-read-counter";

// The way of the other parts of DeckTerm to the ledger. That each of them counts what it
// really does is tested beside each of them.

afterEach(() => setHostReadsLedger(null));

test("without a ledger there is nothing to count with, before one is set and after it is taken back", () => {
  expect(countHostRead("toolbar")).toBeNull();
  const ledger = createHostReadsLedger();
  setHostReadsLedger(ledger);
  countHostRead("toolbar")!.end("whole");
  setHostReadsLedger(null);
  expect(countHostRead("toolbar")).toBeNull();
  expect(ledger.of("toolbar")).toMatchObject({ times: 1, open: 0 });
});

test("a read is open until its end and counted once, with its outcome; one that was given up stays open", () => {
  const ledger = createHostReadsLedger();
  setHostReadsLedger(ledger);
  const read = countHostRead("list-git")!;
  expect(ledger.of("list-git")).toMatchObject({ times: 0, open: 1 });
  read.gaveUp();
  expect(ledger.of("list-git")).toMatchObject({ times: 1, failures: 1, open: 1 });
  read.end("whole");
  read.end("whole");
  expect(ledger.of("list-git")).toMatchObject({ times: 1, failures: 1, open: 0, lastOutcome: "failed" });
});

test("a read that began before the ledger was taken back ends in it", () => {
  const ledger = createHostReadsLedger();
  setHostReadsLedger(ledger);
  const read = countHostRead("process-list")!;
  setHostReadsLedger(createHostReadsLedger());
  read.end("whole");
  expect(ledger.of("process-list")).toMatchObject({ times: 1, open: 0 });
});

test("a ledger that throws never reaches the place that reads", () => {
  const broken = () => {
    throw new Error("no count");
  };
  setHostReadsLedger({ begin: broken });
  expect(countHostRead("operators")).toBeNull();
  setHostReadsLedger({ begin: () => ({ gaveUp: broken, end: broken }) });
  const read = countHostRead("operators")!;
  expect(() => read.gaveUp()).not.toThrow();
  expect(() => read.end("whole")).not.toThrow();
});
