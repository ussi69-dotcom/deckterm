import { test, expect } from "bun:test";
import {
  planLauncherSessions,
  planRecentDirectories,
  planLauncherShortcuts,
  newTerminalHint,
  renderWorkspaceLauncher,
  planLauncherSetup,
  copyText,
} from "./workspace-launcher";
import { LAUNCHER_TIPS, planLauncherTips } from "./feature-guide";
import { KEYBOARD_SHORTCUTS } from "./keyboard-shortcuts";

const live = (id, cwd, lastActivityAt, extra = {}) => ({
  id,
  cwd,
  lastActivityAt,
  status: "active",
  sessionStatus: "active",
  ...extra,
});
const ended = (id, cwd, lastActivityAt) => ({
  id,
  cwd,
  lastActivityAt,
  status: "inactive",
  sessionStatus: "ended",
});

test("planLauncherSessions: live sessions first (newest first), then ended ones", () => {
  const sessions = planLauncherSessions([
    ended("e1", "/srv/old", 500),
    live("a", "/home/u/api", 100),
    live("b", "/home/u/web", 300),
    ended("e2", "/srv/older", 50),
  ]);
  expect(sessions.map((s) => s.id)).toEqual(["b", "a", "e1", "e2"]);
  expect(sessions[0]).toMatchObject({
    title: "web",
    cwd: "/home/u/web",
    kind: "attach",
    actionLabel: "Attach",
  });
  expect(sessions[2]).toMatchObject({
    kind: "open-here",
    actionLabel: "Open here",
  });
});

test("planLauncherSessions: resumable agent sessions come right after live ones (S3)", () => {
  const sessions = planLauncherSessions([
    ended("e1", "/srv/old", 900),
    {
      ...ended("r1", "/home/u/proj", 100),
      resume: { agent: "claude", mode: "exact", cwd: "/home/u/proj" },
    },
    live("a", "/home/u/api", 50),
    {
      ...ended("r2", "/home/u/cdx", 80),
      resume: { agent: "codex", mode: "pick", cwd: "/home/u/cdx" },
    },
  ]);
  expect(sessions.map((s) => s.id)).toEqual(["a", "r1", "r2", "e1"]);
  expect(sessions[1]).toMatchObject({ kind: "resume", actionLabel: "Resume" });
  expect(sessions[2]).toMatchObject({
    kind: "resume",
    actionLabel: "Resume (pick)",
  });
  expect(sessions[3]).toMatchObject({ kind: "open-here" });
});

test("planLauncherSessions: restorable closes say Restore; open tabs and junk are skipped; max 5", () => {
  const catalog = [
    live("closed", "/x", 900, { terminationScheduledAt: 123 }),
    live("open", "/y", 950),
    null,
    { cwd: "/no-id" },
    ...Array.from({ length: 8 }, (_, i) => live(`s${i}`, `/d${i}`, i)),
  ];
  const sessions = planLauncherSessions(catalog, { openIds: ["open"] });
  expect(sessions).toHaveLength(5);
  expect(sessions[0]).toMatchObject({
    id: "closed",
    kind: "attach",
    actionLabel: "Restore",
    restorable: true,
  });
  expect(sessions.some((s) => s.id === "open")).toBe(false);
  expect(planLauncherSessions(null)).toEqual([]);
});

test("planLauncherSessions: a custom title function wins (agent-attention titles)", () => {
  const sessions = planLauncherSessions(
    [live("a", "/p/q", 1, { name: "build" })],
    {
      titleOf: (s) => s.name || "?",
    },
  );
  expect(sessions[0].title).toBe("build");
});

test("planRecentDirectories: current dir first, then by activity, unique, max 5", () => {
  const dirs = planRecentDirectories({
    currentCwd: "/home/u/web/",
    catalog: [
      live("a", "/home/u/api", 100),
      live("b", "/home/u/web", 300),
      ended("c", "/srv/logs", 200),
      live("d", "", 400),
      live("e", "/tmp", 30),
      live("f", "/opt/tool", 10),
      live("g", "/var", 5),
    ],
  });
  expect(dirs.map((d) => d.path)).toEqual([
    "/home/u/web",
    "/srv/logs",
    "/home/u/api",
    "/tmp",
    "/opt/tool",
  ]);
  expect(dirs[0]).toEqual({ path: "/home/u/web", name: "web" });
  expect(planRecentDirectories({ currentCwd: "/" })).toEqual([
    { path: "/", name: "/" },
  ]);
  expect(planRecentDirectories()).toEqual([]);
});

test("the launcher's directories come from the server's list for this person, never from the browser's own record", async () => {
  // A record in the browser may be another person's: it is not an input.
  expect(
    planRecentDirectories({
      catalog: [live("a", "/home/u/api", 1)],
      registry: { r1: { cwd: "/srv/other", createdAt: 10 } },
    }).map((d) => d.path),
  ).toEqual(["/home/u/api"]);
  const app = await Bun.file(new URL("./app.js", import.meta.url)).text();
  const call = app.slice(app.indexOf("api.planRecentDirectories({"));
  expect(call.slice(0, call.indexOf("})"))).not.toContain("egistry");
});

