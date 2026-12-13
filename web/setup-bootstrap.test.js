import { expect, test } from "bun:test";
import {
  buildBootstrapRequest,
  formatTokenExpiry,
  planBootstrapAction,
  planSetupProfileRequest,
  setupProfileStateAfterReport,
  setupProfileStateOnOpen,
} from "./setup-bootstrap";

test("no action once bootstrapped, or when status is unknown", () => {
  expect(planBootstrapAction({ bootstrapped: true, mode: "token" })).toBeNull();
  expect(planBootstrapAction(null)).toBeNull();
  expect(planBootstrapAction(undefined)).toBeNull();
  expect(planBootstrapAction({ mode: "token" })).toBeNull();
});

test("env_admin mode → one-click finish naming the expected identity", () => {
  expect(
    planBootstrapAction({
      bootstrapped: false,
      mode: "env_admin",
      expectedEmail: "owner@example.com",
    }),
  ).toEqual({
    label: "Finish setup",
    needsToken: false,
    hint: "Signs in owner@example.com as the first owner.",
  });
});

test("token mode → token field plus where to find the token and its TTL", () => {
  const plan = planBootstrapAction({
    bootstrapped: false,
    mode: "token",
    tokenPath: "/srv/deckterm/state/bootstrap-token",
  });
  expect(plan.needsToken).toBe(true);
  expect(plan.hint).toContain("/srv/deckterm/state/bootstrap-token");
  expect(plan.hint).toContain("1 hour");
});

test("token mode without a known path falls back to the documented default", () => {
  const plan = planBootstrapAction({ bootstrapped: false, mode: "token" });
  expect(plan.hint).toContain("$DECKTERM_STATE_DIR/bootstrap-token");
});

test("request body carries a trimmed token or nothing", () => {
  expect(buildBootstrapRequest("  abc123 \n")).toEqual({ token: "abc123" });
  expect(buildBootstrapRequest("")).toEqual({});
  expect(buildBootstrapRequest(undefined)).toEqual({});
});

test("token mode with an expiry → the hint names the expiry time and the renewal command", () => {
  const expiresAt = "2026-12-12T15:30:00.000Z";
  const plan = planBootstrapAction(
    {
      bootstrapped: false,
      mode: "token",
      tokenPath: "/srv/deckterm/state/bootstrap-token",
      tokenExpiresAt: expiresAt,
    },
    { now: Date.parse("2026-12-12T15:00:00.000Z") },
  );
  expect(plan.needsToken).toBe(true);
  expect(plan.hint).toContain("/srv/deckterm/state/bootstrap-token");
  expect(plan.hint).toContain(`valid until ${formatTokenExpiry(expiresAt)}`);
  expect(plan.hint).toContain("bun scripts/setup-token.ts");
  expect(plan.hint).not.toContain("restart the service to mint");
  expect(plan.hint).not.toMatch(/expired/i);
});

test("an expired token → 'expired' wording with the renewal step", () => {
  const expiresAt = "2026-12-12T15:30:00.000Z";
  const plan = planBootstrapAction(
    {
      bootstrapped: false,
      mode: "token",
      tokenPath: "/srv/deckterm/state/bootstrap-token",
      tokenExpiresAt: expiresAt,
    },
    { now: Date.parse("2026-12-12T16:00:00.000Z") },
  );
  expect(plan.needsToken).toBe(true);
  expect(plan.hint).toContain(`expired at ${formatTokenExpiry(expiresAt)}`);
  expect(plan.hint).toContain("bun scripts/setup-token.ts");
  expect(plan.hint).toContain("restart DeckTerm");
  expect(plan.hint).toContain("/srv/deckterm/state/bootstrap-token");
});

test("an expiry that is not a time is never echoed into the hint", () => {
  const plan = planBootstrapAction({
    bootstrapped: false,
    mode: "token",
    tokenPath: "/t/bootstrap-token",
    tokenExpiresAt: "<img src=x onerror=alert(1)>",
  });
  expect(plan.hint).not.toContain("<img");
  expect(plan.hint).not.toMatch(/expired/i);
  expect(plan.hint).toContain("bun scripts/setup-token.ts");
  expect(formatTokenExpiry("not a time")).toBeNull();
  expect(formatTokenExpiry(undefined)).toBeNull();
});

// ── Setup panel: a failed check after a good one ──────────────────────────
//
// renderSetupReport (web/app.js) moves the checks and recommendations into
// the details section on a good report. A failed check used to empty that
// section, which dropped both from the page, so every later check found
// nothing to render into and the panel stayed blank until a reload. The test
// runs the method's own text from app.js against a small stand-in page.

