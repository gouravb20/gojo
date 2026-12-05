#!/bin/bash
# Declared repositories are workspace submodules by default; nested submodules are not supported.
# Local repositories, isolated HOME, no network.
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
lockkeys() { node -e "const r=JSON.parse(require('fs').readFileSync('$1','utf8')).repositories['$2']||{};console.log(Object.keys(r).sort().join(','))"; }
S() { local d="$1"; shift; G sync --workspace "$d" --no-plugins --no-mcp "$@"; }

# A library repository, an app repository that has it as a nested submodule, and a plain one.
LIB_SEED="$R/lib-seed"; git init -qb main "$LIB_SEED"; echo lib > "$LIB_SEED/lib.txt"; git -C "$LIB_SEED" add . && git -C "$LIB_SEED" commit -qm lib
LIB="$R/lib.git"; git clone -q --bare "$LIB_SEED" "$LIB"
APP_SEED="$R/app-seed"; git init -qb main "$APP_SEED"; echo app > "$APP_SEED/app.txt"; git -C "$APP_SEED" add .
git -C "$APP_SEED" submodule add -q "$LIB" vendor/lib > /dev/null 2>&1; git -C "$APP_SEED" commit -qm app
APP="$R/app.git"; git clone -q --bare "$APP_SEED" "$APP"
OTHER_SEED="$R/other-seed"; git init -qb main "$OTHER_SEED"; echo o > "$OTHER_SEED/o.txt"; git -C "$OTHER_SEED" add . && git -C "$OTHER_SEED" commit -qm o
OTHER="$R/other.git"; git clone -q --bare "$OTHER_SEED" "$OTHER"

# ws <name> <extra repositories fragment> <items-json>: a Git repository with a profile and domain.json.
ws() {
  local d="$R/ws-$1"; mkdir -p "$d/.gojo/profiles/p"
  echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$d/.gojo/profiles/p/gojo.json"
  echo '{"servers":{}}' > "$d/.gojo/profiles/p/mcp-catalog.json"
  echo '{"plugins":[]}' > "$d/.gojo/profiles/p/plugins.json"
  echo "{\"schemaVersion\":1,\"profile\":\"p\",\"teamName\":\"t\",\"repositories\":{\"root\":\"repos\"$2,\"items\":$3}}" > "$d/domain.json"
  git -C "$d" init -qb main
  echo "$d"
}
ITEMS="[{\"path\":\"repos/g/app\",\"repo\":\"$APP\",\"ref\":\"main\"},{\"path\":\"repos/g/other\",\"repo\":\"$OTHER\",\"ref\":\"main\"}]"

# 1. default mode registers the clones in one commit, even on a repository with no commit yet.
W=$(ws default "" "$ITEMS")
echo staged > "$W/keep.txt"; git -C "$W" add keep.txt
S "$W" --update-lock > "$R/s1.log" 2>&1 || { cat "$R/s1.log"; fail 'default sync failed'; }
[[ $(git -C "$W" ls-files --stage repos | grep -c '^160000') == 2 ]] && ok 'sync registers every declared repository as a gitlink' || { git -C "$W" ls-files --stage; fail 'gitlinks'; }
[[ $(grep -c '^\[submodule ' "$W/.gitmodules") == 2 ]] && grep -q "url = $APP" "$W/.gitmodules" && grep -q 'branch = main' "$W/.gitmodules" && ok '.gitmodules records each URL and branch' || { cat "$W/.gitmodules"; fail 'gitmodules'; }
[[ $(git -C "$W" rev-list --count HEAD) == 1 && $(git -C "$W" log -1 --format=%s) == 'gojo: register 2 repositories as submodules' ]] && ok 'one local commit registers them' || { git -C "$W" log --oneline; fail 'commit'; }
[[ $(git -C "$W" show --stat --format= HEAD | grep -c 'keep.txt') == 0 && $(git -C "$W" diff --cached --name-only) == keep.txt ]] && ok 'the commit holds only .gitmodules and the gitlinks; other staged files stay staged' || { git -C "$W" status --short; fail 'partial commit'; }
[[ -d $W/repos/g/app/.git ]] && ok 'the clone keeps its own .git directory' || fail 'clone .git'
! grep -qx '/repos/g/app/' "$W/.gitignore" && ok 'registered repositories are not ignored by the workspace' || { cat "$W/.gitignore"; fail 'ignored'; }
H=$(git -C "$W" rev-parse HEAD)
S "$W" > "$R/s2.log" 2>&1 || { cat "$R/s2.log"; fail 'second sync failed'; }
[[ $(git -C "$W" rev-parse HEAD) == "$H" ]] && ok 'a second sync registers nothing and makes no commit' || fail 'not idempotent'

