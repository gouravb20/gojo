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
G repo add "$BARE" --ref main --workspace "$W" > /dev/null 2>&1 && G repo remove team1/tools --force --workspace "$W" > /dev/null 2>&1 && ok 'repo remove --force removes a dirty clone declaration' || fail 'force remove'

# Path from the URL: Azure DevOps organization is ignored, the project is the group directory.
declared_path() { jget "$W/domain.json" "repositories.items.$1.path"; }
W2="$R/ws2"; cp -R "$W" "$W2"; node -e "const f='$W2/domain.json',d=JSON.parse(require('fs').readFileSync(f));d.repositories.items=[];require('fs').writeFileSync(f,JSON.stringify(d))"
WS_SAVE=$W; W=$W2
G repo add git@ssh.dev.azure.com:v3/Acme/Platform/hub-service --ref develop --workspace "$W" > /dev/null 2>&1
[[ $(declared_path 0) == repos/Platform/hub-service ]] && ok 'ADO scp-style SSH URL: path is <root>/<project>/<repo>, organization ignored' || { cat "$W/domain.json"; fail 'ado ssh path'; }
G repo add https://acme@dev.azure.com/Acme/Platform/_git/api-service --ref develop --workspace "$W" > /dev/null 2>&1 && fail 'https URL with userinfo accepted' || ok 'https URLs with userinfo stay refused (they can carry a token)'
G repo add https://dev.azure.com/Acme/Platform/_git/api-service --ref develop --workspace "$W" > /dev/null 2>&1
G repo add ssh://git@ssh.dev.azure.com/v3/Other/Data/pipeline --ref develop --workspace "$W" > /dev/null 2>&1
G repo add "https://dev.azure.com/Acme/My%20Project/_git/x" --ref develop --workspace "$W" > /dev/null 2>&1 && fail 'unsafe project name accepted' || ok 'a project name that is not a safe directory asks for --path'
G repo add git@github.com:owner/tool.git --ref main --workspace "$W" > /dev/null 2>&1
G repo add git@ssh.dev.azure.com:v3/Acme/Platform/custom --ref develop --group Mine --workspace "$W" > /dev/null 2>&1
paths=$(G repo list --workspace "$W" | awk '{print $1}' | LC_ALL=C sort | tr '\n' ' ')
[[ $paths == 'repos/Data/pipeline repos/Mine/custom repos/Platform/api-service repos/Platform/hub-service repos/owner/tool ' ]] && ok 'https, ssh://, GitHub owner/repo and --group all land in the right directories' || fail "paths: $paths"

# Branch detection: develop, else master, else main, else ask (non-interactive: fail).
mkrepo() { # name branches...
  local n=$1; shift; local seed="$R/br-$n-seed" bare="$R/br-$n.git"
  git init -qb "$1" "$seed"; echo "$n" > "$seed/README.md"; git -C "$seed" add . && git -C "$seed" commit -qm init
  for b in "${@:2}"; do git -C "$seed" branch "$b"; done
  git clone -q --bare "$seed" "$bare"; echo "$bare"
}
BOTH=$(mkrepo both main develop master); MAS=$(mkrepo mas master); MAINONLY=$(mkrepo mainonly main); MASMAIN=$(mkrepo masmain main master); NONE=$(mkrepo none trunk)
refof() { jget "$W/domain.json" "repositories.items.$(node -e "const d=JSON.parse(require('fs').readFileSync('$W/domain.json'));console.log(d.repositories.items.findIndex(i=>i.path==='$1'))").ref"; }
G repo add "$BOTH" --path repos/t/both --workspace "$W" > "$R/b1.log" 2>&1; [[ $(refof repos/t/both) == develop ]] && ok 'develop wins when develop and master both exist' || { cat "$R/b1.log"; fail 'develop preference'; }
G repo add "$MAS" --path repos/t/mas --workspace "$W" > /dev/null 2>&1; [[ $(refof repos/t/mas) == master ]] && ok 'master is used when develop is absent' || fail 'master fallback'
G repo add "$MAINONLY" --path repos/t/mainonly --workspace "$W" > /dev/null 2>&1; [[ $(refof repos/t/mainonly) == main ]] && ok 'main is used when neither develop nor master exists' || fail 'main fallback'
G repo add "$MASMAIN" --path repos/t/masmain --workspace "$W" > /dev/null 2>&1; [[ $(refof repos/t/masmain) == master ]] && ok 'master still wins over main' || fail 'master over main'
G repo add "$NONE" --path repos/t/none --workspace "$W" > "$R/b3.log" 2>&1 < /dev/null && fail 'added without develop, master or main' || { grep -q 'pass --ref BRANCH' "$R/b3.log" && ok 'no develop, master or main: fails asking for --ref (no prompt without a terminal)' || { cat "$R/b3.log"; fail 'no-branch message'; }; }
[[ -z $(refof repos/t/none | tr -d '[:space:]') ]] && ok 'a failed branch detection declares nothing' || fail 'partial declaration'
G repo add "$NONE" --path repos/t/none --ref trunk --workspace "$W" > /dev/null 2>&1; [[ $(refof repos/t/none) == trunk ]] && ok 'an explicit --ref skips detection' || fail 'explicit ref'
G repo add "file:///nonexistent/remote.git" --path repos/t/gone --workspace "$W" > "$R/b4.log" 2>&1 < /dev/null && fail 'unreachable remote accepted' || { grep -q 'could not reach' "$R/b4.log" && ok 'an unreachable remote fails with a clear message' || { cat "$R/b4.log"; fail 'unreachable message'; }; }

# gojo wiki set looks for a wiki branch.
WIKIB=$(mkrepo wikib main wiki); WIKIN=$(mkrepo wikin main)
G wiki set "$WIKIB" --workspace "$W" > /dev/null 2>&1; [[ $(jget "$W/domain.json" wiki.ref) == wiki ]] && ok 'wiki set uses the wiki branch when it exists' || fail 'wiki branch detect'
G wiki set "$WIKIN" --workspace "$W" > "$R/w1.log" 2>&1 < /dev/null && fail 'wiki set without wiki branch accepted' || { grep -q 'pass --ref BRANCH' "$R/w1.log" && ok 'wiki set without a wiki branch asks for --ref' || { cat "$R/w1.log"; fail 'wiki no-branch message'; }; }
G wiki set "$WIKIN" --ref main --workspace "$W" > /dev/null 2>&1; [[ $(jget "$W/domain.json" wiki.ref) == main ]] && ok 'wiki set --ref overrides detection' || fail 'wiki explicit ref'
W=$WS_SAVE

echo "all $pass repo declaration tests passed"
