import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Start-up side of the broker version handshake (isolation plan slice I2,
 * audit M13), run through the real entry point backend/index.ts in a child
 * process. Nothing runs as root: the child's PATH starts with a stand-in
 * `sudo` that records its arguments and runs the rest as the test user, and
 * DECKTERM_BROKER_PATH (honoured only in development) points at a stand-in
 * broker that answers like an old, a current, a too-new or a failing broker.
 * Each child gets its own state folder (not created in advance), a clean
 * environment and a fresh working folder, so no .env file is loaded.
 *
 * Under isolation every case ends at the multi-user gate (no owner exists in
 * a fresh state folder) unless the broker refusal stops it first, which is
 * how a test tells the two apart without a full boot.
 */

const INDEX = resolve(import.meta.dir, "index.ts");
const RELEASE_BROKER_DIR = resolve(import.meta.dir, "../scripts/broker");
const NAMES = ["deckterm-broker", "deckterm-capture", "deckterm-fs-helper"];

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function releaseHashes(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of NAMES) {
    out[name] = createHash("sha256")
      .update(readFileSync(join(RELEASE_BROKER_DIR, name)))
      .digest("hex");
  }
  return out;
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (!address || typeof address === "string") {
        srv.close();
        reject(new Error("no port"));
        return;
      }
      const port = address.port;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

type BrokerKind =
  | { kind: "old" }
  | { kind: "failing" }
  | { kind: "json"; body: Record<string, unknown> };

/** A temporary folder with a stand-in sudo and broker. */
function fixture(broker: BrokerKind) {
  const root = mkdtempSync(join(tmpdir(), "dk-brkstart-"));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const marker = join(root, "sudo-calls.txt");
  writeFileSync(
    join(bin, "sudo"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${marker}'`,
      '[ "$1" = "-n" ] && shift',
      'exec "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "sudo"), 0o755);

  let jsonBranch = "echo 'usage: deckterm-broker check' >&2; exit 2";
  if (broker.kind === "failing") jsonBranch = "exit 1";
  if (broker.kind === "json") {
    writeFileSync(join(root, "check.json"), JSON.stringify(broker.body) + "\n");
    jsonBranch = `cat '${join(root, "check.json")}'; exit 0`;
  }
  const plainBranch = broker.kind === "failing" ? "exit 1" : "echo ok; exit 0";
  const brokerPath = join(root, "fake-broker");
  writeFileSync(
    brokerPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "check" ] && [ "$#" -eq 1 ]; then ' + plainBranch + "; fi",
      'if [ "$1" = "check" ] && [ "$2" = "--json" ] && [ "$#" -eq 2 ]; then ' +
        jsonBranch +
        "; fi",
      "exit 2",
      "",
    ].join("\n"),
  );
  chmodSync(brokerPath, 0o755);
  const work = join(root, "work");
  mkdirSync(work);
  return { root, bin, marker, brokerPath, work, stateDir: join(root, "state") };
}

type ChildResult = {
  exitCode: number | null;
  output: string;
  healthy: boolean;
};

