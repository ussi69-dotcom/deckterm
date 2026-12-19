import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { MANIFEST_NAME, buildManifestText } from "../scripts/release-manifest";
import { cpSync } from "node:fs";

const repoRoot = resolve(import.meta.dir, "..");
const roots: string[] = [];
const servicePidFiles: string[] = [];

const FAKE_BACKEND = String.raw`
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const stateDir = process.env.DECKTERM_STATE_DIR;
if (!stateDir) throw new Error("missing state dir");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
mkdirSync(join(stateDir, "tmux"), { recursive: true, mode: 0o700 });
mkdirSync(join(stateDir, "clipboard"), { recursive: true, mode: 0o700 });
mkdirSync(join(stateDir, "tmux", "pipes"), { recursive: true, mode: 0o700 });
const captureRoot = process.env.DECKTERM_CAPTURE_ROOT || join(stateDir, "capture");
mkdirSync(captureRoot, { recursive: true, mode: 0o700 });
const markerRelease = (() => {
  try { return readFileSync(resolve(import.meta.dir, "../RELEASE_ID"), "utf8").trim(); }
  catch { return "missing"; }
})();
const release = process.env.DECKTERM_RELEASE || markerRelease;
const preflight = process.env.DECKTERM_PREFLIGHT === "1";
const db = new Database(join(stateDir, "deckterm.db"));
db.exec("CREATE TABLE IF NOT EXISTS process_events (release TEXT, preflight INTEGER)");
db.query("INSERT INTO process_events VALUES (?, ?)").run(release, preflight ? 1 : 0);
db.close();
appendFileSync(join(stateDir, "process-events.log"), JSON.stringify({ release, preflight }) + "\n");
writeFileSync(join(stateDir, "tmux", String(process.env.TMUX_SESSION_NAMESPACE) + ".marker"), "tmux");
writeFileSync(join(stateDir, "clipboard", "marker"), "clipboard");
writeFileSync(join(stateDir, "tmux", "pipes", "marker"), "pipe");
writeFileSync(join(captureRoot, release + ".marker"), "capture");

const reportedRelease = process.env.FAKE_HEALTH_RELEASE || release;
const server = Bun.serve({
  hostname: process.env.HOST || "127.0.0.1",
  port: Number(process.env.PORT),
  fetch(request) {
    if (new URL(request.url).pathname !== "/api/health") return new Response("missing", { status: 404 });
    return Response.json({ status: "ok", release: reportedRelease, preflight });
  },
});
process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
`;

const FAKE_SYSTEMCTL = String.raw`#!/usr/bin/env bash
set -euo pipefail
if [[ "$FAKE_SYSTEMCTL_FAIL_ONCE" == "1" && ! -e "$FAKE_SYSTEMCTL_FAIL_MARKER" ]]; then
  : >"$FAKE_SYSTEMCTL_FAIL_MARKER"
  exit 5
fi
if [[ -f "$FAKE_SERVICE_PID_FILE" ]]; then
  old_pid=$(<"$FAKE_SERVICE_PID_FILE")
  kill -TERM "$old_pid" 2>/dev/null || true
  for _attempt in $(seq 1 50); do
    kill -0 "$old_pid" 2>/dev/null || break
    sleep 0.05
  done
  kill -KILL "$old_pid" 2>/dev/null || true
fi
release_dir=$(readlink -f "$FAKE_CURRENT_LINK")
(
  cd "$release_dir"
  exec env -i \
    HOME="$FAKE_HOME" \
    PATH="$FAKE_PATH" \
    PORT="$FAKE_TARGET_PORT" \
    HOST=127.0.0.1 \
    DECKTERM_STATE_DIR="$FAKE_LIVE_STATE" \
    DECKTERM_CAPTURE_ROOT="$FAKE_LIVE_CAPTURE" \
    TMUX_BACKEND=1 \
    TMUX_SESSION_NAMESPACE=live \
    "$FAKE_REAL_BUN" --env-file="$FAKE_SHARED_ENV" backend/index.ts
) >>"$FAKE_SERVICE_LOG" 2>&1 &
service_pid=$!
printf '%s\n' "$service_pid" >"$FAKE_SERVICE_PID_FILE"
`;

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "deckterm-deploy-test-"));
  chmodSync(root, 0o700);
  roots.push(root);
  return root;
}

