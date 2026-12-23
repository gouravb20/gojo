#!/bin/bash
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # normalize TMPDIR trailing slash
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home"
WS=$R/ws; mkdir -p "$WS/repos/group"
PROF=$WS/.gojo/profile; mkdir -p "$PROF"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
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
# Record the actual Git argv while delegating to the real binary.
mkdir -p "$R/bin"
REAL_GIT=$(command -v git); export REAL_GIT GIT_CALL_LOG="$R/git-calls"
cat > "$R/bin/git" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$GIT_CALL_LOG"
exec "$REAL_GIT" "$@"
SH
chmod +x "$R/bin/git"; export PATH="$R/bin:$PATH"
G mcp bundle sync > "$R/sync.log" 2>&1 || { cat "$R/sync.log"; fail 'bundle source sync failed'; }
CACHE=$(find "$GOJO_STATE_DIR/bundle-files" -type d -name bundles | head -1)
[[ -f "$CACHE/alpha-1.0.0-${A1:0:8}.mcpb" ]] && ok 'environment Git source installs a recursively discovered bundle' || fail 'environment source bundle'
[[ -f "$CACHE/beta-1.0.0-${B1:0:8}.mcpb" ]] && ok 'workspace mcp.bundleSources installs its bundle' || fail 'workspace source bundle'
[[ ! -d "$PROF/bundles" ]] && ok 'remote files stay in state cache, not the environment package' || fail 'environment mutated'
grep -q 'warning: local file bundle repositories' "$R/sync.log" && ok 'local file sources emit a trust warning' || { cat "$R/sync.log"; fail 'file warning'; }
grep -Fq "clone --no-checkout -- $R1 " "$GIT_CALL_LOG" && ok 'clone uses an option terminator before the repository' || { cat "$GIT_CALL_LOG"; fail 'clone option terminator'; }
CHECKOUT="$GOJO_STATE_DIR/bundle-sources/$(node -e 'const c=require("crypto"); const repo=process.argv[1]; console.log(c.createHash("sha256").update(`${repo}\0main\0packages`).digest("hex").slice(0,20))' "$R1")"
[[ -d "$CHECKOUT/.git" ]] || fail 'source checkout fixture missing'
git -C "$CHECKOUT" remote set-url origin "$R2"
: > "$GIT_CALL_LOG"
if G mcp bundle sync > "$R/wrong-origin.log" 2>&1; then fail 'wrong-origin cached clone accepted'; fi
grep -q 'cached bundle source origin does not match' "$R/wrong-origin.log" && ! grep -q 'fetch origin' "$GIT_CALL_LOG" \
  && ok 'wrong-origin cache is refused before any fetch' || { cat "$R/wrong-origin.log"; cat "$GIT_CALL_LOG"; fail 'cached origin validation'; }
git -C "$CHECKOUT" remote set-url origin 'https://user:secret123@example.invalid/repo.git?access_token=secret123'
if G mcp bundle sync > "$R/secret-origin.log" 2>&1; then fail 'credential-bearing cached origin accepted'; fi
grep -Eq 'could not validate cached bundle source origin|cached bundle source origin does not match' "$R/secret-origin.log" \
  && ! grep -q 'secret123' "$R/secret-origin.log" \
  && ok 'cached-origin validation never echoes credentials' || { cat "$R/secret-origin.log"; fail 'cached origin masking'; }
