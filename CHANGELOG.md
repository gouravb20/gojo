# Changelog

## Unreleased

### Added
- One runtime version: the CLI reads its version from the `package.json` it
  ships with, and there is no separate `VERSION` constant to bump.
  `gojo --version`, skill reporting, lock validation and a new lock's
  `engine.version` all use that value. A hand-made copy of only `gojo.mjs` now
  also needs the adjacent `package.json`.
- A release gate: `tests/release-version.test.sh` compares the CLI version,
  `package.json`, the newest CHANGELOG release heading (enforced when
  `GOJO_RELEASE_GATE=1`) and the packed npm tree. The publish workflow runs it
  unconditionally before the npm existence check, so a version, tag, npm or
  release mismatch can no longer reach publish, tag, GitHub release or the
  Homebrew tap.
- `gojo new --resume`: an interrupted first setup leaves a mode-0600
  `.gojo/incomplete-setup.json` marker and prints
  `gojo new <name> --resume --path <dir>`. Resume is non-interactive, reuses
  the recorded creation options, refuses conflicting flags before any change,
  never overwrites existing files and never rolls back, and removes the marker
  only on success. `status --json` gains `setup: {complete, resume}`, and
  doctor and status name the recovery command.
- `--strict` on `new`, `configure`/`setup`, `sync` and `doctor`, plus
  `GOJO_STRICT=1`, exit 1 on actionable warnings after the safe work has run;
  invalid values fail before any change, informational local `file://` notices
  do not count, and doctor JSON reports `strict: {enabled, warnings}` with
  `ok` following the strict decision.
- `gojo doctor --offline` performs no SSH probe, fetch, Git-profile clone or
  MCP handshake. Skipped external checks print `SKIP ... (offline)` and never
  fail or count in strict mode; an uncached required Git profile is a local
  FAIL after its SKIP. `doctor --json` adds `skipped`.
- `gojo help` as an alias; `gojo run -h` prints help; `gojo add-mcp -h` lists
  `--no-start`; an unknown command with `-h` exits nonzero.
- Doctor reports Python 3 and google-adc prerequisites (`gcloud` on PATH and a
  working ADC token), naming the Linux package route, instead of stopping
  setup; a missing domain now also suggests `gojo new [name]`.

### Changed
- `gojo mcp status` prints its package row only when a selected route needs the
  runtime package directory: zero selected routes and HTTP-only selections say
  `packages: not needed`, and the MISSING/target row remains for a selected
  stdio route that runs from `mcp-servers/...`.
- `gojo publish --json` emits exactly one document plus newline: the dry-run
  plan (trailer on stderr), a blocked plan with `ok: false`, the apply/push
  report with `mode` and `ok: true`, or — for any post-plan apply/push
  failure, including a push that fails after a local commit — one masked
  `ok: false` result with `mode`, `error`, `pushed: false` and the real
  `committed`/`commit` state. Only a fatal failure before the plan prints
  nothing on stdout.
- `gojo new` creates the Git repository and selects branches before plugin and
  MCP work. A mandatory-plugin failure is now a soft warning naming
  `--no-plugins` and the resume command; `sync` creates a missing workspace
  repository instead of leaving a registered workspace without `.git`.
- `configure` and `sync` never move an existing clone: only missing submodules
  are initialized, so the wiki/artifacts checkout keeps its branch and the lock
  check no longer fails because gojo moved it.
- An adopted wiki/artifacts/tasks folder whose local content is not yet pushed
  is a guided state: doctor WARNs to commit and push it, the lock check skips
  that folder, and adopting another folder is not aborted.
- Git identity is preflighted before submodule registration, git's own stderr
  is surfaced, pending registrations retry on the next sync, and doctor flags
  staged-but-uncommitted gitlinks.
- Hooks are written as an absolute `<node> <path>/gojo.mjs hook ...` invocation
  (or `gojo` only when it resolves to the same file), so main-clone and
  credential protections do not silently fail open when gojo is not on PATH.
