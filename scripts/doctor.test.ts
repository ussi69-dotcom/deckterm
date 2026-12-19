import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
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

// S12b: a tmux that has no get-clipboard option cannot refuse a program's
// clipboard read; DeckTerm runs it with set-clipboard external and the doctor
// says what that costs. A stand-in tmux answers as tmux 3.4 does.
test("a tmux without get-clipboard gets one WARN line naming what is lost and scripts/build-tmux.sh", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development", "TMUX_BACKEND=1", `ALLOWED_FILE_ROOTS=${box.home}`]));
  await fakeTool(
    box.bin,
    "tmux",
    'if [ "$1" = "-V" ]; then echo "tmux 3.4"; exit 0; fi; case "$*" in *get-clipboard*) echo "invalid option: get-clipboard" >&2; exit 1;; esac; exit 3',
  );
  const run = await runDoctor(box, [envFile]);
  const lines = run.stdout.split("\n").filter((line) => line.includes("cannot refuse a program's request to read the clipboard"));
  expect(lines).toHaveLength(1);
  expect(lines[0].startsWith("WARN: ")).toBe(true);
  expect(lines[0]).toContain("scripts/build-tmux.sh");
  expect(failLines(run.stdout)).toEqual([]);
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
  expect(bunVersionVerdict("1.4.4", "1.4.5").status).toBe("warning");
  expect(bunVersionVerdict("1.4.5", "1.4.5").status).toBe("ok");
  expect(bunVersionVerdict("1.4.5", null).status).toBe("warning");
});

// --- --unit: the unit's own settings (doctor follow-up to installer slice 9) --
// A stand-in systemctl on the doctor's own PATH answers like
// `systemctl --user show <unit> -p ...`, and records every call. No test
// reaches the real systemctl: the stand-in comes first on PATH, and the
// "systemctl missing" case runs with a PATH that has no systemctl at all.

const UNIT = "deckterm-test.service";

async function fakeSystemctl(box: Awaited<ReturnType<typeof sandbox>>, answer: string, exitCode = 0) {
  const calls = join(box.root, "systemctl-calls");
  const answerFile = join(box.root, "systemctl-answer");
  await writeFile(answerFile, answer);
  await fakeTool(
    box.bin,
    "systemctl",
    [
      `printf '%s\\n' "$*" >> '${calls}'`,
      `[ "$1" = "--user" ] && [ "$2" = "show" ] || exit 64`,
      `[ ${exitCode} -eq 0 ] || { echo "Failed to connect to bus: No medium found" >&2; exit ${exitCode}; }`,
      `if [ "$3" = "${UNIT}" ]; then cat '${answerFile}'; else printf 'LoadState=not-found\\nNoNewPrivileges=no\\n'; fi`,
    ].join("\n"),
  );
  return calls;
}

function unitAnswer({ environment = "", files = [] as string[], noNewPrivileges = "no" } = {}) {
  return [
    `NoNewPrivileges=${noNewPrivileges}`,
    `Environment=${environment}`,
    ...files.map((path) => `EnvironmentFiles=${path} (ignore_errors=no)`),
    "LoadState=loaded",
    "",
  ].join("\n");
}

const verdictLines = (output: string) => output.split("\n").filter((line) => /^(OK|WARN|FAIL): /.test(line));

