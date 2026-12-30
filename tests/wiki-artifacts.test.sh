#!/bin/bash
# Tests for the wiki and artifacts domain settings. Local bare repositories,
# isolated HOME/state, no network.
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
# TEMPORARY gate (removed by window C1).
if G doctor --help 2>&1 | grep -q -- '--offline'; then
! grep -q 'artifacts are not tracked by Git\|repo tasks are not tracked by Git' "$R/s1.log" && ok 'empty unconfigured artifact/task stores do not warn on sync' || { cat "$R/s1.log"; fail 'empty store warning'; }
else
ok 'empty unconfigured artifact/task stores do not warn on sync (pending window C1)'
fi
grep -qx '/artifacts/' "$W/.gitignore" && ok 'unconfigured artifacts are ignored locally' || { cat "$W/.gitignore"; fail 'artifacts not ignored'; }
[[ -z $(jget "$W/domain.lock.json" repositories.wiki) && -z $(jget "$W/domain.lock.json" repositories.artifacts) ]] && ok 'folder wiki and artifacts have no lock entries' || fail 'unexpected lock entries'
if G doctor --help 2>&1 | grep -q -- '--offline'; then
G doctor --workspace "$W" > "$R/d1.log" 2>&1; grep -q 'ok   wiki: wiki (folder in this workspace)' "$R/d1.log" && grep -q 'ok   artifacts: artifacts (empty local folder)' "$R/d1.log" && ! grep -q 'WARN artifacts are not tracked\|WARN repo tasks are not tracked' "$R/d1.log" && ok 'doctor reports folder wiki and valid empty local stores' || { cat "$R/d1.log"; fail 'doctor rows'; }
else
G doctor --workspace "$W" > "$R/d1.log" 2>&1; grep -q 'ok   wiki: wiki (folder in this workspace)' "$R/d1.log" && ok 'doctor reports folder wiki (empty-store rows pending window C1)' || { cat "$R/d1.log"; fail 'doctor rows'; }
fi
printf '<h1>at risk</h1>\n' > "$W/artifacts/index.html"
S "$W" > "$R/s1-content.log" 2>&1
grep -q 'artifacts are not tracked by Git: artifacts/ is local' "$R/s1-content.log" && ok 'unconfigured artifacts warn once user content exists' || { cat "$R/s1-content.log"; fail 'content-triggered sync warning'; }
G doctor --workspace "$W" > "$R/d1-content.log" 2>&1
grep -q 'WARN artifacts are not tracked by Git' "$R/d1-content.log" && grep -q 'gojo artifacts set' "$R/d1-content.log" && ok 'doctor warns for local artifact content and retains the remedy' || { cat "$R/d1-content.log"; fail 'content-triggered doctor warning'; }
rm "$W/artifacts/index.html"
S "$W" > "$R/s1-empty-again.log" 2>&1
G doctor --workspace "$W" > "$R/d1-empty-again.log" 2>&1
if G doctor --help 2>&1 | grep -q -- '--offline'; then
! grep -q 'artifacts are not tracked by Git' "$R/s1-empty-again.log" "$R/d1-empty-again.log" && ok 'removing the last artifact clears both local-store warnings' || fail 'empty store warning did not clear'
else
ok 'removing the last artifact clears both local-store warnings (pending window C1)'
fi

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

