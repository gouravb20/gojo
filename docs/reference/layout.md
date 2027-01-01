# Workspace layout

Where gojo puts a workspace, what an organization is, and what each folder in a workspace is for. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

## The tree

```text
~/gojo/                                 the gojo home
└── acme/                               the organization
    ├── artifacts/                      one clone of the organization's artifacts repository
    ├── shop/                           a workspace: a clone of the team's workspace repository
    │   ├── domain.json  domain.lock.json
    │   ├── .gojo/
    │   │   ├── profile/                the environment
    │   │   ├── skills/  hooks/         the team's skills and hook files
    │   │   └── state/                  task records and notes, on this machine only
    │   ├── context/                    reviewed docs
    │   │   └── repos/shop/api/         docs about one product repository
    │   ├── repos/shop/api/             a main clone, read-only
    │   ├── .worktrees/
    │   │   ├── shop/api/<task>/        a task worktree
    │   │   └── _workspace/<session>/   the worktree of a docs session
    │   ├── artifacts/                  generated pages, or a link into acme/artifacts/shop
    │   ├── wiki/                       Markdown for people
    │   └── tasks/                      the legacy task files
    └── platform/                       another workspace of the same organization
```

The **gojo home** is `~/gojo` unless you change it with
`gojo settings set defaultGojoHome <dir>`; `GOJO_WORKSPACE_HOME` overrides it
for one shell.

`acme/artifacts/` is there only when the organization shares its artifacts; see
[artifacts](artifacts.md). The names of the folders inside a workspace come from
`domain.json` and can differ; see [domain.md](domain.md).

## The organization

The organization is the folder between the gojo home and the workspace. It
comes from the workspace's environment (its profile):

1. `organization` in the profile's `gojo.json`, else
2. the profile's `name`.

```json
{ "schemaVersion": 1, "name": "acme-dev", "organization": "acme" }
```

Set `organization` when several profiles belong to the same organization, for
example one per team. Without it, each profile name gets a folder of its own. A
workspace on the bundled `base` profile goes to `~/gojo/base/<workspace>`.

The name must work as one folder name: letters, digits, `.`, `-` and `_`,
starting with a letter or a digit, at most 100 characters. `artifacts` is
reserved. When a name can't be used, gojo stops and says to set `organization`
in the profile's `gojo.json`.

`gojo workspaces` shows the organization of each workspace.

## Where new workspaces go

| Command | Destination |
|---|---|
| `gojo clone <git-url>` | `<gojo home>/<organization>/<name>`; the name is `--name`, else the team, else the name of the repository |
| `gojo clone <git-url> <dir>` | exactly `<dir>` |
| `gojo new [name]` | `<gojo home>/<organization>/<name>`; without a name the team, else `gojo` |
| `gojo new [name] --path <dir>` | exactly `<dir>` |
| `gojo init` | the current directory |

The workspace repository holds the profile or names it, so `gojo clone` learns
the organization only after it has fetched the repository. It clones into a
private folder, `<gojo home>/.incoming/`, reads `domain.json` and the profile
there, and moves the clone into place. Nothing from the workspace runs before
the move. A clone that stops before the move leaves nothing behind.

If the organization's folder is on another disk than the gojo home, gojo can't
move the clone there and asks you to pass the directory.

A name can be registered only once on a machine, and while one gojo makes a
workspace, another can't use the same name. For a second clone, or when
two organizations both have a `shop`, choose another name:

    gojo clone git@git.example.com:acme/shop.git --name shop-review

## Upper and lower case

gojo uses the spelling that a folder has on disk. Where the disk ignores case, as
on macOS by default, `acme` and `ACME` are one organization folder, also when two
profiles spell the name differently. A workspace is found in whatever case you
type it, in `cd`, `--workspace` or `GOJO_WORKSPACE`. Where case matters, as on
most Linux disks, they are two folders.

## What can't be a workspace

- An organization's folder. `gojo new`, `gojo init` and `gojo clone` refuse to
  make `~/gojo/acme` itself a workspace.
- `artifacts` and names that start with a dot, inside an organization's folder.
  gojo keeps them for itself.
- A folder inside another workspace.

If `~/gojo/<organization>` is already a workspace, for example because an older
gojo made it there, gojo doesn't put a second one inside it. It asks you to
choose the place: `gojo clone <git-url> <dir>` or `gojo new <name> --path <dir>`.

## Existing workspaces

A workspace made by an older gojo stays where it is and keeps working. The
registry holds each workspace's full path, so `~/gojo/shop` and
`~/gojo/acme/platform` work side by side. No gojo command moves a workspace. To
use the new layout, clone the workspace again. Remove the old folder yourself
when you need nothing in it any more: look for unpushed branches, task
worktrees and files in `artifacts/`.

An existing workspace also keeps its folder names. Without `context.source` in
`domain.json`, the shared docs folder is `docs/`, as before.

## Local state

`.gojo/state/` holds what gojo remembers about tasks on this machine: one record
per task or docs session in `tasks/`, and the notes of each worktree in
`active/`. Git ignores it, and `gojo publish` never includes it. Up to 0.41.0
these files were in `.gojo/context/`. gojo still reads them there, and writes
only to `.gojo/state/`. An older gojo doesn't look in `.gojo/state/`, so it
doesn't see tasks that a newer one started.
