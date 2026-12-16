import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BROKERED_PIPE_KEEP_BYTES } from "./services/brokered-tmux-backend";
import {
  parseLatestOscTitle,
  parseShellIntegrationChunk,
  parseTerminalNotifications,
} from "./telemetry";

/**
 * Isolated pipe log bound (limits S11b; design
 * docs/plans/2026-12-12-isolated-pipe-log-bound-design.md). Under per-user
 * isolation a terminal's pipe log belongs to the person, and the only writer
 * is deckterm-capture, a root-owned program that tmux runs as the person. It
 * keeps the file bounded itself: past a fixed amount on disk it frees all but
 * the newest part with a punched hole, through the descriptor it verified.
 *
 * The program is loaded from this tree with Python's SourceFileLoader, as the
 * broker tests load the broker; only its fixed capture root is pointed at a
 * temporary folder (a module variable, set by the driver below, not a seam in
 * the program). No root, no sudo, nothing installed.
 */
const CAPTURE = resolve(import.meta.dir, "../scripts/broker/deckterm-capture");
const SERVER = resolve(import.meta.dir, "server.ts");
const MiB = 1024 * 1024;
const SESSION = "deckterm-test-s11b0001";

const DRIVER = String.raw`
import errno, importlib.machinery, io, json, os, sys

b = importlib.machinery.SourceFileLoader("deckterm_capture", sys.argv[1]).load_module()
b.CAPTURE_ROOT = sys.argv[2]
mode = sys.argv[4]
calls = []
opened = []

if mode == "constants":
    print(json.dumps({
        "trimAbove": b.TRIM_ABOVE_BYTES,
        "keep": b.KEEP_BYTES,
        "checkEvery": b.CHECK_EVERY_BYTES,
    }))
    sys.exit(0)

real_fallocate = getattr(b, "_fallocate", None)
real_open = os.open


def spy_open(path, flags, *args, **kwargs):
    fd = real_open(path, flags, *args, **kwargs)
    opened.append([str(path), fd])
    return fd


os.open = spy_open

if mode in ("unsupported", "refused"):
    code = errno.EOPNOTSUPP if mode == "unsupported" else errno.EPERM

    def failing(fd, flags, offset, length):
        calls.append([fd, flags, offset, length])
        raise OSError(code, os.strerror(code))

    b._fallocate = failing
elif real_fallocate is not None:
    def counting(fd, flags, offset, length):
        calls.append([fd, flags, offset, length])
        return real_fallocate(fd, flags, offset, length)

    b._fallocate = counting

err = io.StringIO()
old = sys.stderr
sys.stderr = err
try:
    rc = b.main([sys.argv[3]])
finally:
    sys.stderr = old
print(json.dumps({"code": rc, "stderr": err.getvalue(), "calls": calls, "opened": opened}))
`;

type DriverAnswer = {
  code: number;
  stderr: string;
  calls: [number, number, number, number][];
  opened: [string, number][];
};

let root: string;
let sessionDir: string;
let log: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "s11b-"));
  // The broker makes the session folder owned by the person and not
  // world-writable; the program refuses anything else.
  sessionDir = join(root, SESSION);
  mkdirSync(sessionDir, { mode: 0o750 });
  log = join(sessionDir, "pipe.log");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runCapture(input: Uint8Array, mode = "real"): DriverAnswer {
  const proc = Bun.spawnSync(
    ["/usr/bin/python3", "-c", DRIVER, CAPTURE, root, SESSION, mode],
    { stdin: input, stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", LANG: "C" } },
  );
  const out = proc.stdout.toString();
  if (proc.exitCode !== 0) {
    throw new Error("driver failed: " + proc.stderr.toString() + out);
  }
  return JSON.parse(out) as DriverAnswer;
}

/** Output a flood would make: 16-byte numbered lines, so every offset differs. */
function flood(bytes: number, first = 0): Buffer {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes / 16; i++) {
    buf.write((first + i).toString(16).padStart(15, "0") + "\n", i * 16, "latin1");
  }
  return buf;
}

