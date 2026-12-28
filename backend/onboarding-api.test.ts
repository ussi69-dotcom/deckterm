import { ApiRequest as Request } from "./test-support/api-request";
import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

const tempDirs: string[] = [];
const ISOLATED_ENV_KEYS = [
  "DECKTERM_DOCTOR_SCRIPT",
  "DECKTERM_DOCTOR_ENV",
  "DECKTERM_PUBLISH_MODE",
  "TRUSTED_ORIGINS",
  "ALLOWED_FILE_ROOTS",
  "TMUX_BACKEND",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_AUD",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_DOCTOR_LIFECYCLE",
  "PATH",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ISOLATED_ENV_KEYS) {
  previousEnv[key] = process.env[key];
}
const previousPath = process.env.PATH;

async function createTempDir(prefix: string) {
  const dir = await mkdtemp(join(process.env.HOME || "/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const key of ISOLATED_ENV_KEYS) {
    if (previousEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previousEnv[key];
    }
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function clearInheritedDoctorEnv() {
  // Bun auto-loads `.env` from cwd into process.env. Tests must clear keys that
  // would otherwise leak the dev install's publishing config into the doctor.
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.TRUSTED_ORIGINS;
  delete process.env.ALLOWED_FILE_ROOTS;
  delete process.env.TMUX_BACKEND;
  delete process.env.CF_ACCESS_REQUIRED;
  delete process.env.CF_ACCESS_TEAM_NAME;
  delete process.env.CF_ACCESS_AUD;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  // Host lifecycle checks (KillMode, needrestart) depend on the cgroup the
  // test runner happens to sit in; pin them off so profile validation stays
  // deterministic. service-lifecycle-doctor.test.ts covers that integration.
  process.env.DECKTERM_DOCTOR_LIFECYCLE = "0";
  process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
}

test("onboarding doctor API runs the configured doctor script and parses deployment warnings", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-api-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=0.0.0.0",
      "CF_ACCESS_REQUIRED=0",
      `ALLOWED_FILE_ROOTS=${dir}`,
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      'echo "env_file=$1"',
      "echo 'host=0.0.0.0'",
      "echo 'port=4174'",
      "echo 'WARN: HOST=0.0.0.0 exposes DeckTerm on every interface'",
      "echo 'OK: health endpoint responded'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/doctor"),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.status).toBe("warning");
  expect(payload.exitCode).toBe(0);
  expect(payload.envFile).toBe(envFile);
  expect(payload.config.host).toBe("0.0.0.0");
  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "warning",
      message: "HOST=0.0.0.0 exposes DeckTerm on every interface",
    }),
  );
  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "ok",
      message: "health endpoint responded",
    }),
  );
  expect(payload.recommendations.join("\n")).toContain("HOST=127.0.0.1");
  expect(payload.recommendations.join("\n")).toContain(
    '"preferredNotifChannel": "iterm2"',
  );
  expect(payload.recommendations.join("\n")).toContain(
    'notification_method = "osc9"',
  );
  expect(payload.stdout).toContain("DeckTerm doctor");
});

test("onboarding doctor API validates a Cloudflare Tunnel publishing profile", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-cloudflare-");
  const binDir = join(dir, "bin");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await mkdir(binDir, { recursive: true });
  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=127.0.0.1",
      "TMUX_BACKEND=1",
      "DECKTERM_PUBLISH_MODE=cloudflare",
      "CF_ACCESS_REQUIRED=1",
      "CF_ACCESS_TEAM_NAME=example-team",
      "CF_ACCESS_AUD=example-audience",
      "TRUSTED_ORIGINS=https://deckterm.example.com",
      `ALLOWED_FILE_ROOTS=${dir}`,
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      "echo 'OK: health endpoint responded'",
      "echo 'OK: doctor checks completed'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  await Bun.write(join(binDir, "tmux"), "#!/usr/bin/env bash\nexit 0\n");
  await Bun.write(join(binDir, "cloudflared"), "#!/usr/bin/env bash\nexit 0\n");
  await chmod(join(binDir, "tmux"), 0o755);
  await chmod(join(binDir, "cloudflared"), 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  process.env.PATH = `${binDir}:${previousPath || ""}`;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/doctor"),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.status).toBe("ok");
  expect(payload.config.publishMode).toBe("cloudflare");
  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "ok",
      message:
        "DeckTerm app port is bound to localhost for proxy or tunnel publishing",
    }),
  );
  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "ok",
      message: "Cloudflare Access credentials are configured",
    }),
  );
  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "ok",
      message: "cloudflared is installed",
    }),
  );
  expect(payload.recommendations.join("\n")).toContain(
    "Keep only SSH and HTTPS public",
  );
});

test("onboarding doctor API validates an nginx publishing profile without Cloudflare Access", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-nginx-");
  const binDir = join(dir, "bin");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await mkdir(binDir, { recursive: true });
  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=127.0.0.1",
      "TMUX_BACKEND=1",
      "DECKTERM_PUBLISH_MODE=nginx",
      "CF_ACCESS_REQUIRED=0",
      "TRUSTED_ORIGINS=https://deckterm.example.com",
      `ALLOWED_FILE_ROOTS=${dir}`,
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      "echo 'OK: health endpoint responded'",
      "echo 'OK: doctor checks completed'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  await Bun.write(join(binDir, "tmux"), "#!/usr/bin/env bash\nexit 0\n");
  await Bun.write(join(binDir, "nginx"), "#!/usr/bin/env bash\nexit 0\n");
  await chmod(join(binDir, "tmux"), 0o755);
  await chmod(join(binDir, "nginx"), 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  process.env.PATH = `${binDir}:${previousPath || ""}`;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/doctor"),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.status).toBe("ok");
  expect(payload.config.publishMode).toBe("nginx");
  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "ok",
      message: "nginx is installed",
    }),
  );
  expect(payload.checks).not.toContainEqual(
    expect.objectContaining({
      message: "Cloudflare Access credentials are incomplete",
    }),
  );
});

test("onboarding doctor API returns a Cloudflare setup wizard plan", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-wizard-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=0.0.0.0",
      "TMUX_BACKEND=0",
      "CF_ACCESS_REQUIRED=0",
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      "echo 'OK: health endpoint responded'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request(
      "http://deckterm.test/api/onboarding/doctor?profile=cloudflare",
    ),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.wizard.profile).toBe("cloudflare");
  expect(payload.wizard.snippets.env).toContain(
    "DECKTERM_PUBLISH_MODE=cloudflare",
  );
  expect(payload.wizard.snippets.env).toContain("HOST=127.0.0.1");
  expect(payload.wizard.snippets.cloudflared).toContain(
    "service: http://127.0.0.1:4174",
  );
  expect(payload.wizard.snippets.cloudflared).toContain(
    `credentials-file: ${process.env.HOME}/.cloudflared/deckterm.json`,
  );
  expect(payload.wizard.snippets.systemd).toContain("ExecStart=");
  expect(payload.wizard.remediations).toContainEqual(
    expect.objectContaining({
      id: "bind-localhost",
      env: expect.objectContaining({ HOST: "127.0.0.1" }),
    }),
  );
  expect(payload.wizard.remediations).toContainEqual(
    expect.objectContaining({
      id: "cloudflare-access",
      env: expect.objectContaining({ CF_ACCESS_REQUIRED: "1" }),
    }),
  );
});

test("onboarding doctor distinguishes Cloudflare request path from server Access validation", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-cf-request-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=0.0.0.0",
      "TMUX_BACKEND=1",
      "CF_ACCESS_REQUIRED=0",
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      "echo 'OK: health endpoint responded'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request(
      "https://deckterm.dev.learnai.cz/api/onboarding/doctor?profile=cloudflare&publicOrigin=https%3A%2F%2Fdeckterm.dev.learnai.cz",
      {
        headers: {
          "cf-ray": "example-ray",
          "cf-connecting-ip": "203.0.113.10",
          "x-forwarded-proto": "https",
        },
      },
    ),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.requestContext).toEqual(
    expect.objectContaining({
      viaCloudflare: true,
      cfAccessJwtPresent: false,
      publicOrigin: "https://deckterm.dev.learnai.cz",
    }),
  );
  expect(payload.config.cfAccessRequired).toBe(false);
  expect(payload.wizard.snippets.env).toContain(
    "TRUSTED_ORIGINS=https://deckterm.dev.learnai.cz",
  );
  expect(payload.wizard.snippets.cloudflared).toContain(
    "hostname: deckterm.dev.learnai.cz",
  );
});

test("onboarding doctor reports cloudflare-tunnel profile as ok when only the edge protects DeckTerm", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-tunnel-profile-");
  const binDir = join(dir, "bin");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await mkdir(binDir, { recursive: true });
  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=127.0.0.1",
      "TMUX_BACKEND=1",
      "DECKTERM_PUBLISH_MODE=cloudflare-tunnel",
      "CF_ACCESS_REQUIRED=0",
      "TRUSTED_ORIGINS=https://deckterm.example.com",
      `ALLOWED_FILE_ROOTS=${dir}`,
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      "echo 'OK: health endpoint responded'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  await Bun.write(join(binDir, "tmux"), "#!/usr/bin/env bash\nexit 0\n");
  await Bun.write(join(binDir, "cloudflared"), "#!/usr/bin/env bash\nexit 0\n");
  await chmod(join(binDir, "tmux"), 0o755);
  await chmod(join(binDir, "cloudflared"), 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  process.env.PATH = `${binDir}:${previousPath || ""}`;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/doctor"),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.config.publishMode).toBe("cloudflare-tunnel");
  expect(payload.status).toBe("ok");
  // Tunnel-only profile must not surface Access-credential checks at all.
  expect(payload.checks).not.toContainEqual(
    expect.objectContaining({
      message: "Cloudflare Access credentials are incomplete",
    }),
  );
  // Wizard must not push the Configure-Access remediation for tunnel-only.
  expect(payload.wizard.remediations).not.toContainEqual(
    expect.objectContaining({ id: "cloudflare-access" }),
  );
  // .env snippet should NOT set CF_ACCESS_REQUIRED=1 for the tunnel profile.
  expect(payload.wizard.snippets.env).toContain("CF_ACCESS_REQUIRED=0");
  expect(payload.wizard.snippets.env).not.toContain("CF_ACCESS_REQUIRED=1");
});