- `mcp bundle sync` tries every declared source and exits 1 with per-source
  errors at the end; `mcp bundle list` separates "not synced yet" from an
  integrity failure and prints no `undefined` fields; soft bundle warnings keep
  one `fatal:` line per source.
- The ADO host-key check is a WARN unless a needed route depends on it, and the
  lock is written with plugin entries pending when APM is missing, linking the
  APM install.
- Empty local artifacts and tasks stores are valid: sync and doctor warn only
  once the folder contains user content, and tasks outside the repository store
  never trigger the repo-task warning.
- `configure` prints one workspace line; declaring an identical repository
  again is a no-op (`already declared`); `workspaces add` on a registered path
  refuses or says it renamed; the `file://` warning prints only on `repo add`
  and doctor, and `created wiki` only on a real creation.
- Missing option values (`--team`, `--user`, `--env-from`) are usage errors,
  `--env-from` is validated before the target directory is created, and
  `gojo init` with no URL and no `--scaffold` is a usage error.
- Worktree/agent identity uses the full task name (`feat-x`, `fix-x`) instead
  of the last path segment.
- The no-git-identity message prints the exact
  `git config --global user.name` and `user.email` commands.
- Linux parity in install and optional-tool guidance: npm with a per-user
  prefix (never `sudo`), Homebrew documented as macOS-first, Node 20+ for MCP
  stdio servers with a NodeSource/nvm route, herdr.dev and Orca release links
  instead of macOS-only commands, and Linuxbrew `node@N` in bundle runtime
  discovery.

### Fixed
- Linux install documentation: npm global installs on distribution Node no
  longer need `sudo` (user prefix plus PATH), the source clone goes to
  `~/src/gojo` instead of the workspace home `~/gojo`, and the Homebrew tap's
  version lag on Linux is called out.
- Docs and `.env.example` document the non-interactive
  `VAR=... gojo add-mcp <name> --no-start` route (mode-0600 store, no secrets
  in examples), the `GOJO_STRICT` contract, Node 20+ for MCP stdio servers, and
  `expect(1)` as a local test dependency.

<!-- pending: items 2 and 4-12, and phase-2 gaps G1-G4 and G9-G31, describe
the intended final behavior; verify each against the merged code before
release. -->

## [0.11.0] - 2026-12-06

### Added (agent support)
- Scoped skills: `gojo-workspace`, `gojo-task-start`, `gojo-cross-repo-change`,
  `gojo-task-finish`, `gojo-repo-onboard`, `gojo-mcp`, `gojo-doctor`,
  `gojo-outputs` and `gojo-publish`. `gojo skills install --scope
  workspace|directory|user`: workspace skills install into one workspace,
  `~/gojo`, or (for sessions that start inside a clone or worktree, where
  Claude Code cannot see workspace skills) the Claude config home; they gate
  themselves on `gojo status --json`, so a user-level copy stays inert outside
  a workspace. `gojo-setup` keeps the home-directory install.
- `gojo status [--json]`, `--json` on `doctor`, `mcps` and `repo list`.
- `gojo agents-md [--check]` and a managed `CLAUDE.md`/`AGENTS.md` section
  written by `gojo sync` (`--no-agents` skips); optional `description` on a
  declared repository feeds its Purpose column.
- Claude Code hooks (`gojo hook`, `gojo hooks install|uninstall|status`):
  SessionStart context, a PreToolUse guard for main clones and credentials, and
  a Stop reminder to update task notes; installed by `sync` into
  `.claude/settings.local.json`.
- `gojo worktree remove` and `worktree prune [--merged] [--apply]`,
  `gojo repo update` (fast-forward only), `gojo foreach`.
- `gojo task start --repo ... --worktrees` (one worktree per repository on one
  branch), `task status`, `task note`, `task done --cleanup`; tasks record an
  optional `branch`.

