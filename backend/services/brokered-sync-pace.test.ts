import { describe, expect, test } from "bun:test";
import {
  BROKERED_SYNC_MIN_INTERVAL_MS,
  BROKERED_SYNC_REFRESH_MS,
  newBrokeredSyncPace,
  shouldAskBrokeredPane,
} from "./brokered-sync-pace";

const T0 = 1_000_000;

describe("shouldAskBrokeredPane", () => {
  test("the intervals are 10 s and 60 s", () => {
    expect(BROKERED_SYNC_MIN_INTERVAL_MS).toBe(10_000);
    expect(BROKERED_SYNC_REFRESH_MS).toBe(60_000);
  });

  test("the first sync of a handle always asks", () => {
    expect(shouldAskBrokeredPane(newBrokeredSyncPace(), { now: T0, outputSeq: 0 })).toBe(true);
    expect(shouldAskBrokeredPane(newBrokeredSyncPace(), { now: 0, outputSeq: 7 })).toBe(true);
  });

  test("never twice within 10 s, even with new output", () => {
    const pace = { lastAskedAt: T0, lastUsableOutputSeq: 3 };
    expect(shouldAskBrokeredPane(pace, { now: T0 + 9_999, outputSeq: 9 })).toBe(false);
    expect(shouldAskBrokeredPane(pace, { now: T0 + 10_000, outputSeq: 9 })).toBe(true);
  });

  test("no new output since the last usable answer: only the 60 s refresh asks", () => {
    const pace = { lastAskedAt: T0, lastUsableOutputSeq: 3 };
    expect(shouldAskBrokeredPane(pace, { now: T0 + 10_000, outputSeq: 3 })).toBe(false);
    expect(shouldAskBrokeredPane(pace, { now: T0 + 59_999, outputSeq: 3 })).toBe(false);
    expect(shouldAskBrokeredPane(pace, { now: T0 + 60_000, outputSeq: 3 })).toBe(true);
  });

  test("no usable answer yet: asks again every 10 s", () => {
    const pace = { lastAskedAt: T0, lastUsableOutputSeq: null };
    expect(shouldAskBrokeredPane(pace, { now: T0 + 9_000, outputSeq: 0 })).toBe(false);
    expect(shouldAskBrokeredPane(pace, { now: T0 + 10_000, outputSeq: 0 })).toBe(true);
  });

  test("the intervals can be given", () => {
    const pace = { lastAskedAt: T0, lastUsableOutputSeq: 1 };
    const fast = { minIntervalMs: 100, refreshMs: 500 };
    expect(shouldAskBrokeredPane(pace, { now: T0 + 99, outputSeq: 2 }, fast)).toBe(false);
    expect(shouldAskBrokeredPane(pace, { now: T0 + 100, outputSeq: 2 }, fast)).toBe(true);
    expect(shouldAskBrokeredPane(pace, { now: T0 + 100, outputSeq: 1 }, fast)).toBe(false);
    expect(shouldAskBrokeredPane(pace, { now: T0 + 500, outputSeq: 1 }, fast)).toBe(true);
  });
});
