import { test, expect } from "bun:test";
import { formatGitError, formatGitCheckoutError } from "./git-error";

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