test("the person's own recent folders follow the server's sessions, unique and within the limit", async () => {
  const recentFolders = [
    { cwd: "/home/u/web/", label: "web", lastUsedAt: 9 },
    { cwd: "/srv/one", label: "one", lastUsedAt: 8 },
    { cwd: "/srv/two", label: "two", lastUsedAt: 7 },
    { cwd: "/srv/three", label: "three", lastUsedAt: 6 },
  ];
  const paths = (input) => planRecentDirectories(input).map((d) => d.path);
  expect(paths({ currentCwd: "/home/u", catalog: [live("a", "/home/u/web", 1)], recentFolders })).toEqual([
    "/home/u",
    "/home/u/web",
    "/srv/one",
    "/srv/two",
    "/srv/three",
  ]);
  const many = Array.from({ length: 4 }, (_, i) => live(`s${i}`, `/d${i}`, 9 - i));
  expect(paths({ currentCwd: "/home/u", catalog: many, recentFolders })).toEqual(["/home/u", "/d0", "/d1", "/d2", "/d3"]);
  // No session listed: the launcher still offers more than the current folder.
  expect(paths({ currentCwd: "/home/u", recentFolders })).toHaveLength(5);
  expect(paths({ recentFolders: "junk" })).toEqual([]);
  expect(paths({ recentFolders: [null, {}] })).toEqual([]);
  // The page hands over the list the palette's Workspaces rows use.
  const app = await Bun.file(new URL("./app.js", import.meta.url)).text();
  const call = app.slice(app.indexOf("api.planRecentDirectories({"));
  expect(call.slice(0, call.indexOf("}),"))).toContain("recentFolders: this.loadRecentWorkspaceEntries()");
});

test("a page start drops the browser's record of sessions the server does not list for this person", async () => {
  const app = await Bun.file(new URL("./app.js", import.meta.url)).text();
  const cut = (from, to) => app.slice(app.indexOf(from), app.indexOf(to, app.indexOf(from)));
  const SessionRegistry = new Function(
    "localStorage",
    "dbg",
    `${cut("class SessionRegistry {", "\n// =====")}\nreturn SessionRegistry;`,
  );
  const start = async (answer) => {
    const kept = new Map([
      [
        "deckterm-session-registry",
        JSON.stringify({ old: { cwd: "/srv/other" }, closing: { cwd: "/home/u/api" } }),
      ],
    ]);
    const Registry = SessionRegistry(
      { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) },
      () => {},
    );
    const page = new Function(
      "fetch",
      "window",
      "dbg",
      "console",
      "setTimeout",
      `return ({\n${[
        "  async readTerminalList() {",
        "  showTerminalListUnread() {",
        "  isOpenOrOpening(id) {",
        "  async checkExistingTerminals() {",
      ]
        .map((from) => cut(from, "\n  }\n") + "\n  }")
        .join(",\n")}\n});`,
    )(async () => answer(), {}, () => {}, { error() {} }, (fn) => fn());
    page.terminals = new Map();
    page.workspaceIndex = 0;
    page.tabIndex = 0;
    page.sessionRegistry = new Registry();
    page.loadSetupStatus = async () => {};
    page.planLauncherSetup = () => null;
    page.createTerminal = async () => {};
    await page.checkExistingTerminals();
    return Object.keys(JSON.parse(kept.get("deckterm-session-registry")));
  };
  const list = (rows, status = 200) => ({ ok: status < 400, status, json: async () => rows });
  expect(await start(() => list([]))).toEqual([]);
  // A closed tab that can still be restored is this person's.
  expect(
    await start(() => list([live("closing", "/home/u/api", 1, { terminationScheduledAt: 9 })])),
  ).toEqual(["closing"]);
  // No list, no cleaning: a refusal or a lost connection says nothing.
  expect(await start(() => list({}, 503))).toEqual(["old", "closing"]);
  expect(
    await start(() => {
      throw new Error("offline");
    }),
  ).toEqual(["old", "closing"]);
});

test("planLauncherShortcuts picks the listed shortcuts in order, skipping unknown ids", () => {
  const shortcuts = [
    { id: "help", keys: [["Ctrl", "Shift", "?"]], label: "Keyboard shortcuts" },
    {
      id: "command-palette",
      keys: [["Ctrl", "Shift", "P"]],
      label: "Command palette",
    },
    { id: "mouse", gesture: "Drag", label: "Drag" },
  ];
  expect(
    planLauncherShortcuts(shortcuts, [
      "command-palette",
      "nope",
      "help",
      "mouse",
    ]),
  ).toEqual([
    {
      id: "command-palette",
      label: "Command palette",
      keys: ["Ctrl", "Shift", "P"],
    },
    { id: "help", label: "Keyboard shortcuts", keys: ["Ctrl", "Shift", "?"] },
  ]);
  expect(planLauncherShortcuts(null, ["help"])).toEqual([]);
});

