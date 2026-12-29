// Pure source-control helpers for the Git panel (VS Code-grade UI). DOM-free
// so they stay unit-testable in bun; app.js (GitManager) consumes them as
// browser globals, tests import the CommonJS exports (same pattern as
// git-error.js).

// VS Code status letter for a /api/git/status file entry.
function statusLetter(file) {
  if (!file) return "?";
  // Merge conflict (Track D slice D3) — the server flags any unmerged XY code
  // (DD/AU/UD/UA/DU/AA/UU) as `conflicted`; this takes priority over every
  // other classification (a conflicted file is never staged/changes/untracked).
  if (file.conflicted) return "C";
  const raw = file.status || "";
  if (raw.startsWith("?") || file.unstagedStatus === "?" || file.untracked) {
    return "U";
  }
  if (file.isRenamed) return "R";
  return file.stagedStatus || file.unstagedStatus || raw[0] || "?";
}

// VS Code color class for a status letter.
function statusClass(letter) {
  switch (letter) {
    case "M":
      return "git-status-modified";
    case "A":
      return "git-status-added";
    case "D":
      return "git-status-deleted";
    case "U":
      return "git-status-untracked";
    case "R":
      return "git-status-renamed";
    case "C":
      return "git-status-conflict";
    default:
      return "";
  }
}

// Spoken form of a status letter (row aria-labels).
function statusWord(letter) {
  switch (letter) {
    case "M":
      return "modified";
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "U":
      return "untracked";
    case "R":
      return "renamed";
    case "C":
      return "conflict";
    default:
      return "changed";
  }
}

// Splits status files into the four Source Control groups. `merge` (conflicted
// files) is checked FIRST — a conflict takes priority over every other
// classification, mirroring statusLetter()'s precedence (Track D slice D3).
function groupStatusFiles(files) {
  const groups = { merge: [], staged: [], changes: [], untracked: [] };
  for (const file of files || []) {
    if (file.conflicted || file.section === "merge") {
      groups.merge.push({ ...file, staged: false, conflicted: true });
    } else if (file.section === "staged") {
      groups.staged.push({ ...file, staged: true });
    } else if (statusLetter(file) === "U") {
      groups.untracked.push({ ...file, staged: false, untracked: true });
    } else {
      groups.changes.push({ ...file, staged: false });
    }
  }
  return groups;
}

// "3↓ 2↑" sync indicator; empty string when in sync.
function syncLabel(ahead, behind) {
  const parts = [];
  if (behind > 0) parts.push(`${behind}↓`);
  if (ahead > 0) parts.push(`${ahead}↑`);
  return parts.join(" ");
}

// Decides which two document sources the diff editor compares for a file in
// the given mode. Kinds: "git-show" (ref via /api/git/show, INDEX = staged),
// "worktree" (read from disk via /api/files/content), "empty".
function diffSources(mode, file, commit) {
  // Merge conflict (Track D slice D3): ours (index stage 2) vs theirs (index
  // stage 3), both resolved through the gated /api/git/show STAGE2/STAGE3
  // sentinels — never the raw working file (which still has conflict markers).
  if (mode === "conflict") {
    return {
      original: { kind: "git-show", ref: "STAGE2" },
      modified: { kind: "git-show", ref: "STAGE3" },
    };
  }
  if (mode === "commit" && commit) {
    return {
      original: { kind: "git-show", ref: `${commit}~1` },
      modified: { kind: "git-show", ref: commit },
    };
  }
  if (mode === "staged") {
    return {
      original: { kind: "git-show", ref: "HEAD" },
      modified: { kind: "git-show", ref: "INDEX" },
    };
  }
  // working tree
  if (file && (file.untracked || statusLetter(file) === "U")) {
    return { original: { kind: "empty" }, modified: { kind: "worktree" } };
  }
  if (file && file.unstagedStatus === "D") {
    return {
      original: { kind: "git-show", ref: "INDEX" },
      modified: { kind: "empty" },
    };
  }
  return {
    original: { kind: "git-show", ref: "INDEX" },
    modified: { kind: "worktree" },
  };
}

