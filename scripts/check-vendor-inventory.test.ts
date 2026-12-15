import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { checkVendorInventory, INVENTORY_FILE } from "./check-vendor-inventory.ts";

const repositoryRoot = resolve(import.meta.dir, "..");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function vendorEntry(path: string, content: string) {
  return {
    path,
    name: "example",
    version: "1.0.0",
    versionEvidence: "banner comment",
    source: "https://example.test/example-1.0.0.tgz",
    license: "MIT",
    update: "replace the file and record the new checksum",
    bytes: Buffer.byteLength(content),
    sha256: sha256(content),
  };
}

const piece = {
  name: "example tool",
  version: "2.0",
  where: "scripts/build-example.sh",
  source: "https://example.test/example-2.0.tar.gz",
  license: "ISC",
  integrity: "SHA-256 pinned in the script",
  update: "change the version and the checksum in the script",
  pins: [{ file: "scripts/build-example.sh", text: 'EXAMPLE_VERSION="2.0"' }],
};

/** A small repository: two vendored files, one pinned script and an
 *  inventory that matches them, unless a test changes something. */
function makeTree(): { root: string; inventory: any; write: (path: string, text: string) => void; saveInventory: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vendor-inv-"));
  folders.push(root);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write("web/vendor/lib.min.js", "console.log('lib 1.0.0');\n");
  write("web/vendor/lib.css", ".lib { color: red; }\n");
  write("scripts/build-example.sh", 'EXAMPLE_VERSION="2.0"\n');
  const inventory = {
    schemaVersion: 1,
    webVendor: {
      files: [
        vendorEntry("web/vendor/lib.css", ".lib { color: red; }\n"),
        vendorEntry("web/vendor/lib.min.js", "console.log('lib 1.0.0');\n"),
      ],
    },
    otherPieces: [structuredClone(piece)],
  };
  const saveInventory = () => write(INVENTORY_FILE, JSON.stringify(inventory, null, 2));
  saveInventory();
  return { root, inventory, write, saveInventory };
}

