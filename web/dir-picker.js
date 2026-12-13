// Folder picker ("Choose a folder" modal) nodes. Folder names come from the
// file system and can hold any character, so they are set with textContent
// and dataset, never as markup.
(function () {
  // The breadcrumb for an absolute path: "/" then " / name" per part. Each
  // part is an <a> whose data-path is the folder it leads to.
  function buildDirBreadcrumbNodes(doc, path) {
    const link = (target, text) => {
      const a = doc.createElement("a");
      a.dataset.path = target;
      a.textContent = text;
      return a;
    };
    const nodes = [link("/", "/")];
    let currentPath = "";
    for (const part of String(path || "").split("/").filter(Boolean)) {
      currentPath += "/" + part;
      nodes.push(doc.createTextNode(" / "), link(currentPath, part));
    }
    return nodes;
  }

  // One row of the folder list.
  function createDirItem(doc, name) {
    const el = doc.createElement("div");
    el.className = "dir-item";
    el.textContent = `📁 ${name}`;
    return el;
  }

  const DirPicker = { buildDirBreadcrumbNodes, createDirItem };

  if (typeof window !== "undefined") {
    window.DirPicker = DirPicker;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = DirPicker;
  }
})();