async function twoFreePorts(): Promise<[number, number]> {
  const first = createServer();
  const second = createServer();
  await new Promise<void>((resolveListen) =>
    first.listen(0, "127.0.0.1", resolveListen),
  );
  await new Promise<void>((resolveListen) =>
    second.listen(0, "127.0.0.1", resolveListen),
  );
  const firstPort = (first.address() as { port: number }).port;
  const secondPort = (second.address() as { port: number }).port;
  await Promise.all([
    new Promise<void>((resolveClose) => first.close(() => resolveClose())),
    new Promise<void>((resolveClose) => second.close(() => resolveClose())),
  ]);
  return [firstPort, secondPort];
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function writeExecutable(path: string, contents: string): void {
  writeFileSync(path, contents, { mode: 0o755 });
  chmodSync(path, 0o755);
}

interface DeployFixture {
  root: string;
  deployRoot: string;
  sourceDir: string;
  liveState: string;
  liveCapture: string;
  currentLink: string;
  oldRelease: string;
  sharedEnv: string;
  bunWrapper: string;
  systemctl: string;
  servicePidFile: string;
  serviceLog: string;
  poisonMarker: string;
}

function createDeployFixture(
  wrongCandidateRelease = false,
  poisonCandidateTools = false,
  useServerStateDefault = false,
): DeployFixture {
  const root = fixture();
  const deployRoot = join(root, "deploy");
  const releasesDir = join(deployRoot, "releases");
  const sharedDir = join(deployRoot, "shared");
  const sourceDir = join(root, "source");
  const liveState = join(
    root,
    useServerStateDefault ? ".deckterm" : "live-state",
  );
  const liveCapture = join(root, "live-capture");
  const currentLink = join(deployRoot, "current");
  const oldRelease = join(releasesDir, "old-release");
  const sharedEnv = join(sharedDir, ".env");
  const binDir = join(root, "bin");
  const bunWrapper = join(binDir, "bun-wrapper");
  const systemctl = join(binDir, "systemctl");
  const servicePidFile = join(root, "service.pid");
  const serviceLog = join(root, "service.log");
  const poisonMarker = join(root, "candidate-tool-executed");
  servicePidFiles.push(servicePidFile);

  for (const dir of [
    releasesDir,
    sharedDir,
    join(sourceDir, "scripts"),
    join(sourceDir, "backend"),
    liveState,
    liveCapture,
    binDir,
    join(oldRelease, "backend"),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new Database(join(liveState, "deckterm.db"));
  db.exec("CREATE TABLE sentinel (value TEXT NOT NULL)");
  db.exec("INSERT INTO sentinel VALUES ('untouched-before-promotion')");
  db.close();
  chmodSync(join(liveState, "deckterm.db"), 0o600);

  for (const name of [
    "backup-state.ts",
    "restore-state.ts",
    "release-state.ts",
    "wait_for_health.sh",
  ]) {
    copyFileSync(
      join(repoRoot, "scripts", name),
      join(sourceDir, "scripts", name),
    );
  }
  chmodSync(join(sourceDir, "scripts", "wait_for_health.sh"), 0o755);
  if (poisonCandidateTools) {
    const poisonTs =
      `import { writeFileSync } from "node:fs";\n` +
      `writeFileSync(${JSON.stringify(poisonMarker)}, "candidate tool ran");\n` +
      `throw new Error("candidate release tool must not run");\n`;
    for (const name of [
      "backup-state.ts",
      "restore-state.ts",
      "release-state.ts",
    ]) {
      writeFileSync(join(sourceDir, "scripts", name), poisonTs);
    }
    writeExecutable(
      join(sourceDir, "scripts", "wait_for_health.sh"),
      `#!/usr/bin/env bash\nprintf ran >${JSON.stringify(poisonMarker)}\nexit 99\n`,
    );
  }
  writeFileSync(join(sourceDir, "backend", "index.ts"), FAKE_BACKEND);
  writeFileSync(
    join(sourceDir, "package.json"),
    '{"name":"fake-release","type":"module"}\n',
  );
  writeFileSync(join(sourceDir, "bun.lock"), "");
  writeFileSync(join(oldRelease, "backend", "index.ts"), FAKE_BACKEND);
  writeFileSync(join(oldRelease, "RELEASE_ID"), "old-release\n", {
    mode: 0o600,
  });
  symlinkSync(oldRelease, currentLink);

  writeFileSync(
    sharedEnv,
    [
      ...(useServerStateDefault ? [] : [`DECKTERM_STATE_DIR=${liveState}`]),
      "TMUX_BACKEND=1",
      "TMUX_SESSION_NAMESPACE=live",
      `DECKTERM_CAPTURE_ROOT=${liveCapture}`,
      ...(wrongCandidateRelease ? ["FAKE_HEALTH_RELEASE=wrong-release"] : []),
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  writeExecutable(
    bunWrapper,
    `#!/usr/bin/env bash\nif [[ \"\${1:-}\" == install ]] || [[ \"\${1:-}\" == --no-env-file && \"\${2:-}\" == install ]]; then exit 0; fi\nexec ${process.execPath} \"$@\"\n`,
  );
  writeExecutable(systemctl, FAKE_SYSTEMCTL);

  return {
    root,
    deployRoot,
    sourceDir,
    liveState,
    liveCapture,
    currentLink,
    oldRelease,
    sharedEnv,
    bunWrapper,
    systemctl,
    servicePidFile,
    serviceLog,
    poisonMarker,
  };
}

// Every driver run gets a scratch HOME unless a case names its own. The
// backup's --use-server-state-default falls back to HOME/.deckterm, and on a
// machine that runs DeckTerm the real home holds the live state folder: a
// case whose settings file is not read must never reach it.
const scratchHome = mkdtempSync(join(tmpdir(), "deckterm-deploy-home-"));
afterAll(() => rmSync(scratchHome, { recursive: true, force: true }));

async function runShell(
  script: string,
  args: string[],
  env: Record<string, string>,
  cwd = repoRoot,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(["bash", script, ...args], {
    cwd,
    env: { ...process.env, HOME: scratchHome, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function deployEnv(
  fixture: DeployFixture,
  targetPort: number,
  candidatePort: number,
): Record<string, string> {
  return {
    SOURCE_DIR: fixture.sourceDir,
    DEPLOY_ROOT: fixture.deployRoot,
    SHARED_ENV: fixture.sharedEnv,
    TARGET_PORT: String(targetPort),
    CANDIDATE_PORT: String(candidatePort),
    SYSTEMD_SERVICE: "fake-deckterm.service",
    SYSTEMCTL_BIN: fixture.systemctl,
    BUN_BIN: fixture.bunWrapper,
    KEEP_RELEASES: "10",
    XDG_RUNTIME_DIR: fixture.root,
    FAKE_SERVICE_PID_FILE: fixture.servicePidFile,
    FAKE_CURRENT_LINK: fixture.currentLink,
    FAKE_HOME: fixture.root,
    FAKE_PATH: process.env.PATH || "/usr/bin:/bin",
    FAKE_TARGET_PORT: String(targetPort),
    FAKE_LIVE_STATE: fixture.liveState,
    FAKE_LIVE_CAPTURE: fixture.liveCapture,
    FAKE_REAL_BUN: process.execPath,
    FAKE_SHARED_ENV: fixture.sharedEnv,
    FAKE_SERVICE_LOG: fixture.serviceLog,
    FAKE_SYSTEMCTL_FAIL_ONCE: "0",
    FAKE_SYSTEMCTL_FAIL_MARKER: join(fixture.root, "systemctl-failed-once"),
  };
}

async function expectPortClosed(port: number): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(100),
      });
      await Bun.sleep(50);
    } catch {
      return;
    }
  }
  throw new Error(`port ${port} still has a candidate listener`);
}

afterEach(async () => {
  for (const pidFile of servicePidFiles.splice(0)) {
    if (!existsSync(pidFile)) continue;
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 1) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
      await Bun.sleep(50);
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

test("deploy and rollback share one host lifetime lock before mutations", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const lockPath = join(setup.deployRoot, "shared", ".release-operation.lock");
  const readyPath = join(setup.root, "lock-ready");
  const locker = Bun.spawn(
    [
      "bash",
      "-c",
      'exec 9>>"$1"; flock -x 9; : >"$2"; exec sleep 30',
      "deckterm-lock-holder",
      lockPath,
      readyPath,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  try {
    for (let attempt = 0; attempt < 100 && !existsSync(readyPath); attempt++) {
      await Bun.sleep(10);
    }
    expect(existsSync(readyPath)).toBe(true);
    const beforeTarget = readlinkSync(setup.currentLink);
    const env = deployEnv(setup, targetPort, candidatePort);

    const deploy = await runShell(
      join(repoRoot, "scripts", "deploy_release.sh"),
      ["locked-release"],
      env,
    );
    expect(deploy.exitCode).toBe(75);
    expect(readlinkSync(setup.currentLink)).toBe(beforeTarget);
    expect(
      existsSync(join(setup.deployRoot, "releases", "locked-release")),
    ).toBe(false);

    const rollback = await runShell(
      join(repoRoot, "scripts", "rollback_release.sh"),
      [],
      env,
    );
    expect(rollback.exitCode).toBe(75);
    expect(readlinkSync(setup.currentLink)).toBe(beforeTarget);
    expect(existsSync(setup.servicePidFile)).toBe(false);
  } finally {
    locker.kill("SIGTERM");
    await locker.exited;
  }
}, 30_000);

test("a wrong candidate identity fails before promotion without live state or process leaks", async () => {
  const setup = createDeployFixture(true);
  const [targetPort, candidatePort] = await twoFreePorts();
  const liveDb = join(setup.liveState, "deckterm.db");
  const beforeHash = sha256(liveDb);

  const result = await runShell(
    join(repoRoot, "scripts", "deploy_release.sh"),
    ["new-release"],
    deployEnv(setup, targetPort, candidatePort),
  );

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toMatch(/Health release mismatch/);
  expect(readlinkSync(setup.currentLink)).toBe(setup.oldRelease);
  expect(sha256(liveDb)).toBe(beforeHash);
  expect(existsSync(join(setup.liveState, "process-events.log"))).toBe(false);
  expect(existsSync(join(setup.liveState, "tmux"))).toBe(false);
  expect(existsSync(join(setup.liveState, "clipboard"))).toBe(false);
  expect(readdirSync(join(setup.deployRoot, "shared"))).not.toContainEqual(
    expect.stringMatching(/^\.candidate-/),
  );
  expect(existsSync(join(setup.deployRoot, "releases", "new-release"))).toBe(
    false,
  );
  await expectPortClosed(candidatePort);
}, 30_000);

test("a production restart failure restores and verifies the prior release", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  env.FAKE_SYSTEMCTL_FAIL_ONCE = "1";

  const result = await runShell(
    join(repoRoot, "scripts", "deploy_release.sh"),
    ["restart-fails"],
    env,
  );

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toMatch(/Restarting \S+ failed for release/);
  expect(readlinkSync(setup.currentLink)).toBe(setup.oldRelease);
  const health = await fetch(`http://127.0.0.1:${targetPort}/api/health`).then(
    (response) => response.json(),
  );
  expect(health).toMatchObject({ status: "ok", release: "old-release" });
  await expectPortClosed(candidatePort);
  expect(
    readdirSync(join(setup.deployRoot, "shared")).filter((name) =>
      name.startsWith(".candidate-"),
    ),
  ).toEqual([]);
}, 30_000);

test("deploy backs up the server default state when legacy env omits the setting", async () => {
  const setup = createDeployFixture(false, false, true);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  env.HOME = setup.root;

  const deployed = await runShell(
    join(repoRoot, "scripts", "deploy_release.sh"),
    ["legacy-default-state"],
    env,
  );

  expect(deployed.exitCode).toBe(0);
  expect(readFileSync(setup.sharedEnv, "utf8")).not.toContain(
    "DECKTERM_STATE_DIR",
  );
  expect(readlinkSync(setup.currentLink)).toBe(
    join(setup.deployRoot, "releases", "legacy-default-state"),
  );
  const manifests = readdirSync(join(setup.liveState, "backups")).filter(
    (name) => name.endsWith(".manifest.json"),
  );
  expect(manifests).toHaveLength(1);
  await expectPortClosed(candidatePort);
}, 30_000);

test("successful deploy isolates preflight, persists contracts, and rollback verifies identity", async () => {
  const setup = createDeployFixture(false, true);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  env.KEEP_RELEASES = "3";
  const releasesDir = join(setup.deployRoot, "releases");
  const staleA = join(releasesDir, "stale-a");
  const staleB = join(releasesDir, "stale-b");
  const recentExtra = join(releasesDir, "recent-extra");
  for (const path of [staleA, staleB, recentExtra]) {
    mkdirSync(path, { mode: 0o700 });
  }
  utimesSync(staleA, new Date("2020-01-01"), new Date("2020-01-01"));
  utimesSync(staleB, new Date("2021-01-01"), new Date("2021-01-01"));
  utimesSync(recentExtra, new Date("2025-01-01"), new Date("2025-01-01"));

  const deployed = await runShell(
    join(repoRoot, "scripts", "deploy_release.sh"),
    ["new-release"],
    env,
  );
  expect(deployed.exitCode).toBe(0);
  expect(deployed.stdout).toContain(
    "DeckTerm is serving release new-release",
  );
  expect(existsSync(setup.poisonMarker)).toBe(false);
  expect(resolve(setup.currentLink)).toBe(setup.currentLink);
  expect(readlinkSync(setup.currentLink)).toBe(
    join(setup.deployRoot, "releases", "new-release"),
  );
  expect(readlinkSync(join(setup.deployRoot, "previous"))).toBe(
    setup.oldRelease,
  );
  expect(existsSync(staleA)).toBe(false);
  expect(existsSync(staleB)).toBe(false);
  expect(existsSync(recentExtra)).toBe(true);
  expect(
    readdirSync(join(setup.deployRoot, "shared")).filter((name) =>
      name.startsWith(".candidate-"),
    ),
  ).toEqual([]);
  await expectPortClosed(candidatePort);

  const liveEvents = readFileSync(
    join(setup.liveState, "process-events.log"),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(liveEvents).toEqual([{ release: "new-release", preflight: false }]);
  // readdir order depends on the filesystem (it differs on the CI runner).
  expect(readdirSync(join(setup.liveState, "tmux")).sort()).toEqual(["live.marker", "pipes"]);
  expect(readdirSync(setup.liveCapture)).toEqual(["new-release.marker"]);
  const oldContract = join(
    setup.deployRoot,
    "shared",
    "schema-contracts",
    "old-release.json",
  );
  const newContract = join(
    setup.deployRoot,
    "shared",
    "schema-contracts",
    "new-release.json",
  );
  expect(existsSync(oldContract)).toBe(true);
  expect(existsSync(newContract)).toBe(true);

  const originalOldContract = readFileSync(oldContract, "utf8");
  const wrongContract = JSON.parse(originalOldContract);
  wrongContract.release = "some-other-release";
  writeFileSync(oldContract, `${JSON.stringify(wrongContract, null, 2)}\n`, {
    mode: 0o600,
  });
  const wrongContractRollback = await runShell(
    join(repoRoot, "scripts", "rollback_release.sh"),
    [],
    env,
  );
  expect(wrongContractRollback.exitCode).not.toBe(0);
  expect(wrongContractRollback.stderr).toContain("contract belongs to");
  expect(readlinkSync(setup.currentLink)).toBe(
    join(setup.deployRoot, "releases", "new-release"),
  );
  writeFileSync(oldContract, originalOldContract, { mode: 0o600 });

  const rolledBack = await runShell(
    join(repoRoot, "scripts", "rollback_release.sh"),
    [],
    env,
  );
  expect(rolledBack.exitCode).toBe(0);
  expect(rolledBack.stdout).toContain("Verified: DeckTerm is back on release old-release.");
  expect(readlinkSync(setup.currentLink)).toBe(setup.oldRelease);

  rmSync(newContract);
  const refused = await runShell(
    join(repoRoot, "scripts", "rollback_release.sh"),
    [],
    env,
  );
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain("contract is missing");
  expect(readlinkSync(setup.currentLink)).toBe(setup.oldRelease);
}, 45_000);


test("a failed promotion keeps the prior previous link and lets the same release be retried", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  env.FAKE_SYSTEMCTL_FAIL_ONCE = "1";
  const releasesDir = join(setup.deployRoot, "releases");
  const previousLink = join(setup.deployRoot, "previous");
  const olderRelease = join(releasesDir, "older-release");
  mkdirSync(join(olderRelease, "backend"), { recursive: true, mode: 0o700 });
  writeFileSync(join(olderRelease, "RELEASE_ID"), "older-release\n", {
    mode: 0o600,
  });
  symlinkSync(olderRelease, previousLink);

  const failed = await runShell(
    join(repoRoot, "scripts", "deploy_release.sh"),
    ["retry-release"],
    env,
  );
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr).toMatch(/Restarting \S+ failed for release/);
  expect(readlinkSync(setup.currentLink)).toBe(setup.oldRelease);
  // The rollback pointer still names the release before the running one.
  expect(readlinkSync(previousLink)).toBe(olderRelease);
  // The failed release is gone, so the same release can be deployed again.
  expect(existsSync(join(releasesDir, "retry-release"))).toBe(false);

  const retried = await runShell(
    join(repoRoot, "scripts", "deploy_release.sh"),
    ["retry-release"],
    env,
  );
  expect(retried.exitCode).toBe(0);
  expect(retried.stdout).toContain(
    "DeckTerm is serving release retry-release",
  );
  expect(readlinkSync(setup.currentLink)).toBe(
    join(releasesDir, "retry-release"),
  );
  expect(readlinkSync(previousLink)).toBe(setup.oldRelease);
  await expectPortClosed(candidatePort);
}, 45_000);

test("a failed first promotion leaves no previous link pointing at the running release", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  env.FAKE_SYSTEMCTL_FAIL_ONCE = "1";
  const previousLink = join(setup.deployRoot, "previous");

  const failed = await runShell(
    join(repoRoot, "scripts", "deploy_release.sh"),
    ["first-fails"],
    env,
  );
  expect(failed.exitCode).not.toBe(0);
  expect(readlinkSync(setup.currentLink)).toBe(setup.oldRelease);
  expect(existsSync(previousLink)).toBe(false);
  expect(
    existsSync(join(setup.deployRoot, "releases", "first-fails")),
  ).toBe(false);
}, 30_000);

test("rollback refuses a target that is already the running release", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  symlinkSync(setup.oldRelease, join(setup.deployRoot, "previous"));
  const contractsDir = join(setup.deployRoot, "shared", "schema-contracts");
  mkdirSync(contractsDir, { recursive: true, mode: 0o700 });
  const captured = Bun.spawnSync([
    process.execPath,
    join(repoRoot, "scripts", "release-state.ts"),
    "capture",
    join(setup.liveState, "deckterm.db"),
    "old-release",
    join(contractsDir, "old-release.json"),
  ]);
  expect(captured.exitCode).toBe(0);

  for (const args of [[], ["old-release"]]) {
    const result = await runShell(
      join(repoRoot, "scripts", "rollback_release.sh"),
      args,
      env,
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("already the running release");
    expect(readlinkSync(setup.currentLink)).toBe(setup.oldRelease);
    // No service restart was attempted.
    expect(existsSync(setup.servicePidFile)).toBe(false);
  }
}, 30_000);


// ── First-install mode (installer plan, slice 7) ───────────────────────────

// Runs before the fake backend: it records what each process saw at start and,
// like a real first start without an owner, writes a bootstrap token into its
// own state folder. The spy file lets the tests check where every token went.
const FIRST_INSTALL_PROBE = String.raw`
import * as probeFs from "node:fs";
import * as probePath from "node:path";
{
  const probeState = process.env.DECKTERM_STATE_DIR;
  const spy = process.env.FAKE_FIRST_INSTALL_SPY;
  if (probeState && spy) {
    const existed = probeFs.existsSync(probeState);
    const hadDb = probeFs.existsSync(probePath.join(probeState, "deckterm.db"));
    const umask = process.umask();
    probeFs.mkdirSync(probeState, { recursive: true, mode: 0o700 });
    const tokenPath = probePath.join(probeState, "bootstrap-token");
    const token = "tok" + crypto.randomUUID().replace(/-/g, "");
    if (!probeFs.existsSync(tokenPath)) {
      probeFs.writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
    }
    probeFs.appendFileSync(spy, JSON.stringify({
      preflight: process.env.DECKTERM_PREFLIGHT === "1",
      stateDir: probeState,
      existed,
      hadDb,
      umask,
      mode: probeFs.statSync(probeState).mode & 0o777,
      token: probeFs.readFileSync(tokenPath, "utf8").trim(),
    }) + "\n");
  }
}
`;

// A fake systemctl that knows its verbs: "stop" stops the fake service, every
// other verb (re)starts it. It logs each call, can fail once, and can pause
// after a ready marker so a test can interrupt the driver mid-start.
const FAKE_SYSTEMCTL_VERBS = String.raw`#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$FAKE_SYSTEMCTL_CALLS"
if [[ "${"$"}{2:-}" == is-active ]]; then
  active_state=${"$"}{FAKE_SYSTEMCTL_ACTIVE:-inactive}
  printf '%s\n' "$active_state"
  [[ "$active_state" == active ]] && exit 0
  exit 3
fi
stop_service() {
  if [[ -f "$FAKE_SERVICE_PID_FILE" ]]; then
    old_pid=$(<"$FAKE_SERVICE_PID_FILE")
    kill -TERM "$old_pid" 2>/dev/null || true
    for _attempt in $(seq 1 50); do
      kill -0 "$old_pid" 2>/dev/null || break
      sleep 0.05
    done
    kill -KILL "$old_pid" 2>/dev/null || true
    rm -f "$FAKE_SERVICE_PID_FILE"
  fi
}
if [[ "${"$"}{2:-}" == stop ]]; then
  stop_service
  exit 0
fi
if [[ -n "${"$"}{FAKE_SYSTEMCTL_RELINK:-}" && "${"$"}{2:-}" == start ]]; then
  # Simulates the state path changing after the driver's last check: the
  # link is pointed into the release folder, state is written, start fails.
  ln -sfn "$FAKE_SYSTEMCTL_RELINK_TO" "$FAKE_SYSTEMCTL_RELINK"
  mkdir -p "$FAKE_SYSTEMCTL_RELINK/state"
  : >"$FAKE_SYSTEMCTL_RELINK/state/deckterm.db"
  exit 5
fi
if [[ "$FAKE_SYSTEMCTL_FAIL_ONCE" == "write-state" && "${"$"}{2:-}" == start && ! -e "$FAKE_SYSTEMCTL_FAIL_MARKER" ]]; then
  # A service that started, wrote its database into its state folder, and
  # then failed: the start reports failure once.
  : >"$FAKE_SYSTEMCTL_FAIL_MARKER"
  mkdir -p "$FAKE_LIVE_STATE"
  : >"$FAKE_LIVE_STATE/deckterm.db"
  exit 5
fi
if [[ "$FAKE_SYSTEMCTL_FAIL_ONCE" == "1" && ! -e "$FAKE_SYSTEMCTL_FAIL_MARKER" ]]; then
  : >"$FAKE_SYSTEMCTL_FAIL_MARKER"
  exit 5
fi
if [[ -n "${"$"}{FAKE_SYSTEMCTL_PAUSE_MARKER:-}" ]]; then
  : >"$FAKE_SYSTEMCTL_PAUSE_MARKER"
  sleep 2
fi
stop_service
release_dir=$(readlink -f "$FAKE_CURRENT_LINK")
(
  cd "$release_dir"
  exec env -i \
    HOME="$FAKE_HOME" \
    PATH="$FAKE_PATH" \
    PORT="$FAKE_TARGET_PORT" \
    HOST=127.0.0.1 \
    DECKTERM_STATE_DIR="$FAKE_LIVE_STATE" \
    DECKTERM_CAPTURE_ROOT="$FAKE_LIVE_CAPTURE" \
    TMUX_BACKEND=1 \
    TMUX_SESSION_NAMESPACE=live \
    FAKE_FIRST_INSTALL_SPY="$FAKE_FIRST_INSTALL_SPY" \
    "$FAKE_REAL_BUN" --env-file="$FAKE_SHARED_ENV" backend/index.ts
) >>"$FAKE_SERVICE_LOG" 2>&1 &
service_pid=$!
printf '%s\n' "$service_pid" >"$FAKE_SERVICE_PID_FILE"
`;

interface FirstInstallFixture extends DeployFixture {
  spy: string;
  calls: string;
  releasesDir: string;
  contractsDir: string;
}

// An empty host: no current link, no release, no state folder. The shared
// settings file and the trusted tools exist, as the installer leaves them.
function createFirstInstallFixture(): FirstInstallFixture {
  const setup = createDeployFixture(false);
  rmSync(setup.currentLink);
  rmSync(setup.oldRelease, { recursive: true, force: true });
  rmSync(setup.liveState, { recursive: true, force: true });
  const spy = join(setup.root, "first-install-spy.log");
  const calls = join(setup.root, "systemctl-calls.log");
  writeFileSync(
    join(setup.sourceDir, "backend", "index.ts"),
    FIRST_INSTALL_PROBE + FAKE_BACKEND,
  );
  writeFileSync(
    setup.sharedEnv,
    readFileSync(setup.sharedEnv, "utf8") + `FAKE_FIRST_INSTALL_SPY=${spy}\n`,
    { mode: 0o600 },
  );
  writeExecutable(setup.systemctl, FAKE_SYSTEMCTL_VERBS);
  return {
    ...setup,
    spy,
    calls,
    releasesDir: join(setup.deployRoot, "releases"),
    contractsDir: join(setup.deployRoot, "shared", "schema-contracts"),
  };
}

function firstInstallEnv(
  setup: FirstInstallFixture,
  targetPort: number,
  candidatePort: number,
): Record<string, string> {
  return {
    ...deployEnv(setup, targetPort, candidatePort),
    FAKE_SYSTEMCTL_CALLS: setup.calls,
    FAKE_FIRST_INSTALL_SPY: setup.spy,
  };
}

function readSpy(setup: FirstInstallFixture): Array<Record<string, unknown>> {
  if (!existsSync(setup.spy)) return [];
  return readFileSync(setup.spy, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function readCalls(setup: FirstInstallFixture): string[] {
  if (!existsSync(setup.calls)) return [];
  return readFileSync(setup.calls, "utf8").trim().split("\n").filter(Boolean);
}

function candidateDirs(setup: FirstInstallFixture): string[] {
  return readdirSync(join(setup.deployRoot, "shared")).filter((name) =>
    name.startsWith(".candidate-"),
  );
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

const driver = join(repoRoot, "scripts", "deploy_release.sh");

test("first install on an empty host promotes, records a schema contract and starts the service", async () => {
  const setup = createFirstInstallFixture();
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = firstInstallEnv(setup, targetPort, candidatePort);

  const installed = await runShell(driver, ["--first-install", "first-release"], env);
  expect(installed.exitCode).toBe(0);
  expect(installed.stdout).toContain("DeckTerm is serving release first-release");
  expect(readlinkSync(setup.currentLink)).toBe(join(setup.releasesDir, "first-release"));
  expect(pathExists(join(setup.deployRoot, "previous"))).toBe(false);
  expect(readCalls(setup)).toEqual([
    "--user is-active fake-deckterm.service",
    "--user start fake-deckterm.service",
  ]);

  // The new release's schema contract is the baseline of the next upgrade.
  const contractPath = join(setup.contractsDir, "first-release.json");
  const contract = JSON.parse(readFileSync(contractPath, "utf8"));
  expect(contract.release).toBe("first-release");
  expect(JSON.stringify(contract.tables)).toContain("process_events");

  // No backup was attempted, and the candidate never touched live state.
  expect(existsSync(join(setup.liveState, "backups"))).toBe(false);
  const spy = readSpy(setup);
  const preflight = spy.filter((entry) => entry.preflight === true);
  const live = spy.filter((entry) => entry.preflight === false);
  expect(preflight).toHaveLength(1);
  expect(live).toHaveLength(1);
  // The candidate started on an empty private folder under the private umask,
  // and its token went away with that folder.
  expect(preflight[0]).toMatchObject({ existed: true, hadDb: false, umask: 0o077, mode: 0o700 });
  expect(String(preflight[0].stateDir).startsWith(
    join(setup.deployRoot, "shared", ".candidate-first-release."),
  )).toBe(true);
  expect(pathExists(String(preflight[0].stateDir))).toBe(false);
  expect(live[0]).toMatchObject({ stateDir: setup.liveState, hadDb: false });
  expect(candidateDirs(setup)).toEqual([]);
  await expectPortClosed(candidatePort);
  // Neither token is printed.
  for (const entry of spy) {
    expect(String(entry.token).length).toBeGreaterThan(10);
    expect(installed.stdout + installed.stderr).not.toContain(String(entry.token));
  }

  // A normal upgrade now has a state database and a baseline contract.
  const upgraded = await runShell(driver, ["second-release"], env);
  expect(upgraded.exitCode).toBe(0);
  expect(readlinkSync(setup.currentLink)).toBe(join(setup.releasesDir, "second-release"));
  expect(readlinkSync(join(setup.deployRoot, "previous"))).toBe(
    join(setup.releasesDir, "first-release"),
  );
  expect(
    readdirSync(join(setup.liveState, "backups")).filter((name) => name.endsWith(".manifest.json")),
  ).toHaveLength(1);
  expect(existsSync(join(setup.contractsDir, "second-release.json"))).toBe(true);
  await expectPortClosed(candidatePort);
}, 60_000);

test("first install refuses when a state database exists", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();
  const refusals: Array<{ prepare: (setup: FirstInstallFixture) => void; expectText: (setup: FirstInstallFixture) => string; home?: boolean }> = [
    {
      prepare: (setup) => {
        mkdirSync(setup.liveState, { mode: 0o700 });
        const db = new Database(join(setup.liveState, "deckterm.db"));
        db.exec("CREATE TABLE sentinel (value TEXT NOT NULL)");
        db.close();
      },
      expectText: (setup) => join(setup.liveState, "deckterm.db"),
    },
    {
      prepare: (setup) => {
        mkdirSync(setup.liveState, { mode: 0o700 });
        writeFileSync(join(setup.liveState, "bootstrap-token"), "x\n", { mode: 0o600 });
      },
      expectText: (setup) => join(setup.liveState, "bootstrap-token"),
    },
    {
      // What a server that was killed leaves behind: the record of what it
      // was bound to (a clean stop removes it).
      prepare: (setup) => {
        mkdirSync(setup.liveState, { mode: 0o700 });
        writeFileSync(join(setup.liveState, "runtime.json"), "{}\n", { mode: 0o600 });
      },
      expectText: (setup) => join(setup.liveState, "runtime.json"),
    },
  ];
  for (const refusal of refusals) {
    const setup = createFirstInstallFixture();
    refusal.prepare(setup);
    const env = firstInstallEnv(setup, targetPort, candidatePort);
    if (refusal.home) env.HOME = setup.root;
    const result = await runShell(driver, ["--first-install", "first-release"], env);
    expect(result.exitCode).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("First install refused: found ");
    expect(lines[0]).toContain(refusal.expectText(setup));
    expect(lines[0]).toContain("without --first-install");
    expect(lines[0]).toContain("--adopt");
    // The same finding is what an earlier failed first install leaves; the
    // line says what to do then.
    expect(lines[0]).toContain("journalctl --user -u fake-deckterm.service");
    expect(lines[0]).toContain("empty the state folder yourself, then run the same command again");
    expect(pathExists(refusal.expectText(setup))).toBe(true);
    expect(pathExists(setup.currentLink)).toBe(false);
    expect(pathExists(join(setup.releasesDir, "first-release"))).toBe(false);
    expect(readCalls(setup)).toEqual([]);
    expect(readSpy(setup)).toEqual([]);
  }

  // A state folder the driver cannot read from the settings file itself
  // refuses: a relative path, a "$" reference, a missing line (even with an
  // existing database under the default home folder, and even when the
  // driver's own environment sets the variable).
  const unknownCases: Array<{ line: string | null; prepare?: (setup: FirstInstallFixture) => void; env?: (setup: FirstInstallFixture, env: Record<string, string>) => void; keep?: (setup: FirstInstallFixture) => string }> = [
    { line: "DECKTERM_STATE_DIR=relative/state" },
    { line: "DECKTERM_STATE_DIR=$HOME/state" },
    {
      line: null,
      prepare: (setup) => {
        mkdirSync(join(setup.root, ".deckterm"), { mode: 0o700 });
        writeFileSync(join(setup.root, ".deckterm", "deckterm.db"), "", { mode: 0o600 });
      },
      env: (setup, env) => {
        env.HOME = setup.root;
      },
      keep: (setup) => join(setup.root, ".deckterm", "deckterm.db"),
    },
    {
      line: null,
      env: (setup, env) => {
        env.DECKTERM_STATE_DIR = setup.liveState;
      },
    },
  ];
  for (const unknownCase of unknownCases) {
    const setup = createFirstInstallFixture();
    const original = readFileSync(setup.sharedEnv, "utf8");
    writeFileSync(
      setup.sharedEnv,
      unknownCase.line === null
        ? original.replace(/^DECKTERM_STATE_DIR=.*\n/m, "")
        : original.replace(/^DECKTERM_STATE_DIR=.*$/m, unknownCase.line),
      { mode: 0o600 },
    );
    unknownCase.prepare?.(setup);
    const env = firstInstallEnv(setup, targetPort, candidatePort);
    unknownCase.env?.(setup, env);
    const unknown = await runShell(driver, ["--first-install", "first-release"], env);
    expect(unknown.exitCode).toBe(1);
    const lines = unknown.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("First install refused: cannot tell which state folder");
    expect(lines[0]).toContain(`set DECKTERM_STATE_DIR in ${setup.sharedEnv}`);
    expect(lines[0]).toContain("Nothing was deleted.");
    if (unknownCase.keep) expect(pathExists(unknownCase.keep(setup))).toBe(true);
    expect(pathExists(setup.currentLink)).toBe(false);
    expect(pathExists(join(setup.releasesDir, "first-release"))).toBe(false);
    expect(readCalls(setup)).toEqual([]);
    expect(readSpy(setup)).toEqual([]);
  }
}, 60_000);

test("first install refuses when a current link exists", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();
  const kinds: Array<[string, (setup: FirstInstallFixture) => void, (path: string) => boolean]> = [
    [
      "link",
      (setup) => {
        mkdirSync(join(setup.releasesDir, "earlier"), { mode: 0o700 });
        symlinkSync(join(setup.releasesDir, "earlier"), setup.currentLink);
      },
      (path) => lstatSync(path).isSymbolicLink(),
    ],
    [
      "dangling link",
      (setup) => symlinkSync(join(setup.root, "nowhere"), setup.currentLink),
      (path) => lstatSync(path).isSymbolicLink(),
    ],
    [
      "file",
      (setup) => writeFileSync(setup.currentLink, "keep\n"),
      (path) => lstatSync(path).isFile(),
    ],
    [
      "folder",
      (setup) => mkdirSync(setup.currentLink, { mode: 0o700 }),
      (path) => lstatSync(path).isDirectory(),
    ],
  ];
  for (const [, prepare, stillThere] of kinds) {
    const setup = createFirstInstallFixture();
    prepare(setup);
    const result = await runShell(
      driver,
      ["--first-install", "first-release"],
      firstInstallEnv(setup, targetPort, candidatePort),
    );
    expect(result.exitCode).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(`First install refused: ${setup.currentLink} already exists`);
    expect(lines[0]).toContain("--adopt");
    expect(stillThere(setup.currentLink)).toBe(true);
    expect(pathExists(join(setup.releasesDir, "first-release"))).toBe(false);
    expect(readCalls(setup)).toEqual([]);
  }

  // A previous link shows an earlier install as well.
  const withPrevious = createFirstInstallFixture();
  symlinkSync(join(withPrevious.root, "nowhere"), join(withPrevious.deployRoot, "previous"));
  const previous = await runShell(
    driver,
    ["--first-install", "first-release"],
    firstInstallEnv(withPrevious, targetPort, candidatePort),
  );
  expect(previous.exitCode).toBe(1);
  expect(previous.stderr).toContain("previous already exists");
  expect(lstatSync(join(withPrevious.deployRoot, "previous")).isSymbolicLink()).toBe(true);

  // The release id is checked the same way as without the flag.
  const badId = await runShell(
    driver,
    ["--first-install", "../escape"],
    firstInstallEnv(withPrevious, targetPort, candidatePort),
  );
  expect(badId.exitCode).toBe(1);
  expect(badId.stderr).toContain("Invalid release ID");
}, 60_000);

test("a failed first install removes current and the release folder, and the same id deploys on retry", async () => {
  const setup = createFirstInstallFixture();
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = firstInstallEnv(setup, targetPort, candidatePort);
  env.FAKE_SYSTEMCTL_FAIL_ONCE = "1";

  const failed = await runShell(driver, ["--first-install", "retry-first"], env);
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr).toContain("First install: starting fake-deckterm.service failed");
  expect(pathExists(setup.currentLink)).toBe(false);
  expect(pathExists(join(setup.releasesDir, "retry-first"))).toBe(false);
  expect(pathExists(join(setup.contractsDir, "retry-first.json"))).toBe(false);
  expect(candidateDirs(setup)).toEqual([]);
  // The shared settings file and the releases folder are left in place.
  expect(existsSync(setup.sharedEnv)).toBe(true);
  expect(existsSync(setup.releasesDir)).toBe(true);
  // The failed start is followed by a stop: a unit that restarts itself on
  // failure must not keep trying from the release folder cleanup removed.
  expect(readCalls(setup)).toEqual([
    "--user is-active fake-deckterm.service",
    "--user start fake-deckterm.service",
    "--user stop fake-deckterm.service",
  ]);
  await expectPortClosed(candidatePort);

  const retried = await runShell(driver, ["--first-install", "retry-first"], env);
  expect(retried.exitCode).toBe(0);
  expect(retried.stdout).toContain("DeckTerm is serving release retry-first");
  expect(readlinkSync(setup.currentLink)).toBe(join(setup.releasesDir, "retry-first"));
  expect(existsSync(join(setup.contractsDir, "retry-first.json"))).toBe(true);
}, 60_000);

test("a first install whose service wrote its state folder before it failed: the retry is refused and says what to do", async () => {
  const setup = createFirstInstallFixture();
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = firstInstallEnv(setup, targetPort, candidatePort);
  env.FAKE_SYSTEMCTL_FAIL_ONCE = "write-state";
  const db = join(setup.liveState, "deckterm.db");

  const failed = await runShell(driver, ["--first-install", "wrote-state"], env);
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr).toContain("First install: starting fake-deckterm.service failed");
  expect(pathExists(setup.currentLink)).toBe(false);
  expect(pathExists(join(setup.releasesDir, "wrote-state"))).toBe(false);
  expect(pathExists(join(setup.contractsDir, "wrote-state.json"))).toBe(false);
  // Cleanup never touches the state folder, so the database stays.
  expect(existsSync(db)).toBe(true);

  // The same command is refused: DeckTerm has already run with that folder.
  const retried = await runShell(driver, ["--first-install", "wrote-state"], env);
  expect(retried.exitCode).toBe(1);
  const lines = retried.stderr.trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith("First install refused: found " + db + ", so DeckTerm has already run with the state folder " + setup.liveState + ".");
  expect(lines[0]).toContain("If an earlier first install on this host failed after the service had started");
  expect(lines[0]).toContain("journalctl --user -u fake-deckterm.service");
  expect(lines[0]).toContain("only if this new server holds nothing you need, empty the state folder yourself, then run the same command again");
  expect(lines[0]).toEndWith("Nothing was deleted.");
  expect(existsSync(db)).toBe(true);
  expect(pathExists(setup.currentLink)).toBe(false);
  expect(pathExists(join(setup.releasesDir, "wrote-state"))).toBe(false);

  // What the line says works: with the state folder emptied, the same
  // command installs.
  rmSync(db);
  const installed = await runShell(driver, ["--first-install", "wrote-state"], env);
  expect(installed.exitCode).toBe(0);
  expect(installed.stdout).toContain("DeckTerm is serving release wrote-state");
  expect(readlinkSync(setup.currentLink)).toBe(join(setup.releasesDir, "wrote-state"));
  await expectPortClosed(candidatePort);
}, 60_000);

test("an interrupted first install stops its service and removes only what it created", async () => {
  const setup = createFirstInstallFixture();
  const [targetPort, candidatePort] = await twoFreePorts();
  // The installer may create the empty state folder first; it must survive.
  mkdirSync(setup.liveState, { mode: 0o700 });
  const keep = join(setup.releasesDir, "keep-me");
  mkdirSync(keep, { mode: 0o700 });
  const env = firstInstallEnv(setup, targetPort, candidatePort);
  const pauseMarker = join(setup.root, "systemctl-paused");
  env.FAKE_SYSTEMCTL_PAUSE_MARKER = pauseMarker;

  const child = Bun.spawn(["bash", driver, "--first-install", "interrupted"], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (let attempt = 0; attempt < 400 && !existsSync(pauseMarker); attempt++) {
    await Bun.sleep(50);
  }
  expect(existsSync(pauseMarker)).toBe(true);
  child.kill("SIGTERM");
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode).toBe(143);
  expect(stdout).not.toContain("DeckTerm is serving");
  expect(pathExists(setup.currentLink)).toBe(false);
  expect(pathExists(join(setup.releasesDir, "interrupted"))).toBe(false);
  expect(pathExists(join(setup.contractsDir, "interrupted.json"))).toBe(false);
  expect(candidateDirs(setup)).toEqual([]);
  expect(existsSync(keep)).toBe(true);
  expect(statSync(setup.liveState).isDirectory()).toBe(true);
  expect(readCalls(setup).at(-1)).toBe("--user stop fake-deckterm.service");
  expect(existsSync(setup.servicePidFile)).toBe(false);
  await expectPortClosed(targetPort);
  for (const entry of readSpy(setup)) {
    expect(stdout + stderr).not.toContain(String(entry.token));
  }
}, 60_000);

test("first install takes the release lock before any check", async () => {
  const setup = createFirstInstallFixture();
  const [targetPort, candidatePort] = await twoFreePorts();
  const lockPath = join(setup.deployRoot, "shared", ".release-operation.lock");
  const readyPath = join(setup.root, "lock-ready");
  const locker = Bun.spawn(
    ["bash", "-c", 'exec 9>>"$1"; flock -x 9; : >"$2"; exec sleep 30', "lock-holder", lockPath, readyPath],
    { stdout: "ignore", stderr: "pipe" },
  );
  try {
    for (let attempt = 0; attempt < 100 && !existsSync(readyPath); attempt++) {
      await Bun.sleep(10);
    }
    expect(existsSync(readyPath)).toBe(true);
    const result = await runShell(
      driver,
      ["--first-install", "locked-first"],
      firstInstallEnv(setup, targetPort, candidatePort),
    );
    expect(result.exitCode).toBe(75);
    expect(pathExists(setup.currentLink)).toBe(false);
    expect(pathExists(join(setup.releasesDir, "locked-first"))).toBe(false);
  } finally {
    locker.kill("SIGTERM");
    await locker.exited;
  }
}, 30_000);

test("without the flag an empty host still fails at the backup as today", async () => {
  const setup = createFirstInstallFixture();
  const [targetPort, candidatePort] = await twoFreePorts();
  mkdirSync(setup.liveState, { mode: 0o700 });

  const result = await runShell(
    driver,
    ["plain-release"],
    firstInstallEnv(setup, targetPort, candidatePort),
  );
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("backup failed: DeckTerm state DB not found");
  expect(pathExists(setup.currentLink)).toBe(false);
  expect(pathExists(join(setup.releasesDir, "plain-release"))).toBe(false);
  expect(pathExists(join(setup.contractsDir, "plain-release.json"))).toBe(false);
  expect(readCalls(setup)).toEqual([]);
  expect(readSpy(setup)).toEqual([]);
}, 30_000);

test("first install refuses when the schema-contracts folder holds any entry, and a cleaned-up failure still retries", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();
  const entries: Array<[string, (dir: string, setup: FirstInstallFixture) => void]> = [
    ["older-release.json", (dir) => writeFileSync(join(dir, "older-release.json"), "{}\n", { mode: 0o600 })],
    ["linked.json", (dir, setup) => symlinkSync(join(setup.root, "nowhere"), join(dir, "linked.json"))],
    ["leftover", (dir) => mkdirSync(join(dir, "leftover"), { mode: 0o700 })],
  ];
  for (const [name, prepare] of entries) {
    const setup = createFirstInstallFixture();
    mkdirSync(setup.contractsDir, { recursive: true, mode: 0o700 });
    prepare(setup.contractsDir, setup);
    const result = await runShell(
      driver,
      ["--first-install", "first-release"],
      firstInstallEnv(setup, targetPort, candidatePort),
    );
    expect(result.exitCode).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(`First install refused: found ${join(setup.contractsDir, name)}`);
    expect(lines[0]).toContain("--adopt");
    expect(lines[0]).toContain("Nothing was deleted.");
    expect(pathExists(join(setup.contractsDir, name))).toBe(true);
    expect(pathExists(setup.currentLink)).toBe(false);
    expect(pathExists(join(setup.releasesDir, "first-release"))).toBe(false);
    expect(readCalls(setup)).toEqual([]);
    expect(readSpy(setup)).toEqual([]);
  }

  // A failure after the contract was written leaves the folder empty again,
  // so the same id is accepted on the retry.
  const setup = createFirstInstallFixture();
  const env = firstInstallEnv(setup, targetPort, candidatePort);
  env.FAKE_SYSTEMCTL_FAIL_ONCE = "1";
  const failed = await runShell(driver, ["--first-install", "contract-retry"], env);
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr).toContain("First install: starting fake-deckterm.service failed");
  expect(readdirSync(setup.contractsDir)).toEqual([]);
  const retried = await runShell(driver, ["--first-install", "contract-retry"], env);
  expect(retried.exitCode).toBe(0);
  expect(readdirSync(setup.contractsDir)).toEqual(["contract-retry.json"]);
}, 60_000);

test("first install refuses before creating anything when the target port is in use", async () => {
  const setup = createFirstInstallFixture();
  const [, candidatePort] = await twoFreePorts();
  const holder = createServer();
  await new Promise<void>((resolveListen) => holder.listen(0, "127.0.0.1", resolveListen));
  const targetPort = (holder.address() as { port: number }).port;
  try {
    expect([4173, 4174, 4273]).not.toContain(targetPort);
    const result = await runShell(
      driver,
      ["--first-install", "port-busy"],
      firstInstallEnv(setup, targetPort, candidatePort),
    );
    expect(result.exitCode).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("First install refused:");
    expect(lines[0]).toContain(`port ${targetPort}`);
    expect(lines[0]).toContain("Nothing was deleted.");
    expect(pathExists(setup.currentLink)).toBe(false);
    expect(pathExists(join(setup.releasesDir, "port-busy"))).toBe(false);
    expect(readdirSync(setup.contractsDir)).toEqual([]);
    expect(candidateDirs(setup)).toEqual([]);
    expect(readCalls(setup)).toEqual([]);
    expect(readSpy(setup)).toEqual([]);
  } finally {
    await new Promise<void>((resolveClose) => holder.close(() => resolveClose()));
  }
}, 30_000);

test("first install refuses a state folder inside, equal to or around what it creates or removes", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();
  const placements: Array<[string, (setup: FirstInstallFixture) => string]> = [
    ["inside the release folder", (setup) => join(setup.releasesDir, "first-release", "state")],
    ["equal to the releases folder", (setup) => setup.releasesDir],
    [
      "through a link into the releases folder",
      (setup) => {
        symlinkSync(setup.releasesDir, join(setup.root, "state-link"));
        return join(setup.root, "state-link", "state");
      },
    ],
    ["around the deploy layout", (setup) => setup.deployRoot],
    ["inside the candidate area", (setup) => join(setup.deployRoot, "shared", ".candidate-first-release.x", "state")],
    ["inside the schema-contracts folder", (setup) => join(setup.contractsDir, "state")],
    ["at the current link path", (setup) => setup.currentLink],
  ];
  for (const [, place] of placements) {
    const setup = createFirstInstallFixture();
    const stateDir = place(setup);
    writeFileSync(
      setup.sharedEnv,
      readFileSync(setup.sharedEnv, "utf8").replace(
        /^DECKTERM_STATE_DIR=.*$/m,
        `DECKTERM_STATE_DIR=${stateDir}`,
      ),
      { mode: 0o600 },
    );
    const env = firstInstallEnv(setup, targetPort, candidatePort);
    env.FAKE_LIVE_STATE = stateDir;
    const result = await runShell(driver, ["--first-install", "first-release"], env);
    expect(result.exitCode).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(`First install refused: the state folder ${stateDir}`);
    expect(lines[0]).toContain("Nothing was deleted.");
    expect(pathExists(setup.currentLink)).toBe(false);
    expect(pathExists(join(setup.releasesDir, "first-release"))).toBe(false);
    expect(readCalls(setup)).toEqual([]);
    expect(readSpy(setup)).toEqual([]);
  }
}, 60_000);

