// What DeckTerm and the host's helper say to each other about the defined services, and what
// DeckTerm's own routes say of it (design: docs/plans/2026-12-25-host-monitor-services-design.md,
// parts 2 and 3). Types only, no code.
//
// The helper is a program of the host. DeckTerm is one client of it and starts nothing itself.
// These shapes are agreed with it, so a change here is a change of that agreement.

// ---------------------------------------------------------------- the request

/** The one line that is sent. There is no other field and no free text. */
export type HelperRequest =
  | { v: 1; verb: "list" }
  | { v: 1; verb: "status" | "preview"; name: string }
  | { v: 1; verb: "start" | "stop" | "restart"; name: string; preview: string };

// ------------------------------------------------------ the status of a service

// Each of the four things of a service is a Told: its state, who said it and how old that is.

export type Source =
  | "definition" | "unit" | "launcher" | "engine" | "gateway" | "note" | "driver" | "record" | "helper"
  | "not-known";                  // DeckTerm's own, for a word that it does not know
export type Told<S extends string> = {
  state: S | "unknown"; sinceMs: number | null; reason: Reason | null;
  source: Source | null;          // null only with "unknown"
  confirmedAtMs: number | null;   // null only with "unknown"
};
export type Reason = "never-started" | "host-restarted" | "start-timeout" | "exited" | "out-of-memory" | "image-missing" | "model-missing"
  | "model-failed" | "stop-timeout" | "stopped" | "not-known";
export type HelperOperation = {
  id: string;                     // the id of the preview it was begun with
  verb: "start" | "stop" | "restart"; state: "going" | "done" | "failed";
  beganAtMs: number; endedAtMs: number | null; reason: Reason | null;
};
export type HelperService = {
  name: string;
  revision: string;               // 12 hexadecimal digits: another one when the image, model, cards or settings are; not for a new state
  engine: string | null; model: string | null;
  cards: number[];                // the driver's index numbers; what the definition asks for
  container: string | null;       // the first 12 characters of the id, while there is an instance in one
  states: {
    definition: Told<"should-run" | "should-be-off" | "taken-out">;
    instance: Told<"starting" | "running" | "ending" | "ended" | "failed">;
    model: Told<"not-loaded" | "loading" | "ready" | "unloading" | "failed">;
    intake: Told<"off" | "on" | "finishing">;
  };
  operations: HelperOperation[];  // the newest two, the newest first
  deciding: boolean;              // a request for this service is being decided at this moment
};

// ----------------------------------------------------------------- the answers

export type HelperGround = {
  id: string; met: boolean | null; source: Source; seenAtMs: number | null;
  cards: number[]; text: string | null;
};
export type HelperDecision = {
  would: "begin" | "nothing" | "refuse"; grounds: HelperGround[];
  effect: { cards: number[]; endsRequests: number | null; usualMs: number | null };
};

export type HelperListAnswer = { v: 1; ok: true; verb: "list"; atMs: number; services: HelperService[] };
export type HelperStatusAnswer = { v: 1; ok: true; verb: "status"; atMs: number; service: HelperService };
export type HelperPreviewAnswer = {
  v: 1; ok: true; verb: "preview"; atMs: number;
  preview: { id: string; validForMs: number };
  service: HelperService; decisions: Record<HostServiceVerb, HelperDecision>;
};
export type HelperRefusal = "grounds" | "preview-changed" | "preview-expired" | "preview-unknown";
export type HelperActionAnswer = {
  v: 1; ok: true; verb: HostServiceVerb; atMs: number;
  result: "begun" | "nothing" | "refused"; repeated: boolean; refusal: HelperRefusal | null;
  decision: HelperDecision; service: HelperService;
};
export type HelperAnswer = HelperListAnswer | HelperStatusAnswer | HelperPreviewAnswer | HelperActionAnswer;
/** The errors of the contract. A newer helper may have more: a code is kept as a word of this form, never as free text. */
export type HelperErrorCode = "bad-request" | "unsupported-version" | "unknown-verb" | "unknown-name" | "not-allowed" | "busy" | "internal";
/** The four words of the setting DECKTERM_HOST_SERVICES. */
export type HostServicesMode = "off" | "example" | "preview" | "act";
/** A state of HostServicesState that is a fault of the exchange. */
export type HostServicesFault = Exclude<HostServicesState, "ok" | "not-asked-yet" | "paused">;

// ---------------------------------------------------------------- the provider

/** Who answers: the stand-in, or the host's helper over its socket. Both answer text, which goes through one parser. */
export interface HostServicesProvider {
  readonly id: "example" | "socket";
  /** Never rejects. sent: false when it is certain that the helper did not get it. */
  ask(line: string, limitMs: number): Promise<
    { text: string } | { fault: "no-helper" | "not-allowed" | "no-answer" | "not-understood"; sent: boolean }
  >;
}

// ---------------------------------------------------------------- what is told

export type HostServicesState =
  | "ok" | "not-asked-yet" | "paused"      // paused: only by the file
  | "no-helper" | "not-allowed" | "no-answer" | "not-understood" | "other-version" | "helper-error";

/** In the summary: absent where the part is off, or on an older server. */
export type HostServicesSummary = {
  state: HostServicesState; atMs: number | null;     // the newest list that came
  defined: number | null; ready: number | null; needLook: number | null;   // null: not known now
};

/** GET /api/host/services */
export type HostServicesAnswer = {
  atMs: number; mode: "example" | "preview" | "act"; state: HostServicesState; code: string | null;
  failingSinceMs: number | null;
  toldAtMs: number | null;                           // the time of the list, by the helper
  list: HostService[] | null;                        // null: not known now; empty: nothing is defined
  may: { act: boolean; whyNot: null | "mode" | "role" };
};
/** GET /api/host/service?name=chat-large */
export type HostOneService = Omit<HostServicesAnswer, "list"> & {
  service: HostService | null;                       // null with state "ok": the host defines no such service
  trail: HostServiceAct[]; trailCut: boolean;        // the newest 20 acts, the newest first; cut: there may be older ones
};
/** What the helper told of it, with what DeckTerm adds. */
export type HostService = HelperService & {
  look: Array<"should-run" | "should-be-off" | "failed" | "model-failed" | "state-not-known">;   // empty while an operation goes on
  asked: { verb: HostServiceVerb; sinceMs: number } | null;   // an action whose outcome is not known yet
};
export type HostServiceVerb = "start" | "stop" | "restart";
export type HostServiceAct = {
  id: string | null;                                 // the id of the look it was decided on; null: refused before it was sent
  atMs: number; verb: HostServiceVerb;
  who: string | null;                                // null: not through this DeckTerm
  outcome: "going" | "done" | "failed" | "refused" | "not-begun" | "not-known"; reason: string | null;
  endedAtMs?: number | null;                         // when its outcome was written down; null or absent: not ended, or not known
  idle?: boolean;                                    // a stop that found no instance to end: it only took the wish back
};

// ------------------------------------------------- what the routes answer beside

export type HostServicePreview = {
  mode: "example" | "preview" | "act";               // of the server that gave it, which may have been started anew since the detail was read
  name: string; atMs: number; id: string; validForMs: number;
  service: HostService; decisions: Record<HostServiceVerb, HelperDecision>;
};
export type HostServiceResult =
  | { result: "begun" | "nothing"; repeated: boolean; service: HostService }          // 200
  | { result: "not-known"; service: HostService | null }                              // 202
  | { result: "refused"; reason: string; error: string; decision: HelperDecision | null };   // 409
