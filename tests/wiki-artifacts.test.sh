#!/bin/bash
# Tests for the wiki and artifacts domain settings. Local bare repositories,
# isolated HOME/state, no network.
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

# A bare repository with one commit on branch $2 (default main).
bare() {
  local seed="$R/seed-$1" remote="$R/$1.git" branch="${2:-main}"
  git init -qb "$branch" "$seed"
  echo "$1" > "$seed/README.md"
  git -C "$seed" add . && git -C "$seed" commit -qm init
  git clone -q --bare "$seed" "$remote"
  echo "$remote"
}

# A bare workspace: domain.json written by the caller via $2 (JSON object body).
ws() {
  local d="$R/ws-$1"; mkdir -p "$d/.gojo/profiles/p"
  echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$d/.gojo/profiles/p/gojo.json"
  echo '{"servers":{}}' > "$d/.gojo/profiles/p/mcp-catalog.json"
  echo '{"plugins":[]}' > "$d/.gojo/profiles/p/plugins.json"
  echo "{\"schemaVersion\":1,\"profile\":\"p\"${2:+,$2}}" > "$d/domain.json"
  echo "$d"
}
S() { local d="$1"; shift; G sync --workspace "$d" --no-plugins --no-mcp "$@"; }

# 1. default wiki folder, untracked artifacts
W=$(ws default)
S "$W" --update-lock > "$R/s1.log" 2>&1 || { cat "$R/s1.log"; fail 'default sync failed'; }
[[ -d $W/wiki && -d $W/artifacts ]] && ok 'default wiki/ and artifacts/ folders are created' || fail 'default folders missing'
grep -q 'artifacts are not tracked by Git: artifacts/ is local' "$R/s1.log" && ok 'unconfigured artifacts warn that they may be lost' || { cat "$R/s1.log"; fail 'no artifacts warning'; }
grep -qx '/artifacts/' "$W/.gitignore" && ok 'unconfigured artifacts are ignored locally' || { cat "$W/.gitignore"; fail 'artifacts not ignored'; }
[[ -z $(jget "$W/domain.lock.json" repositories.wiki) && -z $(jget "$W/domain.lock.json" repositories.artifacts) ]] && ok 'folder wiki and artifacts have no lock entries' || fail 'unexpected lock entries'
G doctor --workspace "$W" > "$R/d1.log" 2>&1; grep -q 'ok   wiki: wiki (folder in this workspace)' "$R/d1.log" && grep -q 'WARN artifacts are not tracked' "$R/d1.log" && ok 'doctor reports folder wiki and warns about untracked artifacts' || { cat "$R/d1.log"; fail 'doctor rows'; }

# 2. Markdown-only
echo '<h1>x</h1>' > "$W/wiki/page.html"; echo '# ok' > "$W/wiki/ok.md"; echo a > "$W/wiki/.order"
S "$W" > "$R/s2.log" 2>&1
grep -q 'wiki/ has 1 non-Markdown file' "$R/s2.log" && ok 'sync warns about non-Markdown wiki files' || { cat "$R/s2.log"; fail 'no markdown warning'; }
G doctor --workspace "$W" > "$R/d2.log" 2>&1
grep -q 'WARN   wiki/page.html' "$R/d2.log" && ! grep -q 'wiki/ok.md\|wiki/.order' "$R/d2.log" && ok 'doctor lists only the non-Markdown file' || { cat "$R/d2.log"; fail 'doctor wiki warn'; }
grep -q '^FAIL' "$R/d2.log" && fail 'warnings must not fail doctor' || ok 'wiki warnings do not fail doctor'

# 3. wiki repository: cloned and locked
WIKI=$(bare wiki)
W=$(ws wikirepo "\"wiki\":{\"path\":\"wiki\",\"repo\":\"$WIKI\",\"ref\":\"main\"}")
S "$W" --update-lock > "$R/s3.log" 2>&1 || { cat "$R/s3.log"; fail 'wiki repo sync failed'; }
[[ -f $W/wiki/README.md && -d $W/wiki/.git ]] && ok 'wiki.repo is cloned' || fail 'wiki not cloned'
[[ -n $(jget "$W/domain.lock.json" repositories.wiki.commit) ]] && ok 'wiki.repo is locked like a repository' || fail 'wiki not locked'
! grep -qx '/wiki/' "$W/.gitignore" && ok 'a wiki repository is a submodule candidate, not ignored by the workspace' || fail 'wiki ignored'

