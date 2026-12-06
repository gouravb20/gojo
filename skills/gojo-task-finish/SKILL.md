---
name: gojo-task-finish
description: Finish a task in a gojo workspace - run tests in each worktree, commit, push, open the pull requests, record the links in the task notes, then remove the worktrees. Use for "done", "open the PR", "wrap this up", "finish the task". Applies only inside a gojo workspace; an organization profile may add an Azure DevOps PR variant.
metadata:
  gojo-scope: workspace
  min-gojo: "0.11.0"
---

# gojo: finish a task

Works only inside a gojo workspace. `gojo status --json` first; stop if it fails
(needs gojo 0.11.0+). Pushing and opening PRs are outward-facing: confirm the
plan with the user once before the first push.

## Steps

1. **Find the work.** `gojo task status <id> --json` (or `gojo status --json`
   for the active task): one entry per repository with `path`, `dirty` and
   `unpushed`. Skip repositories with nothing to ship.
2. **Test each worktree.** Find the test command in the repository's own docs
   or CI definition, then `gojo foreach --task <id> -- <command>` (or run it per
   worktree). Fix failures; do not open PRs over a red run. If tests cannot run
   here, say so in the PR description.
3. **Commit.** Inside each worktree: review `git diff`, stage deliberately (no
   unrelated files, no secrets), commit with a message that names the task.
   Committing in a task worktree is fine; main clones stay untouched.
4. **Push and open PRs.** `git push -u origin <branch>` from each worktree, then
   open one PR per repository with the tool the environment provides (GitHub
   `gh`, Azure DevOps `az repos pr create` or the Azure DevOps MCP). Never merge,
   never force-push. For a cross-repo change put the sibling PR links and the
   merge order in every description. An organization profile may supply the
   exact Azure DevOps variant; follow it when present.
5. **Record.** `gojo task note <id> "PR <repo>: <url>"` for every PR, plus
   anything a reviewer or your future self needs.
6. **Close out.** After the PRs exist and the user agrees:
   `gojo task done <id> --cleanup`. It completes the task and removes the clean,
   pushed worktrees; anything dirty or unpushed stays and is reported. Local
   notes are kept. If the user wants to keep working, skip `--cleanup`.
   Stray worktrees: `gojo worktree prune --merged` (dry run first).

## Rules

- Do not use `--force` on worktree removal unless the user asks.
- Do not run `gojo sync --update-lock`, `gojo repo update` or `gojo publish`
  here; they are separate decisions.