function readRange(path: string, offset: number, length: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

const allocated = (path: string) => statSync(path).blocks * 512;

describe("deckterm-capture keeps its own log bounded", () => {
  test("the numbers are the ones the design names, and the server's reader agrees", () => {
    const proc = Bun.spawnSync(
      ["/usr/bin/python3", "-c", DRIVER, CAPTURE, root, SESSION, "constants"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const constants = JSON.parse(proc.stdout.toString());
    expect(constants).toEqual({ trimAbove: 16 * MiB, keep: 8 * MiB, checkEvery: 1 * MiB });
    // The reader skips ahead past exactly the part the writer may free.
    expect(BROKERED_PIPE_KEEP_BYTES).toBe(constants.keep);
  });

  test("a flood leaves the allocated size bounded, the apparent size growing and the newest bytes intact", () => {
    const first = flood(64 * MiB);
    const a = runCapture(first);
    expect(a.code).toBe(0);
    expect(a.stderr).toBe("");
    // Apparent size: every byte written is counted, nothing was cut off.
    expect(statSync(log).size).toBe(64 * MiB);
    // On disk: at most the trim point plus one check interval and one read,
    // rounded up generously for the file system's own blocks.
    expect(allocated(log)).toBeLessThanOrEqual(18 * MiB);
    expect(a.calls.length).toBeGreaterThan(0);
    // A hole, never a truncate: the start reads as zeros, offsets are kept.
    expect(readRange(log, 0, 4096).equals(Buffer.alloc(4096))).toBe(true);
    // The newest part is exactly what was written.
    const keep = 8 * MiB;
    expect(readRange(log, 64 * MiB - keep, keep).equals(first.subarray(64 * MiB - keep))).toBe(true);

    // A second capture process on the same file (the pipe armed again)
    // appends after it and keeps it bounded too.
    const second = flood(32 * MiB, (64 * MiB) / 16);
    const b = runCapture(second);
    expect(b.code).toBe(0);
    expect(b.stderr).toBe("");
    expect(statSync(log).size).toBe(96 * MiB);
    expect(allocated(log)).toBeLessThanOrEqual(18 * MiB);
    expect(readRange(log, 96 * MiB - keep, keep).equals(second.subarray(32 * MiB - keep))).toBe(true);
  }, 60_000);

  test("it punches only through the descriptor it opened and checked, never by path", () => {
    const a = runCapture(flood(40 * MiB));
    expect(a.code).toBe(0);
    // Two opens by name: the session folder, then pipe.log relative to it.
    expect(a.opened.map(([name]) => name)).toEqual([join(root, SESSION), "pipe.log"]);
    const logFd = a.opened[1]![1];
    expect(a.calls.length).toBeGreaterThan(0);
    for (const [fd, flags, offset, length] of a.calls) {
      expect(fd).toBe(logFd);
      // FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, whole 4 KiB blocks.
      expect(flags).toBe(0x02 | 0x01);
      expect(offset % 4096).toBe(0);
      expect((offset + length) % 4096).toBe(0);
    }
  }, 60_000);

  test("a file system without hole punching costs one message, and every byte is still copied", () => {
    const input = flood(40 * MiB);
    const a = runCapture(input, "unsupported");
    expect(a.code).toBe(0);
    expect(a.calls.length).toBe(1);
    const lines = a.stderr.split("\n").filter(Boolean);
    expect(lines.length).toBe(1);
    expect(lines[0]).toStartWith("deckterm-capture: ");
    expect(statSync(log).size).toBe(40 * MiB);
    expect(readFileSync(log).equals(input)).toBe(true);
  }, 60_000);

  test("a refused punch (for example an append-only file) costs one message and is tried again later", () => {
    const input = flood(40 * MiB);
    const a = runCapture(input, "refused");
    expect(a.code).toBe(0);
    expect(a.calls.length).toBeGreaterThan(1);
    expect(a.stderr.split("\n").filter(Boolean).length).toBe(1);
    expect(readFileSync(log).equals(input)).toBe(true);
  }, 60_000);

  test("a small log is never touched", () => {
    const input = flood(4 * MiB);
    const a = runCapture(input);
    expect(a.code).toBe(0);
    expect(a.calls.length).toBe(0);
    expect(readFileSync(log).equals(input)).toBe(true);
  });
});

// A reader of a bounded log can meet a run of NUL bytes: a punched hole
// reads as zeros. Everything the server does with a pipe chunk goes through
// these three parsers (processShellIntegrationChunk in server.ts); each must
// take a long NUL run without throwing, without growing its carry and
// without inventing an event, and must still see a marker after the run.
describe("a run of NUL bytes from a hole is harmless to every reader of a pipe chunk", () => {
  const zeros = "\0".repeat(1 * MiB);

  test("shell-integration markers: an open marker and a NUL run give no event and a bounded carry", () => {
    const open = parseShellIntegrationChunk("\x1b]9;9;deckterm;running;do");
    expect(open.state.carry.length).toBeGreaterThan(0);
    const after = parseShellIntegrationChunk(zeros, open.state);
    expect(after.events).toEqual([]);
    expect(after.state.carry.length).toBeLessThanOrEqual(8192);
    const next = parseShellIntegrationChunk(
      zeros + "\x1b]9;9;deckterm;running;done;0\x07",
      after.state,
    );
    expect(next.events).toEqual([{ type: "running-done", exitCode: 0 }]);
    expect(next.state.carry).toBe("");
  });

  test("notifications: an open escape and a NUL run give no event and a bounded carry", () => {
    const open = parseTerminalNotifications("\x1b]777;notify;Build;fin");
    const after = parseTerminalNotifications(zeros, open.state);
    expect(after.events).toEqual([]);
    expect(after.state.carry.length).toBeLessThanOrEqual(8192);
    const next = parseTerminalNotifications(
      zeros + "\x1b]777;notify;Build;finished\x07",
      after.state,
    );
    expect(next.events.length).toBe(1);
    expect(next.state.carry).toBe("");
  });

  test("window titles: an open title and a NUL run give no title and a bounded carry", () => {
    const open = parseLatestOscTitle("\x1b]2;my ti");
    const after = parseLatestOscTitle(zeros, open.state);
    expect(after.title).toBeNull();
    expect(after.state.carry.length).toBeLessThanOrEqual(1024);
    const next = parseLatestOscTitle(zeros + "\x1b]2;my title\x07", after.state);
    expect(next.title).toBe("my title");
  });

  test("no pipe chunk reaches the browser: every pipe read is processed with emitOutput false", () => {
    const source = readFileSync(SERVER, "utf8");
    const pipeCalls = [...source.matchAll(/processShellIntegrationChunk\([^)]*?\{([^}]*)\}/g)]
      .map((m) => m[1]!)
      .filter((opts) => opts.includes('source: "pipe"'));
    // One place since the shared reader's cap (drainTmuxPipe): the pump, the
    // early read after output and the runtime sync all read through it.
    expect(pipeCalls.length).toBe(1);
    for (const opts of pipeCalls) expect(opts).toContain("emitOutput: false");
  });
});
