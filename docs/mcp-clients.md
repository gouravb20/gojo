# Set up MCPs in Claude Code, Claude Desktop, Cursor, and Codex

Gojo registers the MCP names in your workspace’s `domain.json` (`mcp.servers`)
with each client. All clients point to the same loopback gateway. You enter
route credentials once; Gojo does not put them in the client files. With
gateway client auth on (the default), user-level Cursor and Desktop entries
carry the gateway Bearer token in a mode 0600 file, Claude Code runs a helper
command that reads it when it connects, and Codex carries only an environment
variable name — see below.

## Register and verify

From your workspace, with that workspace selected in `gojo workspaces list`:

```bash
gojo mcp clients          # write client entries; does not start the gateway
gojo mcp bundle sync      # fetch pinned bundles if the environment declares Git sources
gojo mcp up               # start the local gateway when you intend to use it
gojo mcp check            # verify initialize handshakes for the declared routes
gojo mcp clients --status # read-only: which client lists which route
gojo console open         # the same view in a browser, with a switch per client
```

Every client reaches a route at
`http://127.0.0.1:3100/profile/<profile>/mcp/<route>` (your `GOJO_MCP_PORT`).
`<profile>` is the environment (profile) of the workspace that started the
gateway: the gateway serves one profile at a time. See
[Route addresses](#route-addresses-and-claude-code) for the older forms and
[the gateway console](reference/console.md) for the browser view.

If the shell sets `GOJO_WORKSPACE`, it takes precedence over the selected
workspace. To target one workspace without changing the default, run
`gojo mcp clients --workspace /path/to/workspace`.

`gojo clone`, `gojo new` and `gojo init` (first run), `gojo setup` and
`gojo mcp use` offer to enter the selected routes' missing credentials right
after the route choice, one hidden prompt per variable. A blank answer skips
that variable, nothing is echoed, and entered values go to the mode-0600
store. Without a terminal, or with `--yes`, nothing is prompted and the
report names `gojo add-mcp <name>` for each missing credential. The
[console](reference/console.md#variables) can enter most of them too: on its
MCP servers page, for the workspace the gateway serves, then
`gojo mcp restart`; a row it cannot edit shows the terminal command. When some
routes are still unconfigured, gojo asks whether to leave them out of this
workspace for now (default: keep them); that rewrites only the machine's
`domain.local.json` selection, and `gojo mcp use <names...>` brings them
back.

`gojo setup` also registers clients without starting the gateway. To add
another route and enter its credentials without starting the gateway, use
`gojo add-mcp <name> --no-start`. To do the same non-interactively, pass the
route's required credential names in the environment
(`CORALOGIX_QA_AUTHORIZATION=... gojo add-mcp coralogix-qa --no-start`); the
values go straight to the mode-0600 store and are never printed. Run
`gojo sync --update-lock` after changing shared route declarations. Some
stdio servers need Node 20+; `gojo mcp status` names an older Node. `gojo mcp
up` runs client registration even when the gateway was already running. Set
`GOJO_MCP_SYNC_CLIENTS=0` to opt out of client config changes, or use
`gojo setup --no-mcp` for that invocation.

Two things to keep apart:

- **Registration is not gated by `mcp.enabled`.** `gojo mcp clients` and
  `gojo setup` write the declared entries even when the domain disables
  MCP reconciliation. `mcp.enabled` (with `--no-mcp` as the per-run opt-out)
  controls whether `gojo sync` starts and reconciles the gateway, and whether
  `gojo doctor` checks it.
- **`gojo mcp status` is the read-only gateway check.** `gojo mcp clients`
  (re)writes the client registrations and takes no positional argument —
  `gojo mcp clients status` is rejected with a pointer at `gojo mcp status`.
  `gojo mcp clients --status` (or `--json`) only reads: per route and client,
  whether it should be listed and whether it is.

## Per-machine selection

`domain.json` (`mcp.servers`) is the shared default. A machine can narrow it
without touching shared files: `mcp.servers` in `domain.local.json` (always
Git-ignored) fully replaces the shared list on that machine — client
registration, gateway routes, doctor and credential checks all follow the
local subset.

```bash
gojo mcp use           # interactive: comma-separated names, all or none
gojo mcp use --all         # every route from every loaded catalog
gojo mcp use --declared  # the shared declared set
gojo mcp use --none    # disable every connector here
gojo mcp use --reset   # remove the local override, back to shared
```

Missing credentials are reported with `gojo add-mcp <name>` suggestions.
Narrowing the selection does **not** remove previously registered client
entries. To take a route out of one client, turn it off there before you
deselect it (`gojo mcp disable <route> --client <id>`, next section), or delete
the entry by hand. Interactive `gojo init`
on a workspace that declares MCP routes asks which connectors to enable
(default: all) before the first sync; non-interactive flows keep the shared
selection. `gojo new` never prompts — its scaffold declares no routes.

## Per-client choices

Every selected route is registered in every client by default. Turn one off
for a single client, or several, on this machine:

```bash
gojo mcp disable bigquery --client cursor            # remove gojo's Cursor entry
gojo mcp disable bigquery --client cursor,codex      # several clients (or repeat --client)
gojo mcp enable bigquery --client cursor             # register it again
gojo mcp disable bigquery                            # every client
```

Client ids are `claude-code`, `cursor`, `claude-desktop` and `codex`. The
choice is a denylist in `domain.local.json` (`mcp.clients.<id>.disabled`,
Git-ignored); `gojo sync` and `gojo mcp use` keep it. The command then
registers the named clients again; it does not restart the gateway. Disabling
removes only an entry gojo wrote (at any of its address forms); an entry you wrote
yourself with the same name stays and is reported as
`kept entry <client>:<route> (not written by gojo)`. A name must be a route the
workspace selects.

Cursor, Claude Desktop and Codex use one file each for the whole machine, so
every workspace shares them: the workspace that registers a shared client last
decides what it lists. Claude Code's `.mcp.json` belongs to one workspace.

## Client config locations

| Client | Where Gojo adds entries | Gateway path |
|---|---|---|
| Claude Code | `<workspace>/.mcp.json` (locally Git-ignored) | `/profile/<profile>/mcp/<route>` via HTTP (`/mcp/<route>` with `GOJO_MCP_CLAUDE_CODE_URLS=mcp`, `/<route>` with `legacy`) |
| Cursor | `~/.cursor/mcp.json` (user-wide) | `/profile/<profile>/mcp/<route>` via HTTP |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS; `%APPDATA%\Claude\claude_desktop_config.json` on Windows | `/profile/<profile>/mcp/<route>` through the `mcp-remote` stdio bridge |
| Codex | `${CODEX_HOME:-~/.codex}/config.toml` (user-wide) | `/profile/<profile>/mcp/<route>` via streamable HTTP |

On Linux the Desktop config path, for compatible clients, is under
`${XDG_CONFIG_HOME:-$HOME/.config}/Claude/`. Claude Desktop must be able to run
`npx` to launch the bridge. Codex registration uses Python's standard TOML
parser and therefore needs Python 3.11 or newer; older Python versions skip
Codex without affecting the other clients. Reopen the Claude Code workspace,
reload Cursor, or restart Claude Desktop or Codex if the clients do not pick
up the entries.

Gojo leaves another entry with the same name untouched and reports the conflict.
It also leaves malformed files and tracked Claude Code configs untouched. It
merges new entries into existing config, so switching workspaces does not remove
older user-wide entries. The clients share one gateway, and it serves one
profile at a time. When you start the gateway from a workspace with another
profile, its registration pass moves the entries for the routes that
workspace selects to the new profile's address. An entry only the other
workspace selected keeps its old profile in the address, and the gateway
refuses it with a message that names the profile it serves, until you run
`gojo mcp up` in that workspace again. Before 0.39.0 such an entry silently
reached whatever route of the same name the current profile served.

### Route addresses and Claude Code

A route has three addresses on the gateway:

| Address | Since | Notes |
|---|---|---|
| `/profile/<profile>/mcp/<route>` | 0.39.0 | what gojo writes; refused when `<profile>` is not the profile the gateway serves |
| `/mcp/<route>` | 0.37.0 | answers exactly as in 0.38: the route of whatever profile the gateway serves; not deprecated |
| `/<route>` | before 0.37.0 | deprecated: the gateway answers it with a `Deprecation: true` header |

The next registration pass (`gojo sync`, `gojo setup`, `gojo mcp up`,
`gojo mcp clients`, `gojo add-mcp`) moves every entry gojo wrote, in any of
these forms and for any profile, to the current profile's address in place.
Cursor and Claude Desktop first copy their file to `<file>.bak` as before,
and Codex's `config.toml` is copied to `config.toml.bak` before each such
change. Until then `gojo doctor` warns about the routes whose entries
use another form or another profile. A tracked `.mcp.json` and entries you
wrote yourself are left as they are.

While a gateway older than 0.39.0 is still running, `gojo mcp clients` and
the console's **Sync clients** keep writing `/mcp/<route>`, so the clients
keep working, and say "the running gateway predates profile URLs; clients
keep /mcp/<name> until gojo mcp up restarts it". The next `gojo mcp up`
restarts the gateway and moves them.

The profile in the address is the name the environment declares, exactly as
written. On macOS `Payoneer` and `payoneer` can name the same folder, but they
are different addresses; gojo always writes the declared name. A profile name
longer than 64 characters gets no profile address: its routes stay at
`/mcp/<route>`, and `gojo mcp up`, `gojo mcp clients` and `gojo doctor` warn
"profile name is longer than 64 characters; MCP clients use /mcp/<name>
instead of a profile address".

If your organization manages Claude Code with an allowlist of MCP server URLs,
Claude Code refuses an address the allowlist does not match. A pattern such as
`http://127.0.0.1:31*/*`, whose `*` matches one path segment, matches only the
`/<route>` form. Choose the form for Claude Code only:

```bash
export GOJO_MCP_CLAUDE_CODE_URLS=legacy   # or mcp; put it in your shell profile
gojo mcp restart                          # the console uses the gateway's environment
gojo mcp clients
```

| `GOJO_MCP_CLAUDE_CODE_URLS` | Claude Code entries |
|---|---|
| `profile` (default) | `/profile/<profile>/mcp/<route>` |
| `mcp` | `/mcp/<route>`, as in 0.37 and 0.38, for an allowlist that matches `/mcp/*` |
| `legacy` | the deprecated `/<route>`, for an allowlist that matches one path segment |

Every gojo run must see the variable: a run without it moves the entries back
to the profile form. The [console](reference/console.md) registers clients
with the environment the gateway started with, hence the restart. Cursor,
Claude Desktop and Codex always use the profile form; there is no setting for
them. Entries a profile's own `sync_clients` hook writes also get the profile
form and do not follow the variable. A route named `mcp`, `artifacts`, `manifest.json` or `profile` has no
`/<route>` address, so `legacy` gives it the profile form. Any other value of
the variable is an error.

## Claude Desktop organization policy

If the standard Desktop config indicates that your organization disabled local
MCPs, Gojo skips Desktop and reports the restriction. If the policy is applied
by the app but not present in the file, entries may be written but the app can
still refuse to load them. An administrator must enable local MCPs or provide
an approved managed deployment. Gojo does not change organization policy.

Registration writes route addresses and, while client auth is on (the
default), credentials for the gateway. Cursor (`headers`) and Desktop
(`mcp-remote` arguments) get the gateway Bearer token itself in the user-level
file, which gojo sets to mode 0600. Codex entries instead contain
`bearer_token_env_var = "GOJO_MCP_GATEWAY_TOKEN"`; neither the token nor a
literal Authorization header is written to TOML. Workspace Claude Code config
(`.mcp.json`) never receives the token: its entries carry a `headersHelper`
command that Claude Code runs when it connects. The command names a stable
PATH `gojo` (and `node`) when one resolves to the same installation, so a
Homebrew upgrade does not leave it pointing at a removed versioned path; on
Windows it keeps the gojo script path because its PATH holds `gojo.cmd`. If a
client cannot connect, check `gojo mcp status` and `gojo mcp check <name>` for
gateway, runtime, credential, and upstream problems. A successful gateway handshake
does not prove that a specific app has loaded its config or granted approval.

## Client authentication

The gateway requires client authentication by default: every request must
carry a Bearer token, the same per-install token used for shutdown, stored mode
0600 in `<state>/gateway/token`. The gateway is loopback by default; a
non-loopback `GOJO_MCP_HOST` needs `GOJO_MCP_ALLOW_REMOTE=1` and always forces
Bearer auth. `GOJO_MCP_REQUIRE_TOKEN=0` (or `false`, `no`) turns it off for a
loopback gateway; the next registration pass then removes the token from
Cursor and Desktop entries gojo wrote. Any other value than `1`, `true`, `yes`,
`0`, `false` or `no` is an error. Check the state with `gojo mcp status` (the
`auth:` line) or `gojo doctor`. A running gateway keeps the setting it started with: `gojo mcp status`
says so when it differs, and `gojo mcp restart` applies a change. With client
auth off the [console](reference/console.md) is off too: it needs a signed-in
browser.

How each client gets the token:

- **Claude Code**: `.mcp.json` entries carry a `headersHelper` command that
  runs gojo's internal `mcp token` command with `--header-json` and `--token-file` and the
  absolute path of the token file; Claude Code runs it when it connects and the token never lands in the
  file. The helper only reads an absolute-path, mode 0600 file you own. The
  generated command uses a stable PATH `gojo` and `node` when they resolve to
  the same installation (otherwise the absolute paths), so a Homebrew upgrade
  does not strand it; on Windows it keeps the gojo script path. If a generated
  helper names a script that no longer exists, `gojo doctor` warns and says to
  run `gojo mcp clients` or `gojo sync` to regenerate it.
- **Cursor and Claude Desktop**: gojo writes the token into the user-level
  entry (Cursor `headers`, Desktop `mcp-remote` arguments) and sets the file to
  mode 0600. The Desktop bridge (`mcp-remote`) is pinned to an exact version
  by gojo. Entries gojo wrote earlier without a token are upgraded in place
  (and downgraded when auth is off); the existing file is first copied to
  `<file>.bak`, which also holds the token; the same copy is made before
  `gojo mcp disable <route>` removes an entry. Entries you wrote yourself are
  kept and reported as conflicts.
- **Codex**: see below.
- **Any other client** must send an `Authorization: Bearer …` header itself or
  it will not connect.

The agent guard keeps agents away from the token: Read, Edit and Write on the
token file and Bash commands that name it are denied, and so is running the internal
`mcp token` command. If you suspect the token leaked, delete the token file, run `gojo
mcp restart`, then `gojo mcp clients` to rewrite the Cursor and Desktop
entries. `gojo doctor` warns when a `.mcp.json` carries a literal token.

For Codex, launch from a shell whose environment contains the same token; run
this yourself in your own terminal, not through an agent, because the agent
guard denies commands that name the token file. It loads the token without
printing it (adjust the state path if you set one explicitly):

```bash
export GOJO_MCP_GATEWAY_TOKEN="$(cat "${GOJO_STATE_DIR:-$HOME/.local/share/gojo}/gateway/token")"
codex
```

Codex uses native streamable HTTP, so it does not need the `mcp-remote` bridge.
Gojo preserves existing TOML settings and comments, appends missing
`[mcp_servers."<route>"]` tables, and leaves conflicting route definitions
untouched. When the address of a table gojo wrote changes, it replaces only
the value on that table's `url` line, keeping its quoting, indent and comment
and every other line (`enabled`, `startup_timeout_sec`, ...), after copying
the file to `config.toml.bak` with the same mode; if that copy fails, it
writes nothing. It does this only for a standalone table with exactly one
`url` line and when a re-read of the result shows no other change; a dotted
key, an inline table or a second `url` line makes the route a conflict that
is not touched. Direct Codex servers also appear in `gojo mcp move` discovery;
`bearer_token_env_var` and `env_http_headers` remain environment references
when moved into a catalog.

## Google Cloud authenticated routes

A route whose catalog entry sets `auth: "google-adc"` authenticates to its
HTTP upstream with Google Cloud Application Default Credentials. Such routes
need the `gcloud` CLI on this machine and Application Default Credentials
initialized once (`gcloud auth application-default login`); the gateway mints
the short-lived token itself and refreshes it, so no token is stored in
gojo's credential store or any client config. A missing or empty ADC token is
reported in the gateway log (`gojo mcp logs`).
