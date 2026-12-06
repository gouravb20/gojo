#!/bin/bash
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
status=0
for suite in release-version new-workspace trust trust-cli experimental workspace-branches worktree-lifecycle mcpb-sources repo-update workspaces-registry mcp-clients setup-optional-tools herdr git-state superproject publish-json security ssh wiki-artifacts agent-identity artifacts-worktrees repo-declaration submodule-default tasks agent-skills engine; do
  echo "== $suite"
  bash "./$suite.test.sh" || status=1
done
exit "$status"
