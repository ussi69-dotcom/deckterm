import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  createHostServices,
  type HostServiceAuditRow,
  type HostServiceAuditSeen,
  type HostServicesPause,
  type HostServicesPerson,
} from "./host-services";
import { registerHostServicesRoutes, type HostServicesRouteDeps } from "./host-services-routes";
import type { HelperRequest, HelperService, HostServicePreview, HostServicesProvider } from "./host-services-types";

// A small app with these routes and the real service behind them. The helper, who asks, the audit
// trail and the clock are the test's.

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const NAME = "chat-large";
const ID = "0d4e8a7b1c2f4356a9b8c7d6e5f40312";
const OTHER_ID = "6b1f0c9e2d7a4835b0c1d2e3f4a59687";
const HOST_TEXT = "a text of the host";
const LIST = "/api/host/services";
const ONE = "/api/host/service?name=" + NAME;
const PREVIEW = "/api/host/services/preview";
const ACT = "/api/host/services/act";

type Reply = Awaited<ReturnType<HostServicesProvider["ask"]>>;
type Caller = Awaited<ReturnType<HostServicesRouteDeps["caller"]>>;

const OFF = { sinceMs: null, reason: null, source: "unit", confirmedAtMs: T0 } as const;
const SERVICE: HelperService = {
  name: NAME,
  revision: "9f2c41d07ab3",
  engine: "an engine",
  model: "example-org/example-model",
  cards: [4],
  container: null,
  states: {
    definition: { ...OFF, state: "should-be-off" },
    instance: { ...OFF, state: "ended" },
    model: { ...OFF, state: "not-loaded" },
    intake: { ...OFF, state: "off" },
  },
  operations: [],
  deciding: false,
};
const DECISION = {
  would: "begin",
  grounds: [{ id: "cards-note", met: true, source: "note", seenAtMs: T0, cards: [], text: HOST_TEXT }],
  effect: { cards: [4], endsRequests: null, usualMs: null },
};

const line = (answer: object): Reply => ({ text: JSON.stringify({ v: 1, ok: true, atMs: T0, ...answer }) });

/** Fields that are not of the contract, as a helper with a fault could send them. */
const TOO_MUCH = { path: "/run/a/secret/place", key: "a-key-of-somebody" };

function standard(request: HelperRequest): Reply {
  const service = { ...SERVICE, ...TOO_MUCH };
  switch (request.verb) {
    case "list":
      return line({ verb: "list", services: [service] });
    case "status":
      return line({ verb: "status", service });
    case "preview": {
      const decisions = { start: DECISION, stop: DECISION, restart: DECISION };
      return line({ verb: "preview", preview: { id: ID, validForMs: MINUTE }, service, decisions, ...TOO_MUCH });
    }
    default:
      return line({
        verb: request.verb,
        result: "begun",
        repeated: false,
        refusal: null,
        decision: DECISION,
        service,
      });
  }
}

const personOf = (more: Partial<HostServicesPerson> = {}): Caller => ({
  ok: true,
  person: { id: "person-1", auditActorId: "person-1", mayAct: true, whyNot: null, ...more },
});