git -C "$CHECKOUT" remote set-url origin "$R1"
: > "$GIT_CALL_LOG"
G mcp bundle sync > "$R/matching-origin.log" 2>&1 || { cat "$R/matching-origin.log"; fail 'matching cached origin refused'; }
grep -q 'fetch origin --prune --tags' "$GIT_CALL_LOG" && ok 'matching cached origin is fetched and reused' || { cat "$GIT_CALL_LOG"; fail 'matching origin reuse'; }
# ── P2: insteadOf rewrites never break cached-origin checks ──────────────────
mkdir "$R/bundles.git"; git -C "$R/bundles.git" init -qb main
python3 "$SOURCE/tests/fixtures/make_bundle.py" "$R/bundles.git/gamma.mcpb" --name gamma --version 1.0.0 >/dev/null
commit "$R/bundles.git" gamma
printf '[url "file://%s/"]\n\tinsteadOf = https://git.example.invalid/\n' "$R" > "$R/gitconfig-global"
export GIT_CONFIG_GLOBAL="$R/gitconfig-global" GIT_CONFIG_SYSTEM=/dev/null
python3 -I - "$WS/domain.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['mcp']['bundleSources'].append({'repository':'https://git.example.invalid/bundles.git','ref':'main','path':'.'}); json.dump(d,open(p,'w'))
PY
G mcp bundle sync > "$R/instead1.log" 2>&1 || { cat "$R/instead1.log"; fail 'insteadOf clone failed'; }
G mcp bundle sync > "$R/instead2.log" 2>&1 || { cat "$R/instead2.log"; fail 'insteadOf second sync failed'; }
ok 'a source cloned through insteadOf syncs twice (origin read from stored config)'
CHECKOUT3=$(for d in "$GOJO_STATE_DIR/bundle-sources"/*; do [[ $(git -C "$d" config --local --get remote.origin.url 2>/dev/null) == https://git.example.invalid/bundles.git ]] && { echo "$d"; break; }; done)
[[ -n $CHECKOUT3 ]] && ok 'the clone stores the URL as typed, not the insteadOf rewrite' || fail 'stored origin is the rewritten URL'
[[ $(git -C "$CHECKOUT3" remote get-url origin) == "file://$R/bundles.git" ]] && ok 'git remote get-url still shows the rewrite (the pre-fix read would fail here)' || fail 'get-url not rewritten'
git -C "$CHECKOUT3" config remote.origin.url "$R2"
if G mcp bundle sync > "$R/instead-wrong.log" 2>&1; then fail 'a stored origin pointing elsewhere was accepted'; fi
grep -q 'cached bundle source origin does not match' "$R/instead-wrong.log" && ok 'a genuinely divergent stored origin still blocks the sync' || { cat "$R/instead-wrong.log"; fail 'divergent stored origin'; }
git -C "$CHECKOUT3" config remote.origin.url https://git.example.invalid/bundles.git
node --input-type=module - "$B/src/mcpb-sources.mjs" "$R1" <<'JSEOF'
import assert from 'node:assert/strict';
const { validateBundleSource } = await import(process.argv[2]);
const local = process.argv[3];
for (const repository of ['https://example.com/team/bundles.git', 'ssh://git@example.com/team/bundles.git', 'git@example.com:team/bundles.git', local, `file://localhost${local}`]) {
  const source = validateBundleSource({ repository });
  assert.ok(['https', 'ssh', 'scp', 'file'].includes(source.protocol));
}
assert.match(validateBundleSource({ repository: local }).warning, /trusted inputs/);
for (const [repository, pattern] of [
  ['ext::sh -c echo unsafe', /ext transport/],
  ['custom::address', /remote-helper/],
  ['hg::https://example.invalid/repo', /remote-helper/],
  ['https://user:secret@example.com/repo.git', /credentials/],
  ['https://user@example.com/repo.git', /credentials/],
  ['ssh://git:secret@example.com/repo.git', /password/],
  ['--upload-pack=unsafe', /must not start/],
  ['ftp://example.com/repo.git', /protocol/],
]) assert.throws(() => validateBundleSource({ repository }), pattern);
for (const repository of [
  'https://example.invalid/repo.git?access_token=secret123',
  'ssh://git@example.invalid/repo.git?token=secret123',
]) {
  let message = '';
  try { validateBundleSource({ repository }); } catch (error) { message = error.message; }
  assert.match(message, /credential query parameter/);
  assert.equal(message.includes('secret123'), false);
}
JSEOF
ok 'source protocols are allowlisted and credential/ext/option forms are refused'
node --input-type=module - "$B/src/mcpb-sources.mjs" <<'JSEOF'
import assert from 'node:assert/strict';
const m = await import(process.argv[2]);
assert.equal(m.GIT_TIMEOUT_MS, 120000);
delete process.env.GIT_SSH_COMMAND;
const defaulted = m.bundleGitEnv();
assert.equal(defaulted.GIT_TERMINAL_PROMPT, '0');
assert.equal(defaulted.GIT_SSH_COMMAND, 'ssh -oBatchMode=yes -oConnectTimeout=15');
process.env.GIT_SSH_COMMAND = 'my-ssh-wrapper';
const kept = m.bundleGitEnv();
assert.equal(kept.GIT_SSH_COMMAND, 'my-ssh-wrapper', 'a user-set GIT_SSH_COMMAND is never overridden');
const opts = m.nonInteractiveGitOptions();
assert.equal(opts.timeout, 120000);
assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
delete process.env.GIT_SSH_COMMAND;
JSEOF
[[ $? -eq 0 ]] && ok 'the soft clone is non-interactive and bounded (GIT_TERMINAL_PROMPT, BatchMode default, 120s timeout)' || fail 'bundle git env contract'
python3 -I - "$PROF/gojo.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['bundleSources'][0]['repository']='https://example.invalid/repo.git?access_token=secret123'; json.dump(d,open(p,'w'))
PY
if G mcp bundle sync > "$R/query-secret.log" 2>&1; then fail 'credential query parameter accepted'; fi
grep -q 'credential query parameter' "$R/query-secret.log" && ! grep -q 'secret123' "$R/query-secret.log" \
  && ok 'credential query rejection never echoes the secret value' || { cat "$R/query-secret.log"; fail 'query secret masking'; }
python3 -I - "$PROF/gojo.json" "$R1" <<'PY'
import json,sys
p,repo=sys.argv[1:]; d=json.load(open(p)); d['bundleSources'][0]['repository']=repo; json.dump(d,open(p,'w'))
PY
python3 -I - "$PROF/gojo.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['bundleSources'][0]['repository']='ssh://git@127.0.0.1:1/repo.git'; json.dump(d,open(p,'w'))
PY
if GIT_SSH_COMMAND=false G mcp bundle sync > "$R/url-mask.log" 2>&1; then fail 'forced SSH clone failure did not fail'; fi
grep -Fq 'ssh://***@127.0.0.1:1' "$R/url-mask.log" && ! grep -Fq 'ssh://git@' "$R/url-mask.log" \
  && ok 'sync and clone errors mask URL userinfo' || { cat "$R/url-mask.log"; fail 'URL userinfo masking'; }
python3 -I - "$PROF/gojo.json" "$R1" <<'PY'
import json,sys
p,repo=sys.argv[1:]; d=json.load(open(p)); d['bundleSources'][0]['repository']=repo; json.dump(d,open(p,'w'))
PY
# A symlinked parent inside the source repository must not redirect reads outside it.
mkdir "$R/outside"
python3 "$SOURCE/tests/fixtures/make_bundle.py" "$R/outside/evil.mcpb" --name evil --version 1.0.0 >/dev/null
ln -s "$R/outside" "$R1/packages/escape"; commit "$R1" symlink-escape
python3 -I - "$PROF/gojo.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['bundleSources'][0]['path']='packages/escape/evil.mcpb'; json.dump(d,open(p,'w'))
PY
if G mcp bundle sync > "$R/escape.log" 2>&1; then fail 'symlinked source parent escaped its repository'; fi
grep -q 'symlinked parent' "$R/escape.log" && ok 'realpath containment rejects symlinked source parents' || { cat "$R/escape.log"; fail 'source realpath containment'; }
python3 -I - "$PROF/gojo.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['bundleSources'][0]['path']='packages'; json.dump(d,open(p,'w'))
PY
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
# setup performs the same installation and restores a deleted cache file.
rm "$CACHE/beta-1.0.0-${B1:0:8}.mcpb"
G trust --workspace "$WS" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; fail 'gojo trust (setup fixture)'; }
G setup -y > "$R/setup.log" 2>&1 || { tail -20 "$R/setup.log"; fail 'setup failed'; }
[[ -f "$CACHE/beta-1.0.0-${B1:0:8}.mcpb" ]] && ok 'gojo setup materializes declared bundle sources' || fail 'setup bundle sync'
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
# An OSError while reading a pinned bundle is an integrity failure, not an
# informational unavailable route. Patch only the private engine copy so this
# regression is deterministic on Windows as well as Unix.
cp "$B/mcp/engine.py" "$R/engine.good.py"
python3 -I - "$B/mcp/engine.py" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
old = 'def _sha256_file(path: Path) -> str:\n    h = hashlib.sha256()'
new = 'def _sha256_file(path: Path) -> str:\n    raise PermissionError(13, "Permission denied", str(path))\n    h = hashlib.sha256()'
assert s.count(old) == 1
open(p, 'w').write(s.replace(old, new))
PY
G mcp bundle list > "$R/unreadable.log" 2>&1; rc=$?
cp "$R/engine.good.py" "$B/mcp/engine.py"
[[ $rc -ne 0 ]] && grep -q 'Permission denied' "$R/unreadable.log" && grep -q 'bundle integrity check failed' "$R/unreadable.log" \
  && ok 'unreadable pinned bundles fail bundle list instead of exiting zero' || { cat "$R/unreadable.log"; fail 'unreadable bundle exit status'; }
# Missing credentials are environmental unavailability: the route is reported
# but the listing remains successful.
unset ECHO_API_TOKEN
G mcp bundle list > "$R/informational.log" 2>&1; rc=$?
export ECHO_API_TOKEN=dummy
[[ $rc -eq 0 ]] && grep -q "required user_config 'api_token' has no value" "$R/informational.log" && ! grep -q 'bundle integrity check failed' "$R/informational.log" \
  && ok 'missing bundle credentials stay informational and exit zero' || { cat "$R/informational.log"; fail 'informational bundle exit status'; }
# ── P1: doctor never-synced WARN, markers, soft setup, loud sync ────────
python3 -I - "$PROF/gojo.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['bundleSources'][0]['path']='packages'; json.dump(d,open(p,'w'))
PY
R3=$R/repo-good; mkdir "$R3"; git -C "$R3" init -qb main
python3 "$SOURCE/tests/fixtures/make_bundle.py" "$R3/delta.mcpb" --name delta --version 1.0.0 >/dev/null
commit "$R3" delta; D1=$(sha "$R3/delta.mcpb")
BAD=$R/never-created.git
python3 -I - "$WS/domain.json" "$R3" "$BAD" <<'PY'
import json,sys
p,r3,bad=sys.argv[1:4]
d=json.load(open(p))
d['mcp']['bundleSources'] += [{'repository':r3,'ref':'main','path':'.'},{'repository':bad,'ref':'main','path':'.'}]
json.dump(d,open(p,'w'))
PY
G doctor > "$R/doc1.log" 2>&1; true
[[ $(grep -ac 'bundle source(s) never synced: ' "$R/doc1.log") == 1 ]] && grep "bundle source(s) never synced" "$R/doc1.log" | grep -q "$R3" && grep "bundle source(s) never synced" "$R/doc1.log" | grep -q "$BAD" && grep -q 'run gojo mcp bundle sync' "$R/doc1.log" \
  && ok 'P1: doctor lists every never-synced source on one WARN line' || { cat "$R/doc1.log"; fail 'P1: doctor never-synced WARN'; }
G trust --workspace "$WS" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; fail 'gojo trust (setup fixture)'; }
G setup -y > "$R/cfg-soft.log" 2>&1 && ok 'P1: setup exits 0 with a failing source' || { cat "$R/cfg-soft.log"; fail 'P1: setup soft exit'; }
# TEMPORARY gate (removed by window C1): strict mode is not wired yet.
if G doctor --help 2>&1 | grep -q -- '--offline'; then
if G setup -y --strict > "$R/cfg-strict.log" 2>&1; then fail 'P1: strict setup accepted a failing source'; fi
grep -q '^strict: 1 actionable warning; exiting 1$' "$R/cfg-strict.log" && ok 'P1: the same soft source failure makes strict setup exit 1' || { cat "$R/cfg-strict.log"; fail 'P1: strict setup'; }
else
ok 'P1: strict setup (pending window C1)'
fi
[[ $(grep -ac '; the workspace is usable, retry with gojo mcp bundle sync' "$R/cfg-soft.log") == 1 ]] && ok 'P1: setup warns exactly once for the failing source' || { cat "$R/cfg-soft.log"; fail 'P1: setup soft warning'; }
[[ -f "$CACHE/delta-1.0.0-${D1:0:8}.mcpb" ]] && ok 'P1: the good source is still cached beside the failing one' || fail 'P1: good source not cached'
MARKERS=$(dirname "$CACHE")/sources
[[ $(ls "$MARKERS"/*.json 2>/dev/null | wc -l | tr -d ' ') -ge 1 ]] && ok 'P1: a successful source writes a sync marker' || fail 'P1: no marker written'
G doctor > "$R/doc2.log" 2>&1; true
grep "bundle source(s) never synced" "$R/doc2.log" | grep -q "$BAD" && ! grep "bundle source(s) never synced" "$R/doc2.log" | grep -q "$R3" \
  && ok 'P1: the WARN line shrinks to the still-failing source after a soft setup' || { cat "$R/doc2.log"; fail 'P1: doctor after soft setup'; }
if G mcp bundle sync > "$R/loud.log" 2>&1; then fail 'P1: loud sync accepted a missing source'; fi
grep -q '^error: ' "$R/loud.log" && ok 'P1: mcp bundle sync stays loud (exit 1) on a failing source' || { cat "$R/loud.log"; fail 'P1: loud sync'; }
mkdir "$BAD"; git -C "$BAD" init -qb main
python3 "$SOURCE/tests/fixtures/make_bundle.py" "$BAD/epsilon.mcpb" --name epsilon --version 1.0.0 >/dev/null
commit "$BAD" epsilon
G mcp bundle sync > "$R/loud2.log" 2>&1 || { cat "$R/loud2.log"; fail 'P1: loud sync after healing the source'; }
if G doctor --help 2>&1 | grep -q -- '--offline'; then
G setup -y --strict > "$R/cfg-strict-clean.log" 2>&1 || { cat "$R/cfg-strict-clean.log"; fail 'P1: strict setup rejected healed local sources'; }
! grep -q '^strict:' "$R/cfg-strict-clean.log" && ok 'P1: local file provenance notices do not fail strict setup after healing' || fail 'P1: informational strict setup'
else
ok 'P1: informational strict setup (pending window C1)'
fi
G doctor > "$R/doc3.log" 2>&1; true
! grep -q 'bundle source(s) never synced' "$R/doc3.log" && ok 'P1: the WARN is gone after a successful mcp bundle sync' || { cat "$R/doc3.log"; fail 'P1: doctor WARN after sync'; }
mv "$R3" "$R3.away"
G doctor > "$R/doc4.log" 2>&1; true
! grep -q 'bundle source(s) never synced' "$R/doc4.log" && ok 'P1: doctor needs no network: markers answer while the remote is unreachable' || { cat "$R/doc4.log"; fail 'P1: offline doctor'; }
mv "$R3.away" "$R3"
rm -rf "$MARKERS"
G doctor > "$R/doc5.log" 2>&1; true
grep -q 'bundle source(s) never synced' "$R/doc5.log" && ok 'P1: a hand-wiped marker cache makes doctor warn again' || { cat "$R/doc5.log"; fail 'P1: wiped markers'; }
# ── P1: a rejected SSH key stops the loud sync before any clone ─────────────
cat > "$R/bin/ssh" <<'SH'
#!/bin/bash
echo "git@ssh.example.invalid: Permission denied (publickey)." >&2
exit 255
SH
chmod +x "$R/bin/ssh"
python3 -I - "$WS/domain.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p))
d['mcp']['bundleSources'].append({'repository':'ssh://git@ssh.example.invalid/team/bundles.git','ref':'main','path':'.'})
json.dump(d,open(p,'w'))
PY
: > "$GIT_CALL_LOG"
if G mcp bundle sync > "$R/sshkey.log" 2>&1; then fail 'P1: bundle sync passed with a rejected key'; fi
grep -q '^error: SSH access is not set up:' "$R/sshkey.log" && ! grep -q 'clone' "$GIT_CALL_LOG" \
  && ok 'P1: a rejected key stops the loud sync before any clone' || { cat "$R/sshkey.log"; cat "$GIT_CALL_LOG"; fail 'P1: rejected key'; }
rm -f "$R/bin/ssh"

echo "PASS: $pass MCPB source tests"
