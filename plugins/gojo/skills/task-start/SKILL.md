---
name: task-start
disable-model-invocation: true
description: Start work on a task in a gojo workspace - choose the repositories, create one branch and worktree per repository with `gojo start`, and open the task notes. Use for "start work on X", "fix Y in repo Z", "begin a task". Never edits a main clone. Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.26.0"
---

# gojo: start a task

Works only inside a gojo workspace. Run `gojo status --json` first; stop if it
fails, and ask the user to upgrade if `start` is unknown (needs gojo 0.26.0+).

## Steps

1. **Orient.** `gojo status --json`: `tasks.active` lists task records already
   in flight; reuse one instead of starting a second branch for the same work.
2. **Find the repositories.** `gojo repo list --json` (paths, branches,
   descriptions) and the shared docs about them: `context/repos.md` and
   `context/repos/<group>/<repo>/` (`docs/` in an older workspace). Name only the
   repositories the change really touches; more than one means also read `gojo:cross-repo-change`.
3. **Start it.** `gojo start <work-item> --repos <group>/<repo>,...` creates one
   worktree per repository on one branch, cut from the branch `domain.json`
   declares for it, and writes the task record. The order of `--repos` is the
   merge order; `--order` restates it, `--branch` names the branch instead of
   the work-item slug, and `--json` prints the record. Short repository names
   are accepted when unambiguous. A work item gojo can link (`ADO-1234`, `AB#1234`,
   `owner/repo#1234`, `#1234`) gets its URL in the record.
4. **Go there.** The command prints each worktree path and a ready launch line
   (`cd <first> && claude --add-dir <sibling> ...`). Work inside those paths
   only; in a session started there `gojo status --json` shows `here`, the
   merge order and the sibling worktrees.
5. **Open the notes.** Per-worktree scratch notes live in
   `gojo worktree context-path <group> <repo> <task>`; write the plan there.
   The task record (`gojo status --json`, under `tasks.active`) is machine-local
   and not shared.
6. **Optional.** `--herdr` opens the first worktree in herdr, only if the user
   uses herdr.

## Rules

- Never edit or commit in `repos/<group>/<repo>`: the hooks block it.
- Sibling task worktrees of the same task are yours to edit; `repos/` never is.
- Base selection, `--locked-base` and policy are the CLI's business: read
  `gojo start --help`, do not guess flags.
- If creation fails on a stale lock, report it; do not run
  `gojo sync --update-lock`.
- Ship with `gojo:task-finish`: one PR per repository, in merge order.
