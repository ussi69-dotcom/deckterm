// Pure helpers for the per-file Git timeline (commit history -> diff against a
// revision) in the Git panel right pane. DOM-free so they stay unit-testable in
// bun; app.js (GitManager) consumes them as browser globals, tests import the
// CommonJS exports (same pattern as git-scm.js).

// How many commits the page asks for. A list of that length may go on.
const TIMELINE_LIMIT = 50;

// Relative "time ago" label for an ISO date. Mirrors the existing
// GitManager.formatDate semantics (git-scm.js ships no date helper).
function relativeDate(isoDate) {
  if (!isoDate) return "";
  const date = new Date(isoDate);
  if (isNaN(date.getTime())) return "";
  const now = Date.now();
  const diffDays = Math.floor((now - date.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays <= 0) return "today";
  if (diffDays === 1) return "yesterday";
  if (diffDays < 7) return `${diffDays}d ago`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)}w ago`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo ago`;
  return `${Math.floor(diffDays / 365)}y ago`;
}

// Maps the /api/git/log?path= commits array into display rows for the timeline.
// Scope is current-path history only (renames/deletes out of scope, see
// revPairForCommit).
function buildTimelineEntries(logCommits) {
  const commits = Array.isArray(logCommits) ? logCommits : [];
  return commits.map((commit) => {
    const fullHash = commit.fullHash || commit.hash || "";
    const shortHash = commit.hash || (fullHash ? fullHash.slice(0, 7) : "");
    return {
      hash: fullHash,
      shortHash,
      message: commit.message || "",
      author: commit.author || "",
      date: commit.date || "",
      relativeDate: relativeDate(commit.date),
    };
  });
}

// The { ref, prevRef } pair to feed the diff editor for a given commit. `ref` is
// the commit itself (the "after" side); `prevRef` is what to diff against (the
// "before" side).
//
// The "before" side is the PREVIOUS revision of THIS file in the per-path log
// (`prevCommit`), i.e. the next-older commit that touched it — which is exactly
// per-file-timeline semantics. The last row has none listed: it diffs against
// the commit's parent (`<sha>~1`), and the server's answer says what that is:
// nothing (the commit that added the file, or a first commit), an older version
// (a cut list), or a history that ends here (a shallow copy). Both sides use the
// SAME path (current-path history only); the diff loader falls back to "" on
// whichever side the path is absent.
function refOf(commit) {
  if (!commit) return "";
  return String(commit.hash || commit.fullHash || commit || "");
}

function revPairForCommit(commit, prevCommit) {
  const ref = refOf(commit);
  return { ref, prevRef: prevCommit ? refOf(prevCommit) : `${ref}~1` };
}

const GitTimelineModule = {
  TIMELINE_LIMIT,
  relativeDate,
  buildTimelineEntries,
  revPairForCommit,
};

if (typeof window !== "undefined") {
  window.GitTimeline = GitTimelineModule;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = GitTimelineModule;
}

if (typeof exports !== "undefined") {
  exports.TIMELINE_LIMIT = TIMELINE_LIMIT;
  exports.relativeDate = relativeDate;
  exports.buildTimelineEntries = buildTimelineEntries;
  exports.revPairForCommit = revPairForCommit;
}
