import { describe, expect, test } from "bun:test";
import {
  HELPER_ACTION_LIMIT_MS,
  HELPER_ANSWER_MAX_BYTES,
  HELPER_LIMIT_MS,
  HELPER_MAX_SERVICES,
  HELPER_REQUEST_MAX_BYTES,
  HELPER_TEXT_MAX,
  HELPER_VERSION,
  askHelper,
  helperRequestLine,
  isPreviewId,
  isServiceName,
  isServiceVerb,
  parseHelperAnswer,
  type HelperExchange,
  type HelperParsed,
  type HelperWhyNot,
} from "./host-services-contract";
import type {
  HelperActionAnswer,
  HelperDecision,
  HelperListAnswer,
  HelperPreviewAnswer,
  HelperRequest,
  HelperStatusAnswer,
  HostServicesProvider,
} from "./host-services-types";

// The texts are the examples of the agreed contract, to the letter. Where one leaves a service or
// a decision out, the example of that stands in its place.

const REQUESTS = String.raw`
{"v":1,"verb":"list"}
{"v":1,"verb":"preview","name":"chat-large"}
{"v":1,"verb":"start","name":"chat-large","preview":"6b1f0c9e2d7a4835b0c1d2e3f4a59687"}
`
  .trim()
  .split("\n");

const SERVICE = String.raw`{
  "name": "chat-large", "revision": "9f2c41d07ab3",
  "engine": "vLLM", "model": "example-org/example-model-70b", "cards": [4], "container": "5f0c2a91be37",
  "states": {
    "definition": { "state": "should-run", "sinceMs": 1799999699000, "reason": null, "source": "definition", "confirmedAtMs": 1800000000000 },
    "instance":   { "state": "starting", "sinceMs": 1799999700000, "reason": null, "source": "unit", "confirmedAtMs": 1800000000000 },
    "model":      { "state": "loading", "sinceMs": 1799999712000, "reason": null, "source": "launcher", "confirmedAtMs": 1799999998000 },
    "intake":     { "state": "unknown", "sinceMs": null, "reason": null, "source": null, "confirmedAtMs": null }
  },
  "operations": [
    { "id": "6b1f0c9e2d7a4835b0c1d2e3f4a59687", "verb": "start", "state": "going", "beganAtMs": 1799999699000, "endedAtMs": null, "reason": null }
  ],
  "deciding": false
}`;

const LIST_EMPTY = '{"v":1,"ok":true,"verb":"list","atMs":1800000000000,"services":[ ]}';
const LIST = LIST_EMPTY.replace("[ ]", () => "[" + SERVICE + "]");
const STATUS = '{"v":1,"ok":true,"verb":"status","atMs":1800000000000,"service":{ }}'.replace("{ }", () => SERVICE);

const PREVIEW = String.raw`{
  "v": 1, "ok": true, "verb": "preview", "atMs": 1800000000000,
  "preview": { "id": "0d4e8a7b1c2f4356a9b8c7d6e5f40312", "validForMs": 60000 },
  "service": { },
  "decisions": {
    "start": {
      "would": "refuse",
      "grounds": [
        { "id": "not-running", "met": true, "source": "unit", "seenAtMs": 1800000000000, "cards": [], "text": null },
        { "id": "cards-note", "met": false, "source": "note", "seenAtMs": 1800000000000, "cards": [0, 1], "text": null },
        { "id": "measuring-note", "met": false, "source": "note", "seenAtMs": 1800000000000, "cards": [], "text": null },
        { "id": "cards-taken-for-it", "met": null, "source": "helper", "seenAtMs": 1800000000000, "cards": [0, 1], "text": "no exclusive mark exists yet" },
        { "id": "cards-idle", "met": null, "source": "driver", "seenAtMs": null, "cards": [0, 1], "text": null }
      ],
      "effect": { "cards": [0, 1], "endsRequests": null, "usualMs": 240000 }
    },
    "stop": { "would": "nothing", "grounds": [], "effect": { "cards": [], "endsRequests": null, "usualMs": null } },
    "restart": { "would": "nothing", "grounds": [], "effect": { "cards": [], "endsRequests": null, "usualMs": null } }
  }
}`.replace("{ }", () => SERVICE);

const DECISION = JSON.stringify((JSON.parse(PREVIEW) as HelperPreviewAnswer).decisions.start);
/** The same service with nothing against it. */
const DECISION_TO_BEGIN = JSON.stringify({
  ...(JSON.parse(DECISION) as HelperDecision),
  would: "begin",
  grounds: (JSON.parse(DECISION) as HelperDecision).grounds.slice(0, 1),
});
const filled = (text: string, decision = DECISION) =>
  text.replace('"decision":{ }', () => '"decision":' + decision).replace('"service":{ }', () => '"service":' + SERVICE);