# 4. legacy repositories.wiki
W=$(ws legacy "\"repositories\":{\"wiki\":[{\"path\":\"docs-wiki\",\"repo\":\"$WIKI\"}]}")
S "$W" --update-lock > "$R/s4.log" 2>&1 || { cat "$R/s4.log"; fail 'legacy wiki sync failed'; }
[[ -f $W/docs-wiki/README.md ]] && [[ -n $(jget "$W/domain.lock.json" 'repositories.docs-wiki.commit') ]] && ok 'single repositories.wiki entry becomes the wiki, same lock key' || fail 'legacy normalization'
if grep -i 'warning:' "$R/s4.log" | grep -v 'local/file repository\|artifacts are not tracked\|repo tasks are not tracked' | grep -q .; then cat "$R/s4.log"; fail 'list-style wiki normalization warned'; else ok 'list-style wiki normalization is silent'; fi
W=$(ws both "\"wiki\":{\"path\":\"wiki\"},\"repositories\":{\"wiki\":[{\"path\":\"w2\"}]}")
S "$W" > "$R/s5.log" 2>&1 && fail 'both wiki declarations accepted' || grep -q 'declared twice' "$R/s5.log" && ok 'wiki declared twice fails clearly'
W=$(ws many "\"repositories\":{\"wiki\":[{\"path\":\"w1\"},{\"path\":\"w2\"}]}")
S "$W" > "$R/s6.log" 2>&1 && fail 'two list wikis accepted' || grep -q 'declare one wiki' "$R/s6.log" && ok 'more than one list-style wiki fails clearly'

# 4b. publish keeps the wiki folder tracked, ignores a wiki repository
# (covered by the plan checks below)

# 5. artifacts repository: branch checkout, not locked
ART=$(bare artifacts trunk)
W=$(ws art "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$ART\",\"ref\":\"trunk\"}")
S "$W" --update-lock > "$R/s7.log" 2>&1 || { cat "$R/s7.log"; fail 'artifacts sync failed'; }
[[ -f $W/artifacts/README.md ]] && [[ $(git -C "$W/artifacts" branch --show-current) == trunk ]] && ok 'artifacts.repo is cloned on its branch' || fail 'artifacts not cloned on branch'
[[ -z $(jget "$W/domain.lock.json" repositories.artifacts) ]] && ok 'artifacts are not in domain.lock.json' || fail 'artifacts locked'
! grep -q 'artifacts are not tracked by Git' "$R/s7.log" && ok 'configured artifacts do not warn' || fail 'unexpected warning'
! grep -qx '/artifacts/' "$W/.gitignore" && ok 'configured artifacts are not ignored' || fail 'artifacts ignored'
S "$W" --frozen > "$R/s7b.log" 2>&1 && ok 'frozen sync passes without locking artifacts' || { cat "$R/s7b.log"; fail 'frozen sync'; }

# 6. stale ignore line removed once configured
W=$(ws stale)
S "$W" --update-lock > /dev/null 2>&1
grep -qx '/artifacts/' "$W/.gitignore" || fail 'precondition: ignore line'
git -C "$W" init -qb main
node -e "const f='$W/domain.json',d=JSON.parse(require('fs').readFileSync(f));d.artifacts={path:'artifacts',repo:'$ART',ref:'trunk'};require('fs').writeFileSync(f,JSON.stringify(d))"
rmdir "$W/artifacts"
S "$W" --update-lock > "$R/s8.log" 2>&1 || { cat "$R/s8.log"; fail 'reconfigure sync failed'; }
! grep -qx '/artifacts/' "$W/.gitignore" && ! grep -qx '/artifacts/' "$W/.git/info/exclude" && ok 'configuring artifacts removes the stale ignore lines' || fail 'stale ignore remains'

# 7. non-git artifacts folder is refused
W=$(ws nongit "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$ART\"}")
mkdir -p "$W/artifacts" && echo hi > "$W/artifacts/a.html"
S "$W" > "$R/s9.log" 2>&1 && fail 'non-git artifacts accepted' || grep -q 'move its files aside' "$R/s9.log" && ok 'existing non-git artifacts folder is refused' && [[ -f $W/artifacts/a.html ]] && ok 'refused folder is left untouched'

# 8. detached artifacts clone moves onto its branch
W=$(ws detached "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$ART\",\"ref\":\"trunk\"}")
S "$W" > /dev/null 2>&1
git -C "$W/artifacts" checkout -q --detach
S "$W" > "$R/s10.log" 2>&1
[[ $(git -C "$W/artifacts" branch --show-current) == trunk ]] && ok 'detached artifacts clone is switched back to its branch' || { cat "$R/s10.log"; fail 'detached not repaired'; }

