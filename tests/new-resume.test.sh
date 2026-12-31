#!/bin/bash
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-resume-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-resume-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # use physical roots; a dedicated case covers parent aliases
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin" "$R/config"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"

export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/secrets.json"
export CLAUDE_CONFIG_DIR="$R/home/.claude" GIT_CONFIG_GLOBAL="$R/gitconfig" GIT_CONFIG_NOSYSTEM=1
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_STRICT
: > "$GIT_CONFIG_GLOBAL"
git config --global user.name 'Gojo Test'
git config --global user.email test@example.invalid
git config --global init.defaultBranch main
git config --global protocol.file.allow always

REAL_NODE=$(command -v node)
REAL_GIT=$(command -v git)
printf '#!/bin/bash\nexec "%s" "%s/gojo.mjs" "$@"\n' "$REAL_NODE" "$B" > "$R/bin/gojo"
chmod +x "$R/bin/gojo"
# syncAgentFiles asks the host's Claude CLI whether the gojo plugin already
# supplies hooks. Keep that answer fixed so the duplicate-hook checks do not
# depend on the developer's installed plugins.
printf '#!/bin/bash\nprintf "[]\\n"\n' > "$R/bin/claude"
chmod +x "$R/bin/claude"
export PATH="$R/bin:$PATH"
G() { gojo "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1"; exit 1; }
assert_eq() { [[ "$1" == "$2" ]] || fail "$3 (expected '$2', got '$1')"; }
OS_NAME=$(node -p "process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'")

# Hash bytes and link targets without ever following a symlink. Missing roots
# have a stable value, which also proves a refused command created nothing.
tree_hash() {
  node - "$1" <<'JS'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = process.argv[2];
const hash = crypto.createHash('sha256');
function walk(p, rel) {
  let st;
  try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') { hash.update('missing\n'); return; } throw e; }
  hash.update(`${rel}\0${st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other'}\0`);
  if (st.isSymbolicLink()) hash.update(fs.readlinkSync(p));
  else if (st.isDirectory()) for (const name of fs.readdirSync(p).sort()) walk(path.join(p, name), `${rel}/${name}`);
  else if (st.isFile()) hash.update(fs.readFileSync(p));
}
walk(root, '');
console.log(hash.digest('hex'));
JS
}
file_hash() { node -e "const fs=require('fs'),c=require('crypto');console.log(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$1"; }
registry_count() {
  node -e "const fs=require('fs');const p=process.argv[1],n=process.argv[2];const s=fs.existsSync(p)?JSON.parse(fs.readFileSync(p)):{};console.log((s.workspaces||[]).filter(e=>e.name===n).length)" "$GOJO_CONFIG_HOME/settings.json" "$1"
}
make_remote() {
  local name=$1 seed="$R/seeds/$1" remote="$R/remotes/$1.git"
  mkdir -p "$seed" "$R/remotes"
  git -C "$seed" init -qb main
  printf '%s\n' "$name fixture" > "$seed/README.md"
  git -C "$seed" add README.md
  git -C "$seed" commit -qm "seed $name"
  git clone -q --bare "$seed" "$remote"
  git --git-dir="$remote" symbolic-ref HEAD refs/heads/main
}
write_marker() {
  python3 -I - "$1" "$2" "$3" <<'PY'
import json, os, sys
root, name, raw = sys.argv[1:]
options = json.loads(raw)
required = {'team','user','profile','envFrom','wiki','artifacts','makeDefault','noPlugins','noMcp','noAgents'}
assert set(options) == required
marker = {
  'schemaVersion': 1,
  'marker': 'gojo-new-incomplete',
  'name': name,
  'createdAt': '2020-01-02T03:04:05.000Z',
  'engineVersion': '0.0.1',
  'options': options,
}
dir = os.path.join(root, '.gojo')
os.makedirs(dir, exist_ok=True)
file = os.path.join(dir, 'incomplete-setup.json')
fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, 'w') as f: json.dump(marker, f, indent=2); f.write('\n')
PY
}

# A hard repository failure leaves a recoverable, Git-initialized workspace.
WS="$R/work spaces/broken"
ARTIFACTS_URL="file://$R/remotes/broken-artifacts.git"
G new broken --team acme --user alice --artifacts "$ARTIFACTS_URL" \
  --no-plugins --no-mcp --path "$WS" --yes > "$R/initial.out" 2> "$R/initial.err"
status=$?
assert_eq "$status" 1 'missing artifacts remote must fail initial new'
[[ -d "$WS/.git" ]] || { cat "$R/initial.err"; fail 'initial failure did not leave .git'; }
[[ -f "$WS/domain.json" && -f "$WS/domain.schema.json" ]] || fail 'initial failure did not preserve domain files'
MARKER="$WS/.gojo/incomplete-setup.json"
[[ -f "$MARKER" && ! -L "$MARKER" ]] || fail 'initial failure did not leave a regular marker'
assert_eq "$(node -p "require('fs').statSync(process.argv[1]).mode & 0o777" "$MARKER")" 384 'marker permissions must be 0600'
assert_eq "$(git -C "$WS" symbolic-ref --short HEAD)" "alice/$OS_NAME" 'initial failure must select the user branch before sync'
[[ ! -e "$WS/domain.lock.json" ]] || fail 'failed initial sync unexpectedly wrote a lock'
grep -Fqx '/.gojo/incomplete-setup.json' "$WS/.git/info/exclude" || fail 'marker is not excluded in .git/info/exclude'
! grep -Fq 'incomplete-setup.json' "$WS/.gitignore" || fail 'marker leaked into tracked .gitignore'
assert_eq "$(registry_count broken)" 1 'initial failure must leave exactly one registry row'
EXPECTED_RECOVERY="gojo new broken --resume --path '$WS'"
grep -Fxq "resume with: $EXPECTED_RECOVERY" "$R/initial.err" || { cat "$R/initial.err"; fail 'exact shell-quoted resume command missing from stderr'; }
assert_eq "$(tail -1 "$R/initial.err")" "resume with: $EXPECTED_RECOVERY" 'resume hint must follow the error line'
grep -q '^error: ' "$R/initial.err" || fail 'hard initial failure has no error line'
ok 'hard initial failure leaves Git, domain, marker, one registry row and an ordered recovery command'

