import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  SETTINGS,
  readFileSetting,
  readFolderSetting,
  checkSetting,
  checkSettings,
  effectivePerPersonTerminalCap,
  numberSettingOrDefault,
  readChoiceSetting,
  readNumberSetting,
  type NumberSetting,
} from "./settings-check";
import { formatStartupProblems, validateStartupConfig } from "./startup-config";

// Part C of the operator-visibility work (audit of 11 December, item R2):
// every number and choice setting has bounds, and a value that cannot be
// read refuses the start with one plain line.

const repo = join(import.meta.dir, "..");
const numbers = SETTINGS.filter(
  (s): s is NumberSetting => s.kind === "integer" || s.kind === "number",
);

function minOf(setting: NumberSetting, env: Record<string, string> = {}): number {
  return typeof setting.min === "function" ? setting.min(env) : setting.min;
}

describe("each number setting's bounds", () => {
  test.each(numbers.map((s) => [s.name, s] as const))("%s", (_name, setting) => {
    const min = minOf(setting);
    const ok = (value: string) => checkSetting(setting, { [setting.name]: value });
    expect(ok(String(min))).toBeNull();
    expect(ok(String(setting.max))).toBeNull();
    expect(ok(` ${setting.max} `)).toBeNull();
    expect(ok("")).toBeNull();
    expect(ok(String(min - 1))).toContain("outside the accepted range");
    expect(ok(String(setting.max + 1))).toContain("outside the accepted range");
    expect(ok("2O")).toContain("not a");
    expect(ok("10abc")).toContain("not a");
    expect(ok("1e3")).toContain("not a");
    expect(ok("NaN")).toContain("not a");
    if (setting.kind === "integer") expect(ok("1.5")).toContain("not a whole number");
  });

  test("the tab-close grace is at least 250 ms in development and 10000 ms elsewhere", () => {
    const grace = numbers.find((s) => s.name === "DECKTERM_TAB_CLOSE_GRACE_MS")!;
    expect(checkSetting(grace, { DECKTERM_TAB_CLOSE_GRACE_MS: "300", DECKTERM_RUNTIME_ENV: "development" })).toBeNull();
    expect(checkSetting(grace, { DECKTERM_TAB_CLOSE_GRACE_MS: "300" })).toContain("10000");
  });
});

