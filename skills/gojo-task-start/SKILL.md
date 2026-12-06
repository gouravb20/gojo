---
name: gojo-task-start
description: Start work on a task in a gojo workspace - pick the repositories, create policy-named task worktrees under one task name, move into them and open the task notes. Use for "start work on X", "fix Y in repo Z", "begin a task". Never edits a main clone. Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.11.0"
---

# gojo: start a task

Works only inside a gojo workspace. Run `gojo status --json` first; stop if it
fails, and ask the user to upgrade if the command is unknown (needs gojo 0.11.0+).

## Steps

1. **Orient.** `gojo status --json`: reuse an active task or an existing
   worktree for the same work instead of creating another.
2. **Find the repositories.** `gojo repo list --json` (paths, branches,
   descriptions) and the repo map in `docs/`. Name only the repositories the
   change really touches. More than one means use `gojo-cross-repo-change`.
3. **Create the task.** `gojo task add "<title>" --repo <group>/<repo>`
   (repeat `--repo`), then `gojo task init <id>`. A short title; the id is
   `t-xxxxxx`.
4. **Start it with worktrees.** `gojo task start <id> --worktrees`. This
   creates one worktree per repository on one branch (the task id unless you
   pass `--branch`), cut from the policy base, and moves the task to `working`.
   For a single quick fix without a task, `gojo worktree create <group> <repo> <task>`
   is enough.
5. **Go there.** `gojo task status <id> --json` lists each worktree path. Work
   inside those paths only. If you cannot change directory, pass absolute paths.
6. **Open the notes.** The task body is the shared notes (`gojo task show <id>`
   prints its file). Record the plan with `gojo task note <id> "<plan>"`.
   Per-worktree scratch notes live in `gojo worktree context-path <group> <repo> <task>`.
7. **Optional.** `gojo worktree create ... --herdr` or `gojo herdr open <group> <repo> <task>`
   opens a herdr tab, only if the user uses herdr.

## Rules

- Never edit or commit in `repos/<group>/<repo>`: the hooks block it.
- Base selection, `--locked-base` and policy are the CLI's business: read
  `gojo worktree --help`, do not guess flags.
- If creation fails on a stale lock, report it; do not run `gojo sync --update-lock`.