const BEGUN = filled(
  '{"v":1,"ok":true,"verb":"start","atMs":1800000004000,"result":"begun","repeated":false,"refusal":null,"decision":{ },"service":{ }}',
  DECISION_TO_BEGIN,
);
const REFUSED = filled(
  '{"v":1,"ok":true,"verb":"start","atMs":1800000004000,"result":"refused","repeated":false,"refusal":"grounds","decision":{ },"service":{ }}',
);
const ERROR = '{"v":1,"ok":false,"error":"unknown-name","speaks":[1]}';

const NAME = "chat-large";
const ID = "6b1f0c9e2d7a4835b0c1d2e3f4a59687";
const ASK_LIST: HelperRequest = { v: 1, verb: "list" };
const ASK_STATUS: HelperRequest = { v: 1, verb: "status", name: NAME };
const ASK_PREVIEW: HelperRequest = { v: 1, verb: "preview", name: NAME };
const ASK_START: HelperRequest = { v: 1, verb: "start", name: NAME, preview: ID };
const ASK_STOP: HelperRequest = { v: 1, verb: "stop", name: NAME, preview: ID };
const ASK_RESTART: HelperRequest = { v: 1, verb: "restart", name: NAME, preview: ID };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Path = ReadonlyArray<string | number>;

/** The text with one place changed; undefined takes the field out. */
function changed(text: string, path: Path, value: Json | undefined): string {
  const root = JSON.parse(text) as Json;
  let at = root as Record<string | number, Json>;
  for (const key of path.slice(0, -1)) at = at[key] as Record<string | number, Json>;
  const last = path[path.length - 1]!;
  if (value === undefined) delete at[last];
  else at[last] = value;
  return JSON.stringify(root);
}

/** Every place in an answer: each field and each entry of a list, at every depth. */
function placesOf(value: Json, path: Path = []): Array<{ path: Path; value: Json }> {
  if (typeof value !== "object" || value === null) return [];
  const entries: Array<[string | number, Json]> = Array.isArray(value) ? [...value.entries()] : Object.entries(value);
  return entries.flatMap(([key, inner]) => {
    const own = [...path, key];
    return [{ path: own, value: inner }, ...placesOf(inner, own)];
  });
}

/** Values of another type than this one. Where it is null, another field of that kind may have a value. */
function otherTypes(value: Json): Json[] {
  if (value === null) return [{}, []];
  if (Array.isArray(value)) return [{}, null, "text", 1];
  if (typeof value === "object") return [[], null, "text", 1];
  if (typeof value === "string") return [{}, [], 7, true];
  if (typeof value === "number") return [{}, [], String(value), true];
  return [{}, [], String(value), 1];
}

const answerOf = (parsed: HelperParsed) => {
  if (parsed.kind !== "answer") throw new Error("not an answer: " + JSON.stringify(parsed));
  return parsed.answer;
};
const status = (path: Path, value: Json | undefined) =>
  parseHelperAnswer(changed(STATUS, ["service", ...path], value), ASK_STATUS);
/** The status with one place changed, as the parser gives it back. */
const service = (path: Path, value: Json | undefined) => (answerOf(status(path, value)) as HelperStatusAnswer).service;
const preview = (path: Path, value: Json | undefined) =>
  parseHelperAnswer(changed(PREVIEW, path, value), ASK_PREVIEW);
const notUnderstood = (why: HelperWhyNot): HelperParsed => ({ kind: "not-understood", why });

const EXAMPLES: ReadonlyArray<{ name: string; text: string; asked: HelperRequest }> = [
  { name: "list", text: LIST, asked: ASK_LIST },
  { name: "status", text: STATUS, asked: ASK_STATUS },
  { name: "preview", text: PREVIEW, asked: ASK_PREVIEW },
  { name: "begun", text: BEGUN, asked: ASK_START },
  { name: "refused", text: REFUSED, asked: ASK_START },
];