// The diff side to show for the selected file once the file list is drawn
// anew (Git opened, a stage or an unstage). The working-tree diff of a file
// whose changes are all staged is empty, and so is the staged diff of a file
// with nothing staged: then the side that has the changes is shown. A file
// with changes on both sides, and the commit and conflict views, keep the mode.
// A staged deletion and a new file at its path are two rows with one path,
// each with one side; `untracked` says that the new file's row is selected.
function diffModeForSelection(mode, groups, path, untracked) {
  const listed = (key) =>
    (Array.isArray(groups?.[key]) ? groups[key] : []).some(
      (file) => file && file.path === path,
    );
  const stagedFiles = Array.isArray(groups?.staged) ? groups.staged : [];
  const unstaged =
    listed("changes") ||
    listed("untracked") ||
    stagedFiles.some((file) => file?.path === path && file.unstagedStatus);
  if (
    (mode === "working" || mode === "staged") &&
    listed("staged") &&
    listed("untracked")
  ) {
    return untracked ? "working" : "staged";
  }
  if (mode === "working" && listed("staged") && !unstaged) return "staged";
  if (mode === "staged" && !listed("staged") && unstaged) return "working";
  return mode;
}

// Splits a repo-relative path into the file name and its directory, for rows
// that show "name  dim/dir". An untracked directory entry ("docs/drafts/")
// keeps its trailing slash on the name so it still reads as a folder.
function splitRepoPath(path) {
  const raw = typeof path === "string" ? path : "";
  if (!raw) return { name: "", dir: "" };
  const trailing = raw.endsWith("/");
  const trimmed = trailing ? raw.slice(0, -1) : raw;
  const cut = trimmed.lastIndexOf("/");
  const name =
    (cut === -1 ? trimmed : trimmed.slice(cut + 1)) + (trailing ? "/" : "");
  const dir = cut === -1 ? "" : trimmed.slice(0, cut);
  return { name, dir };
}

// Display order for the file groups: groups that hold files come first (in
// their original order), empty groups follow as compact one-line headers.
// A section flagged `hideWhenEmpty` (Merge Conflicts) disappears when empty.
// Returns shallow copies with `empty` set; the input is not mutated.
function orderFileSections(sections) {
  const list = Array.isArray(sections) ? sections : [];
  const full = [];
  const empty = [];
  for (const section of list) {
    const files = Array.isArray(section?.files) ? section.files : [];
    if (files.length > 0) {
      full.push({ ...section, files, empty: false });
    } else if (!section?.hideWhenEmpty) {
      empty.push({ ...section, files, empty: true });
    }
  }
  return [...full, ...empty];
}

// True when a /api/git/status payload is the server's "this folder is not a
// git repository" probe result (HTTP 200, isRepository:false) rather than an
// operational failure. Older servers sent only the error string.
function isNotRepositoryStatus(data) {
  if (!data || typeof data !== "object") return false;
  if (data.isRepository === false) return true;
  return (
    typeof data.error === "string" && /not a git repository/i.test(data.error)
  );
}

// The remote/stash actions shown in the Git panel header (inline when there
// is room, otherwise in the overflow menu). `icon` is a lucide name; `glyph`
// is the text fallback rendered inside the <i> until lucide replaces it.
// `networkUnavailable`: the plain sentence when network git (pull, push,
// fetch) does not work in this mode (per-user isolation, plan slice I12);
// those three are then disabled with the sentence as their hint.
function gitSyncActions(sync, { networkUnavailable = "" } = {}) {
  const upstream = sync?.upstream || null;
  const actions = [
    {
      op: "pull",
      label: "Pull",
      title: upstream ? "Pull" : "Pull (no upstream branch)",
      icon: "arrow-down-to-line",
      glyph: "\u2193",
      disabled: !upstream,
    },
    {
      op: "push",
      label: upstream ? "Push" : "Publish branch",
      title: upstream ? "Push" : "Publish branch (push -u origin)",
      icon: "arrow-up-from-line",
      glyph: "\u2191",
      disabled: false,
    },
    {
      op: "fetch",
      label: "Fetch",
      title: "Fetch",
      icon: "cloud-download",
      glyph: "\u21e3",
      disabled: false,
    },
    {
      op: "stash",
      label: "Stash changes",
      title: "Stash changes",
      icon: "archive",
      glyph: "\u2261",
      disabled: false,
    },
  ];
  if (!networkUnavailable) return actions;
  return actions.map((action) =>
    action.op === "stash"
      ? action
      : { ...action, disabled: true, title: networkUnavailable },
  );
}

