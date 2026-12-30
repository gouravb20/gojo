#!/bin/bash
# Opt-in strict warnings: default exits stay unchanged, actionable warnings fail
# only after safe work, and informational local-file provenance stays clean.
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
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_STRICT GOJO_MCP_PACKAGES SSH_AUTH_SOCK
G() { node "$B/gojo.mjs" "$@"; }
printf '#!/bin/bash\nexec node "%s/gojo.mjs" "$@"\n' "$B" > "$R/bin/gojo"; chmod +x "$R/bin/gojo"
export PATH="$R/bin:$PATH"
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
check_rc() {
  local expected=$1 label=$2
  shift 2
  "$@"; local rc=$?
  [[ $rc -eq $expected ]] || fail "$label (expected exit $expected, got $rc)"
}

node --input-type=module - "$B/src/diagnostics.mjs" <<'JS' || exit 1
import assert from 'node:assert/strict';
const d = await import(process.argv[2]);
assert.equal(d.actionableWarningCount(), 0);
d.recordWarning('local-git-source');
d.recordWarning('local-bundle-source');
assert.equal(d.actionableWarningCount(), 0, 'the two provenance notices are informational');
d.recordWarning('missing-bundle', 'bundle source missing; retry sync');
d.recordWarning('anything-else', 'second actionable warning');
d.recordActionableNote('local-git-source', 'environment check failed');
assert.equal(d.actionableWarningCount(), 3, 'unknown warnings and failed checks are actionable');
assert.deepEqual(d.actionableWarningMessages(), ['bundle source missing; retry sync', 'second actionable warning', 'environment check failed']);
for (let i = 0; i < 60; i += 1) d.recordWarning('bulk', `bulk ${i}\nnot shown`);
assert.equal(d.actionableWarningCount(), 63);
assert.equal(d.actionableWarningRecords().length, 50);
assert.equal(d.actionableWarningOverflow(), 13);
assert.equal(d.actionableWarningRecords()[3].message, 'bulk 0');
const env = (value) => () => value;
assert.equal(d.strictRequested({}, env(undefined)), false);
assert.equal(d.strictRequested({}, env('')), false);
assert.equal(d.strictRequested({}, env('0')), false);
assert.equal(d.strictRequested({}, env('1')), true);
assert.equal(d.strictRequested({ strict: true }, env('0')), true);
assert.throws(() => d.strictRequested({}, env('true')), /invalid GOJO_STRICT value.*use 1, 0, or empty/);
assert.equal(d.offlineRequested({ offline: true }), true);
assert.equal(d.offlineSkipText('SSH example.invalid'), 'SKIP SSH example.invalid (offline)');
JS
ok 'diagnostics count only actionable rows and parse strict/offline values exactly'

# A zero-configuration quickstart is genuinely clean, including both empty stores.
check_rc 0 'plain quickstart' G new plain --team acme --user alice --no-plugins --no-mcp --yes >"$R/plain-new.out" 2>"$R/plain-new.err"
check_rc 0 'strict quickstart' G new clean --team acme --user alice --no-plugins --no-mcp --yes --strict >"$R/clean-new.out" 2>"$R/clean-new.err"
CLEAN=$GOJO_WORKSPACE_HOME/base/clean
[[ -f $CLEAN/domain.lock.json && ! -e $CLEAN/.gojo/incomplete-setup.json ]] || fail 'clean quickstart did not complete'
! grep -q 'not tracked by Git\|^strict:' "$R/clean-new.out" "$R/clean-new.err" || { cat "$R/clean-new.err"; fail 'empty stores made strict quickstart noisy'; }
check_rc 0 'clean strict doctor' G doctor --workspace "$CLEAN" --strict >"$R/clean-doctor.out" 2>"$R/clean-doctor.err"
ok 'plain and strict quickstarts succeed with no empty-store warning or incomplete marker'

# A soft bundle failure leaves identical usable workspaces; only strict exits 1.
mkdir -p "$R/bundle-env"
printf '%s\n' '{"schemaVersion":1,"name":"bundle-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false},"bundleSources":[{"repository":"'"$R"'/missing-bundles.git","ref":"main","path":"."}]}' > "$R/bundle-env/gojo.json"
check_rc 0 'plain soft bundle new' G new soft-plain --env-from "$R/bundle-env" --no-plugins --team acme --user alice --yes >"$R/soft-plain.out" 2>"$R/soft-plain.err"
check_rc 1 'strict soft bundle new' G new soft-strict --env-from "$R/bundle-env" --no-plugins --team acme --user alice --yes --strict >"$R/soft-strict.out" 2>"$R/soft-strict.err"
for name in soft-plain soft-strict; do
  W=$GOJO_WORKSPACE_HOME/bundle-env/$name
  [[ -f $W/domain.lock.json && -d $W/.git && ! -e $W/.gojo/incomplete-setup.json ]] || fail "$name is not a completed usable workspace"
  grep -q 'the workspace is usable, retry with gojo mcp bundle sync' "$R/$name.err" || fail "$name lost bundle recovery text"
  grep -q "workspace $name ready" "$R/$name.out" || fail "$name did not print ready"
