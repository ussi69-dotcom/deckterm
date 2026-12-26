// The host's helper for example data (DECKTERM_HOST_SERVICES=example): it takes the client's line
// and gives a line, by the same contract as a real one and behind the same parser (design:
// docs/plans/2026-12-25-host-monitor-services-design.md, parts 2 and 4).
//
// Two objects. The host is what outlives the helper: the definitions, the instances, the marks on
// the cards, the operations, the signs of the measuring side. The helper keeps only the previews
// it gave, so killing it is making a new one over the same host.
//
// Nothing here is real: no socket, no process, no file and no timer. What has happened meanwhile is
// worked out from the clock at each request. An action is a chain of steps, and before each of them
// a test may look at the host, change it, or end the helper.

import { randomBytes } from "node:crypto";
import type { GpuReading, HostHolder } from "./host-monitor-types";
import { syntheticRunsUntil } from "./host-monitor-synthetic";
import { HELPER_REQUEST_MAX_BYTES, HELPER_VERSION, isPreviewId, isServiceName, isServiceVerb } from "./host-services-contract";
import type {
  HelperActionAnswer,
  HelperAnswer,
  HelperDecision,
  HelperErrorCode,
  HelperGround,
  HelperOperation,
  HelperRefusal,
  HelperRequest,
  HelperService,
  HostServicesProvider,
  HostServiceVerb,
  Reason,
  Source,
  Told,
} from "./host-services-types";

const SECOND_MS = 1_000;
const HOUR_MS = 3_600 * SECOND_MS;
/** A start: so long until the program is up, and so long until its model is loaded. */
const STARTING_MS = 5 * SECOND_MS;
const LOADING_MS = 40 * SECOND_MS;
const READY_AFTER_MS = STARTING_MS + LOADING_MS;
/** A stop: so long for the requests that are running, and so long until the program has ended. */
const FINISHING_MS = 10 * SECOND_MS;
const ENDING_MS = 5 * SECOND_MS;
const OVER_AFTER_MS = FINISHING_MS + ENDING_MS;
/** A stop that has not ended the program after this has failed. */
const STOP_LIMIT_MS = 60 * SECOND_MS;
const VALID_FOR_MS = 60 * SECOND_MS;
/** So many previews are kept, those that have expired among them. */
const MAX_PREVIEWS = 100;
/** So many operations are told, and an id is looked for among them. */
const TOLD_OPERATIONS = 2;
const REQUESTS_RUNNING = 3;
const NO_MARKS = "no exclusive mark exists yet";
/** The cards of the example's runs, whose marks the measuring side keeps between them too. */
const RUN_CARDS = [0, 1, 2, 3];
const MEASURING_SIDE = "measuring side";

const GIB = 1024 ** 3;

// ------------------------------------------------------------------- the host

export type ExampleDefinition = {
  name: string;
  revision: string;
  engine: string;
  model: string;
  cards: number[];
  /** Whether it is complete, with its image and its model on the server; null: that cannot be checked. */
  complete: boolean | null;
  state: "should-run" | "should-be-off" | "taken-out";
  sinceMs: number | null;
  /** So long after its launch an instance fails for want of memory; null: it does not. */
  failsAfterMs: number | null;
  /** The first four digits of its containers' ids. */
  containerPrefix: string;
  /** What the driver and the process table would show of an instance. */
  program: string;
  settings: HostHolder["settings"];
  holdsGib: number;
};

/** A running copy. It is there until its end is confirmed; by the clock it may be over before. */
export type ExampleInstance = {
  container: string;
  cards: number[];
  /** The operation that launched it. */
  operation: string;
  launchedAtMs: number;
  failsAtMs: number | null;
  /** When it was told to end; null: it was not. */
  stopFromMs: number | null;
  /** Its requests were seen to be finished. */
  finished: boolean;
  /** It does not end when it is told to. */
  hangs: boolean;
};

export type ExampleOperation = HelperOperation & {
  /** The cards that a start or a restart takes. */
  cards: number[];
  /** Which start of the host it began in. */
  hostStart: number;
};

export type ExampleService = {
  definition: ExampleDefinition;
  instance: ExampleInstance | null;
  /** What is told while there is no instance. */
  last: { state: "ended" | "failed"; sinceMs: number | null; reason: Reason | null };
  /** The newest first: the newest two, and older ones that a mark names. */
  operations: ExampleOperation[];
};

export type ExampleMark = {
  holder: string;
  kind: "measuring" | "serving";
  /** The operation it was taken for, by its id; null for the measuring side. */
  operation: string | null;
};

/** What the measuring side and the host's operator say. */
export type ExampleSigns = {
  /** The example's measurement comes and goes with the example's runs; false: only what stands below holds. */
  byClock: boolean;
  /** The cards that the file names; null: it is not there. */
  cardsNote: number[] | null | "unreadable";
  measuringNote: "nothing-runs" | "running" | "missing" | "old";
  /** Whether a measurement was written down as begun and not as over; null: the record cannot be read. */
  measurementOpen: boolean | null;
  /** Whether the host's operator has a window; null: that is not known. */
  hostWindow: boolean | null;
};

