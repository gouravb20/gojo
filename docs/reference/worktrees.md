# Identity, branches, worktrees and repositories

Workspace identity and branches, task worktrees, agent identity and declaring repositories. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

## Workspace identity and branches

The **team** names the shared branch. The **username** names the
`<username>/<os>` branch (with `darwin`/`linux`/`win32` mapped to
`mac`/`linux`/`windows`). The team lives in the shared `domain.json`
(`teamName`); the username is machine-local in `~/.gojo/settings.json`, so two
people sharing one workspace keep their own branches:

```bash
gojo identity                     # no changes: username source, OS, branch names
gojo settings set username alice  # remember this machine's username
gojo branch --team enterprise     # shared enterprise, user alice/<os>
gojo branch --user bob            # switch to bob/<os> and remember bob
gojo branch                       # select the remembered user branch
gojo branch --common              # select the shared team branch
gojo new myws --team enterprise --user alice   # apply while creating the workspace myws
```

Without a remembered username gojo falls back to the logged-in OS account.
Interactive `gojo new`, `gojo init` and `gojo clone` ask for the team first,
before creating or fetching anything; `gojo new` and `gojo clone` then name the
workspace directory after the team unless you give a name or directory
(`gojo new` also asks for the username). Automation should pass `--team` (and
`--user` for `new`), or `--yes` to skip all prompts.

A new repository starts on `<teamName>`; the first commit materializes the
currently selected branch. When `gojo clone <workspace-git-url>` clones a
published workspace whose default branch is not the team branch, it adopts
`origin/<teamName>` as the common branch when the local one is missing, so the
shared base comes from the git link alone. `gojo clone <url> --branch <branch>`
selects the branch explicitly. In an existing repository gojo creates a missing
team branch at the current HEAD without renaming or rewriting the original
branch. It never commits, pushes, resets or force-updates refs, and refuses a
detached HEAD. This workspace-branch model is separate from task-worktree
branch naming inside registered repositories.

## Worktrees

```bash
gojo worktree create <group> <repo> <task> [--base ref] [--locked-base] [--herdr]
gojo worktree path <group> <repo> <task>
gojo worktree context-path <group> <repo> <task>
gojo worktree list [--json]
gojo worktree whoami [--json|--shell]
```

The source is `repos/<group>/<repo>/`. Creation fetches `origin --prune`, cuts
from the fresh remote base, refuses to reuse an existing branch/destination,
and records an ownership marker in the main clone's `.git/gojo-worktrees/`. It
never moves the main clone's HEAD.

A wiki or artifacts repository is a worktree source too: its group is the
setting name and its repo is the folder name, so `gojo worktree create
artifacts artifacts login-page` creates `.worktrees/artifacts/artifacts/
login-page` from the `artifacts/` submodule, and `gojo worktree create
artifacts login-page` is shorthand for the same command (`wiki` works the same
way). These repositories are exempt from the policy's repository-group list,
`whoami` reports `<folder>/<task>` (for example `artifacts/login-page`), and
`worktree list` groups their tasks beside the declared repositories.

Where a worktree starts, in precedence order:

1. `--base REF`: always wins.
2. The branch `domain.json` declares for the repository (its `ref`), freshly
   fetched. If origin does not have that branch, creation stops and says so;
   gojo never starts from another branch instead.
3. The worktree policy below, only for a repository that declares no `ref` or
   whose `ref` is a tag or a commit: a per-repository override, then the
   development or master priorities.
4. `--locked-base`: opt-in fallback to the repository's `domain.lock.json`
   commit when none of these is available (no origin, or no usable remote
   branch). The locked commit must be a full 40-character SHA that exists in
   the main clone.

`gojo finish` opens the pull request against the same branch, so a repository
has one branch to maintain: to change it, edit its `ref` in `domain.json`.
`--base` changes both for one worktree. The exception is `--base
origin/<task>`, which resumes a branch that is already on origin: the worktree
starts at that branch, and the pull request still targets the declared one.
`gojo worktree prune --merged` also measures against the declared branch, not
against the base a worktree was cut from.

Without `--locked-base`, a lock entry alone is never used as the base. A
local-only repository with no origin needs `--base` or `--locked-base`.
`guard` is the decision API for later agent hooks: read-only Git inspection and
exactly `fetch origin --prune` are allowed in a main clone; writes are denied.
It does not execute the guarded command.

An optional `.gojo/worktree-policy.json` (or the same file in the active
environment) controls the organization policy:

