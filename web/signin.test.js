import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  GENERAL,
  REASONS,
  bootstrapFailureSentence,
  cleanCallbackAddress,
  COPY_FAILED,
  copyText,
  reasonText,
  wireCopyButtons,
} from "./signin";

// Company sign-in, slice O5b: the pure parts of web/signin.js (the reason
// table, the setup-token messages, the copy helper) and the rules of
// web/signin.html (external script only, no inline script or style).

const readText = (name) =>
  readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");

test("every reason code the sign-in routes send has a plain sentence that says what to do next", () => {
  const codes = [
    "user_disabled",
    "rate_limited",
    "config_changed",
    "state_invalid",
    "transaction_expired",
    "server_restarted",
    "authorization_denied",
    "bootstrap_complete",
    "identity_changed",
    "user_missing",
    "tenant_mismatch",
    "issuer_mismatch",
    "issuer_unreachable",
    "issuer_timeout",
    "discovery_failed",
    "response_too_large",
    "token_expired",
    "token_not_yet_valid",
  ];
  for (const code of codes) {
    const text = reasonText(code);
    expect(text).toBe(REASONS[code]);
    expect(text.title.length).toBeGreaterThan(0);
    // What to do next is always in the sentence.
    expect(text.sentence).toMatch(/sign in again|Sign in again/);
  }
  expect(reasonText("user_disabled").sentence).toContain("turned off");
  expect(reasonText("rate_limited").sentence).toContain("Wait one minute");
  expect(reasonText("config_changed").sentence).toContain("settings changed");
  expect(reasonText("server_restarted")).toEqual({
    title: "Sign-in did not work",
    sentence: "DeckTerm restarted while you were signing in. Sign in again.",
  });
});