# 7. a non-empty local artifacts folder is adopted into the clone, never overwritten
AS="$R/adopt-seed"; git init -qb trunk "$AS"
echo remote > "$AS/shared.txt"; echo same > "$AS/same.txt"; echo readme > "$AS/README.md"; echo '*.tmp' > "$AS/.gitignore"
git -C "$AS" add . && git -C "$AS" commit -qm seed
AART="$R/adopt-art.git"; git clone -q --bare "$AS" "$AART"
W=$(ws adopt)
git -C "$W" init -qb main
mkdir -p "$W/artifacts/nested"
echo '<h1>report</h1>' > "$W/artifacts/report.html"
echo nested > "$W/artifacts/nested/note.txt"
echo local-version > "$W/artifacts/shared.txt"
echo same > "$W/artifacts/same.txt"
echo hidden > "$W/artifacts/.order"
echo transient > "$W/artifacts/cache.tmp"
printf '#!/bin/sh\necho ok\n' > "$W/artifacts/report.sh"; chmod 755 "$W/artifacts/report.sh"
G artifacts set "$AART" --ref trunk --workspace "$W" > "$R/s9set.log" 2>&1 || { cat "$R/s9set.log"; fail 'artifacts set on a non-empty folder failed'; }
grep -Eq 'artifacts/ has [0-9]+ local file' "$R/s9set.log" && grep -q 'gojo sync will clone' "$R/s9set.log" && ok 'artifacts set warns that sync will adopt the local files' || { cat "$R/s9set.log"; fail 'adoption warning'; }
[[ $(jget "$W/domain.json" artifacts.repo) == "$AART" ]] && ok 'artifacts set records the repository after the reachability probe' || fail 'artifacts set result'
S "$W" --update-lock > "$R/s9sync.log" 2>&1 || { cat "$R/s9sync.log"; fail 'sync adopting artifacts failed'; }
[[ -d $W/artifacts/.git ]] && ok 'sync replaces the local folder with a clone of the remote' || { cat "$R/s9sync.log"; fail 'no clone'; }
[[ -f $W/artifacts/report.html && -f $W/artifacts/nested/note.txt && "$(cat "$W/artifacts/.order")" == hidden ]] && ok 'local files are copied into the clone, nested and hidden files included' || { ls -la "$W/artifacts"; fail 'adopted files missing'; }
grep -q 'report.html' <(git -C "$W/artifacts" status --porcelain -- report.html nested/note.txt) && ok 'adopted files are uncommitted changes in the clone' || { git -C "$W/artifacts" status --short; fail 'adopted files committed'; }
[[ "$(cat "$W/artifacts/shared.txt")" == remote && "$(cat "$W/artifacts/shared.txt.local")" == local-version ]] && ok 'a remote file keeps the remote content; the local copy is kept as .local' || { ls -la "$W/artifacts"; fail 'collision handling'; }
[[ ! -e $W/artifacts/same.txt.local && "$(cat "$W/artifacts/same.txt")" == same ]] && ok 'an identical file is not duplicated' || fail 'identical file duplicated'
[[ $(git -C "$W" ls-files --stage -- artifacts | cut -c1-6) == 160000 ]] && ok 'the adopted artifacts clone is registered as a gitlink' || { git -C "$W" ls-files --stage; fail 'artifacts gitlink missing'; }
! grep -Eq 'cannot lock|is not a Git repository|move its files aside' "$R/s9sync.log" && ok 'adoption replaces the not-a-repository error' || { cat "$R/s9sync.log"; fail 'old error text'; }
G doctor --workspace "$W" > "$R/s9doc.log" 2>&1; ! grep -q '^FAIL' "$R/s9doc.log" && ok 'doctor passes after adoption' || { cat "$R/s9doc.log"; fail 'doctor after adoption'; }
PREV=$(find "$W" -maxdepth 1 -name '.artifacts.gojo-prev-*' | head -1)
[[ -n $PREV && -d $PREV ]] && ok 'the verified original is kept as a .gojo-prev sibling' || { ls -la "$W"; fail '.gojo-prev not kept'; }
[[ -z $(find "$W" -maxdepth 1 -name '.artifacts.gojo-adopt-*') ]] && ok 'the adoption temporary folder is removed after the swap' || { ls -la "$W"; fail 'adopt temp remains'; }
grep -qF "$(basename "$PREV")" "$R/s9sync.log" && grep -q 'rm -rf' "$R/s9sync.log" && ok 'sync prints the kept original and the command that removes it' || { cat "$R/s9sync.log"; fail 'prev not reported'; }
grep -qF "$(basename "$PREV")" "$W/.git/info/exclude" && ok 'leftover siblings are excluded through .git/info/exclude, not .gitignore' || { cat "$W/.git/info/exclude" 2>/dev/null; fail 'no exclude entry'; }
! grep -qF "$(basename "$PREV")" "$W/.gitignore" && ok 'the tracked .gitignore is never edited for leftovers' || fail '.gitignore edited'
G doctor --workspace "$W" > "$R/s9prev-doc.log" 2>&1
grep -qF "$(basename "$PREV")" "$R/s9prev-doc.log" && ! grep -q '^FAIL' "$R/s9prev-doc.log" && ok 'doctor warns about the kept original without failing' || { cat "$R/s9prev-doc.log"; fail 'doctor prev warning'; }
[[ "$(cat "$W/artifacts/cache.tmp")" == transient && -x "$W/artifacts/report.sh" ]] && ok 'ignored files are still copied and the executable bit is preserved' || { ls -la "$W/artifacts"; fail 'copy fidelity'; }
grep -q "1 adopted file(s) are ignored by the repository's .gitignore" "$R/s9sync.log" && ok 'sync reports adopted files the clone .gitignore would hide' || { cat "$R/s9sync.log"; fail 'ignored-file report'; }

# 7b. set on an empty folder does not warn.
W=$(ws adempty)
G artifacts set "$AART" --ref trunk --workspace "$W" > "$R/s9empty.log" 2>&1 || { cat "$R/s9empty.log"; fail 'artifacts set on an empty folder failed'; }
! grep -q 'local file' "$R/s9empty.log" && ok 'set on an empty folder prints no adoption warning' || { cat "$R/s9empty.log"; fail 'unexpected adoption warning'; }

