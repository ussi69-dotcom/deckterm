// Formats a failed /api/git/* JSON response into a single human-readable line.
// The backend returns { error, message } where `message` carries the real git
// reason (dirty tree, branch already checked out in another worktree, "nothing
// to commit", ...). The panels previously showed only the generic `error`,
// hiding that reason — surface it here.
// access-denied.js is loaded before this file in the browser; in bun tests we
// fall back to require so the modules stay independently testable.
function getAccessDenied() {
  if (typeof window !== "undefined" && window.AccessDenied) {
    return window.AccessDenied;
  }
  if (typeof require !== "undefined") {
    try {
      return require("./access-denied");
    } catch {
      return null;
    }
  }
  return null;
}

// A bare machine code ("isolation_busy") in `error` is never shown: the
// fallback names the action instead. `status` (the HTTP status, when the
// caller has it) lets a sign-in that ended (401) or a busy server (429) be
// explained too.
function isGitErrorCode(value) {
  return typeof value === "string" && /^[a-z][a-z0-9]*([_:.-][a-z0-9]+)+$/.test(value.trim());
}

function formatGitError(payload, fallback = "Git operation failed", status) {
  const denial = getAccessDenied()?.describeAccessDenied(
    payload,
    status ? { status } : undefined,
  );
  if (denial) {
    return denial.text;
  }
  const error = payload && payload.error;
  const base = (error && !isGitErrorCode(error) ? error : "") || fallback;
  const detail = ((payload && payload.message) || "").trim();
  if (detail && detail !== base) {
    return `${base}: ${detail}`;
  }
  return base;
}

// One side of a diff, from the answer of GET /api/git/show: `answer` is
// { status, body } (body null when it is no JSON), or null when no answer came.
// { text } is what the view draws, "" for a file that is not there at that
// commit; { error } is the sentence shown in place of the diff.
// `noCommitIsEmpty` is for the older side, where a missing commit is ordinary:
// the first commit has no parent, a new repository has no commit yet.
function gitShowSide(answer, { noCommitIsEmpty = false } = {}) {
  if (!answer) {
    return { error: "Could not reach the server. Check your connection, then try again." };
  }
  const { status, body } = answer;
  if (status === 200) {
    return typeof body?.content === "string"
      ? { text: body.content }
      : { error: "The server's answer could not be read." };
  }
  if (
    status === 404 &&
    (body?.error === "File not found at commit" ||
      (noCommitIsEmpty && body?.error === "Commit not found"))
  ) {
    return { text: "" };
  }
  return { error: formatGitError(body, "This version of the file could not be read", status) };
}

// The same for the file on the disk, from the answer of GET /api/files/content.
// A file that is not there is 404 with per-user isolation. Without it, it is a
// 403 like any refused path, and the field `missing` tells it from the others;
// the words "or does not exist" of the message do not (a link, for example).
function gitDiskSide(answer) {
  const { status, body } = answer || {};
  const notThere =
    (status === 404 && body?.reason === "not_found") ||
    (status === 403 && body?.missing === true);
  return notThere ? { text: "" } : gitShowSide(answer);
}

// The sentence of a Discard that worked but left untracked files or folders on
// the disk: `kept` of the answer of POST /api/git/discard. "" when nothing was.
function discardKeptNote(kept) {
  if (!Array.isArray(kept) || kept.length === 0) return "";
  return kept.length === 1
    ? `"${String(kept[0]).replace(/\/$/, "")}" is still on the disk because Git ignores it or could not remove it.`
    : `${kept.length} files or folders are still on the disk because Git ignores them or could not remove them.`;
}

// Thin wrapper kept for the checkout call-sites and their existing tests.
function formatGitCheckoutError(payload) {
  return formatGitError(payload, "Checkout failed");
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    discardKeptNote,
    formatGitError,
    formatGitCheckoutError,
    gitDiskSide,
    gitShowSide,
  };
}

if (typeof exports !== "undefined") {
  exports.discardKeptNote = discardKeptNote;
  exports.formatGitError = formatGitError;
  exports.formatGitCheckoutError = formatGitCheckoutError;
  exports.gitDiskSide = gitDiskSide;
  exports.gitShowSide = gitShowSide;
}
