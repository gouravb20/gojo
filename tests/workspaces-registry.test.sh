#!/bin/bash
set -uo pipefail

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
R="$(dirname "$R")/$(basename "$R")"
trap 'rm -rf "$R"' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/existing" "$R/other" "$R/unregistered"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME
printf '%s\n' '{"schemaVersion":1,"profile":"base","teamName":"external-team"}' > "$R/existing/domain.json"
printf '%s\n' '{"schemaVersion":1,"profile":"base"}' > "$R/other/domain.json"
printf '%s\n' '{"schemaVersion":1,"profile":"base"}' > "$R/unregistered/domain.json"

G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }
CURRENT_USER=$(id -un)
OS_NAME=$(node -p "process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'")
announce() { grep -a '^==> workspace:' "$1" || true; }

cd "$HOME"
G new one --team team-one --no-plugins > "$R/new1.log" 2>&1 || { cat "$R/new1.log"; fail 'new one'; }
G new two --team team-two --no-plugins > "$R/new2.log" 2>&1 || { cat "$R/new2.log"; fail 'new two'; }
node --input-type=module - "$HOME/.gojo/settings.json" "$HOME" <<'JSEOF'
import fs from 'node:fs';
const [file, home] = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
if (s.workspace !== `${home}/gojo/one`) throw new Error('a second new must not move the default workspace');
if (s.workspaces.length !== 2) throw new Error('expected two registered workspaces');
if (s.workspaces[0].name !== 'one' || s.workspaces[0].teamName !== 'team-one') throw new Error(JSON.stringify(s));
if (s.workspaces[1].name !== 'two' || s.workspaces[1].teamName !== 'team-two') throw new Error(JSON.stringify(s));
JSEOF
[[ $? -eq 0 ]] && ok 'gojo new registers names, paths and teams; the second one keeps the first as default' || { cat "$HOME/.gojo/settings.json"; fail 'registry after new'; }
grep -q 'default stays one; run gojo workspaces use two (or pass --default)' "$R/new2.log" && ok 'a second new says the default stays and how to change it' || { cat "$R/new2.log"; fail 'default-stays hint'; }
[[ -f $HOME/gojo/two/domain.lock.json ]] && ok 'a non-default new still syncs and writes its own lock' || fail 'non-default new did not sync'
[[ "$(git -C "$HOME/gojo/two" symbolic-ref --short HEAD 2>/dev/null)" == "$CURRENT_USER/$OS_NAME" ]] && ok 'a non-default new still selects its own user branch' || fail 'non-default new branch'
G workspaces > "$R/list.log" 2>&1 || fail 'workspaces list'
grep -q '\* one .*team-one' "$R/list.log" && grep -q '  two .*team-two' "$R/list.log" && grep -q '\[default\]' "$R/list.log" && ok 'list shows every workspace, team, active marker, and default' || { cat "$R/list.log"; fail 'list output'; }
grep -q '^ *effective: one (default)$' "$R/list.log" && ok 'list ends with the effective workspace and its source' || { cat "$R/list.log"; fail 'effective footer'; }
G workspaces use two > "$R/use.log" 2>&1 || { cat "$R/use.log"; fail 'use two'; }
grep -q '"workspace": "'"$HOME"'/gojo/two"' "$HOME/.gojo/settings.json" && ok 'use switches the default workspace by name' || fail 'use by name'
G workspaces | grep -q '\* two .*\[default\]' && ok 'the active marker follows the default outside any workspace' || fail 'active marker after use'
G workspace use "$HOME/gojo/one" > /dev/null 2>&1 && grep -q '"workspace": "'"$HOME"'/gojo/one"' "$HOME/.gojo/settings.json" && ok 'singular alias and absolute path switch workspaces' || fail 'use by path'
G workspaces use two > /dev/null 2>&1
G workspaces add external "$R/existing" > "$R/add.log" 2>&1 || { cat "$R/add.log"; fail 'add existing'; }
grep -q '"workspace": "'"$HOME"'/gojo/two"' "$HOME/.gojo/settings.json" && G workspaces | grep -q 'external .*external-team' && ok 'add registers an existing workspace without switching' || fail 'add existing'
G workspaces remove two > "$R/active-remove.log" 2>&1 && fail 'active workspace was forgotten' || grep -q 'is active' "$R/active-remove.log" && ok 'forget refuses the active workspace' || fail 'active remove error'
G workspaces use external > /dev/null 2>&1 && G workspaces forget two > "$R/forget.log" 2>&1 || fail 'forget inactive workspace'
[[ -f $HOME/gojo/two/domain.json ]] && ! G workspaces | grep -q 'two .*team-two' && grep -q 'files were not deleted' "$R/forget.log" && ok 'forget removes only the registry entry, never workspace files' || fail 'forget behavior'
G workspaces add external "$R/other" > "$R/collision.log" 2>&1 && fail 'name collision accepted' || grep -q "already points to" "$R/collision.log" && ok 'duplicate names cannot silently point at another path' || fail 'name collision error'
G workspaces add external "$R/existing" > /dev/null 2>&1 && G workspaces use external > /dev/null 2>&1 && ok 're-adding the same name and path updates the existing entry' || fail 'idempotent add'
G workspaces use missing > "$R/missing.log" 2>&1 && fail 'unknown workspace accepted' || grep -q "unknown workspace 'missing'" "$R/missing.log" && ok 'unknown workspace names fail clearly' || fail 'unknown workspace error'
G settings set workspace "$R/other" > /dev/null 2>&1 && G workspaces | grep -q '\* other' && ok 'settings set workspace also registers the path' || fail 'settings registration'
printf '{"workspace":"%s"}\n' "$HOME/gojo/one" > "$HOME/.gojo/settings.json"
G workspaces list > "$R/legacy.log" 2>&1 && grep -q 'one ' "$R/legacy.log" && ok 'legacy single-workspace settings appear in the registry' || { cat "$R/legacy.log"; fail 'legacy list'; }
G workspaces use one > /dev/null 2>&1 && grep -q '"workspaces"' "$HOME/.gojo/settings.json" && ok 'switching migrates legacy settings to a named registry' || fail 'legacy migration'
printf '%s\n' '{"workspaces":[{"name":"bad","path":"relative/path"}]}' > "$HOME/.gojo/settings.json"
G workspaces list > "$R/invalid.log" 2>&1 && fail 'invalid registry accepted' || grep -q 'path must be an absolute path' "$R/invalid.log" && ok 'malformed registry entries fail validation' || fail 'invalid registry error'

