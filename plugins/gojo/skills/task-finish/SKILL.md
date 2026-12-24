---
name: task-finish
disable-model-invocation: true
description: Finish a task in a gojo workspace - run tests in each worktree, commit, push, open linked pull requests in merge order, record the links, then clean up safely. Handles both gojo start records and legacy gojo tasks. Use for "done", "open the PR", "wrap this up", "finish the task". Applies only inside a gojo workspace; an organization profile may add an Azure DevOps PR variant.
metadata:
  gojo-scope: workspace
  min-gojo: "0.29.0"
---

# gojo: finish a task

Works only inside a gojo workspace. Run `gojo status --json` first; stop if it
fails. For a `tasks.active` record, run `gojo finish <id> --json` next (needs
gojo 0.29.0+): it is a read-only plan of branches, dirty work, unpushed commits,
existing PRs and next actions. It does not run tests, push, create PRs or clean
up. Pushing and opening PRs are outward-facing: confirm the plan with the user
once before the first push, then apply it.

## 1. Identify the task model

`gojo status --json` keeps the two models separate:

- `tasks.active` contains records written by `gojo start`. Their worktree paths
  are under `worktrees`; inside a task worktree, `task` names the current
  repository, merge position and siblings. **Do not use `gojo task status`,
  `gojo task note` or `gojo task done` for these IDs.**
- `tasks.legacy` contains the older task-tier records. Only these use the
  legacy task-tier commands below.

Skip repositories with nothing to ship. Keep one branch and one worktree per
repository, and preserve the recorded merge order.

## 2. Test each worktree

Find the test command in the repository's own docs or CI definition, then run
`gojo foreach --task <id> -- <command>` (or run it per worktree). This accepts
both a `gojo start` ID and a legacy task ID. Fix failures; do not open PRs over
a red run. If tests cannot run here, say so in the PR description.

## 3. Commit

Inside each worktree: review `git diff`, stage deliberately (no unrelated
files, no secrets), and commit with a message that names the task. Committing
in a task worktree is fine; main clones stay untouched.

## 4. Push and open PRs

For a `tasks.active` record, after the user confirms the dry run, run
`gojo finish <id> --apply`. If it stops with `test command not trusted`, a
declared test in `domain.json` is new or changed since the user trusted the
workspace: show the user `gojo trust --show` and ask them to review and run
`gojo trust` themselves. Never run `gojo trust` or pass `--trust` yourself. It pushes each recorded branch
to origin and opens one PR per repository for the recorded base branch, adds
the merge order and sibling links to every description, and records the links
in the task record. It refuses a blocked, dirty, diverged or untrusted plan and
never force-pushes. Re-run `gojo finish <id>` afterwards to confirm each PR is
found; use `gojo finish <id> --apply --json` when a script needs the links.

For a `tasks.legacy` record, or when apply cannot open the PR this host needs,
run `git push -u origin <branch>` from each worktree, then open one PR per
repository with the tool the environment provides (GitHub `gh`, Azure DevOps
`az repos pr create` or the Azure DevOps MCP). Never merge and never force-push.
For a cross-repo change put the sibling PR links and the merge order in every
description. An organization profile may supply the exact Azure DevOps variant;
follow it when present.

## 5. Record and close out

### For a `tasks.active` record (`gojo start`)

`gojo finish <id> --apply` already recorded the PR links in the task record; add
them and the merge order to the worktree notes too
(`gojo worktree context-path <group> <repo> <task>`). Tests are the one thing
`finish` never runs: confirm them before the user merges.

After the user has merged the PRs, run `gojo finish <id> --cleanup`. For each
repository whose PR is merged at the worktree's current commit it removes the
clean, fully pushed worktree and its merged local branch, and it marks the task
finished once every repository is done. Repositories with an open or unknown
PR, uncommitted changes or unmerged commits are kept and named (exit 1); fix
them and run it again. Notes, remote branches and main clones are never
touched. Do not use `gojo worktree remove --force`, and do not fall back to
legacy `gojo task` commands for this record. Stray worktrees that were not
part of a task: `gojo worktree prune --merged` (dry run first).

### For a `tasks.legacy` record

Record every PR with `gojo task note <id> "PR <repo>: <url>"`. After the PRs
exist and the user agrees, run `gojo task done <id> --cleanup`. It completes the
legacy task and removes clean, pushed worktrees; anything dirty or unpushed
stays and is reported. Local notes are kept. If the user wants to keep working,
skip `--cleanup`.

## 6. Record what the workspace should learn

When `.gojo/heal/` (or `.claude/heal/`) exists and this task showed that a
skill, agent, command or doc was wrong or missing, record a proposal with the
`gojo:heal` skill. Skip this silently when nothing applies.

## Rules

- Do not use `--force` on worktree removal unless the user asks.
- Do not run `gojo sync --update-lock`, `gojo repo update` or `gojo publish`
  here; they are separate decisions.