# Doctor and status expose the same machine-readable/human recovery contract.
G doctor --workspace "$WS" > "$R/incomplete-doctor.out" 2> "$R/incomplete-doctor.err"
grep -F "WARN incomplete setup" "$R/incomplete-doctor.out" | grep -F "$EXPECTED_RECOVERY" > /dev/null || { cat "$R/incomplete-doctor.out"; fail 'doctor lacks the incomplete-setup WARN'; }
G status --workspace "$WS" --json > "$R/incomplete-status.json" 2> "$R/incomplete-status.err" || { cat "$R/incomplete-status.err"; fail 'status JSON failed on incomplete workspace'; }
node -e "const s=JSON.parse(require('fs').readFileSync(process.argv[1]));if(s.setup?.complete!==false||s.setup?.resume!==process.argv[2])process.exit(1)" "$R/incomplete-status.json" "$EXPECTED_RECOVERY" || fail 'status.setup does not identify the incomplete setup and exact resume command'
G status --workspace "$WS" > "$R/incomplete-status.out" 2> "$R/incomplete-status.err" || fail 'status text failed on incomplete workspace'
grep -F "setup: INCOMPLETE - run $EXPECTED_RECOVERY" "$R/incomplete-status.out" > /dev/null || fail 'status text lacks the incomplete setup line'
ok 'doctor WARN and status.setup point at the exact resume command'

# A force-tracked marker is a doctor failure, not a way to share machine state.
git -C "$WS" add -f -- .gojo/incomplete-setup.json
G doctor --workspace "$WS" > "$R/tracked-doctor.out" 2> "$R/tracked-doctor.err"
grep -q 'FAIL .*ignored path(s) are still tracked' "$R/tracked-doctor.out" || { cat "$R/tracked-doctor.out" "$R/tracked-doctor.err"; fail 'doctor accepted a force-tracked marker'; }
git -C "$WS" rm --cached -q -- .gojo/incomplete-setup.json
[[ -f "$MARKER" ]] || fail 'doctor fixture removed the marker'
ok 'doctor rejects a force-tracked incomplete marker'

# Existing shared declarations must agree before any resume mutation.
cp "$WS/domain.json" "$R/domain.original"
for mismatch in team profile profile-source artifacts wiki; do
  python3 -I - "$WS/domain.json" "$mismatch" "$R" <<'PY'
import json,sys
p,kind,root=sys.argv[1:]
d=json.load(open(p))
if kind=='team': d['teamName']='another-team'
elif kind=='profile': d['profile']='another-profile'
elif kind=='profile-source': d['profile']={'name':'base','source':'file://'+root+'/remotes/profile.git','ref':'main'}
elif kind=='artifacts': d['artifacts']['repo']='file://'+root+'/remotes/another.git'
elif kind=='wiki': d.setdefault('wiki',{})['repo']='file://'+root+'/remotes/wiki.git'
json.dump(d,open(p,'w'),indent=2); open(p,'a').write('\n')
PY
  before=$(tree_hash "$WS")
  settings_before=$(tree_hash "$GOJO_CONFIG_HOME")
  G new broken --resume --path "$WS" > "$R/mismatch-$mismatch.out" 2> "$R/mismatch-$mismatch.err"
  [[ $? -ne 0 ]] || fail "resume accepted a $mismatch domain mismatch"
  assert_eq "$(tree_hash "$WS")" "$before" "$mismatch domain mismatch changed the workspace"
  assert_eq "$(tree_hash "$GOJO_CONFIG_HOME")" "$settings_before" "$mismatch domain mismatch changed settings"
  cp "$R/domain.original" "$WS/domain.json"
done
ok 'existing domain team/profile/wiki/artifacts mismatches are byte-preserving refusals'

# Plain new never adopts a marker: a valid marker gets explicit recovery
# guidance, while other non-empty directories retain the ordinary refusal.
before=$(tree_hash "$WS")
G new broken --team acme --user alice --artifacts "$ARTIFACTS_URL" --no-plugins --no-mcp --path "$WS" --yes > "$R/plain-existing.out" 2> "$R/plain-existing.err"
[[ $? -ne 0 ]] || fail 'plain new adopted an incomplete workspace'
grep -F "valid incomplete-setup marker found; run $EXPECTED_RECOVERY" "$R/plain-existing.err" > /dev/null || { cat "$R/plain-existing.err"; fail 'plain new lacks valid-marker recovery guidance'; }
assert_eq "$(tree_hash "$WS")" "$before" 'plain valid-marker refusal changed the incomplete workspace'
ok 'plain new points at a valid marker without adopting or modifying it'

# Repair the local remote and run the exact command printed by the failure.
# The object form of the same automatic profile is equivalent and must survive.
python3 -I - "$WS/domain.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['profile']={'name':'base','source':'auto'}; json.dump(d,open(p,'w'),indent=2); open(p,'a').write('\n')
PY
make_remote broken-artifacts
RECOVERY=$(sed -n 's/^resume with: //p' "$R/initial.err")
assert_eq "$RECOVERY" "$EXPECTED_RECOVERY" 'printed recovery command changed'
bash -c "$RECOVERY" > "$R/resumed.out" 2> "$R/resumed.err" || { cat "$R/resumed.out" "$R/resumed.err"; fail 'printed resume command did not succeed after repair'; }
[[ -f "$WS/domain.lock.json" ]] || fail 'resume did not write the lock'
[[ -d "$WS/artifacts/.git" ]] || fail 'resume did not clone artifacts'
[[ ! -e "$MARKER" ]] || fail 'successful resume left the marker'
assert_eq "$(registry_count broken)" 1 'resume duplicated its registry row'
assert_eq "$(git -C "$WS" symbolic-ref --short HEAD)" "alice/$OS_NAME" 'resume changed the selected user branch'
assert_eq "$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1]));console.log(d.profile.name+'/'+d.profile.source)" "$WS/domain.json")" base/auto 'resume did not preserve the equivalent automatic profile declaration'
[[ ! -e "$WS/.gitmodules" ]] || fail 'initial resume sync registered submodules'
assert_eq "$(git -C "$WS" ls-files --stage -- artifacts)" '' 'initial resume sync recorded an artifacts gitlink'
if git -C "$WS" rev-parse --verify -q HEAD >/dev/null; then fail 'initial resume sync made a submodule commit'; fi
G status --workspace "$WS" --json > "$R/complete-status.json" 2> "$R/complete-status.err" || fail 'status JSON failed after completed resume'
node -e "const s=JSON.parse(require('fs').readFileSync(process.argv[1]));if(s.setup?.complete!==true||s.setup?.resume!==null)process.exit(1)" "$R/complete-status.json" || fail 'completed setup status is not {complete:true,resume:null}'
! G status --workspace "$WS" 2> /dev/null | grep -F 'setup: INCOMPLETE' > /dev/null || fail 'completed status still prints INCOMPLETE'
ok 'printed resume completes lock/clone/branches, removes the marker and clears status recovery'