test("onboarding apply API for cloudflare-tunnel profile leaves CF_ACCESS_REQUIRED=0", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-tunnel-apply-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await writeFile(
    envFile,
    // Round 2, ruling 4: Apply refuses settings start-up would refuse, and
    // every proxy mode needs TRUSTED_ORIGINS; the file has it already.
    ["PORT=4174", "HOST=0.0.0.0", "CF_ACCESS_REQUIRED=0", "TRUSTED_ORIGINS=https://deckterm.example.com", ""].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      "echo 'OK: health endpoint responded'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profile: "cloudflare-tunnel",
        allowedFileRoots: dir,
      }),
    }),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.profile).toBe("cloudflare-tunnel");

  const content = await readFile(envFile, "utf8");
  expect(content).toContain("DECKTERM_PUBLISH_MODE=cloudflare-tunnel");
  expect(content).toContain("HOST=127.0.0.1");
  expect(content).toContain("CF_ACCESS_REQUIRED=0");
  expect(content).not.toContain("CF_ACCESS_REQUIRED=1");
});

// Tunnel mode where the server also verifies Cloudflare's signed token itself.
const TUNNEL_TOKEN_CHECK_ON = [
  "PORT=4174",
  "HOST=0.0.0.0",
  "TMUX_BACKEND=0",
  "DECKTERM_PUBLISH_MODE=cloudflare-tunnel",
  "CF_ACCESS_REQUIRED=1",
  "CF_ACCESS_TEAM_NAME=example-team",
  "CF_ACCESS_AUD=example-audience",
  "TRUSTED_ORIGINS=https://deckterm.example.com",
  "",
].join("\n");

test("onboarding apply API for cloudflare-tunnel profile keeps the server's token check on and still writes the other safe settings", async () => {
  clearInheritedDoctorEnv();
  const { dir, envFile } = await applyFixture(".deckterm-tunnel-token-apply-", TUNNEL_TOKEN_CHECK_ON);
  process.env.DECKTERM_DOCTOR_SCRIPT = join(dir, "doctor.sh");
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The key itself is no input of Apply: naming it in the request changes nothing.
      body: JSON.stringify({ profile: "cloudflare-tunnel", cfAccessRequired: "0", CF_ACCESS_REQUIRED: "0" }),
    }),
  );
  expect(res.status).toBe(200);
  const lines = (await readFile(envFile, "utf8")).split("\n");
  expect(lines).toContain("CF_ACCESS_REQUIRED=1");
  expect(lines).toContain("CF_ACCESS_TEAM_NAME=example-team");
  expect(lines).toContain("CF_ACCESS_AUD=example-audience");
  expect(lines).toContain("HOST=127.0.0.1");
  expect(lines).toContain("TMUX_BACKEND=1");
  expect(lines).toContain("DECKTERM_PUBLISH_MODE=cloudflare-tunnel");
  const { applied } = await res.json();
  expect(applied).toEqual(expect.arrayContaining(["PORT", "HOST", "DECKTERM_PUBLISH_MODE", "TMUX_BACKEND"]));
  expect(applied).not.toContain("CF_ACCESS_REQUIRED");
});

test("onboarding doctor API does not propose to switch the token check off on a cloudflare-tunnel server that has it on", async () => {
  clearInheritedDoctorEnv();
  const { dir, envFile } = await applyFixture(".deckterm-tunnel-token-doctor-", TUNNEL_TOKEN_CHECK_ON);
  process.env.DECKTERM_DOCTOR_SCRIPT = join(dir, "doctor.sh");
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  const { createWebApp } = await import("./server");
  // With the profile named, and with none (the running profile is used).
  for (const query of ["?profile=cloudflare-tunnel", ""]) {
    const res = await createWebApp().fetch(
      new Request(`http://deckterm.test/api/onboarding/doctor${query}`),
    );
    expect(res.status).toBe(200);
    const { wizard } = await res.json();
    expect(wizard.profile).toBe("cloudflare-tunnel");
    const proposed = wizard.remediations.flatMap((r: { env?: Record<string, string> }) => Object.keys(r.env ?? {}));
    expect(proposed).toContain("HOST");
    expect(proposed).not.toContain("CF_ACCESS_REQUIRED");
    // The settings to copy by hand say the same.
    expect(wizard.snippets.env).toContain("CF_ACCESS_REQUIRED=1");
    expect(wizard.snippets.env).not.toContain("CF_ACCESS_REQUIRED=0");
  }
});

