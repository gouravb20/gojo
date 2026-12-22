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
| `http://127.0.0.1:<port>/<name>`, the MCP gateway's single-segment route address (deprecated as of 0.37.0, kept as an alias) | `http://127.0.0.1:<port>/mcp/<name>` | not set |

The `/<name>` routes are deprecated as of 0.37.0 and kept as aliases: the old
address keeps serving the same route. It is an HTTP address, not a
command, so there is no stderr warning. Instead every answer on it carries
`Deprecation: true` and `Link: <http://127.0.0.1:<port>/mcp/<name>>;
rel="successor-version"`, and the gateway log gets one INFO line per route the
first time a client uses it. A route named `mcp`, `artifacts` or
`manifest.json` has no single-segment address at all.

gojo itself moves to the new address: every client registration pass rewrites
the Claude Code `.mcp.json` entries gojo wrote, and Cursor, Claude Desktop and
Codex already used `/mcp/<name>`. `gojo doctor` warns when a route Claude Code keeps
has its `.mcp.json` entry still at `/<name>`. Clients you configured by hand need their URL changed.

`GOJO_MCP_CLAUDE_CODE_URLS=legacy` keeps Claude Code on the old address for a
managed allowlist that only matches one path segment (see
[MCP client setup](mcp-clients.md#the-mcproute-address-and-claude-code)).