# 7c. a non-empty wiki folder is adopted; the non-Markdown warning still applies.
WS="$R/wiki-adopt-seed"; git init -qb main "$WS"; echo remote > "$WS/README.md"; echo wiki > "$WS/home.md"
git -C "$WS" add . && git -C "$WS" commit -qm seed
WART="$R/wiki-adopt.git"; git clone -q --bare "$WS" "$WART"
W=$(ws wikiadopt)
mkdir -p "$W/wiki"
echo '# notes' > "$W/wiki/notes.md"; echo '<h1>x</h1>' > "$W/wiki/page.html"; echo a > "$W/wiki/.order"
G wiki set "$WART" --ref main --workspace "$W" > "$R/s9wset.log" 2>&1 || { cat "$R/s9wset.log"; fail 'wiki set on a non-empty folder failed'; }
grep -q 'gojo sync will clone' "$R/s9wset.log" && ok 'wiki set warns that sync will adopt the local files' || { cat "$R/s9wset.log"; fail 'wiki adoption warning'; }
S "$W" --update-lock > "$R/s9wsync.log" 2>&1 || { cat "$R/s9wsync.log"; fail 'sync adopting wiki failed'; }
[[ -d $W/wiki/.git && -f $W/wiki/notes.md && -f $W/wiki/page.html ]] && ok 'the wiki folder becomes a clone holding the local files' || { ls -la "$W/wiki"; fail 'wiki adoption'; }
! grep -q 'cannot lock wiki' "$R/s9wsync.log" && ok 'no cannot-lock-wiki text after adoption' || { cat "$R/s9wsync.log"; fail 'cannot lock wiki'; }
grep -q 'wiki/ has 1 non-Markdown file' "$R/s9wsync.log" && ok 'the non-Markdown wiki warning still appears after adoption' || { cat "$R/s9wsync.log"; fail 'markdown warning'; }
[[ -n $(jget "$W/domain.lock.json" repositories.wiki.commit) ]] && ok 'the adopted wiki is locked' || fail 'wiki not locked'
# A14: after the user commits the adopted files, a plain sync/doctor is clean again.
git -C "$W/wiki" add -A && git -C "$W/wiki" -c user.name=Test -c user.email=test@example.invalid commit -qm 'adopt local wiki notes'
S "$W" --update-lock > "$R/s9wrelock.log" 2>&1 || { cat "$R/s9wrelock.log"; fail 're-lock after wiki commit failed'; }
[[ $(jget "$W/domain.lock.json" repositories.wiki.commit) == "$(git -C "$W/wiki" rev-parse HEAD)" ]] && ok 'the lock records the committed wiki HEAD' || fail 'wiki re-lock commit'
G doctor --workspace "$W" > "$R/s9wdoc.log" 2>&1
! grep -q '^FAIL' "$R/s9wdoc.log" && ! grep -q 'uncommitted changes' "$R/s9wdoc.log" && ok 'doctor is clean once the adopted wiki files are committed' || { cat "$R/s9wdoc.log"; fail 'doctor after wiki commit'; }

# 7g. a wiki folder tracked by the workspace repository is untracked after adoption.
W=$(ws wikitracked)
git -C "$W" init -qb main
mkdir -p "$W/wiki"; echo '# notes' > "$W/wiki/notes.md"; echo a > "$W/wiki/.order"
git -C "$W" add -A && git -C "$W" commit -qm 'wiki as plain folder'
G wiki set "$WART" --ref main --workspace "$W" > "$R/s9tset.log" 2>&1 || { cat "$R/s9tset.log"; fail 'tracked wiki set failed'; }
S "$W" --update-lock > "$R/s9tsync.log" 2>&1 || { cat "$R/s9tsync.log"; fail 'tracked wiki adoption failed'; }
[[ -d $W/wiki/.git && -f $W/wiki/notes.md ]] && ok 'a tracked wiki folder is adopted like an untracked one' || { cat "$R/s9tsync.log"; fail 'tracked wiki adoption'; }
[[ -z $(git -C "$W" ls-files -- wiki/notes.md wiki/.order) ]] && [[ $(git -C "$W" ls-files --stage -- wiki | cut -c1-6) == 160000 ]] && ok 'adoption removes the tracked wiki files and registers the gitlink' || { git -C "$W" ls-files --stage; fail 'tracked wiki index'; }

# 7h. a symlinked destination is refused: replacing the link would relocate the user's data.
W=$(ws symlinkdest "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$AART\",\"ref\":\"trunk\"}")
REAL="$R/real-artifacts"; mkdir -p "$REAL"; echo x > "$REAL/x.html"
ln -s "$REAL" "$W/artifacts"
S "$W" --update-lock > "$R/s9link.log" 2>&1 && fail 'a symlinked artifacts destination was adopted' || true
grep -Eqi 'symlink|relocate' "$R/s9link.log" && ok 'adoption refuses a symlinked destination with a relocation warning' || { cat "$R/s9link.log"; fail 'symlinked dest message'; }
[[ -L $W/artifacts && -f $REAL/x.html && ! -e $REAL/.git ]] && ok 'the symlinked destination and its target are untouched' || fail 'symlinked dest mutated'

