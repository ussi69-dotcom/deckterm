import { describe, expect, test } from "bun:test";
import { SYNTHETIC_CYCLE_MS } from "./host-monitor-synthetic";
import { HELPER_LIMIT_MS, askHelper, helperRequestLine, parseHelperAnswer } from "./host-services-contract";
import {
  createExampleHelper,
  createExampleHost,
  createExampleProvider,
  exampleServiceCards,
  helperInTurnsForTheRaceTest,
  type ExampleHelper,
  type ExampleHost,
  type ExampleSigns,
  type ExampleStep,
  type ExampleTurn,
} from "./host-services-example";
import type {
  HelperActionAnswer,
  HelperAnswer,
  HelperGround,
  HelperPreviewAnswer,
  HelperRequest,
  HelperService,
  HostServiceVerb,
} from "./host-services-types";

// The stand-in through its line, behind the parser of a real helper. A test changes the host, as the
// world would, and never the helper. The clock is the test's own, and nothing of the machine is read.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** The start of a cycle of the example cards. */
const T0 = SYNTHETIC_CYCLE_MS * 1_500_000;
/** The example's measurement has just ended; the next one begins 7 minutes later. */
const FREE = T0 + 16 * MINUTE;
const VERBS: readonly HostServiceVerb[] = ["start", "stop", "restart"];
const NAMES = ["chat-large", "chat-next", "chat-old", "embed-small", "rerank-small"];

/** The end of a helper in the middle of a request. */
class Killed extends Error {}

class Example {
  readonly clock: { ms: number };
  readonly host: ExampleHost;
  helper: ExampleHelper;
  /** What is done before each step. */
  atStep: ((step: ExampleStep, card?: number) => void) | null = null;

  constructor({ atMs = FREE, marks = true } = {}) {
    this.clock = { ms: atMs };
    this.host = createExampleHost({ now: () => this.clock.ms, marks });
    this.helper = this.made();
  }

  private made(): ExampleHelper {
    return createExampleHelper({
      host: this.host,
      now: () => this.clock.ms,
      steps: (step, card) => this.atStep?.(step, card),
    });
  }

  /** The helper is ended, and another one is started over the same host. */
  startHelperAnew(): void {
    this.atStep = null;
    this.helper = this.made();
  }

  pass(ms: number): void {
    this.clock.ms += ms;
  }

  exchange(request: HelperRequest) {
    return askHelper(createExampleProvider(this.helper), request, HELPER_LIMIT_MS);
  }

  private async answer(request: HelperRequest): Promise<HelperAnswer> {
    const exchange = await this.exchange(request);
    if (!exchange.ok) throw new Error("no answer: " + JSON.stringify(exchange));
    return exchange.answer;
  }

  async list(): Promise<HelperService[]> {
    const answer = await this.answer({ v: 1, verb: "list" });
    if (answer.verb !== "list") throw new Error("another verb");
    return answer.services;
  }

  async status(name: string): Promise<HelperService> {
    const answer = await this.answer({ v: 1, verb: "status", name });
    if (answer.verb !== "status") throw new Error("another verb");
    return answer.service;
  }

  async preview(name: string): Promise<HelperPreviewAnswer> {
    const answer = await this.answer({ v: 1, verb: "preview", name });
    if (answer.verb !== "preview") throw new Error("another verb");
    return answer;
  }

  async act(verb: HostServiceVerb, name: string, preview: string): Promise<HelperActionAnswer> {
    const answer = await this.answer({ v: 1, verb, name, preview });
    if (answer.verb === "list" || answer.verb === "status" || answer.verb === "preview") throw new Error("another verb");
    return answer;
  }

  /** A look, and the press on what it showed. */
  async press(verb: HostServiceVerb, name: string): Promise<HelperActionAnswer> {
    const { preview } = await this.preview(name);
    return this.act(verb, name, preview.id);
  }

  /** All that an action could have changed. */
  record(): string {
    const { services, marks } = this.host.world;
    return JSON.stringify([services, [...(marks ?? [])]]);
  }

  marks(): Array<[number, string, string]> {
    const { marks } = this.host.world;
    return [...(marks ?? [])]
      .map(([card, { holder, kind }]): [number, string, string] => [card, holder, kind])
      .sort(([a], [b]) => a - b);
  }

  /** The names of the steps from here on, in their order. */
  steps(): string[] {
    const seen: string[] = [];
    this.atStep = (step, card) => void seen.push(card === undefined ? step : step + " " + card);
    return seen;
  }
}

const RUN_MARKS: Array<[number, string, string]> = [0, 1, 2, 3].map((card) => [card, "measuring side", "measuring"]);

/** The four things of a service, each with since when. */
const told = ({ states }: HelperService): Array<Array<string | number | null>> => [
  [states.definition.state, states.definition.sinceMs],
  [states.instance.state, states.instance.sinceMs],
  [states.model.state, states.model.sinceMs],
  [states.intake.state, states.intake.sinceMs],
];
const statesOf = ({ states }: HelperService): string[] => [
  states.definition.state,
  states.instance.state,
  states.model.state,
  states.intake.state,
];
const groundOf = (grounds: HelperGround[], id: string): HelperGround => {
  const found = grounds.find((ground) => ground.id === id);
  if (!found) throw new Error("no ground " + id);
  return found;
};
const notMet = (grounds: HelperGround[]) => grounds.filter(({ met }) => met !== true).map(({ id }) => id);

const START_GROUNDS = [
  "definition",
  "not-taken-out",
  "not-running",
  "no-operation",
  "cards-note",
  "measuring-note",
  "measuring-over",
  "host-window",
  "cards-taken-for-it",
  "cards-idle",
];
const STOP_GROUNDS = ["service-there", "no-operation", "cards-note", "measuring-note", "measuring-over", "host-window"];
const RESTART_GROUNDS = [
  "definition",
  "not-taken-out",
  "service-there",
  "no-operation",
  "cards-note",
  "measuring-note",
  "measuring-over",
  "host-window",
  "cards-taken-for-it",
];