test("first install refuses a unit that is already active and neither restarts nor stops it", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();
  for (const activeState of ["active", "activating"]) {
    const setup = createFirstInstallFixture();
    const env = firstInstallEnv(setup, targetPort, candidatePort);
    env.FAKE_SYSTEMCTL_ACTIVE = activeState;
    const result = await runShell(driver, ["--first-install", "first-release"], env);
    expect(result.exitCode).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("First install refused: the unit fake-deckterm.service is already");
    expect(lines[0]).toContain(activeState);
    expect(lines[0]).toContain("Nothing was deleted.");
    expect(readCalls(setup)).toEqual(["--user is-active fake-deckterm.service"]);
    expect(existsSync(setup.servicePidFile)).toBe(false);
    expect(pathExists(setup.currentLink)).toBe(false);
    expect(pathExists(join(setup.releasesDir, "first-release"))).toBe(false);
    expect(readSpy(setup)).toEqual([]);
  }
}, 30_000);

test("first install stops before the start when the state path changes once the current link exists", async () => {
  const setup = createFirstInstallFixture();
  const [targetPort, candidatePort] = await twoFreePorts();
  // A link through the future current link: before the run it resolves to
  // <deploy root>/alias-release/state, afterwards into the release folder.
  const alias = join(setup.root, "alias");
  symlinkSync(setup.deployRoot + "/current/../alias-release", alias);
  const stateDir = join(alias, "state");
  writeFileSync(
    setup.sharedEnv,
    readFileSync(setup.sharedEnv, "utf8").replace(/^DECKTERM_STATE_DIR=.*$/m, "DECKTERM_STATE_DIR=" + stateDir),
    { mode: 0o600 },
  );
  const env = firstInstallEnv(setup, targetPort, candidatePort);
  env.FAKE_LIVE_STATE = stateDir;
  const result = await runShell(driver, ["--first-install", "alias-release"], env);
  expect(result.exitCode).not.toBe(0);
  // The health waiter may print connection attempts; the driver's own lines
  // all start with "First install".
  const lines = result.stderr.trim().split("\n").filter((line) => line.startsWith("First install"));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("changes once the current link exists");
  expect(lines[0]).toContain("must not pass through the deploy root");
  expect(readCalls(setup)).toEqual(["--user is-active fake-deckterm.service"]);
  expect(pathExists(join(setup.releasesDir, "alias-release", "state"))).toBe(false);
  expect(pathExists(join(setup.deployRoot, "alias-release"))).toBe(false);
  expect(pathExists(setup.currentLink)).toBe(false);
  expect(pathExists(join(setup.releasesDir, "alias-release"))).toBe(false);
  expect(pathExists(join(setup.contractsDir, "alias-release.json"))).toBe(false);
  expect(existsSync(setup.servicePidFile)).toBe(false);
}, 60_000);

