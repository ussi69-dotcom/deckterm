import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// The command-line doctor, run the way the product and the documents run it:
// bash scripts/doctor.sh. Every run gets a clean environment (no inherited
// settings), its own HOME, TMPDIR and state folder, and a made-up settings
// file in a temporary folder.

const SCRIPT = resolve(import.meta.dir, "doctor.sh");
const BUN_DIR = dirname(process.execPath);
const dirs: string[] = [];
const servers: Array<{ stop(force?: boolean): unknown }> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), "doctor-"));
  dirs.push(root);
  const paths = {
    root,
    home: join(root, "home"),
    tmp: join(root, "tmp"),
    state: join(root, "state"),
    bin: join(root, "bin"),
    work: join(root, "work"),
  };
  for (const dir of [paths.home, paths.tmp, paths.state, paths.bin, paths.work]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  return paths;
}

async function fakeTool(bin: string, name: string, body: string) {
  const path = join(bin, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

async function runDoctor(
  box: Awaited<ReturnType<typeof sandbox>>,
  args: string[],
  extraEnv: Record<string, string> = {},
) {
  const proc = Bun.spawn(["bash", SCRIPT, ...args], {
    cwd: box.work,
    env: {
      HOME: box.home,
      TMPDIR: box.tmp,
      LANG: "C.UTF-8",
      PATH: `${box.bin}:${BUN_DIR}:/usr/bin:/bin`,
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode, output: stdout + stderr };
}

function settings(box: { root: string; state: string }, lines: string[]) {
  return [`DECKTERM_STATE_DIR=${box.state}`, "HOST=127.0.0.1", "PORT=4291", ...lines].join("\n") + "\n";
}

const failLines = (output: string) => output.split("\n").filter((line) => line.startsWith("FAIL: "));

test("a placeholder team name and a missing audience are both FAIL lines in one run, and no value is printed", async () => {
  const box = await sandbox();
  await fakeTool(box.bin, "cloudflared", "exit 0");
  const envFile = join(box.root, "settings.env");
  await writeFile(
    envFile,
    settings(box, [
      "DECKTERM_PUBLISH_MODE=cloudflare-access",
      "CF_ACCESS_REQUIRED=1",
      "CF_ACCESS_TEAM_NAME=your-team-name",
      "TRUSTED_ORIGINS=https://deckterm.example.test",
      "VAPID_PRIVATE_KEY=s3cr3t-value-that-must-not-print",
    ]),
  );
  const run = await runDoctor(box, [envFile]);
  expect(run.exitCode).toBe(1);
  const fails = failLines(run.stdout);
  expect(fails.some((line) => line.startsWith("FAIL: CF_ACCESS_TEAM_NAME") && /example value|placeholder/.test(line))).toBe(true);
  expect(fails.some((line) => line.startsWith("FAIL: CF_ACCESS_AUD:") && line.includes("CF_ACCESS_AUD is empty"))).toBe(true);
  expect(run.output).toContain("CF_ACCESS_TEAM_NAME: placeholder");
  expect(run.output).toContain("CF_ACCESS_AUD: missing");
  expect(run.output).toContain("VAPID_PRIVATE_KEY: present");
  expect(run.output).not.toContain("your-team-name");
  expect(run.output).not.toContain("s3cr3t-value-that-must-not-print");
});

test("with no argument and no runtime.json it says so and probes no port, not even the one the settings name", async () => {
  const box = await sandbox();
  let probes = 0;
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      probes++;
      return Response.json({ status: "ok" });
    },
  });
  servers.push(listener);
  // No argument and no DECKTERM_DOCTOR_ENV: the doctor reads .env in the
  // current folder (a made-up one) and finds no runtime.json.
  await writeFile(
    join(box.work, ".env"),
    [`DECKTERM_STATE_DIR=${box.state}`, "DECKTERM_RUNTIME_ENV=development", `PORT=${listener.port}`].join("\n"),
  );
  const run = await runDoctor(box, []);
  expect(run.output).toContain(`settings_file=${join(box.work, ".env")}`);
  expect(run.output).toMatch(/no runtime\.json in the state folder.*no port was probed/);
  expect(run.output).not.toContain("4174");
  expect(run.output).not.toContain("health endpoint");
  expect(run.output).not.toContain("running_port=");
  expect(probes).toBe(0);
  expect(run.exitCode).toBe(0);
});

test("DECKTERM_DOCTOR_ENV names the settings file when no argument is given", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "named.env");
  await writeFile(envFile, settings(box, ["DECKTERM_PUBLISH_MODE=cloudflare-acess", "DECKTERM_RUNTIME_ENV=development"]));
  const run = await runDoctor(box, [], { DECKTERM_DOCTOR_ENV: envFile });
  expect(run.output).toContain(`settings_file=${envFile}`);
  expect(failLines(run.stdout).some((line) => line.startsWith('FAIL: DECKTERM_PUBLISH_MODE: Unknown publish mode "cloudflare-acess"'))).toBe(true);
  expect(run.exitCode).toBe(1);
});

