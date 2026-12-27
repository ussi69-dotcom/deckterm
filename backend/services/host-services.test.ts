import { describe, expect, test } from "bun:test";
import {
  createHostServices,
  hostServiceAuditProblem,
  writeHostServiceRow,
  type HostServiceAuditRow,
  type HostServiceAuditSeen,
  type HostServicesPause,
  type HostServicesReply,
} from "./host-services";
import type {
  HelperActionAnswer,
  HelperDecision,
  HelperGround,
  HelperOperation,
  HelperRequest,
  HelperService,
  HostService,
  HostServiceAct,
  HostServicePreview,
  HostServiceResult,
  HostServicesProvider,
  HostServiceVerb,
  Reason,
  Told,
} from "./host-services-types";

// The helper is a plain object of the test that answers lines in the contract's shape: they pass
// the parser of host-services-contract.ts, which the service calls anyway. The clock is the test's.

const T0 = 1_800_000_000_000;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** The sampler's interval of these tests: a list is due with every third sample. */
const SAMPLE_MS = 5 * SECOND;
const NAME = "chat-large";
const OTHER = "embed-small";

type Reply = Awaited<ReturnType<HostServicesProvider["ask"]>>;
type Answers = Partial<Record<HelperRequest["verb"], (request: HelperRequest) => Reply | Promise<Reply>>>;

const line = (answer: object): Reply => ({ text: JSON.stringify({ v: 1, ok: true, ...answer }) });
const errorLine = (error: string): Reply => ({ text: JSON.stringify({ v: 1, ok: false, error, speaks: [1] }) });
const NO_ANSWER: Reply = { fault: "no-answer", sent: true };
/** The n-th id that a helper of these tests gives out. */
const idOf = (n: number): string => n.toString(16).padStart(32, "0");

const say = <S extends string>(state: S, reason: Reason | null = null): Told<S> => ({
  state,
  sinceMs: T0 - MINUTE,
  reason,
  source: "unit",
  confirmedAtMs: T0,
});
const NOT_KNOWN = { state: "unknown", sinceMs: null, reason: null, source: null, confirmedAtMs: null } as const;

const OFF: HelperService["states"] = {
  definition: say("should-be-off"),
  instance: say("ended", "never-started"),
  model: say("not-loaded"),
  intake: NOT_KNOWN,
};
const READY: HelperService["states"] = {
  definition: say("should-run"),
  instance: say("running"),
  model: say("ready"),
  intake: NOT_KNOWN,
};

const serviceOf = (name: string, more: Partial<HelperService> = {}): HelperService => ({
  name,
  revision: "9f2c41d07ab3",
  engine: "an engine",
  model: "example-org/example-model",
  cards: [4],
  container: null,
  states: OFF,
  operations: [],
  deciding: false,
  ...more,
});

const operationOf = (id: string, more: Partial<HelperOperation> = {}): HelperOperation => ({
  id,
  verb: "start",
  state: "going",
  beganAtMs: T0,
  endedAtMs: null,
  reason: null,
  ...more,
});

const groundOf = (id: string, met: boolean | null, text: string | null = null): HelperGround => ({
  id,
  met,
  source: "note",
  seenAtMs: T0,
  cards: [],
  text,
});
const decisionOf = (would: HelperDecision["would"], grounds: HelperGround[] = []): HelperDecision => ({
  would,
  grounds,
  effect: { cards: [4], endsRequests: null, usualMs: null },
});

const personOf = (id: string) => ({ id, auditActorId: id, mayAct: true, whyNot: null });
const ONE = personOf("person-1");
const TWO = personOf("person-2");