describe("the example services by the clock", () => {
  test("five services by name, each at its beginning", async () => {
    const h = new Example();
    const list = await h.list();
    expect(list.map(({ name }) => name)).toEqual(NAMES);
    expect(list.map(({ cards }) => cards)).toEqual([[4], [0, 1], [4], [5], [5]]);
    expect(list.map(statesOf)).toEqual([
      ["should-run", "running", "ready", "on"],
      ["should-be-off", "ended", "not-loaded", "off"],
      ["taken-out", "ended", "not-loaded", "off"],
      ["should-be-off", "ended", "not-loaded", "off"],
      ["should-run", "ended", "not-loaded", "off"],
    ]);
    expect(list.map(({ states }) => states.instance.reason)).toEqual([
      null,
      "never-started",
      "never-started",
      "never-started",
      "host-restarted",
    ]);
    // Nobody saw when the host was started anew.
    expect(list[4]!.states.instance.sinceMs).toBeNull();
    expect(list.map(({ container }) => container !== null)).toEqual([true, false, false, false, false]);
    expect(list.every(({ deciding }) => !deciding)).toBe(true);
    expect(h.marks()).toEqual([...RUN_MARKS, [4, "chat-large", "serving"]]);
    // The same service alone is told as in the list.
    for (const service of list) expect(await h.status(service.name)).toEqual(service);
  });

  test("embed-small: 5 s starting, 40 s loading, then ready, and wanted from its beginning", async () => {
    const h = new Example();
    const { service, ...answer } = await h.press("start", "embed-small");
    expect(answer).toMatchObject({ result: "begun", repeated: false, refusal: null, decision: { would: "begin" } });
    const starting = [["should-run", FREE], ["starting", FREE], ["not-loaded", FREE], ["off", FREE]];
    expect(told(service)).toEqual(starting);
    expect(service.container).toMatch(/^[0-9a-f]{12}$/);
    expect(service.operations).toEqual([
      { id: expect.any(String), verb: "start", state: "going", beganAtMs: FREE, endedAtMs: null, reason: null },
    ]);
    expect(h.marks()).toContainEqual([5, "embed-small", "serving"]);

    h.pass(5 * SECOND - 1);
    expect(told(await h.status("embed-small"))).toEqual(starting);
    h.pass(1);
    const loading = [["should-run", FREE], ["starting", FREE], ["loading", FREE + 5 * SECOND], ["off", FREE]];
    expect(told(await h.status("embed-small"))).toEqual(loading);
    h.pass(40 * SECOND - 1);
    expect(told(await h.status("embed-small"))).toEqual(loading);
    h.pass(1);
    const readyAt = FREE + 45 * SECOND;
    const ready = await h.status("embed-small");
    expect(told(ready)).toEqual([["should-run", FREE], ["running", readyAt], ["ready", readyAt], ["on", readyAt]]);
    expect(ready.operations[0]).toMatchObject({ state: "done", endedAtMs: readyAt, reason: null });
    expect(ready.container).toBe(service.container);
  });

  test("a state is a matter of the clock and not of how often somebody asks", async () => {
    const often = new Example();
    const once = new Example();
    for (const h of [often, once]) {
      await h.press("restart", "chat-large");
      await h.press("start", "rerank-small");
    }
    for (let second = 0; second < 70; second++) {
      often.pass(SECOND);
      await often.list();
    }
    once.pass(70 * SECOND);
    const withoutIds = (list: HelperService[]) =>
      list.map((service) => ({ ...service, operations: service.operations.map((operation) => ({ ...operation, id: "" })) }));
    expect(withoutIds(await once.list())).toEqual(withoutIds(await often.list()));
    expect(once.marks()).toEqual(often.marks());
  });

  test("chat-large: a stop finishes the requests for 10 s, ends in 5 s more and gives its card back", async () => {
    const h = new Example();
    const before = await h.status("chat-large");
    const readyAt = before.states.instance.sinceMs;
    const { decisions } = await h.preview("chat-large");
    expect(decisions.stop).toMatchObject({ would: "begin", effect: { cards: [4], endsRequests: 3, usualMs: 15 * SECOND } });
    const { service } = await h.press("stop", "chat-large");
    expect(told(service)).toEqual([["should-be-off", FREE], ["ending", FREE], ["ready", readyAt], ["finishing", FREE]]);
    h.pass(10 * SECOND - 1);
    expect(statesOf(await h.status("chat-large"))).toEqual(["should-be-off", "ending", "ready", "finishing"]);
    h.pass(1);
    const finished = FREE + 10 * SECOND;
    expect(told(await h.status("chat-large"))).toEqual([
      ["should-be-off", FREE], ["ending", FREE], ["unloading", finished], ["off", finished],
    ]);
    h.pass(5 * SECOND - 1);
    const ending = await h.status("chat-large");
    expect([ending.states.instance.state, ending.operations[0]!.state]).toEqual(["ending", "going"]);
    expect(h.marks()).toContainEqual([4, "chat-large", "serving"]);
    h.pass(1);
    const over = FREE + 15 * SECOND;
    const ended = await h.status("chat-large");
    expect(told(ended)).toEqual([["should-be-off", FREE], ["ended", over], ["not-loaded", over], ["off", over]]);
    expect([ended.states.instance.reason, ended.container]).toEqual([null, null]);
    expect(ended.operations[0]).toMatchObject({ verb: "stop", state: "done", endedAtMs: over, reason: null });
    expect(h.marks()).toEqual(RUN_MARKS);
    // And it can be started again.
    expect((await h.press("start", "chat-large")).result).toBe("begun");
  });

  test("chat-large: a restart ends it and starts it again, and keeps its card meanwhile", async () => {
    const h = new Example();
    const before = await h.status("chat-large");
    const { decision } = await h.press("restart", "chat-large");
    expect(decision).toMatchObject({ would: "begin", effect: { cards: [4], endsRequests: 3, usualMs: 60 * SECOND } });
    for (let second = 0; second < 60; second++) {
      const service = await h.status("chat-large");
      expect([second, service.states.instance.state]).toEqual([second, second < 15 ? "ending" : "starting"]);
      expect(service.operations[0]).toMatchObject({ verb: "restart", state: "going" });
      expect(h.marks()).toContainEqual([4, "chat-large", "serving"]);
      h.pass(SECOND);
    }
    const after = await h.status("chat-large");
    expect(statesOf(after)).toEqual(["should-run", "running", "ready", "on"]);
    expect(after.operations[0]).toMatchObject({ state: "done", endedAtMs: FREE + 60 * SECOND });
    expect(after.container).not.toBe(before.container);
    // Its mark is that of its first start, whose operation has left the two that are told. It is still its own.
    expect((await h.press("restart", "chat-large")).result).toBe("begun");
    h.pass(MINUTE);
    expect((await h.press("restart", "chat-large")).result).toBe("begun");
    h.pass(MINUTE);
    expect((await h.status("chat-large")).operations.map(({ verb, state }) => [verb, state])).toEqual([
      ["restart", "done"],
      ["restart", "done"],
    ]);
    expect((await h.press("stop", "chat-large")).result).toBe("begun");
    h.pass(15 * SECOND);
    await h.list();
    expect(h.marks()).toEqual(RUN_MARKS);
  });

  test("rerank-small: a start fails after 20 s, it is still wanted, and a stop only says leave it off", async () => {
    const h = new Example();
    expect((await h.press("start", "rerank-small")).result).toBe("begun");
    h.pass(20 * SECOND - 1);
    expect(statesOf(await h.status("rerank-small"))).toEqual(["should-run", "starting", "loading", "off"]);
    h.pass(1);
    const failed = await h.status("rerank-small");
    const at = FREE + 20 * SECOND;
    expect(statesOf(failed)).toEqual(["should-run", "failed", "failed", "off"]);
    expect(failed.states.instance).toMatchObject({ sinceMs: at, reason: "out-of-memory" });
    expect(failed.states.model).toMatchObject({ sinceMs: at, reason: "out-of-memory" });
    expect(failed.operations[0]).toMatchObject({ verb: "start", state: "failed", endedAtMs: at, reason: "out-of-memory" });
    expect([failed.container, h.marks()]).toEqual([null, [...RUN_MARKS, [4, "chat-large", "serving"]]]);

    const { decisions } = await h.preview("rerank-small");
    expect(decisions.stop).toMatchObject({ would: "begin", effect: { cards: [], endsRequests: 0 } });
    expect(decisions.stop.grounds.map(({ id }) => id)).toEqual(STOP_GROUNDS.slice(1));
    const { result, service } = await h.press("stop", "rerank-small");
    expect([result, service.states.definition.state, service.states.instance.state]).toEqual(["begun", "should-be-off", "failed"]);
    expect(service.operations[0]).toMatchObject({ verb: "stop", state: "done", beganAtMs: at, endedAtMs: at });
    // Now it is so already.
    expect((await h.press("stop", "rerank-small")).result).toBe("nothing");
  });

  test("beside embed-small the card of rerank-small is taken for serving", async () => {
    const h = new Example();
    await h.press("start", "embed-small");
    const { result, refusal, decision } = await h.press("start", "rerank-small");
    expect([result, refusal, notMet(decision.grounds)]).toEqual(["refused", "grounds", ["cards-taken-for-it", "cards-idle"]]);
    expect(groundOf(decision.grounds, "cards-taken-for-it")).toMatchObject({ met: false, cards: [5] });
  });

  test("chat-next is refused at any minute: the measuring side keeps the marks of its cards", async () => {
    const h = new Example({ atMs: T0 });
    for (let minute = 0; minute < 20; minute++) {
      const { result, refusal, decision } = await h.press("start", "chat-next");
      expect([minute, result, refusal]).toEqual([minute, "refused", "grounds"]);
      expect(groundOf(decision.grounds, "cards-taken-for-it")).toMatchObject({ met: false, cards: [0, 1] });
      h.pass(MINUTE);
    }
    expect(h.helper.looks()).toBe(0);
  });

  test("chat-old is refused as it is taken out, whatever else changes", async () => {
    const h = new Example();
    h.host.restart();
    const { decisions } = await h.preview("chat-old");
    expect([decisions.start.would, notMet(decisions.start.grounds)]).toEqual(["refuse", ["not-taken-out", "cards-idle"]]);
    expect([decisions.stop.would, decisions.restart.would]).toEqual(["nothing", "nothing"]);
  });

  test("from minute 3 to minute 16 of a cycle everything is refused, and the host says until when", async () => {
    for (const [minute, isOn] of [[2.99, false], [3, true], [9, true], [15.99, true], [16, false], [22.99, false], [23, true]] as const) {
      const h = new Example({ atMs: T0 + minute * MINUTE });
      const off = (await h.preview("embed-small")).decisions;
      const on = (await h.preview("chat-large")).decisions;
      const wants = isOn ? "refuse" : "begin";
      expect([minute, off.start.would, on.stop.would, on.restart.would]).toEqual([minute, wants, wants, wants]);
      for (const { grounds } of [off.start, on.stop, on.restart]) {
        expect(groundOf(grounds, "cards-note")).toMatchObject(
          isOn
            ? { met: false, cards: [0, 1, 2, 3], text: "the example's measurement is over at " + (minute === 23 ? "08:36 UTC" : "08:16 UTC") }
            : { met: true, cards: [], text: null },
        );
      }
    }
  });
});

