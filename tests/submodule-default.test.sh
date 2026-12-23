#!/bin/bash
# Declared repositories are workspace submodules by default; nested submodules are not supported.
# Local repositories, isolated HOME, no network.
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

# 1. default mode stages the clones in the index, even on a repository with no commit yet;
# a later sync --commit finishes them; nothing unrelated is consumed.
W=$(ws default "" "$ITEMS")
echo staged > "$W/keep.txt"; git -C "$W" add keep.txt
S "$W" --update-lock > "$R/s1.log" 2>&1 || { cat "$R/s1.log"; fail 'default sync failed'; }
[[ $(git -C "$W" ls-files --stage repos | grep -c '^160000') == 2 ]] && ok 'default sync stages every declared repository as a gitlink' || { git -C "$W" ls-files --stage; fail 'gitlinks'; }
[[ $(grep -c '^\[submodule ' "$W/.gitmodules") == 2 ]] && grep -q "url = $APP" "$W/.gitmodules" && grep -q 'branch = main' "$W/.gitmodules" && ok '.gitmodules records each URL and branch' || { cat "$W/.gitmodules"; fail 'gitmodules'; }
[[ -z $(git -C "$W" rev-parse --verify -q HEAD 2>/dev/null) ]] && grep -q 'staged, not committed: repos/g/app, repos/g/other' "$R/s1.log" && grep -q 'commit exactly .gitmodules repos/g/app repos/g/other' "$R/s1.log" && ok 'default sync leaves the unborn HEAD alone and prints the exact pending commit' || { git -C "$W" log --oneline 2>&1; cat "$R/s1.log"; fail 'default committed'; }
git -C "$W" diff --cached --name-only | grep -qx keep.txt && ok 'unrelated staged files stay staged through a default sync' || { git -C "$W" status --short; fail 'staged file consumed'; }
S "$W" --update-lock > "$R/s1b.log" 2>&1 || { cat "$R/s1b.log"; fail 'second default sync failed'; }
[[ -z $(git -C "$W" rev-parse --verify -q HEAD 2>/dev/null) && $(git -C "$W" ls-files --stage repos | grep -c '^160000') == 2 ]] && ok 'a second default sync stages nothing new and still makes no commit' || { git -C "$W" log --oneline 2>&1; fail 'default not idempotent'; }
S "$W" --update-lock --commit > "$R/s1c.log" 2>&1 || { cat "$R/s1c.log"; fail 'resume --commit sync failed'; }
[[ $(git -C "$W" rev-list --count HEAD) == 1 && $(git -C "$W" log -1 --format=%s) == 'gojo: register 2 repositories as submodules' ]] && ok 'a later sync --commit commits the staged registration in one commit' || { git -C "$W" log --oneline; fail 'commit'; }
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

# 7. repo add is declaration-only; sync clones and registers in submodule mode.
W=$(ws add "" "[]")
G repo add "$OTHER" --ref main --workspace "$W" > "$R/a7.log" 2>&1 || { cat "$R/a7.log"; fail 'repo add failed'; }
[[ ! -e $W/repos/t/other && ! -f $W/.gitmodules ]] && ok 'repo add is declaration-only: no clone, no submodule' || { cat "$R/a7.log"; fail 'repo add cloned or registered'; }
grep -qi 'fatal\|could not register' "$R/a7.log" && fail 'repo add printed transport/registration noise' || ok 'repo add prints no fatal or could-not-register line'
S "$W" --update-lock > "$R/s7.log" 2>&1 || { cat "$R/s7.log"; fail 'sync after repo add failed'; }
[[ $(git -C "$W" ls-files --stage repos | grep -c '^160000') == 1 && -e $W/repos/t/other/.git ]] && ok 'sync clones and registers the declared repository' || { cat "$R/s7.log"; fail 'sync registration'; }
G repo add "$OTHER" --path repos/t/x --submodules --workspace "$W" > /dev/null 2>&1 && fail '--submodules accepted' || ok 'repo add no longer accepts --submodules'

# 8. a published workspace clones with one-level submodules only.
W=$(ws pub "" "$ITEMS")
S "$W" --update-lock --commit > /dev/null 2>&1 || fail 'pub sync failed'
git -C "$W" add -A > /dev/null 2>&1; git -C "$W" commit -qm publish > /dev/null 2>&1
git clone -q "$W" "$R/consumer" > /dev/null 2>&1
G sync --workspace "$R/consumer" --no-plugins --no-mcp --frozen > "$R/s8.log" 2>&1 || { cat "$R/s8.log"; fail 'consumer frozen sync failed'; }
[[ -f $R/consumer/repos/g/app/app.txt && -z $(ls -A "$R/consumer/repos/g/app/vendor/lib" 2>/dev/null) ]] && ok 'a fresh clone initialises declared repositories but not their nested submodules' || { cat "$R/s8.log"; fail 'consumer init'; }