test("first install cleanup keeps a release folder that holds the state folder", async () => {
  const setup = createFirstInstallFixture();
  const [targetPort, candidatePort] = await twoFreePorts();
  // The state path passes every check; then, during the start, something
  // points it into the release folder and state is written there.
  const elsewhere = join(setup.root, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  const alias = join(setup.root, "alias");
  symlinkSync(elsewhere, alias);
  const stateDir = join(alias, "state");
  writeFileSync(
    setup.sharedEnv,
    readFileSync(setup.sharedEnv, "utf8").replace(/^DECKTERM_STATE_DIR=.*$/m, "DECKTERM_STATE_DIR=" + stateDir),
    { mode: 0o600 },
  );
  const env = firstInstallEnv(setup, targetPort, candidatePort);
  const releaseDir = join(setup.releasesDir, "kept-release");
  env.FAKE_SYSTEMCTL_RELINK = alias;
  env.FAKE_SYSTEMCTL_RELINK_TO = releaseDir;
  const result = await runShell(driver, ["--first-install", "kept-release"], env);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain(
    "First install cleanup: the state folder " + stateDir + " resolves to " + join(releaseDir, "state"),
  );
  expect(result.stderr).toContain("move the state out by hand");
  expect(existsSync(join(releaseDir, "state", "deckterm.db"))).toBe(true);
  expect(pathExists(setup.currentLink)).toBe(false);
  expect(pathExists(join(setup.contractsDir, "kept-release.json"))).toBe(false);
  expect(readCalls(setup)).toEqual([
    "--user is-active fake-deckterm.service",
    "--user start fake-deckterm.service",
    "--user stop fake-deckterm.service",
  ]);
}, 60_000);

// ── Release archives with a manifest (installer plan, slice 12) ─────────────

// A bun wrapper that logs every call (one line of arguments, then the folder
// for an install). An install exits with FAKE_BUN_INSTALL_EXIT, so a test that
// must not install sets it to fail. When FAKE_BUN_AFTER_FIRST_VERIFY names a
// file, the first manifest check runs as usual and then that file is changed:
// a change between the check of the incoming folder and its copy.
const LOGGING_BUN = String.raw`#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_BUN_CALLS"
if [[ "${"$"}{1:-}" == install ]] || [[ "${"$"}{1:-}" == --no-env-file && "${"$"}{2:-}" == install ]]; then
  printf 'install-cwd %s\n' "$PWD" >>"$FAKE_BUN_CALLS"
  exit "${"$"}{FAKE_BUN_INSTALL_EXIT:-0}"
fi
if [[ -n "${"$"}{FAKE_BUN_AFTER_FIRST_VERIFY:-}" && "$*" == *release-manifest.ts\ verify* && ! -e "$FAKE_BUN_CALLS.verified" ]]; then
  : >"$FAKE_BUN_CALLS.verified"
  "$FAKE_REAL_BUN" "$@"
  status=$?
  printf 'changed after the check\n' >>"$FAKE_BUN_AFTER_FIRST_VERIFY"
  exit "$status"
fi
if [[ -n "${"$"}{FAKE_BUN_SWAP_FROM:-}" && "$*" == *release-manifest.ts\ verify* && ! -e "$FAKE_BUN_CALLS.swapped" ]]; then
  : >"$FAKE_BUN_CALLS.swapped"
  "$FAKE_REAL_BUN" "$@"
  status=$?
  cp -R "$FAKE_BUN_SWAP_FROM"/. "$FAKE_BUN_SWAP_TO"/
  exit "$status"
fi
exec "$FAKE_REAL_BUN" "$@"
`;

// The driver clears the environment for some bun calls, so the log, the real
// bun and the install answer are written into the wrapper itself.
function useLoggingBun(setup: DeployFixture, env: Record<string, string>, installExit: number): string {
  const calls = join(setup.root, "bun-calls.log");
  const [shebang, ...body] = LOGGING_BUN.split("\n");
  writeExecutable(
    setup.bunWrapper,
    [
      shebang,
      "FAKE_BUN_CALLS=" + JSON.stringify(calls),
      "FAKE_REAL_BUN=" + JSON.stringify(process.execPath),
      "FAKE_BUN_INSTALL_EXIT=" + installExit,
      ...body,
    ].join("\n"),
  );
  env.FAKE_BUN_CALLS = calls;
  return calls;
}

function bunCalls(calls: string): string[] {
  return existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : [];
}

function installCalls(calls: string): string[] {
  return bunCalls(calls).filter((line) => /^(--no-env-file )?install( |$)/.test(line));
}

// Turns the fixture's incoming folder into what scripts/build-release.ts
// makes: bundled runtime packages, VERSION and the manifest.
function makeArchiveSource(setup: DeployFixture): void {
  mkdirSync(join(setup.sourceDir, "node_modules", "fake-runtime"), { recursive: true });
  writeFileSync(join(setup.sourceDir, "node_modules", "fake-runtime", "package.json"), '{"name":"fake-runtime"}\n');
  writeFileSync(join(setup.sourceDir, "node_modules", "fake-runtime", "index.js"), "export const bundled = true;\n");
  writeFileSync(join(setup.sourceDir, "VERSION"), "9.9.9\n0123456789abcdef0123456789abcdef01234567\n");
  writeFileSync(join(setup.sourceDir, MANIFEST_NAME), buildManifestText(setup.sourceDir));
}

test("an archive with a manifest deploys without running bun install", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();

  // An upgrade of a running server.
  const setup = createDeployFixture(false);
  const env = deployEnv(setup, targetPort, candidatePort);
  const calls = useLoggingBun(setup, env, 97);
  makeArchiveSource(setup);
  const deployed = await runShell(driver, ["archive-release"], env);
  expect(deployed.exitCode, deployed.stderr).toBe(0);
  expect(deployed.stdout.trim().split("\n")).toEqual([
    "Release archive-release: every file matches its manifest; using its bundled packages, not the package registry.",
    "Verified: DeckTerm is serving release archive-release.",
  ]);
  expect(installCalls(calls)).toEqual([]);
  // Checked twice: the incoming folder, then the copy.
  const releaseDir = join(setup.deployRoot, "releases", "archive-release");
  expect(bunCalls(calls).filter((line) => line.includes("release-manifest.ts verify"))).toEqual([
    "--no-env-file --config=/dev/null " + join(repoRoot, "scripts", "release-manifest.ts") + " verify " + setup.sourceDir,
    "--no-env-file --config=/dev/null " + join(repoRoot, "scripts", "release-manifest.ts") + " verify " + releaseDir,
  ]);
  expect(readlinkSync(setup.currentLink)).toBe(releaseDir);
  expect(readFileSync(join(releaseDir, "node_modules", "fake-runtime", "index.js"), "utf8")).toBe(
    "export const bundled = true;\n",
  );
  await expectPortClosed(candidatePort);

  // The first install on an empty host takes the same path (on other ports:
  // the upgraded service above still runs until the test ends).
  const [firstTarget, firstCandidate] = await twoFreePorts();
  const first = createFirstInstallFixture();
  const firstEnv = firstInstallEnv(first, firstTarget, firstCandidate);
  const firstCalls = useLoggingBun(first, firstEnv, 97);
  makeArchiveSource(first);
  const installed = await runShell(driver, ["--first-install", "archive-release"], firstEnv);
  expect(installed.exitCode, installed.stderr).toBe(0);
  expect(installed.stdout).toContain("using its bundled packages, not the package registry");
  expect(installed.stdout).toContain("DeckTerm is serving release archive-release");
  expect(installCalls(firstCalls)).toEqual([]);
  expect(
    existsSync(join(first.releasesDir, "archive-release", "node_modules", "fake-runtime", "index.js")),
  ).toBe(true);
  await expectPortClosed(firstCandidate);
}, 60_000);

