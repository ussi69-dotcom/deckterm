// The Lucide icons DeckTerm ships (December audit: "the whole icon set
// (429 KB) for a few dozen icons"). The page used to load all of Lucide's
// icons; scripts/build-assets.ts now writes a copy of the same Lucide version
// that holds only the icons named in LUCIDE_ICONS below, and web/index.html
// loads that copy.
//
// The list is kept by hand, so scripts/build-assets.test.ts guards it:
// findIconNames() reads the page's code under web/ (not web/vendor/ or
// web/assets/) and the test fails when the code can ask for an icon that is
// not in the list, when the list holds an icon nothing asks for, and when
// some other word in the code is a Lucide icon name that is in neither list
// below (so a new way of naming an icon cannot slip past unnoticed).
//
// To add an icon: use it in web/, add its name to LUCIDE_ICONS, run
// "bun run assets:build" (a new file name under web/assets/, and
// web/index.html follows), and commit both.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Every Lucide icon name the page can ask for, sorted. */
export const LUCIDE_ICONS: readonly string[] = [
  "activity",
  "archive",
  "arrow-down",
  "arrow-down-to-line",
  "arrow-up",
  "arrow-up-from-line",
  "bell-ring",
  "bookmark",
  "bot",
  "chevron-down",
  "chevron-left",
  "chevron-right",
  "chevron-up",
  "circle",
  "circle-help",
  "clipboard",
  "clipboard-paste",
  "cloud-download",
  "columns-2",
  "copy",
  "copy-plus",
  "download",
  "ellipsis",
  "eye",
  "file",
  "file-code",
  "file-json",
  "file-plus",
  "file-symlink",
  "file-text",
  "files",
  "folder",
  "folder-git-2",
  "folder-input",
  "folder-open",
  "folder-plus",
  "folder-search",
  "folder-up",
  "git-branch",
  "help-circle",
  "history",
  "image",
  "info",
  "keyboard",
  "layout-grid",
  "layout-panel-left",
  "link",
  "list",
  "list-checks",
  "list-todo",
  "log-out",
  "maximize",
  "maximize-2",
  "menu",
  "message-square-text",
  "minimize-2",
  "minus",
  "panel-bottom",
  "panel-bottom-close",
  "panel-left-close",
  "panel-left-open",
  "panels-top-left",
  "plus",
  "refresh-cw",
  "rotate-ccw",
  "search",
  "server",
  "settings",
  "shield-check",
  "skip-forward",
  "sliders-horizontal",
  "sparkles",
  "square-arrow-out-up-right",
  "square-kanban",
  "square-pen",
  "square-terminal",
  "terminal",
  "terminal-square",
  "text-cursor-input",
  "trash-2",
  "type",
  "undo-2",
  "upload",
  "wrap-text",
  "x",
  "zap",
  "zoom-in",
  "zoom-out",
];

/**
 * Words in the page's code that happen to be Lucide icon names but are never
 * asked for as icons, each with where it is used instead.
 */