done
cmp "$GOJO_WORKSPACE_HOME/bundle-env/soft-plain/domain.json" "$GOJO_WORKSPACE_HOME/bundle-env/soft-strict/domain.json" || fail 'strict changed domain semantics'
cmp "$GOJO_WORKSPACE_HOME/bundle-env/soft-plain/domain.lock.json" "$GOJO_WORKSPACE_HOME/bundle-env/soft-strict/domain.lock.json" || fail 'strict changed lock semantics'
grep -q '^strict: 1 actionable warning; exiting 1$' "$R/soft-strict.err" || { cat "$R/soft-strict.err"; fail 'strict summary missing from stderr'; }
[[ $(grep -c '^strict: [0-9]' "$R/soft-strict.err") == 1 ]] || fail 'strict finalizer ran more than once'
grep -q '^strict:   - \[warning\] .*the workspace is usable, retry with gojo mcp bundle sync' "$R/soft-strict.err" || fail 'strict summary did not list the counted warning code and first line'
! grep -q 'warning:\|strict:' "$R/soft-strict.out" || fail 'warnings leaked into stdout'
ok 'missing bundle source is plain 0 versus strict 1 after identical usable setup and recovery output'

# Configure's note-shaped failed checks count, while the default remains zero.
mkdir -p "$R/check-env" "$R/bin"
printf '%s\n' '{"schemaVersion":1,"name":"check-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false},"checks":[{"name":"absent","command":["gojo-test-absent-binary"],"missing":"install absent"},{"name":"broken","command":["failing-check"],"failing":"run broken login"}]}' > "$R/check-env/gojo.json"
printf '#!/bin/sh\nexit 7\n' > "$R/bin/failing-check"; chmod +x "$R/bin/failing-check"
export PATH="$R/bin:$PATH"
check_rc 0 'checks workspace creation' G new checks --env-from "$R/check-env" --no-plugins --no-mcp --team acme --user alice --yes >"$R/checks-new.out" 2>"$R/checks-new.err"
CHECKS=$GOJO_WORKSPACE_HOME/check-env/checks
check_rc 0 'plain setup checks' G setup --workspace "$CHECKS" -y --no-plugins --no-mcp >"$R/checks-plain.out" 2>"$R/checks-plain.err"
check_rc 1 'strict setup checks' G setup --workspace "$CHECKS" -y --no-plugins --no-mcp --strict >"$R/checks-strict.out" 2>"$R/checks-strict.err"
grep -q 'absent: gojo-test-absent-binary not found - install absent' "$R/checks-strict.err" || fail 'missing check guidance absent'
grep -q 'broken: run broken login' "$R/checks-strict.out" || fail 'failing check guidance absent'
grep -q '^strict: 2 actionable warnings; exiting 1$' "$R/checks-strict.err" || { cat "$R/checks-strict.err"; fail 'environment checks did not both count'; }
[[ $(grep -c '^strict: [0-9]' "$R/checks-strict.err") == 1 ]] || fail 'setup strict finalizer ran more than once'
grep -q '^strict:   - \[warning\] absent:' "$R/checks-strict.err" && grep -q '^strict:   - \[environment-check\] broken:' "$R/checks-strict.err" || fail 'strict summary omitted an environment-check code or first line'
(export GOJO_STRICT=1; check_rc 1 'env strict setup' G setup --workspace "$CHECKS" -y --no-plugins --no-mcp >"$R/checks-env.out" 2>"$R/checks-env.err") || exit 1
ok 'missing and nonzero environment checks are plain 0 and strict/GOJO_STRICT=1 setup 1'