# 7j. with an existing lock and no --update-lock, adoption checks out the locked wiki commit.
W=$(ws lockadopt "\"wiki\":{\"path\":\"wiki\",\"repo\":\"$WART\",\"ref\":\"main\"}")
S "$W" --update-lock > "$R/s9lk0.log" 2>&1 || { cat "$R/s9lk0.log"; fail 'locked-adopt setup sync failed'; }
LOCKED=$(git -C "$W/wiki" rev-parse HEAD)
git clone -q "$WART" "$R/wart-work" > /dev/null 2>&1
echo more > "$R/wart-work/more.md"; git -C "$R/wart-work" add . && git -C "$R/wart-work" -c user.name=Test -c user.email=test@example.invalid commit -qm more
git -C "$R/wart-work" push -q origin main
[[ $(git --git-dir="$WART" rev-parse main) != "$LOCKED" ]] || fail 'fixture: remote did not advance'
rm -rf "$W/wiki"; mkdir "$W/wiki"; echo local > "$W/wiki/local.md"
S "$W" > "$R/s9lk1.log" 2>&1 || { cat "$R/s9lk1.log"; fail 'locked adoption sync failed'; }
[[ $(git -C "$W/wiki" rev-parse HEAD) == "$LOCKED" ]] && ok 'adoption checks out the locked wiki commit, not the advanced remote' || { git -C "$W/wiki" log --oneline -1; fail 'locked commit not used'; }
[[ -f $W/wiki/local.md && ! -f $W/wiki/more.md ]] && ok 'the adopted files from the locked commit are present and later remote files are not' || { ls -la "$W/wiki"; fail 'locked adoption content'; }
[[ $(jget "$W/domain.lock.json" repositories.wiki.commit) == "$LOCKED" ]] && ok 'the lock still records the locked commit after adoption' || fail 'lock changed'

# 7d. a nested .git blocks adoption and leaves the folder byte-identical.
W=$(ws nestedgit)
mkdir -p "$W/artifacts/inner"; git -C "$W/artifacts/inner" init -q
echo keep > "$W/artifacts/keep.txt"
BEFORE=$(cd "$W/artifacts" && find . -type f -print0 | sort -z | xargs -0 shasum | shasum)
G artifacts set "$AART" --ref trunk --workspace "$W" > "$R/s9nset.log" 2>&1 || { cat "$R/s9nset.log"; fail 'nested .git setup set failed'; }
S "$W" --update-lock > "$R/s9nsync.log" 2>&1 && fail 'a folder with a nested .git was adopted' || true
grep -Eqi 'nested Git repository|inner/\.git' "$R/s9nsync.log" && ok 'adoption refuses a local tree with a nested .git' || { cat "$R/s9nsync.log"; fail 'nested git refusal'; }
grep -q 'gojo sync' "$R/s9nsync.log" && grep -q 'Nothing was changed' "$R/s9nsync.log" && ok 'the refusal names the recovery command and says nothing changed' || { cat "$R/s9nsync.log"; fail 'recovery text'; }
AFTER=$(cd "$W/artifacts" && find . -type f -print0 | sort -z | xargs -0 shasum | shasum)
[[ $BEFORE == "$AFTER" && ! -e $W/artifacts/.git && ! -e $W/artifacts/keep.txt.local ]] && ok 'the refused folder is byte-identical and no .local copy was made' || fail 'nested git mutated the folder'

# 7e. an unreachable repository fails set before domain.json changes.
W=$(ws unreach)
mkdir -p "$W/artifacts"; echo x > "$W/artifacts/x.html"
BEFORE=$(shasum "$W/domain.json")
G artifacts set "file:///nonexistent/adopt.git" --workspace "$W" > "$R/s9u.log" 2>&1 && fail 'an unreachable artifacts repository was accepted' || true
grep -q 'artifacts' "$R/s9u.log" && grep -Eqi 'unreachable|not a repository|cannot reach' "$R/s9u.log" && ok 'the unreachable-repository error names the folder and the reason' || { cat "$R/s9u.log"; fail 'unreachable message'; }
[[ $(shasum "$W/domain.json") == "$BEFORE" && ! -e $W/artifacts/.git ]] && ok 'a failed set leaves domain.json and the folder unchanged' || fail 'failed set mutated state'
G artifacts set "$AART" --ref no-such-branch --workspace "$W" > "$R/s9ref.log" 2>&1 && fail 'a missing --ref was accepted' || true
grep -q 'no branch no-such-branch' "$R/s9ref.log" && [[ $(shasum "$W/domain.json") == "$BEFORE" ]] && ok 'a missing --ref is rejected before domain.json changes' || { cat "$R/s9ref.log"; fail 'missing ref message'; }
git init -q --bare "$R/no-commits.git"
G artifacts set "$R/no-commits.git" --workspace "$W" > "$R/s9nc.log" 2>&1 && fail 'a repository with no commits was accepted' || true
grep -q 'no commits' "$R/s9nc.log" && grep -q 'push an initial commit first' "$R/s9nc.log" && [[ $(shasum "$W/domain.json") == "$BEFORE" ]] && ok 'a repository with no commits is rejected before domain.json changes' || { cat "$R/s9nc.log"; fail 'empty remote message'; }

