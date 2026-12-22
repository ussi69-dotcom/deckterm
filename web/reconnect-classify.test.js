import { test, expect } from "bun:test";
import {
  classifyReconnectFailure,
  formatReconnectAttempt,
} from "./reconnect-classify";

test("terminal absent from the catalog is gone (dead)", () => {
  expect(
    classifyReconnectFailure({
      catalogOk: true,
      catalogStatus: 200,
      terminalInCatalog: false,
      bootstrapped: true,
    }),
  ).toBe("gone");
});

test("catalog 401/403 means access is blocked, not a transient drop", () => {
  expect(
    classifyReconnectFailure({
      catalogOk: false,
      catalogStatus: 403,
      terminalInCatalog: false,
      bootstrapped: null,
    }),
  ).toBe("blocked");
  expect(
    classifyReconnectFailure({
      catalogOk: false,
      catalogStatus: 401,
      terminalInCatalog: false,
      bootstrapped: null,
    }),
  ).toBe("blocked");
});

test("terminal present but server not bootstrapped → WS gate blocks permanently", () => {
  expect(
    classifyReconnectFailure({
      catalogOk: true,
      catalogStatus: 200,
      terminalInCatalog: true,
      bootstrapped: false,
    }),
  ).toBe("blocked");
});

test("terminal present and bootstrapped → genuinely transient, keep retrying", () => {
  expect(
    classifyReconnectFailure({
      catalogOk: true,
      catalogStatus: 200,
      terminalInCatalog: true,
      bootstrapped: true,
    }),
  ).toBe("retry");
});

test("unknown bootstrap state with the terminal present keeps retrying", () => {
  // Status probe failed/unknown — don't escalate to blocked on a guess.
  expect(
    classifyReconnectFailure({
      catalogOk: true,
      catalogStatus: 200,
      terminalInCatalog: true,
      bootstrapped: null,
    }),
  ).toBe("retry");
});

test("non-auth catalog error (e.g. 500/0) is treated as transient", () => {
  expect(
    classifyReconnectFailure({
      catalogOk: false,
      catalogStatus: 500,
      terminalInCatalog: false,
      bootstrapped: null,
    }),
  ).toBe("retry");
  expect(
    classifyReconnectFailure({
      catalogOk: false,
      catalogStatus: 0,
      terminalInCatalog: false,
      bootstrapped: null,
    }),
  ).toBe("retry");
});

test("formatReconnectAttempt shows the attempt and a live countdown when known", () => {
  expect(
    formatReconnectAttempt({ attempt: 2, maxRetries: 10, secondsLeft: 4 }),
  ).toBe("Reconnecting... (attempt 2/10, next try in 4s)");
  expect(
    formatReconnectAttempt({ attempt: 2, maxRetries: 10, secondsLeft: 0 }),
  ).toBe("Reconnecting... (attempt 2/10)");
  expect(formatReconnectAttempt({ attempt: 5, maxRetries: 10 })).toBe(
    "Reconnecting... (attempt 5/10)",
  );
});

test("terminal listed in the catalog but ended is gone, not blocked", () => {
  expect(
    classifyReconnectFailure({
      catalogOk: true,
      catalogStatus: 200,
      terminalInCatalog: true,
      terminalEnded: true,
      bootstrapped: false,
    }),
  ).toBe("gone");
  expect(
    classifyReconnectFailure({
      catalogOk: true,
      catalogStatus: 200,
      terminalInCatalog: true,
      terminalEnded: true,
      bootstrapped: true,
    }),
  ).toBe("gone");
});

// Company sign-in, slice O7: a socket closed because the sign-in ended stops
// reconnecting; a failed connect asks /api/auth/me once before deciding.
import { classifySocketClose } from "./reconnect-classify";

test("close code 4401 is blocked: sign in again, no reconnect", () => {
  for (const opened of [true, false]) {
    for (const companySignIn of [true, false]) {
      expect(classifySocketClose({ code: 4401, opened, companySignIn })).toBe(
        "signin",
      );
    }
  }
});

test("1006 then /api/auth/me 401 is blocked, 1006 then 200 reconnects", () => {
  const failedConnect = { code: 1006, opened: false, companySignIn: true };
  // First the one question to the server, then its answer decides.
  expect(classifySocketClose(failedConnect)).toBe("probe");
  expect(classifySocketClose({ ...failedConnect, authMeStatus: 401 })).toBe(
    "signin",
  );
  expect(classifySocketClose({ ...failedConnect, authMeStatus: 200 })).toBe(
    "retry",
  );
  // No answer or a server error is not proof of an ended sign-in.
  for (const authMeStatus of [0, 403, 500, 502]) {
    expect(classifySocketClose({ ...failedConnect, authMeStatus })).toBe(
      "retry",
    );
  }
});

test("without company sign-in, or for a socket that had opened, a close reconnects as before", () => {
  expect(
    classifySocketClose({ code: 1006, opened: false, companySignIn: false }),
  ).toBe("retry");
  expect(
    classifySocketClose({ code: 1006, opened: true, companySignIn: true }),
  ).toBe("retry");
  for (const code of [1000, 1001, 1011, 1012, undefined]) {
    expect(
      classifySocketClose({ code, opened: false, companySignIn: true }),
    ).toBe("retry");
  }
});

// The real ReconnectingWebSocket from app.js (evaluated with stubs, the way
// web/scroll-indicator.test.js does): what it does with these decisions.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ReconnectClassifyModule from "./reconnect-classify";

