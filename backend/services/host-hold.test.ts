import { expect, test } from "bun:test";
import { HOST_HELD_KINDS, createHostHold, type HostHeldKind } from "./host-hold";

// The hold alone: every read here is a promise of the test's own. That the places which use
// it read nothing while held is tested beside each of them.

const notHeld = (): never => {
  throw new Error("answered as if it were held");
};
const notRead = (): never => {
  throw new Error("it was read");
};

test("without a hold it is read, and the answer is that of the read", async () => {
  const hold = createHostHold();
  expect(hold.why()).toBeNull();
  expect(await hold.run("toolbar", async () => 7, notHeld)).toBe(7);
});

test("while held nothing is read, for each of the three reasons, and the answer is the other one", async () => {
  const hold = createHostHold();
  for (const why of ["first-look", "unchecked", "host"] as const) {
    hold.set(why);
    expect(hold.why()).toBe(why);
    expect(await hold.run<string>("toolbar", notRead, () => "known before")).toBe("known before");
    expect(await hold.run<string>("list-git", notRead, async () => "looked up")).toBe("looked up");
    // Nothing has begun, so nothing is waited for.
    expect(hold.open()).toEqual([]);
  }
  hold.set(null);
  expect(await hold.run("toolbar", async () => "read", () => "known before")).toBe("read");
});

test("an answer for a held request that throws is a refusal, and no read", async () => {
  const hold = createHostHold();
  hold.set("host");
  const refused = hold.run<string[]>("operators", notRead, () => {
    throw new Error("held");
  });
  await expect(refused).rejects.toThrow("held");
});

test("the read begins in the same turn, before the caller has its promise", async () => {
  const hold = createHostHold();
  const steps: string[] = [];
  const running = hold.run(
    "process-list",
    () => {
      steps.push("read");
      return Promise.resolve(1);
    },
    notHeld,
  );
  steps.push("returned");
  // Nothing was awaited so far. A hold that is set now comes too late for this read.
  expect(steps).toEqual(["read", "returned"]);
  expect(hold.open()).toEqual(["process-list"]);
  hold.set("host");
  expect(await running).toBe(1);
  expect(steps).toEqual(["read", "returned"]);
});

test("one that began before the hold is finished as a whole, and is open until then", async () => {
  const hold = createHostHold();
  const answer = Promise.withResolvers<string>();
  const running = hold.run("operators", () => answer.promise, notHeld);
  hold.set("host");
  expect(hold.open()).toEqual(["operators"]);
  // A second one of the kind is held, and leaves the first one open.
  expect(await hold.run<string>("operators", notRead, () => "known before")).toBe("known before");
  expect(hold.open()).toEqual(["operators"]);
  answer.resolve("all of it");
  expect(await running).toBe("all of it");
  expect(hold.open()).toEqual([]);
});

test("one that fails is not open any more, and its failure reaches the caller; also one that throws at once", async () => {
  const hold = createHostHold();
  const answer = Promise.withResolvers<string>();
  const running = hold.run("list-git", () => answer.promise, notHeld);
  hold.set("host");
  expect(hold.open()).toEqual(["list-git"]);
  answer.reject(new Error("no answer"));
  await expect(running).rejects.toThrow("no answer");
  expect(hold.open()).toEqual([]);

  hold.set(null);
  await expect(hold.run<string>("list-git", notRead, notHeld)).rejects.toThrow("it was read");
  expect(hold.open()).toEqual([]);
});

test("what is open is told in one order, each kind once, until the last of it is back", async () => {
  const hold = createHostHold();
  const begin = (kind: HostHeldKind) => {
    const answer = Promise.withResolvers<void>();
    const running = hold.run(kind, () => answer.promise, notHeld);
    return async () => {
      answer.resolve();
      await running;
    };
  };
  const [git, list, toolbar, secondList, operators] = [
    begin("list-git"),
    begin("process-list"),
    begin("toolbar"),
    begin("process-list"),
    begin("operators"),
  ];
  hold.set("host");
  expect(hold.open()).toEqual([...HOST_HELD_KINDS]);
  expect(hold.open()).toEqual(["toolbar", "process-list", "operators", "list-git"]);
  await list();
  expect(hold.open()).toEqual(["toolbar", "process-list", "operators", "list-git"]);
  await secondList();
  await toolbar();
  expect(hold.open()).toEqual(["operators", "list-git"]);
  await git();
  await operators();
  expect(hold.open()).toEqual([]);
});

test("whoever waits is told when one comes back while held, whole or failed, and finds it closed", async () => {
  const hold = createHostHold();
  const told: HostHeldKind[][] = [];
  hold.whenOneEnds(() => told.push(hold.open()));
  // Without a hold nobody waits.
  await hold.run("toolbar", async () => 1, notHeld);
  expect(told).toEqual([]);

  const [good, bad] = [Promise.withResolvers<number>(), Promise.withResolvers<number>()];
  const first = hold.run("toolbar", () => good.promise, notHeld);
  const second = hold.run("operators", () => bad.promise, notHeld);
  hold.set("unchecked");
  // One that is held back has not begun, so it does not end.
  await hold.run<number>("toolbar", notRead, () => 0);
  expect(told).toEqual([]);
  good.resolve(1);
  await first;
  expect(told).toEqual([["operators"]]);
  bad.reject(new Error("no answer"));
  await expect(second).rejects.toThrow("no answer");
  expect(told).toEqual([["operators"], []]);
});

test("a failure of whoever is told never reaches the place that reads", async () => {
  const hold = createHostHold();
  hold.whenOneEnds(() => {
    throw new Error("nobody listens");
  });
  const answer = Promise.withResolvers<string>();
  const running = hold.run("toolbar", () => answer.promise, notHeld);
  hold.set("host");
  answer.resolve("read");
  expect(await running).toBe("read");
  expect(hold.open()).toEqual([]);
});

test("the ends of a hold are counted: not its beginning, not another reason, and not an end without one", () => {
  const hold = createHostHold();
  hold.set(null);
  expect(hold.ends()).toBe(0);
  hold.set("first-look");
  hold.set("unchecked");
  hold.set("host");
  expect(hold.ends()).toBe(0);
  hold.set(null);
  hold.set(null);
  expect(hold.ends()).toBe(1);
  hold.set("host");
  hold.set(null);
  expect(hold.ends()).toBe(2);
});
