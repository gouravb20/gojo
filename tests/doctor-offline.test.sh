#!/bin/bash
# doctor --offline: local invariants still run; external-only checks are SKIP.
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
export GOJO_WORKSPACE_HOME="$R/workspaces" GOJO_MCP_PORT=31987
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
mkdir -p "$W/repos/acme/service"
git -C "$W/repos/acme/service" init -qb main
printf 'locked content\n' > "$W/repos/acme/service/README.md"
git -C "$W/repos/acme/service" add README.md && git -C "$W/repos/acme/service" commit -qm init
git -C "$W/repos/acme/service" remote add origin git@example.invalid:acme/service.git
node -e "const f='$W/domain.json',d=JSON.parse(require('fs').readFileSync(f));d.repositories={root:'repos',submodules:false,items:[{path:'repos/acme/service',repo:'git@example.invalid:acme/service.git',ref:'main'}]};require('fs').writeFileSync(f,JSON.stringify(d,null,2)+'\n')"
check_rc 0 'locked SSH-origin fixture' G sync --workspace "$W" --update-lock --no-plugins --no-mcp >"$R/lock.out" 2>"$R/lock.err"
[[ -s $SSH_CALLS ]] || fail 'setup stub did not prove the SSH declaration is active'
# A declared main clone needs user-scope hooks, or doctor rightly WARNs (sandbox HOME).
G hooks install --scope user --workspace "$W" >"$R/hooks.out" 2>&1 || { cat "$R/hooks.out"; fail 'user hooks fixture'; }

# From here on, any network-bound Git operation fails the test. Local inspection
# delegates to the real binary and is required to happen.
REAL_GIT=$(command -v git); export REAL_GIT
cat > "$R/bin/git" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "$GIT_CALLS"
for arg in "$@"; do
  case "$arg" in
    clone|fetch|ls-remote)
      printf 'FORBIDDEN %s\n' "$arg" >> "$GIT_CALLS"
      exit 97
      ;;
  esac
done
exec "$REAL_GIT" "$@"
SH
chmod +x "$R/bin/git"
REAL_PYTHON=$(command -v python3); export REAL_PYTHON
cat > "$R/bin/python3" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "$PYTHON_CALLS"
for arg in "$@"; do
  case "$arg" in
    --serve|--stop|--restart|--check|--handshake|--initialize|--shutdown)
      printf 'FORBIDDEN %s\n' "$arg" >> "$PYTHON_CALLS"
      exit 98
      ;;
  esac
done
exec "$REAL_PYTHON" "$@"
SH
chmod +x "$R/bin/python3"
: > "$SSH_CALLS"; : > "$GIT_CALLS"; : > "$PYTHON_CALLS"
check_rc 0 'offline clean doctor' G doctor --workspace "$W" --offline >"$R/offline.out" 2>"$R/offline.err"
[[ ! -s $SSH_CALLS ]] || { cat "$SSH_CALLS"; fail 'offline invoked ssh'; }
grep -q 'SKIP SSH example.invalid (offline)' "$R/offline.out" || { cat "$R/offline.out"; fail 'SSH SKIP row missing'; }
[[ -s $GIT_CALLS ]] || fail 'offline did not perform local Git inspection'
! grep -q 'FORBIDDEN' "$GIT_CALLS" "$PYTHON_CALLS" || { cat "$GIT_CALLS" "$PYTHON_CALLS"; fail 'offline attempted a forbidden operation'; }
! grep -q '^  WARN\|^  FAIL\|^strict:' "$R/offline.out" "$R/offline.err" || fail 'clean offline fixture was not clean'
: > "$SSH_CALLS"; : > "$GIT_CALLS"; : > "$PYTHON_CALLS"
check_rc 0 'offline strict clean doctor' G doctor --workspace "$W" --offline --strict >"$R/offline-strict.out" 2>"$R/offline-strict.err"
[[ ! -s $SSH_CALLS ]] || fail 'strict offline invoked ssh'
! grep -q 'FORBIDDEN' "$GIT_CALLS" "$PYTHON_CALLS" || fail 'strict offline attempted a forbidden operation'
! grep -q '^strict:' "$R/offline-strict.err" || fail 'offline SKIP counted as a strict warning'
check_rc 0 'offline JSON doctor' G doctor --workspace "$W" --offline --strict --json >"$R/offline.json" 2>"$R/offline-json.err"
node -e "const d=JSON.parse(require('fs').readFileSync('$R/offline.json','utf8'));if(!d.ok||d.failures!==0||d.warnings!==0||d.skipped!==1||!d.strict?.enabled||d.strict.warnings!==0)throw Error(JSON.stringify(d));const skips=d.checks.filter(r=>r.level==='skip');if(skips.length!==1||skips[0].text!=='SKIP SSH example.invalid (offline)')throw Error(JSON.stringify(skips))" || fail 'offline JSON is not one strict-aware document with an SSH skip row'
! grep -q 'FORBIDDEN' "$GIT_CALLS" "$PYTHON_CALLS" || fail 'offline JSON attempted a forbidden operation'
ok 'clean offline doctor is 0 with/without strict, emits text/JSON SSH SKIP rows, uses local Git, and never probes SSH or starts/checks a gateway'