# The first new/resume sync defers registration; a later ordinary sync does it once.
G sync --workspace "$WS" --no-plugins --no-mcp > "$R/ordinary-sync.out" 2> "$R/ordinary-sync.err" || { cat "$R/ordinary-sync.out" "$R/ordinary-sync.err"; fail 'ordinary sync after resume failed'; }
grep -q '160000 ' <(git -C "$WS" ls-files --stage -- artifacts) || fail 'ordinary sync did not register artifacts'
assert_eq "$(grep -c '^\[submodule ' "$WS/.gitmodules")" 1 'ordinary sync registered duplicate submodules'
ok 'only the later ordinary sync registers and commits the artifacts submodule'

# Team creation records the effective settings/OS username even without --user.
# Existing parent aliases are physical in the marker command, while the final
# workspace path remains the child that gojo created.
G settings set username original-user > /dev/null 2>&1 || fail 'could not seed effective username'
mkdir -p "$R/real-parent"; ln -s "$R/real-parent" "$R/alias-parent"
EFFECTIVE_LOGICAL="$R/alias-parent/effective-user"
EFFECTIVE_WS="$R/real-parent/effective-user"
EFFECTIVE_URL="file://$R/remotes/effective-artifacts.git"
G new effective-user --team acme --artifacts "$EFFECTIVE_URL" --no-plugins --no-mcp --no-agents --path "$EFFECTIVE_LOGICAL" --yes > "$R/effective.out" 2> "$R/effective.err"
assert_eq "$?" 1 'effective-user missing remote fixture did not fail'
assert_eq "$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1]));console.log(d.options.user)" "$EFFECTIVE_WS/.gojo/incomplete-setup.json")" original-user 'team marker did not record the effective normalized username'
assert_eq "$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1]));console.log(d.options.noAgents)" "$EFFECTIVE_WS/.gojo/incomplete-setup.json")" true 'marker did not record --no-agents'
grep -F "gojo new effective-user --resume --path $EFFECTIVE_WS" "$R/effective.err" > /dev/null || { cat "$R/effective.err"; fail 'recovery command did not physicalize the existing parent alias'; }
G settings set username changed-user > /dev/null 2>&1 || fail 'could not change settings username'
make_remote effective-artifacts
G new effective-user --resume --path "$EFFECTIVE_LOGICAL" > "$R/effective-resume.out" 2> "$R/effective-resume.err" || { cat "$R/effective-resume.out" "$R/effective-resume.err"; fail 'effective-user resume failed'; }
assert_eq "$(git -C "$EFFECTIVE_WS" symbolic-ref --short HEAD)" "original-user/$OS_NAME" 'resume used changed settings instead of the recorded effective username'
[[ ! -e "$EFFECTIVE_WS/CLAUDE.md" && ! -e "$EFFECTIVE_WS/.claude/settings.local.json" ]] || fail 'resume ignored recorded --no-agents'
ok 'team resume pins the effective username/no-agents choice and physicalizes only existing parent paths'

# Interrupt a resume with a PATH git wrapper, then retry. Existing user edits
# and all already-copied trees must survive both attempts unchanged.
ENV_SRC="$R/env-source"
mkdir -p "$ENV_SRC/mcp"
printf '%s\n' '{"schemaVersion":1,"name":"retry-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$ENV_SRC/gojo.json"
printf '%s\n' '{"servers":{}}' > "$ENV_SRC/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$ENV_SRC/plugins.json"
printf '%s\n' 'original environment file' > "$ENV_SRC/keep.txt"
printf '%s\n' 'not-a-credential' > "$ENV_SRC/mcp/.env"
RETRY_WS="$R/retry-workspace"
RETRY_URL="file://$R/remotes/retry-artifacts.git"
G new retry --env-from "$ENV_SRC" --profile retry-env --team acme --user bob --artifacts "$RETRY_URL" \
  --no-plugins --no-mcp --path "$RETRY_WS" --yes > "$R/retry-initial.out" 2> "$R/retry-initial.err"
assert_eq "$?" 1 'second missing remote fixture did not fail'
[[ -f "$RETRY_WS/.gojo/incomplete-setup.json" ]] || fail 'second fixture has no marker'
printf '%s\n' 'user environment edit' > "$RETRY_WS/.gojo/profiles/retry-env/keep.txt"
printf '%s\n' 'user skill edit' >> "$RETRY_WS/.gojo/skills/gojo-setup/SKILL.md"
python3 -I - "$RETRY_WS/domain.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['context']['source']='docs-user'; json.dump(d,open(p,'w'),indent=2); open(p,'a').write('\n')
PY
DOMAIN_HASH=$(file_hash "$RETRY_WS/domain.json")
ENV_HASH=$(file_hash "$RETRY_WS/.gojo/profiles/retry-env/keep.txt")
SKILL_HASH=$(file_hash "$RETRY_WS/.gojo/skills/gojo-setup/SKILL.md")
printf '%s\n' 'copied on a retry only when missing' > "$ENV_SRC/new-asset.txt"
make_remote retry-artifacts
mkdir -p "$R/failbin"
printf '#!/bin/bash\nfor arg in "$@"; do if [[ "$arg" == clone ]]; then printf "clone\\n" >> "%s/git-wrapper.log"; exit 73; fi; done\nexec "%s" "$@"\n' "$R" "$REAL_GIT" > "$R/failbin/git"
chmod +x "$R/failbin/git"
PATH="$R/failbin:$PATH" G new retry --resume --path "$RETRY_WS" --team acme --user bob --profile retry-env \
  --env-from "$ENV_SRC" --artifacts "$RETRY_URL" --no-plugins --no-mcp --yes > "$R/retry-failed.out" 2> "$R/retry-failed.err"