/** All that there is. A test changes it as the world would, and asks through the line. */
export type ExampleWorld = {
  /** By name. */
  services: ExampleService[];
  /** By card; null: this host has no marks at all. */
  marks: Map<number, ExampleMark> | null;
  signs: ExampleSigns;
  /** Whom the driver lists on a card beside the services' instances. */
  others: Map<number, string[]>;
  /** The cards for which the driver gives no usable answer. */
  unreadable: Set<number>;
  /** How often the host was started. */
  hostStarts: number;
};

/** What outlives the helper: definitions, instances, marks, operations, the signs of the measuring side. */
export type ExampleHost = {
  /** A restart of the host: no instance, no mark; definitions and operations as they were. */
  restart(): void;
  readonly world: ExampleWorld;
  /** One service of the world, to look at or to change; throws when there is none of that name. */
  service(name: string): ExampleService;
  /** The exclusive create of everybody who uses a card: false when the mark is there already, or when there are no marks. */
  takeMark(card: number, mark: ExampleMark): boolean;
  /** Who uses a card at a time, as the driver would list them. */
  usersOf(card: number, atMs: number): string[];
};

type Example = Omit<ExampleDefinition, "complete" | "sinceMs">;

const EXAMPLES: Example[] = [
  {
    name: "chat-large",
    revision: "9f2c41d07ab3",
    engine: "vLLM",
    model: "example-org/example-model-70b",
    cards: [4],
    state: "should-run",
    failsAfterMs: null,
    containerPrefix: "4e5f",
    program: "vllm",
    settings: [
      { name: "max-model-len", value: "16384" },
      { name: "gpu-memory-utilization", value: "0.85" },
    ],
    holdsGib: 40,
  },
  {
    name: "chat-next",
    revision: "b81e6f3c2d95",
    engine: "vLLM",
    model: "example-org/example-model-next-70b",
    cards: [0, 1],
    state: "should-be-off",
    failsAfterMs: null,
    containerPrefix: "5f60",
    program: "vllm",
    settings: [{ name: "tensor-parallel-size", value: "2" }],
    holdsGib: 40,
  },
  {
    name: "chat-old",
    revision: "07d5a94be1c6",
    engine: "llama.cpp",
    model: "example-model-old-q4.gguf",
    cards: [4],
    state: "taken-out",
    failsAfterMs: null,
    containerPrefix: "6071",
    program: "llama-server",
    settings: [{ name: "ctx-size", value: "8192" }],
    holdsGib: 24,
  },
  {
    name: "embed-small",
    revision: "c36a50f8e27d",
    engine: "vLLM",
    model: "example-org/example-embed-small",
    cards: [5],
    state: "should-be-off",
    failsAfterMs: null,
    containerPrefix: "7182",
    program: "vllm",
    settings: [{ name: "max-model-len", value: "8192" }],
    holdsGib: 12,
  },
  {
    name: "rerank-small",
    revision: "e94b1d7206fc",
    engine: "vLLM",
    model: "example-org/example-rerank-small",
    cards: [5],
    state: "should-run",
    failsAfterMs: 20 * SECOND_MS,
    containerPrefix: "8293",
    program: "vllm",
    settings: [{ name: "max-model-len", value: "4096" }],
    holdsGib: 16,
  },
];

/** The 12 characters of a new container's id: another one at every launch, also after a restart of DeckTerm. */
const containerAt = (prefix: string, atMs: number) =>
  prefix + (Math.floor(atMs / SECOND_MS) >>> 0).toString(16).padStart(8, "0");

function launched({ containerPrefix, failsAfterMs }: ExampleDefinition, { id, cards }: ExampleOperation, atMs: number): ExampleInstance {
  return {
    container: containerAt(containerPrefix, atMs),
    cards,
    operation: id,
    launchedAtMs: atMs,
    failsAtMs: failsAfterMs === null ? null : atMs + failsAfterMs,
    stopFromMs: null,
    finished: false,
    hangs: false,
  };
}

/** A start of before the example began, which ended well. */
const earlierStart = (id: string, cards: number[], beganAtMs: number, hostStart: number): ExampleOperation => ({
  id,
  verb: "start",
  state: "done",
  beganAtMs,
  endedAtMs: beganAtMs + READY_AFTER_MS,
  reason: null,
  cards: [...cards],
  hostStart,
});