### Fixed
- `gojo worktree whoami` reported `managed: false` (and `worktree list` "not
  created by gojo") for gojo-made worktrees when the workspace path went through
  a symlink, such as `/var` on macOS.

## [0.10.0] - 2026-12-06

_Never published on its own: these changes shipped as part of 0.11.0._

### Added
- Local-to-shared adoption: `gojo wiki set`, `gojo artifacts set` and
  `gojo task repo set` on a folder that already has files no longer fail at
  sync. `set` probes the remote first (unreachable, empty, or a missing
  `--ref` fails before `domain.json` changes) and warns what sync will do;
  `gojo sync` clones beside the folder, copies the local files into the clone
  as uncommitted changes (a file already on the remote wins; a differing local
  file is kept as `<name>.local`), verifies the copy, and swaps the folder in
  atomically. The original folder is kept as `.<name>.gojo-prev-*`;
  `gojo doctor` warns until it is removed. `--frozen` does not adopt.
- `gojo new --default`: explicitly make a new workspace the registry default.
- Per-command `--help` (`task`, `repo`, `worktree`, `wiki`, `artifacts`,
  `workspaces`, `sync`, `doctor`, `publish`, ...); `gojo skills list` now
  reports where each bundled skill is installed (workspace `.claude/skills`,
  workspace source `.gojo/skills`, Claude config home).
- The `==> workspace: <name> (<why>)` line on stderr when the effective
  workspace is not the registry default or the current directory is inside
  another one; stdout stays parseable for `--json`/`--shell`.
- `gojo doctor` warns once about declared bundle sources that have never
  synced (`run gojo mcp bundle sync`), without using the network; the warning
  also appears for users who deliberately run `--no-mcp`, which never fetches
  them.

### Changed
- Workspace resolution: the `--workspace` flag, then `GOJO_WORKSPACE` from
  the process environment, then the workspace containing the current
  directory (registered workspaces, and directories with a `domain.json`),
  then a `GOJO_WORKSPACE` persisted in gojo's `.env` (an older-install
  leftover that nothing in gojo writes; it applies only outside any workspace
  and is warned about when a workspace you stand in wins over it — silently
  for the `worktree guard` hook), then the registry default, then
  `~/gojo/gojo`. Commands run inside a workspace now operate on that
  workspace. Mutating commands refuse a directory that matched only through
  an unregistered `domain.json` (`gojo workspaces add` or `--workspace`
  required); reporting commands work and say `unregistered`. A stale `.env`
  pin no longer bypasses that gate: standing in an unregistered checkout with
  one now hits the unregistered gate.
- Commands reject unknown or stray positional arguments before any side
  effect (`error: unexpected argument ...`; `gojo mcp clients status` points
  at `gojo mcp status`). Scripts that relied on extra arguments being
  silently ignored now fail with exit 1.
- `--no-mcp` skips Git bundle sources entirely: no clone, fetch or SSH probe
  of bundle hosts (retry later with `gojo mcp bundle sync`). Without the
  flag, `gojo new` and `gojo configure` fetch bundle sources softly —
  non-interactive (no password or host-key prompts), bounded to two minutes
  per Git call — and an unreachable source only prints a `warning:`; the
  command still finishes with exit 0. `gojo mcp bundle sync` stays loud and
  exits 1 on failure.
- Profile `plugins.json` `marketplace`: the ref may be declared as
  `marketplace.ref` or as a `#ref` suffix on `marketplace.repo` (a declared
  `ref` wins). gojo passes the ref to `apm` exactly once — `apm marketplace
  add` refuses a `repo#ref` value combined with `--ref`.

### Fixed
- Origin checks read the stored Git configuration
  (`git config --local --get remote.origin.url` and `--get-all
  remote.origin.pushurl`) instead of `git remote get-url`, so global or
  system `insteadOf`/`pushInsteadOf` rewrites no longer cause false blocking
  errors: cached bundle source clones (`cached bundle source origin does not
  match`), `gojo publish` origin/push-URL checks, and worktree ownership
  markers, which now record the declared URL instead of a rewritten one.
- `gojo new` no longer switches the registry default silently. A new
  workspace becomes the default only when it is the first one, when the
  recorded default's `domain.json` no longer exists, or with `--default`;
  otherwise it prints `default stays <name>` and still registers it.