async function bench({
  mode = "act",
  isKnown = true,
}: { mode?: "example" | "preview" | "act"; isKnown?: boolean } = {}) {
  const clock = { atMs: T0 };
  const world = {
    isOff: false,
    isBroken: false,
    caller: personOf(),
    pause: null as HostServicesPause,
    answer: standard as (request: HelperRequest) => Reply,
  };
  const asked: HelperRequest[] = [];
  const rows: HostServiceAuditRow[] = [];
  /** The same rows as the service reads them, the newest first. */
  const seen: HostServiceAuditSeen[] = [];
  /** Rows and questions in the order in which they came. */
  const steps: string[] = [];
  const audit = {
    write(row: HostServiceAuditRow) {
      if (world.isBroken) throw new Error("the table is locked");
      rows.push(row);
      seen.unshift({ ...row, atMs: clock.atMs, who: row.actorUserId });
      steps.push("row " + row.reason);
    },
  };
  const services = createHostServices({
    mode,
    provider: {
      id: "example",
      async ask(text) {
        const request = JSON.parse(text) as HelperRequest;
        asked.push(request);
        steps.push("ask " + request.verb);
        return world.answer(request);
      },
    },
    intervalMs: 5_000,
    counts: { begin: () => ({ end() {}, gaveUp() {} }) },
    pauseCause: () => world.pause,
    audit: {
      ...audit,
      of: (name, limit) => seen.filter((row) => row.name === name).slice(0, limit),
      allowedSince: () => [],
    },
    now: () => clock.atMs,
    logFailure() {},
  });
  const app = new Hono();
  registerHostServicesRoutes(app, {
    services: () => (world.isOff ? null : services),
    caller: async () => world.caller,
    audit,
    now: () => clock.atMs,
    logFailure() {},
  });
  if (isKnown) {
    services.sample(T0);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    asked.length = 0;
    steps.length = 0;
  }
  const answered = async (response: Response) => {
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
  };
  const get = async (path: string) => answered(await app.request(path));
  const post = async (path: string, body: unknown) =>
    answered(
      await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  /** The status and the reason of an answer to a request that was refused. */
  const refused = async (path: string, body: unknown) => {
    const reply = await post(path, body);
    expect(typeof reply.body.error).toBe("string");
    return [reply.status, reply.body.reason];
  };
  const look = async () => {
    const reply = await post(PREVIEW, { name: NAME });
    expect(reply.status).toBe(200);
    asked.length = 0;
    steps.length = 0;
    return (reply.body as unknown as HostServicePreview).id;
  };
  return { clock, world, asked, rows, steps, get, post, refused, look };
}

const START = { name: NAME, verb: "start", preview: ID };

describe("the four routes", () => {
  test("the list and one service come from memory", async () => {
    const b = await bench();
    const list = await b.get(LIST);
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ mode: "act", state: "ok", list: [{ name: NAME }], may: { act: true, whyNot: null } });
    const one = await b.get(ONE);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ state: "ok", service: { name: NAME }, trail: [], trailCut: false });
    expect((await b.get("/api/host/service?name=nobody-knows")).body).toMatchObject({ state: "ok", service: null });
    expect(b.asked).toEqual([]);
    expect(b.rows).toEqual([]);
  });

  test("a preview and an action are one question each, with the row before the send", async () => {
    const b = await bench();
    const id = await b.look();
    const act = await b.post(ACT, { ...START, preview: id });
    expect(act.status).toBe(200);
    expect(act.body).toMatchObject({ result: "begun", repeated: false, service: { name: NAME } });
    expect(b.steps).toEqual(["row change", "ask start"]);
    expect(b.asked).toEqual([{ v: 1, verb: "start", name: NAME, preview: ID }]);
  });

  test("an action that cannot be recorded is not sent", async () => {
    const b = await bench();
    await b.look();
    b.world.isBroken = true;
    expect(await b.refused(ACT, START)).toEqual([503, "audit_unavailable"]);
    expect(b.asked).toEqual([]);
  });

  test("an answer that never came is 202", async () => {
    const b = await bench();
    await b.look();
    b.world.answer = () => ({ fault: "no-answer", sent: true });
    const act = await b.post(ACT, START);
    expect([act.status, act.body.result]).toEqual([202, "not-known"]);
  });

  test("a refusal of the helper is 409 with its word and the decision of now", async () => {
    const b = await bench();
    await b.look();
    b.world.answer = () =>
      line({
        verb: "start",
        result: "refused",
        repeated: false,
        refusal: "preview-changed",
        decision: { ...DECISION, would: "refuse" },
        service: SERVICE,
      });
    const act = await b.post(ACT, START);
    expect(act.status).toBe(409);
    expect(act.body).toMatchObject({ result: "refused", reason: "preview-changed", decision: { would: "refuse" } });
  });

  test("a row has no text, path, key, engine or model, and an answer only what the contract has", async () => {
    const b = await bench();
    const texts = [(await b.get(LIST)).text, (await b.get(ONE)).text];
    const preview = await b.post(PREVIEW, { name: NAME });
    texts.push(preview.text, (await b.post(ACT, START)).text);
    for (const text of texts) {
      for (const never of Object.values(TOO_MUCH)) expect(text).not.toContain(never);
    }
    // The host's own words of a ground stand in the preview, where they are shown as such, and nowhere else.
    expect(preview.text).toContain(HOST_TEXT);
    expect(texts[0]).not.toContain(HOST_TEXT);
    expect(b.rows).toHaveLength(1);
    const written = JSON.stringify(b.rows);
    for (const never of [...Object.values(TOO_MUCH), HOST_TEXT, "an engine", "example-org"]) {
      expect(written).not.toContain(never);
    }
  });
});