export function createExampleHost({ now, marks = true }: {
  now: () => number;
  /** false: a host that has no marks at all */
  marks?: boolean;
}): ExampleHost {
  const createdAtMs = Math.floor(now());
  const ago = (ms: number) => Math.max(0, createdAtMs - ms);
  const services = EXAMPLES.map((example): ExampleService => ({
    // A copy of its own: what a test changes must not reach the next host.
    definition: {
      ...example,
      cards: [...example.cards],
      settings: example.settings.map((setting) => ({ ...setting })),
      complete: true,
      sinceMs: ago(48 * HOUR_MS),
    },
    instance: null,
    last: { state: "ended", sinceMs: null, reason: "never-started" },
    operations: [],
  }));
  const service = (name: string): ExampleService => {
    const found = services.find(({ definition }) => definition.name === name);
    if (!found) throw new Error("the example host has no such service");
    return found;
  };
  const world: ExampleWorld = {
    services,
    marks: marks ? new Map() : null,
    signs: { byClock: true, cardsNote: null, measuringNote: "nothing-runs", measurementOpen: false, hostWindow: false },
    others: new Map(),
    unreadable: new Set(),
    hostStarts: 2,
  };
  const takeMark = (card: number, mark: ExampleMark): boolean => {
    if (!world.marks || world.marks.has(card)) return false;
    world.marks.set(card, mark);
    return true;
  };

  // It ran until the host was started anew, and nobody has started it since.
  const waiting = service("rerank-small");
  waiting.definition.sinceMs = ago(30 * HOUR_MS);
  waiting.last = { state: "ended", sinceMs: null, reason: "host-restarted" };
  waiting.operations = [earlierStart("3c".repeat(16), waiting.definition.cards, ago(30 * HOUR_MS), 1)];

  // This one was started after that.
  const running = service("chat-large");
  const start = earlierStart("4d".repeat(16), running.definition.cards, ago(2 * HOUR_MS), 2);
  running.definition.sinceMs = start.beganAtMs;
  running.operations = [start];
  running.instance = launched(running.definition, start, start.beganAtMs);
  for (const card of running.definition.cards) takeMark(card, { holder: "chat-large", kind: "serving", operation: start.id });
  for (const card of RUN_CARDS) takeMark(card, { holder: MEASURING_SIDE, kind: "measuring", operation: null });

  return {
    world,
    service,
    takeMark,
    restart() {
      world.hostStarts++;
      world.marks?.clear();
      world.others.clear();
      for (const each of services) {
        if (!each.instance) continue;
        each.instance = null;
        // Nobody saw its end.
        each.last = { state: "ended", sinceMs: null, reason: "host-restarted" };
      }
    },
    usersOf(card, atMs) {
      const own = services.flatMap(({ definition, instance }) =>
        instance && instance.cards.includes(card) && isUsing(instance, atMs) ? [definition.name] : [],
      );
      return [...own, ...(world.others.get(card) ?? [])];
    },
  };
}

// ----------------------------------------------------- an instance by the clock

type Phase = "starting" | "loading" | "ready" | "finishing" | "unloading" | "over";

const readyAtOf = ({ launchedAtMs }: ExampleInstance) => launchedAtMs + READY_AFTER_MS;

/** When it ends or fails by itself; Infinity: it does not. */
function overAtOf({ stopFromMs, hangs, failsAtMs }: ExampleInstance): number {
  if (stopFromMs !== null) return hangs ? Infinity : stopFromMs + OVER_AFTER_MS;
  return failsAtMs ?? Infinity;
}

function phaseOf(instance: ExampleInstance, atMs: number): Phase {
  const { launchedAtMs, stopFromMs } = instance;
  if (atMs >= overAtOf(instance)) return "over";
  if (stopFromMs !== null) return atMs < stopFromMs + FINISHING_MS ? "finishing" : "unloading";
  if (atMs < launchedAtMs + STARTING_MS) return "starting";
  return atMs < readyAtOf(instance) ? "loading" : "ready";
}

const isUsing = (instance: ExampleInstance, atMs: number) =>
  atMs >= instance.launchedAtMs && phaseOf(instance, atMs) !== "over";

/** Was it ready when it was told to end? */
const wasReady = (instance: ExampleInstance) =>
  instance.stopFromMs === null || instance.stopFromMs >= readyAtOf(instance);

/** What is told of an instance that is over. */
function endOf(instance: ExampleInstance): ExampleService["last"] {
  const sinceMs = overAtOf(instance);
  if (instance.stopFromMs === null) return { state: "failed", sinceMs, reason: "out-of-memory" };
  return { state: "ended", sinceMs, reason: wasReady(instance) ? null : "stopped" };
}

/** The requests that a stop at this moment would cut off if they did not end in time. */
function requestsOf(instance: ExampleInstance | null, atMs: number): number {
  if (!instance || !wasReady(instance)) return 0;
  const phase = phaseOf(instance, atMs);
  return phase === "ready" || phase === "finishing" ? REQUESTS_RUNNING : 0;
}

function statesOf({ definition, instance, last }: ExampleService, atMs: number): HelperService["states"] {
  const told = <S extends string>(state: S, sinceMs: number | null, source: Source, reason: Reason | null = null): Told<S> => ({
    state,
    sinceMs,
    reason,
    source,
    confirmedAtMs: atMs,
  });
  const wanted = told(definition.state, definition.sinceMs, "definition");
  const phase = instance ? phaseOf(instance, atMs) : "over";
  if (!instance || phase === "over") {
    const { state, sinceMs, reason } = instance ? endOf(instance) : last;
    return {
      definition: wanted,
      instance: told(state, sinceMs, "unit", reason),
      model: state === "failed" ? told("failed", sinceMs, "launcher", reason) : told("not-loaded", sinceMs, "launcher"),
      intake: told("off", sinceMs, "gateway"),
    };
  }
  const { launchedAtMs, stopFromMs } = instance;
  const readyAtMs = readyAtOf(instance);
  if (stopFromMs === null) {
    if (phase === "ready") {
      return {
        definition: wanted,
        instance: told("running", readyAtMs, "unit"),
        model: told("ready", readyAtMs, "launcher"),
        intake: told("on", readyAtMs, "gateway"),
      };
    }
    // It counts as running only when it is ready: what starts it waits for that.
    return {
      definition: wanted,
      instance: told("starting", launchedAtMs, "unit"),
      model:
        phase === "loading"
          ? told("loading", launchedAtMs + STARTING_MS, "launcher")
          : told("not-loaded", launchedAtMs, "launcher"),
      intake: told("off", launchedAtMs, "gateway"),
    };
  }
  const ending = told("ending", stopFromMs, "unit");
  if (!wasReady(instance)) {
    const hadBegun = stopFromMs >= launchedAtMs + STARTING_MS;
    return {
      definition: wanted,
      instance: ending,
      model: hadBegun ? told("unloading", stopFromMs, "launcher") : told("not-loaded", launchedAtMs, "launcher"),
      intake: told("off", launchedAtMs, "gateway"),
    };
  }
  const finishedAtMs = stopFromMs + FINISHING_MS;
  return {
    definition: wanted,
    instance: ending,
    model: phase === "finishing" ? told("ready", readyAtMs, "launcher") : told("unloading", finishedAtMs, "launcher"),
    intake: phase === "finishing" ? told("finishing", stopFromMs, "gateway") : told("off", finishedAtMs, "gateway"),
  };
}

