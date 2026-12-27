// The services that the host defines, as DeckTerm knows them, and what it asks the host to do with
// them (design: docs/plans/2026-12-25-host-monitor-services-design.md, part 3).
//
// One object holds what the host's helper told last, the actions whose outcome is open, the
// previews that were given out and to whom, and the limits on how often. It decides every refusal
// of DeckTerm itself, so that a route only hands on what is said here. DeckTerm starts nothing: the
// helper decides, and nothing is ever sent to it a second time without a new press.
//
// It has no timer for its questions: the Monitor's sampler calls sample(), so that the pauses hold
// here as for every other reader. Nobody who looks causes a question.

import {
  HELPER_ACTION_LIMIT_MS,
  HELPER_LIMIT_MS,
  HELPER_VERSION,
  askHelper,
  isPreviewId,
  isServiceName,
  isServiceVerb,
  type HelperExchange,
} from "./host-services-contract";
import type {
  HelperDecision,
  HelperGround,
  HelperOperation,
  HelperRefusal,
  HelperRequest,
  HelperService,
  HostOneService,
  HostService,
  HostServiceAct,
  HostServicePreview,
  HostServiceResult,
  HostServicesAnswer,
  HostServicesFault,
  HostServicesProvider,
  HostServicesState,
  HostServicesSummary,
  HostServiceVerb,
  Reason,
} from "./host-services-types";
import { createTerminalRateLimiter, type TerminalRateLimiter } from "./terminal-rate-limiter";

/** The list is asked for at most this often in rest, and with no sample before the third. */
const LIST_MIN_INTERVAL_MS = 15_000;
const LIST_MIN_SAMPLES = 3;
/** A list that is older than so many of its intervals is not known any more. */
const STALE_INTERVALS = 3;
/** So long after it began, an operation or an open outcome is looked for with every sample. */
const FOLLOWED_FOR_MS = 30 * 60_000;
/** A preview is passed on for so long after it came. */
const PREVIEW_FOR_MS = 60_000;
/**
 * So long after it was sent, an action that the helper has no operation for did not begin: its
 * preview has expired by then, whenever in the limit of the request it was decided.
 */
const DECIDED_AFTER_MS = 70_000;
/** The rows of this time are looked through for outcomes that a restart left open. */
const TAKEN_UP_FOR_MS = 24 * 60 * 60_000;
const STOP_WAIT_MS = 5_000;
/** The most acts that a trail tells. */
const TRAIL_MAX = 20;
/** The most rows that are read for them: an act that ended has two, and a refused look has one that is no act. */
const TRAIL_ROWS = 200;
/** The most names whose rows are kept: whoever may look can ask for any name. */
const TRAILS_KEPT = 64;
const LIMIT_WINDOW_MS = 60_000;

/** Why nothing may be asked now. "first-look": the pause file was not looked at yet. */
export type HostServicesPause = null | "switch" | "file" | "unchecked" | "first-look";

/** The count of reads, as the Monitor's ledger gives it for the two kinds of this part. */
export type HostServicesCounts = {
  begin(kind: "services" | "service-actions"): { end(outcome: "whole" | "failed"): void; gaveUp(): void };
};

export type HostServiceAction =
  | "host.service.read"
  | "host.service.preview"
  | "host.service.start"
  | "host.service.stop"
  | "host.service.restart";

/** One audit row of this part. data: words of fixed lists, ids and card positions only. */
export type HostServiceAuditRow = {
  actorUserId: string | null;
  action: HostServiceAction;
  name: string | null;
  decision: "allow" | "deny";
  reason: string;
  data: Record<string, unknown>;
};

export type HostServiceAuditSeen = HostServiceAuditRow & { atMs: number; who: string | null };

export type HostServicesAudit = {
  /** Writes one row now; throws when it could not be written. */
  write(row: HostServiceAuditRow): void;
  /** The rows of one service, the newest first, at most so many. */
  of(name: string, limit: number): HostServiceAuditSeen[];
  /**
   * The rows of allowed actions since that time, of every service, the newest first: each with the
   * row of how it ended, for the outcomes that a restart left open.
   */
  allowedSince(sinceMs: number): HostServiceAuditSeen[];
};

/** Who asks, as the routes found it. */
export type HostServicesPerson = { id: string; mayAct: boolean; whyNot: null | "mode" | "role" };

/** A refusal, or a fault of the exchange. code: the helper's own word, where it gave one. */
export type HostServicesRefusal = { error: string; reason: string; code?: string };

/** What a route answers: the status and the body, decided here so that no route decides anything. */
export type HostServicesReply<T> = { status: number; body: T | HostServicesRefusal };

export type HostServices = {
  readonly mode: "example" | "preview" | "act";
  /**
   * The turn of a sample, called by the Monitor's sampler and never in a pause by the file. Starts
   * what is due and returns: never throws, never waits.
   */
  sample(atMs: number): void;
  /**
   * A pause by the file began: nothing is known any more, and what is under way goes nowhere but
   * into the count and the open outcomes.
   */
  drop(): void;
  summary(atMs: number): HostServicesSummary;
  /** The newest list while it can be true, with the time at which it came; else null. */
  told(atMs: number): { atMs: number; list: HostService[] } | null;
  answer(atMs: number, person: HostServicesPerson): HostServicesAnswer;
  one(name: string, atMs: number, person: HostServicesPerson): HostOneService;
  preview(
    name: string,
    person: HostServicesPerson & { auditActorId?: string },
  ): Promise<HostServicesReply<HostServicePreview & { state: HostServicesState }>>;
  act(
    name: string,
    verb: HostServiceVerb,
    preview: string,
    person: HostServicesPerson & { auditActorId: string },
  ): Promise<HostServicesReply<HostServiceResult>>;
  /** A row of this part was written past this object, by a route: the rows that are kept are old. */
  forgetTrails(): void;
  /** The server stops: waits up to 5 seconds for requests under way. */
  stop(): Promise<void>;
};

// ------------------------------------------------------------------ the audit

/** What the rows of an action are called. */
export const HOST_SERVICE_ACTIONS: Readonly<Record<HostServiceVerb, HostServiceAction>> = {
  start: "host.service.start",
  stop: "host.service.stop",
  restart: "host.service.restart",
};

const verbOf = (action: HostServiceAction): HostServiceVerb | null => {
  const verb = action.slice("host.service.".length);
  return isServiceVerb(verb) ? verb : null;
};

// The four words of an allowed action: before it is sent, and how it ended.
const CHANGE = "change";
const CHANGE_DONE = "change_done";
const CHANGE_FAILED = "change_failed";
const CHANGE_UNKNOWN = "change_unknown";
type SecondWord = typeof CHANGE_DONE | typeof CHANGE_FAILED | typeof CHANGE_UNKNOWN;

