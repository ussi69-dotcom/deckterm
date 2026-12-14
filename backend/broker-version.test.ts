import { describe, expect, test } from "bun:test";
import {
  BROKER_INSTALLED_FILES,
  BROKER_REFUSAL_EXIT_STATUS,
  BrokerStartupError,
  REQUIRED_BROKER_PROTOCOL,
  brokerCheckDetailed,
  decideBrokerCompatibility,
  enforceBrokerHandshake,
  parseBrokerCheckOutput,
  type BrokerCheckReport,
} from "./services/broker-client";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  brokerVersionDoctorCheck,
  grantedRootsReachedThroughLink,
  linkedRootDoctorCheck,
} from "./onboarding-doctor";

/**
 * Broker version handshake (isolation plan slice I2, audit M13). The server
 * asks the installed launch broker which protocol it speaks and refuses to
 * start under isolation when that is outside its range. These cases are
 * pure: no broker, no sudo, no foundation state.
 */

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const SAME: Record<string, string> = {
  "deckterm-broker": HASH_A,
  "deckterm-capture": HASH_B,
  "deckterm-fs-helper": HASH_C,
};

function report(
  protocol: number,
  compatibleFrom: number,
  files: Record<string, string | null> | null = SAME,
): BrokerCheckReport {
  return { protocol, compatibleFrom, namespace: "deckterm", files };
}

describe("decideBrokerCompatibility", () => {
  test("broker {protocol 2, from 1} with a server needing 2 starts", () => {
    expect(decideBrokerCompatibility(report(2, 1), 2, SAME)).toEqual({
      decision: "start",
    });
  });

  test("broker {1, 1} refuses broker_too_old", () => {
    expect(decideBrokerCompatibility(report(1, 1), 2, SAME)).toEqual({
      decision: "refuse",
      reason: "broker_too_old",
    });
  });

  test("broker {3, 3} refuses broker_too_new", () => {
    expect(decideBrokerCompatibility(report(3, 3), 2, SAME)).toEqual({
      decision: "refuse",
      reason: "broker_too_new",
    });
  });

  test("the range is inclusive at both ends", () => {
    expect(decideBrokerCompatibility(report(2, 2), 2, SAME).decision).toBe(
      "start",
    );
    expect(decideBrokerCompatibility(report(3, 2), 2, SAME).decision).toBe(
      "start",
    );
  });

  test("different hashes with a compatible protocol start with a warning", () => {
    const theirs = { ...SAME, "deckterm-capture": HASH_A };
    expect(decideBrokerCompatibility(report(2, 1, theirs), 2, SAME)).toEqual({
      decision: "start_warn",
      reason: "files_differ",
      differing: ["deckterm-capture"],
    });
  });

  test("a file either side could not hash counts as different", () => {
    const theirs = { ...SAME, "deckterm-fs-helper": null };
    const ours = { ...SAME, "deckterm-broker": null };
    expect(decideBrokerCompatibility(report(2, 1, theirs), 2, ours)).toEqual({
      decision: "start_warn",
      reason: "files_differ",
      differing: ["deckterm-broker", "deckterm-fs-helper"],
    });
  });

  test("a file missing from the broker's list counts as different", () => {
    const theirs: Record<string, string> = { ...SAME };
    delete theirs["deckterm-capture"];
    expect(
      decideBrokerCompatibility(report(2, 1, theirs), 2, SAME),
    ).toMatchObject({ decision: "start_warn", differing: ["deckterm-capture"] });
  });

  test("the protocol is decided before the files", () => {
    const theirs = { ...SAME, "deckterm-broker": HASH_C };
    expect(decideBrokerCompatibility(report(1, 1, theirs), 2, SAME)).toEqual({
      decision: "refuse",
      reason: "broker_too_old",
    });
  });

  test("the helper's own refusals end with the status the server looks for", () => {
    // The server takes the helper's refusal lines for the helper's only with
    // this exit status. If the helper's die ever ends with another status, a
    // refused folder would be answered with a bare 500 instead of its sentence.
    const helper = readFileSync(
      join(import.meta.dir, "..", "scripts", "broker", "deckterm-broker"),
      "utf8",
    );
    expect(BROKER_REFUSAL_EXIT_STATUS).toBe(71);
    expect(helper).toContain("def die(reason, code=" + BROKER_REFUSAL_EXIT_STATUS + "):");
  });

  test("a newer root helper still serves every older release", () => {
    // Three sentences an administrator reads hold only while this constant
    // stays 1: scripts/upgrade.sh says after a stopped upgrade that a newer
    // kept release's helper "is not the reason", scripts/rollback.sh says
    // after a rollback that "nothing is needed", and scripts/install.ts says
    // "Nothing to do" on a server whose helper is a newer kept release's
    // copy. A helper that stops serving an old protocol makes a too-new
    // helper a start refusal of an older release. Whoever raises
    // COMPATIBLE_FROM rewrites those three sentences and the guide's
    // sections 1.4, 4 and 5 in the same change.
    const helper = readFileSync(
      join(import.meta.dir, "..", "scripts", "broker", "deckterm-broker"),
      "utf8",
    );
    expect(helper).toMatch(/^COMPATIBLE_FROM = 1$/m);
  });

  test("from slice I7 on the server requires protocol 3", () => {
    expect(REQUIRED_BROKER_PROTOCOL).toBe(3);
    expect([...BROKER_INSTALLED_FILES]).toEqual([
      "deckterm-broker",
      "deckterm-capture",
      "deckterm-fs-helper",
    ]);
  });
});