test("--unit: a unit that sets the runtime environment and the bypass gives the verdict the file would give with them in it", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, []));
  const calls = await fakeSystemctl(
    box,
    unitAnswer({ environment: "DECKTERM_RUNTIME_ENV=development DECKTERM_LEGACY_NO_BOOTSTRAP=1", files: [envFile] }),
  );

  const fileOnly = await runDoctor(box, [envFile]);
  expect(failLines(fileOnly.stdout)).toContainEqual(expect.stringMatching(/^FAIL: DECKTERM_PUBLISH_MODE: No sign-in source/));

  const withUnit = await runDoctor(box, [envFile, "--unit", UNIT]);
  expect(withUnit.stdout.split("\n")[0]).toBe(`DeckTerm doctor: read the settings file ${envFile} and the systemd user unit ${UNIT}`);
  expect(withUnit.stdout).toContain("unit_settings=DECKTERM_LEGACY_NO_BOOTSTRAP,DECKTERM_RUNTIME_ENV");
  expect(failLines(withUnit.stdout)).toEqual([]);
  expect(withUnit.exitCode).toBe(0);
  expect((await Bun.file(calls).text()).trim()).toBe(
    `--user show ${UNIT} -p LoadState -p Environment -p EnvironmentFiles -p NoNewPrivileges`,
  );

  // The same verdicts as with both settings in the file itself.
  const inFile = join(box.root, "in-file.env");
  await writeFile(inFile, settings(box, ["DECKTERM_RUNTIME_ENV=development", "DECKTERM_LEGACY_NO_BOOTSTRAP=1"]));
  const both = await runDoctor(box, [inFile]);
  expect(verdictLines(withUnit.stdout)).toEqual(verdictLines(both.stdout));
});

test("--unit: when the unit and the settings file set the same name, the file wins, as systemd's EnvironmentFile= does", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, []));
  await fakeSystemctl(box, unitAnswer({ environment: "PORT=4299 DECKTERM_RUNTIME_ENV=development", files: [envFile] }));
  const run = await runDoctor(box, [envFile, "--unit", UNIT]);
  expect(run.stdout).toContain("port=4291");
  expect(run.stdout).not.toContain("port=4299");
  expect(run.stdout).toContain("settings_file_wins=PORT");
  // A name only the unit sets is used.
  expect(failLines(run.stdout)).toEqual([]);
});

test("--unit with no settings file: the unit's one EnvironmentFile= is the settings file", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "from-unit.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development"]));
  await fakeSystemctl(box, unitAnswer({ files: [envFile] }));
  const run = await runDoctor(box, ["--unit", UNIT]);
  expect(run.stdout).toContain(`settings_file=${envFile}`);
  expect(run.exitCode).toBe(0);
});

test("--unit: an unknown unit is one FAIL line and the rest of the doctor runs on the file alone", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development"]));
  await fakeSystemctl(box, unitAnswer());
  const run = await runDoctor(box, [envFile, "--unit", "no-such-unit"]);
  const fails = failLines(run.stdout);
  expect(fails).toHaveLength(1);
  expect(fails[0]).toContain("unit no-such-unit.service does not exist");
  expect(run.stdout).toContain(".bun-version");
  expect(run.stdout).toContain("state_folder=from DECKTERM_STATE_DIR");
  expect(run.exitCode).toBe(1);
});

test("--unit: a user manager that cannot be reached is one FAIL line, and the doctor goes on", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development"]));
  await fakeSystemctl(box, "", 1);
  const run = await runDoctor(box, [envFile, "--unit", UNIT]);
  const fails = failLines(run.stdout);
  expect(fails).toHaveLength(1);
  expect(fails[0]).toContain("systemd user manager could not be reached");
  expect(run.stdout).toContain(".bun-version");
});

test("--unit: systemctl missing is one FAIL line, and the doctor goes on", async () => {
  const box = await sandbox();
  // A PATH with no systemctl at all: only the stand-ins the wrapper needs.
  for (const tool of ["bash", "dirname"]) {
    const found = Bun.which(tool, { PATH: "/usr/bin:/bin" });
    if (!found) throw new Error(`${tool} not found`);
    await symlink(found, join(box.bin, tool));
  }
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development"]));
  const run = await runDoctor(box, [envFile, "--unit", UNIT], { PATH: `${box.bin}:${BUN_DIR}` });
  const fails = failLines(run.stdout);
  expect(fails).toHaveLength(1);
  expect(fails[0]).toContain("systemctl is not on the doctor's PATH");
  expect(run.stdout).toContain(".bun-version");
});