describe("the request", () => {
  test("each verb gives its line, byte for byte", () => {
    expect(REQUESTS).toHaveLength(3);
    expect(helperRequestLine(ASK_LIST)).toBe(REQUESTS[0] + "\n");
    expect(helperRequestLine(ASK_PREVIEW)).toBe(REQUESTS[1] + "\n");
    expect(helperRequestLine(ASK_START)).toBe(REQUESTS[2] + "\n");
    expect(helperRequestLine(ASK_STATUS)).toBe('{"v":1,"verb":"status","name":"chat-large"}\n');
    for (const [asked, verb] of [
      [ASK_STOP, "stop"],
      [ASK_RESTART, "restart"],
    ] as const) {
      expect(helperRequestLine(asked)).toBe(REQUESTS[2]!.replace("start", verb) + "\n");
    }
  });

  test("no line has another field, whatever the caller's object carries", () => {
    const more = { command: "rm", force: true };
    for (const asked of [ASK_LIST, ASK_STATUS, ASK_PREVIEW, ASK_START, ASK_STOP, ASK_RESTART]) {
      expect(helperRequestLine({ ...more, ...asked, ...more } as HelperRequest)).toBe(helperRequestLine(asked));
    }
    // A field that only another verb has is one too many as well.
    expect(helperRequestLine({ v: 1, verb: "list", name: NAME, preview: ID } as HelperRequest)).toBe(REQUESTS[0] + "\n");
    expect(helperRequestLine({ v: 1, verb: "preview", name: NAME, preview: ID } as HelperRequest)).toBe(REQUESTS[1] + "\n");
  });

  test("another form of name, id, verb or version gives no line", () => {
    const line = (request: unknown) => helperRequestLine(request as HelperRequest);
    for (const name of ["", "-chat", "Chat", "chat_large", "chat large", "chat\n", "../chat", "a".repeat(41), 7, null, undefined]) {
      expect({ name, line: line({ v: 1, verb: "status", name }) }).toEqual({ name, line: null });
      expect({ name, line: line({ v: 1, verb: "start", name, preview: ID }) }).toEqual({ name, line: null });
    }
    for (const id of ["", ID.slice(1), ID + "0", ID.toUpperCase(), ID.replace("6", "g"), ID + "\n", 7, null, undefined]) {
      for (const verb of ["start", "stop", "restart"]) {
        expect({ id, line: line({ v: 1, verb, name: NAME, preview: id }) }).toEqual({ id, line: null });
      }
    }
    for (const verb of ["", "Start", "remove", "toString", 7, null, undefined]) {
      expect({ verb, line: line({ v: 1, verb, name: NAME, preview: ID }) }).toEqual({ verb, line: null });
    }
    for (const v of [0, 2, "1", undefined]) expect(line({ v, verb: "list" })).toBeNull();
  });

  test("the longest line there can be is far below the limit", () => {
    const longest = helperRequestLine({ v: 1, verb: "restart", name: "a".repeat(40), preview: ID })!;
    expect(Buffer.byteLength(longest)).toBeLessThan(HELPER_REQUEST_MAX_BYTES);
    expect(longest.indexOf("\n")).toBe(longest.length - 1);
  });

  test("the limits are those of the contract", () => {
    expect([HELPER_VERSION, HELPER_REQUEST_MAX_BYTES, HELPER_ANSWER_MAX_BYTES]).toEqual([1, 512, 65_536]);
    expect([HELPER_LIMIT_MS, HELPER_ACTION_LIMIT_MS]).toEqual([5_000, 15_000]);
    expect([HELPER_MAX_SERVICES, HELPER_TEXT_MAX]).toEqual([32, 160]);
  });

  test("the forms of a name, an id and a verb", () => {
    for (const name of ["a", "0", "chat-large", "a".repeat(40)]) expect(isServiceName(name)).toBe(true);
    for (const name of ["", "-a", "A", "a".repeat(41), "a\n", 1, null]) expect(isServiceName(name)).toBe(false);
    expect(isPreviewId(ID)).toBe(true);
    for (const id of ["", ID + "0", ID.toUpperCase(), 1, null]) expect(isPreviewId(id)).toBe(false);
    expect(["start", "stop", "restart"].every(isServiceVerb)).toBe(true);
    for (const verb of ["list", "status", "preview", "constructor", 1, null]) expect(isServiceVerb(verb)).toBe(false);
  });
});

describe("an answer that is whole", () => {
  test("every example is given back as it is", () => {
    for (const { name, text, asked } of EXAMPLES) {
      expect({ name, parsed: parseHelperAnswer(text, asked) }).toEqual({
        name,
        parsed: { kind: "answer", answer: JSON.parse(text) },
      });
    }
  });

  test("an empty list is an answer: nothing is defined", () => {
    const answer = answerOf(parseHelperAnswer(LIST_EMPTY, ASK_LIST)) as HelperListAnswer;
    expect(answer).toEqual({ v: 1, ok: true, verb: "list", atMs: 1_800_000_000_000, services: [] });
  });

  test("32 services in the order they came, and not 33", () => {
    const list = (count: number) =>
      changed(
        LIST_EMPTY,
        ["services"],
        // Not by name, so that an order of the parser's own would show.
        Array.from({ length: count }, (_, index) => ({ ...(JSON.parse(SERVICE) as object), name: "s-" + (count - index) })),
      );
    const answer = answerOf(parseHelperAnswer(list(32), ASK_LIST)) as HelperListAnswer;
    expect(answer.services.map(({ name }) => name)).toEqual(Array.from({ length: 32 }, (_, index) => "s-" + (32 - index)));
    expect(parseHelperAnswer(list(33), ASK_LIST)).toEqual(notUnderstood("form"));
  });

  test("a host without marks refuses the start, and says which grounds it did not look at", () => {
    const { decisions } = answerOf(parseHelperAnswer(PREVIEW, ASK_PREVIEW)) as HelperPreviewAnswer;
    expect(decisions.start.would).toBe("refuse");
    const ground = (id: string) => decisions.start.grounds.find((one) => one.id === id);
    // Looked at and could not be told: the page calls it "Not known".
    expect(ground("cards-taken-for-it")).toMatchObject({ met: null, seenAtMs: 1_800_000_000_000 });
    // Without a time it was left out on purpose: the page calls it "Not looked at".
    expect(ground("cards-idle")).toMatchObject({ met: null, seenAtMs: null });
  });

  test("a field that the contract does not have is ignored at every depth and not handed on", () => {
    for (const { name, text, asked } of EXAMPLES) {
      const objects = placesOf(JSON.parse(text) as Json).filter(
        ({ value }) => typeof value === "object" && value !== null && !Array.isArray(value),
      );
      for (const path of [[], ...objects.map((place) => place.path)]) {
        expect({ name, path, parsed: parseHelperAnswer(changed(text, [...path, "extra"], "/a/path"), asked) }).toEqual({
          name,
          path,
          parsed: { kind: "answer", answer: JSON.parse(text) },
        });
      }
    }
  });
});