test("a tmux below 3.4 on PATH is a FAIL; 3.8 is fine", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development", "TMUX_BACKEND=1", `ALLOWED_FILE_ROOTS=${box.home}`]));

  await fakeTool(box.bin, "tmux", 'echo "tmux 3.2a"');
  const old = await runDoctor(box, [envFile]);
  expect(old.exitCode).toBe(1);
  expect(failLines(old.stdout)).toContainEqual(expect.stringMatching(/^FAIL: tmux 3\.2a is older than 3\.4/));

  await fakeTool(box.bin, "tmux", 'echo "tmux 3.8"');
  const current = await runDoctor(box, [envFile]);
  expect(failLines(current.stdout)).toEqual([]);
  expect(current.stdout).toContain("OK: tmux 3.8 meets the minimum 3.4");
  expect(current.exitCode).toBe(0);
});

test("the settings file is data: command substitution, backticks, quotes and newlines in values run nothing", async () => {
  const box = await sandbox();
  const marker = join(box.root, "pwned");
  const envFile = join(box.root, "settings.env");
  await writeFile(
    envFile,
    settings(box, [
      "DECKTERM_RUNTIME_ENV=development",
      `A=$(touch ${marker})`,
      `B=\`touch ${marker}\``,
      `C="$(touch ${marker})"`,
      `D='x'; touch ${marker}`,
      `E="line\ntouch ${marker}"`,
      `touch ${marker}`,
    ]),
  );
  const run = await runDoctor(box, [envFile]);
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(run.output).toContain("DeckTerm doctor");
  expect(run.output).toMatch(/settings file line \d+ is ignored by systemd/);
});

test("with runtime.json it reports the running port next to the configured one, flags the difference and probes only that port; it writes nothing, under /tmp or anywhere", async () => {
  const box = await sandbox();
  const health = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ status: "ok", release: "r-test" }),
  });
  servers.push(health);
  await writeFile(
    join(box.state, "runtime.json"),
    JSON.stringify({
      pid: process.pid,
      host: "127.0.0.1",
      port: health.port,
      publishMode: "local",
      release: "r-test",
      startedAt: new Date().toISOString(),
    }),
  );
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development", `ALLOWED_FILE_ROOTS=${box.home}`]));
  const before = (await readdir(box.root, { recursive: true })).sort();
  const run = await runDoctor(box, [envFile]);
  expect(run.output).toContain("port=4291");
  expect(run.output).toContain(`running_port=${health.port}`);
  expect(run.output).toContain(
    `WARN: port differs: the settings file says PORT=4291, but the running server is bound to port ${health.port}`,
  );
  expect(run.output).toContain(`OK: health endpoint responded on port ${health.port} (release r-test)`);
  expect(run.exitCode).toBe(0);
  // Nothing written: not in its temporary folder, its home, the state folder
  // or next to the settings file.
  expect((await readdir(box.root, { recursive: true })).sort()).toEqual(before);
  // And no fixed name under a shared temporary folder in the source.
  const source = (await Bun.file(resolve(import.meta.dir, "doctor.ts")).text()) + (await Bun.file(SCRIPT).text());
  expect(source).not.toMatch(/\/tmp\//);
});

test("a runtime.json whose process is gone is reported and its port is not probed", async () => {
  const box = await sandbox();
  let probes = 0;
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (probes++, Response.json({ status: "ok" })) });
  servers.push(listener);
  const gone = Bun.spawn(["true"]);
  await gone.exited;
  await writeFile(
    join(box.state, "runtime.json"),
    JSON.stringify({ pid: gone.pid, host: "127.0.0.1", port: listener.port, publishMode: "local", release: "r", startedAt: "" }),
  );
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development"]));
  const run = await runDoctor(box, [envFile]);
  expect(run.output).toContain(`process ${gone.pid}) is not running, so no port was probed`);
  expect(probes).toBe(0);
});

// --- Review fixes (B1, B4, B5, B6) ---------------------------------------

