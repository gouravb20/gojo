---
name: repo-onboard
disable-model-invocation: true
description: Add a repository to a gojo workspace - declare it, clone and lock it, and describe it in the shared context. Use for "add repo X to the workspace", "onboard this repository". Asks before changing the lock or committing domain.json. Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.11.0"
---

# gojo: onboard a repository

Works only inside a gojo workspace; `gojo status --json` first, stop if it fails
(needs gojo 0.11.0+).

## Steps

1. **Check it is new.** `gojo repo list --json`. Already declared? Stop.
2. **Declare it.** `gojo repo add <git-url | group/repo>` (details:
   `gojo repo --help`). It only edits `domain.json`: it picks the path and the
   branch (develop, then master, then main) and never clones. Use `--ref`,
   `--path` or `--group` only when the user wants something different.
3. **Describe it.** Add a one-line `description` for the repository in
   `domain.json` (optional field; it becomes the Purpose column of the
   CLAUDE.md repository table and of the generated `context/repos.md`: run
   `gojo context update` after the edit).
4. **Ask, then lock.** `gojo sync --update-lock` clones, registers and **locks**
   the repository. It changes `domain.lock.json`, so confirm with the user
   first. If git access fails, report the error; do not retry with other URLs.
5. **Refresh the guidance.** `gojo agents-md` (sync already did it). Offer
   `gojo docs <group/repo>` for docs about the repository (purpose, owner, how to
   build and test, what it depends on), written from what you can read in the clone.
6. **Commit only after asking.** `domain.json`, `domain.lock.json` and the docs
   change are shared state: show `git diff` and let the user decide whether to
   commit and push.

## Rules

- Read the new clone, never edit it: work happens in task worktrees.
- To bring existing clones up to date later, the user runs `gojo repo update`
  (fast-forward only), then `gojo sync --update-lock`.
