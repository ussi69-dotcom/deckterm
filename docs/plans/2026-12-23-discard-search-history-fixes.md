# Discard, search and Git history: six defects of everyday use (delivery record)

Built on `fix/discard-search-history`. Each fix came with tests that failed before it. Rules first, then the limits
that stay.

## 1. Git panel: Discard removed what stood in the way

**What happened.** `git restore` removes whatever sits in the place of a file it writes back, or in the place of a
folder above that file, and says nothing. With `docs/guide.md` tracked, the folder `docs` moved away and a file of
the person's own named `docs` in its place, discarding the deletion of `docs/guide.md` removed that file. The mirror
case loses more: a folder (with ignored files, or a repository of its own) in the place of a deleted tracked file is
removed with everything in it. `git clean -f` errs the other way: it leaves an untracked folder that is a repository
of its own, exits 0, and the route answered that the folder was removed.

**The rules now** (`backend/git-discard-check.ts`, used by `POST /api/git/discard` after the status read and before
any git write):

- For every tracked entry that git can write back, the route looks at each part of the path, from the repository's
  top folder down. A leading part that exists and is not a real folder (a file, a symbolic link, a special file) is
  in the way. At the path itself a folder with something in it is in the way when the status says the file is
  deleted or changed its type in the work tree; a submodule, which is rightly a folder, is not.
- A submodule is refused, by its own path, by a path inside it, and when a folder of the request holds one with changes.
  `git restore` leaves it as it is and exits 0; with `submodule.recurse` it resets the files and the commit inside.
  Status shows it as a modified path (new commits, changed or untracked files inside), and a modified path that is a
  folder is a submodule. For a path inside one status lists nothing, so for such a path the route looks at every folder
  of it for a `.git`. Beside other paths of a folder, one whose new commit is staged is left and named in `staged`.
- An untracked folder is a repository of its own when its `.git` is a file or a link, or a folder that holds `HEAD`,
  and also when it is a bare one: `HEAD`, `objects` and `refs` lie at its top. Git takes a bare one for an ordinary
  folder, and `git clean` removes it.
- An untracked path that lies inside such a repository is refused too. Git lists the files of a repository that was
  made in a folder with tracked files as untracked files of the outer one, and `git clean` removes them. So the route
  looks at every folder between the path and the top folder. A tracked file there is discarded as anywhere else.
- The same holds for a repository deeper inside an untracked folder: git would keep it (a bare one it would remove)
  and remove what is around it. One `git status -uall` over the untracked folders of the request names such
  repositories, and for the bare ones the route looks into the folder of each listed file `HEAD`.
- A deletion that is staged and a new file (or folder) at the same path are two rows of the panel with one path. The
  Untracked row sends `untracked: true`, which limits the request to untracked entries: the new file is removed and
  the deletion stays staged. Without it nobody can tell which of the two is meant, and the request is refused.
  That refusal is for a path that fits both rows: the folder's own path with its slash (`x/` while the deletion of the
  file `x` is staged) fits the folder only, so the folder is removed and the deletion stays staged.
- A staged deletion with nothing at its path is brought back: the route unstages the deletion and restores the file. When
  the file is still there (kept, and perhaps ignored by git), or when something else is staged in its place (a file
  where its folder was, or files below its own path), the request is refused, because the text of the one or the other
  may be nowhere else.
- `git clean` runs first and `git restore` after it. An ignore file that is written back (a `.gitignore` at any depth, or
  a tracked file that `core.excludesFile` names) would change what `git clean` removes or keeps, so the rules on the
  disk, by which the person's list was made, decide. When the clean fails, nothing is restored, and the answer
  says that some of the untracked files may already have been removed. When the restore fails, the answer says that some
  of the changed files may already have been restored: git goes on after a file it cannot write, and a hook can fail
  after all of them. After a clean that worked it names the removed paths in `discarded.untracked`; there is no
  `discarded.tracked` in a failure. Files left because all their changes are staged are named in `staged` there too.
- A file with a merge conflict together with an untracked path is refused: git restores nothing then, and the untracked
  files would be gone already.
- A file added with `git add -N` is refused: the index holds its name and no text, and `git restore` would write that
  empty text over the only copy. Git shows such a file as added, renamed or copied on the side of the work tree.
- A file whose changes are all staged is left as it is, because its text on the disk is the one in the index. A request
  that names nothing else is refused. Beside other paths it is left out, and the answer names it in `staged`, not
  among the `discarded` paths: nothing of it can be lost, and a folder with one staged file can still be discarded.
