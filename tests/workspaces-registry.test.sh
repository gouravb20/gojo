#!/bin/bash
set -uo pipefail

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
R="$(dirname "$R")/$(basename "$R")"
trap 'rm -rf "$R"' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/existing" "$R/other"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME
printf '%s\n' '{"schemaVersion":1,"profile":"base","teamName":"external-team"}' > "$R/existing/domain.json"
printf '%s\n' '{"schemaVersion":1,"profile":"base"}' > "$R/other/domain.json"

G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }
cd "$HOME"
G new one --team team-one --no-plugins > "$R/new1.log" 2>&1 || { cat "$R/new1.log"; fail 'new one'; }
G new two --team team-two --no-plugins > "$R/new2.log" 2>&1 || { cat "$R/new2.log"; fail 'new two'; }
node --input-type=module - "$HOME/.gojo/settings.json" "$HOME" <<'JSEOF'
import fs from 'node:fs';
const [file, home] = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
if (s.workspace !== `${home}/gojo/two`) throw new Error('second workspace is not active');
if (s.workspaces.length !== 2) throw new Error('expected two registered workspaces');
if (s.workspaces[0].name !== 'one' || s.workspaces[0].teamName !== 'team-one') throw new Error(JSON.stringify(s));
if (s.workspaces[1].name !== 'two' || s.workspaces[1].teamName !== 'team-two') throw new Error(JSON.stringify(s));
JSEOF
[[ $? -eq 0 ]] && ok 'gojo new registers names, paths, teams, and active workspace' || fail 'registry after new'
G workspaces > "$R/list.log" 2>&1 || fail 'workspaces list'
grep -q 'one .*team-one' "$R/list.log" && grep -q '\* two .*team-two' "$R/list.log" && grep -q '\[default\]' "$R/list.log" && ok 'list shows every workspace, team, active marker, and default' || { cat "$R/list.log"; fail 'list output'; }
G workspaces use one > "$R/use.log" 2>&1 || { cat "$R/use.log"; fail 'use one'; }
grep -q '"workspace": "'"$HOME"'/gojo/one"' "$HOME/.gojo/settings.json" && ok 'use switches the default workspace by name' || fail 'use by name'
G workspace use "$HOME/gojo/two" > /dev/null 2>&1 && grep -q '"workspace": "'"$HOME"'/gojo/two"' "$HOME/.gojo/settings.json" && ok 'singular alias and absolute path switch workspaces' || fail 'use by path'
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
echo "PASS: $pass workspace-registry tests"
