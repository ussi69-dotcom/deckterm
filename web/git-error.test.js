import { test, expect } from "bun:test";
import { forbiddenRootDetail } from "../backend/forbidden-root";
import { discardKeptNote, formatGitError, formatGitCheckoutError, gitDiskSide, gitShowSide } from "./git-error";

test("formatGitCheckoutError surfaces the git stderr reason", () => {
  expect(
    formatGitCheckoutError({
      error: "Checkout failed",
      message:
        "error: Your local changes to the following files would be overwritten",
    }),
  ).toBe(
    "Checkout failed: error: Your local changes to the following files would be overwritten",
  );
});

test("formatGitCheckoutError falls back to the error when no stderr is present", () => {
  expect(formatGitCheckoutError({ error: "Checkout failed" })).toBe(
    "Checkout failed",
  );
});

test("formatGitCheckoutError uses a default for an empty payload", () => {
  expect(formatGitCheckoutError({})).toBe("Checkout failed");
  expect(formatGitCheckoutError(null)).toBe("Checkout failed");
});

test("formatGitCheckoutError does not duplicate when stderr equals the error", () => {
  expect(
    formatGitCheckoutError({
      error: "Checkout failed",
      message: "Checkout failed",
    }),
  ).toBe("Checkout failed");
});

test("formatGitCheckoutError ignores whitespace-only stderr", () => {
  expect(
    formatGitCheckoutError({ error: "Checkout failed", message: "  \n  " }),
  ).toBe("Checkout failed");
});

test("formatGitError surfaces the commit reason from the message", () => {
  expect(
    formatGitError(
      {
        error: "Commit failed",
        message: 'nothing to commit (use "git add" to track)',
      },
      "Commit failed",
    ),
  ).toBe('Commit failed: nothing to commit (use "git add" to track)');
});

test("formatGitError uses the provided fallback for an empty payload", () => {
  expect(formatGitError({}, "Commit failed")).toBe("Commit failed");
  expect(formatGitError(null, "Stage failed")).toBe("Stage failed");
});

test("formatGitError defaults the fallback when none is given", () => {
  expect(formatGitError({})).toBe("Git operation failed");
});

test("access-denial payloads format as the friendly explanation", () => {
  const text = formatGitError(
    {
      error: "Forbidden path",
      reason: "no_matching_root",
      path: "/srv/elsewhere",
    },
    "Git status failed",
  );
  expect(text).toContain("/srv/elsewhere");
  expect(text.toLowerCase()).toContain("registered");
});

test("a Git panel path call refused for its top folder shows the server's sentence", () => {
  const message =
    "This folder is inside a repository whose top folder cannot be used from here (it lies outside the folder you have access to, belongs to another repository, or the server's root helper is older than this release). Open the Git panel in the repository's top folder.";
  expect(
    formatGitError(
      { error: "Git restore failed", reason: "git_top_unavailable", message },
      "Discard failed",
    ),
  ).toBe(`Git restore failed: ${message}`);
});

test("a refused discard shows the server's sentence about what is in the way", () => {
  const message =
    '"docs" is a file now, where the folder of "docs/guide.md" has to be. Move or delete it, then discard again.';
  expect(
    formatGitError(
      { error: "Discard refused", reason: "path_in_the_way", paths: ["docs"], message },
      "Discard failed",
    ),
  ).toBe(`Discard refused: ${message}`);
});

test("a discard that left something names the one path, or the number of more, and is silent otherwise", () => {
  expect(discardKeptNote(["notes.txt"])).toBe(
    '"notes.txt" is still on the disk because Git ignores it or could not remove it.',
  );
  expect(discardKeptNote(["docs/drafts/"])).toBe(
    '"docs/drafts" is still on the disk because Git ignores it or could not remove it.',
  );
  expect(discardKeptNote(["a.txt", "b/"])).toBe(
    "2 files or folders are still on the disk because Git ignores them or could not remove them.",
  );
  for (const none of [undefined, null, [], "a.txt"]) expect(discardKeptNote(none)).toBe("");
});