/** Lets everything run that waits for nothing but a promise that is settled. */
async function settled(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function bench({
  mode = "act",
  rows = [],
  services: defined = [serviceOf(NAME), serviceOf(OTHER, { cards: [5] })],
  atMs = T0,
  intervalMs = SAMPLE_MS,
}: {
  mode?: "example" | "preview" | "act";
  rows?: HostServiceAuditSeen[];
  services?: HelperService[];
  atMs?: number;
  intervalMs?: number;
} = {}) {
  const clock = { atMs };
  /** What the helper has, for the test to change. */
  const helper = { services: defined, on: {} as Answers, previews: 0, grounds: [groundOf("cards-note", true)] };
  const asked: HelperRequest[] = [];
  /** Every step that belongs to one turn, in its order. */
  const steps: string[] = [];
  const reads = { begun: { services: 0, "service-actions": 0 }, open: 0, ends: [] as string[] };
  const pause: { cause: HostServicesPause } = { cause: null };
  const audit = { rows: [...rows], isBroken: false, isUnread: false, readsOf: 0 };
  const lists: Array<{ atMs: number; list: HostService[] } | null> = [];
  const failures: string[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];

  const change = (name: string, more: (service: HelperService) => Partial<HelperService>) => {
    helper.services = helper.services.map((each) => (each.name === name ? { ...each, ...more(each) } : each));
  };

  function standard(request: HelperRequest): Reply {
    const { atMs: at } = clock;
    if (request.verb === "list") return line({ verb: "list", atMs: at, services: helper.services });
    const { name } = request;
    const service = helper.services.find((each) => each.name === name);
    if (service === undefined) return errorLine("unknown-name");
    if (request.verb === "status") return line({ verb: "status", atMs: at, service });
    if (request.verb === "preview") {
      const decision = decisionOf("begin", helper.grounds);
      return line({
        verb: "preview",
        atMs: at,
        preview: { id: idOf(++helper.previews), validForMs: MINUTE },
        service,
        decisions: { start: decision, stop: decision, restart: decision },
      });
    }
    if (!("preview" in request)) return errorLine("unknown-verb");
    const { verb, preview } = request;
    begin(name, operationOf(preview, { verb, beganAtMs: at }));
    return line({
      verb,
      atMs: at,
      result: "begun",
      repeated: false,
      refusal: null,
      decision: decisionOf("begin", helper.grounds),
      service: helper.services.find((each) => each.name === name),
    });
  }
  const begin = (name: string, operation: HelperOperation) =>
    change(name, ({ operations }) => ({ operations: [operation, ...operations].slice(0, 2) }));
  const end = (name: string, id: string, state: "done" | "failed", reason: Reason | null = null) =>
    change(name, ({ operations }) => ({
      operations: operations.map((each) =>
        each.id === id ? { ...each, state, reason, endedAtMs: clock.atMs } : each,
      ),
    }));

  const make = () =>
    createHostServices({
      mode,
      provider: {
        id: "example",
        async ask(text) {
          const request = JSON.parse(text) as HelperRequest;
          asked.push(request);
          steps.push("ask " + request.verb);
          return (helper.on[request.verb] ?? standard)(request);
        },
      },
      intervalMs,
      counts: {
        begin(kind) {
          reads.begun[kind]++;
          reads.open++;
          steps.push("begin " + kind);
          return {
            end(outcome) {
              reads.open--;
              reads.ends.push(outcome);
            },
            gaveUp() {},
          };
        },
      },
      pauseCause() {
        steps.push("pause?");
        return pause.cause;
      },
      audit: {
        write(row) {
          if (audit.isBroken) throw new Error("the table is locked");
          steps.push("row " + row.reason);
          audit.rows.unshift({ ...row, atMs: clock.atMs, who: "Name of " + row.actorUserId });
        },
        of(name, limit) {
          audit.readsOf++;
          return audit.rows.filter((row) => row.name === name).slice(0, limit);
        },
        allowedSince(sinceMs) {
          if (audit.isUnread) throw new Error("the table is locked");
          return audit.rows.filter((row) => row.decision === "allow" && row.atMs >= sinceMs);
        },
      },
      now: () => clock.atMs,
      onList: (told) => lists.push(told),
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      clearTimer: () => {},
      logFailure: (what) => failures.push(what),
    });

  const services = make();
  /** One sample, so long after the one before. */
  const step = async (ms = SAMPLE_MS) => {
    clock.atMs += ms;
    services.sample(clock.atMs);
    await settled();
  };
  const steady = async (samples: number) => {
    for (let i = 0; i < samples; i++) await step();
  };
  const verbs = () => asked.map(({ verb }) => verb);
  const look = async (name = NAME, person = ONE): Promise<string> => {
    const reply = await services.preview(name, person);
    expect(reply.status).toBe(200);
    return (reply.body as HostServicePreview).id;
  };
  /** Asks for a preview and sends the action. */
  const press = async (verb: HostServiceVerb = "start", name = NAME) => {
    const id = await look(name);
    return { id, reply: await services.act(name, verb, id, ONE) };
  };
  const service = (name = NAME) => services.answer(clock.atMs, ONE).list?.find((each) => each.name === name) ?? null;
  const trail = (name = NAME) => services.one(name, clock.atMs, ONE).trail;
  const reasons = () => audit.rows.map(({ reason }) => reason).reverse();
  return {
    services, clock, helper, asked, steps, reads, pause, audit, lists, failures, timers,
    make, change, begin, end, step, steady, verbs, look, press, service, trail, reasons,
  };
}
type Bench = ReturnType<typeof bench>;

const refusalOf = <T>({ status, body }: HostServicesReply<T>) => {
  const { reason } = body as unknown as { reason?: string };
  return [status, reason];
};
const dataOf = ({ audit }: Bench, reason: string) => audit.rows.find((row) => row.reason === reason)?.data;

describe("the pace", () => {
  test("in rest the list is asked with every third sample", async () => {
    const b = bench();
    await b.steady(13);
    expect(b.verbs()).toEqual(["list", "list", "list", "list", "list"]);
    expect(b.reads).toMatchObject({ begun: { services: 5, "service-actions": 0 }, open: 0 });
  });

  test("with a short interval the lists are 15 seconds apart, with a long one three samples", async () => {
    const short = bench({ intervalMs: SECOND });
    for (let i = 0; i < 31; i++) await short.step(SECOND);
    expect(short.asked).toHaveLength(3);
    const long = bench({ intervalMs: MINUTE });
    for (let i = 0; i < 7; i++) await long.step(MINUTE);
    expect(long.asked).toHaveLength(3);
  });

  test("while an operation goes on every sample asks, for 30 minutes after it began", async () => {
    const b = bench({ services: [serviceOf(NAME, { operations: [operationOf(idOf(9), { beganAtMs: T0 })] })] });
    await b.steady((30 * MINUTE) / SAMPLE_MS);
    expect(b.asked).toHaveLength((30 * MINUTE) / SAMPLE_MS);
    await b.steady(3);
    expect(b.asked).toHaveLength((30 * MINUTE) / SAMPLE_MS + 1);
    expect(b.verbs().every((verb) => verb === "list")).toBe(true);
  });

  test("a sample that finds a question under way asks nothing", async () => {
    const b = bench();
    const hangs = deferred<Reply>();
    b.helper.on.list = () => hangs.promise;
    await b.steady(5);
    expect(b.asked).toHaveLength(1);
    delete b.helper.on.list;
    hangs.resolve(NO_ANSWER);
    await settled();
    await b.step();
    expect(b.asked).toHaveLength(2);
    expect(b.services.answer(b.clock.atMs, ONE).state).toBe("ok");
  });

  test("while one outcome is open its service is asked for between two lists", async () => {
    const b = bench();
    await b.step();
    b.helper.on.start = () => NO_ANSWER;
    await b.press();
    b.asked.length = 0;
    await b.steady(6);
    expect(b.verbs()).toEqual(["status", "status", "list", "status", "status", "list"]);
    expect(b.asked[0]).toEqual({ v: 1, verb: "status", name: NAME });
  });
});

describe("what is told", () => {
  test("before the first list nothing is known", () => {
    const b = bench();
    expect(b.services.answer(T0, ONE)).toEqual({
      atMs: T0,
      mode: "act",
      state: "not-asked-yet",
      code: null,
      failingSinceMs: null,
      toldAtMs: null,
      list: null,
      may: { act: true, whyNot: null },
    });
    expect(b.services.summary(T0)).toEqual({
      state: "not-asked-yet",
      atMs: null,
      defined: null,
      ready: null,
      needLook: null,
    });
    expect(b.services.told(T0)).toBeNull();
  });

  test("an empty list is an answer", async () => {
    const b = bench({ services: [] });
    await b.step();
    expect(b.services.answer(b.clock.atMs, ONE)).toMatchObject({ state: "ok", list: [] });
    expect(b.services.summary(b.clock.atMs)).toMatchObject({ state: "ok", defined: 0, ready: 0, needLook: 0 });
  });

  test("a list gets old after three of its intervals, and until then stands beside the fault", async () => {
    const b = bench();
    await b.step();
    const cameAtMs = b.clock.atMs;
    b.helper.on.list = () => NO_ANSWER;
    await b.steady(3);
    const failedAtMs = b.clock.atMs;
    await b.steady(6);
    expect(b.clock.atMs - cameAtMs).toBe(45 * SECOND);
    const old = b.services.answer(b.clock.atMs, ONE);
    expect(old).toMatchObject({ state: "no-answer", failingSinceMs: failedAtMs, toldAtMs: cameAtMs });
    expect(old.list).toHaveLength(2);
    await b.step();
    expect(b.services.answer(b.clock.atMs, ONE)).toMatchObject({ state: "no-answer", toldAtMs: null, list: null });
    expect(b.services.summary(b.clock.atMs)).toMatchObject({ state: "no-answer", atMs: cameAtMs, defined: null });
    expect(b.lists.map((told) => (told === null ? null : [told.atMs, told.list.length]))).toEqual([[cameAtMs, 2], null]);
    delete b.helper.on.list;
    await b.steady(3);
    expect(b.services.answer(b.clock.atMs, ONE)).toMatchObject({ state: "ok", failingSinceMs: null, code: null });
  });

  const FAULTS: ReadonlyArray<[string, Reply, string, string | null, string]> = [
    ["nobody is there", { fault: "no-helper", sent: false }, "no-helper", null, "failed"],
    ["no permission", { fault: "not-allowed", sent: false }, "not-allowed", null, "failed"],
    ["the helper does not allow it", errorLine("not-allowed"), "not-allowed", "not-allowed", "failed"],
    ["no answer in time", NO_ANSWER, "no-answer", null, "failed"],
    ["closed too early", { fault: "not-understood", sent: true }, "not-understood", null, "failed"],
    ["no JSON", { text: "nothing of the contract" }, "not-understood", null, "failed"],
    ["another version", { text: '{"v":2,"ok":true}' }, "other-version", null, "failed"],
    ["a fault of the helper", errorLine("internal"), "helper-error", "internal", "failed"],
    ["busy", errorLine("busy"), "helper-error", "busy", "whole"],
  ];
  for (const [what, reply, state, code, read] of FAULTS) {
    test("a list that did not come: " + what, async () => {
      const b = bench();
      b.helper.on.list = () => reply;
      await b.step();
      expect(b.services.answer(b.clock.atMs, ONE)).toMatchObject({ state, code, list: null, failingSinceMs: b.clock.atMs });
      expect(b.reads.ends).toEqual([read]);
      // While nothing is known no preview is asked for: the state is the reason.
      expect(refusalOf(await b.services.preview(NAME, ONE))).toEqual([503, state]);
      expect(b.asked).toHaveLength(1);
    });
  }

  test("what needs a look, and what is ready", async () => {
    const states = (more: Partial<HelperService["states"]>) => ({ states: { ...READY, ...more } });
    const b = bench({
      services: [
        serviceOf("ready", states({})),
        serviceOf("ended", states({ instance: say("ended", "host-restarted"), model: NOT_KNOWN })),
        serviceOf("failed", states({ instance: say("failed", "exited"), model: say("failed") })),
        serviceOf("model", states({ model: say("failed", "out-of-memory") })),
        serviceOf("still-there", states({ definition: say("should-be-off") })),
        serviceOf("hidden", states({ instance: NOT_KNOWN, model: NOT_KNOWN })),
        serviceOf("off", { states: OFF }),
        serviceOf("taken-out", states({ definition: say("taken-out") })),
        serviceOf("going", {
          ...states({ instance: say("failed", "exited") }),
          operations: [operationOf(idOf(1))],
        }),
      ],
    });
    await b.step();
    const list = b.services.answer(b.clock.atMs, ONE).list ?? [];
    expect(Object.fromEntries(list.map(({ name, look }) => [name, look]))).toEqual({
      ready: [],
      ended: ["should-run"],
      failed: ["failed"],
      model: ["model-failed"],
      "still-there": ["should-be-off"],
      hidden: ["state-not-known"],
      off: [],
      "taken-out": [],
      going: [],
    });
    expect(b.services.summary(b.clock.atMs)).toEqual({
      state: "ok",
      atMs: b.clock.atMs,
      defined: 9,
      // Ready, still there, taken out, going.
      ready: 4,
      needLook: 5,
    });
  });

  test("whoever follows the lists may fail without a harm to them", async () => {
    const services = createHostServices({
      mode: "act",
      provider: { id: "example", ask: async () => line({ verb: "list", atMs: T0, services: [] }) },
      intervalMs: SAMPLE_MS,
      counts: { begin: () => ({ end() {}, gaveUp() {} }) },
      pauseCause: () => null,
      audit: { write() {}, of: () => [], allowedSince: () => [] },
      now: () => T0,
      onList() {
        throw new Error("not mine");
      },
      logFailure() {},
    });
    services.sample(T0);
    await settled();
    expect(services.told(T0)).toEqual({ atMs: T0, list: [] });
  });
});

describe("a pause", () => {
  for (const cause of ["file", "unchecked", "first-look"] as const) {
    test("by the file (" + cause + "): nothing is known, and nothing is asked", async () => {
      const b = bench();
      await b.step();
      const id = await b.look();
      b.asked.length = 0;
      b.pause.cause = cause;
      b.services.drop();
      expect(b.lists.at(-1)).toBeNull();
      expect(b.services.answer(b.clock.atMs, ONE)).toMatchObject({ state: "paused", list: null, toldAtMs: null });
      expect(b.services.summary(b.clock.atMs)).toMatchObject({ state: "paused", atMs: null, defined: null });
      expect(refusalOf(await b.services.preview(NAME, ONE))).toEqual([409, "paused_by_host"]);
      // A stop too: "in force" promises that nothing of DeckTerm works on the machine.
      expect(refusalOf(await b.services.act(NAME, "stop", id, ONE))).toEqual([409, "paused_by_host"]);
      await b.steady(4);
      expect(b.asked).toEqual([]);
      b.pause.cause = null;
      expect(b.services.answer(b.clock.atMs, ONE).state).toBe("not-asked-yet");
      await b.step();
      expect(b.verbs()).toEqual(["list"]);
    });
  }

  test("by the switch: the list goes on, a preview and an action do not", async () => {
    const b = bench();
    await b.step();
    const id = await b.look();
    b.asked.length = 0;
    b.pause.cause = "switch";
    expect(refusalOf(await b.services.preview(NAME, ONE))).toEqual([409, "paused_on_page"]);
    expect(refusalOf(await b.services.act(NAME, "start", id, ONE))).toEqual([409, "paused_on_page"]);
    await b.steady(3);
    expect(b.verbs()).toEqual(["list"]);
    expect(b.services.answer(b.clock.atMs, ONE).state).toBe("ok");
  });

  test("a list that is under way when it begins ends in the count and is not told", async () => {
    const b = bench();
    const late = deferred<Reply>();
    b.helper.on.list = () => late.promise;
    await b.step();
    b.pause.cause = "file";
    b.services.drop();
    expect(b.reads.open).toBe(1);
    late.resolve(line({ verb: "list", atMs: T0, services: [serviceOf(NAME)] }));
    await settled();
    expect(b.reads).toMatchObject({ open: 0, ends: ["whole"] });
    b.pause.cause = null;
    expect(b.services.answer(b.clock.atMs, ONE)).toMatchObject({ state: "not-asked-yet", list: null });
    expect(b.lists).toEqual([]);
  });

  test("the pause is asked, the row written, the count begun and the question put in one turn", async () => {
    const b = bench();
    await b.step();
    const id = await b.look();
    b.steps.length = 0;
    const reply = b.services.act(NAME, "start", id, ONE);
    // Nothing was awaited since the call: whoever looks now finds a read that is open.
    expect(b.steps.slice(-4)).toEqual(["pause?", "row change", "begin service-actions", "ask start"]);
    expect(b.reads.open).toBe(1);
    // The file comes after the send: the answer that is under way is still told.
    b.pause.cause = "file";
    b.services.drop();
    expect((await reply).status).toBe(200);
    expect(b.reads.open).toBe(0);
  });

  test("the same holds for a preview", async () => {
    const b = bench();
    await b.step();
    b.steps.length = 0;
    const reply = b.services.preview(NAME, ONE);
    expect(b.steps.slice(-3)).toEqual(["pause?", "begin service-actions", "ask preview"]);
    expect((await reply).status).toBe(200);
  });

  test("an outcome stays open through a pause and is found after it", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press();
    b.pause.cause = "file";
    b.services.drop();
    await b.steady(12);
    b.end(NAME, id, "done");
    expect(b.reasons()).toEqual(["change"]);
    b.pause.cause = null;
    await b.step();
    expect(b.reasons()).toEqual(["change", "change_done"]);
  });
});

