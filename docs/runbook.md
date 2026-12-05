# Gojo operator runbook

This is the task-oriented guide for installing gojo, creating and switching
workspaces, synchronizing them, and operating MCP bundles. For the complete
configuration reference, see [README.md](../README.md).

## 1. Install or upgrade

Requirements: Git, Node.js 18+, and Python 3 when using the MCP gateway. APM is
needed only for environments that declare APM packages.

Homebrew is the recommended installation on macOS and Linux:

```bash
brew install gouravb20/tap/gojo
gojo --version
gojo --help
```

Upgrade later with:

```bash
brew update
brew upgrade gojo
```

Use only one global installation method. Homebrew, npm, and pnpm can otherwise
place different `gojo` executables on `PATH`. Check the effective executable
with `command -v gojo` when diagnosing an unexpected version.

For source development instead:

```bash
git clone https://github.com/gouravb20/gojo.git
node gojo/gojo.mjs --help
```

## 2. Create the first workspace

Start from your home directory. Setup asks for the **team first**, because the
team names the shared Git branch, then for the **username**, which names your
`<username>/<mac|linux|windows>` branch. The username is stored only on this
machine (`~/.gojo/settings.json`). Use `--team` and `--user` for
non-interactive setup.

```bash
cd "$HOME"
gojo new team1 --team your-team --user your-username
cd "$HOME/gojo/team1"
gojo configure -y
gojo doctor
```

This creates `~/gojo/team1`, scaffolds `domain.json`, installs gojo's skills,
registers the workspace, makes it active, and performs the first sync. With no
name, the default is `~/gojo/gojo`.

Setup reuses installed tools without a blanket version check. It still runs
checks declared by the environment, such as VPN status. Orca and herdr are not
required; setup only lists their install commands (`gojo orca install` and
`gojo herdr install`) for anyone who wants them later.

If you use herdr, `gojo herdr sync` creates one space per cloned repository.
`gojo herdr open <group> <repo> [task]` focuses a space or an existing task tab,
and `gojo worktree create ... --herdr` creates a worktree and then opens it as a
tab. Gojo reuses only the herdr objects it created itself. When a recorded
object no longer matches, gojo reports `needs-attention` and changes nothing;
run again with `--recreate` to replace it. See the README section "herdr spaces
and tabs".

To copy an existing environment without copying its credentials:

```bash
gojo new team2 --team your-team --env-from /path/to/environment
```

`--path` overrides the destination for one command. `GOJO_WORKSPACE_HOME`
changes the default parent directory. Existing legacy workspaces rooted
directly at `~/gojo` remain valid.

## 3. Create, list, and switch workspaces

```bash
gojo new workspace-1 --team your-team
gojo new workspace-2 --team your-team
gojo workspaces
gojo workspaces use workspace-1
gojo workspace use "$HOME/gojo/workspace-2"   # singular alias; paths work too
```

The registry lives in `~/.gojo/settings.json`. Each entry has a unique local
name and absolute path; team metadata comes from its `domain.json`.

Register an existing gojo workspace without switching to it:

```bash
gojo workspaces add client "$HOME/gojo/client"
```

Forget an inactive workspace without deleting any files:

```bash
gojo workspaces remove client
```

Switch away from the active workspace before forgetting it. `remove` changes
only the registry; it is not a cleanup or deletion command.

### Workspace resolution and overrides

The effective workspace is selected in this order:

1. `GOJO_WORKSPACE` from the process environment or gojo `.env`
2. `workspace` in `~/.gojo/settings.json`
3. `~/gojo/gojo` (or a legacy `~/gojo/domain.json` installation)

If `gojo workspaces use` reports an override, either unset it for the current
shell or edit the local `.env` that set it:

```bash
unset GOJO_WORKSPACE
gojo workspaces
```

The `*` in the list marks the effective workspace; `[default]` marks the saved
default. They differ when an override is present.

## 4. Clone an existing domain workspace

Use a fresh destination and avoid unrelated local Git histories:

```bash
export GOJO_WORKSPACE="$HOME/gojo/team1"
gojo init <workspace-git-url>
gojo configure -y
gojo doctor
```

`init` adopts the published common branch from `origin/<teamName>` when the
local branch is missing, so the git link alone is enough even if the
repository's default branch is something else. With declared MCP routes, an
interactive init asks which connectors to enable on this machine (default:
all) before the first sync; non-interactive flows keep the shared selection.
Adjust later with `gojo mcp use` (interactive, `--all`, `--none`, `--reset`);
enter any missing credentials with `gojo add-mcp <name>`, then rerun
`gojo doctor`.

For a new empty domain repository, use `gojo init --scaffold` and review the
resulting `domain.json` before syncing. Do not run `init` against a populated,
unrelated directory; it refuses a non-Git, non-empty target.

## 5. Daily reconciliation

From the active workspace:

```bash
gojo sync                 # converge declared repositories, docs, skills, MCP
gojo configure -y         # machine checks, packages, skills, bundle sources
gojo doctor               # validate the result
gojo settings show
gojo workspaces
```