import { readFileSync } from "node:fs";

function appMethod(name, params, { isAsync = false, globals = {} } = {}) {
  const src = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const head = `\n  ${isAsync ? "async " : ""}${name}(${params}) {\n`;
  const start = src.indexOf(head);
  if (start < 0) throw new Error(`app.js has no method ${name}`);
  const bodyStart = start + head.length;
  const body = src.slice(bodyStart, src.indexOf("\n  }\n", bodyStart));
  const names = Object.keys(globals);
  return new Function(
    ...names,
    `return ${isAsync ? "async " : ""}function (${params}) {\n${body}\n};`,
  )(...names.map((key) => globals[key]));
}

function setupPage() {
  class Node {
    constructor(tag, id = "") {
      this.tagName = tag;
      this.id = id;
      this.parent = null;
      this.children = [];
      this.attrs = {};
      this.className = "";
      this.dataset = {};
      this.text = "";
    }
    get textContent() {
      return this.text + this.children.map((child) => child.textContent).join("");
    }
    set textContent(value) {
      this.replaceChildren();
      this.text = String(value);
    }
    adopt(node) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
      node.parent = this;
      this.children.push(node);
    }
    append(...nodes) {
      nodes.forEach((node) => this.adopt(node));
    }
    appendChild(node) {
      this.adopt(node);
      return node;
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parent = null;
      this.children = [];
      this.text = "";
      nodes.forEach((node) => this.adopt(node));
    }
    setAttribute(key, value) {
      this.attrs[key] = String(value);
    }
    removeAttribute(key) {
      delete this.attrs[key];
    }
    hasAttribute(key) {
      return key in this.attrs;
    }
    closest(selector) {
      for (let node = this; node; node = node.parent) {
        if (node.className.split(" ").includes(selector.replace(/^\./, ""))) return node;
      }
      return null;
    }
  }
  // The Setup panel's sections as web/index.html declares them.
  const panel = new Node("section", "setup-panel");
  for (const id of ["setup-summary", "setup-wizard", "setup-remediations", "setup-snippets", "setup-checks", "setup-recommendations"]) {
    panel.appendChild(new Node("div", id));
  }
  const outputSection = new Node("section");
  outputSection.className = "setup-output";
  outputSection.appendChild(new Node("pre", "setup-output-text"));
  panel.appendChild(outputSection);
  const find = (node, id) => {
    if (node.id === id) return node;
    for (const child of node.children) {
      const hit = find(child, id);
      if (hit) return hit;
    }
    return null;
  };
  const document = {
    getElementById: (id) => find(panel, id),
    createElement: (tag) => new Node(tag),
  };
  const owner = {
    renderSetupCurrentConfig(report, target) {
      target.appendChild(document.createElement("p")).textContent = `Status ${report.status}`;
    },
    renderSetupWizard(plan, targets) {
      targets.snippets.appendChild(document.createElement("article")).textContent = "Snippet";
    },
    renderSetupOutputSection(text) {
      const section = document.createElement("section");
      section.textContent = text;
      return section;
    },
  };
  owner.renderSetupReport = appMethod("renderSetupReport", "report", { globals: { document } });
  return { document, owner };
}

test("the Setup panel renders a good check after a failed check that followed a good one", () => {
  const { document, owner } = setupPage();
  const good = {
    status: "ready",
    wizard: {},
    checks: [{ status: "passed", message: "Port answers" }],
    recommendations: ["Keep the unit"],
  };
  owner.renderSetupReport(good);
  owner.renderSetupReport(null);
  expect(document.getElementById("setup-summary").textContent).toContain("Doctor has not run yet");
  // Both sections are still in the page after the failed check.
  expect(document.getElementById("setup-checks")).not.toBeNull();
  expect(document.getElementById("setup-recommendations")).not.toBeNull();

  owner.renderSetupReport(good);
  expect(document.getElementById("setup-summary").textContent).toBe("Status ready");
  expect(document.getElementById("setup-checks").textContent).toContain("Port answers");
  expect(document.getElementById("setup-recommendations").textContent).toContain("Keep the unit");
});

// ── Setup panel: which publishing profile a check asks about ──────────────
//
// Production finding (13 December 2026): on a server running in the
// cloudflare-access mode, a freshly opened Setup said "needs changes" and
// proposed switching to Cloudflare Tunnel (edge access only). The panel read
// the list "Publishing profile", which always holds one of its options, and
// so asked the server about the list's first profile. Only a profile the
// person picked may be named; otherwise the server checks against the
// profile it runs.