// Markup for the "current folder is not a git repository" state shared by the
// Git panel and the IDE Source Control view: an explanation plus a button
// (data-git-action="choose-folder") that the host wires to the working
// directory picker. `escape` is the host's HTML escaper; the path is
// user-controlled.
function notRepositoryStateHtml(cwd, escape) {
  const esc = typeof escape === "function" ? escape : (t) => String(t);
  const pathLine = cwd
    ? `<code class="git-empty-path" title="${esc(cwd)}">${esc(cwd)}</code>`
    : "";
  return `
    <div class="git-empty-state" role="status">
      <i data-lucide="folder-git-2" class="git-empty-icon" aria-hidden="true"></i>
      <p class="git-empty-title">Not a Git repository</p>
      <p class="git-empty-text">The current working folder is not inside a Git repository.</p>
      ${pathLine}
      <p class="git-empty-text">Switch to a project folder to see its changes.</p>
      <button type="button" class="btn btn-secondary git-empty-action" data-git-action="choose-folder">
        <i data-lucide="folder-open" aria-hidden="true"></i><span>Choose folder</span>
      </button>
    </div>`;
}

// Builds the folder tree for a group's files: { folders: Map, files: [] },
// each folder { name, fullPath, folders, files }. With `compact`, a folder
// that holds no files and exactly one sub-folder merges with it into one node
// named "a/b" (VS Code "compact folders"), which keeps deep paths from eating
// the row width on phones. fullPath always names the deepest folder.
function buildFileTree(files, options = {}) {
  const root = { folders: new Map(), files: [] };
  for (const file of Array.isArray(files) ? files : []) {
    const parts = String(file?.path || "").split("/");
    let node = root;
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i++) {
      const folder = parts[i];
      if (!folder) continue;
      prefix = prefix ? `${prefix}/${folder}` : folder;
      if (!node.folders.has(folder)) {
        node.folders.set(folder, {
          name: folder,
          fullPath: prefix,
          folders: new Map(),
          files: [],
        });
      }
      node = node.folders.get(folder);
    }
    node.files.push(file);
  }
  if (options.compact) compactFolders(root);
  return root;
}

function compactFolders(node) {
  const next = new Map();
  for (const folder of node.folders.values()) {
    let merged = folder;
    while (merged.files.length === 0 && merged.folders.size === 1) {
      const child = merged.folders.values().next().value;
      merged = {
        name: `${merged.name}/${child.name}`,
        fullPath: child.fullPath,
        folders: child.folders,
        files: child.files,
      };
    }
    compactFolders(merged);
    next.set(merged.name, merged);
  }
  node.folders = next;
}

// The file path of an entry that /api/git/status listed. git prints status
// paths from the repository's top folder (the answer's `root`), wherever the
// panel's folder is, so the path is joined to that top folder. Without a
// root (an older answer, or one gitStatusRoot() refused), or when the panel's
// folder does not lie inside the root as spelled (a link in the path), the
// path is joined to the panel's folder as before.
function gitStatusFilePath(panelCwd, statusPath, root) {
  const strip = (p) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);
  const cwd = strip(typeof panelCwd === "string" ? panelCwd : "");
  const top = typeof root === "string" && root.startsWith("/") ? strip(root) : "";
  const base =
    top && (cwd === top || cwd.startsWith(top === "/" ? "/" : `${top}/`))
      ? top
      : cwd;
  return `${base === "/" ? "" : base}/${statusPath}`;
}