After changing `domain.json`, the active environment, or the gojo engine:

```bash
gojo sync --update-lock
gojo doctor
```

Review `domain.lock.json` changes before committing them. Use `gojo sync
--frozen` in verification or CI when the lock must not change. If `domain.json`
or the lock changed while sync was running, gojo refuses the stale lock write;
rerun `gojo sync --update-lock`.

Normal sync does not pull, reset, or clean existing repository clones. Main
clones are reference checkouts; make task changes in task worktrees. For an
inventory-only superproject, set `repositories.submodules` to `false`: gojo
clones into empty gitlink directories independently and registers nothing. In
the default submodule mode `gojo sync` registers each declared repository as a
workspace submodule (one local commit, never pushed); nested submodules inside
declared repositories are not supported.

## 6. Team and user branches

```bash
gojo identity
gojo settings set username you  # remember this machine's username
gojo branch --team your-team   # set team once, then select your user branch
gojo branch                    # select <username>/<mac|linux|windows>
gojo branch --common           # select the shared <teamName> branch
```

A new repository has unborn branches until its first commit. gojo does not
create that commit or push branches for you. Make the initial shared commit on
the team branch deliberately, then return to your user branch.

## 7. Task worktrees

With `.gojo/worktree-policy.json` configured:

```bash
gojo worktree create <group> <repo> <task-branch>
gojo worktree path <group> <repo> <task-branch>
gojo worktree context-path <group> <repo> <task-branch>
gojo worktree list
```

Creation fetches `origin --prune`, selects the policy base, refuses existing
branches and destinations, and records ownership in the main clone's Git
metadata. Active task notes live under `.gojo/context/active/` and are ignored.

Base precedence: `--base REF` always wins; otherwise the policy's fresh remote
base is used; `--locked-base` is an opt-in fallback to the repository's
`domain.lock.json` commit when no policy remote base is usable (for example a
local-only clone with no origin). The locked commit must be a full
40-character SHA present in the main clone. A lock entry alone never selects
the base without `--locked-base`.

To audit a proposed main-clone Git command without executing it:

```bash
gojo worktree guard <group> <repo> status --short
gojo worktree guard <group> <repo> fetch origin --prune
```

Read-only inspection and exactly `fetch origin --prune` are allowed. Writes
belong in a task worktree. Guarded removal is a separate migration stage; do
not force-remove worktrees.

## 8. Environments and profiles

```bash
gojo profile list
gojo profile create my-env --from base --in-domain
gojo profile validate my-env
gojo profile use my-env
gojo sync --update-lock
gojo doctor
```

A workspace may contain multiple environments under `.gojo/profiles/<name>/`.
The domain selects the active one. Machine-local defaults belong in
`~/.gojo/settings.json`, not in shared domain files.

## 9. MCP servers and bundles

List and configure routes:

```bash
gojo mcps
gojo mcp status
gojo mcp bundle list
gojo mcp bundle sync
gojo mcp clients           # register the workspace MCPs without starting the gateway
gojo mcp use               # choose this machine's connector subset (--all/--none/--reset)
```

See [MCP client setup](mcp-clients.md) for client locations, verification,
and Desktop policy restrictions. Registration does not verify authentication
or start the gateway. When you intend to use it:

```bash
gojo mcp up
gojo mcp status
gojo mcp down
```

### Gateway operations

- State (pidfile, redacted log, unpacked bundles) lives in gojo's state dir,
  not the workspace. Logs are mode 0600 and rotate at 5 MiB with one backup;
  `gojo mcp logs [-f]` follows them.
- Shutdown is gated on a per-install Bearer token in `<state>/gateway/token`.
  Client Bearer auth is optional (`GOJO_MCP_REQUIRE_TOKEN=1`, off by default).
- Serve only some routes with `engine.py --routes R1 R2`; disable dotenv
  credential files with `--no-env-file`. Stdio prewarm is off unless
  `GOJO_MCP_PREWARM=1`.
- A bundle that is corrupt or fails its SHA-256 pin disables only that route
  (HTTP 503 with the reason). Other routes keep serving; restore the pinned
  artifact or update the catalog deliberately.
- `gojo mcp down` shuts down gracefully with a Bearer token from
  `<state>/gateway/token` (sent to `/__shutdown`), then validates the JSON
  pidfile `{pid, started, token}` itself (timing-safe token match) before any
  listener-identity/SIGTERM fallback. Pre-0.7 bare-integer pidfiles are not
  trusted, so a recycled or unrelated process is not stopped.

### Install bundles from Git repositories

Declare sources in the environment `gojo.json` under `bundleSources`, or in the
workspace `domain.json` under `mcp.bundleSources`:

```json
{
  "bundleSources": [
    {
      "repository": "https://github.com/example/public-mcp-bundles.git",
      "ref": "main",
      "path": "bundles"
    },
    {
      "repository": "git@ssh.example.com:team/private-mcp-bundles.git",
      "commit": "<full-40-character-commit>",
      "path": "bundles/private-server-1.0.0-deadbeef.mcpb"
    }
  ]
}
```