test("planSetupProfileRequest: a check names only the person's pick; apply writes the pick, else the running profile, else nothing", () => {
  expect(planSetupProfileRequest({})).toEqual({ doctor: null, apply: null });
  expect(planSetupProfileRequest({ pickedProfile: null, runningProfile: "cloudflare-access" })).toEqual({
    doctor: null,
    apply: "cloudflare-access",
  });
  expect(planSetupProfileRequest({ pickedProfile: "nginx", runningProfile: "cloudflare-access" })).toEqual({
    doctor: "nginx",
    apply: "nginx",
  });
  // The list's first entry ("the profile this server runs") is no pick.
  expect(planSetupProfileRequest({ pickedProfile: "", runningProfile: "local" })).toEqual({ doctor: null, apply: "local" });
  expect(planSetupProfileRequest({ pickedProfile: "  ", runningProfile: null })).toEqual({ doctor: null, apply: null });
});

test("setupProfileStateAfterReport: a report made without a pick names the running profile; one made for a pick does not", () => {
  const running = { status: "ready", wizard: { profile: "cloudflare-access" } };
  expect(setupProfileStateAfterReport({ report: running, pickedProfile: null, runningProfile: null })).toEqual({
    report: running,
    reportPicked: false,
    runningProfile: "cloudflare-access",
  });
  const picked = { status: "warning", wizard: { profile: "cloudflare-tunnel" } };
  expect(
    setupProfileStateAfterReport({ report: picked, pickedProfile: "cloudflare-tunnel", runningProfile: "cloudflare-access" }),
  ).toEqual({ report: picked, reportPicked: true, runningProfile: "cloudflare-access" });
  // A report without a profile keeps what was known.
  expect(setupProfileStateAfterReport({ report: { status: "failed" }, pickedProfile: null, runningProfile: "nginx" })).toEqual({
    report: { status: "failed" },
    reportPicked: false,
    runningProfile: "nginx",
  });
});

test("setupProfileStateOnOpen: reopening forgets the pick and drops a report made for it, and keeps a report of the running profile", () => {
  const picked = { status: "warning", wizard: { profile: "cloudflare-tunnel" } };
  expect(setupProfileStateOnOpen({ report: picked, reportPicked: true, pickedProfile: "cloudflare-tunnel", runningProfile: "cloudflare-access" })).toEqual({
    pickedProfile: null,
    report: null,
    reportPicked: false,
    runningProfile: null,
    listValue: "",
  });
  const running = { status: "ready", wizard: { profile: "cloudflare-access" } };
  expect(setupProfileStateOnOpen({ report: running, reportPicked: false, pickedProfile: null })).toEqual({
    pickedProfile: null,
    report: running,
    reportPicked: false,
    runningProfile: "cloudflare-access",
    listValue: "cloudflare-access",
  });
  expect(setupProfileStateOnOpen({})).toEqual({
    pickedProfile: null,
    report: null,
    reportPicked: false,
    runningProfile: null,
    listValue: "",
  });
});

// The Setup panel's own methods from app.js against a stand-in page whose
// list shows its first profile, as a browser shows an untouched list.
async function setupProfilePanel() {
  const SetupBootstrap = await import("./setup-bootstrap");
  const list = { value: "cloudflare-tunnel" };
  const origin = { value: "" };
  const document = {
    getElementById: (id) => (id === "setup-profile" ? list : id === "setup-public-origin" ? origin : null),
  };
  const requests = [];
  let answer = { status: "ready", wizard: { profile: "cloudflare-access" } };
  let refusal = null;
  const fetch = async (url, init = {}) => {
    requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
    if (refusal && url.startsWith("/api/onboarding/apply")) {
      return { ok: false, status: 409, json: async () => refusal };
    }
    const report = url.startsWith("/api/onboarding/apply") ? { report: answer } : answer;
    return { ok: true, json: async () => report };
  };
  const window = { SetupBootstrap };
  const globals = { document, fetch, window };
  const owner = {
    setupState: { report: null, applyResult: null, loading: false, pickedProfile: null, runningProfile: null, reportPicked: false },
    statuses: [],
    setSetupStatus(text) {
      this.statuses.push(text);
    },
    renderSetupReport() {},
    // The New-terminal folder field holds a folder; Apply must not send it.
    getCurrentDirectoryValue: () => "/srv/acme",
  };
  owner.runSetupDoctor = appMethod("runSetupDoctor", "", { isAsync: true, globals });
  owner.applySetupProfile = appMethod("applySetupProfile", "", { isAsync: true, globals });
  // A method app.js lacks fails the test that calls it, not every test.
  const method = (name, params) => {
    try {
      return appMethod(name, params, { globals });
    } catch (err) {
      return () => {
        throw err;
      };
    }
  };
  owner.pickSetupProfile = method("pickSetupProfile", "value");
  owner.resetSetupProfileForOpen = method("resetSetupProfileForOpen", "");
  return { owner, list, requests, setAnswer: (next) => (answer = next), setRefusal: (next) => (refusal = next) };
}