describe("switches and lists", () => {
  const switches = SETTINGS.filter((s) => s.kind === "switch");
  test.each(switches.map((s) => [s.name] as const))("%s takes 1, 0 or nothing; tolerates false, no and off; refuses the rest", (name) => {
    const setting = switches.find((s) => s.name === name)!;
    for (const value of ["1", "0", ""]) expect(checkSetting(setting, { [name]: value })).toBeNull();
    // The words that have always meant off (the server reads only 1 as on),
    // in any letter case: older settings files have them.
    for (const value of ["false", "no", "off", "FALSE", "No", "OFF"]) {
      expect([value, checkSetting(setting, { [name]: value })]).toEqual([value, null]);
    }
    // Words that read as on, but have always been read as off: refused.
    for (const value of ["true", "yes", "on", "TRUE", "Yes"]) {
      expect(checkSetting(setting, { [name]: value })).toBe(
        `${name} is "${value}": use 1; \`${value}\` has always been read as off.`,
      );
    }
    for (const value of [" 1", "2", "enabled"]) {
      expect(checkSetting(setting, { [name]: value })).toContain("has always been read as off.");
    }
  });

  test("the refusal of an on-word in the start-up check's words, with the accepted form unchanged", () => {
    expect(formatStartupProblems(checkSettings({ DECKTERM_OS_ISOLATION: "true" }))).toBe(
      [
        "DeckTerm did not start: 1 configuration problem. Fix it and start again.",
        "- DECKTERM_OS_ISOLATION: DECKTERM_OS_ISOLATION is \"true\": use 1; `true` has always been read as off. Fix: Write 1 to switch it on, or 0 (or nothing) to leave it off.",
      ].join("\n"),
    );
  });

  test("the server's own readers of every switch compare with \"1\", so false, no and off really are off", () => {
    // Every read of a switch in backend/ and scripts/ (tests aside) must be
    // followed by === "1" or !== "1". Allowed otherwise: an assignment that
    // writes a value, and start-up handing the raw CF_ACCESS_REQUIRED value
    // to this check (backend/server.ts, startupEnv).
    const names = switches.map((s) => s.name).join("|");
    const read = new RegExp(`(?:process\\.env|\\benv|values|startupEnv)\\s*(?:\\.|\\[")(${names})\\b"?\\]?`, "g");
    const offenders: string[] = [];
    let reads = 0;
    const scan = (path: string, source: string) => {
      for (const match of source.matchAll(read)) {
        reads++;
        const after = source.slice(match.index! + match[0].length, match.index! + match[0].length + 40);
        if (/^\s*[!=]==?\s*"1"/.test(after)) continue;
        if (/^\s*=\s*"/.test(after)) continue;
        if (path === "backend/server.ts" && match[0] === "process.env.CF_ACCESS_REQUIRED" && /^(\)\s*\?\s*"0"|,\s*CF_ACCESS_TEAM_NAME)/.test(after.trimStart().replace(/^\s+/, ""))) continue;
        offenders.push(`${path}: ${match[0]}${after.split("\n")[0]}`);
      }
    };
    // The scan catches a reader that treats any non-empty value as on.
    scan("synthetic.ts", "const on = Boolean(process.env.DECKTERM_OS_ISOLATION);\nif (env.TMUX_BACKEND) run();");
    expect(offenders).toHaveLength(2);
    offenders.length = 0;
    reads = 0;
    for (const path of new Bun.Glob("{backend,scripts}/**/*.ts").scanSync({ cwd: repo })) {
      if (/\.test\.ts$|test-support\/|isolation-e2e\//.test(path)) continue;
      scan(path, readFileSync(join(repo, path), "utf8"));
    }
    expect(reads).toBeGreaterThan(25);
    expect(offenders).toEqual([]);
  });

  test("DECKTERM_TASK_PROVIDERS takes codex and claude only", () => {
    const setting = SETTINGS.find((s) => s.name === "DECKTERM_TASK_PROVIDERS")!;
    expect(checkSetting(setting, { DECKTERM_TASK_PROVIDERS: "codex,claude" })).toBeNull();
    expect(checkSetting(setting, { DECKTERM_TASK_PROVIDERS: " claude " })).toBeNull();
    expect(checkSetting(setting, { DECKTERM_TASK_PROVIDERS: "codex,gpt" })).toContain('"gpt"');
    expect(checkSetting(setting, { DECKTERM_TASK_PROVIDERS: "," })).toContain("lists nothing");
  });
});

describe("the host monitor's settings", () => {
  test("DECKTERM_HOST_MONITOR takes off, auto or synthetic and nothing else", () => {
    const setting = SETTINGS.find((s) => s.name === "DECKTERM_HOST_MONITOR")!;
    for (const value of ["off", "auto", "synthetic", " auto ", ""]) {
      expect([value, checkSetting(setting, { DECKTERM_HOST_MONITOR: value })]).toEqual([value, null]);
    }
    for (const value of ["1", "0", "on", "true", "AUTO", "auto,synthetic"]) {
      expect([value, checkSetting(setting, { DECKTERM_HOST_MONITOR: value })]).toEqual([
        value,
        expect.stringContaining("which is none of off, auto, synthetic."),
      ]);
    }
  });

  test("its refusal names the setting and lists the accepted words", () => {
    expect(formatStartupProblems(checkSettings({ DECKTERM_HOST_MONITOR: "on" }))).toBe(
      [
        "DeckTerm did not start: 1 configuration problem. Fix it and start again.",
        '- DECKTERM_HOST_MONITOR: DECKTERM_HOST_MONITOR is "on", which is none of off, auto, synthetic. Fix: Write one of off, auto, synthetic, or remove the line to use the default (off).',
      ].join("\n"),
    );
  });

  test("DECKTERM_HOST_MONITOR_ENGINES takes off or auto, is off by default and never follows the monitor", () => {
    const name = "DECKTERM_HOST_MONITOR_ENGINES";
    const setting = SETTINGS.find((s) => s.name === name)!;
    for (const value of ["off", "auto", " auto ", ""]) {
      expect([value, checkSetting(setting, { [name]: value })]).toEqual([value, null]);
    }
    for (const value of ["1", "on", "true", "AUTO", "synthetic", "a-key-in-the-wrong-line"]) {
      expect([value, checkSetting(setting, { [name]: value })]).toEqual([
        value,
        expect.stringContaining("which is none of off, auto."),
      ]);
    }
    expect(readChoiceSetting({}, name)).toBe("off");
    expect(readChoiceSetting({ DECKTERM_HOST_MONITOR: "auto" }, name)).toBe("off");
    expect(readChoiceSetting({ [name]: " auto " }, name)).toBe("auto");
    expect(readChoiceSetting({ [name]: "on" }, name)).toBe("off");
  });

  test.each([
    "DECKTERM_HOST_MONITOR_GROUPS",
    "DECKTERM_HOST_MONITOR_HEALTH",
  ])("%s takes off or auto and is auto by default", (name) => {
    const setting = SETTINGS.find((s) => s.name === name)!;
    for (const value of ["off", "auto", " off ", ""]) {
      expect([value, checkSetting(setting, { [name]: value })]).toEqual([value, null]);
    }
    for (const value of ["0", "on", "false", "OFF", "synthetic"]) {
      expect([value, checkSetting(setting, { [name]: value })]).toEqual([
        value,
        expect.stringContaining("which is none of off, auto."),
      ]);
    }
    expect(readChoiceSetting({}, name)).toBe("auto");
    expect(readChoiceSetting({ [name]: " off " }, name)).toBe("off");
  });

  test("DECKTERM_HOST_MONITOR_RUN_RECORDS is an absolute path or nothing", () => {
    const name = "DECKTERM_HOST_MONITOR_RUN_RECORDS";
    for (const [value, folder] of [[undefined, null], ["", null], ["  ", null], ["/srv/example/runs", "/srv/example/runs"], [" /srv/runs ", "/srv/runs"]] as const) {
      expect([value, checkSettings({ [name]: value })]).toEqual([value, []]);
      expect([value, readFolderSetting({ [name]: value }, name)]).toEqual([value, folder]);
    }
    for (const value of ["runs", "./runs", "~/runs", "off"]) {
      expect(checkSettings({ [name]: value })).toEqual([
        { level: "error", key: name, problem: expect.stringMatching(/ is .+, which is not an absolute path\.$/), fix: expect.stringContaining("absolute path of one folder") },
      ]);
      expect(readFolderSetting({ [name]: value }, name)).toBeNull();
    }
    expect(() => readFolderSetting({}, "DECKTERM_HOST_MONITOR")).toThrow("not a checked folder setting");
  });

  test("DECKTERM_HOST_MONITOR_QUIET_FILE is the absolute path of one file or nothing, and no refusal shows the value", () => {
    const name = "DECKTERM_HOST_MONITOR_QUIET_FILE";
    for (const [value, path] of [
      [undefined, null],
      ["", null],
      ["  ", null],
      ["/quiet", "/quiet"],
      ["/run/example/quiet", "/run/example/quiet"],
      [" /run/example/quiet ", "/run/example/quiet"],
      // A dot in a name is no part of its own.
      ["/run/.example/quiet..now", "/run/.example/quiet..now"],
    ] as const) {
      expect([value, checkSettings({ [name]: value })]).toEqual([value, []]);
      expect([value, readFileSetting({ [name]: value }, name)]).toEqual([value, path]);
    }
    const refused = [
      "quiet", "./quiet", "~/quiet", "off", "/", "//", "//run/quiet", "/run//quiet", "/run/quiet/",
      "/run/./quiet", "/run/../quiet", "/run/quiet/.", "/run/quiet/..", "/..",
    ];
    for (const value of refused) {
      // Word for word, so the value stands in neither text.
      expect([value, checkSettings({ [name]: value })]).toEqual([
        value,
        [
          {
            level: "error",
            key: name,
            problem: "DECKTERM_HOST_MONITOR_QUIET_FILE is (value not shown), which is not the absolute path of one file.",
            fix: 'Write the absolute path of one file, which begins with "/" and has no "." or ".." in it, or remove the line to have no pause file.',
          },
        ],
      ]);
      expect([value, readFileSetting({ [name]: value }, name)]).toEqual([value, null]);
    }
    expect(() => readFileSetting({}, "DECKTERM_HOST_MONITOR_RUN_RECORDS")).toThrow("not a checked file setting");
    expect(() => readFolderSetting({}, name)).toThrow("not a checked folder setting");
  });

  test("DECKTERM_HOST_MONITOR_QUIET_FILE is not the file in which DeckTerm itself says whether reading is paused", () => {
    const name = "DECKTERM_HOST_MONITOR_QUIET_FILE";
    for (const env of [
      { DECKTERM_STATE_DIR: "/srv/example/state", [name]: "/srv/example/state/host-monitor-reader.json" },
      // The folder may be written in another form, and has a default.
      { DECKTERM_STATE_DIR: "/srv/example/./state/", [name]: " /srv/example/state/host-monitor-reader.json " },
      { HOME: "/home/example", [name]: "/home/example/.deckterm/host-monitor-reader.json" },
      { [name]: `${homedir()}/.deckterm/host-monitor-reader.json` },
    ]) {
      expect(checkSettings(env)).toEqual([
        {
          level: "error",
          key: name,
          problem:
            "DECKTERM_HOST_MONITOR_QUIET_FILE is (value not shown), which is the file in which DeckTerm itself says whether reading is paused.",
          fix: "Write the path of another file, which nothing else uses, or remove the line to have no pause file.",
        },
      ]);
      expect(readFileSetting(env, name)).toBeNull();
    }
    // Another file there, and one of that name in another folder.
    for (const path of ["/srv/example/state/quiet", "/run/example/host-monitor-reader.json"]) {
      const env = { DECKTERM_STATE_DIR: "/srv/example/state", [name]: path };
      expect([path, checkSettings(env), readFileSetting(env, name)]).toEqual([path, [], path]);
    }
  });

  test("DECKTERM_HOST_MONITOR_SLOT_FILE is the absolute path of one file or nothing, and no refusal shows the value", () => {
    const name = "DECKTERM_HOST_MONITOR_SLOT_FILE";
    for (const [value, path] of [
      [undefined, null],
      ["", null],
      ["  ", null],
      ["/run/example/slot", "/run/example/slot"],
      [" /run/example/slot ", "/run/example/slot"],
    ] as const) {
      expect([value, checkSettings({ [name]: value })]).toEqual([value, []]);
      expect([value, readFileSetting({ [name]: value }, name)]).toEqual([value, path]);
    }
    for (const value of ["slot", "./slot", "~/slot", "off", "/", "//run/slot", "/run//slot", "/run/slot/", "/run/../slot"]) {
      // Word for word, so the value stands in neither text.
      expect([value, checkSettings({ [name]: value })]).toEqual([
        value,
        [
          {
            level: "error",
            key: name,
            problem: "DECKTERM_HOST_MONITOR_SLOT_FILE is (value not shown), which is not the absolute path of one file.",
            fix: 'Write the absolute path of one file, which begins with "/" and has no "." or ".." in it, or remove the line to have no slot file.',
          },
        ],
      ]);
      expect([value, readFileSetting({ [name]: value }, name)]).toEqual([value, null]);
    }
  });

  test("DECKTERM_HOST_SERVICES takes off, example, preview or act, is off by default and never follows the monitor", () => {
    const name = "DECKTERM_HOST_SERVICES";
    const setting = SETTINGS.find((s) => s.name === name)!;
    for (const value of ["off", "example", "preview", "act", " act ", ""]) {
      expect([value, checkSetting(setting, { [name]: value })]).toEqual([value, null]);
    }
    for (const value of ["1", "on", "true", "auto", "synthetic", "ACT", "preview,act"]) {
      expect([value, checkSetting(setting, { [name]: value })]).toEqual([
        value,
        expect.stringContaining("which is none of off, example, preview, act."),
      ]);
      expect([value, readChoiceSetting({ [name]: value }, name)]).toEqual([value, "off"]);
    }
    expect(readChoiceSetting({}, name)).toBe("off");
    expect(readChoiceSetting({ DECKTERM_HOST_MONITOR: "auto" }, name)).toBe("off");
    expect(readChoiceSetting({ [name]: " act " }, name)).toBe("act");
  });

  test("DECKTERM_HOST_SERVICES_SOCKET is the absolute path of one file or nothing, and no refusal shows the value", () => {
    const name = "DECKTERM_HOST_SERVICES_SOCKET";
    for (const [value, path] of [
      [undefined, null],
      ["", null],
      ["  ", null],
      ["/run/example/control.sock", "/run/example/control.sock"],
      [" /run/example/control.sock ", "/run/example/control.sock"],
    ] as const) {
      expect([value, checkSettings({ [name]: value })]).toEqual([value, []]);
      expect([value, readFileSetting({ [name]: value }, name)]).toEqual([value, path]);
    }
    for (const value of [
      "control.sock", "./control.sock", "~/control.sock", "off", "/", "//run/control.sock", "/run//control.sock",
      "/run/control.sock/", "/run/./control.sock", "/run/../control.sock",
    ]) {
      // Word for word, so the value stands in neither text.
      expect([value, checkSettings({ [name]: value })]).toEqual([
        value,
        [
          {
            level: "error",
            key: name,
            problem: "DECKTERM_HOST_SERVICES_SOCKET is (value not shown), which is not the absolute path of one file.",
            fix: 'Write the absolute path of one file, which begins with "/" and has no "." or ".." in it, or remove the line to have no helper for services.',
          },
        ],
      ]);
      expect([value, readFileSetting({ [name]: value }, name)]).toEqual([value, null]);
    }
  });

  test("DECKTERM_HOST_MONITOR_INTERVAL_MS is 1000 to 60000, by default 5000", () => {
    const name = "DECKTERM_HOST_MONITOR_INTERVAL_MS";
    for (const value of ["1000", "60000"]) expect(checkSettings({ [name]: value })).toEqual([]);
    for (const value of ["999", "60001"]) {
      expect(checkSettings({ [name]: value }).map((p) => [p.level, p.key])).toEqual([["error", name]]);
    }
    expect(numberSettingOrDefault({}, name)).toBe(5000);
    expect(numberSettingOrDefault({ [name]: "1000" }, name)).toBe(1000);
  });
});

describe("the refusal line", () => {
  test("names the setting, the value's problem and the accepted form, in the start-up check's words", () => {
    const problems = checkSettings({ OPENCODE_WEB_MAX_TERMINALS: "2O" });
    expect(formatStartupProblems(problems)).toBe(
      [
        "DeckTerm did not start: 1 configuration problem. Fix it and start again.",
        '- OPENCODE_WEB_MAX_TERMINALS: OPENCODE_WEB_MAX_TERMINALS is "2O", which is not a whole number. Fix: Write a whole number from 1 to 10000, or remove the line to use the default (40).',
      ].join("\n"),
    );
  });

  test("0 that means never is said in the accepted form", () => {
    const [problem] = checkSettings({ TERMINAL_IDLE_TIMEOUT_MS: "-5" });
    expect(problem.fix).toContain("(0: never)");
  });

  test("a value that does not look like a number or a word is not echoed", () => {
    const [problem] = checkSettings({ SCROLLBACK_MAX_LINES: "abc\"; rm -rf" });
    expect(problem.problem).toContain("(value not shown)");
    expect(problem.problem).not.toContain("rm -rf");
  });

  test("every problem at once", () => {
    const problems = checkSettings({
      OPENCODE_WEB_MAX_TERMINALS: "0",
      TMUX_BACKEND: "true",
      DECKTERM_ISOLATION_PER_UID_CAP: "eight",
    });
    expect(problems.map((p) => p.key).sort()).toEqual(
      ["DECKTERM_ISOLATION_PER_UID_CAP", "OPENCODE_WEB_MAX_TERMINALS", "TMUX_BACKEND"].sort(),
    );
    expect(problems.every((p) => p.level === "error")).toBe(true);
  });

  test("the start-up check (installer and doctors run it too) refuses a refused value", () => {
    const problems = validateStartupConfig(
      { DECKTERM_RUNTIME_ENV: "development", MAX_TERMINALS_PER_USER: "1O" },
      { host: "127.0.0.1", port: 4174 },
    );
    expect(problems.filter((p) => p.level === "error").map((p) => p.key)).toEqual([
      "MAX_TERMINALS_PER_USER",
    ]);
  });
});

describe("readers never return NaN or no limit", () => {
  test("a refused value reads as the default", () => {
    expect(numberSettingOrDefault({ OPENCODE_WEB_MAX_TERMINALS: "2O" }, "OPENCODE_WEB_MAX_TERMINALS")).toBe(40);
    expect(numberSettingOrDefault({ DECKTERM_ISOLATION_GLOBAL_CAP: "x" }, "DECKTERM_ISOLATION_GLOBAL_CAP")).toBe(64);
    expect(numberSettingOrDefault({}, "SCROLLBACK_MAX_BYTES")).toBe(1024 * 1024);
  });

  test("a choice setting reads as its word, and unset, empty or refused as the default", () => {
    const read = (env: Record<string, string>) => readChoiceSetting(env, "DECKTERM_HOST_MONITOR");
    expect(read({})).toBe("off");
    expect(read({ DECKTERM_HOST_MONITOR: "" })).toBe("off");
    expect(read({ DECKTERM_HOST_MONITOR: "on" })).toBe("off");
    expect(read({ DECKTERM_HOST_MONITOR: " auto " })).toBe("auto");
    expect(read({ DECKTERM_HOST_MONITOR: "synthetic" })).toBe("synthetic");
  });

  test("reading a setting that is not a choice as one throws", () => {
    expect(() => readChoiceSetting({}, "TMUX_BACKEND")).toThrow("not a checked choice setting: TMUX_BACKEND");
    expect(() => readChoiceSetting({}, "DECKTERM_NO_SUCH_SETTING")).toThrow("not a checked choice setting");
  });

  test("dependent defaults follow the setting they depend on", () => {
    expect(numberSettingOrDefault({ OPENCODE_WEB_TERMINAL_RATE_LIMIT_MAX_REQUESTS: "7" }, "TERMINAL_RATE_LIMIT_PER_USER_MAX")).toBe(7);
    expect(numberSettingOrDefault({ TERMINAL_RATE_LIMIT_PER_USER_MAX: "5" }, "TERMINAL_RATE_LIMIT_GLOBAL_MAX")).toBe(20);
    expect(numberSettingOrDefault({ AGENT_RESPONDING_IDLE_MS: "5000" }, "CLAUDE_AGENT_RESPONDING_IDLE_MS")).toBe(5000);
  });

  test("never-settings: unset and 0 read as null (never)", () => {
    expect(readNumberSetting({}, "TERMINAL_IDLE_TIMEOUT_MS")).toBeNull();
    expect(readNumberSetting({ TERMINAL_IDLE_TIMEOUT_MS: "0" }, "TERMINAL_IDLE_TIMEOUT_MS")).toBeNull();
    expect(readNumberSetting({ DECKTERM_ORPHAN_TTL_HOURS: "1.5" }, "DECKTERM_ORPHAN_TTL_HOURS")).toBe(1.5);
  });
});

// The settings every current install uses must still pass: the example file,
// the unit templates under deploy/ and ops/, what the installer writes and
// what the release driver gives its trial start.
function keyValues(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const commented = /^\s*#/.test(raw);
    const line = raw.replace(/^\s*#\s?/, "").replace(/^Environment=/, "").trim();
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    // A commented line is an example only when it is KEY=VALUE alone, not
    // prose that mentions a setting.
    if (commented && /\s/.test(match[2].trim())) continue;
    let value = match[2].trim();
    if (/^".*"$/.test(value)) value = value.slice(1, -1);
    // Placeholders such as <home> are not values.
    if (value.includes("<")) continue;
    env[match[1]] = value;
  }
  return env;
}

describe("current installs still pass", () => {
  test(".env.example, its commented examples included", () => {
    const env = keyValues(readFileSync(join(repo, ".env.example"), "utf8"));
    expect(Object.keys(env).length).toBeGreaterThan(20);
    expect(checkSettings(env)).toEqual([]);
  });

  test("the unit templates under deploy/ and ops/", () => {
    for (const dir of ["deploy/systemd", "ops/systemd"]) {
      for (const name of readdirSync(join(repo, dir))) {
        const env = keyValues(readFileSync(join(repo, dir, name), "utf8"));
        expect([dir, name, checkSettings(env)]).toEqual([dir, name, []]);
      }
    }
  });

  test("the installer's written values and the release driver's trial start", () => {
    for (const env of [
      { PORT: "4173", HOST: "127.0.0.1", TMUX_BACKEND: "1", CF_ACCESS_REQUIRED: "1", DECKTERM_PUBLISH_MODE: "cloudflare-access" },
      { PORT: "4180", HOST: "127.0.0.1", TMUX_BACKEND: "1", CF_ACCESS_REQUIRED: "0", DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" },
      { PORT: "4273", DECKTERM_PREFLIGHT: "1", DECKTERM_RETENTION_DISABLED: "1", TMUX_BACKEND: "0" },
    ]) {
      expect(checkSettings(env)).toEqual([]);
    }
    // The installer's source writes these switch values and nothing else.
    const installer = readFileSync(join(repo, "scripts/install.ts"), "utf8");
    for (const [, key, value] of installer.matchAll(/values\.([A-Z_]+) = "([^"]*)"/g)) {
      expect([key, checkSettings({ [key]: value })]).toEqual([key, []]);
    }
  });
});

describe("a real start refuses", () => {
  test("a typo in a cap stops the start with the line, before the database is opened", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dk-set-"));
    try {
      // --no-env-file: a checkout's .env must not add settings to this start.
      const child = Bun.spawn(["bun", "--no-env-file", "run", "backend/index.ts"], {
        cwd: repo,
        env: {
          HOME: process.env.HOME,
          PATH: process.env.PATH,
          LANG: "C.UTF-8",
          // Pinned: Bun's .env auto-load must not point this child at a real
          // state folder.
          DECKTERM_STATE_DIR: join(dir, "state"),
          PORT: "0",
          HOST: "127.0.0.1",
          DECKTERM_RUNTIME_ENV: "development",
          DECKTERM_PUBLISH_MODE: "local",
          CF_ACCESS_REQUIRED: "0",
          TMUX_BACKEND: "0",
          DECKTERM_OS_ISOLATION: "0",
          DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
          OPENCODE_WEB_MAX_TERMINALS: "2O",
          TMUX_SESSION_NAMESPACE: "settingscheck",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      clearTimeout(timer);
      expect(code).toBe(1);
      expect(stderr).toContain("DeckTerm did not start: 1 configuration problem.");
      expect(stderr).toContain('- OPENCODE_WEB_MAX_TERMINALS: OPENCODE_WEB_MAX_TERMINALS is "2O", which is not a whole number.');
      expect(stderr).not.toContain("    at ");
      // Refused before the database was created.
      expect(existsSync(join(dir, "state", "deckterm.db"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

// Limits S11, part 2: one person must not be able to use up the server.
describe("terminal caps that do not fit together", () => {
  const start = (env: Record<string, string>) =>
    validateStartupConfig({ DECKTERM_RUNTIME_ENV: "development", ...env }, { host: "127.0.0.1", port: 4174 });

  test("a per-person cap above the server-wide one starts with one warning, and the smaller cap applies", () => {
    const env = { MAX_TERMINALS_PER_USER: "20", OPENCODE_WEB_MAX_TERMINALS: "10" };
    expect(checkSettings(env)).toEqual([]);
    const problems = start(env);
    expect(problems.filter((p) => p.level === "error")).toEqual([]);
    const warnings = problems.filter((p) => p.level === "warning");
    expect(warnings.map((p) => p.key)).toEqual(["MAX_TERMINALS_PER_USER"]);
    expect(warnings[0]!.problem).toContain("each person may open at most 10");
    expect(effectivePerPersonTerminalCap(env)).toBe(10);
  });

  test("against the default server-wide cap too", () => {
    expect(start({ MAX_TERMINALS_PER_USER: "50" }).map((p) => [p.level, p.key])).toEqual([["warning", "MAX_TERMINALS_PER_USER"]]);
    expect(effectivePerPersonTerminalCap({ MAX_TERMINALS_PER_USER: "50" })).toBe(numberSettingOrDefault({}, "OPENCODE_WEB_MAX_TERMINALS"));
  });

  test("equal or lower per-person caps, and unset ones, say nothing", () => {
    const envs: Record<string, string>[] = [{}, { MAX_TERMINALS_PER_USER: "10", OPENCODE_WEB_MAX_TERMINALS: "10" }, { MAX_TERMINALS_PER_USER: "2", OPENCODE_WEB_MAX_TERMINALS: "3" }];
    for (const env of envs) {
      expect(start(env)).toEqual([]);
    }
    expect(effectivePerPersonTerminalCap({ MAX_TERMINALS_PER_USER: "2", OPENCODE_WEB_MAX_TERMINALS: "3" })).toBe(2);
    expect(effectivePerPersonTerminalCap({})).toBe(10);
  });

  test("a value that is refused on its own is not also compared", () => {
    const problems = start({ MAX_TERMINALS_PER_USER: "2O", OPENCODE_WEB_MAX_TERMINALS: "1" });
    expect(problems.map((p) => [p.level, p.key])).toEqual([["error", "MAX_TERMINALS_PER_USER"]]);
  });
});
