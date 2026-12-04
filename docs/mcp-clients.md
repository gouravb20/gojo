# Set up MCPs in Claude Code, Claude Desktop, and Cursor

Gojo registers the MCP names in your workspace’s `domain.json` (`mcp.servers`)
with each client. All clients point to the same loopback gateway. You enter
route credentials once; Gojo does not put them in the client files. (One
exception: with optional gateway client auth enabled, user-level Cursor and
Desktop entries carry the gateway Bearer token — see below.)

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
`GOJO_WORKSPACE=/path/to/workspace gojo mcp clients`.

`gojo configure` also registers clients without starting the gateway. To add
another route and enter its credentials without starting the gateway, use
`gojo add-mcp <name> --no-start`. Run `gojo sync --update-lock` after changing
shared route declarations. `gojo mcp up` runs client registration even
when the gateway was already running. Set `GOJO_MCP_SYNC_CLIENTS=0` to opt out
of client config changes, or use `gojo configure --no-mcp` for that invocation.

## Client config locations

| Client | Where Gojo adds entries | Gateway path |
|---|---|---|
| Claude Code | `<workspace>/.mcp.json` (locally Git-ignored) | `/<route>` via HTTP |
| Cursor | `~/.cursor/mcp.json` (user-wide) | `/mcp/<route>` via HTTP |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS; `%APPDATA%\Claude\claude_desktop_config.json` on Windows | `/mcp/<route>` through the `mcp-remote` stdio bridge |

On Linux the Desktop config path, for compatible clients, is under
`${XDG_CONFIG_HOME:-$HOME/.config}/Claude/`. Claude Desktop must be able to run
`npx` to launch the bridge. Reopen the Claude Code workspace and reload Cursor
or restart Claude Desktop if the clients do not pick up the entries.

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
Workspace Claude Code config never receives the token. If a client cannot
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