[[ $? -ne 0 ]] || fail 'PATH git wrapper did not interrupt resume'
# The wrapper only fires on `git clone`, so recording it proves the failure is
# a fallible Git operation and the asset assertions below prove copies precede it.
grep -Fxq 'clone' "$R/git-wrapper.log" || { cat "$R/retry-failed.out" "$R/retry-failed.err"; fail 'interrupted resume failed before its git clone'; }
[[ -f "$RETRY_WS/.gojo/incomplete-setup.json" ]] || fail 'interrupted resume removed the marker'
[[ -f "$RETRY_WS/.gojo/profiles/retry-env/new-asset.txt" ]] || fail 'interrupted resume did not copy a missing environment asset'
assert_eq "$(cat "$RETRY_WS/.gojo/profiles/retry-env/new-asset.txt")" 'copied on a retry only when missing' 'interrupted resume copied a partial environment asset'
[[ ! -e "$RETRY_WS/.gojo/profiles/retry-env/mcp/.env" ]] || fail 'interrupted resume copied environment credentials before the git failure'
assert_eq "$(file_hash "$RETRY_WS/domain.json")" "$DOMAIN_HASH" 'interrupted resume overwrote domain edits'
assert_eq "$(file_hash "$RETRY_WS/.gojo/profiles/retry-env/keep.txt")" "$ENV_HASH" 'interrupted resume overwrote environment edits'
assert_eq "$(file_hash "$RETRY_WS/.gojo/skills/gojo-setup/SKILL.md")" "$SKILL_HASH" 'interrupted resume overwrote skill edits'
printf '%s\n' 'another missing asset' > "$ENV_SRC/new-asset-2.txt"
G new retry --resume --path "$RETRY_WS" --team acme --user bob --profile retry-env \
  --env-from "$ENV_SRC" --artifacts "$RETRY_URL" --no-plugins --no-mcp --yes > "$R/retry-success.out" 2> "$R/retry-success.err" || { cat "$R/retry-success.out" "$R/retry-success.err"; fail 'successful retry after PATH failure'; }
[[ ! -e "$RETRY_WS/.gojo/incomplete-setup.json" ]] || fail 'successful retry left a marker'
[[ -f "$RETRY_WS/.gojo/profiles/retry-env/new-asset-2.txt" ]] || fail 'final resume did not copy a newly missing environment asset'
[[ ! -e "$RETRY_WS/.gojo/profiles/retry-env/mcp/.env" ]] || fail 'resume copied environment credentials'
assert_eq "$(file_hash "$RETRY_WS/domain.json")" "$DOMAIN_HASH" 'successful resume overwrote domain edits'
assert_eq "$(file_hash "$RETRY_WS/.gojo/profiles/retry-env/keep.txt")" "$ENV_HASH" 'successful resume overwrote environment edits'
assert_eq "$(file_hash "$RETRY_WS/.gojo/skills/gojo-setup/SKILL.md")" "$SKILL_HASH" 'successful resume overwrote skill edits'
assert_eq "$(find "$RETRY_WS/.gojo/profiles" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" 1 'resume duplicated environments'
assert_eq "$(find "$RETRY_WS/.gojo/skills" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" "$(find "$B/skills" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" 'resume duplicated skill directories'
if find "$RETRY_WS/.gojo" -name '*.local*' | grep -q .; then fail 'resume created collision duplicates'; fi
assert_eq "$(registry_count retry)" 1 'repeated resume duplicated the registry row'
[[ ! -e "$RETRY_WS/.gitmodules" ]] || fail 'repeated initial resume registered submodules'
G sync --workspace "$RETRY_WS" --no-plugins --no-mcp > /dev/null 2> "$R/retry-sync.err" || { cat "$R/retry-sync.err"; fail 'retry ordinary sync failed'; }
assert_eq "$(grep -c '^\[submodule ' "$RETRY_WS/.gitmodules")" 1 'retry ordinary sync created duplicate submodule sections'
MODULES_HASH=$(file_hash "$RETRY_WS/.gitmodules")
COMMITS=$(git -C "$RETRY_WS" rev-list --count HEAD)
G sync --workspace "$RETRY_WS" --no-plugins --no-mcp > /dev/null 2> "$R/retry-sync-2.err" || fail 'second ordinary retry sync failed'
assert_eq "$(file_hash "$RETRY_WS/.gitmodules")" "$MODULES_HASH" 'second ordinary sync rewrote submodule declarations'
assert_eq "$(git -C "$RETRY_WS" rev-list --count HEAD)" "$COMMITS" 'second ordinary sync duplicated a submodule commit'
assert_eq "$(file_hash "$RETRY_WS/domain.json")" "$DOMAIN_HASH" 'ordinary sync changed preserved domain edits'
assert_eq "$(grep -c '^<!-- gojo:begin' "$RETRY_WS/CLAUDE.md")" 1 'repeated resume/sync duplicated the managed CLAUDE.md block'
node - "$RETRY_WS/.claude/settings.local.json" <<'JS'
const fs = require('fs');
const s = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
// gojo writes `gojo hook <event>` or `<node> <absolute gojo.mjs> hook <event>`
// (the PATH gojo here is a test wrapper, not this gojo.mjs), so accept both
// generated forms while still requiring exactly one entry per event.
const isGojoHook = (command) => /^(?:gojo hook |.*gojo\.mjs['"]? hook )(?:session-start|pre-tool-use|stop)$/.test(String(command));
for (const event of ['SessionStart', 'PreToolUse', 'Stop']) {
  const rows = (s.hooks?.[event] || []).filter((entry) => (entry.hooks || []).some((h) => isGojoHook(h.command)));
  if (rows.length !== 1) { console.error(`${event}: ${rows.length} gojo entries`); process.exit(1); }
}
JS
[[ $? -eq 0 ]] || fail 'repeated resume/sync duplicated hook entries'
ok 'failed and successful resumes preserve edits and never duplicate environments, skills, submodules, managed blocks, hooks or registry rows'

# Arbitrary directories and malformed/foreign markers are never adopted.
ARBITRARY="$R/arbitrary"; mkdir -p "$ARBITRARY"; printf 'keep me\n' > "$ARBITRARY/user.txt"
before=$(tree_hash "$ARBITRARY")
G new arbitrary --resume --path "$ARBITRARY" > "$R/arbitrary.out" 2> "$R/arbitrary.err"
[[ $? -ne 0 ]] || fail 'resume adopted an arbitrary non-empty directory'
assert_eq "$(tree_hash "$ARBITRARY")" "$before" 'arbitrary-directory refusal changed bytes'
for kind in invalid-json wrong-identity future-schema bad-field relative-env nul-env missing-team-user; do
  BAD="$R/bad-$kind"; mkdir -p "$BAD/.gojo"; printf 'user data\n' > "$BAD/user.txt"
  case $kind in
    invalid-json) printf '{ definitely not json\n' > "$BAD/.gojo/incomplete-setup.json" ;;
    wrong-identity) write_marker "$BAD" "bad-$kind" '{"team":null,"user":null,"profile":"base","envFrom":null,"wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}'; python3 -I - "$BAD/.gojo/incomplete-setup.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['marker']='some-other-tool'; json.dump(d,open(p,'w'))