describe("a preview", () => {
  test("is one question, and is answered with its id and what the helper decided", async () => {
    const b = bench();
    await b.step();
    b.asked.length = 0;
    const { status, body } = await b.services.preview(NAME, ONE);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      name: NAME,
      id: idOf(1),
      mode: "act",
      validForMs: MINUTE,
      state: "ok",
      service: { name: NAME, look: [], asked: null },
      decisions: { start: { would: "begin" }, stop: { would: "begin" }, restart: { would: "begin" } },
    });
    expect(b.asked).toEqual([{ v: 1, verb: "preview", name: NAME }]);
    expect(b.audit.rows).toEqual([]);
  });

  test("a second press of the same person gets the first one's answer, another person's is refused", async () => {
    const b = bench();
    await b.step();
    const first = b.services.preview(NAME, ONE);
    const second = b.services.preview(NAME, ONE);
    const other = b.services.preview(NAME, TWO);
    // It was not one too many of that person's, so it is not told as that.
    expect(await other).toEqual({
      status: 409,
      body: {
        error: "Something is being decided for this service right now. Try again in a few seconds.",
        reason: "action_under_way",
      },
    });
    expect(await second).toEqual(await first);
    expect(b.reads.begun["service-actions"]).toBe(1);
    // Another service is free meanwhile, and this one after the answer.
    await b.look(OTHER, TWO);
    await b.look(NAME, TWO);
  });

  test("an action is sent while another person's look is under way", async () => {
    const b = bench();
    await b.step();
    const forStart = await b.look(NAME, TWO);
    const forStop = await b.look(NAME, TWO);
    const late = deferred<Reply>();
    b.helper.on.preview = () => late.promise;
    const looking = b.services.preview(NAME, ONE);
    b.asked.length = 0;
    expect(await b.services.act(NAME, "start", forStart, TWO)).toMatchObject({ status: 200, body: { result: "begun" } });
    // A stop above all is never held back because somebody else looks.
    expect(await b.services.act(NAME, "stop", forStop, TWO)).toMatchObject({ status: 200, body: { result: "begun" } });
    expect(b.verbs()).toEqual(["start", "stop"]);
    expect(b.reasons()).toEqual(["change", "change"]);
    late.resolve(NO_ANSWER);
    await looking;
  });

  test("another person's look under way is told before a pause is", async () => {
    const b = bench();
    await b.step();
    const late = deferred<Reply>();
    b.helper.on.preview = () => late.promise;
    const looking = b.services.preview(NAME, ONE);
    b.pause.cause = "switch";
    expect(refusalOf(await b.services.preview(NAME, TWO))).toEqual([409, "action_under_way"]);
    late.resolve(NO_ANSWER);
    await looking;
    expect(refusalOf(await b.services.preview(NAME, TWO))).toEqual([409, "paused_on_page"]);
  });

  test("whoever asks too often is told so, also while another person's look is under way", async () => {
    const b = bench();
    await b.step();
    for (let i = 0; i < 10; i++) await b.look(NAME, TWO);
    const late = deferred<Reply>();
    b.helper.on.preview = () => late.promise;
    const looking = b.services.preview(NAME, ONE);
    expect(refusalOf(await b.services.preview(NAME, TWO))).toEqual([429, "rate_limited"]);
    late.resolve(NO_ANSWER);
    await looking;
  });

  test("ten in a minute for a person and thirty for all", async () => {
    const b = bench();
    await b.step();
    for (let i = 0; i < 10; i++) await b.look();
    expect(refusalOf(await b.services.preview(NAME, ONE))).toEqual([429, "rate_limited"]);
    for (const id of ["person-2", "person-3"]) {
      for (let i = 0; i < 10; i++) await b.look(NAME, personOf(id));
    }
    expect(refusalOf(await b.services.preview(NAME, personOf("person-4")))).toEqual([429, "rate_limited"]);
    expect(b.audit.rows[0]).toMatchObject({
      actorUserId: "person-4",
      action: "host.service.preview",
      name: NAME,
      decision: "deny",
      reason: "rate_limited",
      data: {},
    });
    await b.steady(MINUTE / SAMPLE_MS);
    await b.look();
  });

  test("of a service that is not in the newest list is not asked for", async () => {
    const b = bench();
    await b.step();
    b.asked.length = 0;
    expect(refusalOf(await b.services.preview("nobody-knows", ONE))).toEqual([404, "unknown_service"]);
    expect(b.asked).toEqual([]);
  });

  test("an id that the helper gives out twice stands for no look", async () => {
    const b = bench();
    await b.step();
    const id = await b.look();
    b.helper.previews = 0;
    b.change(NAME, () => ({ revision: "aaaaaaaaaaaa" }));
    expect(refusalOf(await b.services.preview(NAME, ONE))).toEqual([503, "not-understood"]);
    expect(refusalOf(await b.services.act(NAME, "start", id, ONE))).toEqual([409, "preview_unknown"]);
    expect(b.verbs()).not.toContain("start");
  });

  test("a fault of the exchange has its state as the reason", async () => {
    const b = bench();
    await b.step();
    b.helper.on.preview = () => NO_ANSWER;
    expect(refusalOf(await b.services.preview(NAME, ONE))).toEqual([503, "no-answer"]);
    b.helper.on.preview = () => errorLine("busy");
    const { status, body } = await b.services.preview(NAME, ONE);
    expect(status).toBe(503);
    expect(body).toMatchObject({ reason: "helper-error", code: "busy" });
  });

  test("a look that the helper refused or did not answer has one row, also when it was pressed twice", async () => {
    const b = bench();
    await b.step();
    b.helper.on.preview = () => NO_ANSWER;
    await Promise.all([b.services.preview(NAME, ONE), b.services.preview(NAME, ONE)]);
    expect(b.reasons()).toEqual(["no-answer"]);
    b.helper.on.preview = () => errorLine("busy");
    await b.services.preview(NAME, ONE);
    expect(b.reasons()).toEqual(["no-answer", "helper-error"]);
    expect(b.audit.rows[0]).toMatchObject({
      actorUserId: ONE.id,
      action: "host.service.preview",
      name: NAME,
      decision: "deny",
      reason: "helper-error",
      data: {},
    });
  });
});

