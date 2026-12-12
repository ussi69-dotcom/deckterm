import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const readText = (relativePath) =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");

test("promote workflow exists for dev to main handoff", () => {
  const promoteWorkflowPath = fileURLToPath(
    new URL("../.github/workflows/promote-dev-to-main.yml", import.meta.url),
  );

  expect(existsSync(promoteWorkflowPath)).toBe(true);
});

test("deploy workflow stays gated behind explicit production enable flag", () => {
  const deployWorkflow = readText("../.github/workflows/deploy-main.yml");

  expect(deployWorkflow).toContain("ENABLE_PROD_DEPLOY");
  expect(deployWorkflow).toContain("Production deploy is currently disabled.");
  expect(deployWorkflow).toContain("deckterm.service");
});

test("dependabot targets the dev integration branch", () => {
  const dependabotConfig = readText("../.github/dependabot.yml");

  expect(dependabotConfig).toContain('target-branch: "dev"');
});

test("CI and deploy smoke runs use explicit temporary bootstrap compatibility bypass", () => {
  const ciWorkflow = readText("../.github/workflows/ci.yml");
  const deployWorkflow = readText("../.github/workflows/deploy-main.yml");

  expect(ciWorkflow).toContain("DECKTERM_LEGACY_NO_BOOTSTRAP=1");
  expect(deployWorkflow).toContain("DECKTERM_LEGACY_NO_BOOTSTRAP=1");
});

test("CI and deploy smoke servers explicitly enable the development-only E2E namespace", () => {
  const ciWorkflow = readText("../.github/workflows/ci.yml");
  const deployWorkflow = readText("../.github/workflows/deploy-main.yml");

  expect(ciWorkflow).toContain("DECKTERM_RUNTIME_ENV=development");
  expect(deployWorkflow).toContain("DECKTERM_RUNTIME_ENV=development");
});

test("deploy scripts target user-level systemd services", () => {
  const deployScript = readText("../scripts/deploy_release.sh");
  const rollbackScript = readText("../scripts/rollback_release.sh");

  for (const script of [deployScript, rollbackScript]) {
    expect(script).toContain("systemctl_bin=${SYSTEMCTL_BIN:-systemctl}");
    expect(script).toContain('"$systemctl_bin" --user restart');
  }
});

// Slice 4 (docs/plans/2026-12-12-first-run-and-installer.md): a refusal is a
// toast with the reason and the fixing action, never a bare browser dialog
// (browser automation dismisses those, and they ignore the server's reason).
test("web/app.js shows no bare alert() dialogs", () => {
  const app = readText("./app.js");
  const calls = app
    .split("\n")
    .filter((line) => /(^|[^\w.$])(window\.)?alert\(/.test(line));
  expect(calls).toEqual([]);
});

// --- The path to production ----------------------------------------------------

const workflowNames = ["ci.yml", "deploy-main.yml", "promote-dev-to-main.yml"];

test("every workflow action is pinned to a commit, with its version in a comment", () => {
  for (const name of workflowNames) {
    const uses = readText(`../.github/workflows/${name}`)
      .split("\n")
      .filter((line) => /^\s*(-\s+)?uses:/.test(line));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      expect(line).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  }
});

test("the deploy job accepts only the pinned host key", () => {
  const deployWorkflow = readText("../.github/workflows/deploy-main.yml");

  expect(deployWorkflow).not.toContain("ssh-keyscan");
  expect(deployWorkflow).not.toMatch(/StrictHostKeyChecking=(no|accept-new)/);
  expect(deployWorkflow).toContain("secrets.DEPLOY_KNOWN_HOSTS");
  expect(deployWorkflow).toContain('test -n "$DEPLOY_KNOWN_HOSTS"');
  expect(deployWorkflow).toContain("-o StrictHostKeyChecking=yes");
  expect(deployWorkflow).toContain("-o GlobalKnownHostsFile=/dev/null");
  // Both connections to the server carry the options.
  const connections = deployWorkflow
    .split("\n")
    .filter((line) => /^\s*(scp|ssh) -[pP] /.test(line));
  expect(connections.length).toBe(2);
  for (const line of connections) expect(line).toContain('"${ssh_opts[@]}"');
});

test("a manual deploy packages only commits that are on main", () => {
  const deployWorkflow = readText("../.github/workflows/deploy-main.yml");

  expect(deployWorkflow).toContain("fetch-depth: 0");
  expect(deployWorkflow).toContain("git merge-base --is-ancestor HEAD FETCH_HEAD");
  // The deploy job itself runs only in the production environment.
  expect(deployWorkflow).toMatch(/environment:\s*\n\s+name: production/);
});

test("no workflow pastes an input or an event field into a shell command", () => {
  for (const name of workflowNames) {
    const lines = readText(`../.github/workflows/${name}`).split("\n");
    let inRun = false;
    let runIndent = 0;
    for (const line of lines) {
      const indent = line.length - line.trimStart().length;
      const runStart = /^\s*(-\s+)?run:\s*(.*)$/.exec(line);
      if (runStart) {
        inRun = true;
        runIndent = indent;
        expect(runStart[2]).not.toMatch(/\$\{\{\s*(inputs|github\.event|github\.head_ref)\b/);
        continue;
      }
      if (inRun && line.trim() !== "" && indent <= runIndent) inRun = false;
      if (inRun) {
        expect(line).not.toMatch(/\$\{\{\s*(inputs|github\.event|github\.head_ref)\b/);
      }
    }
  }
});

test("the promotion refuses a source ref that git or gh could read as an option", () => {
  const promoteWorkflow = readText("../.github/workflows/promote-dev-to-main.yml");

  // One guard, in the first step that uses the input.
  const guard = promoteWorkflow.indexOf('"" | -*)');
  const firstUse = promoteWorkflow.indexOf('git fetch -- origin "$SOURCE_REF"');
  const later = promoteWorkflow.indexOf('--head "$SOURCE_REF"');
  expect(guard).toBeGreaterThan(0);
  expect(firstUse).toBeGreaterThan(guard);
  expect(later).toBeGreaterThan(firstUse);
  expect(promoteWorkflow).not.toMatch(/git fetch origin/);
});

test("the branch protection helper requires the isolation test", () => {
  const script = readText("../scripts/configure_github_branch_protection.sh");

  expect(script).toContain('"contexts": ["unit", "smoke-e2e", "isolation-e2e"]');
});