- `gojo repo add` declares the repository only: it no longer clones and no
  longer registers a submodule; `gojo sync --update-lock` clones, registers
  and locks it (a `file://` add no longer prints a git `fatal`).
- `gojo sync` unregisters the gitlink of a repository that was previously
  locked and is no longer declared (`.gitmodules` section, gitlink and lock
  entry dropped in one local commit limited to those paths; other staged
  files untouched; the clone is never deleted). `gojo repo remove` lists the
  leftovers — clone, submodule registration, `.git/modules/<name>` Git data,
  linked task worktrees — with the command that removes each. `gojo doctor`
  warns about remaining undeclared gitlinks, including hand-added submodules,
  and `gojo worktree list` marks undeclared groups `(undeclared)`.
- `gojo task share` refuses dropped tasks, gives the shared copy a fresh id
  (the original `mine` task keeps working and is marked `(shared as <id>)`
  in `task list`/`task show`), and warns when the task's parent is not in
  the workspace tier.
- Expected failures print `error: <message>` with no stack trace; unexpected
  ones print `internal error: ...; rerun with GOJO_DEBUG=1 for the stack`.
  Output piped into a closed reader (for example `| head -1`) exits 0 quietly.

## [0.9.0] - 2026-12-05

### Added
- `gojo task`: tasks with the states `in-discovery`, `initialized`, `working`,
  `completed`, plus `blocked` and `dropped`, enforced transitions and parent/child
  completion rules. Four tiers: `user` (`~/gojo/tasks`), `mine` (workspace user
  branch only), `workspace` (team branch) and `repo` (a dedicated tasks
  repository, `tasks/<group>/<repo>/<id>.md`). Commands: `add`, `list`
  (`--all`, `--scope`, `--repo`, `--state`, `--tree`, `--json`), `show`, `init`,
  `start`, `block`, `unblock`, `done`, `drop`, `move`, `share`, `save`, `land`
  and `repo`.
- `tasks` in `domain.json`: the tasks repository, mounted as a submodule of the
  workspace like `artifacts`, worked on from a branch named after the user.
  `gojo publish` records the team branch tip and never stages `mine` tasks on
  the team branch; `gojo doctor` warns when they are tracked there.
- Wiki and artifacts repositories are worktree-capable: `gojo worktree create
  artifacts artifacts <task>` (or the shorthand `gojo worktree create artifacts
  <task>`) creates `.worktrees/artifacts/artifacts/<task>` from the artifacts
  submodule, `wiki` works the same way, and both are exempt from the worktree
  policy's repository-group list. `worktree path`, `context-path`, `guard`,
  `list` and `whoami` cover them, and herdr treats them as declared
  repositories. Agent identity also resolves for repositories whose Git data
  was absorbed into the workspace's `.git/modules` (every repository added
  with `repo add`), by reading `core.worktree` when `git worktree list` names
  the Git directory instead of the working tree.

### Changed
- `gojo repo add` falls back to `main` when the remote has neither `develop` nor
  `master`; it asks (or fails without a terminal) only when none of the three
  exists.
- Declared repositories are workspace submodules by default. `gojo sync` and
  `gojo repo add` register each cloned repository (and the wiki repository)
  as a submodule of the workspace: `.gitmodules` plus a gitlink, committed
  locally in one commit that holds only those paths. Nothing is pushed, a
  path already tracked as normal files is refused, and `--frozen` registers
  nothing. Inventory-only (`repositories.submodules: false`) is unchanged.
- Nested submodules are no longer supported: clones are not recursive, locks
  no longer record per-repository `submodules`, and gojo never runs
  `git submodule ... --recursive`.

### Removed
- `gojo repo add --submodules` / `--no-submodules` and the per-repository
  `submodules` field in `domain.json`. A leftover field is ignored; `sync` and
  `doctor` warn about it.

## [0.8.1] - 2026-12-05

### Added
- `gojo repo add <url>` derives the workspace path from the remote URL: an
  Azure DevOps SSH URL `git@ssh.dev.azure.com:v3/<org>/<project>/<repo>` lands
  in `repos/<project>/<repo>` (the organization prefix is ignored), the
  `ssh://` and `https://dev.azure.com/<org>/<project>/_git/<repo>` forms behave
  the same, and other hosts use `repos/<owner>/<repo>`. `--group` and `--path`
  still win.