describe("the grounds", () => {
  test("every ground of a verb is in the answer, in the order of the contract, and all are met when it can begin", async () => {
    const h = new Example();
    const off = (await h.preview("embed-small")).decisions;
    const on = (await h.preview("chat-large")).decisions;
    for (const [decision, ids] of [
      [off.start, START_GROUNDS],
      [on.stop, STOP_GROUNDS],
      [on.restart, RESTART_GROUNDS],
    ] as const) {
      expect(decision.grounds.map(({ id }) => id)).toEqual([...ids]);
      expect([decision.would, notMet(decision.grounds)]).toEqual(["begin", []]);
      expect(decision.grounds.every(({ seenAtMs }) => seenAtMs === FREE)).toBe(true);
    }
    expect(off.start.effect).toEqual({ cards: [5], endsRequests: null, usualMs: 45 * SECOND });
    // What is so already has its grounds too, and no effect.
    const effect = { cards: [], endsRequests: null, usualMs: null };
    expect(on.start).toMatchObject({ would: "nothing", effect });
    expect([on.start.grounds.map(({ id }) => id), notMet(on.start.grounds)]).toEqual([
      START_GROUNDS,
      ["not-running", "cards-idle"],
    ]);
    expect(off.stop).toMatchObject({ would: "nothing", effect });
    expect(off.restart).toMatchObject({ would: "nothing", effect });
    expect(notMet(off.restart.grounds)).toEqual(["service-there"]);
  });

  const cases: Array<{ what: string; id: string; met: boolean | null; cards?: number[]; change: (host: ExampleHost) => void }> = [
    { what: "the definition is not complete", id: "definition", met: false, change: (host) => void (host.service("embed-small").definition.complete = false) },
    { what: "the definition cannot be checked", id: "definition", met: null, change: (host) => void (host.service("embed-small").definition.complete = null) },
    { what: "it is taken out", id: "not-taken-out", met: false, change: (host) => void (host.service("embed-small").definition.state = "taken-out") },
    { what: "the file names a card", id: "cards-note", met: false, cards: [2], change: ({ world }) => void (world.signs.cardsNote = [2]) },
    { what: "the file cannot be read", id: "cards-note", met: null, change: ({ world }) => void (world.signs.cardsNote = "unreadable") },
    { what: "the note says that something runs", id: "measuring-note", met: false, change: ({ world }) => void (world.signs.measuringNote = "running") },
    { what: "the note is missing", id: "measuring-note", met: null, change: ({ world }) => void (world.signs.measuringNote = "missing") },
    { what: "the note is old", id: "measuring-note", met: null, change: ({ world }) => void (world.signs.measuringNote = "old") },
    { what: "the file contradicts the note", id: "measuring-note", met: null, change: ({ world }) => void (world.signs.cardsNote = [2]) },
    { what: "the record contradicts the note", id: "measuring-note", met: null, change: ({ world }) => void (world.signs.measurementOpen = true) },
    { what: "a start has no end", id: "measuring-over", met: false, change: ({ world }) => void (world.signs.measurementOpen = true) },
    { what: "the record cannot be read", id: "measuring-over", met: null, change: ({ world }) => void (world.signs.measurementOpen = null) },
    { what: "the operator has a window", id: "host-window", met: false, change: ({ world }) => void (world.signs.hostWindow = true) },
    { what: "the window is not known", id: "host-window", met: null, change: ({ world }) => void (world.signs.hostWindow = null) },
    {
      what: "somebody has the mark",
      id: "cards-taken-for-it",
      met: false,
      cards: [5],
      change: (host) => void host.takeMark(5, { holder: "measuring side", kind: "measuring", operation: null }),
    },
    { what: "there are no marks", id: "cards-taken-for-it", met: null, cards: [5], change: ({ world }) => void (world.marks = null) },
    { what: "somebody without a mark is on the card", id: "cards-idle", met: false, cards: [5], change: ({ world }) => void world.others.set(5, ["somebody"]) },
    { what: "the look fails", id: "cards-idle", met: null, cards: [5], change: ({ world }) => void world.unreadable.add(5) },
  ];

  test("each one, not met or not known, refuses the start and is told with its time", async () => {
    for (const { what, id, met, cards, change } of cases) {
      const h = new Example();
      change(h.host);
      const before = h.record();
      const { decisions, preview } = await h.preview("embed-small");
      const { would, grounds } = decisions.start;
      expect({ what, would, ids: grounds.map((ground) => ground.id) }).toEqual({ what, would: "refuse", ids: START_GROUNDS });
      const ground = groundOf(grounds, id);
      expect({ what, met: ground.met, seenAtMs: ground.seenAtMs }).toEqual({ what, met, seenAtMs: FREE });
      if (cards) expect({ what, cards: ground.cards }).toEqual({ what, cards });
      if (id !== "cards-idle") {
        expect({ what, idle: groundOf(grounds, "cards-idle") }).toEqual({
          what,
          idle: { id: "cards-idle", met: null, source: "driver", seenAtMs: null, cards: [5], text: null },
        });
      }
      const { result, refusal } = await h.act("start", "embed-small", preview.id);
      expect({ what, result, refusal }).toEqual({ what, result: "refused", refusal: "grounds" });
      expect(h.record()).toBe(before);
    }
  });

  test("while an operation goes on: a restart is refused, a start is so already, a stop may take its place", async () => {
    const h = new Example();
    await h.press("start", "embed-small");
    const starting = (await h.preview("embed-small")).decisions;
    expect([starting.start.would, starting.stop.would, starting.restart.would]).toEqual(["nothing", "begin", "refuse"]);
    expect(notMet(starting.restart.grounds)).toEqual(["no-operation"]);
    await h.press("stop", "embed-small");
    const ending = (await h.preview("embed-small")).decisions;
    expect([ending.start.would, ending.stop.would, ending.restart.would]).toEqual(["refuse", "refuse", "refuse"]);
    expect(notMet(ending.stop.grounds)).toEqual(["no-operation"]);
    expect((await h.press("start", "embed-small")).refusal).toBe("grounds");
  });

  test("no answer has another text than the two of the contract", async () => {
    const texts = new Set<string>();
    for (const marks of [true, false]) {
      const h = new Example({ atMs: T0, marks });
      for (let minute = 0; minute < 20; minute++) {
        for (const name of NAMES) {
          const { decisions } = await h.preview(name);
          for (const verb of VERBS) for (const { text } of decisions[verb].grounds) if (text !== null) texts.add(text);
        }
        h.pass(MINUTE);
      }
    }
    expect([...texts].sort()).toEqual(["no exclusive mark exists yet", "the example's measurement is over at 08:16 UTC"]);
  });
});

describe("the order of looking", () => {
  const signs: Array<Partial<ExampleSigns>> = [
    { cardsNote: [2] },
    { cardsNote: "unreadable" },
    { measuringNote: "running" },
    { measuringNote: "missing" },
    { measuringNote: "old" },
    { measurementOpen: true },
    { measurementOpen: null },
    { hostWindow: true },
    { hostWindow: null },
  ];

  test("the cards are looked at exactly once when all before is met, and never else", async () => {
    const met = new Example();
    const { preview } = await met.preview("embed-small");
    expect(met.helper.looks()).toBe(1);
    // The press looks once more, for itself.
    await met.act("start", "embed-small", preview.id);
    expect(met.helper.looks()).toBe(2);

    for (const sign of signs) {
      const h = new Example();
      Object.assign(h.host.world.signs, sign);
      await h.press("start", "embed-small");
      expect({ sign, looks: h.helper.looks() }).toEqual({ sign, looks: 0 });
    }
    const without = new Example({ marks: false });
    await without.press("start", "embed-small");
    expect(without.helper.looks()).toBe(0);
  });

  test("a stop, a restart, a list and a status never look", async () => {
    const h = new Example();
    await h.list();
    await h.status("embed-small");
    await h.press("restart", "chat-large");
    h.pass(MINUTE);
    await h.press("stop", "chat-large");
    expect([h.helper.looks(), h.helper.requests()]).toEqual([0, 6]);
  });

  test("an id that is not valid makes nobody look", async () => {
    const h = new Example();
    const { preview } = await h.preview("embed-small");
    h.pass(MINUTE);
    const { refusal, decision } = await h.act("start", "embed-small", preview.id);
    expect([refusal, h.helper.looks()]).toEqual(["preview-expired", 1]);
    expect(groundOf(decision.grounds, "cards-idle")).toMatchObject({ met: null, seenAtMs: null });
  });

  test("a measurement anywhere: with each sign alone all three are refused, and nothing changes", async () => {
    for (const sign of signs) {
      const h = new Example();
      Object.assign(h.host.world.signs, sign);
      const before = h.record();
      for (const [verb, name] of [["start", "embed-small"], ["stop", "chat-large"], ["restart", "chat-large"]] as const) {
        const { result, refusal } = await h.press(verb, name);
        expect({ sign, verb, result, refusal }).toEqual({ sign, verb, result: "refused", refusal: "grounds" });
      }
      expect({ sign, record: h.record() }).toEqual({ sign, record: before });
    }
  });
});

