import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The step "Deploy release over SSH" of .github/workflows/deploy-main.yml runs
// only when main is deployed, so no CI run of a branch ever proves it. This
// test takes the step's script out of the workflow file as it is written and
// runs it with stand-ins for scp and ssh: the "server" is a folder of the
// test, and the release driver is a stub that succeeds or fails on request.
const workflowPath = join(import.meta.dir, "..", ".github", "workflows", "deploy-main.yml");

/** The script of one step's "run: |" block, without the block's indentation. */
function stepScript(workflow: string, stepName: string): string {
  const lines = workflow.split("\n");
  const indent = (line: string) => line.length - line.trimStart().length;
  const nameAt = lines.findIndex((line) => line.trim() === "- name: " + stepName);
  if (nameAt < 0) throw new Error('no step named "' + stepName + '"');
  let runAt = -1;
  for (let index = nameAt + 1; index < lines.length; index += 1) {
    const text = (lines[index] ?? "").trim();
    if (text.startsWith("- name:")) break;
    if (text === "run: |") {
      runAt = index;
      break;
    }
  }
  if (runAt < 0) throw new Error('the step "' + stepName + '" has no run block');
  const body: string[] = [];
  let width = -1;
  for (let index = runAt + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    if (width < 0) width = indent(line);
    if (indent(line) < width) break;
    body.push(line.slice(width));
  }
  return body.join("\n").trimEnd() + "\n";
}

type Server = {
  work: string;
  root: string;
  id: string;
  upload: string;
  otherUpload: string;
  remoteArchive: string;
  driverLog: string;
};

const made: Server[] = [];

afterEach(() => {
  for (const state of made.splice(0)) {
    try {
      const incoming = join(state.root, "incoming");
      if (existsSync(incoming)) chmodSync(incoming, 0o755);
      rmSync(state.work, { recursive: true, force: true });
    } finally {
      // The one thing a run puts outside its own folder.
      rmSync(state.remoteArchive, { recursive: true, force: true });
    }
  }
});

function executable(path: string, text: string) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

