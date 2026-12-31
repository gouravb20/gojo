# Profiles, environments and mandatory plugins

Profiles and their sources, `gojo setup` tools and checks, creating an environment from a machine, and mandatory APM plugins. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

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

### The organization

Two optional keys in `gojo.json` describe the organization the profile belongs
to, and an optional folder holds docs for all its workspaces:

```json
{
  "schemaVersion": 1,
  "name": "acme-dev",
  "organization": "acme",
  "artifacts": { "repo": "git@git.example.com:acme/artifacts.git", "ref": "main" }
}
```

- `organization` is the folder new workspaces go to,
  `<gojo home>/<organization>/<workspace>`. Without it, gojo uses the profile's
  name. See [layout.md](layout.md#the-organization).
- `artifacts` names the Git repository in which all its workspaces share their
  artifacts. All profiles of one organization must name the same one. See
  [artifacts.md](artifacts.md).
- `context/`, next to `gojo.json`, holds docs for agents in every workspace on the
  profile. See [context.md](context.md#layers).

gojo 0.41.0 ignores these keys, so members can upgrade one by one.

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

One repository can hold several profiles, one folder each. `path` names the
folder; without it the profile is the repository's top level:

```text
gojo-profiles/
  acme/      gojo.json  mcp-catalog.json  plugins.json
  staging/   gojo.json  mcp-catalog.json
```

```json
{
  "profile": {
    "name": "acme",
    "source": "git@example.com:team/gojo-profiles.git",
    "path": "acme",
    "ref": "main"
  }
}
```

`gojo profile use` writes that declaration for you. It fetches and checks the
profile first, and leaves `domain.json` alone when something is wrong:

```bash
gojo profile use acme --source git@example.com:team/gojo-profiles.git --path acme --ref main
gojo sync --update-lock
```

Only that folder is copied, so a file outside it is not available to the
profile, and a link that leaves the folder is skipped with a warning.

Git profiles are checked out at the locked commit and cached immutably under
`~/.gojo/cache/profiles/` (one directory per commit and folder), so advancing
an upstream branch cannot silently change a domain that already has a lock. To
take the newest version of the profile, run `gojo sync --update-lock` and commit
the lock. Changes to the profile itself are made in its own repository.

Every member needs a gojo version that supports `path` for a Git source: older
ones look for `gojo.json` at the top level and stop.

```bash
gojo profile list
gojo profile create <name> [--from base] [--path DIR|--in-domain]
gojo profile validate [path-or-name]
gojo profile use <name> [--source GIT-URL [--path FOLDER] [--ref REF]]
gojo settings [show]
gojo settings set defaultProfile <name>
```

`profile create` copies a source profile (default `base`) into
`~/.gojo/profiles/<name>/`, or into a standalone directory with `--path`, or
into `.gojo/profiles/<name>/` and updates `domain.json` with `--in-domain`.
Existing destinations are never overwritten.

`gojo setup [--profile NAME] [-y] [--install-tools] [--install-plugin]` is the one-step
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
  [trust review](trust.md), so an edited command asks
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