- A request of which no path fits anything that can be discarded (ignored, not there, unchanged, or a tracked path with
  `untracked: true`) is refused as `nothing_to_discard`, and the page reads the list again. When one path fits, the
  others are only not named in the answer.
- Each of these cases refuses the **whole** request with 409, a reason (`path_in_the_way`, `nested_repository`,
  `staged_deletion`, `unresolved_conflict`, `intent_to_add`, `submodule`, `only_staged` when nothing else is named,
  `nothing_to_discard`), the paths and one sentence for the person. Nothing is restored and nothing is removed, also
  not the other paths of the same request. A look that fails refuses too.
- A requested path that is exactly an untracked file or link means "remove this one". The tracked entries that
  status lists below that name (`docs/guide.md` for the file `docs`) are neither restored nor looked at, unless
  another requested path names them or a folder above them.
- The look reads folder listings through the same executor as the file routes, so it is the same with and without
  per-user isolation, and no link is followed.
- Some disks keep the spelling of a name but find it under another one (upper and lower case, two Unicode forms).
  When only another spelling of a path part is listed, the route asks the disk once whether the tracked spelling is
  there; if it is, the listed entry is what stands at that place. When a link is among the listed ones, the question
  is about the entry itself, so a link that leads nowhere counts too.
- An untracked folder of which something stayed (git clean keeps ignored files, and a repository in an ignored
  folder) is not among the `discarded` paths of the answer; the answer names it in `kept`. The same holds for an
  untracked file that is still there, for example because it became ignored after the route's status. The route looks
  at the disk after git clean, with one listing for each folder that holds such a path; a look that fails counts as
  still there. The page says in one sentence that such a path is still on the disk.

**Limits that stay.** Something that appears in the way between the look and git's own work is not protected.
A submodule whose folder is missing has the status of a deleted file, so it is not refused: Git makes the folder again,
empty (with `submodule.recurse`, with its files), and nothing is lost. A path inside an ignored repository is refused
with the sentence for a submodule, because status lists neither.
A file added with `git add -N` and then deleted has the status of any deleted file, so it is not refused, and Discard
makes it again as an empty file, still added by name only. Its text went with the deletion, not with the Discard.
A `.git` folder that holds only `HEAD`, and a `.git` link that leads nowhere, are refused although git would remove
the folder: the link's target may only be away for the moment. When a folder lists two names that differ only in case
or in the Unicode form of their letters and the disk takes one of them for the tracked name, the request is refused,
because DeckTerm cannot tell which one. With per-user isolation every folder on the way to a tracked path costs one
call of the root helper, whose request takes one folder.

**An untracked folder with per-user isolation.** The route tells git to list untracked paths whatever the repository's
`status.showUntrackedFiles` says. Without isolation it asks for `-unormal`, which lists an untracked folder as one entry.
The root helper refuses that argument and takes `-uall`, in every release, so no administrator has to do anything; it
lists the files of the folder one by one. For a file the result is the same. The page names files only, so the
difference is for an API request that names a folder:

- the files in it that git does not ignore are removed, and `discarded.untracked` names each of them. The folder itself
  stays, with its subfolders, empty ones too, and with what git ignores. The answer does not name the folder in
  `kept` then, only a file of the list that is still there;
- a repository in it, a bare one too, refuses the whole request as before, and the sentence names the repository. The
  look at the folders above an untracked path finds it, because the path of each file is looked at;
- each subfolder with such files costs a call of the root helper before anything is removed and one after, and every file is an
  argument of the one `git clean`. A folder with very many subfolders takes long, and one with so many files that
  their names do not fit into one command (about 2 MB on Linux) cannot be discarded in one request: the call
  fails before git starts, and nothing is removed.

## 2. Search: results lost to DeckTerm's own folder

**What happened.** A search reads its folder with grep under three limits (500 results, 2 MB of output, 5 seconds)
and checks every match afterwards. Matches in DeckTerm's own state folder are dropped by that check, but until then
they counted against the limits, and the terminal logs in that folder match common words. A search from the home
folder could answer "No results" although files of the person matched.

**The rule now** (`searchOperands()` in `backend/server.ts`, without per-user isolation). When the search folder
holds the state folder, grep is not given that folder: it gets the entries of the folders from the search folder
down to the state folder, without the one that leads on to it. Of the state folder itself only the parts a search
may return stay (task worktrees, an allowed root inside it). grep treats a path it is given differently from one it
meets on its way, so only plain files and real folders are given (no link, pipe, socket or device), and no folder
of an excluded name. The check of every match afterwards is unchanged and stays the authority.