/** The words of a union, each named once: the compiler says when one is missing or too many. */
type Words<W extends string> = { readonly [K in W]: true };

/** The helper refused it. Another request that is being decided is told as a refusal too. */
const REFUSED_WORDS: Words<HelperRefusal | "busy"> = {
  grounds: true,
  "preview-changed": true,
  "preview-expired": true,
  "preview-unknown": true,
  busy: true,
};
/** It had begun and failed. */
const FAILED_WORDS: Words<Reason> = {
  "never-started": true,
  "host-restarted": true,
  "start-timeout": true,
  exited: true,
  "out-of-memory": true,
  "image-missing": true,
  "model-missing": true,
  "model-failed": true,
  "stop-timeout": true,
  stopped: true,
  "not-known": true,
};
/** It did not begin: the helper was not reached, or has no operation for it. */
const NOT_BEGUN = "not-begun";
const NOT_BEGUN_WORDS: Words<HostServicesFault | typeof NOT_BEGUN> = {
  "no-helper": true,
  "not-allowed": true,
  "no-answer": true,
  "not-understood": true,
  "other-version": true,
  "helper-error": true,
  "not-begun": true,
};
type FailedWord = keyof typeof REFUSED_WORDS | keyof typeof FAILED_WORDS | keyof typeof NOT_BEGUN_WORDS;

const isIn = (words: object, word: unknown): boolean => typeof word === "string" && Object.hasOwn(words, word);

const REVISION = /^[0-9a-f]{12}$/;
const GROUND_ID = /^[a-z][a-z0-9-]{0,39}$/;
/** A refusal's reason: a word of this file, or of the decision who may read. */
const REASON_WORD = /^[a-z][a-z0-9_:-]{0,63}$/;
const MAX_CARDS = 64;
const MAX_CARD_INDEX = 1023;
const MAX_GROUNDS = 32;

const isCard = (value: unknown): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_CARD_INDEX;

function areGrounds(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const grounds = Object.entries(value);
  return (
    grounds.length <= MAX_GROUNDS &&
    grounds.every(([id, met]) => GROUND_ID.test(id) && (met === null || typeof met === "boolean"))
  );
}

/** Everything that may stand in the data of a row, and what it has to look like. */
const DATA_FORMS: Readonly<Record<string, (value: unknown) => boolean>> = {
  verb: isServiceVerb,
  preview: isPreviewId,
  revision: (value) => typeof value === "string" && REVISION.test(value),
  cards: (value) => Array.isArray(value) && value.length <= MAX_CARDS && value.every(isCard),
  grounds: areGrounds,
  example: (value) => typeof value === "boolean",
  // Only said when it is so.
  idle: (value) => value === true,
  reason: (value) => isIn(REFUSED_WORDS, value) || isIn(FAILED_WORDS, value) || isIn(NOT_BEGUN_WORDS, value),
  ground: (value) => typeof value === "string" && GROUND_ID.test(value),
};

/** The fields of each allowed row: those it needs, and those it may have beside them. */
const ALLOWED_DATA: Readonly<Record<string, { needs: readonly string[]; may: readonly string[] }>> = {
  [CHANGE]: { needs: ["preview", "revision", "cards", "grounds", "example"], may: ["idle"] },
  [CHANGE_DONE]: { needs: ["preview"], may: [] },
  [CHANGE_FAILED]: { needs: ["preview", "reason"], may: ["ground"] },
  [CHANGE_UNKNOWN]: { needs: ["preview"], may: [] },
};

/**
 * What is wrong with a row, or null. A row holds words of fixed lists, ids and card positions:
 * never the host's text, the name of an engine or a model, a path or a key. What is wrong is told
 * by the field alone, as its value is what must not be written anywhere.
 */
export function hostServiceAuditProblem(row: HostServiceAuditRow): string | null {
  const isAct = verbOf(row.action) !== null;
  if (row.name !== null && !isServiceName(row.name)) return "the name is not of the right form";
  let allowed: { needs: readonly string[]; may: readonly string[] };
  if (row.decision === "deny") {
    if (!REASON_WORD.test(row.reason)) return "the reason is no word";
    allowed = { needs: isAct ? ["verb"] : [], may: [] };
  } else {
    if (!isAct || !Object.hasOwn(ALLOWED_DATA, row.reason)) return "no such row is written";
    allowed = ALLOWED_DATA[row.reason];
  }
  for (const field of allowed.needs) {
    if (!Object.hasOwn(row.data, field)) return `${field} is missing`;
  }
  for (const [field, value] of Object.entries(row.data)) {
    if (!allowed.needs.includes(field) && !allowed.may.includes(field)) return "a field too many";
    if (DATA_FORMS[field]?.(value) !== true) return `${field} is not an allowed value`;
  }
  return null;
}

/** Checks a row and writes it now; throws when it may not or could not be written. */
export function writeHostServiceRow(audit: Pick<HostServicesAudit, "write">, row: HostServiceAuditRow): void {
  const problem = hostServiceAuditProblem(row);
  if (problem !== null) throw new Error(`audit row refused: ${problem}`);
  audit.write(row);
}

// ------------------------------------------------- the sentences of a refusal

const NOTHING_WAS: Readonly<Record<HostServiceVerb, string>> = {
  start: "Nothing was started.",
  stop: "Nothing was stopped.",
  restart: "Nothing was restarted.",
};
const BUSY = "Something is being decided for this service right now. Try again in a few seconds.";
const NOT_DEFINED = "The host defines no service with this name.";

/** What a state that is no answer means, as it is told in place of a list, a preview or a result. */
const STATE_SENTENCES: Readonly<Record<Exclude<HostServicesState, "ok" | "paused">, string>> = {
  "not-asked-yet": "The host was not asked yet.",
  "no-helper":
    "The host's helper is not there, or not where DeckTerm was told to look, so nothing is known of the services. DeckTerm asks again every 15 seconds.",
  "not-allowed": "DeckTerm may not ask the host's helper. The host's operator gives it that right.",
  "no-answer": "The host's helper gave no answer in time.",
  "not-understood": "The host's helper answered something that DeckTerm does not understand.",
  "other-version": "The host's helper speaks another version than this DeckTerm. One of the two has to be updated.",
  "helper-error": "The host's helper reports a fault.",
};

const REFUSED_BY_HELPER: Readonly<Record<HelperRefusal, (verb: HostServiceVerb) => string>> = {
  grounds: (verb) => `Refused: something changed since you looked. ${NOTHING_WAS[verb]}`,
  "preview-changed": () => "Refused: it is not any more what you looked at. Look again before you decide.",
  "preview-expired": () => "This look is older than a minute. Look again.",
  "preview-unknown": () =>
    "The host's helper was started anew since you looked and does not know this look any more. Nothing was changed. Look again.",
};