describe("an answer that is not understood", () => {
  const whys: readonly HelperWhyNot[] = [
    "no-json",
    "no-object",
    "field",
    "form",
    "contradiction",
    "other-verb",
    "other-name",
  ];

  test("each field missing, at every depth", () => {
    for (const { name, text, asked } of EXAMPLES) {
      for (const { path } of placesOf(JSON.parse(text) as Json)) {
        // An entry of a list has no name that could be missing.
        if (typeof path[path.length - 1] === "number") continue;
        expect({ name, path, parsed: parseHelperAnswer(changed(text, path, undefined), asked) }).toEqual({
          name,
          path,
          parsed: notUnderstood("field"),
        });
      }
    }
  });

  test("each field and each entry of another type", () => {
    for (const { name, text, asked } of EXAMPLES) {
      for (const { path, value } of placesOf(JSON.parse(text) as Json)) {
        for (const other of otherTypes(value)) {
          expect({ name, path, other, parsed: parseHelperAnswer(changed(text, path, other), asked) }).toEqual({
            name,
            path,
            other,
            parsed: notUnderstood("field"),
          });
        }
      }
    }
  });

  test("no JSON, no object, no version", () => {
    for (const text of ["", "{", "hello", STATUS.slice(0, -1), STATUS + "}", "\ufeff" + STATUS]) {
      expect(parseHelperAnswer(text, ASK_STATUS)).toEqual(notUnderstood("no-json"));
    }
    for (const text of ["null", "1", '"text"', "[]", "true"]) {
      expect(parseHelperAnswer(text, ASK_STATUS)).toEqual(notUnderstood("no-object"));
    }
    for (const text of ["{}", '{"v":"1"}', '{"v":null,"ok":true}']) {
      expect(parseHelperAnswer(text, ASK_STATUS)).toEqual(notUnderstood("field"));
    }
  });

  test("the answer to another verb, or about another service", () => {
    expect(parseHelperAnswer(LIST, ASK_STATUS)).toEqual(notUnderstood("other-verb"));
    expect(parseHelperAnswer(STATUS, ASK_PREVIEW)).toEqual(notUnderstood("other-verb"));
    expect(parseHelperAnswer(BEGUN, ASK_STOP)).toEqual(notUnderstood("other-verb"));
    for (const [text, asked] of [
      [STATUS, { v: 1, verb: "status", name: "embed-small" }],
      [PREVIEW, { v: 1, verb: "preview", name: "embed-small" }],
      [BEGUN, { v: 1, verb: "start", name: "embed-small", preview: ID }],
    ] as const) {
      expect(parseHelperAnswer(text, asked)).toEqual(notUnderstood("other-name"));
    }
  });

  test("why is one of a fixed list and never a piece of the answer", () => {
    const secret = "/run/example/secret";
    for (const { text, asked } of EXAMPLES) {
      for (const { path, value } of placesOf(JSON.parse(text) as Json)) {
        if (typeof value !== "string") continue;
        const parsed = parseHelperAnswer(changed(text, path, secret), asked);
        // The two names that are free in their form take it; every other text does not.
        if (parsed.kind === "answer") {
          expect(["engine", "model", "text"]).toContain(String(path[path.length - 1]));
          continue;
        }
        expect(JSON.stringify(parsed)).not.toContain(secret);
        expect(parsed.kind === "not-understood" && (whys as readonly string[]).includes(parsed.why)).toBe(true);
      }
    }
  });
});

