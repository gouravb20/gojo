#!/bin/bash
# gojo clone: destination rules, registration, default handling and the
# refusals. Local file:// fixture, isolated HOME/config/state, no gateway.
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-clone.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-clone.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle
mkdir -p "$B" "$R/home" "$R/cwd" "$R/gojohome"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home"
export GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/gojohome"
# Never the real gateway port: a gateway these tests start must not collide with one.
export GOJO_MCP_PORT=39931
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE
# gojo clone continues into setup, which probes Claude Code for the gojo plugin:
# a stub that reports it enabled keeps the real claude (and its questions) out.
mkdir -p "$R/claude-stub"
cat > "$R/claude-stub/claude" <<'STUB'
#!/bin/sh
case "$*" in
  'plugin list --json') echo '[{"id":"gojo@gojo","version":"0.34.0","scope":"user","enabled":true,"installPath":"/stub/gojo"}]' ;;
  '--version') echo 'stub 1.0' ;;
esac
STUB
chmod +x "$R/claude-stub/claude"
export PATH="$R/claude-stub:$PATH"

G() { node "$B/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
expect_fail() { # expect_fail LABEL PATTERN cmd...
  local label=$1 pattern=$2; shift 2
  "$@" > "$R/x.log" 2>&1 < /dev/null && { cat "$R/x.log"; fail "$label (unexpected success)"; }
  grep -Fq -- "$pattern" "$R/x.log" || { cat "$R/x.log"; fail "$label (missing '$pattern')"; }
  ok "$label"
}
registered() { node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const e=(s.workspaces||[]).find(w=>w.name===process.argv[2]);process.stdout.write(e?e.path:"")' "$GOJO_CONFIG_HOME/settings.json" "$1" 2>/dev/null; }
default_ws() { node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(s.workspace||"")' "$GOJO_CONFIG_HOME/settings.json" 2>/dev/null; }

# A shared team workspace: no commands to run, so the trust gate has nothing to show.
mkshared() { # mkshared DIR
  mkdir -p "$1/.gojo/profile"
  printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false}}' > "$1/.gojo/profile/gojo.json"
  printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":false,"servers":[]}}' > "$1/domain.json"
  git -C "$1" init -qb main && git -C "$1" add -A && git -C "$1" commit -qm shared
}
mkshared "$R/team-a"; mkshared "$R/team-b"
git clone -q --bare "$R/team-a" "$R/remote/team-a.git"
git clone -q --bare "$R/team-b" "$R/remote/team-b.git"
A="file://$R/remote/team-a.git"; Bu="file://$R/remote/team-b.git"

# 1. default destination: <gojo home>/<organization>/<repo-name>, whatever directory the command runs in
cd "$R/cwd"
G clone "$A" --trust > "$R/c1.log" 2>&1 < /dev/null || { cat "$R/c1.log"; fail 'clone into the gojo home'; }
[[ -f "$R/gojohome/team/team-a/domain.json" && -d "$R/gojohome/team/team-a/.git" && ! -e "$R/cwd/team-a" ]] && ok 'clones into <gojo home>/<organization>/<repo-name>, not into the current directory' || { cat "$R/c1.log"; fail 'no clone in the gojo home'; }
[[ $(registered team-a) == "$R/gojohome/team/team-a" ]] && ok 'the clone is registered under its folder name' || { cat "$R/c1.log"; fail "registry: $(registered team-a)"; }
[[ $(default_ws) == "$R/gojohome/team/team-a" ]] && ok 'the first workspace becomes the default' || fail "default: $(default_ws)"
grep -Fq "environment: team (workspace) at $R/gojohome/team/team-a/.gojo/profile" "$R/c1.log" && ok 'the report names the environment detected at the clone path' || { cat "$R/c1.log"; fail 'no environment line'; }

# 2. a second argument clones exactly there (absolute or relative to cwd), and profiles are detected from that path
G clone "$Bu" mine --trust > "$R/c2.log" 2>&1 < /dev/null || { cat "$R/c2.log"; fail 'clone into a relative dir'; }
[[ -f "$R/cwd/mine/domain.json" && $(registered mine) == "$R/cwd/mine" && ! -e "$R/gojohome/team/mine" ]] && ok 'a relative directory is used as given and names the registry entry' || fail 'relative dir'
[[ $(default_ws) == "$R/gojohome/team/team-a" ]] && grep -Fq 'default stays' "$R/c2.log" && ok 'a later clone keeps the default unless --default is given' || { cat "$R/c2.log"; fail 'default stolen'; }
mkdir -p "$R/elsewhere"
git clone -q --bare "$R/team-a" "$R/remote/abs.git"
G clone "file://$R/remote/abs.git" "$R/elsewhere/abs-ws" --trust > "$R/c2b.log" 2>&1 < /dev/null || { cat "$R/c2b.log"; fail 'clone into an absolute dir'; }
[[ -f "$R/elsewhere/abs-ws/domain.json" && $(registered abs-ws) == "$R/elsewhere/abs-ws" ]] && ok 'an absolute directory outside the gojo home works' || { cat "$R/c2b.log"; fail 'absolute dir'; }
grep -Fq "environment: team (workspace) at $R/elsewhere/abs-ws/.gojo/profile" "$R/c2b.log" && ok 'the environment is detected from the custom path too' || { cat "$R/c2b.log"; fail 'custom path profile'; }
(cd "$R/elsewhere/abs-ws" && G doctor > "$R/doc-abs.log" 2>&1 < /dev/null; true)
grep -q 'profile team (workspace)' "$R/doc-abs.log" && ok 'doctor run from the custom path resolves the same environment' || { cat "$R/doc-abs.log"; fail 'doctor profile at custom path'; }

# 3. a registry name clash is refused before anything is cloned
cd "$R"
expect_fail 'a folder name already registered for another path is refused up front' 'is already registered at' G clone "$A" "$R/other/team-a" --trust
[[ ! -e "$R/other/team-a" ]] && ok 'the refused clone left no directory behind' || fail 'stray clone after name clash'

# 4. --home is deprecated: it warns and changes nothing, the gojo home is already the default
git clone -q --bare "$R/team-a" "$R/remote/solo.git"
cd "$R/cwd"
G clone "file://$R/remote/solo.git" --home --default --trust > "$R/c4.log" 2>&1 < /dev/null || { cat "$R/c4.log"; fail 'clone --home'; }
[[ -f "$R/gojohome/team/solo/domain.json" && $(default_ws) == "$R/gojohome/team/solo" ]] && grep -Fq -- '--home is deprecated since 0.17.0' "$R/c4.log" && ok '--home still works, warns once and --default switches the default' || { cat "$R/c4.log"; fail '--home'; }

# 5. the gojo home is a setting
git clone -q --bare "$R/team-a" "$R/remote/home2.git"
G settings set defaultGojoHome "$R/home2" > "$R/s1.log" 2>&1 || { cat "$R/s1.log"; fail 'settings set defaultGojoHome'; }
env -u GOJO_WORKSPACE_HOME node "$B/gojo.mjs" clone "file://$R/remote/home2.git" --trust > "$R/c5.log" 2>&1 < /dev/null || { cat "$R/c5.log"; fail 'clone with defaultGojoHome'; }
[[ -f "$R/home2/team/home2/domain.json" ]] && ok 'defaultGojoHome decides where gojo clone puts the workspace' || { cat "$R/c5.log"; fail 'defaultGojoHome ignored'; }
[[ $(GOJO_WORKSPACE_HOME= node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(s.defaultGojoHome||"")' "$GOJO_CONFIG_HOME/settings.json") == "$R/home2" ]] && ok 'the setting is stored as an absolute path in settings.json' || fail 'stored value'
G settings set defaultGojoHome '~/gh-tilde' > "$R/s2.log" 2>&1 && grep -Fq "defaultGojoHome=$HOME/gh-tilde" "$R/s2.log" && ok '~ is expanded when the setting is set' || { cat "$R/s2.log"; fail 'tilde'; }
G settings show 2>&1 | grep -Fq "defaultGojoHome: $HOME/gh-tilde" && ok 'settings show lists it' || fail 'settings show'
expect_fail 'a missing value is a usage error' 'usage: gojo settings set defaultGojoHome' G settings set defaultGojoHome
G settings set defaultGojoHome "$R/gojohome" > /dev/null 2>&1
printf '%s\n' '{"defaultGojoHome":"relative/path"}' > "$R/badcfg.json"
mkdir -p "$R/badcfg" && cp "$R/badcfg.json" "$R/badcfg/settings.json"
expect_fail 'a relative defaultGojoHome in settings.json is rejected' 'defaultGojoHome must be an absolute path' env GOJO_CONFIG_HOME="$R/badcfg" node "$B/gojo.mjs" settings show

# 6a. refusals
expect_fail 'refuses a non-empty destination' 'already exists and is not empty' G clone "$A" "$R/gojohome/team/team-a" --trust
expect_fail 'refuses to nest a workspace inside another one' 'would be inside the workspace' G clone "$Bu" "$R/gojohome/team/team-a/inner" --trust
expect_fail '--home belongs to clone only' '--home is only valid with gojo clone' G sync --home
expect_fail 'a missing URL is a usage error' 'usage: gojo clone' G clone
[[ ! -e "$R/gojohome/team/team-a/inner" ]] && ok 'a refused clone leaves nothing behind' || fail 'leftover dir'
cd "$R/gojohome/team/team-a"
git clone -q --bare "$R/team-b" "$R/remote/from-inside.git"
G clone "file://$R/remote/from-inside.git" --trust > "$R/c6.log" 2>&1 < /dev/null || { cat "$R/c6.log"; fail 'clone run from inside a workspace'; }
[[ -f "$R/gojohome/team/from-inside/domain.json" ]] && ok 'run from inside a workspace, the default destination is still the gojo home' || { cat "$R/c6.log"; fail 'from inside'; }
cd "$R"

# 7. untrusted clone fails closed without a terminal and without --trust (shared content)
mkshared "$R/team-c"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false},"checks":[{"name":"probe","command":["true"],"failing":"x"}]}' > "$R/team-c/.gojo/profile/gojo.json"
git -C "$R/team-c" commit -qam checks; git clone -q --bare "$R/team-c" "$R/remote/team-c.git"
cd "$R/cwd"
expect_fail 'without a terminal and without --trust, shared commands are not run' 'is not trusted' G clone "file://$R/remote/team-c.git"
# 8. --team: the team names the directory and the only branch fetched
git clone -q "$R/remote/team-a.git" "$R/team-scout"
git -C "$R/team-scout" switch -qc scout
git -C "$R/team-scout" commit -q --allow-empty -m scout
git -C "$R/team-scout" push -q origin scout
git clone -q --bare "$R/team-scout" "$R/remote/scout.git"
cd "$R/cwd"
G clone "file://$R/remote/scout.git" --team scout --trust > "$R/c8.log" 2>&1 < /dev/null || { cat "$R/c8.log"; fail 'clone --team'; }
[[ -f "$R/gojohome/team/scout/domain.json" && $(registered scout) == "$R/gojohome/team/scout" ]] && ok '--team names the directory and the registry entry' || { cat "$R/c8.log"; fail 'team dir'; }
node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(d.teamName==="scout"?0:1)' "$R/gojohome/team/scout/domain.json" && ok 'the team is recorded in domain.json' || fail 'teamName not recorded'
git -C "$R/gojohome/team/scout" branch -r > "$R/c8.branches"
grep -q 'origin/scout' "$R/c8.branches" && ! grep -q 'origin/main' "$R/c8.branches" && ok 'only the team branch is fetched' || { cat "$R/c8.branches"; fail 'branch scope'; }

# 9. an explicit directory still wins; the team still picks the branch
G clone "file://$R/remote/scout.git" "$R/cwd/elsewhere" --team scout --trust > "$R/c9.log" 2>&1 < /dev/null || { cat "$R/c9.log"; fail 'clone --team into a dir'; }
[[ -f "$R/cwd/elsewhere/domain.json" && ! -e "$R/gojohome/team/elsewhere" ]] && ok 'an explicit directory overrides the team name' || { cat "$R/c9.log"; fail 'explicit dir'; }

# 10. a team that contradicts the workspace is refused
git clone -q "$R/remote/team-a.git" "$R/team-alpha"
git -C "$R/team-alpha" switch -qc alpha
git -C "$R/team-alpha" commit -q --allow-empty -m alpha
node -e 'const fs=require("fs");const f=process.argv[1];const d=JSON.parse(fs.readFileSync(f,"utf8"));d.teamName="alpha";fs.writeFileSync(f,JSON.stringify(d,null,2)+"\n")' "$R/team-alpha/domain.json"
git -C "$R/team-alpha" commit -qam 'team alpha'
git -C "$R/team-alpha" branch beta
git clone -q --bare "$R/team-alpha" "$R/remote/alpha.git"
expect_fail 'a team that contradicts the workspace teamName is refused' "teamName is already 'alpha'" G clone "file://$R/remote/alpha.git" --team beta --trust

# 11. under a terminal clone asks the team before fetching and names the directory after it
if command -v expect >/dev/null 2>&1; then
  git -C "$R/team-scout" branch ttyteam
  git clone -q --bare "$R/team-scout" "$R/remote/tty.git"
  cd "$R/cwd"
  expect -c "set timeout 30; log_file -noappend $R/c11.log; spawn node $B/gojo.mjs clone file://$R/remote/tty.git --trust; expect -timeout 30 \"Team name\" {send \"ttyteam\\r\"} timeout {exit 9}; expect -timeout 90 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/c11.log"; fail 'clone under a terminal'; }
  [[ -f "$R/gojohome/team/ttyteam/domain.json" && ! -e "$R/gojohome/team/tty" ]] && ok 'clone asks the team first under a terminal and names the directory after it' || { cat "$R/c11.log"; fail 'clone team prompt'; }
  git -C "$R/gojohome/team/ttyteam" branch -r | grep -q 'origin/ttyteam' && ok 'and fetches that branch' || fail 'tty branch'
  cd "$R"
else
  ok 'clone team prompt (expect not installed)'
fi
# 12. clone asks, per selected connector, for the variables it needs (hidden, stored locally)
if command -v expect >/dev/null 2>&1; then
  mkdir -p "$R/mcpws/.gojo/profile"
  printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false}}' > "$R/mcpws/.gojo/profile/gojo.json"
  printf '%s\n' '{"servers":{"needs-key":{"url":"http://example.invalid/mcp","requiredEnv":["CLONE_TEST_SECRET"]}}}' > "$R/mcpws/.gojo/profile/mcp-catalog.json"
  printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":false,"servers":["needs-key"]}}' > "$R/mcpws/domain.json"
  git -C "$R/mcpws" init -qb mcpteam && git -C "$R/mcpws" add -A && git -C "$R/mcpws" commit -qm mcp
  git clone -q --bare "$R/mcpws" "$R/remote/mcpws.git"
  cd "$R/cwd"
  expect -c "set timeout 30; log_file -noappend $R/c12.log; spawn node $B/gojo.mjs clone file://$R/remote/mcpws.git --team mcpteam --trust; expect -timeout 30 \"Enable on this machine\" {send \"all\\r\"} timeout {exit 9}; expect -timeout 30 \"needs-key CLONE_TEST_SECRET (input hidden\" {send \"clone-secret-value\\r\"} timeout {exit 8}; expect -timeout 90 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/c12.log"; fail 'clone did not ask the connector credential'; }
  node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(d.CLONE_TEST_SECRET==="clone-secret-value"?0:1)' "$GOJO_SECRETS_FILE" \
    && ok 'clone asks a selected connector for its required variable and stores it in the local credential store' || { cat "$R/c12.log"; fail 'secret not stored'; }
  ! grep -Fq 'clone-secret-value' "$R/c12.log" && ! grep -Fq 'clone-secret-value' "$R/gojohome/team/mcpteam/domain.json" && ok 'the value is neither echoed nor written into the workspace' || fail 'secret leaked'
  [[ $(grep -c 'Credentials for the selected connectors' "$R/c12.log") == 1 ]] && grep -Fq 'ready: cd' "$R/c12.log" && ok 'the setup step after the clone does not ask for the credentials a second time' || { cat "$R/c12.log"; fail 'credentials asked twice'; }
  ! pgrep -f "$R/state/gateway/engine.py" > /dev/null && ok 'asking for credentials starts no gateway' || { pkill -f "$R/state/gateway/engine.py"; fail 'a gateway was left running'; }
  cd "$R"