describe("the refusals, each before the ones behind it", () => {
  const NOBODY: Caller = {
    ok: false,
    status: 401,
    body: { error: "Sign in first" },
    reason: "unauthenticated",
    auditActorId: null,
  };
  const STRANGER: Caller = {
    ok: false,
    status: 403,
    body: { error: "Not for you", reason: "missing_role" },
    reason: "missing_role",
    auditActorId: "person-9",
  };

  test("404 off, before it is asked who it is", async () => {
    const b = await bench();
    b.world.isOff = true;
    b.world.caller = NOBODY;
    for (const path of [LIST, ONE]) expect(await b.get(path)).toMatchObject({ status: 404, body: { reason: "off" } });
    for (const path of [PREVIEW, ACT]) expect(await b.refused(path, {})).toEqual([404, "off"]);
    expect(b.rows).toEqual([]);
  });

  test("401 and 403 as it is said who asks, each with a row", async () => {
    const b = await bench();
    for (const caller of [NOBODY, STRANGER]) {
      if (caller.ok) continue;
      b.world.caller = caller;
      b.rows.length = 0;
      expect(await b.get(LIST)).toMatchObject({ status: caller.status, body: caller.body });
      expect(await b.get(ONE)).toMatchObject({ status: caller.status, body: caller.body });
      // The form is wrong too, and is not told to somebody who may not ask.
      expect((await b.post(PREVIEW, { name: "/a/path" })).status).toBe(caller.status);
      expect((await b.post(ACT, START)).status).toBe(caller.status);
      expect((await b.post(ACT, "no json")).status).toBe(caller.status);
      const { reason, auditActorId: actorUserId } = caller;
      const deny = { actorUserId, decision: "deny", reason } as const;
      expect(b.rows).toEqual([
        { ...deny, action: "host.service.read", name: null, data: {} },
        { ...deny, action: "host.service.read", name: NAME, data: {} },
        { ...deny, action: "host.service.preview", name: null, data: {} },
        { ...deny, action: "host.service.start", name: NAME, data: { verb: "start" } },
        // Without a verb it is a refused look.
        { ...deny, action: "host.service.preview", name: null, data: {} },
      ]);
    }
    expect(b.asked).toEqual([]);
  });

  test("400 for another form, to whoever may act", async () => {
    const b = await bench();
    expect(await b.get("/api/host/service")).toMatchObject({ status: 400, body: { reason: "invalid_name" } });
    for (const body of ["no json", "null", [NAME], {}, { name: 4 }, { name: "Not-A-Name" }, { name: NAME, more: 1 }]) {
      expect(await b.refused(PREVIEW, body)).toEqual([400, "invalid_name"]);
    }
    for (const body of ["no json", { ...START, name: "../x", verb: "x" }, { ...START, force: true }]) {
      expect(await b.refused(ACT, body)).toEqual([400, "invalid_name"]);
    }
    for (const verb of [undefined, "reboot", "list", "status", 1]) {
      expect(await b.refused(ACT, { ...START, verb, preview: "x" })).toEqual([400, "invalid_verb"]);
    }
    for (const preview of [undefined, "", ID.toUpperCase(), ID + "0", 7]) {
      expect(await b.refused(ACT, { ...START, preview })).toEqual([400, "invalid_preview"]);
    }
    expect(b.asked).toEqual([]);
    // What was sent in place of a name stands in no row.
    expect(new Set(b.rows.map(({ name }) => name))).toEqual(new Set([null, NAME]));
    expect(JSON.stringify(b.rows)).not.toContain("../x");
  });

  test("403 for who may read and not act: the list, and no question to the host", async () => {
    for (const whyNot of ["mode", "role"] as const) {
      const b = await bench();
      b.world.caller = personOf({ mayAct: false, whyNot });
      expect((await b.get(LIST)).body).toMatchObject({ list: [{ name: NAME }], may: { act: false, whyNot } });
      expect(await b.refused(PREVIEW, { name: NAME })).toEqual([403, "may_not_act"]);
      expect(await b.refused(ACT, START)).toEqual([403, "may_not_act"]);
      expect(b.rows).toEqual([
        {
          actorUserId: "person-1",
          action: "host.service.preview",
          name: NAME,
          decision: "deny",
          reason: "may_not_act",
          data: {},
        },
        {
          actorUserId: "person-1",
          action: "host.service.start",
          name: NAME,
          decision: "deny",
          reason: "may_not_act",
          data: { verb: "start" },
        },
      ]);
      expect(b.asked).toEqual([]);
    }
  });

  test("403 for who may not act, whatever the form is, and nothing of it is written down or answered", async () => {
    const SENT = "../x";
    const b = await bench();
    b.world.caller = personOf({ mayAct: false, whyNot: "role" });
    const refusals = async (path: string, bodies: unknown[]) => {
      b.rows.length = 0;
      for (const body of bodies) {
        const reply = await b.post(path, body);
        expect([reply.status, reply.body.reason]).toEqual([403, "may_not_act"]);
        expect(reply.text).not.toContain(SENT);
      }
      expect(JSON.stringify(b.rows)).not.toContain(SENT);
      return b.rows.map(({ action, name, reason, data }) => [action, name, reason, data]);
    };
    expect(await refusals(PREVIEW, ["no json", { name: SENT }, { name: NAME, more: SENT }])).toEqual([
      ["host.service.preview", null, "may_not_act", {}],
      ["host.service.preview", null, "may_not_act", {}],
      ["host.service.preview", NAME, "may_not_act", {}],
    ]);
    expect(await refusals(ACT, [{ ...START, name: SENT }, { ...START, preview: SENT }])).toEqual([
      ["host.service.start", null, "may_not_act", { verb: "start" }],
      ["host.service.start", NAME, "may_not_act", { verb: "start" }],
    ]);
    // Without a verb it is the right to look that was refused: each has one row all the same.
    expect(await refusals(ACT, ["no json", { ...START, verb: SENT }, { name: SENT, preview: SENT }])).toEqual([
      ["host.service.preview", null, "may_not_act", {}],
      ["host.service.preview", NAME, "may_not_act", {}],
      ["host.service.preview", null, "may_not_act", {}],
    ]);
    expect(b.asked).toEqual([]);
  });

  test("a refusal by a route is in the trail of the next answer about that service", async () => {
    const b = await bench();
    // From this answer on the service keeps the rows that it read.
    expect((await b.get(ONE)).body.trail).toEqual([]);
    b.world.caller = personOf({ mayAct: false, whyNot: "role" });
    expect(await b.refused(ACT, START)).toEqual([403, "may_not_act"]);
    const refusal = { atMs: T0, verb: "start", who: "person-1", outcome: "refused", reason: "may_not_act" };
    expect((await b.get(ONE)).body).toMatchObject({ trail: [refusal], trailCut: false });
  });

  test("an example may be used by whoever may read", async () => {
    // What the server's own port says of the same person where the services are examples.
    const b = await bench({ mode: "example" });
    await b.look();
    expect((await b.post(ACT, START)).status).toBe(200);
    expect(b.rows[0]?.data.example).toBe(true);
  });

  test("429 before a service that is not known", async () => {
    const b = await bench();
    for (let i = 0; i < 10; i++) expect(await b.refused(PREVIEW, { name: "nobody" })).toEqual([404, "unknown_service"]);
    expect(await b.refused(PREVIEW, { name: "nobody" })).toEqual([429, "rate_limited"]);
    for (let i = 0; i < 4; i++) expect(await b.refused(ACT, { ...START, name: "nobody" })).toEqual([404, "unknown_service"]);
    expect(await b.refused(ACT, { ...START, name: "nobody" })).toEqual([429, "rate_limited"]);
    b.clock.atMs += MINUTE;
    expect((await b.refused(PREVIEW, { name: "nobody" }))[0]).not.toBe(429);
    expect(b.asked).toEqual([]);
  });

  test("503 while no list is known, with the state as the reason", async () => {
    const b = await bench({ isKnown: false, mode: "preview" });
    expect(await b.refused(PREVIEW, { name: NAME })).toEqual([503, "not-asked-yet"]);
    expect(await b.refused(ACT, START)).toEqual([503, "not-asked-yet"]);
    expect(b.asked).toEqual([]);
  });

  test("403 with the setting preview, before the id is looked at", async () => {
    const b = await bench({ mode: "preview" });
    expect(await b.refused(ACT, START)).toEqual([403, "not_switched_on"]);
    // A look is still to be had.
    await b.look();
  });

  test("409 for an id that this person did not get, before a pause", async () => {
    const b = await bench();
    await b.look();
    b.world.pause = "file";
    expect(await b.refused(ACT, { ...START, preview: OTHER_ID })).toEqual([409, "preview_unknown"]);
    b.world.caller = personOf({ id: "person-2" });
    expect(await b.refused(ACT, START)).toEqual([409, "preview_unknown"]);
    expect(b.asked).toEqual([]);
  });

  test("409 while an outcome is open, before a pause, and then the pauses", async () => {
    const b = await bench();
    await b.look();
    b.world.answer = () => ({ fault: "no-answer", sent: true });
    expect((await b.post(ACT, START)).status).toBe(202);
    b.asked.length = 0;
    b.world.pause = "switch";
    expect(await b.refused(ACT, START)).toEqual([409, "action_under_way"]);
    expect(await b.refused(PREVIEW, { name: NAME })).toEqual([409, "paused_on_page"]);
    b.world.pause = "file";
    expect(await b.refused(PREVIEW, { name: NAME })).toEqual([409, "paused_by_host"]);
    expect(b.asked).toEqual([]);
    expect(b.rows.slice(-3)).toMatchObject([
      { action: "host.service.start", decision: "deny", reason: "action_under_way", data: { verb: "start" } },
      { action: "host.service.preview", decision: "deny", reason: "paused_on_page", data: {} },
      { action: "host.service.preview", decision: "deny", reason: "paused_by_host", data: {} },
    ]);
  });

  test("a refusal stands also when it cannot be recorded", async () => {
    const b = await bench();
    b.world.isBroken = true;
    b.world.caller = STRANGER;
    expect((await b.get(LIST)).status).toBe(403);
    b.world.caller = personOf({ mayAct: false, whyNot: "role" });
    expect(await b.refused(ACT, START)).toEqual([403, "may_not_act"]);
  });
});
