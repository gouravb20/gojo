# Set up MCPs in Claude Code, Claude Desktop, Cursor, and Codex

Gojo registers the MCP names in your workspace’s `domain.json` (`mcp.servers`)
with each client. All clients point to the same loopback gateway. You enter
route credentials once; Gojo does not put them in the client files. With
optional gateway client auth enabled, user-level Cursor and Desktop entries
carry the gateway Bearer token, while Codex carries only an environment
variable name — see below.

## Register and verify

From your workspace, with that workspace selected in `gojo workspaces list`:

```bash
gojo mcp clients          # write client entries; does not start the gateway
gojo mcp bundle sync      # fetch pinned bundles if the environment declares Git sources
gojo mcp up               # start the local gateway when you intend to use it
gojo mcp check            # verify initialize handshakes for the declared routes
```

If the shell sets `GOJO_WORKSPACE`, it takes precedence over the selected
workspace. To target one workspace without changing the default, run
`gojo mcp clients --workspace /path/to/workspace`.

`gojo clone`, `gojo new` and `gojo init` (first run), `gojo setup` and
`gojo mcp use` offer to enter the selected routes' missing credentials right
after the route choice, one hidden prompt per variable. A blank answer skips
that variable, nothing is echoed, and entered values go to the mode-0600
store. Without a terminal, or with `--yes`, nothing is prompted and the
report names `gojo add-mcp <name>` for each missing credential. When some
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
- **`gojo mcp status` is the read-only check.** `gojo mcp clients` (re)writes
  the client registrations; it is not a status command and takes no arguments —
  `gojo mcp clients status` is rejected with a pointer at `gojo mcp status`.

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
entries; delete those by hand if you want them gone. Interactive `gojo init`
on a workspace that declares MCP routes asks which connectors to enable
(default: all) before the first sync; non-interactive flows keep the shared
selection. `gojo new` never prompts — its scaffold declares no routes.

## Client config locations

| Client | Where Gojo adds entries | Gateway path |
|---|---|---|
| Claude Code | `<workspace>/.mcp.json` (locally Git-ignored) | `/<route>` via HTTP |
| Cursor | `~/.cursor/mcp.json` (user-wide) | `/mcp/<route>` via HTTP |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS; `%APPDATA%\Claude\claude_desktop_config.json` on Windows | `/mcp/<route>` through the `mcp-remote` stdio bridge |
| Codex | `${CODEX_HOME:-~/.codex}/config.toml` (user-wide) | `/mcp/<route>` via streamable HTTP |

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
older user-wide entries. The clients share one gateway; entries left by another
workspace are usable only if the current gateway profile serves those routes.

## Claude Desktop organization policy

If the standard Desktop config indicates that your organization disabled local
MCPs, Gojo skips Desktop and reports the restriction. If the policy is applied
by the app but not present in the file, entries may be written but the app can
still refuse to load them. An administrator must enable local MCPs or provide
an approved managed deployment. Gojo does not change organization policy.

Registration writes route addresses, and — only when
`GOJO_MCP_REQUIRE_TOKEN=1` is enabled — the gateway Bearer token into
user-level Cursor (`headers`) and Desktop (`mcp-remote` arguments) entries.
Codex entries instead contain `bearer_token_env_var =
"GOJO_MCP_GATEWAY_TOKEN"`; neither the token nor a literal Authorization
header is written to TOML. Workspace Claude Code config never receives the
token. If a client cannot
connect, check `gojo mcp status` and `gojo mcp check <name>` for gateway,
runtime, credential, and upstream problems. A successful gateway handshake
does not prove that a specific app has loaded its config or granted approval.

## Optional client authentication

The gateway requires no client authentication by default (loopback by
default; a non-loopback `GOJO_MCP_HOST` needs `GOJO_MCP_ALLOW_REMOTE=1` and
forces Bearer auth). Setting `GOJO_MCP_REQUIRE_TOKEN=1` makes it require a
Bearer token — the same per-install token used for shutdown, stored mode 0600
in `<state>/gateway/token` — on every request. When enabled, gojo writes that
token into the user-level Cursor and Desktop entries it manages; other
clients must send an `Authorization: Bearer …` header themselves or they will
no longer connect. The Desktop bridge (`mcp-remote`) is pinned to an exact
version by gojo.

For Codex, launch from a shell whose environment contains the same token. This
loads it without printing it (adjust the state path if you set one explicitly):

```bash
export GOJO_MCP_GATEWAY_TOKEN="$(cat "${GOJO_STATE_DIR:-$HOME/.local/share/gojo}/gateway/token")"
codex
```

Codex uses native streamable HTTP, so it does not need the `mcp-remote` bridge.
Gojo preserves existing TOML settings and comments, appends missing
`[mcp_servers."<route>"]` tables, and leaves conflicting route definitions
untouched. Direct Codex servers also appear in `gojo mcp move` discovery;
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
