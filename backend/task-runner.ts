import {
  access,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { hardenGitInvocation } from "./git-readonly";
import { getAgentHarness } from "./services/agent-harnesses";
import {
  RemoveTreeError,
  removeTreeUntilGone,
} from "./services/remove-tree";
import { sanitizeTerminalEnv } from "./services/terminal-env";
import { writeTaskFileAtomic } from "./task-file-io";
import {
  appendTaskMessageEvent,
  readVerdictFile,
  renderWorkerPrompt,
  sanitizeMessageBody,
  taskMessagesPath,
  workerPromptPath,
} from "./task-messages";
import {
  canSetTaskStatusManually,
  isTaskStatus,
  nextTaskStatus,
  TASK_TRANSITIONS,
  type TaskEvent,
  type TaskStatus,
} from "./task-status";

export type { TaskStatus } from "./task-status";
export type TaskProvider = "codex" | "claude";

export interface VerificationCommand {
  id?: string;
  label: string;
  command: string;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunCommandInput {
  cwd: string;
  args: string[];
  timeoutMs?: number;
  /** Added to the sanitized environment. */
  env?: Record<string, string>;
}

export interface TaskControlFiles {
  taskFile: string;
  todoFile: string;
  judgePromptFile: string;
  checksFile: string;
  roundsFile: string;
}

export interface TaskRecord {
  id: string;
  slug: string;
  title: string;
  description: string;
  projectRoot: string;
  workingDirectory: string;
  ownerId: string;
  workerProvider: TaskProvider;
  judgeProvider: TaskProvider;
  useWorktree: boolean;
  branchName: string | null;
  status: TaskStatus;
  checks: Required<VerificationCommand>[];
  controlFiles: TaskControlFiles;
  taskDir: string;
  terminalId: string | null;
  judgeTerminalId: string | null;
  // D4 verdict loop: 0-based worker round + the last round whose verdict was
  // processed (idempotency marker). Legacy records normalize to 0/null on load.
  round: number;
  processedVerdictAtRound: number | null;
  // Identifies the check run that owns "checks-running". Only that run may
  // finish the phase; absent on records written before this field existed.
  activeCheckRunId?: string | null;
  lastCheckRun: {
    startedAt: string;
    finishedAt: string;
    success: boolean;
    results: Array<Required<VerificationCommand> & CommandResult>;
  } | null;
  rounds?: TaskRound[];
  createdAt: string;
  updatedAt: string;
}

export type TaskRound = {
  type: string;
  at?: string;
  status?: TaskStatus;
  success?: boolean;
  terminalId?: string;
  results?: unknown;
};

export class TaskRunnerError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "TaskRunnerError";
    this.status = status;
  }
}

type ResolveAllowedPath = (
  path: string,
  opts?: { allowMissing?: boolean },
) => Promise<string | null>;
type RunCommand = (input: RunCommandInput) => Promise<CommandResult>;

interface TaskRunnerOptions {
  stateDir: string;
  resolveAllowedPath: ResolveAllowedPath;
  runCommand?: RunCommand;
  maxRounds?: number;
  allowedProviders?: TaskProvider[];
}

interface ActorContext {
  ownerId: string;
}

export function slugifyTaskTitle(value: string): string {
  const slug = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "task";
}

function sanitizePathSegment(value: string): string {
  return slugifyTaskTitle(value).replace(/-/g, "_");
}

function normalizeProvider(
  value: unknown,
  fallback: TaskProvider,
  allowedProviders: TaskProvider[],
): TaskProvider {
  // Missing/empty falls back to the default; an EXPLICIT id must resolve to
  // an enabled registry harness AND pass the configured allow-list (D2:
  // unknown or disabled ids are rejected server-side, never coerced).
  const provider =
    value === undefined || value === null || value === ""
      ? fallback
      : String(value);
  if (
    !getAgentHarness(provider) ||
    !allowedProviders.includes(provider as TaskProvider)
  ) {
    throw new TaskRunnerError(`Task provider is not enabled: ${provider}`, 400);
  }
  return provider as TaskProvider;
}

function normalizeChecks(
  checks: VerificationCommand[] = [],
): Required<VerificationCommand>[] {
  return checks
    .map((check) => ({
      id: slugifyTaskTitle(check.id || check.label || check.command),
      label: String(check.label || check.command || "").trim(),
      command: String(check.command || "").trim(),
    }))
    .filter((check) => check.label && check.command);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolvePackageRunner(
  projectRoot: string,
  packageJson: { packageManager?: string },
): Promise<string> {
  const manager = String(packageJson.packageManager || "").toLowerCase();
  if (
    manager.startsWith("bun@") ||
    (await pathExists(join(projectRoot, "bun.lock"))) ||
    (await pathExists(join(projectRoot, "bun.lockb")))
  ) {
    return "bun run";
  }
  if (
    manager.startsWith("pnpm@") ||
    (await pathExists(join(projectRoot, "pnpm-lock.yaml")))
  ) {
    return "pnpm run";
  }
  if (
    manager.startsWith("yarn@") ||
    (await pathExists(join(projectRoot, "yarn.lock")))
  ) {
    return "yarn run";
  }
  return "npm run";
}

export async function detectVerificationCommands(
  projectRoot: string,
): Promise<Required<VerificationCommand>[]> {
  const packageJsonPath = join(projectRoot, "package.json");
  if (!(await pathExists(packageJsonPath))) return [];

  const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
  const scripts = packageJson?.scripts || {};
  const runner = await resolvePackageRunner(projectRoot, packageJson);
  const priority = ["test:unit", "test", "lint", "build"];

  return priority
    .filter((script) => typeof scripts[script] === "string")
    .map((script) => ({
      id: slugifyTaskTitle(script),
      label: script,
      command: `${runner} ${script}`,
    }));
}

/** How long one task check may run (each check of a run, one after another). */
export const TASK_CHECK_TIMEOUT_MS = 120_000;

/**
 * Runs a task check (e.g. the project's `bun run test:unit`). That is user
 * project code, so it gets the sanitized environment, never the service's
 * secrets (terminal-env.ts). Exported for the spawn-env test.
 */
export async function defaultRunCommand({
  cwd,
  args,
  timeoutMs = TASK_CHECK_TIMEOUT_MS,
  env = {},
}: RunCommandInput): Promise<CommandResult> {
  const proc = Bun.spawn(args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...sanitizeTerminalEnv(process.env), ...env },
  });
  const timeout = setTimeout(() => proc.kill(), timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timeout);
  return { stdout, stderr, exitCode };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const tempPath = `${path}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tempPath, path);
}

async function appendJsonLine(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value)}\n`, { flag: "a" });
}

