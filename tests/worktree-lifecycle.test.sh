#!/bin/bash
set -uo pipefail

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
R="$(dirname "$R")/$(basename "$R")" # normalize TMPDIR trailing slash
trap 'rm -rf "$R"' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home"
WS=$R/ws; mkdir -p "$WS/.gojo" "$WS/repos/group"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$WS"
unset GOJO_PROFILE GOJO_CONFIG_HOME
OS_NAME=$(node -p "process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'")

G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }
SEED=$R/seed; mkdir "$SEED"; git -C "$SEED" init -qb main
printf 'one\n' > "$SEED/file.txt"; commit "$SEED" initial
for b in develop master release; do git -C "$SEED" checkout -qb "$b" main; echo "$b" > "$SEED/$b.txt"; commit "$SEED" "$b"; done
git -C "$SEED" checkout -q develop
REMOTE=$R/remote.git; git clone -q --bare "$SEED" "$REMOTE"
for repo in code code-infra special; do git clone -q "$REMOTE" "$WS/repos/group/$repo"; done
python3 -I - "$WS" <<'PY'
import json,sys,os
ws=sys.argv[1]
d=json.load(open(os.environ['SOURCE']+'/domain.example.json')); d['profile']='base'; d['mcp']={'enabled':False,'servers':[]}
json.dump(d,open(ws+'/domain.json','w'),indent=2)
p={
 'version':1,'repository_groups':['group'],'master_first_patterns':['*infra*'],
 'development_branch_priority':['develop','master'],'master_branch_priority':['master','develop'],
 'base_branch_overrides':{'group/special':'release'},'task_directory':'dash','context_root':'.gojo/context/active'
}
json.dump(p,open(ws+'/.gojo/worktree-policy.json','w'),indent=2)
PY
G worktree create group code agent/claude/123-demo > "$R/create.log" 2>&1 || { cat "$R/create.log"; fail 'policy create failed'; }
DEST="$WS/.worktrees/group/code/agent-claude-123-demo"
[[ -d "$DEST/.git" || -f "$DEST/.git" ]] && ok 'policy creation uses dashed task directory' || fail 'destination'
[[ "$(git -C "$DEST" branch --show-current)" == agent/claude/123-demo ]] && ok 'full task branch name retained' || fail 'branch'
[[ "$(git -C "$DEST" rev-parse HEAD)" == "$(git -C "$SEED" rev-parse develop)" ]] && ok 'development repository uses origin/develop' || fail 'develop base'
MAIN_HEAD=$(git -C "$WS/repos/group/code" rev-parse HEAD)
MARKERS=$(find "$WS/repos/group/code/.git/gojo-worktrees" -name '*.json' | wc -l | tr -d ' ')
[[ "$MARKERS" == 1 ]] && grep -q '"created_by": "gojo"' "$WS/repos/group/code/.git/gojo-worktrees/"*.json && ok 'ownership marker recorded in main clone Git metadata' || fail 'marker'
[[ -f "$WS/.gojo/context/active/group/code/agent-claude-123-demo/README.md" ]] && ok 'active context created with task notes' || fail 'context'
[[ "$(G worktree path group code agent/claude/123-demo)" == "$DEST" ]] && ok 'worktree path uses the same policy mapping' || fail 'path'
[[ "$(G worktree context-path group code agent/claude/123-demo)" == "$WS/.gojo/context/active/group/code/agent-claude-123-demo" ]] && ok 'context-path resolves identically' || fail 'context-path'
# Advance develop after cloning: creation must fetch, not use stale origin/develop.
git -C "$SEED" checkout -q develop; echo fresh > "$SEED/fresh.txt"; commit "$SEED" fresh; git -C "$SEED" push -q "$REMOTE" develop
FRESH=$(git -C "$SEED" rev-parse develop)
G worktree create group code agent/claude/124-fresh >/dev/null 2>&1
FRESH_DEST="$WS/.worktrees/group/code/agent-claude-124-fresh"
[[ "$(git -C "$FRESH_DEST" rev-parse HEAD)" == "$FRESH" ]] && ok 'creation fetches and cuts from fresh origin/develop' || fail 'fresh fetch'
[[ "$(git -C "$WS/repos/group/code" rev-parse HEAD)" == "$MAIN_HEAD" ]] && ok 'fetch does not move the main clone HEAD' || fail 'main clone moved'
G worktree create group code-infra agent/claude/125-infra >/dev/null 2>&1
[[ "$(git -C "$WS/.worktrees/group/code-infra/agent-claude-125-infra" rev-parse HEAD)" == "$(git -C "$SEED" rev-parse master)" ]] && ok 'master-first pattern selects origin/master' || fail 'master first'
G worktree create group special agent/claude/126-release >/dev/null 2>&1
[[ "$(git -C "$WS/.worktrees/group/special/agent-claude-126-release" rev-parse HEAD)" == "$(git -C "$SEED" rev-parse release)" ]] && ok 'per-repository override selects its configured base' || fail 'override'
if G worktree create group code agent/claude/123-demo > "$R/existing.log" 2>&1; then fail 'existing branch reused'; fi
grep -q 'already exists' "$R/existing.log" && ok 'existing task/branch is never reused silently' || fail 'existing branch refusal'
mkdir -p "$WS/repos/other/code"; git clone -q "$REMOTE" "$WS/repos/other/code"
if G worktree create other code agent/claude/127-group > "$R/group.log" 2>&1; then fail 'disallowed group accepted'; fi
grep -q 'group is not allowed' "$R/group.log" && ok 'repository group policy is enforced' || fail 'group guard'
# A local-only repository needs an explicit base; it is never silently based on HEAD otherwise.
LOCAL=$R/local; git init -qb main "$LOCAL"; echo local > "$LOCAL/a"; commit "$LOCAL" local
mkdir -p "$WS/repos/group"; cp -R "$LOCAL" "$WS/repos/group/local"
if G worktree create group local agent/claude/128-no-base > "$R/nobase.log" 2>&1; then fail 'missing origin accepted without base'; fi
grep -q 'no origin remote' "$R/nobase.log" && ok 'local-only source requires an explicit base' || fail 'no origin guard'
G worktree create group local agent/claude/129-local --base HEAD >/dev/null 2>&1
[[ "$(git -C "$WS/.worktrees/group/local/agent-claude-129-local" rev-parse HEAD)" == "$(git -C "$LOCAL" rev-parse HEAD)" ]] && ok 'explicit base supports local-only repositories' || fail 'explicit base'
# Direct module guard: the workspace itself can never be a source.
node --input-type=module - "$B/src/worktrees/lifecycle.mjs" "$WS" <<'JSEOF'
const { createLifecycleWorktree } = await import(process.argv[2]);
const ws = process.argv[3];
let refused = false;
try {
  createLifecycleWorktree({ ws, source: ws, sourceGitDir: ws + '/.git', group: 'group', repoName: 'x', branch: 'agent/claude/self', destination: ws + '/.worktrees/x', baseOverride: 'HEAD', lockedCommit: '', policy: { repositoryGroups: [], contextRoot: '.gojo/context/active', taskDirectory: 'dash' } });
} catch (e) { refused = /refusing to use the workspace/.test(e.message); }
if (!refused) throw new Error('workspace source was not refused');
JSEOF
ok 'workspace itself is rejected as a worktree source'
grep -q '^/.gojo/context/active/$' "$WS/.gitignore" && ok 'active context is excluded from Git' || fail 'context ignore'
G worktree guard group code status >/dev/null 2>&1 && ok 'guard allows read-only Git inspection in a main clone' || fail 'read-only guard'
G worktree guard group code fetch origin --prune >/dev/null 2>&1 && ok 'guard allows exactly fetch origin --prune' || fail 'fetch guard'
if G worktree guard group code checkout develop > "$R/guard-checkout.log" 2>&1; then fail 'guard allowed checkout in main clone'; fi
grep -q 'main clone is read-only' "$R/guard-checkout.log" && ok 'guard denies checkout in a main clone' || fail 'checkout guard'
if G worktree guard group code fetch origin > "$R/guard-fetch.log" 2>&1; then fail 'guard allowed non-prune fetch'; fi
grep -q 'main clone is read-only' "$R/guard-fetch.log" && ok 'guard denies every other fetch form' || fail 'fetch form guard'
if G worktree guard group code commit -m no > "$R/guard-commit.log" 2>&1; then fail 'guard allowed commit in main clone'; fi
grep -q 'use a task worktree' "$R/guard-commit.log" && ok 'guard directs writes to a task worktree' || fail 'commit guard'
echo "PASS: $pass worktree lifecycle tests"
