# Publish a workspace as a superproject

`gojo publish`: dry run, allowlisted staging and what it never does. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

A workspace made with `gojo new`, or written by hand, can be shared as a Git
superproject. Each repository declared in `domain.json` becomes a submodule
gitlink whose `.gitmodules` URL is the declared `repo` URL.

```sh
gojo sync --update-lock                         # clone what's missing and pin commits (required)
gojo publish --origin git@host:team/workspace.git            # dry run: no workspace changes; exceptions below
gojo publish --origin git@host:team/workspace.git --apply    # commit locally
gojo publish --origin git@host:team/workspace.git --push     # commit and push the current branch
```

- **Dry run by default.** A plain `gojo publish` changes nothing in the
  workspace. Two explicit exceptions can touch the network or gojo's state
  cache even on a dry run: resolving a Git-backed profile (cloned/fetched
  before planning) and `--resolve-remote` (`git ls-remote`).
  `--apply` makes local changes only. `--push` also pushes the current
  branch to `origin`. `--branch NAME` pushes it as `NAME` and never switches
  your local branch.
- **Pinned commits.** Gitlinks equal `domain.lock.json`. A clone whose HEAD
  differs from the lock blocks the run. A repository that isn't cloned uses its
  locked commit; with no lock entry it blocks, unless you pass `--skip-uncloned`
  or `--resolve-remote` (which runs `git ls-remote`).
- **Allowlisted staging.** Newly staged changes are allowlisted. gojo stages:
  - the domain files, lock and schemas;
  - `.gitignore` and `.gitmodules`;
  - the shared context folder and the other local assets the lock hashes;
  - the worktree policy;
  - the active workspace profile.

  It never stages `.env` files, `domain.local.json`, `.claude/`, worktrees,
  `.gojo/state/` (task records and notes), keys or symlinks, and it refuses files over 10 MiB.
  A fresh repository's commit contains only those allowlisted files. In an
  existing repository, pre-existing tracked files stay in the published tree
  even outside the allowlist — gojo never adds anything outside it, and their
  tracked content (index blobs included) is secret-scanned too.
- **Secret checks.** URLs with embedded credentials and secret-looking content
  block the run, and they are masked in its output.
- **Origin.** A different existing `origin` is refused unless you pass
  `--force-origin`.
- **Pushes are minimal.** gojo never force-pushes, never pushes tags and never
  pushes the child repositories.
- **Machine output.** `--json` prints exactly one JSON result on stdout; the
  dry-run trailer and all warnings go to stderr. A dry run prints the plan; a
  blocked plan prints it with `ok: false` while the blocking reasons go to
  stderr as `error:` lines (exit 1); a successful `--apply`/`--push` prints
  the report with `mode`, `commit`, `sha`, `pushed`, `ok: true`. Every
  `--apply`/`--push` failure after a plan also prints one masked result:
  `ok: false` with `mode`, the `error` and `pushed: false`, plus
  `committed: true` and the new commit's `sha` when this invocation created
  it (`committed: false`, `commit: null` otherwise), with exit code 1 — so a
  commit that now exists is always visible to the caller. Only a fatal
  failure before the plan prints nothing on stdout; the error goes to stderr.
  URLs in the JSON are masked.

Teammates consume a published workspace with `git clone -b <branch> <url>`
(submodules are initialized one level deep unless inventory-only) or `gojo clone <url> --branch
<branch>`, then `gojo sync --frozen` and `gojo doctor`. The remote's default
branch may differ from the team branch, so name the branch explicitly; init
also adopts `origin/<teamName>` when the local common branch is missing. A
published workspace's `.claude/settings.json` is machine-local and never
published — copy `.claude/settings.example.json` on a fresh machine instead.
Inventory-only workspaces (`repositories.submodules: false`) publish the same
way.