describe("the forms of the fields", () => {
  /** Each place of a service with values that fit and values that do not. */
  const range = (count: number) => Array.from({ length: count }, (_, index) => index);
  const operation = (JSON.parse(SERVICE) as { operations: Json[] }).operations[0]!;
  const FORMS: ReadonlyArray<{ path: Path; fits: Json[]; not: Json[] }> = [
    { path: ["revision"], fits: ["0123456789ab"], not: ["", "0123456789a", "0123456789abc", "0123456789AB", "0123456789ag"] },
    { path: ["container"], fits: [null, "0123456789ab"], not: ["", "0123456789a", "0123456789abc", "0123456789AB"] },
    { path: ["engine"], fits: [null, "v", "v".repeat(200)], not: ["", "v".repeat(201), "a\nb", "a\u0000", "a\u007f"] },
    { path: ["model"], fits: [null, "m", "m".repeat(200)], not: ["", "m".repeat(201), "a\tb", "a\u0085b"] },
    { path: ["cards"], fits: [[], [0, 1023], range(64)], not: [range(65), [1, 1], [-1], [1024], [0.5]] },
    { path: ["operations"], fits: [[], [operation], [operation, operation]], not: [[operation, operation, operation]] },
    { path: ["operations", 0, "id"], fits: [ID], not: ["", ID.slice(1), ID + "0", ID.toUpperCase()] },
    { path: ["operations", 0, "beganAtMs"], fits: [0, Number.MAX_SAFE_INTEGER], not: [-1, 0.5, 2 ** 53] },
    { path: ["states", "instance", "sinceMs"], fits: [null, 0], not: [-1, 0.5, 2 ** 53] },
    { path: ["states", "instance", "confirmedAtMs"], fits: [0], not: [-1, 0.5, 2 ** 53] },
  ];

  test("of a service", () => {
    for (const { path, fits, not } of FORMS) {
      for (const value of fits) expect({ path, value, kind: status(path, value).kind }).toEqual({ path, value, kind: "answer" });
      for (const value of not) {
        expect({ path, value, parsed: status(path, value) }).toEqual({ path, value, parsed: notUnderstood("form") });
      }
    }
  });

  test("of a name: one of another form, one too long, one twice in a list", () => {
    for (const name of ["", "Chat", "-chat", "a".repeat(41)]) expect(status(["name"], name)).toEqual(notUnderstood("form"));
    const both = "[" + SERVICE + "," + SERVICE + "]";
    expect(parseHelperAnswer(LIST_EMPTY.replace("[ ]", () => both), ASK_LIST)).toEqual(notUnderstood("form"));
  });

  test("of a preview", () => {
    for (const validForMs of [1, 60_000, 3_600_000]) {
      expect(preview(["preview", "validForMs"], validForMs).kind).toBe("answer");
    }
    for (const validForMs of [0, -1, 0.5, 3_600_001]) {
      expect(preview(["preview", "validForMs"], validForMs)).toEqual(notUnderstood("form"));
    }
    for (const id of ["", ID + "0", ID.toUpperCase()]) expect(preview(["preview", "id"], id)).toEqual(notUnderstood("form"));
    for (const field of ["endsRequests", "usualMs"]) {
      const path = ["decisions", "start", "effect", field];
      for (const value of [null, 0, 3]) expect(preview(path, value).kind).toBe("answer");
      for (const value of [-1, 0.5]) expect(preview(path, value)).toEqual(notUnderstood("form"));
    }
  });

  test("of a ground: its id, its text, how many, none twice", () => {
    const at = (field: string) => ["decisions", "start", "grounds", 0, field];
    for (const id of ["x", "not-running-2", "a".repeat(40)]) expect(preview(at("id"), id).kind).toBe("answer");
    for (const id of ["", "2-cards", "Cards", "a b", "a".repeat(41)]) expect(preview(at("id"), id)).toEqual(notUnderstood("form"));

    // The last one has 160 characters, each of which is two halves here.
    for (const text of [null, "a", "a".repeat(160), "\u{1f469}\u200d\u{1f4bb} looks after it", "\u{1f7e2}".repeat(160)]) {
      const answer = answerOf(preview(at("text"), text)) as HelperPreviewAnswer;
      expect(answer.decisions.start.grounds[0]!.text).toBe(text);
    }
    // Never shown cut or cleaned: the whole answer is not understood.
    for (const text of ["", "a".repeat(161), "a\nb", "a\u001b[31m", "a\u0000", "a\u009b", " ", "\u200b", "\u034f", "a\u202eb", "a\u2028b"]) {
      expect(preview(at("text"), text)).toEqual(notUnderstood("form"));
    }

    const grounds = (count: number) =>
      range(count).map((index) => ({ id: "g-" + index, met: true, source: "unit", seenAtMs: 1, cards: [], text: null }));
    expect(preview(["decisions", "stop", "grounds"], grounds(32)).kind).toBe("answer");
    expect(preview(["decisions", "stop", "grounds"], grounds(33))).toEqual(notUnderstood("form"));
    expect(preview(["decisions", "stop", "grounds"], [...grounds(1), ...grounds(1)])).toEqual(notUnderstood("form"));
  });
});

