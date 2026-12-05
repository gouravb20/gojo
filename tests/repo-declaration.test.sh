#!/bin/bash
# gojo repo list|add|remove: declaring repositories without editing domain.json.
set -uo pipefail

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
R="$(dirname "$R")/$(basename "$R")"
trap 'rm -rf "$R"' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
mkdir -p "$R/home"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME

G() { node "$SOURCE/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }
jget() { node -e "const d=JSON.parse(require('fs').readFileSync('$1','utf8'));let v=d;for(const k of '$2'.split('.'))v=v?.[k];console.log(v===undefined?'':typeof v==='object'?JSON.stringify(v):v)"; }

SEED="$R/seed"; git init -qb main "$SEED"; echo hi > "$SEED/README.md"; git -C "$SEED" add . && git -C "$SEED" commit -qm init
BARE="$R/tools.git"; git clone -q --bare "$SEED" "$BARE"
W="$R/ws"; mkdir -p "$W/.gojo/profiles/p"
echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
echo '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"
echo '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
echo '{"schemaVersion":1,"profile":"p","teamName":"team1","repositories":{"root":"repos","submodules":false,"items":[]}}' > "$W/domain.json"

G repo add "$BARE" --ref main --workspace "$W" > "$R/a1.log" 2>&1 || { cat "$R/a1.log"; fail "repo add failed"; }
[[ $(jget "$W/domain.json" repositories.items.0.path) == repos/team1/tools && $(jget "$W/domain.json" repositories.items.0.repo) == "$BARE" && $(jget "$W/domain.json" repositories.items.0.ref) == main ]] && ok 'repo add derives <root>/<team>/<name> and records repo and ref' || { cat "$W/domain.json"; fail 'repo add entry'; }
grep -q 'gojo sync --update-lock' "$R/a1.log" && grep -q 'inventory-only' "$R/a1.log" && ok 'repo add points at sync and notes the inventory-only mode' || { cat "$R/a1.log"; fail 'repo add notes'; }
G repo add "$BARE" --workspace "$W" > /dev/null 2>&1 && fail 'duplicate accepted' || ok 'repo add refuses a duplicate path'
G repo add "$BARE" --path .gojo/x --workspace "$W" > /dev/null 2>&1 && fail 'reserved path accepted' || ok 'repo add refuses gojo reserved paths'
G repo add "$BARE" --path repos/team1 --workspace "$W" > /dev/null 2>&1 && fail 'overlap accepted' || ok 'repo add refuses a path containing a declared repository'
G repo add "ext::sh -c evil" --workspace "$W" > /dev/null 2>&1 && fail 'unsafe URL accepted' || ok 'repo add refuses an unsafe URL'
G repo add "$BARE" --path repos/team1/other --ref "bad..ref" --workspace "$W" > /dev/null 2>&1 && fail 'bad ref accepted' || ok 'repo add refuses an invalid ref'
G repo add "team1/more" --workspace "$W" > /dev/null 2>&1 && fail 'group/repo shorthand accepted without a base' || ok 'repo add needs a base for group/repo shorthand'
G repo list --workspace "$W" | grep -q '^repos/team1/tools ' && ok 'repo list prints declared repositories' || fail 'repo list'
G sync --workspace "$W" --update-lock --no-plugins --no-mcp > "$R/s1.log" 2>&1 || { cat "$R/s1.log"; fail 'sync after add failed'; }
lockget() { node -e "const r=JSON.parse(require('fs').readFileSync('$1','utf8')).repositories||{};console.log(r['$2']?.commit||'')"; }
[[ -f $W/repos/team1/tools/README.md && -n $(lockget "$W/domain.lock.json" repos/team1/tools) ]] && ok 'sync clones the declared repository and locks its commit' || fail 'clone/lock after add'
G repo remove team1/tools --workspace "$W" > "$R/r1.log" 2>&1 || { cat "$R/r1.log"; fail 'repo remove failed'; }
[[ $(jget "$W/domain.json" repositories.items) == "[]" ]] && grep -q 'left on disk' "$R/r1.log" && ok 'repo remove drops the declaration and keeps the clone' || { cat "$R/r1.log"; fail 'repo remove'; }
G sync --workspace "$W" --update-lock --no-plugins --no-mcp > "$R/s2.log" 2>&1 || { cat "$R/s2.log"; fail 'sync after remove failed'; }
[[ -z $(lockget "$W/domain.lock.json" repos/team1/tools) ]] && ok 'sync after remove drops the lock entry' || fail 'lock entry after remove'
mkdir -p "$W/repos/team1/tools" && echo change >> "$W/repos/team1/tools/README.md"
G repo remove tools --workspace "$W" > /dev/null 2>&1 && fail 'dirty clone removed without --force' || ok 'repo remove refuses a dirty clone'
G repo add "$BARE" --workspace "$W" > /dev/null 2>&1 && G repo remove team1/tools --force --workspace "$W" > /dev/null 2>&1 && ok 'repo remove --force removes a dirty clone declaration' || fail 'force remove'

echo "all $pass repo declaration tests passed"