PY
      ;;
    future-schema) write_marker "$BAD" "bad-$kind" '{"team":null,"user":null,"profile":"base","envFrom":null,"wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}'; python3 -I - "$BAD/.gojo/incomplete-setup.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['schemaVersion']=2; json.dump(d,open(p,'w'))
PY
      ;;
    bad-field) write_marker "$BAD" "bad-$kind" '{"team":42,"user":null,"profile":"base","envFrom":null,"wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}' 2>/dev/null || true ;;
    relative-env) write_marker "$BAD" "bad-$kind" '{"team":null,"user":null,"profile":"base","envFrom":"relative/source","wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}' ;;
    nul-env) write_marker "$BAD" "bad-$kind" '{"team":null,"user":null,"profile":"base","envFrom":"/tmp/\u0000source","wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}' ;;
    missing-team-user) write_marker "$BAD" "bad-$kind" '{"team":"acme","user":null,"profile":"base","envFrom":null,"wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}' ;;
  esac
  # bad-field could not be made by the strict fixture writer only if the test
  # itself is wrong; write the malformed JSON directly as a fallback.
  if [[ ! -e "$BAD/.gojo/incomplete-setup.json" ]]; then
    printf '%s\n' '{"schemaVersion":1,"marker":"gojo-new-incomplete","name":"bad-field","createdAt":"2020-01-01T00:00:00Z","engineVersion":"1","options":{"team":42,"user":null,"profile":"base","envFrom":null,"wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}}' > "$BAD/.gojo/incomplete-setup.json"
  fi
  before=$(tree_hash "$BAD")
  G new --resume --path "$BAD" > "$R/bad-$kind.out" 2> "$R/bad-$kind.err"
  [[ $? -ne 0 ]] || fail "resume accepted $kind marker"
  assert_eq "$(tree_hash "$BAD")" "$before" "$kind refusal changed workspace bytes"
done
ok 'arbitrary, malformed, foreign and unsupported markers fail without modification'

# Symlinked workspaces, .gojo components and marker files are refused without
# changing either the link or its target.
VALID_OPTIONS='{"team":null,"user":null,"profile":"base","envFrom":null,"wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}'
LINK_REAL="$R/link-real"; write_marker "$LINK_REAL" link-real "$VALID_OPTIONS"; ln -s "$LINK_REAL" "$R/link-workspace"
before=$(tree_hash "$LINK_REAL"); link_before=$(tree_hash "$R/link-workspace")
G new --resume --path "$R/link-workspace" > /dev/null 2> "$R/link.err"
[[ $? -ne 0 ]] || fail 'resume followed a symlinked workspace path'
assert_eq "$(tree_hash "$LINK_REAL")" "$before" 'symlinked workspace target changed'
assert_eq "$(tree_hash "$R/link-workspace")" "$link_before" 'workspace symlink changed'
GOJO_LINK="$R/gojo-link"; write_marker "$GOJO_LINK" gojo-link "$VALID_OPTIONS"; mv "$GOJO_LINK/.gojo" "$R/external-gojo"; ln -s "$R/external-gojo" "$GOJO_LINK/.gojo"
before=$(tree_hash "$R/external-gojo")
G new --resume --path "$GOJO_LINK" > /dev/null 2> "$R/gojo-link.err"
[[ $? -ne 0 ]] || fail 'resume followed a symlinked .gojo component'
assert_eq "$(tree_hash "$R/external-gojo")" "$before" 'symlinked .gojo target changed'
MARKER_LINK="$R/marker-link"; write_marker "$MARKER_LINK" marker-link "$VALID_OPTIONS"; mv "$MARKER_LINK/.gojo/incomplete-setup.json" "$R/external-marker.json"; ln -s "$R/external-marker.json" "$MARKER_LINK/.gojo/incomplete-setup.json"
before=$(file_hash "$R/external-marker.json")
G new --resume --path "$MARKER_LINK" > /dev/null 2> "$R/marker-link.err"
[[ $? -ne 0 ]] || fail 'resume followed a symlinked marker'
assert_eq "$(file_hash "$R/external-marker.json")" "$before" 'symlinked marker target changed'
COPY_LINK="$R/copy-link"; write_marker "$COPY_LINK" copy-link '{"team":null,"user":null,"profile":"retry-env","envFrom":"'"$ENV_SRC"'","wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}'
mkdir -p "$R/external-profiles"; ln -s "$R/external-profiles" "$COPY_LINK/.gojo/profiles"
before=$(tree_hash "$COPY_LINK"); external_before=$(tree_hash "$R/external-profiles")
G new --resume --path "$COPY_LINK" > /dev/null 2> "$R/copy-link.err"
[[ $? -ne 0 ]] || fail 'resume wrote through a symlinked environment destination'
assert_eq "$(tree_hash "$COPY_LINK")" "$before" 'copy-destination symlink refusal changed the workspace'
assert_eq "$(tree_hash "$R/external-profiles")" "$external_before" 'copy-destination symlink target changed'
ok 'symlinked marker/path and copy-destination components are refused without modification'

