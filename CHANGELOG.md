# Changelog

## Unreleased

### Added
- `gojo herdr sync|open` and `gojo worktree create --herdr`: one herdr space
  per declared repository and one tab per Gojo-owned task worktree. Gojo reuses
  only the herdr objects it created, reports `needs-attention` without changes,
  and never starts herdr or runs commands in panes.
- `gojo publish`: publish a workspace as a Git superproject with declared
  repositories as gitlinks pinned to `domain.lock.json`. Dry run by default;
  `--apply` and `--push` are opt-in.
- Example domain in `domains/example`.
- GitHub Actions test workflow.

### Changed
- `gojo configure` no longer probes or prompts for Orca or herdr. Install them
  explicitly with `gojo orca install` / `gojo herdr`.
- README now leads with the problem it solves.

## 0.6.0

### Added
- Workspace MCP sync to Claude Code, Claude Desktop and Cursor (`gojo mcp clients`).
- `username` in machine settings; `--user` and an interactive prompt.
- `docs/mcp-clients.md`; `docs/runbook.md` replaces the root runbook.

## 0.5.0 and earlier

See the git history.