// M8: a bare code in `error` (the 429 of a busy root helper) never reaches
// the person; with the status, a busy server and an ended sign-in are
// explained.
test("formatGitError leaves out a bare code and keeps the server's detail", () => {
  expect(
    formatGitError(
      { error: "isolation_busy", message: "The helper is busy, try again" },
      "Git status failed",
    ),
  ).toBe("Git status failed: The helper is busy, try again");
  expect(formatGitError({ error: "isolation_busy" }, "Git status failed")).toBe("Git status failed");
});

test("formatGitError explains a 429 and a 401 when the caller has the status", () => {
  expect(formatGitError({ error: "isolation_busy" }, "Git status failed", 429)).toContain("Wait a moment");
  expect(formatGitError(null, "Commit failed", 401).toLowerCase()).toContain("sign");
  // Without a status the old reading stays.
  expect(formatGitError({ error: "Commit failed" }, "Commit failed")).toBe("Commit failed");
});

test("formatGitError: a refusal of the isolation resolver reads as a sentence", () => {
  const text = formatGitError(
    { error: "OS isolation denied", reason: "actor_source_untrusted", surface: "git" },
    "Git status failed",
  );
  expect(text).toContain("own Unix account");
  expect(text).not.toContain("OS isolation denied");
});

// One side of a diff, from the answer of GET /api/git/show: only a file that
// is not there at that commit is an empty side.
test("gitShowSide: the text of the file, also an empty one", () => {
  expect(gitShowSide({ status: 200, body: { content: "one\n" } })).toEqual({ text: "one\n" });
  expect(gitShowSide({ status: 200, body: { content: "" } })).toEqual({ text: "" });
});

test("gitShowSide: a file that is not there at the commit is an empty side", () => {
  expect(gitShowSide({ status: 404, body: { error: "File not found at commit" } })).toEqual({ text: "" });
});

test("gitShowSide: a commit or a repository that is not there is a failure", () => {
  const noCommit = { status: 404, body: { error: "Commit not found" } };
  const noRepository = { status: 404, body: { error: "Not a git repository" } };
  expect(gitShowSide(noCommit)).toEqual({ error: "Commit not found" });
  expect(gitShowSide(noRepository)).toEqual({ error: "Not a git repository" });
  // The side before the first commit: there the missing commit is ordinary.
  expect(gitShowSide(noCommit, { noCommitIsEmpty: true })).toEqual({ text: "" });
  expect(gitShowSide(noRepository, { noCommitIsEmpty: true })).toEqual({ error: "Not a git repository" });
  // A 404 of something else than the route (no JSON) says nothing of the file.
  expect(gitShowSide({ status: 404, body: null }, { noCommitIsEmpty: true })).toEqual({
    error: "This version of the file could not be read",
  });
});

test("gitShowSide: any other failure carries the server's sentence", () => {
  const message = "This repository was cloned only in part.";
  expect(gitShowSide({ status: 409, body: { error: "Git show failed", message } })).toEqual({
    error: `Git show failed: ${message}`,
  });
  // Also of the older side: the edge of a shallow copy is not a first commit.
  expect(gitShowSide({ status: 409, body: { error: "Git show failed", message } }, { noCommitIsEmpty: true })).toEqual({
    error: `Git show failed: ${message}`,
  });
  expect(gitShowSide({ status: 502, body: { error: "Git show failed", message: "fatal: odd" } })).toEqual({
    error: "Git show failed: fatal: odd",
  });
  expect(gitShowSide({ status: 502, body: null })).toEqual({
    error: "This version of the file could not be read",
  });
  expect(gitShowSide({ status: 400, body: { error: "Path required" } })).toEqual({ error: "Path required" });
  expect(gitShowSide({ status: 429, body: { error: "isolation_busy" } }).error).toContain("Wait a moment");
});