- `gojo repo add` and `gojo wiki set` pick the branch themselves: `develop`
  when the remote has it, else `master`, else `wiki` for the wiki; only when
  none exists do they ask, and in a non-interactive shell they tell you to pass
  `--ref`. An explicit `--ref` skips the remote check.

### Changed
- An Azure DevOps URL whose project name is not a plain path segment (for
  example `My%20Project`) is refused with a request for `--path`, instead of
  falling back to the team directory.

## [0.8.0] - 2026-12-05

### Added
- `wiki` in `domain.json`: Markdown-only documentation for humans, either a
  folder tracked by the workspace repository or its own repository (`wiki.repo`,
  cloned and locked like a declared repository). `gojo sync` and `gojo doctor`
  warn about non-Markdown files.
- `artifacts` in `domain.json`: HTML and Markdown outputs shared through a Git
  submodule of the workspace (`artifacts.repo`). Cloned on its branch, not
  locked; `gojo sync` registers the submodule (`.gitmodules` + gitlink, local
  commit) so a plain `git add` never embeds the folder; `gojo publish` records
  the current commit as the gitlink. Without a
  repository the folder is local, ignored, and every `sync` and `doctor`
  warns that it may be lost.
- Agent identity: worktree ownership markers record `<repo>/<task>`, group,
  repository, task and a credential-free remote; `gojo worktree list` groups
  worktrees by repository (with `--json`), and `gojo worktree whoami`
  (`--json`, `--shell`) names the current directory.
- `gojo shell-init zsh|bash`: opt-in `claude` shell function that exports
  `GOJO_AGENT*`, warns in read-only main clones, and consults herdr only when
  `GOJO_HERDR=1`; `GOJO_NO_WRAP=1` bypasses it.
- `gojo repo add|list|remove`: declare or drop a repository in `domain.json`
  with the same URL, path and ref validation sync applies. `add` derives
  `repos/<project>/<repo>` from an Azure DevOps URL (organization ignored;
  `owner/repo` on other hosts) and picks `develop`, else `master`, asking only
  when neither exists. `gojo wiki set` looks for a `wiki` branch.
- `gojo wiki` and `gojo artifacts` (`show`, `set <url> [--ref]`, `unset`);
  `gojo new` takes `--wiki URL` and `--artifacts URL` and asks for both
  interactively.


### Changed
- A single `repositories.wiki` entry is read as the top-level `wiki`; declaring
  both, or more than one, is an error.

## 0.7.0

### Added
- Per-machine MCP connector selection: `domain.local.json` may override
  `mcp.servers` with a local subset that fully replaces the shared list for
  that machine, and `gojo mcp use` selects it interactively (`--all`,
  `--none`, `--reset`), with `gojo add-mcp` suggestions for missing
  credentials. Narrowing does not remove previously registered client
  entries. Interactive `gojo init` on a workspace that declares MCP routes
  asks which connectors to enable (default all) before the first sync;
  non-interactive flows keep the shared selection, and `gojo new` never
  prompts (its scaffold declares no routes).
- `gojo init <workspace-git-url>` adopts the published common branch from
  `origin/<teamName>` when the local branch is missing, so consumers set up a
  published workspace from the git link alone. It also accepts `--branch NAME`
  (validated) for workspaces whose remote default branch is not the team
  branch, and no longer pre-checks out gitlinks: inventory-only superprojects
  (`repositories.submodules: false`) clone without submodule worktrees, while
  submodule-mode domains still initialize them after reading `domain.json`.