# 2. nested submodules are not supported: not cloned, not initialised, not locked.
[[ -z $(ls -A "$W/repos/g/app/vendor/lib" 2>/dev/null) ]] && ok 'a declared repository clone does not initialise its own submodules' || fail 'nested initialised'
[[ $(lockkeys "$W/domain.lock.json" repos/g/app) == 'commit,requestedRef' ]] && ok 'lock entries hold commit and requestedRef only' || { cat "$W/domain.lock.json"; fail 'lock entry shape'; }

# 3. frozen sync registers nothing.
W=$(ws frozen "" "$ITEMS")
S "$W" --update-lock > /dev/null 2>&1 || fail 'frozen setup sync failed'
rm -rf "$W/.git" "$W/.gitmodules"; git -C "$W" init -qb main
S "$W" --frozen > "$R/s3.log" 2>&1 || { cat "$R/s3.log"; fail 'frozen sync failed'; }
[[ ! -f $W/.gitmodules ]] && ok 'sync --frozen registers no submodules' || { cat "$R/s3.log"; fail 'frozen registered'; }

# 4. inventory-only keeps its old behaviour.
W=$(ws inv ',"submodules":false' "$ITEMS")
S "$W" --update-lock > "$R/s4.log" 2>&1 || { cat "$R/s4.log"; fail 'inventory sync failed'; }
[[ ! -f $W/.gitmodules ]] && grep -qx '/repos/g/app/' "$W/.gitignore" && ok 'repositories.submodules=false registers nothing and ignores the clones' || { cat "$R/s4.log"; fail 'inventory-only'; }

# 5. a path already tracked as normal files is refused, not converted.
W=$(ws tracked "" "[{\"path\":\"repos/g/other\",\"repo\":\"$OTHER\",\"ref\":\"main\"}]")
mkdir -p "$W/repos/g/other"; echo mine > "$W/repos/g/other/mine.txt"; git -C "$W" add repos/g/other/mine.txt; git -C "$W" commit -qm tracked
git clone -q "$OTHER" "$R/tracked-clone" && rm -rf "$W/repos/g/other" && mv "$R/tracked-clone" "$W/repos/g/other"
S "$W" --update-lock > "$R/s5.log" 2>&1
[[ $(git -C "$W" ls-files --stage repos/g/other | grep -c '^160000') == 0 ]] && grep -q 'tracked as normal files' "$R/s5.log" && ok 'a path tracked as normal files is warned about, not turned into a submodule' || { cat "$R/s5.log"; fail 'tracked path converted'; }

# 6. the removed per-repository field is ignored with a warning.
W=$(ws legacy "" "[{\"path\":\"repos/g/other\",\"repo\":\"$OTHER\",\"ref\":\"main\",\"submodules\":true}]")
S "$W" --update-lock > "$R/s6.log" 2>&1 || { cat "$R/s6.log"; fail 'legacy field sync failed'; }
grep -q 'repositories\[\].submodules is ignored' "$R/s6.log" && ok 'sync warns that a per-repository submodules field is ignored' || { cat "$R/s6.log"; fail 'no sync warning'; }
G doctor --workspace "$W" > "$R/d6.log" 2>&1; grep -q 'WARN.*submodules is ignored' "$R/d6.log" && ok 'doctor warns about the same field' || { cat "$R/d6.log"; fail 'no doctor warning'; }

# 7. repo add registers the repository straight away in submodule mode.
W=$(ws add "" "[]")
G repo add "$OTHER" --ref main --workspace "$W" > "$R/a7.log" 2>&1 || { cat "$R/a7.log"; fail 'repo add failed'; }
[[ $(git -C "$W" ls-files --stage repos | grep -c '^160000') == 1 && -e $W/repos/t/other/.git ]] && ok 'repo add registers the new repository as a submodule' || { cat "$R/a7.log"; fail 'repo add registration'; }
G repo add "$OTHER" --path repos/t/x --submodules --workspace "$W" > /dev/null 2>&1 && fail '--submodules accepted' || ok 'repo add no longer accepts --submodules'

# 8. a published workspace clones with one-level submodules only.
W=$(ws pub "" "$ITEMS")
S "$W" --update-lock > /dev/null 2>&1 || fail 'pub sync failed'
git -C "$W" add -A > /dev/null 2>&1; git -C "$W" commit -qm publish > /dev/null 2>&1
git clone -q "$W" "$R/consumer" > /dev/null 2>&1
G sync --workspace "$R/consumer" --no-plugins --no-mcp --frozen > "$R/s8.log" 2>&1 || { cat "$R/s8.log"; fail 'consumer frozen sync failed'; }
[[ -f $R/consumer/repos/g/app/app.txt && -z $(ls -A "$R/consumer/repos/g/app/vendor/lib" 2>/dev/null) ]] && ok 'a fresh clone initialises declared repositories but not their nested submodules' || { cat "$R/s8.log"; fail 'consumer init'; }

echo "all $pass submodule default tests passed"