test("an archive whose manifest does not match its files is refused before promotion", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();
  const cases: Array<{
    name: string;
    change: (setup: DeployFixture, env: Record<string, string>) => void;
    stderr: (setup: DeployFixture) => string[];
  }> = [
    {
      name: "a changed file",
      change: (setup) => writeFileSync(join(setup.sourceDir, "backend", "index.ts"), FAKE_BACKEND + "\n// changed\n"),
      stderr: () => ['different from the manifest: "backend/index.ts"'],
    },
    {
      name: "an extra file",
      change: (setup) => writeFileSync(join(setup.sourceDir, "node_modules", "fake-runtime", "extra.js"), "x\n"),
      stderr: () => ['not in the manifest: "node_modules/fake-runtime/extra.js"'],
    },
    {
      name: "an extra file the copy would leave out",
      change: (setup) => writeFileSync(join(setup.sourceDir, ".env.local"), "X=1\n"),
      stderr: () => ['not in the manifest: ".env.local"'],
    },
    {
      name: "a missing file",
      change: (setup) => rmSync(join(setup.sourceDir, "node_modules", "fake-runtime", "index.js")),
      stderr: () => ['missing: "node_modules/fake-runtime/index.js"'],
    },
    {
      name: "a link that stays inside the release",
      change: (setup) =>
        symlinkSync("index.js", join(setup.sourceDir, "node_modules", "fake-runtime", "alias.js")),
      stderr: () => ['is a link (a release archive holds none): "node_modules/fake-runtime/alias.js"'],
    },
    {
      name: "a manifest path that leaves the release",
      change: (setup) => {
        const path = join(setup.sourceDir, MANIFEST_NAME);
        writeFileSync(path, "0".repeat(64) + "  ../outside\n" + readFileSync(path, "utf8"));
      },
      stderr: () => ['names a path that has a "." or ".." name: "../outside"'],
    },
    {
      name: "a manifest that is a link",
      change: (setup) => {
        const path = join(setup.sourceDir, MANIFEST_NAME);
        const elsewhere = join(setup.root, "manifest-elsewhere");
        writeFileSync(elsewhere, readFileSync(path));
        rmSync(path);
        symlinkSync(elsewhere, path);
      },
      stderr: () => [MANIFEST_NAME + " is not a regular file (a link or a folder)"],
    },
    {
      name: "a change after the incoming folder was checked",
      change: (setup, env) => {
        env.FAKE_BUN_AFTER_FIRST_VERIFY = join(setup.sourceDir, "backend", "index.ts");
      },
      stderr: (setup) => [
        'different from the manifest: "backend/index.ts"',
        "Release refused-release refused: the copy in " +
          join(setup.deployRoot, "releases", "refused-release") +
          " does not match its MANIFEST.sha256.",
      ],
    },
    {
      name: "a removed manifest when the caller requires one",
      change: (setup, env) => {
        rmSync(join(setup.sourceDir, MANIFEST_NAME));
        env.REQUIRE_RELEASE_MANIFEST = "1";
      },
      stderr: (setup) => [
        "Release refused-release refused: REQUIRE_RELEASE_MANIFEST=1, but " +
          setup.sourceDir +
          " has no MANIFEST.sha256. Nothing was changed.",
      ],
    },
  ];
  for (const refusal of cases) {
    const setup = createDeployFixture(false);
    const env = deployEnv(setup, targetPort, candidatePort);
    const calls = useLoggingBun(setup, env, 97);
    makeArchiveSource(setup);
    refusal.change(setup, env);
    const result = await runShell(driver, ["refused-release"], env);
    const label = refusal.name + ": " + result.stderr;
    expect(result.exitCode, label).toBe(1);
    for (const text of refusal.stderr(setup)) expect(result.stderr, label).toContain(text);
    if (!refusal.name.includes("requires one")) {
      expect(result.stderr, label).toContain("does not match its MANIFEST.sha256. Nothing was promoted or started.");
    }
    // Nothing promoted, started, backed up or installed; no leftovers.
    expect(readlinkSync(setup.currentLink), label).toBe(setup.oldRelease);
    expect(pathExists(join(setup.deployRoot, "releases", "refused-release")), label).toBe(false);
    expect(pathExists(join(setup.deployRoot, "previous")), label).toBe(false);
    expect(existsSync(join(setup.liveState, "backups")), label).toBe(false);
    expect(existsSync(setup.servicePidFile), label).toBe(false);
    expect(installCalls(calls), label).toEqual([]);
    expect(
      readdirSync(join(setup.deployRoot, "shared")).filter((name) => name.startsWith(".candidate-")),
      label,
    ).toEqual([]);
  }
}, 90_000);

