---
name: cross-repo-change
disable-model-invocation: true
description: Plan and carry out one change that spans several repositories in a gojo workspace (schema plus producer plus consumer, library plus its callers) - one branch and worktree per repository under the same task, a shared plan in the task notes, the merge order between repositories, and linked pull requests. Use when a change touches more than one repo. Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.26.0"
---

# gojo: cross-repo change

The core multi-repo workflow. Works only inside a gojo workspace; start with
`gojo status --json` and stop if it fails (needs gojo 0.26.0+).

## Plan first

1. List the repositories (`gojo repo list --json`, and `context/repos.md` or, in
   an older workspace, the map in `docs/`) and say why each is touched. Find the dependency direction: what must exist before
   what can use it (contract/schema -> producer -> consumer is typical).
2. Start every repository at once, in merge order:
   ```
   gojo start ADO-1234 --repos shop/schema,shop/producer,shop/consumer
   ```
   Every repository gets a worktree on the **same branch name** (the work-item
   slug unless you pass `--branch`), and the record remembers the order.
   `--order schema,producer,consumer` restates it if `--repos` was not in that
   order. Merge order = dependency order; a consumer must not merge before what
   it needs is released.
3. Write the plan into the per-worktree notes before editing
   (`gojo worktree context-path shop schema fix-login`), and keep the record's
   merge order current by re-running `gojo start` with `--order`.

## Work

- Edit only inside the task's worktree paths (`gojo status --json` lists the
  record under `tasks.active` and paths under `worktrees`; a session started in
  one shows its siblings).
- Keep each repository's change reviewable on its own and backward compatible
  until the whole chain has merged, when you can.
- Run the same command in every worktree: `gojo foreach --task <id> -- git status`
  (or the repository's test command; flags: `gojo foreach --help`). A non-zero
  exit means at least one repository failed.
- Record decisions and cross-repo facts as they happen, not at the end.

## Finish

Use `gojo:task-finish`: it tests, commits, pushes and opens one pull request per
repository, links them together, states the merge order in every PR description
and removes the worktrees afterwards.

## Rules

- One task, one branch name, one worktree per repository. Never edit `repos/...`
  main clones.
- Do not reorder or merge pull requests yourself; the user merges.