// ------------------------------------------------------------------ the request

/** Read strictly: one line, and exactly the fields of its verb. Else the error of the contract. */
function readRequest(line: string): HelperRequest | HelperErrorCode {
  const text = line.endsWith("\n") ? line.slice(0, -1) : line;
  if (text.includes("\n") || Buffer.byteLength(text) + 1 > HELPER_REQUEST_MAX_BYTES) return "bad-request";
  let asked: unknown;
  try {
    asked = JSON.parse(text);
  } catch {
    return "bad-request";
  }
  if (typeof asked !== "object" || asked === null || Array.isArray(asked)) return "bad-request";
  const fields = asked as Record<string, unknown>;
  const { v, verb, name, preview } = fields;
  // The version first: another one may have other fields and other verbs.
  if (typeof v !== "number") return "bad-request";
  if (v !== HELPER_VERSION) return "unsupported-version";
  if (typeof verb !== "string") return "bad-request";
  const hasOnly = (...names: string[]) =>
    Object.keys(fields).length === names.length && names.every((each) => Object.hasOwn(fields, each));
  if (verb === "list") return hasOnly("v", "verb") ? { v: HELPER_VERSION, verb } : "bad-request";
  if (verb === "status" || verb === "preview") {
    if (!hasOnly("v", "verb", "name") || !isServiceName(name)) return "bad-request";
    return { v: HELPER_VERSION, verb, name };
  }
  if (!isServiceVerb(verb)) return "unknown-verb";
  if (!hasOnly("v", "verb", "name", "preview") || !isServiceName(name) || !isPreviewId(preview)) return "bad-request";
  return { v: HELPER_VERSION, verb, name, preview };
}

// ------------------------------------------------------------------- the helper

export type ExampleStep =
  | "lock"
  | "check"
  | "look-at-cards"
  | "mark"
  | "check-signs-again"
  | "write-down"
  | "launch"
  | "answer"
  | "finish"
  | "end"
  | "confirm"
  | "give-back";

/** Where a request stands: right before this step. */
export type ExampleTurn = { step: ExampleStep; card?: number };
type Turns<T> = Generator<ExampleTurn, T, void>;

type KeptPreview = {
  name: string;
  atMs: number;
  /** The definition and the instance it was given for. */
  seen: string;
  grounds: Record<HostServiceVerb, HelperGround[]>;
};
type Outcome = Pick<HelperActionAnswer, "result" | "repeated" | "refusal" | "decision">;

const isMet = ({ met }: HelperGround) => met === true;
const isCheap = ({ id }: HelperGround) => id !== "cards-idle";
/** Which grounds there are and whether each is met: a time, a card or a text that differs is no change. */
const metOf = (grounds: HelperGround[]) => JSON.stringify(grounds.map(({ id, met }) => [id, met]));
const seenOf = ({ definition, instance }: ExampleService) =>
  JSON.stringify([definition.revision, definition.cards, instance?.container ?? null]);
const goingOf = ({ operations }: ExampleService) => operations.find((operation) => operation.state === "going") ?? null;
/** Hours and minutes in UTC. */
const timeOfDay = (atMs: number) => new Date(atMs).toISOString().slice(11, 16);

function close(operation: ExampleOperation, state: "done" | "failed", endedAtMs: number, reason: Reason | null = null): void {
  operation.state = state;
  operation.endedAtMs = endedAtMs;
  operation.reason = reason;
}

const errorLine = (error: HelperErrorCode) =>
  JSON.stringify({ v: HELPER_VERSION, ok: false, error, speaks: [HELPER_VERSION] });
const answerLine = (answer: HelperAnswer) => JSON.stringify(answer);

/**
 * One life of the helper: what it knows is in here, and is gone with it. It gives for a line the
 * chain of steps that ends with the answer. Whoever drives the chain may leave it before any step,
 * which is the kill: nothing in here cleans up behind it, as nothing would on a host.
 */
