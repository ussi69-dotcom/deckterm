import { afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  createTaskRunner,
  defaultRunCommand,
  detectVerificationCommands,
  slugifyTaskTitle,
} from "./task-runner";
import { makeHostileGitRepo } from "./test-support/hostile-git-repo";

const tempDirs: string[] = [];

async function createTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "deckterm-task-runner-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

test("slugifyTaskTitle produces stable branch-safe slugs", () => {
  expect(slugifyTaskTitle("Add Worker/Judge MVP!")).toBe(
    "add-worker-judge-mvp",
  );
  expect(slugifyTaskTitle("   ")).toBe("task");
});

test("detectVerificationCommands prefers bun package scripts in priority order", async () => {
  const projectRoot = await createTempDir();
  await writeFile(
    join(projectRoot, "package.json"),
    JSON.stringify({
      scripts: {
        build: "vite build",
        "test:unit": "bun test",
        lint: "eslint .",
      },
    }),
  );
  await writeFile(join(projectRoot, "bun.lock"), "");

  expect(await detectVerificationCommands(projectRoot)).toEqual([
    { id: "test-unit", label: "test:unit", command: "bun run test:unit" },
    { id: "lint", label: "lint", command: "bun run lint" },
    { id: "build", label: "build", command: "bun run build" },
  ]);
});

test("detectVerificationCommands falls back to npm for generic package projects", async () => {
  const projectRoot = await createTempDir();
  await writeFile(
    join(projectRoot, "package.json"),
    JSON.stringify({
      scripts: {
        test: "vitest",
      },
    }),
  );

  expect(await detectVerificationCommands(projectRoot)).toEqual([
    { id: "test", label: "test", command: "npm run test" },
  ]);
});

test("createTask writes task metadata and control files under state dir", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });

  const task = await runner.createTask(
    {
      title: "Fix mobile shell",
      description: "Stabilize mobile task workspace.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "claude",
      useWorktree: false,
      checks: [{ label: "unit", command: "bun run test:unit" }],
    },
    { ownerId: "user-1" },
  );

  expect(task.status).toBe("ready");
  expect(task.workingDirectory).toBe(projectRoot);
  expect(task.controlFiles.taskFile).toEndWith("/TASK.md");
  expect(await readFile(task.controlFiles.taskFile, "utf8")).toContain(
    "Fix mobile shell",
  );
  expect(await readFile(task.controlFiles.checksFile, "utf8")).toContain(
    "bun run test:unit",
  );
  expect(await runner.listTasks("user-1")).toHaveLength(1);
});

test("createTask rejects project roots outside allowed filesystem roots", async () => {
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async () => null,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });

  await expect(
    runner.createTask(
      {
        title: "Unsafe",
        description: "Nope",
        projectRoot: "/etc",
        workerProvider: "codex",
        judgeProvider: "codex",
        useWorktree: false,
      },
      { ownerId: "user-1" },
    ),
  ).rejects.toMatchObject({ status: 403 });
});

test("createTask rejects providers outside the configured allow-list", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    allowedProviders: ["codex"],
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });

  await expect(
    runner.createTask(
      {
        title: "Provider check",
        description: "Reject disabled providers.",
        projectRoot,
        workerProvider: "claude",
        judgeProvider: "codex",
        useWorktree: false,
      },
      { ownerId: "user-1" },
    ),
  ).rejects.toMatchObject({ status: 400 });
});

test("createTask rejects explicit unknown or registry-disabled provider ids", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });

  // Unknown id: no silent fallback — the registry rejects it server-side.
  await expect(
    runner.createTask(
      {
        title: "Unknown provider",
        description: "Reject unknown ids.",
        projectRoot,
        workerProvider: "gpt5" as never,
        useWorktree: false,
      },
      { ownerId: "user-1" },
    ),
  ).rejects.toMatchObject({ status: 400 });

  // Disabled registry harness (data-only): rejected the same way.
  await expect(
    runner.createTask(
      {
        title: "Disabled provider",
        description: "Reject disabled harnesses.",
        projectRoot,
        judgeProvider: "opencode" as never,
        useWorktree: false,
      },
      { ownerId: "user-1" },
    ),
  ).rejects.toMatchObject({ status: 400 });
});

