# Gojo operator runbook

This is the task-oriented guide for installing gojo, creating and switching
workspaces, synchronizing them, and operating MCP bundles. For the complete
configuration reference, see [docs/reference/index.md](reference/index.md).

## 1. Install or upgrade

Requirements: Git, Node.js 18+ (Node 20+ is recommended, and some MCP stdio
servers need it), and Python 3 when using MCP setup or the gateway. APM is
needed only for environments that declare APM packages.

Homebrew is the primary installation on macOS:

```bash
brew install gouravb20/tap/gojo
gojo --version
gojo --help
```

Upgrade later with `brew update && brew upgrade gojo`.

On Linux, **npm is the recommended install**: the Homebrew tap works there but
can lag the npm release.

```bash
npm install -g @gouravb20/gojo
```

If Node comes from the distribution package (apt), npm's global prefix is
`/usr/local`, which your user cannot write, so `npm install -g` fails with
`EACCES`. Set a per-user prefix once and add it to `PATH` — never use `sudo`:

```bash
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.bashrc   # or ~/.zshrc
npm install -g @gouravb20/gojo
```

Node installed with nvm, volta or fnm does not need the prefix change. Ubuntu
24.04 ships Node 18; install Node 20 from NodeSource
(`curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -`, then
`sudo apt install -y nodejs`) or with nvm before relying on stdio MCP servers.
`gojo mcp status` names an old Node when it finds one.

Use only one global installation method. Homebrew, npm, and pnpm can otherwise
place different `gojo` executables on `PATH`. Check the effective executable
with `command -v gojo` when diagnosing an unexpected version. The CLI reads its
version from the `package.json` next to `gojo.mjs`, so keep that file with any
hand-made copy of the script.

For source development instead — clone it **outside the workspace home**,
because `~/gojo` is where workspaces live:

```bash
git clone https://github.com/gouravb20/gojo.git ~/src/gojo
node ~/src/gojo/gojo.mjs --help
```

Contributors running the shell suites locally also need `expect(1)` (three
interactive prompt tests skip without it): `sudo apt install expect` or
`brew install expect`.

## 2. Create the first workspace

Start from your home directory. Setup asks for the **team first**, because the
team names the shared Git branch, then for the **username**, which names your
`<username>/<mac|linux|windows>` branch. The username is stored only on this
machine (`~/.gojo/settings.json`). Use `--team` and `--user` for
non-interactive setup.

```bash
cd "$HOME"
gojo new team1 --team your-team --user your-username
cd "$HOME/gojo/base/team1"
gojo setup -y
gojo doctor
```

This creates `~/gojo/base/team1`: `base` is the profile's name, and an
environment can name an `organization` instead (see [layout](reference/layout.md)).
It scaffolds `domain.json` and `context/`, installs gojo's skills,
registers the workspace (making it the registry default when it is the first
one; later workspaces need `--default` or `gojo workspaces use`), and performs
the first sync. Without a name it uses the team's name, or `gojo` when there is no
team.

Setup reuses installed tools without a blanket version check. It still runs
checks declared by the environment, such as VPN status. Orca and herdr are not
required; setup only lists their install commands (`gojo orca install` and
`gojo herdr install`) for anyone who wants them later.