test("a PATH in the settings file is never used to run a program: a tmux found there is not run, and the doctor says the version was not checked (B1)", async () => {
  const box = await sandbox();
  const marker = join(box.root, "ran");
  const fileBin = join(box.root, "file-bin");
  await mkdir(fileBin);
  await fakeTool(fileBin, "tmux", `touch ${marker}; echo "tmux 3.8"`);
  await fakeTool(fileBin, "cloudflared", `touch ${marker}`);
  const envFile = join(box.root, "settings.env");
  await writeFile(
    envFile,
    settings(box, ["DECKTERM_RUNTIME_ENV=development", "TMUX_BACKEND=1", `PATH=${fileBin}`, `ALLOWED_FILE_ROOTS=${box.home}`]),
  );
  const run = await runDoctor(box, [envFile]);
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(run.stdout).toMatch(/^WARN: the settings file sets PATH/m);
  expect(run.stdout).toMatch(/tmux version was not checked/);
  expect(failLines(run.stdout)).not.toContainEqual(expect.stringContaining("tmux is not installed"));
});

test("an unclosed quote that swallows the next lines prints neither the host nor what it swallowed, and names the setting and its line (B5)", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(
    envFile,
    [
      `DECKTERM_STATE_DIR=${box.state}`,
      "DECKTERM_PUBLISH_MODE=cloudflare-tunnel",
      "TRUSTED_ORIGINS=https://deckterm.example.test",
      'HOST="127.0.0.1',
      "API_TOKEN=fake-token-zz91",
      "PORT=4291",
      "",
    ].join("\n"),
  );
  const run = await runDoctor(box, [envFile]);
  expect(run.output).not.toContain("fake-token-zz91");
  expect(run.stdout).toContain("host=(value not shown)");
  expect(failLines(run.stdout)).toContainEqual(
    expect.stringMatching(/^FAIL: HOST \(line 4\) .*quote is probably not closed/),
  );
  expect(run.exitCode).toBe(1);
});

test("names such as __proto__, constructor and toString in the settings file do not break the doctor (B4)", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(
    envFile,
    settings(box, ["DECKTERM_RUNTIME_ENV=development", "__proto__=x", "constructor=y", "toString=z", "API_TOKEN__proto__=q"]),
  );
  const run = await runDoctor(box, [envFile]);
  expect(run.output).not.toMatch(/TypeError|is not a function/);
  expect(run.stdout).toContain("state_folder=from DECKTERM_STATE_DIR");
});

for (const [label, answer] of [
  ["names no release", { status: "ok" }],
  ["names another release", { status: "ok", release: "someone-else" }],
] as const) {
  test(`a health answer that ${label}, while runtime.json names one, is another program on that port: FAIL (B6)`, async () => {
    const box = await sandbox();
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(answer) });
    servers.push(other);
    await writeFile(
      join(box.state, "runtime.json"),
      JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: other.port, publishMode: "local", release: "r-test", startedAt: "" }),
    );
    const envFile = join(box.root, "settings.env");
    await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development", `ALLOWED_FILE_ROOTS=${box.home}`]));
    const run = await runDoctor(box, [envFile]);
    expect(failLines(run.stdout)).toContainEqual(
      expect.stringMatching(new RegExp(`^FAIL: another program answers on port ${other.port}`)),
    );
    expect(run.stdout).not.toContain("OK: health endpoint responded");
    expect(run.exitCode).toBe(1);
  });
}

test("names the Bun version this release pins in .bun-version, and warns when another Bun runs it", async () => {
  const pinned = (await Bun.file(resolve(import.meta.dir, "..", ".bun-version")).text()).trim();
  expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development"]));
  const run = await runDoctor(box, [envFile]);
  const line = run.stdout.split("\n").find((l) => l.includes(".bun-version"));
  expect(line).toBe(
    Bun.version === pinned
      ? `OK: Bun ${pinned} is the version this release pins (.bun-version)`
      : `WARN: Bun ${Bun.version} runs this doctor, but this release pins Bun ${pinned} (.bun-version); the service starts ~/.bun/bin/bun, which must be ${pinned}`,
  );
  const { bunVersionVerdict } = await import("../backend/doctor-rules");
  expect(bunVersionVerdict("1.3.4", "1.3.5").status).toBe("warning");
  expect(bunVersionVerdict("1.3.5", "1.3.5").status).toBe("ok");
  expect(bunVersionVerdict("1.3.5", null).status).toBe("warning");
});