test("newTerminalHint: Ctrl+N only where the browser lets it through", () => {
  expect(newTerminalHint({ standalone: true })).toEqual(["Ctrl", "N"]);
  // In a normal browser tab Ctrl+N opens a browser window; the launcher
  // focuses its button so Enter is the honest hint.
  expect(newTerminalHint({ standalone: false })).toEqual(["Enter"]);
  expect(newTerminalHint()).toEqual(["Enter"]);
});

function fakeDoc() {
  const make = (tag) => ({
    tag,
    className: "",
    textContent: "",
    dataset: {},
    children: [],
    attrs: {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      nodes.forEach((node) => this.children.push(node));
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    addEventListener() {},
  });
  return { createElement: make };
}

function walk(node, visit) {
  visit(node);
  (node.children || []).forEach((child) => walk(child, visit));
}

test("renderWorkspaceLauncher shows a quiet Good to know row with the tips", () => {
  const doc = fakeDoc();
  const root = doc.createElement("div");
  renderWorkspaceLauncher(root, doc, {
    sessions: [],
    directories: [],
    shortcuts: [],
    tips: planLauncherTips(LAUNCHER_TIPS, KEYBOARD_SHORTCUTS),
  });
  const found = [];
  walk(root, (node) => found.push(node));
  const tipsSection = found.find((n) => n.className === "launcher-tips");
  expect(tipsSection.attrs["aria-label"]).toBe("Good to know");
  const items = found.filter((n) => n.className === "launcher-tip");
  expect(items.map((n) => n.dataset.tipId)).toEqual([
    "palette",
    "compose",
    "tasks",
  ]);
  const paletteKeys = [];
  walk(items[0], (n) => {
    if (n.tag === "kbd") paletteKeys.push(n.textContent);
  });
  expect(paletteKeys).toEqual(["Ctrl", "Shift", "P"]);
});

test("renderWorkspaceLauncher: the normal launcher opens with the one-colour brand lockup", () => {
  const doc = fakeDoc();
  const root = doc.createElement("div");
  renderWorkspaceLauncher(root, doc, { sessions: [], directories: [] });
  const card = root.children[0];
  const brand = card.children[0];
  expect(brand.className).toBe("launcher-brand");
  const mark = brand.children.find((n) => n.className === "launcher-brand-mark");
  expect(mark.attrs["aria-hidden"]).toBe("true");
  expect(mark.innerHTML).toContain('fill="currentColor"');
  expect(mark.innerHTML).toContain('width="28"');
  expect(mark.innerHTML).not.toMatch(/#f5a524|#d98a00/i);
  const word = brand.children.find((n) => n.className === "launcher-brand-word");
  expect(word.textContent).toBe("deckterm");
  // The heading still follows the lockup.
  expect(card.children[1].className).toBe("launcher-header");
});

test("renderWorkspaceLauncher omits the tips row when there are none", () => {
  const doc = fakeDoc();
  const root = doc.createElement("div");
  renderWorkspaceLauncher(root, doc, { sessions: [], directories: [] });
  const found = [];
  walk(root, (node) => found.push(node));
  expect(found.some((n) => n.className === "launcher-tips")).toBe(false);
});

// Slice 3 (docs/plans/2026-12-12-first-run-and-installer.md): before an owner
// exists the launcher is a two-step setup card instead of a New terminal
// button that cannot work. Statuses below are GET /api/foundation/status
// payloads as the server sends them today.
const pendingStatus = (bootstrap, extra = {}) => ({
  runtime: { environment: "production", backendMode: "tmux", port: "4174" },
  auth: {
    actor: { id: "sub-1", email: "ana@example.com", source: "cloudflare_access" },
    user: null,
  },
  bootstrap: { bootstrapped: false, expectedEmail: null, ...bootstrap },
  roots: [],
  ...extra,
});

test("planLauncherSetup: token mode asks for the one-time token, step 2 waits", () => {
  const plan = planLauncherSetup(
    pendingStatus({ mode: "token", tokenPath: "/srv/dt/state/bootstrap-token" }),
  );
  expect(plan.kind).toBe("setup");
  expect(plan.title).toBe("Finish setting up this server");
  expect(plan.steps).toHaveLength(2);
  const [token, terminal] = plan.steps;
  expect(token.title).toBe("Paste the one-time token");
  expect(token.text).toBe(
    "DeckTerm wrote a one-time token to a file on this server. Read it there, signed in as the account DeckTerm runs under:",
  );
  // The command sits on its own line, with the real path.
  expect(token.command).toBe("cat /srv/dt/state/bootstrap-token");
  // The server does not send the expiry time yet: the card states the rule.
  expect(token.note).toBe("The token works for one hour after DeckTerm writes it.");
  expect(token.tokenInput).toBe(true);
  expect(token.action).toEqual({ id: "finish-setup", label: "Finish setup" });
  expect(terminal.title).toBe("Open your first terminal");
  expect(terminal.disabled).toBe(true);
  expect(terminal.action.id).toBe("open-first-terminal");
});

test("planLauncherSetup: an expired or missing token gives the renewal step", () => {
  const status = pendingStatus({
    mode: "token",
    tokenPath: "/srv/dt/state/bootstrap-token",
  });
  const expired = planLauncherSetup(status, {
    bootstrapError: "Bootstrap token expired",
  });
  const step = expired.steps[0];
  expect(step.title).toBe("Get a new one-time token");
  expect(step.text).toContain("/srv/dt/state/bootstrap-token");
  // The renewal is one command (installer slice 2); a restart also works.
  expect(step.command).toBe("bun scripts/setup-token.ts");
  expect(step.note.toLowerCase()).toContain("restart");
  expect(step.text.toLowerCase()).not.toContain("delete");
  expect(step.tokenInput).toBe(true);

  const missing = planLauncherSetup(status, {
    bootstrapError: "Bootstrap token not found",
  });
  expect(missing.steps[0].title).toBe("Get a new one-time token");
  expect(missing.steps[0].text.toLowerCase()).toContain("restart");
  // With no file the command refuses while a server runs: no command here.
  expect(missing.steps[0].command).toBeUndefined();

  const wrong = planLauncherSetup(status, {
    bootstrapError: "Invalid bootstrap token",
  });
  expect(wrong.steps[0].title).toBe("Paste the one-time token");
  expect(wrong.steps[0].error).toBe(
    "That token does not match the one in the file. Copy the whole line and try again.",
  );
});

test("planLauncherSetup: the expiry the server sends is shown, and a past one gives the renewal step", () => {
  const at = Date.parse("2026-12-12T16:30:00.000Z");
  const d = new Date(at);
  const pad2 = (n) => String(n).padStart(2, "0");
  const shown = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const status = pendingStatus({
    mode: "token",
    tokenPath: "/srv/dt/state/bootstrap-token",
    tokenExpiresAt: "2026-12-12T16:30:00.000Z",
  });

  const valid = planLauncherSetup(status, { now: at - 60_000 });
  expect(valid.steps[0].title).toBe("Paste the one-time token");
  expect(valid.steps[0].note).toBe(`The token is valid until ${shown}.`);

  // Past its time the card asks for a new token before any attempt fails.
  const past = planLauncherSetup(status, { now: at + 1 });
  expect(past.steps[0].title).toBe("Get a new one-time token");
  expect(past.steps[0].text).toContain(`(at ${shown})`);
  expect(past.steps[0].command).toBe("bun scripts/setup-token.ts");
  expect(past.steps[0].tokenInput).toBe(true);

  // A value that is not a time is never echoed; the default rule stands.
  const junk = planLauncherSetup(
    pendingStatus({
      mode: "token",
      tokenPath: "/srv/dt/state/bootstrap-token",
      tokenExpiresAt: "<img src=x onerror=alert(1)>",
    }),
    { now: at },
  );
  expect(junk.steps[0].note).toBe(
    "The token works for one hour after DeckTerm writes it.",
  );
  expect(JSON.stringify(junk)).not.toContain("onerror");
});

test("planLauncherSetup: env_admin mode is one button naming the identity", () => {
  const plan = planLauncherSetup(
    pendingStatus(
      { mode: "env_admin", expectedEmail: "owner@example.com" },
      {
        auth: {
          actor: {
            id: "sub-2",
            email: "owner@example.com",
            source: "cloudflare_access",
          },
          user: null,
        },
      },
    ),
  );
  const [owner, terminal] = plan.steps;
  expect(owner.tokenInput).toBe(false);
  expect(owner.action.id).toBe("finish-setup");
  expect(owner.action.label).toContain("owner@example.com");
  expect(owner.error || "").toBe("");
  expect(terminal.disabled).toBe(true);

  // Signed in as somebody else: say so before they click.
  const other = planLauncherSetup(
    pendingStatus({ mode: "env_admin", expectedEmail: "owner@example.com" }),
  );
  expect(other.steps[0].error).toContain("ana@example.com");
  expect(other.steps[0].error).toContain("owner@example.com");
});

test("planLauncherSetup: once setup succeeds, step 2 opens the first terminal", () => {
  const plan = planLauncherSetup(
    { ...pendingStatus({ mode: "complete" }), bootstrap: { bootstrapped: true } },
    { justFinished: true },
  );
  expect(plan.steps[0].done).toBe(true);
  expect(plan.steps[0].action).toBe(null);
  expect(plan.steps[1].disabled).toBe(false);
});

test("planLauncherSetup: a bootstrapped or unknown status keeps the normal launcher", () => {
  expect(
    planLauncherSetup({
      ...pendingStatus({}),
      bootstrap: { bootstrapped: true, mode: "complete" },
    }),
  ).toBe(null);
  expect(planLauncherSetup(null)).toBe(null);
  expect(planLauncherSetup(undefined)).toBe(null);
  expect(planLauncherSetup({ httpStatus: 500 })).toBe(null);
});

test("planLauncherSetup: where terminals work without an owner, no card until a refusal proves otherwise", () => {
  // The cloudflare-tunnel edge and the development flags let terminals
  // through before bootstrap; the status payload cannot tell the flags apart,
  // so a development runtime only shows the card after a real refusal.
  const tunnel = pendingStatus(
    { mode: "token", tokenPath: "/t" },
    {
      auth: {
        actor: { id: "a@b.c", email: "a@b.c", source: "cloudflare_tunnel" },
        user: null,
      },
    },
  );
  const dev = pendingStatus(
    { mode: "token", tokenPath: "/t" },
    { runtime: { environment: "development" } },
  );
  expect(planLauncherSetup(tunnel)).toBe(null);
  expect(planLauncherSetup(dev)).toBe(null);
  expect(planLauncherSetup(dev, { refused: true }).kind).toBe("setup");
});

test("planLauncherSetup: a 401 explains the sign-in failure with the reason code", () => {
  const plan = planLauncherSetup({
    httpStatus: 401,
    reason: "cloudflare_access_required",
  });
  expect(plan.kind).toBe("signed-out");
  expect(plan.title).toBe("This server could not sign you in");
  expect(plan.text).toContain("cloudflare_access_required");
  expect(plan.text.toLowerCase()).toContain("doctor");
  expect(plan.steps).toEqual([]);

  // A bare text 401 (no reason field) still says what happened.
  const bare = planLauncherSetup({ httpStatus: 401 });
  expect(bare.kind).toBe("signed-out");
  expect(bare.text).toContain("401");
});

test("renderWorkspaceLauncher: the setup card replaces New terminal and its lists", () => {
  const doc = fakeDoc();
  const root = doc.createElement("div");
  const setup = planLauncherSetup(
    pendingStatus({ mode: "token", tokenPath: "/srv/dt/state/bootstrap-token" }),
  );
  renderWorkspaceLauncher(root, doc, { sessions: [], directories: [], setup });
  const found = [];
  walk(root, (node) => found.push(node));
  expect(found.some((n) => n.id === "launcher-new-terminal")).toBe(false);
  expect(found.some((n) => n.className === "launcher-columns")).toBe(false);
  const title = found.find((n) => n.className === "launcher-title");
  expect(title.textContent).toBe("Finish setting up this server");
  const input = found.find((n) => n.id === "launcher-setup-token");
  expect(input.type).toBe("password");
  const open = found.find((n) => n.id === "launcher-open-first-terminal");
  expect(open.disabled).toBe(true);
  expect(found.some((n) => n.id === "launcher-finish-setup")).toBe(true);
});

test("renderWorkspaceLauncher: the setup card opens with the same brand lockup", () => {
  const doc = fakeDoc();
  const root = doc.createElement("div");
  const setup = planLauncherSetup(
    pendingStatus({ mode: "token", tokenPath: "/srv/dt/state/bootstrap-token" }),
  );
  renderWorkspaceLauncher(root, doc, { setup });
  const card = root.children[0];
  expect(card.className).toBe("launcher-card launcher-setup");
  const brand = card.children[0];
  expect(brand.className).toBe("launcher-brand");
  const mark = brand.children.find((n) => n.className === "launcher-brand-mark");
  expect(mark.innerHTML).toContain('fill="currentColor"');
  expect(brand.children.at(-1).textContent).toBe("deckterm");
  expect(card.children[1].className).toBe("launcher-header");
});

test("renderWorkspaceLauncher: the signed-out card offers no terminal button", () => {
  const doc = fakeDoc();
  const root = doc.createElement("div");
  renderWorkspaceLauncher(root, doc, {
    setup: planLauncherSetup({ httpStatus: 401 }),
  });
  const found = [];
  walk(root, (node) => found.push(node));
  expect(found.some((n) => n.id === "launcher-new-terminal")).toBe(false);
  expect(found.some((n) => n.id === "launcher-open-first-terminal")).toBe(false);
  const title = found.find((n) => n.className === "launcher-title");
  expect(title.textContent).toBe("This server could not sign you in");
});

// Round 2: until step 1 is done, step 2's button reads as unavailable (the
// neutral secondary look, no green) and is a real disabled button.
test("renderWorkspaceLauncher: step 2 is neutral and disabled until step 1, then primary", () => {
  const find = (setup) => {
    const doc = fakeDoc();
    const root = doc.createElement("div");
    renderWorkspaceLauncher(root, doc, { setup });
    const found = [];
    walk(root, (node) => found.push(node));
    return found.find((n) => n.id === "launcher-open-first-terminal");
  };
  const waiting = find(
    planLauncherSetup(pendingStatus({ mode: "token", tokenPath: "/t" })),
  );
  expect(waiting.disabled).toBe(true);
  expect(waiting.tabIndex).toBe(-1);
  expect(waiting.className.split(" ")).toContain("btn-secondary");
  expect(waiting.className.split(" ")).not.toContain("btn-primary");

  const ready = find(
    planLauncherSetup(
      { ...pendingStatus({}), bootstrap: { bootstrapped: true } },
      { justFinished: true },
    ),
  );
  expect(ready.disabled).toBe(false);
  expect(ready.className.split(" ")).toContain("btn-primary");
  expect(ready.className.split(" ")).not.toContain("btn-secondary");
});

// Round 3: step 1 names the token file once (in the command), and the
// heading changes once setup is done.
test("planLauncherSetup: step 1 names the token file exactly once", () => {
  const path = "/srv/dt/state/bootstrap-token";
  const count = (step) =>
    [step.title, step.text, step.command, step.note, step.error]
      .filter(Boolean)
      .join("\n")
      .split(path).length - 1;
  const status = pendingStatus({ mode: "token", tokenPath: path });
  expect(count(planLauncherSetup(status).steps[0])).toBe(1);
  expect(
    count(
      planLauncherSetup(status, { bootstrapError: "Invalid bootstrap token" })
        .steps[0],
    ),
  ).toBe(1);
  // A path a shell would split is quoted in the command.
  const spaced = planLauncherSetup(
    pendingStatus({ mode: "token", tokenPath: "/srv/my state/bootstrap-token" }),
  );
  expect(spaced.steps[0].command).toBe("cat '/srv/my state/bootstrap-token'");
});

test("planLauncherSetup: after setup the heading says the server is set up", () => {
  const plan = planLauncherSetup(
    { ...pendingStatus({}), bootstrap: { bootstrapped: true } },
    { justFinished: true },
  );
  expect(plan.title).toBe("This server is set up");
  expect(plan.text).toBe("One step left: open your first terminal.");
});

test("renderWorkspaceLauncher: the command is its own code line, Copy only with a copy handler", () => {
  const render = (handlers) => {
    const doc = fakeDoc();
    const root = doc.createElement("div");
    renderWorkspaceLauncher(
      root,
      doc,
      { setup: planLauncherSetup(pendingStatus({ mode: "token", tokenPath: "/t/x" })) },
      handlers,
    );
    const found = [];
    walk(root, (node) => found.push(node));
    return found;
  };
  const plain = render({});
  const code = plain.find((n) => n.className === "launcher-setup-command");
  expect(code.tag).toBe("code");
  expect(code.textContent).toBe("cat /t/x");
  expect(plain.some((n) => n.id === "launcher-copy-command")).toBe(false);
  const withCopy = render({ onCopyCommand() {} });
  const copy = withCopy.find((n) => n.id === "launcher-copy-command");
  expect(copy.textContent).toBe("Copy");
  const note = withCopy.find((n) => n.className === "launcher-setup-note");
  expect(note.textContent).toBe("The token works for one hour after DeckTerm writes it.");
});

// --- Hostile values stay text (regression guard) ------------------------------
// Names, folders and agent words come from terminal output or the host. These
// guards pin that they reach the page as text, never as markup.

const HOSTILE = [
  "<img src=x onerror=alert(1)>",
  '"><b style="position:fixed;inset:0">x</b>',
  "'></a><a href=\"//example.invalid\">",
  "</span><script>1</script>",
];

// A document stub that refuses markup built from values: setting innerHTML
// fails the test. The one exception is the brand mark, whose markup is a
// constant (brand-mark.js) and must not contain any of the forbidden values.
function strictDoc(forbidden = []) {
  const doc = fakeDoc();
  const make = doc.createElement;
  return {
    createElement(tag) {
      const node = make(tag);
      Object.defineProperty(node, "innerHTML", {
        set(value) {
          const markup = String(value).trim();
          const constantMark =
            node.className === "launcher-brand-mark" &&
            /^<svg[\s\S]*<\/svg>$/.test(markup) &&
            !forbidden.some((v) => markup.includes(v));
          if (!constantMark) {
            throw new Error("innerHTML used for a name or a folder");
          }
        },
      });
      return node;
    },
  };
}

const launcherModel = (value) => ({
  sessions: [
    {
      id: value,
      title: value,
      cwd: `/srv/${value}`,
      kind: "attach",
      actionLabel: "Attach",
      restorable: false,
    },
  ],
  directories: [{ path: `/home/${value}`, name: value }],
  shortcuts: [],
});

const launcherShape = (root) => {
  const shape = [];
  walk(root, (n) => shape.push(`${n.tag}.${n.className}`));
  return shape;
};

for (const hostile of HOSTILE) {
  test(`renderWorkspaceLauncher keeps ${JSON.stringify(hostile)} as text in every field`, () => {
    const plainRoot = strictDoc().createElement("div");
    renderWorkspaceLauncher(plainRoot, strictDoc(), launcherModel("plain"));
    const doc = strictDoc([hostile]);
    const root = doc.createElement("div");
    renderWorkspaceLauncher(root, doc, launcherModel(hostile));

    // Same nodes as for a plain value: nothing extra was created.
    expect(launcherShape(root)).toEqual(launcherShape(plainRoot));

    const found = [];
    walk(root, (n) => found.push(n));
    const rows = found.filter((n) => n.className === "launcher-row");
    const sessionRow = rows.find((n) => "sessionId" in n.dataset);
    const dirRow = rows.find((n) => "directory" in n.dataset);
    const textOf = (row, cls) => {
      const hit = [];
      walk(row, (n) => n.className === cls && hit.push(n.textContent));
      return hit;
    };

    // Session: id and tooltip round-trip, title and folder are text.
    expect(sessionRow.dataset.sessionId).toBe(hostile);
    expect(sessionRow.title).toBe(`Attach /srv/${hostile}`);
    expect(textOf(sessionRow, "launcher-row-title")).toEqual([hostile]);
    expect(textOf(sessionRow, "launcher-row-meta")).toEqual([`/srv/${hostile}`]);

    // Recent folder: path round-trips, name and path are text.
    expect(dirRow.dataset.directory).toBe(`/home/${hostile}`);
    expect(dirRow.title).toBe(`New terminal in /home/${hostile}`);
    expect(textOf(dirRow, "launcher-row-title")).toEqual([hostile]);
    expect(textOf(dirRow, "launcher-row-meta")).toEqual([`/home/${hostile}`]);
  });
}

// --- Adding a colleague: a person without an account -----------------------
// docs/plans/2026-12-22-access-add-colleague-design.md. A person who passed
// Cloudflare Access but has no DeckTerm account gets a card with their own
// e-mail and ID (auth.notInvited), never the normal launcher.

const notInvitedStatus = (auth = {}) => ({
  runtime: { environment: "production", backendMode: "tmux", port: "4174" },
  auth: {
    actor: { id: "sub-42", email: "ana@example.com", source: "cloudflare_access" },
    user: null,
    notInvited: true,
    ...auth,
  },
  bootstrap: { bootstrapped: true, mode: "complete", expectedEmail: null },
  roots: [],
});

test("planLauncherSetup: a person without an account gets the card with their e-mail and ID", () => {
  const plan = planLauncherSetup(notInvitedStatus());
  expect(plan).toEqual({
    kind: "not-invited",
    title: "You do not have a DeckTerm account yet",
    text: "You passed Cloudflare Access as ana@example.com, but the DeckTerm owner has not added you yet. Send them your ID; once they add you, reload this page.",
    accountId: "sub-42",
    steps: [],
    action: { id: "reload", label: "Reload page" },
  });
});

test("planLauncherSetup: no account card without the flag, for a known person, or before bootstrap", () => {
  const { notInvited, ...noFlag } = notInvitedStatus().auth;
  expect(planLauncherSetup({ ...notInvitedStatus(), auth: noFlag })).toBe(null);
  expect(
    planLauncherSetup(
      notInvitedStatus({
        user: { id: "u1", role: "member", disabled: false },
        notInvited: undefined,
      }),
    ),
  ).toBe(null);
  // Only the exact value true counts.
  expect(planLauncherSetup(notInvitedStatus({ notInvited: "yes" }))).toBe(null);
  // Before bootstrap the setup card applies, whatever the flag says.
  const pending = {
    ...notInvitedStatus(),
    bootstrap: { bootstrapped: false, mode: "token", tokenPath: "/t", expectedEmail: null },
  };
  expect(planLauncherSetup(pending).kind).toBe("setup");
});

function listeningDoc() {
  const doc = fakeDoc();
  const make = doc.createElement;
  return {
    createElement(tag) {
      const node = make(tag);
      node.listeners = {};
      node.addEventListener = (type, fn) => {
        node.listeners[type] = fn;
      };
      return node;
    },
  };
}

test("renderWorkspaceLauncher: the account card shows the ID in a code element, Copy and Reload", async () => {
  const doc = listeningDoc();
  const root = doc.createElement("div");
  const copied = [];
  let answer = true;
  let reloads = 0;
  renderWorkspaceLauncher(
    root,
    doc,
    { sessions: [], directories: [], setup: planLauncherSetup(notInvitedStatus()) },
    {
      onCopyText: async (text) => {
        copied.push(text);
        return answer;
      },
      onReload: () => reloads++,
    },
  );
  const found = [];
  walk(root, (node) => found.push(node));
  expect(found.some((n) => n.id === "launcher-new-terminal")).toBe(false);
  expect(found.find((n) => n.className === "launcher-title").textContent).toBe(
    "You do not have a DeckTerm account yet",
  );
  const id = found.find((n) => n.id === "launcher-account-id");
  expect(id.tag).toBe("code");
  expect(id.textContent).toBe("sub-42");
  const copy = found.find((n) => n.id === "launcher-copy-id");
  const note = found.find((n) => n.id === "launcher-copy-id-note");
  expect(copy.textContent).toBe("Copy");
  expect(note.textContent).toBe("");

  await copy.listeners.click();
  expect(copied).toEqual(["sub-42"]);
  expect(copy.textContent).toBe("Copied");
  expect(note.textContent).toBe("");

  answer = false;
  await copy.listeners.click();
  expect(copy.textContent).toBe("Copy");
  expect(note.textContent).toBe("Copy did not work. Select the ID and copy it.");

  const reload = found.find((n) => n.id === "launcher-reload");
  reload.listeners.click();
  expect(reloads).toBe(1);
});

test("copyText: true when the clipboard took the text, false when it refused or is missing", async () => {
  const taken = [];
  expect(await copyText("sub-42", { writeText: async (t) => void taken.push(t) })).toBe(true);
  expect(taken).toEqual(["sub-42"]);
  expect(
    await copyText("sub-42", {
      writeText: async () => {
        throw new Error("denied");
      },
    }),
  ).toBe(false);
  expect(await copyText("sub-42", undefined)).toBe(false);
});

for (const hostile of HOSTILE) {
  test(`the account card keeps ${JSON.stringify(hostile)} as text`, () => {
    const doc = strictDoc([hostile]);
    const root = doc.createElement("div");
    const setup = planLauncherSetup(
      notInvitedStatus({
        actor: { id: hostile, email: hostile, source: "cloudflare_access" },
      }),
    );
    renderWorkspaceLauncher(root, doc, { setup }, { onCopyText: async () => true });
    const found = [];
    walk(root, (n) => found.push(n));
    expect(found.find((n) => n.id === "launcher-account-id").textContent).toBe(hostile);
    expect(found.find((n) => n.className === "launcher-subtitle").textContent).toContain(
      `as ${hostile},`,
    );
  });
}

// --- A person whose account is turned off ---------------------------------
// In the Access and tunnel sign-in modes the status answer says so as
// auth.user.disabled; the card replaces the launcher, whose New terminal
// button could only be refused.

const accountOffStatus = (auth = {}) => ({
  runtime: { environment: "production", backendMode: "tmux", port: "4174" },
  auth: {
    actor: { id: "sub-42", email: "ana@example.com", source: "cloudflare_access" },
    user: { id: "u1", role: "member", disabled: true },
    ...auth,
  },
  bootstrap: { bootstrapped: true, mode: "complete", expectedEmail: null },
  roots: [],
});
const ACCOUNT_OFF_TEXT =
  "Your DeckTerm account is turned off. The DeckTerm owner or an administrator can turn it on again in Settings, Users; then sign in again.";

test("planLauncherSetup: a person whose account is turned off gets one card with Reload page", () => {
  const card = {
    kind: "account-off",
    title: "You cannot use DeckTerm right now",
    text: ACCOUNT_OFF_TEXT,
    steps: [],
    action: { id: "reload", label: "Reload page" },
  };
  expect(planLauncherSetup(accountOffStatus())).toEqual(card);
  const tunnel = { id: "ana@example.com", email: "ana@example.com", source: "cloudflare_tunnel" };
  expect(planLauncherSetup(accountOffStatus({ actor: tunnel }))).toEqual(card);
});

test("planLauncherSetup: no such card for an enabled person, in company sign-in, or for a failed sign-in", () => {
  const user = (disabled) => ({ id: "u1", role: "member", disabled });
  expect(planLauncherSetup(accountOffStatus({ user: user(false) }))).toBe(null);
  expect(planLauncherSetup(accountOffStatus({ user: user("true") }))).toBe(null);
  expect(planLauncherSetup(accountOffStatus({ actor: { id: "x", source: "oidc" } }))).toBe(null);
  expect(planLauncherSetup({ ...accountOffStatus(), httpStatus: 401 }).kind).toBe("signed-out");
});

test("renderWorkspaceLauncher: the card of a turned-off account has one button, which reloads", () => {
  const doc = listeningDoc();
  const root = doc.createElement("div");
  let reloads = 0;
  renderWorkspaceLauncher(
    root,
    doc,
    { sessions: [], directories: [], setup: planLauncherSetup(accountOffStatus()) },
    { onReload: () => reloads++ },
  );
  const found = [];
  walk(root, (node) => found.push(node));
  const buttons = found.filter((n) => n.tag === "button");
  expect(buttons.map((n) => [n.id, n.textContent])).toEqual([["launcher-reload", "Reload page"]]);
  expect(found.find((n) => n.className === "launcher-subtitle").textContent).toBe(ACCOUNT_OFF_TEXT);
  buttons[0].listeners.click();
  expect(reloads).toBe(1);
});

for (const hostile of HOSTILE) {
  test(`the card of a turned-off account never takes ${JSON.stringify(hostile)} as markup`, () => {
    const doc = strictDoc([hostile]);
    const root = doc.createElement("div");
    const setup = planLauncherSetup(
      accountOffStatus({
        actor: { id: hostile, email: hostile, source: "cloudflare_access" },
        user: { id: hostile, role: hostile, disabled: true },
      }),
    );
    expect(setup.kind).toBe("account-off");
    renderWorkspaceLauncher(root, doc, { setup }, {});
    const found = [];
    walk(root, (n) => found.push(n));
    expect(found.find((n) => n.className === "launcher-subtitle").textContent).toBe(ACCOUNT_OFF_TEXT);
  });
}