// The repository's top folder a status answer offers for gitStatusFilePath():
// its `root`, only when the server says that folder lies inside the granted
// root (`rootInGrant: true`). An older server sends `root` without the flag
// and does not run git from the top folder, so the page keeps joining to its
// own folder then, and whenever the flag is not true.
function gitStatusRoot(status) {
  if (!status || typeof status.root !== "string" || !status.root) return null;
  if (status.rootInGrant !== true) return null;
  return status.root;
}

// The top folder git named in a status answer, the folder its status paths
// are relative to: the answer's `root` whether or not the panel's path calls
// may start there (`rootInGrant` true or false). A file's place is built from
// it and the file routes decide: a file inside the granted folder opens, one
// outside gets their explained refusal. An older answer without the flag
// gives null, so the page keeps its old join there.
function gitStatusTop(status) {
  if (!status || typeof status.root !== "string") return null;
  if (!status.root.startsWith("/")) return null;
  if (typeof status.rootInGrant !== "boolean") return null;
  return status.root;
}

// The file path of a status path: always joined to the top folder git named
// (gitStatusTop), never to the panel's folder when the two differ. Only when
// no top folder is known is the path joined to the panel's folder as before.
function gitTopFilePath(panelCwd, statusPath, top) {
  if (typeof top !== "string" || !top.startsWith("/")) {
    return gitStatusFilePath(panelCwd, statusPath, null);
  }
  const base = top.length > 1 && top.endsWith("/") ? top.slice(0, -1) : top;
  return `${base === "/" ? "" : base}/${statusPath}`;
}

// A file's path as the file history asks for it: relative to the top folder
// git named, as status paths are, because the server starts the history call
// in that folder (the same decision as the panel's path calls). null when the
// file is not inside that folder. Without a known top folder the path is
// relative to the panel's folder as before.
function gitTopRelPath(absPath, panelCwd, top) {
  if (typeof absPath !== "string" || !absPath) return null;
  const from =
    typeof top === "string" && top.startsWith("/")
      ? top
      : typeof panelCwd === "string"
        ? panelCwd
        : "";
  const base = from.length > 1 && from.endsWith("/") ? from.slice(0, -1) : from;
  if (!base) return null;
  const prefix = base === "/" ? "/" : `${base}/`;
  if (!absPath.startsWith(prefix) || absPath.length === prefix.length) {
    return null;
  }
  return absPath.slice(prefix.length);
}

// What the page says when the status answer could not tell where git's paths
// belong (`rootUnknown`): one sentence, for a toast after an action and in
// place for the file history and a diff tab.
const GIT_TOP_UNKNOWN_NOTICE =
  "Git is busy or did not answer in time, so DeckTerm cannot tell where this file is; try again in a moment.";

// True when a status answer says the server could not tell where the panel's
// path calls belong (git or the root helper busy, a call killed at its time
// limit, git not started). Then `root` is null, and the page must not build
// a file's place from the panel's folder either.
function gitStatusRootUnknown(status) {
  return !!status && status.rootUnknown === true;
}

// What the file history of the editor file `absPath` may ask for, given what
// the Git panel knows about the status of its folder `panelCwd`
// (`info`: { known, rootUnknown, top }):
// - { state: "loading" }: no status for this folder yet, so no request (a
//   path named from the panel's folder would be read from the top folder);
// - { state: "busy" }: the status could not tell the top folder;
// - { state: "path", path }: the file named from the top folder git named
//   (gitTopRelPath), or from the panel's folder where the status names no top
//   folder (not a repository, as before); path null when no file is open or
//   it lies outside that folder.
function gitHistoryTarget(absPath, panelCwd, info) {
  if (typeof absPath !== "string" || !absPath) {
    return { state: "path", path: null };
  }
  if (!info || info.known !== true) return { state: "loading" };
  if (info.rootUnknown === true) return { state: "busy" };
  return { state: "path", path: gitTopRelPath(absPath, panelCwd, info.top) };
}