# ── P1: cwd-based workspace resolution ──────────────────────────────────────
printf '{"workspace":"%s"}\n' "$HOME/gojo/one" > "$HOME/.gojo/settings.json"
G workspaces add two "$HOME/gojo/two" > /dev/null 2>&1 || fail 're-register two'
G workspaces use two > /dev/null 2>&1 || fail 'default two'
cd "$HOME/gojo/one"
G doctor > "$R/cwd-doctor.out" 2> "$R/cwd-doctor.err"; true
grep -q "^==> domain doctor: $HOME/gojo/one$" "$R/cwd-doctor.out" && ok 'a command run inside a workspace uses it even when another is default' || { cat "$R/cwd-doctor.out"; fail 'cwd doctor header'; }
[[ $(announce "$R/cwd-doctor.err") == "==> workspace: one (current directory)" ]] && ok 'the cwd source is announced once on stderr' || { cat "$R/cwd-doctor.err"; fail 'cwd announcement'; }
! grep -q '==> workspace:' "$R/cwd-doctor.out" && ok 'the announcement never pollutes stdout' || fail 'announcement on stdout'
mkdir -p "$HOME/gojo/one/repos/deep/nested"
cd "$HOME/gojo/one/repos/deep/nested"
G doctor > "$R/repos.out" 2> "$R/repos.err"; true
[[ $(announce "$R/repos.err") == "==> workspace: one (current directory)" ]] && ok 'a directory inside repos/ resolves to its workspace' || { cat "$R/repos.err"; fail 'repos resolution'; }
mkdir -p "$HOME/gojo/one/.worktrees/g/r/t"
cd "$HOME/gojo/one/.worktrees/g/r/t"
G doctor > "$R/wt.out" 2> "$R/wt.err"; true
[[ $(announce "$R/wt.err") == "==> workspace: one (current directory)" ]] && ok 'a worktree directory resolves to its workspace' || { cat "$R/wt.err"; fail 'worktree resolution'; }
ln -s "$HOME/gojo/one" "$R/link-one"
cd "$R/link-one"
G doctor > "$R/link.out" 2> "$R/link.err"; true
[[ $(announce "$R/link.err") == "==> workspace: one (current directory)" ]] && ok 'a symlinked cwd resolves through realpath to the workspace' || { cat "$R/link.err"; fail 'symlink resolution'; }
cd "$HOME/gojo/two"
GOJO_WORKSPACE="$HOME/gojo/one" G doctor > "$R/env.out" 2> "$R/env.err"; true
[[ $(announce "$R/env.err") == "==> workspace: one (GOJO_WORKSPACE); current directory is in two" ]] && ok 'GOJO_WORKSPACE still wins and names the workspace the cwd is in' || { cat "$R/env.err"; fail 'env precedence'; }
cd "$HOME"
GOJO_WORKSPACE="$HOME/gojo/two" G doctor --workspace "$HOME/gojo/one" > "$R/flag.out" 2> "$R/flag.err"; true
[[ $(announce "$R/flag.err") == "==> workspace: one (--workspace)" ]] && ok '--workspace wins over GOJO_WORKSPACE' || { cat "$R/flag.err"; fail 'flag precedence'; }
GOJO_WORKSPACE="$HOME/gojo/two" G doctor --workspace "$HOME/gojo/two" > "$R/flag-default.out" 2> "$R/flag-default.err"; true
[[ -z $(announce "$R/flag-default.err") ]] && ok '--workspace pointing at the default workspace is not announced' || { cat "$R/flag-default.err"; fail 'flag default announcement'; }
G doctor > "$R/default.out" 2> "$R/default.err"; true
[[ -z $(announce "$R/default.err") ]] && grep -q "^==> domain doctor: $HOME/gojo/two$" "$R/default.out" && ok 'outside every workspace the default applies and nothing is announced' || { cat "$R/default.err" "$R/default.out"; fail 'default tier'; }
cd "$R/unregistered"
UP=$(pwd -P)
G doctor > "$R/unreg.out" 2> "$R/unreg.err"; true
[[ $(announce "$R/unreg.err") == "==> workspace: unregistered (current directory, unregistered)" ]] && grep -q "^==> domain doctor: $UP$" "$R/unreg.out" && ok 'an unregistered directory with a domain.json resolves through cwd and is marked unregistered' || { cat "$R/unreg.err" "$R/unreg.out"; fail 'unregistered resolution'; }
# A2: an unregistered directory with a domain.json reports but never mutates.
cd "$R/unregistered"
UP=$(pwd -P)
BEFORE_UNREG=$(shasum "$R/unregistered/domain.json")
G sync > "$R/unreg-sync.log" 2>&1; rc=$?
[[ $rc -ne 0 ]] && grep -q "has a domain.json but is not registered" "$R/unreg-sync.log" && grep -q 'gojo workspaces add' "$R/unreg-sync.log" && ok 'sync refuses an unregistered workspace found through the cwd' || { cat "$R/unreg-sync.log"; fail 'unregistered sync gate'; }
[[ $(shasum "$R/unregistered/domain.json") == "$BEFORE_UNREG" && ! -e $R/unregistered/.git && ! -e $R/unregistered/wiki && ! -e $R/unregistered/artifacts && ! -e $R/unregistered/tasks ]] && ok 'the refused sync writes nothing' || { ls -la "$R/unregistered"; fail 'unregistered sync wrote'; }
G doctor > "$R/unreg-doctor.out" 2> "$R/unreg-doctor.err"; true
grep -q 'unregistered' "$R/unreg-doctor.out" "$R/unreg-doctor.err" && grep -q "^==> domain doctor: $UP$" "$R/unreg-doctor.out" && ok 'doctor still reports an unregistered workspace and marks it unregistered' || { cat "$R/unreg-doctor.out" "$R/unreg-doctor.err"; fail 'unregistered doctor'; }
# A1: a .env GOJO_WORKSPACE equal to the registry default still announces the cwd workspace.
G workspaces use one > /dev/null 2>&1 || fail 'default one for .env test'
printf 'GOJO_WORKSPACE=%s\n' "$HOME/gojo/one" > "$B/.env"
cd "$HOME/gojo/two"
G doctor > "$R/envfile.out" 2> "$R/envfile.err"; true
BENV_REAL="$(cd "$B" && pwd -P)/.env"
[[ $(announce "$R/envfile.err") == "==> workspace: one (GOJO_WORKSPACE in $BENV_REAL); current directory is in two" ]] && ok 'a .env workspace equal to the default still announces the cwd workspace' || { cat "$R/envfile.err"; fail '.env announcement'; }
grep -q 'remove that line' "$R/envfile.err" && grep -q "$HOME/gojo/two" "$R/envfile.err" && ok 'the .env shadow warning also fires when only the cwd workspace differs' || { cat "$R/envfile.err"; fail '.env shadow warning'; }
rm -f "$B/.env"
G workspaces use two > /dev/null 2>&1 || fail 'default two restored'
cd "$HOME/gojo/one"
G workspaces > "$R/footer-cwd.log" 2>&1
grep -q '^ *effective: one (cwd)$' "$R/footer-cwd.log" && ok 'workspaces reports the effective workspace as cwd' || { cat "$R/footer-cwd.log"; fail 'footer cwd'; }
cd "$HOME"
G workspaces > "$R/footer-default.log" 2>&1
grep -q '^ *effective: two (default)$' "$R/footer-default.log" && ok 'workspaces reports the effective workspace as default outside any workspace' || { cat "$R/footer-default.log"; fail 'footer default'; }
G settings show > "$R/settings-show.log" 2>&1
grep -q "active: $HOME/gojo/two (default)" "$R/settings-show.log" && ok 'settings show names the effective workspace and its source' || { cat "$R/settings-show.log"; fail 'settings show source'; }
cd "$HOME/gojo/two"
G worktree whoami --json > "$R/whoami.json" 2> "$R/whoami.err"; true
G worktree whoami --shell > "$R/whoami.sh" 2>> "$R/whoami.err"; true
[[ -z $(announce "$R/whoami.err") ]] && ok 'worktree whoami prints no announcement for --json or --shell' || { cat "$R/whoami.err"; fail 'whoami announcement'; }
G workspaces use one > "$R/use-note.log" 2>&1
grep -q 'this directory is in two, so commands run here still use two' "$R/use-note.log" && ok 'workspaces use warns that the cwd still decides here' || { cat "$R/use-note.log"; fail 'use note'; }
G workspaces use two > /dev/null 2>&1

