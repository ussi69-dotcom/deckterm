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