printf '<h1>at risk</h1>\n' > "$W/artifacts/index.html"
check_rc 1 'offline strict WARN JSON' G doctor --workspace "$W" --offline --strict --json >"$R/offline-warn.json" 2>"$R/offline-warn-json.err"
node -e "const d=JSON.parse(require('fs').readFileSync('$R/offline-warn.json','utf8'));if(d.ok||d.failures!==0||d.warnings<1||d.skipped!==1||!d.strict?.enabled||d.strict.warnings<1)throw Error(JSON.stringify(d));if(!d.checks.some(r=>r.level==='warn'&&/artifacts are not tracked/.test(r.text))||!d.checks.some(r=>r.level==='skip'))throw Error(JSON.stringify(d.checks))" || fail 'offline strict WARN JSON has inconsistent status or rows'
grep -q '^strict: 1 actionable warning; exiting 1$' "$R/offline-warn-json.err" || fail 'offline strict WARN did not finalize once after JSON'
rm "$W/artifacts/index.html"

# Local lock failures keep their normal FAIL severity offline.
mv "$W/repos/acme/service" "$R/service-away"
: > "$SSH_CALLS"; : > "$GIT_CALLS"
check_rc 1 'offline missing locked clone' G doctor --workspace "$W" --offline >"$R/missing.out" 2>"$R/missing.err"
grep -q '^  FAIL lock repos/acme/service: repository is missing' "$R/missing.out" || { cat "$R/missing.out"; fail 'missing clone did not FAIL'; }
check_rc 1 'offline hard FAIL JSON' G doctor --workspace "$W" --offline --strict --json >"$R/missing.json" 2>"$R/missing-json.err"
node -e "const d=JSON.parse(require('fs').readFileSync('$R/missing.json','utf8'));if(d.ok||d.failures<1||d.skipped!==1||!d.strict?.enabled)throw Error(JSON.stringify(d));if(!d.checks.some(r=>r.level==='fail'&&/repository is missing/.test(r.text)))throw Error(JSON.stringify(d.checks))" || fail 'offline hard FAIL JSON has inconsistent status or rows'
! grep -q '^strict:' "$R/missing-json.err" || fail 'strict finalizer ran after hard FAIL'
[[ ! -s $SSH_CALLS ]] && ! grep -q FORBIDDEN "$GIT_CALLS" || fail 'missing-clone offline run attempted network'
mv "$R/service-away" "$W/repos/acme/service"
SKILL=$(find "$W/.gojo/skills" -name SKILL.md -type f | head -1)
[[ -n $SKILL ]] || fail 'locked skill fixture missing'
cp "$SKILL" "$R/skill-backup"
printf '\nlocal content change\n' >> "$SKILL"
check_rc 1 'offline changed locked content hash' G doctor --workspace "$W" --offline >"$R/hash.out" 2>"$R/hash.err"
grep -q '^  FAIL lock .*sources changed' "$R/hash.out" || { cat "$R/hash.out"; fail 'changed content hash did not FAIL'; }
cp "$R/skill-backup" "$SKILL"
check_rc 0 'offline hash restored' G doctor --workspace "$W" --offline >"$R/hash-restored.out" 2>"$R/hash-restored.err"
printf '{}\n' > "$W/domain.local.json"
git -C "$W" add -f domain.local.json
check_rc 1 'offline tracked generated path' G doctor --workspace "$W" --offline >"$R/tracked.out" 2>"$R/tracked.err"
grep -q '^  FAIL .*ignored path(s) are still tracked' "$R/tracked.out" || { cat "$R/tracked.out"; fail 'tracked generated path did not FAIL'; }
git -C "$W" rm -q --cached domain.local.json
rm "$W/domain.local.json"
ok 'missing locked clone, changed locked content hash, and tracked generated paths remain FAIL/1 offline'

