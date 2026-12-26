import { ApiRequest } from "./test-support/api-request";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { disabledPersonPace } from "./services/disabled-person-gate";
import { setUserDisabled, setUserRole, writeAuditEvent } from "./services/foundation-state";
import { createHostHold } from "./services/host-hold";
import { createHostMonitor, type HostMonitor } from "./services/host-monitor";
import { createExampleHelper, createExampleHost, createExampleProvider } from "./services/host-services-example";
import type { HostServicesMode, HostServicesProvider, HostServiceVerb } from "./services/host-services-types";

// The routes of the services that the host defines (GET /api/host/services, GET /api/host/service,
// POST /api/host/services/preview, POST /api/host/services/act) on the real app: who may look, who
// may act, every refusal with its audit row, and what an action leaves in the trail. The monitor is
// the real one with example cards, a clock of the test's own and no timer; the helper is the
// example's. What the service and its routes decide has its own tests (services/host-services*.test.ts).
//
// Foundation state is a module-level singleton in server.ts, so this file runs as its own
// `bun test` invocation. The harness has one HTTP-reachable login, the legacy_dev actor
// "anonymous": the first tests run before a first owner exists, then that login becomes the owner.

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const INTERVAL = 5_000;
const LIST = "/api/host/services";
const ONE = "/api/host/service?name=";
const PREVIEW = "/api/host/services/preview";
const ACT = "/api/host/services/act";
const VERBS = ["start", "stop", "restart"] as const satisfies readonly HostServiceVerb[];
/** The form of a preview's id, which nobody was given. */
const NO_ID = "0".repeat(32);

let workDir: string;
let stateDir: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };
let served: typeof import("./server");
/** The monitors of the test that runs. */
const monitors: HostMonitor[] = [];

const PRESERVED_ENV = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_AUD",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "DECKTERM_RUNTIME_ENV",
  "TMUX_BACKEND",
] as const;
const previousEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  workDir = await mkdtemp(join(tmpdir(), "dk-host-services-"));
  stateDir = join(workDir, "state");
  const allowedRoot = join(workDir, "root");
  await mkdir(allowedRoot);

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  delete process.env.CF_ACCESS_TEAM_NAME;
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.CF_ACCESS_AUD;
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_OS_ISOLATION;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.TMUX_BACKEND = "0";

  served = await import("./server");
  app = served.createWebApp();
  // Opens the foundation state, which the service's audit rows need from its first list on.
  await app.fetch(new ApiRequest("http://deckterm.test/api/foundation/status"));
});