test("the settings to copy by hand never switch off a token check that is on, and show no example team name or audience for one that is set", async () => {
  clearInheritedDoctorEnv();
  const { dir, envFile } = await applyFixture(".deckterm-snippet-kept-", "");
  process.env.DECKTERM_DOCTOR_SCRIPT = join(dir, "doctor.sh");
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const accessLines = async (content: string, profile: string) => {
    await writeFile(envFile, content);
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/onboarding/doctor?profile=${profile}`),
    );
    const { wizard } = await res.json();
    return wizard.snippets.env.split("\n").filter((line: string) => line.includes("CF_ACCESS_"));
  };
  const kept = [
    "CF_ACCESS_REQUIRED=1",
    "# CF_ACCESS_TEAM_NAME: already set on this server; keep its value",
    "# CF_ACCESS_AUD: already set on this server; keep its value",
  ];
  const strictOn = TUNNEL_TOKEN_CHECK_ON.replace("cloudflare-tunnel", "cloudflare-access");
  for (const [content, profile] of [
    [TUNNEL_TOKEN_CHECK_ON, "cloudflare-tunnel"],
    [TUNNEL_TOKEN_CHECK_ON, "cloudflare-access"],
    [strictOn, "cloudflare-access"],
    [strictOn, "cloudflare-tunnel"],
    [strictOn, "nginx"],
    [strictOn, "direct"],
  ]) {
    expect({ profile, lines: await accessLines(content, profile) }).toEqual({ profile, lines: kept });
  }
  // Only what is missing is shown as an example value.
  expect(
    await accessLines(strictOn.replace("CF_ACCESS_AUD=example-audience\n", ""), "cloudflare-access"),
  ).toEqual([kept[0], kept[1], "CF_ACCESS_AUD=your-cloudflare-access-application-aud"]);
  // Company sign-in replaces the token check: a server uses exactly one of them.
  expect(await accessLines(strictOn, "nginx-oidc")).toEqual(["CF_ACCESS_REQUIRED=0"]);
});

test("legacy DECKTERM_PUBLISH_MODE=cloudflare keeps strict Access semantics for backward compatibility", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-legacy-cloudflare-");
  const binDir = join(dir, "bin");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await mkdir(binDir, { recursive: true });
  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=127.0.0.1",
      "TMUX_BACKEND=1",
      "DECKTERM_PUBLISH_MODE=cloudflare",
      "CF_ACCESS_REQUIRED=1",
      "CF_ACCESS_TEAM_NAME=example-team",
      "CF_ACCESS_AUD=example-audience",
      "TRUSTED_ORIGINS=https://deckterm.example.com",
      `ALLOWED_FILE_ROOTS=${dir}`,
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      "echo 'OK: health endpoint responded'",
      "echo 'OK: doctor checks completed'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  await Bun.write(join(binDir, "tmux"), "#!/usr/bin/env bash\nexit 0\n");
  await Bun.write(join(binDir, "cloudflared"), "#!/usr/bin/env bash\nexit 0\n");
  await chmod(join(binDir, "tmux"), 0o755);
  await chmod(join(binDir, "cloudflared"), 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  process.env.PATH = `${binDir}:${previousPath || ""}`;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/doctor"),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.status).toBe("ok");
  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "ok",
      message: "Cloudflare Access credentials are configured",
    }),
  );
});

test("onboarding doctor downgrades incomplete Access creds when a live JWT request reaches DeckTerm", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-live-jwt-");
  const binDir = join(dir, "bin");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await mkdir(binDir, { recursive: true });
  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=127.0.0.1",
      "TMUX_BACKEND=1",
      "DECKTERM_PUBLISH_MODE=cloudflare",
      "CF_ACCESS_REQUIRED=1",
      "TRUSTED_ORIGINS=https://deckterm.example.com",
      `ALLOWED_FILE_ROOTS=${dir}`,
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      "echo 'FAIL: CF_ACCESS_REQUIRED=1 but CF_ACCESS_TEAM_NAME is empty'",
      "echo 'FAIL: CF_ACCESS_REQUIRED=1 but CF_ACCESS_AUD is empty'",
      "exit 1",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  await Bun.write(join(binDir, "tmux"), "#!/usr/bin/env bash\nexit 0\n");
  await Bun.write(join(binDir, "cloudflared"), "#!/usr/bin/env bash\nexit 0\n");
  await chmod(join(binDir, "tmux"), 0o755);
  await chmod(join(binDir, "cloudflared"), 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  process.env.PATH = `${binDir}:${previousPath || ""}`;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request(
      "https://deckterm.example.com/api/onboarding/doctor?profile=cloudflare",
      {
        headers: {
          "cf-ray": "live-ray",
          "cf-connecting-ip": "203.0.113.10",
          "cf-access-jwt-assertion": "header.payload.signature",
          "x-forwarded-proto": "https",
        },
      },
    ),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.requestContext.viaCloudflare).toBe(true);
  expect(payload.requestContext.cfAccessJwtPresent).toBe(true);
  expect(payload.status).toBe("warning");

  const teamCheck = payload.checks.find(
    (c: { id: string }) =>
      c.id === "cf-access-required-1-but-cf-access-team-name-is-empty",
  );
  expect(teamCheck?.status).toBe("warning");
  const audCheck = payload.checks.find(
    (c: { id: string }) =>
      c.id === "cf-access-required-1-but-cf-access-aud-is-empty",
  );
  expect(audCheck?.status).toBe("warning");
  const credsCheck = payload.checks.find(
    (c: { id: string }) =>
      c.id === "cloudflare-access-credentials-are-incomplete",
  );
  expect(credsCheck?.status).toBe("warning");

  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "ok",
      message: expect.stringMatching(/Cloudflare Tunnel.*Access JWT.*reach/i),
    }),
  );

  expect(payload.recommendations.join("\n")).toMatch(
    /server-side JWT validation stays off/i,
  );
});

test("onboarding apply API writes safe Cloudflare settings without placeholders", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-apply-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");

  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=0.0.0.0",
      "TMUX_BACKEND=0",
      "CF_ACCESS_REQUIRED=0",
      // Round 2, ruling 4: Apply refuses settings start-up would refuse, so
      // the Access team, audience and origin the strict profile needs are
      // in the file already (none of them is a placeholder the test forbids).
      "CF_ACCESS_TEAM_NAME=example-team",
      "CF_ACCESS_AUD=example-audience",
      "TRUSTED_ORIGINS=https://dt.example.test",
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      "echo 'OK: health endpoint responded'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);

  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profile: "cloudflare",
        allowedFileRoots: dir,
      }),
    }),
  );

  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.profile).toBe("cloudflare");
  expect(payload.applied).toContain("DECKTERM_PUBLISH_MODE");
  expect(payload.applied).toContain("HOST");
  expect(payload.manualSteps.join("\n")).toContain("public hostname");
  expect(payload.manualSteps.join("\n")).toContain("Cloudflare Access");

  const content = await readFile(envFile, "utf8");
  expect(content).toContain("DECKTERM_PUBLISH_MODE=cloudflare");
  expect(content).toContain("HOST=127.0.0.1");
  expect(content).toContain("TMUX_BACKEND=1");
  // Round 2: Apply never takes ALLOWED_FILE_ROOTS from the request.
  expect(content).not.toContain("ALLOWED_FILE_ROOTS");
  expect(content).toContain("CF_ACCESS_REQUIRED=1");
  expect(content).not.toContain("deckterm.example.com");
  expect(content).not.toContain("your-team-name");
  expect(content).not.toContain("your-cloudflare-access-application-aud");
});

test("the doctor reports the configured port and the port the server is bound to, and warns when they differ", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-port-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");
  await writeFile(
    envFile,
    ["PORT=4291", "HOST=127.0.0.1", "CF_ACCESS_REQUIRED=0", ""].join("\n"),
  );
  await writeFile(
    doctorScript,
    ["#!/usr/bin/env bash", "echo 'DeckTerm doctor'", ""].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { setBoundRuntime } = await import("./services/runtime-file");
  setBoundRuntime({ host: "127.0.0.1", port: 4292 });
  try {
    const { createWebApp } = await import("./server");
    const app = createWebApp();
    const res = await app.fetch(
      new Request("http://deckterm.test/api/onboarding/doctor"),
    );
    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.config.port).toBe("4291");
    expect(payload.runtime.port).toBe("4292");
    expect(payload.foundation.runtime.port).toBe("4292");
    expect(payload.checks).toContainEqual(
      expect.objectContaining({
        status: "warning",
        message: expect.stringMatching(
          /^port differs: the settings file says PORT=4291, but the running server is bound to port 4292/,
        ),
      }),
    );
  } finally {
    setBoundRuntime(null);
  }
});

test("the doctor treats an unknown publish mode as an error with the start-up check's own words", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-mode-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");
  await writeFile(
    envFile,
    [
      "PORT=4291",
      "HOST=127.0.0.1",
      "DECKTERM_PUBLISH_MODE=cloudflare-acess",
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    ["#!/usr/bin/env bash", "echo 'DeckTerm doctor'", ""].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/doctor"),
  );
  const payload = await res.json();
  expect(payload.status).toBe("failed");
  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "failed",
      message: expect.stringMatching(
        /^DECKTERM_PUBLISH_MODE: Unknown publish mode "cloudflare-acess"\./,
      ),
    }),
  );
});

test("a line the command-line doctor printed is not repeated by the Setup panel's own checks", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-dedupe-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");
  await writeFile(
    envFile,
    ["PORT=4291", "HOST=127.0.0.1", "TMUX_BACKEND=0", ""].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'WARN: TMUX_BACKEND is disabled; terminal sessions will not survive server restarts'",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { createWebApp } = await import("./server");
  const payload = await (
    await createWebApp().fetch(
      new Request("http://deckterm.test/api/onboarding/doctor"),
    )
  ).json();
  const tmuxLines = payload.checks.filter((c: { message: string }) =>
    c.message.startsWith("TMUX_BACKEND is disabled"),
  );
  expect(tmuxLines).toHaveLength(1);
});

test("a live Access JWT also softens the command-line doctor's new missing team and audience lines", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-live-jwt-new-");
  const binDir = join(dir, "bin");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");
  await mkdir(binDir, { recursive: true });
  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=127.0.0.1",
      "TMUX_BACKEND=1",
      "DECKTERM_PUBLISH_MODE=cloudflare",
      "CF_ACCESS_REQUIRED=1",
      "TRUSTED_ORIGINS=https://deckterm.example.com",
      `ALLOWED_FILE_ROOTS=${dir}`,
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'FAIL: CF_ACCESS_TEAM_NAME: CF_ACCESS_REQUIRED=1 but CF_ACCESS_TEAM_NAME is empty. Server-side JWT validation cannot run; refusing to start in a silently-unprotected state. Fix: Set CF_ACCESS_TEAM_NAME or unset CF_ACCESS_REQUIRED.'",
      "echo 'FAIL: CF_ACCESS_AUD: CF_ACCESS_REQUIRED=1 but CF_ACCESS_AUD is empty. Server-side audience pinning cannot run; refusing to start in a silently-unprotected state. Fix: Set CF_ACCESS_AUD or unset CF_ACCESS_REQUIRED.'",
      "exit 1",
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  await Bun.write(join(binDir, "tmux"), "#!/usr/bin/env bash\nexit 0\n");
  await Bun.write(join(binDir, "cloudflared"), "#!/usr/bin/env bash\nexit 0\n");
  await chmod(join(binDir, "tmux"), 0o755);
  await chmod(join(binDir, "cloudflared"), 0o755);
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  process.env.PATH = `${binDir}:${previousPath || ""}`;

  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("https://deckterm.example.com/api/onboarding/doctor?profile=cloudflare", {
      headers: {
        "cf-ray": "live-ray",
        "cf-access-jwt-assertion": "header.payload.signature",
        "x-forwarded-proto": "https",
      },
    }),
  );
  const payload = await res.json();
  expect(payload.status).toBe("warning");
  for (const key of ["CF_ACCESS_TEAM_NAME", "CF_ACCESS_AUD"]) {
    const line = payload.checks.find((c: { message: string }) =>
      c.message.startsWith(`${key}: CF_ACCESS_REQUIRED=1 but`),
    );
    expect(line?.status).toBe("warning");
  }
});

test("the Setup wizard writes the settings file in systemd's quoting, and a value in it is read back exactly and never run", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-apply-quoting-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");
  const marker = join(dir, "pwned");
  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=0.0.0.0",
      `OTHER='$(touch ${marker}) \`touch ${marker}\`'`,
      // Round 2, ruling 4: nginx needs TRUSTED_ORIGINS to start.
      "TRUSTED_ORIGINS=https://deckterm.example.test",
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    ["#!/usr/bin/env bash", "echo 'DeckTerm doctor'", ""].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const roots = `${dir}/a folder with spaces`;
  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: "nginx", allowedFileRoots: roots }),
    }),
  );
  expect(res.status).toBe(200);
  const payload = await res.json();
  const content = await readFile(envFile, "utf8");
  // Round 2: Apply never takes ALLOWED_FILE_ROOTS from the request, so the
  // folder name with spaces is not written at all.
  expect(content).not.toContain("ALLOWED_FILE_ROOTS");
  expect(content).toContain(`OTHER='$(touch ${marker}) \`touch ${marker}\`'`);
  expect(payload.report.config.allowedFileRoots).toEqual([]);
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("a value that swallowed the next lines through an unclosed quote is shown nowhere in the Setup report, and the report names the setting and its line (review B5)", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-open-quote-");
  const envFile = join(dir, ".env");
  await writeFile(
    envFile,
    [
      "DECKTERM_PUBLISH_MODE=cloudflare-tunnel",
      "TRUSTED_ORIGINS=https://deckterm.example.test",
      'HOST="127.0.0.1',
      "API_TOKEN=fake-token-zz92",
      "PORT=4291",
      "",
    ].join("\n"),
  );
  // The real command-line doctor, so its output (kept in the report) is
  // checked too.
  process.env.DECKTERM_DOCTOR_SCRIPT = join(import.meta.dir, "..", "scripts", "doctor.sh");
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/doctor"),
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain("fake-token-zz92");
  const payload = JSON.parse(text);
  expect(payload.config.host).toBe("");
  expect(payload.checks).toContainEqual(
    expect.objectContaining({
      status: "failed",
      message: expect.stringMatching(/^HOST \(line 3\) .*quote is probably not closed/),
    }),
  );
});

// Company sign-in, slice O8 (docs/plans/2026-12-12-company-sign-in-oidc.md,
// 12.8): the "nginx + company sign-in" profile of the Setup doctor. Every
// OIDC setting is written into the settings file (empty ones as empty), so a
// value inherited from the test runner's environment cannot change the result.
const OIDC_SETTING_NAMES = [
  "DECKTERM_OIDC_TENANT_ID",
  "DECKTERM_OIDC_CLIENT_ID",
  "DECKTERM_OIDC_ISSUER",
  "DECKTERM_OIDC_REDIRECT_URI",
] as const;

test("OIDC profile reports missing values by name and never echoes key material", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-oidc-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");
  const keyFile = join(dir, "oidc-key.pem");
  const certFile = join(dir, "oidc-cert.pem");
  // Made-up "key material": each marker must appear nowhere in the answer.
  const keyMarker = "S0VZTUFURVJJQUxtYXJrZXI5OQ";
  const certMarker = "Q0VSVE1BVEVSSUFMbWFya2VyNzc";
  const secretMarker = "fake-client-secret-zz71";
  // PEM lines built from parts, so this file holds no literal key header.
  const pem = (edge: string, label: string) => "-".repeat(5) + edge + " " + label + "-".repeat(5);
  await writeFile(
    keyFile,
    [pem("BEGIN", "PRIVATE KEY"), keyMarker + "==", pem("END", "PRIVATE KEY"), ""].join("\n"),
  );
  await chmod(keyFile, 0o600);
  await writeFile(
    certFile,
    [pem("BEGIN", "CERTIFICATE"), certMarker + "=", pem("END", "CERTIFICATE"), ""].join("\n"),
  );
  await writeFile(
    envFile,
    [
      "PORT=4174",
      "HOST=127.0.0.1",
      "DECKTERM_PUBLISH_MODE=nginx",
      "CF_ACCESS_REQUIRED=0",
      "TRUSTED_ORIGINS=https://deckterm.example.test",
      `ALLOWED_FILE_ROOTS=${dir}`,
      "DECKTERM_OIDC_REQUIRED=1",
      ...OIDC_SETTING_NAMES.map((name) => `${name}=`),
      `DECKTERM_OIDC_CLIENT_KEY_FILE=${keyFile}`,
      `DECKTERM_OIDC_CLIENT_CERT_FILE=${certFile}`,
      `DECKTERM_OIDC_CLIENT_SECRET=${secretMarker}`,
      "DECKTERM_OS_ISOLATION=1",
      "DECKTERM_TRUSTED_TEAM=",
      "",
    ].join("\n"),
  );
  await writeFile(
    doctorScript,
    ["#!/usr/bin/env bash", "echo 'DeckTerm doctor'", ""].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;

  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/doctor"),
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  for (const marker of [keyMarker, certMarker, secretMarker, "KEYMATERIALmarker99"]) {
    expect(text).not.toContain(marker);
  }
  const payload = JSON.parse(text);
  expect(payload.status).toBe("failed");
  // A server with company sign-in on is shown as the nginx + OIDC profile.
  expect(payload.wizard.profile).toBe("nginx-oidc");
  const failed = payload.checks
    .filter((c: { status: string }) => c.status === "failed")
    .map((c: { message: string }) => c.message);
  for (const name of [
    ...OIDC_SETTING_NAMES,
    "DECKTERM_OIDC_CLIENT_SECRET",
    "DECKTERM_OIDC_CLIENT_KEY_FILE",
    "DECKTERM_OIDC_CLIENT_CERT_FILE",
  ]) {
    expect(failed.some((message: string) => message.startsWith(`${name}: `))).toBe(true);
  }
  // The wizard names what is still missing, and its nginx block keeps the
  // callback's query string (the issuer's one-time code) out of the access log.
  const signIn = payload.wizard.remediations.find(
    (r: { id: string }) => r.id === "company-sign-in",
  );
  for (const name of OIDC_SETTING_NAMES) expect(signIn?.detail).toContain(name);
  expect(payload.wizard.snippets.nginx).toContain("location = /auth/callback");
  expect(payload.wizard.snippets.nginx).toContain("access_log off;");
  expect(payload.wizard.snippets.env).toContain("DECKTERM_OIDC_REQUIRED=1");
});

test("trusted team in OIDC mode shows the exact warning sentence", async () => {
  clearInheritedDoctorEnv();
  const dir = await createTempDir(".deckterm-onboarding-oidc-team-");
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");
  const sentence =
    "Trusted team declared: every member's shell runs as the service account, can read the sign-in credential and can rewrite the user database.";
  const settings = (isolation: string) =>
    [
      "PORT=4174",
      "HOST=127.0.0.1",
      "DECKTERM_PUBLISH_MODE=nginx",
      "CF_ACCESS_REQUIRED=0",
      "TRUSTED_ORIGINS=https://deckterm.example.test",
      "DECKTERM_OIDC_REQUIRED=1",
      "DECKTERM_TRUSTED_TEAM=1",
      `DECKTERM_OS_ISOLATION=${isolation}`,
      "",
    ].join("\n");
  await writeFile(
    doctorScript,
    ["#!/usr/bin/env bash", "echo 'DeckTerm doctor'", ""].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  const { createWebApp } = await import("./server");
  const doctor = async () =>
    (
      await createWebApp().fetch(
        new Request("http://deckterm.test/api/onboarding/doctor"),
      )
    ).json();

  await writeFile(envFile, settings("0"));
  const declared = await doctor();
  expect(declared.checks).toContainEqual(
    expect.objectContaining({ status: "warning", message: sentence }),
  );

  // With per-user isolation every shell runs as its own person's account, so
  // the sentence would not be true and is not shown.
  await writeFile(envFile, settings("1"));
  const isolated = await doctor();
  expect(
    isolated.checks.some((c: { message: string }) => c.message === sentence),
  ).toBe(false);
});

// ── Round 2 of the production findings (13 December 2026) ──────────────────
//
// "Apply safe settings" never lowers who checks a person's sign-in, never
// rewrites the tmux namespace, and never takes ALLOWED_FILE_ROOTS from the
// page. These call applyOnboardingProfile with an environment of their own,
// so nothing the test runner inherits can change the result.

const STRICT_ACCESS_FILE = [
  "PORT=4174",
  "HOST=127.0.0.1",
  "TMUX_BACKEND=1",
  "DECKTERM_PUBLISH_MODE=cloudflare-access",
  "CF_ACCESS_REQUIRED=1",
  "CF_ACCESS_TEAM_NAME=example-team",
  "CF_ACCESS_AUD=example-audience",
  "TRUSTED_ORIGINS=https://deckterm.example.com",
  "",
].join("\n");

async function applyFixture(prefix: string, content: string) {
  const dir = await createTempDir(prefix);
  const envFile = join(dir, ".env");
  const doctorScript = join(dir, "doctor.sh");
  await writeFile(envFile, content);
  await writeFile(doctorScript, ["#!/usr/bin/env bash", "echo 'DeckTerm doctor'", ""].join("\n"));
  await chmod(doctorScript, 0o755);
  const { applyOnboardingProfile } = await import("./onboarding-doctor");
  const apply = (profile: string, extra: Record<string, unknown> = {}, env: Record<string, string> = {}) =>
    applyOnboardingProfile({
      cwd: dir,
      envFile,
      scriptPath: doctorScript,
      lifecycle: null,
      // The development stand-in person is the sign-in source here, so the
      // start-up check (ruling 4) accepts a local install.
      env: { PATH: "/usr/bin:/bin", DECKTERM_DOCTOR_LIFECYCLE: "0", DECKTERM_RUNTIME_ENV: "development", ...env },
      profile,
      ...extra,
    } as any);
  return { dir, envFile, apply };
}

test("applyOnboardingProfile refuses every profile that lowers who checks sign-ins, and writes nothing", async () => {
  clearInheritedDoctorEnv();
  const { envFile, apply } = await applyFixture(".deckterm-apply-lower-", STRICT_ACCESS_FILE);
  for (const profile of ["cloudflare-tunnel", "nginx", "local", "direct", "nginx-oidc", ""]) {
    await expect(apply(profile)).rejects.toThrow("DeckTerm does not lower its own sign-in check from the page");
    expect(await readFile(envFile, "utf8")).toBe(STRICT_ACCESS_FILE);
  }
});

test("applyOnboardingProfile applies a profile of the same or a higher rank as before", async () => {
  clearInheritedDoctorEnv();
  const same = await applyFixture(".deckterm-apply-same-", STRICT_ACCESS_FILE);
  const kept = await same.apply("cloudflare-access");
  expect(kept.profile).toBe("cloudflare-access");
  expect(await readFile(same.envFile, "utf8")).toContain("CF_ACCESS_REQUIRED=1");
  // Edge-only (rank 1) to DeckTerm's own check (rank 2) is a raise.
  const tunnel = await applyFixture(
    ".deckterm-apply-raise-",
    [
      "PORT=4174",
      "HOST=127.0.0.1",
      "DECKTERM_PUBLISH_MODE=cloudflare-tunnel",
      "CF_ACCESS_REQUIRED=0",
      "CF_ACCESS_TEAM_NAME=example-team",
      "CF_ACCESS_AUD=example-audience",
      "TRUSTED_ORIGINS=https://deckterm.example.com",
      "",
    ].join("\n"),
  );
  await tunnel.apply("cloudflare-access");
  const raised = await readFile(tunnel.envFile, "utf8");
  expect(raised).toContain("DECKTERM_PUBLISH_MODE=cloudflare-access");
  expect(raised).toContain("CF_ACCESS_REQUIRED=1");
});

test("POST /api/onboarding/apply answers a lowering profile with 409 and one plain sentence, before anything is written", async () => {
  clearInheritedDoctorEnv();
  const { dir, envFile } = await applyFixture(".deckterm-apply-route-lower-", STRICT_ACCESS_FILE);
  process.env.DECKTERM_DOCTOR_SCRIPT = join(dir, "doctor.sh");
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: "cloudflare-tunnel" }),
    }),
  );
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.reason).toBe("sign_in_check_lowered");
  // Round 5 (finding 7): this test's server process runs without a sign-in
  // check of its own; the higher rank is the settings file's, and the
  // sentence says so.
  expect(body.error).toBe(
    'Not applied: you asked for the profile "Cloudflare Tunnel (edge access only)", which checks sign-ins less strictly than this server\'s settings file asks for (profile "Cloudflare Tunnel + Access JWT (strict)"); DeckTerm does not lower its own sign-in check from the page, so if you want that, change the publish mode in the settings file on the server and restart DeckTerm.',
  );
  expect(await readFile(envFile, "utf8")).toBe(STRICT_ACCESS_FILE);
});

test("applyOnboardingProfile keeps a tmux namespace the settings file or the running environment has, and with none writes the one in use now", async () => {
  clearInheritedDoctorEnv();
  const inFile = await applyFixture(".deckterm-apply-ns-file-", "PORT=4173\nTMUX_SESSION_NAMESPACE=live\n");
  const fromFile = await inFile.apply("local");
  expect(await readFile(inFile.envFile, "utf8")).toContain("TMUX_SESSION_NAMESPACE=live");
  expect(fromFile.applied).not.toContain("TMUX_SESSION_NAMESPACE");

  const inEnv = await applyFixture(".deckterm-apply-ns-env-", "PORT=4173\n");
  const fromEnv = await inEnv.apply("local", {}, { TMUX_SESSION_NAMESPACE: "live" });
  expect(await readFile(inEnv.envFile, "utf8")).not.toContain("TMUX_SESSION_NAMESPACE");
  expect(fromEnv.applied).not.toContain("TMUX_SESSION_NAMESPACE");

  // Neither: the namespace the server derives today (p<PORT>), so the socket
  // and the running sessions stay where they are after the restart.
  const none = await applyFixture(".deckterm-apply-ns-none-", "PORT=4173\n");
  await none.apply("local");
  const written = await readFile(none.envFile, "utf8");
  expect(written).toContain("TMUX_SESSION_NAMESPACE=p4173");
  expect(written).not.toContain("TMUX_SESSION_NAMESPACE=deckterm");
});

test("applyOnboardingProfile never writes ALLOWED_FILE_ROOTS: a value from the request is ignored, an existing value stays, and with none the file gets none", async () => {
  clearInheritedDoctorEnv();
  const none = await applyFixture(".deckterm-apply-roots-none-", "PORT=4174\n");
  const result = await none.apply("local", { allowedFileRoots: "/srv/elsewhere" });
  expect(result.applied).not.toContain("ALLOWED_FILE_ROOTS");
  expect(await readFile(none.envFile, "utf8")).not.toContain("ALLOWED_FILE_ROOTS");

  const existing = await applyFixture(".deckterm-apply-roots-kept-", "PORT=4174\nALLOWED_FILE_ROOTS=/srv/acme\n");
  await existing.apply("local", { allowedFileRoots: "/srv/elsewhere" });
  const content = await readFile(existing.envFile, "utf8");
  expect(content).toContain("ALLOWED_FILE_ROOTS=/srv/acme");
  expect(content).not.toContain("/srv/elsewhere");
});

// Round 2 amendment, ruling 1 sharpened: ranked by what is ENFORCED; the
// baseline is the higher of the running process and the settings file; the
// asked side is ranked by the file after the write. Ruling 4: Apply refuses
// settings DeckTerm's own start-up check would refuse.

const ORIGIN = "TRUSTED_ORIGINS=https://deckterm.example.com";
const ACCESS_KEYS = ["CF_ACCESS_TEAM_NAME=example-team", "CF_ACCESS_AUD=example-audience"];
const fileOf = (...lines: string[]) => [...lines, ""].join("\n");

test("rank by what is enforced: nginx with Access switched on counts as DeckTerm's own check, and cloudflare-access with it switched off does not", async () => {
  clearInheritedDoctorEnv();
  const nginxWithAccess = fileOf("PORT=4174", "HOST=127.0.0.1", "DECKTERM_PUBLISH_MODE=nginx", "CF_ACCESS_REQUIRED=1", ...ACCESS_KEYS, ORIGIN);
  const enforced = await applyFixture(".deckterm-apply-enforced-", nginxWithAccess);
  // Same profile name, but the write would switch Access off: refused.
  await expect(enforced.apply("nginx")).rejects.toThrow("does not lower its own sign-in check");
  expect(await readFile(enforced.envFile, "utf8")).toBe(nginxWithAccess);

  const accessOff = fileOf("PORT=4174", "HOST=127.0.0.1", "DECKTERM_PUBLISH_MODE=cloudflare-access", "CF_ACCESS_REQUIRED=0", ORIGIN);
  const named = await applyFixture(".deckterm-apply-named-", accessOff);
  // The name says strict, but nothing is checked: the edge-only profile is a raise.
  await named.apply("cloudflare-tunnel");
  expect(await readFile(named.envFile, "utf8")).toContain("DECKTERM_PUBLISH_MODE=cloudflare-tunnel");
});

// The token check (CF_ACCESS_REQUIRED=1 with a team name and an audience) has
// a rule of its own beside the rank: the rank of tunnel mode is the same with
// it on and off, so the rank alone does not see it go.

const TOKEN_CHECK = { CF_ACCESS_REQUIRED: "1", CF_ACCESS_TEAM_NAME: "example-team", CF_ACCESS_AUD: "example-audience" };
const tokenCheckLost = (subject: string, side: string) =>
  `Not applied: after ${subject} DeckTerm's own check of Cloudflare's signed token (CF_ACCESS_REQUIRED=1 with CF_ACCESS_TEAM_NAME and CF_ACCESS_AUD) would be switched off, while ${side}; DeckTerm does not lower its own sign-in check from the page, so if you want that, change CF_ACCESS_REQUIRED in the settings file on the server and restart DeckTerm.`;

test("an Apply that would leave a tunnel server without its token check, or without the team name or audience the check needs, is refused and writes nothing", async () => {
  clearInheritedDoctorEnv();
  const refusalOf = async (attempt: Promise<unknown>) => {
    const err: any = await attempt.then(() => null, (caught) => caught);
    return { reason: err?.reason, message: err?.message };
  };

  // HOST and TMUX_BACKEND differ from what Apply writes, so a partial write would show.
  const on = await applyFixture(".deckterm-token-off-inputs-", TUNNEL_TOKEN_CHECK_ON);
  for (const inputs of [
    { cfAccessTeamName: "   " },
    { cfAccessAud: "   " },
    // The server splits the audience at commas: this one names none.
    { cfAccessAud: " , " },
  ]) {
    expect(await refusalOf(on.apply("cloudflare-access", inputs))).toEqual({
      reason: "sign_in_check_lowered",
      message: tokenCheckLost(
        'the profile "Cloudflare Tunnel + Access JWT (strict)"',
        "this server's settings file asks for it",
      ),
    });
    expect(await readFile(on.envFile, "utf8")).toBe(TUNNEL_TOKEN_CHECK_ON);
  }

  // The running server checks the token; its settings file says 0.
  const fileOff = TUNNEL_TOKEN_CHECK_ON.replace("CF_ACCESS_REQUIRED=1", "CF_ACCESS_REQUIRED=0");
  const running = await applyFixture(".deckterm-token-off-running-", fileOff);
  expect(
    await refusalOf(running.apply("cloudflare-tunnel", {}, { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel", ...TOKEN_CHECK })),
  ).toEqual({
    reason: "sign_in_check_lowered",
    message: tokenCheckLost('the profile "Cloudflare Tunnel (edge access only)"', "this server makes it now"),
  });
  expect(await readFile(running.envFile, "utf8")).toBe(fileOff);
});

test("POST /api/onboarding/apply answers an attempt to remove the audience of the token check with 409, the reason and the sentence, before anything is written", async () => {
  clearInheritedDoctorEnv();
  const { dir, envFile } = await applyFixture(".deckterm-token-off-route-", TUNNEL_TOKEN_CHECK_ON);
  process.env.DECKTERM_DOCTOR_SCRIPT = join(dir, "doctor.sh");
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: "cloudflare-access", cfAccessAud: "," }),
    }),
  );
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    reason: "sign_in_check_lowered",
    error: tokenCheckLost(
      'the profile "Cloudflare Tunnel + Access JWT (strict)"',
      "this server's settings file asks for it",
    ),
  });
  expect(await readFile(envFile, "utf8")).toBe(TUNNEL_TOKEN_CHECK_ON);
});

test("in every publish mode a write that switches the token check off, or takes away a value it needs, is refused", async () => {
  const { settingsWriteRefusal } = await import("./onboarding-doctor");
  const outcomes: Record<string, string> = {};
  const expected: Record<string, string> = {};
  for (const mode of ["cloudflare-tunnel", "cloudflare-access", "cloudflare", "nginx", "direct", "local"]) {
    const settings = {
      PORT: "4174",
      HOST: "127.0.0.1",
      DECKTERM_PUBLISH_MODE: mode,
      TRUSTED_ORIGINS: "https://deckterm.example.com",
      ...TOKEN_CHECK,
    };
    const updates: Array<Record<string, string>> = [
      { CF_ACCESS_REQUIRED: "0" },
      { CF_ACCESS_REQUIRED: "" },
      { CF_ACCESS_REQUIRED: "true" },
      { CF_ACCESS_TEAM_NAME: "" },
      { CF_ACCESS_AUD: "" },
      { CF_ACCESS_AUD: "," },
    ];
    for (const update of updates) {
      const name = `${mode} ${JSON.stringify(update)}`;
      const refusal = settingsWriteRefusal({
        env: settings,
        settings,
        updates: update,
        subject: { name: "the write", effect: "checks sign-ins" },
      });
      const saysSo = refusal?.message.includes("DeckTerm does not lower its own sign-in check from the page");
      outcomes[name] = refusal ? `${refusal.reason}, sentence: ${saysSo}` : "allowed";
      expected[name] = "sign_in_check_lowered, sentence: true";
    }
  }
  expect(outcomes).toEqual(expected);
});

// While the running server verifies the token, the page may not point that
// check at another team or another application either.

const tokenCheckMoved = (subject: string) =>
  `Not applied: ${subject} would change the team name or the audience (CF_ACCESS_TEAM_NAME, CF_ACCESS_AUD) of the check of Cloudflare's signed token that this server makes now; DeckTerm does not change them from the page while that check runs, so if you want that, change them in the settings file on the server and restart DeckTerm.`;

test("a write that names another team or other audiences is refused while the running server checks the token, and allowed while only the settings file asks for the check", async () => {
  const { settingsWriteRefusal } = await import("./onboarding-doctor");
  const outcomes: Record<string, string> = {};
  const expected: Record<string, string> = {};
  const moved = `sign_in_check_lowered: ${tokenCheckMoved("the write")}`;
  for (const mode of ["cloudflare-tunnel", "cloudflare-access"]) {
    const settings = {
      PORT: "4174",
      HOST: "127.0.0.1",
      DECKTERM_PUBLISH_MODE: mode,
      TRUSTED_ORIGINS: "https://deckterm.example.com",
      ...TOKEN_CHECK,
      CF_ACCESS_AUD: "first-audience,second-audience",
    };
    const cases: Array<[string, Record<string, string>, string]> = [
      ["another team", { CF_ACCESS_TEAM_NAME: "other-team" }, moved],
      ["another audience", { CF_ACCESS_AUD: "other-audience" }, moved],
      ["an added audience", { CF_ACCESS_AUD: "first-audience,second-audience,third-audience" }, moved],
      ["an audience less", { CF_ACCESS_AUD: "first-audience" }, moved],
      ["another order and spaces", { CF_ACCESS_AUD: " second-audience , first-audience ,", CF_ACCESS_TEAM_NAME: " example-team " }, "allowed"],
      ["nothing changed", { CF_ACCESS_REQUIRED: "1", HOST: "127.0.0.1" }, "allowed"],
    ];
    const outcome = (env: Record<string, string>, updates: Record<string, string>) => {
      const refusal = settingsWriteRefusal({ env, settings, updates, subject: { name: "the write", effect: "checks sign-ins" } });
      return refusal ? `${refusal.reason}: ${refusal.message}` : "allowed";
    };
    for (const [name, updates, whileRunning] of cases) {
      outcomes[`${mode}, running, ${name}`] = outcome(settings, updates);
      expected[`${mode}, running, ${name}`] = whileRunning;
      outcomes[`${mode}, file only, ${name}`] = outcome({ ...settings, CF_ACCESS_REQUIRED: "0" }, updates);
      expected[`${mode}, file only, ${name}`] = "allowed";
    }
  }
  expect(outcomes).toEqual(expected);
});

test("before the restart that starts the token check, the team name and the audience can still be entered and corrected through Setup", async () => {
  clearInheritedDoctorEnv();
  const { envFile, apply } = await applyFixture(
    ".deckterm-token-first-",
    fileOf("PORT=4174", "HOST=127.0.0.1", "DECKTERM_PUBLISH_MODE=cloudflare-tunnel", "CF_ACCESS_REQUIRED=0", ORIGIN),
  );
  // The running server is in tunnel mode without the check the whole time.
  const env = { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel", CF_ACCESS_REQUIRED: "0" };
  await apply("cloudflare-access", { cfAccessTeamName: "exmaple-team", cfAccessAud: "wrong-audience" }, env);
  await apply("cloudflare-access", { cfAccessTeamName: "example-team", cfAccessAud: "example-audience" }, env);
  const lines = (await readFile(envFile, "utf8")).split("\n");
  expect(lines).toContain("CF_ACCESS_REQUIRED=1");
  expect(lines).toContain("CF_ACCESS_TEAM_NAME=example-team");
  expect(lines).toContain("CF_ACCESS_AUD=example-audience");
});

test("POST /api/onboarding/apply and /remediate answer another team name for a running token check with 409 and the sentence, before anything is written", async () => {
  clearInheritedDoctorEnv();
  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const attempt = async (path: string, content: string, body: Record<string, string>) => {
    const { dir, envFile } = await applyFixture(".deckterm-token-moved-route-", content);
    process.env.DECKTERM_DOCTOR_SCRIPT = join(dir, "doctor.sh");
    process.env.DECKTERM_DOCTOR_ENV = envFile;
    // The running server's own settings: tunnel mode with the token check on.
    Object.assign(process.env, TOKEN_CHECK, { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" });
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/onboarding/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Cf-Access-Authenticated-User-Email": "person@example.com" },
        body: JSON.stringify(body),
      }),
    );
    expect(await readFile(envFile, "utf8")).toBe(content);
    return { status: res.status, body: await res.json() };
  };
  expect(
    await attempt("apply", TUNNEL_TOKEN_CHECK_ON, { profile: "cloudflare-access", cfAccessTeamName: "other-team" }),
  ).toEqual({
    status: 409,
    body: {
      reason: "sign_in_check_lowered",
      error: tokenCheckMoved('the profile "Cloudflare Tunnel + Access JWT (strict)"'),
    },
  });
  // The fix is offered when the settings file says 0, here changed by hand.
  expect(
    await attempt("remediate", TUNNEL_TOKEN_CHECK_ON.replace("CF_ACCESS_REQUIRED=1", "CF_ACCESS_REQUIRED=0"), {
      remediationId: "cloudflare-access",
      profile: "cloudflare-access",
      cfAccessTeamName: "other-team",
      cfAccessAud: "example-audience",
    }),
  ).toEqual({
    status: 409,
    body: { reason: "sign_in_check_lowered", error: tokenCheckMoved('the fix "Configure Cloudflare Access"') },
  });
});

test("a tunnel server without the token check applies the tunnel profile as before, can switch the check on, and tunnel mode has one rank either way", async () => {
  clearInheritedDoctorEnv();
  const tunnelOff = TUNNEL_TOKEN_CHECK_ON.replace("CF_ACCESS_REQUIRED=1", "CF_ACCESS_REQUIRED=0");
  const env = { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel", CF_ACCESS_REQUIRED: "0" };
  const { envFile, apply } = await applyFixture(".deckterm-token-stays-off-", tunnelOff);
  const { applied } = await apply("cloudflare-tunnel", {}, env);
  expect(applied).toContain("CF_ACCESS_REQUIRED");
  const kept = await readFile(envFile, "utf8");
  expect(kept).toContain("CF_ACCESS_REQUIRED=0");
  expect(kept).toContain("HOST=127.0.0.1");

  await apply("cloudflare-access", {}, env);
  const raised = await readFile(envFile, "utf8");
  expect(raised).toContain("DECKTERM_PUBLISH_MODE=cloudflare-access");
  expect(raised).toContain("CF_ACCESS_REQUIRED=1");

  const { signInCheckRank } = await import("./onboarding-doctor");
  expect(signInCheckRank(env)).toBe(1);
  expect(signInCheckRank({ ...env, ...TOKEN_CHECK })).toBe(1);
});

test("the baseline is the higher of the running process and the settings file", async () => {
  clearInheritedDoctorEnv();
  const strictEnv = {
    DECKTERM_PUBLISH_MODE: "cloudflare-access",
    CF_ACCESS_REQUIRED: "1",
    CF_ACCESS_TEAM_NAME: "example-team",
    CF_ACCESS_AUD: "example-audience",
    TRUSTED_ORIGINS: "https://deckterm.example.com",
  };
  // The process runs strict; someone already lowered the file by hand.
  const lowered = fileOf("PORT=4174", "HOST=127.0.0.1", "DECKTERM_PUBLISH_MODE=cloudflare-tunnel", "CF_ACCESS_REQUIRED=0", ORIGIN);
  const processStricter = await applyFixture(".deckterm-apply-proc-", lowered);
  await expect(processStricter.apply("cloudflare-tunnel", {}, strictEnv)).rejects.toThrow(
    "does not lower its own sign-in check",
  );
  expect(await readFile(processStricter.envFile, "utf8")).toBe(lowered);

  // The file was raised by hand and not restarted yet; the process runs edge-only.
  const raised = fileOf("PORT=4174", "HOST=127.0.0.1", "DECKTERM_PUBLISH_MODE=cloudflare-access", "CF_ACCESS_REQUIRED=1", ...ACCESS_KEYS, ORIGIN);
  const fileStricter = await applyFixture(".deckterm-apply-file-", raised);
  await expect(
    fileStricter.apply("cloudflare-tunnel", {}, { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel", CF_ACCESS_REQUIRED: "0" }),
  ).rejects.toThrow("does not lower its own sign-in check");
  expect(await readFile(fileStricter.envFile, "utf8")).toBe(raised);
});

test("the asked side is ranked by what the file would enforce after the write: nginx-oidc counts as DeckTerm's own check only when company sign-in is required", async () => {
  clearInheritedDoctorEnv();
  const strict = fileOf("PORT=4174", "HOST=127.0.0.1", "DECKTERM_PUBLISH_MODE=cloudflare-access", "CF_ACCESS_REQUIRED=1", ...ACCESS_KEYS, ORIGIN);
  const noSignIn = await applyFixture(".deckterm-apply-oidc-off-", strict);
  await expect(noSignIn.apply("nginx-oidc")).rejects.toThrow("does not lower its own sign-in check");
  expect(await readFile(noSignIn.envFile, "utf8")).toBe(strict);

  const withSignIn = await applyFixture(".deckterm-apply-oidc-on-", strict + "DECKTERM_OIDC_REQUIRED=1\n");
  await withSignIn.apply("nginx-oidc");
  const after = await readFile(withSignIn.envFile, "utf8");
  expect(after).toContain("DECKTERM_PUBLISH_MODE=nginx");
  expect(after).toContain("DECKTERM_OIDC_REQUIRED=1");
});

test("ruling 4: Apply refuses, writing nothing, settings DeckTerm would not start with, and names what is missing", async () => {
  clearInheritedDoctorEnv();
  const plain = fileOf("PORT=4174", "HOST=127.0.0.1", ORIGIN);
  const { envFile, apply } = await applyFixture(".deckterm-apply-startup-", plain);
  let message = "";
  await apply("cloudflare-access").catch((err: Error) => (message = err.message));
  expect(message).toContain("DeckTerm would refuse to start, so nothing was written");
  expect(message).toContain("CF_ACCESS_TEAM_NAME");
  expect(message).toContain("CF_ACCESS_AUD");
  expect(await readFile(envFile, "utf8")).toBe(plain);
  // With the team and the audience given, the same Apply goes through.
  await apply("cloudflare-access", { cfAccessTeamName: "example-team", cfAccessAud: "example-audience" });
  expect(await readFile(envFile, "utf8")).toContain("CF_ACCESS_REQUIRED=1");
});

test("Apply does not switch the token check on with an audience setting that names no audience", async () => {
  clearInheritedDoctorEnv();
  const plain = fileOf("PORT=4174", "HOST=127.0.0.1", ORIGIN);
  const { envFile, apply } = await applyFixture(".deckterm-apply-no-audience-", plain);
  const err: any = await apply("cloudflare-access", { cfAccessTeamName: "example-team", cfAccessAud: " , " }).then(
    () => null,
    (caught) => caught,
  );
  expect(err?.reason).toBe("startup_check_failed");
  expect(err?.message).toContain("CF_ACCESS_AUD names no audience");
  expect(await readFile(envFile, "utf8")).toBe(plain);
});

test("ruling 4 at the route: 409 with reason startup_check_failed", async () => {
  clearInheritedDoctorEnv();
  const plain = fileOf("PORT=4174", "HOST=127.0.0.1", ORIGIN);
  const { dir, envFile } = await applyFixture(".deckterm-apply-startup-route-", plain);
  process.env.DECKTERM_DOCTOR_SCRIPT = join(dir, "doctor.sh");
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: "cloudflare-access" }),
    }),
  );
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.reason).toBe("startup_check_failed");
  expect(body.error).toContain("CF_ACCESS_TEAM_NAME");
  expect(await readFile(envFile, "utf8")).toBe(plain);
});

