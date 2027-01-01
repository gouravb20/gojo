# Shared context

The docs that agents and people read before they change something: which layers there are, what may be in them, and how gojo checks them. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

## Layers

`gojo context` lists the layers that apply to the current directory, with their
paths:

| Layer | Where | What it holds | Shared through |
|---|---|---|---|
| organization | `context/` in the profile | docs for every workspace of the organization | the profile |
| workspace | `context/` | purpose, architecture across repositories, decisions, glossary | the workspace repository |
| repository | `context/repos/<group>/<repo>/` | docs about one product repository | the workspace repository; written in a [docs session](docs.md) |
| task | `.gojo/state/active/` | the notes of one worktree | nobody; this machine only |
| outputs | `artifacts/` | HTML and other generated output | see [artifacts](artifacts.md) |
| wiki | `wiki/` | Markdown for people | the wiki repository, if one is set |

A layer without a folder is left out. The organization layer is optional: put a
`context/` folder in the profile, next to its `gojo.json`. It is part of the
profile, so a change there reaches members like any other change of the profile.

`gojo context --json` gives the same list to scripts.

## The shared context folder

`context.source` in `domain.json` names the folder. `gojo new` sets it to
`context` and creates the first files. `gojo init` does the same, but keeps
`docs` in a folder that already has a `docs/`. A file that exists is never
overwritten.

```text
context/
  README.md               what belongs here
  workspace.md            purpose, owners, how the repositories fit together
  repos.md                the repositories; generated from domain.json
  architecture.md         architecture across repositories, as Mermaid diagrams
  decisions/              one file per decision
  glossary.md             domain terms
  repos/<group>/<repo>/   docs about one repository
```

Agents get the start of `workspace.md` in every session at the workspace root,
so keep it short.

Only documentation belongs in the folder:

- file types `.md`, `.markdown`, `.mmd`, `.mermaid`, `.svg` and `.png`;
- at most 1 MiB per file, and 8 MiB for the docs of one repository;
- no symbolic links.

Code belongs in its repository, and generated output in `artifacts/`.

The guard applies the types and sizes when an agent writes. A file of another
type that Git already tracks stays editable, and it may move within the folder
under the same extension, but not into `repos/`. A new one is refused. A folder
with more than 2,000 files is not copied in at once; the agent has to copy its
folders one at a time.

`context.reviewers` lists who `gojo docs finish --apply` asks to review a docs
pull request:

```json
"context": { "source": "context", "reviewers": ["acme/docs-team"] }
```

gojo 0.41.0 rejects a `domain.json` with `context.reviewers`, so upgrade the
whole team first.

## The repository list

`repos.md` is generated from `domain.json`: each repository's path, its
`description`, its branch and its docs folder. `gojo repo add <git-url>`,
`gojo repo remove <group/repo>` and `gojo context update` write it; `gojo sync`
doesn't.
Commit it together with `domain.json`. To change a purpose, edit `description`
in `domain.json` and run `gojo context update`.

A `repos.md` that somebody wrote by hand is left alone. `gojo context update`
says so and exits 1.

## Checking

    gojo context check

It reports files of another type, files over a limit, symbolic links, docs of a
repository that `domain.json` doesn't declare, links between the docs that lead
nowhere, and an out-of-date `repos.md`. It exits 1 when it finds something, so
CI can run it. `--json` gives the result to scripts.

Files of another type that Git already tracks are no error. All of them together
give one warning, and the exit code stays 0. Below `repos/` they are errors.

`gojo docs finish --apply` checks the files a docs session changed before it
commits them.

## What agents see

At the start of a Claude Code session, the gojo hooks add the layers for the
current directory to the output of `gojo status`, as paths with a short
description:

- at the workspace root, also the start of `workspace.md`, the files in the
  folder and the repositories from `repos.md`;
- in a main clone or a task worktree, the docs of that repository;
- in a docs session, the docs folder and what is already in it.

The text is at most 150 lines. The agent opens the files when it needs them.

### Team skills

Skills in the workspace's `.gojo/skills/` are listed by name and description in
every session in the workspace, also in a main clone, a task worktree and a
subagent. An agent loads one with `gojo skills show <name>`. The guard approves
exactly that command without asking the user. A skill with
`disable-model-invocation: true` is neither listed nor approved. When a team
skill has the name of a bundled one, the bundled skill is used.
[SECURITY.md](../../SECURITY.md#threat-model-summary) says what that means for you.

## Existing workspaces

A workspace without `context.source` keeps `docs/`. This page holds there too,
with `docs/` in place of `context/` and these differences:

- the rules for file types and sizes, and the limit for copied folders, apply
  only below `docs/repos/` and in a docs session. Elsewhere in `docs/` anything
  can stay, and new files of any type can be added;
- gojo creates no files in it, and `repos.md` appears only after the first
  `gojo context update`.

To move to `context/`, rename the folder and set the key in one reviewed commit:

    git mv docs context        # then set "context": { "source": "context" } in domain.json
    gojo context update
    gojo context check         # one warning for the files of another type
    gojo sync --update-lock

With any `context.source` other than `docs`, the rules apply to the whole folder.
Files of other types that you bring along may stay, and stay editable. `gojo
context check` names them in one warning. Below `context/repos/` it counts them as
errors.

## The lock

`domain.lock.json` records a hash of the context folder, but a change to the
docs is not drift: `gojo status` and `gojo doctor` don't report it. See
[lock.md](lock.md).