function loadReconnectingWebSocket(fetchStub, windowExtras = {}) {
  const source = readFileSync(join(import.meta.dir, "app.js"), "utf8");
  const start = source.indexOf("class ReconnectingWebSocket {");
  const end = source.indexOf("\nclass ", start + 1);
  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static made = [];
    constructor(url) {
      this.url = url;
      this.readyState = Socket.CONNECTING;
      Socket.made.push(this);
    }
    send() {}
    close() {
      this.readyState = Socket.CLOSED;
    }
    open() {
      this.readyState = Socket.OPEN;
      this.onopen?.();
    }
    closeWith(code) {
      this.readyState = Socket.CLOSED;
      this.onclose?.({ code, reason: "" });
    }
  }
  const Rws = new Function(
    "window",
    "WebSocket",
    "fetch",
    `${source.slice(start, end)}\nreturn ReconnectingWebSocket;`,
  )({ ReconnectClassify: ReconnectClassifyModule, ...windowExtras }, Socket, fetchStub);
  return { Rws, Socket };
}

function openTerminalSocket({ companySignIn, authMeStatus }) {
  const asked = [];
  const fetchStub = async (url) => {
    asked.push(String(url));
    if (authMeStatus === "offline") throw new TypeError("network down");
    return new Response("{}", { status: authMeStatus });
  };
  const { Rws, Socket } = loadReconnectingWebSocket(fetchStub);
  const statuses = [];
  const rws = new Rws("ws://h/ws/terminals/t1?clientId=c", "t1", {
    onMessage: () => {},
    onStatusChange: (status) => statuses.push(status),
    isCompanySignIn: () => companySignIn,
  });
  rws.startHeartbeat = () => {};
  return { rws, Socket, statuses, asked };
}

test("app.js: a socket closed with 4401 stops reconnecting and asks nothing", async () => {
  const { rws, Socket, statuses, asked } = openTerminalSocket({
    companySignIn: true,
    authMeStatus: 200,
  });
  Socket.made[0].open();
  Socket.made[0].closeWith(4401);
  await Bun.sleep(5);
  expect(statuses.at(-1)).toBe("signin_required");
  expect(statuses).not.toContain("reconnecting");
  expect(asked).toEqual([]);
  expect(Socket.made).toHaveLength(1);
  expect(rws.reconnectTimer).toBe(null);
  rws.close();
});

test("app.js: a failed connect asks /api/auth/me once; 401 stops, 200 reconnects", async () => {
  const ended = openTerminalSocket({ companySignIn: true, authMeStatus: 401 });
  ended.Socket.made[0].closeWith(1006);
  await Bun.sleep(5);
  expect(ended.asked).toEqual(["/api/auth/me"]);
  expect(ended.statuses).toEqual(["signin_required"]);
  expect(ended.rws.reconnectTimer).toBe(null);
  ended.rws.close();

  for (const authMeStatus of [200, 500, "offline"]) {
    const live = openTerminalSocket({ companySignIn: true, authMeStatus });
    live.Socket.made[0].closeWith(1006);
    await Bun.sleep(5);
    expect(live.asked).toEqual(["/api/auth/me"]);
    expect(live.statuses).toEqual(["reconnecting"]);
    expect(live.rws.reconnectTimer).not.toBe(null);
    live.rws.close();
  }
});

test("app.js: without company sign-in, or after a dropped open socket, nothing is asked", async () => {
  const plain = openTerminalSocket({ companySignIn: false, authMeStatus: 401 });
  plain.Socket.made[0].closeWith(1006);
  await Bun.sleep(5);
  expect(plain.asked).toEqual([]);
  expect(plain.statuses).toEqual(["reconnecting"]);
  plain.rws.close();

  const dropped = openTerminalSocket({ companySignIn: true, authMeStatus: 401 });
  dropped.Socket.made[0].open();
  dropped.Socket.made[0].closeWith(1006);
  await Bun.sleep(5);
  expect(dropped.asked).toEqual([]);
  expect(dropped.statuses.at(-1)).toBe("reconnecting");
  dropped.rws.close();
});

// Graceful stop (audit item R2): the server closes terminal sockets with 1012
// ("server restarting"). The page reconnects at once and then quickly, and
// keeps its normal retry budget for real outages.
import { isServerRestartClose, restartReconnectDelay } from "./reconnect-classify";

test("1012 is the server restarting; every other code is not", () => {
  expect(isServerRestartClose(1012)).toBe(true);
  for (const code of [1000, 1001, 1006, 1011, 4401, undefined]) {
    expect(isServerRestartClose(code)).toBe(false);
  }
});

test("after a restart close: the first try at once, then every 500 ms for a minute, then the normal backoff", () => {
  expect(restartReconnectDelay({ tries: 0, sinceMs: 0 })).toBe(0);
  expect(restartReconnectDelay({ tries: 1, sinceMs: 400 })).toBe(500);
  expect(restartReconnectDelay({ tries: 40, sinceMs: 59_000 })).toBe(500);
  expect(restartReconnectDelay({ tries: 41, sinceMs: 60_001 })).toBe(null);
});

test("app.js: a socket closed with 1012 reconnects at once and a failed try during the restart keeps the retry budget", async () => {
  const { rws, Socket, statuses } = openTerminalSocket({
    companySignIn: false,
    authMeStatus: 200,
  });
  Socket.made[0].open();
  Socket.made[0].closeWith(1012);
  await Bun.sleep(20);
  // A new socket already, not after the 1 s first backoff step.
  expect(Socket.made).toHaveLength(2);
  expect(statuses).toContain("reconnecting");
  // The new server is not up yet: the connect fails.
  for (let i = 0; i < 12; i++) {
    Socket.made.at(-1).closeWith(1006);
  }
  expect(rws.retryCount).toBe(0);
  expect(statuses).not.toContain("failed");
  expect(rws.reconnectTimer).not.toBe(null);
  rws.close();
});