// Round 3, ruling 5: every Setup fix (POST /api/onboarding/remediate) obeys
// rulings 1 and 4 through the same check as Apply (settingsWriteRefusal).

async function remediateFixture(prefix: string, content: string) {
  const fixture = await applyFixture(prefix, content);
  const { applyOnboardingRemediation } = await import("./onboarding-doctor");
  const remediate = (id: string, extra: Record<string, unknown> = {}, env: Record<string, string> = {}) =>
    applyOnboardingRemediation(id, {
      cwd: fixture.dir,
      envFile: fixture.envFile,
      scriptPath: join(fixture.dir, "doctor.sh"),
      lifecycle: null,
      env: { PATH: "/usr/bin:/bin", DECKTERM_DOCTOR_LIFECYCLE: "0", DECKTERM_RUNTIME_ENV: "development", ...env },
      ...extra,
    } as any);
  return { ...fixture, remediate };
}

const TUNNEL_FILE = fileOf(
  "PORT=4174",
  "HOST=127.0.0.1",
  "DECKTERM_PUBLISH_MODE=cloudflare-tunnel",
  "CF_ACCESS_REQUIRED=0",
  ...ACCESS_KEYS,
  ORIGIN,
);

test("a Setup fix that would lower who checks sign-ins is refused with a plain sentence and writes nothing", async () => {
  clearInheritedDoctorEnv();
  const { envFile, remediate } = await remediateFixture(".deckterm-fix-lower-", TUNNEL_FILE);
  let message = "";
  // The running server is in tunnel mode too (round 5: the sentence names
  // the running server when it ranks as high as the file).
  await remediate("publish-mode", { profile: "nginx" }, { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" }).catch(
    (err: Error) => (message = err.message),
  );
  expect(message).toBe(
    'Not applied: you asked for the fix "Use nginx reverse proxy profile", which would leave sign-ins checked less strictly than this server does now (profile "Cloudflare Tunnel (edge access only)"); DeckTerm does not lower its own sign-in check from the page, so if you want that, change the publish mode in the settings file on the server and restart DeckTerm.',
  );
  expect(await readFile(envFile, "utf8")).toBe(TUNNEL_FILE);
});

test("a Setup fix that keeps or raises who checks sign-ins still works", async () => {
  clearInheritedDoctorEnv();
  const raise = await remediateFixture(".deckterm-fix-raise-", TUNNEL_FILE);
  const raised = await raise.remediate("cloudflare-access", {
    profile: "cloudflare-access",
    cfAccessTeamName: "example-team",
    cfAccessAud: "example-audience",
  });
  expect(raised.success).toBe(true);
  expect(await readFile(raise.envFile, "utf8")).toContain("CF_ACCESS_REQUIRED=1");

  const keep = await remediateFixture(
    ".deckterm-fix-keep-",
    TUNNEL_FILE.replace("HOST=127.0.0.1", "HOST=0.0.0.0"),
  );
  const kept = await keep.remediate("bind-localhost", { profile: "cloudflare-tunnel" });
  expect(kept.success).toBe(true);
  expect(await readFile(keep.envFile, "utf8")).toContain("HOST=127.0.0.1");
});

test("the Cloudflare Access fix keeps the team name and audience that are already set when the request names none", async () => {
  clearInheritedDoctorEnv();
  const strictOff = TUNNEL_FILE.replace("cloudflare-tunnel", "cloudflare-access");
  const linesOf = async (envFile: string) => (await readFile(envFile, "utf8")).split("\n").filter((line) => line.startsWith("CF_ACCESS_"));

  // Nothing named, or only spaces: both values stay and are not listed as written.
  for (const inputs of [{}, { cfAccessTeamName: " ", cfAccessAud: " " }]) {
    const both = await remediateFixture(".deckterm-fix-values-both-", strictOff);
    const kept = await both.remediate("cloudflare-access", { profile: "cloudflare-access", ...inputs });
    expect(await linesOf(both.envFile)).toEqual(["CF_ACCESS_REQUIRED=1", ...ACCESS_KEYS]);
    expect(kept.applied).toEqual(["CF_ACCESS_REQUIRED"]);
  }

  // The same click while the running server checks the token.
  const running = await remediateFixture(".deckterm-fix-values-running-", TUNNEL_FILE);
  const again = await running.remediate(
    "cloudflare-access",
    { profile: "cloudflare-access" },
    { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel", ...TOKEN_CHECK },
  );
  expect(again.applied).toEqual(["CF_ACCESS_REQUIRED"]);
  expect(await linesOf(running.envFile)).toEqual(["CF_ACCESS_REQUIRED=1", ...ACCESS_KEYS]);

  // A named value still replaces the one that is set; the other one stays.
  const named = await remediateFixture(".deckterm-fix-values-named-", strictOff);
  const changed = await named.remediate("cloudflare-access", { profile: "cloudflare-access", cfAccessAud: "new-audience" });
  expect(changed.applied).toEqual(["CF_ACCESS_REQUIRED", "CF_ACCESS_AUD"]);
  expect(await linesOf(named.envFile)).toEqual(["CF_ACCESS_REQUIRED=1", ACCESS_KEYS[0], "CF_ACCESS_AUD=new-audience"]);
});

test("a Setup fix whose result DeckTerm would refuse to start with is refused and writes nothing", async () => {
  clearInheritedDoctorEnv();
  const local = fileOf("PORT=4174", "HOST=127.0.0.1", "DECKTERM_PUBLISH_MODE=local", "CF_ACCESS_REQUIRED=0");
  const { envFile, remediate } = await remediateFixture(".deckterm-fix-startup-", local);
  let message = "";
  await remediate("publish-mode", { profile: "direct" }).catch((err: Error) => (message = err.message));
  expect(message).toContain('Not applied: with the fix "Use Direct LAN profile" DeckTerm would refuse to start, so nothing was written.');
  expect(message).toContain("TRUSTED_ORIGINS");
  expect(await readFile(envFile, "utf8")).toBe(local);
});

test("POST /api/onboarding/remediate answers a lowering fix with 409, its reason and the sentence, before anything is written", async () => {
  clearInheritedDoctorEnv();
  const { dir, envFile } = await applyFixture(".deckterm-fix-route-", TUNNEL_FILE);
  process.env.DECKTERM_DOCTOR_SCRIPT = join(dir, "doctor.sh");
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/remediate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ remediationId: "publish-mode", profile: "nginx" }),
    }),
  );
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.reason).toBe("sign_in_check_lowered");
  expect(body.error).toContain('you asked for the fix "Use nginx reverse proxy profile"');
  expect(await readFile(envFile, "utf8")).toBe(TUNNEL_FILE);
});

