import { expect, test } from "bun:test";
import { terminalCapRefusal } from "./terminal-caps";

// Limits S11, part 2: a person stopped by a terminal cap is told which cap
// and what to do. The `error` sentences stay word for word: the page
// (web/access-denied.js) and the isolation end-to-end suite match them.

test("the per-person cap: same sentence, plus which cap and what to do", () => {
  const body = terminalCapRefusal("per_person", 10);
  expect(body.error).toBe("Maximum terminals per user (10) reached.");
  expect(body.reason).toBe("terminal_cap_per_person");
  expect(body.limit).toBe(10);
  expect(body.hint).toContain("Close a terminal you no longer need");
  expect(body.hint).toContain("ask an administrator");
  expect(body.hint).toContain("MAX_TERMINALS_PER_USER");
});

test("the server-wide cap: same sentence, plus which cap and what to do", () => {
  const body = terminalCapRefusal("server", 40);
  expect(body.error).toBe("Maximum terminals (40) reached.");
  expect(body.reason).toBe("terminal_cap_server");
  expect(body.hint).toContain("for everyone together");
  expect(body.hint).toContain("ask an administrator");
  expect(body.hint).toContain("OPENCODE_WEB_MAX_TERMINALS");
});