# Every creation flag conflicts before workspace, Git, registry or state writes.
CONFLICT="$R/conflict"; mkdir -p "$CONFLICT"; printf 'preserve\n' > "$CONFLICT/user.txt"
write_marker "$CONFLICT" conflict '{"team":"acme","user":"alice","profile":"base","envFrom":null,"wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":false,"noMcp":false,"noAgents":false}'
run_conflict() {
  local label=$1; shift
  local before settings_before state_before
  before=$(tree_hash "$CONFLICT"); settings_before=$(tree_hash "$GOJO_CONFIG_HOME"); state_before=$(tree_hash "$GOJO_STATE_DIR")
  G new conflict --resume --path "$CONFLICT" "$@" > "$R/conflict-$label.out" 2> "$R/conflict-$label.err"
  [[ $? -ne 0 ]] || fail "conflicting $label was accepted"
  assert_eq "$(tree_hash "$CONFLICT")" "$before" "$label conflict mutated the workspace"
  assert_eq "$(tree_hash "$GOJO_CONFIG_HOME")" "$settings_before" "$label conflict mutated registry/settings"
  assert_eq "$(tree_hash "$GOJO_STATE_DIR")" "$state_before" "$label conflict mutated state"
  [[ ! -e "$CONFLICT/.git" ]] || fail "$label conflict initialized Git"
}
run_conflict team --team another
run_conflict user --user another
run_conflict profile --profile another
run_conflict env-from --env-from "$ENV_SRC"
run_conflict wiki --wiki "file://$R/remotes/wiki-other.git"
run_conflict artifacts --artifacts "file://$R/remotes/artifacts-other.git"
run_conflict default --default
run_conflict no-plugins --no-plugins
run_conflict no-mcp --no-mcp
run_conflict no-agents --no-agents
run_conflict workspace --workspace "$R/other-target"
before=$(tree_hash "$CONFLICT")
G new another-name --resume --path "$CONFLICT" > /dev/null 2> "$R/conflict-name.err"
[[ $? -ne 0 ]] || fail 'resume accepted a different name'
assert_eq "$(tree_hash "$CONFLICT")" "$before" 'name mismatch mutated the workspace'
ok 'all creation-flag, name and --workspace conflicts fail before any mutation'

# A valid marker alone proves ownership: no registry row or domain is required,
# and diagnostic fields from older engines do not block recovery.
LEGACY="$R/legacy"; mkdir -p "$LEGACY"; printf 'legacy user data\n' > "$LEGACY/existing.txt"
write_marker "$LEGACY" legacy '{"team":null,"user":null,"profile":"base","envFrom":null,"wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":false}'
assert_eq "$(registry_count legacy)" 0 'legacy fixture unexpectedly has a registry row'
G new --resume --path "$LEGACY" --yes > "$R/legacy.out" 2> "$R/legacy.err" || { cat "$R/legacy.out" "$R/legacy.err"; fail 'valid marker without registry/domain did not resume'; }
[[ -f "$LEGACY/domain.json" && -f "$LEGACY/domain.lock.json" ]] || fail 'legacy resume did not recreate missing scaffold/lock'
[[ ! -e "$LEGACY/.gojo/incomplete-setup.json" ]] || fail 'legacy resume left its marker'
assert_eq "$(cat "$LEGACY/existing.txt")" 'legacy user data' 'legacy resume overwrote user data'
assert_eq "$(git -C "$LEGACY" symbolic-ref --short HEAD)" main 'teamless resume did not retain the plain Git default branch'
assert_eq "$(registry_count legacy)" 1 'legacy resume did not register exactly one row'
ok 'valid old-engine marker resumes without a prior domain or registry row and without prompting'

# An unavailable source environment is skippable only when the workspace copy
# is already complete; otherwise resume refuses before any mutation.
MISSING_ENV="$R/environment-removed"
CACHED_ENV='{"team":null,"user":null,"profile":"cached-env","envFrom":"'"$MISSING_ENV"'","wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":true}'
CACHED_WS="$R/cached-env"; write_marker "$CACHED_WS" cached-env "$CACHED_ENV"
mkdir -p "$CACHED_WS/.gojo/profiles/cached-env"
printf '%s\n' '{"schemaVersion":1,"name":"cached-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$CACHED_WS/.gojo/profiles/cached-env/gojo.json"
printf '%s\n' '{"servers":{}}' > "$CACHED_WS/.gojo/profiles/cached-env/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$CACHED_WS/.gojo/profiles/cached-env/plugins.json"
G new --resume --path "$CACHED_WS" --yes > "$R/cached-env.out" 2> "$R/cached-env.err" || { cat "$R/cached-env.out" "$R/cached-env.err"; fail 'resume did not use an existing workspace environment when the source disappeared'; }
[[ ! -e "$CACHED_WS/.gojo/incomplete-setup.json" && -f "$CACHED_WS/domain.lock.json" ]] || fail 'cached-environment resume did not complete'
UNCACHED_WS="$R/uncached-env"; write_marker "$UNCACHED_WS" uncached-env "$CACHED_ENV"
before=$(tree_hash "$UNCACHED_WS"); settings_before=$(tree_hash "$GOJO_CONFIG_HOME")
G new --resume --path "$UNCACHED_WS" --yes > "$R/uncached-env.out" 2> "$R/uncached-env.err"
[[ $? -ne 0 ]] || fail 'resume accepted a missing source and missing workspace environment'
assert_eq "$(tree_hash "$UNCACHED_WS")" "$before" 'unavailable environment refusal mutated the workspace'
assert_eq "$(tree_hash "$GOJO_CONFIG_HOME")" "$settings_before" 'unavailable environment refusal mutated settings'
[[ ! -e "$UNCACHED_WS/.git" ]] || fail 'unavailable environment refusal initialized Git'
ok 'missing source environments require a complete workspace copy before any mutation'