If you use herdr, `gojo herdr sync` creates one space per cloned repository.
`gojo herdr open <group> <repo> [task]` focuses a space or an existing task tab,
and `gojo worktree create ... --herdr` creates a worktree and then opens it as a
tab. Gojo reuses only the herdr objects it created itself. When a recorded
object no longer matches, gojo reports `needs-attention` and changes nothing;
run again with `--recreate` to replace it. See [herdr spaces and tabs](reference/host-tools.md#herdr-spaces-and-tabs-optional).

To copy an existing environment without copying its credentials:

```bash
gojo new team2 --team your-team --user your-username --env-from /path/to/environment
```

The copied profile is named after the environment directory's basename; pass
`--profile <name>` as well when the domain expects a specific profile name.
`--path` overrides the destination for one command. The default parent is the
gojo home, `defaultGojoHome` in `~/.gojo/settings.json` (`gojo setup` records
`~/gojo`; change it with `gojo settings set defaultGojoHome <dir>`;
`GOJO_WORKSPACE_HOME` overrides it for one shell). `gojo clone <url>` uses it
too, unless you pass a directory as the second argument. Workspaces from before
0.42.0, at `~/gojo/<name>` or directly at `~/gojo`, stay where they are and remain
valid.

## 3. Create, list, and switch workspaces

```bash
gojo new workspace-1 --team your-team --user your-username
gojo new workspace-2 --team your-team --user your-username
gojo workspaces
gojo workspaces use workspace-1
gojo workspace use "$HOME/gojo/base/workspace-2"   # singular alias; paths work too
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

1. `--workspace DIR` for that one run
2. `GOJO_WORKSPACE` from the process environment
3. the registered workspace that contains the current directory, including its
   `.worktrees/` and `repos/` trees; a directory containing a `domain.json`
   that is not registered also matches
4. `workspace` in `~/.gojo/settings.json` (the registry default)
5. `~/gojo/gojo` (or a legacy `~/gojo/domain.json` installation; when `gojo` is an
   organization's folder, `~/gojo/gojo/gojo`)

A `GOJO_WORKSPACE` line in gojo's `.env` (an older-install leftover) is no
longer read since 0.16.1. gojo warns once that it is ignored (silently for the
`worktree guard` hook); delete the line.

When the effective workspace differs from the registry default, or the current
directory sits inside a different workspace, commands print one
`==> workspace: <name> (<why>)` line on **stderr**; stdout stays parseable for
`--json` and `--shell`. A directory that matched only through its
`domain.json` is treated as unregistered: reporting commands (doctor, `list`,
`worktree path|whoami|guard`) work and say `unregistered`, while mutating
commands refuse and name the `gojo workspaces add <name> <dir>` command to run.
`--workspace` and a process-environment `GOJO_WORKSPACE` are explicit and
bypass that gate.

`gojo new` makes the new workspace the registry default only when it is the
first one, when the recorded default's `domain.json` no longer exists, or with
`--default`; otherwise it registers the workspace and prints
`default stays <name>`. `gojo workspaces use <name>` switches the default and
notes when the current directory is inside another workspace. On an existing
installation, `gojo clone` (or `gojo init` inside an existing directory) registers the
workspace but does not switch the default unless it is the first; follow it with `gojo workspaces use <name>`.

If `gojo workspaces use` reports an override, unset it for the current shell:

```bash
unset GOJO_WORKSPACE
gojo workspaces
```

The `*` in the list marks the effective workspace; `[default]` marks the saved
default. They differ when an override is present.

## 4. Clone an existing domain workspace

Use a fresh destination and avoid unrelated local Git histories:

```bash
gojo clone <workspace-git-url> --team team1   # asks the team if omitted; continues into gojo setup
cd "$HOME/gojo/acme/team1"                    # acme: the organization its environment names
gojo doctor
```

`gojo clone` runs `gojo setup` itself after the clone (one combined install
question on a terminal; `--install-tools --install-plugin` answer it for scripts,
`--no-setup` skips the setup step), so `gojo setup` is only run again by hand
after a problem or with `--no-setup`.

`clone` asks for the team first; the team names the directory (`--name` gives it
another name, for a second clone) and is the only
branch fetched (`origin/<team>`), so the git link plus the team is enough even
if the repository's default branch is something else. Without a terminal and
without `--team` it uses the repository name and its default branch. With declared MCP routes, an
interactive clone asks which connectors to enable on this machine (default:
all) before the first sync; non-interactive flows keep the shared selection.
Adjust later with `gojo mcp use` (interactive, `--all`, `--none`, `--reset`);
enter any missing credentials with `gojo add-mcp <name>`, then rerun
`gojo doctor`.

`gojo setup -y` never installs anything: it lists the environment's missing
`tools` with their install commands. Install them yourself, answer yes when an
interactive `gojo setup` asks (the default is no), or pass `--install-tools` in
a container or CI. The tools' commands are part of the trust review.

To make a directory you already have into a workspace, `cd` into it and run
`gojo init`, then review the resulting `domain.json`. It picks the environment
the directory carries (else your default, else `base`), lists existing Git
checkouts without declaring them (`--repos` declares them), and refuses your
home directory or a place inside another workspace.

### SSH remotes on a fresh machine

gojo clones over SSH and probes every SSH Git host before the first clone
(BatchMode, no prompts, no automatic `known_hosts` edits) and explains what is
missing. Prepare a fresh machine once:

1. Install an OpenSSH client and create a key: `ssh-keygen -t ed25519`.
   Azure DevOps needs an RSA key instead: `ssh-keygen -t rsa -b 4096`.
   `gojo clone`, `gojo init` and `gojo setup` offer to do this step for you on
   a terminal, but a key you already have is used first: GitHub reuses
   `~/.ssh/id_ed25519_github` or `~/.ssh/id_ed25519`, Azure DevOps
   `~/.ssh/id_rsa_azure_devops` or `~/.ssh/id_rsa`, and a key your ssh config
   already names for the host. Only when nothing fits is a dedicated key
   created. Each provider is pinned to its own hosts in `~/.ssh/config`, the
   public key is printed to approve, and if another entry of yours still
   offers its key to those hosts gojo shows the line and offers to edit just
   that entry (a backup goes to `~/.local/share/gojo/ssh-config-backups/`).
   `-y` does not answer those
   questions; `--create-ssh-key` answers the key and pin ones. No key is
   created without a terminal, so in a container or CI create the keys ahead
   of time and add the `IdentityFile` entries yourself (or run
   `gojo setup --create-ssh-key`, which only pins when the keys exist).
2. Approve the public key with your Git host — for Azure DevOps, under
   *User settings > SSH public keys*.
3. Trust the host key and verify authentication before the first gojo run:

   ```bash
   git ls-remote <git-url-of-one-repository>
   ssh -T git@ssh.dev.azure.com     # or git@github.com
   ```

   Answer `yes` to the known-hosts question once. Both hosts refuse to open a
   shell on success; a `Permission denied` means the key is not approved yet.

Never embed a personal access token in a repository URL. For HTTPS remotes use
an approved credential helper (for example Git Credential Manager) instead.

## 5. Daily reconciliation

From the active workspace:

```bash
gojo sync                 # converge declared repositories, docs, skills, MCP
gojo setup -y         # machine checks, packages, skills, bundle sources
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

`gojo sync` starts the MCP gateway when `mcp.enabled` is true. Pass `--no-mcp`
to reconcile everything else without touching MCP — use it for setup-only runs
when the gateway is not wanted yet; it also skips Git bundle sources entirely
(no clone, fetch or SSH probe of bundle hosts). Client registration is separate:
`gojo mcp clients` and `gojo setup` write the declared client entries
even when `mcp.enabled` is false.

Without the flag, `gojo new` and `gojo setup` synchronize declared bundle
sources non-interactively (no password or host-key prompts; each Git call is
bounded to two minutes). An unreachable source only prints a `warning:` naming
it and suggesting `gojo mcp bundle sync`; the command still finishes and the
workspace stays usable. `gojo mcp bundle sync` itself tries every source,
keeps one `fatal:` line per failed source, and exits 1 at the end when any
failed. `gojo doctor` warns once about declared sources that have never
synced — including for users who deliberately run everything with `--no-mcp`;
the warning clears after a successful `gojo mcp bundle sync`.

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

Creation fetches `origin --prune`, starts from the branch `domain.json`
declares for the repository, refuses existing branches and destinations, and
records ownership in the main clone's Git metadata. Active task notes live
under `.gojo/state/active/` and are ignored.

Base precedence: `--base REF` always wins, then the declared branch (`ref`).
The policy decides only for a repository without a declared branch.
`--locked-base` is an opt-in fallback to the repository's `domain.lock.json`
commit when no remote branch is usable (for example a local-only clone with no
origin). The locked commit must be a full 40-character SHA present in the main
clone. A lock entry alone never selects the base without `--locked-base`.

To audit a proposed main-clone Git command without executing it:

```bash
gojo worktree guard <group> <repo> status --short
gojo worktree guard <group> <repo> fetch origin --prune
```

Read-only inspection and exactly `fetch origin --prune` are allowed. Writes
belong in a task worktree. Guarded removal is a separate migration stage; do
not force-remove worktrees.

### Docs sessions

`gojo docs <group/repo>` makes a worktree of the workspace repository, from the
team branch on its `origin` (the branch with the team's name), in
`.worktrees/_workspace/<session>/` and opens Claude in the repository's read-only
code. `gojo docs finish` shows the plan, `--apply` pushes the session's branch and
opens one pull request, and `--cleanup` removes the worktrees after the merge.
Changing the shared docs needs no lock update. See
[docs sessions](reference/docs.md) and [shared context](reference/context.md).

## 8. Repositories, wiki, artifacts and tasks

Declare repositories without hand-editing `domain.json`:

```bash
gojo repo add <git-url> [--ref BRANCH] [--path PATH] [--group G]
gojo repo list
gojo repo remove <path-or-group/repo> [--force]
```

`repo add` only declares: it validates the URL, derives the path and branch,
and prints the `gojo sync --update-lock` line that clones, registers and locks
the repository. `repo remove` drops the declaration and lists what is left
behind — the clone, the submodule registration, its Git data under
`.git/modules/<name>`, linked task worktrees — each with the command that
removes it. The next `gojo sync --update-lock` drops the lock entry and
unregisters the gitlink in one local commit limited to those paths (anything
else you staged stays staged); the clone is never deleted. `gojo doctor`
warns while an undeclared repository still has a gitlink; submodules added by
hand are warned about but left alone, and `gojo worktree list` marks such
groups `(undeclared)`.

The wiki, artifacts and tasks folders are each either a plain folder or their
own repository. Artifacts can also be a folder in one repository for the whole
organization, which the environment declares; then leave `gojo artifacts set`
out (see [artifacts](reference/artifacts.md)):

```bash
gojo wiki set <url> [--ref BRANCH]        # then: gojo sync --update-lock
gojo artifacts set <url> [--ref BRANCH]
gojo task repo set <url> [--ref BRANCH]
gojo worktree create artifacts <task>     # task worktree on the artifacts repo
gojo task add "title" --scope repo --repo Group/service
gojo task save && gojo task land          # commit on your branch, merge to the team branch
```

`gojo task share <id>` copies a `mine` task into the workspace tier with a
fresh id; the original keeps working and is shown as `(shared as <id>)`. Tasks
move `in-discovery → initialized → working → completed`, with `blocked` and
`dropped` on the side; see [legacy tasks](reference/tasks.md) for the full state
machine and the four tiers.

### From local to shared

`set` on a folder that already has files adopts it instead of failing. `set`
probes the remote first (an unreachable or empty repository, or a missing
`--ref` branch, fails before `domain.json` changes) and warns what sync will
do. `gojo sync` — never `--frozen` — clones the repository beside the folder,
copies your files in as uncommitted changes (a file already on the remote
wins; the differing local copy is kept as `<name>.local`), verifies the copy,
and swaps the folder in atomically. The original folder is kept as
`.<name>.gojo-prev-*` next to the new clone; check the clone, then remove it
— `gojo doctor` warns until you do. For tasks, commit the adopted files with
`gojo task save`; for the wiki, commit and push from the folder (or a
worktree), then `gojo sync --update-lock`.

## 9. Environments and profiles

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

`gojo profile list` shows each name with its kind and directory: `workspace`
(`.gojo/profiles/<name>/`), `bundled` (`profiles/<name>/`, including `base`)
or `home` (`~/.gojo/profiles/<name>/`). Resolution checks workspace first,
then bundled, then home. Use the name `profile list` prints with `--profile`
and `profile use`; the bundled `base` resolves as `bundled`. `gojo setup`
prints the same resolved name (`domain profile: <name>`), so the name you see
in `profile list`, setup and `status --json` is the one to pass to
`--profile` and `profile use`. A directory copied in with `--env-from` is registered under
its directory basename; `gojo new --profile <name>` still selects a specific
name when the domain expects one.

## 10. MCP servers and bundles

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
gojo mcp down          # also stops the artifacts mount and the console
```

Routes are at `http://127.0.0.1:3100/profile/<profile>/mcp/<name>` for every
client, where `<profile>` is the profile of the workspace that started the
gateway; `/mcp/<name>` still works, and the old `/<name>` address is
deprecated (see [deprecations](deprecations.md)). Per client:

```bash
gojo mcp clients --status                  # what each client should list and what it does
gojo mcp disable <name> --client cursor    # take a route out of one client on this machine
gojo mcp enable <name> --client cursor     # put it back
```

The same gateway serves every workspace's artifacts, at
`/artifacts/<workspace>/`, and a local console:

```bash
gojo artifacts up      # serve artifacts now (no restart; starts an artifacts-only gateway if none runs)
gojo artifacts down    # stop serving them (an artifacts-only gateway stops)
gojo artifacts status
gojo console open      # sign a browser in to http://127.0.0.1:3100/
```

See [MCP](reference/mcp.md) and [the gateway console](reference/console.md).

To register a route without prompts, put its credentials in the environment
and pass `--no-start` so no gateway work happens:

```bash
CORALOGIX_QA_AUTHORIZATION=... gojo add-mcp coralogix-qa --no-start
```

The variable name is exactly the route's required credential name, the same
names `gojo env` lists. A missing value still fails with `<NAME> is required;
set it in the environment or run interactively`. Supplied values are written
straight to the mode-0600 store (`~/.gojo.json` by default) and are never
echoed or logged. Keep real tokens out of scripts, shell history, tickets and
documentation.

### Gateway operations

- State (pidfile, redacted log, unpacked bundles) lives in gojo's state dir,
  not the workspace. Logs are mode 0600 and rotate at 5 MiB with one backup;
  `gojo mcp logs [-f]` follows them.
- Shutdown is gated on a per-install Bearer token in `<state>/gateway/token`.
  Client Bearer auth is on by default: clients send the same token.
  `GOJO_MCP_REQUIRE_TOKEN=0` (or `false`, `no`) turns it off for a loopback
  gateway; a non-loopback gateway always requires it. See
  [client authentication](mcp-clients.md#client-authentication).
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

`gojo mcp bundle sync` is the loud path: it preflights SSH access to the
bundle hosts, tries every declared source even when one fails, keeps one
`fatal:` line per failed source, and exits 1 at the end if any failed. `gojo new` and `gojo setup` fetch
the sources softly instead (see section 5): non-interactive, bounded, warnings
only — and `--no-mcp` skips them altogether. `gojo doctor` reports declared
sources that have never synced as one `WARN` line.

If a bundle is replaced or repacked, its content hash changes. Update both the
content-addressed file name and `sha256` in the environment's MCP catalog, then
run bundle sync and doctor. Never disable hash verification.

## 11. Credentials and private content

- Credentials stay in gojo's local mode-0600 secret store (default
  `~/.gojo.json`) or environment variables, never in `domain.json`, bundle
  repositories, or source control. Client configs get route addresses only;
  the one exception is the optional gateway Bearer token, written into
  user-level Cursor/Desktop entries when `GOJO_MCP_REQUIRE_TOKEN=1` is enabled.
  Codex entries instead name the `GOJO_MCP_GATEWAY_TOKEN` environment variable.
- `gojo env` lists stored credential names. Avoid `--export` in shared logs.
- Treat `.mcpb` files as release artifacts: scan every archive member,
  including `node_modules`, for private registry URLs, credentials, user home
  paths, customer data, and organization-specific content before publishing.
- Public bundle repositories must contain only content that is licensed and
  safe for public redistribution. Keep organization-owned and private-mirror
  builds in the organization's private repository.

## 12. Safe Git workflow

- Review `git status` before staging; do not commit generated runtime state.
- Keep `.claude/`, `.worktrees/`, `domain.local.json`, and
  `.gojo/state/` ignored.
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

`--json` prints exactly one JSON result on stdout — the dry-run plan, the
blocked plan with `ok: false`, or the apply/push report with `mode`,
`commit`, `sha`, `pushed` — while warnings and the dry-run trailer go to
stderr. Every `--apply`/`--push` failure after a plan also prints one masked
`ok: false` result with `mode`, the `error` and `pushed: false`;
`committed: true` with the new commit's `sha` when this invocation created
it, `committed: false` with `commit: null` otherwise; the exit code is 1.
Only a fatal failure before the plan prints nothing on stdout and reports on
stderr.

*Dry-run exceptions: resolving a Git-backed profile may clone/fetch it into
gojo's state cache before planning, and `--resolve-remote` queries the remote.

Consumers use `git clone -b <branch> <url>` (one-level submodules unless the
domain is inventory-only) or `gojo clone <url> --branch <branch>`, then run
`gojo sync --frozen` and `gojo doctor`. The remote's default branch may differ
from the team branch, so name it explicitly; init also adopts
`origin/<teamName>` when the local common branch is missing. A published
workspace's `.claude/settings.json` is machine-local and not published — copy
`.claude/settings.example.json` on a fresh machine.

## 13. Troubleshooting

| Symptom | Action |
|---|---|
| Commands operate on the wrong workspace | Run `gojo workspaces`; the `==> workspace:` stderr line names the effective one and why. Inspect `GOJO_WORKSPACE` (the shell variable wins everywhere; a line in `.env` is no longer read). |
| `error: unexpected argument ...` | The command takes no such positional argument; nothing ran. Check `gojo <command> --help` for the valid form (`gojo mcp status` is the read-only gateway check). |
| `... has a domain.json but is not registered` | Reporting commands work here; to change anything, register it (`gojo workspaces add <name> <dir>`) or pass `--workspace <dir>` for one run. |
| `gojo doctor` says the engine or domain changed | Run `gojo sync --update-lock`, review the lock diff, rerun doctor. |
| `error: <message>` | An expected user-facing failure (bad input, refused state). Fix what the message names; there is no stack by design. |
| `internal error: ...; rerun with GOJO_DEBUG=1` | An unexpected gojo failure, not your input. Rerun with `GOJO_DEBUG=1` for the stack and report it. Output piped into a closed reader (for example `| head -1`) exits 0 quietly. |
| A `.claude-home` error appears | Remove that legacy shim. Claude uses `~/.claude` or `CLAUDE_CONFIG_DIR`; gojo never uses `.claude-home`. |
| A workspace is listed as missing `domain.json` | It is a legacy/non-gojo checkout or the path is wrong. Restore the domain or register the correct path. |
| `gojo doctor` warns about `.<name>.gojo-prev-*` | Your original folder was kept after an adoption. Check the adopted clone, then remove the `.gojo-prev-*` directory with `rm -rf`. |
| Bundle source path does not exist | Check `path`, `ref`/`commit`, repository access, then rerun `gojo mcp bundle sync`. |
| `bundle source(s) never synced` in `gojo doctor` | The declared source has no successful sync marker. Run `gojo mcp bundle sync`. The warning also appears while you deliberately use `--no-mcp`, which never fetches bundle sources. |
| `warning: ... retry with gojo mcp bundle sync` during `new`/`setup` | A bundle source was unreachable; the workspace is still complete. Fix access and rerun `gojo mcp bundle sync`. |
| Bundle SHA mismatch | Restore the exact pinned artifact or deliberately update the catalog file name and hash; never bypass verification. |
| `... is not trusted: review with gojo trust --show ...` | The workspace would run commands, plugins, hooks or MCPs this machine has not approved. Review `gojo trust --show`, then `gojo trust` (or pass `--trust` to new/init/sync/setup). Nothing ran yet. |
| Unexpected old CLI after upgrade | Check `command -v gojo`, `gojo --version`, and competing brew/npm/pnpm installations. |
| `gojo doctor` warns `.mcp.json: ... use the gateway address /mcp/<name>` (or `/<name>`), or `Cursor: ... point at another profile's gateway address` (also Claude Desktop, Codex) | Run `gojo mcp clients` to move them to `/profile/<profile>/mcp/<name>`; a tracked `.mcp.json` is never edited. If Claude Code then stops loading gojo's servers because of a managed allowlist, set `GOJO_MCP_CLAUDE_CODE_URLS=mcp` or `legacy`; see [MCP client setup](mcp-clients.md#route-addresses-and-claude-code). |
| `gojo doctor` fails with `GOJO_MCP_CLAUDE_CODE_URLS must be profile, mcp or legacy (got '...')` | Set the variable to one of those values, or unset it for the default `profile`. Commands that register clients stop with the same message. |
| `gojo doctor` warns `MCP gateway serves profile ...; this workspace uses profile ... (gojo mcp up restarts it)` (or `serves another profile`, `serves no profile`) | The running gateway was started from a workspace with another profile, so it refuses this workspace's client entries with a 409. Run `gojo mcp up` here; it restarts the gateway for this profile. |
| `profile name is longer than 64 characters; MCP clients use /mcp/<name> instead of a profile address` | The workspace's profile name does not fit a URL segment, so its routes stay at `/mcp/<name>` and the gateway checks no profile. Shorten the name the environment declares if you want the profile address. |
| `the running gateway predates profile URLs; clients keep /mcp/<name> until gojo mcp up restarts it` | A gateway from before 0.39.0 still runs. Run `gojo mcp up`: it restarts the gateway and moves the client entries to the profile address. |
| An MCP client reports "this gateway serves gojo profile ..., not the one in this URL" or "this gateway serves no gojo profile" (HTTP 409) | The entry was written for another profile than the running gateway serves, usually after `gojo mcp up` in another workspace. Run `gojo mcp up` in the workspace you want, then reload the client; `gojo mcp clients` in that workspace rewrites its entries. |
| `gojo console open` fails | Follow the message: start the gateway (`gojo mcp up` or `gojo artifacts up`), turn client auth back on, or `gojo mcp restart` for a gateway older than the console. See [console troubleshooting](reference/console.md#troubleshooting). |
| The console shows a "Read-only" banner | Only the tab `gojo console open` opened can make changes. Run `gojo console open` again. |
| `gojo artifacts open` says `the running gateway predates safe sign-in` | `gojo mcp restart`, then `gojo artifacts open`. |
| `/artifacts/` or a workspace's page below it answers 404 | `gojo artifacts status` shows the folder, the workspaces served, this machine's choice and the live mount; `gojo artifacts up` mounts the folders on the running gateway without a restart, or starts a gateway for it. |
| An HTML artifact shows broken images or no styling | The page loads CSS, JavaScript or images from separate files. Artifacts are sandboxed and those requests carry no sign-in, so they do not load. Make the page self-contained: CSS in `<style>`, scripts in `<script>`, images as `data:` URLs. A PDF artifact opens in the browser's built-in viewer (checked in Chrome and Edge). See [MCP servers](reference/mcp.md). |

Finish recovery with:

```bash
gojo setup -y
gojo sync --update-lock
gojo doctor
```

## Current limits

- Existing repositories are not fetched, pulled, reset, or cleaned.
- `runtime.target` is reserved; MCP supervision is host-only in this bundle.
- Host reboot recovery remains future work.
- Skill/plugin adoption and private transcript transfer are designed but not
  implemented (folder adoption for the wiki, artifacts and tasks repositories
  is implemented).