export const NOT_ICON_WORDS: Readonly<Record<string, string>> = {
  "app-window": "a keyboard-shortcut scope (keyboard-shortcuts.js)",
  bell: "a notification sound",
  cat: "a shell command named in a comment",
  "clipboard-list": "a CSS class",
  code: "an HTML element",
  container: "a debug field and a word in comments",
  cpu: "a server-stats id",
  diff: "a Git panel view and editor tab kind",
  dock: "a palette search keyword",
  dot: "a tab badge layout",
  edit: "a CSS class",
  engine: "a line of the Monitor's table of holders (host-monitor-view-services.js)",
  fish: "a file extension (file-type map)",
  focus: "a DOM event and a session action",
  folders: "a users-admin section",
  form: "an HTML element",
  fullscreen: "an action id (its icon is maximize-2)",
  gpu: "a palette search keyword",
  grid: "a window snap behaviour",
  group: "an ARIA role",
  home: "a layout host and a path segment in comments",
  kanban: "a palette search keyword",
  key: "a word in comments",
  lock: "a file extension (file-type map)",
  merge: "a Git status section",
  monitor: "an action id of the GPU figures (host-monitor.js)",
  "more-horizontal": "a key of the text fallbacks used only when Lucide failed to load (app.js)",
  mouse: "a pointer type",
  option: "an HTML element and ARIA role",
  palette: "an action id (its icon is search)",
  person: "an audit-trail filter field (audit-trail.js)",
  phone: "a layout variant",
  power: "a palette search keyword",
  presentation: "an ARIA role",
  radio: "an input type",
  repeat: "a clipboard drop reason",
  replace: "an upload choice",
  rows: "a list state and a word",
  save: "a dialog choice",
  scroll: "a DOM event and a tab layout",
  section: "an HTML element and a settings field",
  send: "a palette search keyword",
  shell: "a palette search keyword",
  sidebar: "a layout host and view variant",
  signal: "the stop signal of an upload (image-upload.js)",
  split: "a diff layout",
  "stroke-width": "an SVG attribute",
  summary: "a choice of what the Monitor's GPU charts show (host-monitor-data.js)",
  table: "an HTML element",
  text: "an input type",
  timeline: "a Git panel view",
  undo: "a field named in a comment",
  ungroup: "a palette search keyword",
  view: "an action id",
};

/** The key Lucide looks an icon up by: "folder-git-2" is "FolderGit2".
 *  The same conversion as Lucide's own toPascalCase. */
export function lucideKey(name: string): string {
  const camel = name.replace(/^([A-Z])|[\s-_]+(\w)/g, (_match, first, next) =>
    next ? next.toUpperCase() : first.toLowerCase(),
  );
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

// ---------------------------------------------------------------------------
// Building the subset from Lucide's own UMD file
// ---------------------------------------------------------------------------

/** The unminified UMD build the subset is cut from. */
export const LUCIDE_UMD_SOURCE = "dist/umd/lucide.js";

function indexOrThrow(text: string, needle: string, from = 0): number {
  const index = text.indexOf(needle, from);
  if (index < 0) {
    throw new Error("Lucide's UMD file no longer has the expected layout (" + JSON.stringify(needle) + ").");
  }
  return index;
}

/**
 * The subset file: Lucide's UMD wrapper and runtime code (createElement,
 * createIcons and their helpers) copied unchanged, followed by only the
 * icon definitions that the given names need, copied unchanged too. Names
 * that are Lucide aliases point at the icon they stand for, as in Lucide.
 * Throws for a name Lucide does not have.
 */
export function buildLucideSubset(umd: string, names: readonly string[], version: string): string {
  // Everything up to the first icon definition: licence header, UMD wrapper,
  // defaultAttributes, createElement and replaceElement.
  const firstIcon = umd.search(/\n  const [A-Z][A-Za-z0-9]* = \[/);
  if (firstIcon < 0 || firstIcon < umd.indexOf("const replaceElement")) {
    throw new Error("Lucide's UMD file no longer has the expected layout (icon definitions).");
  }
  const runtime = umd.slice(0, firstIcon + 1);

  const definitions = new Map<string, string>();
  // One line for an icon of one element, several lines for the others.
  for (const match of umd.matchAll(/^  const ([A-Z][A-Za-z0-9]*) = \[(?:[^\n]*\];|\n[\s\S]*?^  \];)\n/gm)) {
    definitions.set(match[1], match[0]);
  }

  // The icons object maps every name and alias to an icon definition.
  const aliasStart = indexOrThrow(umd, "  var iconAndAliases = /*#__PURE__*/Object.freeze({\n");
  const aliasEnd = indexOrThrow(umd, "\n  });\n", aliasStart);
  const target = new Map<string, string>();
  for (const match of umd.slice(aliasStart, aliasEnd).matchAll(/^    ([A-Za-z0-9]+): ([A-Za-z0-9]+),?$/gm)) {
    target.set(match[1], match[2]);
  }

  const createIconsStart = indexOrThrow(umd, "  const createIcons = (");
  const createIconsEnd = indexOrThrow(umd, "\n  };\n", createIconsStart) + "\n  };\n".length;
  const createIcons = umd.slice(createIconsStart, createIconsEnd);

  const keys = [...new Set(names.map(lucideKey))].sort();
  const used = new Set<string>();
  for (const key of keys) {
    const definition = target.get(key);
    if (!definition || !definitions.has(definition)) {
      throw new Error("Lucide " + version + " has no icon named " + key + ".");
    }
    used.add(definition);
  }
  // Definitions keep Lucide's order, so the file reads like the original.
  const iconCode = [...definitions].filter(([name]) => used.has(name)).map(([, code]) => code);

  return [
    runtime,
    "  // DeckTerm keeps " + keys.length + " of the " + target.size + " icon names (aliases included) of\n",
    "  // Lucide " + version + ": the ones listed in scripts/lucide-subset.ts. Made by\n",
    "  // scripts/build-assets.ts; the code above and the icons below are Lucide's own.\n\n",
    iconCode.join("\n"),
    "\n  var iconAndAliases = /*#__PURE__*/Object.freeze({\n    __proto__: null,\n",
    keys.map((key) => "    " + key + ": " + target.get(key)).join(",\n"),
    "\n  });\n\n",
    createIcons,
    "\n",
    keys.map((key) => "  exports." + key + " = " + target.get(key) + ";\n").join(""),
    "  exports.createElement = createElement;\n",
    "  exports.createIcons = createIcons;\n",
    "  exports.icons = iconAndAliases;\n\n}));\n",
  ].join("");
}

/** A new content gets a new name: /assets/ files with a version in the name
 *  are served as immutable, so the name carries a hash of the content. */
export function lucideSubsetFileName(content: Uint8Array | string, version: string): string {
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 12);
  return "lucide-" + version + "-subset-" + hash + ".js";
}