describe("no action without a preview", () => {
  const cases: ReadonlyArray<[string, (b: Bench) => Promise<HostServicesReply<HostServiceResult>>]> = [
    ["no id", async (b) => b.services.act(NAME, "start", "", ONE)],
    ["an invented one", async (b) => b.services.act(NAME, "start", idOf(77), ONE)],
    ["another person's", async (b) => b.services.act(NAME, "start", await b.look(NAME, TWO), ONE)],
    ["another service's", async (b) => b.services.act(NAME, "start", await b.look(OTHER), ONE)],
    [
      "an expired one",
      async (b) => {
        const id = await b.look();
        await b.steady(MINUTE / SAMPLE_MS);
        return b.services.act(NAME, "start", id, ONE);
      },
    ],
    [
      "one that was used for another verb",
      async (b) => {
        const { id } = await b.press("start");
        b.asked.length = 0;
        return b.services.act(NAME, "stop", id, ONE);
      },
    ],
  ];
  for (const [what, act] of cases) {
    test(what, async () => {
      const b = bench();
      await b.step();
      expect(refusalOf(await act(b))).toEqual([409, "preview_unknown"]);
      expect(b.verbs().filter((verb) => verb === "start" || verb === "stop")).toEqual([]);
      expect(b.audit.rows[0]).toMatchObject({ decision: "deny", reason: "preview_unknown", data: { verb: expect.any(String) } });
    });
  }

  test("one from before a restart", async () => {
    const b = bench();
    await b.step();
    const id = await b.look();
    const anew = b.make();
    anew.sample(b.clock.atMs);
    await settled();
    expect(refusalOf(await anew.act(NAME, "start", id, ONE))).toEqual([409, "preview_unknown"]);
    expect(b.verbs()).toEqual(["list", "preview", "list"]);
  });

  for (const refusal of ["grounds", "preview-changed", "preview-expired", "preview-unknown"] as const) {
    test("the helper refuses with " + refusal + ": nothing begins, and it says why", async () => {
      const b = bench();
      await b.step();
      b.helper.on.start = () =>
        line({
          verb: "start",
          atMs: T0,
          result: "refused",
          repeated: false,
          refusal,
          decision: decisionOf("refuse", [groundOf("definition", true), groundOf("cards-note", false, "a text of the host")]),
          service: b.helper.services[0],
        });
      const { id, reply } = await b.press();
      expect(reply.status).toBe(409);
      expect(reply.body).toMatchObject({ result: "refused", reason: refusal, decision: { would: "refuse" } });
      expect((reply.body as { error: string }).error).toMatch(/^[A-Z].*\.$/);
      expect(b.reasons()).toEqual(["change", "change_failed"]);
      expect(dataOf(b, "change_failed")).toEqual({
        preview: id,
        reason: refusal,
        ...(refusal === "grounds" ? { ground: "cards-note" } : {}),
      });
      expect(b.service()?.asked).toBeNull();
      expect(b.trail()[0]).toMatchObject({ outcome: "refused", reason: refusal === "grounds" ? "cards-note" : refusal });
    });
  }
});

