import { expect, test } from "bun:test";
import { askChoice, choiceDialogModel, fileNameProblem } from "./file-choice-dialog.js";

// Audit item R6: the in-app question used where a file's content could
// otherwise be lost. The DOM part runs in the browser specs; here the model.

test("the model keeps only well-formed choices and defaults Cancel", () => {
  const model = choiceDialogModel({
    title: "This file already exists",
    message: '"a.txt" is already in this folder.',
    choices: [
      { id: "replace", label: "Replace, old one to Trash" },
      { id: "keep_both", label: "Keep both", primary: true },
      { id: "", label: "no id" },
      null,
    ],
    details: ["one", "", null, "two"],
  });
  expect(model.choices.map((c) => [c.id, c.primary])).toEqual([
    ["replace", false],
    ["keep_both", true],
  ]);
  expect(model.cancelLabel).toBe("Cancel");
  expect(model.details).toEqual(["one", "two"]);
  expect(model.checkbox).toBeNull();
  expect(model.input).toBeNull();
});

test("the optional checkbox and name input come through", () => {
  const model = choiceDialogModel({
    checkbox: { label: "Do the same for the rest" },
    input: { label: "File name", value: "a (mine).txt" },
    cancelLabel: "Back",
    wide: true,
  });
  expect(model.checkbox).toEqual({ label: "Do the same for the rest" });
  expect(model.input).toEqual({ label: "File name", value: "a (mine).txt" });
  expect(model.cancelLabel).toBe("Back");
  expect(model.wide).toBe(true);
});

test("a new file name is one plain name in the same folder", () => {
  expect(fileNameProblem("story (mine).md")).toBe("");
  expect(fileNameProblem("  ")).toBe("Enter a name.");
  expect(fileNameProblem("../x")).toContain("without slashes");
  expect(fileNameProblem("a/b")).toContain("without slashes");
  expect(fileNameProblem("..")).toContain("without slashes");
});

test("without a page to show it on, the question answers Cancel and never a choice", async () => {
  expect(await askChoice({ title: "t", choices: [{ id: "x", label: "X" }] })).toEqual({
    choice: null,
    checked: false,
    value: "",
  });
});
