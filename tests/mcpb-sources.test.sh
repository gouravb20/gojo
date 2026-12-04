#!/bin/bash
set -uo pipefail

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
R="$(dirname "$R")/$(basename "$R")" # normalize TMPDIR trailing slash
trap 'rm -rf "$R"' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home"
WS=$R/ws; mkdir -p "$WS/repos/group"
PROF=$WS/.gojo/profile; mkdir -p "$PROF"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$WS" ECHO_API_TOKEN=dummy
unset GOJO_PROFILE GOJO_CONFIG_HOME
OS_NAME=$(node -p "process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'")

sha() { python3 -I -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"; }
G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }
# Two independent bundle repositories: one environment-owned, one workspace-owned.
R1=$R/repo-one; mkdir -p "$R1/packages/nested"; git -C "$R1" init -qb main
python3 "$SOURCE/tests/fixtures/make_bundle.py" "$R1/packages/nested/alpha.mcpb" --name alpha --version 1.0.0 >/dev/null
commit "$R1" alpha-one; A1=$(sha "$R1/packages/nested/alpha.mcpb")
R2=$R/repo-two; mkdir "$R2"; git -C "$R2" init -qb main
python3 "$SOURCE/tests/fixtures/make_bundle.py" "$R2/beta.mcpb" --name beta --version 1.0.0 >/dev/null
commit "$R2" beta-one; B1=$(sha "$R2/beta.mcpb"); B1COMMIT=$(git -C "$R2" rev-parse HEAD)
python3 -I - "$WS" "$R1" "$R2" "$A1" "$B1" "$B1COMMIT" <<'PY'
import json,sys
ws,r1,r2,a1,b1,b1commit=sys.argv[1:]
prof=ws+'/.gojo/profile'
manifest={'schemaVersion':1,'name':'test-env','version':'1','features':{},'sync':{'plugins':False,'mcp':False},
          'bundleSources':[{'repository':r1,'ref':'main','path':'packages'}]}
json.dump(manifest,open(prof+'/gojo.json','w'),indent=2)
def route(sha): return {'mcpb':'./bundles/PLACEHOLDER','sha256':sha,'user_config':{'api_token':'${ECHO_API_TOKEN}'},'requiredEnv':['ECHO_API_TOKEN']}
a=route(a1); a['mcpb']=f'./bundles/alpha-1.0.0-{a1[:8]}.mcpb'
b=route(b1); b['mcpb']=f'./bundles/beta-1.0.0-{b1[:8]}.mcpb'
json.dump({'servers':{'alpha':a,'beta':b}},open(prof+'/mcp-catalog.json','w'),indent=2)
domain={'schemaVersion':1,'profile':{'name':'test-env','source':'workspace','path':'.gojo/profile'},'skills':[],
        'mcp':{'enabled':True,'servers':['alpha','beta'],'bundleSources':[{'repository':r2,'commit':b1commit,'path':'.'}]}}