# Repository reconciliation (wiki) and shared-folder reconciliation (artifacts
# above) are hard failures with the hint after the normal error line.
REPO_HARD="$R/repository-hard"; REPO_URL="file://$R/remotes/repository-wiki.git"
G new repository-hard --team acme --user alice --wiki "$REPO_URL" --no-plugins --no-mcp --path "$REPO_HARD" --yes > "$R/repository-hard.out" 2> "$R/repository-hard.err"
[[ $? -ne 0 ]] || fail 'missing wiki repository unexpectedly succeeded'
[[ -f "$REPO_HARD/.gojo/incomplete-setup.json" ]] || fail 'repository reconciliation failure left no marker'
assert_eq "$(tail -1 "$R/repository-hard.err")" "resume with: gojo new repository-hard --resume --path $REPO_HARD" 'repository failure hint did not follow error'
grep -q '^error: could not clone wiki' "$R/repository-hard.err" || { cat "$R/repository-hard.err"; fail 'repository reconciliation error was swallowed or changed'; }
ok 'repository reconciliation stays hard and prints ordered recovery'

# MCP reconciliation fails before launch when a selected stdio route needs a
# package directory that does not exist. No gateway is started.
MCP_ENV="$R/mcp-env"; mkdir -p "$MCP_ENV"
printf '%s\n' '{"schemaVersion":1,"name":"mcp-env","version":"1","features":{},"sync":{"plugins":false,"mcp":true}}' > "$MCP_ENV/gojo.json"
printf '%s\n' '{"servers":{"fake":{"command":["mcp-servers/fake"]}}}' > "$MCP_ENV/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$MCP_ENV/plugins.json"
MCP_WS="$R/mcp-hard"; MCP_ARTIFACTS="file://$R/remotes/mcp-hard-artifacts.git"
G new mcp-hard --env-from "$MCP_ENV" --team acme --user alice --artifacts "$MCP_ARTIFACTS" --no-plugins --path "$MCP_WS" --yes > "$R/mcp-initial.out" 2> "$R/mcp-initial.err"
[[ $? -ne 0 && -f "$MCP_WS/.gojo/incomplete-setup.json" ]] || fail 'MCP fixture did not reach its initial marker'
python3 -I - "$MCP_WS/domain.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['mcp']={'enabled':True,'servers':['fake']}; json.dump(d,open(p,'w'),indent=2); open(p,'a').write('\n')
PY
# The edit changes the MCP part of the trust surface, so creation trust no
# longer matches; record it deliberately to reach MCP reconciliation.
G trust --workspace "$MCP_WS" < /dev/null > "$R/mcp-trust.out" 2> "$R/mcp-trust.err" || { cat "$R/mcp-trust.out" "$R/mcp-trust.err"; fail 'could not record trust after the MCP domain edit'; }
make_remote mcp-hard-artifacts
GOJO_MCP_PACKAGES="$R/no-packages" G new mcp-hard --resume --path "$MCP_WS" --yes > "$R/mcp-hard.out" 2> "$R/mcp-hard.err"
[[ $? -ne 0 ]] || fail 'MCP package reconciliation failure was swallowed'
[[ -f "$MCP_WS/.gojo/incomplete-setup.json" ]] || fail 'MCP failure left no marker'
grep -q '^error: no MCP runtime packages directory' "$R/mcp-hard.err" || { cat "$R/mcp-hard.err"; fail 'MCP hard error missing'; }
assert_eq "$(tail -1 "$R/mcp-hard.err")" "resume with: gojo new mcp-hard --resume --path $MCP_WS" 'MCP failure hint did not follow error'
[[ ! -e "$GOJO_STATE_DIR/mcp/logs/custom-mcps.pid" ]] || fail 'MCP failure started a gateway'
ok 'MCP reconciliation remains a nonzero hard failure without starting a gateway'

# An unexpected inspector throwable (not UserError and not an fs error) must
# propagate from bundle setup, with the hint after reportFatal's error line.
BUNDLE_SEED="$R/seeds/bundle-hard-source"; mkdir -p "$BUNDLE_SEED"
git -C "$BUNDLE_SEED" init -qb main
printf 'not-a-real-bundle\n' > "$BUNDLE_SEED/fake.mcpb"
git -C "$BUNDLE_SEED" add fake.mcpb; git -C "$BUNDLE_SEED" commit -qm 'bundle fixture'
mkdir -p "$R/remotes"; git clone -q --bare "$BUNDLE_SEED" "$R/remotes/bundle-hard-source.git"
BUNDLE_ENV="$R/bundle-hard-env"; mkdir -p "$BUNDLE_ENV"
printf '%s\n' '{"schemaVersion":1,"name":"bundle-hard-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false},"bundleSources":[{"repository":"file://'"$R"'/remotes/bundle-hard-source.git","ref":"main","path":"."}]}' > "$BUNDLE_ENV/gojo.json"
printf '%s\n' '{"servers":{}}' > "$BUNDLE_ENV/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$BUNDLE_ENV/plugins.json"
REAL_PYTHON=$(command -v python3); mkdir -p "$R/bundle-python"
printf '#!/bin/bash\nfor arg in "$@"; do if [[ "$arg" == --inspect-bundle ]]; then printf "not json\\n"; exit 0; fi; done\nexec "%s" "$@"\n' "$REAL_PYTHON" > "$R/bundle-python/python3"
chmod +x "$R/bundle-python/python3"
BUNDLE_WS="$R/bundle-hard"
PATH="$R/bundle-python:$PATH" G new bundle-hard --env-from "$BUNDLE_ENV" --team acme --user alice --no-plugins --path "$BUNDLE_WS" --yes > "$R/bundle-hard.out" 2> "$R/bundle-hard.err"
[[ $? -ne 0 ]] || fail 'unexpected bundle inspector throwable was swallowed'
[[ -f "$BUNDLE_WS/.gojo/incomplete-setup.json" ]] || fail 'bundle hard failure left no marker'
grep -q '^internal error: ' "$R/bundle-hard.err" || { cat "$R/bundle-hard.err"; fail 'unexpected bundle throwable did not reach reportFatal'; }
assert_eq "$(tail -1 "$R/bundle-hard.err")" "resume with: gojo new bundle-hard --resume --path $BUNDLE_WS" 'bundle failure hint did not follow error'
ok 'bundle setup preserves unexpected-failure semantics and ordered recovery'

