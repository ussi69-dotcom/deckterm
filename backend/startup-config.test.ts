import { describe, expect, test } from "bun:test";
import {
  INSTANCE_NAME_MAX_CHARS,
  isLoopbackBindHost,
  readInstanceName,
  shownHost,
  PUBLISH_MODES,
  SIGN_IN_SOURCES,
  StartupConfigError,
  formatStartupProblems,
  validateStartupConfig,
} from "./startup-config";
import { isLegacyBootstrapBypassAllowed } from "./services/foundation-authorization";

// Pure validator: every case passes its own env object, so nothing here reads
// process.env, the repository .env or any state folder.
const LOOPBACK = { host: "127.0.0.1", port: 4291 };
const AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const COMPLETE_ACCESS = {
  DECKTERM_PUBLISH_MODE: "cloudflare-access",
  CF_ACCESS_REQUIRED: "1",
  CF_ACCESS_TEAM_NAME: "example-team",
  CF_ACCESS_AUD: AUD,
  TRUSTED_ORIGINS: "https://deckterm.example.test",
};

function errors(env: Record<string, string>, opts = LOOPBACK) {
  return validateStartupConfig(env, opts).filter((p) => p.level === "error");
}
function warnings(env: Record<string, string>, opts = LOOPBACK) {
  return validateStartupConfig(env, opts).filter((p) => p.level === "warning");
}