# 9. validation
W=$(ws overlap "\"wiki\":{\"path\":\"wiki\"},\"artifacts\":{\"path\":\"wiki/out\"}")
S "$W" > "$R/v1.log" 2>&1 && fail 'overlap accepted' || grep -q 'overlaps' "$R/v1.log" && ok 'artifacts inside the wiki is rejected'
W=$(ws overlap2 "\"artifacts\":{\"path\":\"docs\"}")
S "$W" > "$R/v2.log" 2>&1 && fail 'artifacts == context accepted' || grep -q 'overlaps' "$R/v2.log" && ok 'artifacts equal to context.source is rejected'
W=$(ws overlap3 "\"artifacts\":{\"path\":\"repos/x\"},\"repositories\":{\"items\":[{\"path\":\"repos/x\",\"repo\":\"$WIKI\"}]}")
S "$W" > "$R/v3.log" 2>&1 && fail 'artifacts == repo accepted' || grep -q 'overlaps' "$R/v3.log" && ok 'artifacts equal to a declared repository is rejected'
W=$(ws reserved "\"artifacts\":{\"path\":\".gojo/a\"}")
S "$W" > "$R/v4.log" 2>&1 && fail 'reserved artifacts path accepted' || grep -q "reserved" "$R/v4.log" && ok 'artifacts path under gojo reserved folders is rejected'
W=$(ws badref "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$ART\",\"ref\":\"--evil\"}")
S "$W" > "$R/v5.log" 2>&1 && fail 'bad ref accepted' || grep -q 'ref' "$R/v5.log" && ok 'unsafe artifacts ref is rejected'