// Limits S11: a socket closed for falling behind on output (1013) reconnects
// like any dropped connection, also in company sign-in mode; it is not a
// server restart and not a sign-in end. The server's code matches the page's.
test("an output-overflow close (1013) is an ordinary reconnect", async () => {
  const classify = await import("./reconnect-classify");
  const { OUTPUT_OVERFLOW_CLOSE_CODE: serverCode } = await import(
    "../backend/services/socket-output-flow"
  );
  expect(classify.OUTPUT_OVERFLOW_CLOSE_CODE).toBe(serverCode);
  for (const companySignIn of [false, true]) {
    expect(
      classify.classifySocketClose({ code: 1013, opened: true, companySignIn }),
    ).toBe("retry");
  }
  expect(classify.isServerRestartClose(1013)).toBe(false);
});

// M8b: why a terminal's connection was refused. The browser gets no reason
// for a refused WebSocket upgrade, so once per failed series the page asks
// the server with a POST to the same URL (the upgrade's own checks, answered
// as JSON, nothing opened) and shows the sentence from refusalText.
import {
  classifyRefusalCheck,
  createRefusalCheckGate,
  refusalCheckUrl,
  refusedOverlayMessage,
} from "./reconnect-classify";
import { refusalText } from "./access-denied";

test("M8b: the check goes to the socket's own path and query", () => {
  expect(refusalCheckUrl("wss://deck.example/ws/terminals/t1?clientId=c&mode=write")).toBe(
    "/ws/terminals/t1?clientId=c&mode=write",
  );
  expect(refusalCheckUrl("ws://h/ws/terminals/t1")).toBe("/ws/terminals/t1");
  expect(refusalCheckUrl("not a url")).toBe(null);
});

test("M8b: what the check's answer means", () => {
  const refused = (reason) => ({ status: 403, payload: { error: "DeckTerm capability denied", reason } });
  // "This session is not yours", a turned-off account, an identity conflict:
  // permanent, so reconnecting stops.
  for (const reason of [
    "foreign_person_terminal",
    "missing_capability",
    "legacy_owner_mismatch",
    "user_disabled",
    "identity_conflict",
  ]) {
    expect(classifyRefusalCheck({ ...refused(reason), companySignIn: false })).toBe("refused");
  }
  expect(classifyRefusalCheck({ ...refused("bootstrap_required") })).toBe("blocked");
  // Sign in again: company sign-in has its own stop; otherwise the sentence.
  expect(classifyRefusalCheck({ status: 401, payload: { reason: "signin_required" }, companySignIn: true })).toBe("signin");
  expect(classifyRefusalCheck({ status: 401, payload: null, companySignIn: false })).toBe("refused");
  expect(classifyRefusalCheck({ status: 404, payload: { error: "Terminal not found" } })).toBe("gone");
  // No answer, the server would accept now, a server error, a 403 with no
  // reason (an origin refusal): today's behaviour, keep reconnecting.
  for (const status of [0, 200, 500, 503]) {
    expect(classifyRefusalCheck({ status, payload: null })).toBe("retry");
  }
  expect(classifyRefusalCheck({ status: 403, payload: null })).toBe("retry");
});

test("M8b: the overlay sentence is refusalText's, never a code or an id", () => {
  const foreign = refusedOverlayMessage(
    { status: 403, payload: { reason: "foreign_person_terminal", resourceType: "terminal", resourceId: "term_9" } },
    refusalText,
  );
  expect(foreign).toBe(refusalText({ reason: "foreign_person_terminal" }, { status: 403, scope: "terminal" }));
  expect(foreign).toContain("belongs to another person");
  const notYours = refusedOverlayMessage(
    { status: 403, payload: { reason: "missing_capability", capability: "terminal.attach", resourceType: "terminal", resourceId: "term_9" } },
    refusalText,
  );
  expect(notYours).toContain("not started under your account");
  for (const text of [foreign, notYours]) {
    expect(text).not.toContain("term_9");
    expect(text).not.toContain("terminal.attach");
  }
  expect(refusedOverlayMessage({ status: 401, payload: null }, refusalText).toLowerCase()).toContain("sign");
  // Without the explainer (an older page): one plain line.
  expect(refusedOverlayMessage({ status: 403, payload: {} }, undefined)).toBe(
    "The server refused this terminal's connection.",
  );
});

test("M8b: at most one check per failed series; an open connection or a manual Retry starts a new series", () => {
  const gate = createRefusalCheckGate();
  expect(gate.take()).toBe(true);
  expect(gate.take()).toBe(false);
  expect(gate.take()).toBe(false);
  gate.reset();
  expect(gate.take()).toBe(true);
  expect(gate.take()).toBe(false);
});