async function startChild(
  fx: ReturnType<typeof fixture>,
  isolation: boolean,
  /** A program that starts the child, such as setpriv --no-new-privs. */
  wrapper: string[] = [],
): Promise<ChildResult> {
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: `${fx.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: process.env.HOME ?? fx.root,
    LANG: "C.UTF-8",
    TMPDIR: fx.root,
    HOST: "127.0.0.1",
    PORT: String(port),
    TMUX_BACKEND: "0",
    CF_ACCESS_REQUIRED: "0",
    DECKTERM_STATE_DIR: fx.stateDir,
    DECKTERM_RUNTIME_ENV: "development",
    DECKTERM_BROKER_PATH: fx.brokerPath,
  };
  if (isolation) env.DECKTERM_OS_ISOLATION = "1";
  const child = Bun.spawn([...wrapper, "bun", INDEX], {
    cwd: fx.work,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const outText = new Response(child.stdout).text();
  const errText = new Response(child.stderr).text();

  let healthy = false;
  const deadline = Date.now() + 20_000;
  let exitCode: number | null = null;
  let exited = false;
  child.exited.then((code) => {
    exited = true;
    exitCode = code;
  });
  while (!exited && !healthy && Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      healthy = res.ok;
    } catch {
      // not listening yet
    }
    if (!healthy && !exited) await Bun.sleep(150);
  }
  if (!exited) {
    child.kill();
    await child.exited.catch(() => {});
  }
  const output = `${await outText}\n${await errText}`;
  return { exitCode: exited ? exitCode : null, output, healthy };
}

function brokerAuditRows(stateDir: string) {
  const path = join(stateDir, "deckterm.db");
  if (!existsSync(path)) return [];
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query(
        "SELECT decision, reason, data_json FROM audit_events WHERE action = 'broker.version' ORDER BY created_at",
      )
      .all() as Array<{ decision: string; reason: string; data_json: string }>;
  } finally {
    db.close();
  }
}

function sudoCalls(marker: string): string[] {
  if (!existsSync(marker)) return [];
  return readFileSync(marker, "utf8").split("\n").filter(Boolean);
}

describe("start-up broker handshake under isolation", () => {
  test(
    "an old broker (plain ok, no --json) refuses broker_too_old with plain lines",
    async () => {
      const fx = fixture({ kind: "old" });
      const r = await startChild(fx, true);
      expect(r.healthy).toBe(false);
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("DeckTerm did not start:");
      expect(r.output).toContain("broker_too_old");
      expect(r.output).toContain("scripts/broker/install-broker.sh");
      // A plain refusal like the configuration check: no stack, no [FATAL].
      expect(r.output).not.toContain("[FATAL]");
      expect(r.output).not.toMatch(/^\s+at /m);
      // The broker refusal comes before the multi-user gate.
      expect(r.output).not.toContain("no_owner");
      const calls = sudoCalls(fx.marker);
      expect(calls).toEqual([
        `-n ${fx.brokerPath} check --json`,
        `-n ${fx.brokerPath} check`,
      ]);
      const rows = brokerAuditRows(fx.stateDir);
      expect(rows.map((row) => [row.decision, row.reason])).toEqual([
        ["deny", "broker_too_old"],
      ]);
      expect(JSON.parse(rows[0]!.data_json)).toMatchObject({
        protocol: 1,
        required: 3,
      });
    },
    30_000,
  );

  test(
    "a protocol-2 broker (it cannot prove a tmux server) refuses broker_too_old: slice I7 needs protocol 3",
    async () => {
      const fx = fixture({
        kind: "json",
        body: {
          ok: true,
          protocol: 2,
          compatible_from: 1,
          namespace: "deckterm",
          files: releaseHashes(),
        },
      });
      const r = await startChild(fx, true);
      expect(r.healthy).toBe(false);
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("broker_too_old");
      expect(r.output).toContain("scripts/broker/install-broker.sh");
      expect(r.output).not.toContain("[FATAL]");
      expect(r.output).not.toContain("no_owner");
      const rows = brokerAuditRows(fx.stateDir);
      expect(rows.map((row) => [row.decision, row.reason])).toEqual([
        ["deny", "broker_too_old"],
      ]);
      expect(JSON.parse(rows[0]!.data_json)).toMatchObject({
        protocol: 2,
        required: 3,
      });
    },
    30_000,
  );

  test(
    "a broker newer than this release accepts refuses broker_too_new",
    async () => {
      const fx = fixture({
        kind: "json",
        body: {
          ok: true,
          protocol: 5,
          compatible_from: 4,
          namespace: "deckterm",
          files: releaseHashes(),
        },
      });
      const r = await startChild(fx, true);
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("broker_too_new");
      expect(r.output).toContain("scripts/broker/install-broker.sh");
      expect(r.output).not.toContain("[FATAL]");
      expect(r.output).not.toContain("no_owner");
      expect(
        brokerAuditRows(fx.stateDir).map((row) => [row.decision, row.reason]),
      ).toEqual([["deny", "broker_too_new"]]);
    },
    30_000,
  );

  test(
    "a fitting broker whose files differ warns once and goes on to the next gate",
    async () => {
      const files = { ...releaseHashes(), "deckterm-capture": "0".repeat(64) };
      const fx = fixture({
        kind: "json",
        body: { ok: true, protocol: 3, compatible_from: 1, namespace: "deckterm", files },
      });
      const r = await startChild(fx, true);
      const warnings = r.output
        .split("\n")
        .filter((line) => line.startsWith("[broker] warning:"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("deckterm-capture");
      expect(r.output).not.toContain("broker_too_");
      // Started past the broker step: the multi-user gate is what stops it.
      expect(r.output).toContain("no_owner");
      const rows = brokerAuditRows(fx.stateDir);
      expect(rows.map((row) => [row.decision, row.reason])).toEqual([
        ["allow", "files_differ"],
      ]);
      expect(JSON.parse(rows[0]!.data_json).differing).toEqual([
        "deckterm-capture",
      ]);
    },
    30_000,
  );

  test(
    "a matching broker is asked check --json and passes silently",
    async () => {
      const fx = fixture({
        kind: "json",
        body: {
          ok: true,
          protocol: 3,
          compatible_from: 1,
          namespace: "deckterm",
          files: releaseHashes(),
        },
      });
      const r = await startChild(fx, true);
      expect(sudoCalls(fx.marker)).toEqual([`-n ${fx.brokerPath} check --json`]);
      expect(r.output).not.toContain("[broker]");
      expect(r.output).not.toContain("broker_too_");
      expect(r.output).toContain("no_owner");
      expect(brokerAuditRows(fx.stateDir)).toEqual([]);
    },
    30_000,
  );

  test(
    "a failing broker still refuses with the existing self-check message",
    async () => {
      const fx = fixture({ kind: "failing" });
      const r = await startChild(fx, true);
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("launch broker self-check failed");
      expect(r.output).not.toContain("no_owner");
    },
    30_000,
  );
});

describe("isolation off", () => {
  test(
    "no broker is called and no broker line is printed",
    async () => {
      const fx = fixture({ kind: "old" });
      const r = await startChild(fx, false);
      expect(r.healthy).toBe(true);
      expect(existsSync(fx.marker)).toBe(false);
      expect(r.output).not.toContain("[broker]");
      expect(r.output).not.toContain("broker_too_");
      expect(brokerAuditRows(fx.stateDir)).toEqual([]);
    },
    30_000,
  );
});

// No-new-privileges (doctor follow-up to installer slice 9): sudo cannot work
// under it, so start-up says that plainly before, and instead of, the broker
// refusal. setpriv (util-linux) starts the child with the flag set.
const SETPRIV = Bun.which("setpriv");

describe("no-new-privileges", () => {
  test.skipIf(!SETPRIV)(
    "with isolation on, start-up refuses with the plain reason and never calls sudo or the broker",
    async () => {
      const fx = fixture({ kind: "failing" });
      const r = await startChild(fx, true, [SETPRIV!, "--no-new-privs"]);
      expect(r.healthy).toBe(false);
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("DeckTerm did not start:");
      expect(r.output).toMatch(/- DECKTERM_OS_ISOLATION: .*needs sudo to reach its root helper.*runs with no-new-privileges/);
      expect(r.output).toContain("Remove NoNewPrivileges=yes");
      expect(r.output).not.toContain("launch broker self-check failed");
      expect(r.output).not.toContain("[FATAL]");
      expect(sudoCalls(fx.marker)).toEqual([]);
    },
    30_000,
  );

  test.skipIf(!SETPRIV)(
    "with isolation off, the flag changes nothing at start-up",
    async () => {
      const fx = fixture({ kind: "old" });
      const r = await startChild(fx, false, [SETPRIV!, "--no-new-privs"]);
      expect(r.healthy).toBe(true);
      expect(r.output).not.toContain("no-new-privileges");
      expect(existsSync(fx.marker)).toBe(false);
    },
    30_000,
  );
});