describe("validateStartupConfig", () => {
  test("CF_ACCESS_REQUIRED=1 alone reports all three missing settings at once", () => {
    const found = errors({ CF_ACCESS_REQUIRED: "1" });
    expect(found.map((p) => p.key).sort()).toEqual([
      "CF_ACCESS_AUD",
      "CF_ACCESS_TEAM_NAME",
      "TRUSTED_ORIGINS",
    ]);
    for (const p of found) {
      expect(p.problem.length).toBeGreaterThan(0);
      expect(p.fix.length).toBeGreaterThan(0);
    }
  });

  test("a misspelt publish mode is an unknown mode that lists the valid ones", () => {
    const found = errors({
      ...COMPLETE_ACCESS,
      DECKTERM_PUBLISH_MODE: "cloudflare-acess",
    });
    const unknown = found.find((p) => p.key === "DECKTERM_PUBLISH_MODE");
    expect(unknown).toBeDefined();
    expect(unknown!.problem.toLowerCase()).toContain("unknown publish mode");
    expect(unknown!.problem).toContain("cloudflare-acess");
    for (const mode of [
      "local",
      "cloudflare-access",
      "cloudflare-tunnel",
      "nginx",
      "direct",
    ]) {
      expect(unknown!.fix).toContain(mode);
    }
  });

  test("a mode that differs only by case or spaces is unknown and names the exact spelling", () => {
    const found = errors({
      ...COMPLETE_ACCESS,
      DECKTERM_PUBLISH_MODE: "Cloudflare-Access ",
    });
    expect(found).toHaveLength(1);
    expect(found[0].key).toBe("DECKTERM_PUBLISH_MODE");
    expect(found[0].problem).toContain('exactly as "cloudflare-access"');
    // A plain typo gets no such hint.
    const typo = errors({
      ...COMPLETE_ACCESS,
      DECKTERM_PUBLISH_MODE: "cloudflare-acess",
    });
    expect(typo[0].problem).not.toContain("exactly as");
  });

  test("nginx with trusted origins and no development flags has no sign-in source", () => {
    const found = errors({
      DECKTERM_PUBLISH_MODE: "nginx",
      TRUSTED_ORIGINS: "https://deckterm.example.test",
    });
    expect(found).toHaveLength(1);
    expect(found[0].problem.toLowerCase()).toContain("no sign-in source");
    expect(`${found[0].problem} ${found[0].fix}`).toContain("cloudflare-access");
  });

  test("local mode on loopback without development flags has no sign-in source either", () => {
    const found = errors({});
    expect(found).toHaveLength(1);
    expect(found[0].problem.toLowerCase()).toContain("no sign-in source");
  });

  test("the same nginx set in development reports nothing", () => {
    expect(
      validateStartupConfig(
        {
          DECKTERM_PUBLISH_MODE: "nginx",
          TRUSTED_ORIGINS: "https://deckterm.example.test",
          DECKTERM_RUNTIME_ENV: "development",
        },
        LOOPBACK,
      ),
    ).toEqual([]);
  });

  test("a complete cloudflare-access set reports nothing", () => {
    expect(validateStartupConfig(COMPLETE_ACCESS, LOOPBACK)).toEqual([]);
  });

  test("the older mode name cloudflare is still a valid mode", () => {
    expect(
      validateStartupConfig(
        { ...COMPLETE_ACCESS, DECKTERM_PUBLISH_MODE: "cloudflare" },
        LOOPBACK,
      ),
    ).toEqual([]);
  });

  test("nginx behind Cloudflare Access (CF_ACCESS_REQUIRED=1) has a sign-in source", () => {
    expect(
      validateStartupConfig(
        { ...COMPLETE_ACCESS, DECKTERM_PUBLISH_MODE: "nginx" },
        LOOPBACK,
      ),
    ).toEqual([]);
  });

  test("cloudflare-tunnel on 0.0.0.0 without the trust override keeps the existing refusal", () => {
    const env = {
      DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
      TRUSTED_ORIGINS: "https://deckterm.example.test",
    };
    const open = { host: "0.0.0.0", port: 4291 };
    const found = errors(env, open);
    expect(found).toHaveLength(1);
    expect(found[0].key).toBe("HOST");
    expect(found[0].problem).toContain(
      "DECKTERM_PUBLISH_MODE=cloudflare-tunnel refuses to bind non-loopback host 0.0.0.0",
    );
    expect(
      errors({ ...env, DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS: "1" }, open),
    ).toEqual([]);
    expect(errors(env, LOOPBACK)).toEqual([]);
  });

  test("DECKTERM_LEGACY_NO_BOOTSTRAP=1 outside development is a warning that grants nothing", () => {
    const env = { ...COMPLETE_ACCESS, DECKTERM_LEGACY_NO_BOOTSTRAP: "1" };
    expect(errors(env)).toEqual([]);
    const found = warnings(env);
    expect(found).toHaveLength(1);
    expect(found[0].key).toBe("DECKTERM_LEGACY_NO_BOOTSTRAP");
    expect(isLegacyBootstrapBypassAllowed(env)).toBe(false);
    // In development the bypass is honoured, so there is nothing to warn about.
    expect(
      warnings({ ...env, DECKTERM_RUNTIME_ENV: "development" }),
    ).toEqual([]);
  });

  test("a DNS name that starts with 127. is not a loopback bind", () => {
    for (const host of ["127.0.0.1", "127.1.2.3", "localhost", "::1", "[::1]"])
      expect(isLoopbackBindHost(host)).toBe(true);
    for (const host of [
      "127.edge.example.test",
      "127.0.0.256",
      "127.0.0",
      "0.0.0.0",
      "localhost.example.test",
      "",
    ])
      expect(isLoopbackBindHost(host)).toBe(false);
    // In tunnel mode such a name is refused like any public bind.
    const found = errors(
      {
        DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
        TRUSTED_ORIGINS: "https://deckterm.example.test",
      },
      { host: "127.edge.example.test", port: 4291 },
    );
    expect(found.map((p) => p.key)).toEqual(["HOST"]);
  });

  test("a team name or audience made of spaces counts as missing", () => {
    const found = errors({
      ...COMPLETE_ACCESS,
      CF_ACCESS_TEAM_NAME: "   ",
      CF_ACCESS_AUD: " ",
    });
    expect(found.map((p) => p.key).sort()).toEqual([
      "CF_ACCESS_AUD",
      "CF_ACCESS_TEAM_NAME",
    ]);
  });

  test("an audience setting that names no audience is refused, in every publish mode", () => {
    for (const mode of ["cloudflare-access", "cloudflare", "cloudflare-tunnel", "nginx", "direct", "local"]) {
      for (const value of [",", " , ", ",,,"]) {
        const found = errors({ ...COMPLETE_ACCESS, DECKTERM_PUBLISH_MODE: mode, CF_ACCESS_AUD: value });
        expect({ mode, value, keys: found.map((p) => p.key) }).toEqual({ mode, value, keys: ["CF_ACCESS_AUD"] });
        expect(found[0].problem).toContain("CF_ACCESS_AUD names no audience");
      }
    }
    // Empty entries beside a real audience do no harm, and without the check
    // the setting is not used.
    expect(errors({ ...COMPLETE_ACCESS, CF_ACCESS_AUD: ` , ${AUD},` })).toEqual([]);
    expect(
      errors({ ...COMPLETE_ACCESS, DECKTERM_PUBLISH_MODE: "cloudflare-tunnel", CF_ACCESS_REQUIRED: "0", CF_ACCESS_AUD: "," }),
    ).toEqual([]);
  });

  test("a value that does not look like a mode name is never printed", () => {
    const pasted = "sk_live_0123456789abcdef";
    const found = errors({ ...COMPLETE_ACCESS, DECKTERM_PUBLISH_MODE: pasted });
    expect(found).toHaveLength(1);
    expect(JSON.stringify(found)).not.toContain(pasted);
    expect(found[0].problem).toContain("value not shown");
    // Without a sign-in source the second message does not print it either.
    const both = errors({
      DECKTERM_PUBLISH_MODE: pasted,
      TRUSTED_ORIGINS: "https://deckterm.example.test",
    });
    expect(both).toHaveLength(2);
    expect(JSON.stringify(both)).not.toContain(pasted);
  });

  test("an invalid TRUSTED_ORIGINS entry is reported in the list, not thrown", () => {
    const found = errors({
      ...COMPLETE_ACCESS,
      TRUSTED_ORIGINS: "https://deckterm.example.test/path",
    });
    expect(found).toHaveLength(1);
    expect(found[0].key).toBe("TRUSTED_ORIGINS");
  });
});

