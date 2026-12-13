import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import * as DirPicker from "./dir-picker";

// Folder names come from the file system and can hold any character except
// "/": they must reach the folder picker as text, never as markup.
const HOSTILE = [
  "<img src=x onerror=alert(1)>",
  '"><b style="position:fixed;inset:0">x</b>',
  "'></a><a href=\"//example.invalid\">",
  "</span><script>1</script>",
];

// A document stub that records nodes and refuses markup: setting innerHTML
// on any element fails the test.
function fakeDoc() {
  const element = (tag) => {
    const node = {
      tag,
      className: "",
      textContent: "",
      dataset: {},
      children: [],
      appendChild(child) {
        this.children.push(child);
        return child;
      },
    };
    Object.defineProperty(node, "innerHTML", {
      set() {
        throw new Error("innerHTML used for file-system text");
      },
    });
    return node;
  };
  return {
    createElement: element,
    createTextNode: (text) => ({ tag: "#text", textContent: text }),
  };
}

for (const hostile of HOSTILE) {
  test(`breadcrumb keeps ${JSON.stringify(hostile)} as text and data-path`, () => {
    const path = `/srv/${hostile}`;
    const nodes = DirPicker.buildDirBreadcrumbNodes(fakeDoc(), path);
    const segments = path.split("/").filter(Boolean);
    // "/" link, then " / " and one link per folder; nothing else.
    expect(nodes.length).toBe(1 + segments.length * 2);
    expect(nodes[0]).toMatchObject({ tag: "a", textContent: "/" });
    expect(nodes[0].dataset.path).toBe("/");
    segments.forEach((segment, i) => {
      const separator = nodes[1 + i * 2];
      const link = nodes[2 + i * 2];
      expect(separator).toEqual({ tag: "#text", textContent: " / " });
      expect(link.tag).toBe("a");
      expect(link.children).toEqual([]);
      expect(link.textContent).toBe(segment);
      expect(link.dataset.path).toBe("/" + segments.slice(0, i + 1).join("/"));
    });
  });

  test(`folder row keeps ${JSON.stringify(hostile)} as text`, () => {
    const name = hostile;
    const row = DirPicker.createDirItem(fakeDoc(), name);
    expect(row.tag).toBe("div");
    expect(row.className).toBe("dir-item");
    expect(row.children).toEqual([]);
    expect(row.textContent).toBe(`📁 ${name}`);
  });
}

test("a folder name without slashes is one breadcrumb link, verbatim", () => {
  const name = "<img src=x onerror=alert(1)>";
  const nodes = DirPicker.buildDirBreadcrumbNodes(fakeDoc(), `/home/${name}`);
  const last = nodes[nodes.length - 1];
  expect(last.textContent).toBe(name);
  expect(last.dataset.path).toBe(`/home/${name}`);
});

test("ordinary paths give the same breadcrumb as before", () => {
  const nodes = DirPicker.buildDirBreadcrumbNodes(fakeDoc(), "/home/deploy/src");
  expect(
    nodes.map((n) => (n.tag === "a" ? [n.dataset.path, n.textContent] : n.textContent)),
  ).toEqual([
    ["/", "/"],
    " / ",
    ["/home", "home"],
    " / ",
    ["/home/deploy", "deploy"],
    " / ",
    ["/home/deploy/src", "src"],
  ]);
  expect(DirPicker.buildDirBreadcrumbNodes(fakeDoc(), "/").length).toBe(1);
  expect(DirPicker.createDirItem(fakeDoc(), "..").textContent).toBe("📁 ..");
});

test("app.js folder picker sets no markup from folder names", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const start = app.indexOf("  renderDirBreadcrumb(path) {");
  const end = app.indexOf("  selectDir() {", start);
  expect(start).toBeGreaterThan(0);
  const body = app.slice(start, end);
  // The only innerHTML left clears the list.
  const assignments = body.match(/innerHTML\s*=[^;]*;/g) || [];
  expect(assignments).toEqual(['innerHTML = "";']);
});
