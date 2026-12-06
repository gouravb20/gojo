---
name: gojo-cross-repo-change
description: Plan and carry out one change that spans several repositories in a gojo workspace (schema plus producer plus consumer, library plus its callers) - one worktree per repository under the same task, a shared plan in the task notes, the merge order between repositories, and linked pull requests. Use when a change touches more than one repo. Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.11.0"
---

# gojo: cross-repo change

The core multi-repo workflow. Works only inside a gojo workspace; start with
`gojo status --json` and stop if it fails (needs gojo 0.11.0+).

## Plan first

1. List the repositories (`gojo repo list --json`, `docs/` repo map) and say
   why each is touched. Find the dependency direction: what must exist before
   what can use it (contract/schema -> producer -> consumer is typical).
2. Create one task for the whole change and start every repository at once:
   ```
   gojo task add "<title>" --repo G/schema --repo G/producer --repo G/consumer
   gojo task init <id>
   gojo task start <id> --worktrees
   ```
   Every repository gets a worktree on the **same branch name**, so tools and
   people can follow it (`gojo task status <id>`).
3. Write the plan into the task notes before editing:
   `gojo task note <id> "plan: <what changes in each repo>"` and
   `gojo task note <id> "merge order: schema -> producer -> consumer"`.
   Merge order = dependency order; a consumer must not merge before what it
   needs is released.

## Work

- Edit only inside the task's worktree paths (`gojo task status <id> --json`).
- Keep each repository's change reviewable on its own and backward compatible
  until the whole chain has merged, when you can.
- Run the same command in every worktree: `gojo foreach --task <id> -- git status`
  (or the repository's test command; flags: `gojo foreach --help`). A non-zero
  exit means at least one repository failed.
- Record decisions and cross-repo facts as they happen (`gojo task note`), not
  at the end.

## Finish

Use `gojo-task-finish`: it tests, commits, pushes and opens one pull request per
repository, links them in the task notes, states the merge order in every PR
description and removes the worktrees afterwards.

## Rules

- One task, one branch name, one worktree per repository. Never edit `repos/...`
  main clones.
- Do not reorder or merge pull requests yourself; the user merges.