`path` can be a directory scanned recursively or one exact `.mcpb` file.
Multiple public and private sources can be combined. `ref` follows updates;
`commit` pins the source. Catalog SHA-256 pins still verify every route. Cached
old bundle versions are retained so existing pins do not break.

If a bundle is replaced or repacked, its content hash changes. Update both the
content-addressed file name and `sha256` in the environment's MCP catalog, then
run bundle sync and doctor. Never disable hash verification.

## 10. Credentials and private content

- Credentials stay in gojo's local mode-0600 secret store (default
  `~/.gojo.json`) or environment variables, never in `domain.json`, bundle
  repositories, or source control. Client configs get route addresses only;
  the one exception is the optional gateway Bearer token, written into
  user-level Cursor/Desktop entries when `GOJO_MCP_REQUIRE_TOKEN=1` is enabled.
- `gojo env` lists stored credential names. Avoid `--export` in shared logs.
- Treat `.mcpb` files as release artifacts: scan every archive member,
  including `node_modules`, for private registry URLs, credentials, user home
  paths, customer data, and organization-specific content before publishing.
- Public bundle repositories must contain only content that is licensed and
  safe for public redistribution. Keep organization-owned and private-mirror
  builds in the organization's private repository.

## 11. Safe Git workflow

- Review `git status` before staging; do not commit generated runtime state.
- Keep `.claude/`, `.worktrees/`, `domain.local.json`, and
  `.gojo/context/active/` ignored.
- Commit and push workspace domain changes deliberately. Creating or switching
  a workspace does not push it.
- Ask the repository owner before rewriting published history or changing
  branch protection. If direct pushes are rejected, use a feature branch and a
  pull request.

### Publish a workspace as a superproject

Share a hand-built or `gojo new` workspace as one Git repository whose declared
repositories become submodule gitlinks pinned to `domain.lock.json`:

```bash
gojo sync --update-lock                              # pin clean commits first (required)
gojo publish --origin git@host:team/workspace.git            # dry run: no workspace changes*
gojo publish --origin git@host:team/workspace.git --apply    # local commit only
gojo publish --origin git@host:team/workspace.git --push     # commit + push current branch
```

`--branch NAME` pushes the current branch to remote `NAME` without switching
local branches. A different existing origin needs `--force-origin`. Uncloned
repositories use their locked commit; with no lock entry the run blocks unless
you pass `--skip-uncloned` or `--resolve-remote` (explicit `git ls-remote`).
Staging is allowlist-only (domain files, lock, schemas, lock-hashed assets,
worktree policy, active workspace profile, `.gitignore`, `.gitmodules`). A new
repository's commit contains only that set; in an existing repository,
pre-existing tracked files remain in the published tree and are
secret-scanned (index blobs included) — gojo never adds paths outside the
allowlist. Secrets, credential URLs, symlinks and files over 10 MiB block
with masked output. Pushes never force, never include tags and never push
child repos.

*Dry-run exceptions: resolving a Git-backed profile may clone/fetch it into
gojo's state cache before planning, and `--resolve-remote` queries the remote.

Consumers use `git clone -b <branch> <url>` (one-level submodules unless the
domain is inventory-only) or `gojo init <url> --branch <branch>`, then run
`gojo sync --frozen` and `gojo doctor`. The remote's default branch may differ
from the team branch, so name it explicitly; init also adopts
`origin/<teamName>` when the local common branch is missing. A published
workspace's `.claude/settings.json` is machine-local and not published — copy
`.claude/settings.example.json` on a fresh machine.

## 12. Troubleshooting

| Symptom | Action |
|---|---|
| Commands operate on the wrong workspace | Run `gojo workspaces`; inspect `GOJO_WORKSPACE` and `.env`. |
| `gojo doctor` says the engine or domain changed | Run `gojo sync --update-lock`, review the lock diff, rerun doctor. |
| A `.claude-home` error appears | Remove that legacy shim. Claude uses `~/.claude` or `CLAUDE_CONFIG_DIR`; gojo never uses `.claude-home`. |
| A workspace is listed as missing `domain.json` | It is a legacy/non-gojo checkout or the path is wrong. Restore the domain or register the correct path. |
| Bundle source path does not exist | Check `path`, `ref`/`commit`, repository access, then rerun `gojo mcp bundle sync`. |
| Bundle SHA mismatch | Restore the exact pinned artifact or deliberately update the catalog file name and hash; never bypass verification. |
| Unexpected old CLI after upgrade | Check `command -v gojo`, `gojo --version`, and competing brew/npm/pnpm installations. |

Finish recovery with:

```bash
gojo configure -y
gojo sync --update-lock
gojo doctor
```

## Current limits

Workspace creation, registry, sync, profiles, bundle sources, and safe worktree
creation are supported. Local worktrees and their ownership metadata stay local
and ignored; migration does not move or publish them. Session-start worktree
synchronization, guarded
worktree removal, hook cutover, and full legacy `.agent-workspace` retirement
are later migration stages. Do not assume those are automated yet.