describe("the marks", () => {
  test("on a host without marks every start is refused, and the host says why", async () => {
    const h = new Example({ marks: false });
    for (const name of NAMES.filter((each) => each !== "chat-large")) {
      const { result, refusal, decision } = await h.press("start", name);
      expect([name, result, refusal]).toEqual([name, "refused", "grounds"]);
      expect(groundOf(decision.grounds, "cards-taken-for-it")).toMatchObject({
        met: null,
        seenAtMs: FREE,
        text: "no exclusive mark exists yet",
      });
    }
    // What runs there can still be ended.
    expect((await h.press("stop", "chat-large")).result).toBe("begun");
    h.pass(15 * SECOND);
    expect((await h.status("chat-large")).operations[0]).toMatchObject({ verb: "stop", state: "done" });
  });

  test("a mark that is left refuses the start, and no call and no new helper clears it", async () => {
    for (const holder of ["rerank-small", "embed-small"]) {
      const h = new Example();
      h.host.takeMark(5, { holder, kind: "serving", operation: "ab".repeat(16) });
      for (let turn = 0; turn < 3; turn++) {
        await h.list();
        const { result, decision } = await h.press("start", "embed-small");
        expect([holder, result, notMet(decision.grounds)]).toEqual([holder, "refused", ["cards-taken-for-it", "cards-idle"]]);
        await h.press("stop", "rerank-small");
        expect(h.marks()).toContainEqual([5, holder, "serving"]);
        h.startHelperAnew();
      }
      // The operator clears it by hand.
      h.host.world.marks!.delete(5);
      expect((await h.press("start", "embed-small")).result).toBe("begun");
    }
  });

  test("a sign that comes between the marks and the launch: nothing is launched, the marks are given back", async () => {
    for (const byClock of [false, true]) {
      const h = new Example({ atMs: byClock ? T0 + 3 * MINUTE - 1 : FREE });
      const { preview } = await h.preview("embed-small");
      const before = h.record();
      const seen: string[] = [];
      h.atStep = (step) => {
        seen.push(step);
        if (step !== "check-signs-again") return;
        expect(h.marks()).toContainEqual([5, "embed-small", "serving"]);
        if (byClock) h.pass(1);
        else h.host.world.signs.cardsNote = [2];
      };
      const { result, refusal, decision } = await h.act("start", "embed-small", preview.id);
      expect([result, refusal, decision.would]).toEqual(["refused", "grounds", "refuse"]);
      expect(groundOf(decision.grounds, "cards-note").met).toBe(false);
      expect(seen).toEqual(["lock", "check", "look-at-cards", "mark", "check-signs-again", "answer"]);
      expect(h.record()).toBe(before);
    }
  });

  test("a mark that somebody takes in between: the ones just taken are given back", async () => {
    const h = new Example();
    h.host.restart();
    h.host.service("embed-small").definition.cards = [5, 4];
    const { preview } = await h.preview("embed-small");
    h.atStep = (step, card) => {
      if (step === "mark" && card === 5) h.host.takeMark(5, { holder: "measuring side", kind: "measuring", operation: null });
    };
    const { result, refusal, decision } = await h.act("start", "embed-small", preview.id);
    expect([result, refusal]).toEqual(["refused", "grounds"]);
    expect(groundOf(decision.grounds, "cards-taken-for-it")).toMatchObject({ met: false, cards: [5] });
    expect(h.marks()).toEqual([[5, "measuring side", "measuring"]]);
  });
});

describe("the id of a preview", () => {
  test("used twice it answers the same operation and begins nothing more, also after the clock has gone on", async () => {
    const h = new Example();
    const { preview } = await h.preview("embed-small");
    const first = await h.act("start", "embed-small", preview.id);
    expect([first.result, first.repeated, first.service.operations[0]!.id]).toEqual(["begun", false, preview.id]);
    const before = h.record();
    expect(await h.act("start", "embed-small", preview.id)).toMatchObject({ result: "begun", repeated: true, refusal: null });
    expect(h.record()).toBe(before);
    h.pass(5 * MINUTE);
    const late = await h.act("start", "embed-small", preview.id);
    expect(late).toMatchObject({ result: "begun", repeated: true, service: { operations: [{ id: preview.id, state: "done" }] } });
    // For another verb it is no look any more, and it has begun nothing of that.
    expect(await h.act("stop", "embed-small", preview.id)).toMatchObject({ result: "refused", refusal: "preview-changed" });
  });

  test("a second start with a new preview answers nothing", async () => {
    const h = new Example();
    await h.press("start", "embed-small");
    const before = h.record();
    expect(await h.press("start", "embed-small")).toMatchObject({ result: "nothing", repeated: false, refusal: null });
    expect(h.record()).toBe(before);
  });

  test("an id whose operation has left the newest two begins nothing within its minute", async () => {
    const h = new Example();
    const { preview } = await h.preview("rerank-small");
    expect((await h.act("stop", "rerank-small", preview.id)).result).toBe("begun");
    await h.press("start", "rerank-small");
    await h.press("stop", "rerank-small");
    h.pass(15 * SECOND);
    const before = (await h.status("rerank-small")).operations;
    expect(await h.act("stop", "rerank-small", preview.id)).toMatchObject({ result: "refused", refusal: "preview-unknown" });
    expect((await h.status("rerank-small")).operations).toEqual(before);
  });

  test("it is valid for 60 seconds, and only for the service it was given for", async () => {
    for (const [ms, result] of [[MINUTE - 1, "begun"], [MINUTE, "refused"]] as const) {
      const h = new Example();
      const { preview } = await h.preview("embed-small");
      expect(preview.validForMs).toBe(MINUTE);
      h.pass(ms);
      expect(await h.act("start", "embed-small", preview.id)).toMatchObject({
        result,
        refusal: result === "begun" ? null : "preview-expired",
      });
    }
    const h = new Example();
    const { preview } = await h.preview("embed-small");
    const before = h.record();
    expect(await h.act("start", "rerank-small", preview.id)).toMatchObject({ result: "refused", refusal: "preview-unknown" });
    expect(await h.act("start", "embed-small", "0".repeat(32))).toMatchObject({ result: "refused", refusal: "preview-unknown" });
    expect(h.record()).toBe(before);
  });

  test("whatever changed between the look and the press refuses it, in either direction", async () => {
    const sign = (change: Partial<ExampleSigns>) => ({ world }: ExampleHost) => void Object.assign(world.signs, change);
    type Change = {
      what: string;
      verb: HostServiceVerb;
      name: string;
      before?: (host: ExampleHost) => void;
      change: (host: ExampleHost) => void;
    };
    const changes: Change[] = [
      { what: "the revision", verb: "start", name: "embed-small", change: (host) => void (host.service("embed-small").definition.revision = "0".repeat(12)) },
      { what: "the revision", verb: "stop", name: "chat-large", change: (host) => void (host.service("chat-large").definition.revision = "0".repeat(12)) },
      {
        what: "the cards",
        verb: "start",
        name: "embed-small",
        before: (host) => host.restart(),
        change: (host) => void (host.service("embed-small").definition.cards = [4, 5]),
      },
      { what: "a sign comes", verb: "stop", name: "chat-large", change: sign({ hostWindow: true }) },
      { what: "a sign goes", verb: "stop", name: "chat-large", before: sign({ hostWindow: true }), change: sign({ hostWindow: false }) },
      { what: "a sign comes", verb: "start", name: "embed-small", change: sign({ measuringNote: "old" }) },
      { what: "a sign goes", verb: "start", name: "embed-small", before: sign({ cardsNote: [2] }), change: sign({ cardsNote: null }) },
      { what: "not met is not the same as not known", verb: "restart", name: "chat-large", before: sign({ hostWindow: true }), change: sign({ hostWindow: null }) },
      {
        what: "a mark is taken",
        verb: "start",
        name: "embed-small",
        change: (host) => void host.takeMark(5, { holder: "measuring side", kind: "measuring", operation: null }),
      },
      { what: "somebody comes to the card", verb: "start", name: "embed-small", change: ({ world }) => void world.others.set(5, ["somebody"]) },
      {
        what: "somebody leaves the card",
        verb: "start",
        name: "embed-small",
        before: ({ world }) => void world.others.set(5, ["somebody"]),
        change: ({ world }) => void world.others.delete(5),
      },
      { what: "the instance is gone", verb: "stop", name: "chat-large", change: (host) => host.restart() },
    ];
    for (const { what, verb, name, before, change } of changes) {
      const h = new Example();
      before?.(h.host);
      const { preview } = await h.preview(name);
      change(h.host);
      const record = h.record();
      const { result, refusal } = await h.act(verb, name, preview.id);
      expect({ what, verb, result, refusal }).toEqual({ what, verb, result: "refused", refusal: "preview-changed" });
      expect(h.record()).toBe(record);
    }
  });

  test("another instance of the same service is a change too, though every ground is as before", async () => {
    const h = new Example();
    const { preview } = await h.preview("chat-large");
    await h.press("restart", "chat-large");
    h.pass(20 * SECOND);
    expect((await h.status("chat-large")).states.instance.state).toBe("starting");
    expect(await h.act("stop", "chat-large", preview.id)).toMatchObject({ result: "refused", refusal: "preview-changed" });
  });
});

