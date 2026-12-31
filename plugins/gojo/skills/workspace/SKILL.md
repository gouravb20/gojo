---
name: workspace
disable-model-invocation: true
description: Orientation for any session inside a gojo workspace - where code, notes and outputs go, which clones are read-only, and what to do before touching anything. Use at the start of work in a gojo workspace, when unsure where you are (workspace root, a repos/ main clone, or a task worktree), or when asked "how does this workspace work". Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.11.0"
---

# gojo workspace: orientation

This is the base skill the other `gojo-*` skills assume. It works only inside a
gojo workspace (a directory with `domain.json`).

## Before you start

Run `gojo status --json`. If it fails with "not a gojo workspace", stop: this
skill does not apply here. If the command is unknown, the CLI is older than
0.11.0 (`gojo --version`): tell the user to upgrade (`brew upgrade gojo`).

## Read the answer

- `here.kind` says where you are:
  - `workspace`: the workspace root. Fine for docs, notes and outputs.
  - `main`: a **read-only main clone** under `repos/<group>/<repo>`. Never edit,
    commit or run git writes here (a hook blocks it). Go to a task worktree.
  - `worktree`: a task worktree (`.worktrees/...`). This is where code changes.
  - `docs`: the worktree of a docs session (`gojo docs`). Only its docs change.
- `lock.ok: false` means the checked-out repositories drifted from
  `domain.lock.json`. Report it; do not run `gojo sync --update-lock` yourself.
- `mcp.missing` lists connectors the workspace needs but this machine lacks:
  see `gojo:mcp`. Credentials are the user's to enter.
- `tasks.active` lists cross-repo task records (`gojo start`); the older task
  tiers are under `tasks.legacy`. `worktrees` shows work already in flight.
  Reuse it before starting new work.

## Where things go

| What | Where |
|---|---|
| Code changes | a task worktree: `gojo worktree create <group> <repo> <task>` |
| Notes for the current task | the worktree's notes dir (`gojo worktree context-path <group> <repo> <task>`) and `gojo task note <id> "..."` |
| Reviewed docs (architecture, decisions, procedures) | `context/`, or `docs/` in an older workspace; `gojo context` prints the paths |
| Docs about one repository | `context/repos/<group>/<repo>/`, in a docs session: `gojo docs <group/repo>` |
| Markdown written for people | `wiki/` |
| HTML or rendered output | `artifacts/` |
| Diagrams | Mermaid in Markdown |

## Rules

- One worktree per repository per task; the same task name across repositories
  for a cross-repo change (`gojo:cross-repo-change`).
- Never edit `domain.lock.json` by hand. Never read `~/.gojo.json`, print
  credentials or run `gojo env --export`.
- Do not start or stop the MCP gateway unless asked.
- The team's own skills are listed at session start, in every directory of the
  workspace. Load one with `gojo skills show <name>` when its description fits.
- Ask before `gojo sync --update-lock`, `gojo repo update`, `gojo publish --apply`
  or anything that pushes.

Flags change between versions: use `gojo <command> --help`, not memory.
Related skills: `gojo:task-start`, `gojo:cross-repo-change`, `gojo:task-finish`,
`gojo:repo-onboard`, `gojo:mcp`, `gojo:doctor`, `gojo:outputs`, `gojo:publish`,
`gojo:heal`.
