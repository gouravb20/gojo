# Creating, cloning and registering workspaces

Creating a workspace, cloning a team workspace, where workspaces live and how gojo picks one. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

## Fresh workspace (start from your home directory)

```bash
cd ~
gojo new demo                              # creates ~/gojo/base/demo
gojo new work --env-from <environment-dir> # ~/gojo/<organization>/work with that environment copied in
cd ~/gojo/base/demo && gojo setup -y && gojo doctor
```

The folder between the gojo home and the workspace is the organization, which
the environment names; [layout.md](layout.md) has the rules. Without a name,
`gojo new` uses the team's name, else `gojo`.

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
The **gojo home** is `~/gojo` unless you change it with
`gojo settings set defaultGojoHome <dir>` (`gojo setup` records `~/gojo` there
once; `GOJO_WORKSPACE_HOME` overrides it for one shell). Existing installations
whose settings still point at `~/gojo` remain valid.

### Clone a team workspace

```bash
gojo clone git@host:team/workspace.git              # asks the team, e.g. <gojo home>/acme/shop
gojo clone git@host:team/workspace.git --team shop
gojo clone git@host:team/workspace.git --name shop-review   # a second clone under another name
gojo clone git@host:team/workspace.git ~/gojo1      # exactly ~/gojo1
```

`gojo clone <git-url> [dir]` clones a shared workspace repository, registers it
and runs the first sync, so it is `git clone` plus `gojo init` plus
`gojo workspaces add` in one step. (`gojo new` makes an empty workspace,
`gojo init` turns the directory you are in into one, `gojo clone` fetches a
team's.) `gojo clone` first asks for the team name (`--team NAME` skips the
question). The team is the shared branch *and* the directory name, unless
`--name` gives another one: the destination is `dir` when you give one, else
`<gojo home>/<organization>/<name>`, and only the `<team>` branch is fetched. Without a terminal and without `--team` it falls
back to the repository name and the repository's own branch. Since 0.17.0 the
current directory no longer matters; `--home` is deprecated (it is now the
default). Afterwards gojo reports the environment (profile) it detected
at that path, wherever it is. `--branch NAME`, `--default` and
`--trust` work as for `new` and `init`: the clone becomes the default only when
it is the first workspace or you pass `--default`, and shared content it would
run (checks, plugins, hooks, MCP routes) still asks for trust first.

**The first clone of a new team workspace.** When the repository doesn't have them
yet, the first sync writes files that belong in the workspace repository:
`CLAUDE.md`, `domain.schema.json`, `domain.lock.schema.json`, `domain.lock.json`
and rules in `.gitignore`. `git status` shows them. One person commits them once
and brings them to the team branch. The clone is on that person's user branch, so
this takes a pull request or a merge. After that, a clone starts clean.

When the URL is an SSH remote, `gojo clone` prepares SSH before it fetches
anything (see [SSH keys and host keys](ssh.md)). A host key ssh has not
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

**Where workspaces may live.** Anywhere. The registry stores each workspace's
absolute path, and gojo finds the right one from your current directory, so
the gojo home (`~/gojo`) is only the default parent for `gojo new` and
`gojo clone`, not a requirement. Two rules keep this safe: a workspace never goes inside another
workspace (commands there would resolve to the outer one), and its folder name
is its registry name, so a name already registered for another path is refused
(pass `--name` or a different `dir`). A non-empty destination is
refused; to use an existing clone, `cd` into it and run `gojo init`.

Multiple workspaces coexist in the same registry. Each has a unique local name,
an absolute path, and optional team metadata read from its `domain.json`:

```bash
gojo workspaces                    # list all; * marks the effective workspace
gojo workspaces use work           # switch by registered name
gojo workspace use ~/gojo/acme/shop   # singular alias; paths work too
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
flow from `$HOME`. With the gojo plugin, type `/gojo:setup` to start it.
Without the plugin, `gojo skills install` puts it in the Claude config home
(`~/.claude/skills`); `gojo new` puts it in the workspace (`.claude/skills`).
`gojo skills list` reports where each bundled skill is installed — the
workspace `.claude/skills`, the workspace source `.gojo/skills`, and/or the
Claude config home.

gojo never uses a per-workspace Claude config home. `gojo setup` and
`gojo skills install` refuse, and `gojo doctor` fails, when `CLAUDE_CONFIG_DIR`
points at a `.claude-home` or the workspace contains one.
