import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BROKER_INSTALLED_FILES,
  REQUIRED_BROKER_PROTOCOL,
  decideBrokerCompatibility,
  parseBrokerCheckOutput,
} from "./services/broker-client";

/**
 * The broker's side of the version handshake (isolation plan slice I2, audit
 * M13): `check --json` reports the protocol, the oldest protocol it still
 * serves and a sha256 of each installed file, while plain `check` still prints
 * exactly `ok` for older server code. The broker is loaded with Python's
 * SourceFileLoader (no root, no sudo); the root-only steps of `main` (config
 * read, packaging and registry checks, fd closing) are replaced by stand-ins,
 * and SELF_PATH points into a temporary folder that holds the "installed"
 * files.
 */
const BROKER = resolve(import.meta.dir, "../scripts/broker/deckterm-broker");

const DRIVER = String.raw`
import importlib.machinery, io, json, os, sys

b = importlib.machinery.SourceFileLoader("deckterm_broker", sys.argv[1]).load_module()
lib = sys.argv[2]
work = sys.argv[3]
b.SELF_PATH = os.path.join(lib, "deckterm-broker")
cfg = {
    "namespace": "deckterm-test",
    "service_uid": 1000,
    "systemd_run_path": "/bin/sh",
    "systemctl_path": "/bin/sh",
    "log_path": os.path.join(work, "broker.log"),
}


def fake_load_config():
    b._CONFIG = cfg
    return cfg


b.load_config = fake_load_config
b.assert_packaging = lambda: None
b.sanitize_process = lambda: None
b._registry_ready = lambda c: os.path.join(work, "registry")


def run(argv):
    out = io.StringIO()
    err = io.StringIO()
    old_out, old_err = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    code = None
    try:
        code = b.main(argv)
    except SystemExit as exc:
        code = exc.code
    finally:
        sys.stdout, sys.stderr = old_out, old_err
    return {"code": code, "stdout": out.getvalue(), "stderr": err.getvalue()}


print(json.dumps({
    "plain": run(["check"]),
    "json": run(["check", "--json"]),
    "protocol": getattr(b, "PROTOCOL", None),
    "compatible_from": getattr(b, "COMPATIBLE_FROM", None),
}))
`;

type Run = { code: number | null; stdout: string; stderr: string };
type DriverOut = {
  plain: Run;
  json: Run;
  protocol: number | null;
  compatible_from: number | null;
};

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A temporary "installed" folder; `files` maps a name to its content. */
function installedFolder(files: Record<string, string>): {
  root: string;
  lib: string;
} {
  const root = mkdtempSync(join(tmpdir(), "dk-brokerver-"));
  roots.push(root);
  const lib = join(root, "lib");
  mkdirSync(lib);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(lib, name), content);
  }
  return { root, lib };
}