describe("words that are not known", () => {
  test("a state, a reason and a source of a newer helper, each for itself", () => {
    for (const part of ["definition", "instance", "model", "intake"] as const) {
      const before = (JSON.parse(SERVICE) as HelperStatusAnswer["service"]).states[part];
      // Its other fields stay as they came.
      expect(service(["states", part, "state"], "hibernating").states[part]).toEqual({ ...before, state: "unknown" });
    }
    expect(service(["states", "instance", "reason"], "moon-phase").states.instance.reason).toBe("not-known");
    expect(service(["operations", 0, "reason"], "moon-phase").operations[0]!.reason).toBe("not-known");
    // It is never told as another source, not as the helper either.
    expect(service(["states", "instance", "source"], "oracle").states.instance).toMatchObject({
      state: "starting",
      source: "not-known",
    });
    const answer = answerOf(preview(["decisions", "start", "grounds", 0, "source"], "oracle")) as HelperPreviewAnswer;
    expect(answer.decisions.start.grounds[0]).toMatchObject({ id: "not-running", met: true, source: "not-known" });
  });

  test("names that every object has are words like any other", () => {
    expect(service(["states", "instance", "state"], "constructor").states.instance.state).toBe("unknown");
    expect(service(["states", "instance", "reason"], "constructor").states.instance.reason).toBe("not-known");
  });

  test("they must still be words", () => {
    for (const field of ["state", "reason", "source"]) {
      for (const word of ["", "Running", "two words", "2-go", "a_b", "a".repeat(41), "a\n"]) {
        expect({ field, word, parsed: status(["states", "instance", field], word) }).toEqual({
          field,
          word,
          parsed: notUnderstood("form"),
        });
      }
    }
  });

  test("a word by which the page would act is never guessed", () => {
    expect(status(["operations", 0, "verb"], "pause")).toEqual(notUnderstood("form"));
    expect(status(["operations", 0, "state"], "waiting")).toEqual(notUnderstood("form"));
    expect(preview(["decisions", "stop", "would"], "perhaps")).toEqual(notUnderstood("form"));
    expect(parseHelperAnswer(changed(BEGUN, ["result"], "queued"), ASK_START)).toEqual(notUnderstood("form"));
    expect(parseHelperAnswer(changed(REFUSED, ["refusal"], "mood"), ASK_START)).toEqual(notUnderstood("form"));
  });
});

describe("contradictions, each with a twin that is none", () => {
  test("a decision that would begin with a ground that is not met", () => {
    const start = (met: boolean | null, would: string) =>
      preview(["decisions", "start"], {
        would,
        grounds: [{ id: "definition", met, source: "definition", seenAtMs: 1, cards: [], text: null }],
        effect: { cards: [], endsRequests: null, usualMs: null },
      });
    expect(start(true, "begin").kind).toBe("answer");
    for (const met of [false, null]) {
      expect(start(met, "begin")).toEqual(notUnderstood("contradiction"));
      expect(start(met, "refuse").kind).toBe("answer");
      expect(start(met, "nothing").kind).toBe("answer");
    }
    expect(preview(["decisions", "stop", "would"], "begin").kind).toBe("answer");
  });

  test("the same in the decision of an action", () => {
    expect(parseHelperAnswer(changed(BEGUN, ["decision", "grounds", 0, "met"], false), ASK_START)).toEqual(
      notUnderstood("contradiction"),
    );
  });

  test("a result and its refusal", () => {
    const FITS = { begun: "begin", nothing: "nothing", refused: "refuse" };
    const result = (word: keyof typeof FITS, refusal: string | null) => {
      const decided = changed(BEGUN, ["decision", "would"], FITS[word]);
      return parseHelperAnswer(changed(changed(decided, ["result"], word), ["refusal"], refusal), ASK_START);
    };
    for (const refusal of ["grounds", "preview-changed", "preview-expired", "preview-unknown"]) {
      expect((answerOf(result("refused", refusal)) as HelperActionAnswer).refusal as string | null).toBe(refusal);
      expect(result("begun", refusal)).toEqual(notUnderstood("contradiction"));
      expect(result("nothing", refusal)).toEqual(notUnderstood("contradiction"));
    }
    expect(result("refused", null)).toEqual(notUnderstood("contradiction"));
    expect(result("begun", null).kind).toBe("answer");
    expect(result("nothing", null).kind).toBe("answer");
  });

  test("a result that does not follow from its decision", () => {
    const REST = { begun: null, nothing: null, refused: "grounds" };
    const answer = (result: keyof typeof REST, would: string, refusal: string | null, repeated = false) => {
      const decided = changed(BEGUN, ["decision", "would"], would);
      const told = changed(changed(decided, ["result"], result), ["refusal"], refusal);
      return parseHelperAnswer(changed(told, ["repeated"], repeated), ASK_START);
    };
    const FITS = [["begun", "begin"], ["nothing", "nothing"], ["refused", "refuse"]] as const;
    for (const [result, fitting] of FITS) {
      for (const [, would] of FITS) {
        const parsed = answer(result, would, REST[result]);
        if (would === fitting) expect(parsed.kind).toBe("answer");
        else expect([result, would, parsed]).toEqual([result, would, notUnderstood("contradiction")]);
        // A repeated answer tells an earlier decision beside the one of now.
        expect(answer(result, would, REST[result], true).kind).toBe("answer");
      }
    }
    // Such a look is refused whatever would be decided now.
    for (const refusal of ["preview-changed", "preview-expired", "preview-unknown"]) {
      for (const [, would] of FITS) expect(answer("refused", would, refusal).kind).toBe("answer");
    }
  });

  test("a state that is known without a source or without the time it was confirmed", () => {
    for (const field of ["source", "confirmedAtMs"]) {
      expect(status(["states", "model", field], null)).toEqual(notUnderstood("contradiction"));
      // The intake of the example is not known, and has neither.
      expect(status(["states", "intake", field], null).kind).toBe("answer");
      // A word that is not known counts as "unknown" before this is asked.
      const newer = changed(STATUS, ["service", "states", "model", "state"], "hibernating");
      expect(parseHelperAnswer(changed(newer, ["service", "states", "model", field], null), ASK_STATUS).kind).toBe("answer");
    }
  });

  test("an operation and its end", () => {
    const operation = (state: string, endedAtMs: number | null) =>
      parseHelperAnswer(
        changed(
          changed(STATUS, ["service", "operations", 0, "state"], state),
          ["service", "operations", 0, "endedAtMs"],
          endedAtMs,
        ),
        ASK_STATUS,
      );
    expect(operation("going", null).kind).toBe("answer");
    expect(operation("going", 1_800_000_000_000)).toEqual(notUnderstood("contradiction"));
    for (const state of ["done", "failed"]) {
      expect(operation(state, 1_800_000_000_000).kind).toBe("answer");
      expect(operation(state, null)).toEqual(notUnderstood("contradiction"));
    }
  });

  test("what only looks odd is no contradiction", () => {
    // A ground that is met without a time, and a refusal without a ground that says why.
    expect(preview(["decisions", "start", "grounds", 0, "seenAtMs"], null).kind).toBe("answer");
    expect(preview(["decisions", "start", "grounds"], []).kind).toBe("answer");
    // A repeated answer to an action whose decision, made now, is another one.
    const later = changed(BEGUN, ["decision"], JSON.parse(DECISION) as Json);
    expect(parseHelperAnswer(changed(later, ["repeated"], true), ASK_START).kind).toBe("answer");
  });
});