test("createTask can isolate work in a generated git worktree", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const calls: { cwd: string; args: string[] }[] = [];
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async ({ cwd, args }) => {
      calls.push({ cwd, args });
      if (args.join(" ") === "git rev-parse --show-toplevel") {
        return { exitCode: 0, stdout: `${projectRoot}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  const task = await runner.createTask(
    {
      title: "Agent Loop",
      description: "Use isolated branch.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: true,
    },
    { ownerId: "user-1" },
  );

  expect(task.useWorktree).toBe(true);
  expect(task.branchName).toStartWith("deckterm/task/agent-loop-");
  expect(task.workingDirectory).toContain("/worktrees/");
  expect(task.workingDirectory).toContain("/agent-loop-");
  expect(
    calls.some((call) => call.args[0] === "git" && call.args[1] === "worktree"),
  ).toBe(true);
});

test("createTask links node_modules into the worktree when the repo has dependencies", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  await mkdir(join(projectRoot, "node_modules"));
  const calls: { cwd: string; args: string[] }[] = [];
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async ({ cwd, args }) => {
      calls.push({ cwd, args });
      if (args.join(" ") === "git rev-parse --show-toplevel") {
        return { exitCode: 0, stdout: `${projectRoot}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  const task = await runner.createTask(
    {
      title: "Needs deps",
      description: "Worktree should reuse node_modules.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: true,
    },
    { ownerId: "user-1" },
  );

  expect(
    calls.some(
      (call) =>
        call.args[0] === "ln" &&
        call.args.includes(join(projectRoot, "node_modules")) &&
        call.args.includes(join(task.workingDirectory, "node_modules")),
    ),
  ).toBe(true);
});

test("createTask skips node_modules link when the repo has no dependencies", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const calls: { cwd: string; args: string[] }[] = [];
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async ({ cwd, args }) => {
      calls.push({ cwd, args });
      if (args.join(" ") === "git rev-parse --show-toplevel") {
        return { exitCode: 0, stdout: `${projectRoot}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  await runner.createTask(
    {
      title: "No deps",
      description: "Nothing to link.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: true,
    },
    { ownerId: "user-1" },
  );

  expect(calls.some((call) => call.args[0] === "ln")).toBe(false);
});

test("handleTerminalExit advances a stuck worker-running task to needs-user", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });

  const task = await runner.createTask(
    {
      title: "Worker exit",
      description: "Sync status when worker terminal ends.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: false,
    },
    { ownerId: "user-1" },
  );
  await runner.markWorkerStarted(task.id, { ownerId: "user-1" }, "term-worker");

  const updated = await runner.handleTerminalExit("user-1", "term-worker");

  expect(updated?.status).toBe("needs-user");
  expect(await readFile(task.controlFiles.roundsFile, "utf8")).toContain(
    "worker-exited",
  );
  const reloaded = await runner.getTask(task.id, { ownerId: "user-1" });
  expect(reloaded.status).toBe("needs-user");
});

test("handleTerminalExit advances a stuck judge-running task to needs-user", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });

  const task = await runner.createTask(
    {
      title: "Judge exit",
      description: "Sync status when judge terminal ends.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: false,
    },
    { ownerId: "user-1" },
  );
  await runner.markJudgeStarted(task.id, { ownerId: "user-1" }, "term-judge");

  const updated = await runner.handleTerminalExit("user-1", "term-judge");

  expect(updated?.status).toBe("needs-user");
});

test("handleTerminalExit ignores terminals not bound to a running task", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });

  const task = await runner.createTask(
    {
      title: "Unrelated exit",
      description: "Other terminals must not move task status.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: false,
    },
    { ownerId: "user-1" },
  );
  await runner.markWorkerStarted(task.id, { ownerId: "user-1" }, "term-worker");

  const updated = await runner.handleTerminalExit("user-1", "some-other-term");

  expect(updated).toBeNull();
  const reloaded = await runner.getTask(task.id, { ownerId: "user-1" });
  expect(reloaded.status).toBe("worker-running");
});

test("deleteTask removes the git worktree before deleting task metadata", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const calls: { cwd: string; args: string[] }[] = [];
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async ({ cwd, args }) => {
      calls.push({ cwd, args });
      if (args.join(" ") === "git rev-parse --show-toplevel") {
        return { exitCode: 0, stdout: `${projectRoot}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  const task = await runner.createTask(
    {
      title: "Delete isolated task",
      description: "Remove worktree with metadata.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: true,
    },
    { ownerId: "user-1" },
  );

  // The fake git creates no folder; the task's own worktree must exist to
  // be removed.
  await mkdir(task.workingDirectory, { recursive: true });
  const worktree = await realpath(task.workingDirectory);
  await runner.deleteTask(task.id, { ownerId: "user-1" });

  expect(
    calls.some(
      (call) =>
        call.cwd === projectRoot &&
        call.args.join(" ") === `git worktree remove --force ${worktree}`,
    ),
  ).toBe(true);
  await expect(
    runner.getTask(task.id, { ownerId: "user-1" }),
  ).rejects.toMatchObject({
    status: 404,
  });
});

test("runChecks records command output and moves successful tasks to needs-judge", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async ({ args }) => ({
      exitCode: 0,
      stdout: `ran ${args.join(" ")}`,
      stderr: "",
    }),
  });

  const task = await runner.createTask(
    {
      title: "Check me",
      description: "Run checks.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: false,
      checks: [{ label: "unit", command: "bun run test:unit" }],
    },
    { ownerId: "user-1" },
  );

  const checked = await runner.runChecks(task.id, { ownerId: "user-1" });

  expect(checked.status).toBe("needs-judge");
  expect(checked.lastCheckRun?.success).toBe(true);
  expect(checked.lastCheckRun?.results[0]?.stdout).toContain(
    "bun run test:unit",
  );
  expect(await readFile(task.controlFiles.roundsFile, "utf8")).toContain(
    "checks",
  );
});

test("getTask includes persisted round history after checks run", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async () => ({
      exitCode: 0,
      stdout: "unit ok",
      stderr: "",
    }),
  });

  const task = await runner.createTask(
    {
      title: "Rounds",
      description: "Expose history.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: false,
      checks: [{ label: "unit", command: "bun run test:unit" }],
    },
    { ownerId: "user-1" },
  );
  await runner.runChecks(task.id, { ownerId: "user-1" });

  const loaded = await runner.getTask(task.id, { ownerId: "user-1" });

  expect(loaded.rounds?.map((round) => round.type)).toEqual([
    "created",
    "checks",
  ]);
  expect(loaded.rounds?.[1]?.success).toBe(true);
});

