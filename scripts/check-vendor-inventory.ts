// Third-party inventory check (December audit, row S10). DeckTerm ships some
// third-party files that the package manager does not install: the terminal
// library xterm.js and its add-ons and the CodeMirror editor bundle in
// web/vendor/, plus a few pinned downloads and copied rule files. They are
// listed, with version, source, licence and how to update them, in
// third-party-inventory.json at the repository root.
//
// This check reads that file and says what does not match:
//   - every file under web/vendor/ must be listed, and every listed file must
//     exist as a plain file (no link) with the recorded byte count and SHA-256;
//   - every other piece names its "pins": a text that must appear in a named
//     file (for example the tmux checksum in scripts/build-tmux.sh), so the
//     inventory cannot drift from the script or file that really pins it.
// A file under web/vendor/ is never edited by hand: when one changes on
// purpose (an upgrade, a rebuild of the editor bundle), record its new
// version, byte count and SHA-256 in the inventory in the same change.
//
// Reads files only, uses no network, prints one line per problem and exits 1
// when there is any.
//
//   bun run scripts/check-vendor-inventory.ts [<folder>]   (default: this repository)
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

export const INVENTORY_FILE = "third-party-inventory.json";
export const VENDOR_FOLDER = "web/vendor";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VENDOR_FIELDS = ["path", "name", "version", "versionEvidence", "source", "license", "update"] as const;
const PIECE_FIELDS = ["name", "version", "where", "source", "license", "integrity", "update"] as const;