/** A runner's work folder with the release archive, and a "server" below it. */
function server(options: { driverExit: number; driverLocksIncoming?: boolean; driverBlocksArchive?: boolean }): Server {
  const work = mkdtempSync(join(tmpdir(), "dk-deploy-"));
  const root = join(work, "server");
  // A name of this run's own: the step writes the archive to /tmp on the server.
  const id = randomBytes(20).toString("hex");
  const state: Server = {
    work,
    root,
    id,
    upload: join(root, "incoming", id),
    otherUpload: join(root, "incoming", "another-release"),
    remoteArchive: "/tmp/deckterm-" + id + ".tgz",
    driverLog: join(root, "driver.log"),
  };
  made.push(state);

  const scripts = join(root, "prod", "current", "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, "release-state.ts"), "");
  writeFileSync(
    join(scripts, "deploy_release.sh"),
    [
      "#!/bin/bash",
      "{",
      '  echo "id=$1"',
      '  echo "source=$SOURCE_DIR"',
      '  echo "root=$DEPLOY_ROOT"',
      '  echo "files=$(ls "$SOURCE_DIR" | tr "\\n" " ")"',
      "} >" + JSON.stringify(state.driverLog),
      options.driverLocksIncoming ? "chmod 555 " + JSON.stringify(join(root, "incoming")) : ":",
      // A folder at the archive's name: "rm -f" cannot remove it.
      options.driverBlocksArchive
        ? "rm -f " + JSON.stringify(state.remoteArchive) + " && mkdir " + JSON.stringify(state.remoteArchive)
        : ":",
      "exit " + String(options.driverExit),
      "",
    ].join("\n"),
  );
  mkdirSync(state.otherUpload, { recursive: true });
  writeFileSync(join(state.otherUpload, "keep.txt"), "another release's upload\n");

  const source = join(work, "source");
  mkdirSync(source);
  writeFileSync(join(source, "package.json"), "{}\n");
  const packed = Bun.spawnSync(["tar", "-czf", join(work, "deckterm-" + id + ".tgz"), "-C", source, "."]);
  if (packed.exitCode !== 0) throw new Error("tar failed: " + packed.stderr.toString());

  const bin = join(work, "bin");
  mkdirSync(bin);
  // scp: the last two arguments are the file and user@host:path.
  executable(
    join(bin, "scp"),
    [
      "#!/bin/bash",
      "set -eu",
      "echo called >" + JSON.stringify(join(work, "scp.called")),
      'from=""',
      'to=""',
      "for arg; do from=$to; to=$arg; done",
      'cp -- "$from" "$(printf "%s" "$to" | cut -d: -f2-)"',
      "",
    ].join("\n"),
  );
  // ssh: runs the command it was given (its last argument) here, with the
  // script on its standard input and none of the runner's variables, as a
  // server would.
  executable(
    join(bin, "ssh"),
    [
      "#!/bin/bash",
      "set -eu",
      "for last; do :; done",
      '[ "$last" = bash ] || { echo "unexpected remote command: $last" >&2; exit 97; }',
      'exec env -i PATH="$PATH" bash',
      "",
    ].join("\n"),
  );
  return state;
}

async function deploy(state: Server, releaseId = state.id) {
  const script = join(state.work, "step.sh");
  writeFileSync(script, stepScript(readFileSync(workflowPath, "utf8"), "Deploy release over SSH"));
  // A workflow step without "shell:" runs as "bash -e <file>".
  const proc = Bun.spawn(["bash", "-e", script], {
    cwd: state.work,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: join(state.work, "bin") + ":" + (process.env.PATH ?? ""),
      HOME: state.work,
      DEPLOY_HOST: "server.example",
      DEPLOY_USER: "deploy",
      DEPLOY_PORT: "22",
      DEPLOY_ROOT: state.root,
      PROD_PORT: "4173",
      PROD_CANDIDATE_PORT: "4273",
      PROD_SERVICE: "deckterm.service",
      RELEASE_ID: releaseId,
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

test("a deploy that succeeds hands the unpacked upload to the driver and leaves neither it nor the archive behind", async () => {
  const state = server({ driverExit: 0 });
  const result = await deploy(state);
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
  expect(readFileSync(state.driverLog, "utf8").trim().split("\n")).toEqual([
    "id=" + state.id,
    "source=" + state.upload,
    "root=" + join(state.root, "prod"),
    "files=package.json",
  ]);
  expect(existsSync(join(state.work, "scp.called"))).toBe(true);
  expect(existsSync(state.upload)).toBe(false);
  expect(existsSync(state.remoteArchive)).toBe(false);
  // Neither another release's upload nor the installation is this step's to remove.
  expect(existsSync(join(state.otherUpload, "keep.txt"))).toBe(true);
  expect(existsSync(join(state.root, "prod", "current", "scripts", "deploy_release.sh"))).toBe(true);
});

test("a deploy whose driver fails fails the step with the driver's exit code and keeps the unpacked upload for a look", async () => {
  for (const driverExit of [7, 3]) {
    const state = server({ driverExit });
    const result = await deploy(state);
    expect(result.code).toBe(driverExit);
    expect(existsSync(state.driverLog)).toBe(true);
    expect(existsSync(join(state.upload, "package.json"))).toBe(true);
    expect(existsSync(join(state.otherUpload, "keep.txt"))).toBe(true);
  }
});

// An account that may write everywhere (root) cannot be stopped by a mode.
test.skipIf(process.getuid?.() === 0)("an upload that cannot be removed is told and does not fail a finished deploy", async () => {
  const state = server({ driverExit: 0, driverLocksIncoming: true });
  const result = await deploy(state);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("The release is installed. Its unpacked upload could not be removed: " + state.upload);
  // The removal was tried: the upload's content is gone, its folder could not go.
  expect(existsSync(state.upload)).toBe(true);
  expect(existsSync(join(state.upload, "package.json"))).toBe(false);
  expect(existsSync(state.remoteArchive)).toBe(false);
});

test("an archive that cannot be removed is told and does not fail a finished deploy", async () => {
  const state = server({ driverExit: 0, driverBlocksArchive: true });
  const result = await deploy(state);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("The release is installed. Its archive could not be removed: " + state.remoteArchive);
  expect(existsSync(state.upload)).toBe(false);
});

test("without a release id the step stops before it copies or removes anything", async () => {
  const state = server({ driverExit: 0 });
  const result = await deploy(state, "");
  expect(result.code).not.toBe(0);
  expect(existsSync(join(state.work, "scp.called"))).toBe(false);
  expect(existsSync(state.driverLog)).toBe(false);
  expect(existsSync(join(state.otherUpload, "keep.txt"))).toBe(true);
});
