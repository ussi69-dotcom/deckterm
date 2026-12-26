// The contract with the host's helper as code: the line of a request, the reading of an answer,
// and what a bad answer means (design: docs/plans/2026-12-25-host-monitor-services-design.md,
// part 2).
//
// The helper is written by somebody else against the same text, and it may be newer than this.
// So an answer is either understood as a whole or not at all: every object is built anew from
// the fields the contract knows, and what does not fit is never shown cut, cleaned or guessed.
// Nothing here says a piece of an answer that was not understood: it could name a path.

import type {
  HelperActionAnswer,
  HelperAnswer,
  HelperDecision,
  HelperGround,
  HelperOperation,
  HelperRefusal,
  HelperRequest,
  HelperService,
  HostServicesFault,
  HostServicesProvider,
  HostServiceVerb,
  Reason,
  Source,
  Told,
} from "./host-services-types";

export const HELPER_VERSION = 1;
/** With its line feed. */
export const HELPER_REQUEST_MAX_BYTES = 512;
/** With its line feed. */
export const HELPER_ANSWER_MAX_BYTES = 64 * 1024;
/** For list, status and preview: all of it, connecting included. */
export const HELPER_LIMIT_MS = 5_000;
/** For start, stop and restart. */
export const HELPER_ACTION_LIMIT_MS = 15_000;
export const HELPER_MAX_SERVICES = 32;
/** The longest text of a ground. */
export const HELPER_TEXT_MAX = 160;

const MAX_OPERATIONS = 2;
const MAX_GROUNDS = 32;
const MAX_CARDS = 64;
const MAX_CARD_INDEX = 1023;
const MAX_ENGINE_TEXT = 200;
const MAX_VALID_FOR_MS = 3_600_000;
const MAX_VERSIONS = 16;

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PREVIEW_ID = /^[0-9a-f]{32}$/;
/** A revision, and the first characters of a container's id. */
const SHORT_ID = /^[0-9a-f]{12}$/;
/** A word of a list: also one that a newer helper has and this DeckTerm does not know. */
const WORD = /^[a-z][a-z-]{0,39}$/;
const GROUND_ID = /^[a-z][a-z0-9-]{0,39}$/;
/** What must not be in a text: it could break the line, or turn the order of what stands around it. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;
/** What nobody sees. It may join two signs, and a text of nothing else is none. */
const UNSEEN = /[\s\p{Default_Ignorable_Code_Point}]/gu;

// ------------------------------------------------------------------ the words

/** The words of a union, each named once: the compiler says when one is missing or too many. */
type Words<W extends string> = { readonly [K in W]: true };
type States = HelperService["states"];

