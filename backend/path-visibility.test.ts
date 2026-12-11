import { expect, test } from "bun:test";
import { redactDoctorPaths } from "./onboarding-doctor";
import { statusRoots } from "./services/path-visibility";

// Round 3 (security review of audit 2026-12-11): the redaction of host paths
// for actors who may not see them. A path at the end of a sentence is still a
// path; a folder whose name only starts with the path is not.

function doctorWith(text: string) {
  const report = {
    status: "ok",
    stdout: text,
    stderr: "",
    checks: [
      { id: "x", status: "ok", message: text, raw: text, source: "config" },
    ],
    config: { allowedFileRoots: [] },
  };
  return redactDoctorPaths(report as never, [
    { path: "/srv/proj", label: "[allowed root]" },
  ]) as unknown as { stdout: string };
}

test("redactDoctorPaths replaces a path followed by punctuation or the end of a line", () => {
  const cases: Array<[string, string]> = [
    ["root at /srv/proj.", "root at [allowed root]."],
    ["/srv/proj, then", "[allowed root], then"],
    ["'/srv/proj'", "'[allowed root]'"],
    ['"/srv/proj"', '"[allowed root]"'],
    ["(/srv/proj)", "([allowed root])"],
    ["[/srv/proj]", "[[allowed root]]"],
    ["/srv/proj\nnext", "[allowed root]\nnext"],
    ["ends with /srv/proj", "ends with [allowed root]"],
    ["/srv/proj/sub/file.txt", "[allowed root]/sub/file.txt"],
    ["/srv/proj: missing", "[allowed root]: missing"],
  ];
  for (const [input, expected] of cases) {
    expect(doctorWith(input).stdout).toBe(expected);
  }
});

test("redactDoctorPaths leaves folders that only start with the path", () => {
  for (const input of ["/srv/proj.bak", "/srv/projects", "/srv/proj-old", "/srv/proj_2"]) {
    expect(doctorWith(input).stdout).toBe(input);
  }
});

test("a visible root inside a hidden home folder stays readable", () => {
  const report = {
    status: "ok",
    stdout: "/home/u/p and /home/u/x.",
    stderr: "",
    checks: [],
    config: { allowedFileRoots: [] },
  };
  const out = redactDoctorPaths(report as never, [
    { path: "/home/u/p", label: "/home/u/p" },
    { path: "/home/u", label: "[home]" },
  ]) as unknown as { stdout: string };
  expect(out.stdout).toBe("/home/u/p and [home]/x.");
});

test("statusRoots hides the path, the name and a path inside the warning of a root the actor may not see", () => {
  const roots = [
    {
      id: "root_a",
      name: "a",
      path: "/srv/a",
      status: "active",
      warning: null,
    },
    {
      id: "root_gone",
      name: "gone",
      path: "/srv/gone",
      status: "missing",
      warning: "Root /srv/gone is missing.",
    },
  ];
  expect(
    statusRoots(roots, { all: false, rootIds: new Set(["root_a"]) }, []),
  ).toEqual([
    { id: "root_a", name: "a", path: "/srv/a", status: "active", warning: null },
    {
      id: "root_gone",
      name: null,
      path: null,
      status: "missing",
      warning: "Root [allowed root] is missing.",
    },
  ]);
  expect(statusRoots(roots, { all: true }, [])).toEqual(roots);
});