```json
{
  "version": 1,
  "repository_groups": ["TeamA"],
  "master_first_patterns": ["*infra*"],
  "development_branch_priority": ["develop", "master", "main"],
  "master_branch_priority": ["master", "main", "develop"],
  "base_branch_overrides": {"TeamA/wiki": "wiki"},
  "task_directory": "dash",
  "context_root": ".gojo/state/active"
}
```

The branch priorities, `master_first_patterns` and `base_branch_overrides`
decide only for a repository whose branch `domain.json` does not declare.
`gojo doctor` warns about an override that `domain.json` overrules.

With a policy file, `agent/team/123-task` maps by default to
`.worktrees/<group>/<repo>/agent-team-123-task/`; without one, gojo preserves
its original nested task path. Active notes go to `context_root` and are local
only. Removal, session-start base merges and hook cutover remain later migration
stages; existing worktrees are never removed by sync.

### Docs sessions and scratch worktrees

`gojo docs` makes two more kinds of worktree; see [docs.md](docs.md):

- the docs worktree, `.worktrees/_workspace/<session>/`, a worktree of the
  workspace repository on the session's branch. `whoami` reports
  `docs/<session>`. Only the shared context folder may be written there.
- with `--scratch`, a worktree of the product repository beside its task
  worktrees, on the branch `<session>-scratch`. It is never pushed.

`gojo docs finish --cleanup` removes both. `gojo worktree remove` refuses the docs
worktree of an open session, because only `gojo docs finish` knows what was sent.
`--force` removes it anyway, with the docs that were not sent.

### Agent identity

Every worktree has an agent name, `<repo>/<task>` (for example
`amazon-ebay-amazon-data-sharing-beam/kyc-source-tables`). The ownership marker
records the group, repository, task, branch and a credential-free remote, so
tools group worktrees by the real repository even when the folder is named
after a branch. `gojo worktree whoami` prints the identity of the current
directory (`workspace/<name>` at the workspace root, `<repo>/main` in a
read-only main clone), and `gojo worktree list` groups worktrees by repository,
marking the ones gojo did not create.

`gojo shell-init zsh|bash` prints an opt-in `claude` shell function for
`eval "$(gojo shell-init)"`. It never replaces the binary: it exports
`GOJO_AGENT*` for the session, warns when `claude` starts inside a read-only
main clone, and only when `GOJO_HERDR=1` is set *and* herdr is installed does it
offer to open the worktree in herdr. `command claude` and `GOJO_NO_WRAP=1`
always bypass it.

### Declaring repositories

```bash
gojo repo add <git-url | group/repo> [--ref BRANCH] [--path PATH] [--group G]
gojo repo list
gojo repo remove <path-or-group/repo> [--force]
```

`repo add` needs only the URL. The directory comes from the URL: an Azure
DevOps remote such as `git@ssh.dev.azure.com:v3/<org>/<project>/<repo>` (or the
`https://dev.azure.com/<org>/<project>/_git/<repo>` form) lands in
`repos/<project>/<repo>`, with the organization ignored; other hosts use
`repos/<owner>/<repo>`; anything else falls back to `repos/<team>/<name>`.
`--group` and `--path` override. The branch is `develop` if the remote has it,
else `master`, else `main`; only when none exists does it ask (or fail without
a terminal and ask for `--ref`). `--ref` skips the remote check entirely. It
validates the URL, path and ref with the same rules sync applies and refuses
paths that overlap existing repositories or gojo's reserved folders; declaring
the identical repository again is a no-op that reports `already declared` and
exits 0.
A repository entry in `domain.json` can also declare `test` (a command that
`gojo finish --apply` runs in the task worktree before pushing) and `reviewers`;
see [finishing a task](finish.md).
`gojo wiki set <url>` looks for a `wiki` branch the same way.

`repo add` only **declares** the repository in `domain.json`: it never clones
and never registers a submodule; the printed `gojo sync --update-lock` line
clones, registers and locks it. `repo remove` drops the declaration and lists
what stays behind — the clone on disk (a dirty clone needs `--force` to
remove), the submodule registration, its absorbed Git data under
`.git/modules/<name>`, and any linked task worktrees — each with the command
that removes it. A following `gojo sync --update-lock` drops the lock entry and
unregisters the gitlink, staged by default and, with `gojo sync --commit`,
committed in one local commit limited to those paths, so anything else you
staged stays staged; the clone itself is never deleted.
`gojo doctor` warns while an undeclared repository still has a gitlink —
including submodules added by hand, which `sync` leaves alone — and
`gojo worktree list` marks such worktree groups `(undeclared)`.
