#!/bin/bash
# Worktrees, agent identity and listing for the top-level wiki/artifacts
# repositories, and for repositories whose Git data was absorbed into the
# workspace's .git/modules (what `git submodule add` produces).
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
mkdir -p "$R/home"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME GOJO_AGENT GOJO_NO_WRAP GOJO_HERDR HERDR_SESSION HERDR_SOCKET_PATH

G() { node "$SOURCE/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }

bare() { # bare <name> : a bare repository with one commit on main
  local seed="$R/$1-seed" remote="$R/$1.git"
  git init -qb main "$seed"; echo "$1" > "$seed/README.md"; git -C "$seed" add . && git -C "$seed" commit -qm init
  git clone -q --bare "$seed" "$remote"; echo "$remote"
}
ws() { # ws <name> <domain-extra-json>
  local d="$R/ws-$1"; mkdir -p "$d/.gojo/profiles/p"
  echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$d/.gojo/profiles/p/gojo.json"
  echo '{"servers":{}}' > "$d/.gojo/profiles/p/mcp-catalog.json"
  echo '{"plugins":[]}' > "$d/.gojo/profiles/p/plugins.json"
  echo "{\"schemaVersion\":1,\"profile\":\"p\",\"teamName\":\"team1\",\"repositories\":{\"root\":\"repos\"}${2:+,$2}}" > "$d/domain.json"
  git -C "$d" init -qb main && echo '# ws' > "$d/README.md" && git -C "$d" add README.md && git -C "$d" commit -qm init
  echo "$d"
}
S() { local d="$1"; shift; G sync --workspace "$d" --no-plugins --no-mcp "$@"; }

ART=$(bare portal); WIKI=$(bare wikirepo); CODE=$(bare tools)
W=$(ws a "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$ART\",\"ref\":\"main\"},\"wiki\":{\"path\":\"wiki\",\"repo\":\"$WIKI\",\"ref\":\"main\"}")
S "$W" > "$R/s.log" 2>&1 || { cat "$R/s.log"; fail 'sync failed'; }
[[ $(git -C "$W" ls-files --stage -- artifacts | cut -c1-6) == 160000 ]] && ok 'artifacts is registered as a workspace submodule' || fail 'artifacts not a submodule'

# 1. artifacts worktree, full and shorthand forms
G worktree create artifacts artifacts login-page --workspace "$W" > "$R/c1.log" 2>&1 || { cat "$R/c1.log"; fail 'create artifacts (full form)'; }
WT="$W/.worktrees/artifacts/artifacts/login-page"
[[ -f $WT/README.md && $(git -C "$WT" branch --show-current) == login-page ]] && ok 'worktree create artifacts <folder> <task> creates .worktrees/artifacts/<folder>/<task>' || { cat "$R/c1.log"; fail 'artifacts worktree path'; }
G worktree create artifacts kanban --workspace "$W" > "$R/c2.log" 2>&1 || { cat "$R/c2.log"; fail 'create artifacts (shorthand)'; }
[[ -f $W/.worktrees/artifacts/artifacts/kanban/README.md ]] && ok 'worktree create artifacts <task> is shorthand for the folder form' || fail 'shorthand path'
[[ $(G worktree path artifacts kanban --workspace "$W") == "$W/.worktrees/artifacts/artifacts/kanban" ]] && ok 'worktree path accepts the shorthand' || fail 'path shorthand'

# 2. identity and listing
AGENT=$(cd "$WT" && G worktree whoami --workspace "$W")
[[ $AGENT == artifacts/login-page ]] && ok "whoami in an artifacts worktree prints artifacts/login-page" || fail "whoami: $AGENT"
(cd "$W/artifacts" && G worktree whoami --workspace "$W" 2> /dev/null) | grep -qx 'artifacts/main' && ok 'whoami in the artifacts main clone names it' || fail 'whoami main'
G worktree list --workspace "$W" > "$R/l.log" 2>&1
grep -q '^artifacts/artifacts  (2 worktrees)$' "$R/l.log" && ok 'worktree list groups artifacts worktrees under artifacts/artifacts' || { cat "$R/l.log"; fail 'list artifacts'; }

# 3. the main clone is guarded like any other
# The guard takes raw Git args, so the workspace comes from the environment.
GOJO_WORKSPACE="$W" G worktree guard artifacts artifacts status > "$R/g1.log" 2>&1 && ok 'guard allows read-only git in the artifacts main clone' || { cat "$R/g1.log"; fail 'guard allow'; }
GOJO_WORKSPACE="$W" G worktree guard artifacts artifacts commit -m x > /dev/null 2>&1 && fail 'guard allowed commit' || ok 'guard denies writes in the artifacts main clone'

# 4. identity survives absorbed Git data (a submodule's .git directory under the workspace)
# Git cannot absorb a submodule that already has worktrees, so use the wiki submodule here.
[[ -d $W/wiki/.git ]] && git -C "$W" submodule absorbgitdirs wiki > "$R/absorb.log" 2>&1
[[ -f $W/wiki/.git ]] && ok 'precondition: wiki Git data is absorbed into .git/modules' || { cat "$R/absorb.log" 2>/dev/null; ls -ld "$W/wiki/.git"; fail 'absorb precondition'; }
G worktree create wiki wiki absorbed-task --workspace "$W" > "$R/c3.log" 2>&1 || { cat "$R/c3.log"; fail 'create in absorbed submodule'; }
AGENT=$(cd "$W/.worktrees/wiki/wiki/absorbed-task" && G worktree whoami --workspace "$W")
[[ $AGENT == wiki/absorbed-task ]] && ok 'whoami resolves in a worktree of an absorbed submodule' || fail "absorbed whoami: $AGENT"

# 5. the organization's repository groups do not block artifacts or wiki
echo '{"version":1,"repository_groups":["Team"]}' > "$W/.gojo/worktree-policy.json"
G worktree create artifacts policy-check --workspace "$W" > "$R/c4.log" 2>&1 && ok 'artifacts worktrees ignore the policy repository groups' || { cat "$R/c4.log"; fail 'policy groups'; }
G worktree create wiki notes --workspace "$W" > "$R/c5.log" 2>&1 && [[ -f $W/.worktrees/wiki/wiki/notes/README.md ]] || { cat "$R/c5.log"; fail 'wiki worktree'; }
ok 'a wiki repository gets worktrees under .worktrees/wiki/<folder>/<task>'
rm "$W/.gojo/worktree-policy.json"

# 6. declared repositories added with `repo add` (Git data absorbed by git submodule add) keep their identity
G repo add "$CODE" --ref main --path repos/team1/tools --workspace "$W" > "$R/r.log" 2>&1 || { cat "$R/r.log"; fail 'repo add failed'; }
S "$W" --update-lock > "$R/s2.log" 2>&1 || { cat "$R/s2.log"; fail 'sync after repo add failed'; }
G worktree create team1 tools fix-bug --workspace "$W" > "$R/c6.log" 2>&1 || { cat "$R/c6.log"; fail 'create in repo-add repo'; }
AGENT=$(cd "$W/.worktrees/team1/tools/fix-bug" && G worktree whoami --workspace "$W")
[[ $AGENT == tools/fix-bug ]] && ok 'a repository added with repo add keeps tools/<task> identity' || fail "repo add identity: $AGENT"
G worktree list --workspace "$W" > "$R/l2.log" 2>&1
grep -q '^team1/tools  (1 worktree)$' "$R/l2.log" && grep -q '^artifacts/artifacts  (3 worktrees)$' "$R/l2.log" && ok 'worktree list shows declared and top-level repositories together' || { cat "$R/l2.log"; fail 'combined list'; }

# 7. nothing configured, nothing to open
W2=$(ws b)
S "$W2" > /dev/null 2>&1
G worktree create artifacts task --workspace "$W2" > /dev/null 2>&1 && fail 'unconfigured artifacts accepted' || ok 'artifacts without a repository has no worktree support'

echo "all $pass artifacts worktree tests passed"