describe("what is wanted", () => {
  const wanted = async (h: Example, name: string) => (await h.status(name)).states.definition.state;

  test("a stop in the middle of a start takes its place, and the start ends as failed", async () => {
    for (const [afterMs, model] of [[2 * SECOND, "not-loaded"], [20 * SECOND, "unloading"]] as const) {
      const h = new Example();
      await h.press("start", "embed-small");
      h.pass(afterMs);
      const { result, service } = await h.press("stop", "embed-small");
      const at = FREE + afterMs;
      expect([result, statesOf(service)]).toEqual(["begun", ["should-be-off", "ending", model, "off"]]);
      expect(service.operations.map(({ verb, state, endedAtMs, reason }) => [verb, state, endedAtMs, reason])).toEqual([
        ["stop", "going", null, null],
        ["start", "failed", at, "stopped"],
      ]);
      h.pass(15 * SECOND);
      const ended = await h.status("embed-small");
      expect(ended.states.instance).toMatchObject({ state: "ended", sinceMs: at + 15 * SECOND, reason: "stopped" });
      expect(ended.operations[0]).toMatchObject({ verb: "stop", state: "done" });
      expect(h.marks()).toEqual([...RUN_MARKS, [4, "chat-large", "serving"]]);
    }
  });

  test("a start that begins sets should run, a stop that begins sets should be off, a refusal sets nothing", async () => {
    const h = new Example();
    h.host.world.signs.hostWindow = true;
    await h.press("start", "embed-small");
    await h.press("stop", "chat-large");
    expect([await wanted(h, "embed-small"), await wanted(h, "chat-large")]).toEqual(["should-be-off", "should-run"]);
    h.host.world.signs.hostWindow = false;
    await h.press("start", "embed-small");
    await h.press("stop", "chat-large");
    expect([await wanted(h, "embed-small"), await wanted(h, "chat-large")]).toEqual(["should-run", "should-be-off"]);
    // Also a stop that finds nothing to end, and a restart of what should be off.
    await h.press("stop", "rerank-small");
    expect(await wanted(h, "rerank-small")).toBe("should-be-off");
    h.pass(MINUTE);
    h.host.service("embed-small").definition.state = "should-be-off";
    expect((await h.press("restart", "embed-small")).result).toBe("begun");
    expect(await wanted(h, "embed-small")).toBe("should-run");
  });

  test("a stop that fails leaves should be off, the instance and its mark; it can be stopped again", async () => {
    const h = new Example();
    h.host.service("chat-large").instance!.hangs = true;
    await h.press("stop", "chat-large");
    h.pass(MINUTE - 1);
    expect((await h.status("chat-large")).states.instance.state).toBe("ending");
    h.pass(1);
    const service = await h.status("chat-large");
    expect([service.states.definition.state, service.states.instance.state]).toEqual(["should-be-off", "running"]);
    expect(service.operations[0]).toMatchObject({ verb: "stop", state: "failed", endedAtMs: FREE + MINUTE, reason: "stop-timeout" });
    expect(h.marks()).toContainEqual([4, "chat-large", "serving"]);
    h.host.service("chat-large").instance!.hangs = false;
    expect((await h.press("stop", "chat-large")).result).toBe("begun");
    h.pass(15 * SECOND);
    expect((await h.status("chat-large")).states.instance.state).toBe("ended");
  });

  test("taken out stays through a stop", async () => {
    const h = new Example();
    h.host.service("chat-large").definition.state = "taken-out";
    const { decisions } = await h.preview("chat-large");
    expect([decisions.stop.would, decisions.restart.would]).toEqual(["begin", "refuse"]);
    expect((await h.press("stop", "chat-large")).service.states.definition.state).toBe("taken-out");
    h.pass(15 * SECOND);
    expect(statesOf(await h.status("chat-large"))).toEqual(["taken-out", "ended", "not-loaded", "off"]);
  });
});

describe("started anew", () => {
  test("the host: no instance, no mark, wanted as before, and nothing starts within an hour", async () => {
    const h = new Example();
    await h.press("start", "embed-small");
    h.host.restart();
    const seen = await h.list();
    expect(seen.map(({ states }) => states.definition.state)).toEqual([
      "should-run",
      "should-be-off",
      "taken-out",
      "should-run",
      "should-run",
    ]);
    for (const name of ["chat-large", "embed-small"]) {
      const { states, container } = seen.find((service) => service.name === name)!;
      expect([name, states.instance.state, states.instance.reason, states.instance.sinceMs, container]).toEqual([
        name,
        "ended",
        "host-restarted",
        null,
        null,
      ]);
    }
    // The start that was going on can not end well any more.
    expect(seen[3]!.operations[0]).toMatchObject({ verb: "start", state: "failed", reason: "host-restarted" });
    expect(h.marks()).toEqual([]);
    const steps = h.steps();
    const before = h.record();
    for (let minute = 0; minute < 60; minute++) {
      h.pass(MINUTE);
      await h.list();
    }
    expect([h.record(), steps]).toEqual([before, []]);
  });

  test("the host in the middle of a stop: the stop is done", async () => {
    const h = new Example();
    await h.press("stop", "chat-large");
    h.pass(5 * SECOND);
    h.host.restart();
    expect((await h.status("chat-large")).operations[0]).toMatchObject({ verb: "stop", state: "done", reason: null });
  });

  test("the helper: it knows no preview of before, but what is on record", async () => {
    const h = new Example();
    const unused = (await h.preview("chat-large")).preview.id;
    const used = (await h.preview("embed-small")).preview.id;
    await h.act("start", "embed-small", used);
    h.startHelperAnew();
    const before = h.record();
    expect(await h.act("stop", "chat-large", unused)).toMatchObject({ result: "refused", refusal: "preview-unknown" });
    expect(await h.act("start", "embed-small", used)).toMatchObject({ result: "begun", repeated: true });
    expect(h.record()).toBe(before);
  });

  test("the helper ended before each step of a start: begun when it is on record, else never", async () => {
    const order: Array<[ExampleStep, number]> = [
      ["lock", 0], ["check", 0], ["look-at-cards", 0], ["mark", 0], ["check-signs-again", 1], ["write-down", 1], ["launch", 2], ["answer", 3],
    ];
    for (const [last, how] of order) {
      const h = new Example();
      const { preview } = await h.preview("embed-small");
      h.atStep = (step) => {
        if (step === last) throw new Killed();
      };
      const request: HelperRequest = { v: 1, verb: "start", name: "embed-small", preview: preview.id };
      expect(await h.exchange(request)).toMatchObject({ ok: false, state: "no-answer", begun: "not-known" });
      const hasMark = () => h.marks().some(([card]) => card === 5);
      expect([last, hasMark()]).toEqual([last, how > 0]);
      h.startHelperAnew();
      const { states, operations } = await h.status("embed-small");
      if (how < 2) {
        expect([last, operations, states.definition.state]).toEqual([last, [], "should-be-off"]);
        // A mark without a record is not given back by a program.
        expect([last, hasMark()]).toEqual([last, how === 1]);
        expect((await h.act("start", "embed-small", preview.id)).refusal).toBe("preview-unknown");
      } else {
        expect([last, operations[0]!.id, states.definition.state]).toEqual([last, preview.id, "should-run"]);
        expect(operations[0]).toMatchObject(how === 2 ? { state: "failed", reason: "not-known" } : { state: "going" });
        // Nothing was launched: its record names the mark, so it is given back.
        expect([last, hasMark()]).toEqual([last, how === 3]);
        expect(await h.act("start", "embed-small", preview.id)).toMatchObject({ result: "begun", repeated: true });
      }
    }
  });

  test("a helper that was ended by a step is a new one at the next request", async () => {
    const h = new Example();
    const { preview } = await h.preview("chat-large");
    h.atStep = () => {
      throw new Killed();
    };
    expect(() => h.helper.ask(helperRequestLine({ v: 1, verb: "stop", name: "chat-large", preview: preview.id })!)).toThrow(Killed);
    h.atStep = null;
    expect((await h.act("stop", "chat-large", preview.id)).refusal).toBe("preview-unknown");
    expect((await h.press("stop", "chat-large")).result).toBe("begun");
  });
});

