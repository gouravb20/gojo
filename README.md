# gojo — the multi-repo workspace for coding agents

**Pin every repo, give each agent its own safe worktree, and reproduce the
whole setup with one command.**

Onboarding an agent (Claude Code, Cursor, Claude Desktop, Codex) onto a team's repos
usually means passing around `.mcp.json` snippets, pasting tokens into JSON
files, and ending up with a slightly different machine every time. Gojo makes
the workspace declarative instead: describe your repositories, docs, skills,
hooks and MCP servers once in `domain.json`, commit it with a lock file, and
everyone converges to the same setup.

Gojo reconciles a complete agent workspace from reviewed files rather than
one person's global agent configuration. It manages repositories, submodules,
wiki, agent documentation, worktrees, skills, hooks, APM packages, MCP servers,
and reproducibility locks.

For installation, daily operation, workspaces, MCP bundles, and recovery, see the
[operator runbook](docs/runbook.md) and [MCP client setup guide](docs/mcp-clients.md).

**This distribution is CLI-only.** It does not include Dockerfiles, container
images, Orca/herdr binaries, or other downloaded tool artifacts. MCP servers
run as host processes. Docker is not required.

Try it in a minute: `gojo new demo && cd ~/gojo/demo && gojo doctor`. See
[`domains/example`](domains/example) for a small, harmless example domain you
can copy.

## Install

Homebrew is the primary install on macOS:

    brew install gouravb20/tap/gojo

npm or pnpm (macOS or Linux; Node 18+, and Python 3 for MCP setup and the
gateway):

    npm install -g @gouravb20/gojo
    pnpm add -g @gouravb20/gojo

On **Linux, npm is the recommended install**: the Homebrew tap works there but
can lag behind the npm release, so `brew install gouravb20/tap/gojo` may give
an older gojo. If your Node comes from the distribution package (apt), npm's
global prefix is `/usr/local`, which your account cannot write, and
`npm install -g` fails with `EACCES: permission denied`. Give npm a per-user
prefix once and put it on `PATH` — never run npm or gojo with `sudo`:

    npm config set prefix ~/.npm-global
    echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.bashrc   # or ~/.zshrc
    npm install -g @gouravb20/gojo

