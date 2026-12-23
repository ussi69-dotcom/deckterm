# Four places where unsaved or uncommitted work could be lost (delivery record)

Built on `fix/unsaved-work-losses`. Four defects of everyday use, each fixed with tests that failed before the fix,
and one addition (the browser's warning before the page is left).

## 1. Git panel: a file name was read as a pattern

**What happened.** The Git routes hand the paths of a request to git after `--`. Git reads such an argument as a
pattern: brackets, `*` and `?` match other files. With `[ab].txt`, `a.txt` and `b.txt` changed in one folder, a
Discard of `[ab].txt` alone restored all three, and the uncommitted text of `a.txt` and `b.txt` was gone. Stage and
Unstage acted on the neighbours too, and the diff and the history of such a file showed them. Names with brackets
are common (`[id].tsx`, `[slug]/page.js`).

**The rule now.** A path of a request names exactly one file or folder. `gitPathspecs()` in `backend/server.ts`
builds the arguments for git:

- a direct call marks each path with git's own `:(literal)`; a folder still covers everything below it;
- a call through the root helper (per-user isolation) passes the paths as they are: the helper already runs every
  git call with `GIT_LITERAL_PATHSPECS=1`, and with that set git takes the mark for a part of the name;
- an empty path stays unmarked: git refuses it, but would read a mark with nothing after it as the whole folder.

The routes that use it: the diff of a path, the status check for the diff of an untracked file, stage (and the
stage step of a conflict resolve), unstage, the history of a file, and the three git calls of discard. The JSON
answers keep the plain names.

**Why not the environment variable for every call.** A write runs the person's own git hooks, and a hook inherits
git's environment. With `GIT_LITERAL_PATHSPECS=1` a hook's own pattern (`git diff --cached -- '*.ts'`) would match
nothing, silently.

## 2. File editor: text typed during a save was marked as saved

**What happened.** A save sends the text as it is when the request starts. When the answer arrived, the editor
cleared its unsaved flag whatever had been typed meanwhile: the tab lost its unsaved state, autosave's timer was
stopped, and closing asked nothing. A second save that started during a running one (Ctrl+S twice, autosave during
a manual save) carried the old file time, was refused by the server, and opened the "The file changed on disk"
question about the person's own save.

**The rules now**, for the editor tab and the editor window alike (`web/file-editor.js`):

- the editor remembers the text it sent. After a successful save it always takes the new file time from the
  answer, and clears the unsaved flag only when the text still equals what was sent. Newer text keeps the flag; the
  tab's autosave is armed again; the window's status says "Saved. Newer text is not saved yet.";
- one save request at a time per editor (`createSingleSave`). A save asked for while one runs sends nothing by
  itself; when the running one has succeeded and the text differs from what it sent, exactly one more goes out,
  with the new file time. Every caller gets the outcome of the last request. After a failed or refused save
  nothing more is sent for that file by itself: the person was told, and the text stays unsaved. A save the
  person asked for another file, opened in the window meanwhile, still goes out;
- an answer belongs to the file it was sent for: when another file was opened in the window meanwhile, the answer
  does not touch that file's state;
- a file time is taken from an answer only when the answer has one (`takeFileTime`). A save without
  `expectedMtimeMs` is written without the check for changes on disk, so an answer whose body could not be read
  must not clear the time: the old one stays, the next save is refused as changed, and the person is asked;
- the "The file changed on disk" question works on the text the editor holds when the question is shown, not on
  the text at the moment of the refusal, so text typed in between is part of what "Keep mine" and "Save mine as a
  new file" write. While the question is open the editor cannot be typed into (a modal dialog). Text typed while
  the chosen save is on its way stays in the editor, marked as unsaved: after "Keep mine" the flag stays set;
  after "Save mine as a new file" the editor is not switched to the disk version and the file time is not taken,
  so the next save asks again.

## 3. Editor window: opening another file dropped unsaved text

**What happened.** `open()` replaced the open file's view without a check, while `close()` asked "Discard unsaved
changes?".

**The rules now.** `open()` asks the same question before it loads anything. A yes counts for the text it was
given for: right before the old view is replaced, `open()` asks again when the open file has unsaved text that is
not that text (typed while the other file was loading). Only the newest `open()` is shown: one that loads late
changes nothing, and closing the editor cancels a file that is still loading. `open()` returns whether the new
file is shown; `openFileInEditor` in `web/app.js` leaves the window and its title alone when it is not.

**The page is left.** No handler warned before a reload or a closed browser tab. One `beforeunload` handler now
asks the browser to warn, only while the editor window or an editor tab holds unsaved text
(`hasUnsavedEditorText`); with nothing unsaved it does nothing. Browsers show their own wording, and phones often
show none.

## 4. Merge conflicts: "Accept" cut a side at a line that looked like a marker

**What happened.** `web/merge-conflicts.js` took every line that starts with seven `=` for the separator and every
line that starts with seven `|` for the base marker. A side with a heading underline (`==========`) was split
there: "Accept ours" lost the underline and the text below it, "Accept theirs" kept our text and the real separator
line. The result was written and staged.

**The rules now.** Only the exact lines git writes with its default marker length are markers:

| Marker | Shape |
|---|---|
| start | seven `<`, then the end of the line, or a space and a label (which may be empty) |
| base (diff3, zdiff3) | seven `|`, then a space and a label |
| separator | exactly seven `=` |
| end | seven `>`, then the end of the line, or a space and a label (which may be empty) |

A longer row, or a row with other text glued on, is ordinary text. A file that can be read in more than one way is
refused and left as it is: a second line of exactly seven `=` inside one conflict, a row of seven `|` without a
label inside a conflict, a second base marker before the separator, a base section in only some of the conflicts,
and, as before, markers that are missing or out of order and an exact marker line outside any conflict. A
labelled base marker after the separator is text of their side: git writes the base section before the separator.
The Git panel offers no Accept buttons for a refused file; every refusal carries a plain sentence for the person.
The resolver does not throw on a file of very many lines.

**Stated limits.** Reading the file alone cannot tell these apart:

- a file in git's default style where the "ours" of every conflict (or of its only conflict) holds a line shaped
  like a labelled base marker (`||||||| text`) reads like a diff3 file, and the rest of each "ours" is dropped;
- a side that itself holds a whole conflict written out as text (an end marker, a start marker and a separator,
  in that order, as in a document about conflicts) reads as two conflicts;
- a file whose git attribute `conflict-marker-size` is not 7 has markers of another length: it gets no buttons,
  and if it also holds a complete seven-character conflict as its own text, the buttons would act on that text.

## Tests

- `backend/git-actions.test.ts`: discard of a tracked and of an untracked name with brackets, discard of a file
  named `*`, stage, unstage, the stage step of a resolve, the three diffs, the diff of an untracked file, the
  history, a folder and `.`, a repository inside the repository, the empty path, and the helper's two modes.
- `web/file-editor.test.js`: text typed during a save (tab and window), two saves at once in every outcome, the
  changed-on-disk question with text typed before it and during its save, `open()` over unsaved text, and
  `hasUnsavedEditorText`. `web/file-explorer.test.js`: a file the editor did not show gets no window title.
- `web/merge-conflicts.test.js`: heading underlines in either side, longer rows as text, every refusal, a real
  diff3 conflict, the longer markers git nests in a base section, CRLF and a missing final newline byte for byte,
  and the message the Git panel shows.
