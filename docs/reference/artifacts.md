# Artifacts

Where generated pages and reports go, how an organization shares them through one Git repository, and what publishing checks. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

`artifacts/` in a workspace holds output: HTML reports, dashboards, Markdown that
a tool generated. Docs that a person reviews belong in the
[shared context](context.md). A workspace keeps its artifacts in one of three
ways:

| Way | Set in | Who sees them |
|---|---|---|
| local folder | nothing; the default | you, on this machine; they may be lost |
| the organization's repository | `artifacts` in the profile's `gojo.json` | everyone who can read that repository |
| a repository of the workspace's own | `artifacts.repo` in `domain.json` | everyone who can read that repository |

## One repository for the organization

The profile names the repository, so every workspace on it takes part:

```json
{
  "schemaVersion": 1,
  "name": "acme-dev",
  "organization": "acme",
  "artifacts": { "repo": "git@git.example.com:acme/artifacts.git", "ref": "main" }
}
```

`ref` is `main` when left out. The repository can be empty. Each workspace has
one top-level folder in it, named after its team; `artifacts.folder` in
`domain.json` gives another name.

`gojo sync` then:

1. clones the repository once per organization, to
   `<gojo home>/<organization>/artifacts/`. Only the folders of the workspaces on
   this machine are checked out;
2. makes `artifacts/` in the workspace a link to its folder there, and adds the
   link to `.gitignore`;
3. adds the folder to `permissions.additionalDirectories` in the workspace's
   `.claude/settings.local.json`, because it is outside the workspace. Claude Code
   can then edit there like in the workspace. `--no-agents` skips this.

You and your agents keep writing to `artifacts/`. `gojo artifacts path` prints
the path.

Two clones of the same workspace on one machine share the folder, and both may
write in it. A command that you run inside the folder acts on the clone that was
synced last. Two different workspaces can't have the same folder: gojo says so and
asks for another `artifacts.folder`.

To change `artifacts.folder`, edit `domain.json`, run `gojo sync --update-lock` and
commit both files. Teammates run `gojo sync` after they pull. Until that sync the link
leads to the old folder: gojo says so, and `gojo artifacts publish` refuses. The sync
makes a link to the new folder and doesn't move your files. It lists the ones in the old
folder that were never published, so that you can move them.

### When a folder is already there

gojo replaces only an empty `artifacts/`. When it has files, is tracked by the
workspace repository or is a link that gojo didn't make, it stays as it is, and
`gojo sync` and `gojo doctor` say what to do: move what you want to share to the
shared folder, move the rest aside, remove `artifacts/` and run `gojo sync`.

### Publish

    gojo artifacts status                  # what is not published yet
    gojo artifacts publish -m "Load test of the shop API"

`publish` makes one commit with your workspace's folder on top of the newest
state of the branch, and pushes it. It never forces a push and never includes
another workspace's folder. Without `-m` the message is `update N files`. When
teammates changed the same folder, gojo merges file by file.

The answer counts the files and names the ones that are deleted for everyone, up to
ten of them:

```text
==> published shop/: 0 files added, 1 changed, 1 deleted; commit e39efc9e237f on main
  deleted for everyone:
  - shop/old.html
```

It publishes nothing, and leaves your files alone, when:

- you and a teammate changed the same part of a file, or the same binary file; see
  [Conflicts](#conflicts);
- the secret scan finds something, or a file has the name of a credential file;
- a file is larger than `artifacts.maxFileMiB` in `domain.json` (25 by default,
  1 to 500);
- there is a symbolic link or another Git repository in the folder;
- you added or changed a file in a `.claude` folder. Its settings, hooks and skills
  would work on the computer of everyone who gets them;
- `.gitattributes` gives a file a filter, as Git LFS does. Git would then store
  something else than the file, and gojo couldn't check it;
- two names differ only in upper and lower case or in how an accent is written, or
  a name holds a line break or another control character;
- your folder is empty and publishing would delete the team's files;
- the workspace repository has no `origin`, or Git doesn't know your name and
  email.

The answer also names files that were renamed in upper and lower case only, and
files that were left out because Git ignores them.

#### Conflicts

For a file that you and a teammate both changed:

    gojo artifacts take shop/report.html   # the team's version; yours is kept aside
    # put your change into the file, then
    gojo artifacts publish

`take` prints where the copy of your file is: in `.git/gojo-kept/` of the shared
clone. gojo never deletes these copies. `take` also accepts a folder, and it brings
the team's files back when your folder is empty.

When a teammate deleted a file that you changed, delete yours too or save it under
another name, then publish again.

#### When an agent publishes

Publishing is a push to a shared repository, without a review. When an agent runs
it, gojo's guard asks you first and names the folder and the repository. That needs
the gojo hooks. Like the rest of the guard it reads the command line, so it doesn't
see a publish inside a script.

#### Who owns a folder

The first publish claims the folder for your workspace repository, in
`.gojo-artifacts.json` at the top of the artifacts repository. After that,
another workspace that asks for the same folder name is refused. A claim prevents
mix-ups. It is not access control: whoever can push to the repository can change
every folder with Git.

The claim holds the address of the workspace repository. SSH and HTTPS addresses
count as one. So do a host alias from `~/.ssh/config` and a Git `insteadOf`
setting: for these, gojo writes the real address into the claim. A full host name
is written as your `origin` has it. gojo doesn't write a host without a dot, because
only your computer knows it. It then asks you to set the full address with `git
remote set-url origin <url>`.

### Teammates' files

`gojo sync` brings in what teammates published. So do a Claude Code session start
(in the background, every 30 minutes at most) and `gojo autoupdate`. The clone
only moves when it has no unpublished changes, in any folder, and no local file is in
the way. Until then `gojo sync`, `gojo status`, `gojo artifacts status` and `gojo
doctor` say how many commits wait, why, and what helps. Most often that is `gojo
artifacts publish`, which brings them together with yours.

**An interrupted update.** When gojo is stopped while files arrive, the next `gojo
sync`, publish or background update puts the files right first. A file you changed
stays, and gojo names it. Until then `gojo artifacts status` and `gojo doctor` say
that an update was interrupted. When the repair fails, nothing is published. If Git
itself was killed, its lock file may be left: gojo names the file for you to delete
and never deletes it itself.

**Files taken out of the history.** When somebody force-pushes the branch to remove
a file, the next update removes it here too, and a publish doesn't bring it back. If
you changed that file, it stays, and publishing stops until you delete it or save it
under another name. Unpublished changes hold updates back, and purged files stay on
the machine until then. So tell your teammates when you purge something.

Rewrite the same branch for this. If the clean history goes to a new branch and the old
one is removed, a clone that had the old history stops updating. Copy unpublished files
out of it, move the clone away and run `gojo sync`.

**Two names for one file.** A repository can hold `page.html` and `PAGE.html`,
pushed with Git or from Linux. On macOS these are one file. gojo then leaves both
out on that machine, doesn't publish them, and names the pair in `gojo sync`, `gojo
artifacts status` and `gojo doctor`. Rename one of them in the repository, and both
come back.

To read another workspace's folder:

    gojo artifacts browse platform           # check it out next to yours
    gojo artifacts browse platform --remove  # and stop

The guard lets an agent write only in its own workspace's folder.

### Who can read them

Everyone who can read the organization's artifacts repository can read the
folders of all its workspaces, now and in its history. Give a workspace with
sensitive output a repository of its own (below), or keep it local.

### Leave it out

`gojo artifacts set <git-url>` gives the workspace its own repository; it then
doesn't use the organization's. gojo removes the link and leaves the shared
folder alone.

`gojo doctor` fails when environments of one organization name different artifacts
repositories, when the clone is not the declared one, when the link is missing and
when the folder belongs to another workspace.

**Windows:** gojo doesn't make the link on Windows in this release. `gojo sync` says
`organization artifacts are not available on Windows yet; artifacts stay in this
workspace, on this machine`. Inside WSL, the Linux rules apply.

## A repository of the workspace's own

`gojo artifacts set <git-url>`, then `gojo sync --update-lock`, makes `artifacts/`
a Git submodule of the workspace. You commit and push there yourself;
`gojo artifacts publish` is only for the organization's repository. Details, and
what happens to files you already have, are in
[Wiki and artifacts](domain.md#wiki-and-artifacts).

## See them in a browser

    gojo artifacts open

The gateway serves the artifacts of every registered workspace read-only at
`/artifacts/<workspace>/`, linked folders included. The organization's folders on
this machine are also at `/profile/<organization>/artifacts/<folder>/`;
`gojo artifacts status` prints both, the second as `shared url:`. Pages are
sandboxed, so an HTML artifact has to be self-contained. See
[Artifacts on the same gateway](mcp.md#host-mcp-management).