# ── P1: new default policy, --default and stale defaults ────────────────────
cd "$HOME"
G new three --team team-three --no-plugins > "$R/new3.log" 2>&1 || { cat "$R/new3.log"; fail 'new three'; }
grep -q 'default stays two' "$R/new3.log" && grep -q '"workspace": "'"$HOME"'/gojo/two"' "$HOME/.gojo/settings.json" && ok 'a third new still keeps a healthy default' || { cat "$R/new3.log"; fail 'third new default'; }
G new four --default --team team-four --no-plugins > "$R/new4.log" 2>&1 || { cat "$R/new4.log"; fail 'new --default'; }
grep -q '"workspace": "'"$HOME"'/gojo/four"' "$HOME/.gojo/settings.json" && ok 'new --default moves the default workspace' || fail '--default did not activate'
rm "$HOME/gojo/four/domain.json"
G new five --team team-five --no-plugins > "$R/new5.log" 2>&1 || { cat "$R/new5.log"; fail 'new five'; }
grep -q '"workspace": "'"$HOME"'/gojo/five"' "$HOME/.gojo/settings.json" && ok 'a default whose domain.json is gone is replaced by the next new' || { cat "$R/new5.log"; fail 'stale default'; }
[[ -f $HOME/gojo/five/domain.lock.json && "$(git -C "$HOME/gojo/five" symbolic-ref --short HEAD 2>/dev/null)" == "$CURRENT_USER/$OS_NAME" ]] && ok 'the new workspace is synced and branched even when it starts as default' || fail 'new five not synced'
G new six --team team-six --no-plugins > "$R/new6.log" 2>&1 || { cat "$R/new6.log"; fail 'new six'; }
[[ -f $HOME/gojo/six/domain.lock.json && "$(git -C "$HOME/gojo/six" symbolic-ref --short HEAD 2>/dev/null)" == "$CURRENT_USER/$OS_NAME" ]] && grep -q '"workspace": "'"$HOME"'/gojo/five"' "$HOME/.gojo/settings.json" && ok 'a non-default new targets only the new workspace for sync and branches' || { cat "$R/new6.log"; fail 'non-default new scope'; }
cd "$HOME/gojo/six"
G repo list > "$R/six-repo.out" 2> "$R/six-repo.err"; true
[[ $(announce "$R/six-repo.err") == "==> workspace: six (current directory)" ]] && ok 'a workspace that is not the default is usable from its own directory' || { cat "$R/six-repo.err"; fail 'non-default usable'; }
# Agent hooks: guard works from inside a clone without GOJO_WORKSPACE.
mkdir -p "$HOME/gojo/two/repos/grp/tool"
git -C "$HOME/gojo/two/repos/grp/tool" init -qb main
echo tool > "$HOME/gojo/two/repos/grp/tool/README.md"
git -C "$HOME/gojo/two/repos/grp/tool" add . && git -C "$HOME/gojo/two/repos/grp/tool" -c user.name=Test -c user.email=test@example.invalid commit -qm init
cd "$HOME/gojo/two/repos/grp/tool"
G worktree guard grp tool status > "$R/guard.out" 2> "$R/guard.err"; rc=$?
[[ $rc -eq 0 ]] && grep -q 'allowed: git status' "$R/guard.out" && ok 'worktree guard resolves the workspace from the cwd inside a clone' || { cat "$R/guard.err" "$R/guard.out"; fail 'guard cwd resolution'; }
[[ -z $(announce "$R/guard.err") ]] && ok 'guard prints no workspace announcement' || { cat "$R/guard.err"; fail 'guard announcement'; }