test("gitShowSide: a 403 is explained as every refusal is", () => {
  const body = { error: "Forbidden path", reason: "no_matching_root", path: "/srv/elsewhere" };
  expect(gitShowSide({ status: 403, body })).toEqual({ error: formatGitError(body, "", 403) });
  expect(gitShowSide({ status: 403, body }).error).toContain("/srv/elsewhere");
});

test("gitShowSide: no answer, or one that cannot be read, is a failure", () => {
  expect(gitShowSide(null)).toEqual({
    error: "Could not reach the server. Check your connection, then try again.",
  });
  for (const body of [null, {}, { content: null }]) {
    expect(gitShowSide({ status: 200, body })).toEqual({ error: "The server's answer could not be read." });
  }
});

// The file on the disk, from the answer of GET /api/files/content: only a file
// that is not there is an empty side.
const refusedPath = (path, options, more) => ({
  status: 403,
  body: {
    error: "Forbidden path",
    reason: "no_matching_root",
    ...forbiddenRootDetail({ path, subject: "path", ...options }),
    ...more,
  },
});

test("gitDiskSide: the text of the file, also an empty one", () => {
  expect(gitDiskSide({ status: 200, body: { content: "one\n" } })).toEqual({ text: "one\n" });
  expect(gitDiskSide({ status: 200, body: { content: "" } })).toEqual({ text: "" });
});

test("gitDiskSide: a file that is not there is an empty side, in both answers the server has for it", () => {
  // With per-user isolation.
  expect(gitDiskSide({ status: 404, body: { error: "Cannot read file", reason: "not_found" } })).toEqual({ text: "" });
  // Without it: the refusal of a path, with the server's word that it is not there.
  for (const mayBeMissing of [true, false]) {
    expect(gitDiskSide(refusedPath("/srv/repo/gone.txt", { mayBeMissing }, { missing: true }))).toEqual({ text: "" });
  }
});

test("gitDiskSide: a refused path is a failure, whatever its name says", () => {
  for (const answer of [
    refusedPath("/srv/elsewhere"),
    refusedPath("/srv/elsewhere", { scope: "granted" }),
    refusedPath("/srv/this or does not exist. txt"),
    // A link that leads outside or nowhere, a folder that may not be entered.
    refusedPath("/srv/repo/link", { mayBeMissing: true }),
    refusedPath("/srv/repo/link", { mayBeMissing: true }, { missing: "yes" }),
    { status: 403, body: { error: "Forbidden path", reason: "no_matching_root" } },
    { status: 403, body: { error: "Cannot read file", reason: "permission" } },
    { status: 403, body: { error: "DeckTerm account disabled", reason: "user_disabled" } },
  ]) {
    const side = gitDiskSide(answer);
    expect(side).toEqual({ error: formatGitError(answer.body, "This version of the file could not be read", 403) });
    expect(side.error).not.toBe("");
  }
});

test("gitDiskSide: any other failure carries the server's sentence", () => {
  for (const [status, error] of [
    [400, "Not a file"],
    [400, "Cannot read file"],
    [413, "File too large to edit"],
    [415, "Binary file cannot be edited"],
    [500, "Internal Server Error"],
  ]) {
    expect(gitDiskSide({ status, body: { error } })).toEqual({ error });
  }
  expect(gitDiskSide({ status: 503, body: { error: "Cannot read file", reason: "broker_unavailable" } }).error).toContain(
    "is not answering",
  );
  // A 404 of something else than the route says nothing of the file.
  for (const body of [null, {}]) {
    expect(gitDiskSide({ status: 404, body })).toEqual({ error: "This version of the file could not be read" });
  }
});

test("gitDiskSide: no answer, or one that cannot be read, is a failure", () => {
  expect(gitDiskSide(null)).toEqual(gitShowSide(null));
  for (const body of [null, {}, { content: null }]) {
    expect(gitDiskSide({ status: 200, body })).toEqual({ error: "The server's answer could not be read." });
  }
});