const profileOf = (url) => new URL(url, "http://x").searchParams.get("profile");

test("a freshly opened Setup checks the server against the profile it runs, not the list's first profile", async () => {
  const { owner, requests } = await setupProfilePanel();
  await owner.runSetupDoctor();
  expect(requests).toHaveLength(1);
  expect(requests[0].url.startsWith("/api/onboarding/doctor")).toBe(true);
  expect(profileOf(requests[0].url)).toBeNull();
  expect(owner.setupState.runningProfile).toBe("cloudflare-access");
  expect(owner.statuses.at(-1)).toBe("Doctor finished: ready");
});

test("only a profile the person picked is named in a check, and choosing the first entry again goes back to the running profile", async () => {
  const { owner, requests, setAnswer } = await setupProfilePanel();
  owner.pickSetupProfile("nginx");
  setAnswer({ status: "warning", wizard: { profile: "nginx" } });
  await owner.runSetupDoctor();
  expect(profileOf(requests[0].url)).toBe("nginx");
  owner.pickSetupProfile("");
  await owner.runSetupDoctor();
  expect(profileOf(requests[1].url)).toBeNull();
});

test("Apply safe settings writes the running profile when nothing was picked, and nothing before the first check", async () => {
  const { owner, requests } = await setupProfilePanel();
  await owner.applySetupProfile();
  expect(requests).toHaveLength(0);
  expect(owner.statuses.at(-1)).toContain("Press Check first");
  await owner.runSetupDoctor();
  await owner.applySetupProfile();
  expect(requests[1].url).toBe("/api/onboarding/apply");
  // The list still shows its first profile; that is not what gets written.
  expect(requests[1].body.profile).toBe("cloudflare-access");
  owner.pickSetupProfile("nginx");
  await owner.applySetupProfile();
  expect(requests[2].body.profile).toBe("nginx");
});

test("reopening Setup forgets the earlier pick and its report, and the next check uses the running profile again", async () => {
  const { owner, list, requests, setAnswer } = await setupProfilePanel();
  owner.pickSetupProfile("cloudflare-tunnel");
  setAnswer({ status: "warning", wizard: { profile: "cloudflare-tunnel" } });
  await owner.runSetupDoctor();
  expect(owner.setupState.reportPicked).toBe(true);
  owner.resetSetupProfileForOpen();
  expect(owner.setupState.pickedProfile).toBeNull();
  expect(owner.setupState.report).toBeNull();
  expect(list.value).toBe("");
  setAnswer({ status: "ready", wizard: { profile: "cloudflare-access" } });
  await owner.runSetupDoctor();
  expect(profileOf(requests[1].url)).toBeNull();
});

// Round 2: Apply never sends the New-terminal folder field (the server no
// longer takes ALLOWED_FILE_ROOTS from the page), and a refusal from the
// server reads as its own sentence in the Setup status line.
test("Apply safe settings sends no folder from the New-terminal field", async () => {
  const { owner, requests } = await setupProfilePanel();
  await owner.runSetupDoctor();
  await owner.applySetupProfile();
  expect(requests[1].url).toBe("/api/onboarding/apply");
  expect(Object.keys(requests[1].body).sort()).toEqual(["profile", "publicOrigin"]);
  expect(JSON.stringify(requests[1].body)).not.toContain("/srv/acme");
});

test("a refused Apply shows the server's sentence in the Setup status line, as it is", async () => {
  const { owner, setRefusal } = await setupProfilePanel();
  await owner.runSetupDoctor();
  const sentence =
    'Not applied: you asked for the profile "Cloudflare Tunnel (edge access only)", which checks sign-ins less strictly than this server does now (profile "Cloudflare Tunnel + Access JWT (strict)"); DeckTerm does not lower its own sign-in check from the page, so if you want that, change the publish mode in the settings file on the server and restart DeckTerm.';
  setRefusal({ error: sentence, reason: "sign_in_check_lowered" });
  owner.pickSetupProfile("cloudflare-tunnel");
  await owner.applySetupProfile();
  expect(owner.statuses.at(-1)).toBe(sentence);
});
