import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTrustedPath } from "./services/trusted-path";
import {
  WALK_CASES,
  buildWalkLayout,
  openWalkLayout,
  runBrokerWalk,
  runServerWalk,
} from "./test-support/granted-walk-cases";

/**
 * Isolation plan slice I14, fix round 2 (design 5.13): the server's trusted
 * walk (backend/services/trusted-path.ts) and the root helper's
 * (resolve_granted_path in scripts/broker/deckterm-broker) run over ONE
 * table of folder layouts and expected answers. Each case checks the server's
 * answer, the root helper's answer, and that the two are the same: a case
 * where they disagree fails. Pure; no root needed.
 */

let base = "";

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "deckterm-trusted-"));
  buildWalkLayout(base);
});

afterAll(() => {
  openWalkLayout(base);
  rmSync(base, { recursive: true, force: true });
});

const asRoot = process.getuid?.() === 0;

describe("one table, two walks", () => {
  for (const c of WALK_CASES) {
    test.skipIf(Boolean(c.notAsRoot && asRoot))(c.name, () => {
      const server = runServerWalk(base, c);
      const broker = runBrokerWalk(base, c);
      expect({ walk: "server", answers: server }).toEqual({ walk: "server", answers: c.expect });
      expect({ walk: "broker", answers: broker }).toEqual({ walk: "broker", answers: c.expect });
      expect(server).toEqual(broker);
    });
  }
});

describe("the server's walk alone", () => {
  test("it names the folder that holds an untrusted link", () => {
    const walk = resolveTrustedPath("/shared/sub/w", {
      trustedUids: [process.getuid!()],
      start: base,
    });
    expect(walk).toEqual({ kind: "untrusted_link", holder: "/shared/sub" });
  });

  test("a relative or NUL path is refused", () => {
    expect(resolveTrustedPath("data", { trustedUids: [0], start: base }).kind).toBe("unsafe");
    expect(resolveTrustedPath("/da\0ta", { trustedUids: [0], start: base }).kind).toBe("unsafe");
  });
});