describe("third-party inventory", () => {
  test("every file under web/vendor/ of this repository is listed with its current SHA-256", () => {
    expect(checkVendorInventory(repositoryRoot)).toEqual([]);
  });

  test("a tree that matches its inventory passes", () => {
    expect(checkVendorInventory(makeTree().root)).toEqual([]);
  });

  test("a vendored file whose content changed is reported with both checksums", () => {
    const tree = makeTree();
    tree.write("web/vendor/lib.min.js", "console.log('lib 1.0.1');\n");
    const problems = checkVendorInventory(tree.root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith("web/vendor/lib.min.js has SHA-256 " + sha256("console.log('lib 1.0.1');\n"));
  });

  test("a changed byte count is reported even when the length differs", () => {
    const tree = makeTree();
    tree.write("web/vendor/lib.css", ".lib { color: blue; }\n");
    const problems = checkVendorInventory(tree.root);
    expect(problems.some((p) => p.startsWith("web/vendor/lib.css has 22 bytes; the inventory records 21"))).toBe(true);
    expect(problems.some((p) => p.startsWith("web/vendor/lib.css has SHA-256"))).toBe(true);
  });

  test("a file under web/vendor/ that the inventory does not list is reported, also in a sub-folder", () => {
    const tree = makeTree();
    tree.write("web/vendor/new-addon.min.js", "x");
    tree.write("web/vendor/extra/inner.js", "y");
    expect(checkVendorInventory(tree.root)).toEqual([
      "web/vendor/extra/inner.js is not listed in " + INVENTORY_FILE + ": record its name, version, source, licence and SHA-256",
      "web/vendor/new-addon.min.js is not listed in " + INVENTORY_FILE + ": record its name, version, source, licence and SHA-256",
    ]);
  });

  test("a listed file that no longer exists is reported", () => {
    const tree = makeTree();
    rmSync(join(tree.root, "web/vendor/lib.css"));
    expect(checkVendorInventory(tree.root)).toEqual([
      "web/vendor/lib.css is listed in " + INVENTORY_FILE + " but does not exist",
    ]);
  });

  test("a link under web/vendor/ is refused even when its target matches", () => {
    const tree = makeTree();
    rmSync(join(tree.root, "web/vendor/lib.css"));
    tree.write("elsewhere/lib.css", ".lib { color: red; }\n");
    symlinkSync(join(tree.root, "elsewhere/lib.css"), join(tree.root, "web/vendor/lib.css"));
    expect(checkVendorInventory(tree.root)).toEqual(["web/vendor/lib.css is a link; web/vendor/ holds plain files only"]);
  });

  test("an entry without its version, source, licence or a well-formed checksum is reported", () => {
    const tree = makeTree();
    delete tree.inventory.webVendor.files[0].version;
    tree.inventory.webVendor.files[0].license = " ";
    tree.inventory.webVendor.files[1].sha256 = "ABC";
    tree.saveInventory();
    const problems = checkVendorInventory(tree.root);
    expect(problems).toContain("web/vendor/lib.css: the inventory gives no version, license");
    expect(problems).toContain('web/vendor/lib.min.js: "sha256" must be 64 lowercase hexadecimal characters');
  });

  test("a path outside web/vendor/ or listed twice is reported", () => {
    const tree = makeTree();
    tree.inventory.webVendor.files.push(vendorEntry("web/vendor/../app.js", "z"));
    tree.inventory.webVendor.files.push(tree.inventory.webVendor.files[0]);
    tree.saveInventory();
    const problems = checkVendorInventory(tree.root);
    expect(problems).toContain("web/vendor/../app.js: a listed path must be a plain path inside web/vendor/");
    expect(problems).toContain("web/vendor/lib.css is listed twice");
  });

  test("a pin whose text left its file is reported, so the inventory follows the script", () => {
    const tree = makeTree();
    tree.write("scripts/build-example.sh", 'EXAMPLE_VERSION="2.1"\n');
    expect(checkVendorInventory(tree.root)).toEqual([
      'example tool: scripts/build-example.sh no longer contains "EXAMPLE_VERSION=\\"2.0\\""; update the inventory with the new version',
    ]);
  });

  test("an other piece without its integrity note is reported", () => {
    const tree = makeTree();
    delete tree.inventory.otherPieces[0].integrity;
    tree.saveInventory();
    expect(checkVendorInventory(tree.root)).toEqual(["example tool: the inventory gives no integrity"]);
  });

  test("a missing or broken inventory is one plain problem", () => {
    const tree = makeTree();
    rmSync(join(tree.root, INVENTORY_FILE));
    expect(checkVendorInventory(tree.root)[0]).toStartWith(INVENTORY_FILE + " is missing or is not valid JSON");
    tree.write(INVENTORY_FILE, "{");
    expect(checkVendorInventory(tree.root)[0]).toStartWith(INVENTORY_FILE + " is missing or is not valid JSON");
  });

  test("the command exits 1 and prints the problem for a changed file, 0 for this repository", () => {
    const tree = makeTree();
    tree.write("web/vendor/lib.min.js", "changed");
    const script = join(import.meta.dir, "check-vendor-inventory.ts");
    const bad = Bun.spawnSync([process.execPath, "--no-env-file", script, tree.root]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("web/vendor/lib.min.js has SHA-256");
    const good = Bun.spawnSync([process.execPath, "--no-env-file", script, repositoryRoot]);
    expect(good.stderr.toString()).toBe("");
    expect(good.exitCode).toBe(0);
  });
});

// The update notices (.github/dependabot.yml). Dependabot opens pull requests
// that bump dependencies; these tests keep it weekly, on the dev branch, with a
// small limit, and keep the packages whose copies live in web/ in their own
// group, because bumping one of them also needs "bun run assets:build" (or a
// rebuild of web/vendor/codemirror.js) and fails CI until that is done.
describe("dependency update notices", () => {
  const config = Bun.YAML.parse(readFileSync(join(repositoryRoot, ".github/dependabot.yml"), "utf8")) as any;
  const packageJson = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8"));
  const globMatches = (pattern: string, name: string) =>
    new RegExp("^" + pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&")).join(".*") + "$").test(name);
  const matchesAny = (patterns: string[] | undefined, name: string) => (patterns ?? []).some((p) => globMatches(p, name));

  test("covers the root packages, the browser-test packages and the workflow actions, weekly, on dev, with a limit", () => {
    const targets = config.updates.map((u: any) => u["package-ecosystem"] + " " + u.directory).sort();
    expect(targets).toEqual(["bun /", "github-actions /", "npm /tests"]);
    for (const update of config.updates) {
      expect(update.schedule.interval).toBe("weekly");
      expect(update["target-branch"]).toBe("dev");
      expect(update["open-pull-requests-limit"]).toBeGreaterThanOrEqual(1);
      expect(update["open-pull-requests-limit"]).toBeLessThanOrEqual(5);
    }
  });

  test("packages copied into web/ get their own group and stay out of the other root groups", () => {
    const bun = config.updates.find((u: any) => u["package-ecosystem"] === "bun");
    const groups = bun.groups;
    expect(groups.runtime["dependency-type"]).toBe("production");
    expect(groups.development["dependency-type"]).toBe("development");
    const copied = Object.keys(packageJson.devDependencies).filter(
      (name) => ["lucide", "diff2html", "@fontsource/jetbrains-mono", "codemirror"].includes(name) || name.startsWith("@codemirror/"),
    );
    expect(copied.length).toBeGreaterThan(5);
    for (const name of copied) {
      expect({ name, inBundles: matchesAny(groups["browser-bundles"].patterns, name) }).toEqual({ name, inBundles: true });
      expect({ name, excludedFromDevelopment: matchesAny(groups.development["exclude-patterns"], name) }).toEqual({
        name,
        excludedFromDevelopment: true,
      });
    }
    for (const name of Object.keys(packageJson.devDependencies).filter((n) => !copied.includes(n))) {
      expect({ name, inBundles: matchesAny(groups["browser-bundles"].patterns, name) }).toEqual({ name, inBundles: false });
    }
  });
});

// The licence line of "Packages installed by Bun" is free text, and it once
// said that all four runtime packages are MIT while web-push is MPL-2.0. This
// case reads what the installed packages declare, so the line cannot drift
// again: each runtime package with its own licence, and every licence that
// occurs among the packages they bring in.
describe("licences of the packages a release archive carries", () => {
  type PackageFile = {
    license?: unknown;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };

  function readPackage(folder: string): PackageFile | null {
    try {
      return JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as PackageFile;
    } catch {
      return null;
    }
  }

  // Where a package's dependency is installed: nearest node_modules first.
  function findInstalled(from: string, name: string): string | null {
    let folder = from;
    for (;;) {
      const candidate = join(folder, "node_modules", name);
      if (readPackage(candidate)) return candidate;
      const parent = dirname(folder);
      if (parent === folder || !folder.startsWith(repositoryRoot)) return null;
      folder = parent;
    }
  }

  test("the inventory names each runtime package's licence and every licence below them", () => {
    const root = readPackage(repositoryRoot);
    const direct = Object.keys(root?.dependencies ?? {}).sort();
    expect(direct.length).toBeGreaterThan(0);

    const declared = new Map<string, string>();
    const below = new Set<string>();
    const seen = new Set<string>();
    const queue: { folder: string; name: string; depth: number }[] = [];
    for (const name of direct) {
      const folder = findInstalled(repositoryRoot, name);
      expect(folder, name + " is installed").not.toBeNull();
      queue.push({ folder: folder!, name, depth: 0 });
    }
    while (queue.length > 0) {
      const { folder, name, depth } = queue.shift()!;
      if (seen.has(folder)) continue;
      seen.add(folder);
      const file = readPackage(folder)!;
      expect(typeof file.license, name + " declares a licence").toBe("string");
      if (depth === 0) declared.set(name, String(file.license));
      else below.add(String(file.license));
      // An optional package that is not installed is not in a release either.
      for (const dependency of Object.keys({ ...file.optionalDependencies, ...file.dependencies })) {
        const found = findInstalled(folder, dependency);
        if (found) queue.push({ folder: found, name: dependency, depth: depth + 1 });
        else expect(Object.keys(file.dependencies ?? {}), dependency + " of " + name).not.toContain(dependency);
      }
    }

    const inventory = JSON.parse(readFileSync(join(repositoryRoot, INVENTORY_FILE), "utf8")) as {
      otherPieces: { name: string; license: string }[];
    };
    const entry = inventory.otherPieces.find((piece) => piece.name === "Packages installed by Bun");
    expect(entry).toBeDefined();
    for (const [name, license] of declared) {
      expect(entry!.license, name).toContain(name + " (" + license + ")");
    }
    for (const license of below) {
      expect(entry!.license, "a licence among the packages they bring in").toContain(license);
    }
  });
});
