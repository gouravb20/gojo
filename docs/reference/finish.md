# Finishing a task (`gojo finish`)

What `gojo finish` plans, applies and cleans up for a task started with
`gojo start`. The quickstart is in the [README](../../README.md); every
reference page is listed in the [index](index.md). Legacy `gojo task` IDs are
not handled here (see [legacy tasks](tasks.md)).

```bash
gojo finish ADO-1234                 # read-only plan
gojo finish ADO-1234 --apply         # test, push, open linked pull requests
gojo finish ADO-1234 --apply --draft # same, and leave every pull request a draft
gojo finish ADO-1234 --cleanup       # after the pull requests merged
gojo finish ADO-1234 --json          # any of the above as JSON
```

A docs session started with `gojo docs` or `gojo start --docs` is finished the same
way, with other rules: see [docs sessions](docs.md#send-the-docs).

## The plan

Without a flag it changes nothing. It resolves the task record and the merge
order, then reports for each worktree its branch, uncommitted changes, commits
ahead of the base, upstream and unpushed commits, existing pull requests and
the exact next actions. GitHub and Azure DevOps lookups use `gh` or `az`
read-only; a missing tool or failed lookup is a blocker when work needs
shipping. Tests are reported as not run at this stage. It exits 1 when the plan
is blocked.

## Declaring tests and reviewers

Each repository entry in `domain.json` can carry three optional keys:

```json
{ "path": "repos/shop/api", "repo": "git@github.com:acme/api.git", "ref": "main",
  "test": "npm test", "testTimeoutSeconds": 1800,
  "reviewers": ["alice", "bob"] }
```

- `test` is a shell command run in the task worktree by `--apply`. It comes
  from shared workspace content, so it is part of the workspace's
  [trust surface](trust.md): `gojo trust --show` lists it under
  *Repository tests*, and `--apply` runs it only when this machine's trust
  record contains exactly that command for that repository. A new or changed
  command (someone pushed a different `test` to the workspace) stops `--apply`
  before any test runs: `test command not trusted: <repo> (<command>) ...
  Review with gojo trust --show, then run gojo trust`. Finish never prompts and
  has no `--trust` flag, so an agent running it cannot accept the change.
- `testTimeoutSeconds` is the limit for that repository's `test`, a whole number
  of seconds from 1 to 86400. Without it the limit is 120 seconds.
- `reviewers` are provider handles requested on the pull requests gojo
  creates. A declaration with an empty handle, a handle starting with `-`, or
  one containing a NUL or a newline is rejected when the domain loads, and
  duplicates are ignored. Reviewers are applied only to pull requests created
  by that run; gojo does not change reviewers on an existing pull request.

## Apply

`--apply` re-checks the plan and refuses a blocked, dirty or diverged one. It
takes a per-task lock, so two runs cannot push or open the same pull request.
Then, in order:

1. **Tests first.** Every declared `test` runs, repository by repository in
   merge order, before any branch is pushed, any pull request is touched or
   the task record changes. Each command must be trusted (above). The
   command's output goes to stderr. Each command has a limit of 120 seconds,
   or the repository's `testTimeoutSeconds`, and 10 MiB of output; a test
   still running at its limit fails with `timeout after <n> s; raise
   testTimeoutSeconds in domain.json`. The first failure stops
   everything: nothing is pushed, no pull request is created or edited, and
   the task record is not changed. A test that leaves the worktree changed (a
   new commit, a switched branch, uncommitted files) is treated as a failure
   for the same reason. A repository with no declared `test` is reported as
   `not declared in domain.json; not run`, so run its tests yourself.
2. **Push and open.** Each recorded branch is pushed to `origin` (never
   forced), and one pull request per repository is opened against the recorded
   base branch, with the declared reviewers requested.
3. **Link.** Descriptions are rewritten so every pull request names its
   siblings in merge order. The work item is linked natively: Azure DevOps
   gets `AB#<n>` in the body and `--work-items` on creation, and a GitHub
   issue gets a non-closing `Related: owner/repo#n` line, so merging does not
   close the issue.
4. **Ready.** For a multi-repository task the pull requests are created as
   drafts and are marked ready only after every sibling exists and the links
   succeeded. A repository with nothing left to ship, or one already cleaned
   up, counts as satisfied. `--draft` keeps every pull request a draft. Gojo
   marks a draft ready only when it recorded creating that pull request as an
   automatic multi-repo draft; a draft that you asked for with `--draft`, or a
   reused draft whose origin gojo does not know, is never marked ready. For an
   unknown-origin reused draft, finish warns you to review it and mark it ready
   manually.

Pull request descriptions carry three managed sections (changes, tests and
sibling pull requests) between `gojo:begin` and `gojo:end` HTML comments. A
rerun replaces only what is between those markers and leaves any text you
added. If the markers are damaged, gojo leaves that description alone and
warns.

Progress is written to the task record after each repository (push, pull
request created, links, ready), so a rerun continues where the last one
stopped and never opens a second pull request. A rerun with nothing left to push, open
or edit writes nothing and does not run the tests again. `--apply` never
force-pushes, merges, removes a worktree or edits a main clone.

## Cleanup

`--cleanup` runs after the pull requests merged. It shares the same per-task
lock as `--apply`, so its plan, observations and removals cannot overlap an
apply. When an attempt sees a merged pull request at a worktree's current
commit, it records that provider-observed
merge in the task record even if it keeps the worktree (for example because it
is dirty), so `gojo metrics` can count the merge without a provider call; a
task that no cleanup attempt has checked since its pull request merged still
lacks that observation. For each repository it removes the clean, fully
pushed worktree and its local branch when the provider confirms the merge,
records the removal, and marks the task finished once every repository is
done. A squash or rebase merge leaves the original
commits on no remote, so for those gojo accepts the provider's merged pull
request as proof only when that pull request was merged at exactly the
worktree's current commit. A pull request merged at an older commit, an open or unknown pull
request, a dirty worktree or a branch with commits that are on no remote keeps
the worktree and says why (exit 1). Notes, remote branches and main clones are
never touched.
