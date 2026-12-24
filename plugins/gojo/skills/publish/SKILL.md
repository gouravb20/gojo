---
name: publish
disable-model-invocation: true
description: Share a gojo workspace as a Git superproject - always a dry run first, show the plan, ask before --apply and again before --push. Use for "share this workspace", "publish the workspace", "push the workspace repo". Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.11.0"
---

# gojo: publish

Works only inside a gojo workspace; `gojo status --json` first, stop if it fails
(needs gojo 0.11.0+). Publishing is outward-facing and hard to undo: two explicit
confirmations, no shortcuts.

## Steps

1. **Preconditions.** `gojo doctor --json` must have `failures: 0`. If the lock
   is stale the user must run `gojo sync --update-lock` first (ask; do not do it
   silently). Check you are on the right branch (`gojo status --json` ->
   `workspace.branch`): your user branch for personal state, the team branch for
   shared state.
2. **Dry run.** `gojo publish [--origin URL] [--branch NAME] --json`. Nothing
   changes without `--apply`. Show the user the plan: target branch, origin,
   what becomes a submodule gitlink, what is staged, any blocking problems.
3. **Ask.** "Apply this locally (commit only)?" Wait for a yes.
4. **Apply.** `gojo publish ... --apply` commits locally. Report the commit.
5. **Ask again.** "Push to <origin> <branch>?" Only on a clear yes:
   `gojo publish ... --push`. It never force-pushes and never pushes the child
   repositories.

## Rules

- Never add `--apply` or `--push` on your own, and never reuse an earlier yes
  for a different origin or branch.
- An `--apply`/`--push` `--json` result with `ok: false` names the failed
  step and its `error`. When it also shows `committed: true`, a local commit
  exists (report its sha); never retry the push without asking again.
- `.gojo/tasks/mine/` (your personal tasks) must not reach the team branch:
  `gojo doctor` warns about it; fix before publishing from the team branch.
- Do not edit `domain.lock.json` by hand.