// Round 4, ruling 6: tunnel mode treats everyone who gets in alike (no
// per-person grants, Setup open to every signed-in person), also with Access
// required, so it ranks at most 1. A switch from the strict mode to tunnel
// mode is refused through the same check; a tunnel server today still works
// and can be raised.

const STRICT_FILE = fileOf(
  "PORT=4174",
  "HOST=127.0.0.1",
  "DECKTERM_PUBLISH_MODE=cloudflare-access",
  "CF_ACCESS_REQUIRED=1",
  ...ACCESS_KEYS,
  ORIGIN,
);
const TUNNEL_WITH_ACCESS_FILE = STRICT_FILE.replace(
  "DECKTERM_PUBLISH_MODE=cloudflare-access",
  "DECKTERM_PUBLISH_MODE=cloudflare-tunnel",
);
const RIGHTS_SENTENCE =
  'Not applied: you asked for the fix "Use Cloudflare Tunnel (edge access only) profile", which would give everyone who signs in the same rights, without per-person grants, unlike this server now (profile "Cloudflare Tunnel + Access JWT (strict)"); DeckTerm does not lower its own checks from the page, so if you want that, change the publish mode in the settings file on the server and restart DeckTerm.';

const RIGHTS_SENTENCE_FROM_FILE = RIGHTS_SENTENCE.replace(
  "unlike this server now",
  "unlike this server's settings file",
);

