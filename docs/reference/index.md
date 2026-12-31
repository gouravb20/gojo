# Reference index

Detailed reference for gojo, split by topic. The member quickstart is in the
[README](../../README.md); this index lists everything else.

## Overview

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
[operator runbook](../runbook.md) and [MCP client setup guide](../mcp-clients.md).

## Pages

| Page | What it covers |
|---|---|
| [install.md](install.md) | Install options, requirements, launch, a fresh Linux machine or container |
| [layout.md](layout.md) | Where workspaces go, the organization folder, what each folder in a workspace is for |
| [workspaces.md](workspaces.md) | `gojo new`, `gojo clone`, parallel clones, the workspace registry and how gojo picks a workspace |
| [ssh.md](ssh.md) | One SSH key per Git provider, `~/.ssh/config` pin blocks, host keys |
| [trust.md](trust.md) | The per-machine trust gate for shared workspace content |
| [domain.md](domain.md) | `domain.json` versus `gojo.json`, workspace layout, wiki and artifacts, what `gojo sync` does, local overrides |
| [context.md](context.md) | The shared context folder and the other layers, `gojo context`, the repository list, team skills |
| [docs.md](docs.md) | `gojo docs`: docs about a repository, written in a session and sent as one pull request |
| [artifacts.md](artifacts.md) | Generated pages: a local folder, one repository per organization, `gojo artifacts publish`, or a repository of the workspace's own |
| [follow.md](follow.md) | Main clones follow origin: when and how they are fast-forwarded, `pinned`, `gojo autoupdate`, the status line |
| [lock.md](lock.md) | `domain.lock.json`: what it records and how it changes |
| [worktrees.md](worktrees.md) | Workspace identity and branches, task worktrees, agent identity, declaring repositories |
| [profiles.md](profiles.md) | Profiles and environments, `gojo setup` checks and tools, mandatory APM plugins |
| [mcp.md](mcp.md) | The local MCP gateway, route addresses, artifacts, connector selection, per-client choices, hardening, MCP Bundles |
| [console.md](console.md) | The gateway's local web console: opening it, pages, what it can change, routes and API, sessions, limits, threats |
| [publish.md](publish.md) | Publishing a workspace as a Git superproject |
| [plugin.md](plugin.md) | The gojo Claude Code plugin: install, contents, standalone copies, duplicates, troubleshooting |
| [agents.md](agents.md) | The Claude Code plugin, skills, the managed `CLAUDE.md` section, hooks, commands for agents |
| [finish.md](finish.md) | `gojo finish`: plan, apply (tests, push, linked pull requests) and cleanup, per-repository `test` and `reviewers` |
| [diagnostics.md](diagnostics.md) | `--strict` / `GOJO_STRICT`, `gojo doctor --offline`, doctor JSON |
| [tasks.md](tasks.md) | The legacy `gojo task` tiers |
| [host-tools.md](host-tools.md) | Optional Orca and herdr integration |
| [ci.md](ci.md) | How tests run in CI, the example domain, current limits |

Related documents:

- [Command reference](../cli.md), generated from the CLI help.
- [Operator runbook](../runbook.md) and [getting started](../onboarding.md).
- [MCP client setup](../mcp-clients.md).
- [Deprecations](../deprecations.md).
- [Upgrading to 0.42](../upgrade-0.42.md).
- [SECURITY.md](../../SECURITY.md): threat model and every write gojo makes outside the workspace.
- Maintainer process: [release train](../maintainers/release-train.md),
  [1.0 criteria](../maintainers/one-point-oh.md),
  [second-reviewer policy](../maintainers/review-policy.md),
  [pilot measurement](../maintainers/pilot-measurement.md),
  [console UI build](../maintainers/console-ui.md).