describe("parseBrokerCheckOutput", () => {
  test("plain ok output (an older broker) reads as protocol 1", () => {
    const parsed = parseBrokerCheckOutput("ok\n");
    expect(parsed).toEqual({
      protocol: 1,
      compatibleFrom: 1,
      namespace: null,
      files: null,
    });
    expect(
      decideBrokerCompatibility(parsed!, REQUIRED_BROKER_PROTOCOL, SAME),
    ).toEqual({ decision: "refuse", reason: "broker_too_old" });
  });

  test("check --json output is read field by field", () => {
    const out = JSON.stringify({
      ok: true,
      protocol: 2,
      compatible_from: 1,
      namespace: "deckterm",
      files: { ...SAME, "deckterm-capture": null },
    });
    expect(parseBrokerCheckOutput(out + "\n")).toEqual({
      protocol: 2,
      compatibleFrom: 1,
      namespace: "deckterm",
      files: { ...SAME, "deckterm-capture": null },
    });
  });

  test("anything else is not a usable answer", () => {
    for (const out of [
      "",
      "ok ok",
      "OK",
      "{}",
      "[]",
      "null",
      JSON.stringify({ ok: false, protocol: 2, compatible_from: 1 }),
      JSON.stringify({ ok: true, protocol: "2", compatible_from: 1 }),
      JSON.stringify({ ok: true, protocol: 2 }),
      JSON.stringify({ ok: true, protocol: 0, compatible_from: 0 }),
      JSON.stringify({ ok: true, protocol: 2.5, compatible_from: 1 }),
    ]) {
      expect(parseBrokerCheckOutput(out)).toBeNull();
    }
  });

  test("a hash that is not 64 hex characters is dropped to null", () => {
    const out = JSON.stringify({
      ok: true,
      protocol: 2,
      compatible_from: 1,
      files: { "deckterm-broker": "not-a-hash", "deckterm-capture": HASH_B },
    });
    expect(parseBrokerCheckOutput(out)?.files).toEqual({
      "deckterm-broker": null,
      "deckterm-capture": HASH_B,
    });
  });
});

describe("brokerCheckDetailed", () => {
  type Call = string[];
  function runner(answers: Record<string, { code: number; stdout: string }>) {
    const calls: Call[] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      return answers[args.join(" ")] ?? { code: 1, stdout: "" };
    };
    return { calls, run };
  }

  test("asks check --json first and reads its answer", async () => {
    const r = runner({
      "check --json": {
        code: 0,
        stdout: JSON.stringify({ ok: true, protocol: 2, compatible_from: 1, files: SAME }),
      },
    });
    const out = await brokerCheckDetailed({}, r.run);
    expect(r.calls).toEqual([["check", "--json"]]);
    expect(out?.protocol).toBe(2);
  });

  test("an older broker refuses --json and answers plain check with ok: protocol 1", async () => {
    const r = runner({
      "check --json": { code: 2, stdout: "" },
      check: { code: 0, stdout: "ok\n" },
    });
    const out = await brokerCheckDetailed({}, r.run);
    expect(r.calls).toEqual([["check", "--json"], ["check"]]);
    expect(out).toEqual({ protocol: 1, compatibleFrom: 1, namespace: null, files: null });
  });

  test("a failing broker is no answer at all", async () => {
    const r = runner({
      "check --json": { code: 1, stdout: "" },
      check: { code: 1, stdout: "" },
    });
    expect(await brokerCheckDetailed({}, r.run)).toBeNull();
  });

  test("plain check that exits 0 without exactly ok is no answer", async () => {
    const r = runner({
      "check --json": { code: 2, stdout: "" },
      check: { code: 0, stdout: "fine\n" },
    });
    expect(await brokerCheckDetailed({}, r.run)).toBeNull();
  });

  test("check --json that exits 0 with unreadable output is no answer", async () => {
    const r = runner({
      "check --json": { code: 0, stdout: "garbage" },
      check: { code: 0, stdout: "ok\n" },
    });
    expect(await brokerCheckDetailed({}, r.run)).toBeNull();
  });
});