describe("one request", () => {
  test("the steps of each verb, and of an end", async () => {
    const h = new Example();
    h.host.restart();
    h.host.service("embed-small").definition.cards = [5, 4];
    const steps = h.steps();
    const taken = () => steps.splice(0);
    await h.press("start", "embed-small");
    expect(taken()).toEqual([
      "lock", "check", "look-at-cards", "mark 4", "mark 5", "check-signs-again", "write-down", "launch", "answer",
    ]);
    h.pass(45 * SECOND);
    await h.list();
    expect(taken()).toEqual([]);
    const { preview } = await h.preview("embed-small");
    await h.act("restart", "embed-small", preview.id);
    expect(taken()).toEqual(["lock", "check", "check-signs-again", "write-down", "answer"]);
    await h.act("restart", "embed-small", preview.id);
    expect(taken()).toEqual(["lock", "check", "answer"]);
    h.pass(10 * SECOND);
    await h.list();
    expect(taken()).toEqual(["finish"]);
    h.pass(5 * SECOND);
    await h.list();
    expect(taken()).toEqual(["end", "confirm", "launch"]);
    h.pass(45 * SECOND);
    await h.press("stop", "embed-small");
    expect(taken()).toEqual(["lock", "check", "check-signs-again", "write-down", "answer"]);
    h.pass(15 * SECOND);
    await h.list();
    expect(taken()).toEqual(["finish", "end", "confirm", "give-back"]);
  });

  test("a restart on more cards takes their marks, one on fewer gives the others back", async () => {
    const h = new Example();
    const { definition } = h.host.service("chat-large");
    definition.cards = [4, 5];
    const steps = h.steps();
    await h.press("restart", "chat-large");
    expect(steps).toContain("mark 5");
    expect(steps).not.toContain("mark 4");
    h.pass(MINUTE);
    await h.list();
    expect(h.marks()).toEqual([...RUN_MARKS, [4, "chat-large", "serving"], [5, "chat-large", "serving"]]);
    definition.cards = [5];
    await h.press("restart", "chat-large");
    h.pass(MINUTE);
    expect((await h.status("chat-large")).states.instance.state).toBe("running");
    expect(h.marks()).toEqual([...RUN_MARKS, [5, "chat-large", "serving"]]);
  });

  test("only inside a request for a service it is being decided, and another request for it is told busy", async () => {
    const h = new Example();
    const { preview } = await h.preview("embed-small");
    const line = (request: HelperRequest) => helperRequestLine(request)!;
    const seen: Array<[string, boolean, boolean]> = [];
    const inside: string[] = [];
    h.atStep = (step) => {
      // What is asked in here has steps of its own, which are not looked into.
      const outer = h.atStep;
      h.atStep = null;
      const isDeciding = (name: string) => {
        const asked: HelperRequest = { v: 1, verb: "status", name };
        const parsed = parseHelperAnswer(h.helper.ask(line(asked)), asked);
        if (parsed.kind !== "answer" || parsed.answer.verb !== "status") throw new Error("no status");
        return parsed.answer.service.deciding;
      };
      seen.push([step, isDeciding("embed-small"), isDeciding("chat-large")]);
      if (step === "launch") {
        inside.push(h.helper.ask(line({ v: 1, verb: "stop", name: "embed-small", preview: preview.id })));
        inside.push(h.helper.ask(line({ v: 1, verb: "preview", name: "embed-small" })));
      }
      h.atStep = outer;
    };
    const answer = await h.act("start", "embed-small", preview.id);
    expect(seen).toEqual([
      ["lock", false, false],
      ["check", true, false],
      ["look-at-cards", true, false],
      ["mark", true, false],
      ["check-signs-again", true, false],
      ["write-down", true, false],
      ["launch", true, false],
      ["answer", true, false],
    ]);
    const busy = '{"v":1,"ok":false,"error":"busy","speaks":[1]}';
    expect(inside).toEqual([busy, busy]);
    expect([answer.result, answer.service.deciding]).toEqual(["begun", false]);
    expect((await h.status("embed-small")).deciding).toBe(false);
  });

  test("a line that is not exactly a request is the contract's error, and nothing changes", () => {
    const h = new Example();
    const before = h.record();
    const id = "0".repeat(32);
    const lines: Array<[string, string]> = [
      ["", "bad-request"],
      ["no json", "bad-request"],
      ["[]", "bad-request"],
      ["null", "bad-request"],
      ["{}", "bad-request"],
      ['{"v":"1","verb":"list"}', "bad-request"],
      ['{"v":1}', "bad-request"],
      ['{"v":1,"verb":"list","name":"chat-large"}', "bad-request"],
      ['{"v":1,"verb":"list"}\n{"v":1,"verb":"list"}', "bad-request"],
      ['{"v":1,"verb":"list"}\n\n', "bad-request"],
      ['{"v":1,"verb":"status"}', "bad-request"],
      ['{"v":1,"verb":"status","name":"Chat"}', "bad-request"],
      ['{"v":1,"verb":"status","name":"chat-large","force":true}', "bad-request"],
      ['{"v":1,"verb":"preview","name":"chat-large","preview":"' + id + '"}', "bad-request"],
      ['{"v":1,"verb":"stop","name":"chat-large"}', "bad-request"],
      ['{"v":1,"verb":"stop","name":"chat-large","preview":"0"}', "bad-request"],
      ['{"v":1,"verb":"list"}' + " ".repeat(491), "bad-request"],
      ['{"v":2,"verb":"targets","more":1}', "unsupported-version"],
      ['{"v":1,"verb":"remove","name":"chat-large"}', "unknown-verb"],
      ['{"v":1,"verb":"status","name":"chat-small"}', "unknown-name"],
      ['{"v":1,"verb":"stop","name":"chat-small","preview":"' + id + '"}', "unknown-name"],
    ];
    for (const [line, error] of lines) {
      expect({ line, answer: JSON.parse(h.helper.ask(line)) as unknown }).toEqual({ line, answer: { v: 1, ok: false, error, speaks: [1] } });
    }
    expect(h.record()).toBe(before);
    expect(h.helper.requests()).toBe(lines.length);
    // With and without the line feed, and up to 512 bytes with it.
    for (const line of ['{"v":1,"verb":"list"}', '{"v":1,"verb":"list"}\n', '{"v":1,"verb":"list"}' + " ".repeat(490)]) {
      const answer = h.helper.ask(line);
      expect([line, parseHelperAnswer(answer, { v: 1, verb: "list" }).kind, answer.includes("\n")]).toEqual([line, "answer", false]);
    }
  });

  test("one answer can be replaced by any text or by none; the request is worked on all the same", async () => {
    const h = new Example();
    h.helper.answerNext('{"v":2,"ok":true}');
    expect(await h.exchange({ v: 1, verb: "list" })).toMatchObject({ ok: false, state: "other-version" });
    expect(await h.list()).toHaveLength(5);
    const { preview } = await h.preview("embed-small");
    h.helper.answerNext(null);
    expect(await h.exchange({ v: 1, verb: "start", name: "embed-small", preview: preview.id })).toMatchObject({
      ok: false,
      state: "no-answer",
      begun: "not-known",
    });
    expect((await h.status("embed-small")).operations[0]).toMatchObject({ id: preview.id, state: "going" });
  });

  test("two hosts have nothing in common", async () => {
    const [one, other] = [new Example(), new Example()];
    const before = other.record();
    one.host.service("embed-small").definition.cards.push(4);
    one.host.service("embed-small").definition.settings.length = 0;
    await one.press("stop", "chat-large");
    expect(other.record()).toBe(before);
    expect(new Example().host.service("embed-small").definition.cards).toEqual([5]);
  });
});