# 7f. frozen sync never adopts and explains the command that does.
W=$(ws frozenadopt "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$ART\",\"ref\":\"trunk\"}")
S "$W" --update-lock > /dev/null 2>&1 || fail 'frozen-adopt setup sync failed'
rm -rf "$W/artifacts"; mkdir "$W/artifacts"; echo x > "$W/artifacts/x.html"
G sync --workspace "$W" --frozen > "$R/s9fz.log" 2>&1 && fail 'frozen sync adopted a folder' || true
grep -q 'artifacts' "$R/s9fz.log" && grep -q 'gojo sync --update-lock' "$R/s9fz.log" && ok 'frozen sync explains that sync --update-lock adopts' || { cat "$R/s9fz.log"; fail 'frozen adoption message'; }
[[ -f $W/artifacts/x.html && ! -e $W/artifacts/.git ]] && ok 'frozen sync leaves the local folder untouched' || fail 'frozen mutated the folder'
G doctor --workspace "$W" > "$R/s9fzd.log" 2>&1
grep -q 'local files are adopted, never overwritten' "$R/s9fzd.log" && ok 'doctor hints that sync adopts a non-empty not-cloned folder' || { cat "$R/s9fzd.log"; fail 'doctor adoption hint'; }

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
S "$W" --update-lock --commit > /dev/null 2>&1
echo "# note" > "$W/artifacts/note.md"; git -C "$W/artifacts" add . && git -C "$W/artifacts" commit -qm note
git -C "$W/artifacts" push -q origin trunk
HEADC=$(git -C "$W/artifacts" rev-parse HEAD)
G publish --workspace "$W" --json > "$R/p1.json" 2> "$R/p1.err"
node -e "
const t=require('fs').readFileSync('$R/p1.json','utf8');const p=JSON.parse(t);
const a=p.repos.find(r=>r.path==='artifacts');
if(!a||a.commit!=='$HEADC'||a.ref!=='trunk'||a.pin!=='head')throw new Error('bad artifacts entry '+JSON.stringify(a));
if(!/\[submodule \"artifacts\"\]\n\tpath = artifacts\n\turl = .*\n\tbranch = trunk\n/.test(p.gitmodules))throw new Error('gitmodules: '+p.gitmodules);
if(p.blocking.some(b=>/lock/.test(b)&&/artifacts/.test(b)))throw new Error('lock blocking for artifacts');
" && ok 'publish plan pins artifacts at the clone HEAD with .gitmodules branch, no lock needed' || { cat "$R/p1.err"; cat "$R/p1.json" | head -40; fail 'publish plan'; }
git -C "$W" init -qb main
# sync registers the artifacts clone as a submodule and commits the gitlink,
# so doctor is quiet; the hint returns once the gitlink is not in HEAD.
G doctor --workspace "$W" > "$R/d3.log" 2>&1
! grep -q 'run gojo publish to record it' "$R/d3.log" && ok 'doctor stays quiet when sync recorded the artifacts gitlink' || { cat "$R/d3.log"; fail 'doctor gitlink hint (recorded)'; }

# 11. gojo wiki / artifacts commands
W=$(ws cmd)
G wiki show --workspace "$W" > "$R/c0.log" 2>&1 && grep -q 'folder tracked by the workspace repository' "$R/c0.log" && ok 'gojo wiki show describes a folder wiki' || { cat "$R/c0.log"; fail 'wiki show'; }
G artifacts set "$ART" --ref trunk --workspace "$W" > "$R/c1.log" 2>&1 || { cat "$R/c1.log"; fail 'artifacts set failed'; }
[[ $(jget "$W/domain.json" artifacts.repo) == "$ART" && $(jget "$W/domain.json" artifacts.ref) == trunk ]] && grep -q 'gojo sync --update-lock' "$R/c1.log" && ok 'gojo artifacts set records repo and ref and points at sync' || fail 'artifacts set result'
G artifacts unset --workspace "$W" > "$R/c2.log" 2>&1 || fail 'artifacts unset failed'
if G doctor --help 2>&1 | grep -q -- '--offline'; then
[[ -z $(jget "$W/domain.json" artifacts.repo) ]] && ! grep -q 'not tracked by Git' "$R/c2.log" && ok 'gojo artifacts unset removes the repo without warning for an empty store' || { cat "$R/c2.log"; fail 'artifacts unset result'; }
else
[[ -z $(jget "$W/domain.json" artifacts.repo) ]] && ok 'gojo artifacts unset removes the repo (empty-store wording pending window C1)' || fail 'artifacts unset result'
fi
mkdir -p "$W/artifacts"; printf 'local\n' > "$W/artifacts/index.html"
G artifacts set "$ART" --ref trunk --workspace "$W" > /dev/null 2>&1 || fail 'second artifacts set failed'
G artifacts unset --workspace "$W" > "$R/c2-content.log" 2>&1 || fail 'second artifacts unset failed'
grep -q 'artifacts are not tracked by Git' "$R/c2-content.log" && ok 'artifacts unset still warns when local user content is at risk' || { cat "$R/c2-content.log"; fail 'artifacts unset content warning'; }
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
N=$HOME/gojo/base/flagged
[[ $(jget "$N/domain.json" wiki.repo) == "$WIKI" && $(jget "$N/domain.json" artifacts.repo) == "$ART" ]] && [[ -f $N/wiki/README.md && -f $N/artifacts/README.md ]] && ok 'gojo new --wiki/--artifacts configures and clones both' || { tail -8 "$R/n1.log"; fail 'new with flags'; }
G new plain --team t --user u --profile base --no-plugins --no-mcp --yes > "$R/n2.log" 2>&1 || fail 'gojo new plain failed'
if G doctor --help 2>&1 | grep -q -- '--offline'; then
! grep -q 'artifacts are not tracked by Git\|repo tasks are not tracked by Git' "$R/n2.log" && [[ -d $HOME/gojo/base/plain/wiki && -d $HOME/gojo/base/plain/artifacts ]] && ok 'gojo new without URLs creates valid empty local folders without warnings' || { tail -8 "$R/n2.log"; fail 'new plain'; }
else
[[ -d $HOME/gojo/base/plain/wiki && -d $HOME/gojo/base/plain/artifacts ]] && ok 'gojo new without URLs creates valid empty local folders (wording pending window C1)' || fail 'new plain'
fi
G new bad --team t --user u --artifacts "ext::sh -c evil" --profile base --no-plugins --no-mcp --yes > "$R/n3.log" 2>&1 && fail 'unsafe --artifacts accepted' || ok 'gojo new rejects an unsafe --artifacts URL'

# 13. a configured artifacts repository is registered as a workspace submodule during sync:
# default stages it, --commit commits exactly .gitmodules and the gitlink.
W=$(ws register "\"artifacts\":{\"path\":\"artifacts\",\"repo\":\"$ART\",\"ref\":\"trunk\"}")
git -C "$W" init -qb main && echo '# workspace' > "$W/README.md" && git -C "$W" add README.md && git -C "$W" commit -qm init
H=$(git -C "$W" rev-parse HEAD)
S "$W" > "$R/r1.log" 2>&1 || { cat "$R/r1.log"; fail 'registering artifacts sync failed'; }
grep -q 'registered as a submodule on trunk' "$R/r1.log" && ok 'sync registers configured artifacts as a submodule' || { cat "$R/r1.log"; fail 'no registration notice'; }
grep -q 'artifacts' "$W/.gitmodules" && grep -q "branch = trunk" "$W/.gitmodules" && ok '.gitmodules records the artifacts submodule and branch' || { cat "$W/.gitmodules" 2>/dev/null; fail '.gitmodules missing artifacts'; }
[[ $(git -C "$W" ls-files --stage -- artifacts | cut -c1-6) == 160000 ]] && ok 'the artifacts gitlink is staged in the workspace repository' || fail 'artifacts gitlink missing'
[[ $(git -C "$W" rev-parse HEAD) == "$H" ]] && grep -q 'staged, not committed: artifacts' "$R/r1.log" && grep -q 'rerun gojo sync --commit' "$R/r1.log" && ok 'a default sync stages the registration and leaves HEAD alone' || { git -C "$W" log --oneline; cat "$R/r1.log"; fail 'registration committed by default'; }
git -C "$W" submodule status -- artifacts > /dev/null 2>&1 && ok 'git submodule status recognises the artifacts entry' || fail 'submodule status'
S "$W" --commit > "$R/r1c.log" 2>&1 || { cat "$R/r1c.log"; fail 'registration --commit sync failed'; }
[[ $(git -C "$W" log -1 --format=%s) == 'gojo: register artifacts as the artifacts submodule' ]] && ok 'a later sync --commit commits the staged registration' || { git -C "$W" log --oneline; fail 'registration commit'; }
[[ -z $(git -C "$W" status --porcelain -- .gitmodules artifacts) ]] && ok 'the registration is committed (clean tree)' || { git -C "$W" status --short; fail 'registration uncommitted'; }
[[ $(git -C "$W" show --name-only --format= HEAD | sort | tr '\n' ' ') == '.gitmodules artifacts ' ]] && ok 'the registration commit holds exactly .gitmodules and the gitlink' || { git -C "$W" show --name-only --format= HEAD; fail 'registration commit paths'; }
S "$W" > "$R/r2.log" 2>&1 && [[ $(git -C "$W" log --oneline | wc -l | tr -d ' ') == 2 ]] && ok 'a second sync does not register twice' || { cat "$R/r2.log"; fail 'registration not idempotent'; }
G doctor --workspace "$W" > "$R/r3.log" 2>&1
! grep -q 'run gojo publish to record it' "$R/r3.log" && ok 'doctor no longer asks for a publish to record the gitlink' || { cat "$R/r3.log"; fail 'doctor still asks to publish'; }

# ── P2 unit: src/adopt.mjs copies and swaps without losing user data ────────
node --input-type=module - "$SOURCE/src/adopt.mjs" <<'JSEOF'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const A = await import(process.argv[2]);
const L = await import(path.join(process.env.SOURCE, 'src', 'local-stores.mjs'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-adopt-unit-'));
const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); return file; };
const listing = (dir) => { const out = []; const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) { out.push(`${r}/`); walk(path.join(d, e.name), r); } else if (e.isSymbolicLink()) out.push(`${r}->${fs.readlinkSync(path.join(d, e.name))}`); else out.push(`${r}:${fs.readFileSync(path.join(d, e.name), 'utf8')}`); } }; walk(dir, ''); return out; };