test("the fix that switches a cloudflare-access server to cloudflare-tunnel, Access still required, is refused and writes nothing", async () => {
  clearInheritedDoctorEnv();
  const { envFile, remediate } = await remediateFixture(".deckterm-fix-tunnel-", STRICT_FILE);
  let message = "";
  // The running server is in the strict mode too (round 5, as above).
  await remediate(
    "publish-mode",
    { profile: "cloudflare-tunnel" },
    { DECKTERM_PUBLISH_MODE: "cloudflare-access", CF_ACCESS_REQUIRED: "1" },
  ).catch((err: Error) => (message = err.message));
  expect(message).toBe(RIGHTS_SENTENCE);
  expect(await readFile(envFile, "utf8")).toBe(STRICT_FILE);
});

test("POST /api/onboarding/remediate refuses the switch to tunnel mode with 409 and rights_check_lowered, before anything is written", async () => {
  clearInheritedDoctorEnv();
  const { dir, envFile } = await applyFixture(".deckterm-fix-tunnel-route-", STRICT_FILE);
  process.env.DECKTERM_DOCTOR_SCRIPT = join(dir, "doctor.sh");
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  const { createWebApp } = await import("./server");
  const res = await createWebApp().fetch(
    new Request("http://deckterm.test/api/onboarding/remediate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ remediationId: "publish-mode", profile: "cloudflare-tunnel" }),
    }),
  );
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.reason).toBe("rights_check_lowered");
  // Round 5 (finding 7): the higher rank is the settings file's here.
  expect(body.error).toBe(RIGHTS_SENTENCE_FROM_FILE);
  expect(await readFile(envFile, "utf8")).toBe(STRICT_FILE);
});