function failedSeries({ checkStatus, checkBody, companySignIn = false }) {
  const asked = [];
  const fetchStub = async (url, init = {}) => {
    asked.push(`${init.method || "GET"} ${url}`);
    if (String(url).startsWith("/ws/terminals/")) {
      if (checkStatus === "offline") throw new TypeError("network down");
      return new Response(JSON.stringify(checkBody ?? {}), { status: checkStatus });
    }
    if (String(url) === "/api/auth/me") return new Response("{}", { status: 200 });
    if (String(url) === "/api/terminals") return new Response("{}", { status: 503 });
    return new Response("{}", { status: 200 });
  };
  const { Rws, Socket } = loadReconnectingWebSocket(fetchStub);
  const statuses = [];
  const extras = [];
  const rws = new Rws("ws://h/ws/terminals/t1?clientId=c", "t1", {
    onMessage: () => {},
    onStatusChange: (status, extra) => {
      statuses.push(status);
      extras.push(extra);
    },
    isCompanySignIn: () => companySignIn,
  });
  rws.startHeartbeat = () => {};
  rws.baseDelay = 1;
  rws.maxDelay = 2;
  return { rws, Socket, statuses, extras, asked };
}

async function failConnects(Socket, count) {
  for (let i = 0; i < count; i++) {
    Socket.made.at(-1).closeWith(1006);
    await Bun.sleep(15);
  }
}

test("app.js: a refused upgrade (another person's session) stops reconnecting with the reason, after one check", async () => {
  const run = failedSeries({
    checkStatus: 403,
    checkBody: { error: "DeckTerm capability denied", reason: "foreign_person_terminal", resourceType: "terminal" },
  });
  await failConnects(run.Socket, 3);
  const checks = run.asked.filter((line) => line.startsWith("POST "));
  expect(checks).toEqual(["POST /ws/terminals/t1?clientId=c"]);
  expect(run.statuses.at(-1)).toBe("refused");
  expect(run.extras.at(-1)).toEqual({
    status: 403,
    payload: { error: "DeckTerm capability denied", reason: "foreign_person_terminal", resourceType: "terminal" },
  });
  const sockets = run.Socket.made.length;
  await Bun.sleep(30);
  expect(run.Socket.made.length).toBe(sockets);
  expect(run.rws.reconnectTimer).toBe(null);
  run.rws.close();
});

test("app.js: a network failure keeps today's reconnecting and the check is not asked again in that series", async () => {
  const run = failedSeries({ checkStatus: "offline" });
  await failConnects(run.Socket, 6);
  const checks = run.asked.filter((line) => line.startsWith("POST "));
  expect(checks).toHaveLength(1);
  expect(run.statuses).not.toContain("refused");
  expect(run.statuses.at(-1)).toBe("reconnecting");
  // A manual Retry starts a new series: one more check at most.
  run.rws.retry();
  await failConnects(run.Socket, 4);
  expect(run.asked.filter((line) => line.startsWith("POST "))).toHaveLength(2);
  run.rws.close();
});

test("app.js: sign-in ended (401) in company sign-in mode stops with Sign in again", async () => {
  const run = failedSeries({
    checkStatus: 401,
    checkBody: { error: "signin_required", reason: "signin_required" },
    companySignIn: true,
  });
  await failConnects(run.Socket, 3);
  expect(run.statuses.at(-1)).toBe("signin_required");
  expect(run.rws.reconnectTimer).toBe(null);
  run.rws.close();
});

// M8b fix round 3: the check has a time limit (5 s) that also covers reading
// the body, so a check that never answers cannot hold up the older probes.
// The timer is injected: nothing here waits five seconds.
import { askWhyRefused, REFUSAL_CHECK_TIMEOUT_MS } from "./reconnect-classify";

function manualTimer() {
  const timers = [];
  return {
    timers,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms, cleared: false });
      return timers.length - 1;
    },
    clearTimer: (id) => {
      if (timers[id]) timers[id].cleared = true;
    },
    fire() {
      for (const timer of timers) if (!timer.cleared) timer.fn();
    },
  };
}

test("M8b: the check's limit is 5 seconds", () => {
  expect(REFUSAL_CHECK_TIMEOUT_MS).toBe(5000);
});