# A locked Git profile resolves from its content cache without clone/fetch.
check_rc 0 'Git profile workspace fixture' G new profile-case --team acme --user alice --no-plugins --no-mcp --yes >"$R/profile-new.out" 2>"$R/profile-new.err"
PW=$GOJO_WORKSPACE_HOME/base/profile-case
mkdir -p "$R/git-profile"
git -C "$R/git-profile" init -qb main
printf '%s\n' '{"schemaVersion":1,"name":"git-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$R/git-profile/gojo.json"
printf '%s\n' '{"servers":{}}' > "$R/git-profile/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$R/git-profile/plugins.json"
git -C "$R/git-profile" add . && git -C "$R/git-profile" commit -qm profile
node -e "const f='$PW/domain.json',d=JSON.parse(require('fs').readFileSync(f));d.profile={name:'git-env',source:'file://$R/git-profile',ref:'main'};require('fs').writeFileSync(f,JSON.stringify(d,null,2)+'\n')"
# This one online setup may clone the file:// fixture; the offline runs below may not.
PATH="$SYSTEM_PATH" check_rc 0 'online Git profile lock' G sync --workspace "$PW" --update-lock --no-plugins --no-mcp >"$R/profile-lock.out" 2>"$R/profile-lock.err"
COMMIT=$(node -p "JSON.parse(require('fs').readFileSync('$PW/domain.lock.json')).profile.commit")
[[ $COMMIT =~ ^[0-9a-f]{40}$ ]] || fail 'Git profile lock has no commit'
: > "$SSH_CALLS"; : > "$GIT_CALLS"; : > "$PYTHON_CALLS"
check_rc 0 'cached Git profile offline' G doctor --workspace "$PW" --offline >"$R/profile-cached.out" 2>"$R/profile-cached.err"
! grep -q FORBIDDEN "$GIT_CALLS" "$PYTHON_CALLS" || { cat "$GIT_CALLS"; fail 'cached profile fetched offline'; }
grep -q '^  ok   profile git-env (git)' "$R/profile-cached.out" || { cat "$R/profile-cached.out"; fail 'cached Git profile was not used'; }
rm -rf "$GOJO_CONFIG_HOME/cache/profiles/$COMMIT" "$GOJO_STATE_DIR/profile-sources"
: > "$SSH_CALLS"; : > "$GIT_CALLS"; : > "$PYTHON_CALLS"
check_rc 1 'evicted Git profile offline' G doctor --workspace "$PW" --offline >"$R/profile-evicted.out" 2>"$R/profile-evicted.err"
grep -q 'SKIP Git profile git-env@main (offline)' "$R/profile-evicted.out" || { cat "$R/profile-evicted.out"; fail 'Git profile SKIP missing'; }
grep -q 'FAIL profile git-env is not available locally; run gojo setup online' "$R/profile-evicted.out" || { cat "$R/profile-evicted.out"; fail 'unavailable local profile did not FAIL'; }
! grep -q 'no generated local paths tracked\|domain.lock.json exists' "$R/profile-evicted.out" || { cat "$R/profile-evicted.out"; fail 'unavailable profile did not return before other local checks'; }
[[ $(grep -c '^  FAIL' "$R/profile-evicted.out") == 1 ]] || { cat "$R/profile-evicted.out"; fail 'unavailable profile caused extra failures instead of only its local-profile row'; }
[[ ! -s $SSH_CALLS ]] && ! grep -q FORBIDDEN "$GIT_CALLS" "$PYTHON_CALLS" || { cat "$GIT_CALLS"; fail 'evicted profile attempted network'; }
check_rc 1 'evicted Git profile early JSON' G doctor --workspace "$PW" --offline --json >"$R/profile-evicted.json" 2>"$R/profile-evicted-json.err"
node -e "const d=JSON.parse(require('fs').readFileSync('$R/profile-evicted.json','utf8'));if(d.ok||d.failures!==1||d.skipped!==1||d.checks.length!==2)throw Error(JSON.stringify(d));if(d.checks[0].level!=='skip'||d.checks[1].level!=='fail')throw Error(JSON.stringify(d.checks))" || fail 'early unavailable-profile JSON did not use the shared document builder'
ok 'cached Git profiles work offline; evicted cache/stage produces SKIP plus local-profile FAIL without clone/fetch/ls-remote'

G doctor --help > "$R/help-doctor" 2>&1 || fail 'doctor help'
grep -q -- '--offline' "$R/help-doctor" && grep -q -- '--strict' "$R/help-doctor" || fail 'doctor help omits new flags'
for cmd in new setup sync publish; do
  G "$cmd" --help > "$R/help-$cmd" 2>&1 || fail "$cmd help"
  ! grep -q -- '--offline' "$R/help-$cmd" || fail "$cmd help has doctor-only --offline"
done
check_rc 1 'offline flag rejected elsewhere' G sync --workspace "$W" --offline >"$R/wrong-flag.out" 2>"$R/wrong-flag.err"
ok 'offline help and parser scope are doctor-only'

echo "PASS: $pass doctor-offline tests"