# SIGINT leaves the marker; the next plain new prints the explicit recovery
# command instead of the ordinary non-empty refusal.
make_remote interrupt-artifacts
INTERRUPT_WS="$R/interrupted"; INTERRUPT_URL="file://$R/remotes/interrupt-artifacts.git"; mkdir -p "$R/interrupt-bin"
printf '#!/bin/bash\nfor arg in "$@"; do if [[ "$arg" == clone ]]; then kill -INT "$PPID"; exit 130; fi; done\nexec "%s" "$@"\n' "$REAL_GIT" > "$R/interrupt-bin/git"
chmod +x "$R/interrupt-bin/git"
PATH="$R/interrupt-bin:$PATH" G new interrupted --team acme --user alice --artifacts "$INTERRUPT_URL" --no-plugins --no-mcp --path "$INTERRUPT_WS" --yes > "$R/interrupt.out" 2> "$R/interrupt.err"
[[ $? -ne 0 ]] || fail 'SIGINT fixture unexpectedly completed'
[[ -f "$INTERRUPT_WS/.gojo/incomplete-setup.json" ]] || fail 'SIGINT did not preserve the marker'
G new interrupted --team acme --user alice --artifacts "$INTERRUPT_URL" --no-plugins --no-mcp --path "$INTERRUPT_WS" --yes > "$R/interrupt-plain.out" 2> "$R/interrupt-plain.err"
[[ $? -ne 0 ]] || fail 'plain new adopted the interrupted workspace'
grep -F "valid incomplete-setup marker found; run gojo new interrupted --resume --path $INTERRUPT_WS" "$R/interrupt-plain.err" > /dev/null || { cat "$R/interrupt-plain.err"; fail 'plain new after SIGINT lacks recovery guidance'; }
ok 'SIGINT leaves a resumable marker and explicit plain-new guidance'

# A first new with a wiki repository clones and locks but defers every
# registration/commit path; its workspace HEAD remains unborn.
make_remote first-wiki
WIKI_WS="$R/wiki-first"; WIKI_URL="file://$R/remotes/first-wiki.git"
G new wiki-first --team acme --user alice --wiki "$WIKI_URL" --no-plugins --no-mcp --path "$WIKI_WS" --yes > "$R/wiki-first.out" 2> "$R/wiki-first.err" || { cat "$R/wiki-first.out" "$R/wiki-first.err"; fail 'first new with wiki failed'; }
[[ -d "$WIKI_WS/wiki/.git" && -f "$WIKI_WS/domain.lock.json" ]] || fail 'first wiki new did not clone and lock'
[[ ! -e "$WIKI_WS/.gitmodules" ]] || fail 'first wiki new registered a submodule'
assert_eq "$(git -C "$WIKI_WS" ls-files --stage -- wiki)" '' 'first wiki new recorded a gitlink'
if git -C "$WIKI_WS" rev-parse --verify -q HEAD > /dev/null; then fail 'first wiki new made a registration commit'; fi
[[ ! -e "$WIKI_WS/.gojo/incomplete-setup.json" ]] || fail 'first wiki new left a marker'
ok 'first new defers repository/shared registration and leaves HEAD unborn'

# A successful plain new has no marker and keeps the existing refusal behavior.
G new plain --team acme --user alice --no-plugins --no-mcp --yes > "$R/plain.out" 2> "$R/plain.err" || { cat "$R/plain.out" "$R/plain.err"; fail 'plain successful new failed'; }
PLAIN_WS="$HOME/gojo/base/plain"
[[ ! -e "$PLAIN_WS/.gojo/incomplete-setup.json" ]] || fail 'plain successful new left a marker'
before=$(tree_hash "$PLAIN_WS")
G new plain --team acme --user alice --no-plugins --no-mcp --yes > /dev/null 2> "$R/plain-refusal.err"
[[ $? -ne 0 ]] || fail 'plain new accepted a successful non-empty target'
grep -q 'already exists and is not empty' "$R/plain-refusal.err" || fail 'successful non-empty refusal text changed'
assert_eq "$(tree_hash "$PLAIN_WS")" "$before" 'successful non-empty refusal changed files'
ok 'plain successful new leaves no marker and non-empty refusal remains unchanged'

# --resume is documented only on its owning per-command help block.
G new --help > "$R/help-new.out" 2>&1 || fail 'new --help failed'
grep -q -- '--resume' "$R/help-new.out" || fail 'new --help omits --resume'
grep -q -- '--no-agents' "$R/help-new.out" || fail 'new --help omits --no-agents'
grep -q -- '--strict' "$R/help-new.out" || fail 'new --help omits --strict'
G status --help > "$R/help-status.out" 2>&1 || fail 'status --help failed'
grep -q 'setup' "$R/help-status.out" || fail 'status --help omits setup recovery state'
# The status recovery guidance may name the command to run; what must not leak
# is --resume as an option of any other command (usage syntax, not prose).
for command in sync setup doctor publish repo init status; do
  G "$command" --help > "$R/help-$command.out" 2>&1
  ! grep -Eq -- '\[--resume\]|--resume \[--path' "$R/help-$command.out" || fail "--resume leaked into $command help as an option"
done
ok '--resume is an option only in new command help'

echo "PASS: $pass gojo-new-resume tests"
