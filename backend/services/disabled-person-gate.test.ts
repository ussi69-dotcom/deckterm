import { describe, expect, test } from "bun:test";
import {
  REFUSED_CHANGE_ROW_EVERY_MS,
  REFUSED_READ_ROW_EVERY_MS,
  UNREGISTERED_API_PATH,
  createRefusalPace,
  isOpenToDisabledPerson,
  refusalRowEveryMs,
  refusedPersonId,
  refusedRoute,
} from "./disabled-person-gate";

const TOKEN_SIGN_IN = { companySignIn: false };
const COMPANY_SIGN_IN = { companySignIn: true };

describe("what stays open to a person whose account is turned off", () => {
  test("the health answer and the status answer, to read them and nothing else", () => {
    for (const mode of [TOKEN_SIGN_IN, COMPANY_SIGN_IN]) {
      for (const path of ["/api/health", "/api/foundation/status"]) {
        for (const method of ["GET", "HEAD"]) {
          expect([method, path, isOpenToDisabledPerson(method, path, mode)]).toEqual([method, path, true]);
        }
        for (const method of ["POST", "PUT", "PATCH", "DELETE", "PROPFIND", "get"]) {
          expect([method, path, isOpenToDisabledPerson(method, path, mode)]).toEqual([method, path, false]);
        }
      }
    }
  });

  test("with company sign-in also who is signed in, and signing out; without it these two are no routes and stay closed", () => {
    for (const [method, path] of [
      ["GET", "/api/auth/me"],
      ["HEAD", "/api/auth/me"],
      ["POST", "/api/auth/logout"],
    ]) {
      expect([path, isOpenToDisabledPerson(method!, path!, COMPANY_SIGN_IN)]).toEqual([path, true]);
      expect([path, isOpenToDisabledPerson(method!, path!, TOKEN_SIGN_IN)]).toEqual([path, false]);
    }
    expect(isOpenToDisabledPerson("POST", "/api/auth/me", COMPANY_SIGN_IN)).toBe(false);
    expect(isOpenToDisabledPerson("GET", "/api/auth/logout", COMPANY_SIGN_IN)).toBe(false);
  });

  test("an address that only looks like an open one is closed, and so is everything else", () => {
    for (const path of [
      "/api/health/",
      "//api/health",
      "/API/HEALTH",
      "/api/healthz",
      "/api/health/x",
      "/api/health%2F",
      "/api/foundation/status/",
      "/api/foundation",
      "/api/bootstrap",
      "/api/stats",
      "/api/terminals",
      "/api/",
      "/api",
      "",
    ]) {
      expect([path, isOpenToDisabledPerson("GET", path, COMPANY_SIGN_IN)]).toEqual([path, false]);
    }
    expect(isOpenToDisabledPerson("POST", "/api/bootstrap", TOKEN_SIGN_IN)).toBe(false);
  });
});

describe("the decision", () => {
  const STATS = { method: "GET", path: "/api/stats" };
  const OFF = { id: "user_off", disabled: true };
  const ON = { id: "user_on", disabled: false };
  /** What the decision asked for, in order. */
  function facts(person: { id: string; disabled: boolean } | null | Error, legacyBypass = false) {
    const asked: string[] = [];
    return {
      asked,
      companySignIn: false,
      legacyBypass: () => {
        asked.push("bypass");
        return legacyBypass;
      },
      findPerson: async () => {
        asked.push("person");
        if (person instanceof Error) throw person;
        return person;
      },
    };
  }

  test("a turned-off person is refused by their id; an enabled one and a request of nobody go on", async () => {
    expect(await refusedPersonId(STATS, facts(OFF))).toBe("user_off");
    expect(await refusedPersonId(STATS, facts(ON))).toBeNull();
    expect(await refusedPersonId(STATS, facts(null))).toBeNull();
  });

  test("an open route asks nothing, and with the development bypass nobody is looked up", async () => {
    const open = facts(OFF);
    expect(await refusedPersonId({ method: "GET", path: "/api/health" }, open)).toBeNull();
    expect(open.asked).toEqual([]);
    const bypass = facts(OFF, true);
    expect(await refusedPersonId(STATS, bypass)).toBeNull();
    expect(bypass.asked).toEqual(["bypass"]);
    const closed = facts(OFF);
    await refusedPersonId(STATS, closed);
    expect(closed.asked).toEqual(["bypass", "person"]);
  });

  test("a lookup that fails lets nobody through: the error goes on to the caller", async () => {
    const failed = new Error("disk I/O error");
    await expect(refusedPersonId(STATS, facts(failed))).rejects.toBe(failed);
  });
});