# ── P1 unit: workspace containment and the quiet workspace check ────────────
node --input-type=module - "$B/src/workspaces.mjs" <<'JSEOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const W = await import(process.argv[2]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-ws-unit-'));
const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const domain = (d, value = { schemaVersion: 1 }) => fs.writeFileSync(path.join(d, 'domain.json'), typeof value === 'string' ? value : JSON.stringify(value));
const real = (p) => fs.realpathSync.native(p);
const entry = (name, dir) => ({ name, path: dir });

// Registered containment returns the stored path string, not the realpath.
const outer = mk('gojo'); const inner = mk('gojo', 'gojo');
domain(outer); domain(inner);
const nested = [entry('outer', outer), entry('inner', inner)];
assert.deepEqual(W.workspaceContaining(mk('gojo', 'gojo', 'repos', 'x'), nested), { path: inner, name: 'inner', registered: true }, 'longest registered prefix wins');
assert.equal(W.workspaceContaining(mk('gojo', 'repos', 'x'), nested).name, 'outer', 'parent prefix matches');
// A shared string prefix is not containment (/one vs /one-other).
const one = mk('one'); const oneOther = mk('one-other');
assert.equal(W.workspaceContaining(oneOther, [entry('one', one)]), null, 'sibling path sharing a prefix is not inside');
// An unregistered ancestor is found by walking up; the returned path is canonical.
const loose = mk('loose', 'proj'); domain(loose);
assert.deepEqual(W.workspaceContaining(mk('loose', 'proj', 'sub'), []), { path: real(loose), registered: false });
// A registered entry beats an unregistered ancestor with its own domain.json.
const reg = mk('reg'); const mid = mk('reg', 'mid'); domain(mid);
assert.deepEqual(W.workspaceContaining(mk('reg', 'mid', 'deep'), [entry('reg', reg)]), { path: reg, name: 'reg', registered: true });
// A foreign domain.json (no numeric schemaVersion) is skipped, not adopted.
const foreign = mk('foreign', 'sub'); domain(foreign, { schemaVersion: '1' });
assert.equal(W.workspaceContaining(foreign, []), null, 'string schemaVersion is not a workspace');
domain(foreign, '{"name":"not a workspace"}');
assert.equal(W.workspaceContaining(foreign, []), null, 'object without schemaVersion is not a workspace');
domain(foreign, '[1,2]');
assert.equal(W.workspaceContaining(foreign, []), null, 'array domain.json is not a workspace');
assert.equal(W.workspaceContaining(mk('empty', 'x'), []), null, 'outside every workspace returns null');
// A symlinked cwd resolves through realpath to the registered entry.
fs.mkdirSync(path.join(one, 'repos'), { recursive: true });
fs.symlinkSync(one, path.join(root, 'link-one'));
assert.deepEqual(W.workspaceContaining(path.join(root, 'link-one', 'repos'), [entry('one', one)]), { path: one, name: 'one', registered: true });
// A registered path reached through a symlinked entry path also matches.
const linkDir = path.join(root, 'link-reg');
fs.symlinkSync(reg, linkDir);
fs.mkdirSync(path.join(reg, 'sub'), { recursive: true });
assert.equal(W.workspaceContaining(path.join(reg, 'sub'), [entry('via-link', linkDir)]).registered, true);
// looksLikeWorkspace: numeric schemaVersion only.
assert.equal(W.looksLikeWorkspace(outer), true);
domain(foreign, { schemaVersion: '1' });
assert.equal(W.looksLikeWorkspace(foreign), false);
domain(foreign, { schemaVersion: null });
assert.equal(W.looksLikeWorkspace(foreign), false);
assert.equal(W.looksLikeWorkspace(path.join(root, 'does-not-exist')), false);
fs.writeFileSync(path.join(foreign, 'domain.json'), 'not json');
assert.equal(W.looksLikeWorkspace(foreign), false);
// isWithin keeps samePath semantics.
assert.equal(W.isWithin(path.join(outer, 'a'), outer), true);
assert.equal(W.isWithin(outer, path.join(outer, 'a')), false);
assert.equal(W.isWithin(oneOther, one), false);
fs.rmSync(root, { recursive: true, force: true });
JSEOF
[[ $? -eq 0 ]] && ok 'workspaceContaining and looksLikeWorkspace follow the resolution contract' || fail 'workspaces.mjs unit contract'
echo "PASS: $pass workspace-registry tests"