test("a commit archive without a manifest installs dependencies as before", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  const calls = useLoggingBun(setup, env, 0);
  // A node_modules folder in the incoming folder is still left out without a manifest.
  mkdirSync(join(setup.sourceDir, "node_modules", "stray"), { recursive: true });
  writeFileSync(join(setup.sourceDir, "node_modules", "stray", "index.js"), "stray\n");

  const deployed = await runShell(driver, ["commit-release"], env);
  expect(deployed.exitCode).toBe(0);
  expect(deployed.stdout.trim().split("\n")).toEqual(["Verified: DeckTerm is serving release commit-release."]);
  const releaseDir = join(setup.deployRoot, "releases", "commit-release");
  expect(installCalls(calls)).toEqual(["--no-env-file install --frozen-lockfile --ignore-scripts"]);
  expect(bunCalls(calls)).toContain("install-cwd " + releaseDir);
  expect(bunCalls(calls).some((line) => line.includes("release-manifest.ts"))).toBe(false);
  expect(existsSync(join(releaseDir, "node_modules"))).toBe(false);
  expect(readlinkSync(setup.currentLink)).toBe(releaseDir);
  await expectPortClosed(candidatePort);
}, 30_000);

// ── Round 2: a manifest digest held outside the folder, and private modes ────

function manifestSha256(dir: string): string {
  return createHash("sha256").update(readFileSync(join(dir, MANIFEST_NAME))).digest("hex");
}

// What someone who can write the incoming folder would do: change a file and
// rewrite its manifest line to match. Returns a folder with just those two
// files, ready to be copied over the incoming folder.
function consistentRewrite(setup: DeployFixture): string {
  const copy = join(setup.root, "rewrite-copy");
  cpSync(setup.sourceDir, copy, { recursive: true });
  writeFileSync(join(copy, "backend", "index.ts"), FAKE_BACKEND + "\n// rewritten with its manifest line\n");
  writeFileSync(join(copy, MANIFEST_NAME), buildManifestText(copy));
  const swap = join(setup.root, "rewrite-swap");
  mkdirSync(join(swap, "backend"), { recursive: true });
  copyFileSync(join(copy, "backend", "index.ts"), join(swap, "backend", "index.ts"));
  copyFileSync(join(copy, MANIFEST_NAME), join(swap, MANIFEST_NAME));
  return swap;
}

function expectNothingChanged(setup: DeployFixture, calls: string, label: string): void {
  expect(readlinkSync(setup.currentLink), label).toBe(setup.oldRelease);
  expect(pathExists(join(setup.deployRoot, "releases", "pinned-release")), label).toBe(false);
  expect(pathExists(join(setup.deployRoot, "previous")), label).toBe(false);
  expect(existsSync(join(setup.liveState, "backups")), label).toBe(false);
  expect(existsSync(setup.servicePidFile), label).toBe(false);
  expect(installCalls(calls), label).toEqual([]);
  expect(
    readdirSync(join(setup.deployRoot, "shared")).filter((name) => name.startsWith(".candidate-")),
    label,
  ).toEqual([]);
}

test("with RELEASE_MANIFEST_SHA256 a file rewritten together with its manifest line is refused", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();

  // Rewritten before the driver runs: refused at the first check, nothing created.
  const before = createDeployFixture(false);
  const beforeEnv = deployEnv(before, targetPort, candidatePort);
  const beforeCalls = useLoggingBun(before, beforeEnv, 97);
  makeArchiveSource(before);
  beforeEnv.RELEASE_MANIFEST_SHA256 = manifestSha256(before.sourceDir);
  cpSync(consistentRewrite(before), before.sourceDir, { recursive: true });
  let result = await runShell(driver, ["pinned-release"], beforeEnv);
  expect(result.exitCode, result.stderr).toBe(1);
  expect(result.stderr).toContain(MANIFEST_NAME + " is not the manifest of the verified archive");
  expect(result.stderr).toContain(
    "Release pinned-release refused: the incoming folder " + before.sourceDir + " does not match its MANIFEST.sha256.",
  );
  expectNothingChanged(before, beforeCalls, "rewritten before");

  // Rewritten between the first check and the copy: refused at the check of the copy.
  const between = createDeployFixture(false);
  const betweenEnv = deployEnv(between, targetPort, candidatePort);
  const betweenCalls = useLoggingBun(between, betweenEnv, 97);
  makeArchiveSource(between);
  betweenEnv.RELEASE_MANIFEST_SHA256 = manifestSha256(between.sourceDir);
  betweenEnv.FAKE_BUN_SWAP_FROM = consistentRewrite(between);
  betweenEnv.FAKE_BUN_SWAP_TO = between.sourceDir;
  result = await runShell(driver, ["pinned-release"], betweenEnv);
  expect(result.exitCode, result.stderr).toBe(1);
  expect(result.stderr).toContain(MANIFEST_NAME + " is not the manifest of the verified archive");
  expect(result.stderr).toContain(
    "Release pinned-release refused: the copy in " +
      join(between.deployRoot, "releases", "pinned-release") +
      " does not match its MANIFEST.sha256.",
  );
  expectNothingChanged(between, betweenCalls, "rewritten between the checks");
}, 60_000);

test("RELEASE_MANIFEST_SHA256 must be 64 lowercase hex digits and needs a manifest", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();
  const good = "a".repeat(64);
  const cases: Array<{ value: string; manifest: boolean; stderr: string }> = [
    { value: "", manifest: true, stderr: "RELEASE_MANIFEST_SHA256 must be the SHA-256 of MANIFEST.sha256, 64 lowercase hex digits" },
    { value: "abc", manifest: true, stderr: "64 lowercase hex digits" },
    { value: good.toUpperCase(), manifest: true, stderr: "64 lowercase hex digits" },
    { value: good + "a", manifest: true, stderr: "64 lowercase hex digits" },
    { value: good + "\n", manifest: true, stderr: "64 lowercase hex digits" },
    { value: good, manifest: false, stderr: "RELEASE_MANIFEST_SHA256 is set, but " },
  ];
  for (const refusal of cases) {
    const setup = createDeployFixture(false);
    const env = deployEnv(setup, targetPort, candidatePort);
    const calls = useLoggingBun(setup, env, 97);
    if (refusal.manifest) makeArchiveSource(setup);
    env.RELEASE_MANIFEST_SHA256 = refusal.value;
    const result = await runShell(driver, ["pinned-release"], env);
    const label = JSON.stringify(refusal.value) + ": " + result.stderr;
    expect(result.exitCode, label).toBe(1);
    expect(result.stderr, label).toContain(refusal.stderr);
    expect(result.stderr.trim(), label).toEndWith("Nothing was changed.");
    expect(bunCalls(calls).some((line) => line.includes("release-manifest.ts")), label).toBe(false);
    expectNothingChanged(setup, calls, label);
  }
}, 60_000);