# 10. publish plan records the artifacts gitlink at HEAD, with its branch
W=$(ws pub "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$ART\",\"ref\":\"trunk\"}")
S "$W" --update-lock > /dev/null 2>&1
echo "# note" > "$W/artifacts/note.md"; git -C "$W/artifacts" add . && git -C "$W/artifacts" commit -qm note
git -C "$W/artifacts" push -q origin trunk
HEADC=$(git -C "$W/artifacts" rev-parse HEAD)
G publish --workspace "$W" --json > "$R/p1.json" 2> "$R/p1.err"
node -e "
const t=require('fs').readFileSync('$R/p1.json','utf8');const p=JSON.parse(t.slice(0,t.lastIndexOf('\\n}')+2));
const a=p.repos.find(r=>r.path==='artifacts');
if(!a||a.commit!=='$HEADC'||a.ref!=='trunk'||a.pin!=='head')throw new Error('bad artifacts entry '+JSON.stringify(a));
if(!/\[submodule \"artifacts\"\]\n\tpath = artifacts\n\turl = .*\n\tbranch = trunk\n/.test(p.gitmodules))throw new Error('gitmodules: '+p.gitmodules);
if(p.blocking.some(b=>/lock/.test(b)&&/artifacts/.test(b)))throw new Error('lock blocking for artifacts');
" && ok 'publish plan pins artifacts at the clone HEAD with .gitmodules branch, no lock needed' || { cat "$R/p1.err"; cat "$R/p1.json" | head -40; fail 'publish plan'; }
git -C "$W" init -qb main
G doctor --workspace "$W" > "$R/d3.log" 2>&1
grep -q 'run gojo publish to record it' "$R/d3.log" && ok 'doctor suggests publishing to record the artifacts gitlink' || { cat "$R/d3.log"; fail 'doctor gitlink hint'; }

# 11. gojo wiki / artifacts commands
W=$(ws cmd)
G wiki show --workspace "$W" > "$R/c0.log" 2>&1 && grep -q 'folder tracked by the workspace repository' "$R/c0.log" && ok 'gojo wiki show describes a folder wiki' || { cat "$R/c0.log"; fail 'wiki show'; }
G artifacts set "$ART" --ref trunk --workspace "$W" > "$R/c1.log" 2>&1 || { cat "$R/c1.log"; fail 'artifacts set failed'; }
[[ $(jget "$W/domain.json" artifacts.repo) == "$ART" && $(jget "$W/domain.json" artifacts.ref) == trunk ]] && grep -q 'gojo sync --update-lock' "$R/c1.log" && ok 'gojo artifacts set records repo and ref and points at sync' || fail 'artifacts set result'
G artifacts unset --workspace "$W" > "$R/c2.log" 2>&1 || fail 'artifacts unset failed'
[[ -z $(jget "$W/domain.json" artifacts.repo) ]] && grep -q 'not tracked by Git' "$R/c2.log" && ok 'gojo artifacts unset removes the repo and warns' || { cat "$R/c2.log"; fail 'artifacts unset result'; }
G wiki set "$WIKI" --ref main --workspace "$W" > "$R/c3.log" 2>&1 || fail 'wiki set failed'
[[ $(jget "$W/domain.json" wiki.repo) == "$WIKI" ]] && ok 'gojo wiki set records the repository' || fail 'wiki set result'
G wiki unset --workspace "$W" > /dev/null 2>&1; [[ -z $(jget "$W/domain.json" wiki.repo) ]] && ok 'gojo wiki unset removes the repository' || fail 'wiki unset'
G wiki set "file:///x --upload-pack=evil" --workspace "$W" > /dev/null 2>&1 && fail 'unsafe URL accepted' || ok 'gojo wiki set rejects unsafe URLs'
W2=$(ws legacyset "\"repositories\":{\"wiki\":[{\"path\":\"old-wiki\"}]}")
G wiki set "$WIKI" --ref main --workspace "$W2" > /dev/null 2>&1
[[ $(jget "$W2/domain.json" wiki.path) == old-wiki && -z $(jget "$W2/domain.json" repositories.wiki) ]] && ok 'wiki set folds a list-style wiki into the top-level object' || { cat "$W2/domain.json"; fail 'wiki set legacy fold'; }

# 12. gojo new --wiki/--artifacts
cd "$HOME"
G new flagged --team t --user u --wiki "$WIKI" --artifacts "$ART" --profile base --no-plugins --no-mcp --yes > "$R/n1.log" 2>&1 || { tail -8 "$R/n1.log"; fail 'gojo new with flags failed'; }
N=$HOME/gojo/flagged
[[ $(jget "$N/domain.json" wiki.repo) == "$WIKI" && $(jget "$N/domain.json" artifacts.repo) == "$ART" ]] && [[ -f $N/wiki/README.md && -f $N/artifacts/README.md ]] && ok 'gojo new --wiki/--artifacts configures and clones both' || { tail -8 "$R/n1.log"; fail 'new with flags'; }
G new plain --team t --user u --profile base --no-plugins --no-mcp --yes > "$R/n2.log" 2>&1 || fail 'gojo new plain failed'
grep -q 'artifacts are not tracked by Git' "$R/n2.log" && [[ -d $HOME/gojo/plain/wiki && -d $HOME/gojo/plain/artifacts ]] && ok 'gojo new without URLs creates local folders and warns' || { tail -8 "$R/n2.log"; fail 'new plain'; }
G new bad --team t --user u --artifacts "ext::sh -c evil" --profile base --no-plugins --no-mcp --yes > "$R/n3.log" 2>&1 && fail 'unsafe --artifacts accepted' || ok 'gojo new rejects an unsafe --artifacts URL'

# 13. a configured artifacts repository is registered as a workspace submodule during sync
W=$(ws register "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$ART\",\"ref\":\"trunk\"}")
git -C "$W" init -qb main && echo '# workspace' > "$W/README.md" && git -C "$W" add README.md && git -C "$W" commit -qm init
S "$W" > "$R/r1.log" 2>&1 || { cat "$R/r1.log"; fail 'registering artifacts sync failed'; }
grep -q 'registered as a submodule on trunk' "$R/r1.log" && ok 'sync registers configured artifacts as a submodule' || { cat "$R/r1.log"; fail 'no registration notice'; }
grep -q 'artifacts' "$W/.gitmodules" && grep -q "branch = trunk" "$W/.gitmodules" && ok '.gitmodules records the artifacts submodule and branch' || { cat "$W/.gitmodules" 2>/dev/null; fail '.gitmodules missing artifacts'; }
[[ $(git -C "$W" ls-files --stage -- artifacts | cut -c1-6) == 160000 ]] && ok 'the artifacts gitlink is staged in the workspace repository' || fail 'artifacts gitlink missing'
[[ -z $(git -C "$W" status --porcelain -- .gitmodules artifacts) ]] && ok 'the registration is committed (clean tree)' || { git -C "$W" status --short; fail 'registration uncommitted'; }
git -C "$W" submodule status -- artifacts > /dev/null 2>&1 && ok 'git submodule status recognises the artifacts entry' || fail 'submodule status'
S "$W" > "$R/r2.log" 2>&1 && [[ $(git -C "$W" log --oneline | wc -l | tr -d ' ') == 2 ]] && ok 'a second sync does not register twice' || { cat "$R/r2.log"; fail 'registration not idempotent'; }
G doctor --workspace "$W" > "$R/r3.log" 2>&1
! grep -q 'run gojo publish to record it' "$R/r3.log" && ok 'doctor no longer asks for a publish to record the gitlink' || { cat "$R/r3.log"; fail 'doctor still asks to publish'; }

echo "all $pass wiki/artifacts tests passed"