// ---------------------------------------------------------------------------
// Finding the icon names in the page's code
// ---------------------------------------------------------------------------

export type Found = Map<string, string[]>;

const NAME = "[a-z][a-z0-9-]*";
const QUOTED = new RegExp("([\"'\x60])(" + NAME + ")\\1", "g");

function add(found: Found, name: string, where: string): void {
  const list = found.get(name) ?? [];
  list.push(where);
  found.set(name, list);
}

/** The page's own code: .js and .html files under web/, without tests,
 *  web/vendor/ and web/assets/. Paths are relative to the repository. */
export function pageCodeFiles(repositoryRoot: string): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(join(repositoryRoot, dir)).sort().flatMap((name) => {
      const path = dir + "/" + name;
      if (path === "web/vendor" || path === "web/assets") return [];
      if (statSync(join(repositoryRoot, path)).isDirectory()) return walk(path);
      return /\.(?:js|mjs|html)$/.test(name) && !/\.test\.[cm]?js$/.test(name) ? [path] : [];
    });
  return walk("web");
}

/** The text between an opening bracket at "open" and its partner. */
function bracketed(text: string, open: number): string {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "\x60") quote = ch;
    else if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

function quotedNames(text: string): string[] {
  return [...text.matchAll(QUOTED)].map((match) => match[2]);
}

/**
 * The icon names the page's code asks for ("asked"), and every other quoted
 * word that is a Lucide icon name ("words"). The forms read as asking for an
 * icon:
 *   - a data-lucide="..." attribute (HTML, and JS templates: the quoted names
 *     inside a ${...} in it);
 *   - dataset.lucide = "..." and setAttribute("data-lucide", "...");
 *   - a key, variable or property whose name holds "icon", given a name with
 *     ":", "=" or "||" (icon: "bot", groupActionIcon: "minus",
 *     view.icon || "circle", GROUP_ICONS[group] || "chevron-right");
 *   - an object whose name holds "ICON" (a data map): its lower-case keys
 *     and its text values (FILE_ICON_GROUPS, COMMAND_PALETTE_GROUP_ICONS);
 *   - a call of a function whose name holds "icon": the names inside the
 *     call (createIconElement("download"), icon(cond ? "a" : "b"));
 *   - a function whose name holds "icon": the names it returns
 *     (fileIconName).
 * isIconName says whether Lucide has a name.
 */