test("the right RELEASE_MANIFEST_SHA256 installs, and both checks are given it", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  const calls = useLoggingBun(setup, env, 97);
  makeArchiveSource(setup);
  const pinned = manifestSha256(setup.sourceDir);
  env.RELEASE_MANIFEST_SHA256 = pinned;
  const deployed = await runShell(driver, ["pinned-release"], env);
  expect(deployed.exitCode, deployed.stderr).toBe(0);
  const releaseDir = join(setup.deployRoot, "releases", "pinned-release");
  const tool = join(repoRoot, "scripts", "release-manifest.ts");
  expect(bunCalls(calls).filter((line) => line.includes("release-manifest.ts verify"))).toEqual([
    "--no-env-file --config=/dev/null " + tool + " verify " + setup.sourceDir + " --manifest-sha256 " + pinned,
    "--no-env-file --config=/dev/null " + tool + " verify " + releaseDir + " --manifest-sha256 " + pinned,
  ]);
  expect(installCalls(calls)).toEqual([]);
  expect(readlinkSync(setup.currentLink)).toBe(releaseDir);
  await expectPortClosed(candidatePort);
}, 30_000);

// The manifest check runs from the driver's own folder, where a relative
// SOURCE_DIR would name another folder. The driver makes it absolute once,
// against the folder it was started in, so the folder that is checked is the
// folder that is copied.
test("a relative SOURCE_DIR names the folder below the one the driver was started in, for the manifest check too", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  const calls = useLoggingBun(setup, env, 97);
  makeArchiveSource(setup);
  const pinned = manifestSha256(setup.sourceDir);
  env.RELEASE_MANIFEST_SHA256 = pinned;
  env.SOURCE_DIR = basename(setup.sourceDir);
  const deployed = await runShell(driver, ["relative-source"], env, dirname(setup.sourceDir));
  expect(deployed.exitCode, deployed.stderr).toBe(0);
  const releaseDir = join(setup.deployRoot, "releases", "relative-source");
  const tool = join(repoRoot, "scripts", "release-manifest.ts");
  expect(bunCalls(calls).filter((line) => line.includes("release-manifest.ts verify"))).toEqual([
    "--no-env-file --config=/dev/null " + tool + " verify " + realpathSync(setup.sourceDir) + " --manifest-sha256 " + pinned,
    "--no-env-file --config=/dev/null " + tool + " verify " + releaseDir + " --manifest-sha256 " + pinned,
  ]);
  expect(readlinkSync(setup.currentLink)).toBe(releaseDir);
  expect(readFileSync(join(releaseDir, "VERSION"), "utf8")).toStartWith("9.9.9\n");
  await expectPortClosed(candidatePort);
}, 30_000);

// The folder test follows a link before it applies "..": link/../source is the
// source beside the link's target. The shell's own cd would cut "link/.."
// first and land in another folder. The driver must copy the folder it tested.
test("a relative SOURCE_DIR through a link is the folder the folder test sees, not the one left after cutting names", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  useLoggingBun(setup, env, 97);
  makeArchiveSource(setup);
  const start = dirname(setup.sourceDir);
  const name = basename(setup.sourceDir);
  // <start>/<name> is a decoy (9.9.9); <start>/other/<name> (8.8.8) is what
  // link/../<name> names, because link leads to <start>/other/sub.
  const named = join(start, "other", name);
  mkdirSync(join(start, "other", "sub"), { recursive: true });
  cpSync(setup.sourceDir, named, { recursive: true });
  rmSync(join(named, MANIFEST_NAME));
  writeFileSync(join(named, "VERSION"), "8.8.8\n0123456789abcdef0123456789abcdef01234567\n");
  writeFileSync(join(named, MANIFEST_NAME), buildManifestText(named));
  symlinkSync(join("other", "sub"), join(start, "link"));
  env.SOURCE_DIR = "link/../" + name;
  const deployed = await runShell(driver, ["through-a-link"], env, start);
  expect(deployed.exitCode, deployed.stderr).toBe(0);
  const releaseDir = join(setup.deployRoot, "releases", "through-a-link");
  expect(readFileSync(join(releaseDir, "VERSION"), "utf8")).toStartWith("8.8.8\n");
  await expectPortClosed(candidatePort);
}, 30_000);

// With CDPATH in the environment, "cd" with a relative name looks in those
// folders first and prints the one it chose, so a path worked out with
// $(cd ... && pwd) would hold two lines. The driver unsets it.
test("an inherited CDPATH changes nothing: a driver started by a relative path with a relative SOURCE_DIR deploys", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  useLoggingBun(setup, env, 97);
  makeArchiveSource(setup);
  const start = dirname(setup.sourceDir);
  symlinkSync(join(repoRoot, "scripts"), join(start, "scripts"));
  env.CDPATH = ".";
  env.SOURCE_DIR = basename(setup.sourceDir);
  const deployed = await runShell(join("scripts", "deploy_release.sh"), ["with-cdpath"], env, start);
  expect(deployed.exitCode, deployed.stderr).toBe(0);
  const releaseDir = join(setup.deployRoot, "releases", "with-cdpath");
  expect(readlinkSync(setup.currentLink)).toBe(releaseDir);
  expect(readFileSync(join(releaseDir, "VERSION"), "utf8")).toStartWith("9.9.9\n");
  await expectPortClosed(candidatePort);
}, 30_000);

// A command substitution drops line feeds at the end of what it captures. A
// folder whose name ends in one must stay that folder and not become its
// sibling without the line feed. Seen through a refusal that prints the path.
test("a relative SOURCE_DIR that leads to a folder whose name ends in a line feed keeps that name", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  const start = dirname(setup.sourceDir);
  const odd = join(start, "nl", "src\n");
  mkdirSync(odd, { recursive: true });
  mkdirSync(join(start, "nl", "src"));
  symlinkSync(odd, join(start, "rel"));
  env.SOURCE_DIR = "rel";
  env.REQUIRE_RELEASE_MANIFEST = "1";
  const refused = await runShell(driver, ["odd-name"], env, start);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain("REQUIRE_RELEASE_MANIFEST=1, but " + realpathSync(odd) + " has no MANIFEST.sha256. Nothing was changed.");
  expect(existsSync(join(setup.deployRoot, "releases", "odd-name"))).toBe(false);
});

test("a relative SOURCE_DIR that names no folder is refused as before, with the path as given", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  env.SOURCE_DIR = "no-such-folder-here";
  const refused = await runShell(driver, ["relative-missing"], env, dirname(setup.sourceDir));
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain("Source directory not found: no-such-folder-here");
  expect(existsSync(join(setup.deployRoot, "releases", "relative-missing"))).toBe(false);
});

test("an archive's release copy has no group or other write permission, whatever the incoming modes", async () => {
  const setup = createDeployFixture(false);
  const [targetPort, candidatePort] = await twoFreePorts();
  const env = deployEnv(setup, targetPort, candidatePort);
  useLoggingBun(setup, env, 97);
  makeArchiveSource(setup);
  chmodSync(join(setup.sourceDir, "backend", "index.ts"), 0o666);
  chmodSync(join(setup.sourceDir, "node_modules", "fake-runtime", "index.js"), 0o666);
  chmodSync(join(setup.sourceDir, "node_modules", "fake-runtime"), 0o777);
  chmodSync(join(setup.sourceDir, "backend"), 0o777);
  chmodSync(setup.sourceDir, 0o777);
  const deployed = await runShell(driver, ["moded-release"], env);
  expect(deployed.exitCode, deployed.stderr).toBe(0);
  const releaseDir = join(setup.deployRoot, "releases", "moded-release");
  const writable: string[] = [];
  const walk = (dir: string) => {
    const info = lstatSync(dir);
    if (info.isSymbolicLink()) return;
    if ((info.mode & 0o022) !== 0) writable.push(dir + " " + (info.mode & 0o777).toString(8));
    if (info.isDirectory()) for (const name of readdirSync(dir)) walk(join(dir, name));
  };
  walk(releaseDir);
  expect(writable).toEqual([]);
  // The checked files are all there.
  expect(statSync(join(releaseDir, "node_modules", "fake-runtime", "index.js")).mode & 0o777).toBe(0o644);
  await expectPortClosed(candidatePort);
}, 30_000);

// ── Round 3: an archive's copy is never writable by another account ──────────

// An rsync stand-in next to the bun wrapper (the driver puts that folder first
// on PATH): it logs each command line, runs the real rsync, and right after it
// lists every entry of the destination that its group or others may write.
function useWatchingRsync(setup: DeployFixture): string {
  const log = join(setup.root, "rsync-calls.log");
  const realRsync = Bun.which("rsync");
  if (!realRsync) throw new Error("rsync is not installed");
  writeExecutable(
    join(setup.bunWrapper, "..", "rsync"),
    [
      "#!/usr/bin/env bash",
      "printf 'rsync %s\\n' \"$*\" >>" + JSON.stringify(log),
      JSON.stringify(realRsync) + ' "$@"',
      "status=$?",
      'dest="${@: -1}"',
      "find \"$dest\" ! -type l -perm /022 -printf 'writable-after-rsync %p %m\\n' >>" + JSON.stringify(log) + " 2>/dev/null",
      'exit "$status"',
      "",
    ].join("\n"),
  );
  return log;
}

function openModes(setup: DeployFixture): void {
  chmodSync(join(setup.sourceDir, "backend", "index.ts"), 0o666);
  chmodSync(join(setup.sourceDir, "backend"), 0o777);
  chmodSync(setup.sourceDir, 0o777);
  if (existsSync(join(setup.sourceDir, "node_modules", "fake-runtime"))) {
    chmodSync(join(setup.sourceDir, "node_modules", "fake-runtime", "index.js"), 0o666);
    chmodSync(join(setup.sourceDir, "node_modules", "fake-runtime"), 0o777);
  }
}

test("an archive's copy is never writable by group or others; without a manifest rsync runs as before", async () => {
  const [targetPort, candidatePort] = await twoFreePorts();

  const setup = createDeployFixture(false);
  const env = deployEnv(setup, targetPort, candidatePort);
  useLoggingBun(setup, env, 97);
  makeArchiveSource(setup);
  openModes(setup);
  const log = useWatchingRsync(setup);
  const deployed = await runShell(driver, ["never-open-release"], env);
  expect(deployed.exitCode, deployed.stderr).toBe(0);
  const lines = readFileSync(log, "utf8").trim().split("\n");
  const calls = lines.filter((line) => line.startsWith("rsync "));
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(call).toStartWith("rsync -a ");
  for (const call of calls) expect(call.split(" ")).toContain("--chmod=go-w");
  // Right after each copy, nothing in the release could be written by another account.
  expect(lines.filter((line) => line.startsWith("writable-after-rsync"))).toEqual([]);
  const releaseDir = join(setup.deployRoot, "releases", "never-open-release");
  expect(statSync(join(releaseDir, "backend", "index.ts")).mode & 0o777).toBe(0o644);
  expect(statSync(join(releaseDir, "backend")).mode & 0o777).toBe(0o755);
  expect(statSync(join(releaseDir, "node_modules", "fake-runtime")).mode & 0o777).toBe(0o755);
  await expectPortClosed(candidatePort);

  // A commit archive: the one rsync of before, without the option.
  const [commitTarget, commitCandidate] = await twoFreePorts();
  const plain = createDeployFixture(false);
  const plainEnv = deployEnv(plain, commitTarget, commitCandidate);
  useLoggingBun(plain, plainEnv, 0);
  const plainLog = useWatchingRsync(plain);
  const plainDeployed = await runShell(driver, ["plain-release"], plainEnv);
  expect(plainDeployed.exitCode, plainDeployed.stderr).toBe(0);
  const plainCalls = readFileSync(plainLog, "utf8").trim().split("\n").filter((line) => line.startsWith("rsync "));
  expect(plainCalls).toHaveLength(1);
  expect(plainCalls[0]).toStartWith("rsync -a --delete --exclude .git ");
  expect(plainCalls[0]).not.toContain("--chmod");
  await expectPortClosed(commitCandidate);
}, 60_000);


// ── The folder a driver is started in ──────────────────────────────────────
// Bun reads a bunfig.toml from the folder it is started in and runs its
// preload entries before the script, and a plain start loads that folder's
// .env. Here a driver is started from a folder that holds both. A stand-in Bun
// preloads a probe that records, for every Bun process the driver starts, its
// folder, its arguments and whether the planted .env's name reached it.