describe("an action", () => {
  test("that begins is followed to its end, with a row before it and one after", async () => {
    const b = bench();
    await b.step();
    const { id, reply } = await b.press();
    expect(reply).toMatchObject({ status: 200, body: { result: "begun", repeated: false, service: { asked: null } } });
    expect(b.audit.rows).toHaveLength(1);
    expect(b.audit.rows[0]).toMatchObject({
      actorUserId: ONE.auditActorId,
      action: "host.service.start",
      name: NAME,
      decision: "allow",
      reason: "change",
      data: { preview: id, revision: "9f2c41d07ab3", cards: [4], grounds: { "cards-note": true }, example: false },
    });
    b.asked.length = 0;
    await b.steady(2);
    expect(b.verbs()).toEqual(["list", "list"]);
    expect(b.trail()).toMatchObject([{ outcome: "going", endedAtMs: null }]);
    b.end(NAME, id, "done");
    await b.step();
    expect(b.reasons()).toEqual(["change", "change_done"]);
    expect(dataOf(b, "change_done")).toEqual({ preview: id });
  });

  test("that fails later has the helper's reason in its second row", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press();
    b.end(NAME, id, "failed", "out-of-memory");
    await b.step();
    expect(dataOf(b, "change_failed")).toEqual({ preview: id, reason: "out-of-memory" });
    expect(b.trail()[0]).toMatchObject({ outcome: "failed", reason: "out-of-memory" });
  });

  test("that has nothing to do is over at once", async () => {
    const b = bench();
    await b.step();
    b.helper.on.start = () =>
      line({
        verb: "start",
        atMs: T0,
        result: "nothing",
        repeated: false,
        refusal: null,
        decision: decisionOf("nothing"),
        service: b.helper.services[0],
      });
    const { reply } = await b.press();
    expect(reply).toMatchObject({ status: 200, body: { result: "nothing" } });
    expect(b.reasons()).toEqual(["change", "change_done"]);
  });

  test("that certainly was not sent is told with the state, and is not open", async () => {
    const b = bench();
    await b.step();
    b.helper.on.start = () => ({ fault: "no-helper", sent: false });
    const { id, reply } = await b.press();
    expect(refusalOf(reply)).toEqual([503, "no-helper"]);
    expect(dataOf(b, "change_failed")).toEqual({ preview: id, reason: "no-helper" });
    expect(b.service()?.asked).toBeNull();
    expect(b.trail()[0]).toMatchObject({ outcome: "not-begun" });
  });

  test("without its row is not sent", async () => {
    const b = bench();
    await b.step();
    const id = await b.look();
    b.asked.length = 0;
    const { begun } = b.reads;
    const before = begun["service-actions"];
    b.audit.isBroken = true;
    expect(refusalOf(await b.services.act(NAME, "start", id, ONE))).toEqual([503, "audit_unavailable"]);
    expect(b.asked).toEqual([]);
    expect(begun["service-actions"]).toBe(before);
    expect(b.service()?.asked).toBeNull();
  });

  test("whose second row could not be written gets it with a later sample", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press();
    b.end(NAME, id, "done");
    b.audit.isBroken = true;
    await b.step();
    expect(b.reasons()).toEqual(["change"]);
    b.audit.isBroken = false;
    await b.step();
    expect(b.reasons()).toEqual(["change", "change_done"]);
  });

  test("is not sent with the setting preview", async () => {
    const b = bench({ mode: "preview" });
    await b.step();
    const { reply } = await b.press();
    expect(refusalOf(reply)).toEqual([403, "not_switched_on"]);
    expect(b.verbs()).toEqual(["list", "preview"]);
  });

  test("four in a minute for a person and eight for all", async () => {
    const b = bench();
    await b.step();
    const tries = async (id: string) => refusalOf(await b.services.act(NAME, "start", idOf(77), personOf(id)));
    for (const id of ["person-1", "person-2"]) {
      for (let i = 0; i < 4; i++) expect(await tries(id)).toEqual([409, "preview_unknown"]);
      expect(await tries(id)).toEqual([429, "rate_limited"]);
    }
    expect(await tries("person-3")).toEqual([429, "rate_limited"]);
    await b.steady(MINUTE / SAMPLE_MS);
    expect(await tries("person-3")).toEqual([409, "preview_unknown"]);
  });

  test("the same preview sent again is answered as begun already, and has one operation", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press();
    b.helper.on.start = () =>
      line({
        verb: "start",
        atMs: T0,
        result: "begun",
        repeated: true,
        refusal: null,
        decision: decisionOf("begin"),
        service: b.helper.services[0],
      });
    expect(await b.services.act(NAME, "start", id, ONE)).toMatchObject({ status: 200, body: { repeated: true } });
    b.end(NAME, id, "done");
    await b.step();
    expect(b.reasons()).toEqual(["change", "change", "change_done"]);
  });

  test("the same preview sent again without reaching the helper is not told as nothing started", async () => {
    // The start of the first press goes on, or is over by now.
    for (const isOver of [false, true]) {
      const b = bench();
      await b.step();
      const { id } = await b.press();
      if (isOver) b.end(NAME, id, "done");
      await b.step();
      expect(b.reasons()).toEqual(isOver ? ["change", "change_done"] : ["change"]);
      b.helper.on.start = () => ({ fault: "no-helper", sent: false });
      const reply = await b.services.act(NAME, "start", id, ONE);
      expect(refusalOf(reply)).toEqual([503, "no-helper"]);
      const { error } = reply.body as { error: string };
      expect(error).toContain("The host's helper is not there");
      expect(error).not.toContain("Nothing was started");
    }
  });

  test("the same preview sent again without reaching the helper leaves the end of the first press as it is", async () => {
    for (const [state, reason] of [["done", null], ["failed", "exited"]] as const) {
      const b = bench();
      await b.step();
      const { id } = await b.press();
      b.end(NAME, id, state, reason);
      await b.step();
      const endedAtMs = b.clock.atMs;
      const rows = ["change", "change_" + state, "change"];
      expect(b.trail()).toMatchObject([{ outcome: state, reason, endedAtMs }]);
      b.helper.on.start = () => ({ fault: "no-helper", sent: false });
      expect(refusalOf(await b.services.act(NAME, "start", id, ONE))).toEqual([503, "no-helper"]);
      expect(b.reasons()).toEqual(rows);
      expect(b.trail()).toMatchObject([{ outcome: state, reason, endedAtMs }]);
      // Nothing is open after it, so nothing is written later either.
      expect(b.service()?.asked).toBeNull();
      await b.steady(20);
      expect(b.reasons()).toEqual(rows);
    }
  });

  test("the same preview sent again after its end leaves that end the last word, whatever comes back", async () => {
    const again = (b: Bench, more: Partial<HelperActionAnswer>) =>
      line({
        verb: "start", atMs: b.clock.atMs, result: "begun", repeated: true, refusal: null,
        decision: decisionOf("refuse"), service: b.helper.services[0], ...more,
      });
    const REPLIES: ReadonlyArray<[string, (b: Bench) => Reply]> = [
      ["begun already", (b) => again(b, {})],
      ["refused", (b) => again(b, { result: "refused", repeated: false, refusal: "preview-expired" })],
      ["no answer", () => NO_ANSWER],
      ["not sent", () => ({ fault: "no-helper", sent: false })],
    ];
    for (const [what, reply] of REPLIES) {
      // The helper tells the newest two operations: this one may have left them.
      for (const isOnRecord of [true, false]) {
        const b = bench();
        await b.step();
        const { id } = await b.press();
        b.end(NAME, id, "failed", "exited");
        await b.step();
        const endedAtMs = b.clock.atMs;
        if (!isOnRecord) b.change(NAME, () => ({ operations: [] }));
        await b.steady(3);
        b.helper.on.start = () => reply(b);
        await b.services.act(NAME, "start", id, ONE);
        await b.steady(20);
        expect([what, isOnRecord, b.reasons()]).toEqual([what, isOnRecord, ["change", "change_failed", "change"]]);
        expect(b.trail()).toMatchObject([{ outcome: "failed", reason: "exited", endedAtMs }]);
        expect(b.service()?.asked).toBeNull();
      }
    }
  });

  test("nothing to do, pressed twice, has one end", async () => {
    const b = bench();
    await b.step();
    b.helper.on.start = () =>
      line({
        verb: "start", atMs: b.clock.atMs, result: "nothing", repeated: false, refusal: null,
        decision: decisionOf("nothing"), service: b.helper.services[0],
      });
    const { id } = await b.press();
    expect((await b.services.act(NAME, "start", id, ONE)).status).toBe(200);
    expect(b.reasons()).toEqual(["change", "change_done", "change"]);
    expect(b.trail()).toMatchObject([{ outcome: "done" }]);
  });

  test("the same preview sent again without an answer is followed as what it began", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press();
    b.helper.on.start = () => NO_ANSWER;
    expect((await b.services.act(NAME, "start", id, ONE)).status).toBe(202);
    expect(b.service()?.asked).toBeNull();
    expect(b.trail()).toMatchObject([{ outcome: "going" }]);
    b.end(NAME, id, "done");
    await b.step();
    expect(b.reasons()).toEqual(["change", "change", "change_done"]);
  });

  test("a preview that never reached the helper is told as nothing started, and is used up", async () => {
    const b = bench();
    await b.step();
    b.helper.on.start = () => ({ fault: "no-helper", sent: false });
    const { id, reply } = await b.press();
    expect((reply.body as { error: string }).error).toContain("Nothing was started.");
    // Its row says how that press ended. Another press would mix its end into that one.
    delete b.helper.on.start;
    expect(refusalOf(await b.services.act(NAME, "start", id, ONE))).toEqual([409, "preview_unknown"]);
    expect(b.verbs().filter((verb) => verb === "start")).toHaveLength(1);
    expect((await b.press()).reply.status).toBe(200);
    expect(b.trail().map(({ outcome }) => outcome)).toEqual(["going", "refused", "not-begun"]);
  });

  test("a list that saw the service before it began does not hide that it has begun", async () => {
    const b = bench();
    await b.step();
    const id = await b.look();
    const late = deferred<Reply>();
    const before = b.helper.services;
    b.helper.on.start = () => late.promise;
    const sent = b.services.act(NAME, "start", id, ONE);
    // Asked for after the press and answered before it.
    await b.steady(3);
    const operation = operationOf(id, { beganAtMs: b.clock.atMs });
    late.resolve(
      line({
        verb: "start", atMs: b.clock.atMs, result: "begun", repeated: false, refusal: null, decision: decisionOf("begin"),
        service: { ...before[0], operations: [operation] },
      }),
    );
    expect((await sent).status).toBe(200);
    expect(b.service()?.operations).toEqual([operation]);
  });

  test("a look that was answered before a list and comes after it takes nothing back", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press();
    const list = deferred<Reply>();
    const look = deferred<Reply>();
    b.helper.on.list = () => list.promise;
    b.helper.on.preview = () => look.promise;
    await b.step();
    const looking = b.services.preview(NAME, ONE);
    const { atMs } = b.clock;
    const [service] = b.helper.services;
    b.clock.atMs += SECOND;
    b.end(NAME, id, "done");
    list.resolve(line({ verb: "list", atMs: b.clock.atMs, services: b.helper.services }));
    await settled();
    expect(b.reasons()).toEqual(["change", "change_done"]);
    const decision = decisionOf("begin");
    const decisions = { start: decision, stop: decision, restart: decision };
    look.resolve(line({ verb: "preview", atMs, preview: { id: idOf(50), validForMs: MINUTE }, service, decisions }));
    expect((await looking).status).toBe(200);
    expect(b.service()?.operations).toMatchObject([{ id, state: "done" }]);
    expect(b.trail()).toMatchObject([{ outcome: "done" }]);
  });

  test("of two answers of the same moment the one that tells more of the operations holds", async () => {
    const going = operationOf(idOf(60));
    const done = operationOf(idOf(60), { state: "done", endedAtMs: T0 + SECOND });
    for (const [less, more] of [
      [[going], [done]],
      [[], [going]],
    ]) {
      for (const isListFirst of [true, false]) {
        const b = bench();
        await b.step();
        const list = deferred<Reply>();
        const look = deferred<Reply>();
        b.helper.on.list = () => list.promise;
        b.helper.on.preview = () => look.promise;
        await b.steady(3);
        expect(b.verbs()).toEqual(["list", "list"]);
        const looking = b.services.preview(NAME, ONE);
        const { atMs } = b.clock;
        const decision = decisionOf("begin");
        const tellList = () =>
          list.resolve(
            line({
              verb: "list", atMs,
              services: [serviceOf(NAME, { operations: more }), serviceOf(OTHER, { cards: [5] })],
            }),
          );
        const tellLook = () =>
          look.resolve(
            line({
              verb: "preview", atMs, preview: { id: idOf(50), validForMs: MINUTE },
              service: serviceOf(NAME, { operations: less }),
              decisions: { start: decision, stop: decision, restart: decision },
            }),
          );
        for (const tell of isListFirst ? [tellList, tellLook] : [tellLook, tellList]) {
          tell();
          await settled();
        }
        expect((await looking).status).toBe(200);
        expect(b.service()?.operations).toEqual(more);
      }
    }
  });

  test("an answer to a later question holds, also when the host's clock was set back", async () => {
    const b = bench();
    await b.step();
    b.change(NAME, () => ({ revision: "aaaaaaaaaaaa" }));
    b.helper.on.list = () => line({ verb: "list", atMs: T0 - 60 * MINUTE, services: b.helper.services });
    await b.steady(3);
    expect(b.service()?.revision).toBe("aaaaaaaaaaaa");
  });

  test("an operation with its id and another verb is not its own", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press("stop");
    b.change(NAME, () => ({ operations: [operationOf(id, { verb: "start", state: "done", endedAtMs: b.clock.atMs })] }));
    await b.step();
    expect(b.reasons()).toEqual(["change"]);
  });
});