afterEach(async () => {
  served.setHostMonitorForTests(null);
  for (const monitor of monitors.splice(0)) await monitor.stop();
  login = {};
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  for (const key of PRESERVED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

function withDb<T>(fn: (db: Database) => T): T {
  const db = new Database(join(stateDir, "deckterm.db"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

type Row = {
  atMs: number;
  actor: string | null;
  action: string;
  name: string | null;
  decision: string;
  reason: string;
  data: Record<string, unknown>;
};

function lastRowid(): number {
  return withDb(
    (db) => (db.query("SELECT coalesce(max(rowid), 0) AS n FROM audit_events").get() as { n: number }).n,
  );
}

/** The rows of the host's services that were written since `rowid`. */
function rowsSince(rowid: number): Row[] {
  return withDb((db) =>
    (
      db
        .query(
          `SELECT created_at AS at, actor_user_id AS actor, action, resource_id AS name, decision, reason, data_json AS data
           FROM audit_events WHERE rowid > ? AND resource_type = 'host-service' ORDER BY rowid`,
        )
        .all(rowid) as Array<Omit<Row, "atMs" | "data"> & { at: string; data: string }>
    ).map(({ at, data, ...row }) => ({ ...row, atMs: Date.parse(at), data: JSON.parse(data) })),
  );
}

/** A row in short: what was asked for, of which service, and what became of it. */
const brief = ({ action, name, decision, reason }: Row) => [action, name, decision, reason];

/** What the owner's login adds to every request; empty: nobody signed in. */
let login: Record<string, string> = {};
const OWNER_LOGIN = "owner@example.com";
/** From here to the end of the test the owner comes with a login of their own, and not as whoever has none. */
function signIn() {
  process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
  login = { "Cf-Access-Authenticated-User-Email": OWNER_LOGIN };
}

type Answered = { status: number; body: any; rows: Row[]; caching: string | null };

/** One request, a POST where there is a body: its answer and the rows it left. */
async function call(path: string, body?: unknown, given: Record<string, string> = {}): Promise<Answered> {
  const before = lastRowid();
  const headers = { ...login, ...given };
  const init =
    body === undefined
      ? { headers }
      : {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: typeof body === "string" ? body : JSON.stringify(body),
        };
  const res = await app.fetch(new ApiRequest(`http://deckterm.test${path}`, init));
  const text = await res.text();
  return {
    status: res.status,
    body: text.startsWith("{") ? JSON.parse(text) : text,
    rows: rowsSince(before),
    caching: res.headers.get("cache-control"),
  };
}

/** Every route once and at the same time, in a form that is right: the rows of one answer may be another's. */
const askAll = (headers: Record<string, string> = {}) =>
  Promise.all([
    call(LIST, undefined, headers),
    call(`${ONE}chat-large`, undefined, headers),
    call(PREVIEW, { name: "chat-large" }, headers),
    call(ACT, { name: "chat-large", verb: "start", preview: NO_ID }, headers),
  ]);

type Clock = { atMs: number };
let days = 0;
/**
 * A clock that stands in a minute of the example's cycle of 20: from the 16th on no measurement of
 * the example is on. Each has days of its own, so that no action of another test is still open for it.
 */
const clockAt = (cycleMinute = 16): Clock => ({ atMs: T0 + 2 * DAY * days++ + cycleMinute * MINUTE });

type Reply = Awaited<ReturnType<HostServicesProvider["ask"]>>;
/**
 * Stands for a real helper: the example's, behind a provider that writes down what it was asked.
 * on: what becomes of one question, whose answer it may ask for.
 */
function realHelper(clock: Clock, on: (verb: string, ask: () => Promise<Reply>) => Promise<Reply> = (_verb, ask) => ask()) {
  const now = () => clock.atMs;
  const example = createExampleProvider(createExampleHelper({ host: createExampleHost({ now }), now }));
  const asked: string[] = [];
  const provider: HostServicesProvider = {
    id: "socket",
    ask(line, limitMs) {
      const { verb } = JSON.parse(line) as { verb: string };
      asked.push(verb);
      return on(verb, () => example.ask(line, limitMs));
    },
  };
  return { asked, provider };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The app's monitor from here on, with the part "services" as the server makes it. */
async function bench({
  mode = "example",
  clock = clockAt(),
  provider,
  socketPath = null,
  pauseFile = null,
}: {
  mode?: HostServicesMode;
  clock?: Clock;
  provider?: HostServicesProvider;
  socketPath?: string | null;
  pauseFile?: string | null;
} = {}) {
  const now = () => clock.atMs;
  /** The first of them is the sampler's turn. */
  const turns: Array<() => void> = [];
  const monitor = createHostMonitor({
    mode: "synthetic",
    intervalMs: INTERVAL,
    stateDir: await mkdtemp(join(workDir, "monitor-")),
    services: served.hostServicesPart(mode, socketPath, { now, provider }),
    pauseFile,
    hold: createHostHold(),
    now,
    setTimer: () => 0,
    clearTimer: () => {},
    setRepeat: (fn, ms) => {
      if (ms === INTERVAL) turns.push(fn);
      return 0;
    },
    clearRepeat: () => {},
    logNote: () => {},
  });
  monitors.push(monitor);
  await monitor.start();
  await settled();
  served.setHostMonitorForTests(monitor, now);
  /** The clock goes on, sample by sample. */
  async function pass(ms: number) {
    for (let left = ms; left > 0; left -= INTERVAL) {
      clock.atMs += INTERVAL;
      turns[0]!();
      await settled();
    }
  }
  return { clock, monitor, pass };
}

/** The id of a preview that this person gets now. */
async function lookAt(name: string, headers: Record<string, string> = {}): Promise<string> {
  const { status, body, rows } = await call(PREVIEW, { name }, headers);
  // An allowed look changes nothing and has no row.
  expect([status, rows]).toEqual([200, []]);
  expect(body.id).toMatch(/^[0-9a-f]{32}$/);
  return body.id;
}

async function actingAs(change: { role?: "admin" | "member"; disabled?: boolean }, run: () => Promise<void>) {
  withDb((db) => {
    if (change.role) setUserRole(db, { userId: "anonymous", role: change.role });
    if (change.disabled) setUserDisabled(db, { userId: "anonymous", disabled: true });
  });
  try {
    await run();
  } finally {
    withDb((db) => {
      setUserDisabled(db, { userId: "anonymous", disabled: false });
      setUserRole(db, { userId: "anonymous", role: "owner" });
    });
  }
}

describe("before a first owner exists", () => {
  const PERSON = "person@example.com";
  const IDENTITY = { "Cf-Access-Authenticated-User-Email": PERSON };

  // Both modes let anyone look. Neither says who somebody is, so none stands in for a person.
  describe.each([
    ["in the single-person tunnel", { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" }, IDENTITY, PERSON],
    ["on a development instance", { DECKTERM_LEGACY_NO_BOOTSTRAP: "1" }, {}, "anonymous"],
  ] as [string, Record<string, string>, Record<string, string>, string][])("%s", (_name, env, headers, actor) => {
    test.each(["preview", "act"] as const)("the services of a real host are seen and nothing can be asked for, with the setting %s", async (mode) => {
      Object.assign(process.env, env);
      const clock = clockAt();
      const { asked, provider } = realHelper(clock);
      const { pass } = await bench({ mode, clock, provider });
      const list = await call(LIST, undefined, headers);
      expect([list.status, list.rows]).toEqual([200, []]);
      expect(list.body).toMatchObject({ mode, state: "ok", may: { act: false } });
      expect(list.body.list).toHaveLength(5);
      const one = await call(`${ONE}chat-large`, undefined, headers);
      expect([one.status, one.rows]).toEqual([200, []]);
      expect(one.body).toMatchObject({ service: { name: "chat-large" }, may: { act: false } });

      const preview = await call(PREVIEW, { name: "embed-small" }, headers);
      expect([preview.status, preview.body.reason]).toEqual([403, "may_not_act"]);
      expect(preview.rows).toEqual([
        { atMs: clock.atMs, actor, action: "host.service.preview", name: "embed-small", decision: "deny", reason: "may_not_act", data: {} },
      ]);
      for (const verb of VERBS) {
        const act = await call(ACT, { name: "embed-small", verb, preview: NO_ID }, headers);
        expect([act.status, act.body.reason]).toEqual([403, "may_not_act"]);
        expect(act.rows).toEqual([
          { atMs: clock.atMs, actor, action: `host.service.${verb}`, name: "embed-small", decision: "deny", reason: "may_not_act", data: { verb } },
        ]);
      }
      await pass(MINUTE);
      // The helper got the sampler's lists and nothing else.
      expect(new Set(asked)).toEqual(new Set(["list"]));
    });

    test("the same person may use the example", async () => {
      Object.assign(process.env, env);
      await bench();
      expect((await call(LIST, undefined, headers)).body.may).toEqual({ act: true, whyNot: null });
      const preview = await lookAt("embed-small", headers);
      const begun = await call(ACT, { name: "embed-small", verb: "start", preview }, headers);
      expect([begun.status, begun.body.result]).toEqual([200, "begun"]);
      expect(begun.rows.map((row) => [row.actor, ...brief(row)])).toEqual([
        [actor, "host.service.start", "embed-small", "allow", "change"],
      ]);
    });
  });

  test("a request through the tunnel that names nobody is refused before any route", async () => {
    process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
    const clock = clockAt();
    const { asked, provider } = realHelper(clock);
    await bench({ mode: "act", clock, provider });
    const answers = await askAll();
    expect(answers.map(({ status, rows }) => [status, rows])).toEqual(Array(4).fill([401, []]));
    expect(asked).toEqual(["list"]);
  });

  test("without such a mode every route is refused, with its row", async () => {
    await bench();
    const since = lastRowid();
    const answers = await askAll();
    expect(answers.map(({ status, body }) => [status, body.reason])).toEqual(Array(4).fill([403, "bootstrap_required"]));
    const asked = rowsSince(since);
    expect(asked.map(({ action, name }) => `${action} ${name}`).sort()).toEqual([
      "host.service.preview chat-large",
      "host.service.read chat-large",
      "host.service.read null",
      "host.service.start chat-large",
    ]);
    expect(asked.every(({ decision, reason }) => decision === "deny" && reason === "bootstrap_required")).toBe(true);
  });
});

describe("with an owner", () => {
  beforeAll(async () => {
    const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
    const res = await app.fetch(
      new ApiRequest("http://deckterm.test/api/bootstrap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      }),
    );
    if (res.status !== 200) throw new Error(`bootstrap failed: ${res.status}`);
    withDb((db) =>
      db
        .query(
          `INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
           VALUES ('owner-login', 'cloudflare_tunnel', '', ?1, 'anonymous', ?1, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`,
        )
        .run(OWNER_LOGIN),
    );
  });

  test("where the monitor or the part is off every route answers 404, without a row", async () => {
    expect(served.hostServicesPart("off", "/run/example/control.sock")).toBeNull();
    const isOff = async () => {
      for (const { status, body, rows } of await askAll()) expect([status, body.reason, rows]).toEqual([404, "off", []]);
    };
    await isOff();
    const { monitor } = await bench({ mode: "off" });
    expect(monitor.services()).toBeNull();
    await isOff();
    expect((await call("/api/host/summary")).body).not.toHaveProperty("services");
    // Start-up refuses this one. Should it get here all the same, it is off too.
    expect(served.hostServicesPart("act", null)).toBeNull();
  });

  test("the list, one service and the summary come from memory, and asking changes no count", async () => {
    signIn();
    const clock = clockAt();
    const { asked, provider } = realHelper(clock);
    const { monitor } = await bench({ mode: "act", clock, provider });
    const counts = () => monitor.reads().reads.map(({ kind, times, open }) => [kind, times, open]);
    const before = counts();
    const list = await call(LIST);
    expect(list).toMatchObject({
      status: 200,
      rows: [],
      caching: expect.stringContaining("no-store"),
      body: { atMs: clock.atMs, mode: "act", state: "ok", code: null, failingSinceMs: null, toldAtMs: clock.atMs, may: { act: true, whyNot: null } },
    });
    expect(list.body.list.map((service: { name: string }) => service.name)).toEqual([
      "chat-large", "chat-next", "chat-old", "embed-small", "rerank-small",
    ]);
    const one = await call(`${ONE}rerank-small`);
    expect(one).toMatchObject({
      status: 200,
      rows: [],
      caching: expect.stringContaining("no-store"),
      body: { state: "ok", service: { name: "rerank-small", look: ["should-run"], asked: null }, trailCut: false },
    });
    expect(one.body).not.toHaveProperty("list");
    // The host defines no such service, which is an answer and no refusal.
    expect(await call(`${ONE}not-defined`)).toMatchObject({ status: 200, rows: [], body: { state: "ok", service: null, trail: [] } });
    expect((await call("/api/host/summary")).body.services).toEqual({ state: "ok", atMs: clock.atMs, defined: 5, ready: 1, needLook: 1 });
    for (let i = 0; i < 10; i++) await Promise.all([call(LIST), call(`${ONE}chat-large`)]);
    expect(counts()).toEqual(before);
    expect(asked).toEqual(["list"]);
  });

  test("a start has its row before it is sent and a second one when it is over", async () => {
    const { clock, pass } = await bench();
    const looked = await call(PREVIEW, { name: "embed-small" });
    expect(looked).toMatchObject({
      status: 200,
      rows: [],
      caching: expect.stringContaining("no-store"),
      body: { name: "embed-small", state: "ok", decisions: { start: { would: "begin" }, stop: { would: "nothing" } } },
    });
    const beganAtMs = clock.atMs;
    const begun = await call(ACT, { name: "embed-small", verb: "start", preview: looked.body.id });
    expect(begun).toMatchObject({
      status: 200,
      caching: expect.stringContaining("no-store"),
      body: { result: "begun", repeated: false, service: { name: "embed-small", operations: [{ state: "going", verb: "start" }] } },
    });
    const grounds = looked.body.decisions.start.grounds as { id: string }[];
    expect(begun.rows).toEqual([
      {
        atMs: beganAtMs,
        actor: "anonymous",
        action: "host.service.start",
        name: "embed-small",
        decision: "allow",
        reason: "change",
        data: {
          preview: looked.body.id,
          revision: looked.body.service.revision,
          cards: [5],
          grounds: Object.fromEntries(grounds.map(({ id }) => [id, true])),
          example: true,
        },
      },
    ]);
    const since = lastRowid();
    await pass(40_000);
    expect(rowsSince(since)).toEqual([]);
    expect((await call(`${ONE}embed-small`)).body.trail[0]).toMatchObject({ verb: "start", outcome: "going", endedAtMs: null });
    await pass(10_000);
    const [second, ...more] = rowsSince(since);
    expect(more).toEqual([]);
    expect(second).toMatchObject({ actor: "anonymous", reason: "change_done", data: { preview: looked.body.id } });
    expect(brief(second!)).toEqual(["host.service.start", "embed-small", "allow", "change_done"]);
    const one = await call(`${ONE}embed-small`);
    expect(one.body.service.states).toMatchObject({ definition: { state: "should-run" }, model: { state: "ready" } });
    expect(one.body.trail[0]).toMatchObject({ atMs: beganAtMs, verb: "start", who: expect.any(String), outcome: "done", endedAtMs: second!.atMs });
  });

  test("what the host refuses has both rows at once, with the first ground that is not met", async () => {
    // A measurement of the example is on.
    await bench({ clock: clockAt(10) });
    const preview = await lookAt("embed-small");
    const refused = await call(ACT, { name: "embed-small", verb: "start", preview });
    expect(refused).toMatchObject({ status: 409, body: { result: "refused", reason: "grounds" } });
    expect(refused.rows.map(brief)).toEqual([
      ["host.service.start", "embed-small", "allow", "change"],
      ["host.service.start", "embed-small", "allow", "change_failed"],
    ]);
    expect(refused.rows[1]!.data).toEqual({ preview, reason: "grounds", ground: "cards-note" });
  });

  test("an action whose outcome a restart of DeckTerm left open is taken up from its row, however many came after it", async () => {
    signIn();
    const clock = clockAt();
    const { provider } = realHelper(clock);
    const before = await bench({ mode: "act", clock, provider });
    const preview = await lookAt("embed-small");
    expect((await call(ACT, { name: "embed-small", verb: "start", preview })).status).toBe(200);
    await before.monitor.stop();
    clock.atMs += MINUTE;
    // More rows than one page of the trail has.
    withDb((db) =>
      db.transaction(() => {
        for (let i = 1; i <= 250; i++) {
          writeAuditEvent(db, {
            actorUserId: "anonymous",
            action: "host.service.stop",
            resourceType: "host-service",
            resourceId: "chat-old",
            decision: "allow",
            reason: "change_done",
            data: { preview: i.toString(16).padStart(32, "0") },
            now: new Date(clock.atMs),
          });
        }
      })(),
    );
    const since = lastRowid();
    await bench({ mode: "act", clock, provider });
    expect(rowsSince(since)).toEqual([
      {
        atMs: clock.atMs,
        actor: "anonymous",
        action: "host.service.start",
        name: "embed-small",
        decision: "allow",
        reason: "change_done",
        data: { preview },
      },
    ]);
  });

  test("an owner without a login sees the services and can start none: whoever has none is the same person", async () => {
    const clock = clockAt();
    const { asked, provider } = realHelper(clock);
    await bench({ mode: "act", clock, provider });
    expect((await call(LIST)).body).toMatchObject({ state: "ok", may: { act: false, whyNot: "mode" } });
    const preview = await call(PREVIEW, { name: "embed-small" });
    expect([preview.status, preview.body.reason]).toEqual([403, "may_not_act"]);
    expect(asked).toEqual(["list"]);
  });

  test("whoever may not read is refused everywhere, each with the row of what was asked for", async () => {
    await bench();
    for (const [change, reason] of [
      [{ role: "member" }, "missing_role"],
      [{ disabled: true }, "user_disabled"],
    ] as const) {
      await actingAs(change, async () => {
        for (const [path, body, action, name, data] of [
          [LIST, undefined, "host.service.read", null, {}],
          [`${ONE}chat-large`, undefined, "host.service.read", "chat-large", {}],
          [PREVIEW, { name: "chat-large" }, "host.service.preview", "chat-large", {}],
          [ACT, { name: "chat-large", verb: "stop", preview: NO_ID }, "host.service.stop", "chat-large", { verb: "stop" }],
        ] as const) {
          disabledPersonPace.reset();
          const since = lastRowid();
          const { status, body: told, rows } = await call(path, body);
          expect([path, status, told.reason]).toEqual([path, 403, reason]);
          if (reason === "user_disabled") {
            // Refused before the route is reached: the row names the route, and no service.
            const route = `${body === undefined ? "GET" : "POST"} ${path.split("?")[0]}`;
            const all = withDb((db) =>
              db
                .query("SELECT actor_user_id AS actor, action, resource_id AS id, decision, reason FROM audit_events WHERE rowid > ?")
                .all(since),
            );
            expect(all).toEqual([{ actor: "anonymous", action: "account.refused", id: route, decision: "deny", reason }]);
            continue;
          }
          expect(rows.map((row) => [row.actor, ...brief(row), row.data])).toEqual([["anonymous", action, name, "deny", reason, data]]);
        }
      });
    }
    await actingAs({ role: "admin" }, async () => {
      expect((await call(LIST)).body.may).toEqual({ act: true, whyNot: null });
      await lookAt("chat-large");
    });
  });

  test("a request of another form is 400, and what was sent in place of a name is written nowhere", async () => {
    await bench();
    const SENT = "../../a/place";
    const good = { name: "chat-large", verb: "start", preview: NO_ID };
    for (const [path, body, reason, action, name] of [
      [PREVIEW, "no json", "invalid_name", "host.service.preview", null],
      [PREVIEW, { name: SENT }, "invalid_name", "host.service.preview", null],
      [PREVIEW, { name: "chat-large", more: 1 }, "invalid_name", "host.service.preview", "chat-large"],
      [ACT, { ...good, name: SENT }, "invalid_name", "host.service.start", null],
      [ACT, { ...good, more: 1 }, "invalid_name", "host.service.start", "chat-large"],
      // Without a verb there is no action to write a row of.
      [ACT, { ...good, verb: "remove" }, "invalid_verb", null, null],
      [ACT, { name: "chat-large", preview: NO_ID }, "invalid_verb", null, null],
      [ACT, { ...good, preview: SENT }, "invalid_preview", "host.service.start", "chat-large"],
      [ACT, { name: "chat-large", verb: "start" }, "invalid_preview", "host.service.start", "chat-large"],
    ] as const) {
      const { status, body: told, rows } = await call(path, body);
      expect([body, status, told.reason]).toEqual([body, 400, reason]);
      expect([body, rows.map(brief)]).toEqual([body, action === null ? [] : [[action, name, "deny", reason]]]);
      expect(JSON.stringify([told, rows])).not.toContain(SENT);
    }
    for (const query of ["", "?name=", `?name=${encodeURIComponent(SENT)}`]) {
      const { status, body, rows } = await call(`/api/host/service${query}`);
      expect([query, status, body.reason, rows]).toEqual([query, 400, "invalid_name", []]);
    }
  });

  test("a POST without the page's header and one from another origin are refused before any route", async () => {
    const clock = clockAt();
    const { asked, provider } = realHelper(clock);
    await bench({ mode: "act", clock, provider });
    const since = lastRowid();
    for (const [path, fields] of [
      [PREVIEW, { name: "chat-large" }],
      [ACT, { name: "chat-large", verb: "stop", preview: NO_ID }],
    ] as const) {
      const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(fields) };
      // The native Request adds no marker, unlike ApiRequest.
      const unmarked = await app.fetch(new Request(`http://deckterm.test${path}`, init));
      expect(unmarked.status).toBe(403);
      expect(((await unmarked.json()) as { error: string }).error).toContain("X-DeckTerm-Request");
      const foreign = await call(path, fields, { Origin: "https://elsewhere.example" });
      expect([foreign.status, foreign.body.reason]).toEqual([403, undefined]);
    }
    expect([rowsSince(since), asked]).toEqual([[], ["list"]]);
  });

  test("a service that the host does not define is 404, and while no list is known the state is the reason", async () => {
    signIn();
    await bench();
    const unknown = await call(PREVIEW, { name: "not-defined" });
    expect([unknown.status, unknown.body.reason]).toEqual([404, "unknown_service"]);
    expect(unknown.rows.map(brief)).toEqual([["host.service.preview", "not-defined", "deny", "unknown_service"]]);

    const clock = clockAt();
    const { provider } = realHelper(clock, async () => ({ fault: "no-helper", sent: false }));
    await bench({ mode: "act", clock, provider });
    expect((await call(LIST)).body).toMatchObject({ state: "no-helper", list: null, failingSinceMs: clock.atMs });
    const preview = await call(PREVIEW, { name: "chat-large" });
    expect([preview.status, preview.body.reason]).toEqual([503, "no-helper"]);
    expect(preview.rows.map(brief)).toEqual([["host.service.preview", "chat-large", "deny", "no-helper"]]);
    const act = await call(ACT, { name: "chat-large", verb: "stop", preview: NO_ID });
    expect([act.status, act.body.reason]).toEqual([503, "no-helper"]);
    expect(act.rows.map(brief)).toEqual([["host.service.stop", "chat-large", "deny", "no-helper"]]);
  });

  test("with the setting preview an owner may look, and an action is refused and never sent", async () => {
    signIn();
    const clock = clockAt();
    const { asked, provider } = realHelper(clock);
    await bench({ mode: "preview", clock, provider });
    expect((await call(LIST)).body).toMatchObject({ mode: "preview", may: { act: true, whyNot: null } });
    const preview = await lookAt("embed-small");
    for (const verb of VERBS) {
      const { status, body, rows } = await call(ACT, { name: "embed-small", verb, preview });
      expect([status, body.reason]).toEqual([403, "not_switched_on"]);
      expect(rows.map(brief)).toEqual([[`host.service.${verb}`, "embed-small", "deny", "not_switched_on"]]);
    }
    expect(asked).toEqual(["list", "preview"]);
  });

  test("a look that nobody was given here, or that is older than a minute, begins nothing", async () => {
    signIn();
    const clock = clockAt();
    const { asked, provider } = realHelper(clock);
    const { pass } = await bench({ mode: "act", clock, provider });
    const preview = await lookAt("embed-small");
    await pass(MINUTE);
    for (const id of [NO_ID, preview]) {
      const { status, body, rows } = await call(ACT, { name: "embed-small", verb: "start", preview: id });
      expect([status, body.reason]).toEqual([409, "preview_unknown"]);
      expect(rows.map(brief)).toEqual([["host.service.start", "embed-small", "deny", "preview_unknown"]]);
    }
    expect(asked).not.toContain("start");
  });

  test("while an action has no outcome yet a second one is refused", async () => {
    signIn();
    const clock = clockAt();
    const gate = Promise.withResolvers<void>();
    const { asked, provider } = realHelper(clock, async (verb, ask) => {
      const reply = await ask();
      if (verb === "start") await gate.promise;
      return reply;
    });
    await bench({ mode: "act", clock, provider });
    const preview = await lookAt("embed-small");
    const first = call(ACT, { name: "embed-small", verb: "start", preview });
    while (!asked.includes("start")) await Bun.sleep(1);
    const next = await lookAt("embed-small");
    const second = await call(ACT, { name: "embed-small", verb: "start", preview: next });
    expect([second.status, second.body.reason]).toEqual([409, "action_under_way"]);
    expect(second.rows.map(brief)).toEqual([["host.service.start", "embed-small", "deny", "action_under_way"]]);
    gate.resolve();
    expect(await first).toMatchObject({ status: 200, body: { result: "begun" } });
    expect(asked.filter((verb) => verb === "start")).toHaveLength(1);
  });

  test("in a pause nothing can be asked for, and it is told whose pause it is", async () => {
    signIn();
    const clock = clockAt();
    const { asked, provider } = realHelper(clock);
    const { monitor } = await bench({ mode: "act", clock, provider });
    const preview = await lookAt("embed-small");
    await monitor.setQuiet(true);
    const refusals = async (reason: string) => {
      for (const [path, body, action] of [
        [PREVIEW, { name: "embed-small" }, "host.service.preview"],
        [ACT, { name: "embed-small", verb: "start", preview }, "host.service.start"],
      ] as const) {
        const answer = await call(path, body);
        expect([path, answer.status, answer.body.reason]).toEqual([path, 409, reason]);
        expect(answer.rows.map(brief)).toEqual([[action, "embed-small", "deny", reason]]);
      }
    };
    await refusals("paused_on_page");
    // The list goes on under the switch.
    expect((await call(LIST)).body.state).toBe("ok");
    expect(asked).toEqual(["list", "preview"]);

    const pauseFile = join(workDir, "example-quiet");
    await writeFile(pauseFile, "");
    const later = clockAt();
    const held = realHelper(later);
    await bench({ mode: "act", clock: later, provider: held.provider, pauseFile });
    expect((await call(LIST)).body).toMatchObject({ state: "paused", list: null });
    const { status, body, rows } = await call(PREVIEW, { name: "embed-small" });
    expect([status, body.reason]).toEqual([409, "paused_by_host"]);
    expect(rows.map(brief)).toEqual([["host.service.preview", "embed-small", "deny", "paused_by_host"]]);
    expect(held.asked).toEqual([]);
  });

  test("too many presses in a minute are refused, looks and actions each by their own limit", async () => {
    signIn();
    const clock = clockAt();
    const { asked, provider } = realHelper(clock);
    const { pass } = await bench({ mode: "act", clock, provider });
    for (let i = 0; i < 10; i++) await lookAt("embed-small");
    const look = await call(PREVIEW, { name: "embed-small" });
    expect([look.status, look.body.reason]).toEqual([429, "rate_limited"]);
    expect(look.rows.map(brief)).toEqual([["host.service.preview", "embed-small", "deny", "rate_limited"]]);
    // A press that was refused for another reason counts too.
    const press = () => call(ACT, { name: "embed-small", verb: "stop", preview: NO_ID });
    for (let i = 0; i < 4; i++) expect((await press()).body.reason).toBe("preview_unknown");
    const act = await press();
    expect([act.status, act.body.reason]).toEqual([429, "rate_limited"]);
    expect(act.rows.map(brief)).toEqual([["host.service.stop", "embed-small", "deny", "rate_limited"]]);
    expect(asked.filter((verb) => verb !== "list")).toEqual(Array(10).fill("preview"));
    await pass(MINUTE);
    await lookAt("embed-small");
  });

  test("an action whose row cannot be written is not sent", async () => {
    signIn();
    const clock = clockAt();
    const { asked, provider } = realHelper(clock);
    await bench({ mode: "act", clock, provider });
    const preview = await lookAt("embed-small");
    const press = () => call(ACT, { name: "embed-small", verb: "start", preview });
    withDb((db) =>
      db.run(
        `CREATE TRIGGER no_change BEFORE INSERT ON audit_events WHEN NEW.reason = 'change'
         BEGIN SELECT RAISE(ABORT, 'no room'); END`,
      ),
    );
    try {
      const { status, body, rows } = await press();
      expect([status, body.reason, rows]).toEqual([503, "audit_unavailable", []]);
      expect(asked).not.toContain("start");
    } finally {
      withDb((db) => db.run("DROP TRIGGER no_change"));
    }
    // The look was not used up by it.
    expect(await press()).toMatchObject({ status: 200, body: { result: "begun" } });
  });

  test("no text of the host, no path and no key is in any row, and none that is not of the contract in an answer", async () => {
    signIn();
    const TOO_MUCH = { path: "/run/a/secret/place", key: "a-key-of-somebody" };
    // Within a measurement, so that the grounds have a text of the host.
    const clock = clockAt(10);
    const { provider } = realHelper(clock, async (_verb, ask) => {
      const reply = await ask();
      if (!("text" in reply)) return reply;
      const answer = JSON.parse(reply.text);
      const services = answer.services?.map((service: object) => ({ ...service, ...TOO_MUCH }));
      const service = answer.service && { ...answer.service, ...TOO_MUCH };
      return { text: JSON.stringify({ ...answer, ...TOO_MUCH, ...(services && { services }), ...(service && { service }) }) };
    });
    const { pass } = await bench({ mode: "act", clock, provider });
    const since = lastRowid();
    const looked = await call(PREVIEW, { name: "embed-small" });
    const hostText = looked.body.decisions.start.grounds.find(({ id }: { id: string }) => id === "cards-note").text;
    expect(hostText).toContain("measurement");
    const press = (verb: HostServiceVerb, preview: string) => call(ACT, { name: "embed-small", verb, preview });
    const answers = [
      looked,
      await press("start", looked.body.id),
      await press("stop", NO_ID),
      await call(LIST),
      await call(`${ONE}embed-small`),
      await call("/api/host/summary"),
      await call("/api/host/reads"),
    ];
    expect(answers.map(({ status }) => status)).toEqual([200, 409, 409, 200, 200, 200, 200]);
    await pass(MINUTE);
    const rows = rowsSince(since);
    expect(rows.map(({ reason }) => reason)).toEqual(["change", "change_failed", "preview_unknown"]);
    const { engine, model } = looked.body.service;
    for (const text of [...Object.values(TOO_MUCH), hostText, engine, model]) {
      expect([text, JSON.stringify(rows).includes(text)]).toEqual([text, false]);
    }
    for (const text of Object.values(TOO_MUCH)) {
      expect([text, JSON.stringify(answers).includes(text)]).toEqual([text, false]);
    }
  });

  test("where the helper's socket is said to be stands in no answer, no row and no line of the log", async () => {
    signIn();
    const place = join(workDir, "no-such-place", "control.sock");
    const spies = (["log", "warn", "error"] as const).map((method) => spyOn(console, method).mockImplementation(() => {}));
    try {
      const since = lastRowid();
      const { monitor } = await bench({ mode: "act", socketPath: place });
      const state = () => {
        const summary = monitor.summary({ mayQuiet: true });
        return summary.enabled ? summary.services!.state : null;
      };
      while (state() === "not-asked-yet") await Bun.sleep(1);
      expect(state()).toBe("no-helper");
      const answers = [...(await askAll()), await call("/api/host/summary"), await call("/api/host/reads")];
      expect(answers.map(({ status }) => status)).toEqual([200, 200, 503, 503, 200, 200]);
      const logged = spies.flatMap((spy) => spy.mock.calls.flat().map(String));
      const told = JSON.stringify([answers, rowsSince(since), logged]);
      for (const part of ["no-such-place", "control.sock"]) expect([part, told.includes(part)]).toEqual([part, false]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