- `gojo publish`: publish a hand-built or `gojo new` workspace as a Git
  superproject, with declared repositories as gitlinks pinned to
  `domain.lock.json` and `.gitmodules` URLs from the declared repo URLs.
  Dry run by default; `--apply` and `--push` are opt-in. Options:
  `--origin`, `--branch` (remote target only; never switches branches),
  `--force-origin`, `--skip-uncloned`, `--resolve-remote`, `--json`.
  Newly staged changes come from an allowlisted file set; pre-existing tracked
  files remain in the published tree and are secret-scanned. Secret content,
  credential-bearing URLs, symlinks and files over 10 MiB block the run with
  masked output.
  Pushes are `HEAD:refs/heads/<target>` with no force, tags, upstream or
  submodule recursion. Consumers `git clone -b <branch> <url>` (or
  `gojo init <url> --branch <branch>`), then `gojo sync --frozen` and
  `gojo doctor`.
- `gojo herdr install|sync|open` and `gojo worktree create --herdr`: one herdr
  space per declared repository and one tab per Gojo-owned task worktree.
  Object mapping lives under `$GOJO_STATE_DIR/herdr`; gojo reuses only the
  herdr objects it created, reports `needs-attention` without changes
  (`--recreate` to replace), never installs or starts herdr implicitly, and
  never runs commands in panes. With no `HERDR_*` variables the default
  session is used; a stale named session or socket is a hard error.
- `gojo worktree create --locked-base`: opt-in fallback to the repository's
  locked commit when no policy remote base is usable. Precedence:
  `--base` > policy remote base > `--locked-base`.
- Example domain in `domains/example`.
- GitHub Actions test workflow: full shell suites on Ubuntu and macOS
  (Node 20, Python 3.12), plus module syntax checks. The Windows shim is not
  covered by the bash suite (Git Bash/MSYS is unsupported).

### Changed
- `gojo configure` no longer probes or prompts for Orca or herdr. Install them
  explicitly with `gojo orca install` / `gojo herdr install`.
- `domain.lock.json` now uses `lockFormat: 2`: it records `engine.version`
  instead of pinning the gojo engine's content hash. Running a different gojo
  version only warns; `sync --frozen` stays strict on all content hashes.
  Format-1 locks remain readable and are upgraded by `sync --update-lock`.
- `domain.json` is validated against `domain.schema.json`; unknown properties
  are rejected. Remove undeclared keys (such as a legacy `name`) when
  upgrading.
- README now leads with the problem it solves.

### Fixed
- Lock hashes now cover only what a clone contains: git-ignored machine-local
  files (`__pycache__`, local settings) no longer make `sync --frozen` fail on
  a fresh clone.

### Security
- MCP gateway: loopback `Host`/`Origin` checks, 4 MiB request-body limit,
  route-scoped sessions, shutdown Bearer token from `<state>/gateway/token`,
  optional client Bearer auth (`GOJO_MCP_REQUIRE_TOKEN=1`, off by default),
  `--routes` and `--no-env-file` engine flags, allowlisted child environment,
  prewarm off by default, per-route disable on a bad bundle, pinned
  `mcp-remote`, redacted mode-0600 rotating logs, and a JSON pidfile that
  cannot kill a recycled or foreign process.
- MCP bundle sources: only `https`, `ssh`/scp-like and local `file` repositories
  (with a trusted-input warning); credential URLs, remote-helper transports and
  option-like values are rejected. Unpinned, corrupt or hash-mismatched bundles
  fail loudly instead of being served.
- `gojo publish` never writes generated files through symlinks, scans tracked
  content (including index blobs) for secrets, and masks credentials in plans
  and reports.
- Shared-file read-modify-write (`install/.env`, `domain.json`,
  `domain.lock.json`, `mcp-catalog.json`, plus the secrets and settings
  stores) is cross-process locked with dead-owner reclaim and timeout, so
  concurrent gojo writers no longer lose updates or corrupt these files.
  Domain-lock writes revalidate the domain and previous lock under the lock
  and fail with a rerun instruction on a mid-sync change.

## 0.6.0

### Added
- Workspace MCP sync to Claude Code, Claude Desktop and Cursor (`gojo mcp clients`).
- `username` in machine settings; `--user` and an interactive prompt.
- `docs/mcp-clients.md`; `docs/runbook.md` replaces the root runbook.

## 0.5.0 and earlier

See the git history.