describe("company sign-in (OIDC) in the sign-in source table", () => {
  test("DECKTERM_OIDC_REQUIRED=1 is a sign-in source; its own refusals live in oidc-config", () => {
    expect(SIGN_IN_SOURCES.map((s) => s.id)).toContain("oidc");
    const env = {
      DECKTERM_PUBLISH_MODE: "nginx",
      TRUSTED_ORIGINS: "https://deckterm.example.test",
    };
    // Without it nginx has no sign-in source; with it the table finds one.
    expect(errors(env).map((p) => p.problem.toLowerCase().includes("no sign-in source"))).toEqual([true]);
    expect(errors({ ...env, DECKTERM_OIDC_REQUIRED: "1" })).toEqual([]);
    // Only the value 1 switches it on, and the refusal names the OIDC settings.
    const unclear = errors({ ...env, DECKTERM_OIDC_REQUIRED: "true" });
    expect(unclear).toHaveLength(1);
    expect(unclear[0].fix).toContain("DECKTERM_OIDC_REQUIRED=1");
  });
});

describe("the services of the host monitor", () => {
  const SOCKET = "/run/example/control.sock";
  const MONITOR = "DECKTERM_HOST_MONITOR";
  const SERVICES = "DECKTERM_HOST_SERVICES";
  const PLACE = "DECKTERM_HOST_SERVICES_SOCKET";
  const DEVELOPMENT = { DECKTERM_RUNTIME_ENV: "development" };
  /** What is refused of the host monitor's settings, the socket's place among them. */
  const refused = (env: Record<string, string>) =>
    errors({ ...DEVELOPMENT, ...env }).filter(({ key }) => key.startsWith("DECKTERM_HOST_"));
  const noAuto = (word: string) => ({
    level: "error" as const,
    key: SERVICES,
    problem: `DECKTERM_HOST_SERVICES is ${word}, but DECKTERM_HOST_MONITOR is not auto: real services need the monitor that counts what is read and that the host can pause.`,
    fix: "Set DECKTERM_HOST_MONITOR to auto, or DECKTERM_HOST_SERVICES to off.",
  });
  const noPlace = (word: string) => ({
    level: "error" as const,
    key: PLACE,
    problem: `DECKTERM_HOST_SERVICES is ${word}, but DECKTERM_HOST_SERVICES_SOCKET names no socket: there is nobody to ask.`,
    fix: "Write the path that the host's operator gave, or set DECKTERM_HOST_SERVICES to off.",
  });

  test("settings that fit together are no problem", () => {
    const fine: Record<string, string>[] = [
      {},
      { [SERVICES]: "off" },
      { [PLACE]: SOCKET },
      { [MONITOR]: "auto", [SERVICES]: "off", [PLACE]: SOCKET },
      { [MONITOR]: "synthetic", [SERVICES]: "example" },
      { [MONITOR]: "synthetic", [SERVICES]: "example", [PLACE]: SOCKET },
      { [MONITOR]: "auto", [SERVICES]: "preview", [PLACE]: SOCKET },
      { [MONITOR]: " auto ", [SERVICES]: " act ", [PLACE]: ` ${SOCKET} ` },
    ];
    for (const env of fine) expect([env, refused(env)]).toEqual([env, []]);
  });

  test.each(["preview", "act"])("%s without a socket, or without the monitor that reads the host, refuses the start", (word) => {
    expect(refused({ [MONITOR]: "auto", [SERVICES]: word })).toEqual([noPlace(word)]);
    expect(refused({ [MONITOR]: "auto", [SERVICES]: word, [PLACE]: "  " })).toEqual([noPlace(word)]);
    for (const monitor of ["", "off", "synthetic"]) {
      expect([monitor, refused({ [MONITOR]: monitor, [SERVICES]: word, [PLACE]: SOCKET })]).toEqual([monitor, [noAuto(word)]]);
    }
    // Both at once: whoever mends one is not sent back for the other.
    expect(refused({ [SERVICES]: word })).toEqual([noPlace(word), noAuto(word)]);
  });

  test("example services beside anything but the example cards refuse the start", () => {
    for (const monitor of ["", "off", "auto"]) {
      expect([monitor, refused({ [MONITOR]: monitor, [SERVICES]: "example" })]).toEqual([
        monitor,
        [
          {
            level: "error",
            key: SERVICES,
            problem:
              "DECKTERM_HOST_SERVICES is example, but DECKTERM_HOST_MONITOR is not synthetic: example services would stand beside real cards.",
            fix: "Set DECKTERM_HOST_MONITOR to synthetic, or remove the line.",
          },
        ],
      ]);
    }
  });

  test("a place that is longer than a socket's path can be refuses the start, counted in bytes and never shown", () => {
    const long = {
      level: "error" as const,
      key: PLACE,
      problem: "DECKTERM_HOST_SERVICES_SOCKET is longer than a socket's path can be (107 bytes).",
      fix: "Ask the host's operator for a shorter path, or remove the line to have no helper for services.",
    };
    const real = { [MONITOR]: "auto", [SERVICES]: "act" };
    expect(refused({ ...real, [PLACE]: `/${"a".repeat(106)}` })).toEqual([]);
    expect(refused({ ...real, [PLACE]: `/${"a".repeat(107)}` })).toEqual([long]);
    // By characters both would be short enough.
    expect(refused({ ...real, [PLACE]: `/${"\u00e9".repeat(53)}` })).toEqual([]);
    expect(refused({ ...real, [PLACE]: `/a${"\u00e9".repeat(53)}` })).toEqual([long]);
  });

  test("a word or a place that is refused by itself is told once", () => {
    expect(refused({ [MONITOR]: "auto", [SERVICES]: "on" }).map(({ key }) => key)).toEqual([SERVICES]);
    expect(refused({ [MONITOR]: "auto", [SERVICES]: "act", [PLACE]: "control.sock" })).toEqual([
      expect.objectContaining({ key: PLACE, problem: expect.stringContaining("(value not shown)") }),
    ]);
  });
});