const VERBS: Words<HostServiceVerb> = { start: true, stop: true, restart: true };
const DEFINITION_STATES: Words<Exclude<States["definition"]["state"], "unknown">> = {
  "should-run": true,
  "should-be-off": true,
  "taken-out": true,
};
const INSTANCE_STATES: Words<Exclude<States["instance"]["state"], "unknown">> = {
  starting: true,
  running: true,
  ending: true,
  ended: true,
  failed: true,
};
const MODEL_STATES: Words<Exclude<States["model"]["state"], "unknown">> = {
  "not-loaded": true,
  loading: true,
  ready: true,
  unloading: true,
  failed: true,
};
const INTAKE_STATES: Words<Exclude<States["intake"]["state"], "unknown">> = { off: true, on: true, finishing: true };
const SOURCES: Words<Source> = {
  definition: true,
  unit: true,
  launcher: true,
  engine: true,
  gateway: true,
  note: true,
  driver: true,
  record: true,
  helper: true,
  "not-known": true,
};
const REASONS: Words<Reason> = {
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
const OPERATION_STATES: Words<HelperOperation["state"]> = { going: true, done: true, failed: true };
const WOULD: Words<HelperDecision["would"]> = { begin: true, nothing: true, refuse: true };
const RESULTS: Words<"begun" | "nothing" | "refused"> = { begun: true, nothing: true, refused: true };
const REFUSALS: Words<HelperRefusal> = {
  grounds: true,
  "preview-changed": true,
  "preview-expired": true,
  "preview-unknown": true,
};

const isOneOf = <W extends string>(words: Words<W>, word: string): word is W => Object.hasOwn(words, word);

// ---------------------------------------------------------------- the request

export function isServiceName(value: unknown): value is string {
  return typeof value === "string" && NAME.test(value);
}

export function isPreviewId(value: unknown): value is string {
  return typeof value === "string" && PREVIEW_ID.test(value);
}

/** The three verbs that change something. */
export function isServiceVerb(value: unknown): value is HostServiceVerb {
  return typeof value === "string" && isOneOf(VERBS, value);
}

/**
 * The one line of a request, with its line feed; null when the request is not of the contract's
 * form. It is built from the fields that its verb has, so that no other field can be sent
 * whatever the caller's object carries.
 */
export function helperRequestLine(request: HelperRequest): string | null {
  const given: { v?: unknown; verb?: unknown; name?: unknown; preview?: unknown } = request;
  const { verb, name, preview } = given;
  if (given.v !== HELPER_VERSION) return null;
  let sent: HelperRequest;
  if (verb === "list") {
    sent = { v: HELPER_VERSION, verb };
  } else if (!isServiceName(name)) {
    return null;
  } else if (verb === "status" || verb === "preview") {
    sent = { v: HELPER_VERSION, verb, name };
  } else if (isServiceVerb(verb) && isPreviewId(preview)) {
    sent = { v: HELPER_VERSION, verb, name, preview };
  } else {
    return null;
  }
  const line = `${JSON.stringify(sent)}\n`;
  return Buffer.byteLength(line) > HELPER_REQUEST_MAX_BYTES ? null : line;
}

// ----------------------------------------------------------------- the answer

/** Why an answer was not understood, for a test and a line of the log. */
export type HelperWhyNot =
  /** The text is no JSON. */
  | "no-json"
  /** It is JSON and no object. */
  | "no-object"
  /** A field is missing or of another type. */
  | "field"
  /** A field is of its type and not within its form: too long, too many, a word that is none of its list. */
  | "form"
  /** Two fields cannot both be true. */
  | "contradiction"
  /** It answers another verb. */
  | "other-verb"
  /** It is about another service. */
  | "other-name";

export type HelperParsed =
  | { kind: "answer"; answer: HelperAnswer }
  /** The helper's own error, ok: false. */
  | { kind: "error"; code: string; speaks: number[] }
  /** Another v than 1. */
  | { kind: "other-version"; speaks: number[] | null }
  /** why: a HelperWhyNot, never a piece of the answer. */
  | { kind: "not-understood"; why: string };

/** Ends the reading of an answer. It never leaves this module. */
class Misfit extends Error {
  constructor(readonly why: HelperWhyNot) {
    super(why);
  }
}

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fieldsOf(value: unknown): Fields {
  if (!isObject(value)) throw new Misfit("field");
  return value;
}

function listOf(value: unknown, most: number): unknown[] {
  if (!Array.isArray(value)) throw new Misfit("field");
  if (value.length > most) throw new Misfit("form");
  return value;
}

function stringOf(value: unknown): string {
  if (typeof value !== "string") throw new Misfit("field");
  return value;
}

function truthOf(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Misfit("field");
  return value;
}

function wholeOf(value: unknown, least: number, most: number): number {
  if (typeof value !== "number") throw new Misfit("field");
  if (!Number.isSafeInteger(value) || value < least || value > most) throw new Misfit("form");
  return value;
}

/** A time, or a number of something: whole, and 0 or more. */
const countOf = (value: unknown): number => wholeOf(value, 0, Number.MAX_SAFE_INTEGER);

function matching(value: unknown, form: RegExp): string {
  const text = stringOf(value);
  if (!form.test(text)) throw new Misfit("form");
  return text;
}

/** Characters are counted as a person counts them, not in the halves that some of them have here. */
function textOf(value: unknown, most: number): string {
  const text = stringOf(value);
  if (text.replace(UNSEEN, "") === "" || CONTROL.test(text) || [...text].length > most) throw new Misfit("form");
  return text;
}

const orNull = <T>(value: unknown, read: (value: unknown) => T): T | null => (value === null ? null : read(value));

/** A word that must be one of its list: on a guess the page could act wrongly. */
function oneOf<W extends string>(value: unknown, words: Words<W>): W {
  const word = stringOf(value);
  if (!isOneOf(words, word)) throw new Misfit("form");
  return word;
}

/** A word that a newer helper may have beyond the list: then the stand-in for "not known". */
function oneOfOr<W extends string, Other extends string>(value: unknown, words: Words<W>, other: Other): W | Other {
  const word = matching(value, WORD);
  return isOneOf(words, word) ? word : other;
}

/** The helper told it; which of its sources an unknown word means is not known. */
const sourceOf = (value: unknown): Source => oneOfOr(value, SOURCES, "not-known");
const reasonOf = (value: unknown): Reason => oneOfOr(value, REASONS, "not-known");

function noneTwice(values: ReadonlyArray<string | number>): void {
  if (new Set(values).size !== values.length) throw new Misfit("form");
}

function cardsOf(value: unknown): number[] {
  const cards = listOf(value, MAX_CARDS).map((card) => wholeOf(card, 0, MAX_CARD_INDEX));
  noneTwice(cards);
  return cards;
}

function toldOf<S extends string>(value: unknown, words: Words<S>): Told<S> {
  const told = fieldsOf(value);
  const state = oneOfOr(told.state, words, "unknown");
  const sinceMs = orNull(told.sinceMs, countOf);
  const reason = orNull(told.reason, reasonOf);
  const source = orNull(told.source, sourceOf);
  const confirmedAtMs = orNull(told.confirmedAtMs, countOf);
  // Only what is not known has nobody who said it and no time.
  if (state !== "unknown" && (source === null || confirmedAtMs === null)) throw new Misfit("contradiction");
  return { state, sinceMs, reason, source, confirmedAtMs };
}

function operationOf(value: unknown): HelperOperation {
  const operation = fieldsOf(value);
  const read: HelperOperation = {
    id: matching(operation.id, PREVIEW_ID),
    verb: oneOf(operation.verb, VERBS),
    state: oneOf(operation.state, OPERATION_STATES),
    beganAtMs: countOf(operation.beganAtMs),
    endedAtMs: orNull(operation.endedAtMs, countOf),
    reason: orNull(operation.reason, reasonOf),
  };
  if ((read.state === "going") !== (read.endedAtMs === null)) throw new Misfit("contradiction");
  return read;
}

function serviceOf(value: unknown): HelperService {
  const service = fieldsOf(value);
  const states = fieldsOf(service.states);
  return {
    name: matching(service.name, NAME),
    revision: matching(service.revision, SHORT_ID),
    engine: orNull(service.engine, (text) => textOf(text, MAX_ENGINE_TEXT)),
    model: orNull(service.model, (text) => textOf(text, MAX_ENGINE_TEXT)),
    cards: cardsOf(service.cards),
    container: orNull(service.container, (id) => matching(id, SHORT_ID)),
    states: {
      definition: toldOf(states.definition, DEFINITION_STATES),
      instance: toldOf(states.instance, INSTANCE_STATES),
      model: toldOf(states.model, MODEL_STATES),
      intake: toldOf(states.intake, INTAKE_STATES),
    },
    operations: listOf(service.operations, MAX_OPERATIONS).map(operationOf),
    deciding: truthOf(service.deciding),
  };
}

function groundOf(value: unknown): HelperGround {
  const ground = fieldsOf(value);
  return {
    id: matching(ground.id, GROUND_ID),
    met: orNull(ground.met, truthOf),
    source: sourceOf(ground.source),
    seenAtMs: orNull(ground.seenAtMs, countOf),
    cards: cardsOf(ground.cards),
    text: orNull(ground.text, (text) => textOf(text, HELPER_TEXT_MAX)),
  };
}

function decisionOf(value: unknown): HelperDecision {
  const decision = fieldsOf(value);
  const would = oneOf(decision.would, WOULD);
  const grounds = listOf(decision.grounds, MAX_GROUNDS).map(groundOf);
  noneTwice(grounds.map(({ id }) => id));
  const effect = fieldsOf(decision.effect);
  // One that could not be told counts as not met.
  if (would === "begin" && grounds.some(({ met }) => met !== true)) throw new Misfit("contradiction");
  return {
    would,
    grounds,
    effect: {
      cards: cardsOf(effect.cards),
      endsRequests: orNull(effect.endsRequests, countOf),
      usualMs: orNull(effect.usualMs, countOf),
    },
  };
}

/** The service of an answer that is about one: it must be the one that was asked for. */
function askedServiceOf(value: unknown, name: string): HelperService {
  const service = serviceOf(value);
  if (service.name !== name) throw new Misfit("other-name");
  return service;
}

/**
 * Can this result come from the decision that stands beside it? Only of an action that is decided
 * now: a repeated answer tells an earlier one. A preview that is unknown, too old or another by
 * now is refused whatever the decision of now is.
 */
function fitsDecision(
  result: HelperActionAnswer["result"],
  refusal: HelperRefusal | null,
  { would }: HelperDecision,
): boolean {
  if (result === "begun") return would === "begin";
  if (result === "nothing") return would === "nothing";
  return refusal !== "grounds" || would === "refuse";
}

function answerOf(fields: Fields, asked: HelperRequest): HelperAnswer {
  if (stringOf(fields.verb) !== asked.verb) throw new Misfit("other-verb");
  const atMs = countOf(fields.atMs);
  switch (asked.verb) {
    case "list": {
      const services = listOf(fields.services, HELPER_MAX_SERVICES).map(serviceOf);
      noneTwice(services.map(({ name }) => name));
      return { v: HELPER_VERSION, ok: true, verb: "list", atMs, services };
    }
    case "status": {
      const service = askedServiceOf(fields.service, asked.name);
      return { v: HELPER_VERSION, ok: true, verb: "status", atMs, service };
    }
    case "preview": {
      const preview = fieldsOf(fields.preview);
      const decisions = fieldsOf(fields.decisions);
      return {
        v: HELPER_VERSION,
        ok: true,
        verb: "preview",
        atMs,
        preview: { id: matching(preview.id, PREVIEW_ID), validForMs: wholeOf(preview.validForMs, 1, MAX_VALID_FOR_MS) },
        service: askedServiceOf(fields.service, asked.name),
        decisions: {
          start: decisionOf(decisions.start),
          stop: decisionOf(decisions.stop),
          restart: decisionOf(decisions.restart),
        },
      };
    }
    default: {
      const result = oneOf(fields.result, RESULTS);
      const refusal = orNull(fields.refusal, (word) => oneOf(word, REFUSALS));
      const repeated = truthOf(fields.repeated);
      if ((result === "refused") !== (refusal !== null)) throw new Misfit("contradiction");
      const decision = decisionOf(fields.decision);
      if (!repeated && !fitsDecision(result, refusal, decision)) throw new Misfit("contradiction");
      return {
        v: HELPER_VERSION,
        ok: true,
        verb: asked.verb,
        atMs,
        result,
        repeated,
        refusal,
        decision,
        service: askedServiceOf(fields.service, asked.name),
      };
    }
  }
}

const isNumber = (value: unknown): value is number => typeof value === "number";

/**
 * Reads one line of the helper, without its line feed, as the answer to what was asked. It never
 * throws. A word that is not known becomes "not known" where a person only reads it, and makes
 * the answer not understood where the page would act by it.
 */
export function parseHelperAnswer(text: string, asked: HelperRequest): HelperParsed {
  let fields: unknown;
  try {
    fields = JSON.parse(text);
  } catch {
    return { kind: "not-understood", why: "no-json" };
  }
  try {
    if (!isObject(fields)) throw new Misfit("no-object");
    if (!isNumber(fields.v)) throw new Misfit("field");
    if (fields.v !== HELPER_VERSION) {
      const speaks: unknown = fields.speaks;
      return { kind: "other-version", speaks: Array.isArray(speaks) && speaks.every(isNumber) ? speaks : null };
    }
    if (truthOf(fields.ok)) return { kind: "answer", answer: answerOf(fields, asked) };
    return {
      kind: "error",
      code: matching(fields.error, WORD),
      speaks: listOf(fields.speaks, MAX_VERSIONS).map(countOf),
    };
  } catch (err) {
    return { kind: "not-understood", why: err instanceof Misfit ? err.why : "form" };
  }
}

// --------------------------------------------------------------- one exchange

export type HelperExchange =
  | { ok: true; answer: HelperAnswer }
  | {
      ok: false;
      state: HostServicesFault;
      code: string | null;
      /** How the count of reads takes it. */
      read: "whole" | "failed";
      /** For an action: "no" when it is certain that nothing began, else "not-known". For other verbs always "no". */
      begun: "no" | "not-known";
    };

/**
 * One exchange: builds the line, asks the provider once, reads the answer and sorts what is
 * wrong with it. It never rejects and never asks twice: a person decides after a new look.
 *
 * The provider is asked in the turn of the caller: nothing may be awaited in here before that.
 * The caller checks the host's pause, writes its audit row and begins its count in the same
 * turn, so that a look that sees the pause file finds either nothing or a read that is open.
 */
export async function askHelper(
  provider: HostServicesProvider,
  request: HelperRequest,
  limitMs: number,
): Promise<HelperExchange> {
  /** What came does not say whether the helper began it. That is a question for an action alone. */
  const open = isServiceVerb(request.verb) ? "not-known" : "no";
  const failed = (state: HostServicesFault, begun: "no" | "not-known", code: string | null = null): HelperExchange => ({
    ok: false,
    state,
    code,
    // These two are clear answers of a helper that is well.
    read: code === "busy" || code === "unknown-name" ? "whole" : "failed",
    begun,
  });

  const line = helperRequestLine(request);
  if (line === null) return failed("not-understood", "no");

  let reply: Awaited<ReturnType<HostServicesProvider["ask"]>>;
  try {
    reply = await provider.ask(line, limitMs);
  } catch {
    // Against its promise, so nothing is known of what it did before.
    return failed("not-understood", open);
  }
  if ("fault" in reply) {
    const neverBegan = reply.fault === "no-helper" || reply.fault === "not-allowed" || !reply.sent;
    return failed(reply.fault, neverBegan ? "no" : open);
  }

  const parsed = parseHelperAnswer(reply.text, request);
  switch (parsed.kind) {
    case "answer":
      return { ok: true, answer: parsed.answer };
    case "other-version":
      return failed("other-version", open);
    case "not-understood":
      return failed("not-understood", open);
    case "error": {
      // With an error of the helper nothing has changed.
      const { code } = parsed;
      if (code === "unsupported-version") return failed("other-version", "no", code);
      if (code === "not-allowed") return failed("not-allowed", "no", code);
      return failed("helper-error", "no", code);
    }
  }
}