describe("how a refused request is named", () => {
  const MIDDLEWARE = [
    { method: "ALL", path: "/*" },
    { method: "ALL", path: "/api/*" },
  ];
  const named = (method: string, pattern: string, path: string, asked = method) =>
    refusedRoute({ method: asked, path }, [...MIDDLEWARE, { method, path: pattern }, { method: "ALL", path: "/*" }]);

  test("by the pattern of its route, with the id of the address beside it", () => {
    expect(named("POST", "/api/terminals/:id/resize", "/api/terminals/abc-1/resize")).toEqual({
      route: "POST /api/terminals/:id/resize",
      id: "abc-1",
      isRead: false,
    });
    expect(named("DELETE", "/api/os-mappings/:userId", "/api/os-mappings/user_1")).toEqual({
      route: "DELETE /api/os-mappings/:userId",
      id: "user_1",
      isRead: false,
    });
    expect(named("GET", "/api/stats", "/api/stats")).toEqual({ route: "GET /api/stats", id: null, isRead: true });
    // A HEAD request is answered by the route of GET.
    expect(named("GET", "/api/stats", "/api/stats", "HEAD")).toEqual({ route: "GET /api/stats", id: null, isRead: true });
  });

  test("an id is kept to 128 characters", () => {
    const id = "x".repeat(300);
    expect(named("DELETE", "/api/terminals/:id", `/api/terminals/${id}`).id).toBe("x".repeat(128));
    const exact = "y".repeat(128);
    expect(named("DELETE", "/api/terminals/:id", `/api/terminals/${exact}`).id).toBe(exact);
  });

  test("an address without a route by one fixed text, and never by what was asked for", () => {
    for (const [method, isRead] of [["GET", true], ["HEAD", true], ["POST", false], ["PROPFIND", false]] as const) {
      expect(refusedRoute({ method, path: "/api/something/private" }, MIDDLEWARE)).toEqual({
        route: UNREGISTERED_API_PATH,
        id: null,
        isRead,
      });
    }
  });
});

describe("the pace of the rows", () => {
  const MINUTE = 60_000;
  function pace() {
    const clock = { ms: 0 };
    const rows: Array<[what: string, heldBack: number]> = [];
    const paced = createRefusalPace(() => clock.ms);
    const refuse = (personId: string, what: string, everyMs: number) =>
      paced.record(personId, what, everyMs, (heldBack) => rows.push([`${personId} ${what}`, heldBack]));
    return { clock, rows, paced, refuse };
  }

  test("a change has a row of its own every 10 minutes, all reads share one an hour", () => {
    expect([REFUSED_CHANGE_ROW_EVERY_MS, REFUSED_READ_ROW_EVERY_MS]).toEqual([10 * MINUTE, 60 * MINUTE]);
    expect(refusalRowEveryMs({ isRead: false })).toBe(10 * MINUTE);
    expect(refusalRowEveryMs({ isRead: true })).toBe(60 * MINUTE);
  });

  test("one row per person and subject in its time; the next one says how many were held back", () => {
    const { clock, rows, refuse } = pace();
    for (let i = 0; i < 4; i++) refuse("a", "POST /x", 10 * MINUTE);
    expect(rows).toEqual([["a POST /x", 0]]);
    clock.ms = 10 * MINUTE - 1;
    refuse("a", "POST /x", 10 * MINUTE);
    expect(rows).toHaveLength(1);
    clock.ms = 10 * MINUTE;
    refuse("a", "POST /x", 10 * MINUTE);
    refuse("a", "POST /x", 10 * MINUTE);
    expect(rows.slice(1)).toEqual([["a POST /x", 4]]);
    clock.ms = 20 * MINUTE;
    refuse("a", "POST /x", 10 * MINUTE);
    expect(rows.slice(2)).toEqual([["a POST /x", 1]]);
  });

  test("another person and another subject have a pace of their own", () => {
    const { rows, refuse } = pace();
    refuse("a", "POST /x", MINUTE);
    refuse("b", "POST /x", MINUTE);
    refuse("a", "POST /y", MINUTE);
    refuse("a", "POST /x", MINUTE);
    expect(rows).toEqual([
      ["a POST /x", 0],
      ["b POST /x", 0],
      ["a POST /y", 0],
    ]);
  });

  test("a row that could not be written is tried again by the next refusal, which counts the one before", () => {
    const { paced, rows, refuse } = pace();
    const failed = new Error("database is locked");
    expect(() =>
      paced.record("a", "POST /x", MINUTE, () => {
        throw failed;
      }),
    ).toThrow(failed);
    refuse("a", "POST /x", MINUTE);
    refuse("a", "POST /x", MINUTE);
    expect(rows).toEqual([["a POST /x", 1]]);
  });

  test("a clock that went back gives a row at once, and a reset forgets everything", () => {
    const { clock, paced, rows, refuse } = pace();
    clock.ms = 5 * MINUTE;
    refuse("a", "POST /x", 10 * MINUTE);
    clock.ms = 0;
    refuse("a", "POST /x", 10 * MINUTE);
    expect(rows).toHaveLength(2);
    refuse("a", "POST /x", 10 * MINUTE);
    paced.reset();
    refuse("a", "POST /x", 10 * MINUTE);
    expect(rows.slice(2)).toEqual([["a POST /x", 0]]);
    // With another clock, for a test of the server.
    paced.reset(() => 1_000 * MINUTE);
    refuse("a", "POST /x", 10 * MINUTE);
    clock.ms = 100 * MINUTE;
    refuse("a", "POST /x", 10 * MINUTE);
    expect(rows).toHaveLength(4);
  });
});