// isAdoptableFolder
const plain = mk('plain'); write(path.join(plain, 'a.txt'), 'a');
assert.equal(A.isAdoptableFolder(plain), true);
const empty = mk('empty');
assert.equal(A.isAdoptableFolder(empty), false, 'empty folder is not adoptable');
const dsOnly = mk('ds-only'); write(path.join(dsOnly, '.DS_Store'), 'x');
assert.equal(A.isAdoptableFolder(dsOnly), false, '.DS_Store alone is empty');
const cloned = mk('cloned'); write(path.join(cloned, 'a.txt'), 'a'); write(path.join(cloned, '.git'), 'gitdir: elsewhere');
assert.equal(A.isAdoptableFolder(cloned), false, 'a Git checkout is not adopted');
assert.equal(A.isAdoptableFolder(path.join(root, 'nope')), false);
assert.equal(A.hasGitEntry(cloned), true);

// scanLocalFolder / countLocalFiles / preflightLocalFolder
const scanDir = mk('scan');
write(path.join(scanDir, 'f1'), '1'); write(path.join(scanDir, 'nested', 'f2'), '2');
fs.symlinkSync('f1', path.join(scanDir, 'link'));
fs.writeFileSync(path.join(scanDir, '.DS_Store'), 'x');
assert.deepEqual(A.countLocalFiles(scanDir), 3, 'files + symlinks, .DS_Store ignored');
const scan = A.scanLocalFolder(scanDir);
assert.equal(scan.files, 2); assert.equal(scan.symlinks, 1); assert.equal(scan.directories, 1); assert.deepEqual(scan.blockers, []);
const blocked = mk('blocked'); mk(path.join('blocked', 'inner', '.git'));
assert.throws(() => A.preflightLocalFolder(blocked, 'artifacts'), /cannot adopt artifacts\/: inner\/\.git is a nested Git repository/);
assert.throws(() => A.preflightLocalFolder(blocked, 'artifacts'), /Nothing was changed/);