function helperOver(
  { host, now }: { host: ExampleHost; now: () => number },
  onLook: () => void,
  marksLast: boolean,
): (line: string) => Turns<string> {
  const { world } = host;
  const clock = () => Math.floor(now());
  const previews = new Map<string, KeptPreview>();
  /** The services on which a request or the clock is at work: one at a time for each. */
  const held = new Set<string>();
  const deciding = new Set<string>();

  const tell = (service: ExampleService, atMs: number): HelperService => {
    const { definition, instance } = service;
    return {
      name: definition.name,
      revision: definition.revision,
      engine: definition.engine,
      model: definition.model,
      cards: [...definition.cards],
      container: instance?.container ?? null,
      states: statesOf(service, atMs),
      operations: service.operations.slice(0, TOLD_OPERATIONS).map(({ id, verb, state, beganAtMs, endedAtMs, reason }) => ({
        id,
        verb,
        state,
        beganAtMs,
        endedAtMs,
        reason,
      })),
      deciding: deciding.has(definition.name),
    };
  };

  /** The cards whose marks the record names for this service. One that it does not name waits for the operator. */
  const marksOf = ({ definition, operations }: ExampleService): number[] =>
    [...(world.marks ?? [])].flatMap(([card, { holder, kind, operation }]) =>
      kind === "serving" && holder === definition.name && operations.some(({ id }) => id === operation) ? [card] : [],
    );

  // ------------------------------------------------------------- the grounds

  const ground = (id: string, met: boolean | null, source: Source, atMs: number, cards: number[] = [], text: string | null = null): HelperGround => ({
    id,
    met,
    source,
    seenAtMs: atMs,
    cards,
    text,
  });
  /** A sign of which it is known whether it is there: met when it is not. */
  const absent = (isThere: boolean | null) => (isThere === null ? null : !isThere);

  /** The four signs that a measurement, or a window of the host's operator, is on. */
  const signGrounds = (atMs: number): HelperGround[] => {
    const { signs } = world;
    const untilMs = signs.byClock ? syntheticRunsUntil(atMs) : null;
    const { cardsNote, measuringNote, measurementOpen } =
      untilMs === null
        ? signs
        : { cardsNote: RUN_CARDS, measuringNote: "running" as const, measurementOpen: true };
    const taken = Array.isArray(cardsNote) ? cardsNote : null;
    // A note that says "nothing runs" beside another sign of a run cannot be believed.
    const isBelieved = taken === null && measurementOpen !== true;
    const nothingRuns = measuringNote === "running" ? false : measuringNote === "nothing-runs" && isBelieved ? true : null;
    return [
      ground(
        "cards-note",
        cardsNote === "unreadable" ? null : taken === null,
        "note",
        atMs,
        [...(taken ?? [])],
        untilMs === null ? null : `the example's measurement is over at ${timeOfDay(untilMs)} UTC`,
      ),
      ground("measuring-note", nothingRuns, "note", atMs),
      ground("measuring-over", absent(measurementOpen), "record", atMs),
      ground("host-window", absent(signs.hostWindow), "record", atMs),
    ];
  };

  const marksGround = (service: ExampleService, atMs: number): HelperGround => {
    const { cards } = service.definition;
    const { marks } = world;
    if (!marks) return ground("cards-taken-for-it", null, "helper", atMs, [...cards], NO_MARKS);
    const own = marksOf(service);
    const others = cards.filter((card) => marks.has(card) && !own.includes(card));
    return ground("cards-taken-for-it", others.length === 0, "helper", atMs, others.length === 0 ? [...cards] : others);
  };

  /** Every ground of the verb but the look at the cards, in the order of the contract. */
  const cheapGrounds = (verb: HostServiceVerb, service: ExampleService, atMs: number): HelperGround[] => {
    const { definition, instance } = service;
    const going = goingOf(service);
    const isFree = going === null || (verb === "stop" && going.verb !== "stop");
    const operation = ground("no-operation", isFree, "record", atMs);
    const there = ground("service-there", instance !== null, "unit", atMs);
    if (verb === "stop") return [...(instance ? [there] : []), operation, ...signGrounds(atMs)];
    return [
      ground("definition", definition.complete, "definition", atMs),
      ground("not-taken-out", definition.state !== "taken-out", "definition", atMs),
      verb === "start" ? ground("not-running", instance === null, "unit", atMs) : there,
      operation,
      ...signGrounds(atMs),
      marksGround(service, atMs),
    ];
  };

  /** The one look at the cards. */
  const lookAtCards = ({ definition: { cards } }: ExampleService, atMs: number): HelperGround => {
    onLook();
    const taken = cards.filter((card) => !world.unreadable.has(card) && host.usersOf(card, atMs).length > 0);
    if (taken.length > 0) return ground("cards-idle", false, "driver", atMs, taken);
    return ground("cards-idle", cards.some((card) => world.unreadable.has(card)) ? null : true, "driver", atMs, [...cards]);
  };
  const notLookedAt = ({ definition }: ExampleService): HelperGround => ({
    ...ground("cards-idle", null, "driver", 0, [...definition.cards]),
    seenAtMs: null,
  });

  const wouldOf = (verb: HostServiceVerb, service: ExampleService, grounds: HelperGround[]): HelperDecision["would"] => {
    const { definition, instance } = service;
    // So already: nothing to begin, whatever stands against it.
    if (verb === "start" && instance && instance.stopFromMs === null) return "nothing";
    if (verb === "stop" && !instance && definition.state !== "should-run") return "nothing";
    if (verb === "restart" && !instance && !goingOf(service)) return "nothing";
    return grounds.every(isMet) ? "begin" : "refuse";
  };

  const decisionOf = (verb: HostServiceVerb, service: ExampleService, grounds: HelperGround[], atMs: number): HelperDecision => {
    const { definition, instance } = service;
    const would = wouldOf(verb, service, grounds);
    if (would === "nothing") return { would, grounds, effect: { cards: [], endsRequests: null, usualMs: null } };
    const effects: Record<HostServiceVerb, HelperDecision["effect"]> = {
      start: { cards: [...definition.cards], endsRequests: null, usualMs: READY_AFTER_MS },
      stop: {
        cards: [...(instance?.cards ?? [])],
        endsRequests: requestsOf(instance, atMs),
        usualMs: instance ? OVER_AFTER_MS : null,
      },
      restart: {
        cards: [...definition.cards],
        endsRequests: requestsOf(instance, atMs),
        usualMs: OVER_AFTER_MS + READY_AFTER_MS,
      },
    };
    return { would, grounds, effect: effects[verb] };
  };

  // -------------------------------------------------- what the clock has done

  /**
   * Takes up what has happened to a service since anybody asked: a start that is ready or has
   * failed, an end that is to be confirmed, and what a helper before this one left undone. It is
   * the same work in both cases, by the record alone.
   */
  function* moveOn(service: ExampleService, atMs: number): Turns<void> {
    const cut = goingOf(service);
    if (cut && cut.hostStart !== world.hostStarts) {
      // The host was started anew in the middle: nothing runs and no mark is there, as a stop wants it.
      if (cut.verb === "stop") close(cut, "done", atMs);
      else close(cut, "failed", atMs, "host-restarted");
    }
    const operation = goingOf(service);
    const { instance } = service;
    if (instance) {
      const { stopFromMs } = instance;
      if (stopFromMs !== null && !instance.finished && atMs >= stopFromMs + FINISHING_MS) {
        yield { step: "finish" };
        instance.finished = true;
      }
      if (stopFromMs !== null && instance.hangs && atMs >= stopFromMs + STOP_LIMIT_MS) {
        // The stop is given up. The instance is still there, and so are its marks.
        instance.stopFromMs = null;
        instance.finished = false;
        if (operation) close(operation, "failed", stopFromMs + STOP_LIMIT_MS, "stop-timeout");
        return;
      }
      const phase = phaseOf(instance, atMs);
      const isItsStart = operation !== null && operation.id === instance.operation;
      if (phase !== "over") {
        if (isItsStart && phase === "ready") close(operation, "done", readyAtOf(instance));
        return;
      }
      if (stopFromMs !== null) yield { step: "end" };
      yield { step: "confirm" };
      service.last = endOf(instance);
      service.instance = null;
      if (isItsStart) close(operation, "failed", overAtOf(instance), service.last.reason);
    }

    // From here on nothing of it runs.
    const next = goingOf(service);
    // The helper that began this start died before it launched anything. Nobody launches it later.
    if (next?.verb === "start") close(next, "failed", atMs, "not-known");
    const keeps = next?.verb === "restart" ? next.cards : [];
    const back = marksOf(service).filter((card) => !keeps.includes(card));
    if (back.length > 0) {
      yield { step: "give-back" };
      for (const card of back) world.marks?.delete(card);
    }
    if (next?.verb === "stop") close(next, "done", service.last.sinceMs ?? atMs);
    if (next?.verb === "restart") {
      yield { step: "launch" };
      service.instance = launched(service.definition, next, service.last.sinceMs ?? atMs);
      yield* moveOn(service, atMs);
    }
  }

  /** For every service, as one may wait for a card that another one gives back. */
  function* moveAllOn(): Turns<void> {
    for (const service of world.services) {
      const { name } = service.definition;
      // Somebody is at work on it, in whose step this request was asked.
      if (held.has(name)) continue;
      held.add(name);
      yield* moveOn(service, clock());
      held.delete(name);
    }
  }

  // --------------------------------------------------------------- the verbs

  function preview(service: ExampleService): string {
    const { name } = service.definition;
    if (held.has(name)) return errorLine("busy");
    const atMs = clock();
    const start = cheapGrounds("start", service, atMs);
    start.push(start.every(isMet) ? lookAtCards(service, atMs) : notLookedAt(service));
    const grounds = { start, stop: cheapGrounds("stop", service, atMs), restart: cheapGrounds("restart", service, atMs) };
    const id = randomBytes(16).toString("hex");
    previews.set(id, { name, atMs, seen: seenOf(service), grounds });
    for (const oldest of previews.keys()) {
      if (previews.size <= MAX_PREVIEWS) break;
      previews.delete(oldest);
    }
    return answerLine({
      v: HELPER_VERSION,
      ok: true,
      verb: "preview",
      atMs,
      preview: { id, validForMs: VALID_FOR_MS },
      service: tell(service, atMs),
      decisions: {
        start: decisionOf("start", service, grounds.start, atMs),
        stop: decisionOf("stop", service, grounds.stop, atMs),
        restart: decisionOf("restart", service, grounds.restart, atMs),
      },
    });
  }

  function* decide(verb: HostServiceVerb, service: ExampleService, id: string): Turns<Outcome> {
    const { definition } = service;
    const { name } = definition;
    let idle = verb === "start" ? notLookedAt(service) : null;
    const decisionNow = (): HelperDecision => {
      const atMs = clock();
      return decisionOf(verb, service, [...cheapGrounds(verb, service, atMs), ...(idle ? [idle] : [])], atMs);
    };
    const refused = (refusal: HelperRefusal): Outcome => ({ result: "refused", repeated: false, refusal, decision: decisionNow() });

    // The record first: it outlives the helper that gave the id.
    const begun = service.operations.slice(0, TOLD_OPERATIONS).find((operation) => operation.id === id);
    if (begun) {
      if (begun.verb !== verb) return refused("preview-changed");
      return { result: "begun", repeated: true, refusal: null, decision: decisionNow() };
    }
    const kept = previews.get(id);
    if (!kept || kept.name !== name) return refused("preview-unknown");
    const atMs = clock();
    if (atMs - kept.atMs >= VALID_FOR_MS) return refused("preview-expired");
    const cheap = cheapGrounds(verb, service, atMs);
    const isAsSeen = seenOf(service) === kept.seen && metOf(cheap) === metOf(kept.grounds[verb].filter(isCheap));
    if (!isAsSeen) return refused("preview-changed");
    if (verb === "start" && cheap.every(isMet)) {
      yield { step: "look-at-cards" };
      idle = lookAtCards(service, clock());
      if (metOf([idle]) !== metOf(kept.grounds.start.filter((each) => !isCheap(each)))) return refused("preview-changed");
    }
    const decision = decisionOf(verb, service, [...cheap, ...(idle ? [idle] : [])], atMs);
    if (decision.would === "nothing") return { result: "nothing", repeated: false, refusal: null, decision };
    if (decision.would === "refuse") return refused("grounds");

    const cards = [...definition.cards].sort((a, b) => a - b);
    const taken: number[] = [];
    const refusedAfterMarks = (): Outcome => {
      for (const card of taken) world.marks?.delete(card);
      return refused("grounds");
    };
    if (verb !== "stop" && !marksLast) {
      const own = marksOf(service);
      for (const card of cards) {
        if (own.includes(card)) continue;
        yield { step: "mark", card };
        if (!host.takeMark(card, { holder: name, kind: "serving", operation: id })) return refusedAfterMarks();
        taken.push(card);
      }
    }
    yield { step: "check-signs-again" };
    if (!signGrounds(clock()).every(isMet)) return refusedAfterMarks();

    yield { step: "write-down" };
    const beganAtMs = clock();
    // Only a stop gets here while something goes on: it takes the place of that start or restart.
    const replaced = goingOf(service);
    if (replaced) close(replaced, "failed", beganAtMs, "stopped");
    const operation: ExampleOperation = {
      id,
      verb,
      state: "going",
      beganAtMs,
      endedAtMs: null,
      reason: null,
      cards,
      hostStart: world.hostStarts,
    };
    const named = new Set([...(world.marks?.values() ?? [])].map((mark) => mark.operation));
    service.operations = [operation, ...service.operations].filter((each, place) => place < TOLD_OPERATIONS || named.has(each.id));
    // One preview begins at most one operation, also when that has left the newest two.
    previews.delete(id);
    const wanted = verb === "stop" ? "should-be-off" : "should-run";
    if (definition.state !== wanted && definition.state !== "taken-out") {
      definition.state = wanted;
      definition.sinceMs = beganAtMs;
    }

    if (verb === "start") {
      yield { step: "launch" };
      service.instance = launched(definition, operation, clock());
      if (marksLast) {
        for (const card of cards) {
          yield { step: "mark", card };
          host.takeMark(card, { holder: name, kind: "serving", operation: id });
        }
      }
    } else if (service.instance) {
      // What ends it is the clock from here on. A restart launches it anew once its end is confirmed.
      service.instance.stopFromMs ??= beganAtMs;
    } else {
      close(operation, "done", beganAtMs);
    }
    return { result: "begun", repeated: false, refusal: null, decision };
  }

  function* act(verb: HostServiceVerb, service: ExampleService, id: string): Turns<string> {
    const { name } = service.definition;
    yield { step: "lock" };
    if (held.has(name)) return errorLine("busy");
    held.add(name);
    deciding.add(name);
    yield { step: "check" };
    const outcome = yield* decide(verb, service, id);
    yield { step: "answer" };
    held.delete(name);
    deciding.delete(name);
    const atMs = clock();
    return answerLine({ v: HELPER_VERSION, ok: true, verb, atMs, ...outcome, service: tell(service, atMs) });
  }

  return function* request(line) {
    const asked = readRequest(line);
    if (typeof asked === "string") return errorLine(asked);
    if (asked.verb === "list") {
      yield* moveAllOn();
      const atMs = clock();
      return answerLine({ v: HELPER_VERSION, ok: true, verb: "list", atMs, services: world.services.map((service) => tell(service, atMs)) });
    }
    const service = world.services.find(({ definition }) => definition.name === asked.name);
    if (!service) return errorLine("unknown-name");
    yield* moveAllOn();
    switch (asked.verb) {
      case "status": {
        const atMs = clock();
        return answerLine({ v: HELPER_VERSION, ok: true, verb: "status", atMs, service: tell(service, atMs) });
      }
      case "preview":
        return preview(service);
      default:
        return yield* act(asked.verb, service, asked.preview);
    }
  };
}