test("a server in tunnel mode with Access required keeps working (an equal-rank fix) and can still be raised to the strict mode", async () => {
  clearInheritedDoctorEnv();
  const equal = await remediateFixture(
    ".deckterm-fix-tunnel-equal-",
    TUNNEL_WITH_ACCESS_FILE.replace("HOST=127.0.0.1", "HOST=0.0.0.0"),
  );
  const kept = await equal.remediate("bind-localhost", { profile: "cloudflare-tunnel" });
  expect(kept.success).toBe(true);
  expect(await readFile(equal.envFile, "utf8")).toContain("HOST=127.0.0.1");

  const raise = await applyFixture(".deckterm-apply-tunnel-raise-", TUNNEL_WITH_ACCESS_FILE);
  await raise.apply("cloudflare-access");
  const raised = await readFile(raise.envFile, "utf8");
  expect(raised).toContain("DECKTERM_PUBLISH_MODE=cloudflare-access");
  expect(raised).toContain("CF_ACCESS_REQUIRED=1");
});


// ── Round 5: the one independent review ─────────────────────────────────────

async function writeAttempts(prefix: string, content: string) {
  const fixture = await applyFixture(prefix, content);
  const doctor = await import("./onboarding-doctor");
  const base = {
    cwd: fixture.dir,
    envFile: fixture.envFile,
    scriptPath: join(fixture.dir, "doctor.sh"),
    lifecycle: null,
  };
  const env = (extra: Record<string, string> = {}) => ({
    PATH: "/usr/bin:/bin",
    DECKTERM_DOCTOR_LIFECYCLE: "0",
    DECKTERM_RUNTIME_ENV: "development",
    ...extra,
  });
  return { ...fixture, doctor, base, env };
}

// A server whose settings file names the strict mode with Access switched
// off (rank 0): a Setup fix switches Access on (rank 2) and writes only the
// Access settings; an Apply of tunnel mode (rank 1) is fine before the fix
// and a lowering after it.
const ACCESS_OFF_FILE = fileOf(
  "PORT=4174",
  "HOST=127.0.0.1",
  "DECKTERM_PUBLISH_MODE=cloudflare-access",
  "CF_ACCESS_REQUIRED=0",
  ...ACCESS_KEYS,
  ORIGIN,
);

test("one lock (findings 1, 2): an Apply that would lower started while a raising Setup fix is between reading and writing waits for it, is refused, and the higher rank stays; each attempt reports one decision", async () => {
  clearInheritedDoctorEnv();
  const { envFile, doctor, base, env } = await writeAttempts(".deckterm-race-", ACCESS_OFF_FILE);
  const decisions: Array<[string, unknown]> = [];
  let applyRun = null as Promise<unknown> | null;
  // Fires once, inside the fix's locked section, right after it read the
  // settings: the Apply starts there and gets as long as it needs (it would
  // finish at once without the lock).
  doctor.settingsWriteTestHooks.afterSettingsRead = async () => {
    doctor.settingsWriteTestHooks.afterSettingsRead = undefined;
    applyRun = doctor
      .applyOnboardingProfile(
        { ...base, env: env(), profile: "cloudflare-tunnel" } as any,
        { onDecision: (outcome) => decisions.push(["apply", outcome]) },
      )
      .catch((err: unknown) => err);
    await Promise.race([applyRun, Bun.sleep(300)]);
  };
  try {
    const fixed = await doctor.applyOnboardingRemediation(
      "cloudflare-access",
      { ...base, env: env(), profile: "cloudflare-access" } as any,
      { onDecision: (outcome) => decisions.push(["fix", outcome]) },
    );
    expect(fixed.success).toBe(true);
    const applied = (await applyRun) as { reason?: string };
    expect(applied).toBeInstanceOf(doctor.OnboardingApplyRefusedError);
    expect(applied.reason).toBe("sign_in_check_lowered");
  } finally {
    doctor.settingsWriteTestHooks.afterSettingsRead = undefined;
  }
  const after = await readFile(envFile, "utf8");
  expect(after).toContain("DECKTERM_PUBLISH_MODE=cloudflare-access");
  expect(after).toContain("CF_ACCESS_REQUIRED=1");
  expect(decisions).toEqual([
    ["fix", { allow: true }],
    ["apply", { allow: false, reason: "sign_in_check_lowered" }],
  ]);
});

