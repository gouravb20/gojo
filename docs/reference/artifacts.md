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

Two clones of the same workspace on one machine share the folder. Two different
workspaces can't have the same one: gojo says so and asks for another
`artifacts.folder`.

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

It publishes nothing, and leaves your files alone, when:

- you and a teammate changed the same part of a file, or the same binary file.
  gojo names the files and the command that takes the team's version;
- the secret scan finds something, or a file has the name of a credential file;
- a file is larger than `artifacts.maxFileMiB` in `domain.json` (25 by default,
  1 to 1024);
- there is a symbolic link or another Git repository in the folder;
- your folder is empty and publishing would delete the team's files;
- the workspace repository has no `origin`, or Git doesn't know your name and
  email.

Publishing is a push to a shared repository. gojo's guard doesn't stop an agent
that runs it; the skills tell the agent to ask you first.

The first publish claims the folder for your workspace repository, in
`.gojo-artifacts.json` at the top of the artifacts repository. After that,
another workspace that asks for the same folder name is refused. A claim prevents
mix-ups. It is not access control: whoever can push to the repository can change
every folder with Git.

### Teammates' files

`gojo sync` brings in what teammates published. So do a Claude Code session start
(in the background, every 30 minutes at most) and `gojo autoupdate`. The clone
only moves when it has no unpublished changes, in any folder. Until then
`gojo status` says how many commits wait, and `gojo artifacts publish` brings them
together with yours.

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