json.dump(domain,open(ws+'/domain.json','w'),indent=2)
PY
G mcp bundle sync > "$R/sync.log" 2>&1 || { cat "$R/sync.log"; fail 'bundle source sync failed'; }
CACHE=$(find "$GOJO_STATE_DIR/bundle-files" -type d -name bundles | head -1)
[[ -f "$CACHE/alpha-1.0.0-${A1:0:8}.mcpb" ]] && ok 'environment Git source installs a recursively discovered bundle' || fail 'environment source bundle'
[[ -f "$CACHE/beta-1.0.0-${B1:0:8}.mcpb" ]] && ok 'workspace mcp.bundleSources installs its bundle' || fail 'workspace source bundle'
[[ ! -d "$PROF/bundles" ]] && ok 'remote files stay in state cache, not the environment package' || fail 'environment mutated'
G mcp bundle list > "$R/list.log" 2>&1 || { cat "$R/list.log"; fail 'cached routes cannot be described'; }
[[ "$(grep -c ' ok$' "$R/list.log")" == 2 ]] && ok 'engine resolves both catalog routes from the remote cache' || { cat "$R/list.log"; fail 'route resolution'; }
# Advancing a ref adds content-addressed versions but never deletes a pinned old one.
python3 "$SOURCE/tests/fixtures/make_bundle.py" "$R1/packages/nested/alpha.mcpb" --name alpha --version 2.0.0 >/dev/null
commit "$R1" alpha-two; A2=$(sha "$R1/packages/nested/alpha.mcpb")
python3 "$SOURCE/tests/fixtures/make_bundle.py" "$R2/beta.mcpb" --name beta --version 2.0.0 >/dev/null
commit "$R2" beta-two
G mcp bundle sync > "$R/sync2.log" 2>&1
[[ -f "$CACHE/alpha-1.0.0-${A1:0:8}.mcpb" && -f "$CACHE/alpha-2.0.0-${A2:0:8}.mcpb" ]] && ok 'ref update adds a version without pruning the old pinned bundle' || fail 'version retention'
grep -q "repo-two@${B1COMMIT:0:12}" "$R/sync2.log" && ok 'commit-pinned source does not follow the advanced branch' || { cat "$R/sync2.log"; fail 'commit pin'; }
G mcp bundle list > "$R/list2.log" 2>&1
[[ "$(grep -c ' ok$' "$R/list2.log")" == 2 ]] && ok 'catalog pins remain valid after the source ref advances' || fail 'pins after update'
# configure performs the same installation and restores a deleted cache file.
rm "$CACHE/beta-1.0.0-${B1:0:8}.mcpb"
G configure -y > "$R/configure.log" 2>&1 || { tail -20 "$R/configure.log"; fail 'configure failed'; }
[[ -f "$CACHE/beta-1.0.0-${B1:0:8}.mcpb" ]] && ok 'gojo configure materializes declared bundle sources' || fail 'configure bundle sync'
# Corrupting a cached bundle is detected by the catalog's SHA pin.
printf 'corrupt' >> "$CACHE/beta-1.0.0-${B1:0:8}.mcpb"
if G mcp bundle list > "$R/corrupt.log" 2>&1; then fail 'corrupt cached bundle accepted'; fi
grep -q 'catalog pins' "$R/corrupt.log" && ok 'cached bundle SHA-256 mismatch is rejected' || { cat "$R/corrupt.log"; fail 'sha validation'; }
G mcp bundle sync >/dev/null 2>&1
# A source path can name one exact bundle file; non-bundle files are refused.
python3 -I - "$PROF/gojo.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['bundleSources'][0]['path']='packages/nested/alpha.mcpb'; json.dump(d,open(p,'w'))
PY
G mcp bundle sync > "$R/file.log" 2>&1 && grep -q 'repo-one' "$R/file.log" && ok 'source path can point at one exact .mcpb file' || { cat "$R/file.log"; fail 'single-file source'; }
printf 'not a bundle' > "$R1/README.txt"; commit "$R1" readme
python3 -I - "$PROF/gojo.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['bundleSources'][0]['path']='README.txt'; json.dump(d,open(p,'w'))
PY
if G mcp bundle sync > "$R/notbundle.log" 2>&1; then fail 'non-bundle file accepted'; fi
grep -q 'is not a .mcpb file' "$R/notbundle.log" && ok 'single-file source must be a .mcpb' || { cat "$R/notbundle.log"; fail 'non-bundle validation'; }
# A missing source path fails rather than silently installing zero bundles.
python3 -I - "$PROF/gojo.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['bundleSources'][0]['path']='missing'; json.dump(d,open(p,'w'))
PY
if G mcp bundle sync > "$R/missing.log" 2>&1; then fail 'missing source path accepted'; fi
grep -q 'does not exist' "$R/missing.log" && ok 'missing source path fails clearly' || fail 'missing path validation'
echo "PASS: $pass MCPB source tests"
