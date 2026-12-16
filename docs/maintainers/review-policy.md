# Second-reviewer policy

Four areas of gojo decide what runs on a member's machine and what an agent is
allowed to touch. A mistake in them is not a bug in a feature; it is a hole.
A change in these areas needs a **second reviewer** in addition to the usual
review.

## What counts as a second reviewer

- A maintainer who is not the author of the change and did not write any of
  its commits.
- A change written with an AI agent is authored by the person who asked for it.
  An agent's review is welcome and does not count as the second reviewer.
- The second reviewer reads the code and the tests, not only the description,
  and records that in the pull request ("second review: <name>, areas: trust").

## Covered areas

A pull request that changes any path below is in scope. List the areas touched
in the pull request description.

| Area | Paths |
|---|---|
| **Trust** | `src/trust.mjs`, `src/services/trust-gate.mjs`, `src/commands/trust.mjs`, every call that gates on trust (`gateWorkspaceTrust`, `assertWorkspaceStillTrusted`), the list of trust entry kinds, `tests/trust*.test.sh` |
| **Hooks and guards** | `src/hooks/`, `src/commands/hook.mjs`, `src/commands/hooks.mjs`, the hook decisions and the managed block in `src/agent.mjs`, `src/agent-files.mjs`, the main-clone guard in `src/worktrees/` and `gojo worktree guard`, any hooks shipped in the Claude Code plugin, `skills/` text that tells an agent what it may do |
| **Finish** | `src/commands/finish.mjs`, `src/tasks/finish-plan.mjs`, `src/tasks/finish-apply.mjs`, `src/tasks/pull-requests.mjs`, `src/tasks/finish-cleanup.mjs`, `src/tasks/record.mjs`, and worktree or branch removal in `src/worktrees/` (anything that pushes, opens a pull request, removes a worktree or deletes a branch) |
| **MCP** | `mcp/engine.py`, `src/mcp/`, `src/commands/mcp.mjs`, `src/commands/add-mcp.mjs`, `src/mcpb-sources.mjs`, `src/core/secrets.mjs`, client registration for Claude Code, Cursor, Claude Desktop and Codex, and anything that changes how credentials reach a child process |

Also treat as covered, because they are write paths outside the workspace:
`src/ssh.mjs`, `src/ssh/`, `src/core/tools.mjs`, `src/services/setup.mjs` and
`src/plugins/`, and any change that adds, moves or widens a write listed in
[SECURITY.md](../../SECURITY.md).

## What the second reviewer checks

**Trust**

- A new thing gojo runs or installs from shared content is in the trust list
  and in `gojo trust --show`. Editing it asks again.
- `-y` still does not grant trust, tool installs or SSH keys.
- Without a terminal the gate fails closed and nothing from the workspace ran.

**Hooks and guards**

- A hook error still denies Edit, Write, MultiEdit, NotebookEdit and Bash and
  never logs the hook input.
- A guard change is covered by a test that tries to get around it (a `cd`,
  `git -C`, a redirect, a symlink), not only the allowed case.
- Guard wording does not promise a sandbox. If the change makes a guard
  stronger or weaker, the README and SECURITY.md say exactly that.

**Finish**

- `--apply` still re-checks the plan, runs the declared tests before the first
  push, leaves everything unchanged when a test fails, never force-pushes,
  never merges and never removes a worktree. A rerun stays resumable and never
  opens a duplicate pull request, and edits to a description keep human text
  outside the managed markers. `--cleanup` removes only clean, fully pushed
  worktrees whose pull request is confirmed merged at the current commit (a
  squash merge is accepted only through that exact-commit confirmation).
- Anything unknown (a failed provider query, a missing tool) keeps the
  worktree and says why.
- Output that reaches a pull request or a log is masked for credentials.

**MCP**

- Credentials reach a child only through its declared variables and are never
  written to a client config, a log or a manifest.
- Client registration still adds without overwriting, and leaves unparseable,
  symlinked and tracked files alone.
- The loopback, Host and Origin checks, the body limit and the token handling
  are unchanged, or the change says why they are better.
- A default is changed only together with SECURITY.md in the same pull
  request.

## Evidence a pull request carries

- Tests: the suite or case that fails without the change.
- [SECURITY.md](../../SECURITY.md) and the [CHANGELOG](../../CHANGELOG.md)
  updated when a default, a write location or a guard changes.
- For a change to trust, hooks, finish or MCP behavior that members see: a line
  for the next [member note](release-train.md#member-note).

## Exceptions

- A fix for an exploited or actively dangerous problem may merge with one
  review. The second review follows within two working days and is recorded in
  the pull request; the release notes say it was an exception.
- A documentation-only change that does not alter a claim about these areas
  needs only the usual review.

## Enforcement

This policy is a rule for reviewers and authors today. The repository has no
`CODEOWNERS` file or branch-protection rule that enforces it, so the author
requests the second review explicitly and the release owner checks for it
during the [release checklist](release-train.md#release-owner-checklist).
Adding that enforcement is a decision for the maintainers; until it exists,
do not describe the policy as automated.