else
  ok 'clone connector credentials (expect not installed)'
fi
# 13. a fresh machine has no APM yet: the first sync stages the mandatory
# plugins and leaves their install to gojo setup instead of failing the clone
mkdir -p "$R/plugws/.gojo/profile" "$R/noapm"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":true,"mcp":false}}' > "$R/plugws/.gojo/profile/gojo.json"
printf '%s\n' '{"plugins":[{"name":"team-skill","kind":"apm","package":"acme/team-skill#1.0.0"}]}' > "$R/plugws/.gojo/profile/plugins.json"
printf '%s\n' '{"servers":{"demo":{"url":"http://example.invalid/mcp"}}}' > "$R/plugws/.gojo/profile/mcp-catalog.json"
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"skills":[{"source":"apm","package":"acme/domain-skill#2.0.0"}],"mcp":{"enabled":false,"servers":["demo"]},"tools":[{"name":"absent","check":["gojo-absent-tool-xyz","--version"]}]}' > "$R/plugws/domain.json"
git -C "$R/plugws" init -qb plugteam && git -C "$R/plugws" add -A && git -C "$R/plugws" commit -qm plugins
git clone -q --bare "$R/plugws" "$R/remote/plugws.git"
# PATH with node and git but certainly no apm
ln -s "$(command -v node)" "$R/noapm/node"; ln -s "$(command -v git)" "$R/noapm/git"
cd "$R/cwd"
# The default path continues into setup: APM is missing, so setup cannot install the plugins; the clone says so, exits 1 and prints no ready line.
PATH="$R/noapm:/usr/bin:/bin" G clone "file://$R/remote/plugws.git" --team plugteam --user alice --trust > "$R/c13.log" 2>&1 < /dev/null && { cat "$R/c13.log"; fail 'clone without APM exited 0 although setup could not install the plugins'; }
grep -Fq 'APM is not installed yet, so the mandatory plugins and APM skills wait; install APM' "$R/c13.log" && [[ -f "$R/gojohome/team/plugteam/domain.json" ]] \
  && ok 'without APM the first sync defers the mandatory plugins and the clone itself completes' || { cat "$R/c13.log"; fail 'plugins not deferred'; }
