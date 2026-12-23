# Deprecations and removals

## Policy

gojo is pre-1.0: until 1.0, a minor release may rename or remove a command,
flag or config key without a deprecation period; the
[CHANGELOG](../CHANGELOG.md) lists it under **Breaking** or **Removed**. The
[1.0 criteria](maintainers/one-point-oh.md) say what freezes at 1.0. From 1.0 on:

- A command, flag or config key is deprecated for at least one minor release
  before it is removed.
- While deprecated it keeps working and prints one warning to stderr naming
  its replacement.
- The [CHANGELOG](../CHANGELOG.md) lists it under **Deprecated** in the release
  that deprecates it, and under **Removed** in the release that drops it.
- Experimental commands (the Experimental group of `gojo --help`) may change
  or go without this notice.

A removal target below is the release the maintainers plan to remove the item
in. It is not a promise before 1.0: the CHANGELOG entry of the release that
actually removes it is authoritative.

## Planned removals

| Item | Replacement | Target |
|---|---|---|
| The legacy `gojo task` command, its four tiers (`user`, `mine`, `workspace`, `repo`) and the `tasks` repository setting | `gojo start` to begin a task and `gojo finish` to ship it | removed in 0.40.0 |

Until 0.40.0, `gojo task` keeps working. It is labelled legacy in `gojo task
--help` and `gojo help --all` and sits in the Experimental group. `gojo finish`
does not accept legacy task IDs, and `gojo status` reports legacy tasks
separately from `gojo start` tasks. The CLI does not print a runtime
deprecation warning for `gojo task` yet. Migrate any open legacy task by
finishing it with `gojo task done <id> --cleanup`, then start new work with
`gojo start`. See [legacy tasks](reference/tasks.md).

## Deprecated now

Deprecated now, and removed no later than 1.0: `gojo init <url>` (since 0.13.0; use `gojo clone <url>`),
`GOJO_PROFILE` (since 0.16.1; use `gojo profile use` or `gojo settings set
defaultProfile`), `gojo clone --home` (since 0.17.0; the gojo home is the default),
`gojo setup --git-ssh` with the `GOJO_GIT_SSH` and `AGENT_WORKSPACE_GIT_SSH`
settings (since 0.16.1; use `gojo clone <url>`) and the `experimental` block
in `domain.json` (ignored; remove it).

### The single-segment gateway address `/<name>`

| Item | Replacement | Target |
|---|---|---|
| `http://127.0.0.1:<port>/<name>`, the MCP gateway's single-segment route address (deprecated as of 0.37.0, kept as an alias) | `http://127.0.0.1:<port>/profile/<profile>/mcp/<name>` (since 0.39.0) | not set |

The `/<name>` routes are deprecated as of 0.37.0 and kept as aliases: the old
address keeps serving the same route. It is an HTTP address, not a
command, so there is no stderr warning. Instead every answer on it carries
`Deprecation: true` and `Link: <http://127.0.0.1:<port>/profile/<profile>/mcp/<name>>;
rel="successor-version"` (the `/mcp/<name>` form while the gateway serves no
profile), and the gateway log gets one INFO line per route the first time a
client uses it. A route named `mcp`, `artifacts`, `manifest.json` or `profile`
has no single-segment address at all.

`/mcp/<name>`, the address gojo wrote from 0.37.0 to 0.38, is not deprecated:
it answers exactly as before and reaches the route of whatever profile the
gateway serves. gojo itself moves to the profile address: every client
registration pass rewrites the entries gojo wrote in Claude Code, Cursor,
Claude Desktop and Codex. `gojo doctor` warns when an entry gojo keeps uses
another form or another profile. Clients you configured by hand need their
URL changed.

`GOJO_MCP_CLAUDE_CODE_URLS` keeps Claude Code on an older address for a
managed allowlist: `mcp` for `/mcp/<name>`, `legacy` for `/<name>` (see
[MCP client setup](mcp-clients.md#route-addresses-and-claude-code)).
