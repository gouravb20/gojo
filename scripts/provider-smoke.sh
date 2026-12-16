#!/bin/bash
# Real-provider smoke test for the start -> finish loop. It MUTATES a sandbox
# repository: it pushes a throwaway branch, opens a draft pull request, closes
# (GitHub) or abandons (Azure DevOps) it and deletes the branch again.
#
# Run it only against a disposable repository that exists for this purpose,
# normally from .github/workflows/provider-smoke.yml (manual dispatch, protected
# environment). It refuses to start unless GOJO_SMOKE_CONFIRM=mutate-sandbox.
#
#   GOJO_SMOKE_PROVIDER  github | azure-devops
#   GOJO_SMOKE_REPO      clone URL of the sandbox repository
#   GOJO_SMOKE_BASE      base branch (default main)
#   GOJO_SMOKE_CONFIRM   must be exactly "mutate-sandbox"
#   GOJO_SMOKE_RUN_ID    unique suffix (default: timestamp + PID)
#
# Credentials come from the provider CLIs themselves (GH_TOKEN for gh,
# AZURE_DEVOPS_EXT_PAT for az devops); this script never reads or prints them.
#
# What it proves, in order:
#   1. finish --apply --draft pushes and opens exactly one draft PR;
#   2. a second finish --apply is a no-op that reuses that PR (resumable);
#   3. after the PR is closed/abandoned, the read-only planner still finds it
#      (GitHub --state all / Azure DevOps --status all) and proposes no new PR.
set -euo pipefail

die() { echo "provider-smoke: $*" >&2; exit 1; }
step() { echo "== $*"; }

[[ "${GOJO_SMOKE_CONFIRM:-}" == mutate-sandbox ]] \
  || die 'refusing to run: set GOJO_SMOKE_CONFIRM=mutate-sandbox to confirm the target is a disposable sandbox repository'
PROVIDER=${GOJO_SMOKE_PROVIDER:-}
case "$PROVIDER" in github|azure-devops) ;; *) die 'GOJO_SMOKE_PROVIDER must be github or azure-devops' ;; esac
REPO_URL=${GOJO_SMOKE_REPO:-}
[[ -n "$REPO_URL" ]] || die 'GOJO_SMOKE_REPO is required'
BASE=${GOJO_SMOKE_BASE:-main}
RUN_ID=${GOJO_SMOKE_RUN_ID:-$(date -u +%Y%m%d%H%M%S)-$$}
[[ "$RUN_ID" =~ ^[A-Za-z0-9-]+$ ]] || die 'GOJO_SMOKE_RUN_ID may contain only letters, digits and dashes'
case "$PROVIDER" in
  github) command -v gh >/dev/null || die 'gh is required' ;;
  azure-devops) command -v az >/dev/null || die 'az (with the azure-devops extension) is required' ;;
esac
command -v gojo >/dev/null || die 'gojo is required on PATH'
command -v node >/dev/null || die 'node is required'

T=$(mktemp -d "${TMPDIR:-/tmp}/gojo-provider-smoke.XXXXXX")
export GOJO_STATE_DIR="$T/state" GOJO_CONFIG_HOME="$T/config" GOJO_WORKSPACE_HOME="$T/workspaces"
export GOJO_SECRETS_FILE="$T/secrets.json" GOJO_MCP_SYNC_CLIENTS=0
unset GOJO_WORKSPACE GOJO_PROFILE
WS="$T/ws"
TASK="SMOKE-$RUN_ID"
NAME=$(basename "${REPO_URL%.git}")
[[ "$NAME" =~ ^[A-Za-z0-9._-]+$ ]] || die "cannot derive a repository name from GOJO_SMOKE_REPO"
REF="smoke/$NAME"
PR_ID=''
BRANCH=''
PROVIDER_JSON=''

json() { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=new Function("j","return ("+process.argv[2]+")")(j);process.stdout.write(v===undefined||v===null?"":typeof v==="string"?v:JSON.stringify(v))' "$1" "$2"; }

close_pr() {
  [[ -n "$PR_ID" ]] || return 0
  case "$PROVIDER" in
    github)
      local repo; repo=$(json "$PROVIDER_JSON" 'j.repository')
      gh pr close "$PR_ID" --repo "$repo" --delete-branch >/dev/null 2>&1 || gh pr close "$PR_ID" --repo "$repo" >/dev/null 2>&1 || true
      ;;
    azure-devops)
      local org project repo
      org=$(json "$PROVIDER_JSON" 'j.org'); project=$(json "$PROVIDER_JSON" 'j.project'); repo=$(json "$PROVIDER_JSON" 'j.repository')
      az repos pr update --id "$PR_ID" --status abandoned --org "https://dev.azure.com/$org" --output none >/dev/null 2>&1 || true
      if [[ -n "$BRANCH" ]]; then
        local sha
        sha=$(az repos ref list --repository "$repo" --project "$project" --org "https://dev.azure.com/$org" --filter "heads/$BRANCH" --query '[0].objectId' --output tsv 2>/dev/null || true)
        [[ -n "$sha" ]] && az repos ref delete --name "heads/$BRANCH" --object-id "$sha" --repository "$repo" --project "$project" --org "https://dev.azure.com/$org" --output none >/dev/null 2>&1 || true
      fi
      ;;
  esac
}
cleanup() {
  local rc=$?
  close_pr
  [[ "${KEEP:-}" == 1 ]] || rm -rf "$T"
  exit "$rc"
}
trap cleanup EXIT

step "workspace in $WS"
gojo new smoke --path "$WS" --team smoke --user ci --no-plugins --no-mcp --yes >/dev/null
cd "$WS"
gojo repo add "$REPO_URL" --ref "$BASE" --group smoke >/dev/null
gojo sync --update-lock --no-plugins --no-mcp >/dev/null

step "start $TASK in $REF"
gojo start "$TASK" --repos "$REF" -m "gojo provider smoke $RUN_ID" --json > "$T/start.json"
TREE=$(json "$T/start.json" '(j.repos.find((r) => r.ref === "'"$REF"'") || {}).path')
[[ -n "$TREE" ]] || die 'start did not report the task worktree'
[[ "$TREE" = /* ]] || TREE="$WS/$TREE"
mkdir -p "$TREE/.gojo-smoke"
printf 'provider smoke %s\n' "$RUN_ID" > "$TREE/.gojo-smoke/$RUN_ID.txt"
git -C "$TREE" add .gojo-smoke
git -C "$TREE" -c user.name='gojo smoke' -c user.email='smoke@example.invalid' commit -qm "gojo provider smoke $RUN_ID"

step 'finish --apply --draft (first run)'
gojo finish "$TASK" --apply --draft --json > "$T/apply1.json"
PR_ID=$(json "$T/apply1.json" 'j.pullRequests.length===1?String(j.pullRequests[0].id):""')
[[ -n "$PR_ID" ]] || { cat "$T/apply1.json" >&2; die 'first apply did not open exactly one pull request'; }
[[ $(json "$T/apply1.json" 'String(j.pullRequests[0].draft)') == true ]] || die 'the --draft pull request is not a draft'
gojo finish "$TASK" --json > "$T/plan1.json" || true
PROVIDER_JSON="$T/provider.json"
json "$T/plan1.json" 'j.repositories[0].provider' > "$PROVIDER_JSON"
BRANCH=$(json "$T/plan1.json" 'j.task.branch')
[[ $(json "$T/plan1.json" 'j.repositories[0].pr&&String(j.repositories[0].pr.id)') == "$PR_ID" ]] \
  || { cat "$T/plan1.json" >&2; die 'planner did not find the open pull request'; }

step 'finish --apply --draft (second run is a resumable no-op)'
gojo finish "$TASK" --apply --draft --json > "$T/apply2.json"
[[ $(json "$T/apply2.json" 'String(j.pullRequests.length)') == 0 ]] || { cat "$T/apply2.json" >&2; die 'second apply opened another pull request'; }

step "close pull request $PR_ID"
close_pr
CLOSED=$PR_ID
PR_ID=''

step 'planner after close finds the terminal pull request'
gojo finish "$TASK" --json > "$T/plan2.json" || true
[[ $(json "$T/plan2.json" 'j.repositories[0].pr&&String(j.repositories[0].pr.id)') == "$CLOSED" ]] \
  || { cat "$T/plan2.json" >&2; die 'planner lost the closed/abandoned pull request (provider lookup must include terminal PRs)'; }
[[ $(json "$T/plan2.json" 'j.repositories[0].pr.state') == closed ]] || die 'closed pull request is not reported as closed'
[[ $(json "$T/plan2.json" 'String(j.actions.some(a=>a.type==="create-pr"))') == false ]] \
  || die 'planner proposes a duplicate pull request after the PR was closed at this HEAD'

echo "provider-smoke: PASS ($PROVIDER, run $RUN_ID)"