function runDriver(
  lib: string,
  root: string,
  env: Record<string, string> = {},
  cwd = root,
): DriverOut {
  const proc = Bun.spawnSync(["python3", "-c", DRIVER, BROKER, lib, root], {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = new TextDecoder().decode(proc.stdout);
  try {
    return JSON.parse(out) as DriverOut;
  } catch {
    throw new Error(
      `driver failed: ${new TextDecoder().decode(proc.stderr)} :: ${out}`,
    );
  }
}

const CONTENT: Record<string, string> = {
  "deckterm-broker": "#!/usr/bin/python3\n# broker stand-in\n",
  "deckterm-capture": "#!/usr/bin/python3\n# capture stand-in\n",
  "deckterm-fs-helper": "#!/usr/bin/python3\n# fs helper stand-in\n",
};

describe("broker check --json", () => {
  test("plain check still prints exactly ok", () => {
    const { root, lib } = installedFolder(CONTENT);
    const out = runDriver(lib, root);
    expect(out.plain.code).toBe(0);
    expect(out.plain.stdout).toBe("ok\n");
  });

  test("check --json has exactly the handshake keys", () => {
    const { root, lib } = installedFolder(CONTENT);
    const out = runDriver(lib, root);
    expect(out.json.code).toBe(0);
    expect(out.json.stdout.endsWith("\n")).toBe(true);
    expect(out.json.stdout.trim().split("\n")).toHaveLength(1);
    const body = JSON.parse(out.json.stdout);
    expect(Object.keys(body).sort()).toEqual([
      "compatible_from",
      "files",
      "namespace",
      "ok",
      "protocol",
    ]);
    expect(body.ok).toBe(true);
    expect(body.protocol).toBe(2);
    expect(body.compatible_from).toBe(1);
    expect(body.protocol).toBe(out.protocol);
    expect(body.compatible_from).toBe(out.compatible_from);
    expect(body.namespace).toBe("deckterm-test");
    expect(Object.keys(body.files).sort()).toEqual([...BROKER_INSTALLED_FILES]);
  });

  test("the hashes match the files written to the temporary folder", () => {
    const { root, lib } = installedFolder(CONTENT);
    const body = JSON.parse(runDriver(lib, root).json.stdout);
    for (const name of BROKER_INSTALLED_FILES) {
      expect(body.files[name]).toBe(sha256(CONTENT[name]!));
    }
  });

  test("broker.json and other files in the folder are not hashed", () => {
    const { root, lib } = installedFolder({
      ...CONTENT,
      "broker.json": "{}",
      "deckterm-extra": "x",
    });
    const body = JSON.parse(runDriver(lib, root).json.stdout);
    expect(Object.keys(body.files).sort()).toEqual([...BROKER_INSTALLED_FILES]);
  });

  test("a missing file, a symbolic link and a fifo are reported as null, never followed or opened", () => {
    const { root, lib } = installedFolder({
      "deckterm-broker": CONTENT["deckterm-broker"]!,
    });
    // A link out of the broker's folder to a readable file elsewhere.
    const outside = join(root, "outside");
    writeFileSync(outside, CONTENT["deckterm-capture"]!);
    symlinkSync(outside, join(lib, "deckterm-capture"));
    // A fifo would block a plain open for reading; it must not hang the check.
    const mk = Bun.spawnSync(["mkfifo", join(lib, "deckterm-fs-helper")]);
    expect(mk.exitCode).toBe(0);
    const out = runDriver(lib, root);
    expect(out.json.code).toBe(0);
    const body = JSON.parse(out.json.stdout);
    expect(body.files).toEqual({
      "deckterm-broker": sha256(CONTENT["deckterm-broker"]!),
      "deckterm-capture": null,
      "deckterm-fs-helper": null,
    });
  });

  test("the output does not depend on the calling user's environment or folder", () => {
    const { root, lib } = installedFolder(CONTENT);
    const elsewhere = mkdtempSync(join(tmpdir(), "dk-brokerver-cwd-"));
    roots.push(elsewhere);
    const a = runDriver(lib, root, { HOME: "/nonexistent-a", USER: "a" }, root);
    const b = runDriver(
      lib,
      root,
      { HOME: "/nonexistent-b", USER: "b", LOGNAME: "b" },
      elsewhere,
    );
    expect(a.json.code).toBe(0);
    expect(a.json.stdout).toBe(b.json.stdout);
    expect(a.plain.stdout).toBe(b.plain.stdout);
  });

  test("check takes only the --json flag: an extra argument is refused", () => {
    const { root, lib } = installedFolder(CONTENT);
    expect(runDriver(lib, root).json.code).toBe(0);
    const proc = Bun.spawnSync(
      [
        "python3",
        "-c",
        DRIVER.replace(
          '"json": run(["check", "--json"]),',
          '"json": run(["check", "--json", "/etc/shadow"]),',
        ),
        BROKER,
        lib,
        root,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const body = JSON.parse(new TextDecoder().decode(proc.stdout)) as DriverOut;
    expect(body.json.code).not.toBe(0);
    expect(body.json.stdout).toBe("");
  });

  test("the repository's broker satisfies the repository's server, with matching files", () => {
    const real: Record<string, string> = {};
    for (const name of BROKER_INSTALLED_FILES) {
      real[name] = readFileSync(
        resolve(import.meta.dir, "../scripts/broker", name),
        "utf8",
      );
    }
    const { root, lib } = installedFolder(real);
    const parsed = parseBrokerCheckOutput(runDriver(lib, root).json.stdout);
    expect(parsed).not.toBeNull();
    const ours: Record<string, string> = {};
    for (const name of BROKER_INSTALLED_FILES) ours[name] = sha256(real[name]!);
    expect(
      decideBrokerCompatibility(parsed!, REQUIRED_BROKER_PROTOCOL, ours),
    ).toEqual({ decision: "start" });
  });
});
