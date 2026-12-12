import { expect, test } from "bun:test";
import {
  buildBootstrapRequest,
  formatTokenExpiry,
  planBootstrapAction,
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