type Problems = string[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function missingTextFields(entry: Record<string, unknown>, fields: readonly string[]): string[] {
  return fields.filter((field) => typeof entry[field] !== "string" || (entry[field] as string).trim() === "");
}

/** Every entry under the vendor folder, as paths relative to the repository
 *  ("web/vendor/..."), with the kind of each one. Folders are walked. */
function vendorEntries(root: string, problems: Problems): { path: string; kind: "file" | "link" | "other" }[] {
  const entries: { path: string; kind: "file" | "link" | "other" }[] = [];
  const walk = (rel: string) => {
    let names: string[];
    try {
      names = readdirSync(join(root, rel));
    } catch (error) {
      problems.push(`${rel} cannot be listed (${(error as NodeJS.ErrnoException)?.code ?? "error"})`);
      return;
    }
    for (const name of names.sort()) {
      const childRel = rel + "/" + name;
      const info = lstatSync(join(root, childRel));
      if (info.isSymbolicLink()) entries.push({ path: childRel, kind: "link" });
      else if (info.isDirectory()) walk(childRel);
      else if (info.isFile()) entries.push({ path: childRel, kind: "file" });
      else entries.push({ path: childRel, kind: "other" });
    }
  };
  walk(VENDOR_FOLDER);
  return entries;
}

export function checkVendorInventory(root: string): Problems {
  const problems: Problems = [];
  let inventory: unknown;
  try {
    inventory = JSON.parse(readFileSync(join(root, INVENTORY_FILE), "utf8"));
  } catch (error) {
    return [`${INVENTORY_FILE} is missing or is not valid JSON (${error instanceof Error ? error.message : String(error)})`];
  }
  if (!isRecord(inventory) || inventory.schemaVersion !== 1) {
    return [`${INVENTORY_FILE} must be an object with "schemaVersion": 1`];
  }
  const vendor = inventory.webVendor;
  if (!isRecord(vendor) || !Array.isArray(vendor.files)) {
    return [`${INVENTORY_FILE} has no "webVendor": { "files": [...] } list`];
  }

  const listed = new Map<string, Record<string, unknown>>();
  vendor.files.forEach((entry: unknown, index: number) => {
    if (!isRecord(entry)) {
      problems.push(`webVendor.files[${index}] is not an object`);
      return;
    }
    const missing = missingTextFields(entry, VENDOR_FIELDS);
    const label = typeof entry.path === "string" ? entry.path : `webVendor.files[${index}]`;
    if (missing.length) problems.push(`${label}: the inventory gives no ${missing.join(", ")}`);
    if (typeof entry.sha256 !== "string" || !SHA256_PATTERN.test(entry.sha256)) {
      problems.push(`${label}: "sha256" must be 64 lowercase hexadecimal characters`);
    }
    if (!Number.isInteger(entry.bytes) || (entry.bytes as number) < 0) {
      problems.push(`${label}: "bytes" must be a whole number`);
    }
    if (typeof entry.path !== "string") return;
    const path = entry.path;
    if (!path.startsWith(VENDOR_FOLDER + "/") || path.split("/").some((name) => name === "" || name === "." || name === "..")) {
      problems.push(`${path}: a listed path must be a plain path inside ${VENDOR_FOLDER}/`);
      return;
    }
    if (listed.has(path)) problems.push(`${path} is listed twice`);
    listed.set(path, entry);
  });

  const present = vendorEntries(root, problems);
  const presentPaths = new Set(present.map((entry) => entry.path));
  for (const entry of present) {
    if (entry.kind === "link") problems.push(`${entry.path} is a link; web/vendor/ holds plain files only`);
    else if (entry.kind === "other") problems.push(`${entry.path} is not a plain file`);
    else if (!listed.has(entry.path)) {
      problems.push(`${entry.path} is not listed in ${INVENTORY_FILE}: record its name, version, source, licence and SHA-256`);
    }
  }
  for (const [path, entry] of listed) {
    if (!presentPaths.has(path)) {
      problems.push(`${path} is listed in ${INVENTORY_FILE} but does not exist`);
      continue;
    }
    if (present.find((item) => item.path === path)?.kind !== "file") continue;
    const content = readFileSync(join(root, path));
    if (Number.isInteger(entry.bytes) && content.byteLength !== entry.bytes) {
      problems.push(`${path} has ${content.byteLength} bytes; the inventory records ${entry.bytes}`);
    }
    const actual = createHash("sha256").update(content).digest("hex");
    if (typeof entry.sha256 === "string" && SHA256_PATTERN.test(entry.sha256) && actual !== entry.sha256) {
      problems.push(`${path} has SHA-256 ${actual}; the inventory records ${entry.sha256}`);
    }
  }

  const pieces = inventory.otherPieces;
  if (!Array.isArray(pieces)) {
    problems.push(`${INVENTORY_FILE} has no "otherPieces" list`);
    return problems;
  }
  pieces.forEach((piece: unknown, index: number) => {
    if (!isRecord(piece)) {
      problems.push(`otherPieces[${index}] is not an object`);
      return;
    }
    const label = typeof piece.name === "string" ? piece.name : `otherPieces[${index}]`;
    const missing = missingTextFields(piece, PIECE_FIELDS);
    if (missing.length) problems.push(`${label}: the inventory gives no ${missing.join(", ")}`);
    if (piece.pins === undefined) return;
    if (!Array.isArray(piece.pins)) {
      problems.push(`${label}: "pins" must be a list`);
      return;
    }
    for (const pin of piece.pins) {
      if (!isRecord(pin) || typeof pin.file !== "string" || typeof pin.text !== "string" || pin.text === "") {
        problems.push(`${label}: each pin needs a "file" and a non-empty "text"`);
        continue;
      }
      let text: string;
      try {
        text = readFileSync(join(root, pin.file), "utf8");
      } catch {
        problems.push(`${label}: the pinned file ${pin.file} cannot be read`);
        continue;
      }
      if (!text.includes(pin.text)) {
        problems.push(`${label}: ${pin.file} no longer contains ${JSON.stringify(pin.text)}; update the inventory with the new version`);
      }
    }
  });
  return problems;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length > 1 || args.some((arg) => arg.startsWith("--"))) {
    console.error("Usage: bun run scripts/check-vendor-inventory.ts [<folder>]");
    process.exit(1);
  }
  const problems = checkVendorInventory(resolve(args[0] ?? join(import.meta.dir, "..")));
  for (const problem of problems) console.error(problem);
  process.exit(problems.length ? 1 : 0);
}