describe("an action whose answer never comes", () => {
  async function lost(verb: HostServiceVerb = "start"): Promise<{ b: Bench; id: string }> {
    const b = bench();
    await b.step();
    b.helper.on[verb] = () => NO_ANSWER;
    const { id, reply } = await b.press(verb);
    expect(reply).toMatchObject({ status: 202, body: { result: "not-known", service: { name: NAME } } });
    return { b, id };
  }

  test("is one question, is told as not known, and leaves only a stop", async () => {
    const { b } = await lost();
    const sentAtMs = b.clock.atMs;
    expect(b.service()?.asked).toEqual({ verb: "start", sinceMs: sentAtMs });
    expect(b.trail()[0]).toMatchObject({ outcome: "not-known", endedAtMs: null });
    const again = await b.look();
    expect(refusalOf(await b.services.act(NAME, "start", again, ONE))).toEqual([409, "action_under_way"]);
    expect(refusalOf(await b.services.act(NAME, "restart", again, ONE))).toEqual([409, "action_under_way"]);
    expect((await b.services.act(NAME, "stop", again, ONE)).status).toBe(200);
    expect(b.verbs().filter((each) => each === "start")).toHaveLength(1);
  });

  test("while the answer can still come the same holds, also for the same stop twice", async () => {
    const b = bench();
    await b.step();
    const late = deferred<Reply>();
    b.helper.on.stop = () => late.promise;
    const id = await b.look();
    const first = b.services.act(NAME, "stop", id, ONE);
    expect(b.service()?.asked?.verb).toBe("stop");
    expect(refusalOf(await b.services.act(NAME, "stop", id, ONE))).toEqual([409, "action_under_way"]);
    expect(b.verbs().filter((each) => each === "stop")).toHaveLength(1);
    late.resolve(NO_ANSWER);
    expect((await first).status).toBe(202);
  });

  test("an end that a list told while the answer was awaited is written down with it", async () => {
    for (const isLost of [true, false]) {
      const b = bench();
      await b.step();
      const id = await b.look();
      const late = deferred<Reply>();
      b.helper.on.start = () => late.promise;
      const sent = b.services.act(NAME, "start", id, ONE);
      const going = operationOf(id, { beganAtMs: b.clock.atMs });
      b.begin(NAME, going);
      b.end(NAME, id, "done");
      await b.steady(3);
      // How the press ended is said by its answer first.
      expect(b.reasons()).toEqual(["change"]);
      const begun = line({
        verb: "start", atMs: going.beganAtMs, result: "begun", repeated: false, refusal: null,
        decision: decisionOf("begin"), service: { ...b.helper.services[0], operations: [going] },
      });
      // Whether the helper still tells of it later does not matter any more.
      b.change(NAME, () => ({ operations: [] }));
      late.resolve(isLost ? NO_ANSWER : begun);
      expect((await sent).status).toBe(isLost ? 202 : 200);
      expect(b.reasons()).toEqual(["change", "change_done"]);
      expect(b.service()?.asked).toBeNull();
      await b.steady(20);
      expect(b.reasons()).toEqual(["change", "change_done"]);
    }
  });

  test("an end that a list told while the answer was awaited is not taken back by an older answer", async () => {
    const b = bench();
    await b.step();
    const id = await b.look();
    const lateStart = deferred<Reply>();
    const lateStop = deferred<Reply>();
    b.helper.on.start = () => lateStart.promise;
    b.helper.on.stop = () => lateStop.promise;
    const started = b.services.act(NAME, "start", id, ONE);
    b.begin(NAME, operationOf(id, { beganAtMs: b.clock.atMs }));
    const other = await b.look();
    const stopped = b.services.act(NAME, "stop", other, ONE);
    b.begin(NAME, operationOf(other, { verb: "stop", beganAtMs: b.clock.atMs }));
    // What the helper answers to the stop: the start goes on. It comes after the list that has its end.
    const older = line({
      verb: "stop", atMs: b.clock.atMs, result: "begun", repeated: false, refusal: null,
      decision: decisionOf("begin"), service: b.helper.services[0],
    });
    b.end(NAME, id, "done");
    await b.steady(3);
    lateStop.resolve(older);
    expect((await stopped).status).toBe(200);
    lateStart.resolve(NO_ANSWER);
    expect((await started).status).toBe(202);
    expect(b.reasons()).toEqual(["change", "change", "change_done"]);
    expect(dataOf(b, "change_done")).toEqual({ preview: id });
  });

  test("it did not begin, once 70 seconds are over and nobody has its operation", async () => {
    const { b, id } = await lost();
    await b.steady(13);
    expect(b.reasons()).toEqual(["change"]);
    expect(b.service()?.asked).not.toBeNull();
    await b.step();
    expect(b.reasons()).toEqual(["change", "change_failed"]);
    expect(dataOf(b, "change_failed")).toEqual({ preview: id, reason: "not-begun" });
    expect(b.service()?.asked).toBeNull();
    expect(b.trail()[0]).toMatchObject({ outcome: "not-begun", endedAtMs: b.clock.atMs });
    expect(b.verbs().filter((verb) => verb === "start")).toHaveLength(1);
  });

  test("while the helper decides, it is not over", async () => {
    const { b } = await lost();
    b.change(NAME, () => ({ deciding: true }));
    await b.steady(20);
    expect(b.reasons()).toEqual(["change"]);
    b.change(NAME, () => ({ deciding: false }));
    await b.step();
    expect(b.reasons()).toEqual(["change", "change_failed"]);
  });

  test("while the helper gives no answer it stays not known, however long", async () => {
    const { b } = await lost();
    b.helper.on.list = () => NO_ANSWER;
    b.helper.on.status = () => NO_ANSWER;
    await b.steady((40 * MINUTE) / SAMPLE_MS);
    expect(b.reasons()).toEqual(["change"]);
    delete b.helper.on.list;
    await b.steady(3);
    expect(b.reasons()).toEqual(["change", "change_failed"]);
  });

  test("its operation shows up: it had begun, and its end is written down", async () => {
    const { b, id } = await lost();
    b.begin(NAME, operationOf(id, { beganAtMs: b.clock.atMs }));
    await b.step();
    expect(b.service()?.asked).toBeNull();
    expect(b.trail()[0]).toMatchObject({ outcome: "going" });
    await b.steady(20);
    expect(b.reasons()).toEqual(["change"]);
    b.end(NAME, id, "done");
    await b.step();
    expect(b.reasons()).toEqual(["change", "change_done"]);
  });

  test("two newer operations hide it: nobody can tell any more", async () => {
    const { b, id } = await lost();
    const later = { state: "done", beganAtMs: b.clock.atMs + SECOND, endedAtMs: b.clock.atMs + 2 * SECOND } as const;
    b.begin(NAME, operationOf(idOf(50), later));
    await b.step();
    expect(b.reasons()).toEqual(["change"]);
    b.begin(NAME, operationOf(idOf(51), later));
    await b.step();
    expect(b.reasons()).toEqual(["change", "change_unknown"]);
    expect(dataOf(b, "change_unknown")).toEqual({ preview: id });
    expect(b.trail().at(-1)).toMatchObject({ who: "Name of person-1", outcome: "not-known", reason: null });
  });

  test("the host defines the service no more: after 70 seconds nobody can tell", async () => {
    const { b } = await lost();
    b.helper.services = [];
    await b.steady(13);
    expect(b.reasons()).toEqual(["change"]);
    // From the first list without it on, nobody asks for it by its name.
    const lists = b.verbs().indexOf("list", 3);
    expect(b.verbs().slice(lists).every((verb) => verb === "list")).toBe(true);
    await b.steady(3);
    expect(b.reasons()).toEqual(["change", "change_unknown"]);
  });
});

/** A row as it was written before an action was sent. */
const changeRow = (preview: string, atMs: number, more: Partial<HostServiceAuditSeen> = {}): HostServiceAuditSeen => ({
  actorUserId: ONE.auditActorId,
  action: "host.service.start",
  name: NAME,
  decision: "allow",
  reason: "change",
  data: { preview, revision: "9f2c41d07ab3", cards: [4], grounds: {}, example: false },
  atMs,
  who: "Somebody Else",
  ...more,
});
const secondRow = (preview: string, atMs: number, reason: string, data: Record<string, unknown> = {}) =>
  changeRow(preview, atMs, { reason, data: { preview, ...data } });

