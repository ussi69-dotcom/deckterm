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

// The part of dependabot.yml that covers the root package.json and bun.lock.
const dependabotBunEntry = () => {
  const entries = readText("../.github/dependabot.yml").split(/^  - package-ecosystem: /m);
  const bun = entries.filter((entry) => entry.startsWith('"bun"'));
  expect(bun).toHaveLength(1);
  return bun[0];
};

test("a new major version of a server package is not part of the weekly pull request", () => {
  const entry = dependabotBunEntry();
  const leftOut = Object.fromEntries(
    [...entry.matchAll(/^ {6}- dependency-name: "([^"]+)"\n {8}update-types: \[([^\]]*)\]$/gm)].map((match) => [
      match[1],
      match[2],
    ]),
  );
  const serverPackages = JSON.parse(readText("../package.json")).dependencies;
  // Dependabot reads x.y.z as major.minor.patch also below 1.0.0: to it, 0.4
  // to 0.5 is a minor. A 0.x package may break there, so its minors go too.
  const expected = Object.fromEntries(
    Object.entries(serverPackages).map(([name, version]) => [
      name,
      /^\D*0\./.test(version)
        ? '"version-update:semver-minor", "version-update:semver-major"'
        : '"version-update:semver-major"',
    ]),
  );

  expect(Object.keys(expected).length).toBeGreaterThan(0);
  expect(leftOut).toEqual(expected);
});