test.skipIf(process.getuid?.() === 0)(
  "a settings file that exists but cannot be read refuses Apply and every Setup fix with settings_unreadable, in one sentence, and writes nothing (finding 3)",
  async () => {
    clearInheritedDoctorEnv();
    const { envFile, doctor, base, env } = await writeAttempts(".deckterm-unreadable-", STRICT_FILE);
    const decisions: unknown[] = [];
    await chmod(envFile, 0o000);
    let applied: any;
    let fixed: any;
    try {
      applied = await doctor
        .applyOnboardingProfile({ ...base, env: env(), profile: "cloudflare-access" } as any, {
          onDecision: (outcome) => decisions.push(outcome),
        })
        .catch((err: unknown) => err);
      fixed = await doctor
        .applyOnboardingRemediation("trusted-origins", { ...base, env: env() } as any)
        .catch((err: unknown) => err);
    } finally {
      await chmod(envFile, 0o600);
    }
    for (const refused of [applied, fixed]) {
      expect(refused).toBeInstanceOf(doctor.OnboardingApplyRefusedError);
      expect(refused.reason).toBe("settings_unreadable");
      expect(refused.message).toBe(
        `Not applied: DeckTerm could not read its settings file ${envFile} (EACCES), so it wrote nothing; make the file readable for the user DeckTerm runs as, then try again.`,
      );
    }
    expect(decisions).toEqual([{ allow: false, reason: "settings_unreadable" }]);
    expect(await readFile(envFile, "utf8")).toBe(STRICT_FILE);

    // A file that does not exist is still no file: Apply writes a new one.
    const missing = join(base.cwd, "new.env");
    await doctor.applyOnboardingProfile({ ...base, envFile: missing, env: env(), profile: "local" } as any);
    expect(await readFile(missing, "utf8")).toContain("DECKTERM_PUBLISH_MODE=local");
  },
);

test("a refusal names the side the higher rank came from: the settings file when it asks for more than the running server, the running server otherwise (finding 7)", async () => {
  clearInheritedDoctorEnv();
  const nginxWithAccess = fileOf(
    "PORT=4174",
    "HOST=127.0.0.1",
    "DECKTERM_PUBLISH_MODE=nginx",
    "CF_ACCESS_REQUIRED=1",
    ...ACCESS_KEYS,
    ORIGIN,
  );
  const fromFile = await applyFixture(".deckterm-side-file-", nginxWithAccess);
  let message = "";
  await fromFile
    .apply("cloudflare-tunnel", {}, { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel", CF_ACCESS_REQUIRED: "0" })
    .catch((err: Error) => (message = err.message));
  expect(message).toContain(
    'checks sign-ins less strictly than this server\'s settings file asks for (profile "nginx reverse proxy")',
  );
  expect(message).not.toContain("this server does now");
  expect(await readFile(fromFile.envFile, "utf8")).toBe(nginxWithAccess);

  const fromProcess = await applyFixture(".deckterm-side-run-", TUNNEL_FILE);
  message = "";
  await fromProcess
    .apply("local", {}, { DECKTERM_PUBLISH_MODE: "cloudflare-access", CF_ACCESS_REQUIRED: "1" })
    .catch((err: Error) => (message = err.message));
  expect(message).toContain(
    'checks sign-ins less strictly than this server does now (profile "Cloudflare Tunnel + Access JWT (strict)")',
  );
});


// ── Round 6: the last fixes, from the one re-check ──────────────────────────

test("no settings write without its audit row: an audit writer that throws leaves the settings file byte for byte unchanged, for Apply and for a fix (round 6)", async () => {
  clearInheritedDoctorEnv();
  const local = fileOf("PORT=4174", "HOST=127.0.0.1", "DECKTERM_PUBLISH_MODE=local", "CF_ACCESS_REQUIRED=0");
  const { envFile, doctor, base, env } = await writeAttempts(".deckterm-audit-down-", local);
  const auditDown = {
    onDecision: (outcome: { allow: boolean }) => {
      if (outcome.allow) throw new Error("the audit row could not be written");
    },
  };
  await expect(
    doctor.applyOnboardingProfile({ ...base, env: env(), profile: "local" } as any, auditDown),
  ).rejects.toThrow("the audit row could not be written");
  expect(await readFile(envFile, "utf8")).toBe(local);
  await expect(
    doctor.applyOnboardingRemediation("enable-tmux", { ...base, env: env(), profile: "local" } as any, auditDown),
  ).rejects.toThrow("the audit row could not be written");
  expect(await readFile(envFile, "utf8")).toBe(local);
  // Both are allowed writes: with a working audit they are written.
  await doctor.applyOnboardingRemediation("enable-tmux", { ...base, env: env(), profile: "local" } as any);
  expect(await readFile(envFile, "utf8")).toContain("TMUX_BACKEND=1");
});

test(
  "a named pipe at the settings path refuses at once with settings_unreadable, and the next attempt on a regular file is not held up (round 6)",
  async () => {
    clearInheritedDoctorEnv();
    const { envFile, doctor, base, env } = await writeAttempts(".deckterm-fifo-", STRICT_FILE);
    const fifo = join(base.cwd, "pipe.env");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    let waited = false;
    const late = (ms: number) => Bun.sleep(ms).then(() => ((waited = true), "still waiting"));
    try {
      const refused: any = await Promise.race([
        doctor
          .applyOnboardingProfile({ ...base, envFile: fifo, env: env(), profile: "local" } as any)
          .catch((err: unknown) => err),
        late(2000),
      ]);
      expect(refused).toBeInstanceOf(doctor.OnboardingApplyRefusedError);
      expect(refused.reason).toBe("settings_unreadable");
      expect(refused.message).toBe(
        `Not applied: DeckTerm could not read its settings file ${fifo} (not a regular file), so it wrote nothing; make the file readable for the user DeckTerm runs as, then try again.`,
      );
      const next = await Promise.race([
        doctor.applyOnboardingProfile({ ...base, env: env(), profile: "cloudflare-access" } as any),
        late(2000),
      ]);
      expect(next).not.toBe("still waiting");
      expect(await readFile(envFile, "utf8")).toContain("DECKTERM_PUBLISH_MODE=cloudflare-access");
    } finally {
      // A read that waits on the pipe (the code before this fix) is let go by
      // opening the pipe for writing, so the test run can end.
      if (waited) Bun.spawnSync(["timeout", "3", "sh", "-c", 'while :; do : > "$1"; done', "sh", fifo]);
    }
  },
  15_000,
);

test("an existing tmux namespace key is never rewritten, also when it is blank: Apply and the tmux fix keep it, and with no key the fix writes the derived one (round 6)", async () => {
  clearInheritedDoctorEnv();
  const blank = await applyFixture(".deckterm-ns-blank-", "PORT=4173\nTMUX_SESSION_NAMESPACE=\n");
  const applied = await blank.apply("local");
  const text = await readFile(blank.envFile, "utf8");
  expect(text.split("\n")).toContain("TMUX_SESSION_NAMESPACE=");
  expect(text).not.toContain("TMUX_SESSION_NAMESPACE=p4173");
  expect(applied.applied).not.toContain("TMUX_SESSION_NAMESPACE");

  const tmuxOff = "PORT=4173\nHOST=127.0.0.1\nDECKTERM_PUBLISH_MODE=local\nCF_ACCESS_REQUIRED=0\nTMUX_BACKEND=0\n";
  const keep = await remediateFixture(".deckterm-ns-fix-", tmuxOff + "TMUX_SESSION_NAMESPACE=live\n");
  const kept = await keep.remediate("enable-tmux", { profile: "local" });
  expect(kept.applied).toEqual(["TMUX_BACKEND"]);
  expect(await readFile(keep.envFile, "utf8")).toContain("TMUX_SESSION_NAMESPACE=live");

  const none = await remediateFixture(".deckterm-ns-fix-none-", tmuxOff);
  await none.remediate("enable-tmux", { profile: "local" });
  expect(await readFile(none.envFile, "utf8")).toContain("TMUX_SESSION_NAMESPACE=p4173");
});

test("a write that turns the tmux backend on while the running server has it off asks tmux first: too old refuses and writes nothing, supported writes, and nothing is asked otherwise (round 6)", async () => {
  clearInheritedDoctorEnv();
  const tmuxOff = fileOf("PORT=4174", "HOST=127.0.0.1", "DECKTERM_PUBLISH_MODE=local", "CF_ACCESS_REQUIRED=0", "TMUX_BACKEND=0");
  let asked = 0;
  const tmuxSays = (output: string) => ({
    gatherTmuxFacts: async () => {
      asked++;
      return { client: { status: "answered" as const, output }, server: null };
    },
  });

  const old = await writeAttempts(".deckterm-tmux-old-", tmuxOff);
  const refused: any = await old.doctor
    .applyOnboardingProfile({ ...old.base, env: old.env(), profile: "local" } as any, tmuxSays("tmux 2.9"))
    .catch((err: unknown) => err);
  expect(refused.reason).toBe("startup_check_failed");
  expect(refused.message).toStartWith('Not applied: with the profile "');
  expect(refused.message).toContain("DeckTerm would refuse to start, so nothing was written. PATH: ");
  const refusedFix: any = await old.doctor
    .applyOnboardingRemediation("enable-tmux", { ...old.base, env: old.env(), profile: "local" } as any, tmuxSays("tmux 2.9"))
    .catch((err: unknown) => err);
  expect(refusedFix.reason).toBe("startup_check_failed");
  expect(await readFile(old.envFile, "utf8")).toBe(tmuxOff);
  expect(asked).toBe(2);

  const good = await writeAttempts(".deckterm-tmux-good-", tmuxOff);
  await good.doctor.applyOnboardingProfile({ ...good.base, env: good.env(), profile: "local" } as any, tmuxSays("tmux 3.8"));
  expect(await readFile(good.envFile, "utf8")).toContain("TMUX_BACKEND=1");
  expect(asked).toBe(3);

  // The running server already has the backend on: nothing is asked.
  const on = await writeAttempts(".deckterm-tmux-on-", tmuxOff);
  await on.doctor.applyOnboardingProfile(
    { ...on.base, env: on.env({ TMUX_BACKEND: "1" }), profile: "local" } as any,
    tmuxSays("tmux 2.9"),
  );
  expect(await readFile(on.envFile, "utf8")).toContain("TMUX_BACKEND=1");
  // The backend stays off after the write: nothing is asked.
  const off = await writeAttempts(".deckterm-tmux-off-", tmuxOff);
  await off.doctor.applyOnboardingRemediation(
    "allowed-file-roots",
    { ...off.base, env: off.env(), profile: "local" } as any,
    tmuxSays("tmux 2.9"),
  );
  expect(await readFile(off.envFile, "utf8")).toContain("TMUX_BACKEND=0");
  expect(asked).toBe(3);
});
