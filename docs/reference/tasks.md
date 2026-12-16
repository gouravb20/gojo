# Legacy tasks (`gojo task`)

`gojo task` is the legacy task tracker with its four tiers. New work uses `gojo start` and `gojo finish`. The planned removal target for `gojo task` is 0.40.0; see [deprecations](../deprecations.md). The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

`gojo task` keeps a work list that follows you across workspaces and repos.
Every task is one Markdown file with a small front-matter block; the state
moves along this path:

```mermaid
stateDiagram-v2
  [*] --> in-discovery
  in-discovery --> initialized
  initialized --> working
  working --> completed
  initialized --> blocked
  working --> blocked
  blocked --> working
  in-discovery --> dropped
  initialized --> dropped
  working --> dropped
  blocked --> dropped
  completed --> [*]
  dropped --> [*]
```

A parent cannot complete while a child is `in-discovery`, `initialized`, `working`
or `blocked`; dropped children do not block it. Tasks are assigned to the user
who creates them, and `gojo task list` shows yours (`--all` shows everyone's).

| Scope | Lives in | Shared through |
|---|---|---|
| `user` | `~/gojo/tasks/` (`GOJO_WORKSPACE_HOME`) | nothing; local to you |
| `mine` (`user-workspace`, the default) | `.gojo/tasks/mine/` | your workspace user branch (`<user>/<os>`) only |
| `workspace` | `.gojo/tasks/workspace/` | the team branch |
| `repo` | the tasks repository, `tasks/<group>/<repo>/<id>.md` | the tasks repository's team branch |

`mine` tasks are never merged into the team branch: `gojo publish` stages them
only while a user branch is checked out, and `gojo doctor` warns if they are
tracked on the team branch. `gojo task share <id>` copies one into the
workspace tier, which is the single path that travels to the team branch. It
refuses dropped tasks, gives the shared copy a fresh id, keeps the original
`mine` task working (marked `(shared as <id>)` in `task list` and `task show`),
and warns when the task's parent is not in the workspace tier.

Repo tasks live in one repository declared like artifacts:

```json
{ "tasks": { "path": "tasks", "repo": "<git-url>", "ref": "main" } }
```

`gojo sync` clones it and works on a branch named after your username; its
default branch is the team branch. `gojo task save [-m MSG]` commits your task
changes, `gojo task land` merges your branch into the team branch locally, and
`--push` on either command pushes (never forced). Without `tasks.repo` the
folder is local, ignored by Git, and `gojo sync` and `gojo doctor` warn that
repo tasks may be lost. The clone is a submodule of the workspace and
`gojo publish` records the team branch tip. Manage it with
`gojo task repo [show|set <url> [--ref BRANCH]|unset]`. A `tasks/` folder that
already has local files when the repository is declared is adopted like the
wiki and artifacts folders (see "From local to shared" in [domain.md](domain.md)); the adopted files land on your user
branch, so a following `gojo task save` commits them.

```bash
gojo task add "Retire the old consumer" --scope repo --repo Group/service
gojo task init t-a1b2c3 && gojo task start t-a1b2c3
gojo task done t-a1b2c3 && gojo task save -m "done" && gojo task land --push
```