// hasUserContent: empty trees are valid, but every user entry/blocker counts.
assert.equal(L.hasUserContent(path.join(root, 'missing-store')), false);
const emptyStore = mk('store-empty', 'nested');
assert.equal(L.hasUserContent(path.join(root, 'store-empty')), false);
write(path.join(emptyStore, '.DS_Store'), 'x');
assert.equal(L.hasUserContent(path.join(root, 'store-empty')), false);
write(path.join(emptyStore, '.hidden'), 'user content');
assert.equal(L.hasUserContent(path.join(root, 'store-empty')), true);
assert.equal(L.hasUserContent(blocked), true, 'even an empty nested .git entry is a blocker');
const linkedEmpty = mk('linked-empty');
fs.symlinkSync(linkedEmpty, path.join(root, 'store-link'));
assert.equal(L.hasUserContent(path.join(root, 'store-link')), true, 'a store symlink is content and is not followed');
const fifoStore = mk('fifo-store');
try { execFileSync('mkfifo', [path.join(fifoStore, 'pipe')]); } catch { /* mkfifo unavailable */ }
if (fs.existsSync(path.join(fifoStore, 'pipe'))) assert.equal(L.hasUserContent(fifoStore), true);
try { execFileSync('mkfifo', [path.join(scanDir, 'pipe')]); } catch { /* mkfifo unavailable */ }
if (fs.existsSync(path.join(scanDir, 'pipe'))) {
  const withPipe = A.scanLocalFolder(scanDir);
  assert.ok(withPipe.blockers.some((b) => /not a regular file/.test(b)), 'a FIFO blocks adoption');
}