type Refused = { status: number; body: HostServicesRefusal };

const unknownService = (): Refused => ({ status: 404, body: { error: NOT_DEFINED, reason: "unknown_service" } });

const previewUnknown = (): Refused => ({
  status: 409,
  body: {
    error:
      "DeckTerm does not know this look: it was started anew since, or the look was somebody else's. Nothing was sent. Look again.",
    reason: "preview_unknown",
  },
});

/**
 * The state is the reason. verb: of an action, of which it is certain that it did not begin; null
 * for a look, and for an action that had begun with an earlier press.
 */
function notAnswered(state: HostServicesState, code: string | null, verb: HostServiceVerb | null): Refused {
  const sentence =
    code === "busy"
      ? BUSY
      : code === "unknown-name"
        ? NOT_DEFINED
        : state === "ok" || state === "paused"
          ? STATE_SENTENCES["not-asked-yet"]
          : state === "helper-error" && code !== null
            ? `The host's helper reports a fault (${code}).`
            : STATE_SENTENCES[state];
  const error = verb === null ? sentence : `${sentence} ${NOTHING_WAS[verb]}`;
  return { status: 503, body: { error, reason: state, ...(code === null ? {} : { code }) } };
}

/** Why a pause of this kind refuses a preview and an action. */
function pausedBy(pause: HostServicesPause): Refused | null {
  switch (pause) {
    case null:
      return null;
    case "switch":
      return {
        status: 409,
        body: {
          error: "GPU sampling is paused on this page. A look can make the host ask the cards, so resume first.",
          reason: "paused_on_page",
        },
      };
    case "file":
      return {
        status: 409,
        body: {
          error:
            "The host pauses DeckTerm. Nothing can be started, stopped or looked up until the pause is over. The host's own tools still work.",
          reason: "paused_by_host",
        },
      };
    case "unchecked":
      return {
        status: 409,
        body: {
          error: "The pause file could not be checked, so nothing can be started, stopped or looked up now.",
          reason: "paused_by_host",
        },
      };
    case "first-look":
      return {
        status: 409,
        body: {
          error: "DeckTerm has just started and is looking whether the host pauses. Try again in a few seconds.",
          reason: "paused_by_host",
        },
      };
  }
}

/** Counts a press and says whether it was one too many. */
function tooOften(limiter: TerminalRateLimiter, personId: string, error: string): Refused | null {
  if (limiter.canCreate(personId) !== "ok") return { status: 429, body: { error, reason: "rate_limited" } };
  limiter.record(personId);
  return null;
}

const underWayAlready = (): Refused => ({ status: 409, body: { error: BUSY, reason: "action_under_way" } });

const TOO_MANY_LOOKS = "Too many looks in a minute. Wait a moment.";
const TOO_MANY_ACTIONS = "Too many actions in a minute. Wait a moment.";

// ----------------------------------------------------------- what needs a look

const isGoing = ({ state }: HelperOperation): boolean => state === "going";

/** What of a service needs a look. While an operation goes on its states are on their way. */
function looksOf({ states, operations }: HelperService): HostService["look"] {
  if (operations.some(isGoing)) return [];
  const { definition, instance, model } = states;
  const looks: HostService["look"] = [];
  if (definition.state === "should-run") {
    if (instance.state === "ended") looks.push("should-run");
    else if (instance.state === "failed") looks.push("failed");
    else if (model.state === "failed") looks.push("model-failed");
  }
  if (definition.state === "should-be-off") {
    const { state } = instance;
    if (state === "starting" || state === "running" || state === "ending") looks.push("should-be-off");
  }
  // The model and the intake are often not known of a service that is well.
  if (definition.state === "unknown" || instance.state === "unknown") looks.push("state-not-known");
  return looks;
}

// ----------------------------------------------------------------- the service

/** One question: its place in the order of all, and the stretch between two pauses it was asked in. */
type Asked = { turn: number; stretch: number; atMs: number };

/** What was told of a service last, and by the answer to which question. */
type KnownService = {
  turn: number;
  /** The newest question when it came: whatever was asked later is newer. */
  cameInTurn: number;
  /** The helper's own time of the answer: it parts two that were under way side by side. */
  atMs: number;
  service: HelperService;
};

/** A preview that was given out. usedFor: the verb it was sent with; it begins at most one operation. */
type Look = {
  personId: string;
  name: string;
  cameAtMs: number;
  revision: string;
  cards: number[];
  /** No instance was there to end. */
  isIdle: boolean;
  decisions: Record<HostServiceVerb, HelperDecision>;
  usedFor: HostServiceVerb | null;
  /** A press with it is over and its end is told: that end stays the last word about it. */
  hasEnd: boolean;
};

/** An action without its second row. */
type Outcome = {
  name: string;
  verb: HostServiceVerb;
  preview: string;
  actorUserId: string | null;
  sentAtMs: number;
  /** From here on the time counts after which it cannot begin any more. */
  waitsFromMs: number;
  /** sent: its answer can still come. not-known: it did not come. begun: it is followed to its end. */
  phase: "sent" | "not-known" | "begun";
  /** What a list or a status told of its operation while the answer was still awaited. */
  seen: HelperOperation | null;
  /** An earlier press with the same look has its second row already, so this one writes none. */
  hasEnd: boolean;
};

/** Which grounds were met, without the host's text. */
const groundsMet = (grounds: HelperGround[]): Record<string, boolean | null> =>
  Object.fromEntries(grounds.map(({ id, met }) => [id, met]));