grep -Fq 'mandatory plugins not synced: apm CLI not found' "$R/c13.log" && grep -Fq 'setup reported problems; fix them, then run: cd' "$R/c13.log" && ! grep -Fq 'ready:' "$R/c13.log" \
  && ok 'its setup step reports the missing APM, exits 1 and prints no ready line' || { cat "$R/c13.log"; fail 'setup problem report'; }
# --no-setup keeps the earlier behaviour: nothing but the clone, and a pointer at gojo setup.
PATH="$R/noapm:/usr/bin:/bin" G clone "file://$R/remote/plugws.git" "$R/elsewhere/plugws-nosetup" --team plugteam --trust --no-setup > "$R/c13n.log" 2>&1 < /dev/null || { cat "$R/c13n.log"; fail 'clone --no-setup without APM'; }
grep -Fq "next: cd $R/elsewhere/plugws-nosetup && gojo setup --install-tools && gojo doctor" "$R/c13n.log" && ok 'with --no-setup and a declared tool missing the clone points at gojo setup --install-tools' || { cat "$R/c13n.log"; fail 'next-step hint'; }
grep -Fq "ready: cd $R/gojohome/team/team-a && gojo start <work-item> --repos <group/repo,...>" "$R/c1.log" && ok 'a clone that finishes setup ends with the ready line' || { cat "$R/c1.log"; fail 'ready line'; }
[[ $(git -C "$R/gojohome/team/plugteam" branch --show-current) == alice/* ]] && ok '--user names the user branch the clone selects' || { git -C "$R/gojohome/team/plugteam" branch -a; fail 'user branch ignored --user'; }
node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(s.username==="alice"?0:1)' "$GOJO_CONFIG_HOME/settings.json" && ok 'and is remembered for later commands' || fail '--user not remembered'
PATH="$R/noapm:/usr/bin:/bin" G sync --workspace "$R/gojohome/team/plugteam" > "$R/c13b.log" 2>&1 < /dev/null && { cat "$R/c13b.log"; fail 'plain sync without APM succeeded'; }
grep -Fq 'apm CLI not found' "$R/c13b.log" && ok 'a later gojo sync still requires APM for the plugins' || { cat "$R/c13b.log"; fail 'sync without APM'; }
# Once APM exists, gojo setup (here with --no-mcp) installs both the plugin and the workspace's APM skill.
cat > "$R/noapm/apm" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "$APM_CALLS"
exit 0
SH
chmod +x "$R/noapm/apm"
export APM_CALLS="$R/apm-calls"; : > "$APM_CALLS"
PATH="$R/noapm:/usr/bin:/bin" G setup -y --no-mcp --workspace "$R/gojohome/team/plugteam" > "$R/c13c.log" 2>&1 < /dev/null || { cat "$R/c13c.log"; fail 'setup --no-mcp after a deferred clone'; }
grep -q '^install acme/team-skill#1.0.0 -g -t claude$' "$APM_CALLS" && grep -q '^install acme/domain-skill#2.0.0 -g -t claude$' "$APM_CALLS" \
  && ok 'setup --no-mcp then installs the plugin and the workspace APM skill' || { cat "$APM_CALLS" "$R/c13c.log"; fail 'deferred installs'; }
cd "$R"
printf 'PASS: %s clone tests\n' "$pass"
