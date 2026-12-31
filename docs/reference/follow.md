# Keeping main clones current

The repositories under `repos/` are read-only reference clones. In a team
workspace gojo keeps them at the tip of their branch for you, by
fast-forward only, so nobody has to run `git pull` or re-pin the lock to stay
current.

## What follows, and what does not

| `domain.json` | Behaviour |
|---|---|
| `repositories.follow: "origin"` | Main clones follow origin. This is the default when `teamName` is set. |
| `repositories.follow: "lock"` | Clones stay where they are; `gojo doctor` reports drift from `domain.lock.json`. This is the default without a `teamName`. |
| a repository with `"pinned": true` | Never moved by gojo while following; `gojo repo update <path>` moves it on purpose. |

The wiki and a workspace's own artifacts repository are working copies you edit,
so they are never followed. The [organization's artifacts](artifacts.md#teammates-files)
are updated at the same moments as the main clones, and only while they have no
unpublished changes. `GOJO_FOLLOW=0` turns following off for a machine or a CI job.

## When it runs

| Trigger | What happens |
|---|---|
| `gojo start` | The worktrees are created from a fresh fetch of each declared branch; the followed main clones then catch up to the same tip (no second fetch). |
| `gojo sync` | Fetches every followed clone (in parallel, `GOJO_CLONE_JOBS`, default 24) and fast-forwards. `--frozen` and `--update-lock` leave the clones alone. |
| `gojo repo update [path]` | The same, on demand. `--quiet` prints nothing and exits 0. A whole run records its result for `gojo status`. |
| a Claude session starts | A detached `gojo autoupdate run` for this workspace starts when the last attempt is older than 30 minutes (`GOJO_AUTO_UPDATE_MINUTES`; `0` turns it off). The session never waits for it. One run at a time per workspace (a lock in the gojo state directory). |
| `gojo autoupdate on` | A launchd agent (macOS) or a systemd user timer (Linux) runs the update for every registered workspace every 30 minutes (`--minutes 5..1440`), even with no session open. `gojo autoupdate off` removes it; `status` shows it. |

## What it never does

Fast-forward is the only move. A clone is skipped, and reported, when it has
uncommitted changes, local commits that are not on origin (diverged), another
branch checked out than the one `domain.json` declares, no `origin/<ref>`, or an
`index.lock` (another Git process is working in it). A skipped or wrong-branch
clone is not even fetched. Every Git call is non-interactive: no credential
prompt, SSH in `BatchMode`, a 120 second limit per fetch, and status reads use
`--no-optional-locks`. gojo does not merge, rebase, reset, stash or touch task
worktrees.

When the workspace repository records the clones as submodules, gojo sets
`submodule.<name>.ignore all` in the workspace's own local Git config, so a
fast-forward does not show up as a modified gitlink in `git status`.
`gojo publish` writes gitlinks explicitly and is unaffected, but it still
wants `domain.lock.json` to match the clones: run `gojo sync --update-lock`
before publishing.

## Seeing it

`gojo status` (and the session-start context) shows one line, for example
`main clones: 63 current, 2 skipped (repos/a/b: uncommitted changes; ...);
updated 12 min ago`. `gojo doctor` shows the same and warns when the last
update is older than a day or when fetches were refused for authentication:

```text
fetches were refused for authentication. Load your SSH key (ssh-add; on macOS
ssh-add --apple-use-keychain ~/.ssh/<key>) and run gojo repo update.
```

A Claude session opened from the Dock often has no SSH agent, which is the
usual cause; the scheduled job from `gojo autoupdate on` runs in your login
session and does not have that problem.

## The lock

Following does not change what the lock means. `domain.lock.json` still
records the commit each clone had when `gojo sync --update-lock` last ran, and
`gojo sync --frozen` still refuses a clone that is not at its locked commit.
Only the day-to-day drift check changes: a followed clone that is ahead of the
lock is no longer reported as drift. Pin what must not move with
`"pinned": true`, or set `repositories.follow` to `"lock"`.

## A local gojo branch for team docs

`gojo repo branch <group/repo> --apply` (or `--all`) gives a clone a local
branch named `gojo`: the declared branch's files plus team docs in
`gojo-docs/`. Without `--apply` it only shows what it would do.

- **Local only.** gojo never pushes the branch, and teammates do not see it.
  The docs exist on this machine only: deleting the clone deletes them.
- **Shared files do not change.** `domain.json` and `domain.lock.json` keep the
  declared branch, and the lock records the declared branch's commit. The
  switch is `gojo.branchBase` in the clone's own Git config.
- **Updates merge instead of fast-forwarding.** Wherever this page says a clone
  is fast-forwarded, a clone on `gojo` gets a merge commit of the declared
  branch. It cannot conflict, because `gojo-docs/` is the only difference.
- **Nothing moves when the check fails.** Everything outside `gojo-docs/` must
  equal a commit of the declared branch. A hand-made commit on `gojo`, or a
  rewritten upstream branch, is reported and the clone stays where it is.
- **Skipped:** dirty clones, clones on another branch, repositories that have
  their own `gojo-docs`, and the wiki.
- **Commit workspace files by name.** In a workspace that records clones as
  submodules, `git add -A` or `git commit -a` records the local `gojo` commit,
  which teammates cannot fetch, and `git status` does not show it.
  `gojo doctor` fails when that happened, and `gojo sync --commit` puts the
  declared branch's commit back.

Edit the docs in a docs worktree. Only Markdown (`.md`, `.markdown`) and Mermaid
(`.mmd`, `.mermaid`) files are accepted, up to 1 MiB each and 4 MiB together:

```sh
gojo start api-notes --repos shop/api --docs --local
gojo finish api-notes            # shows the change
gojo finish api-notes --apply    # one commit on the local gojo branch; no push, no PR
gojo finish api-notes --cleanup
```

Code tasks still start from the declared branch, and `gojo finish` refuses one
that contains commits from `gojo`. `gojo repo branch <group/repo> --untrack
--apply` returns the clone to the declared branch and keeps the `gojo` branch.