test("createTask defaults both providers to claude when unspecified", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });

  const task = await runner.createTask(
    {
      title: "Default provider check",
      description: "No provider specified.",
      projectRoot,
      useWorktree: false,
    },
    { ownerId: "user-1" },
  );

  // Decision 2026-06-10: default provider is claude (codex has no credits);
  // still overridable per task via workerProvider/judgeProvider.
  expect(task.workerProvider).toBe("claude");
  expect(task.judgeProvider).toBe("claude");
});

// Round 3 (audit 2026-12-11): the route authorizes a folder, then the runner
// runs commands. A record changed in between must not redirect them, so the
// runner takes the verified folder and refuses a record that disagrees.
test("runChecks and buildJudgePrompt refuse a verified folder that differs from the record, and run nothing", async () => {
  const projectRoot = await realpath(await createTempDir());
  const elsewhere = await realpath(await createTempDir());
  const stateDir = await createTempDir();
  const calls: string[] = [];
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async ({ cwd, args }) => {
      calls.push(`${cwd}: ${args.join(" ")}`);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const task = await runner.createTask(
    {
      title: "Verified folder",
      description: "Run checks only where authorized.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: false,
      checks: [{ label: "unit", command: "touch marker" }],
    },
    { ownerId: "user-1" },
  );
  calls.length = 0;

  await expect(
    runner.runChecks(task.id, { ownerId: "user-1" }, elsewhere),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    runner.buildJudgePrompt(task.id, { ownerId: "user-1" }, elsewhere),
  ).rejects.toMatchObject({ status: 409 });
  expect(calls).toEqual([]);
  expect((await runner.getTask(task.id, { ownerId: "user-1" })).status).toBe(
    "ready",
  );

  const checked = await runner.runChecks(
    task.id,
    { ownerId: "user-1" },
    projectRoot,
  );
  expect(checked.status).toBe("needs-judge");
  expect(calls).toEqual([`${projectRoot}: bash -lc touch marker`]);
});

// The judge's prompt reads the task's folder with git (status and diff), and
// that repository's own settings can name programs for git to start in a read.
test.skipIf(!Bun.which("git"))(
  "buildJudgePrompt starts no program that the repository of the task's folder names",
  async () => {
    const hostile = makeHostileGitRepo();
    tempDirs.push(dirname(hostile.repo));
    // Nothing of this machine's own git setup is read.
    const pinned: Record<string, string> = {
      HOME: dirname(hostile.repo),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const before = Object.keys(pinned).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, pinned);
    try {
      const calls: Array<[string, boolean]> = [];
      const runner = createTaskRunner({
        stateDir: await createTempDir(),
        resolveAllowedPath: async (value) => (value === hostile.repo ? hostile.repo : null),
        runCommand: async (input) => {
          hostile.started();
          const result = await defaultRunCommand(input);
          calls.push([input.args.includes("status") ? "status" : "diff", hostile.started()]);
          return result;
        },
      });
      const task = await runner.createTask(
        {
          title: "Judge a repository",
          description: "Read it, and start nothing.",
          projectRoot: hostile.repo,
          workerProvider: "codex",
          judgeProvider: "codex",
          useWorktree: false,
        },
        { ownerId: "user-1" },
      );
      // Another time on a tracked file: a plain status then writes the index.
      let age = 0;
      const touch = () => {
        age += 60_000;
        return utimes(join(hostile.repo, "a.txt"), new Date(), new Date(Date.now() - age));
      };
      const expectNothingStarted = async () => {
        // As it is, git does start it: the repository really asks for it.
        await touch();
        expect(hostile.probe(["status", "--porcelain", "-b"]).started).toBe(true);
        await touch();
        calls.length = 0;
        const prompt = await runner.buildJudgePrompt(task.id, { ownerId: "user-1" });
        expect(calls).toEqual([["status", false], ["diff", false]]);
        expect(prompt).toContain("## main\n M inner\n");
        expect(prompt).toMatch(/\ninner \| +2 \+-\n/);
      };

      hostile.git("config", "core.fsmonitor", hostile.program);
      await expectNothingStarted();
      hostile.git("config", "--unset", "core.fsmonitor");
      // A hook of the repository, run when the index is written.
      const hooks = join(hostile.repo, ".git", "hooks");
      await mkdir(hooks, { recursive: true });
      await symlink(hostile.program, join(hooks, "post-index-change"));
      await expectNothingStarted();
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  },
);

// The checks verify the folder before each command, not once: a folder
// swapped while an earlier command runs stops the later ones.
test("runChecks verifies the folder before each command and records the rest as not run", async () => {
  const projectRoot = await realpath(await createTempDir());
  const elsewhere = await realpath(await createTempDir());
  const stateDir = await createTempDir();
  const calls: string[] = [];
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async ({ cwd, args }) => {
      calls.push(`${cwd}: ${args.join(" ")}`);
      if (calls.length === 1) {
        // The first check swaps the task's folder for a link elsewhere.
        await rename(projectRoot, `${projectRoot}-moved`);
        await symlink(elsewhere, projectRoot);
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const task = await runner.createTask(
    {
      title: "Swap between checks",
      description: "Verify the folder before every command.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: false,
      checks: [
        { label: "swap", command: "swap" },
        { label: "second", command: "touch marker" },
        { label: "third", command: "touch other" },
      ],
    },
    { ownerId: "user-1" },
  );
  calls.length = 0;

  const checked = await runner.runChecks(
    task.id,
    { ownerId: "user-1" },
    projectRoot,
  );
  expect(calls).toEqual([`${projectRoot}: bash -lc swap`]);
  expect(checked.status).toBe("needs-user");
  expect(checked.lastCheckRun?.success).toBe(false);
  const results = checked.lastCheckRun?.results ?? [];
  expect(results.map((result) => result.exitCode)).toEqual([0, 126, 126]);
  expect(results[1]?.stderr).toBe(
    "Not run: the task's folder changed while the checks were running",
  );
  const rounds = await readFile(task.controlFiles.roundsFile, "utf8");
  expect(rounds).toContain('"success":false');
  await rm(projectRoot, { force: true });
  await rename(`${projectRoot}-moved`, projectRoot);
});

test("runChecks stops when stillAllowed refuses and records the rest as not run", async () => {
  const projectRoot = await realpath(await createTempDir());
  const stateDir = await createTempDir();
  const calls: string[] = [];
  const allowed = 2;
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async ({ args }) => {
      calls.push(args.join(" "));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const task = await runner.createTask(
    {
      title: "Withdrawn between checks",
      description: "Ask before every command.",
      projectRoot,
      workerProvider: "codex",
      judgeProvider: "codex",
      useWorktree: false,
      checks: [
        { label: "first", command: "first" },
        { label: "second", command: "second" },
        { label: "third", command: "third" },
      ],
    },
    { ownerId: "user-1" },
  );
  let asked = 0;
  const checked = await runner.runChecks(
    task.id,
    { ownerId: "user-1" },
    projectRoot,
    async () => {
      asked += 1;
      return asked < allowed;
    },
  );
  expect(calls).toEqual(["bash -lc first"]);
  expect(asked).toBe(2);
  expect(checked.status).toBe("needs-user");
  const results = checked.lastCheckRun?.results ?? [];
  expect(results.map((result) => result.exitCode)).toEqual([0, 126, 126]);
  expect(results[2]?.stderr).toBe(
    "Not run: access to this folder was withdrawn while the checks were running",
  );
});

test("deleteTask leaves nothing of the task's folder when its files vanish while it is removed", async () => {
  const projectRoot = await createTempDir();
  const stateDir = await createTempDir();
  const runner = createTaskRunner({
    stateDir,
    resolveAllowedPath: async (value) =>
      value === projectRoot ? projectRoot : null,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });

  for (let round = 0; round < 8; round++) {
    const task = await runner.createTask(
      {
        title: "Vanishing files " + round,
        description: "Something else removes files of the folder meanwhile.",
        projectRoot,
        workerProvider: "codex",
        judgeProvider: "codex",
        useWorktree: false,
      },
      { ownerId: "user-1" },
    );
    const names = Array.from({ length: 300 }, (_, index) => "note-" + index);
    await Promise.all(
      names.map((name) => writeFile(join(task.taskDir, name), "x")),
    );
    // Another writer removes the same files one by one while the delete runs.
    const other = (async () => {
      for (const name of names) {
        await unlink(join(task.taskDir, name)).catch(() => {});
      }
    })();
    await runner.deleteTask(task.id, { ownerId: "user-1" });
    const leftAfterDelete = existsSync(task.taskDir);
    await other;
    expect(leftAfterDelete).toBe(false);
  }
});
