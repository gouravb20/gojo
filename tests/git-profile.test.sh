#!/bin/bash
# Profiles kept in folders of a Git repository: domain.json profile.path for a Git source.
set -uo pipefail
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle
mkdir -p "$B" "$R/home" "$R/bin"
cp "$SOURCE"/{gojo.mjs,package.json,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{src,profiles,mcp,skills} "$B/"
export HOME="$R/home" GOJO_CONFIG_HOME="$R/config" GOJO_STATE_DIR="$R/state"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/workspaces"
export GIT_CONFIG_GLOBAL="$R/gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
export SSH_CALLS="$R/ssh-calls" GIT_CALLS="$R/git-calls" PYTHON_CALLS="$R/python-calls"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_STRICT GOJO_MCP_PACKAGES SSH_AUTH_SOCK
G() { node "$B/gojo.mjs" "$@"; }
printf '#!/bin/bash\nexec node "%s/gojo.mjs" "$@"\n' "$B" > "$R/bin/gojo"; chmod +x "$R/bin/gojo"
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
check_rc() {
  local expected=$1 label=$2
  shift 2
  "$@"; local rc=$?
  [[ $rc -eq $expected ]] || fail "$label (expected exit $expected, got $rc)"
}

# Setup's only SSH interaction is this local stub; it never contacts the host.
cat > "$R/bin/ssh" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "$SSH_CALLS"
printf 'authenticated, no shell access\n' >&2
exit 1
SH
chmod +x "$R/bin/ssh"
SYSTEM_PATH=$PATH
export PATH="$R/bin:$PATH"
check_rc 0 'workspace fixture' G new offline --team acme --user alice --no-plugins --no-mcp --yes >"$R/new.out" 2>"$R/new.err"
W=$GOJO_WORKSPACE_HOME/base/offline

export PATH="$R/bin:$PATH"
json() { node -p "const d=JSON.parse(require('fs').readFileSync('$1','utf8'));$2"; }
edit() { node -e "const f='$1',d=JSON.parse(require('fs').readFileSync(f));$2;require('fs').writeFileSync(f,JSON.stringify(d,null,2)+'\n')"; }

# One repository, two profiles, nothing at the top level.
P=$R/profiles-repo; URL=file://$P
git -c init.defaultBranch=main init -q "$P"
mkprofile() { # mkprofile FOLDER ROUTE
  mkdir -p "$P/$1"
  printf '{"schemaVersion":1,"name":"%s","features":{},"sync":{"plugins":false,"mcp":false}}\n' "${1##*/}" > "$P/$1/gojo.json"
  printf '{"servers":{"%s":{"url":"https://%s.example.invalid/mcp"}}}\n' "$2" "$2" > "$P/$1/mcp-catalog.json"
  printf '{"plugins":[]}\n' > "$P/$1/plugins.json"
}
mkprofile acme acme-route
mkprofile beta beta-route
mkdir -p "$P/docs" "$R/outside" "$P/linked"
printf 'shared\n' > "$P/docs/readme.md"
ln -s ../docs/readme.md "$P/acme/linked.md"
printf '{"schemaVersion":1,"name":"evil"}\n' > "$R/outside/gojo.json"
ln -s "$R/outside" "$P/escape"
git -C "$P" add -A && git -C "$P" commit -qm 'two profiles'
FIRST=$(git -C "$P" rev-parse HEAD)

for name in one two root; do
  check_rc 0 "workspace $name" G new "$name" --team acme --user alice --no-plugins --no-mcp --yes >"$R/new-$name.out" 2>"$R/new-$name.err"
done
W1=$GOJO_WORKSPACE_HOME/base/one W2=$GOJO_WORKSPACE_HOME/base/two W3=$GOJO_WORKSPACE_HOME/base/root
sync_ws() { G sync --workspace "$1" --no-plugins --no-mcp "${@:2}"; }

# Refusals leave domain.json alone.
cp "$W1/domain.json" "$R/before.json"
refuse() { # refuse LABEL PATTERN ARGS...
  local label=$1 pattern=$2; shift 2
  check_rc 1 "$label" G profile use acme --workspace "$W1" "$@" >"$R/refuse.out" 2>&1
  grep -q -- "$pattern" "$R/refuse.out" || { cat "$R/refuse.out"; fail "$label: message"; }
  cmp -s "$W1/domain.json" "$R/before.json" || fail "$label: domain.json changed"
}
refuse 'no folder given' 'folders: acme, beta' --source "$URL" --ref main
refuse 'missing folder' 'no gojo.json in the folder nope' --source "$URL" --path nope --ref main
refuse 'parent folder' 'must be a folder inside the repository' --source "$URL" --path ../acme --ref main
refuse 'climbing back' 'must be a folder inside the repository' --source "$URL" --path acme/../../x --ref main
refuse 'absolute folder' 'must be a folder inside the repository' --source "$URL" --path /etc --ref main
refuse '.git folder' 'must be a folder inside the repository' --source "$URL" --path .git/hooks --ref main
refuse 'link out of the repository' 'no gojo.json in the folder escape' --source "$URL" --path escape --ref main
refuse 'path without source' 'need --source' --path acme
refuse 'local kind as source' 'must be a Git repository address' --source home
check_rc 1 '--source elsewhere' G sync --workspace "$W1" --source "$URL" >"$R/elsewhere.out" 2>&1
grep -q -- '--source is only valid with gojo profile use' "$R/elsewhere.out" || fail '--source scope'
ok 'a wrong folder, link or option is refused and domain.json stays as it was'

check_rc 0 'use folder profile' G profile use acme --workspace "$W1" --source "$URL" --path ./acme/ --ref main >"$R/use.out" 2>&1
[[ $(json "$W1/domain.json" 'JSON.stringify(d.profile)') == "{\"name\":\"acme\",\"source\":\"$URL\",\"path\":\"acme\",\"ref\":\"main\"}" ]] || fail 'declaration'
check_rc 0 'lock folder profile' sync_ws "$W1" --update-lock >"$R/lock1.out" 2>&1
[[ $(json "$W1/domain.lock.json" 'd.profile.path+" "+d.profile.commit') == "acme $FIRST" ]] || fail 'lock does not record folder and commit'
G mcps --workspace "$W1" >"$R/mcps1.out" 2>&1; grep -q acme-route "$R/mcps1.out" && ! grep -q beta-route "$R/mcps1.out" || { cat "$R/mcps1.out"; fail 'acme catalog'; }
[[ -z $(find "$GOJO_CONFIG_HOME/cache/profiles" -name readme.md -o -name linked.md) ]] || fail 'files outside the folder were cached'
ok 'gojo profile use selects one folder; the lock records it and only that folder is cached'

# A lock for one repository must not vouch for another one.
O=$R/other-repo; git -c init.defaultBranch=main init -q "$O"; printf 'x\n' > "$O/readme.md"
git -C "$O" add -A && git -C "$O" commit -qm other
cp "$W1/domain.json" "$R/before.json"
refuse 'other repository without the folder' 'no gojo.json in the folder acme' --source "file://$O" --path acme --ref main
ok 'an existing lock does not hide a wrong repository'

# Same repository, same commit, other folder: must not get the first one's cache.
edit "$W2/domain.json" "d.profile={name:'beta',source:'$URL',path:'beta',ref:'main'}"
check_rc 0 'lock second folder' sync_ws "$W2" --update-lock >"$R/lock2.out" 2>&1
G mcps --workspace "$W2" >"$R/mcps2.out" 2>&1; grep -q beta-route "$R/mcps2.out" && ! grep -q acme-route "$R/mcps2.out" || { cat "$R/mcps2.out"; fail 'beta got another profile'; }
[[ $(json "$W2/domain.lock.json" d.profile.commit) == "$FIRST" ]] || fail 'second commit'
ok 'two profiles from the same commit stay separate'

# The lock pins the version; --update-lock takes the newest.
mkprofile acme acme-route-new; git -C "$P" commit -qam 'new route'; SECOND=$(git -C "$P" rev-parse HEAD)
check_rc 0 'sync with a lock' sync_ws "$W1" >"$R/pinned.out" 2>&1
G mcps --workspace "$W1" >"$R/mcps3.out" 2>&1; ! grep -q acme-route-new "$R/mcps3.out" || fail 'the lock did not pin the profile'
rm -rf "$GOJO_CONFIG_HOME/cache/profiles" "$GOJO_STATE_DIR/profile-sources"
check_rc 0 'frozen from nothing' sync_ws "$W1" --frozen >"$R/frozen.out" 2>&1
G mcps --workspace "$W1" >"$R/mcps4.out" 2>&1; ! grep -q acme-route-new "$R/mcps4.out" && grep -q acme-route "$R/mcps4.out" || { cat "$R/mcps4.out"; fail 'fresh machine did not get the locked version'; }
check_rc 0 'offline doctor finds it' G doctor --workspace "$W1" --offline >"$R/offline.out" 2>&1 || true
grep -q '^  ok   profile acme (git)' "$R/offline.out" || { cat "$R/offline.out"; fail 'offline doctor'; }
check_rc 0 'move the lock' sync_ws "$W1" --update-lock >"$R/moved.out" 2>&1
[[ $(json "$W1/domain.lock.json" d.profile.commit) == "$SECOND" ]] || fail 'lock did not move'
G mcps --workspace "$W1" >"$R/mcps5.out" 2>&1; grep -q acme-route-new "$R/mcps5.out" || fail 'new version not used'
ok 'the lock pins a folder profile, also on a fresh machine; --update-lock takes the newest version'

# Pointing at another folder makes the lock stale.
edit "$W1/domain.json" "d.profile.path='beta'"
check_rc 1 'stale lock' sync_ws "$W1" --frozen >"$R/stale.out" 2>&1
grep -q 'update-lock' "$R/stale.out" || { cat "$R/stale.out"; fail 'stale message'; }
edit "$W1/domain.json" "d.profile.path='../x'"
check_rc 1 'bad path in domain.json' sync_ws "$W1" --update-lock >"$R/badpath.out" 2>&1
grep -q 'must be a folder inside the repository' "$R/badpath.out" || { cat "$R/badpath.out"; fail 'bad path message'; }
ok 'another folder makes the lock stale, and a bad path in domain.json is refused'

# A profile at the top level locks exactly as before.
Q=$R/root-repo; git -c init.defaultBranch=main init -q "$Q"; cp "$P/acme/gojo.json" "$P/acme/mcp-catalog.json" "$P/acme/plugins.json" "$Q/"
git -C "$Q" add -A && git -C "$Q" commit -qm root; TOP=$(git -C "$Q" rev-parse HEAD)
check_rc 0 'use top-level profile' G profile use acme --workspace "$W3" --source "file://$Q" --ref main >"$R/use3.out" 2>&1
check_rc 0 'lock top-level profile' sync_ws "$W3" --update-lock >"$R/lock3.out" 2>&1
[[ $(json "$W3/domain.lock.json" "Object.keys(d.profile).join()") == name,source,ref,commit,assetsSha256 ]] || fail 'top-level lock changed shape'
[[ -f $GOJO_CONFIG_HOME/cache/profiles/$TOP/gojo.json ]] || fail 'top-level cache moved'
ok 'a profile at the top level keeps its lock and cache as they were'

# The review and source-based trust both see the folder.
cat > "$R/surface.mjs" <<JS
import assert from 'node:assert/strict';
import { collectTrustSurface, diffTrustSurfaces } from '$B/src/trust.mjs';
const at = (path) => collectTrustSurface({ workspace: '$W3', domain: {}, catalogs: [], plugins: { plugins: [] }, selectedRoutes: [],
  profile: { name: 'acme', kind: 'git', dir: '$GOJO_CONFIG_HOME/cache/profiles/$TOP', ref: 'main', commit: '$TOP', url: '$URL', path } }, {});
const find = (s) => s.entries.find((e) => e.kind === 'profile-source');
assert.equal(find(at('acme')).path, 'acme');
assert.ok(!('path' in JSON.parse(JSON.stringify(find(at(undefined))))));
assert.deepEqual(diffTrustSurfaces(at('acme'), at('beta')).changed, ['profile-source:acme']);
JS
node "$R/surface.mjs" || fail 'trust surface'
ok 'moving to another folder shows up in the review'

echo "PASS: $pass git-profile tests"