// The top folder the page's status named (the status answer's `root`, as the
// server spelled it: GitManager's state.root, read through gitStatusTop()).
// Each action reads it once when it starts, in the same step as it takes the
// path, and never again after a wait (a status that arrives meanwhile would
// pair an old path with a new top folder). It is sent back with every Git panel path call (stage, unstage, discard, the
// diff and the history of a path, the resolve's stage step) as `gitTop`. The
// server refuses the call (`git_top_changed`) when the repository under the
// folder changed since that status, so a path listed by the old one never
// reaches another file. No top folder known: nothing is sent, and the server
// behaves as before.
function gitTopBody(top) {
  return typeof top === "string" && top.startsWith("/") ? { gitTop: top } : {};
}

// The same for a path call sent as a query (the diff and the history of a
// path): sets `gitTop` on the URLSearchParams when a top folder is known.
function withGitTopParam(params, top) {
  if (typeof top === "string" && top.startsWith("/")) params.set("gitTop", top);
  return params;
}

// True when the server refused a path call because the repository under the
// folder changed since the list was made: the page shows the server's
// message (formatGitError) and refreshes its status.
function isGitTopChanged(data) {
  return !!data && typeof data === "object" && data.reason === "git_top_changed";
}

// Shows GIT_TOP_UNKNOWN_NOTICE through the shared toast service.
function notifyGitTopUnknown() {
  if (typeof window === "undefined") return;
  window.ToastService?.show?.({
    key: "git-top-unknown",
    kind: "warning",
    title: GIT_TOP_UNKNOWN_NOTICE,
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    statusLetter,
    statusClass,
    groupStatusFiles,
    syncLabel,
    diffSources,
    diffModeForSelection,
    splitRepoPath,
    orderFileSections,
    isNotRepositoryStatus,
    gitSyncActions,
    buildFileTree,
    notRepositoryStateHtml,
    statusWord,
    gitStatusFilePath,
    gitStatusRoot,
    gitStatusTop,
    gitTopFilePath,
    gitTopRelPath,
    GIT_TOP_UNKNOWN_NOTICE,
    gitStatusRootUnknown,
    gitHistoryTarget,
    notifyGitTopUnknown,
    gitTopBody,
    withGitTopParam,
    isGitTopChanged,
  };
}

if (typeof exports !== "undefined") {
  exports.statusLetter = statusLetter;
  exports.statusClass = statusClass;
  exports.groupStatusFiles = groupStatusFiles;
  exports.syncLabel = syncLabel;
  exports.diffSources = diffSources;
  exports.splitRepoPath = splitRepoPath;
  exports.orderFileSections = orderFileSections;
  exports.isNotRepositoryStatus = isNotRepositoryStatus;
  exports.gitSyncActions = gitSyncActions;
  exports.buildFileTree = buildFileTree;
  exports.notRepositoryStateHtml = notRepositoryStateHtml;
  exports.statusWord = statusWord;
  exports.gitStatusFilePath = gitStatusFilePath;
  exports.gitStatusRoot = gitStatusRoot;
  exports.gitStatusTop = gitStatusTop;
  exports.gitTopFilePath = gitTopFilePath;
  exports.gitTopRelPath = gitTopRelPath;
  exports.GIT_TOP_UNKNOWN_NOTICE = GIT_TOP_UNKNOWN_NOTICE;
  exports.gitStatusRootUnknown = gitStatusRootUnknown;
  exports.gitHistoryTarget = gitHistoryTarget;
  exports.notifyGitTopUnknown = notifyGitTopUnknown;
  exports.gitTopBody = gitTopBody;
  exports.withGitTopParam = withGitTopParam;
  exports.isGitTopChanged = isGitTopChanged;
}
