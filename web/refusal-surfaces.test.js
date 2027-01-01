import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import AccessDenied from "./access-denied";
import ImageUpload from "./image-upload.js";

// M8 (audit 2026-12-11, part c): the refusals the page meets outside its
// own modules (app.js: pasting an image, the Tasks requests, the Sessions
// list, opening an operator, the Git status line) go through
// web/access-denied.js, so a person reads a plain sentence and never a code.
// Like the other app.js tests, the methods are read out of app.js and run
// against stand-ins for fetch, the page and the toast.

const APP = readFileSync(join(import.meta.dir, "app.js"), "utf8");

// The source of one class method of app.js ("  async name(...) {...}").
// `from`: where its class begins, for a name that several classes have.
function methodSource(name, from = 0) {
  const start = from + APP.slice(from).search(new RegExp("\\n  (async )?" + name + "\\("));
  if (start < from) throw new Error("no method " + name);
  const open = APP.indexOf(") {\n", start) + 2;
  let depth = 0;
  for (let i = open; i < APP.length; i++) {
    if (APP[i] === "{") depth++;
    else if (APP[i] === "}") {
      depth--;
      if (depth === 0) return APP.slice(start + 1, i + 1);
    }
  }
  throw new Error("unbalanced " + name);
}

function buildMethods(names, globals, from = 0) {
  const keys = Object.keys(globals);
  const body = "return ({\n" + names.map((name) => methodSource(name, from)).join(",\n") + "\n});";
  return new Function(...keys, body)(...keys.map((k) => globals[k]));
}

function jsonAnswer(status, body) {
  return { ok: status < 400, status, json: async () => body };
}

const pageWindow = { AccessDenied };

test("a refused Tasks request shows the refusal sentence in the task status line", async () => {
  const fetchStub = async () =>
    jsonAnswer(409, {
      error: "Tasks are available only to the account that set up this server for now.",
      reason: "tasks_identity_mismatch",
    });
  const methods = buildMethods(["fetchTaskJson"], { fetch: fetchStub, window: pageWindow });
  await expect(methods.fetchTaskJson("/api/tasks/1/start", {})).rejects.toThrow(
    "Tasks are available only to the account that set up this server for now.",
  );
  const disabled = buildMethods(["fetchTaskJson"], {
    fetch: async () => jsonAnswer(403, { error: "DeckTerm account disabled", reason: "user_disabled" }),
    window: pageWindow,
  });
  await expect(disabled.fetchTaskJson("/api/tasks", {})).rejects.toThrow(/turned off/);
  const busy = buildMethods(["fetchTaskJson"], {
    fetch: async () => jsonAnswer(429, { error: "Rate limit exceeded. Try again later." }),
    window: pageWindow,
  });
  await expect(busy.fetchTaskJson("/api/tasks/1/start", {})).rejects.toThrow(/Wait a minute/);
});

// The page's shared image upload (web/image-upload.js), answering with `answer`.
function imageUploadWindow(answer, calls = []) {
  return {
    AccessDenied,
    ImageUpload: {
      ...ImageUpload,
      uploadImage: (blob, options) =>
        ImageUpload.uploadImage(blob, {
          refusalText: AccessDenied.refusalText,
          isOnline: () => true,
          ...options,
          fetchImpl: async (url, init) => {
            calls.push({ url, init });
            return answer;
          },
        }),
    },
  };
}

test("a refused image paste says why: the home folder, a sign-in that ended", async () => {
  const toasts = [];
  const run = async (answer) => {
    toasts.length = 0;
    const methods = buildMethods(["handleImagePaste"], {
      fetch: async () => {
        throw new Error("the paste must use the shared upload");
      },
      window: imageUploadWindow(answer),
      FormData,
      console: { error() {} },
    });
    methods.showToast = (text, kind) => toasts.push({ text, kind });
    methods.executePaste = () => {
      throw new Error("must not paste");
    };
    await methods.handleImagePaste(new Blob(["x"]), null);
    return toasts.at(-1);
  };
  const home = await run(
    jsonAnswer(403, {
      error: "No home folder to paste into",
      reason: "clipboard_home_not_root",
      surface: "clipboard",
    }),
  );
  expect(home.kind).toBe("error");
  expect(home.text).toContain("Your home folder is not one of the folders you were given");
  expect(home.text).toContain("Settings, Users");
  // A 401 can come as plain text: still a sentence, not a JSON error.
  const signedOut = await run({
    ok: false,
    status: 401,
    json: async () => {
      throw new SyntaxError("Unexpected token U");
    },
  });
  expect(signedOut.text.toLowerCase()).toContain("could not sign you in");
  expect(signedOut.text).not.toContain("Unexpected token");
});

test("a pasted image goes through the shared upload and types its path and a space", async () => {
  const calls = [];
  const pasted = [];
  const methods = buildMethods(["handleImagePaste"], {
    fetch: async () => {
      throw new Error("the paste must use the shared upload");
    },
    window: imageUploadWindow(
      jsonAnswer(200, { success: true, path: "/home/a/clip-1.png", filename: "clip-1.png", size: 1 }),
      calls,
    ),
    FormData,
    console: { error() {} },
  });
  methods.showToast = () => {};
  methods.executePaste = (text) => pasted.push(text);
  await methods.handleImagePaste(new Blob(["x"], { type: "image/png" }), null);
  expect(calls.map((call) => call.url)).toEqual(["/api/clipboard/image"]);
  expect(pasted).toEqual(["/home/a/clip-1.png "]);
});

test("a refused Sessions list shows the refusal, not HTTP 403", async () => {
  const list = { innerHTML: "" };
  const methods = buildMethods(["refreshSessionsPanel"], {
    fetch: async () =>
      jsonAnswer(403, { error: "DeckTerm identity resolution conflict", reason: "identity_conflict" }),
    window: pageWindow,
    document: { getElementById: (id) => (id === "sessions-list" ? list : null) },
  });
  methods.fetchOperatorCatalog = async () => [];
  methods.escapeHtml = (text) => String(text);
  methods.clientInstanceId = "c1";
  expect(await methods.refreshSessionsPanel()).toBe("error");
  expect(list.innerHTML).toContain("more than one account that could be yours");
  expect(list.innerHTML).not.toContain("HTTP 403");
});

test("the Sessions list shows a refusal that explains itself as that sentence alone; any other failure keeps its prefix", () =>
  withFreshFlag(async () => {
    const shown = async (answer) => {
      const list = { innerHTML: "" };
      const page = buildMethods(["refreshSessionsPanel"], {
        fetch: answer,
        window: pageWindow,
        document: { getElementById: (id) => (id === "sessions-list" ? list : null) },
      });
      page.fetchOperatorCatalog = async () => [];
      page.escapeHtml = (text) => String(text);
      expect(await page.refreshSessionsPanel()).toBe("error");
      return list.innerHTML.replace(/<[^>]*>/g, "");
    };
    expect(await shown(async () => jsonAnswer(403, USER_DISABLED))).toBe(OFF_SENTENCE);
    const conflict = { error: "DeckTerm identity resolution conflict", reason: "identity_conflict" };
    expect(await shown(async () => jsonAnswer(403, conflict))).toBe(
      AccessDenied.describeAccessDenied(conflict, { status: 403 }).text,
    );
    expect(await shown(async () => jsonAnswer(500, { error: "The disk is full" }))).toBe(
      "Failed to load sessions: The disk is full",
    );
    expect(
      await shown(async () => {
        throw new TypeError("network down");
      }),
    ).toBe("Failed to load sessions: network down");
    AccessDenied.setCallerAccountOff(true);
    expect(await shown(async () => jsonAnswer(200, []))).toBe(OFF_SENTENCE);
  }));

