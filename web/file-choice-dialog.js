// One in-app question with a few choices and Cancel, in the look of the app's
// other file dialogs (the <dialog class="file-name-dialog"> of the Files
// panel), never the browser's confirm(). Used where a person would otherwise
// lose a file's content without being asked (audit item R6): an upload onto a
// name that is taken (file-explorer.js) and a save onto a file that changed on
// disk (file-editor.js).
//
// askChoice(options) resolves { choice, checked, value }:
//   choice   the id of the button pressed, or null for Cancel / Escape;
//   checked  the state of the optional checkbox ("do the same for the rest");
//   value    the text of the optional input (a new file name).
//
// The pure part, choiceDialogModel(), is unit-tested in bun; the DOM part
// needs a browser and is covered by the browser specs.

function choiceDialogModel(options = {}) {
  const choices = (Array.isArray(options.choices) ? options.choices : [])
    .filter((c) => c && typeof c.id === "string" && c.id && c.label)
    .map((c) => ({
      id: c.id,
      label: String(c.label),
      primary: Boolean(c.primary),
      danger: Boolean(c.danger),
      needsValue: Boolean(c.needsValue),
    }));
  return {
    title: String(options.title || ""),
    message: String(options.message || ""),
    details: (Array.isArray(options.details) ? options.details : [])
      .map((line) => String(line || ""))
      .filter(Boolean),
    choices,
    cancelLabel: String(options.cancelLabel || "Cancel"),
    checkbox:
      options.checkbox && options.checkbox.label
        ? { label: String(options.checkbox.label) }
        : null,
    input:
      options.input && options.input.label
        ? {
            label: String(options.input.label),
            value: String(options.input.value || ""),
          }
        : null,
    wide: Boolean(options.wide),
  };
}

// The name a person typed for "save under a new name": one plain name, no
// folder parts. Returns an error sentence or "" when it is fine.
function fileNameProblem(value) {
  const name = String(value || "").trim();
  if (!name) return "Enter a name.";
  if (name === "." || name === ".." || /[\\/\0]/.test(name))
    return "Enter a name without slashes; the file is saved in the same folder.";
  return "";
}

function askChoice(options = {}) {
  const doc =
    options.document || (typeof document !== "undefined" ? document : null);
  const model = choiceDialogModel(options);
  if (!doc || !doc.body) return Promise.resolve({ choice: null, checked: false, value: "" });
  const dialog = doc.createElement("dialog");
  if (typeof dialog.showModal !== "function")
    return Promise.resolve({ choice: null, checked: false, value: "" });
  const previouslyFocused = doc.activeElement;
  dialog.className = `file-name-dialog file-choice-dialog${model.wide ? " file-choice-dialog-wide" : ""}`;
  dialog.setAttribute("aria-label", model.title);
  if (options.testId) dialog.dataset.testid = options.testId;
  const form = doc.createElement("form");
  const heading = doc.createElement("h2");
  heading.textContent = model.title;
  const message = doc.createElement("p");
  message.textContent = model.message;
  form.appendChild(heading);
  form.appendChild(message);
  for (const line of model.details) {
    const p = doc.createElement("p");
    p.className = "file-name-dialog-location";
    p.textContent = line;
    form.appendChild(p);
  }
  if (options.content) {
    const holder = doc.createElement("div");
    holder.className = "file-choice-dialog-content";
    holder.appendChild(options.content);
    form.appendChild(holder);
  }
  let input = null;
  if (model.input) {
    const label = doc.createElement("label");
    label.textContent = model.input.label;
    input = doc.createElement("input");
    input.type = "text";
    input.name = "name";
    input.value = model.input.value;
    input.autocomplete = "off";
    input.spellcheck = false;
    label.appendChild(input);
    form.appendChild(label);
  }
  let checkbox = null;
  if (model.checkbox) {
    const label = doc.createElement("label");
    label.className = "file-choice-dialog-check";
    checkbox = doc.createElement("input");
    checkbox.type = "checkbox";
    label.appendChild(checkbox);
    label.appendChild(doc.createTextNode(model.checkbox.label));
    form.appendChild(label);
  }
  const error = doc.createElement("p");
  error.className = "file-name-dialog-error";
  error.setAttribute("role", "alert");
  form.appendChild(error);
  const actions = doc.createElement("div");
  actions.className = "file-name-dialog-actions";
  const cancel = doc.createElement("button");
  cancel.type = "button";
  cancel.textContent = model.cancelLabel;
  cancel.dataset.choice = "cancel";
  actions.appendChild(cancel);
  const buttons = model.choices.map((choice) => {
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = choice.label;
    button.dataset.choice = choice.id;
    if (choice.primary) button.className = "primary";
    if (choice.danger) button.classList.add("danger");
    actions.appendChild(button);
    return { button, choice };
  });
  form.appendChild(actions);
  dialog.appendChild(form);
  doc.body.appendChild(dialog);
  return new Promise((resolve) => {
    let finished = false;
    const finish = (choice) => {
      if (finished) return;
      finished = true;
      dialog.close();
      dialog.remove();
      if (previouslyFocused?.isConnected) previouslyFocused.focus?.();
      resolve({
        choice,
        checked: Boolean(checkbox?.checked),
        value: input ? input.value.trim() : "",
      });
    };
    cancel.addEventListener("click", () => finish(null));
    for (const { button, choice } of buttons) {
      button.addEventListener("click", () => {
        if (choice.needsValue && input) {
          const problem =
            typeof options.validate === "function"
              ? options.validate(input.value)
              : fileNameProblem(input.value);
          if (problem) {
            error.textContent = problem;
            input.setAttribute("aria-invalid", "true");
            input.focus();
            return;
          }
        }
        finish(choice.id);
      });
    }
    form.addEventListener("submit", (event) => event.preventDefault());
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(null);
    });
    // Keep the dialog's keystrokes out of shell shortcuts and surface handlers.
    dialog.addEventListener("keydown", (event) => event.stopPropagation());
    dialog.showModal();
    if (typeof options.onShown === "function") options.onShown(dialog);
    const first =
      input ||
      buttons.find((b) => b.choice.primary)?.button ||
      buttons[0]?.button ||
      cancel;
    first.focus();
  });
}

const FileChoiceDialog = { choiceDialogModel, fileNameProblem, askChoice };

if (typeof window !== "undefined") {
  window.FileChoiceDialog = FileChoiceDialog;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = FileChoiceDialog;
}