export function createHostServices({
  mode,
  provider,
  intervalMs,
  counts,
  pauseCause,
  audit,
  now = Date.now,
  onList,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  logFailure = (what) => console.error(`[host-services] ${what}`),
}: {
  mode: "example" | "preview" | "act";
  provider: HostServicesProvider;
  /** The sampler's interval: the pace and the age of a list follow it. */
  intervalMs: number;
  counts: HostServicesCounts;
  pauseCause: () => HostServicesPause;
  audit: HostServicesAudit;
  now?: () => number;
  /**
   * Told after every list that came, and with null when the list is no longer known: for whoever
   * follows the services.
   */
  onList?: (told: { atMs: number; list: HostService[] } | null) => void;
  /** For the limit of stop() alone. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Gets a fixed text, never an error: its text could name a path. */
  logFailure?: (what: string) => void;
}): HostServices {
  const isExample = mode === "example";
  const everySamples = Math.max(LIST_MIN_SAMPLES, Math.ceil(LIST_MIN_INTERVAL_MS / intervalMs));
  const staleAfterMs = STALE_INTERVALS * everySamples * intervalMs;
  const startedAtMs = now();

  let isStopped = false;
  const underWay = new Set<Promise<unknown>>();
  /** Goes up with every question. */
  let turns = 0;
  /** Goes up with every pause by the file: an answer from before it tells nothing any more. */
  let stretch = 0;

  /** The newest list, with the time at which it came and its own. Whether it still counts: currentList. */
  let told: { cameAtMs: number; toldAtMs: number; services: Map<string, KnownService> } | null = null;
  /** The time of the newest list by the helper, also when that list is too old by now. */
  let newestAtMs: number | null = null;
  let failure: { state: HostServicesFault; code: string | null; sinceMs: number } | null = null;
  /** Is a list or a status under way? */
  let isAsking = false;
  /** Samples since the last list was asked for. The first sample asks. */
  let samplesSince = everySamples;

  /** By the id of their preview, the oldest first. */
  const outcomes = new Map<string, Outcome>();
  let hasTakenUp = false;
  /** The previews that were sent before that: they are open or have ended here, and are not taken up. */
  const sentBefore = new Set<string>();
  /** Second rows that could not be written: tried again with every sample. */
  let unwritten: HostServiceAuditRow[] = [];
  /** The rows of a service, as they were read last. Forgotten with every row of this part that is written. */
  const trails = new Map<string, HostServiceAuditSeen[]>();

  /** The previews that were given out, by their id. */
  const looks = new Map<string, Look>();
  /** The previews under way, by the name of the service: one at a time. */
  const looking = new Map<
    string,
    { personId: string; reply: Promise<HostServicesReply<HostServicePreview & { state: HostServicesState }>> }
  >();
  const lookLimit = createTerminalRateLimiter({ windowMs: LIMIT_WINDOW_MS, perUserMax: 10, globalMax: 30, now });
  const actLimit = createTerminalRateLimiter({ windowMs: LIMIT_WINDOW_MS, perUserMax: 4, globalMax: 8, now });

  // ------------------------------------------------------------- what is known

  const isPausedByHost = (): boolean => {
    const pause = pauseCause();
    return pause !== null && pause !== "switch";
  };

  /** The newest list while it can be true. */
  function currentList(atMs: number): HostService[] | null {
    if (told === null) return null;
    const ageMs = atMs - told.cameAtMs;
    if (ageMs < 0 || ageMs > staleAfterMs) return null;
    return [...told.services.values()].map(({ service }) => withOwn(service));
  }

  /** What may be told: in a pause by the file nothing, also before drop() was called. */
  const listNow = (atMs: number): HostService[] | null => (isPausedByHost() ? null : currentList(atMs));

  const serviceNow = (name: string, atMs: number): HostService | null =>
    listNow(atMs)?.find((service) => service.name === name) ?? null;

  function stateNow(atMs: number): HostServicesState {
    if (isPausedByHost()) return "paused";
    if (failure !== null) return failure.state;
    return currentList(atMs) === null ? "not-asked-yet" : "ok";
  }

  /** What the helper told, with what DeckTerm knows beside it. */
  function withOwn(service: HelperService): HostService {
    let open: Outcome | null = null;
    for (const outcome of outcomes.values()) {
      if (outcome.name !== service.name || outcome.phase === "begun") continue;
      if (open === null || outcome.sentAtMs >= open.sentAtMs) open = outcome;
    }
    return {
      ...service,
      look: looksOf(service),
      asked: open === null ? null : { verb: open.verb, sinceMs: open.sentAtMs },
    };
  }

  function tellList(): void {
    if (!onList) return;
    try {
      const list = told === null ? null : currentList(told.cameAtMs);
      onList(told === null || list === null ? null : { atMs: told.cameAtMs, list });
    } catch {
      logFailure("the list of services could not be handed on");
    }
  }

  /** From here on nothing is known. An answer that is under way finds another stretch. */
  function forget(): boolean {
    const wasKnown = told !== null;
    stretch++;
    told = null;
    newestAtMs = null;
    failure = null;
    samplesSince = everySamples;
    return wasKnown;
  }

  const knownBy = (service: HelperService, asked: Asked, atMs: number): KnownService => ({
    turn: asked.turn,
    cameInTurn: turns,
    atMs,
    service,
  });

  /**
   * Does the first tell less of the operations than the second? It has one as going on that ended
   * there, or it does not have the newest one yet.
   */
  function tellsLess({ operations }: HelperService, { operations: others }: HelperService): boolean {
    const [newest] = others;
    if (newest === undefined) return false;
    const isEndMissing = operations.some(
      (operation) => isGoing(operation) && others.some((other) => other.id === operation.id && !isGoing(other)),
    );
    const isNewestMissing =
      !operations.some(({ id }) => id === newest.id) &&
      operations.every(({ beganAtMs }) => beganAtMs <= newest.beganAtMs);
    return isEndMissing || isNewestMissing;
  }

  /**
   * Is what is known newer than this answer? Two questions can be under way side by side, and the
   * later one may be answered first. Then the helper's own time decides; at the same time, what
   * tells more of the operations; else the order of the questions. So a clock that is set back
   * holds nothing up.
   */
  function isNewer(known: KnownService, asked: Asked, atMs: number, service: HelperService): boolean {
    if (asked.turn > known.cameInTurn) return false;
    if (known.atMs !== atMs) return known.atMs > atMs;
    const isLess = tellsLess(service, known.service);
    return isLess === tellsLess(known.service, service) ? known.turn > asked.turn : isLess;
  }

  /**
   * Takes what an answer about one service told of it, when nothing newer is known. atMs: the
   * helper's time of the answer. begun: the operation that this answer says to have begun. What is
   * known without it was seen before it began, also when it was asked for later.
   */
  function learn(service: HelperService, atMs: number, asked: Asked, begun: string | null = null): void {
    if (told === null || asked.stretch !== stretch) return;
    const known = told.services.get(service.name);
    if (known === undefined) return;
    const isBefore = begun !== null && !known.service.operations.some(({ id }) => id === begun);
    if (isNewer(known, asked, atMs, service) && !isBefore) return;
    told.services.set(service.name, knownBy(service, asked, atMs));
  }

  // --------------------------------------------------------------- one question

  const askedNow = (atMs: number): Asked => ({ turn: ++turns, stretch, atMs });

  /**
   * One question to the host, counted, and what is made of its answer. Everything up to the
   * provider happens in the turn of the caller: nothing may be awaited in here before askHelper.
   */
  function put<T>(
    kind: "services" | "service-actions",
    request: HelperRequest,
    limitMs: number,
    take: (exchange: HelperExchange) => T,
  ): Promise<T> {
    const read = counts.begin(kind);
    const answered = askHelper(provider, request, limitMs).then((exchange) => {
      read.end(exchange.ok ? "whole" : exchange.read);
      return take(exchange);
    });
    underWay.add(answered);
    const over = () => {
      underWay.delete(answered);
    };
    void answered.then(over, over);
    return answered;
  }

  /** A question of the sampler: nobody waits for it, so what goes wrong in it is only logged. */
  function follow(request: HelperRequest, take: (exchange: HelperExchange) => void): void {
    isAsking = true;
    void put("services", request, HELPER_LIMIT_MS, (exchange) => {
      isAsking = false;
      try {
        take(exchange);
      } catch {
        logFailure("what the host told of its services could not be taken");
      }
    });
  }

  function askList(atMs: number): void {
    samplesSince = 0;
    const asked = askedNow(atMs);
    follow({ v: HELPER_VERSION, verb: "list" }, (exchange) => {
      if (!exchange.ok) {
        noteFailure(exchange, asked);
        return;
      }
      const { answer } = exchange;
      if (answer.verb !== "list") return;
      takeUpOpen(asked.atMs);
      for (const service of answer.services) settle(service, asked);
      settleGone(new Set(answer.services.map(({ name }) => name)), asked);
      if (asked.stretch !== stretch) return;
      const services = new Map<string, KnownService>();
      for (const service of answer.services) {
        const known = told?.services.get(service.name);
        const isKept = known !== undefined && isNewer(known, asked, answer.atMs, service);
        services.set(service.name, isKept ? known : knownBy(service, asked, answer.atMs));
      }
      told = { cameAtMs: now(), toldAtMs: answer.atMs, services };
      newestAtMs = answer.atMs;
      failure = null;
      tellList();
    });
  }

  function askStatus(name: string, atMs: number): void {
    const asked = askedNow(atMs);
    follow({ v: HELPER_VERSION, verb: "status", name }, (exchange) => {
      if (!exchange.ok) {
        // That it is busy, or has no such service, is an answer of a helper that is well.
        if (exchange.read === "failed") noteFailure(exchange, asked);
        return;
      }
      const { answer } = exchange;
      if (answer.verb !== "status") return;
      settle(answer.service, asked);
      learn(answer.service, answer.atMs, asked);
      // The helper answers again. Without a list that is still true nothing would be known all the same.
      if (asked.stretch === stretch && currentList(now()) !== null) failure = null;
    });
  }

  function noteFailure({ state, code }: { state: HostServicesFault; code: string | null }, asked: Asked): void {
    if (asked.stretch !== stretch) return;
    failure = { state, code, sinceMs: failure?.sinceMs ?? now() };
  }

  // ----------------------------------------------------------- the turn of a sample

  /** Began it, or was it sent, so short a time ago that every sample looks for its end? */
  const isFollowed = (sinceMs: number, atMs: number): boolean => Math.abs(atMs - sinceMs) <= FOLLOWED_FOR_MS;

  function askWhatIsDue(atMs: number): void {
    if (isPausedByHost()) return;
    samplesSince++;
    if (isAsking) return;
    const followed = [...outcomes.values()].filter(
      ({ phase, sentAtMs }) => phase !== "sent" && isFollowed(sentAtMs, atMs),
    );
    const isSomethingGoing =
      followed.some(({ phase }) => phase === "begun") ||
      (currentList(atMs) ?? []).some(({ operations }) =>
        operations.some((operation) => isGoing(operation) && isFollowed(operation.beganAtMs, atMs)),
      );
    // One that the newest list does not have is asked for no more: the lists alone settle it.
    const names = new Set(followed.flatMap(({ name }) => (told === null || told.services.has(name) ? [name] : [])));
    const [name] = names;
    // The list keeps its own pace, as it gets old too. Between two of them the one service is enough.
    if (samplesSince >= everySamples || isSomethingGoing || names.size > 1) askList(atMs);
    else if (name !== undefined) askStatus(name, atMs);
  }

  function sample(atMs: number): void {
    if (isStopped) return;
    try {
      const rows = unwritten;
      unwritten = [];
      for (const row of rows) writeSecond(row);
      if (told !== null && currentList(atMs) === null) {
        told = null;
        tellList();
      }
      askWhatIsDue(atMs);
    } catch {
      logFailure("the services of the host could not be asked for");
    }
  }

  // ------------------------------------------------------------------- the rows

  function writeRow(row: HostServiceAuditRow): void {
    trails.clear();
    writeHostServiceRow(audit, row);
  }

  function writeSecond(row: HostServiceAuditRow): void {
    try {
      writeRow(row);
    } catch {
      logFailure("how an action ended could not be recorded");
      // A row that may not be written will not be right the next time either.
      if (hostServiceAuditProblem(row) === null) unwritten.push(row);
    }
  }

  /** A refusal stands, whether or not it could be recorded. */
  function recordRefusal(
    action: HostServiceAction,
    name: string,
    actorUserId: string,
    reason: string,
    data: Record<string, unknown>,
  ): void {
    try {
      writeRow({ actorUserId, action, name, decision: "deny", reason, data });
    } catch {
      logFailure("a refusal could not be recorded");
    }
  }

  const rowOf = (
    { actorUserId, verb, name }: Outcome,
    reason: typeof CHANGE | SecondWord,
    data: Record<string, unknown>,
  ): HostServiceAuditRow => ({ actorUserId, action: HOST_SERVICE_ACTIONS[verb], name, decision: "allow", reason, data });

  /** The end of an open outcome: its second row, of which each look has one, however often it was sent. */
  function close(outcome: Outcome, reason: SecondWord, more: { reason?: FailedWord; ground?: string } = {}): void {
    outcomes.delete(outcome.preview);
    const look = looks.get(outcome.preview);
    if (look !== undefined) look.hasEnd = true;
    if (outcome.hasEnd) return;
    writeSecond(rowOf(outcome, reason, { preview: outcome.preview, ...more }));
  }

  // ---------------------------------------------------------- the open outcomes

  /** Its operation is there, so it began: from here on that says how it goes and how it ended. */
  function takeOperation(outcome: Outcome, { state, reason }: HelperOperation): void {
    if (state === "going") outcome.phase = "begun";
    else if (state === "done") close(outcome, CHANGE_DONE);
    else close(outcome, CHANGE_FAILED, failedBy(reason ?? "not-known"));
  }

  /**
   * What the helper told of a service, held against the actions that are open for it. An answer
   * that was asked for before the time was over proves nothing about what came after.
   */
  function settle(service: HelperService, asked: Asked): void {
    const { name, operations, deciding } = service;
    for (const outcome of [...outcomes.values()]) {
      if (outcome.name !== name) continue;
      const operation = operations.find(({ id, verb }) => id === outcome.preview && verb === outcome.verb);
      if (outcome.phase === "sent") {
        // Its answer can still come and is waited for. What was seen meanwhile may not be told
        // again, and one that ended goes on no more, whatever an older answer says.
        if (operation !== undefined && (outcome.seen === null || isGoing(outcome.seen))) outcome.seen = operation;
        continue;
      }
      if (operation !== undefined) {
        takeOperation(outcome, operation);
        continue;
      }
      // The helper tells the newest two alone: behind two newer ones it cannot be seen any more.
      if (operations.length >= 2 && operations.every(({ beganAtMs }) => beganAtMs > outcome.sentAtMs)) {
        close(outcome, CHANGE_UNKNOWN);
      } else if (!deciding && isOverdue(outcome, asked)) {
        // One that the helper said to have begun is not one that never did.
        if (outcome.phase === "begun") close(outcome, CHANGE_UNKNOWN);
        else close(outcome, CHANGE_FAILED, failedBy(NOT_BEGUN));
      }
    }
  }

  /** The host defines the service no more: nobody tells its operations. */
  function settleGone(names: ReadonlySet<string>, asked: Asked): void {
    for (const outcome of [...outcomes.values()]) {
      if (outcome.phase === "sent" || names.has(outcome.name) || !isOverdue(outcome, asked)) continue;
      close(outcome, CHANGE_UNKNOWN);
    }
  }

  const isOverdue = ({ waitsFromMs }: Outcome, asked: Asked): boolean => asked.atMs - waitsFromMs >= DECIDED_AFTER_MS;

  const failedBy = (word: FailedWord, ground: string | null = null): { reason: FailedWord; ground?: string } => ({
    reason: word,
    ...(ground === null ? {} : { ground }),
  });

  /** Before the first list: what was sent before a restart and has no second row is open again. */
  function takeUpOpen(atMs: number): void {
    if (hasTakenUp) return;
    try {
      const rows = audit.allowedSince(atMs - TAKEN_UP_FOR_MS);
      // Its second row is newer than itself, so it is among them when there is one.
      const seconds = secondRows(rows);
      // The oldest first, as everything that is open.
      for (const row of [...rows].reverse()) {
        const { name, actorUserId } = row;
        const verb = verbOf(row.action);
        const preview = previewOfChange(row);
        if (name === null || verb === null || preview === null || outcomes.has(preview)) continue;
        // Of what was sent since the start the second row may still wait to be written.
        if (seconds.has(preview) || sentBefore.has(preview)) continue;
        outcomes.set(preview, {
          name,
          verb,
          preview,
          actorUserId,
          sentAtMs: row.atMs,
          waitsFromMs: Math.max(row.atMs, startedAtMs),
          phase: "not-known",
          seen: null,
          hasEnd: false,
        });
      }
      hasTakenUp = true;
      sentBefore.clear();
    } catch {
      logFailure("the actions that a restart left open could not be read");
    }
  }

  /**
   * The preview's id of a row that was written before an action was sent. An example is never
   * taken for a real one.
   */
  function previewOfChange({ decision, reason, data }: HostServiceAuditSeen): string | null {
    const { preview, example } = data;
    if (decision !== "allow" || reason !== CHANGE || example !== isExample) return null;
    return isPreviewId(preview) ? preview : null;
  }

  /** The second rows by the preview's id, of each the newest. */
  function secondRows(rows: HostServiceAuditSeen[]): Map<string, HostServiceAuditSeen> {
    const seconds = new Map<string, HostServiceAuditSeen>();
    for (const row of rows) {
      const { preview } = row.data;
      if (row.decision !== "allow" || row.reason === CHANGE || !isPreviewId(preview)) continue;
      if (!seconds.has(preview)) seconds.set(preview, row);
    }
    return seconds;
  }

  // ------------------------------------------------------------------ the trail

  /** Null when the rows could not be read. */
  function rowsOfTrail(name: string): HostServiceAuditSeen[] | null {
    const kept = trails.get(name);
    if (kept) return kept;
    try {
      const rows = audit.of(name, TRAIL_ROWS);
      if (trails.size >= TRAILS_KEPT) trails.clear();
      trails.set(name, rows);
      return rows;
    } catch {
      logFailure("what was done with a service could not be read");
      return null;
    }
  }

  function howItEnded(
    preview: string,
    second: HostServiceAuditSeen | undefined,
    operation: HelperOperation | undefined,
  ): Pick<HostServiceAct, "outcome" | "reason"> {
    if (second?.reason === CHANGE_UNKNOWN) return { outcome: "not-known", reason: null };
    if (second?.reason === CHANGE_FAILED) {
      const word = typeof second.data.reason === "string" ? second.data.reason : null;
      if (isIn(FAILED_WORDS, word)) return { outcome: "failed", reason: word };
      if (!isIn(REFUSED_WORDS, word)) return { outcome: "not-begun", reason: word };
      // The first ground that was not met says more than that there was one.
      const { ground } = second.data;
      return { outcome: "refused", reason: typeof ground === "string" ? ground : word };
    }
    // The row of its end holds, also against an answer that saw the operation still going on.
    if (second?.reason === CHANGE_DONE) {
      return { outcome: "done", reason: operation?.state === "done" ? operation.reason : null };
    }
    if (operation !== undefined) return { outcome: operation.state, reason: operation.reason };
    return { outcome: outcomes.get(preview)?.phase === "begun" ? "going" : "not-known", reason: null };
  }

  function trailOf(name: string, operations: HelperOperation[]): { trail: HostServiceAct[]; trailCut: boolean } {
    const rows = rowsOfTrail(name);
    // That nothing was done would be a statement about rows that nobody saw.
    if (rows === null) return { trail: [], trailCut: true };
    const seconds = secondRows(rows);
    const trail: HostServiceAct[] = [];
    const own = new Set<string>();
    for (const row of rows) {
      const { atMs, reason } = row;
      const verb = verbOf(row.action);
      if (verb === null) continue;
      // Without a name it was somebody all the same: null says that it did not go through here.
      const who = row.who ?? "somebody";
      if (row.decision === "deny") {
        trail.push({ id: null, atMs, verb, who, outcome: "refused", reason });
        continue;
      }
      const preview = previewOfChange(row);
      // One look is one act, also when it was sent again. The newest row comes first, so the time
      // is that of the last press.
      if (preview === null || own.has(preview)) continue;
      own.add(preview);
      const operation = operations.find((each) => each.id === preview && each.verb === verb);
      const second = seconds.get(preview);
      trail.push({
        id: preview,
        atMs,
        verb,
        who,
        ...howItEnded(preview, second, operation),
        endedAtMs: second?.atMs ?? null,
        ...(row.data.idle === true ? { idle: true } : {}),
      });
    }
    const isCut = rows.length >= TRAIL_ROWS;
    const oldestAtMs = rows.at(-1)?.atMs ?? 0;
    for (const { id, verb, state, beganAtMs, endedAtMs, reason } of operations) {
      if (own.has(id)) continue;
      // Its row may stand just behind the end of those that were read.
      if (isCut && beganAtMs - DECIDED_AFTER_MS < oldestAtMs) continue;
      trail.push({ id, atMs: beganAtMs, verb, who: null, outcome: state, reason, endedAtMs });
    }
    trail.sort((a, b) => b.atMs - a.atMs);
    return { trail: trail.slice(0, TRAIL_MAX), trailCut: isCut || trail.length > TRAIL_MAX };
  }

  // ---------------------------------------------------------------- the refusals

  /** Only what stands in the newest list is asked for. In a pause there is none, and that it pauses is told. */
  function whyNoService(name: string, atMs: number): Refused | null {
    const list = currentList(atMs);
    const state = stateNow(atMs);
    if (state === "paused") return null;
    if (list === null) return notAnswered(state, failure?.code ?? null, null);
    return list.some((service) => service.name === name) ? null : unknownService();
  }

  const whyNotOn = (): Refused | null =>
    mode === "preview"
      ? {
          status: 403,
          body: {
            error: "Starting and stopping are not switched on here. You can look at what would happen.",
            reason: "not_switched_on",
          },
        }
      : null;

  /**
   * While the rows from before the start cannot be read, nobody knows whether an action of then is
   * still open. A stop is sent all the same, as it is while one is known to be open.
   */
  const whyNotTakenUp = (verb: HostServiceVerb): Refused | null =>
    hasTakenUp || verb === "stop"
      ? null
      : {
          status: 503,
          body: {
            error: "Nothing was sent, because what was sent before could not be read. Try again in a few seconds.",
            reason: "audit_unavailable",
          },
        };

  /**
   * One action at a time, but for a stop: a start that hangs could not be ended otherwise. The
   * same stop pressed twice is still one.
   */
  function whyUnderWay(name: string, verb: HostServiceVerb, preview: string): Refused | null {
    const open = [...outcomes.values()].filter((outcome) => outcome.name === name && outcome.phase !== "begun");
    const isFree = verb === "stop" ? open.every((outcome) => outcome.preview !== preview) : open.length === 0;
    return isFree ? null : underWayAlready();
  }

  /**
   * One look at a time, and its answer belongs to the person who asked: somebody else has to press
   * anew in a moment. That is no limit on how often, so it is not told as one. This is about looks
   * alone: an action with a look of its own is sent whoever else looks, and the helper decides.
   */
  function whyLookedAt(name: string, personId: string): Refused | null {
    const open = looking.get(name);
    return open === undefined || open.personId === personId ? null : underWayAlready();
  }

  /** The preview, when this very person got it here for this service less than a minute ago. */
  function lookOf(preview: string, name: string, verb: HostServiceVerb, personId: string, atMs: number): Look | null {
    const look = looks.get(preview);
    if (look === undefined || look.personId !== personId || look.name !== name) return null;
    const ageMs = atMs - look.cameAtMs;
    if (ageMs < 0 || ageMs >= PREVIEW_FOR_MS) return null;
    return look.usedFor === null || look.usedFor === verb ? look : null;
  }

  // ------------------------------------------------------------------ a preview

  function takeLook(
    exchange: HelperExchange,
    personId: string,
    asked: Asked,
  ): HostServicesReply<HostServicePreview & { state: HostServicesState }> {
    if (!exchange.ok) return notAnswered(exchange.state, exchange.code, null);
    const { answer } = exchange;
    if (answer.verb !== "preview") return notAnswered("not-understood", null, null);
    const { service, decisions } = answer;
    const { id, validForMs } = answer.preview;
    const { name, revision, cards } = service;
    const { state: instance, reason } = service.states.instance;
    // One that did not end in time has failed and may be there all the same.
    const isIdle = instance === "ended" || (instance === "failed" && reason !== "stop-timeout");
    const cameAtMs = now();
    for (const [known, look] of looks) {
      if (Math.abs(cameAtMs - look.cameAtMs) >= PREVIEW_FOR_MS) looks.delete(known);
    }
    // An id that is given out twice stands for two looks: neither can be acted on.
    if (looks.delete(id) || outcomes.has(id)) return notAnswered("not-understood", null, null);
    learn(service, answer.atMs, asked);
    looks.set(id, { personId, name, cameAtMs, revision, cards, isIdle, decisions, usedFor: null, hasEnd: false });
    return {
      status: 200,
      body: {
        name,
        atMs: answer.atMs,
        mode,
        id,
        validForMs,
        service: withOwn(service),
        decisions,
        state: stateNow(cameAtMs),
      },
    };
  }

  async function preview(
    name: string,
    person: HostServicesPerson & { auditActorId?: string },
  ): Promise<HostServicesReply<HostServicePreview & { state: HostServicesState }>> {
    // From here to the question nothing is awaited: a look at the pause file that comes between
    // two turns finds either nothing or a read that is open.
    const atMs = now();
    const refused =
      tooOften(lookLimit, person.id, TOO_MANY_LOOKS) ??
      whyNoService(name, atMs) ??
      whyLookedAt(name, person.id) ??
      pausedBy(pauseCause());
    if (refused !== null) {
      recordRefusal("host.service.preview", name, person.auditActorId ?? person.id, refused.body.reason, {});
      return refused;
    }
    const open = looking.get(name);
    if (open !== undefined) return open.reply;
    const asked = askedNow(atMs);
    const reply = put("service-actions", { v: HELPER_VERSION, verb: "preview", name }, HELPER_LIMIT_MS, (exchange) => {
      looking.delete(name);
      const taken = takeLook(exchange, person.id, asked);
      // The host refused it or gave no answer that counts: a refused look too.
      if ("reason" in taken.body) {
        recordRefusal("host.service.preview", name, person.auditActorId ?? person.id, taken.body.reason, {});
      }
      return taken;
    });
    looking.set(name, { personId: person.id, reply });
    return reply;
  }

  // ------------------------------------------------------------------ an action

  /**
   * The same look had begun an operation with an earlier press, which is followed on as if this
   * press had not been: one look begins at most one operation.
   */
  function followEarlier(earlier: Outcome, { seen }: Outcome): void {
    outcomes.set(earlier.preview, earlier);
    if (seen !== null) takeOperation(earlier, seen);
  }

  /**
   * The answer says that this request began nothing, and a look that began nothing is used up: its
   * row says how that press ended, and another press has a look of its own. Where the look had
   * begun something, with an earlier press or by what a list told meanwhile, that is what holds.
   */
  function closeNotBegun(
    outcome: Outcome,
    earlier: Outcome | null,
    word: FailedWord,
    ground: string | null = null,
  ): void {
    if (earlier !== null) followEarlier(earlier, outcome);
    else if (outcome.seen !== null) takeOperation(outcome, outcome.seen);
    else if (outcome.hasEnd) outcomes.delete(outcome.preview);
    else {
      looks.delete(outcome.preview);
      close(outcome, CHANGE_FAILED, failedBy(word, ground));
    }
  }

  function takeResult(
    exchange: HelperExchange,
    outcome: Outcome,
    earlier: Outcome | null,
    asked: Asked,
  ): HostServicesReply<HostServiceResult> {
    const { name, verb } = outcome;
    const answer = exchange.ok && "result" in exchange.answer ? exchange.answer : null;
    if (answer === null) {
      if (!exchange.ok && exchange.begun === "no") {
        // This press began nothing, but one before it did: that nothing was started would be false then.
        const hadBegun = earlier !== null || outcome.hasEnd || outcome.seen !== null;
        closeNotBegun(outcome, earlier, exchange.code === "busy" ? "busy" : exchange.state);
        return notAnswered(exchange.state, exchange.code, hadBegun ? null : verb);
      }
      // An answer of its own: neither refused nor begun, and never asked for a second time.
      if (earlier !== null) followEarlier(earlier, outcome);
      else {
        outcome.phase = "not-known";
        if (outcome.seen !== null) takeOperation(outcome, outcome.seen);
      }
      return { status: 202, body: { result: "not-known", service: serviceNow(name, now()) } };
    }
    const { result, repeated, refusal, decision, service } = answer;
    learn(service, answer.atMs, asked, result === "begun" ? outcome.preview : null);
    if (result === "refused" || refusal !== null) {
      const word: HelperRefusal = refusal ?? "grounds";
      const unmet = word === "grounds" ? decision.grounds.find(({ met }) => met !== true) : undefined;
      closeNotBegun(outcome, earlier, word, unmet?.id ?? null);
      const error = REFUSED_BY_HELPER[word](verb);
      return { status: 409, body: { result: "refused", reason: word, error, decision } };
    }
    if (result === "nothing") {
      if (earlier !== null) followEarlier(earlier, outcome);
      else close(outcome, CHANGE_DONE);
    } else {
      outcome.phase = "begun";
      // The answer may tell its end already, when the same preview is sent once more.
      settle(service, asked);
      // Or a list told its end before this answer came.
      if (outcomes.get(outcome.preview) === outcome && outcome.seen !== null) takeOperation(outcome, outcome.seen);
    }
    return { status: 200, body: { result, repeated, service: withOwn(service) } };
  }

  async function act(
    name: string,
    verb: HostServiceVerb,
    preview: string,
    person: HostServicesPerson & { auditActorId: string },
  ): Promise<HostServicesReply<HostServiceResult>> {
    const atMs = now();
    const look = lookOf(preview, name, verb, person.id, atMs);
    // ONE TURN from here to put(), which asks the provider before it returns: the pause, the row,
    // the begin of the count and the question. Nothing may be awaited in between. So a look at
    // the pause file finds either nothing or a read that is open and is waited for, and nothing
    // is sent that has no row.
    const refused =
      tooOften(actLimit, person.id, TOO_MANY_ACTIONS) ??
      whyNoService(name, atMs) ??
      whyNotOn() ??
      (look === null ? previewUnknown() : null) ??
      whyUnderWay(name, verb, preview) ??
      pausedBy(pauseCause()) ??
      whyNotTakenUp(verb);
    if (refused !== null || look === null) {
      const reply = refused ?? previewUnknown();
      recordRefusal(HOST_SERVICE_ACTIONS[verb], name, person.auditActorId, reply.body.reason, { verb });
      return reply;
    }
    /** What this same look began with an earlier press and is not over yet. */
    const earlier = outcomes.get(preview) ?? null;
    const outcome: Outcome = {
      name,
      verb,
      preview,
      actorUserId: person.auditActorId,
      sentAtMs: atMs,
      waitsFromMs: atMs,
      phase: "sent",
      seen: null,
      hasEnd: look.hasEnd,
    };
    const { revision, cards } = look;
    const grounds = groundsMet(look.decisions[verb].grounds);
    // A stop without an instance only takes the wish back. The trail tells it so, also after a restart.
    const idle = verb === "stop" && look.isIdle ? { idle: true } : {};
    try {
      writeRow(rowOf(outcome, CHANGE, { preview, revision, cards, grounds, example: isExample, ...idle }));
    } catch {
      logFailure("an action was not sent: its row could not be written");
      return {
        status: 503,
        body: {
          error: "Nothing was sent, because it could not be recorded. Try again.",
          reason: "audit_unavailable",
        },
      };
    }
    look.usedFor = verb;
    outcomes.set(preview, outcome);
    if (!hasTakenUp) sentBefore.add(preview);
    const asked = askedNow(atMs);
    return put("service-actions", { v: HELPER_VERSION, verb, name, preview }, HELPER_ACTION_LIMIT_MS, (exchange) =>
      takeResult(exchange, outcome, earlier, asked),
    );
  }

  // --------------------------------------------------------------- what is told

  function answerWithoutList(
    atMs: number,
    { mayAct, whyNot }: HostServicesPerson,
  ): Omit<HostServicesAnswer, "list"> {
    const state = stateNow(atMs);
    const isKnown = state !== "paused" && currentList(atMs) !== null;
    const fault = state === "paused" ? null : failure;
    return {
      atMs,
      mode,
      state,
      code: fault?.code ?? null,
      failingSinceMs: fault?.sinceMs ?? null,
      toldAtMs: isKnown && told !== null ? told.toldAtMs : null,
      may: { act: mayAct, whyNot },
    };
  }

  return {
    mode,
    sample,

    drop() {
      if (forget()) tellList();
    },

    summary(atMs) {
      const list = listNow(atMs);
      return {
        state: stateNow(atMs),
        atMs: isPausedByHost() ? null : newestAtMs,
        defined: list === null ? null : list.length,
        ready: list === null ? null : list.filter(({ states }) => states.model.state === "ready").length,
        needLook: list === null ? null : list.filter(({ look }) => look.length > 0).length,
      };
    },

    told(atMs) {
      const list = listNow(atMs);
      return list === null || told === null ? null : { atMs: told.cameAtMs, list };
    },

    answer: (atMs, person) => ({ ...answerWithoutList(atMs, person), list: listNow(atMs) }),

    one(name, atMs, person) {
      const service = serviceNow(name, atMs);
      return { ...answerWithoutList(atMs, person), service, ...trailOf(name, service?.operations ?? []) };
    },

    preview,
    act,

    forgetTrails() {
      trails.clear();
    },

    async stop() {
      isStopped = true;
      forget();
      if (underWay.size === 0) return;
      let timer: unknown = null;
      const limit = new Promise<void>((resolve) => {
        timer = setTimer(resolve, STOP_WAIT_MS);
      });
      await Promise.race([Promise.allSettled([...underWay]), limit]);
      clearTimer(timer);
    },
  };
}