describe("tables and output", () => {
  test("the sign-in source table names Cloudflare Access and the tunnel", () => {
    const ids = SIGN_IN_SOURCES.map((s) => s.id);
    expect(ids).toContain("cloudflare-access");
    expect(ids).toContain("cloudflare-tunnel");
    expect(ids).toContain("development");
  });

  test("the publish mode table holds every mode start-up accepts", () => {
    expect(Object.keys(PUBLISH_MODES).sort()).toEqual([
      "",
      "cloudflare",
      "cloudflare-access",
      "cloudflare-tunnel",
      "direct",
      "local",
      "nginx",
    ]);
  });

  test("a configuration error carries every problem as plain lines", () => {
    const problems = errors({ CF_ACCESS_REQUIRED: "1" });
    const text = formatStartupProblems(problems);
    for (const key of ["CF_ACCESS_TEAM_NAME", "CF_ACCESS_AUD", "TRUSTED_ORIGINS"])
      expect(text).toContain(key);
    const error = new StartupConfigError(problems);
    expect(error.problems).toEqual(problems);
    expect(error.message).toBe(text);
  });
});

test("a host is shown only when it is one line of host characters; the tunnel refusal never echoes anything else (review B5)", () => {
  expect(shownHost("127.0.0.1")).toBe("127.0.0.1");
  expect(shownHost("[::1]")).toBe("[::1]");
  expect(shownHost("deckterm-host.example.test")).toBe("deckterm-host.example.test");
  expect(shownHost("127.0.0.1\nAPI_TOKEN=fake-token-zz93")).toBe("(value not shown)");
  expect(shownHost("a b")).toBe("(value not shown)");
  expect(shownHost("x".repeat(256))).toBe("(value not shown)");
  const problems = validateStartupConfig(
    { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel", TRUSTED_ORIGINS: "https://deckterm.example.test" },
    { host: "127.0.0.1\nAPI_TOKEN=fake-token-zz93", port: 4291 },
  );
  expect(JSON.stringify(problems)).not.toContain("fake-token-zz93");
  expect(problems.filter((p) => p.level === "error").map((p) => p.key)).toEqual(["HOST"]);
});

// Installer plan slice 9: the tmux version, gathered by start-up's caller
// (backend/server.ts) and passed in as a fact, so the check stays pure.
describe("validateStartupConfig: the tmux version (TMUX_BACKEND=1)", () => {
  const DEV = { DECKTERM_RUNTIME_ENV: "development", TMUX_BACKEND: "1" };
  const answered = (output: string) => ({ client: { status: "answered" as const, output }, server: null });
  const withTmux = (env: Record<string, string>, tmux: Parameters<typeof validateStartupConfig>[1]["tmux"]) =>
    validateStartupConfig(env, { ...LOOPBACK, tmux });

  test("a tmux older than 3.4 is one refusal line with the version found, the minimum and the fix", () => {
    const found = withTmux(DEV, answered("tmux 3.2\n"));
    expect(found).toHaveLength(1);
    expect(found[0].level).toBe("error");
    expect(found[0].key).toBe("PATH");
    expect(found[0].problem).toContain("tmux 3.2 is older than 3.4");
    expect(found[0].fix).toContain("first on the service's PATH");
    expect(withTmux(DEV, answered("tmux 3.3a"))[0].problem).toContain("tmux 3.3a is older than 3.4");
    // 3.4, 3.8a and next-3.9 pass; tmux missing and no fact (the doctors) add
    // nothing; with TMUX_BACKEND off the version does not matter.
    for (const ok of ["tmux 3.4", "tmux 3.8a", "tmux next-3.9"]) expect(withTmux(DEV, answered(ok))).toEqual([]);
    expect(withTmux(DEV, { client: { status: "missing" }, server: null })).toEqual([]);
    expect(validateStartupConfig(DEV, LOOPBACK)).toEqual([]);
    expect(withTmux({ DECKTERM_RUNTIME_ENV: "development" }, answered("tmux 3.2"))).toEqual([]);
  });

  test("it joins the other problems: every problem at once", () => {
    const found = withTmux({ ...DEV, DECKTERM_RUNTIME_ENV: "", CF_ACCESS_REQUIRED: "1" }, answered("tmux 3.2"))
      .filter((p) => p.level === "error")
      .map((p) => p.key)
      .sort();
    expect(found).toEqual(["CF_ACCESS_AUD", "CF_ACCESS_TEAM_NAME", "PATH", "TRUSTED_ORIGINS"]);
  });

  test("unreadable output or a tmux that does not answer is a warning, never a refusal", () => {
    const garbage = withTmux(DEV, answered("tmux master"));
    expect(garbage).toHaveLength(1);
    expect(garbage[0].level).toBe("warning");
    expect(garbage[0].problem).toContain("could not be read");
    const hung = withTmux(DEV, { client: { status: "no_answer" }, server: null });
    expect(hung).toHaveLength(1);
    expect(hung[0].level).toBe("warning");
    expect(hung[0].problem).toContain("did not answer");
  });

  test("a client/server version split is a warning, not a refusal", () => {
    const found = withTmux(DEV, {
      client: { status: "answered", output: "tmux 3.8" },
      server: { status: "answered", version: "3.4" },
    });
    expect(found).toHaveLength(1);
    expect(found[0].level).toBe("warning");
    expect(found[0].problem).toContain("tmux 3.4");
    expect(found[0].problem).toContain("tmux 3.8");
    expect(
      withTmux(DEV, { client: { status: "answered", output: "tmux 3.8" }, server: { status: "unreachable" } })[0].level,
    ).toBe("warning");
    expect(
      withTmux(DEV, { client: { status: "answered", output: "tmux 3.8" }, server: { status: "answered", version: "3.8" } }),
    ).toEqual([]);
  });
});

// S12b: a tmux without get-clipboard cannot refuse a program's clipboard
// read and runs with set-clipboard external; start-up says what that costs.
describe("validateStartupConfig: a tmux that cannot refuse a clipboard read", () => {
  const DEV = { DECKTERM_RUNTIME_ENV: "development", TMUX_BACKEND: "1" };
  const tmux = { client: { status: "answered" as const, output: "tmux 3.4" }, server: null };
  test("one warning (PATH) that names what is lost and the build script; nothing otherwise", () => {
    const found = validateStartupConfig(DEV, {
      ...LOOPBACK,
      tmux,
      tmuxClipboard: { status: "cannot_refuse_reads" },
    });
    expect(found).toHaveLength(1);
    expect(found[0].level).toBe("warning");
    expect(found[0].key).toBe("PATH");
    expect(found[0].problem).toContain("set-clipboard external");
    expect(found[0].problem).toContain("no longer reaches your browser");
    expect(found[0].fix).toContain("scripts/build-tmux.sh");
    for (const status of ["can_refuse_reads", "unknown"] as const) {
      expect(validateStartupConfig(DEV, { ...LOOPBACK, tmux, tmuxClipboard: { status } })).toEqual([]);
    }
    // With TMUX_BACKEND off the tmux does not matter.
    expect(
      validateStartupConfig(
        { DECKTERM_RUNTIME_ENV: "development" },
        { ...LOOPBACK, tmux, tmuxClipboard: { status: "cannot_refuse_reads" } },
      ),
    ).toEqual([]);
  });
});

describe("no-new-privileges with isolation (doctor follow-up to installer slice 9)", () => {
  const DEV_ENV = { DECKTERM_RUNTIME_ENV: "development" };
  const ISOLATED = { ...DEV_ENV, DECKTERM_OS_ISOLATION: "1" };

  test("isolation on and the flag set is one refusal that names the reason and the fix", () => {
    const found = validateStartupConfig(ISOLATED, { ...LOOPBACK, noNewPrivileges: "set" });
    expect(found).toHaveLength(1);
    expect(found[0].level).toBe("error");
    expect(found[0].key).toBe("DECKTERM_OS_ISOLATION");
    expect(found[0].problem).toContain("needs sudo to reach its root helper");
    expect(found[0].problem).toContain("runs with no-new-privileges");
    expect(found[0].fix).toContain("Remove NoNewPrivileges=yes");
    expect(found[0].fix).toContain("run without isolation");
    expect(formatStartupProblems(found)).toContain("- DECKTERM_OS_ISOLATION: ");
  });

  test("isolation on without the flag, or with it unknown or not given, adds nothing", () => {
    expect(validateStartupConfig(ISOLATED, { ...LOOPBACK, noNewPrivileges: "not_set" })).toEqual([]);
    expect(validateStartupConfig(ISOLATED, { ...LOOPBACK, noNewPrivileges: "unknown" })).toEqual([]);
    expect(validateStartupConfig(ISOLATED, { ...LOOPBACK, noNewPrivileges: null })).toEqual([]);
    expect(validateStartupConfig(ISOLATED, LOOPBACK)).toEqual([]);
  });

  test("isolation off and the flag set adds nothing at start-up", () => {
    expect(validateStartupConfig(DEV_ENV, { ...LOOPBACK, noNewPrivileges: "set" })).toEqual([]);
    expect(
      validateStartupConfig({ ...DEV_ENV, DECKTERM_OS_ISOLATION: "0" }, { ...LOOPBACK, noNewPrivileges: "set" }),
    ).toEqual([]);
  });
});

// DECKTERM_INSTANCE_NAME: the name of this instance that the toolbar and the
// browser tab title show ("dev", "OVH", "Company"), so that a command is not
// typed into the wrong server. A name that does not pass is ignored with one
// start-up warning; the warning never repeats the value, which may hold
// escape sequences or the next lines of a settings file.
describe("DECKTERM_INSTANCE_NAME", () => {
  test("unset or empty: no name and no warning, as before the setting existed", () => {
    expect(readInstanceName({})).toEqual({ name: null, problem: null });
    expect(readInstanceName({ DECKTERM_INSTANCE_NAME: "" })).toEqual({ name: null, problem: null });
    expect(warnings({ ...COMPLETE_ACCESS })).toEqual([]);
  });

  test("a short plain name is kept, trimmed", () => {
    expect(readInstanceName({ DECKTERM_INSTANCE_NAME: "dev" }).name).toBe("dev");
    expect(readInstanceName({ DECKTERM_INSTANCE_NAME: "  OVH  " }).name).toBe("OVH");
    expect(readInstanceName({ DECKTERM_INSTANCE_NAME: "Company Praha" }).name).toBe("Company Praha");
    // Characters, not bytes: 32 letters with a diacritic are still a name.
    const czech = "č".repeat(INSTANCE_NAME_MAX_CHARS);
    expect(readInstanceName({ DECKTERM_INSTANCE_NAME: czech }).name).toBe(czech);
    // Markup is only text here; the page draws the name with textContent.
    expect(readInstanceName({ DECKTERM_INSTANCE_NAME: "<b>dev</b>" }).name).toBe("<b>dev</b>");
    expect(warnings({ ...COMPLETE_ACCESS, DECKTERM_INSTANCE_NAME: "dev" })).toEqual([]);
  });

  test("too long, a control or invisible formatting character, or only spaces: ignored with one warning", () => {
    expect(INSTANCE_NAME_MAX_CHARS).toBe(32);
    const bad = [
      "x".repeat(INSTANCE_NAME_MAX_CHARS + 1),
      "dev\u001b[31mPROD",
      "dev\nOVH",
      "dev\u0007",
      "dev\u202eDVO",
      "de\u200bv",
      "   ",
    ];
    for (const value of bad) {
      const read = readInstanceName({ DECKTERM_INSTANCE_NAME: value });
      expect(read.name).toBeNull();
      expect(typeof read.problem).toBe("string");
      const found = warnings({ ...COMPLETE_ACCESS, DECKTERM_INSTANCE_NAME: value });
      expect(found).toHaveLength(1);
      expect(found[0].key).toBe("DECKTERM_INSTANCE_NAME");
      expect(found[0].fix).toContain("32");
      // A warning, never a refusal: the server starts without a name.
      expect(errors({ ...COMPLETE_ACCESS, DECKTERM_INSTANCE_NAME: value })).toEqual([]);
      // The value itself is never echoed into the journal.
      const line = found[0].problem + " " + found[0].fix;
      if (value.trim()) expect(line.includes(value)).toBe(false);
      expect(/[\u0000-\u001f\u007f\u202e\u200b]/.test(line)).toBe(false);
    }
  });

  // Review of the night's work, finding 9: characters drawn as nothing that
  // are not formatting marks (U+034F, a Hangul filler, a variation
  // selector, a tag character) are refused too, so "pr\u034Fod" cannot pass
  // for "prod".
  test("a character drawn as nothing makes the name ignored, with one warning", () => {
    for (const value of ["pr\u034Fod", "pro\u115Fd", "prod\uFE0F", "prod\u{E0041}"]) {
      const read = readInstanceName({ DECKTERM_INSTANCE_NAME: value });
      expect({ value, name: read.name }).toEqual({ value, name: null });
      expect(typeof read.problem).toBe("string");
      expect(read.problem!.includes(value)).toBe(false);
    }
  });
});