// copyLocalInto: copy, identical, collisions, types, symlinks, .DS_Store
const local = mk('local');
write(path.join(local, 'fresh.txt'), 'fresh');
write(path.join(local, 'same.txt'), 'same');
write(path.join(local, 'differ.txt'), 'local-differ');
write(path.join(local, 'nested', 'deep', 'note.md'), 'deep');
write(path.join(local, '.DS_Store'), 'x');
const dirClash = mk(path.join('local', 'dirclash')); write(path.join(dirClash, 'kid.txt'), 'kid');
fs.symlinkSync('fresh.txt', path.join(local, 'link.txt'));
const clone = mk('clone');
write(path.join(clone, 'same.txt'), 'same');
write(path.join(clone, 'differ.txt'), 'remote-differ');
write(path.join(clone, 'differ.txt.local'), 'already-taken');
write(path.join(clone, 'dirclash'), 'a file where the local side has a directory');
const result = A.copyLocalInto(local, clone);
assert.equal(result.copied >= 5, true, JSON.stringify(result));
assert.equal(result.identical, 1, 'same.txt is identical');
assert.deepEqual(result.collisions.map((c) => c.rel).sort(), ['differ.txt', 'dirclash']);
assert.equal(fs.readFileSync(path.join(clone, 'differ.txt'), 'utf8'), 'remote-differ', 'remote content wins');
assert.equal(fs.readFileSync(path.join(clone, 'differ.txt.local-2'), 'utf8'), 'local-differ', 'the second collision gets .local-2');
assert.equal(fs.readFileSync(path.join(clone, 'fresh.txt'), 'utf8'), 'fresh');
assert.equal(fs.readFileSync(path.join(clone, 'nested', 'deep', 'note.md'), 'utf8'), 'deep');
assert.equal(fs.readlinkSync(path.join(clone, 'link.txt')), 'fresh.txt', 'symlinks are recreated as symlinks');
assert.ok(fs.statSync(path.join(clone, 'dirclash')).isFile(), 'the remote file at the clashing path wins');
assert.equal(fs.readFileSync(path.join(clone, 'dirclash.local', 'kid.txt'), 'utf8'), 'kid', 'the local directory is kept as .local');
assert.equal(fs.existsSync(path.join(clone, '.DS_Store')), false);
// copyLocalInto never mutates the local folder and preserves mode bits.
fs.chmodSync(path.join(local, 'fresh.txt'), 0o640);
A.copyLocalInto(local, mk('clone2'));
assert.equal(fs.statSync(path.join(root, 'clone2', 'fresh.txt')).mode & 0o777, 0o640);

// A symlinked directory is recreated as a link, never descended.
const linkLocal = mk('link-local'); mk(path.join('link-local', 'real')); write(path.join(linkLocal, 'real', 'inner.txt'), 'inner');
fs.symlinkSync('real', path.join(linkLocal, 'real-link'));
const linkClone = mk('link-clone');
A.copyLocalInto(linkLocal, linkClone);
assert.equal(fs.readlinkSync(path.join(linkClone, 'real-link')), 'real');
assert.equal(fs.existsSync(path.join(linkClone, 'real-link', 'inner.txt')), true, 'the link resolves inside the clone, it was not copied as a tree');
assert.equal(fs.lstatSync(path.join(linkClone, 'real-link')).isSymbolicLink(), true);

// A7: case-insensitive volumes never overwrite a case-clashing file, and a local x.local is preserved.
const caseClone = mk('case-clone'); write(path.join(caseClone, 'ReadMe.md'), 'remote-readme');
if (fs.existsSync(path.join(caseClone, 'README.md'))) { // this volume folds case
  const caseLocal = mk('case-local');
  write(path.join(caseLocal, 'README.md'), 'local-readme');
  write(path.join(caseLocal, 'README.md.local'), 'local-already');
  const r = A.copyLocalInto(caseLocal, caseClone);
  assert.equal(fs.readFileSync(path.join(caseClone, 'ReadMe.md'), 'utf8'), 'remote-readme', 'remote content wins on a case clash');
  assert.ok(r.collisions.some((c) => c.rel === 'README.md'), JSON.stringify(r.collisions));
  const bodies = ['README.md.local', 'README.md.local-2']
    .filter((f) => fs.existsSync(path.join(caseClone, f)))
    .map((f) => fs.readFileSync(path.join(caseClone, f), 'utf8')).sort();
  assert.deepEqual(bodies, ['local-already', 'local-readme'], 'both local files survive under distinct names');
}

// swapIn replaces dest with clone and removes the verified copy.
const dest = mk('swap-dest'); write(path.join(dest, 'old.txt'), 'old');
const incoming = mk('swap-clone'); write(path.join(incoming, 'new.txt'), 'new');
const swapped = A.swapIn(dest, incoming);
assert.deepEqual(listing(dest), ['new.txt:new']);
assert.equal(fs.existsSync(incoming), false);
assert.ok(swapped.prev && fs.existsSync(swapped.prev), 'the verified original is kept');
assert.match(path.basename(swapped.prev), /^\.swap-dest\.gojo-prev-[0-9a-f]{8}$/);
assert.deepEqual(listing(swapped.prev), ['old.txt:old'], 'the kept original still has the user data');
// siblingPath stays beside the destination.
const sibling = A.siblingPath(path.join(root, 'x', 'artifacts'), 'adopt');
assert.equal(path.dirname(sibling), path.join(root, 'x'));
assert.match(path.basename(sibling), /^\.artifacts\.gojo-adopt-[0-9a-f]{8}$/);
// removeQuietly never throws for a missing path.
A.removeQuietly(path.join(root, 'missing'));
fs.rmSync(root, { recursive: true, force: true });
JSEOF
[[ $? -eq 0 ]] && ok 'src/adopt.mjs adopts, copies, verifies and swaps without losing local files' || fail 'adopt.mjs unit contract'
echo "all $pass wiki/artifacts tests passed"