const START_FOLDER_PROBE = "DECKTERM_START_FOLDER_PROBE";

/** A bunfig.toml whose preload appends to the marker file, and a .env. */
function plantBunFiles(folder: string, marker: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "bunfig.toml"), 'preload = ["./planted-preload.ts"]\n');
  writeFileSync(
    join(folder, "planted-preload.ts"),
    'import { appendFileSync } from "node:fs";\n' +
      "appendFileSync(" + JSON.stringify(marker) + ', process.argv.join(" ") + "\\n");\n',
  );
  writeFileSync(join(folder, ".env"), START_FOLDER_PROBE + "=from-the-start-folder\n");
}

interface BunStartRecord {
  cwd: string;
  argv: string[];
  probe: string | null;
}

/** A stand-in Bun that skips the package install, as bun-wrapper does, and
 *  records every other start. */
function recordingBun(setup: DeployFixture): { recorder: string; read: () => BunStartRecord[] } {
  const records = join(setup.root, "bun-starts.jsonl");
  const probe = join(setup.root, "bin", "record-start.ts");
  writeFileSync(
    probe,
    'import { appendFileSync } from "node:fs";\n' +
      "appendFileSync(" + JSON.stringify(records) + ", JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(1), probe: process.env." +
      START_FOLDER_PROBE + ' ?? null }) + "\\n");\n',
  );
  const recorder = join(setup.root, "bin", "bun-recorder");
  writeExecutable(
    recorder,
    '#!/usr/bin/env bash\nif [[ "$' + '{1:-}" == install ]] || [[ "$' + '{1:-}" == --no-env-file && "$' + '{2:-}" == install ]]; then exit 0; fi\n' +
      "exec " + process.execPath + " --preload " + probe + ' "$@"\n',
  );
  const read = () =>
    existsSync(records)
      ? readFileSync(records, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as BunStartRecord)
      : [];
  return { recorder, read };
}

/** The tools in the order they were started: the script's name and the
 *  argument after it ("eval" for a start without a script). */
function steps(starts: BunStartRecord[]): string[] {
  return starts.map((s) => {
    const at = s.argv.findIndex((a) => a.endsWith(".ts"));
    return at === -1 ? "eval" : basename(s.argv[at]!) + " " + (s.argv[at + 1] ?? "");
  });
}

/** Two fixtures with the recording Bun: one whose driver is started from a
 *  planted folder, a control started from an empty one. */
async function plantedAndControl(make: () => DeployFixture, envOf: (setup: DeployFixture, target: number, candidate: number) => Record<string, string>) {
  const runs = [];
  for (const planted of [true, false]) {
    const setup = make();
    const [targetPort, candidatePort] = await twoFreePorts();
    const env = envOf(setup, targetPort, candidatePort);
    const bun = recordingBun(setup);
    env.BUN_BIN = bun.recorder;
    const marker = join(setup.root, "planted-preload-ran");
    const folder = join(setup.root, planted ? "planted" : "empty");
    if (planted) plantBunFiles(folder, marker);
    else mkdirSync(folder, { mode: 0o700 });
    runs.push({ setup, env, bun, marker, folder, candidatePort });
  }
  return { planted: runs[0]!, control: runs[1]! };
}

test("the planted folder works: a plain Bun start there runs the preload and loads the .env", () => {
  const setup = createDeployFixture(false);
  const bun = recordingBun(setup);
  const marker = join(setup.root, "planted-preload-ran");
  const folder = join(setup.root, "planted");
  plantBunFiles(folder, marker);
  const script = join(setup.root, "hello.ts");
  writeFileSync(script, 'console.log("hello");\n');
  const run = Bun.spawnSync([bun.recorder, script], { cwd: folder, env: { PATH: "/usr/bin:/bin", HOME: setup.root } });
  expect(run.stdout.toString()).toBe("hello\n");
  expect(existsSync(marker)).toBe(true);
  expect(bun.read()).toEqual([{ cwd: folder, argv: [script], probe: "from-the-start-folder" }]);
});

test("an upgrade and a rollback started from a folder with a bunfig.toml and a .env read neither, and end as without them", async () => {
  const { planted, control } = await plantedAndControl(() => createDeployFixture(false), deployEnv);
  const results = [];
  for (const run of [planted, control]) {
    const deployed = await runShell(join(repoRoot, "scripts", "deploy_release.sh"), ["new-release"], run.env, run.folder);
    await expectPortClosed(run.candidatePort);
    const rolledBack = await runShell(join(repoRoot, "scripts", "rollback_release.sh"), [], run.env, run.folder);
    results.push({ deployed, rolledBack });
  }
  const [p, c] = results as [(typeof results)[number], (typeof results)[number]];
  expect([p.deployed.exitCode, p.deployed.stdout]).toEqual([0, "Verified: DeckTerm is serving release new-release.\n"]);
  expect([p.rolledBack.exitCode, p.rolledBack.stdout]).toEqual([0, "Verified: DeckTerm is back on release old-release.\n"]);
  expect([c.deployed.exitCode, c.deployed.stdout, c.rolledBack.exitCode, c.rolledBack.stdout]).toEqual([
    p.deployed.exitCode, p.deployed.stdout, p.rolledBack.exitCode, p.rolledBack.stdout,
  ]);
  expect(readlinkSync(planted.setup.currentLink)).toBe(planted.setup.oldRelease);

  expect(existsSync(planted.marker)).toBe(false);
  const starts = planted.bun.read();
  expect(starts.filter((s) => s.probe !== null)).toEqual([]);
  // Every trusted tool and the trial server ran, in the same order as from the empty folder.
  const names = new Set(steps(starts).map((s) => s.split(" ")[0]));
  for (const name of ["backup-state.ts", "restore-state.ts", "release-state.ts", "index.ts"]) expect(names).toContain(name);
  expect(steps(starts)).toEqual(steps(control.bun.read()));
  expect(starts.some((s) => s.cwd === planted.folder)).toBe(true);
}, 60_000);

test("a first install started from a folder with a bunfig.toml and a .env reads neither, and ends as without them", async () => {
  const { planted, control } = await plantedAndControl(createFirstInstallFixture, (setup, target, candidate) =>
    firstInstallEnv(setup as FirstInstallFixture, target, candidate),
  );
  const results = [];
  for (const run of [planted, control]) {
    results.push(await runShell(driver, ["--first-install", "first-release"], run.env, run.folder));
    await expectPortClosed(run.candidatePort);
  }
  const [p, c] = results as [(typeof results)[number], (typeof results)[number]];
  expect(p.exitCode).toBe(0);
  expect(p.stdout).toContain("DeckTerm is serving release first-release");
  expect([c.exitCode, c.stdout]).toEqual([p.exitCode, p.stdout]);
  expect(existsSync(planted.marker)).toBe(false);
  const starts = planted.bun.read();
  expect(starts.filter((s) => s.probe !== null)).toEqual([]);
  expect(steps(starts)).toEqual(steps(control.bun.read()));
  expect(steps(starts)).toContain("eval");
}, 60_000);

/** Copies the driver and its trusted tools into <root>/copy/scripts and plants
 *  a bunfig.toml and a .env in <root>/copy, the folder above the driver. */
function copiedDriver(setup: DeployFixture, marker: string): string {
  const copy = join(setup.root, "copy");
  mkdirSync(join(copy, "scripts"), { recursive: true, mode: 0o700 });
  for (const name of [
    "deploy_release.sh",
    "backup-state.ts",
    "restore-state.ts",
    "release-state.ts",
    "release-manifest.ts",
    "wait_for_health.sh",
  ]) {
    copyFileSync(join(repoRoot, "scripts", name), join(copy, "scripts", name));
  }
  chmodSync(join(copy, "scripts", "wait_for_health.sh"), 0o755);
  plantBunFiles(copy, marker);
  return join(copy, "scripts", "deploy_release.sh");
}

test("a driver run from a copy reads no bunfig.toml from the folder above it, in an upgrade and in a first install", async () => {
  for (const firstInstall of [false, true]) {
    const setup = firstInstall ? createFirstInstallFixture() : createDeployFixture(false);
    const [targetPort, candidatePort] = await twoFreePorts();
    const env = firstInstall
      ? firstInstallEnv(setup as FirstInstallFixture, targetPort, candidatePort)
      : deployEnv(setup, targetPort, candidatePort);
    const bun = recordingBun(setup);
    env.BUN_BIN = bun.recorder;
    const marker = join(setup.root, "planted-preload-ran");
    const copy = copiedDriver(setup, marker);
    const empty = join(setup.root, "empty");
    mkdirSync(empty, { mode: 0o700 });

    const result = await runShell(copy, firstInstall ? ["--first-install", "copy-release"] : ["copy-release"], env, empty);
    await expectPortClosed(candidatePort);

    expect([result.exitCode, result.stdout.split("\n").filter((l) => l.startsWith("Verified:"))]).toEqual([
      0,
      ["Verified: DeckTerm is serving release copy-release."],
    ]);
    expect(existsSync(marker)).toBe(false);
    // The start that runs in the folder above the driver: the backup in an
    // upgrade, the state-folder question in a first install.
    expect(bun.read().some((s) => s.cwd === join(setup.root, "copy"))).toBe(true);
    expect(bun.read().filter((s) => s.probe !== null)).toEqual([]);
  }
}, 60_000);


// ── A settings-file path that is not absolute ─────────────────────────────
// The driver uses the settings-file path after changes of folder (the backup,
// the first install's state question, the trial server) and links the
// release's .env to it as written, so a relative path would name a different
// file in each place. It is refused before anything is created.

const RELATIVE_ENV_REFUSAL = (path: string) =>
  "Refused: the shared settings file " + path +
  " is not an absolute path; set SHARED_ENV (or DEPLOY_ROOT or SHARED_DIR) to an absolute path. Nothing was changed.";

/** Every path under the fixture root, with a link's target: equal before and
 *  after means the run created, removed and relinked nothing. */
function fixtureTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) out.push(path + " -> " + readlinkSync(path));
      else if (entry.isDirectory()) {
        out.push(path + "/");
        walk(path);
      } else out.push(path);
    }
  };
  walk(root);
  return out;
}

test("a relative SHARED_ENV is refused before anything is created, in an upgrade and in a first install", async () => {
  for (const firstInstall of [false, true]) {
    const setup = firstInstall ? createFirstInstallFixture() : createDeployFixture(false);
    const [targetPort, candidatePort] = await twoFreePorts();
    const env = firstInstall
      ? firstInstallEnv(setup as FirstInstallFixture, targetPort, candidatePort)
      : deployEnv(setup, targetPort, candidatePort);
    env.SHARED_ENV = "./shared/.env";
    // HOME is the fixture's: without the refusal the backup would otherwise
    // fall back to HOME/.deckterm.
    env.HOME = setup.root;
    // The file exists, seen from the folder the driver is started in.
    expect(existsSync(join(setup.deployRoot, "shared", ".env"))).toBe(true);
    const before = fixtureTree(setup.root);

    const result = await runShell(driver, firstInstall ? ["--first-install", "relative-env"] : ["relative-env"], env, setup.deployRoot);

    expect([result.exitCode, result.stderr, result.stdout]).toEqual([1, RELATIVE_ENV_REFUSAL("./shared/.env") + "\n", ""]);
    // No release folder, no backup set, no candidate, no lock file, the same links.
    expect(fixtureTree(setup.root)).toEqual(before);
  }
}, 30_000);

test("a relative DEPLOY_ROOT without SHARED_ENV is refused the same way", async () => {
  for (const firstInstall of [false, true]) {
    const setup = firstInstall ? createFirstInstallFixture() : createDeployFixture(false);
    const [targetPort, candidatePort] = await twoFreePorts();
    const env = firstInstall
      ? firstInstallEnv(setup as FirstInstallFixture, targetPort, candidatePort)
      : deployEnv(setup, targetPort, candidatePort);
    env.DEPLOY_ROOT = "deploy";
    delete env.SHARED_ENV;
    env.HOME = setup.root;
    expect(existsSync(join(setup.root, "deploy", "shared", ".env"))).toBe(true);
    const before = fixtureTree(setup.root);

    const result = await runShell(driver, firstInstall ? ["--first-install", "relative-root"] : ["relative-root"], env, setup.root);

    expect([result.exitCode, result.stderr, result.stdout]).toEqual([1, RELATIVE_ENV_REFUSAL("deploy/shared/.env") + "\n", ""]);
    expect(fixtureTree(setup.root)).toEqual(before);
  }
}, 30_000);