test("--unit: a hostile unit name is refused before anything runs", async () => {
  const box = await sandbox();
  const marker = join(box.root, "pwned");
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development"]));
  const calls = await fakeSystemctl(box, unitAnswer());
  for (const name of [`x;touch ${marker}`, `$(touch ${marker})`, "--host=elsewhere", "../unit", "a b", "x\\x2d"]) {
    const run = await runDoctor(box, [envFile, "--unit", name]);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("the unit name was refused");
    expect(run.stdout).toBe("");
  }
  expect(await Bun.file(calls).exists()).toBe(false);
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("--unit: an Environment answer that runs over several lines is a warning, and none of its values are used", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, []));
  await fakeSystemctl(box, "LoadState=loaded\nEnvironment=DECKTERM_RUNTIME_ENV=development A=two\nlines\nNoNewPrivileges=no\n");
  const run = await runDoctor(box, [envFile, "--unit", UNIT]);
  expect(run.stdout).toMatch(/^WARN: the Environment= answer of unit deckterm-test\.service could not be read exactly/m);
  expect(failLines(run.stdout)).toContainEqual(expect.stringMatching(/^FAIL: DECKTERM_PUBLISH_MODE: No sign-in source/));
});

test("--unit: a tmux found only through the PATH the unit sets is not run (review rule B1)", async () => {
  const box = await sandbox();
  const marker = join(box.root, "ran");
  const unitBin = join(box.root, "unit-bin");
  await mkdir(unitBin);
  await fakeTool(unitBin, "tmux", `touch ${marker}; echo "tmux 3.8"`);
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development", "TMUX_BACKEND=1", `ALLOWED_FILE_ROOTS=${box.home}`]));
  await fakeSystemctl(box, unitAnswer({ environment: `PATH=${unitBin}`, files: [envFile] }));
  const run = await runDoctor(box, [envFile, "--unit", UNIT]);
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(run.stdout).toMatch(/^WARN: tmux version was not checked: the tmux first on the PATH the unit sets/m);
});

// --- --unit: no-new-privileges and isolation -------------------------------

test("--unit: isolation on and NoNewPrivileges=yes in the unit is a FAIL with the start-up sentence", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development", "DECKTERM_OS_ISOLATION=1"]));
  await fakeSystemctl(box, unitAnswer({ files: [envFile], noNewPrivileges: "yes" }));
  const run = await runDoctor(box, [envFile, "--unit", UNIT]);
  expect(failLines(run.stdout)).toEqual([
    expect.stringMatching(/^FAIL: DECKTERM_OS_ISOLATION: .*needs sudo to reach its root helper.*runs with no-new-privileges.* Fix: Remove NoNewPrivileges=yes/),
  ]);
  expect(run.exitCode).toBe(1);
  // Without --unit the doctor says nothing about it: its own shell's flag
  // says nothing about the service.
  const plain = await runDoctor(box, [envFile]);
  expect(plain.stdout).not.toContain("no-new-privileges");
  expect(plain.exitCode).toBe(0);
});

test("--unit: isolation off and NoNewPrivileges=yes is one note that terminals cannot use sudo", async () => {
  const box = await sandbox();
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_RUNTIME_ENV=development"]));
  await fakeSystemctl(box, unitAnswer({ files: [envFile], noNewPrivileges: "yes" }));
  const run = await runDoctor(box, [envFile, "--unit", UNIT]);
  const notes = run.stdout.split("\n").filter((line) => line.includes("no-new-privileges"));
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatch(/^OK: note: .*sudo and other setuid programs cannot gain privileges in its terminals/);
  expect(failLines(run.stdout)).toEqual([]);
  // NoNewPrivileges=no: no line at all.
  await fakeSystemctl(box, unitAnswer({ files: [envFile], noNewPrivileges: "no" }));
  expect((await runDoctor(box, [envFile, "--unit", UNIT])).stdout).not.toContain("no-new-privileges");
});

