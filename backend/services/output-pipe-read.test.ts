import { expect, test } from "bun:test";
import {
  PIPE_READ_AFTER_OUTPUT_MS,
  createOutputPipeReadScheduler,
} from "./output-pipe-read";

function harness(read: (term: { id: string }) => void | Promise<void>) {
  const timers = new Map<number, () => void>();
  let nextId = 1;
  const delays: number[] = [];
  const scheduler = createOutputPipeReadScheduler<{ id: string }>({
    read,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, fn);
      delays.push(ms);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      timers.delete(timer as unknown as number);
    },
  });
  const fireAll = async () => {
    const due = [...timers.entries()];
    timers.clear();
    for (const [, fn] of due) fn();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { scheduler, timers, delays, fireAll };
}

test("a burst of output gives one pipe read, 200 ms after the first output", async () => {
  const reads: string[] = [];
  const h = harness((term) => {
    reads.push(term.id);
  });
  const term = { id: "a" };
  for (let i = 0; i < 20; i++) h.scheduler.schedule(term);
  expect(h.timers.size).toBe(1);
  expect(h.delays).toEqual([PIPE_READ_AFTER_OUTPUT_MS]);
  expect(PIPE_READ_AFTER_OUTPUT_MS).toBe(200);
  await h.fireAll();
  expect(reads).toEqual(["a"]);
  // Output after the read schedules the next one.
  h.scheduler.schedule(term);
  await h.fireAll();
  expect(reads).toEqual(["a", "a"]);
});

test("terminals are read independently", async () => {
  const reads: string[] = [];
  const h = harness((term) => {
    reads.push(term.id);
  });
  h.scheduler.schedule({ id: "a" });
  h.scheduler.schedule({ id: "b" });
  expect(h.scheduler.pendingCount()).toBe(2);
  await h.fireAll();
  expect(reads.sort()).toEqual(["a", "b"]);
});

test("a terminal that is gone is not read", async () => {
  const reads: string[] = [];
  const h = harness((term) => {
    reads.push(term.id);
  });
  const term = { id: "a" };
  h.scheduler.schedule(term);
  h.scheduler.cancel(term);
  expect(h.scheduler.pendingCount()).toBe(0);
  await h.fireAll();
  expect(reads).toEqual([]);
});

test("a failing read is swallowed and the next output still reads", async () => {
  let calls = 0;
  const h = harness(async () => {
    calls += 1;
    throw new Error("pipe log gone");
  });
  const term = { id: "a" };
  h.scheduler.schedule(term);
  await h.fireAll();
  h.scheduler.schedule(term);
  await h.fireAll();
  expect(calls).toBe(2);
});
