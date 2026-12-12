import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  GENERAL,
  REASONS,
  bootstrapFailureSentence,
  copyText,
  reasonText,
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

test("signin.html loads signin.js as an external script, with no inline script or style", () => {
  const html = readText("./signin.html");
  expect(html).toContain('<script src="/signin.js" defer></script>');
  expect(html.match(/<script\b/g)).toHaveLength(1);
  expect(html).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=/i);
  expect(html).toContain('href="/auth/login"');
  // No global for index.html to wire: the page is its own entry point.
  expect(readText("./signin.js")).not.toMatch(/window\.[A-Za-z0-9_]+\s*=/);
});