test("the example cards show whoever runs on them, for exactly as long, with the container of the status", async () => {
  const h = new Example();
  const at = exampleServiceCards(h.host);
  const GIB = 1024 ** 3;
  const names = () => at(h.clock.ms).holders.map(({ model }) => model);
  const large = await h.status("chat-large");
  expect(at(FREE).holders).toEqual([
    {
      id: expect.stringMatching(/^c:[0-9a-f]{64}$/),
      kind: "container",
      container: large.container,
      account: "root",
      own: false,
      startedAtS: (large.states.instance.sinceMs! - 45 * SECOND) / 1000,
      engine: large.engine,
      model: large.model,
      program: "vllm",
      settings: expect.any(Array),
      enginePort: null,
      enginePage: true,
      cards: [{ index: 4, memoryUsedBytes: 40 * GIB, processes: 1 }],
    },
  ]);
  expect(at(FREE).holders[0]!.id.slice(2, 14)).toBe(large.container!);
  expect([...at(FREE).readings.keys()]).toEqual([4]);

  await h.press("start", "embed-small");
  await h.press("stop", "chat-large");
  let before = 0;
  for (let second = 0; second < 60; second++) {
    // Nobody asks the helper meanwhile: the cards go by the clock alone.
    const { holders, readings } = at(h.clock.ms);
    expect([second, names()]).toEqual([second, second < 15 ? [large.model, "example-org/example-embed-small"] : ["example-org/example-embed-small"]]);
    const held = readings.get(5)!.memoryUsedBytes!;
    expect(held).toBeGreaterThanOrEqual(Math.max(GIB, before));
    expect(holders.at(-1)!.cards).toEqual([{ index: 5, memoryUsedBytes: held, processes: 1 }]);
    before = held;
    h.pass(SECOND);
  }
  expect(before).toBe(12 * GIB);
  h.host.restart();
  expect(at(h.clock.ms)).toEqual({ holders: [], readings: new Map() });
});

// ---------------------------------------------------------------- (a) The race
//
// Two sides that want the same cards, each a chain of steps that the test drives itself, one step
// of one of them at a time. From every place that can be reached each side goes on in turn, and
// the helper is ended and made anew, so every order of the steps is played, with no kill, with one
// and with two. A place is the whole host with the step before which each side stands and what it
// has been told: whoever stands there goes on alike whichever way led to it, so it is gone on from
// once. After every single step the sentences of the design are looked at.

/** Gives, before each step, where it stands; at the end, how it ended. */
type Side = Generator<string, string, void>;

const MEASURING = "measuring side";
const KILL = -1;
const MAX_KILLS = 2;
/** So often a side waits for the end of an operation: far more than any takes. */
const MAX_WAITS = 20;

class Arena {
  readonly clock = { ms: FREE };
  readonly host = createExampleHost({ now: () => this.clock.ms });
  /** The operations that were there before the first step of a play. */
  before: ReadonlySet<string> = new Set();
  private helper: (line: string) => Generator<ExampleTurn, string, void>;

  constructor(private readonly brokenMarksLast: boolean) {
    // Two free cards, with a mark each, that nobody has.
    this.host.restart();
    this.host.world.signs.byClock = false;
    this.helper = this.made();
  }

  private made() {
    return helperInTurnsForTheRaceTest({ host: this.host, now: () => this.clock.ms, brokenMarksLast: this.brokenMarksLast });
  }

  kill(): void {
    this.helper = this.made();
  }

  /** One request, step by step; knows: what whoever asks has been told before. Null: another request is at work on that service. */
  *ask(request: HelperRequest, knows: string): Generator<string, HelperAnswer | null, void> {
    const turns = this.helper(helperRequestLine(request)!);
    for (;;) {
      const turn = turns.next();
      if (turn.done) {
        const parsed = parseHelperAnswer(turn.value, request);
        if (parsed.kind === "answer") return parsed.answer;
        if (parsed.kind === "error" && parsed.code === "busy") return null;
        throw new Error("not an answer: " + turn.value);
      }
      yield request.verb + " before " + turn.value.step + " " + (turn.value.card ?? "") + " " + knows;
    }
  }

  /** The same without anybody beside it. */
  askAtOnce(request: HelperRequest): HelperAnswer | null {
    const turns = this.ask(request, "");
    for (;;) {
      const turn = turns.next();
      if (turn.done) return turn.value;
    }
  }

  pressAtOnce(verb: HostServiceVerb, name: string): string {
    const turns = press(this, verb, name);
    for (;;) {
      const turn = turns.next();
      if (turn.done) return turn.value;
    }
  }
}

/** A look and a press. */
function* press(arena: Arena, verb: HostServiceVerb, name: string): Side {
  const looked = yield* arena.ask({ v: 1, verb: "preview", name }, "");
  if (looked?.verb !== "preview") return "busy";
  const { service, decisions, preview } = looked;
  const { would, grounds } = decisions[verb];
  // All of the preview that the press is compared with.
  const knows = JSON.stringify([would, grounds.map(({ id, met }) => [id, met]), service.revision, service.cards, service.container]);
  yield "looked " + knows;
  const answer = yield* arena.ask({ v: 1, verb, name, preview: preview.id }, knows);
  if (!answer || answer.verb === "list" || answer.verb === "status" || answer.verb === "preview") return "busy";
  return answer.result;
}

/** Asks for the state until nothing goes on, while the clock goes on. Null: it never ended. */
function* follow(arena: Arena, name: string): Generator<string, HelperService | null, void> {
  for (let turn = 0; turn < MAX_WAITS; turn++) {
    const answer = yield* arena.ask({ v: 1, verb: "status", name }, "waits " + turn);
    if (answer?.verb === "status" && !answer.service.operations.some(({ state }) => state === "going")) return answer.service;
    arena.clock.ms += 15 * SECOND;
    yield "has waited " + turn;
  }
  return null;
}

type HelperSide = { verb: HostServiceVerb; name: string; follows: boolean };

function* byHelper(arena: Arena, { verb, name, follows }: HelperSide): Side {
  const result = yield* press(arena, verb, name);
  if (result !== "begun" || !follows) return result;
  return (yield* follow(arena, name)) ? "begun" : "never ended";
}

/**
 * After a kill: whoever pressed asks how it stands, and presses once more when it had not begun.
 * What the example had done before the play is no trace of the press.
 */
function* byHelperAgain(arena: Arena, side: HelperSide): Side {
  const { verb, name, follows } = side;
  let service: HelperService | null;
  if (follows) {
    service = yield* follow(arena, name);
    if (!service) return "never ended";
  } else {
    const answer = yield* arena.ask({ v: 1, verb: "status", name }, "");
    if (answer?.verb !== "status") return "busy";
    service = answer.service;
  }
  const newest = service.operations[0];
  if (newest?.verb === verb && newest.state !== "failed" && !arena.before.has(newest.id)) return "begun";
  yield "knows that it did not begin";
  return yield* byHelper(arena, side);
}

/** The measuring side: every mark by the same exclusive create, the lowest card first, and all given back when one is taken. */
function* byMeasuring({ host }: Arena, cards: readonly number[]): Side {
  const { world } = host;
  const mine: number[] = [];
  let hasAll = true;
  for (const card of cards) {
    hasAll = host.takeMark(card, { holder: MEASURING, kind: "measuring", operation: null });
    if (!hasAll) break;
    mine.push(card);
    yield "has " + mine.join();
  }
  if (hasAll) {
    for (const card of cards) world.others.set(card, [MEASURING]);
    yield "measures";
    for (const card of cards) world.others.delete(card);
    yield "has measured";
  }
  while (mine.length > 0) {
    world.marks!.delete(mine.pop()!);
    yield (hasAll ? "leaves " : "goes away from ") + mine.join();
  }
  return hasAll ? "measured" : "went away";
}