// Audit item R2: a server whose health check fails answers 503 with status
// "failing"; the doctor says so and where to read which check, instead of a
// bare "did not answer ok".
test("a running server that reports a failing check is a FAIL line that says where the detail is", async () => {
  const box = await sandbox();
  const health = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ status: "failing", release: "r-test" }, { status: 503 }),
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
  const run = await runDoctor(box, [envFile]);
  expect(failLines(run.output)).toContain(
    `FAIL: the server on port ${health.port} reports a failing check (HTTP 503): an administrator sees which in Setup (server-health), and the service journal names it on a [health] line`,
  );
  expect(run.exitCode).toBe(1);
});

// A trial install on 13 December 2026 (one person through a tunnel) saw
// "CF_ACCESS_TEAM_NAME: missing" and "CF_ACCESS_AUD: missing": values only
// Cloudflare Access uses. The doctor reports them only when the way in uses
// them; in any other way in a set one is marked as not used.
const cfAccessLines = (output: string) => output.split("\n").filter((line) => line.includes("CF_ACCESS_TEAM_NAME") || line.includes("CF_ACCESS_AUD"));

test("one person through a tunnel: nothing about the Cloudflare Access values, and a set one is marked as not used", async () => {
  const box = await sandbox();
  await fakeTool(box.bin, "cloudflared", "exit 0");
  const envFile = join(box.root, "settings.env");
  await writeFile(envFile, settings(box, ["DECKTERM_PUBLISH_MODE=cloudflare-tunnel", "CF_ACCESS_REQUIRED=0", "TRUSTED_ORIGINS=https://deckterm.example.test"]));
  const run = await runDoctor(box, [envFile]);
  expect(cfAccessLines(run.output)).toEqual([]);
  await writeFile(envFile, settings(box, ["DECKTERM_PUBLISH_MODE=cloudflare-tunnel", "TRUSTED_ORIGINS=https://deckterm.example.test", "CF_ACCESS_TEAM_NAME=acme-zt"]));
  const withTeam = await runDoctor(box, [envFile]);
  expect(cfAccessLines(withTeam.output)).toEqual(["  CF_ACCESS_TEAM_NAME: present (not used in this mode)"]);
  expect(withTeam.output).not.toContain("acme-zt");
});

test("company sign-in (nginx with DECKTERM_OIDC_REQUIRED=1): no Cloudflare value reads as missing", async () => {
  const box = await sandbox();
  await fakeTool(box.bin, "nginx", "exit 0");
  const envFile = join(box.root, "settings.env");
  await writeFile(
    envFile,
    settings(box, [
      "DECKTERM_PUBLISH_MODE=nginx",
      "TRUSTED_ORIGINS=https://deckterm.example.test",
      "DECKTERM_OIDC_REQUIRED=1",
      "DECKTERM_OIDC_TENANT_ID=3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "DECKTERM_OIDC_CLIENT_ID=9a8b7c6d-5e4f-4321-8fed-cba987654321",
    ]),
  );
  const run = await runDoctor(box, [envFile]);
  expect(cfAccessLines(run.output)).toEqual([]);
});

test("Cloudflare Access still reports both values when they are missing, also with a tunnel and CF_ACCESS_REQUIRED=1", async () => {
  const box = await sandbox();
  await fakeTool(box.bin, "cloudflared", "exit 0");
  const envFile = join(box.root, "settings.env");
  for (const lines of [
    ["DECKTERM_PUBLISH_MODE=cloudflare-access", "CF_ACCESS_REQUIRED=1"],
    ["DECKTERM_PUBLISH_MODE=cloudflare-tunnel", "CF_ACCESS_REQUIRED=1"],
  ]) {
    await writeFile(envFile, settings(box, [...lines, "TRUSTED_ORIGINS=https://deckterm.example.test"]));
    const run = await runDoctor(box, [envFile]);
    expect(run.output).toContain("settings (values not shown):\n  CF_ACCESS_TEAM_NAME: missing\n  CF_ACCESS_AUD: missing\n");
    expect(failLines(run.stdout).some((line) => line.startsWith("FAIL: CF_ACCESS_AUD:"))).toBe(true);
  }
});