test("opening an operator and the Git status line use the shared sentences", () => {
  // Opening an operator: every refusal, not only the isolation ones.
  const operator = methodSource("openOperatorView");
  expect(operator).toContain("window.AccessDenied?.refusalText?.(body");
  expect(operator).not.toMatch(/\/\^os_isolation_\//);
  // The IDE source-control view shows state.error as it is: the formatted
  // sentence, never the server's bare words.
  const status = methodSource("renderStatusFailure");
  expect(status).toMatch(/this\.state\.error = notRepository\s*\?\s*statusData\.error\s*:\s*formatGitError\(/);
});

// A person whose account is turned off (Access and tunnel sign-in modes): one
// card when no terminal is open, one lasting notice when some are, and the
// page asks the server nothing more on its own. Only the status answer
// (auth.user.disabled) decides that; a refused request makes the page read it.
import TaskSignals from "./task-signals.js";
import WorkspaceLauncher from "./workspace-launcher.js";
import * as ReconnectClassify from "./reconnect-classify";
import PageTitle from "./page-title.js";

const OFF_SENTENCE = AccessDenied.describeAccessDenied({ reason: "user_disabled" }).text;
const USER_DISABLED = { error: "DeckTerm account disabled", reason: "user_disabled" };

const personStatus = ({ disabled = true, source = "cloudflare_access" } = {}) => ({
  auth: { actor: { id: "sub-42", source }, user: { id: "u1", role: "member", disabled } },
  bootstrap: { bootstrapped: true, mode: "complete" },
  runtime: {},
  roots: [],
});

// Runs with the account flag as it is after a page load, and leaves it so. What
// a status answer said about Setup is taken back too: other test files run in
// the same process.
async function withFreshFlag(run) {
  AccessDenied.setCallerAccountOff(false);
  try {
    await run();
  } finally {
    AccessDenied.setCallerAccountOff(false);
    AccessDenied.clearCallerMaySetup();
  }
}

// The page's toast service without a document: what is on screen, by key.
function toastStandIn() {
  const shown = [];
  const visible = new Map();
  return {
    shown,
    visible,
    show(options) {
      shown.push(options);
      visible.set(options.key, options);
      return { key: options.key };
    },
    has: (key) => visible.has(key),
    dismiss: (key) => void visible.delete(key),
  };
}

function terminalStandIn() {
  const classes = new Set(["hidden"]);
  const part = () => ({ textContent: "", dataset: {}, innerHTML: "", onclick: null });
  const parts = { ".overlay-icon": part(), ".overlay-message": part(), ".overlay-actions": part() };
  const stops = [];
  return {
    stops,
    overlayHidden: () => classes.has("hidden"),
    overlay: {
      querySelector: (selector) => parts[selector],
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
    },
    ws: { stopForAccountOff: () => stops.push("stop") },
  };
}

// The part of the page that learns of the account and says so.
function accountPage({ terminals = [], answers = [], companySignIn = false, extras = {}, globals = {} } = {}) {
  const asked = [];
  const focused = [];
  const documentTitle = { title: "DeckTerm" };
  const body = { dataset: {} };
  // Further elements of the page, by id.
  const nodes = { "launcher-reload": { focus: () => focused.push("launcher-reload") } };
  // The page's two New buttons: the toolbar's and the Sessions list's.
  const newButtons = Object.fromEntries(
    ["new-terminal", "sessions-new-btn"].map((id) => [
      id,
      {
        disabled: false,
        attributes: {},
        setAttribute(name, value) {
          this.attributes[name] = value;
        },
      },
    ]),
  );
  const cards = [];
  const toasts = toastStandIn();
  const root = {
    hidden: false,
    toggleAttribute() {},
    contains: () => false,
    querySelector: () => null,
  };
  const page = buildMethods(
    [
      "noteAccountRefused",
      "loadSetupStatus",
      "noteSetupAccess",
      "showAccountDisabled",
      "stopForDisabledAccount",
      "syncNewTerminalButtons",
      "explainAccountOff",
      "closeOpenSettings",
      "createTerminal",
      "setBootstrapPending",
      "syncWorkspaceLauncher",
      "refreshWorkspaceLauncher",
      "planLauncherSetup",
      "showRefusalNotice",
      "updateOverlay",
      "notify",
      "syncPageTitle",
      "updateAppBadge",
    ],
    {
      navigator: {},
      ...globals,
      window: { AccessDenied, WorkspaceLauncher, ReconnectClassify, PageTitle, ToastService: toasts, ...extras },
      document: Object.assign(documentTitle, {
        body,
        activeElement: null,
        getElementById: (id) => (id === "workspace-launcher" ? root : (newButtons[id] ?? nodes[id] ?? null)),
      }),
      console: { error() {} },
      fetch: async (url) => {
        asked.push(String(url));
        const next = answers.length > 1 ? answers.shift() : answers[0];
        return typeof next === "function" ? next() : jsonAnswer(200, next);
      },
    },
  );
  for (const name of ["noteCompanySignIn", "noteEdgeSignIn", "noteInstanceName", "noteUnavailableSurfaces"]) {
    page[name] = () => {};
  }
  page.container = {};
  page.companySignIn = companySignIn;
  page.bootstrapPending = false;
  page.setupStatus = null;
  page.terminals = new Map(terminals.map((terminal, index) => ["t" + (index + 1), terminal]));
  page.renderWorkspaceLauncher = () => cards.push(page.planLauncherSetup()?.kind ?? "launcher");
  page.waitForBootstrap = async () => {};
  page.waitForFontMetrics = async () => {};
  page.getCurrentDirectoryValue = () => "/x";
  page.estimateInitialTerminalSize = () => ({ cols: 80, rows: 24 });
  page.isIdeModeActive = () => false;
  page.closeSettings = async () => {};
  return { page, asked, cards, toasts, newButtons, focused, body, nodes, title: () => documentTitle.title };
}

test("with terminals open, a turned-off account gives one lasting notice, however many requests are refused", () =>
  withFreshFlag(async () => {
    const terminals = [terminalStandIn(), terminalStandIn()];
    const { page, asked, toasts } = accountPage({ terminals, answers: [personStatus()] });
    // A refused request of the person has put its own toast up already.
    page.showRefusalNotice({ key: "dir-picker", title: "Couldn't open that folder", status: 403, payload: USER_DISABLED });
    expect([...toasts.visible.keys()]).toEqual(["refusal:user_disabled"]);

    await Promise.all([page.noteAccountRefused(), page.noteAccountRefused(), page.noteAccountRefused()]);
    await page.noteAccountRefused();
    // The status was read once, and one notice is on screen.
    expect(asked).toEqual(["/api/foundation/status"]);
    expect(AccessDenied.callerAccountOff()).toBe(true);
    expect([...toasts.visible.keys()]).toEqual(["account-off"]);
    const notice = toasts.visible.get("account-off");
    expect(notice.title).toBe("You cannot use DeckTerm right now");
    expect(notice.body).toBe(OFF_SENTENCE);
    expect(notice.timeoutMs).toBe(0);
    expect(notice.dismissible).toBe(false);
    expect(notice.actions.map((action) => action.label)).toEqual(["Reload page"]);
    for (const terminal of terminals) {
      expect(terminal.stops).toEqual(["stop"]);
      // Nothing lies over the last output.
      expect(terminal.overlayHidden()).toBe(true);
    }

    // What the person asks for from now on is explained by the same notice.
    page.showRefusalNotice({ key: "terminal-create", title: "Couldn't open a terminal", status: 403, payload: USER_DISABLED });
    expect(toasts.shown.filter((toast) => toast.key === "account-off")).toHaveLength(1);
    expect([...toasts.visible.keys()]).toEqual(["account-off"]);
  }));

test("with no terminal open, a turned-off account gives the card, and the card asks nothing", () =>
  withFreshFlag(async () => {
    const { page, asked, cards, toasts } = accountPage({ answers: [personStatus()] });
    page.workspaceLauncherVisible = true;
    await page.noteAccountRefused();
    await Bun.sleep(0);
    expect(cards.length).toBeGreaterThan(0);
    expect(new Set(cards)).toEqual(new Set(["account-off"]));
    expect(asked).toEqual(["/api/foundation/status"]);
    expect(toasts.shown).toEqual([]);
  }));

test("the card takes the notice's place once the last terminal is closed", () =>
  withFreshFlag(async () => {
    const { page, cards, toasts } = accountPage({ terminals: [terminalStandIn()], answers: [personStatus()] });
    await page.noteAccountRefused();
    expect(toasts.has("account-off")).toBe(true);
    page.terminals.clear();
    page.syncWorkspaceLauncher();
    expect(cards.at(-1)).toBe("account-off");
    expect(toasts.has("account-off")).toBe(false);
  }));

test("a status read without an end is given up: the terminal goes on as with an unknown answer, and a later close asks again", () =>
  withFreshFlag(async () => {
    const limits = [];
    const asked = [];
    let end = "no answer";
    const page = buildMethods(["noteAccountRefused", "loadSetupStatus"], {
      window: { AccessDenied },
      AbortSignal: {
        timeout(ms) {
          const limit = new AbortController();
          limits.push({ ms, pass: () => limit.abort(new DOMException("too late", "TimeoutError")) });
          return limit.signal;
        },
      },
      fetch: async (url, { signal } = {}) => {
        asked.push(url);
        const never = () =>
          new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
        return end === "no answer" ? never() : { ok: true, status: 200, json: never };
      },
    });
    for (end of ["no answer", "no end of the answer"]) {
      asked.length = limits.length = 0;
      let wentOn = 0;
      // Two terminals that close together share one read.
      const closes = [page.noteAccountRefused(), page.noteAccountRefused()].map((close) => close.then(() => wentOn++));
      await Bun.sleep(1);
      expect([asked, limits.map(({ ms }) => ms), wentOn]).toEqual([["/api/foundation/status"], [8000], 0]);
      limits[0].pass();
      await Promise.race([Promise.all(closes), Bun.sleep(200)]);
      expect([end, wentOn, AccessDenied.callerAccountOff()]).toEqual([end, 2, false]);
      void page.noteAccountRefused();
      expect(asked).toHaveLength(2);
      limits[1].pass();
      await Bun.sleep(1);
    }
  }));

test("a refused request alone closes nothing: the status answer decides", () =>
  withFreshFlag(async () => {
    const failing = () => {
      throw new TypeError("network down");
    };
    for (const answer of [personStatus({ disabled: false }), () => jsonAnswer(503, {}), failing]) {
      const terminal = terminalStandIn();
      const { page, asked, toasts } = accountPage({ terminals: [terminal], answers: [answer] });
      await page.noteAccountRefused();
      expect(asked).toEqual(["/api/foundation/status"]);
      expect(AccessDenied.callerAccountOff()).toBe(false);
      expect(terminal.stops).toEqual([]);
      expect(toasts.shown).toEqual([]);
    }
    // A later refusal asks again, and then the answer counts.
    const terminal = terminalStandIn();
    const later = accountPage({
      terminals: [terminal],
      answers: [personStatus({ disabled: false }), personStatus()],
    });
    await later.page.noteAccountRefused();
    expect(terminal.stops).toEqual([]);
    await later.page.noteAccountRefused();
    expect(terminal.stops).toEqual(["stop"]);
    expect(later.toasts.has("account-off")).toBe(true);
  }));

test("company sign-in keeps its own way: no status read, no card, no notice", () =>
  withFreshFlag(async () => {
    const terminal = terminalStandIn();
    const { page, asked, toasts } = accountPage({
      terminals: [terminal],
      companySignIn: true,
      answers: [personStatus({ source: "oidc" })],
    });
    await page.noteAccountRefused();
    expect(asked).toEqual([]);
    await page.loadSetupStatus();
    expect(AccessDenied.callerAccountOff()).toBe(false);
    expect(page.planLauncherSetup()).toBe(null);
    expect(terminal.stops).toEqual([]);
    expect(toasts.shown).toEqual([]);
  }));

test("a page that loads for a turned-off account waits for its terminals, then shows the notice or the card", () =>
  withFreshFlag(async () => {
    const terminal = terminalStandIn();
    const some = accountPage({ answers: [personStatus()] });
    some.page.setBootstrapPending(true);
    await some.page.loadSetupStatus();
    expect(some.toasts.shown).toEqual([]);
    expect(some.cards).toEqual([]);
    // A terminal that was on its way when the status arrived is stopped too.
    some.page.terminals.set("t1", terminal);
    some.page.setBootstrapPending(false);
    expect(terminal.stops.length).toBeGreaterThan(0);
    expect(some.toasts.has("account-off")).toBe(true);

    AccessDenied.setCallerAccountOff(false);
    const none = accountPage({ answers: [personStatus()] });
    none.page.setBootstrapPending(true);
    await none.page.loadSetupStatus();
    none.page.setBootstrapPending(false);
    expect(none.cards.at(-1)).toBe("account-off");
    expect(none.toasts.shown).toEqual([]);
  }));

test("the GPU group asks nothing while the account is turned off, and goes as after a refusal", () =>
  withFreshFlag(async () => {
    const { createSummaryPoll } = require("./host-monitor.js");
    const from = APP.indexOf("function startHostMonitorStrip(");
    const asked = [];
    const ended = [];
    let poll;
    new Function("window", "document", "fetch", APP.slice(from, APP.indexOf("\n}\n", from) + 2) + "startHostMonitorStrip(null);")(
      {
        AccessDenied,
        HostMonitor: {
          createChipLinks: () => ({}),
          createHostMonitorStrip: (options) =>
            (poll = createSummaryPoll({ ...options, setTimer() {}, clearTimer() {}, onEnd: (answer) => ended.push(answer) })),
        },
      },
      { getElementById: (id) => (id === "host-gpu-stats" ? {} : null), addEventListener() {} },
      async (url) => {
        asked.push(url);
        return jsonAnswer(200, { enabled: true });
      },
    );
    await Bun.sleep(1);
    expect([asked, ended]).toEqual([["/api/host/summary"], []]);
    AccessDenied.setCallerAccountOff(true);
    poll.refresh();
    await Bun.sleep(1);
    expect([asked, ended]).toEqual([["/api/host/summary"], [null]]);
  }));

test("the open Monitor asks nothing while the account is turned off, and gets the refusal the server would give", () =>
  withFreshFlag(async () => {
    const from = APP.indexOf("async function hostMonitorFetch(");
    expect(from).toBeGreaterThan(0);
    const window = { AccessDenied, HostMonitorView: { createHostMonitorView: (options) => options } };
    const asked = [];
    const fetch = async (url) => {
      asked.push(url);
      return jsonAnswer(200, {});
    };
    const hostMonitorFetch = new Function(
      "window",
      "fetch",
      APP.slice(from, APP.indexOf("\n}\n", from) + 2) + "return hostMonitorFetch;",
    )(window, fetch);
    const page = buildMethods(["createMonitorView"], {
      window,
      fetch,
      hostMonitorFetch,
      hostMonitorSignal: () => undefined,
      document: {},
    });
    const view = page.createMonitorView({});
    const requests = {
      fetchSummary: [],
      fetchHistory: [["host.cpu"], 300],
      fetchHistorySpan: [["host.cpu"], 1, 2],
      fetchRuns: [300],
      fetchRun: ["r1"],
      fetchReads: [],
      fetchReadsWindow: [1, 2],
      fetchEvents: [300],
      fetchEnergy: [[1, 2], [0]],
      fetchServices: [],
      fetchService: ["web"],
      postServicePreview: ["web"],
      postServiceAct: [{ name: "web", verb: "restart", preview: "p1" }],
      postQuiet: [true],
    };
    // Every request the view is given is in the list above.
    expect(Object.keys(view).filter((name) => /^(fetch|post)/.test(name)).sort()).toEqual(Object.keys(requests).sort());
    for (const [name, args] of Object.entries(requests)) {
      for (const isOff of [false, true]) {
        AccessDenied.setCallerAccountOff(isOff);
        asked.length = 0;
        const res = await view[name](...args);
        expect([name, isOff, asked.length, res.status]).toEqual([name, isOff, isOff ? 0 : 1, isOff ? 403 : 200]);
        if (isOff) expect(await res.json()).toEqual(USER_DISABLED);
      }
    }
  }));

test("the app icon's badge goes with the count in the title while the account is turned off", () =>
  withFreshFlag(async () => {
    const badges = [];
    const navigator = {
      setAppBadge: async (count) => void badges.push(count),
      clearAppBadge: async () => void badges.push(0),
    };
    const { page } = accountPage({ terminals: [terminalStandIn()], answers: [personStatus()], globals: { navigator } });
    page.updateAppBadge(2);
    expect(badges).toEqual([2]);
    await page.noteAccountRefused();
    expect(badges).toEqual([2, 0]);
    // The lists that stay on screen are counted again.
    page.updateAppBadge(2);
    expect(badges).toEqual([2, 0]);
  }));

test("the browser tab's title counts nobody who waits while the account is turned off", () =>
  withFreshFlag(async () => {
    const { page, title } = accountPage({ terminals: [terminalStandIn()], answers: [personStatus()] });
    page.instanceName = "dev";
    page.syncPageTitle(2);
    expect(title()).toBe("(2) dev · DeckTerm");
    await page.noteAccountRefused();
    expect(title()).toBe("dev · DeckTerm");
    // The lists that stay on screen are drawn again with their old count.
    page.syncPageTitle(2);
    expect(title()).toBe("dev · DeckTerm");
  }));

test("the page start reads no refused session list and opens no terminal for a turned-off account", () =>
  withFreshFlag(async () => {
    const start = ({ list, status, onRestore = () => {} }) => {
      const log = { created: 0, restored: [], errors: [] };
      const page = buildMethods(["readTerminalList", "showTerminalListUnread", "isOpenOrOpening", "checkExistingTerminals"], {
        window: {
          AccessDenied,
          BootstrapRouting: {
            planBootstrapTerminals: ({ serverTerminals }) =>
              serverTerminals.map((t) => ({ type: "attach", terminalId: t.id })),
          },
        },
        fetch: async () => list,
        dbg() {},
        console: { error: (...args) => log.errors.push(args) },
      });
      page.terminals = new Map();
      page.sessionRegistry = { cleanup() {}, get: () => null };
      page.persistTabOrder = () => {};
      page.loadSetupStatus = async () => {
        page.setupStatus = status;
      };
      page.planLauncherSetup = () => WorkspaceLauncher.planLauncherSetup(page.setupStatus);
      page.reconnectToTerminal = async (id) => {
        log.restored.push(id);
        onRestore();
      };
      page.createTerminal = async () => {
        log.created += 1;
      };
      return { page, log };
    };
    // The list is refused and the status says why: the card, nothing else.
    const refused = start({ list: jsonAnswer(403, USER_DISABLED), status: personStatus() });
    await refused.page.checkExistingTerminals();
    expect(refused.log).toEqual({ created: 0, restored: [], errors: [] });
    // A refusal for another reason still leads to the ordinary first terminal.
    const other = start({
      list: jsonAnswer(403, { reason: "missing_capability" }),
      status: personStatus({ disabled: false }),
    });
    await other.page.checkExistingTerminals();
    expect(other.log).toEqual({ created: 1, restored: [], errors: [] });
    // The list was answered, and the status arrives while terminals are being
    // restored: no further one is opened.
    const between = start({
      list: jsonAnswer(200, [{ id: "a", cwd: "/x" }, { id: "b", cwd: "/x" }]),
      status: personStatus(),
      onRestore: () => AccessDenied.setCallerAccountOff(true),
    });
    await between.page.checkExistingTerminals();
    expect(between.log).toEqual({ created: 0, restored: ["a"], errors: [] });
  }));

test("the page start opens no new terminal when the list of terminals cannot be read, and none twice", () =>
  withFreshFlag(async () => {
    const start = ({ answers, open = [], opening = [], status = personStatus({ disabled: false }) }) => {
      const log = { asked: 0, waited: [], created: 0, restored: [], kept: [], toasts: [] };
      const page = buildMethods(["readTerminalList", "showTerminalListUnread", "isOpenOrOpening", "checkExistingTerminals"], {
        window: {
          AccessDenied,
          ToastService: { show: (toast) => log.toasts.push(toast) },
          BootstrapRouting: {
            planBootstrapTerminals: ({ serverTerminals }) =>
              serverTerminals.map((t) => ({ type: "attach", terminalId: t.id })),
          },
          location: { reload: () => (log.reloads = (log.reloads || 0) + 1) },
        },
        fetch: async () => {
          const answer = answers[Math.min(log.asked++, answers.length - 1)];
          if (answer instanceof Error) throw answer;
          return answer;
        },
        setTimeout: (fn, ms) => {
          log.waited.push(ms);
          fn();
        },
        dbg() {},
        console: { error() {} },
      });
      page.terminals = new Map(open.map((id) => [id, {}]));
      page.sessionAttachesInFlight = new Set(opening);
      page.workspaceIndex = 0;
      page.tabIndex = 0;
      page.sessionRegistry = {
        sessions: { a: { workspaceId: "ws-4", tabNum: 2 }, b: { workspaceId: "ws-2", tabNum: 5 }, c: {} },
        cleanup: (ids) => log.kept.push([...ids]),
        get: () => null,
      };
      page.persistTabOrder = () => {};
      page.loadSetupStatus = async () => void (page.setupStatus = status);
      page.planLauncherSetup = () => WorkspaceLauncher.planLauncherSetup(page.setupStatus);
      page.reconnectToTerminal = async (id) => void log.restored.push(id);
      page.createTerminal = async () => void (log.created += 1);
      return { page, log };
    };
    const list = jsonAnswer(200, [{ id: "a", cwd: "/x" }, { id: "b", cwd: "/x" }]);
    const noJson = { ok: true, status: 200, json: async () => JSON.parse("<html>") };
    const failures = [new Error("network"), jsonAnswer(502, {}), jsonAnswer(500, {}), jsonAnswer(429, {}), noJson, jsonAnswer(200, {})];
    for (const failure of failures) {
      // A short outage: the next question is answered.
      const short = start({ answers: [failure, list] });
      await short.page.checkExistingTerminals();
      expect(short.log).toMatchObject({ asked: 2, waited: [1000], created: 0, restored: ["a", "b"], toasts: [] });
      // A longer one: nothing is opened and what the page kept stays.
      const long = start({ answers: [failure] });
      await long.page.checkExistingTerminals();
      expect(long.log).toMatchObject({ asked: 3, waited: [1000, 3000], created: 0, restored: [], kept: [] });
      expect(long.log.toasts.map((t) => [t.kind, t.timeoutMs, t.actions[0].label])).toEqual([["warning", 0, "Reload page"]]);
      long.log.toasts[0].actions[0].run();
      expect(long.log.reloads).toBe(1);
      // A terminal opened now gets a tab of its own, not a saved one's.
      expect([long.page.workspaceIndex, long.page.tabIndex]).toEqual([4, 5]);
    }
    // An empty list still leads to the first terminal.
    const empty = start({ answers: [jsonAnswer(200, [])] });
    await empty.page.checkExistingTerminals();
    expect(empty.log).toMatchObject({ asked: 1, created: 1, toasts: [] });
    // While the card says that nobody could be signed in, it is enough.
    const signedOut = start({ answers: [jsonAnswer(502, {})], status: { httpStatus: 401 } });
    await signedOut.page.checkExistingTerminals();
    expect(signedOut.log).toMatchObject({ created: 0, toasts: [] });
    // Opened, or being opened, from the Sessions list while the page waited.
    const meanwhile = start({ answers: [jsonAnswer(502, {}), list], open: ["b"] });
    await meanwhile.page.checkExistingTerminals();
    expect(meanwhile.log).toMatchObject({ created: 0, restored: ["a"], kept: [["a", "b"]] });
    const onItsWay = start({ answers: [list], opening: ["a"] });
    await onItsWay.page.checkExistingTerminals();
    expect(onItsWay.log).toMatchObject({ created: 0, restored: ["b"] });
    const inUse = start({ answers: [jsonAnswer(200, [])], open: ["new"] });
    await inUse.page.checkExistingTerminals();
    expect(inUse.log).toMatchObject({ created: 0, restored: [] });
  }));

test("every poll of the page asks the server nothing while the account is turned off", () =>
  withFreshFlag(async () => {
    const asked = [];
    const listeners = [];
    const ticks = [];
    const globals = {
      window: { AccessDenied, TaskSignals, AgentOverview: { mergeSeenMaps: () => ({}), sanitizeSeenMap: (map) => map } },
      fetch: async (url) => {
        asked.push(String(url));
        return jsonAnswer(403, {});
      },
      document: {
        visibilityState: "visible",
        createElement: () => ({ addEventListener() {} }),
        addEventListener: (type, fn) => listeners.push(fn),
        getElementById: () => null,
      },
      navigator: { onLine: true },
      setInterval: (fn) => ticks.push(fn),
      dbg() {},
    };
    const page = buildMethods(
      [
        "fetchStats",
        "refreshTerminalTelemetry",
        "initTaskSignalBadge",
        "isAutoFetchEligible",
        "runAutoFetch",
        "refreshAttentionSeenFromServer",
        "saveAttentionSeenMap",
      ],
      globals,
    );
    page.fetchOperatorCatalog = async () => void asked.push("/api/operators");
    page.telemetryScheduler = { refreshDone() {} };
    page.connectionStatus = { parentElement: { insertBefore() {} } };
    page.isTaskSurfaceOpen = () => true;
    page.getCurrentDirectoryValue = () => "/x";
    page.autoFetchBlockedCwds = new Set();
    page.getAttentionSeenMap = () => ({});
    page.updateTabGroups = () => {};
    page.renderAgentsOverview = () => {};
    page.settingsStore = {
      refresh: async () => void asked.push("/api/settings"),
      set: () => void asked.push("PUT /api/settings"),
    };

    const askAll = async () => {
      asked.length = 0;
      page.taskSignalFetchedAt = null;
      await page.fetchStats();
      await page.refreshTerminalTelemetry();
      for (const fn of [...ticks, ...listeners]) {
        page.taskSignalFetchedAt = null;
        fn();
      }
      await page.runAutoFetch().catch(() => {});
      page.autoFetchBlockedCwds.clear();
      await page.refreshAttentionSeenFromServer();
      // Showing the page again can mark the session in view as seen.
      page.saveAttentionSeenMap();
      await Bun.sleep(0);
      return [...new Set(asked)].sort();
    };
    page.initTaskSignalBadge();
    expect(await askAll()).toEqual([
      "/api/git/fetch",
      "/api/operators",
      "/api/settings",
      "/api/stats",
      "/api/tasks",
      "/api/terminals",
      "PUT /api/settings",
    ]);
    AccessDenied.setCallerAccountOff(true);
    expect(await askAll()).toEqual([]);
    expect(page.isAutoFetchEligible()).toBe(false);
  }));

// The real ReconnectingWebSocket of app.js over a stand-in socket.
function loadReconnectingWebSocket() {
  const start = APP.indexOf("class ReconnectingWebSocket {");
  const source = APP.slice(start, APP.indexOf("\nclass ", start + 1));
  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static made = [];
    constructor() {
      this.readyState = Socket.CONNECTING;
      Socket.made.push(this);
    }
    send() {}
    close() {
      this.readyState = Socket.CLOSED;
      this.onclose?.({ code: 1000, reason: "" });
    }
  }
  const Rws = new Function("window", "WebSocket", "fetch", source + "\nreturn ReconnectingWebSocket;")(
    { AccessDenied, ReconnectClassify },
    Socket,
    async () => jsonAnswer(403, USER_DISABLED),
  );
  const statuses = [];
  const ws = new Rws("ws://h/ws/terminals/t1", "t1", {
    onMessage() {},
    onStatusChange: (status) => statuses.push(status),
  });
  ws.startHeartbeat = () => {};
  return { ws, Socket, statuses };
}

test("a turned-off account ends a terminal's reconnect, and nothing opens it again on this page", () =>
  withFreshFlag(async () => {
    // Waiting for its next try.
    const waiting = loadReconnectingWebSocket();
    waiting.Socket.made[0].readyState = waiting.Socket.CLOSED;
    waiting.Socket.made[0].onclose({ code: 1006, reason: "" });
    expect(waiting.ws.reconnectTimer).not.toBe(null);
    // Still connected.
    const open = loadReconnectingWebSocket();
    open.Socket.made[0].readyState = open.Socket.OPEN;
    open.Socket.made[0].onopen();

    AccessDenied.setCallerAccountOff(true);
    for (const { ws, Socket, statuses } of [waiting, open]) {
      ws.stopForAccountOff();
      expect(ws.reconnectTimer).toBe(null);
      expect(Socket.made[0].readyState).toBe(Socket.CLOSED);
      expect(statuses.at(-1)).toBe("refused");
      expect(ws.sendInput("ls\r")).toBe(false);
      // The page comes back into view, the setting changes, Retry is pressed.
      ws.reconnectNow();
      ws.applyReconnectBehavior("auto");
      ws.retry();
      expect(Socket.made).toHaveLength(1);
      expect(ws.reconnectTimer).toBe(null);
      expect(statuses.at(-1)).toBe("refused");
    }
    // A session that had ended before keeps its own state.
    AccessDenied.setCallerAccountOff(false);
    const ended = loadReconnectingWebSocket();
    ended.Socket.made[0].onmessage({ data: JSON.stringify({ type: "exit", code: 0 }) });
    AccessDenied.setCallerAccountOff(true);
    ended.ws.stopForAccountOff();
    expect(ended.statuses).toEqual(["exited"]);
  }));

test("a terminal's own refusal by a turned-off account makes the page read the status", () => {
  let asked = 0;
  const page = buildMethods(["handleStatusChange"], {
    window: { AccessDenied, ReconnectClassify },
    dbg() {},
    console,
  });
  page.terminals = new Map();
  page.updateOverlay = () => {};
  page.normalizeConnectionStatus = () => "disconnected";
  page.getWorkspaceTab = () => null;
  page.tabs = { querySelector: () => null };
  page.updatePaneControls = () => {};
  page.noteAccountRefused = () => asked++;
  page.handleStatusChange("t1", "refused", { status: 403, payload: { reason: "foreign_person_terminal" } });
  page.handleStatusChange("t1", "refused");
  expect(asked).toBe(0);
  page.handleStatusChange("t1", "refused", { status: 403, payload: USER_DISABLED });
  expect(asked).toBe(1);
});

test("the page listens for a refusal by a turned-off account, and stores nothing about it", () => {
  expect(APP).toMatch(
    /window\.addEventListener\("deckterm:account-disabled", \(\) =>\s*void this\.noteAccountRefused\(\)/,
  );
  for (const name of ["noteAccountRefused", "showAccountDisabled", "stopForDisabledAccount", "stopForAccountOff"]) {
    expect(methodSource(name)).not.toMatch(/localStorage|sessionStorage|settingsStore/);
  }
});

test("the one function that starts a terminal sends nothing while the account is turned off", () =>
  withFreshFlag(async () => {
    const { page, asked, toasts } = accountPage({
      terminals: [terminalStandIn()],
      answers: [personStatus(), () => jsonAnswer(403, USER_DISABLED)],
    });
    // Without the flag the request goes out.
    await page.createTerminal();
    expect(asked.filter((url) => url === "/api/terminals")).toHaveLength(1);

    await page.noteAccountRefused();
    AccessDenied.setCallerAccountOff(true);
    asked.length = 0;
    let requested = 0;
    // New and the shortcut, a split, a folder, and a resumed conversation.
    expect(await page.createTerminal()).toBe(null);
    expect(await page.createTerminal(true)).toBe(null);
    expect(await page.createTerminal(false, { cwd: "/y" })).toBe(null);
    expect(await page.createTerminal(false, { createRequest: () => requested++ })).toBe(null);
    expect(asked).toEqual([]);
    expect(requested).toBe(0);
    // The one notice explains it.
    expect(toasts.has("account-off")).toBe(true);

    // The page learns of the account while a press waits for the page start.
    AccessDenied.setCallerAccountOff(false);
    page.waitForBootstrap = async () => AccessDenied.setCallerAccountOff(true);
    expect(await page.createTerminal()).toBe(null);
    expect(asked).toEqual([]);
  }));

// What a person presses while their account is off, apart from New.
test("nothing the person presses sends a request while the account is turned off, and each press leads to the one card or notice", () =>
  withFreshFlag(async () => {
    const asked = [];
    let explained = 0;
    const SessionActions = require("./session-actions.js");
    const AgentOverview = require("./agent-overview.js");
    const git = { show: async () => void asked.push("GET /api/git/status"), hide() {}, state: { cwd: "/other" } };
    const page = buildMethods(
      [
        "scheduleTerminalClose",
        "openGitPanel",
        "createLinkedView",
        "openOperatorView",
        "handleSessionRowActivate",
        "cancelScheduledTerminalClose",
        "activateAgentSession",
        "openSessionFromDeepLink",
        "undoRecentSessionClose",
        "openSettings",
        "openFileExplorer",
        "switchGitBranchFromPalette",
      ],
      {
        window: { AccessDenied, SessionActions, AgentOverview, gitManager: git },
        document: { activeElement: null, getElementById: () => null },
        HTMLElement: class {},
        requestAnimationFrame() {},
        console: { error() {}, warn() {} },
        fetch: async (url, options = {}) => {
          asked.push(`${options.method || "GET"} ${url}`);
          return jsonAnswer(200, url === "/api/terminals" ? page._sessionCatalog : { id: "new-1", cwd: "/x" });
        },
      },
    );
    for (const name of [
      "showSessionCloseToast",
      "syncWorkspaceLauncher",
      "closeToolsSheet",
      "closeSessionsPanel",
      "updateSessionsAvailableBadge",
      "queueTelemetryRefresh",
      "syncSurfaceButtonState",
      "switchTo",
      "showRefusalNotice",
      "notify",
      "releaseSurfaceWindowContent",
    ]) {
      page[name] = () => {};
    }
    page.explainAccountOff = () => {
      explained++;
      return null;
    };
    page.activeId = "t1";
    page.terminals = new Map([["t1", {}]]);
    page.getActiveTerminal = () => ({});
    page.canCreateLinkedView = () => true;
    page.clientInstanceId = "c1";
    page.sessionRegistry = { get: () => null };
    page.reconnectToTerminal = async (id) => void asked.push("open " + id);
    page.createTerminal = async () => void asked.push("create");
    page.estimateInitialTerminalSize = () => ({ cols: 80, rows: 24 });
    page.isIdeModeActive = () => true;
    page.commandPaletteGitCache = new Map();
    page.editorTabs = { openSettings: () => asked.push("Settings") };
    page.getActiveWorkspaceContext = () => ({ workspaceId: "ws-1", cwd: "/x" });
    page.isWindowedSurfaces = () => false;
    page.ensureAllowedRoots = async () => void asked.push("GET /api/foundation/status");
    page.fileExplorer = {
      openForWorkspace: () => "/x",
      loadDir: async () => void asked.push("GET /api/browse"),
    };
    const SESSION = "4f0f8a52-7f0b-4d0e-9f7d-2d1c0b9a8e77";
    const presses = {
      "a linked view": () => page.createLinkedView(),
      "an operator": () => page.openOperatorView("night-run"),
      "a row of the Sessions list": () => page.handleSessionRowActivate(SESSION),
      "a row of the Agents panel": () => page.activateAgentSession(SESSION),
      "a push message": () => page.openSessionFromDeepLink(SESSION),
      Undo: () => {
        page.closeUndoBatch = { entries: [{ id: SESSION, cwd: "/x" }] };
        return page.undoRecentSessionClose();
      },
      Settings: () => page.openSettings(),
      Files: () => page.openFileExplorer(),
      Git: () => page.openGitPanel(),
      "a branch in an open command palette": () => page.switchGitBranchFromPalette("/x", "next"),
      "the close of a tab": () => page.scheduleTerminalClose("t1", { label: "proj", canUndo: true }),
    };
    for (const [name, press] of Object.entries(presses)) {
      for (const isOff of [false, true]) {
        AccessDenied.setCallerAccountOff(isOff);
        page._sessionCatalog = [{ id: SESSION, cwd: "/x", status: "detached", sessionStatus: "active" }];
        page._operatorCatalog = [{ name: "night-run", cwd: "/x" }];
        asked.length = 0;
        explained = 0;
        await press();
        expect([name, isOff, asked.length > 0, explained]).toEqual([name, isOff, !isOff, isOff ? 1 : 0]);
      }
    }
    // Files with no terminal open is answered in the same way.
    page.getActiveWorkspaceContext = () => ({ workspaceId: null, cwd: "/x" });
    explained = 0;
    await page.openFileExplorer();
    expect(explained).toBe(1);
  }));

test("a press in an open Git panel sends nothing while the account is turned off, and the panel's own reads show the sentence", () =>
  withFreshFlag(async () => {
    const GitScm = require("./git-scm.js");
    const { discardKeptNote, formatGitError, gitDiskSide, gitShowSide } = require("./git-error.js");
    const { GitStatusStore } = require("./git-status-store.js");
    const asked = [];
    let explained = 0;
    const answer = async (url) => {
      asked.push(url);
      return jsonAnswer(200, { branches: [], commits: [], stashes: [], files: [], content: "", diff: "" });
    };
    const element = { innerHTML: "", classList: { add() {}, remove() {}, toggle() {}, contains: () => false } };
    const gitClass = APP.indexOf("\nclass GitManager {");
    const presses = {
      loadBranches: [],
      switchBranch: ["next"],
      syncAction: ["pull"],
      stashPush: [],
      stashAction: ["pop", 0],
      stagePaths: [["a.txt"], false],
      discardFile: [{ path: "a.txt" }],
      resolveConflict: ["a.txt", "ours"],
      showDiff: ["a.txt"],
      showTimeline: ["a.txt"],
      showTimelineDiff: [0],
      toggleStage: ["a.txt", false],
      commitWith: [{ message: "one" }],
    };
    const git = buildMethods(
      [...Object.keys(presses), "refresh", "showPatchDiff", "fetchDiffSource", "fetchRevisionContent", "statusAbsPath", "renderStatusFailure", "clearDiff"],
      {
        ...GitScm,
        discardKeptNote,
        formatGitError,
        gitDiskSide,
        gitShowSide,
        fetch: answer,
        console: { error() {}, warn() {} },
        window: {
          AccessDenied,
          GitTimeline: require("./git-timeline.js"),
          prompt: () => "",
          confirm: () => true,
          terminalManager: {
            gitStatusStore: new GitStatusStore({ fetchImpl: answer }),
            explainAccountOff: () => void explained++,
          },
        },
      },
      gitClass,
    );
    for (const name of [
      "renderBranches",
      "showCommitStatus",
      "renderMergeDiff",
      "showDiffContent",
      "renderTimeline",
      "renderSyncState",
      "renderStashes",
      "renderHistory",
      "closeOverflowMenu",
    ]) {
      git[name] = () => {};
    }
    git.escapeHtml = (text) => String(text);
    git.getAllFiles = () => [{ path: "a.txt" }];
    git.panel = { ...element, querySelector: () => element };
    const reads = git.refresh;
    git.refresh = async () => {};
    for (const [name, args] of Object.entries(presses)) {
      for (const isOff of [false, true]) {
        AccessDenied.setCallerAccountOff(isOff);
        git.state = {
          cwd: "/x",
          root: "/x",
          historyCwd: "/x",
          branches: {},
          selectedPath: "a.txt",
          timelineEntries: [{ hash: "abc", shortHash: "abc" }],
        };
        git._timelineRequest = 0;
        git._diffRequest = 0;
        asked.length = 0;
        explained = 0;
        const result = await git[name](...args);
        expect([name, isOff, asked.length > 0, explained]).toEqual([name, isOff, !isOff, isOff ? 1 : 0]);
        if (isOff && ["commitWith", "resolveConflict"].includes(name)) {
          expect(result).toEqual({ ok: false, error: OFF_SENTENCE });
        }
      }
    }
    git._refreshGeneration = 0;
    await reads.call(git);
    expect(asked).toEqual([]);
    expect(git.state.error).toBe(OFF_SENTENCE);
  }));

test("a press while the account is turned off gives the card's button the focus, and adds no second notice", () =>
  withFreshFlag(async () => {
    const none = accountPage({ answers: [personStatus()] });
    await none.page.noteAccountRefused();
    expect(none.focused).toEqual([]);
    none.page.explainAccountOff();
    expect(none.focused).toEqual(["launcher-reload"]);
    expect(none.toasts.shown).toEqual([]);

    AccessDenied.setCallerAccountOff(false);
    const some = accountPage({ terminals: [terminalStandIn()], answers: [personStatus()] });
    await some.page.noteAccountRefused();
    some.page.explainAccountOff();
    expect(some.toasts.shown.map((toast) => toast.key)).toEqual(["account-off"]);
    expect([...none.asked, ...some.asked]).toEqual(["/api/foundation/status", "/api/foundation/status"]);
  }));

test("Settings that are open when the page learns of the account are closed: a change there would not be saved", () =>
  withFreshFlag(async () => {
    const { tabKey } = require("./editor-tabs.js");
    const places = {
      window: (page) => (page.surfaceWindowManager = { isOpen: (id) => id === "settings" }),
      sheet: (page, nodes) => (nodes["settings-sheet"] = { classList: { contains: () => false } }),
      "editor tab": (page) => {
        page.isIdeModeActive = () => true;
        page.editorTabs = { model: { state: { tabs: [{ type: "settings" }] } } };
      },
      nowhere: (page, nodes) => (nodes["settings-sheet"] = { classList: { contains: () => true } }),
    };
    for (const [place, open] of Object.entries(places)) {
      AccessDenied.setCallerAccountOff(false);
      const { page, nodes } = accountPage({ answers: [personStatus()], extras: { EditorTabs: { tabKey } } });
      let closed = 0;
      page.closeSettings = async () => void closed++;
      open(page, nodes);
      await page.noteAccountRefused();
      expect([place, closed > 0]).toEqual([place, place !== "nowhere"]);
    }
  }));

test("a Settings tab that IDE mode holds while the terminals are shown is closed too, and does not come back with it", () =>
  withFreshFlag(async () => {
    const { tabKey } = require("./editor-tabs.js");
    const { page } = accountPage({ answers: [personStatus()], extras: { EditorTabs: { tabKey } } });
    let closed = 0;
    page.closeSettings = async () => void closed++;
    const state = { tabs: [{ type: "file", ref: "/x/a.md" }, { type: "settings" }] };
    page.editorTabs = {
      model: { state },
      closeKey: async (key) => void (state.tabs = state.tabs.filter((tab) => tabKey(tab) !== key)),
    };
    await page.noteAccountRefused();
    expect(state.tabs).toEqual([{ type: "file", ref: "/x/a.md" }]);
    // Nothing of Settings is on screen: the focus stays where it is.
    expect(closed).toBe(0);
  }));

test("the Sessions list of a turned-off account says so and asks nothing", () =>
  withFreshFlag(async () => {
    AccessDenied.setCallerAccountOff(true);
    const asked = [];
    const list = { innerHTML: "" };
    const page = buildMethods(["refreshSessionsPanel"], {
      fetch: async (url) => {
        asked.push(url);
        return jsonAnswer(403, USER_DISABLED);
      },
      window: pageWindow,
      document: { getElementById: (id) => (id === "sessions-list" ? list : null) },
    });
    page.fetchOperatorCatalog = async () => void asked.push("/api/operators");
    page.escapeHtml = (text) => String(text);
    expect(await page.refreshSessionsPanel()).toBe("error");
    expect(list.innerHTML).toContain(OFF_SENTENCE);
    expect(asked).toEqual([]);
  }));

// The figures and lists that the page cannot refresh any more.
test("from the moment the page knows of the account the load figures and the counts are hidden, and the lists of sessions are greyed", () =>
  withFreshFlag(async () => {
    const { page, body } = accountPage({ answers: [personStatus()] });
    page.setBootstrapPending(true);
    expect(body.dataset.accountOff).toBe(undefined);
    await page.loadSetupStatus();
    expect(body.dataset.accountOff).toBe("true");

    const css = readFileSync(join(import.meta.dir, "styles.css"), "utf8");
    const rule = (declaration) =>
      css.match(new RegExp(`body\\[data-account-off\\] :is\\(([^)]*)\\) \\{\\s*${declaration};\\s*\\}`))?.[1].split(/,\s*/);
    expect(rule("display: none")).toEqual([".server-stats", ".agents-summary-chip", ".sessions-available-badge"]);
    expect(rule("opacity: 0\\.45")).toEqual([".agents-panel-body", ".agents-ide-view", "#sessions-agents-bar", ".session-row"]);
  }));

test("the New buttons are off from the moment the page knows of the account, and stay off", () =>
  withFreshFlag(async () => {
    const all = (newButtons) =>
      Object.values(newButtons).map((b) => [b.disabled, b.attributes["aria-disabled"]]);
    const off = [[true, "true"], [true, "true"]];
    // An open page that a refused request made read the status.
    const open = accountPage({ terminals: [terminalStandIn()], answers: [personStatus()] });
    await open.page.noteAccountRefused();
    expect(all(open.newButtons)).toEqual(off);

    // The page start: known before the terminals are restored, and still off
    // when the start is over.
    AccessDenied.setCallerAccountOff(false);
    const start = accountPage({ answers: [personStatus()] });
    start.page.setBootstrapPending(true);
    await start.page.loadSetupStatus();
    expect(all(start.newButtons)).toEqual(off);
    start.page.setBootstrapPending(false);
    expect(all(start.newButtons)).toEqual(off);

    // Everybody else: New waits for the page start only, and is never marked.
    AccessDenied.setCallerAccountOff(false);
    const other = accountPage({ answers: [personStatus({ disabled: false })] });
    other.page.setBootstrapPending(true);
    expect(all(other.newButtons)).toEqual([[true, undefined], [false, undefined]]);
    await other.page.loadSetupStatus();
    other.page.setBootstrapPending(false);
    expect(all(other.newButtons)).toEqual([[false, undefined], [false, undefined]]);
  }));

test("a New button that is off has the neutral look of a button that waits, also under the pointer", () => {
  const css = readFileSync(join(import.meta.dir, "styles.css"), "utf8");
  const rule = css.match(/([^{}]*)\{\s*background: var\(--bg-tertiary\);[^{}]*cursor: not-allowed;\s*\}/);
  for (const button of [".session-actions .btn-new", ".sessions-new-btn"]) {
    expect(rule[1]).toContain(button + '[aria-disabled="true"],');
    expect(rule[1]).toContain(button + '[aria-disabled="true"]:hover');
  }
  // The plus is a wide stroke, which the muted colour alone leaves bright.
  const icon = css.match(/([^{}]*)\{\s*opacity: 0\.42;\s*\}/g).find((text) => text.includes(".btn-new"));
  for (const button of [".session-actions .btn-new", ".sessions-new-btn"]) {
    expect(icon).toContain(button + '[aria-disabled="true"] svg');
  }
});

test("the saved default folder is shown and not saved again; a folder the person commits is saved", () => {
  const page = buildMethods(["applyDefaultCwd", "setDirectoryValue"], {});
  const writes = [];
  page.settingsStore = { set: (key, value) => writes.push([key, value]) };
  page.directoryInput = { value: "", title: "" };
  page.markDirectoryDraftEdited = () => {};
  page.applyDefaultCwd("/work");
  expect(page.directoryInput).toEqual({ value: "/work", title: "/work" });
  expect(writes).toEqual([]);
  page.setDirectoryValue("/typed", { force: true, userDraft: true });
  expect(writes).toEqual([["files.defaultCwd", "/typed"]]);
});

// A folder becomes the default and a recent one when the person opens a
// terminal there, goes to one, or changes the folder in it: never because the
// page opened or restored a terminal by itself at its start.
test("the page start saves no default folder and no recent folder; what the person does afterwards does", async () => {
  const LiveCwd = require("./live-cwd.js");
  const TelemetryRefresh = require("./telemetry-refresh.js");
  let rows = [];
  const page = buildMethods(
    [
      "startBootstrap",
      "setBootstrapPending",
      "switchTo",
      "activateTerminal",
      "setDirectoryValue",
      "rememberWorkspaceById",
      "refreshTerminalTelemetry",
      "applyLiveCwd",
      "attachOsc7Handler",
      "parseOsc7Cwd",
    ],
    {
      window: { LiveCwd, TelemetryRefresh },
      document: { body: { dataset: {} } },
      platformDetector: { hasTouch: false },
      normalizeWorkspacePorts: () => [],
      DEBUG: false,
      dbg() {},
      fetch: async () => jsonAnswer(200, rows),
    },
  );
  const writes = [];
  page.settingsStore = { set: (key, value) => writes.push([key, value]) };
  page.rememberRecentWorkspace = ({ cwd }) => writes.push(["recent", cwd]);
  page.getWorkspaceSnapshot = () => ({ cwd: "", label: "" });
  page.isCwdInAllowedRoots = () => true;
  page.planLiveCwdSurfaces = () => ({ field: false });
  page.fetchOperatorCatalog = async () => [];
  page.telemetryScheduler = { refreshDone() {} };
  page.sessionRegistry = { update() {} };
  page.tileManager = { showWorkspace() {}, setActive() {} };
  page.tabs = { querySelectorAll: () => [] };
  page.workspaceLastActive = new Map();
  page.directoryInput = { value: "", title: "" };
  for (const name of [
    "syncNewTerminalButtons",
    "syncWorkspaceLauncher",
    "closeTerminalSearch",
    "updateWorkspaceLabel",
    "scheduleRevealActiveTab",
    "markAttentionSeen",
    "updateConnectionStatus",
    "getTerminalConnectionStatus",
    "updateLinkedViewButton",
    "refreshCommandPalette",
    "syncRightSurfaceForWorkspace",
    "focusTerminal",
    "ensureAllowedRoots",
    "updateSessionsAvailableBadge",
    "pruneAttentionSeen",
    "updateTabGroups",
    "syncNeedsInputToasts",
    "applyTerminalRuntimeState",
    "applyTerminalAttention",
    "followLiveCwdInSurfaces",
  ]) {
    page[name] = () => {};
  }
  page.terminals = new Map([
    ["t1", { workspaceId: "ws-1", cwd: "/work/a", backendMode: "tmux" }],
    ["t2", { workspaceId: "ws-2", cwd: "/work/b", backendMode: "tmux" }],
    ["t3", { workspaceId: "ws-3", cwd: "/work/c", backendMode: "raw" }],
  ]);
  const osc7 = (id, cwd) => {
    let report;
    page.attachOsc7Handler(id, { parser: { registerOscHandler: (_code, handler) => (report = handler) } });
    report(cwd);
  };
  // Restoring makes each terminal the active one for a moment; the page's own
  // first terminal at an empty start comes the same way.
  page.checkExistingTerminals = async () => {
    for (const id of ["t1", "t3", "t2"]) page.switchTo(id);
  };
  await page.startBootstrap();
  expect(page.directoryInput.value).toBe("/work/b");
  // The first look at the server: a shell went elsewhere while no page was
  // open. Output shown again after a reload reports old folders too.
  rows = [{ id: "t2", cwd: "/work/b/elsewhere", backendMode: "tmux" }];
  page.activeId = "t3";
  osc7("t3", "/work/c/before");
  page.activeId = "t2";
  await page.refreshTerminalTelemetry();
  expect(page.terminals.get("t2").cwd).toBe("/work/b/elsewhere");
  expect(page.terminals.get("t3").cwd).toBe("/work/c/before");
  expect(writes).toEqual([]);

  // Old output that arrives only after the server's first answer: the server
  // marks it as a replay, and its folders are no recent ones either.
  rows = [{ id: "t3", cwd: "/work/c", backendMode: "raw" }];
  page.activeId = "t3";
  await page.refreshTerminalTelemetry();
  page.terminals.get("t3").clipboardReplaying = true;
  osc7("t3", "/work/c/long-ago");
  expect(page.terminals.get("t3").cwd).toBe("/work/c/long-ago");
  expect(writes).toEqual([]);
  page.terminals.get("t3").clipboardReplaying = false;
  osc7("t3", "/work/c/now");
  expect(writes).toEqual([["recent", "/work/c/now"]]);
  writes.length = 0;
  page.activeId = "t2";

  // The person changes the folder in the shell, then goes to another terminal.
  rows = [{ id: "t2", cwd: "/work/b/next", backendMode: "tmux" }];
  await page.refreshTerminalTelemetry();
  expect(writes).toEqual([["recent", "/work/b/next"]]);
  writes.length = 0;
  page.switchTo("t1");
  expect(writes).toEqual([["files.defaultCwd", "/work/a"], ["recent", "/work/a"]]);
});

// What the page writes by itself when it starts, over the real settings
// store: nothing where the browser has a current copy, the moved layout where
// the copy has the older one, the marks of the moved old values where it has
// no copy.
test("the page start writes no setting for a turned-off account", () =>
  withFreshFlag(async () => {
    const { createSettingsStore } = require("./settings-store.js");
    const { createSettingsRuntime } = require("./settings-runtime.js");
    const SettingsSchema = require("./settings-schema.js");
    const SettingsMigration = require("./settings-migration.js");
    const { migrateLayoutState } = require("./ide-shell.js");
    const { SETTINGS_SCHEMA } = SettingsSchema;
    // This browser's copy of an earlier visit.
    const COPY = JSON.stringify({
      "settings.migratedV1": true,
      "settings.effectiveControlsV1": true,
      "layout.schemaVersion": 4,
      "files.defaultCwd": "/work",
    });
    const OLD_LAYOUT = JSON.stringify({ ...JSON.parse(COPY), "layout.schemaVersion": 3 });
    // refused: the server refuses the first read already, as it does when the
    // account was off before the page was opened.
    const start = async ({ accountOff = false, refused = false, copy = COPY }) => {
      AccessDenied.setCallerAccountOff(false);
      const sent = [];
      const jobs = [];
      const storage = { getItem: (key) => (key === "deckterm.settings.cache.v1" ? copy : null), setItem() {}, removeItem() {} };
      const store = createSettingsStore({
        fetchImpl: async (url, options = {}) => {
          if (options.method === "PUT") sent.push(Object.keys(JSON.parse(options.body).settings).sort());
          return refused
            ? jsonAnswer(403, USER_DISABLED)
            : jsonAnswer(200, { settings: JSON.parse(copy ?? "{}"), owner: "o1", versions: {} });
        },
        storage,
        scheduler: { schedule: (fn) => jobs.push(fn), cancel() {} },
      });
      const page = buildMethods(["applyDefaultCwd", "setDirectoryValue", "runSettingsMigration"], {
        window: { SettingsSchema, SettingsMigration },
        localStorage: storage,
      });
      page.settingsStore = store;
      page.shouldPreserveDirectoryDraft = () => false;
      await store.load();
      await page.runSettingsMigration();
      createSettingsRuntime({
        store,
        schema: SETTINGS_SCHEMA,
        sideEffects: { "files.defaultCwd": (value) => page.applyDefaultCwd(value) },
      }).applyAll();
      migrateLayoutState(store);
      // The status arrives before the store's short wait is over.
      AccessDenied.setCallerAccountOff(accountOff);
      for (const job of jobs.splice(0)) await job();
      await Bun.sleep(0);
      return sent;
    };
    expect(await start({})).toEqual([]);
    expect((await start({ copy: OLD_LAYOUT }))[0]).toContain("layout.schemaVersion");
    expect(await start({ accountOff: true, copy: OLD_LAYOUT })).toEqual([]);
    // The status has not arrived yet; the refused read is enough.
    expect(await start({ refused: true })).toEqual([]);
    // A browser without a copy marks its old values as moved, but not for
    // somebody whom the server refused.
    expect((await start({ copy: null }))[0]).toContain("settings.migratedV1");
    expect(await start({ refused: true, copy: null })).toEqual([]);
  }));

// The two views that compare a file at two commits: a side that could not be
// read is told, and never drawn as an empty side.
const NOT_HERE = "This repository was cloned only in part.";
const SHOW_CASES = [
  [jsonAnswer(409, { error: "Git show failed", message: NOT_HERE }), `Git show failed: ${NOT_HERE}`],
  [jsonAnswer(502, { error: "Git show failed", message: "fatal: <odd>" }), "Git show failed: fatal: <odd>"],
  [jsonAnswer(404, { error: "Not a git repository" }), "Not a git repository"],
  [jsonAnswer(403, USER_DISABLED), OFF_SENTENCE],
  [null, "Could not reach the server. Check your connection, then try again."],
];
const NO_FILE = jsonAnswer(404, { error: "File not found at commit" });
const NO_COMMIT = jsonAnswer(404, { error: "Commit not found" });
const textAnswer = (content) => jsonAnswer(200, { content });
const GIT_STATUS = { root: "/x", rootInGrant: true, files: [] };

// Stands in for the show route: `answers` by commit, null = no answer at all.
function showRoute(answers, asked = []) {
  return async (url) => {
    const commit = new URL(url, "http://page.test").searchParams.get("commit");
    asked.push(commit);
    if (!answers[commit]) throw new TypeError("Failed to fetch");
    return answers[commit];
  };
}

function historyDiff(answers, asked) {
  const { formatGitError, gitShowSide } = require("./git-error.js");
  const element = { innerHTML: "", textContent: "", classList: { remove() {} } };
  const git = buildMethods(
    ["showTimelineDiff", "fetchRevisionContent"],
    {
      formatGitError,
      gitShowSide,
      fetch: showRoute(answers, asked),
      console: { error() {} },
      window: { GitTimeline: require("./git-timeline.js") },
    },
    APP.indexOf("\nclass GitManager {"),
  );
  const drawn = [];
  Object.assign(git, {
    _diffRequest: 0,
    panel: { querySelector: () => element },
    state: {
      cwd: "/x",
      timelinePath: "a.txt",
      timelineEntries: require("./git-timeline.js").buildTimelineEntries([{ hash: "new" }, { hash: "old" }]),
    },
    escapeHtml: (text) => String(text).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    renderMergeDiff: async (...args) => void drawn.push(args),
  });
  return { git, element, drawn };
}

test("Git panel history: a side that could not be read is told in place of the diff", async () => {
  for (const [answer, sentence] of [...SHOW_CASES, [NO_COMMIT, "Commit not found"]]) {
    for (const failing of ["old", "new"]) {
      const { git, element, drawn } = historyDiff({ old: textAnswer("1"), new: textAnswer("2"), [failing]: answer });
      await git.showTimelineDiff(0);
      expect(drawn).toEqual([]);
      expect(element.innerHTML).toBe(`<p class="error">${git.escapeHtml(sentence)}</p>`);
    }
  }
});

test("Git panel history: a file that is not there at a commit is an empty side", async () => {
  const absent = historyDiff({ old: NO_FILE, new: textAnswer("2") });
  await absent.git.showTimelineDiff(0);
  expect(absent.drawn).toEqual([["", "2", "a.txt"]]);
});

// The commit that added the file, a first commit, or the end of a cut list: the
// server says which.
test("Git panel history: the last row compares with the commit's parent, and says so when that is not on the disk", async () => {
  for (const [parent, before] of [
    [textAnswer("0"), "0"],
    [NO_FILE, ""],
    [NO_COMMIT, ""],
  ]) {
    const asked = [];
    const { git, drawn } = historyDiff({ "old~1": parent, old: textAnswer("1") }, asked);
    await git.showTimelineDiff(1);
    expect(asked).toEqual(["old~1", "old"]);
    expect(drawn).toEqual([[before, "1", "a.txt"]]);
  }
  const message = "The history of this copy ends here, so the older side is not on the server's disk.";
  const edge = { status: 409, json: async () => ({ error: "Git show failed", message }) };
  const { git, element, drawn } = historyDiff({ "old~1": edge, old: textAnswer("1") });
  await git.showTimelineDiff(1);
  expect(drawn).toEqual([]);
  expect(element.innerHTML).toBe(`<p class="error">Git show failed: ${message}</p>`);
});

// The panel's ordinary diff of a.txt. `disk`: the answer of the files route,
// null = no answer at all. `patch`: how often the view fell back to git's patch;
// `broke`: how often it did so because something threw.
async function panelDiff(mode, answers, { disk = textAnswer("disk"), file = { path: "a.txt" }, commit } = {}) {
  const { gitDiskSide, gitShowSide } = require("./git-error.js");
  const element = { innerHTML: "", textContent: "" };
  const show = showRoute(answers);
  const seen = { drawn: [], patch: 0, broke: 0 };
  const git = buildMethods(
    ["showDiff", "fetchDiffSource", "fetchRevisionContent", "statusAbsPath"],
    {
      ...require("./git-scm.js"),
      gitDiskSide,
      gitShowSide,
      fetch: async (url) => {
        if (!url.startsWith("/api/files/content?")) return show(url);
        if (!disk) throw new TypeError("Failed to fetch");
        return disk;
      },
      console: { error() {}, warn: () => void seen.broke++ },
      window: { GitTimeline: require("./git-timeline.js") },
    },
    APP.indexOf("\nclass GitManager {"),
  );
  Object.assign(git, {
    _diffRequest: 0,
    panel: { querySelector: () => element },
    state: { cwd: "/x", root: "/x", diffMode: mode, selectedCommit: commit },
    findFile: () => file,
    escapeHtml: (text) => String(text),
    renderMergeDiff: async (...args) => void seen.drawn.push(args),
    showPatchDiff: async () => void seen.patch++,
  });
  await git.showDiff("a.txt");
  return seen;
}

test("Git panel diff: a side that is no text and is not said to be missing goes to git's own patch, in every mode", async () => {
  const patch = { drawn: [], patch: 1, broke: 0 };
  for (const [mode, commits] of [
    ["working", ["INDEX"]],
    ["staged", ["HEAD", "INDEX"]],
    ["commit", ["c1~1", "c1"]],
    ["conflict", ["STAGE2", "STAGE3"]],
  ]) {
    for (const failing of commits) {
      // Among them a 404 "Not a git repository" and a 409.
      for (const [answer] of SHOW_CASES) {
        const answers = Object.fromEntries(commits.map((commit) => [commit, textAnswer(commit)]));
        const diff = await panelDiff(mode, { ...answers, [failing]: answer }, { commit: "c1" });
        expect([mode, failing, diff]).toEqual([mode, failing, patch]);
      }
    }
  }
  // The commit itself is not there.
  expect(await panelDiff("commit", { "c1~1": NO_COMMIT, c1: NO_COMMIT }, { commit: "c1" })).toEqual(patch);
  // The file on the disk.
  for (const disk of [
    jsonAnswer(413, { error: "File too large to edit", maxBytes: 1 }),
    jsonAnswer(415, { error: "Binary file cannot be edited" }),
    jsonAnswer(403, { error: "Forbidden path", reason: "no_matching_root" }),
    jsonAnswer(403, USER_DISABLED),
    jsonAnswer(404, { error: "Not found" }),
    null,
  ]) {
    expect(await panelDiff("working", { INDEX: textAnswer("old") }, { disk })).toEqual(patch);
  }
});

test("Git panel diff: a changed submodule and an entry that is a folder are shown as git's own patch", async () => {
  const disk = jsonAnswer(400, { error: "Not a file" });
  const noCommitHere = jsonAnswer(502, { error: "Git show failed", message: "fatal: bad object :0:lib" });
  const submodule = { INDEX: noCommitHere, HEAD: noCommitHere, "c1~1": noCommitHere, c1: noCommitHere };
  for (const mode of ["working", "staged", "commit"]) {
    expect(await panelDiff(mode, submodule, { disk, commit: "c1" })).toEqual({ drawn: [], patch: 1, broke: 0 });
  }
  const folder = await panelDiff("working", {}, { disk, file: { path: "a.txt", untracked: true } });
  expect(folder).toEqual({ drawn: [], patch: 1, broke: 0 });
});

test("Git panel diff: a file that is not there, and the side before the first commit, stay empty", async () => {
  const goneOnDisk = jsonAnswer(403, { error: "Forbidden path", reason: "no_matching_root", missing: true });
  const notFound = jsonAnswer(404, { error: "Cannot read file", reason: "not_found" });
  for (const [mode, answers, sides, options] of [
    ["commit", { "c1~1": NO_FILE, c1: textAnswer("new") }, ["", "new"]],
    ["commit", { "c1~1": textAnswer("old"), c1: NO_FILE }, ["old", ""]],
    ["commit", { "c1~1": NO_COMMIT, c1: textAnswer("new") }, ["", "new"]],
    ["staged", { HEAD: NO_COMMIT, INDEX: textAnswer("new") }, ["", "new"]],
    ["staged", { HEAD: textAnswer("old"), INDEX: NO_FILE }, ["old", ""]],
    ["conflict", { STAGE2: textAnswer("ours"), STAGE3: NO_FILE }, ["ours", ""]],
    ["working", { INDEX: textAnswer("old") }, ["old", "disk"]],
    ["working", { INDEX: textAnswer("old") }, ["old", ""], { disk: goneOnDisk }],
    ["working", { INDEX: textAnswer("old") }, ["old", ""], { disk: notFound }],
    ["working", {}, ["", "disk"], { file: { path: "a.txt", untracked: true } }],
  ]) {
    const diff = await panelDiff(mode, answers, { commit: "c1", ...options });
    expect(diff).toEqual({ drawn: [[...sides, "a.txt"]], patch: 0, broke: 0 });
  }
});

// `disk`: the answer of the files route, null = no answer at all. `status`: the
// Git status the page has for the folder.
async function openDiffTabWith(ref, answers, { disk = textAnswer("disk"), status = GIT_STATUS } = {}) {
  const { gitDiskSide, gitShowSide } = require("./git-error.js");
  const show = showRoute(answers);
  const drawn = [];
  const host = { children: [], replaceChildren() { this.children = []; }, appendChild(el) { this.children.push(el); } };
  const notices = [];
  const asked = [];
  const page = buildMethods(["mountEditorDiffTab", "fetchDiffTabSources", "gitRepoRoot", "gitRepoRootUnknown"], {
    ...require("./git-scm.js"),
    notifyGitTopUnknown: () => void notices.push("top unknown"),
    gitDiskSide,
    gitShowSide,
    console: { error() {} },
    fetch: async (url) => {
      if (!url.startsWith("/api/files/content?")) return show(url);
      asked.push(new URL(url, "http://page.test").searchParams.get("path"));
      if (!disk) throw new TypeError("Failed to fetch");
      return disk;
    },
    document: { createElement: (tag) => ({ tag }) },
    window: {
      EditorTabs: { tabKey: () => "key" },
      gitManager: { renderMergeDiffInto: async (el, ...args) => void drawn.push(args) },
    },
  });
  page.gitStatusStore = { getStatus: async () => status };
  const result = await page.mountEditorDiffTab(host, { ref: { cwd: "/x", relPath: "a.txt", ...ref } });
  return { result, drawn, notices, asked, shown: host.children.map((el) => [el.tag, el.className, el.textContent]) };
}

test("IDE diff tab: a side that could not be read is told in place of the diff, in every mode", async () => {
  const modes = [
    [{ mode: "commit", commit: "c1" }, ["c1~1", "c1"]],
    [{ mode: "staged" }, ["HEAD", "INDEX"]],
    [{ mode: "conflict" }, ["STAGE2", "STAGE3"]],
    [{ mode: "working" }, ["HEAD"]],
  ];
  for (const [ref, commits] of modes) {
    for (const failing of commits) {
      for (const [answer, sentence] of SHOW_CASES) {
        const answers = Object.fromEntries(commits.map((commit) => [commit, textAnswer(commit)]));
        const tab = await openDiffTabWith(ref, { ...answers, [failing]: answer });
        expect([ref.mode, failing, tab.drawn]).toEqual([ref.mode, failing, []]);
        expect(tab.shown).toEqual([["p", "muted", sentence]]);
        expect(tab.result).toBe(false); // the tab bar asks again when it is selected again
      }
    }
  }
  // The commit itself is not there.
  const gone = await openDiffTabWith({ mode: "commit", commit: "c1" }, { "c1~1": NO_COMMIT, c1: NO_COMMIT });
  expect([gone.drawn, gone.shown]).toEqual([[], [["p", "muted", "Commit not found"]]]);
});

test("IDE diff tab: at a reload it goes only on a malformed reference or a refusal; after any other answer, or none, it stays", async () => {
  const EditorTabs = require("./editor-tabs.js");
  const text = textAnswer("x");
  const canReopen = (ref, answers, disk = text) => {
    const show = showRoute(answers);
    const page = buildMethods(["canReopenTab", "canReopenDiffTab", "gitRepoRoot", "gitRepoRootUnknown"], {
      ...require("./git-scm.js"),
      fetch: (url) => (url.startsWith("/api/files/content?") ? Promise.resolve(disk) : show(url)),
      window: { EditorTabs },
    });
    page.gitStatusStore = { getStatus: async () => GIT_STATUS };
    return page.canReopenTab(EditorTabs.makeDiffTab({ cwd: "/x", relPath: "a.txt", ...ref }));
  };
  for (const [ref, commits] of [
    [{ mode: "commit", commit: "c1" }, ["c1~1", "c1"]],
    [{ mode: "staged" }, ["HEAD", "INDEX"]],
    [{ mode: "working" }, ["HEAD"]],
  ]) {
    for (const failing of commits) {
      for (const [answer, stays] of [
        [jsonAnswer(409, { error: "Git show failed", message: NOT_HERE }), true],
        [jsonAnswer(502, { error: "Git show failed", message: "fatal: odd" }), true],
        [NO_FILE, true],
        [jsonAnswer(400, { error: "Git show failed" }), false],
        [jsonAnswer(403, USER_DISABLED), false],
        [jsonAnswer(401, {}), false],
        [jsonAnswer(429, {}), true],
        [jsonAnswer(500, {}), true],
        [null, true],
      ]) {
        const answers = Object.fromEntries(commits.map((commit) => [commit, text]));
        expect([ref.mode, failing, answer?.status, await canReopen(ref, { ...answers, [failing]: answer })]).toEqual([
          ref.mode,
          failing,
          answer?.status,
          stays,
        ]);
      }
    }
  }
  // The file on the disk of a working-tree diff: a deleted one is an empty side.
  const refused = { error: "Forbidden path", reason: "no_matching_root" };
  for (const [disk, stays] of [
    [jsonAnswer(403, { ...refused, missing: true }), true],
    [jsonAnswer(404, { error: "Cannot read file", reason: "not_found" }), true],
    [jsonAnswer(403, refused), false],
    [jsonAnswer(403, { ...refused, missing: "yes" }), false],
    [jsonAnswer(403, null), false],
    [jsonAnswer(400, { error: "Not a file" }), false],
    [jsonAnswer(500, {}), true],
  ]) {
    expect([await disk.json(), await canReopen({ mode: "working" }, { HEAD: text }, disk)]).toEqual([
      await disk.json(),
      stays,
    ]);
  }
  const unread = jsonAnswer(409, { error: "Git show failed", message: NOT_HERE });
  expect(await canReopen({ mode: "conflict" }, { STAGE2: unread, STAGE3: unread })).toBe(true);
  // One side without an answer does not outweigh the refusal of the other.
  expect(await canReopen({ mode: "staged" }, { INDEX: jsonAnswer(403, USER_DISABLED) })).toBe(false);
  // What the tab shows then is the test above.
});

// `answers` by path of the file, null = no answer at all.
function fileTabPage(answers) {
  const EditorTabs = require("./editor-tabs.js");
  const { FileEditor } = require("./file-editor.js");
  const asked = [];
  const fetch = async (url) => {
    const path = new URL(url, "http://page.test").searchParams.get("path");
    asked.push(path);
    if (!answers[path]) throw new TypeError("Failed to fetch");
    return answers[path];
  };
  const page = buildMethods(["canReopenTab", "mountEditorFileTab"], {
    fetch,
    document: { createElement: (tag) => ({ tag }) },
    window: { EditorTabs },
  });
  const closed = [];
  page.fileEditor = new FileEditor({ fetchImpl: fetch, alertImpl: (text) => closed.push(`alert: ${text}`) });
  page.editorTabs = { closeKey: (key) => void closed.push(key) };
  return { page, asked, closed, EditorTabs };
}
const FILE_ANSWERS = [
  // [answer, the sentence of a tab that stays, or null for one that goes]
  [jsonAnswer(404, { error: "Cannot read file", reason: "not_found" }), null],
  [jsonAnswer(403, { error: "Forbidden path", reason: "no_matching_root", missing: true }), null],
  [jsonAnswer(403, USER_DISABLED), null],
  [
    jsonAnswer(429, { error: "Too many requests" }),
    AccessDenied.refusalText({ error: "Too many requests" }, { status: 429, fallback: "" }),
  ],
  [jsonAnswer(500, { error: "The disk is full" }), "The disk is full"],
  [jsonAnswer(502, {}), "Cannot open file for editing"],
  [jsonAnswer(413, { error: "File too large to edit" }), "File too large to edit"],
  [null, "Cannot open file for editing"],
];

test("IDE file tab: at a reload it goes only when the answer says that the file is not there or not allowed, after one request", async () => {
  for (const [answer, sentence] of [[textAnswer("x"), "opens"], ...FILE_ANSWERS]) {
    const { page, asked, EditorTabs } = fileTabPage({ "/x/a.txt": answer });
    const stays = await page.canReopenTab(EditorTabs.makeFileTab("/x/a.txt"));
    expect([answer?.status, stays, asked]).toEqual([answer?.status, sentence !== null, ["/x/a.txt"]]);
  }
});

test("IDE file tab: one that could not be read stays open and says why; one that is not there or not allowed is closed", async () => {
  for (const [answer, sentence] of FILE_ANSWERS) {
    const { page, closed, EditorTabs } = fileTabPage({ "/x/a.txt": answer });
    const host = { children: [], replaceChildren(...els) { this.children = els; } };
    const tab = EditorTabs.makeFileTab("/x/a.txt");
    const shown = await page.mountEditorFileTab(host, tab);
    expect([answer?.status, closed, host.children.map((el) => [el.tag, el.className, el.textContent])]).toEqual(
      sentence === null
        ? [answer?.status, [EditorTabs.tabKey(tab)], []]
        : [answer?.status, [], [["p", "muted", sentence]]],
    );
    // The tab bar asks again for a body that could not be shown.
    if (sentence) expect(shown).toBe(false);
  }
});

test("IDE diff tab: a file that is not there, and the side before the first commit, stay empty", async () => {
  const commit = { mode: "commit", commit: "c1" };
  for (const [ref, answers, sides] of [
    [commit, { "c1~1": NO_FILE, c1: textAnswer("new") }, ["", "new"]],
    [commit, { "c1~1": textAnswer("old"), c1: NO_FILE }, ["old", ""]],
    [commit, { "c1~1": NO_COMMIT, c1: textAnswer("new") }, ["", "new"]],
    [{ mode: "staged" }, { HEAD: NO_COMMIT, INDEX: textAnswer("new") }, ["", "new"]],
    [{ mode: "working" }, { HEAD: NO_COMMIT }, ["", "disk"]],
    [{ mode: "conflict" }, { STAGE2: textAnswer("ours"), STAGE3: NO_FILE }, ["ours", ""]],
  ]) {
    const tab = await openDiffTabWith(ref, answers);
    expect([tab.drawn, tab.shown]).toEqual([[[...sides, "a.txt"]], []]);
  }
});

test("IDE diff tab: a file on the disk that could not be read is told in place of the diff", async () => {
  const noJson = { ok: true, status: 200, json: async () => { throw new SyntaxError("no JSON"); } };
  for (const [disk, sentence] of [
    [jsonAnswer(413, { error: "File too large to edit", maxBytes: 1 }), "File too large to edit"],
    [jsonAnswer(415, { error: "Binary file cannot be edited" }), "Binary file cannot be edited"],
    [jsonAnswer(400, { error: "Not a file" }), "Not a file"],
    [jsonAnswer(403, USER_DISABLED), OFF_SENTENCE],
    [{ ...noJson, ok: false, status: 502 }, "This version of the file could not be read"],
    [noJson, "The server's answer could not be read."],
    [null, "Could not reach the server. Check your connection, then try again."],
  ]) {
    const tab = await openDiffTabWith({ mode: "working" }, { HEAD: textAnswer("old") }, { disk });
    expect([tab.drawn, tab.shown]).toEqual([[], [["p", "muted", sentence]]]);
  }
});

test("IDE diff tab: a file that was deleted on the disk is an empty side", async () => {
  const { forbiddenRootDetail } = require("../backend/forbidden-root.ts");
  const detail = forbiddenRootDetail({ path: "/x/a.txt", subject: "path", mayBeMissing: true });
  for (const disk of [
    jsonAnswer(404, { error: "Cannot read file", reason: "not_found" }),
    jsonAnswer(403, { error: "Forbidden path", reason: "no_matching_root", ...detail, missing: true }),
  ]) {
    const tab = await openDiffTabWith({ mode: "working" }, { HEAD: textAnswer("old") }, { disk });
    expect([tab.asked, tab.drawn, tab.shown]).toEqual([["/x/a.txt"], [["old", "", "a.txt"]], []]);
  }
  // The same refusal without the field: a link that leads nowhere, for example.
  const disk = jsonAnswer(403, { error: "Forbidden path", reason: "no_matching_root", ...detail });
  const tab = await openDiffTabWith({ mode: "working" }, { HEAD: textAnswer("old") }, { disk });
  expect([tab.drawn, tab.shown]).toEqual([[], [["p", "muted", expect.stringContaining('"/x/a.txt" is outside')]]]);
});

test("IDE diff tab: without a known top folder no file is read, and the tab says so once", async () => {
  const { GIT_TOP_UNKNOWN_NOTICE } = require("./git-scm.js");
  for (const status of [{ root: null, rootInGrant: false, rootUnknown: true }, { error: "git status failed" }]) {
    const tab = await openDiffTabWith({ mode: "working" }, { HEAD: textAnswer("old") }, { status });
    expect([tab.asked, tab.drawn, tab.notices]).toEqual([[], [], []]);
    expect(tab.shown).toEqual([["p", "muted", GIT_TOP_UNKNOWN_NOTICE]]);
  }
});
