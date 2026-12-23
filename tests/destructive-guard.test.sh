#!/bin/bash
# The destructive-command guard: which commands ask, which pass, and the
# guards.destructive setting, through the real `gojo hook pre-tool-use`.
set -uo pipefail
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-destructive.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory.
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-destructive.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap 'r_ok && rm -rf "$R"' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
export HOME="$R/home" GOJO_STATE_DIR="$R/state"; mkdir -p "$HOME" "$R/ws" "$R/plain"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_SECRETS_FILE
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
echo '{"schemaVersion":1,"repositories":{"root":"repos","items":[]}}' > "$R/ws/domain.json"

node --input-type=module - "$SOURCE" <<'JS' && ok 'destructive commands are recognised and ordinary ones pass' || fail 'classification'
import assert from 'node:assert/strict';
const src = process.argv[2];
const { lexShell } = await import(`${src}/src/agent.mjs`);
const { destructiveReason } = await import(`${src}/src/destructive.mjs`);
const stopped = ['rm -rf src', 'rm -fr /', 'rm -r -f a', 'rm --recursive --force a', 'sudo -u x rm -rf a', 'cd x && rm -rf .', 'rm -rf dist src',
  'rm -rf ../dist', 'rm -rf /build', 'rm -rf $HOME/build', 'rm -rf bin', 'bash -c "rm -rf src"', 'bash -lc "rm -rf src"', 'echo $(rm -rf src)', 'echo "$(rm -rf src)"', 'echo `rm -rf src`',
  'find . -name x -exec rm -rf {} +', 'echo a | xargs -n 1 rm -rf', 'timeout 5 rm -rf src', 'A=1 rm -rf src', 'eval "rm -rf src"',
  'git push --force', 'git push -f', 'git push -uf origin x', 'git push --force-with-lease=main', 'git push origin +main', 'git push origin :old', 'git push -d origin old', 'git -C r push --mirror',
  'git commit --no-verify -m x', 'git commit -nm x', 'git commit -anm x', 'git -c core.hooksPath=/dev/null commit -m x', 'git push --no-verify',
  'psql -c "DROP TABLE users"', 'bq query "DELETE FROM d.t WHERE true"', 'mysql -e "truncate table t"', 'bq rm -r d', 'gsutil -m rm -r gs://b', 'gcloud storage rm --recursive gs://b', 'aws s3 rm s3://b --recursive'];
const passed = ['', 'ls -la', 'rm a.txt', 'rm -r old', 'rm -f a', 'rm -rf node_modules', 'rm -rf ./dist web/build', 'git push', 'git push -u origin feature', 'git push -o ci.skip origin x',
  'git commit -m "drop rm -rf and --no-verify"', 'git commit -m --no-verify-docs', 'git commit -am "DROP TABLE notes"', 'git commit -m "n"', 'git log -n 3', 'git merge -n x', 'echo "git push --force"',
  'grep -rn "DELETE FROM" src', 'psql -c "SELECT 1"', 'bq ls', 'aws s3 ls', "cat > n.md <<'EOF'\nrm -rf src\nEOF", 'echo "unterminated'];
for (const c of stopped) assert.ok(destructiveReason(c, lexShell), `not stopped: ${c}`);
for (const c of passed) assert.equal(destructiveReason(c, lexShell), null, `stopped: ${c}`);
JS

decision() { # decision CWD COMMAND [TOOL]
  node -e 'process.stdout.write(JSON.stringify({tool_name:process.argv[3]||"Bash",cwd:process.argv[1],tool_input:{command:process.argv[2]}}))' "$@" \
    | node "$SOURCE/gojo.mjs" hook pre-tool-use | node -e 'const t=require("fs").readFileSync(0,"utf8").trim();console.log(t?JSON.parse(t).hookSpecificOutput.permissionDecision:"none")'
}
workspace() { printf '{"schemaVersion":1,"guards":{"destructive":"%s"},"repositories":{"root":"repos","items":[]}}\n' "$1" > "$R/ws/domain.json"; }
counted() { grep -qs '"category":"destructive"' "$GOJO_STATE_DIR"/guard-blocks/*; }
[[ $(decision "$R/ws" 'rm -rf src') == ask ]] && ok 'the default asks the user' || fail 'default'
[[ $(decision "$R/ws" 'rm -rf src' Monitor) == ask ]] && ok 'Monitor gets the same guard' || fail 'monitor'
[[ $(decision "$R/ws" 'rm -rf node_modules') == none ]] && ok 'a rebuilt folder does not ask' || fail 'rebuilt'
[[ $(decision "$R/plain" 'rm -rf src') == none ]] && ok 'outside a workspace nothing happens' || fail 'outside'
[[ $(decision "$R/ws" 'rm -rf repos') == deny ]] && ok 'removing main clones is still denied, not asked' || fail 'main clones'
counted && fail 'a question was counted as a block' || ok 'asking is not counted as a block'
workspace deny
[[ $(decision "$R/ws" 'rm -rf src') == deny ]] && counted && ok 'deny blocks and is counted under destructive' || fail 'deny'
workspace off
[[ $(decision "$R/ws" 'rm -rf src') == none ]] && ok 'off turns it off' || fail 'off'
workspace bogus
[[ $(decision "$R/ws" 'rm -rf src') == ask ]] && ok 'an unknown value falls back to asking' || fail 'bogus'
echo "destructive-guard: $pass checks passed"