test("M8b: a check that never answers ends as no answer (status 0) at the limit, and its request is aborted", async () => {
  const clock = manualTimer();
  let signal = null;
  const pending = askWhyRefused(
    (_url, init) => {
      signal = init?.signal ?? null;
      return new Promise(() => {});
    },
    "ws://h/ws/terminals/t1",
    { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
  );
  await Bun.sleep(1);
  expect(clock.timers.map((timer) => timer.ms)).toEqual([5000]);
  clock.fire();
  expect(await pending).toEqual({ status: 0, payload: null });
  expect(signal?.aborted).toBe(true);
});

test("M8b: a check whose body never ends also ends as status 0 at the limit", async () => {
  const clock = manualTimer();
  const pending = askWhyRefused(
    async () => ({ status: 403, json: () => new Promise(() => {}) }),
    "ws://h/ws/terminals/t1",
    { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
  );
  await Bun.sleep(1);
  clock.fire();
  expect(await pending).toEqual({ status: 0, payload: null });
});

test("M8b: a normal answer is unchanged and clears its timer", async () => {
  const clock = manualTimer();
  const answer = await askWhyRefused(
    async () => new Response(JSON.stringify({ reason: "foreign_person_terminal" }), { status: 403 }),
    "ws://h/ws/terminals/t1",
    { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
  );
  expect(answer).toEqual({ status: 403, payload: { reason: "foreign_person_terminal" } });
  expect(clock.timers).toHaveLength(1);
  expect(clock.timers[0].cleared).toBe(true);
});

// Phone walk 2026-12-11, finding 5: after a network drop a terminal that
// waits for its next try, or has given up, tries again at once when the
// browser is online again or the page is visible again, and one Retry
// starts every terminal that has given up. Closes that must never reconnect
// stay closed.
import { reconnectNowDecision } from "./reconnect-classify";

test("coming back: a waiting socket tries now, one that gave up starts again, everything else waits", () => {
  const base = {
    closedOnPurpose: false,
    behavior: "auto",
    socketClosed: true,
    waitingForTry: false,
    retryCount: 10,
    maxRetries: 10,
  };
  expect(reconnectNowDecision(base)).toBe("again");
  expect(reconnectNowDecision({ ...base, waitingForTry: true, retryCount: 5 })).toBe("now");
  // A try under way, or connected.
  expect(reconnectNowDecision({ ...base, socketClosed: false })).toBe("none");
  // Closed on purpose: ended, signed out, refused, taken over.
  expect(reconnectNowDecision({ ...base, closedOnPurpose: true })).toBe("none");
  expect(reconnectNowDecision({ ...base, closedOnPurpose: true, waitingForTry: true })).toBe("none");
  // The person turned automatic reconnect off.
  expect(reconnectNowDecision({ ...base, behavior: "manual" })).toBe("none");
  expect(reconnectNowDecision({ ...base, behavior: "prompt", waitingForTry: true })).toBe("none");
  // Between tries with no timer (the server is being asked why): not ours.
  expect(reconnectNowDecision({ ...base, retryCount: 4 })).toBe("none");
});

test("app.js: a socket that gave up starts a new series on reconnectNow", () => {
  const { rws, Socket, statuses } = openTerminalSocket({ companySignIn: false, authMeStatus: 200 });
  Socket.made[0].open();
  rws.retryCount = rws.maxRetries;
  Socket.made[0].closeWith(1006);
  expect(statuses.at(-1)).toBe("failed");
  expect(rws.hasGivenUp()).toBe(true);
  expect(rws.reconnectNow()).toBe("again");
  expect(Socket.made).toHaveLength(2);
  expect(rws.retryCount).toBe(0);
  expect(rws.hasGivenUp()).toBe(false);
  rws.close();
});

test("app.js: a socket waiting for its next try connects now and keeps counting its series", () => {
  const { rws, Socket } = openTerminalSocket({ companySignIn: false, authMeStatus: 200 });
  Socket.made[0].open();
  Socket.made[0].closeWith(1006);
  expect(rws.reconnectTimer).not.toBe(null);
  expect(rws.retryCount).toBe(1);
  expect(rws.reconnectNow()).toBe("now");
  expect(Socket.made).toHaveLength(2);
  expect(rws.reconnectTimer).toBe(null);
  expect(rws.retryCount).toBe(1);
  // A try is under way now: nothing more to do.
  expect(rws.reconnectNow()).toBe("none");
  expect(Socket.made).toHaveLength(2);
  rws.close();
});

test("app.js: an ended session, an ended sign-in and a closed terminal never reconnect on reconnectNow", () => {
  const exited = openTerminalSocket({ companySignIn: false, authMeStatus: 200 });
  exited.Socket.made[0].open();
  exited.Socket.made[0].onmessage({ data: JSON.stringify({ type: "exit", code: 0 }) });
  exited.Socket.made[0].closeWith(1000);
  expect(exited.rws.reconnectNow()).toBe("none");
  expect(exited.Socket.made).toHaveLength(1);

  const signedOut = openTerminalSocket({ companySignIn: true, authMeStatus: 401 });
  signedOut.Socket.made[0].open();
  signedOut.Socket.made[0].closeWith(4401);
  expect(signedOut.statuses.at(-1)).toBe("signin_required");
  expect(signedOut.rws.reconnectNow()).toBe("none");
  expect(signedOut.Socket.made).toHaveLength(1);

  const closed = openTerminalSocket({ companySignIn: false, authMeStatus: 200 });
  closed.Socket.made[0].open();
  closed.rws.close();
  expect(closed.rws.reconnectNow()).toBe("none");
  expect(closed.Socket.made).toHaveLength(1);
});

test("app.js: with automatic reconnect off, reconnectNow leaves the paused socket alone", () => {
  const { Rws, Socket } = loadReconnectingWebSocket(async () => new Response("{}"));
  const statuses = [];
  const rws = new Rws("ws://h/ws/terminals/t1?clientId=c", "t1", {
    onMessage: () => {},
    onStatusChange: (status) => statuses.push(status),
    getReconnectBehavior: () => "manual",
  });
  rws.startHeartbeat = () => {};
  Socket.made[0].open();
  Socket.made[0].closeWith(1006);
  expect(statuses.at(-1)).toBe("reconnect_manual");
  expect(rws.reconnectNow()).toBe("none");
  expect(Socket.made).toHaveLength(1);
  rws.close();
});

test("app.js: a refused socket stays refused on reconnectNow", async () => {
  const run = failedSeries({
    checkStatus: 403,
    checkBody: { error: "DeckTerm capability denied", reason: "foreign_person_terminal", resourceType: "terminal" },
  });
  await failConnects(run.Socket, 3);
  expect(run.statuses.at(-1)).toBe("refused");
  const sockets = run.Socket.made.length;
  expect(run.rws.hasGivenUp()).toBe(false);
  expect(run.rws.reconnectNow()).toBe("none");
  expect(run.Socket.made.length).toBe(sockets);
  run.rws.close();
});

// The page side (TerminalManager in app.js): the "online" event, the page
// coming back into view and the overlay's Retry.
const APP_SOURCE = readFileSync(join(import.meta.dir, "app.js"), "utf8");

function appMethodSource(name) {
  const start = APP_SOURCE.search(new RegExp("\\n  (async )?" + name + "\\("));
  if (start < 0) throw new Error("no method " + name);
  const open = APP_SOURCE.indexOf(") {\n", start) + 2;
  let depth = 0;
  for (let i = open; i < APP_SOURCE.length; i++) {
    if (APP_SOURCE[i] === "{") depth++;
    else if (APP_SOURCE[i] === "}") {
      depth--;
      if (depth === 0) return APP_SOURCE.slice(start + 1, i + 1);
    }
  }
  throw new Error("unbalanced " + name);
}

function loadTerminalManagerReconnect({ online = true } = {}) {
  const listeners = { window: {}, document: {} };
  const fakeWindow = {
    addEventListener: (type, fn) => (listeners.window[type] ||= []).push(fn),
  };
  const fakeDocument = {
    visibilityState: "visible",
    addEventListener: (type, fn) => (listeners.document[type] ||= []).push(fn),
  };
  const fakeNavigator = { onLine: online };
  const names = ["retryConnection", "setupReconnectOnReturn", "reconnectWaitingTerminals"];
  const body = "return ({\n" + names.map(appMethodSource).join(",\n") + "\n});";
  const manager = new Function("window", "document", "navigator", body)(
    fakeWindow,
    fakeDocument,
    fakeNavigator,
  );
  const calls = [];
  const socket = (id, { gaveUp = false } = {}) => ({
    hasGivenUp: () => gaveUp,
    retry: () => calls.push(`retry:${id}`),
    reconnectNow: () => calls.push(`now:${id}`),
  });
  manager.terminals = new Map([
    ["a", { ws: socket("a", { gaveUp: true }) }],
    ["b", { ws: socket("b", { gaveUp: true }) }],
    ["c", { ws: socket("c") }],
    ["d", { ws: socket("d", { gaveUp: true }), disposed: true }],
  ]);
  const fire = (target, type) => (listeners[target][type] || []).forEach((fn) => fn());
  return { manager, calls, fire, fakeDocument, fakeNavigator };
}

test("app.js: the browser online again, or the page visible again, asks every terminal to try now", () => {
  const page = loadTerminalManagerReconnect();
  page.manager.setupReconnectOnReturn();
  page.fire("window", "online");
  expect(page.calls).toEqual(["now:a", "now:b", "now:c"]);

  page.calls.length = 0;
  page.fakeDocument.visibilityState = "hidden";
  page.fire("document", "visibilitychange");
  expect(page.calls).toEqual([]);
  page.fakeDocument.visibilityState = "visible";
  page.fire("document", "visibilitychange");
  expect(page.calls).toEqual(["now:a", "now:b", "now:c"]);

  // Still offline: the page waits for the "online" event.
  page.calls.length = 0;
  page.fakeNavigator.onLine = false;
  page.fire("document", "visibilitychange");
  expect(page.calls).toEqual([]);
});

test("app.js: one Retry reconnects the terminal in view and every other terminal that gave up", () => {
  const page = loadTerminalManagerReconnect();
  page.manager.retryConnection("a");
  expect(page.calls).toEqual(["retry:a", "retry:b"]);
});

// --- Look slice 15: the reconnecting chip names the attempt ----------------
import { nextReconnectChip } from "./reconnect-classify";

test("the reconnecting chip names the attempt and fades once per later try", () => {
  const first = nextReconnectChip(null, { status: "reconnecting", attempt: 1, maxRetries: 10 });
  expect(first).toEqual({ attempt: 1, maxRetries: 10, label: "Reconnecting · attempt 1 of 10", fade: "" });
  const second = nextReconnectChip(first, { status: "reconnecting", attempt: 2, maxRetries: 10 });
  expect(second).toEqual({ attempt: 2, maxRetries: 10, label: "Reconnecting · attempt 2 of 10", fade: "a" });
  const third = nextReconnectChip(second, { status: "reconnecting", attempt: 3, maxRetries: 10 });
  expect(third.fade).toBe("b");
  expect(nextReconnectChip(third, { status: "reconnecting", attempt: 4, maxRetries: 10 }).fade).toBe("a");
  // Without the most tries known, the label still names the attempt.
  expect(nextReconnectChip(null, { status: "reconnecting", attempt: 2 }).label).toBe("Reconnecting · attempt 2");
});

test("the chip keeps its words while a new socket replays, and clears when the socket is back or gave up", () => {
  const shown = nextReconnectChip(null, { status: "reconnecting", attempt: 3, maxRetries: 10 });
  // A reconnecting status without a number (the replay after the socket
  // opened) keeps what the chip shows.
  expect(nextReconnectChip(shown, { status: "reconnecting" })).toBe(shown);
  expect(nextReconnectChip(null, { status: "reconnecting" })).toBe(null);
  for (const status of ["connected", "connecting", "failed", "dead", "reconnect_prompt", "exited"]) {
    expect({ status, chip: nextReconnectChip(shown, { status }) }).toEqual({ status, chip: null });
  }
});

test("app.js shows the chip's words on the tile and leaves the reconnect logic alone", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const status = app.slice(app.indexOf("  handleStatusChange(id, status, extra) {"), app.indexOf("    this.updateOverlay(id, effectiveStatus, extra);"));
  expect(status).toContain("nextReconnectChip?.(t.reconnectChip || null, {");
  const pane = app.slice(app.indexOf("  updatePaneControls() {"), app.indexOf("  groupWithPrevious() {"));
  expect(pane).toContain("tile.element.dataset.reconnectLabel = chip.label;");
  expect(pane).toContain("tile.element.dataset.reconnectFade = chip.fade;");
  // The socket class never reads it.
  const socket = app.slice(app.indexOf("class ReconnectingWebSocket {"), app.indexOf("  async classifyReconnect() {"));
  expect(socket).not.toContain("reconnectChip");
});


// --- Look polish B: the reconnect overlay names only true seconds, and draws
// the Offline shape instead of an emoji ------------------------------------
import { reconnectSecondsLeft } from "./reconnect-classify";

test("reconnectSecondsLeft counts a longer wait down in whole seconds and names none for a short one", () => {
  // The restart's half-second tries and the first one-second wait: no number.
  expect(reconnectSecondsLeft({ delayMs: 0 })).toBe(0);
  expect(reconnectSecondsLeft({ delayMs: 500 })).toBe(0);
  expect(reconnectSecondsLeft({ delayMs: 1000 })).toBe(0);
  expect(reconnectSecondsLeft({})).toBe(0);
  // A four-second wait, asked once a second (a timer may fire a little early or late).
  expect([0, 995, 1000, 2010, 2990, 3950, 4000, 5000].map((elapsedMs) => reconnectSecondsLeft({ delayMs: 4000, elapsedMs }))).toEqual([4, 3, 3, 2, 1, 0, 0, 0]);
  expect(reconnectSecondsLeft({ delayMs: 2000 })).toBe(2);
  expect(reconnectSecondsLeft({ delayMs: 30000, elapsedMs: 29000 })).toBe(1);
});

function loadOverlayPage() {
  const el = () => ({ textContent: "", dataset: {}, innerHTML: "", onclick: null });
  const parts = { ".overlay-icon": el(), ".overlay-message": el(), ".overlay-actions": el() };
  const classes = new Set(["hidden"]);
  const overlay = {
    querySelector: (selector) => parts[selector],
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
  };
  const clock = { now: 0 };
  const timers = new Map();
  let nextTimer = 1;
  const fakeSetInterval = (fn, ms) => {
    const id = nextTimer++;
    timers.set(id, { fn, ms });
    return id;
  };
  const fakeClearInterval = (id) => timers.delete(id);
  const fakeWindow = { ReconnectClassify: ReconnectClassifyModule };
  const body = "return ({\n" + appMethodSource("updateOverlay") + "\n});";
  const page = new Function("window", "setInterval", "clearInterval", "Date", body)(
    fakeWindow,
    fakeSetInterval,
    fakeClearInterval,
    { now: () => clock.now },
  );
  const terminal = { overlay };
  page.terminals = new Map([["t", terminal]]);
  // Moves the clock on by one second and runs the countdown timer.
  const tick = () => {
    clock.now += 1000;
    for (const { fn } of [...timers.values()]) fn();
  };
  return { page, parts, classes, timers, tick, terminal };
}

test("app.js: the reconnect overlay draws the Offline shape, and its seconds count down or are not named", () => {
  const { page, parts, classes, timers, tick } = loadOverlayPage();
  // A server restart: quick half-second tries, attempt 1 of 10.
  page.updateOverlay("t", "reconnecting", { attempt: 1, maxRetries: 10, delay: 500, restarting: true });
  expect(classes.has("hidden")).toBe(false);
  expect(parts[".overlay-icon"].textContent).toBe("");
  expect(parts[".overlay-icon"].dataset.mark).toBe("offline");
  expect(parts[".overlay-message"].textContent).toBe("Reconnecting... (attempt 1/10)");
  expect(timers.size).toBe(0);
  // The first one-second wait names no number either.
  page.updateOverlay("t", "reconnecting", { attempt: 1, maxRetries: 10, delay: 1000 });
  expect(parts[".overlay-message"].textContent).toBe("Reconnecting... (attempt 1/10)");
  // A four-second wait counts down once a second and then names the attempt only.
  page.updateOverlay("t", "reconnecting", { attempt: 3, maxRetries: 10, delay: 4000 });
  const seen = [parts[".overlay-message"].textContent];
  for (let i = 0; i < 5; i++) {
    tick();
    seen.push(parts[".overlay-message"].textContent);
  }
  expect(seen).toEqual([
    "Reconnecting... (attempt 3/10, next try in 4s)",
    "Reconnecting... (attempt 3/10, next try in 3s)",
    "Reconnecting... (attempt 3/10, next try in 2s)",
    "Reconnecting... (attempt 3/10, next try in 1s)",
    "Reconnecting... (attempt 3/10)",
    "Reconnecting... (attempt 3/10)",
  ]);
  expect(timers.size).toBe(0);
});

test("app.js: waiting for the person to reconnect shows the Offline shape too; other overlays keep their icons", () => {
  const { page, parts, classes } = loadOverlayPage();
  page.updateOverlay("t", "reconnect_prompt");
  expect(parts[".overlay-icon"].dataset.mark).toBe("offline");
  expect(parts[".overlay-icon"].textContent).toBe("");
  page.updateOverlay("t", "taken_over", {});
  expect(parts[".overlay-icon"].dataset.mark).toBeUndefined();
  expect(parts[".overlay-icon"].textContent).toBe("📱");
  expect(parts[".overlay-message"].textContent).toBe("Session resumed on another device");
  page.updateOverlay("t", "connected");
  expect(classes.has("hidden")).toBe(true);
});

// Sign-in in front of DeckTerm
// (docs/plans/2026-12-22-edge-signin-ended-design.md). After that sign-in has
// ended, Cloudflare Access answers the catalog probe with 401 (the page's
// /api/ requests carry X-Requested-With), and the terminal says "Your sign-in
// has ended" instead of the setup overlay of a locked server.
import * as AccessDeniedForSockets from "./access-denied";
import { answeredByAccess as answeredByAccessForSockets } from "./api-client.js";

test("a catalog 401 is an ended sign-in only when the caller says so; nothing else ever is", () => {
  const refused = { catalogOk: false, terminalInCatalog: false, bootstrapped: null };
  expect(classifyReconnectFailure({ ...refused, catalogStatus: 401, signInEnded: true })).toBe("signin");
  expect(classifyReconnectFailure({ ...refused, catalogStatus: 401, signInEnded: false })).toBe("blocked");
  expect(classifyReconnectFailure({ ...refused, catalogStatus: 401 })).toBe("blocked");
  expect(classifyReconnectFailure({ ...refused, catalogStatus: 403, signInEnded: true })).toBe("blocked");
  expect(classifyReconnectFailure({ ...refused, catalogStatus: 0, signInEnded: true })).toBe("retry");
  expect(classifyReconnectFailure({ ...refused, catalogStatus: 503, signInEnded: true })).toBe("retry");
  expect(
    classifyReconnectFailure({
      catalogOk: true,
      catalogStatus: 200,
      terminalInCatalog: true,
      bootstrapped: true,
      signInEnded: true,
    }),
  ).toBe("retry");
});

const accessCatalogAnswer = () =>
  new Response("<html><body>401 Unauthorized</body></html>", {
    status: 401,
    headers: {
      "Content-Type": "text/html; charset=UTF-8",
      "WWW-Authenticate":
        'Cloudflare-Access resource_metadata="https://deckterm.example.test/.well-known/cloudflare-access-protected-resource/api/terminals"',
    },
  });
const plainCatalogAnswer = () => new Response("Unauthorized", { status: 401 });

function edgeSeries({ catalog, edgeSignIn = false, withPageRules = true }) {
  const asked = [];
  const fetchStub = async (url, init = {}) => {
    asked.push(`${init.method || "GET"} ${url}`);
    // The refusal check is not an /api/ request: once the sign-in has ended,
    // Access answers it with a redirect to another host, which a fetch
    // reports as a network failure.
    if (String(url).startsWith("/ws/terminals/")) {
      throw new TypeError("redirected to another origin");
    }
    if (String(url) === "/api/terminals") return catalog();
    return new Response("{}", { status: 200 });
  };
  const { Rws, Socket } = loadReconnectingWebSocket(
    fetchStub,
    withPageRules
      ? {
          AccessDenied: AccessDeniedForSockets,
          ApiClient: { answeredByAccess: answeredByAccessForSockets },
        }
      : {},
  );
  const statuses = [];
  const rws = new Rws("ws://h/ws/terminals/t1?clientId=c", "t1", {
    onMessage: () => {},
    onStatusChange: (status) => statuses.push(status),
    isCompanySignIn: () => false,
    isEdgeSignIn: () => edgeSignIn,
  });
  rws.startHeartbeat = () => {};
  rws.baseDelay = 1;
  rws.maxDelay = 2;
  return { rws, Socket, statuses, asked };
}

test("app.js: a catalog 401 that Cloudflare Access wrote stops the terminal with the sign-in ended, in every mode", async () => {
  for (const edgeSignIn of [false, true]) {
    const run = edgeSeries({ catalog: accessCatalogAnswer, edgeSignIn });
    await failConnects(run.Socket, 3);
    expect(run.asked).toContain("GET /api/terminals");
    expect(run.statuses.at(-1)).toBe("signin_required");
    expect(run.statuses).not.toContain("setup_required");
    // Stopped for good: no timer, no further socket, and coming back online
    // does not start it again.
    const sockets = run.Socket.made.length;
    expect(run.rws.reconnectTimer).toBe(null);
    run.rws.reconnectNow();
    await Bun.sleep(30);
    expect(run.Socket.made.length).toBe(sockets);
    run.rws.close();
  }
});

test("app.js: where the person signed in at the edge, any catalog 401 stops the terminal the same way", async () => {
  const run = edgeSeries({ catalog: plainCatalogAnswer, edgeSignIn: true });
  await failConnects(run.Socket, 3);
  expect(run.statuses.at(-1)).toBe("signin_required");
  expect(run.rws.reconnectTimer).toBe(null);
  run.rws.close();
});

test("app.js: elsewhere a plain catalog 401 keeps the overlay of a locked server", async () => {
  const run = edgeSeries({ catalog: plainCatalogAnswer, edgeSignIn: false });
  await failConnects(run.Socket, 3);
  expect(run.statuses.at(-1)).toBe("setup_required");
  expect(run.statuses).not.toContain("signin_required");
  run.rws.close();
  // A page without the two rule modules (an older cached file) behaves as
  // before as well.
  const older = edgeSeries({
    catalog: accessCatalogAnswer,
    edgeSignIn: true,
    withPageRules: false,
  });
  await failConnects(older.Socket, 3);
  expect(older.statuses.at(-1)).toBe("setup_required");
  older.rws.close();
});

test("app.js: a terminal that is still connected is not touched by the page's notice", async () => {
  const run = edgeSeries({ catalog: accessCatalogAnswer, edgeSignIn: true });
  run.Socket.made[0].open();
  await Bun.sleep(10);
  // The page learned that the sign-in ended (a poll got the 401); the open
  // socket is asked nothing and stays as it is.
  expect(run.asked).toEqual([]);
  expect(run.statuses).not.toContain("signin_required");
  expect(run.Socket.made).toHaveLength(1);
  expect(run.Socket.made[0].readyState).toBe(run.Socket.OPEN);
  run.rws.close();
});