(Installing Node with nvm or another version manager avoids the prefix change:
npm then installs into the manager's own directory.)

Install it one way only: npm's and Homebrew's global `bin/gojo` can be the
same path, and a pnpm global bin directory usually precedes Homebrew on PATH.
`gojo --version` prints the version of the executable that would run. That
version comes from the `package.json` next to `gojo.mjs`, so npm, Homebrew and
full-clone layouts all work as packaged; a hand-made copy of only `gojo.mjs`
needs the adjacent `package.json` and `src/` directory, and otherwise reports
`cannot read valid package.json ... reinstall gojo`.

or clone the source and run it in place (Node 18+; Python 3 for MCP setup and
the gateway). Clone it **outside the workspace home** — `~/gojo` is where
workspaces live, so use `~/src/gojo`:

    git clone https://github.com/gouravb20/gojo.git ~/src/gojo
    node ~/src/gojo/gojo.mjs --help

## Requirements and launch

- Node.js 18+ for the CLI. **Node 20+ is recommended and is what MCP stdio
  servers expect**; `gojo mcp status` prints
  `node: <version> (too old for some stdio servers; install Node 20+)` on an
  older one. Ubuntu 24.04 ships Node 18, so install Node 20 from NodeSource
  (`curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -` then
  `sudo apt install -y nodejs`) or with nvm.
- Git
- Python 3 for MCP setup and the gateway (`sudo apt install python3` on
  Debian/Ubuntu).
- APM only when profile/domain packages are enabled

Optional tools, by feature:

- `gcloud` with Application Default Credentials (`gcloud auth
  application-default login`) for MCP routes declared with
  `auth: "google-adc"`.
- An SSH key approved by the remote host for private repositories and bundle
  sources; gojo preflights every SSH Git host with `git ls-remote` and names
  what is missing.
- the `apm` CLI for `gojo plugins sync` and any profile/domain APM packages.
- Anything else a team needs is declared per environment in the `checks` list
  of its `gojo.json` (see Profiles), which `gojo setup` runs and reports.

```bash
./gojo --help                 # macOS/Linux/WSL; ./gojo links to gojo.mjs
node gojo.mjs --help          # equivalent, portable invocation
gojo.cmd --help               # native Windows shim
gojo worktree --help          # one command: usage, details and examples
gojo repo update --help       # narrowed to one subcommand
gojo help --all               # every command, internals and environment variables
```

Bare `gojo` inside a workspace prints where you are and the everyday commands.
The full reference is [docs/cli.md](docs/cli.md), generated from the same
registry as the help (`node tools/cli-docs.mjs`).

Unknown or stray positional arguments are rejected with
`error: unexpected argument ...` before any side effect.

Output is colored only when the stream is a terminal, so redirected output,
pipes and logs stay plain text: the `==>` prefix is cyan, `warning:` yellow,
`error:` red, and doctor/profile status rows green `ok`, red `FAIL` and yellow
`WARN`. `NO_COLOR` (any non-empty value, [no-color.org](https://no-color.org))
turns color off; `FORCE_COLOR=1` turns it on for a pipe and `FORCE_COLOR=0`
off. `gojo help --all` lists both.

`.env` contains only local, non-secret settings; `.env.example` documents the
supported variables. Credentials live outside this folder and outside the
workspace in a mode-0600 store (default `~/.gojo.json`).

## Fresh workspace (start from your home directory)

```bash
cd ~
gojo new                                   # creates ~/gojo/gojo (the default name)
gojo new work --env-from <environment-dir> # ~/gojo/work with that environment copied in
cd ~/gojo/gojo && gojo setup -y && gojo doctor
```

`gojo new [name]` refuses a non-empty target, scaffolds `domain.json`, copies the
environment (`--env-from DIR`, never its `mcp/.env` credentials; the copied
profile is named after the directory's basename, so pass `--profile NAME` as
well when the domain expects a specific profile name) or selects one
(`--profile NAME`), installs gojo's bundled skills into the workspace, records
it in the named workspace registry in `~/.gojo/settings.json`, and runs the
first sync. A new workspace becomes the registry default only when it is the
first one, when the recorded default's `domain.json` no longer exists, or with
`--default`; otherwise gojo registers it and prints
`default stays <name>; run gojo workspaces use <name> (or pass --default)`.
The parent directory is the **gojo home**: `~/gojo` unless you change it with
`gojo settings set defaultGojoHome <dir>` (`gojo setup` records `~/gojo` there
once; `GOJO_WORKSPACE_HOME` overrides it for one shell). Existing installations
whose settings still point at `~/gojo` remain valid.

### Clone a team workspace

```bash
gojo clone git@host:team/workspace.git              # asks the team, e.g. <gojo home>/enterprise
gojo clone git@host:team/workspace.git --team enterprise
gojo clone git@host:team/workspace.git ~/gojo1      # exactly ~/gojo1
```

`gojo clone <git-url> [dir]` clones a shared workspace repository, registers it
and runs the first sync, so it is `git clone` plus `gojo init` plus
`gojo workspaces add` in one step. (`gojo new` makes an empty workspace,
`gojo init` turns the directory you are in into one, `gojo clone` fetches a
team's.) `gojo clone` first asks for the team name (`--team NAME` skips the
question). The team is the shared branch *and* the directory name: the
destination is `dir` when you give one, else `<gojo home>/<team>`, and only the
`<team>` branch is fetched. Without a terminal and without `--team` it falls
back to the repository name and the repository's own branch. Since 0.17.0 the
current directory no longer matters; `--home` is deprecated (it is now the
default). Afterwards gojo reports the environment (profile) it detected
at that path, wherever it is. `--branch NAME`, `--default` and
`--trust` work as for `new` and `init`: the clone becomes the default only when
it is the first workspace or you pass `--default`, and shared content it would
run (checks, plugins, hooks, MCP routes) still asks for trust first.

When the URL is an SSH remote, `gojo clone` prepares SSH before it fetches
anything (see **One SSH key per Git provider** below). A host key ssh has not
seen yet is shown with its fingerprint and offered for `~/.ssh/known_hosts`
(a yes on a terminal; `--accept-host-keys` answers it, `gojo setup`, `gojo
init` and `gojo sync` take it too). It then probes the host
and stops, with the fix named, if the key is missing or rejected. The
workspace's own `domain.json` is not there yet, so what it needs comes from
your environment and the URL, not from the clone.

**Clones are parallel and blobless.** `gojo clone`, `gojo sync` and
`gojo setup` clone the declared repositories 24 at a time
(`GOJO_CLONE_JOBS=N` sets 1 to 32; 1 clones one after another). Each clone
has the full history but downloads file contents only for the checkout
(`--filter=blob:none`). Git fetches older file versions when a command needs
them, so `git log -p` or `git blame` deep in history needs the network.
`GOJO_FULL_CLONE=1` makes full clones. A failed clone is retried once. A
repository that still fails does not stop the others, and running the same
command again clones only what is missing. With a terminal and no ssh-agent,
repositories are cloned one at a time, so each key passphrase prompt stays
readable. Mandatory plugins from Git are fetched at the same time, one commit
deep, with only the plugin's folder checked out.

**One SSH key per Git provider.** `gojo setup`, `gojo clone` and `gojo init`
pin GitHub and Azure DevOps to a key each, because they register keys
separately and want different types. A key you already have is used as it is —
nothing is generated when one fits. The first of these that exists wins:

| Provider | Key | Hosts it is offered to |
|---|---|---|
| GitHub | `~/.ssh/id_ed25519_github`, else a key your config names for the host, else `~/.ssh/id_ed25519`, else another ed25519 key you pick | `github.com`, `ssh.github.com` |
| Azure DevOps | `~/.ssh/id_rsa_azure_devops`, else a key your config names for the host, else `~/.ssh/id_rsa`, else another RSA key you pick | `ssh.dev.azure.com`, `vs-ssh.visualstudio.com` |

Only when no suitable key exists does gojo offer to create the dedicated one
(RSA-4096 for Azure DevOps, ed25519 elsewhere). A marked block per provider at
the top of `~/.ssh/config` makes ssh offer each host only its key:

```
# >>> gojo ssh github >>>
Host github.com ssh.github.com
  IdentityFile ~/.ssh/id_ed25519_github
  IdentitiesOnly yes
Host *
# <<< gojo ssh github <<<
```

`IdentityFile` lines add up, so another entry of yours (say `Host *` with your
usual key) would still offer its key to those hosts even with `IdentitiesOnly
yes`. When that happens gojo shows the exact lines — in `~/.ssh/config` or a
file it `Include`s — and, after a yes, edits only that entry: the offending
line is commented out and the key is re-offered to the hosts that still need
it, so your other options keep applying.

```
Host *                          Host * !github.com !ssh.github.com
  IdentityFile ~/.ssh/id_ed25519  IdentityFile ~/.ssh/id_ed25519
```

Both the key and the config entry are asked for on a terminal (default no), and
so is that edit; `--create-ssh-key` answers the first two, `-y` answers none,
and without a terminal gojo creates no key (`ssh-keygen` asks for the
passphrase there) but can add the entry for a key that exists. Your config
below the blocks is kept as it was (backed up once as
`~/.ssh/config.gojo-backup`; a symlinked file is followed), a block that exists
is never rewritten, and a host your own config already gives a key of its own
is left alone. The exclusive-pin edit backs up each file it changes under
`~/.local/share/gojo/ssh-config-backups/` and prints the path. The backup is
kept out of `~/.ssh`, where an `Include` glob would read it. One entry that
offers its key to both GitHub and Azure DevOps gets a single edit that
negates every pinned host. Some entries are reported with their exact lines
but never edited, with or without a terminal: a `Match` block, a `Host` line
that already negates patterns, and an entry inside a conditional `Include`.
An edit that would drop a key created in this same run waits until you have
registered the new key and run again. A reused key must have the type the
provider needs (Azure DevOps: RSA), checked from its public half. Existing
keys are never modified, moved or deleted.
Register each public key with its provider, then run `gojo doctor`. Hosts that
are neither GitHub nor Azure DevOps share `~/.ssh/id_<type>`, and an
environment's `ssh` block (`{"keyType": "rsa", "bits": 4096}` in its
`gojo.json`) sets the key type.

**Where workspaces may live.** Anywhere. The registry stores each workspace's
absolute path, and gojo finds the right one from your current directory, so
the gojo home (`~/gojo`) is only the default parent for `gojo new` and
`gojo clone`, not a requirement. Two rules keep this safe: a workspace never goes inside another
workspace (commands there would resolve to the outer one), and its folder name
is its registry name, so a name already registered for another path is refused
before anything is cloned (pass a different `dir`). A non-empty destination is
refused; to use an existing clone, `cd` into it and run `gojo init`.

Multiple workspaces coexist in the same registry. Each has a unique local name,
an absolute path, and optional team metadata read from its `domain.json`:

```bash
gojo workspaces                    # list all; * marks the effective workspace
gojo workspaces use work           # switch by registered name
gojo workspace use ~/gojo/gojo    # singular alias; paths work too
gojo workspaces add client ~/client-workspace
gojo workspaces remove client      # forget only; never deletes files
```

`gojo new` and `gojo settings set workspace` register automatically. `add`
requires an existing `domain.json` and does not switch. The active workspace must
be switched away from before it can be forgotten. Older settings containing only
`workspace` are shown as a registry entry and migrated on the next registry
write.

The effective workspace is resolved in this order: the `--workspace DIR` flag,
then `GOJO_WORKSPACE` from the process environment, then the registered
workspace that contains the current directory — including its `.worktrees/`
and `repos/` trees; a directory whose `domain.json` is not registered also
matches — then the registry default in `~/.gojo/settings.json`, then
`~/gojo/gojo`. A `GOJO_WORKSPACE` line in gojo's `.env` (an older-install
leftover) is no longer read since 0.16.1; gojo says so once and ignores it.
When the effective workspace is not the registry default, or
the current directory sits inside a different one, commands print one
`==> workspace: <name> (<why>)` line on **stderr**; stdout stays parseable for
`--json` and `--shell`. A directory that matched only through its `domain.json`
counts as unregistered: reporting commands (doctor, list, `worktree
path|whoami|guard`) still work and say so, while mutating commands refuse with
the `gojo workspaces add <name> <dir>` command to run (`--workspace` and
process-environment `GOJO_WORKSPACE` bypass the gate as explicit choices).
A `GOJO_WORKSPACE` exported in the shell remains an explicit override, so
switching the default cannot override it.

gojo ships the **`gojo-setup`** skill, which walks an agent through this whole
flow from `$HOME`. `gojo skills install` puts it in the Claude config home
(`~/.claude/skills`); `gojo new` puts it in the workspace (`.claude/skills`).
`gojo skills list` reports where each bundled skill is installed — the
workspace `.claude/skills`, the workspace source `.gojo/skills`, and/or the
Claude config home.

gojo never uses a per-workspace Claude config home. `gojo setup` and
`gojo skills install` refuse, and `gojo doctor` fails, when `CLAUDE_CONFIG_DIR`
points at a `.claude-home` or the workspace contains one.

## Fresh Linux machine or container

These commands set up a shared workspace on a new Ubuntu machine or container
(tested with `ubuntu:24.04`, as root, where `sudo` is not needed):

```bash
apt-get update && apt-get install -y ca-certificates curl git openssh-client python3
curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && apt-get install -y nodejs
npm install -g @gouravb20/gojo
# Put your credentials in place first: SSH keys and known_hosts in ~/.ssh,
# the APM registry configuration (~/.apm/config.json), MCP credentials.
gojo clone <workspace-ssh-url> --team <team> --trust
cd ~/gojo/<team>
gojo setup --install-tools        # the tools the environment and workspace declare, then the plugins
gojo hooks install --scope user
gojo doctor
```

- `gojo clone` checks out every repository at its locked commit. When APM is
  not installed yet, it stages the mandatory plugins and leaves their install,
  and the workspace's APM skills, to `gojo setup`.
- `gojo setup --install-tools` installs each declared tool that is missing,
  then the plugins. It installs only what the environment or the workspace
  declares, so APM must be declared there (or installed by hand). It exits 1
  when an install failed or left its tool missing, or when a plugin failed. A
  tool with no install command for this platform only gets a warning.
- Every gojo command also looks for tools in `~/.local/bin`, after the
  directories on your `PATH`.
- Open a new shell afterwards so it picks up the `~/.local/bin` PATH block.
- Behind a TLS-inspecting proxy, add its root CA to
  `/usr/local/share/ca-certificates/` and run `update-ca-certificates` before
  anything else. Node-based tools also need `NODE_EXTRA_CA_CERTS`.

## Trusting shared workspace content

A workspace you clone can make gojo run things on your machine: environment
`checks`, declared `tools` (each tool's check command and install command), APM
and marketplace installs, Git plugins, hooks and Claude assets, MCP routes and
bundles. Before running any of that, gojo shows what the
workspace would run and asks:

    Trust this workspace and run these? [y/N]

The answer is recorded per machine in `$GOJO_STATE_DIR/trust.json` (mode 0600),
keyed by the workspace's real path, and it covers exactly what was shown. When a
pull or an edit adds something new, gojo asks again and shows the difference.
Trust is never shared through Git.

- `gojo trust --show [--json]` lists what the workspace would run and whether
  this machine trusts it; `gojo trust` records it; `gojo trust --revoke` forgets it.
- `--trust` on `new`, `init`, `clone`, `sync` and `setup` records trust without
  asking. `-y` does not grant trust, install declared tools, or create SSH
  keys. Those actions need an interactive yes or their own flag (`--trust`,
  `--install-tools`, or `--create-ssh-key`).
- Without a terminal, or with `--json`, an untrusted workspace fails closed:
  `<workspace> is not trusted: review with gojo trust --show, then run gojo trust
  (or pass --trust)`. Nothing from it has run at that point.
- `gojo new` trusts the environment you chose for it. `gojo clone <url>`, which
  fetches someone else's content, always asks.
- `gojo add-mcp <name>` requires the workspace to be trusted already, then
  records the route you named, so `VAR=... gojo add-mcp <name> --no-start` works
  without a prompt.
- On the first run after upgrading, workspaces already registered on this
  machine are trusted as they are. Anything added later needs a review.

## Domain quick start

```bash
gojo clone <workspace-repository>   # clone a team workspace, register it, first sync
cd <workspace> && gojo sync        # converge after domain changes
gojo doctor                        # diagnose drift and unsafe tracked state
```

Or turn a directory you already have into a workspace:

```bash
cd ~/my-domain && gojo init        # writes domain.json, registers, first sync
```

`gojo init` picks the environment from what the directory carries
(`--profile NAME`; else `.gojo/profile`, else the single
`.gojo/profiles/<name>`; else your default; else the bundled `base`) and says
which it chose. It lists Git checkouts already in the directory but does not
declare them: a declared clone is a read-only main clone with work moved to
task worktrees, so pass `--repos` to opt in. A directory that already has a
`domain.json` is registered as it is. It refuses your home directory and any
place inside another workspace. `gojo init <url>` still clones but is
deprecated; use `gojo clone`.

Scaffolding copies `domain.json`, `domain.schema.json`, and
`domain.lock.schema.json`. The profile is the workspace's `domain.json`
`profile` (`gojo profile use <name>`); for a new workspace gojo uses
`~/.gojo/settings.json` `defaultProfile` (`gojo settings set defaultProfile
<name>`), then the bundled default `base` (organization-neutral). The
`GOJO_PROFILE` variable is deprecated since 0.16.1. Organization environments are installed next to
it (`profiles/<name>/`, `~/.gojo/profiles/<name>/`) or come from Git.
`--no-plugins` and `--no-mcp` defer those reconcilers.

Gojo clones missing declared repositories. By default each declared repository
is a submodule of the workspace repository: `gojo sync` registers it
(`.gitmodules` plus a gitlink, committed locally in one commit that holds only
those paths; nothing is pushed). Nested submodules inside a declared repository
are not supported and never initialized. Set `repositories.submodules` to
`false` for an inventory-only superproject: existing empty gitlink directories
are cloned into independently, and gojo registers nothing.
Gojo does **not** pull, reset, or clean existing repository clones.

## `domain.json` versus `gojo.json`

| File | Scope | Question it answers |
|---|---|---|
| `domain.json` | One workspace | What repositories, docs, skills, worktrees, MCP routes, runtime, and profile does this workspace want? |
| `gojo.json` | One reusable profile package | What capabilities, defaults, plugins, and MCP catalog does this profile provide to any domain that selects it? |
| `domain.lock.json` | One workspace's resolved inputs | Which exact commits, versions, and hashes reproduce those selections? |
| `domain.local.json` | One machine | Which non-secret local paths or feature overrides apply here? |

In short: **the domain describes the workspace; the profile describes reusable
behavior; the engine performs the work.** Profile manifests live at
`profiles/<name>/gojo.json` or the workspace-local
`.gojo/profiles/<name>/gojo.json`.

`~/.gojo.json` is this machine's credential store and is separate from profile
manifests.

### Theme terminology

**Technique** is the best Gojo-themed alternative to “profile”: a Domain is the
workspace, while a Technique supplies reusable capabilities to that workspace.
A future user-facing command could be `gojo technique create <name>`. The
current implementation and directories still use `profiles/`; no terminology
migration has been performed beyond the `gojo.json` profile manifest.

## Workspace contract

```text
<workspace>/
  domain.json              shared desired state; commit and review it
  domain.lock.json         resolved source versions; commit it
  domain.schema.json       manifest editor/CI schema (gojo keeps it current)
  domain.lock.schema.json  lock editor/CI schema (gojo keeps it current)
  domain.local.json        non-secret machine overrides; always ignored

  .gojo/                   shared agent infrastructure
    skills/                team-authored skills
    hooks/                 team-authored hooks
    plugins/               future local plugin sources
    mcp/                   optional workspace gateway and policy
    claude/                optional complete shared Claude configuration

  docs/                    curated agent-related context
  wiki/                    Markdown-only documentation, written for humans
  artifacts/               HTML and Markdown outputs, a Git submodule
  tasks/                   repo tasks, a Git submodule (see Tasks)
  repos/                   code repositories and submodules
  .worktrees/              derived worktrees; always ignored
  .claude/                 generated local runtime state; always ignored
```

`context.source` is the manifest setting for the agent documentation folder;
new domains default it to `docs`.

`docs/`, `wiki/`, `artifacts/`, `tasks/`, and `repos/` are consumption conventions, not
access boundaries. Anything committed is visible to people and agents with
repository access. Never put secrets in the manifest, local override, `.gojo/`,
`docs/`, `wiki/`, or `artifacts/`.

### Wiki and artifacts

```mermaid
flowchart LR
  D[docs/ agent context] --- W[wiki/ Markdown for humans] --- A[artifacts/ HTML + Markdown]
  W -. optional .-> WR[(wiki repository)]
  A -. Git submodule .-> AR[(artifacts repository)]
```

```json
{
  "wiki":      { "path": "wiki",      "repo": "<git-url>", "ref": "main" },
  "artifacts": { "path": "artifacts", "repo": "<git-url>", "ref": "main" }
}
```

Both keys are optional; `path` defaults to the key name and `repo`/`ref` are
only needed when the folder has its own repository.

- **`wiki`** is Markdown-only documentation that people read first and agents
  may also consult. Without `repo` it is a folder tracked by the workspace
  repository. With `repo` it is an independent clone, ignored by the workspace
  repository and recorded in `domain.lock.json` like any declared repository.
  `gojo sync` and `gojo doctor` warn about files that are not Markdown
  (`.order` and dotfiles are allowed); put HTML in `artifacts/`.
- **`artifacts`** holds HTML and Markdown outputs that the team shares through
  Git: rendered reports, dashboards, generated pages. With `artifacts.repo` the
  folder is a Git submodule of the workspace: `gojo sync` clones it on its
  branch and registers the submodule (`.gitmodules` plus the gitlink, committed
  locally) right away, so `git add` never offers to embed the folder; it is not
  detached and not locked, since artifacts change often, and `gojo publish`
  records its current commit as the gitlink. Without
  `artifacts.repo` the folder is local to this machine, ignored by Git, and may
  be lost: `gojo sync` and `gojo doctor` warn about that every time.

`gojo new` asks for both repository URLs (`--wiki URL` and `--artifacts URL`
skip the questions; a blank answer keeps the local folder). Change them later
with `gojo wiki set <url> [--ref BRANCH]` and `gojo artifacts set <url>
[--ref BRANCH]` (`unset` removes the repository, `show` prints the current
setting), then run `gojo sync --update-lock`.

**From local to shared.** A folder that already has files when it gains a
repository is adopted, not refused. `set` probes the remote first — an
unreachable or empty repository, or a missing `--ref` branch, fails *before*
`domain.json` changes — and warns what sync will do. `gojo sync` (never
`--frozen`) clones the repository to a temporary sibling, copies your files
into the clone as uncommitted changes (a file that already exists on the remote
wins; the differing local copy is kept as `<name>.local`), verifies the copy
byte for byte, and swaps the folder in atomically. Your original folder is kept
as `.<name>.gojo-prev-*` next to the new clone — check the clone, then remove
it; `gojo doctor` warns until you do. Adoption never deletes or overwrites
local files. The same applies to the tasks repository (see Tasks).

### Tasks

`gojo task` keeps a work list that follows you across workspaces and repos.
Every task is one Markdown file with a small front-matter block; the state
moves along this path:

```mermaid
stateDiagram-v2
  [*] --> in-discovery
  in-discovery --> initialized
  initialized --> working
  working --> completed
  initialized --> blocked
  working --> blocked
  blocked --> working
  in-discovery --> dropped
  initialized --> dropped
  working --> dropped
  blocked --> dropped
  completed --> [*]
  dropped --> [*]
```

A parent cannot complete while a child is `in-discovery`, `initialized`, `working`
or `blocked`; dropped children do not block it. Tasks are assigned to the user
who creates them, and `gojo task list` shows yours (`--all` shows everyone's).

| Scope | Lives in | Shared through |
|---|---|---|
| `user` | `~/gojo/tasks/` (`GOJO_WORKSPACE_HOME`) | nothing; local to you |
| `mine` (`user-workspace`, the default) | `.gojo/tasks/mine/` | your workspace user branch (`<user>/<os>`) only |
| `workspace` | `.gojo/tasks/workspace/` | the team branch |
| `repo` | the tasks repository, `tasks/<group>/<repo>/<id>.md` | the tasks repository's team branch |

`mine` tasks are never merged into the team branch: `gojo publish` stages them
only while a user branch is checked out, and `gojo doctor` warns if they are
tracked on the team branch. `gojo task share <id>` copies one into the
workspace tier, which is the single path that travels to the team branch. It
refuses dropped tasks, gives the shared copy a fresh id, keeps the original
`mine` task working (marked `(shared as <id>)` in `task list` and `task show`),
and warns when the task's parent is not in the workspace tier.

Repo tasks live in one repository declared like artifacts:

```json
{ "tasks": { "path": "tasks", "repo": "<git-url>", "ref": "main" } }
```

`gojo sync` clones it and works on a branch named after your username; its
default branch is the team branch. `gojo task save [-m MSG]` commits your task
changes, `gojo task land` merges your branch into the team branch locally, and
`--push` on either command pushes (never forced). Without `tasks.repo` the
folder is local, ignored by Git, and `gojo sync` and `gojo doctor` warn that
repo tasks may be lost. The clone is a submodule of the workspace and
`gojo publish` records the team branch tip. Manage it with
`gojo task repo [show|set <url> [--ref BRANCH]|unset]`. A `tasks/` folder that
already has local files when the repository is declared is adopted like the
wiki and artifacts folders (see above); the adopted files land on your user
branch, so a following `gojo task save` commits them.

```bash
gojo task add "Retire the old consumer" --scope repo --repo Group/service
gojo task init t-a1b2c3 && gojo task start t-a1b2c3
gojo task done t-a1b2c3 && gojo task save -m "done" && gojo task land --push
```

### Documentation conventions

- Use `docs/` for architecture invariants, service/repository maps, operating
  procedures, durable decisions, and other curated agent context.
- Use `wiki/` for Markdown prose written for people: guides, runbooks, notes.
- Use `artifacts/` for rendered or HTML outputs; agents save generated reports
  and pages there, not in `wiki/` or `docs/`.
- **Prefer Mermaid for diagrams.** Embed Mermaid source in Markdown so diagrams
  are reviewable, diffable, and editable through Git.

### Reconciliation

`gojo sync` currently:

- creates the layout and missing repository, wiki and artifacts clones (a
  wiki or artifacts folder without a repository is created empty);
- registers each declared repository as a workspace submodule (one level, never
  recursive) unless `repositories.submodules` is `false`, and skips this under
  `--frozen`;
- materializes `.gojo/skills` and `.gojo/hooks` into their `.claude`
  subdirectories. A local asset entry with `target: "claude"` instead
  materializes every top-level item from its source into `.claude` (for example
  `.gojo/claude/agents` and `.gojo/claude/settings.json`);
- backs up a changed managed asset while preserving unrelated personal assets;
- installs `skills` entries with `source: "apm"` through APM;
- installs mandatory profile plugins when enabled by the profile;
- reconciles MCP state when `mcp.enabled` is true: it starts and reconciles
  the gateway (also checked by `gojo doctor`). Client registration is not
  gated by `mcp.enabled` — `gojo setup` and `gojo mcp clients` register
  the declared routes regardless (see the
  [MCP client setup guide](docs/mcp-clients.md)).

A second sync with unchanged inputs does not rewrite assets or create backups.
`--no-plugins` skips APM and profile plugins; `--no-mcp` skips MCP work and
Git bundle sources (no clone, fetch or SSH probe; retry with
`gojo mcp bundle sync`).

### Ignore invariants and local overrides

Every domain sync writes these rules to `.gitignore` and `.git/info/exclude`:

```gitignore
/.claude/
/.worktrees/
/domain.local.json
```

Custom in-workspace worktree roots and independently cloned repositories are
also ignored. `gojo doctor` fails if generated state is tracked; it never
silently untracks or deletes it.

`domain.local.json` is deep-merged over the domain, with arrays replaced. Only
these machine overrides are allowed:

- `worktrees.root`, including an absolute external path;
- `runtime.target` (reserved; MCP currently runs on the host);
- `mcp.enabled`;
- `mcp.servers` — this machine's connector subset; it fully replaces the
  shared list here (client registration, gateway routes, doctor and
  credentials all follow the local subset);
- `mcp.gateway`.

Malformed JSON or shared repository/skill declarations in the local override
fail closed. Credentials do not belong there.

## Replication lock

The first complete sync writes deterministic `domain.lock.json`, with no
timestamp or machine-local source paths. It records:

- declared repository commits;
- context, skill, hook, and shared MCP-source hashes;
- the selected profile's name, source kind, ref, commit, and asset hash;
- profile content hashes, and the gojo engine version (`lockFormat: 2`);
- APM versions and Git-profile-plugin commits;
- the shared runtime declaration.

```bash
gojo sync                    # create a missing lock; otherwise check its contract
gojo sync --update-lock      # deliberately record current clean inputs
gojo sync --frozen           # enforce without writing; intended for CI/replicas
gojo doctor                  # report lock and source drift
```

Rules:

- Missing repositories and Git-based profile plugins resolve to locked commits.
- New worktrees use the repository's locked commit only with `--locked-base`;
  explicit `--base` wins.
- `--update-lock` does not fetch or pull existing repositories. Update them
  deliberately first, then lock their clean HEADs. Dirty repositories fail.
- Shared manifest, asset, or profile changes require `--update-lock`. A
  different gojo engine version only warns; it does not invalidate the lock.
  `sync --frozen` remains strict on every recorded content hash.
- APM declarations need an immutable `#version`.
- An initial `--no-plugins` sync on an environment with mandatory Git plugins
  writes the lock with those plugin entries marked pending, so the workspace
  has a usable lock; a later full sync resolves them. A lock with pending
  plugin entries is accepted by `doctor` and is completed, not failed.
- Commit `domain.lock.json` and `domain.lock.schema.json` with the domain.

The lock provides deterministic **source resolution** for covered inputs. It
does not claim byte-identical OS packages, registry artifacts, native modules,
or machines.

Current locks use `lockFormat: 2`, which records `engine.version` instead of an
engine content hash. Older format-1 locks (with `engine.cliSha256`) remain
readable; `gojo sync --update-lock` upgrades them. A lock written by a newer
lock format than this gojo understands is refused with an upgrade hint.

The two schema copies in the workspace are for editors and CI that read the
workspace alone; gojo itself always validates against the schemas bundled with
the installed version. `gojo sync` creates a missing copy and refreshes one that
differs from the bundled schema (`--frozen` never rewrites an existing copy), and
`gojo doctor` warns when a copy is missing or out of date. A refreshed copy
records the gojo that wrote it in a `$comment`, and a gojo older than that leaves
the file alone, so teammates on different versions never undo each other. Commit
the refreshed file with the domain; local edits to these copies are overwritten.

Lock writes revalidate `domain.json` and the previous lock inside the file
lock. If either changed while sync was running, gojo refuses the stale write
and asks you to rerun `gojo sync --update-lock`.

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
gojo new myws --team enterprise --user alice   # apply while creating ~/gojo/myws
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

Base selection, in precedence order:

1. `--base REF` — explicit base; always wins.
2. the policy's remote base (development/master priorities or a per-repo
   override), resolved from fresh remote-tracking refs;
3. `--locked-base` — opt-in fallback to the repository's `domain.lock.json`
   commit when no policy remote base is available (no origin, or no usable
   remote branch). The locked commit must be a full 40-character SHA that
   exists in the main clone.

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
  "context_root": ".gojo/context/active"
}
```

With a policy file, `agent/team/123-task` maps by default to
`.worktrees/<group>/<repo>/agent-team-123-task/`; without one, gojo preserves
its original nested task path. Active notes go to `context_root` and are local
only. Removal, session-start base merges and hook cutover remain later migration
stages; existing worktrees are never removed by sync.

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
`gojo wiki set <url>` looks for a `wiki` branch the same way.

`repo add` only **declares** the repository in `domain.json`: it never clones
and never registers a submodule; the printed `gojo sync --update-lock` line
clones, registers and locks it. `repo remove` drops the declaration and lists
what stays behind — the clone on disk (a dirty clone needs `--force` to
remove), the submodule registration, its absorbed Git data under
`.git/modules/<name>`, and any linked task worktrees — each with the command
that removes it. A following `gojo sync --update-lock` drops the lock entry and
unregisters the gitlink in one local commit limited to those paths, so
anything else you staged stays staged; the clone itself is never deleted.
`gojo doctor` warns while an undeclared repository still has a gitlink —
including submodules added by hand, which `sync` leaves alone — and
`gojo worktree list` marks such worktree groups `(undeclared)`.

## Profiles

- `profiles/base/` is the built-in default: organization-neutral, no mandatory
  plugins, no MCP catalog.
- An organization environment (`profiles/<name>/`, a home profile, or a Git
  repository) owns its MCP routes, policies, bundles and mandatory APM
  packages; `profiles/<name>/gojo.json` is its manifest. Credentials and
  runtime state never live in it. Select one with `gojo profile use <name>`.

A profile is a reusable rulebook. `domain.json` selects exactly one active
profile per domain; the profile supplies organization behavior and defaults but
does not replace the workspace's repositories, docs, or skills. Machine-specific
differences belong in `domain.local.json` or `~/.gojo/settings.json`, not in
separate machine profiles.

### Profile sources and commands

Profiles resolve in this order for a given name:

1. workspace: `.gojo/profiles/<name>/gojo.json`. A workspace can carry several
   environments side by side and switch with `gojo profile use <name>`; its own
   copy wins over a bundled or home one of the same name. `gojo profile create
   <name> --in-domain` creates one there (copied from `--from`, default `base`)
   and selects it. The explicit form
   `{"profile":{"name":"...","source":"workspace","path":"<dir>"}}` selects
   `<dir>` explicitly;
2. bundled: `profiles/<name>/gojo.json`;
3. home: `~/.gojo/profiles/<name>/gojo.json`.

```text
<workspace>/.gojo/profiles/
  team/      gojo.json  mcp-catalog.json  bundles/*.mcpb  plugins.json
  staging/   gojo.json  mcp-catalog.json
```

`gojo mcp bundle add` writes into whichever environment is active, so a
workspace-owned environment keeps its bundles in the workspace repository.

A Git-backed profile is declared with a repository source and ref:

```json
{
  "profile": {
    "name": "acme",
    "source": "git@example.com:team/gojo-profile-acme.git",
    "ref": "v1.0.0"
  }
}
```

Git profiles are checked out at the locked commit and cached immutably under
`~/.gojo/cache/profiles/<commit>/`, so advancing an upstream branch cannot
silently change a domain that already has a lock.

```bash
gojo profile list
gojo profile create <name> [--from base] [--path DIR|--in-domain]
gojo profile validate [path-or-name]
gojo profile use <name>
gojo settings [show]
gojo settings set defaultProfile <name>
```

`profile create` copies a source profile (default `base`) into
`~/.gojo/profiles/<name>/`, or into a standalone directory with `--path`, or
into `.gojo/profiles/<name>/` and updates `domain.json` with `--in-domain`.
Existing destinations are never overwritten.

`gojo setup [--profile NAME] [-y] [--install-tools]` is the one-step
way to prepare a machine and workspace around the profile:

- With a `domain.json`, it reports the domain's profile (resolving and caching
  a Git profile), and `--profile NAME` switches the domain to a bundled/home
  profile (then run `gojo sync --update-lock`). Without the flag it never
  changes the domain.
- Without a domain, `--profile NAME` (or an interactive choice, unless `-y`)
  stores `defaultProfile` in `~/.gojo/settings.json`.
- The active environment drives the rest: its `gojo.json` `checks` list is run
  and reported (gojo never logs in for you), its `tools` list is installed when
  a tool is missing (one confirmation that defaults to no; `-y` never answers
  it; a run without a terminal only prints the commands unless you pass
  `--install-tools`, which is how containers and CI get the tools — `gojo sync`
  and `gojo init` never install tools), and mandatory plugins come from its
  `plugins.json`. Each tool's `check` and `install` commands are part of the
  [trust review](#trusting-shared-workspace-content), so an edited command asks
  again before anything runs:

  ```json
  {"checks": [{"name": "vpn", "command": ["vpnctl", "status"],
               "missing": "install vpnctl", "failing": "run vpnctl up",
               "fix": ["vpnctl", "up"]}],
   "tools": [{"name": "claude", "check": ["claude", "--version"],
              "install": ["bash", "-lc", "curl -fsSL https://claude.ai/install.sh | bash"],
              "hint": "https://claude.com/claude-code"},
             {"name": "az", "check": ["az", "--version"],
              "install": {"darwin": ["brew", "install", "azure-cli"],
                          "linux": ["bash", "-lc", "curl -sL https://aka.ms/InstallAzureCLIDeb | sudo bash"],
                          "win32": ["winget", "install", "--id", "Microsoft.AzureCLI", "-e"]},
              "hint": "https://learn.microsoft.com/cli/azure/install-azure-cli"}]}
  ```

  `check` and `install` are argument arrays, not shell strings; `install` is
  either one array for every platform or an object keyed by `darwin`, `linux`
  and `win32`, and only this platform's command is ever run. A tool without an
  install for this platform is only warned about (with its `hint`). A failed
  install, or one after which the tool is still not found, does not stop the
  rest of setup, but setup lists it at the end and exits 1.
  A check that fails can carry a `fix`; setup then offers to run it, with the
  same consent as an install (a yes on a terminal, or `--install-tools`), and
  runs the check again afterwards. A fix that leaves the check failing is
  reported and setup exits 1. `gojo profile validate` checks the shape of both
  lists, and a check's `fix` is part of the trust review like its `command`.

  Vendor installers often put tools in `~/.local/bin` (Claude Code, the Cursor
  CLI, pipx), which a fresh shell may not have on `PATH`. Root's shell in a
  container is the usual case. Every gojo command looks in `~/.local/bin` too,
  after the directories on `PATH`, both for the check and for the steps after
  it (the plugin installs need `apm`). On Linux, when a declared tool is found only in
  `~/.local/bin` and a new login shell would not find it, setup appends a
  marked block to `~/.profile` and `~/.bashrc` that puts the directory on
  `PATH`. It does that when you agreed to installs or passed `--install-tools`;
  otherwise it prints the line to add. Running as root on a machine without
  `sudo` (a bare container), the `sudo` inside install commands is passed
  through, since root needs no elevation. A run without a terminal sets
  `DEBIAN_FRONTEND=noninteractive` so apt does not stop to ask.

  The workspace can declare tools too, in `domain.json` `tools` (same shape),
  and they are installed alongside the environment's; a workspace entry
  replaces the environment's entry of the same name. Put shared host tooling
  (`az`, `gh`, an organization's own CLIs) in the environment and the coding
  agent CLI — Claude Code or Cursor, a team's own choice — in the workspace:

  ```json
  {"teamName": "platform",
   "tools": [{"name": "claude", "check": ["claude", "--version"],
              "install": {"darwin": ["bash", "-lc", "curl -fsSL https://claude.ai/install.sh | bash"],
                          "linux": ["bash", "-lc", "curl -fsSL https://claude.ai/install.sh | bash"],
                          "win32": ["powershell", "-NoProfile", "-Command", "irm https://claude.ai/install.ps1 | iex"]},
              "hint": "https://claude.com/claude-code"}]}
  ```

`settings.json` accepts `defaultProfile` (new-domain default), `workspace`
(default workspace path), `workspaces` (the named workspace registry), and
`username` (the personal branch prefix). An
existing `domain.json` always wins for its workspace. The separate `~/.gojo.json`
credential store is unchanged.

## Creating an environment from a machine

`gojo init-profile` turns what a working machine already has into a new
environment, deterministically — a fixed catalog and your own client configs,
no model and no guessing:

- Without a name it only reports: which of the known CLIs (`git`, `gh`, `az`,
  `jf`, `apm`, and the agent CLIs `claude`, `cursor` and `cursor-agent`) are installed here and
  their versions, the install command for this platform for each missing one,
  and the MCP servers **you** configured in your clients (user scope: Claude
  Code's `~/.claude.json`, Cursor's `~/.cursor/mcp.json`, Claude Desktop) —
  never a workspace's, never their values. `--json` prints the same inventory
  for scripts.
- With a name it creates `.gojo/profiles/<name>` from the current environment
  (`--from NAME` picks another), writes the environment tools with their
  per-platform install commands into `gojo.json`, and asks which of your MCP
  servers move into its `mcp-catalog.json` (`--mcp a,b|all|none` answers
  without asking; `-y` alone moves none). Credential values go to
  `~/.gojo.json`; the catalog keeps `${VAR}` references.
- The agent CLIs are reported but never written into the environment: which
  one a team uses is the workspace's choice, declared in `domain.json` `tools`.
- Tools the source environment declares are carried over too, which is how an
  organization's own internal CLIs get in: the engine's catalog only holds
  vendor-public tools.
- Nothing is installed, no client config is edited and the workspace is not
  switched: `gojo profile use <name>` selects the new environment, `gojo setup`
  offers the installs, `gojo mcp move <name>` then enables a moved server and
  replaces its client entry, and the new directory is shared content to review
  and commit.

## Host MCP management

One gojo installation runs **one** gateway, on `127.0.0.1:3100` by default.
Every MCP is a route on that gateway, not its own process to supervise:
`http://127.0.0.1:3100/<name>` for Claude Code and `/mcp/<name>` for Cursor
and Claude Desktop.

Three things are kept apart:

| | Where | Holds |
|---|---|---|
| **available** | gojo's bundled `mcp-catalog.json`, the environment package's `<environment>/mcp-catalog.json` + `bundles/*.mcpb`, and the workspace's `.gojo/mcp/catalog.json` | every route, its policy, hooks and pinned MCP Bundles |
| **needed** | the workspace: `domain.json` → `mcp.servers`, optionally narrowed per machine by `domain.local.json` | the route names this workspace needs to work, nothing else |
| **configured** | this machine: `~/.gojo.json` (0600), `.mcp.json` | credentials and client entries |

All three catalogs are loaded in that precedence order. A unique route keeps
its name. On a collision, the higher-precedence definition keeps the plain
name; the other definition is exposed as `<source>-<name>` (the workspace
source is its directory name), with a numeric suffix if that name is also
taken. `gojo mcps` reports the mapping. No route is silently discarded and no
“latest” version is guessed. Names stay one path segment, so existing client
allowlists and tool-name rules continue to work.

The engine (`mcp/engine.py`, stdlib Python) ships with gojo and owns no
routes. Runtime state (pidfile, log, unpacked bundles) lives in gojo's
state dir (`~/.local/share/gojo/mcp/`), never in the workspace, so
`gojo mcp down` works even after the workspace is gone. Route credentials
travel only in the launch environment (`--no-env-file`). No resolved route or upstream
credential is ever written into the environment, the workspace or a client
config. (The exception is the optional gateway Bearer token: user-level
Cursor/Desktop client entries carry it when client auth is enabled; Codex
entries name an environment variable instead.)

**One combined manifest.** `gojo mcp manifest` prints every route the gateway
serves as a single JSON document — name, kind, url/command, the **names** of
the variables it needs, whether it is enabled on this machine and whether it is
configured. `--all` covers the whole catalog instead of the selected routes,
`--out FILE` writes it instead of printing. It is a description built from the
catalogs, not a probe: it works with the gateway stopped and never starts one.
The same document is written to `<state>/mcp/manifest.json` whenever clients
are registered (every `gojo sync`, `gojo setup`, `gojo mcp up` and
`gojo mcp clients`), so other tooling — `gojo init-profile` included — can
detect the MCP servers from one file. Credential values are redacted
throughout: URL userinfo and query tokens, argv credential flags, `KEY=VALUE`
entries and every value in the local credential store are kept out of it.

While the gateway runs it serves that same file at
`http://127.0.0.1:3100/manifest.json` (or your `GOJO_MCP_PORT`; alias
`/.well-known/gojo-mcp-manifest.json`) — read from disk on each request, never
rebuilt by the gateway, so it carries nothing the file does not. Access
follows the gateway's client auth: when the bearer token is required for the
routes, it is required for the manifest too. With the gateway stopped, use
`gojo mcp manifest` or the file itself; `gojo mcp status` prints both.

**Moving a server into the environment.** The gateway belongs to the user and
the environment, not to one workspace. An MCP server you set up by hand in a
client can join it: `gojo mcp move` lists the servers configured directly in
your user-scope clients (`--from workspace` lists this workspace's own client
configs instead), and `gojo mcp move <name...>` moves them. The route is
written into the active environment's `mcp-catalog.json` with every
credential — env values, an Authorization or other header, URL userinfo,
token query parameters, credential argv flags — replaced by a `${VAR}`
reference whose value goes to `~/.gojo.json`. It is enabled for you on this
machine (`domain.local.json`; `gojo add-mcp <name>` shares it with the team
through `domain.json`), and the hand-made client entries are removed after a
timestamped backup of each file — asked on a terminal, `-y` accepts, never
done without a terminal — so the gateway's route takes over the name. A
bundled or Git-pinned environment is read-only: copy it into the workspace
first (`gojo profile create <name> --from <env> --in-domain`).

```bash
gojo mcps                      # every MCP: kind, needed?, bundle, configured/unavailable
gojo mcps needed|configured|missing|available
gojo add-mcp <name>            # mark it needed (domain.json), store credentials, register clients, start, verify
gojo doctor                    # fails when a needed MCP is missing, unconfigured or unavailable here
gojo mcp up|down|restart|status
gojo mcp clients                # configure Claude Code, Claude Desktop, Cursor and Codex without starting
gojo mcp check [name...]       # real initialize handshakes
gojo mcp logs [-f]
gojo mcp import --from <gateway.env> [--overwrite]
gojo env                       # credential NAMES only
gojo run <command>             # inject stored credentials into a child
```

Interactive `gojo clone`, `gojo new`, `gojo init`, `gojo setup` and
`gojo mcp use` offer to fill the selected routes' missing credentials right
after you choose them: one hidden prompt per variable, blank to skip. Values
are stored in `~/.gojo.json` (mode 0600) and never echoed or written to
`domain.json`. Routes still unconfigured afterwards can be left out of the
workspace for now (a question, default keep), which only edits this machine's
selection. Non-interactive runs keep the `gojo add-mcp <name>` hints.

See the [MCP client setup guide](docs/mcp-clients.md) for config paths,
existing entry handling, and managed Desktop restrictions.

To register a route without any prompt, put its credentials in the environment
and add `--no-start`:

    CORALOGIX_QA_AUTHORIZATION=... gojo add-mcp coralogix-qa --no-start

The variable name is exactly the route's required credential name — the names
`gojo env` lists. A missing value still fails with `<NAME> is required; set it
in the environment or run interactively`. Supplied values go directly into the
mode-0600 credential store (`~/.gojo.json` by default) and are never echoed,
logged, or written to `domain.json` or a client config; do not paste real
tokens into scripts, shell history or documentation.

`gojo mcp up` restarts the gateway when the catalog, hooks, pinned bundles or
the engine build differ from what is running. `mcp down` only stops a process
that identifies as the gojo engine; it refuses any other listener on the port.
`mcp check` stops after the initialize response and does not delete reusable
gateway sessions. `gojo mcp clients` takes no arguments —
`gojo mcp clients status` is rejected with a pointer at `gojo mcp status`,
the read-only check.

### Per-machine connector selection

The shared `domain.json` list is the team's default; each machine can enable a
subset without editing shared files:

```bash
gojo mcp use                 # interactive: names, all, declared or none
gojo mcp use --all           # every route from every loaded catalog
gojo mcp use --declared      # the shared declared set
gojo mcp use --none          # no connectors on this machine
gojo mcp use --reset         # drop the local override, back to shared
```

The choice is stored as `mcp.servers` in `domain.local.json` (always ignored)
and replaces the shared list for this machine only: client registration,
gateway routes, doctor and credential checks all follow it. Missing
credentials are reported with `gojo add-mcp <name>` suggestions. Narrowing the
selection does **not** remove previously registered client entries. Interactive
`gojo clone` (or `gojo init` on a workspace that declares MCP routes) asks which connectors to
enable on this machine (default: all) before the first sync; non-interactive
flows keep the shared selection. `gojo new` never prompts: its scaffold
declares no routes.

### Gateway hardening

- **Loopback by default.** The gateway rejects non-loopback `Host` headers and
  any `Origin` header (DNS-rebinding defense). Request bodies are capped at
  4 MiB. A non-loopback `GOJO_MCP_HOST` requires `GOJO_MCP_ALLOW_REMOTE=1` and
  forces Bearer authentication.
- **Tokens.** Shutdown requires a per-install Bearer token from
  `<state>/gateway/token` (mode 0600). Client authentication is off by default;
  set `GOJO_MCP_REQUIRE_TOKEN=1` to require the same Bearer token from clients
  that can send an `Authorization` header. Codex entries reference the
  `GOJO_MCP_GATEWAY_TOKEN` environment variable instead of storing the token.
- **Scoped sessions and routes.** MCP sessions are route-scoped; a session id
  presented to a different route is rejected. `engine.py --routes R1 R2`
  serves only the named routes.
- **Credentials.** Child servers get a scrubbed, allowlisted environment
  (locale, `PATH`, `HOME`, and the route's declared credentials only).
  `--no-env-file` disables dotenv credential loading entirely.
- **Processes.** Stdio prewarm is off by default (`GOJO_MCP_PREWARM=1` opts
  in). A bundle that is missing, corrupt, or fails its SHA-256 pin disables
  only its own route (HTTP 503 with the reason); every other route keeps
  serving, and an unpinned mcpb route is refused at load. `mcp-remote` is
  pinned to an exact version.
- **State files.** Logs are redacted, mode 0600, and rotated at 5 MiB (one
  backup). `gojo mcp down` performs a token-authenticated graceful shutdown
  (Bearer token read no-follow from the 0600 `<state>/gateway/token`, sent to
  `/__shutdown`), then validates the JSON pidfile `{pid, started, token}`
  itself with a timing-safe token match before any verified-listener/SIGTERM
  fallback. Pre-0.7 bare-integer pidfiles are not trusted, so a recycled or
  foreign process is never stopped.

### MCP Bundles (`.mcpb`)

Local stdio servers ship as [MCP Bundles](https://github.com/modelcontextprotocol/mcpb)
inside the environment package: a zip with `manifest.json` plus the server and
its dependencies, packed with the official CLI (`npx @anthropic-ai/mcpb pack`).
Maintainers add them to the environment; workspaces then pick them with
`gojo add-mcp`.

```bash
gojo mcp bundle inspect ./mongodb.mcpb
gojo mcp bundle add ./mongodb.mcpb --name mongo-qa [--set key=value]... [--replace]
gojo mcp bundle list
gojo mcp bundle remove ROUTE
```

`bundle add`:

1. validates the archive (no absolute/`..` paths, no symlinks, size cap) and
   the manifest (`server.type` node/python/binary/uv);
2. stores it once per build as `<environment>/bundles/<name>-<version>-<sha8>.mcpb`
   (routes built from the same bundle share the file; a file is deleted when
   its last route goes) and pins its `sha256` in `mcp-catalog.json`; a file that
   no longer matches is refused;
3. maps `user_config`: sensitive and required-without-default keys become
   `${ROUTE_KEY}` references resolved from `~/.gojo.json`; `--set key=value`
   pins a non-sensitive shared value; everything else uses the manifest default;
4. `--replace` turns an existing stdio route into the bundle: its `env` values
   become `user_config` (keys are the lower-cased env var names, so credential
   names stay the same), its `allow_tools`/`tool_defaults`/`auto_init` are kept;
5. never changes what a workspace needs. If the current workspace already needs
   the route and the gateway runs, the gateway restarts with the new build.

```json
{"servers": {"mongo-central-prod-readonly": {
  "mcpb": "./bundles/mongodb-3.2.2-a8643c88.mcpb",
  "sha256": "…",
  "user_config": {"mdb_mcp_connection_string": "${MONGO_CENTRAL_PROD_READONLY_MDB_MCP_CONNECTION_STRING}",
                  "mdb_mcp_read_only": "true"},
  "requiredEnv": ["MONGO_CENTRAL_PROD_READONLY_MDB_MCP_CONNECTION_STRING"],
  "allow_tools": ["find", "count", "aggregate"]
}}}
```

### Git-backed bundle repositories

Bundles can also live in a separate Git repository instead of inside the
environment. Declare sources in the environment's `gojo.json`:

```json
{
  "bundleSources": [
    {"repository": "git@example.com:team/mcp-bundles.git", "ref": "main", "path": "bundles"}
  ]
}
```

or in a workspace's `domain.json` under `mcp`:

```json
{
  "mcp": {
    "enabled": true,
    "servers": ["mongo-qa"],
    "bundleSources": [
      {"repository": "git@example.com:team/mcp-bundles.git", "commit": "<40-char-sha>", "path": "."}
    ]
  }
}
```

`path` is either a directory (scanned recursively for `.mcpb` files) or one
exact bundle file such as `bundles/atlassian-0.24.8-33751bc6.mcpb`. Declare
several sources to combine a public collection with a private one.

Source repositories are restricted to `https://` (no embedded credentials),
`ssh://` or scp-like `git@host:…` (no password), and local absolute paths or
`file://` URLs (localhost only, with a trusted-input warning). `ext::` and
other remote-helper transports, leading-dash values, and credential query
parameters are rejected. `ref` must not start with `-`, `commit` must be a
full 40-character SHA, and `path` must stay inside the repository.

Run `gojo mcp bundle sync`; `gojo new` and `gojo setup` also synchronize
 declared sources. `--no-mcp` skips bundle sources entirely — no clone, no
 fetch, no SSH probe of the bundle hosts. Without the flag, `new` and
 `setup` fetch the sources non-interactively (no password or host-key
 prompts; each Git call is bounded to two minutes), and a source that cannot
 be reached only prints a `warning:` naming it — the command still finishes,
 the workspace stays usable, and `gojo mcp bundle sync` is the retry (that
 command tries every source, keeps one `fatal:` line per failed source, and
 exits 1 at the end when any failed). `gojo doctor` warns once about
 declared sources that have never synced, also when `--no-mcp` was used
 deliberately. The repository is cloned/fetched in gojo's state dir, its
`path` is searched recursively for `.mcpb` files, and each file is materialized
by content hash under `~/.local/share/gojo/bundle-files/`. Nothing is written
back into a workspace, home, bundled or Git-backed environment. The engine
searches the environment's own `bundles/` first, then this cache. A `ref`
tracks updates; a full `commit` pins the source. Old versions are never pruned
by sync because `mcp-catalog.json` may still pin their SHA-256. Changing a
route's version remains an explicit catalog update.

The engine unpacks each bundle once into `~/.local/share/gojo/mcp/bundles/<sha256>/`
and launches `server.mcp_config` with `platform_overrides`, `${__dirname}`,
`${HOME}`, `${DESKTOP}`, `${DOCUMENTS}`, `${DOWNLOADS}`, `${/}`,
`${pathSeparator}` and `${user_config.KEY}` (a `multiple` value expands into
separate arguments; an argument or env var whose optional value is unset is
left out). `compatibility.runtimes.node` (e.g. `">=24 <25"` for a native addon
built for one Node ABI) picks a matching Node from `GOJO_MCP_NODE`, `PATH`,
Homebrew `node@N`, nvm, volta, fnm, asdf or mise; `compatibility.runtimes.python`
does the same for Python. Route policies apply as for
any stdio route. A bundle whose platform, runtime or command is missing here,
or whose required value has no credential, is *unavailable* (HTTP 503 with the
reason) while every other route keeps serving. A pinned bundle that is
corrupt, unreadable, or whose content no longer matches its catalog SHA-256
fails loudly — the route is refused with the reason, never silently served
from a different artifact.

Bundles run with your full user privileges; MCPB has no sandbox. Add only
bundles you trust. They are part of the environment's tree hash in
`domain.lock.json`, so a bundle change shows up as lock drift until
`gojo sync --update-lock`. `*.mcpb` is tracked with Git LFS (`.gitattributes`).

An environment can ship bundles for its own routes (see `profiles/<name>/bundles/`);
build sources usually sit next to them (e.g. `bundle-src/<name>/manifest.json` plus
the list of files to stage).

## Mandatory APM plugins

An environment's `plugins.json` declares the APM packages every workspace on it
must have (`profiles/base/plugins.json` is empty). Domain `skills` entries can
declare additional versioned APM packages. Its `marketplace` block names the APM
marketplace gojo registers; the ref may be declared as `marketplace.ref` or as
a `#ref` suffix on `marketplace.repo` (a declared `ref` wins), and gojo passes
the ref to `apm` exactly once.

```bash
gojo plugins status
gojo plugins sync              # respects domain.lock.json when one exists
```

Existing unmanaged skills are backed up before replacement. A plugin that fails
to install is a warning, not an error: gojo still installs the other plugins
and finishes setting up the workspace, names every plugin it could not install,
and exits 1 so a script can tell the setup is incomplete. `gojo doctor` reports
the plugin until it is installed. A plugin can carry a `hint`, for example
`"hint": "run jf setup apm --repo=<repo> first"`. gojo prints it when that
plugin's install fails.

## Publish a hand-built workspace as a superproject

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
  - the local assets the lock hashes;
  - the worktree policy;
  - the active workspace profile.

  It never stages `.env` files, `domain.local.json`, `.claude/`, worktrees,
  active task notes, keys or symlinks, and it refuses files over 10 MiB.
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

## Working with agents

gojo gives a Claude agent inside a workspace four things: skills that explain
the workflow, a generated `CLAUDE.md` section with the rules, hooks that enforce
them, and JSON commands it can parse.

### The gojo plugin for Claude Code

The simplest way to get every gojo skill in every session, including sessions
started inside a task worktree or a main clone, is the `gojo` plugin. This
repository is its marketplace:

```bash
claude plugin marketplace add gouravb20/gojo
claude plugin install gojo@gojo           # --scope project|local to limit it
```

The skills are then namespaced by the plugin: `/gojo:workspace`,
`/gojo:task-start`, `/gojo:cross-repo-change`, `/gojo:task-finish`,
`/gojo:repo-onboard`, `/gojo:mcp`, `/gojo:doctor`, `/gojo:outputs`,
`/gojo:publish` and `/gojo:setup`. Claude also picks them up from their
descriptions without the slash command. Everything except `setup` checks
`gojo status --json` first and stops outside a gojo workspace, so a user-wide
install is inert elsewhere. `claude plugin update gojo@gojo` follows gojo
releases: the plugin's version is the package version.

The plugin carries skills only and needs the gojo CLI on PATH; install the
hooks that enforce the rules with `gojo hooks install`. Use either the plugin or
`gojo skills install`, not both, or Claude sees each skill twice.
`plugins/gojo` is generated from `skills/` by `node scripts/build-plugin.mjs`
(edit `skills/`, rebuild, commit both; `tests/plugin.test.sh` and the release
gate fail when it is stale or lags the package version).

`plugins/gojo/evals/` holds hand-written eval cases in the `claude plugin
eval` format: nine read-only scenarios (orientation, `gojo start`, the
`gojo finish` plan, `--apply` and `--cleanup`, legacy tasks, doctor, repo
onboarding, setup and the outside-a-workspace stop) graded by an LLM judge.
Running them calls a model as you and costs tokens, so they are not part of
the test suite: `claude plugin eval plugins/gojo --max-cost-usd 2` (add
`--ablation none` to skip the no-plugin baseline). The suite checks offline
that every case is read-only and that every command it names exists.

### Skills, scoped to a workspace

`gojo-setup` runs from your home directory and lives in the Claude config home.
Every other bundled skill drives work inside a gojo workspace, so it installs
into a workspace or the gojo directory by default:

```bash
gojo skills install --scope workspace [name...]   # <workspace>/.claude/skills (default for these skills)
gojo skills install --scope directory [name...]   # ~/gojo/.claude/skills, for sessions started in ~/gojo
gojo skills install --scope user [name...]        # Claude config home; no name installs every skill
gojo skills list                                  # kind and every place each skill is installed
```

`gojo new` already copies them into the workspace. Claude Code loads project
skills from the directory where the session started up to the repository root,
so a session started in a task worktree or a main clone (separate repositories)
does not see the workspace's skills. Install them at user level
(`--scope user`) if you work from those directories: every skill checks
`gojo status --json` first and stops outside a workspace, and states the
minimum gojo version (0.11.0), so a user-level copy stays inert everywhere
except inside a gojo workspace.

| Skill | Use |
|---|---|
| `gojo-workspace` | orientation: where you are, where code, notes and outputs go |
| `gojo-task-start` | create a task and its worktrees; never edit a main clone |
| `gojo-cross-repo-change` | one change across repositories: one worktree each, shared plan, merge order |
| `gojo-task-finish` | test, commit, push, open PRs, record links, remove worktrees |
| `gojo-repo-onboard` | add a repository, lock it, update the repository map |
| `gojo-mcp` | find and fix missing connectors; the user types credentials |
| `gojo-doctor` | sort `doctor` output into "safe for the agent" and "needs the user" |
| `gojo-outputs` | HTML -> `artifacts/`, human Markdown -> `wiki/`, agent context -> `docs/` |
| `gojo-publish` | dry run, then ask before `--apply`, then ask before `--push` |

### Managed `CLAUDE.md` section

`gojo agents-md` (also run by `gojo sync`; `--no-agents` skips it) writes the
workspace rules and a repository table between `<!-- gojo:begin -->` and
`<!-- gojo:end -->` in the workspace `CLAUDE.md` (and `AGENTS.md` if it exists).
Everything outside the markers is yours. The table's Purpose column comes from
an optional `description` on each repository in `domain.json`. `--check` exits 1
when the block is stale; `gojo doctor` warns about it.

### Hooks

`gojo sync` installs these in `<workspace>/.claude/settings.local.json` (local,
ignored by Git; other settings and hooks are kept). `gojo hooks
[status|install|uninstall] [--scope workspace|user]` manages them by hand.

| Event | What it does |
|---|---|
| `SessionStart` | injects `gojo status` (identity, lock drift, active tasks, MCP health) |
| `PreToolUse` Edit/Write/MultiEdit/NotebookEdit | blocks paths inside `repos/<group>/<repo>`, with the exact `gojo worktree create` command |
| `PreToolUse` Bash | blocks git writes in a main clone (same allowlist as `worktree guard`, follows `cd` and `git -C`) and any route to `~/.gojo.json` or `gojo env --export` |
| `PreToolUse` Read | blocks reading the credentials file |
| `Stop` | once per stop, when a task worktree has changes newer than its notes |

The handlers are `gojo hook <event>` when `gojo` on PATH is this same
installation, and otherwise an absolute `'<node>' '<path>/gojo.mjs' hook <event>`,
so a missing or different `gojo` on PATH cannot silently switch the protections
off. Older entries are upgraded in place. `gojo doctor` runs the installed hook
command and FAILs when it cannot run. Outside a gojo workspace the hooks do
nothing. The Bash check reads the command line itself: besides git writes it
denies obvious writes into a main clone (`>`, `>>`, `tee`, `sed -i`, `cp`, `mv`,
`rm`, `touch`, `mkdir`). It is a guard, not a sandbox: a script that writes
files on its own is not inspected. If a hook itself errors, the error (event,
tool and message, never the input) goes to `hook-errors.log` in gojo's state
directory (last 200 lines), and `gojo doctor` warns about entries from the last
7 days. `PreToolUse` then fails closed for Edit, Write, MultiEdit, NotebookEdit
and Bash (the action is denied with a pointer to the log) and allows other
tools; unreadable hook input, `SessionStart` and `Stop` never block. Claude reads the settings of the checkout it
starts in: a session started
inside a main clone or task worktree does not load the workspace's
`settings.local.json`. Use `gojo hooks install --scope user` (it writes
`~/.claude/settings.json`) to cover those; the hooks stay inert outside a
workspace.

### Commands for agents

```bash
gojo status [--json]            # workspace, here (workspace|main|worktree), lock/repo drift, worktrees, tasks, MCP, agent setup
gojo doctor --json              # {ok, failures, warnings, checks[{level, text}]}
gojo mcps --json                # also: gojo repo list --json, gojo worktree list --json
gojo task start <id> --repo G/a --repo G/b --worktrees [--branch NAME]
                                # one worktree per repo, one branch (default: the task id), recorded in the task notes
gojo task status <id> [--json]  # per-repo worktree path, branch, dirty, unpushed
gojo task note <id> "text"      # dated line under the task's Notes
gojo task done <id> --cleanup   # complete; remove clean, pushed worktrees (others stay, reported)
gojo foreach [--task T] [--repo G/r]... [--json] -- <command...>
gojo worktree remove <group> <repo> <task> [--force]
gojo worktree prune [--merged] [--apply]
gojo repo update [group/repo] [--ff-only]
```

`worktree remove` refuses uncommitted changes, commits that are on no remote,
worktrees gojo did not create, and being run from inside the worktree; it keeps
the local notes and only deletes a branch Git considers merged. `worktree
prune` forgets worktrees whose folder vanished; `--merged` lists (and with
`--apply` removes) clean worktrees whose commits all reached their base (older
worktrees without a recorded base commit are never auto-removed). `foreach`
without `--task` runs in every main clone and refuses git writes there.
`repo update` (and `repos update`) only fast-forwards the declared ref to
`origin/<ref>`. A clone checked out on another branch is skipped without a fetch
(`on branch main, declared ref develop`), so a local branch is never moved to a
different ref. A detached clone moves only when its commit is an ancestor of the
new tip. Dirty clones are skipped. Git runs non-interactively with a 120-second
limit. Any skip or error makes the command exit 1 with a reason per repository;
`--json` prints one array of `{path, status, reason, from, to}`. It never writes
the lock: re-pinning is `gojo sync --update-lock`.

Exit codes: `0` success; `1` an error or a failed check (`doctor` with a FAIL
row, `status`/`worktree whoami` outside a workspace, `foreach` with a failing
run, `agents-md --check` with a stale block, `repo update` with a fetch error).
`--json` output goes to stdout; warnings and the `==> workspace:` line go to
stderr.

## Optional host tools

`gojo setup` does not run a general version check or
prompt to install Orca or herdr. Neither is required. If you want one later,
use `gojo orca install` or `gojo herdr install` on macOS; on Linux gojo prints
the herdr.dev and Orca release links instead of those macOS-only commands.
Gojo still runs checks explicitly declared by the active environment, such as
checking whether a VPN is connected.

### herdr spaces and tabs (optional)

If you use the [herdr](https://herdr.dev) terminal workspace manager, gojo can
lay out its spaces for you. Each declared repository gets one herdr space,
labelled `<group>/<repo>`, rooted at the main clone. Each task worktree opens as
a tab in that space, rooted at the worktree. Gojo still owns the worktrees, and
herdr only displays them.

```sh
gojo herdr install                               # optional: install herdr itself
gojo herdr sync                                  # one space per cloned repository; never focuses
gojo herdr open <group> <repo> [task]            # focus the space or an existing task tab
gojo worktree create <group> <repo> <task> --herdr   # create the worktree, then open its tab
```

Rules:

- **Explicit only.** Herdr runs only when you invoke these commands. `gojo
  herdr install` (or bare `gojo herdr`) installs it. Gojo never starts a herdr
  server and never runs commands, agents or keystrokes inside panes.
- **Gojo-owned objects only.** Gojo records the IDs of the spaces and tabs it
  created in `$GOJO_STATE_DIR/herdr/mapping.json` and checks them against a
  fresh snapshot each run. It never adopts a space or tab you made by hand, even
  if the label or directory matches.
- **Stale records are not changed.** If a recorded object no longer matches,
  gojo reports `needs-attention`, changes nothing and exits non-zero. Run again
  with `--recreate` to replace the record.
- **Session selection.** Inside a herdr pane, gojo targets that pane's
  session. Elsewhere it uses `HERDR_SESSION` or `HERDR_SOCKET_PATH` if set, and
  herdr's default session otherwise. If a named session or socket is missing,
  the command fails and never falls back to the default session.
- **`--herdr` checks first.** `worktree create --herdr` checks herdr before
  any Git change. If the tab then fails to open, the worktree is kept and gojo
  prints the `gojo herdr open` command to retry.

## CI and example domain

GitHub Actions runs the full shell suite (`tests/run.sh`) on Ubuntu and macOS
(Node 20, Python 3.12), plus `node --check` on every module and a Python compile
check of the gateway engine. Three interactive prompt tests need `expect(1)`
and skip without it; install it before running the suite locally
(`sudo apt install expect` or `brew install expect`). CI installs it on both
runners. The native Windows shim is supported but not
covered by the bash suite, which refuses Git Bash/MSYS. Suites use temporary directories,
local bare repositories and isolated `HOME`/Git config; no test needs network
access. [`domains/example`](domains/example) is a minimal public-repository
domain you can copy into a fresh workspace.

## Deprecation policy

gojo is pre-1.0: until 1.0, a minor release may rename or remove a command,
flag or config key without a deprecation period; the [CHANGELOG](CHANGELOG.md)
lists it under **Breaking** or **Removed**. From 1.0 on:

- A command, flag or config key is deprecated for at least one minor release
  before it is removed.
- While deprecated it keeps working and prints one warning to stderr naming
  its replacement.
- The [CHANGELOG](CHANGELOG.md) lists it under **Deprecated** in the release
  that deprecates it, and under **Removed** in the release that drops it.
- Experimental commands (the Experimental group of `gojo --help`) may change
  or go without this notice.

Deprecated now, and removed no later than 1.0: `gojo init <url>` (since 0.13.0; use `gojo clone <url>`),
`GOJO_PROFILE` (since 0.16.1; use `gojo profile use` or `gojo settings set
defaultProfile`), `gojo clone --home` (since 0.17.0; the gojo home is the default),
`gojo setup --git-ssh` with the `GOJO_GIT_SSH` and `AGENT_WORKSPACE_GIT_SSH`
settings (since 0.16.1; use `gojo clone <url>`) and the `experimental` block
in `domain.json` (ignored; remove it).

## Current limits

- `gojo sync` never fetches, pulls, resets or cleans existing repositories;
  `gojo repo update` is the explicit, fast-forward-only way to move them.
- Closing herdr tabs on `worktree remove`, `sync --dry-run --json`, and exposing
  status/whoami/task tools through the MCP gateway are not implemented.
- `runtime.target` is reserved; MCP supervision is host-only in this bundle.
- Host reboot recovery remains future work.
- Skill/plugin adoption and private transcript transfer are designed but not
  implemented (folder adoption for the wiki, artifacts and tasks repositories
  is implemented).