describe("enforceBrokerHandshake (start-up under isolation)", () => {
  function deps(answer: BrokerCheckReport | null) {
    const audits: Array<{ decision: string; reason: string; data: Record<string, unknown> }> = [];
    const warnings: string[] = [];
    return {
      audits,
      warnings,
      deps: {
        check: async () => answer,
        releaseFiles: async () => SAME,
        audit: (row: { decision: "allow" | "deny"; reason: string; data: Record<string, unknown> }) => {
          audits.push(row);
        },
        warn: (line: string) => warnings.push(line),
        brokerPath: "/usr/local/lib/deckterm/deckterm-broker",
        required: 2,
      },
    };
  }

  test("a failed check returns null and writes nothing (the caller keeps its own refusal)", async () => {
    const d = deps(null);
    expect(await enforceBrokerHandshake(d.deps)).toBeNull();
    expect(d.audits).toEqual([]);
    expect(d.warnings).toEqual([]);
  });

  test("a matching broker starts silently", async () => {
    const d = deps(report(2, 1));
    const out = await enforceBrokerHandshake(d.deps);
    expect(out?.compatibility).toEqual({ decision: "start" });
    expect(d.audits).toEqual([]);
    expect(d.warnings).toEqual([]);
  });

  test("broker_too_old: audit deny, then a plain refusal naming the installer", async () => {
    const d = deps(parseBrokerCheckOutput("ok")!);
    let caught: unknown = null;
    try {
      await enforceBrokerHandshake(d.deps);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BrokerStartupError);
    const err = caught as BrokerStartupError;
    expect(err.reason).toBe("broker_too_old");
    expect(err.message.split("\n")[0]).toStartWith("DeckTerm did not start:");
    expect(err.message).toContain("broker_too_old");
    expect(err.message).toContain("protocol 1");
    expect(err.message).toContain("protocol 2");
    expect(err.message).toContain("scripts/broker/install-broker.sh");
    expect(err.message).toContain("as root");
    expect(err.message).toContain("/usr/local/lib/deckterm/deckterm-broker");
    expect(d.audits).toEqual([
      {
        decision: "deny",
        reason: "broker_too_old",
        data: { protocol: 1, compatibleFrom: 1, required: 2 },
      },
    ]);
  });

  test("broker_too_new: audit deny and a plain refusal", async () => {
    const d = deps(report(3, 3));
    await expect(enforceBrokerHandshake(d.deps)).rejects.toThrow(
      /broker_too_new[\s\S]*install-broker\.sh/,
    );
    expect(d.audits.map((a) => [a.decision, a.reason])).toEqual([
      ["deny", "broker_too_new"],
    ]);
  });

  test("files differ with a fitting protocol: one warning line, audit allow files_differ, start", async () => {
    const d = deps(report(2, 1, { ...SAME, "deckterm-fs-helper": HASH_A }));
    const out = await enforceBrokerHandshake(d.deps);
    expect(out?.compatibility).toEqual({
      decision: "start_warn",
      reason: "files_differ",
      differing: ["deckterm-fs-helper"],
    });
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]).toStartWith("[broker] warning:");
    expect(d.warnings[0]).toContain("deckterm-fs-helper");
    expect(d.warnings[0]).toContain("scripts/broker/install-broker.sh");
    expect(d.audits).toEqual([
      {
        decision: "allow",
        reason: "files_differ",
        data: {
          protocol: 2,
          compatibleFrom: 1,
          required: 2,
          differing: ["deckterm-fs-helper"],
        },
      },
    ]);
  });

  test("an audit write that fails never turns a refusal into a start", async () => {
    const d = deps(report(1, 1));
    d.deps.audit = () => {
      throw new Error("database is locked");
    };
    await expect(enforceBrokerHandshake(d.deps)).rejects.toBeInstanceOf(
      BrokerStartupError,
    );
    expect(d.warnings.join("\n")).toContain("database is locked");
  });
});

describe("doctor line", () => {
  test("isolation off: no line", () => {
    expect(brokerVersionDoctorCheck(false, null)).toBeNull();
  });

  test("isolation on, matching broker: ok", () => {
    const line = brokerVersionDoctorCheck(true, {
      report: report(2, 1),
      required: 2,
      compatibility: { decision: "start" },
    });
    expect(line?.id).toBe("broker-version");
    expect(line?.status).toBe("ok");
    expect(line?.message).toContain("protocol 2");
  });

  test("isolation on, files differ: warning naming the files and the installer", () => {
    const line = brokerVersionDoctorCheck(true, {
      report: report(2, 1),
      required: 2,
      compatibility: {
        decision: "start_warn",
        reason: "files_differ",
        differing: ["deckterm-capture"],
      },
    });
    expect(line?.status).toBe("warning");
    expect(line?.message).toContain("deckterm-capture");
    expect(line?.message).toContain("scripts/broker/install-broker.sh");
  });

  test("isolation on but the start-up check was skipped (CI, test, preflight): warning", () => {
    const line = brokerVersionDoctorCheck(true, null);
    expect(line?.id).toBe("broker-version");
    expect(line?.status).toBe("warning");
  });
});