export function findIconNames(
  repositoryRoot: string,
  isIconName: (name: string) => boolean,
): { asked: Found; words: Found } {
  const asked: Found = new Map();
  const words: Found = new Map();
  for (const path of pageCodeFiles(repositoryRoot)) {
    const text = readFileSync(join(repositoryRoot, path), "utf8");
    const lineOf = (index: number) => path + ":" + (text.slice(0, index).split("\n").length);
    const ask = (name: string, index: number) => add(asked, name, lineOf(index));

    for (const match of text.matchAll(/data-lucide\s*=\s*"([^"]*)"/g)) {
      if (match[1].includes("${")) for (const name of quotedNames(match[1])) ask(name, match.index);
      else ask(match[1], match.index);
    }
    for (const match of text.matchAll(new RegExp("(?:\\.lucide\\s*=|setAttribute\\(\\s*\"data-lucide\"\\s*,)\\s*([\"'])(" + NAME + ")\\1", "g"))) {
      ask(match[2], match.index);
    }
    for (const match of text.matchAll(new RegExp("\\b[\\w$]*icon[\\w$]*(?:\\[[^\\]\\n]*\\])?\\s*(?::|=|\\|\\|)\\s*([\"'\x60])(" + NAME + ")\\1", "gi"))) {
      ask(match[2], match.index);
    }
    for (const match of text.matchAll(/\b(?:const|let|var)\s+[\w$]*ICON[\w$]*\s*=\s*\{/g)) {
      const body = bracketed(text, match.index + match[0].length - 1);
      // Top-level entries only: nested lists (file extensions) are not names.
      let depth = 0;
      let top = "";
      for (const ch of body) {
        if ("([{".includes(ch)) depth++;
        else if (")]}".includes(ch)) depth--;
        else if (depth === 0) top += ch;
      }
      for (const entry of top.matchAll(new RegExp("(?:^|[,{\\s])([\"']?)([A-Za-z][\\w-]*)\\1\\s*:\\s*(?:([\"'])(" + NAME + ")\\3)?", "g"))) {
        // Keys are names only in lower case (FILE_ICON_GROUPS); capitalised
        // keys are labels (COMMAND_PALETTE_GROUP_ICONS) whose values are names.
        if (/^[a-z][a-z0-9-]*$/.test(entry[2])) ask(entry[2], match.index);
        if (entry[4]) ask(entry[4], match.index);
      }
    }
    for (const match of text.matchAll(/\b([\w$]*icon[\w$]*)\s*\(/gi)) {
      const args = bracketed(text, match.index + match[0].length - 1);
      const after = match.index + match[0].length + args.length + 1;
      if (/^\s*\{/.test(text.slice(after, after + 20))) {
        // A definition (function or method): the names its body returns.
        const open = text.indexOf("{", after);
        const body = bracketed(text, open);
        for (const ret of body.matchAll(new RegExp("(?:return|\\|\\|)\\s*([\"'])(" + NAME + ")\\1", "g"))) ask(ret[2], open);
      } else {
        // Other text in the call (a condition such as kind === "resume") is
        // not a name; only Lucide's names count here.
        for (const name of quotedNames(args)) if (isIconName(name)) ask(name, match.index);
      }
    }
    for (const match of text.matchAll(QUOTED)) {
      if (isIconName(match[2])) add(words, match[2], lineOf(match.index));
    }
  }
  for (const name of asked.keys()) words.delete(name);
  return { asked, words };
}