**When the old way is kept.** The search reads the state folder as before, and drops its matches afterwards, when
going around it would take more than 4000 folder entries or paths, or more than 512 KB of paths, when a folder on
the way cannot be listed, and when a folder on the way has a secret-looking name and holds plain files (for a path
it is given, grep compares a name pattern with the whole path).

**A limit that stays.** An entry that is a plain file at the look and becomes a link before grep reads it is
followed by grep; the check of every match afterwards still decides what the answer may hold.

## 3. Search: a folder named like an excluded one found nothing

Search leaves out folders named `.git`, `node_modules`, `dist`, `build`, `.next`, `out`, `target`, `coverage`
and `.cache`. grep applied those names to the folder the search starts in as well, so a search started in a folder
named `build` answered "No results". The names now apply only below the folder a person searches in.

## 4. Git history: real file names

`GET /api/git/commit-files` lists a commit's files with one fixed `git diff-tree` form, which the root helper of
per-user isolation allows as it is. Without `-z` git prints a name that holds a non-ASCII character, a double
quote, a backslash or a control character in quotes with escapes, and the page then asked for a file of that quoted
name. The server now reads such a name back exactly (`readGitPrintedName()`); a name that cannot be read back
(bytes that are not valid UTF-8) is left out rather than returned as a wrong path.

That form prints nothing for a merge commit. The server then asks for the difference to the commit's first parent, in
the same form, so a merge lists what it changed against that parent.

The form has no `--`, and git refuses a revision that is also the name of a file or folder in the folder it starts in.
So the server never sends the bare id: a commit is spelled `<commit>^{commit}`, a merge against its first parent
`<commit>^{commit}^-1` (without `^{commit}`, git would still compare the part before `^-1` with the names on the disk).
A folder named after a commit's id therefore changes nothing. Both spellings hold the id once and stay below the 128
characters that the root helper of every release takes, also with the 64 characters of a SHA-256 id.
With per-user isolation a branch or tag name of more than 119 characters does not fit with `^{commit}` and is sent as
it is, so a file or folder of the same name is then in its way. The question about a merge's first parent has no
shorter form: with a name of more than 116 characters the list of a merge fails. The page sends the id.

`GET /api/git/show` has to tell a file that is not there from a commit that is not, because git uses the same words for
both. It asks for the commit compared with itself, `<commit>^{commit}..<commit>^{commit}`: that works when the commit
and its own list of files can be read, and does not look at a parent. With per-user isolation this fits into the 128
characters for a name of up to 54, so for every SHA-1 id; for a SHA-256 id or a longer name the route asks for the list
of files as above and, where that list is empty (a merge, for which git does not read the merge's own list then), also
for the difference to the first parent. A commit whose own list cannot be read is therefore a failure there too. For a
file in a folder it then asks for that folder, `<commit>:<folder>`, and where git does not find that either, for the one
above it, up to the top folder: a list on the way that is there and cannot be read is a failure, not a file that is not
there. It asks for at most 20 folders and answers a failure beyond them.

In a repository cloned with `--depth`, git says of the parent of the oldest commit what it says of the side before a
first commit. Without per-user isolation the route then reads which parents the commit itself names
(`git log --no-walk --format=raw`) and whether the asked one is on the disk; when it is not, the answer is 409 with the
sentence that the history of this copy ends here. The root helper takes no form that tells this, so with per-user
isolation the answer stays "Commit not found", which the page shows as an empty side.

Three cases stay, each answered as a failure with git's words although the file is not there: a commit whose parent's
list of files is missing; a merge named by a branch or tag name of more than 116 characters, because the question about
the first parent does not fit then; and a file in a folder that is a submodule at that commit, because the submodule's
commit is not in this repository.

## 5. Git history: a failure is shown as a failure

`GET /api/git/log` ignored git's failure and answered an empty list, which the page showed as "No commits". It now
answers 400 with git's reason. A repository whose branch has no commit yet stays an empty list; it is told by the
first line of `git status --porcelain -b`, which git does not translate and the root helper allows. On the page the
history list, a commit's file list and the file timeline show the failure, also for an answer that holds no list,
and the rows shown always belong to the folder shown: a late answer for another folder is dropped.

## 6. Git history: a file name with two dots

The history of a file refused every path that contains `..` anywhere, so `[...slug].tsx` and `a..b.txt` had no
history. Only `..` as a whole part of the path is refused now.

## Tests

`backend/git-actions.test.ts` (discard, history routes and the two pure readers), `backend/files-search.test.ts`
(the operand list and the routes), `web/git-history-view.test.js` (the page's history and timeline),
`web/git-error.test.js` and `web/access-denied.test.js` (the refusal's sentence reaches the person),
`backend/services/slow-answers.test.ts` (the log route's limit).