describe("another version and the helper's own errors", () => {
  test("another version, with and without what it speaks", () => {
    for (const [text, speaks] of [
      ['{"v":2,"ok":true,"speaks":[2,3]}', [2, 3]],
      ['{"v":2,"ok":false,"error":"unsupported-version","speaks":[2]}', [2]],
      ['{"v":0}', null],
      ['{"v":2,"speaks":"2"}', null],
      ['{"v":2,"speaks":[2,"3"]}', null],
      [changed(STATUS, ["v"], 2), null],
    ] as const) {
      expect(parseHelperAnswer(text, ASK_STATUS)).toEqual({ kind: "other-version", speaks: speaks && [...speaks] });
    }
  });

  test("an error is a word and the versions, and nothing else of it is told", () => {
    expect(parseHelperAnswer(ERROR, ASK_STATUS)).toEqual({ kind: "error", code: "unknown-name", speaks: [1] });
    expect(parseHelperAnswer(changed(ERROR, ["text"], "/a/path"), ASK_LIST)).toEqual({
      kind: "error",
      code: "unknown-name",
      speaks: [1],
    });
    // A code of a newer helper is kept as a word.
    expect(parseHelperAnswer(changed(ERROR, ["error"], "too-warm"), ASK_LIST)).toMatchObject({ code: "too-warm" });
    expect(parseHelperAnswer(changed(ERROR, ["speaks"], Array(16).fill(1)), ASK_LIST).kind).toBe("error");
  });

  test("an error of another form is not understood", () => {
    for (const code of ["", "Busy", "no such file /a/path", "a".repeat(41)]) {
      expect(parseHelperAnswer(changed(ERROR, ["error"], code), ASK_LIST)).toEqual(notUnderstood("form"));
    }
    for (const speaks of [Array(17).fill(1), [0.5]] as Json[]) {
      expect(parseHelperAnswer(changed(ERROR, ["speaks"], speaks), ASK_LIST)).toEqual(notUnderstood("form"));
    }
    for (const field of ["error", "speaks", "ok"]) {
      expect(parseHelperAnswer(changed(ERROR, [field], undefined), ASK_LIST)).toEqual(notUnderstood("field"));
    }
  });
});

