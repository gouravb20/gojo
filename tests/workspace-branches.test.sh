#!/bin/bash
set -uo pipefail

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
R="$(dirname "$R")/$(basename "$R")" # normalize TMPDIR trailing slash
trap 'rm -rf "$R"' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME
OS_NAME=$(node -p "process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'")

G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }
CURRENT_USER=$(id -un)
OS_NAME=$(node -p "process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'")
[[ "$CURRENT_USER" =~ ^[A-Za-z0-9._-]+$ ]] || fail "test username $CURRENT_USER needs normalization coverage"
cd "$HOME"
G identity > "$R/id.log" 2>&1 || fail 'identity command failed'
grep -q "user:     $CURRENT_USER" "$R/id.log" && grep -q "os:       $OS_NAME" "$R/id.log" && ok "identity detects $CURRENT_USER/$OS_NAME" || { cat "$R/id.log"; fail 'identity output'; }
node --input-type=module - "$B/src/identity.mjs" <<'JSEOF'
const { workspaceIdentity } = await import(process.argv[2]);
const cases = [
  ['darwin', 'alice', 'alice/mac'],
  ['linux', 'alice', 'alice/linux'],
  ['win32', String.raw`DOMAIN\alice`, 'alice/windows'],
  ['win32', 'alice@example.com', 'alice/windows'],
];
for (const [platform, username, expected] of cases) {
  const id = workspaceIdentity({ teamName: 'enterprise' }, { platform, username });
  if (id.userBranch !== expected || id.commonBranch !== 'enterprise') throw new Error(JSON.stringify(id));
}
console.log('identity matrix ok');
JSEOF
[[ $? -eq 0 ]] && ok 'username normalization and mac/linux/windows branch matrix' || fail 'identity matrix'
G new teamws --team enterprise --no-plugins > "$R/new.log" 2>&1 || { tail -5 "$R/new.log"; fail 'gojo new --team failed'; }
cd "$HOME/gojo/teamws"
[[ "$(git symbolic-ref --short HEAD)" == "$CURRENT_USER/$OS_NAME" ]] && ok 'new workspace selects <user>/<os> before first commit' || fail 'new branch HEAD'
grep -q '"teamName": "enterprise"' domain.json && ok 'teamName recorded in domain.json' || fail 'teamName missing'
G branch --common > "$R/common.log" 2>&1 && [[ "$(git symbolic-ref --short HEAD)" == enterprise ]] && ok 'switch to unborn common branch without committing' || { cat "$R/common.log"; fail 'common switch'; }
G branch > /dev/null 2>&1 && [[ "$(git symbolic-ref --short HEAD)" == "$CURRENT_USER/$OS_NAME" ]] && ok 'switch back to user branch' || fail 'user switch back'
git add domain.json domain.schema.json .gitignore && git -c user.name=Test -c user.email=test@example.invalid commit -qm 'test initial commit'
G branch --common > /dev/null 2>&1 && git show-ref --verify --quiet refs/heads/enterprise && ok 'first user commit allows common branch to materialize' || fail 'common materialization'
G branch > /dev/null 2>&1 && [[ "$(git branch --show-current)" == "$CURRENT_USER/$OS_NAME" ]] && ok 'user branch remains selectable after commits' || fail 'post-commit user switch'
# Existing repository with only main: create common at the same commit, then user.
mkdir "$HOME/existing" && cd "$HOME/existing" && git init -q -b main .
export GOJO_WORKSPACE="$HOME/existing"
cp "$HOME/gojo/teamws/domain.json" . && python3 -I -c "import json; p='domain.json'; d=json.load(open(p)); d.pop('teamName',None); json.dump(d,open(p,'w'))"
git add domain.json && git -c user.name=Test -c user.email=test@example.invalid commit -qm initial
BASE=$(git rev-parse HEAD)
G branch --team enterprise > "$R/existing.log" 2>&1 || { cat "$R/existing.log"; fail 'existing repo branch setup'; }
[[ "$(git rev-parse enterprise)" == "$BASE" ]] && ok 'existing repo creates common at current HEAD without rewriting main' || fail 'common base'
[[ "$(git branch --show-current)" == "$CURRENT_USER/$OS_NAME" ]] && ok 'existing repo switches to user branch' || fail 'existing user switch'
[[ "$(git rev-parse main)" == "$BASE" ]] && ok 'original main is untouched' || fail 'main changed'
G branch --common > /dev/null 2>&1 && [[ "$(git branch --show-current)" == enterprise ]] && ok 'existing repo switches back to common' || fail 'existing common switch'
G identity > "$R/id2.log" 2>&1 && grep -q 'common:   enterprise' "$R/id2.log" && grep -q "user:     $CURRENT_USER/$OS_NAME" "$R/id2.log" && ok 'identity reports configured branch names' || fail 'configured identity'
G new bad --team 'bad/name' > "$R/bad.log" 2>&1 && fail 'unsafe team accepted' || grep -q 'safe branch segment' "$R/bad.log" && ok 'unsafe teamName rejected'
# Detached HEAD is never switched implicitly.
cd "$HOME/existing" && git checkout -q --detach HEAD
G branch > "$R/detached.log" 2>&1 && fail 'detached HEAD accepted' || grep -q 'detached HEAD' "$R/detached.log" && ok 'detached HEAD refused without mutation'
echo "PASS: $pass branch/identity tests"