# Nonempty local content warns on sync/doctor and carries its remedy under strict.
printf '<h1>local</h1>\n' > "$CLEAN/artifacts/index.html"
check_rc 0 'plain sync with content' G sync --workspace "$CLEAN" --no-plugins --no-mcp >"$R/content-sync.out" 2>"$R/content-sync.err"
check_rc 1 'strict sync with content' G sync --workspace "$CLEAN" --no-plugins --no-mcp --strict >"$R/content-sync-strict.out" 2>"$R/content-sync-strict.err"
grep -q 'artifacts are not tracked by Git.*gojo artifacts set' "$R/content-sync-strict.err" || fail 'sync lost the at-risk remedy'
check_rc 0 'plain doctor WARN' G doctor --workspace "$CLEAN" >"$R/content-doctor.out" 2>"$R/content-doctor.err"
check_rc 1 'strict doctor WARN' G doctor --workspace "$CLEAN" --strict >"$R/content-doctor-strict.out" 2>"$R/content-doctor-strict.err"
(export GOJO_STRICT=1; check_rc 1 'env strict doctor WARN' G doctor --workspace "$CLEAN" >"$R/content-doctor-env.out" 2>"$R/content-doctor-env.err") || exit 1
(export GOJO_STRICT=0; check_rc 1 'flag overrides env zero' G doctor --workspace "$CLEAN" --strict >"$R/content-doctor-flag.out" 2>"$R/content-doctor-flag.err") || exit 1
check_rc 1 'strict JSON doctor WARN' G doctor --workspace "$CLEAN" --strict --json >"$R/content-doctor.json" 2>"$R/content-doctor-json.err"
node -e "const d=JSON.parse(require('fs').readFileSync('$R/content-doctor.json','utf8'));if(d.ok||d.failures!==0||d.warnings<1||d.skipped!==0||!d.strict?.enabled||d.strict.warnings<1)throw Error(JSON.stringify(d))" || fail 'strict doctor JSON is not one strict-aware valid document'
! grep -q 'WARN\|strict:' "$R/content-doctor.json" || fail 'doctor JSON stdout contains text noise'
grep -q 'artifacts are not tracked by Git' "$R/content-doctor-strict.out" && grep -q '^strict:' "$R/content-doctor-strict.err" || fail 'doctor WARN/summary stream split'
rm "$CLEAN/artifacts/index.html"
check_rc 0 'warning clears with content' G doctor --workspace "$CLEAN" --strict >"$R/empty-again.out" 2>"$R/empty-again.err"
ok 'sync and doctor content warnings are strict-only failures with remedies, valid JSON, and a clean recovery'

# Unset, empty and 0 are off; an install .env is used only when process env is absent.
for value in unset empty zero; do
  case $value in
    unset) (unset GOJO_STRICT; check_rc 0 'unset strict env' G doctor --workspace "$CLEAN" >"$R/env-unset.out" 2>"$R/env-unset.err") || exit 1;;
    empty) (export GOJO_STRICT=''; check_rc 0 'empty strict env' G doctor --workspace "$CLEAN" >"$R/env-empty.out" 2>"$R/env-empty.err") || exit 1;;
    zero) (export GOJO_STRICT=0; check_rc 0 'zero strict env' G doctor --workspace "$CLEAN" >"$R/env-zero.out" 2>"$R/env-zero.err") || exit 1;;
  esac
done
printf '<h1>local</h1>\n' > "$CLEAN/artifacts/index.html"
printf 'GOJO_STRICT=1\n' > "$B/.env"
(unset GOJO_STRICT; check_rc 1 'install env strict on' G doctor --workspace "$CLEAN" >"$R/dotenv-on.out" 2>"$R/dotenv-on.err") || exit 1
(export GOJO_STRICT=''; check_rc 0 'process empty overrides install env' G doctor --workspace "$CLEAN" >"$R/dotenv-override.out" 2>"$R/dotenv-override.err") || exit 1
printf 'GOJO_STRICT=invalid\n' > "$B/.env"
check_rc 0 'invalid strict env ignored elsewhere' G workspaces list >"$R/unrelated-env.out" 2>"$R/unrelated-env.err"
check_rc 0 'invalid strict env ignored by status' G status --workspace "$CLEAN" --json >"$R/unrelated-status.json" 2>"$R/unrelated-status.err"
node -e "JSON.parse(require('fs').readFileSync('$R/unrelated-status.json','utf8'))" || fail 'status JSON changed by unrelated strict env'
rm "$B/.env" "$CLEAN/artifacts/index.html"
check_rc 1 'invalid strict env before new' env GOJO_STRICT=maybe node "$B/gojo.mjs" new invalid --path "$R/invalid-workspace" --team acme --user alice --no-plugins --no-mcp --yes >"$R/invalid.out" 2>"$R/invalid.err"
[[ ! -e $R/invalid-workspace ]] || fail 'invalid GOJO_STRICT created the target'
grep -q 'invalid GOJO_STRICT value.*use 1, 0, or empty' "$R/invalid.err" || { cat "$R/invalid.err"; fail 'invalid env guidance'; }
check_rc 0 'doctor help ignores invalid strict env' env GOJO_STRICT=maybe node "$B/gojo.mjs" doctor --help >"$R/help-invalid-doctor.out" 2>"$R/help-invalid-doctor.err"
check_rc 0 'new help ignores invalid strict env' env GOJO_STRICT=maybe node "$B/gojo.mjs" new --help >"$R/help-invalid-new.out" 2>"$R/help-invalid-new.err"
check_rc 1 'strict flag rejected elsewhere' G task add invalid-strict --scope user --strict >"$R/wrong-flag.out" 2>"$R/wrong-flag.err"
[[ ! -e $GOJO_WORKSPACE_HOME/tasks ]] || fail 'out-of-scope --strict allowed a task mutation'
ok 'GOJO_STRICT own-property precedence, off values, invalid-value refusal, and command scoping are enforced'