export type ExampleHelper = {
  /**
   * One line in, with or without its line feed; one line out, without one. Throws only what
   * `steps` throws: that is the kill, and the next request finds a helper that was started anew.
   * An empty text is no answer (answerNext with null).
   */
  ask(line: string): string;
  /** The next answer is this text instead, whatever was asked; null: no answer comes. The request is still worked on first. */
  answerNext(text: string | null): void;
  /** How often it looked at the cards, and how many requests it got. */
  looks(): number;
  requests(): number;
};

export function createExampleHelper({ host, now, steps }: {
  host: ExampleHost;
  now: () => number;
  /** Called before each step of an action, and of what the clock ends. It may throw. */
  steps?: (step: ExampleStep, card?: number) => void;
}): ExampleHelper {
  let looks = 0;
  let requests = 0;
  /** undefined: the answer is the helper's own. */
  let instead: string | null | undefined;
  const startAnew = () => helperOver({ host, now }, () => looks++, false);
  let request = startAnew();
  return {
    ask(line) {
      requests++;
      const given = instead;
      instead = undefined;
      try {
        const turns = request(line);
        for (;;) {
          const turn = turns.next();
          if (turn.done) return given === undefined ? turn.value : (given ?? "");
          steps?.(turn.value.step, turn.value.card);
        }
      } catch (err) {
        request = startAnew();
        throw err;
      }
    },
    answerNext(text) {
      instead = text;
    },
    looks: () => looks,
    requests: () => requests,
  };
}