describe("a restart in the middle of an action", () => {
  test("an open row is taken up, and its operation is followed", async () => {
    const operations = [operationOf(idOf(7), { beganAtMs: T0 - 5 * SECOND })];
    const b = bench({ rows: [changeRow(idOf(7), T0 - 6 * SECOND)], services: [serviceOf(NAME, { operations })] });
    await b.step();
    expect(b.trail()).toMatchObject([{ who: "Somebody Else", outcome: "going" }]);
    b.end(NAME, idOf(7), "done");
    await b.step();
    expect(b.audit.rows[0]).toMatchObject({
      actorUserId: ONE.auditActorId,
      action: "host.service.start",
      reason: "change_done",
      data: { preview: idOf(7) },
    });
  });

  test("one that never began is told so 70 seconds after the start, not after its row", async () => {
    const b = bench({ rows: [changeRow(idOf(7), T0 - 10 * MINUTE)] });
    await b.step();
    expect(b.service()?.asked).toEqual({ verb: "start", sinceMs: T0 - 10 * MINUTE });
    await b.steady(12);
    expect(b.reasons()).toEqual(["change"]);
    await b.step();
    expect(b.reasons()).toEqual(["change", "change_failed"]);
    expect(dataOf(b, "change_failed")).toEqual({ preview: idOf(7), reason: "not-begun" });
  });

  test("what has its second row, is older than a day or was an example is left alone", async () => {
    const b = bench({
      rows: [
        secondRow(idOf(1), T0 - MINUTE, "change_done"),
        changeRow(idOf(1), T0 - 2 * MINUTE),
        changeRow(idOf(2), T0 - 3 * MINUTE, { data: { preview: idOf(2), example: true } }),
        changeRow(idOf(3), T0 - 25 * 60 * MINUTE),
      ],
    });
    await b.steady(20);
    expect(b.audit.rows).toHaveLength(4);
    expect(b.service()?.asked).toBeNull();
  });

  test("while the rows of before cannot be read nothing but a stop is sent", async () => {
    const b = bench({ rows: [changeRow(idOf(70), T0 - MINUTE)] });
    b.audit.isUnread = true;
    await b.step();
    const id = await b.look();
    for (const verb of ["start", "restart"] as const) {
      expect(refusalOf(await b.services.act(NAME, verb, id, ONE))).toEqual([503, "audit_unavailable"]);
    }
    expect(b.verbs()).toEqual(["list", "preview"]);
    expect((await b.services.act(NAME, "stop", id, ONE)).status).toBe(200);
    b.audit.isUnread = false;
    await b.steady(3);
    const next = await b.look();
    // Now it is known that one of before is still open.
    expect(refusalOf(await b.services.act(NAME, "start", next, ONE))).toEqual([409, "action_under_way"]);
  });

  test("that they cannot be read is told after an action under way and after a pause", async () => {
    const b = bench();
    b.audit.isUnread = true;
    await b.step();
    const id = await b.look();
    b.pause.cause = "switch";
    expect(refusalOf(await b.services.act(NAME, "start", id, ONE))).toEqual([409, "paused_on_page"]);
    b.pause.cause = null;
    b.helper.on.stop = () => NO_ANSWER;
    expect((await b.services.act(NAME, "stop", id, ONE)).status).toBe(202);
    const next = await b.look();
    expect(refusalOf(await b.services.act(NAME, "start", next, ONE))).toEqual([409, "action_under_way"]);
  });

  test("what was sent since the start is not taken up while its second row waits to be written", async () => {
    const b = bench();
    b.audit.isUnread = true;
    await b.step();
    const { id } = await b.press("stop");
    b.end(NAME, id, "done");
    b.audit.isBroken = true;
    await b.step();
    expect(b.reasons()).toEqual(["change"]);
    b.audit.isUnread = false;
    await b.steady(3);
    expect(b.service()?.asked).toBeNull();
    b.audit.isBroken = false;
    await b.steady(3);
    expect(b.reasons()).toEqual(["change", "change_done"]);
  });

  test("an open row is found behind any number of refusals", async () => {
    const refusals = Array.from({ length: 1_200 }, (_, i) =>
      changeRow("", T0 - SECOND - i, { decision: "deny", reason: "may_not_act", data: { verb: "start" } }),
    );
    const b = bench({ rows: [...refusals, changeRow(idOf(7), T0 - MINUTE)] });
    await b.step();
    expect(b.service()?.asked).toEqual({ verb: "start", sinceMs: T0 - MINUTE });
  });
});

describe("the trail", () => {
  test("joins the rows with the helper's operations by the preview's id, the newest first", async () => {
    const operations = [
      operationOf(idOf(9), { verb: "restart", beganAtMs: T0 - MINUTE, state: "done", endedAtMs: T0 - 30 * SECOND }),
      operationOf(idOf(3), {
        verb: "stop",
        beganAtMs: T0 - 5 * MINUTE,
        state: "done",
        endedAtMs: T0 - 4 * MINUTE,
        reason: "never-started",
      }),
    ];
    const b = bench({
      services: [serviceOf(NAME, { operations })],
      rows: [
        changeRow(idOf(0), T0 - 2 * MINUTE, { decision: "deny", reason: "action_under_way", data: { verb: "start" } }),
        secondRow(idOf(3), T0 - 4 * MINUTE, "change_done"),
        changeRow(idOf(3), T0 - 5 * MINUTE, { action: "host.service.stop" }),
        secondRow(idOf(2), T0 - 6 * MINUTE, "change_failed", { reason: "exited" }),
        changeRow(idOf(2), T0 - 7 * MINUTE, { who: null }),
      ],
    });
    await b.step();
    const expected: HostServiceAct[] = [
      {
        id: idOf(9),
        atMs: T0 - MINUTE,
        verb: "restart",
        who: null,
        outcome: "done",
        reason: null,
        // Of one that did not go through here it is the operation's own end.
        endedAtMs: T0 - 30 * SECOND,
      },
      { id: null, atMs: T0 - 2 * MINUTE, verb: "start", who: "Somebody Else", outcome: "refused", reason: "action_under_way" },
      {
        id: idOf(3),
        atMs: T0 - 5 * MINUTE,
        verb: "stop",
        who: "Somebody Else",
        outcome: "done",
        reason: "never-started",
        endedAtMs: T0 - 4 * MINUTE,
      },
      {
        id: idOf(2),
        atMs: T0 - 7 * MINUTE,
        verb: "start",
        who: "somebody",
        outcome: "failed",
        reason: "exited",
        endedAtMs: T0 - 6 * MINUTE,
      },
    ];
    expect(b.services.one(NAME, b.clock.atMs, ONE)).toMatchObject({ trailCut: false, service: { name: NAME } });
    expect(b.trail()).toEqual(expected);
  });

  test("its end is the time of the second row", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press();
    const sentAtMs = b.clock.atMs;
    await b.steady(3);
    b.end(NAME, id, "done");
    await b.step();
    expect(b.trail()).toEqual([
      {
        id,
        atMs: sentAtMs,
        verb: "start",
        who: "Name of person-1",
        outcome: "done",
        reason: null,
        endedAtMs: sentAtMs + 4 * SAMPLE_MS,
      },
    ]);
  });

  test("a stop without an instance is marked in its row, and told so after a restart too", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press("stop");
    expect(dataOf(b, "change")).toMatchObject({ preview: id, idle: true });
    b.end(NAME, id, "done");
    await b.step();
    expect(b.trail()).toMatchObject([{ verb: "stop", outcome: "done", idle: true }]);
    const anew = b.make();
    anew.sample(b.clock.atMs);
    await settled();
    expect(anew.one(NAME, b.clock.atMs, ONE).trail).toMatchObject([{ verb: "stop", idle: true }]);
  });

  test("a stop of one that did not end in time is not such a one: it may be there all the same", async () => {
    const b = bench({ services: [serviceOf(NAME, { states: { ...OFF, instance: say("failed", "stop-timeout") } })] });
    await b.step();
    await b.press("stop");
    expect(dataOf(b, "change")).not.toHaveProperty("idle");
  });

  test("a stop of one that runs, and a start of one that does not, are not", async () => {
    const running = bench({ services: [serviceOf(NAME, { states: READY })] });
    await running.step();
    await running.press("stop");
    const off = bench();
    await off.step();
    await off.press("start");
    for (const b of [running, off]) {
      expect(dataOf(b, "change")).not.toHaveProperty("idle");
      expect(b.trail()[0]).not.toHaveProperty("idle");
    }
  });

  test("is read once for a name and kept until the next row", async () => {
    const b = bench();
    await b.step();
    // The first list read none, as no row was open.
    b.audit.readsOf = 0;
    for (let i = 0; i < 5; i++) b.trail();
    expect(b.audit.readsOf).toBe(1);
    await b.press();
    b.trail();
    expect(b.audit.readsOf).toBe(2);
  });

  test("says when older ones were left out", async () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      changeRow(idOf(0), T0 - i * MINUTE, { decision: "deny", reason: "rate_limited", data: { verb: "start" } }),
    );
    const b = bench({ rows });
    const { trail, trailCut } = b.services.one(NAME, T0, ONE);
    expect(trail).toHaveLength(20);
    expect(trailCut).toBe(true);
  });

  /** So many acts that ended, each with its two rows, the newest first. */
  const endedActs = (count: number, fromMs = T0) =>
    Array.from({ length: count }, (_, i) => [
      secondRow(idOf(i + 1), fromMs - i * MINUTE, "change_done"),
      changeRow(idOf(i + 1), fromMs - i * MINUTE - 10 * SECOND),
    ]).flat();
  /** So many refused looks, each with a row that is no act. */
  const refusedLooks = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      changeRow(idOf(0), T0 - i, { action: "host.service.preview", decision: "deny", reason: "rate_limited", data: {} }),
    );

  test("counts acts and not rows: twenty that ended are all told, of more the newest twenty", () => {
    for (const [count, told, isCut] of [[11, 11, false], [20, 20, false], [21, 20, true]] as const) {
      const { trail, trailCut } = bench({ rows: endedActs(count) }).services.one(NAME, T0, ONE);
      expect([count, trail.length, trailCut]).toEqual([count, told, isCut]);
      expect(trail.every(({ outcome }) => outcome === "done")).toBe(true);
      expect(trail[0]?.atMs).toBe(T0 - 10 * SECOND);
    }
  });

  test("refused looks do not push an act out of it, until there is no room for more rows", () => {
    const rowsAfter = (looks: number) => [...refusedLooks(looks), ...endedActs(1, T0 - MINUTE)];
    const few = bench({ rows: rowsAfter(30) }).services.one(NAME, T0, ONE);
    expect(few).toMatchObject({ trail: [{ verb: "start", outcome: "done" }], trailCut: false });
    const many = bench({ rows: rowsAfter(200) }).services.one(NAME, T0, ONE);
    expect(many).toMatchObject({ trail: [], trailCut: true });
  });

  test("the same look sent twice is one entry, with the time of its last press", async () => {
    const b = bench();
    await b.step();
    const { id } = await b.press();
    await b.step();
    const lastAtMs = b.clock.atMs;
    b.helper.on.start = () =>
      line({
        verb: "start",
        atMs: lastAtMs,
        result: "begun",
        repeated: true,
        refusal: null,
        decision: decisionOf("begin"),
        service: b.helper.services[0],
      });
    expect((await b.services.act(NAME, "start", id, ONE)).status).toBe(200);
    b.end(NAME, id, "done");
    await b.step();
    expect(b.reasons()).toEqual(["change", "change", "change_done"]);
    expect(b.trail()).toEqual([
      {
        id,
        atMs: lastAtMs,
        verb: "start",
        who: "Name of person-1",
        outcome: "done",
        reason: null,
        endedAtMs: lastAtMs + SAMPLE_MS,
      },
    ]);
  });
});