# 9. sync unregisters gitlinks whose repository is no longer declared.
ART_SEED="$R/art-seed"; git init -qb main "$ART_SEED"; echo art > "$ART_SEED/a.md"
git -C "$ART_SEED" add . && git -C "$ART_SEED" commit -qm art
ART="$R/art.git"; git clone -q --bare "$ART_SEED" "$ART"
W=$(ws unreg "" "$ITEMS")
# Hand-built absorbed fixtures (0.9.0 semantics): git itself cloned and absorbed these.
git -C "$W" submodule add -q "$APP" repos/g/app > /dev/null 2>&1 || fail 'fixture: absorbed app'
git -C "$W" submodule add -q "$OTHER" repos/g/other > /dev/null 2>&1 || fail 'fixture: absorbed other'
git -C "$W" submodule add -q "$OTHER" vendor/foreign > /dev/null 2>&1 || fail 'fixture: foreign'
git -C "$W" submodule add -q "$LIB" repos/g/hand > /dev/null 2>&1 || fail 'fixture: hand-added'
git -C "$W" commit -qm absorbed
[[ -d "$W/.git/modules" ]] || fail 'fixture: no absorbed Git data'
node -e "const f='$W/domain.json',d=JSON.parse(require('fs').readFileSync(f));d.artifacts={path:'artifacts',repo:'$ART',ref:'main'};require('fs').writeFileSync(f,JSON.stringify(d))"
S "$W" --update-lock --commit > "$R/s9a.log" 2>&1 || { cat "$R/s9a.log"; fail 'unregister setup sync failed'; }
grep -q 'vendor/foreign' "$W/.gitmodules" && grep -q 'repos/g/app' "$W/.gitmodules" || fail 'fixture: foreign/declared submodules missing'
G worktree create g other agent/test/wt --workspace "$W" > "$R/s9wt.log" 2>&1 || { cat "$R/s9wt.log"; fail 'worktree before removal failed'; }
G repo remove g/other --workspace "$W" > "$R/s9rm.log" 2>&1 || { cat "$R/s9rm.log"; fail 'repo remove before unregister failed'; }
G doctor --workspace "$W" > "$R/s9d.log" 2>&1
grep -q 'repos/g/other: submodule of a repository no longer declared; run gojo sync to unregister it' "$R/s9d.log" && ok 'doctor warns about a gitlink whose repository was removed' || { cat "$R/s9d.log"; fail 'doctor undeclared warning'; }
grep -Eq 'WARN repos/g/hand: .*(publish|manual|git rm --cached|never)' "$R/s9d.log" && ok 'doctor warns about a hand-added submodule under repos/ with the way out' || { cat "$R/s9d.log"; fail 'doctor hand-added warning'; }
grep -q '^FAIL.*repos/g/hand' "$R/s9d.log" && fail 'the undeclared warning must not fail doctor' || ok 'the undeclared gitlink is a warning, not a failure'
echo keep > "$W/keep.txt"; git -C "$W" add keep.txt
H9=$(git -C "$W" rev-parse HEAD)
S "$W" --update-lock > "$R/s9b.log" 2>&1 || { cat "$R/s9b.log"; fail 'unregister sync failed'; }
grep -q 'repos/g/other: unregistered (clone left on disk' "$R/s9b.log" && ok 'sync reports the unregistered repository and keeps its clone' || { cat "$R/s9b.log"; fail 'unregister notice'; }
grep -q 'modules/' "$R/s9b.log" && ok 'the unregister output names the absorbed Git data directory' || { cat "$R/s9b.log"; fail 'absorbed module path'; }
! git -C "$W" ls-files --stage | grep 'repos/g/other' | grep -q '^160000' && ok 'the removed repository gitlink is gone from the index' || { git -C "$W" ls-files --stage; fail 'gitlink remains'; }
! grep -q 'repos/g/other' "$W/.gitmodules" && ok '.gitmodules no longer has a section for the removed repository' || { cat "$W/.gitmodules"; fail '.gitmodules section remains'; }
[[ $(git -C "$W" rev-parse HEAD) == "$H9" ]] && grep -q 'removals staged, not committed: repos/g/other' "$R/s9b.log" && grep -q 'gojo sync --commit to make "gojo: unregister 1 repository"' "$R/s9b.log" && ok 'default unregister stages the removal, leaves HEAD alone and prints the pending commit' || { git -C "$W" log --oneline; cat "$R/s9b.log"; fail 'unregister committed by default'; }
[[ -e $W/repos/g/other/.git ]] && ok 'the clone is left on disk after unregistration' || fail 'clone deleted'
git -C "$W" diff --cached --name-only | grep -qx keep.txt && ok 'an unrelated staged file stays staged through the default unregister' || { git -C "$W" status --short; fail 'staged file consumed'; }
grep -q 'vendor/foreign' "$W/.gitmodules" && grep -q 'artifacts' "$W/.gitmodules" && ok 'a foreign submodule outside repos/ and the artifacts submodule survive' || { cat "$W/.gitmodules"; fail 'foreign/artifacts submodule removed'; }
git -C "$W" ls-files --stage | grep -q 'repos/g/app' && ok 'declared repository gitlinks are untouched' || fail 'declared gitlink removed'
git -C "$W" ls-files --stage repos/g/hand | grep -q '^160000' && grep -q 'repos/g/hand' "$W/.gitmodules" && ok 'a hand-added submodule under repos/ is never unregistered' || { git -C "$W" ls-files --stage; cat "$W/.gitmodules"; fail 'hand-added submodule removed'; }
S "$W" --commit > "$R/s9c.log" 2>&1 || { cat "$R/s9c.log"; fail 'unregister --commit resume sync failed'; }
[[ $(git -C "$W" log -1 --format=%s) == 'gojo: unregister 1 repository' ]] && ok 'a later sync --commit makes the path-limited unregistration commit' || { git -C "$W" log --oneline; fail 'unregister commit'; }
[[ $(git -C "$W" show --stat --format= HEAD | grep -c 'keep.txt') == 0 && $(git -C "$W" diff --cached --name-only) == keep.txt ]] && ok 'the unregister commit holds only the removed gitlink and .gitmodules; the unrelated staged file stays staged' || { git -C "$W" show --stat --format= HEAD; git -C "$W" status --short; fail 'unregister partial commit'; }
[[ $(git -C "$W" show --name-only --format= HEAD | sort | tr '\n' ' ') == '.gitmodules repos/g/other ' ]] && ok 'the unregister commit touches exactly the removed gitlink and .gitmodules' || { git -C "$W" show --name-only --format= HEAD; fail 'unregister commit paths'; }
H=$(git -C "$W" rev-parse HEAD)
S "$W" --update-lock > "$R/s9d2.log" 2>&1 || { cat "$R/s9d2.log"; fail 'second unregister sync failed'; }
[[ $(git -C "$W" rev-parse HEAD) == "$H" ]] && ok 'a second sync unregisters nothing' || fail 'unregister not idempotent'
G doctor --workspace "$W" > "$R/s9e.log" 2>&1
! grep -q 'repos/g/other' "$R/s9e.log" && ! grep -q '^FAIL' "$R/s9e.log" && ok 'the removed repository no longer warns after unregistration' || { cat "$R/s9e.log"; fail 'doctor after unregister'; }
grep -q 'repos/g/hand' "$R/s9e.log" && ok 'the hand-added submodule keeps its warning (sync will not remove it)' || { cat "$R/s9e.log"; fail 'hand warning gone'; }
G worktree create artifacts artifacts awt --workspace "$W" > "$R/s9awt.log" 2>&1 || { cat "$R/s9awt.log"; fail 'artifacts worktree after unregister failed'; }
G worktree list --workspace "$W" > "$R/s9l.log" 2>&1
grep -q 'g/other  (1 worktree)  (undeclared)' "$R/s9l.log" && ok 'worktree list marks a removed repository as undeclared' || { cat "$R/s9l.log"; fail 'worktree list undeclared'; }
grep -q 'artifacts/artifacts  (1 worktree)$' "$R/s9l.log" && ok 'worktree list leaves a configured top-level repository unmarked' || { cat "$R/s9l.log"; fail 'artifacts group marked undeclared'; }
G worktree list --json --workspace "$W" > "$R/s9j.json" 2> /dev/null
node -e "
const a=JSON.parse(require('fs').readFileSync('$R/s9j.json','utf8'));
const other=a.find(g=>g.group==='g'&&g.repo==='other');
if(!other||other.declared!==false)throw new Error('other not declared:false '+JSON.stringify(a.map(g=>[g.group,g.repo,g.declared])));
const art=a.find(g=>g.group==='artifacts'&&g.repo==='artifacts');
if(!art||art.declared!==true)throw new Error('artifacts not declared:true '+JSON.stringify(a));
if(a.some(g=>g.declared===undefined))throw new Error('declared missing');
" && ok 'worktree list --json adds declared:false (removed) and declared:true (configured artifacts)' || { cat "$R/s9j.json"; fail 'worktree list json declared'; }
# 10. inventory-only mode leaves gitlinks to publish; doctor says so.
W=$(ws invdrop "" "$ITEMS")
S "$W" --update-lock --commit > /dev/null 2>&1 || fail 'inventory-drop setup sync failed'
node -e "const f='$W/domain.json',d=JSON.parse(require('fs').readFileSync(f));d.repositories.submodules=false;d.repositories.items=d.repositories.items.filter(i=>!i.path.endsWith('/other'));require('fs').writeFileSync(f,JSON.stringify(d))"
G doctor --workspace "$W" > "$R/s10d.log" 2>&1
grep -q 'repos/g/other: submodule of a repository no longer declared; gojo publish drops it' "$R/s10d.log" && ok 'inventory-only doctor points at publish instead of sync' || { cat "$R/s10d.log"; fail 'inventory undeclared warning'; }
H=$(git -C "$W" rev-parse HEAD)
S "$W" --update-lock > "$R/s10s.log" 2>&1 || { cat "$R/s10s.log"; fail 'inventory-only sync after removal failed'; }
git -C "$W" ls-files --stage | grep -q 'repos/g/other' && [[ $(git -C "$W" rev-parse HEAD) == "$H" ]] && ok 'inventory-only sync leaves gitlinks for publish' || { git -C "$W" ls-files --stage; fail 'inventory gitlink dropped'; }
echo "all $pass submodule default tests passed"