test("bun-types is the Bun version every workflow installs, and the weekly update leaves it alone", () => {
  const installed = ["ci.yml", "deploy-main.yml", "release.yml"].flatMap((name) =>
    [...readText(`../.github/workflows/${name}`).matchAll(/^\s*bun-version:\s*(\S+)\s*$/gm)].map(
      (match) => match[1],
    ),
  );
  const types = JSON.parse(readText("../package.json")).devDependencies["bun-types"];

  expect(installed.length).toBeGreaterThan(0);
  expect([...new Set(installed)]).toEqual([types]);
  // An entry with no update-types leaves every version of the package out.
  expect(dependabotBunEntry()).toMatch(/^ {6}- dependency-name: "bun-types"\n(?! {8}update-types:)/m);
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

// --- The release workflow (installer plan, slice 12) ----------------------------

test("the release workflow runs only on a version tag and deploys nothing", () => {
  const release = readText("../.github/workflows/release.yml");

  expect(release).toMatch(/^on:\n  push:\n    tags:\n      - "v\*"\n\n/m);
  expect(release).not.toMatch(/branches:|pull_request|workflow_dispatch|workflow_run|schedule:/);
  for (const word of ["deploy_release", "rollback_release", "ssh ", "scp ", "environment:", "ENABLE_PROD_DEPLOY"]) {
    expect(release).not.toContain(word);
  }
  // No secret beyond the built-in token, and the token only for gh.
  expect(release).not.toContain("secrets.");
  expect(release.match(/github\.token/g)).toHaveLength(1);
  expect(release).toContain("GH_TOKEN: ${{ github.token }}");
});

test("the release workflow pins every action and runs on the pinned runner image", () => {
  const release = readText("../.github/workflows/release.yml");
  const uses = release.split("\n").filter((line) => /^\s*(-\s+)?uses:/.test(line));
  expect(uses.length).toBeGreaterThan(0);
  for (const line of uses) {
    expect(line).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  }
  const runners = release.split("\n").filter((line) => /^\s*runs-on:/.test(line));
  expect(runners.length).toBe(2);
  for (const line of runners) expect(line.trim()).toBe("runs-on: ubuntu-24.04");
  // Every checkout leaves no token behind in the git config.
  const checkouts = release.split("\n").filter((line) => line.includes("uses: actions/checkout@")).length;
  expect(release.match(/persist-credentials: false/g)).toHaveLength(checkouts);
});

test("the release workflow grants each job only what it needs", () => {
  const release = readText("../.github/workflows/release.yml");
  // Nothing by default; the test job reads; only the publish job writes.
  expect(release).toMatch(/^permissions: \{\}$/m);
  expect(release).not.toContain("write-all");
  const jobs = release.slice(release.indexOf("\njobs:\n"));
  const unit = jobs.slice(jobs.indexOf("\n  unit:\n"), jobs.indexOf("\n  publish:\n"));
  const publish = jobs.slice(jobs.indexOf("\n  publish:\n"));
  expect(unit).toContain("    permissions:\n      contents: read\n\n");
  expect(unit).not.toContain(": write");
  expect(publish).toContain(
    "    permissions:\n      contents: write\n      id-token: write\n      attestations: write\n\n",
  );
  expect(publish).toContain("    needs: unit\n");
});

test("the release workflow checks the tag, then builds from the tagged commit, attests and publishes", () => {
  const release = readText("../.github/workflows/release.yml");
  const unit = release.slice(release.indexOf("\n  unit:\n"), release.indexOf("\n  publish:\n"));
  const publish = release.slice(release.indexOf("\n  publish:\n"));
  const strict = 'bun run scripts/check-release-metadata.ts --tag "$TAG"';
  // The unit gate: the tag check, then the same steps as the CI unit job.
  for (const step of [strict, "bun run typecheck", "bun run typecheck:scripts", "bun run test:census", "bun run test:push", "bun run test:unit"]) {
    expect(unit).toContain(step);
  }
  const order = [
    strict,
    'bun run scripts/build-release.ts --commit "$GITHUB_SHA" --expect-version "${TAG#v}" --out "$out"',
    "uses: actions/attest-build-provenance@",
    "subject-path: ${{ steps.build.outputs.archive }}",
    'gh release create "$TAG" "$ARCHIVE" "$SUMS"',
    "--verify-tag",
  ].map((text) => publish.indexOf(text));
  for (const at of order) expect(at).toBeGreaterThan(0);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(release.match(/gh release create/g)).toHaveLength(1);
  // The tag reaches the shell only through an environment variable.
  expect(release).not.toMatch(/run:.*\$\{\{/);
  for (const line of release.split("\n")) {
    if (line.includes("${{ github.ref_name }}")) expect(line.trim()).toBe("TAG: ${{ github.ref_name }}");
  }
});

test("the release workflow pastes no input or event field into a shell command", () => {
  const lines = readText("../.github/workflows/release.yml").split("\n");
  let inRun = false;
  let runIndent = 0;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    const runStart = /^\s*(-\s+)?run:\s*(.*)$/.exec(line);
    if (runStart) {
      inRun = true;
      runIndent = indent;
      expect(runStart[2]).not.toContain("${{");
      continue;
    }
    if (inRun && line.trim() !== "" && indent <= runIndent) inRun = false;
    if (inRun) expect(line).not.toContain("${{");
  }
});

test("the release workflow attests and publishes one exact archive built outside the checkout", () => {
  const release = readText("../.github/workflows/release.yml");
  const publish = release.slice(release.indexOf("\n  publish:\n"));
  // A new, empty folder outside the checkout; mkdir fails if it exists.
  expect(publish).toContain('out="$RUNNER_TEMP/release"\n          mkdir "$out"\n');
  expect(publish).toContain('echo "archive=$out/deckterm-${TAG#v}.tar.gz" >>"$GITHUB_OUTPUT"');
  // The attestation names the archive by its exact path: no wildcard anywhere.
  const subjects = release.split("\n").filter((line) => /^\s*subject-(path|digest|name):/.test(line));
  expect(subjects.map((line) => line.trim())).toEqual(["subject-path: ${{ steps.build.outputs.archive }}"]);
  for (const line of subjects) expect(line).not.toMatch(/[*?[]/);
  // gh uploads exactly the built archive and its SHA256SUMS, handed over through env.
  expect(publish).toContain("ARCHIVE: ${{ steps.build.outputs.archive }}");
  expect(publish).toContain("SUMS: ${{ steps.build.outputs.sums }}");
  const create = publish.slice(publish.indexOf("gh release create"));
  expect(create.slice(0, create.indexOf("--verify-tag"))).not.toMatch(/[*?]/);
  expect(release).not.toMatch(/\bdist\//);
});

// 12 December 2026: a job failed at "Install tmux" because one third-party
// package source on the runner answered 403 to the refresh. The refresh may
// fail; the install and the version line still have to pass.
test("a failed package-list refresh does not fail a job that installs tmux", () => {
  for (const name of ["ci.yml", "deploy-main.yml", "release.yml"]) {
    const workflow = readText(`../.github/workflows/${name}`);
    const steps = workflow.split("- name: Install tmux").slice(1);
    expect({ name, steps: steps.length > 0 }).toEqual({ name, steps: true });
    for (const step of steps) {
      const body = step.slice(0, step.indexOf("\n\n"));
      expect(body).not.toMatch(/apt-get update\s*&&/);
      expect(body).toContain("sudo apt-get update ||");
      expect(body).toContain("sudo apt-get install -y tmux");
      expect(body).toContain("tmux -V");
    }
  }
});