type Scenario = {
  prepare(arena: Arena): void;
  helpers: HelperSide[];
  /** The cards that the measuring side wants; null: there is no measuring side. */
  measures: readonly number[] | null;
};

class Play {
  readonly arena: Arena;
  readonly sides: Side[];
  readonly stands: string[];
  readonly ended: Array<string | null>;
  kills = 0;

  constructor(private readonly scenario: Scenario, brokenMarksLast: boolean) {
    this.arena = new Arena(brokenMarksLast);
    scenario.prepare(this.arena);
    this.arena.before = new Set([...this.arena.host.world.services.values()].flatMap(({ operations }) => operations.map(({ id }) => id)));
    this.sides = scenario.helpers.map((side) => byHelper(this.arena, side));
    if (scenario.measures) this.sides.push(byMeasuring(this.arena, scenario.measures));
    this.stands = this.sides.map(() => "at its beginning");
    this.ended = this.sides.map(() => null);
  }

  /** The sides that can go on, and the kill while a request of the helper's may be under way. */
  moves(): number[] {
    const going = this.ended.flatMap((ended, side) => (ended === null ? [side] : []));
    const canKill = this.kills < MAX_KILLS && going.some((side) => side < this.scenario.helpers.length && this.stands[side] !== "at its beginning");
    return canKill ? [...going, KILL] : going;
  }

  move(which: number): void {
    if (which === KILL) {
      this.kills++;
      this.arena.kill();
      this.scenario.helpers.forEach((side, index) => {
        if (this.ended[index] !== null) return;
        this.sides[index] = byHelperAgain(this.arena, side);
        this.stands[index] = "after a kill";
      });
      return;
    }
    const turn = this.sides[which]!.next();
    if (turn.done) this.ended[which] = turn.value;
    else this.stands[which] = turn.value;
  }

  /** The place, with every id by the order in which it appears: they are drawn anew in every play. */
  place(): string {
    const { world } = this.arena.host;
    const ids = new Map<string, number>();
    const all = [this.kills, this.arena.clock.ms, this.stands, this.ended, world.services, [...world.marks!], [...world.others]];
    return JSON.stringify(all).replace(/[0-9a-f]{32}/g, (id) => {
      if (!ids.has(id)) ids.set(id, ids.size);
      return "id " + ids.get(id);
    });
  }

  /** What holds after every single step. */
  *faults(): Generator<string, void, void> {
    const { host, clock } = this.arena;
    for (const card of [4, 5]) {
      const users = host.usersOf(card, clock.ms);
      if (users.length > 1) yield "two use one card";
      const holder = host.world.marks!.get(card)?.holder;
      if (users.some((user) => user !== holder)) yield "a card is used without its mark";
    }
  }

  /** What holds when both sides have ended: nobody waits for the other, and everything can be had again. */
  *faultsAtTheEnd(): Generator<string, void, void> {
    const { host, clock } = this.arena;
    const marks = host.world.marks!;
    if (this.ended.includes("never ended")) yield "an operation never ended";
    if ([...marks.values()].some(({ holder }) => holder === MEASURING)) yield "the measuring side keeps a mark";
    if (this.kills === 0 && !this.ended.some((ended) => ended === "begun" || ended === "measured")) yield "both went away";
    clock.ms += MINUTE;
    const services = () => this.scenario.helpers.map(({ name }) => host.service(name));
    this.arena.askAtOnce({ v: 1, verb: "list" });
    // A mark that no record names is there only after a kill, and stays until the operator looks.
    for (const [card, { operation }] of [...marks]) {
      if (services().some(({ operations }) => operations.some(({ id }) => id === operation))) continue;
      if (this.kills === 0) yield "a mark without a record";
      marks.delete(card);
    }
    for (const { definition, instance } of services()) if (instance) this.arena.pressAtOnce("stop", definition.name);
    clock.ms += MINUTE;
    this.arena.askAtOnce({ v: 1, verb: "list" });
    if (marks.size > 0) yield "a mark is never given back";
    if (this.arena.pressAtOnce("start", this.scenario.helpers[0]!.name) !== "begun") yield "nothing can be started any more";
  }
}

/** Plays every order. Gives what was wrong in any of them, how the sides ended, and how many places there were. */
function playAll(scenario: Scenario, brokenMarksLast = false) {
  const faults = new Set<string>();
  const ends = new Set<string>();
  const seen = new Set<string>();
  const open: number[][] = [[]];
  for (let path = open.pop(); path; path = open.pop()) {
    const play = new Play(scenario, brokenMarksLast);
    const done: number[] = [];
    for (;;) {
      let next = path[done.length];
      if (next === undefined) {
        const place = play.place();
        if (seen.has(place)) break;
        seen.add(place);
        const [first, ...others] = play.moves();
        if (first === undefined) {
          ends.add(play.kills + " " + play.ended.join());
          for (const fault of play.faultsAtTheEnd()) faults.add(fault);
          break;
        }
        for (const other of others) open.push([...done, other]);
        next = first;
      }
      play.move(next);
      done.push(next);
      for (const fault of play.faults()) faults.add(fault);
    }
  }
  return { faults: [...faults], ends, places: seen.size };
}

describe("(a) the race for two cards, in every order, without a kill, with one and with two", () => {
  /** The whole of it is worked out, nothing is waited for. */
  const LIMIT_MS = 60_000;
  const both = (arena: Arena) => void (arena.host.service("embed-small").definition.cards = [4, 5]);
  const runs = (arena: Arena) => {
    expect(arena.pressAtOnce("start", "embed-small")).toBe("begun");
    arena.clock.ms += 45 * SECOND;
    arena.askAtOnce({ v: 1, verb: "list" });
  };
  const START: Scenario = {
    prepare: both,
    helpers: [{ verb: "start", name: "embed-small", follows: false }],
    measures: [4, 5],
  };

  test("a start and a measurement", () => {
    const { faults, ends, places } = playAll(START);
    expect(faults).toEqual([]);
    expect(places).toBeGreaterThan(100);
    // Each side has won, and once each after the other.
    for (const end of ["0 begun,went away", "0 refused,measured", "0 begun,measured", "1 begun,went away", "2 begun,went away"]) {
      expect([end, ends.has(end)]).toEqual([end, true]);
    }
  }, LIMIT_MS);

  test("a restart and a measurement, on the same cards and on one more than before", () => {
    const helpers: HelperSide[] = [{ verb: "restart", name: "embed-small", follows: true }];
    const same = playAll({ prepare: (arena) => (both(arena), runs(arena)), helpers, measures: [4, 5] });
    expect(same.faults).toEqual([]);
    expect([...same.ends].every((end) => end.endsWith("begun,went away"))).toBe(true);
    const more = playAll({ prepare: (arena) => (runs(arena), both(arena)), helpers, measures: [4] });
    expect(more.faults).toEqual([]);
    for (const end of ["0 begun,went away", "0 refused,measured", "2 begun,went away"]) {
      expect([end, more.ends.has(end)]).toEqual([end, true]);
    }
  }, LIMIT_MS);

  test("a stop and a measurement: its cards are had only after its end is confirmed", () => {
    const { faults, ends } = playAll({
      prepare: (arena) => (both(arena), runs(arena)),
      helpers: [{ verb: "stop", name: "embed-small", follows: true }],
      measures: [4, 5],
    });
    expect(faults).toEqual([]);
    for (const end of ["0 begun,went away", "0 begun,measured", "2 begun,measured"]) {
      expect([end, ends.has(end)]).toEqual([end, true]);
    }
  }, LIMIT_MS);

  test("two starts of two services that want one card", () => {
    const { faults, ends } = playAll({
      prepare: both,
      helpers: [
        { verb: "start", name: "embed-small", follows: false },
        { verb: "start", name: "rerank-small", follows: false },
      ],
      measures: null,
    });
    expect(faults).toEqual([]);
    for (const end of ["0 begun,refused", "0 refused,begun"]) expect([end, ends.has(end)]).toEqual([end, true]);
    expect([...ends].filter((end) => end.endsWith("begun,begun"))).toEqual([]);
  }, LIMIT_MS);

  test("a helper that checks first and marks afterwards is found", () => {
    const { faults } = playAll(START, true);
    expect(faults).toContain("two use one card");
    expect(faults).toContain("a card is used without its mark");
  }, LIMIT_MS);
});
