#!/bin/bash
# gojo clone continues into setup in the same process: at most one combined
# install question (tools and the gojo Claude Code plugin), -y and a missing
# terminal never install, --install-tools/--install-plugin answer it for
# scripts, --no-setup stops after the clone, and the last line says how to
# start work. Local file:// fixture, a fake claude, isolated HOME/config/state.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-clone-setup.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-clone-setup.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle
mkdir -p "$B" "$R/home" "$R/cwd" "$R/bin" "$R/tools" "$R/fake-state"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home"
export GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
export FAKE_CLAUDE_DIR="$R/fake-state" FAKE_TOOLS="$R/tools"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_TRUST GOJO_FOLLOW

G() { node "$B/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }

# A fake claude that knows the plugin commands gojo uses.
cat > "$R/bin/claude" <<'FAKE'
#!/bin/bash
d=$FAKE_CLAUDE_DIR
printf '%s\n' "$*" >> "$d/argv.log"
if [[ "$*" == 'plugin list --json' ]]; then cat "$d/list.json"; exit 0; fi
if [[ "$*" == 'plugin install gojo --marketplace gouravb20/gojo --scope user' ]]; then cp "$d/enabled.json" "$d/list.json"; echo '{"installed":true}'; exit 0; fi
if [[ "$*" == '--version' ]]; then echo 'fake 1.0'; exit 0; fi
exit 2
FAKE
chmod +x "$R/bin/claude"
echo '[{"id":"gojo@gojo","version":"0.34.0","scope":"user","enabled":true,"installPath":"/fake/gojo"}]' > "$R/fake-state/enabled.json"
export PATH="$R/bin:$R/tools:$PATH"
reset() { rm -rf "$R/gojohome" "$GOJO_STATE_DIR" "$GOJO_CONFIG_HOME" "$R/tools"/* "$R/home/.claude"; : > "$R/fake-state/argv.log"; echo '[]' > "$R/fake-state/list.json"; }

# A repository to declare, and a workspace that declares one missing tool.
API=$R/api
git init -qb main "$API" && git -C "$API" commit -q --allow-empty -m api && git clone -q --bare "$API" "$R/api.git"
S=$R/seed
mkdir -p "$S/.gojo/profile"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false}}' > "$S/.gojo/profile/gojo.json"
printf '%s\n' '{"plugins":[]}' > "$S/.gojo/profile/plugins.json"
cat > "$S/domain.json" <<DOM
{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},
 "repositories":{"root":"repos","items":[{"path":"repos/shop/api","repo":"file://$R/api.git"}],"submodules":false},
 "tools":[{"name":"fakejf","check":["fakejf"],"install":["bash","-c","printf '#!/bin/sh\\\\nexit 0\\\\n' > \$FAKE_TOOLS/fakejf; chmod +x \$FAKE_TOOLS/fakejf"]}],
 "mcp":{"enabled":false,"servers":[]}}
DOM
git -C "$S" init -qb shop && git -C "$S" add -A && git -C "$S" commit -qm team
git clone -q --bare "$S" "$R/shop.git"
URL="file://$R/shop.git"
WS=$R/gojohome/team/shop

# 1. without a terminal, nothing is installed; the tool is listed and the run ends with the ready line
reset
G clone "$URL" --team shop --trust --no-mcp </dev/null >"$R/a.log" 2>&1 || { cat "$R/a.log"; fail 'clone without a terminal'; }
[[ ! -e "$R/tools/fakejf" ]] && grep -Fq 'missing tools (fakejf)' "$R/a.log" && ok 'without a terminal setup runs but installs nothing and lists the missing tool' || { cat "$R/a.log"; fail 'non-TTY install'; }
grep -Fq "ready: cd $WS && gojo start <work-item> --repos shop/api" "$R/a.log" && ok 'the clone ends with the ready line naming the declared repository' || { cat "$R/a.log"; fail 'ready line'; }
! [[ -s "$R/fake-state/argv.log" ]] || ! grep -q 'plugin install' "$R/fake-state/argv.log" && ok 'no plugin was installed without consent' || fail 'plugin installed without consent'

# 2. -y never installs
reset
G clone "$URL" --team shop --trust --no-mcp -y </dev/null >"$R/b.log" 2>&1 || { cat "$R/b.log"; fail 'clone -y'; }
[[ ! -e "$R/tools/fakejf" ]] && ! grep -q 'plugin install' "$R/fake-state/argv.log" && ok '-y alone installs neither the tools nor the plugin' || fail '-y installed'

# 3. --install-tools and --install-plugin answer the question for scripts
reset
G clone "$URL" --team shop --trust --no-mcp --install-tools --install-plugin </dev/null >"$R/c.log" 2>&1 || { cat "$R/c.log"; fail 'clone --install-tools --install-plugin'; }
[[ -x "$R/tools/fakejf" ]] && grep -q 'plugin install gojo' "$R/fake-state/argv.log" && ok 'the flags install the missing tool and the plugin' || { cat "$R/c.log"; fail 'flags did not install'; }
grep -Fq 'ready: cd' "$R/c.log" && ok 'and the ready line closes the run' || fail 'ready after install'
G doctor --workspace "$WS" >"$R/doctor.log" 2>&1; ! grep -q '^FAIL\| FAIL ' "$R/doctor.log" && ok 'gojo doctor reports no failure afterwards' || { cat "$R/doctor.log"; fail 'doctor failures'; }

# 4. --no-setup stops after the clone, as before
reset
G clone "$URL" --team shop --trust --no-mcp --no-setup </dev/null >"$R/d.log" 2>&1 || { cat "$R/d.log"; fail 'clone --no-setup'; }
grep -Fq 'next: cd' "$R/d.log" && ! grep -Fq 'ready:' "$R/d.log" && [[ ! -e "$R/tools/fakejf" ]] && ok '--no-setup keeps the old next: line and runs no setup' || { cat "$R/d.log"; fail '--no-setup'; }
G sync --no-setup > "$R/e.log" 2>&1; grep -Fq 'only valid with gojo clone' "$R/e.log" && ok '--no-setup is only valid with clone' || fail '--no-setup scope'

# 5. under a terminal there is exactly one combined question, and Enter installs
if command -v expect >/dev/null 2>&1; then
  reset
  cat > "$R/q.exp" <<EXP
set timeout 90
log_user 1
spawn node $B/gojo.mjs clone $URL --team shop --trust --no-mcp
expect {
  -re {install 1 missing tool \(fakejf\) and the gojo Claude Code plugin\? \[Y/n\]} { send "\r"; exp_continue }
  eof
}
catch wait result
exit [lindex \$result 3]
EXP
  expect "$R/q.exp" > "$R/q.log" 2>&1 || { cat "$R/q.log"; fail 'terminal clone'; }
  [[ $(grep -c '\[Y/n\]' "$R/q.log") == 1 ]] && ok 'one question names the tool and the plugin' || { cat "$R/q.log"; fail 'question count'; }
  [[ -x "$R/tools/fakejf" ]] && grep -q 'plugin install gojo' "$R/fake-state/argv.log" && ok 'Enter installs both' || { cat "$R/q.log"; fail 'Enter did not install'; }
  reset
  sed -i.bak 's/send "\\r"/send "n\\r"/' "$R/q.exp"
  expect "$R/q.exp" > "$R/q2.log" 2>&1 || { cat "$R/q2.log"; fail 'terminal clone, no'; }
  [[ ! -e "$R/tools/fakejf" ]] && ! grep -q 'plugin install' "$R/fake-state/argv.log" && grep -Fq 'ready: cd' "$R/q2.log" && ok 'answering n installs nothing and the clone still finishes' || { cat "$R/q2.log"; fail 'n installed'; }
else
  ok 'terminal question (expect not installed)'
fi

# 5b. the acceptance flow as a user types it: a terminal, no flags, Enter at every question; gojo doctor then fails nothing
if command -v expect >/dev/null 2>&1; then
  reset
  cat > "$R/lit.exp" <<EXP
set timeout 90
log_user 1
spawn node $B/gojo.mjs clone $URL --no-mcp
expect {
  -re {Team name} { send "\r"; exp_continue }
  -re {Continue\? \[Y/n\]} { send "\r"; exp_continue }
  -re {\[Y/n\]} { send "\r"; exp_continue }
  eof
}
catch wait result
exit [lindex \$result 3]
EXP
  expect "$R/lit.exp" > "$R/lit.log" 2>&1 || { cat "$R/lit.log"; fail 'clone with no flags under a terminal'; }
  [[ $(grep -c 'Team name' "$R/lit.log") == 1 && $(grep -c 'Continue? \[Y/n\]' "$R/lit.log") == 1 && $(grep -c 'missing tool' "$R/lit.log") -ge 1 ]] \
    && [[ $(grep -c '\[Y/n\]' "$R/lit.log") == 2 ]] && ok 'no flags: the questions are the team name, Continue? and one install question (three Enters)' || { cat "$R/lit.log"; fail 'literal question count'; }
  G doctor --workspace "$R/gojohome/team/shop" > "$R/lit-doctor.log" 2>&1 && ok 'and gojo doctor then exits 0 with no failure' || { cat "$R/lit-doctor.log"; fail 'doctor after the literal flow'; }
fi

# 6. a failing install is reported, the exit code says so and there is no ready line
S2=$R/seed2
mkdir -p "$S2/.gojo/profile"
cp "$S/.gojo/profile/"* "$S2/.gojo/profile/"
cat > "$S2/domain.json" <<'DOM'
{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},
 "repositories":{"root":"repos","items":[],"submodules":false},
 "tools":[{"name":"badtool","check":["gojo-bad-tool-xyz"],"install":["false"]}],
 "mcp":{"enabled":false,"servers":[]}}
DOM
git -C "$S2" init -qb shop && git -C "$S2" add -A && git -C "$S2" commit -qm bad
git clone -q --bare "$S2" "$R/bad.git"
reset
G clone "file://$R/bad.git" --team shop --trust --no-mcp --install-tools </dev/null >"$R/f.log" 2>&1 && { cat "$R/f.log"; fail 'clone with a failing install exited 0'; }
grep -Fq 'setup reported problems' "$R/f.log" && ! grep -Fq 'ready:' "$R/f.log" && ok 'a failing install exits 1, says so and prints no ready line' || { cat "$R/f.log"; fail 'failing install report'; }

echo "PASS: $pass clone-setup tests"
