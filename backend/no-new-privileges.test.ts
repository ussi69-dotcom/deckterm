import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NO_NEW_PRIVILEGES_NOTE,
  parseNoNewPrivs,
  readNoNewPrivs,
  NO_NEW_PRIVILEGES_RUNNING_SERVICE,
  cgroupNamesUnit,
  readProcessCgroup,
  readProcessNoNewPrivs,
  unitNoNewPrivileges,
} from "./no-new-privileges";
import { noNewPrivilegesDoctorCheck } from "./onboarding-doctor";

const STATUS = (flag: string) =>
  ["Name:\tbun", "Umask:\t0022", "State:\tS (sleeping)", `NoNewPrivs:\t${flag}`, "Seccomp:\t0", ""].join("\n");

describe("parseNoNewPrivs", () => {
  test("reads the NoNewPrivs: line of /proc/<pid>/status", () => {
    expect(parseNoNewPrivs(STATUS("1"))).toBe("set");
    expect(parseNoNewPrivs(STATUS("0"))).toBe("not_set");
  });

  test("a missing or odd line is unknown", () => {
    expect(parseNoNewPrivs("Name:\tbun\nSeccomp:\t0\n")).toBe("unknown");
    expect(parseNoNewPrivs(STATUS("yes"))).toBe("unknown");
    expect(parseNoNewPrivs(STATUS("10"))).toBe("unknown");
    expect(parseNoNewPrivs("")).toBe("unknown");
    expect(parseNoNewPrivs("XNoNewPrivs:\t1\n")).toBe("unknown");
  });

  test("an unreadable status file is unknown; a readable one is read", () => {
    const dir = mkdtempSync(join(tmpdir(), "dk-nnp-"));
    try {
      expect(readNoNewPrivs(join(dir, "missing"))).toBe("unknown");
      writeFileSync(join(dir, "status"), STATUS("1"));
      expect(readNoNewPrivs(join(dir, "status"))).toBe("set");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(["set", "not_set", "unknown"]).toContain(readNoNewPrivs());
  });

  test("a unit's NoNewPrivileges= property: yes, no, anything else unknown", () => {
    expect(unitNoNewPrivileges("yes")).toBe("set");
    expect(unitNoNewPrivileges("no")).toBe("not_set");
    expect(unitNoNewPrivileges("")).toBe("unknown");
    expect(unitNoNewPrivileges(null)).toBe("unknown");
  });
});

describe("the Setup panel's check (noNewPrivilegesDoctorCheck)", () => {
  test("isolation on and the flag set is a failed check with the start-up sentence", () => {
    const check = noNewPrivilegesDoctorCheck(true, "set");
    expect(check?.status).toBe("failed");
    expect(check?.message).toMatch(/^DECKTERM_OS_ISOLATION: .*needs sudo to reach its root helper.*runs with no-new-privileges/);
    expect(check?.message).toContain("Fix: Remove NoNewPrivileges=yes");
    expect(check?.raw.startsWith("FAILED: ")).toBe(true);
  });

  test("isolation off and the flag set is one note that terminals cannot use sudo", () => {
    const check = noNewPrivilegesDoctorCheck(false, "set");
    expect(check?.status).toBe("ok");
    expect(check?.message).toBe(NO_NEW_PRIVILEGES_NOTE);
    expect(check?.message).toContain("sudo and other setuid programs");
  });

  test("without the flag, or when it is unknown, there is no line", () => {
    for (const isolation of [true, false]) {
      expect(noNewPrivilegesDoctorCheck(isolation, "not_set")).toBeNull();
      expect(noNewPrivilegesDoctorCheck(isolation, "unknown")).toBeNull();
    }
  });
});

describe("readProcessNoNewPrivs (the isolation switch reads the running service's flag)", () => {
  test("no main process (0, absent) is unknown and reads nothing", () => {
    expect(readProcessNoNewPrivs(0)).toBe("unknown");
    expect(readProcessNoNewPrivs(null)).toBe("unknown");
    expect(readProcessNoNewPrivs(-1)).toBe("unknown");
  });

  test("a running process's own flag, as its status file says", () => {
    expect(readProcessNoNewPrivs(process.pid)).toBe(readNoNewPrivs("/proc/self/status"));
  });
});

describe("the running service's unit, from its cgroup (round 4)", () => {
  const line = "0::/user.slice/user-1001.slice/user@1001.service/app.slice/deckterm.service\n";

  test("a path segment that is exactly the unit's name puts the process in it", () => {
    expect(cgroupNamesUnit(line, "deckterm.service")).toBe(true);
    expect(cgroupNamesUnit(line, "deckterm")).toBe(false);
    expect(cgroupNamesUnit(line.replace("deckterm.service", "other.service"), "deckterm.service")).toBe(false);
    expect(cgroupNamesUnit("", "deckterm.service")).toBe(false);
  });

  test("the reader: no pid is null; this process's own file is read", () => {
    expect(readProcessCgroup(0)).toBeNull();
    expect(typeof readProcessCgroup(process.pid)).toBe("string");
  });

  test("the running-flag fix says what to do when the setting was already removed", () => {
    expect(NO_NEW_PRIVILEGES_RUNNING_SERVICE.fix).toContain("restart DeckTerm with isolation still off");
  });
});