/**
 * Isolation plan slice I14 (design 5.13): a granted folder whose own path
 * goes through a symbolic link works for file operations only with this
 * release's root helper (the broker hands the file helper its resolution of
 * the folder). The doctor names a linked granted folder while the installed
 * root helper is not this release's copy, from what start-up found; it never
 * calls the broker itself.
 */
describe("doctor line: a granted folder reached through a link", () => {
  const differ = (...differing: string[]) => ({
    report: report(3, 1),
    required: 3,
    compatibility: {
      decision: "start_warn" as const,
      reason: "files_differ" as const,
      differing,
    },
  });

  test("names the folder, the old file and the installer when the file helper is not this release's", () => {
    const line = linkedRootDoctorCheck(true, differ("deckterm-fs-helper"), [
      "/home/someone/work",
    ]);
    expect(line?.id).toBe("linked-root-helper");
    expect(line?.status).toBe("warning");
    expect(line?.message).toContain("/home/someone/work");
    expect(line?.message).toContain("symbolic link");
    expect(line?.message).toContain("deckterm-fs-helper");
    expect(line?.message).toContain("scripts/broker/install-broker.sh");
  });

  test("the broker itself not being this release's copy counts too; many folders are shortened", () => {
    const line = linkedRootDoctorCheck(true, differ("deckterm-broker"), [
      "/a/1",
      "/a/2",
      "/a/3",
      "/a/4",
      "/a/5",
    ]);
    expect(line?.status).toBe("warning");
    expect(line?.message).toContain("deckterm-broker");
    expect(line?.message).toContain("/a/3");
    expect(line?.message).not.toContain("/a/4");
    expect(line?.message).toContain("2 more");
  });

  test("no line when nothing is wrong or nothing is known", () => {
    const folders = ["/home/someone/work"];
    expect(linkedRootDoctorCheck(false, differ("deckterm-fs-helper"), folders)).toBeNull();
    expect(linkedRootDoctorCheck(true, null, folders)).toBeNull();
    expect(linkedRootDoctorCheck(true, differ("deckterm-fs-helper"), [])).toBeNull();
    expect(
      linkedRootDoctorCheck(
        true,
        { report: report(3, 1), required: 3, compatibility: { decision: "start" } },
        folders,
      ),
    ).toBeNull();
    // Only the capture helper differs: file operations do not use it.
    expect(linkedRootDoctorCheck(true, differ("deckterm-capture"), folders)).toBeNull();
  });

  test("finds a link on a granted folder's own path, and only there", () => {
    const base = mkdtempSync(join(tmpdir(), "deckterm-linked-root-"));
    try {
      mkdirSync(join(base, "data", "home", "person", "work"), { recursive: true });
      symlinkSync(join(base, "data", "home"), join(base, "home"));
      mkdirSync(join(base, "data", "plain"), { recursive: true });
      // A link INSIDE a granted folder is not on its own path.
      symlinkSync(join(base, "data", "home"), join(base, "data", "plain", "inside"));
      const linked = join(base, "home", "person", "work");
      const direct = join(base, "data", "home", "person", "work");
      const plain = join(base, "data", "plain");
      const missing = join(base, "no-such-folder", "work");
      expect(grantedRootsReachedThroughLink([linked, direct, plain, missing])).toEqual([
        linked,
      ]);
      // The folder itself being a link counts.
      symlinkSync(direct, join(base, "work-link"));
      expect(grantedRootsReachedThroughLink([join(base, "work-link")])).toEqual([
        join(base, "work-link"),
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("doctor line: a granted folder reached through a link (fix round 1)", () => {
  test("says the installed files differ, not that they are older, and gives the advice for a link another account could change", () => {
    const line = linkedRootDoctorCheck(
      true,
      {
        report: report(3, 1),
        required: 3,
        compatibility: {
          decision: "start_warn",
          reason: "files_differ",
          differing: ["deckterm-fs-helper"],
        },
      },
      ["/home/someone/work"],
    );
    expect(line?.message).toContain("differ from this release's copy");
    expect(line?.message).not.toMatch(/\bolder\b/);
    expect(line?.message).toContain("cwd_link_untrusted");
    expect(line?.message).toContain("grant the folder by its real path");
  });
});