# Existing hard FAILs stay 1 in both modes and are not replaced by strict handling.
printf '{}\n' > "$CLEAN/domain.local.json"
git -C "$CLEAN" add -f domain.local.json
check_rc 1 'plain doctor FAIL' G doctor --workspace "$CLEAN" >"$R/fail-plain.out" 2>"$R/fail-plain.err"
check_rc 1 'strict doctor FAIL' G doctor --workspace "$CLEAN" --strict >"$R/fail-strict.out" 2>"$R/fail-strict.err"
grep -q '^  FAIL.*ignored path(s) are still tracked' "$R/fail-strict.out" || fail 'tracked generated path did not FAIL'
! grep -q '^strict:' "$R/fail-strict.err" || fail 'strict finalizer ran despite an existing hard FAIL status'
git -C "$CLEAN" rm -q --cached domain.local.json
rm "$CLEAN/domain.local.json"
ok 'existing doctor FAIL remains nonzero in plain and strict modes'

# Both local-file provenance notices are informational, not strict failures.
mkdir -p "$R/wiki-seed"
git -C "$R/wiki-seed" init -qb main
printf '# wiki\n' > "$R/wiki-seed/README.md"
git -C "$R/wiki-seed" add README.md && git -C "$R/wiki-seed" commit -qm init
git clone -q --bare "$R/wiki-seed" "$R/wiki.git"
mkdir -p "$R/good-bundle-repo"
git -C "$R/good-bundle-repo" init -qb main
python3 "$SOURCE/tests/fixtures/make_bundle.py" "$R/good-bundle-repo/demo.mcpb" --name demo --version 1.0.0 >/dev/null || fail 'bundle fixture creation'
git -C "$R/good-bundle-repo" add demo.mcpb && git -C "$R/good-bundle-repo" commit -qm bundle
mkdir -p "$R/good-bundle-env"
printf '%s\n' '{"schemaVersion":1,"name":"good-bundle-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false},"bundleSources":[{"repository":"file://'"$R"'/good-bundle-repo","ref":"main","path":"."}]}' > "$R/good-bundle-env/gojo.json"
check_rc 0 'informational sources under strict' G new file-sources --env-from "$R/good-bundle-env" --wiki "file://$R/wiki.git" --no-plugins --team acme --user alice --yes --strict >"$R/file-sources.out" 2>"$R/file-sources.err"
grep -q 'uses a local/file repository.*fine for tests and mirrors' "$R/file-sources.err" || fail 'local Git provenance notice missing'
grep -q 'local file bundle repositories are trusted inputs' "$R/file-sources.err" || fail 'local bundle provenance notice missing'
! grep -q '^strict:' "$R/file-sources.err" || { cat "$R/file-sources.err"; fail 'informational provenance failed strict'; }
ok 'local Git and local bundle provenance warnings remain visible but do not fail strict'

for cmd in new setup sync; do
  G "$cmd" --help > "$R/help-$cmd" 2>&1 || fail "$cmd help"
  grep -q -- '--strict' "$R/help-$cmd" || fail "$cmd help omits --strict"
  ! grep -q -- '--offline' "$R/help-$cmd" || fail "$cmd help has doctor-only --offline"
done
G publish --help > "$R/help-publish" 2>&1
! grep -q -- '--strict\|--offline' "$R/help-publish" || fail 'unrelated help gained strict/offline'
ok 'strict help appears only on new/setup/sync (offline remains doctor-only)'

echo "PASS: $pass strict tests"