/**
 * For the test of the race alone, and for nothing that runs: one life of the helper whose steps
 * the test drives itself, so that two requests can be under way at once. brokenMarksLast is no
 * setting. It takes the marks only after the launch, which is wrong, to prove that the test finds it.
 */
export function helperInTurnsForTheRaceTest({ host, now, brokenMarksLast = false }: {
  host: ExampleHost;
  now: () => number;
  brokenMarksLast?: boolean;
}): (line: string) => Generator<ExampleTurn, string, void> {
  return helperOver({ host, now }, () => {}, brokenMarksLast);
}

/** The helper behind the client's interface. A helper that throws (the kill) or gives no answer is a request without an answer. */
export function createExampleProvider(helper: ExampleHelper): HostServicesProvider {
  return {
    id: "example",
    async ask(line) {
      try {
        const text = helper.ask(line);
        if (text !== "") return { text };
      } catch {
        // What it had done by then is not known here, as with a real one.
      }
      return { fault: "no-answer", sent: true };
    },
  };
}

// -------------------------------------------------------------- the example cards

/** What an instance makes its cards read, as a fixed function of time. */
function figuresOf({ holdsGib }: ExampleDefinition, instance: ExampleInstance, atMs: number) {
  const phase = phaseOf(instance, atMs);
  const wave = Math.sin(atMs / (40 * SECOND_MS));
  const loadedPart = Math.min(1, Math.max(0, (atMs - instance.launchedAtMs - STARTING_MS) / LOADING_MS));
  const memoryUsedBytes = Math.round((1 + (holdsGib - 1) * loadedPart) * GIB);
  if (phase === "ready" || (phase === "finishing" && wasReady(instance))) {
    return { memoryUsedBytes, utilPercent: Math.round(55 + 10 * wave), powerW: Math.round(180 + 15 * wave), tempC: Math.round(60 + 2 * wave) };
  }
  if (phase === "loading") return { memoryUsedBytes, utilPercent: 8, powerW: 75, tempC: 42 };
  return { memoryUsedBytes, utilPercent: 0, powerW: 55, tempC: 45 };
}