async function readJsonLines(path: string): Promise<TaskRound[]> {
  try {
    const raw = await readFile(path, "utf8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TaskRound);
  } catch {
    return [];
  }
}

function buildControlFiles(taskDir: string): TaskControlFiles {
  return {
    taskFile: join(taskDir, "TASK.md"),
    todoFile: join(taskDir, "TODO.md"),
    judgePromptFile: join(taskDir, "JUDGE_PROMPT.md"),
    checksFile: join(taskDir, "CHECKS.md"),
    roundsFile: join(taskDir, "rounds.jsonl"),
  };
}

function renderTaskFile(
  task: Pick<
    TaskRecord,
    "title" | "description" | "projectRoot" | "workingDirectory" | "checks"
  >,
): string {
  return [
    `# ${task.title}`,
    "",
    task.description,
    "",
    "## Context",
    "",
    `- Project root: ${task.projectRoot}`,
    `- Working directory: ${task.workingDirectory}`,
    "",
    "## Required Checks",
    "",
    ...(task.checks.length
      ? task.checks.map((check) => `- ${check.label}: \`${check.command}\``)
      : [
          "- No automatic checks detected. Update CHECKS.md before verification.",
        ]),
    "",
  ].join("\n");
}

function renderTodoFile(task: Pick<TaskRecord, "title">): string {
  return [
    `# TODO: ${task.title}`,
    "",
    "- [ ] Inspect the requested change",
    "- [ ] Implement the smallest complete fix",
    "- [ ] Run required checks",
    "- [ ] Summarize risks and remaining work",
    "",
  ].join("\n");
}

function renderChecksFile(checks: Required<VerificationCommand>[]): string {
  return [
    "# Checks",
    "",
    ...(checks.length
      ? checks.map((check) => `- [ ] ${check.label}: \`${check.command}\``)
      : ["- [ ] Add project-specific verification commands"]),
    "",
  ].join("\n");
}

function renderJudgePromptFile(
  task: Pick<TaskRecord, "title" | "description" | "taskDir" | "round">,
): string {
  const round =
    Number.isInteger(task.round) && task.round >= 0 ? task.round : 0;
  const verdictPath = join(task.taskDir, `verdict-r${round}.json`);
  return [
    `# Judge Prompt: ${task.title}`,
    "",
    "Review the worker result against the original task, changed files, and verification output.",
    "Return one of: PASS, NEEDS_WORK, or BLOCKED.",
    "",
    "## Original Task",
    "",
    task.description,
    "",
    "## Mandatory Final Step",
    "",
    `You are judging round ${round}. As your FINAL action, write your verdict to exactly this file:`,
    "",
    "```",
    verdictPath,
    "```",
    "",
    `The file must contain a single JSON object with exactly this shape, where "round" MUST be the number ${round} and "verdict" MUST be one of "PASS", "NEEDS_WORK", or "BLOCKED":`,
    "",
    "```json",
    `{"round": ${round}, "verdict": "NEEDS_WORK", "summary": "<short reasoning for the worker>"}`,
    "```",
    "",
    "Do not skip this step: the task pipeline reads this file to decide what happens next.",
    "",
  ].join("\n");
}

function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function buildPromptCommand(
  provider: TaskProvider,
  promptFile: string,
): string {
  const harness = getAgentHarness(provider);
  if (!harness) {
    throw new TaskRunnerError(`Task provider is not enabled: ${provider}`, 400);
  }
  return harness.buildPromptCommand(promptFile);
}

export function buildWorkerCommand(task: TaskRecord): string {
  // Round 0 reads TASK.md (byte-identical to the pre-verdict-loop command,
  // guarded by golden tests); later rounds read the server-rendered
  // WORKER_PROMPT.md carrying the previous judge feedback (D4).
  const promptFile =
    Number.isInteger(task.round) && task.round > 0
      ? workerPromptPath(task.taskDir)
      : task.controlFiles.taskFile;
  return [
    `export DECKTERM_TASK_ID=${shellQuote(task.id)}`,
    `export DECKTERM_TASK_FILE=${shellQuote(task.controlFiles.taskFile)}`,
    `export DECKTERM_TODO_FILE=${shellQuote(task.controlFiles.todoFile)}`,
    `export DECKTERM_CHECKS_FILE=${shellQuote(task.controlFiles.checksFile)}`,
    `echo "DeckTerm task: ${task.title.replace(/"/g, '\\"')}"`,
    `echo "Task file: ${promptFile}"`,
    buildPromptCommand(task.workerProvider, promptFile),
  ].join("\n");
}

export function buildJudgeCommand(task: TaskRecord): string {
  return [
    `export DECKTERM_TASK_ID=${shellQuote(task.id)}`,
    `export DECKTERM_JUDGE_PROMPT_FILE=${shellQuote(task.controlFiles.judgePromptFile)}`,
    `echo "DeckTerm judge: ${task.title.replace(/"/g, '\\"')}"`,
    `echo "Judge prompt: ${task.controlFiles.judgePromptFile}"`,
    buildPromptCommand(task.judgeProvider, task.controlFiles.judgePromptFile),
  ].join("\n");
}

export function createTaskRunner(options: TaskRunnerOptions) {
  const stateDir = resolve(options.stateDir);
  const tasksDir = join(stateDir, "tasks");
  const worktreesDir = join(stateDir, "worktrees");
  const runCommand = options.runCommand || defaultRunCommand;
  const allowedProviders: TaskProvider[] = options.allowedProviders?.length
    ? options.allowedProviders
    : ["codex", "claude"];
  const maxRounds =
    Number.isInteger(options.maxRounds) && (options.maxRounds as number) >= 1
      ? (options.maxRounds as number)
      : 5;

  // Per-task promise-chain mutex: serializes every task mutation
  // (start/exit/verdict/message) so duplicate triggers — agent-done plus the
  // terminal-exit fallback firing for the same completion — cannot interleave
  // load-mutate-save cycles. Callers RE-LOAD the task inside the critical
  // section; state read before the lock is treated as a hint only.
  const taskLocks = new Map<string, Promise<unknown>>();

  // Check runs alive in THIS process. A task on "checks-running" whose run is
  // not here was started by a process that no longer exists, so nothing will
  // ever finish it. Worker and judge phases live in tmux and survive a restart;
  // only checks are tied to this process.
  const liveCheckRuns = new Set<string>();
  async function runExclusive<T>(
    taskId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = taskLocks.get(taskId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const guard = run.then(
      () => undefined,
      () => undefined,
    );
    taskLocks.set(taskId, guard);
    try {
      return await run;
    } finally {
      if (taskLocks.get(taskId) === guard) {
        taskLocks.delete(taskId);
      }
    }
  }

  // Moves the task along the lifecycle table, or refuses with 409.
  function applyTaskEvent(task: TaskRecord, event: TaskEvent): void {
    const next = nextTaskStatus(task.status, event);
    if (!next) {
      throw new TaskRunnerError(
        `Task is ${task.status}; cannot ${event} now`,
        409,
      );
    }
    task.status = next;
  }

  async function findTaskJsonPath(
    ownerId: string,
    id: string,
  ): Promise<string | null> {
    const ownerDir = join(tasksDir, sanitizePathSegment(ownerId));
    const entries = await readdir(ownerDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(ownerDir, entry.name, "task.json");
      try {
        const raw = await readFile(candidate, "utf8");
        const task = JSON.parse(raw) as { id?: string };
        if (task.id === id) return candidate;
      } catch {
        // Ignore malformed task directories and keep scanning.
      }
    }
    return null;
  }

  async function saveTask(task: TaskRecord): Promise<TaskRecord> {
    task.updatedAt = new Date().toISOString();
    await mkdir(task.taskDir, { recursive: true });
    const { rounds: _rounds, ...persistedTask } = task;
    await writeJson(join(task.taskDir, "task.json"), persistedTask);
    return task;
  }

  async function hydrateTask(task: TaskRecord): Promise<TaskRecord> {
    return {
      ...task,
      // The status API used to accept any string. A stored value outside the
      // table goes to the status that asks a person to look at the task.
      status: isTaskStatus(task.status) ? task.status : "needs-user",
      // Legacy records (pre-verdict-loop) lack the round fields.
      round: Number.isInteger(task.round) && task.round >= 0 ? task.round : 0,
      processedVerdictAtRound:
        Number.isInteger(task.processedVerdictAtRound) &&
        (task.processedVerdictAtRound as number) >= 0
          ? task.processedVerdictAtRound
          : null,
      rounds: await readJsonLines(task.controlFiles.roundsFile),
    };
  }

  async function loadTask(id: string, ownerId: string): Promise<TaskRecord> {
    try {
      const path = await findTaskJsonPath(ownerId, id);
      if (!path) throw new Error("missing");
      const raw = await readFile(path, "utf8");
      return hydrateTask(JSON.parse(raw) as TaskRecord);
    } catch {
      throw new TaskRunnerError("Task not found", 404);
    }
  }

  async function scanOwnerTasks(ownerId: string): Promise<TaskRecord[]> {
    const ownerDir = join(tasksDir, sanitizePathSegment(ownerId));
    try {
      const entries = await readdir(ownerDir, { withFileTypes: true });
      const tasks = await Promise.all(
        entries
          .filter((entry) => entry.isDirectory())
          .map(async (entry) => {
            const raw = await readFile(
              join(ownerDir, entry.name, "task.json"),
              "utf8",
            );
            return hydrateTask(JSON.parse(raw) as TaskRecord);
          }),
      );
      return tasks.sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      );
    } catch {
      return [];
    }
  }

  function hasOrphanedChecks(task: TaskRecord): boolean {
    if (task.status !== "checks-running") return false;
    return !task.activeCheckRunId || !liveCheckRuns.has(task.activeCheckRunId);
  }

  // Must run inside runExclusive on a freshly loaded task.
  async function settleOrphanedChecks(task: TaskRecord): Promise<TaskRecord> {
    applyTaskEvent(task, "checks-interrupted");
    task.activeCheckRunId = null;
    await appendJsonLine(task.controlFiles.roundsFile, {
      type: "checks-interrupted",
      at: new Date().toISOString(),
      status: task.status,
    });
    return saveTask(task);
  }

  // Read paths call this so a task left behind by a restart unlocks the next
  // time anyone looks at it. A failure leaves the record as it was read.
  async function recoverOrphanedChecks(task: TaskRecord): Promise<TaskRecord> {
    if (!hasOrphanedChecks(task)) return task;
    try {
      return await runExclusive(task.id, async () => {
        const fresh = await loadTask(task.id, task.ownerId);
        return hasOrphanedChecks(fresh) ? settleOrphanedChecks(fresh) : fresh;
      });
    } catch {
      return task;
    }
  }

  async function requireVerifiedFolder(
    task: TaskRecord,
    verifiedFolder: string | undefined,
  ): Promise<void> {
    if (verifiedFolder === undefined) return;
    const current = await realpath(task.workingDirectory).catch(() => null);
    if (current !== verifiedFolder) {
      throw new TaskRunnerError(
        "The task's folder changed after it was authorized",
        409,
      );
    }
  }

  // The rule of requireVerifiedFolder, asked again while the checks run: the
  // record's working directory still resolves to the verified folder, and
  // that folder is a directory.
  async function folderStillVerified(
    id: string,
    ownerId: string,
    verifiedFolder: string,
  ): Promise<boolean> {
    try {
      const task = await loadTask(id, ownerId);
      const current = await realpath(task.workingDirectory);
      return current === verifiedFolder && (await stat(current)).isDirectory();
    } catch {
      return false;
    }
  }

  // Claims a phase, launches it and records the result under one lock, so two
  // concurrent starts cannot both launch. `launch` runs only when the table
  // allows the start.
  async function launchPhase<T extends { terminalId: string }>(
    id: string,
    actor: ActorContext,
    event: "start-worker" | "start-judge",
    launch: (task: TaskRecord) => Promise<T>,
    record: (task: TaskRecord, terminalId: string) => Promise<TaskRecord>,
  ): Promise<{ task: TaskRecord; launched: T }> {
    return runExclusive(id, async () => {
      const task = await loadTask(id, actor.ownerId);
      if (hasOrphanedChecks(task)) await settleOrphanedChecks(task);
      if (!nextTaskStatus(task.status, event)) applyTaskEvent(task, event);
      const launched = await launch(task);
      return { task: await record(task, launched.terminalId), launched };
    });
  }

  async function recordWorkerStarted(
    task: TaskRecord,
    terminalId: string,
  ): Promise<TaskRecord> {
    task.terminalId = terminalId;
    task.status = TASK_TRANSITIONS["start-worker"].to;
    await appendJsonLine(task.controlFiles.roundsFile, {
      type: "worker-started",
      at: new Date().toISOString(),
      terminalId,
    });
    return saveTask(task);
  }

  async function recordJudgeStarted(
    task: TaskRecord,
    terminalId: string,
  ): Promise<TaskRecord> {
    // Freshness: a verdict file left over from an aborted judge attempt
    // (or pre-created by another agent) must never satisfy THIS attempt —
    // strict round matching alone can't prove freshness (Codex S6
    // review, HIGH). rm handles symlinks by removing the link itself.
    await rm(join(task.taskDir, `verdict-r${task.round}.json`), {
      force: true,
    });
    task.judgeTerminalId = terminalId;
    task.status = TASK_TRANSITIONS["start-judge"].to;
    await appendJsonLine(task.controlFiles.roundsFile, {
      type: "judge-started",
      at: new Date().toISOString(),
      terminalId,
    });
    return saveTask(task);
  }

  async function writeControlFiles(task: TaskRecord): Promise<void> {
    await mkdir(task.taskDir, { recursive: true });
    await writeFile(task.controlFiles.taskFile, renderTaskFile(task));
    await writeFile(task.controlFiles.todoFile, renderTodoFile(task));
    await writeFile(
      task.controlFiles.judgePromptFile,
      renderJudgePromptFile(task),
    );
    await writeFile(
      task.controlFiles.checksFile,
      renderChecksFile(task.checks),
    );
    await writeFile(task.controlFiles.roundsFile, "", { flag: "a" });
  }

  // The one computation of the worktree folder this server assigns to a
  // task: createWorktree creates it, and the routes accept nothing else as a
  // worktree task's working directory (assignedWorktreeDir).
  function worktreeDirFor(ownerId: string, slug: string): string {
    return join(worktreesDir, sanitizePathSegment(ownerId), slug);
  }

  async function createWorktree({
    projectRoot,
    ownerId,
    slug,
    branchName,
  }: {
    projectRoot: string;
    ownerId: string;
    slug: string;
    branchName: string;
  }): Promise<string> {
    const repoResult = await runCommand({
      cwd: projectRoot,
      args: ["git", "rev-parse", "--show-toplevel"],
      timeoutMs: 10_000,
    });
    if (repoResult.exitCode !== 0) {
      throw new TaskRunnerError("Task worktree requires a git repository", 400);
    }

    const repoRoot = repoResult.stdout.trim() || projectRoot;
    const worktreeDir = worktreeDirFor(ownerId, slug);
    await mkdir(join(worktreesDir, sanitizePathSegment(ownerId)), {
      recursive: true,
    });
    const result = await runCommand({
      cwd: repoRoot,
      args: ["git", "worktree", "add", "-b", branchName, worktreeDir],
      timeoutMs: 60_000,
    });
    if (result.exitCode !== 0) {
      throw new TaskRunnerError(
        result.stderr.trim() || "Failed to create task worktree",
        400,
      );
    }

    // git worktree add does not copy node_modules, so any dependency-importing
    // check (e.g. `bun run test:unit`) fails with "Cannot find package ...".
    // Symlink the repo's installed dependencies into the worktree so checks see
    // them without a slow per-task `bun install`.
    const repoModules = join(repoRoot, "node_modules");
    const hasModules = await access(repoModules).then(
      () => true,
      () => false,
    );
    if (hasModules) {
      await runCommand({
        cwd: worktreeDir,
        args: ["ln", "-s", repoModules, join(worktreeDir, "node_modules")],
        timeoutMs: 10_000,
      });
    }

    return worktreeDir;
  }

  // D4 verdict processing — MUST run inside runExclusive on a freshly loaded
  // task. Exact ordering (Codex v2 HIGH 1): snapshot judgedRound → idempotency
  // bail → read the per-round verdict file → apply transitions → mark
  // processedVerdictAtRound → only then increment round on NEEDS_WORK-continue
  // (marking after incrementing would skip the next round's verdict).
  // Returns null when there is no valid verdict for the judged round (missing,
  // malformed, round-mismatched, or already processed) — the caller then
  // applies the legacy no-verdict fallback.
  async function applyJudgeVerdict(
    task: TaskRecord,
    terminalId: string,
  ): Promise<TaskRecord | null> {
    const judgedRound = task.round;
    if (task.processedVerdictAtRound === judgedRound) return null;
    const verdict = readVerdictFile(task.taskDir, judgedRound);
    if (!verdict) return null;

    let continueRound = false;
    if (verdict.verdict === "PASS") {
      applyTaskEvent(task, "verdict-pass");
    } else if (verdict.verdict === "BLOCKED") {
      applyTaskEvent(task, "verdict-blocked");
    } else if (judgedRound + 1 < maxRounds) {
      // NEEDS_WORK with rounds remaining: hand the judge feedback to the next
      // worker round via the server-rendered prompt + an internal judge
      // message (D1: judge→worker feedback is a server event, not HTTP).
      const feedback = sanitizeMessageBody(verdict.summary || "");
      writeTaskFileAtomic(
        workerPromptPath(task.taskDir),
        renderWorkerPrompt({
          task: { title: task.title, description: task.description },
          feedback,
          round: judgedRound + 1,
        }),
      );
      // Deterministic id: if saveTask fails after this append and the
      // trigger retries, the re-appended event folds into the same message
      // instead of duplicating it (Codex S6 review, MED). An append failure
      // is logged but not fatal — WORKER_PROMPT.md (written above, throws on
      // failure) is the functional feedback channel; this event only feeds
      // the message timeline.
      const feedbackRecorded = appendTaskMessageEvent(
        taskMessagesPath(task.taskDir),
        {
          type: "message-created",
          id: `judge-feedback-r${judgedRound}`,
          at: new Date().toISOString(),
          from: "judge",
          to: "worker",
          body: feedback,
        },
      );
      if (!feedbackRecorded) {
        console.error(
          `Task ${task.id}: failed to record judge feedback message for round ${judgedRound}`,
        );
      }
      applyTaskEvent(task, "verdict-next-round");
      continueRound = true;
    } else {
      applyTaskEvent(task, "verdict-rounds-exhausted");
    }

    task.processedVerdictAtRound = judgedRound;
    if (continueRound) {
      task.round = judgedRound + 1;
    }
    await appendJsonLine(task.controlFiles.roundsFile, {
      type: "verdict",
      at: new Date().toISOString(),
      terminalId,
      status: task.status,
      results: { round: judgedRound, verdict: verdict.verdict },
    });
    return saveTask(task);
  }

  return {
    async createTask(
      input: {
        title?: string;
        description?: string;
        projectRoot?: string;
        workerProvider?: TaskProvider;
        judgeProvider?: TaskProvider;
        useWorktree?: boolean;
        branchName?: string;
        checks?: VerificationCommand[];
      },
      actor: ActorContext,
    ): Promise<TaskRecord> {
      const title = String(input.title || "").trim();
      const description = String(input.description || "").trim();
      const ownerId = String(actor.ownerId || "anonymous");
      if (!title) throw new TaskRunnerError("Task title is required", 400);
      if (!description) {
        throw new TaskRunnerError("Task description is required", 400);
      }

      const requestedRoot = String(input.projectRoot || "").trim();
      const projectRoot = requestedRoot
        ? await options.resolveAllowedPath(requestedRoot)
        : null;
      if (!projectRoot) {
        throw new TaskRunnerError("Forbidden project root", 403);
      }

      const id = crypto.randomUUID();
      const slug = `${slugifyTaskTitle(title)}-${id.slice(0, 8)}`;
      const taskDir = join(tasksDir, sanitizePathSegment(ownerId), slug);
      const useWorktree = Boolean(input.useWorktree);
      const branchName = useWorktree
        ? input.branchName?.trim() || `deckterm/task/${slug}`
        : null;
      const checks =
        normalizeChecks(input.checks) ||
        (await detectVerificationCommands(projectRoot));
      const normalizedChecks = checks.length
        ? checks
        : await detectVerificationCommands(projectRoot);
      const workingDirectory =
        useWorktree && branchName
          ? await createWorktree({ projectRoot, ownerId, slug, branchName })
          : projectRoot;
      const now = new Date().toISOString();
      const task: TaskRecord = {
        id,
        slug,
        title,
        description,
        projectRoot,
        workingDirectory,
        ownerId,
        // Default provider is claude (2026-06-10 decision: codex has no
        // credits); explicit workerProvider/judgeProvider still win.
        workerProvider: normalizeProvider(
          input.workerProvider,
          "claude",
          allowedProviders,
        ),
        judgeProvider: normalizeProvider(
          input.judgeProvider,
          "claude",
          allowedProviders,
        ),
        useWorktree,
        branchName,
        status: "ready",
        checks: normalizedChecks,
        controlFiles: buildControlFiles(taskDir),
        taskDir,
        terminalId: null,
        judgeTerminalId: null,
        round: 0,
        processedVerdictAtRound: null,
        lastCheckRun: null,
        createdAt: now,
        updatedAt: now,
      };

      await writeControlFiles(task);
      await appendJsonLine(task.controlFiles.roundsFile, {
        type: "created",
        at: now,
        status: task.status,
      });
      return saveTask(task);
    },

    async listTasks(ownerId: string): Promise<TaskRecord[]> {
      const tasks = await scanOwnerTasks(ownerId);
      return Promise.all(tasks.map(recoverOrphanedChecks));
    },

    // A worker/judge terminal that exits never moves the task off its *-running
    // status on its own (status only changes on explicit actions), so tasks get
    // stuck on worker-running/judge-running after the agent session ends. The
    // server calls this when any terminal exits; we advance the owning task so
    // the user can run checks / re-engage.
    async handleTerminalExit(
      ownerId: string,
      terminalId: string,
    ): Promise<TaskRecord | null> {
      if (!terminalId) return null;
      const tasks = await scanOwnerTasks(ownerId);
      const candidate = tasks.find(
        (task) =>
          (task.terminalId === terminalId &&
            task.status === "worker-running") ||
          (task.judgeTerminalId === terminalId &&
            task.status === "judge-running"),
      );
      if (!candidate) return null;
      return runExclusive(candidate.id, async () => {
        let task: TaskRecord;
        try {
          task = await loadTask(candidate.id, ownerId);
        } catch {
          return null; // deleted while queued behind the lock
        }
        const isWorkerExit =
          task.terminalId === terminalId && task.status === "worker-running";
        const isJudgeExit =
          task.judgeTerminalId === terminalId &&
          task.status === "judge-running";
        if (!isWorkerExit && !isJudgeExit) return null;
        if (isJudgeExit) {
          // Fallback verdict trigger: the judge terminal died (or has no
          // shell integration). If a valid verdict for the current round is
          // on disk, process it; otherwise fall through to the legacy
          // needs-user path, byte-identical to the pre-verdict-loop behavior.
          const processed = await applyJudgeVerdict(task, terminalId);
          if (processed) return processed;
        }
        applyTaskEvent(task, isWorkerExit ? "worker-exited" : "judge-exited");
        await appendJsonLine(task.controlFiles.roundsFile, {
          type: isWorkerExit ? "worker-exited" : "judge-exited",
          at: new Date().toISOString(),
          terminalId,
        });
        return saveTask(task);
      });
    },

    // Primary verdict trigger (D1): the shell-integration `agent-done` edge.
    // Accepted ONLY for the task's recorded judgeTerminalId while the task is
    // judge-running AND the finishing agent matches the task's judgeProvider
    // (Codex v2 HIGH 3 — a worker or unrelated agent finishing in that
    // terminal must not trigger verdict processing). Idempotent under the
    // per-task mutex; safe to double-fire alongside handleTerminalExit.
    async handleJudgeCompletion(
      ownerId: string,
      terminalId: string,
      agentName: string,
    ): Promise<TaskRecord | null> {
      if (!terminalId || !agentName) return null;
      const tasks = await scanOwnerTasks(ownerId);
      const candidate = tasks.find(
        (task) =>
          task.judgeTerminalId === terminalId &&
          task.status === "judge-running",
      );
      if (!candidate || candidate.judgeProvider !== agentName) return null;
      return runExclusive(candidate.id, async () => {
        let task: TaskRecord;
        try {
          task = await loadTask(candidate.id, ownerId);
        } catch {
          return null;
        }
        if (
          task.judgeTerminalId !== terminalId ||
          task.status !== "judge-running" ||
          task.judgeProvider !== agentName
        ) {
          return null;
        }
        const processed = await applyJudgeVerdict(task, terminalId);
        if (processed) return processed;
        // Judge finished without a valid verdict for this round: same
        // needs-user semantics as today's no-verdict exit path, recorded as
        // its own event type (the terminal is still alive here).
        applyTaskEvent(task, "judge-no-verdict");
        await appendJsonLine(task.controlFiles.roundsFile, {
          type: "judge-done",
          at: new Date().toISOString(),
          terminalId,
          status: task.status,
        });
        return saveTask(task);
      });
    },

    async getTask(id: string, actor: ActorContext): Promise<TaskRecord> {
      return recoverOrphanedChecks(await loadTask(id, actor.ownerId));
    },

    async updateTask(
      id: string,
      actor: ActorContext,
      input: {
        title?: string;
        description?: string;
        status?: TaskStatus;
        checks?: VerificationCommand[];
      },
    ): Promise<TaskRecord> {
      if (input.status !== undefined && !canSetTaskStatusManually(input.status)) {
        throw new TaskRunnerError(
          `Task status cannot be set to ${String(input.status)}`,
          400,
        );
      }
      return runExclusive(id, async () => {
        const task = await loadTask(id, actor.ownerId);
        if (typeof input.title === "string" && input.title.trim()) {
          task.title = input.title.trim();
        }
        if (typeof input.description === "string" && input.description.trim()) {
          task.description = input.description.trim();
        }
        if (input.status !== undefined) {
          task.status = input.status;
          task.activeCheckRunId = null;
        }
        if (Array.isArray(input.checks)) {
          task.checks = normalizeChecks(input.checks);
        }
        await writeControlFiles(task);
        await appendJsonLine(task.controlFiles.roundsFile, {
          type: "updated",
          at: new Date().toISOString(),
          status: task.status,
        });
        return saveTask(task);
      });
    },

    async deleteTask(id: string, actor: ActorContext): Promise<{ ok: true }> {
      const task = await loadTask(id, actor.ownerId);
      if (task.useWorktree && task.workingDirectory !== task.projectRoot) {
        // Only the task's own verified worktree is removed. A record naming
        // any other folder still loses the record, but no folder is touched.
        const worktree = await this.verifiedWorktreeDir(task, actor.ownerId);
        if (!worktree) {
          console.warn(
            `Task ${task.id}: its working directory is not its own worktree, so the task is deleted and no folder is removed`,
          );
        } else {
          const removeResult = await runCommand({
            cwd: task.projectRoot,
            args: ["git", "worktree", "remove", "--force", worktree],
            timeoutMs: 60_000,
          });
          if (removeResult.exitCode !== 0) {
            throw new TaskRunnerError(
              removeResult.stderr.trim() || "Failed to remove task worktree",
              400,
            );
          }
        }
      }
      // The folder must be gone before the delete answers "ok": one remove
      // can end early and leave the rest (see removeTreeUntilGone).
      try {
        await removeTreeUntilGone(task.taskDir);
      } catch (err) {
        if (!(err instanceof RemoveTreeError)) throw err;
        console.warn("Task " + task.id + ": " + err.message);
        throw new TaskRunnerError(
          "The task's folder could not be removed whole",
          500,
        );
      }
      return { ok: true };
    },

    // Starts a phase through the lifecycle table: `launch` creates the terminal
    // and returns its id. HTTP routes use these.
    launchWorker<T extends { terminalId: string }>(
      id: string,
      actor: ActorContext,
      launch: (task: TaskRecord) => Promise<T>,
    ) {
      return launchPhase(id, actor, "start-worker", launch, recordWorkerStarted);
    },

    launchJudge<T extends { terminalId: string }>(
      id: string,
      actor: ActorContext,
      launch: (task: TaskRecord) => Promise<T>,
    ) {
      return launchPhase(id, actor, "start-judge", launch, recordJudgeStarted);
    },

    // The worktree folder this server assigned to the task, for the owner
    // the routes key on. null when the record's slug cannot be this task's
    // (every slug ends with the first 8 characters of the task id, and holds
    // no path separator), so a record edited to name another task's or
    // another owner's worktree never matches.
    assignedWorktreeDir(
      task: { id: string; slug: string },
      ownerId: string,
    ): string | null {
      const slug = String(task.slug || "");
      if (
        !slug.endsWith(`-${task.id.slice(0, 8)}`) ||
        slug.includes("/") ||
        slug.includes("\\") ||
        slug.startsWith(".")
      ) {
        return null;
      }
      return worktreeDirFor(ownerId, slug);
    },

    // The real path of the task's own worktree, or null. Accepted only when
    // the assigned folder resolves to itself below the real worktrees folder
    // (neither the owner nor the task segment is a link, nothing leads out
    // of the worktrees folder), is a directory, and the record's working
    // directory resolves to it.
    async verifiedWorktreeDir(
      task: { id: string; slug: string; workingDirectory: string },
      ownerId: string,
    ): Promise<string | null> {
      const assigned = this.assignedWorktreeDir(task, ownerId);
      if (!assigned) return null;
      try {
        const [realBase, realAssigned, realWorking] = await Promise.all([
          realpath(worktreesDir),
          realpath(assigned),
          realpath(task.workingDirectory),
        ]);
        if (realAssigned !== join(realBase, relative(worktreesDir, assigned))) {
          return null;
        }
        if (!(await stat(realAssigned)).isDirectory()) return null;
        return realWorking === realAssigned ? realAssigned : null;
      } catch {
        return null;
      }
    },

    // Record a start that already happened, without asking the table. Only
    // tests use these, to reach states the routes cannot.
    async markWorkerStarted(
      id: string,
      actor: ActorContext,
      terminalId: string,
    ): Promise<TaskRecord> {
      return runExclusive(id, async () =>
        recordWorkerStarted(await loadTask(id, actor.ownerId), terminalId),
      );
    },

    async markJudgeStarted(
      id: string,
      actor: ActorContext,
      terminalId: string,
    ): Promise<TaskRecord> {
      return runExclusive(id, async () =>
        recordJudgeStarted(await loadTask(id, actor.ownerId), terminalId),
      );
    },

    // The lock is held to claim the phase and to finish it, never while the
    // commands run: they can take minutes, and pause, reset and messages must
    // still get through.
    //
    // verifiedFolder: the real path the route authorized. A record whose
    // working directory no longer resolves to it (changed in between) is
    // refused before the phase is claimed, and the checks run in that folder.
    // Before each command the folder is verified again, and stillAllowed (the
    // route's authorization, repeated quietly) is asked; once either says no,
    // that command and every later one is recorded as not run.
    //
    // onClaimed: called once with the task as soon as the run is claimed
    // (status "checks-running"), before the first check runs, so the route can
    // answer at once instead of holding the request for the whole run. A run
    // refused before the claim never calls it.
    async runChecks(
      id: string,
      actor: ActorContext,
      verifiedFolder?: string,
      stillAllowed?: () => Promise<boolean>,
      onClaimed?: (claimed: TaskRecord) => void,
    ): Promise<TaskRecord> {
      const runId = crypto.randomUUID();
      const startedAt = new Date().toISOString();
      const claimed = await runExclusive(id, async () => {
        const task = await loadTask(id, actor.ownerId);
        await requireVerifiedFolder(task, verifiedFolder);
        if (hasOrphanedChecks(task)) await settleOrphanedChecks(task);
        applyTaskEvent(task, "start-checks");
        task.activeCheckRunId = runId;
        liveCheckRuns.add(runId);
        return saveTask(task);
      });
      onClaimed?.(claimed);

      try {
        const results: NonNullable<TaskRecord["lastCheckRun"]>["results"] = [];
        let notRun: string | null = null;
        for (const check of claimed.checks) {
          if (
            !notRun &&
            verifiedFolder !== undefined &&
            !(await folderStillVerified(id, actor.ownerId, verifiedFolder))
          ) {
            notRun =
              "Not run: the task's folder changed while the checks were running";
          }
          if (
            !notRun &&
            stillAllowed &&
            !(await stillAllowed().catch(() => false))
          ) {
            notRun =
              "Not run: access to this folder was withdrawn while the checks were running";
          }
          if (notRun) {
            results.push({ ...check, exitCode: 126, stdout: "", stderr: notRun });
            continue;
          }
          const result = await runCommand({
            cwd: verifiedFolder ?? claimed.workingDirectory,
            args: ["bash", "-lc", check.command],
            timeoutMs: TASK_CHECK_TIMEOUT_MS,
          }).catch(
            (err): CommandResult => ({
              exitCode: 127,
              stdout: "",
              stderr: `Could not run the check: ${String(err)}`,
            }),
          );
          results.push({ ...check, ...result });
        }

        const success = results.every((result) => result.exitCode === 0);
        const finishedAt = new Date().toISOString();
        return await runExclusive(id, async () => {
          const task = await loadTask(id, actor.ownerId);
          const ownsPhase = task.activeCheckRunId === runId;
          // A pause, reset or newer run took over meanwhile: the result is
          // still history, but it no longer decides the status.
          if (ownsPhase || !task.activeCheckRunId) {
            task.lastCheckRun = { startedAt, finishedAt, success, results };
          }
          if (ownsPhase) {
            applyTaskEvent(task, success ? "checks-passed" : "checks-failed");
            task.activeCheckRunId = null;
          }
          await appendJsonLine(task.controlFiles.roundsFile, {
            type: "checks",
            at: finishedAt,
            success,
            results,
          });
          return saveTask(task);
        });
      } finally {
        liveCheckRuns.delete(runId);
      }
    },

    // verifiedFolder: as for runChecks; git runs only in the authorized folder.
    async buildJudgePrompt(
      id: string,
      actor: ActorContext,
      verifiedFolder?: string,
    ): Promise<string> {
      const task = await loadTask(id, actor.ownerId);
      await requireVerifiedFolder(task, verifiedFolder);
      // Hardened like the Git panel's reads (git-readonly.ts): no fsmonitor,
      // hook or diff program of the repository starts here.
      const readGit = (args: string[]) => {
        const { argv, env } = hardenGitInvocation(args);
        return runCommand({
          cwd: verifiedFolder ?? task.workingDirectory,
          args: ["git", ...argv],
          env,
          timeoutMs: 10_000,
        }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
      };
      const status = await readGit(["status", "--porcelain", "-b"]);
      const diffStat = await readGit(["diff", "--stat"]);

      // Render the base prompt fresh (not from the file on disk): the judge
      // route overwrites judgePromptFile with THIS composed output, so
      // re-reading it would accumulate git/check sections across rounds and
      // pin the verdict path to a stale round.
      return [
        renderJudgePromptFile(task),
        "## Git Status",
        "",
        "```",
        status.stdout.trim() ||
          status.stderr.trim() ||
          "No git status available.",
        "```",
        "",
        "## Diff Stat",
        "",
        "```",
        diffStat.stdout.trim() ||
          diffStat.stderr.trim() ||
          "No diff stat available.",
        "```",
        "",
        "## Last Check Run",
        "",
        "```json",
        JSON.stringify(task.lastCheckRun, null, 2),
        "```",
        "",
      ].join("\n");
    },

    buildWorkerCommand,
    buildJudgeCommand,

    // Expose the per-task mutex so route-level task mutations (e.g. message
    // creation/delivery in S7) serialize with start/exit/verdict processing.
    withTaskLock: runExclusive,
  };
}