describe("the data of a row", () => {
  const row = (more: Partial<HostServiceAuditRow>): HostServiceAuditRow => ({
    actorUserId: "person-1",
    action: "host.service.start",
    name: NAME,
    decision: "allow",
    reason: "change",
    data: { preview: idOf(1), revision: "9f2c41d07ab3", cards: [0, 4], grounds: { definition: true, "cards-idle": null }, example: true },
    ...more,
  });
  const changed = (more: Record<string, unknown>) => row({ data: { ...row({}).data, ...more } });

  test("what the rows of this part hold is let through", () => {
    const preview = idOf(1);
    for (const each of [
      row({}),
      changed({ idle: true }),
      row({ reason: "change_done", data: { preview } }),
      row({ reason: "change_unknown", data: { preview } }),
      row({ reason: "change_failed", data: { preview, reason: "not-begun" } }),
      row({ reason: "change_failed", data: { preview, reason: "grounds", ground: "cards-note" } }),
      row({ decision: "deny", reason: "may_not_act", data: { verb: "start" } }),
      row({ action: "host.service.read", decision: "deny", reason: "missing_role", name: null, data: {} }),
    ]) {
      expect(hostServiceAuditProblem(each)).toBeNull();
    }
  });

  test("a text, a path, a key, a name of an engine or a field too many is not", () => {
    const refused = [
      changed({ text: "a sentence of the host" }),
      changed({ engine: "an engine" }),
      changed({ revision: "/run/a/path" }),
      changed({ cards: ["4"] }),
      changed({ cards: [-1] }),
      changed({ grounds: { "a path/of": true } }),
      changed({ grounds: { definition: "the host's text" } }),
      changed({ example: "yes" }),
      changed({ idle: false }),
      changed({ preview: "short" }),
      row({ data: { preview: idOf(1) } }),
      row({ name: "/etc/passwd" }),
      row({ reason: "something" }),
      row({ reason: "change_failed", data: { preview: idOf(1), reason: "a free text" } }),
      row({ decision: "deny", reason: "a free text", data: { verb: "start" } }),
      row({ decision: "deny", reason: "may_not_act", data: { verb: "reboot" } }),
      row({ action: "host.service.preview" }),
    ];
    const written: HostServiceAuditRow[] = [];
    for (const each of refused) {
      expect(hostServiceAuditProblem(each)).not.toBeNull();
      expect(() => writeHostServiceRow({ write: (one) => written.push(one) }, each)).toThrow();
    }
    expect(written).toEqual([]);
  });

  test("no row has the host's text, the engine or the model", async () => {
    const b = bench();
    b.helper.grounds = [groundOf("cards-note", true, "a text of the host")];
    await b.step();
    await b.press();
    const written = JSON.stringify(b.audit.rows);
    for (const never of ["a text of the host", "an engine", "example-org"]) expect(written).not.toContain(never);
  });
});

describe("whoever looks causes nothing", () => {
  /** An hour with a start in it, and so many viewers who ask for everything at every step. */
  async function hour(viewers: number) {
    const b = bench();
    let id = "";
    for (let atStep = 0; atStep < (60 * MINUTE) / SAMPLE_MS; atStep++) {
      await b.step();
      if (atStep === 120) id = (await b.press()).id;
      if (atStep === 130) b.end(NAME, id, "done");
      for (let i = 0; i < viewers; i++) {
        const person = personOf("viewer-" + i);
        b.services.answer(b.clock.atMs, person);
        b.services.one(NAME, b.clock.atMs, person);
        b.services.one("nobody-knows", b.clock.atMs, person);
        b.services.summary(b.clock.atMs);
        b.services.told(b.clock.atMs);
      }
    }
    return { asked: b.verbs(), begun: b.reads.begun, open: b.reads.open, rows: b.reasons() };
  }

  test("an hour with a start in it is the same for 0, 1 and 10 viewers", async () => {
    const nobody = await hour(0);
    expect(nobody.asked).toHaveLength(nobody.begun.services + nobody.begun["service-actions"]);
    expect(nobody).toMatchObject({ begun: { "service-actions": 2 }, open: 0, rows: ["change", "change_done"] });
    expect(await hour(1)).toEqual(nobody);
    expect(await hour(10)).toEqual(nobody);
  });
});

describe("the stop of the server", () => {
  test("waits for a request under way, and its row is written", async () => {
    const b = bench();
    await b.step();
    const id = await b.look();
    const late = deferred<Reply>();
    b.helper.on.start = () => late.promise;
    const reply = b.services.act(NAME, "start", id, ONE);
    let isOver = false;
    const stop = b.services.stop().then(() => {
      isOver = true;
    });
    await settled();
    expect(isOver).toBe(false);
    late.resolve({ fault: "no-helper", sent: false });
    await stop;
    expect((await reply).status).toBe(503);
    expect(b.reasons()).toEqual(["change", "change_failed"]);
    await b.steady(3);
    expect(b.verbs()).toEqual(["list", "preview", "start"]);
  });

  test("not longer than 5 seconds, and not at all when nothing is under way", async () => {
    const b = bench();
    await b.services.stop();
    expect(b.timers).toEqual([]);
    const hanging = bench();
    hanging.helper.on.list = () => deferred<Reply>().promise;
    await hanging.step();
    const stop = hanging.services.stop();
    expect(hanging.timers.map(({ ms }) => ms)).toEqual([5 * SECOND]);
    hanging.timers[0]?.fn();
    await stop;
  });
});