/** For the synthetic card provider's option `services`: who is on the cards behind the first four, and what those cards read. */
export function exampleServiceCards(
  host: ExampleHost,
): (atMs: number) => { holders: HostHolder[]; readings: Map<number, Partial<GpuReading>> } {
  return (atMs) => {
    const readings = new Map<number, Partial<GpuReading>>();
    const holders = host.world.services.flatMap(({ definition, instance }): HostHolder[] => {
      if (!instance || !isUsing(instance, atMs)) return [];
      const figures = figuresOf(definition, instance, atMs);
      for (const card of instance.cards) readings.set(card, figures);
      const { container, launchedAtMs, cards } = instance;
      return [
        {
          id: `c:${container.padEnd(64, "0")}`,
          kind: "container",
          container,
          account: "root",
          own: false,
          startedAtS: Math.floor(launchedAtMs / SECOND_MS),
          engine: definition.engine,
          model: definition.model,
          program: definition.program,
          settings: definition.settings.map((setting) => ({ ...setting })),
          // Its engine is not read: the example's figures of engines are those of the example's runs.
          enginePort: null,
          enginePage: true,
          cards: [...cards].sort((a, b) => a - b).map((index) => ({ index, memoryUsedBytes: figures.memoryUsedBytes, processes: 1 })),
        },
      ];
    });
    return { holders, readings };
  };
}