test("an unknown reason code gets the general sentence and is never shown", () => {
  for (const code of [
    "",
    "token_invalid",
    "internal_error",
    "<img src=x onerror=alert(1)>",
    "__proto__",
    "constructor",
    "toString",
    null,
    undefined,
    42,
  ]) {
    const text = reasonText(code);
    expect(text).toBe(GENERAL);
    if (typeof code === "string" && code) {
      expect(text.sentence.includes(code)).toBe(false);
    }
  }
  // The page writes text only, never HTML.
  const source = readText("./signin.js");
  expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test("the setup token answers become plain sentences", () => {
  expect(bootstrapFailureSentence(403)).toContain("not right");
  expect(bootstrapFailureSentence(410)).toContain("make a new one");
  expect(bootstrapFailureSentence(409)).toContain("already has an owner");
  expect(bootstrapFailureSentence(401)).toContain("Sign in again");
  expect(bootstrapFailureSentence(500)).toContain("Try again");
  expect(bootstrapFailureSentence(0)).toContain("Try again");
});

test("copyText copies with the clipboard and reports a failure instead of throwing", async () => {
  const copied = [];
  expect(await copyText("1111aaaa-2222-4333-8444-55555555cafe", { writeText: async (t) => copied.push(t) })).toBe(true);
  expect(copied).toEqual(["1111aaaa-2222-4333-8444-55555555cafe"]);
  expect(
    await copyText("x", {
      writeText: async () => {
        throw new Error("denied");
      },
    }),
  ).toBe(false);
  expect(await copyText("x", null)).toBe(false);
  expect(await copyText("x", {})).toBe(false);
});

test("a failed copy speaks beside the Copy button, which keeps its name; a page without a note says it on the button", async () => {
  const OID = "1111aaaa-2222-4333-8444-55555555cafe";
  const page = (withNote) => {
    const listeners = [];
    const target = { textContent: " " + OID + " " };
    const note = { textContent: "" };
    const button = {
      hidden: true,
      textContent: "Copy",
      getAttribute: (name) =>
        name === "data-copy-target" ? "id" : name === "data-copy-note" && withNote ? "note" : null,
      addEventListener: (_type, fn) => listeners.push(fn),
    };
    const doc = {
      querySelectorAll: () => [button],
      getElementById: (id) => (id === "id" ? target : id === "note" && withNote ? note : null),
    };
    return { doc, button, note, click: () => listeners[0]() };
  };
  const denied = {
    writeText: async () => {
      throw new Error("denied");
    },
  };
  const copied = [];
  const works = { writeText: async (t) => copied.push(t) };

  const refused = page(true);
  wireCopyButtons(refused.doc, denied);
  expect(refused.button.hidden).toBe(false);
  await refused.click();
  expect(refused.button.textContent).toBe("Copy");
  expect(refused.note.textContent).toBe(COPY_FAILED);
  expect(COPY_FAILED).toContain("Select the ID and copy it");

  const done = page(true);
  wireCopyButtons(done.doc, works);
  done.note.textContent = COPY_FAILED;
  await done.click();
  expect(copied).toEqual([OID]);
  expect(done.button.textContent).toBe("Copied");
  expect(done.note.textContent).toBe("");

  const bare = page(false);
  wireCopyButtons(bare.doc, denied);
  await bare.click();
  expect(bare.button.textContent).toBe(COPY_FAILED);
});

test("signin.html loads signin.js as an external script, with no inline script or style", () => {
  const html = readText("./signin.html");
  expect(html).toContain('<script src="/signin.js" defer></script>');
  expect(html.match(/<script\b/g)).toHaveLength(1);
  expect(html).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=/i);
  expect(html).toContain('href="/auth/login"');
  // No global for index.html to wire: the page is its own entry point.
  expect(readText("./signin.js")).not.toMatch(/window\.[A-Za-z0-9_]+\s*=/);
});

test("on /auth/callback the address loses its query and fragment; nowhere else is it touched (review R3, F4)", () => {
  const at = (href) => new URL(href, "https://deckterm.example.test");
  expect(cleanCallbackAddress(at("/auth/callback?code=abc&state=def"))).toBe("/auth/callback");
  expect(cleanCallbackAddress(at("/auth/callback#x"))).toBe("/auth/callback");
  expect(cleanCallbackAddress(at("/auth/callback"))).toBeNull();
  expect(cleanCallbackAddress(at("/signin.html?reason=user_disabled"))).toBeNull();
  expect(cleanCallbackAddress(at("/auth/login?return_to=%2F"))).toBeNull();
  expect(cleanCallbackAddress(null)).toBeNull();
  // It runs before anything else on the page.
  const source = readText("./signin.js");
  const browserPart = source.slice(source.indexOf('if (typeof document !== "undefined"'));
  expect(browserPart.indexOf("history.replaceState")).toBeGreaterThan(-1);
  expect(browserPart.indexOf("history.replaceState")).toBeLessThan(browserPart.indexOf("start("));
});

test("the setup token form has no method or action, and its fetch names the page's own origin (review R3, F5)", () => {
  const html = readText("./signin.html");
  const form = /<form\b[^>]*>/.exec(html)[0];
  expect(form).not.toMatch(/\b(method|action)=/);
  const source = readText("./signin.js");
  expect(source).toContain('referrerPolicy: "same-origin"');
  expect(source).toContain('credentials: "same-origin"');
  expect(source).toContain('"X-DeckTerm-Request": "1"');
});

// Slice O9: the setup token was used up although no owner was made (the
// sign-in ended in between). The page says so and points to a restart, which
// works while DeckTerm runs; a plain 403 keeps its sentence.
test("a used-up setup token gets its own sentence and the Sign in again action", async () => {
  const { showBootstrapForm } = await import("./signin");
  const used = bootstrapFailureSentence(403, "token_used_up");
  expect(used).toContain("used up");
  expect(used).toContain("restart");
  expect(used).not.toContain("not right");
  expect(bootstrapFailureSentence(403)).toContain("not right");
  expect(bootstrapFailureSentence(410)).toContain("restart DeckTerm");

  function fakePage(answer) {
    const elements = {};
    for (const id of [
      "signin-title",
      "signin-message",
      "signin-action",
      "signin-bootstrap-status",
    ]) {
      elements[id] = { textContent: "" };
    }
    elements["signin-action-row"] = { hidden: false };
    elements["signin-token"] = { value: " token-value " };
    let submit = null;
    elements["signin-bootstrap"] = {
      hidden: true,
      addEventListener: (type, handler) => {
        if (type === "submit") submit = handler;
      },
    };
    const doc = { getElementById: (id) => elements[id] || null };
    const fetchFn = async () => answer;
    showBootstrapForm(doc, fetchFn, () => {});
    return { elements, submit: () => submit({ preventDefault() {} }) };
  }

  const usedUp = fakePage({
    status: 403,
    json: async () => ({ error: "No sign-in in progress for this person", reason: "token_used_up" }),
  });
  await usedUp.submit();
  expect(usedUp.elements["signin-bootstrap-status"].textContent).toContain("used up");
  expect(usedUp.elements["signin-action-row"].hidden).toBe(false);
  expect(usedUp.elements["signin-action"].textContent).toBe("Sign in again");

  const wrong = fakePage({
    status: 403,
    json: async () => ({ error: "Invalid bootstrap token" }),
  });
  await wrong.submit();
  expect(wrong.elements["signin-bootstrap-status"].textContent).toContain("not right");
  expect(wrong.elements["signin-action-row"].hidden).toBe(true);
});