describe("one exchange", () => {
  type Reply = Awaited<ReturnType<HostServicesProvider["ask"]>>;
  type Failure = Omit<Extract<HelperExchange, { ok: false }>, "ok">;

  /** A provider that answers one thing and keeps what it was asked. */
  function providerOf(reply: () => Promise<Reply>) {
    const asked: Array<{ line: string; limitMs: number }> = [];
    const provider: HostServicesProvider = {
      id: "example",
      ask(line, limitMs) {
        asked.push({ line, limitMs });
        return reply();
      },
    };
    return { provider, asked };
  }
  const error = (code: string) => ({ text: changed(ERROR, ["error"], code) });
  const row = (
    state: Failure["state"],
    code: string | null,
    read: Failure["read"],
    begun: Failure["begun"],
  ): Failure => ({ state, code, read, begun });

  /** What came, and what an action makes of it. */
  const ROWS: ReadonlyArray<{ name: string; reply: Reply; failure: Failure }> = [
    { name: "no helper", reply: { fault: "no-helper", sent: false }, failure: row("no-helper", null, "failed", "no") },
    { name: "no right", reply: { fault: "not-allowed", sent: false }, failure: row("not-allowed", null, "failed", "no") },
    { name: "no answer", reply: { fault: "no-answer", sent: true }, failure: row("no-answer", null, "failed", "not-known") },
    { name: "never sent", reply: { fault: "no-answer", sent: false }, failure: row("no-answer", null, "failed", "no") },
    {
      name: "cut",
      reply: { fault: "not-understood", sent: true },
      failure: row("not-understood", null, "failed", "not-known"),
    },
    {
      name: "not sent, not understood",
      reply: { fault: "not-understood", sent: false },
      failure: row("not-understood", null, "failed", "no"),
    },
    { name: "no JSON", reply: { text: "hello" }, failure: row("not-understood", null, "failed", "not-known") },
    { name: "another v", reply: { text: '{"v":2}' }, failure: row("other-version", null, "failed", "not-known") },
    {
      name: "its error for the version",
      reply: error("unsupported-version"),
      failure: row("other-version", "unsupported-version", "failed", "no"),
    },
    { name: "its error for the right", reply: error("not-allowed"), failure: row("not-allowed", "not-allowed", "failed", "no") },
    { name: "busy", reply: error("busy"), failure: row("helper-error", "busy", "whole", "no") },
    { name: "unknown name", reply: error("unknown-name"), failure: row("helper-error", "unknown-name", "whole", "no") },
    { name: "bad request", reply: error("bad-request"), failure: row("helper-error", "bad-request", "failed", "no") },
    { name: "unknown verb", reply: error("unknown-verb"), failure: row("helper-error", "unknown-verb", "failed", "no") },
    { name: "internal", reply: error("internal"), failure: row("helper-error", "internal", "failed", "no") },
    { name: "a newer code", reply: error("too-warm"), failure: row("helper-error", "too-warm", "failed", "no") },
  ];

  test("each fault and each error by its row, for every verb, asked once", async () => {
    for (const { name, reply, failure } of ROWS) {
      for (const request of [ASK_LIST, ASK_STATUS, ASK_PREVIEW, ASK_START, ASK_STOP, ASK_RESTART]) {
        const isAction = "preview" in request;
        const { provider, asked } = providerOf(async () => reply);
        expect({ name, verb: request.verb, told: await askHelper(provider, request, 1_234) }).toEqual({
          name,
          verb: request.verb,
          // Where nothing can begin nothing is open.
          told: { ok: false, ...failure, begun: isAction ? failure.begun : "no" },
        });
        expect(asked).toEqual([{ line: helperRequestLine(request)!, limitMs: 1_234 }]);
      }
    }
  });

  test("an answer is handed on", async () => {
    for (const { text, asked: request } of EXAMPLES) {
      const { provider, asked } = providerOf(async () => ({ text }));
      expect(await askHelper(provider, request, HELPER_LIMIT_MS)).toEqual({ ok: true, answer: JSON.parse(text) });
      expect(asked).toHaveLength(1);
    }
  });

  test("a request that is none is not sent", async () => {
    const { provider, asked } = providerOf(async () => ({ text: BEGUN }));
    const request = { v: 1, verb: "start", name: NAME } as unknown as HelperRequest;
    expect(await askHelper(provider, request, HELPER_ACTION_LIMIT_MS)).toEqual({
      ok: false,
      ...row("not-understood", null, "failed", "no"),
    });
    expect(asked).toEqual([]);
  });

  test("a provider that throws or rejects against its promise: nobody knows what it did", async () => {
    const throws = (): Promise<Reply> => {
      throw new Error("/a/path");
    };
    for (const reply of [throws, async () => throws()]) {
      for (const [request, begun] of [
        [ASK_START, "not-known"],
        [ASK_LIST, "no"],
      ] as const) {
        const { provider, asked } = providerOf(reply);
        expect(await askHelper(provider, request, 1)).toEqual({ ok: false, ...row("not-understood", null, "failed", begun) });
        expect(asked).toHaveLength(1);
      }
    }
  });

  test("the provider is asked in the turn of the caller, before anything is awaited", async () => {
    for (const { text, asked: request } of EXAMPLES) {
      const { provider, asked } = providerOf(async () => ({ text }));
      const exchange = askHelper(provider, request, HELPER_LIMIT_MS);
      expect(asked).toEqual([{ line: helperRequestLine(request)!, limitMs: HELPER_LIMIT_MS }]);
      expect((await exchange).ok).toBe(true);
    }
  });
});
