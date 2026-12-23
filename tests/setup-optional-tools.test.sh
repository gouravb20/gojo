#!/bin/bash
set -euo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle
export HOME="$R/home" GOJO_WORKSPACE="$R/workspace" GOJO_CONFIG_HOME="$R/config"
export CALLS="$R/calls" PATH="$R/bin:$PATH"
P="$GOJO_WORKSPACE/.gojo/profiles/test"
mkdir -p "$B" "$HOME" "$R/bin" "$P"
cp "$SOURCE"/{gojo.mjs,package.json,.env.example,domain.schema.json,domain.lock.schema.json} "$B/"
cp -R "$SOURCE/src" "$B/"
printf '%s\n' '{"profile":"test"}' > "$GOJO_WORKSPACE/domain.json"
cat > "$P/gojo.json" <<'JSON'
{"schemaVersion":1,"name":"test","checks":[{"name":"test service","command":["setup-check","status"]}]}
JSON
: > "$CALLS"
for name in orca herdr brew apm claude gh az setup-check; do
  cat > "$R/bin/$name" <<'SCRIPT'
#!/bin/sh
printf '%s %s\n' "${0##*/}" "$*" >> "$CALLS"
printf 'ok\n'
SCRIPT
  chmod +x "$R/bin/$name"
done
# `gojo setup` reads the gojo plugin state through Claude's public CLI
# (`claude plugin list --json`). That read-only probe is not an optional-tool
# probe, so the fake claude answers it with an empty list and records it apart
# from CALLS, which asserts what the optional-tool paths run.
cat > "$R/bin/claude" <<'SCRIPT'
#!/bin/sh
if [ "$1 $2" = "plugin list" ]; then printf '%s\n' "$*" >> "$CALLS.plugin"; printf '[]\n'; exit 0; fi
printf '%s %s\n' "${0##*/}" "$*" >> "$CALLS"
printf 'ok\n'
SCRIPT
chmod +x "$R/bin/claude"
G() { node "$B/gojo.mjs" "$@"; }
G setup --trust --no-mcp > "$R/setup.log" 2>&1 || { cat "$R/setup.log"; exit 1; }
[[ $(cat "$CALLS") == 'setup-check status' ]]
grep -Fq 'Orca (gojo orca install), herdr (gojo herdr)' "$R/setup.log"
echo 'ok 1 - setup lists optional tools without probing them and runs only the declared environment check'
node -e 'const p=require("path");const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).defaultGojoHome;process.exit(v&&p.resolve(v)===p.resolve(process.argv[2],"gojo")?0:1)' "$GOJO_CONFIG_HOME/settings.json" "$HOME" && grep -Fq 'gojo home: ' "$R/setup.log" \
  && echo 'ok 1b - setup records the gojo home (~/gojo) in settings.json' || { cat "$R/setup.log"; ls -la "$GOJO_CONFIG_HOME"; cat "$GOJO_CONFIG_HOME/settings.json"; echo 'setup did not record defaultGojoHome' >&2; exit 1; }
# The expect-driven cases below run `gojo setup` on a pseudo-terminal, where the
# gojo Claude Code plugin offer would also ask a question. They test the tool and
# check prompts, so they pass --no-plugins (tests/plugin-install.test.sh covers the offer).
if command -v expect >/dev/null 2>&1; then
  export B
  expect <<'EXPECT'
set timeout 15
spawn node $env(B)/gojo.mjs setup --no-mcp --no-plugins
expect {
    -re {Set up (Orca|herdr)} { exit 1 }
    timeout { exit 1 }
    eof { exit [lindex [wait] 3] }
}
EXPECT
  [[ $(cat "$CALLS") == $'setup-check status\nsetup-check status' ]]
  echo 'ok 2 - interactive setup never prompts for or invokes the optional tools'
else
  echo 'skip - interactive setup test needs expect(1)'
fi
: > "$CALLS"
G orca install | grep -Fq 'orca: already installed'
G herdr | grep -Fq 'herdr: already installed'
[[ $(cat "$CALLS") == $'orca --version\nherdr --version' ]]
echo 'ok 3 - explicit install commands reuse installed tools without calling Homebrew'
: > "$CALLS"
G setup --no-mcp --orca --herdr > "$R/legacy.log" 2>&1
grep -Fq 'orca: already installed' "$R/legacy.log" && grep -Fq 'herdr: already installed' "$R/legacy.log"
! grep -q '^brew' "$CALLS"
echo 'ok 4 - legacy setup --orca/--herdr opt-ins reuse installed tools'
printf '#!/bin/sh\nexit 3\n' > "$R/bin/failing-check"; chmod +x "$R/bin/failing-check"
cat > "$P/gojo.json" <<'JSON'
{"schemaVersion":1,"name":"test","checks":[
 {"name":"absent tool","command":["gojo-test-no-such-binary"],"missing":"install the absent tool"},
 {"name":"broken tool","command":["failing-check"],"failing":"run broken-tool login"}]}
JSON
G setup --trust --no-mcp > "$R/checks.log" 2>&1 || { cat "$R/checks.log"; exit 1; }
grep -Fq 'absent tool: gojo-test-no-such-binary not found - install the absent tool' "$R/checks.log"
grep -Fq 'broken tool: run broken-tool login' "$R/checks.log"
echo 'ok 5 - missing (ENOENT) and failing environment checks report their guidance without aborting setup'

# A check that fails can carry a fix. Without consent nothing runs; with
# --install-tools the fix runs, the check is re-run, and a fix that leaves the
# check failing reports it.
printf '#!/bin/sh\n[ -f %s/fixed ]\n' "$R" > "$R/bin/fixable-check"; chmod +x "$R/bin/fixable-check"
cat > "$P/gojo.json" <<JSON
{"schemaVersion":1,"name":"test","checks":[
 {"name":"needs fix","command":["fixable-check"],"failing":"run the fix","fix":["sh","-c","touch $R/fixed"]}]}
JSON
G setup --trust --no-mcp < /dev/null > "$R/fix-none.log" 2>&1 || true
[[ ! -e "$R/fixed" ]] && grep -Fq 'needs fix: run the fix' "$R/fix-none.log" \
  && echo 'ok 5a - a failing check without consent runs no fix' || { cat "$R/fix-none.log"; exit 1; }
G setup --trust --no-mcp --install-tools < /dev/null > "$R/fix-run.log" 2>&1 || { cat "$R/fix-run.log"; exit 1; }
grep -Fq "fixing needs fix: sh -c touch $R/fixed" "$R/fix-run.log" && grep -Fq 'needs fix: fixed' "$R/fix-run.log" \
  && echo 'ok 5b - --install-tools consents to a check fix, and the check is re-run' || { cat "$R/fix-run.log"; exit 1; }
cat > "$P/gojo.json" <<JSON
{"schemaVersion":1,"name":"test","checks":[
 {"name":"never fixed","command":["failing-check"],"failing":"run the fix","fix":["sh","-c","true"]}]}
JSON
rc=0; G setup --trust --no-mcp --install-tools < /dev/null > "$R/fix-fails.log" 2>&1 || rc=$?
[[ $rc -eq 1 ]] && grep -Fq 'never fixed: the check still fails after its fix' "$R/fix-fails.log" \
  && echo 'ok 5c - a fix that leaves the check failing is reported and exits 1' || { cat "$R/fix-fails.log"; exit 1; }
# TEMPORARY gate (removed by window C1): strict setup is not integrated yet.
if G doctor --help 2>&1 | grep -q -- '--offline'; then
  if G setup --trust --no-mcp --strict > "$R/checks-strict.log" 2>&1; then
    echo 'strict setup accepted failed environment checks' >&2; exit 1
  fi
  grep -Fq 'strict: 2 actionable warnings; exiting 1' "$R/checks-strict.log"
  if GOJO_STRICT=1 G setup --trust --no-mcp > "$R/checks-env-strict.log" 2>&1; then
    echo 'GOJO_STRICT=1 setup accepted failed environment checks' >&2; exit 1
  fi
  echo 'ok 6 - failed and missing environment checks fail strict setup and GOJO_STRICT=1 after reporting guidance'
fi

# 7. a declared tool that is already present is never installed
cat > "$P/gojo.json" <<JSON
{"schemaVersion":1,"name":"test","tools":[
 {"name":"present tool","check":["setup-check","status"],"install":["sh","-c","touch $R/present-install-ran"]}]}
JSON
G setup --trust --no-mcp > "$R/tools-present.log" 2>&1 || { cat "$R/tools-present.log"; exit 1; }
[[ ! -e "$R/present-install-ran" ]]
grep -Fq 'present tool: already installed' "$R/tools-present.log"
echo 'ok 7 - a declared tool whose check command exists is reported, not installed'

# 8. without a terminal nothing is installed unless --install-tools asks for it; the command is printed
cat > "$P/gojo.json" <<JSON
{"schemaVersion":1,"name":"test","tools":[
 {"name":"declared tool","check":["declared-tool","--version"],
  "install":["sh","-c","echo '#!/bin/sh' > $R/bin/declared-tool; echo 'echo declared-tool 1.0' >> $R/bin/declared-tool; chmod +x $R/bin/declared-tool"],
  "hint":"https://example.invalid/declared-tool"}]}
JSON
G setup --trust --no-mcp > "$R/tools-nontty.log" 2>&1 || { cat "$R/tools-nontty.log"; exit 1; }
[[ ! -e "$R/bin/declared-tool" ]] || { cat "$R/tools-nontty.log"; exit 1; }
grep -Fq 'missing tools (declared tool); install them with:' "$R/tools-nontty.log"
grep -Fq "declared tool: sh -c echo '#!/bin/sh' > $R/bin/declared-tool" "$R/tools-nontty.log"
echo 'ok 8 - a non-interactive setup prints the install command and installs nothing'
# -y answers routine questions; it never changes the machine.
G setup --trust --no-mcp -y > "$R/tools-nontty-y.log" 2>&1 || { cat "$R/tools-nontty-y.log"; exit 1; }
[[ ! -e "$R/bin/declared-tool" ]] || { cat "$R/tools-nontty-y.log"; exit 1; }
grep -Fq 'or re-run gojo setup --install-tools' "$R/tools-nontty-y.log"
echo 'ok 8b - -y alone installs nothing and names the explicit flag'
# --install-tools is the explicit request, so containers and CI do get the tools
G setup --trust --no-mcp -y --install-tools > "$R/tools-nontty-flag.log" 2>&1 || { cat "$R/tools-nontty-flag.log"; exit 1; }
[[ -x "$R/bin/declared-tool" ]] || { cat "$R/tools-nontty-flag.log"; exit 1; }
grep -Fq 'declared tool: declared-tool 1.0' "$R/tools-nontty-flag.log"
echo 'ok 8c - with --install-tools a non-interactive setup (a container, CI) installs the declared tools'
G sync --install-tools > "$R/flag-elsewhere.log" 2>&1 && { cat "$R/flag-elsewhere.log"; exit 1; }
grep -Fq -- '--install-tools is only valid with gojo setup' "$R/flag-elsewhere.log"
echo 'ok 8d - --install-tools is refused outside gojo setup'

if command -v expect >/dev/null 2>&1; then
  export R B
  # 9. under a terminal -y still asks, and a blank answer means no
  rm -f "$R/bin/declared-tool"
  expect <<'EXPECT'
set timeout 30
log_file -noappend $env(R)/tools-y.log
spawn node $env(B)/gojo.mjs setup --trust --no-mcp -y --no-plugins
expect {
    -re {install them now\? \[y/N\]} { send "\r" }
    timeout { exit 8 }
    eof { exit 9 }
}
expect {
    timeout { exit 8 }
    eof { exit [lindex [wait] 3] }
}
EXPECT
  [[ ! -e "$R/bin/declared-tool" ]] || { cat "$R/tools-y.log"; exit 1; }
  ! grep -Fq 'installing declared tool' "$R/tools-y.log" || { cat "$R/tools-y.log"; exit 1; }
  echo 'ok 9 - under a terminal -y does not answer the install question, and a blank answer installs nothing'

  # 9b. --install-tools under a terminal installs without asking, then re-checks the tool
  expect <<'EXPECT'
set timeout 30
log_file -noappend $env(R)/tools-flag.log
spawn node $env(B)/gojo.mjs setup --trust --no-mcp --install-tools --no-plugins
expect {
    -re {install them now} { exit 9 }
    timeout { exit 8 }
    eof { exit [lindex [wait] 3] }
}
EXPECT
  [[ -x "$R/bin/declared-tool" ]] || { cat "$R/tools-flag.log"; exit 1; }
  grep -Fq 'installing declared tool: sh -c' "$R/tools-flag.log"
  grep -Fq 'declared tool: declared-tool 1.0' "$R/tools-flag.log"
  echo 'ok 9b - --install-tools installs without asking and reports the check output'

  # 10. without -y the same install is one confirmation
  rm -f "$R/bin/declared-tool"
  expect <<'EXPECT'
set timeout 30
log_file -noappend $env(R)/tools-ask.log
spawn node $env(B)/gojo.mjs setup --trust --no-mcp --no-plugins
expect {
    -re {install them now} { send "y\r" }
    timeout { exit 8 }
    eof { exit [lindex [wait] 3] }
}
expect {
    timeout { exit 8 }
    eof { exit [lindex [wait] 3] }
}
EXPECT
  [[ -x "$R/bin/declared-tool" ]] || { cat "$R/tools-ask.log"; exit 1; }
  grep -Fq 'declared tool: declared-tool 1.0' "$R/tools-ask.log"
  echo 'ok 10 - interactive setup asks once before installing the declared tools'

  # 11. answering no leaves the tool uninstalled
  rm -f "$R/bin/declared-tool"
  expect <<'EXPECT'
set timeout 30
log_file -noappend $env(R)/tools-no.log
spawn node $env(B)/gojo.mjs setup --trust --no-mcp --no-plugins
expect {
    -re {install them now} { send "n\r" }
    timeout { exit 8 }
    eof { exit [lindex [wait] 3] }
}
expect {
    timeout { exit 8 }
    eof { exit [lindex [wait] 3] }
}
EXPECT
  [[ ! -e "$R/bin/declared-tool" ]] || { cat "$R/tools-no.log"; exit 1; }
  echo 'ok 11 - declining the question installs nothing'
else
  echo 'skip - declared tool install tests need expect(1)'
fi

# 12. a malformed tools entry is rejected by profile validate and by setup
printf '%s\n' '{"schemaVersion":1,"name":"test","tools":[{"name":"broken"}]}' > "$P/gojo.json"
G profile validate "$P" > "$R/tools-validate.log" 2>&1 && { cat "$R/tools-validate.log"; exit 1; }
grep -Fq 'tools[0] needs a non-empty check argument array' "$R/tools-validate.log"
G setup --trust --no-mcp > "$R/tools-bad.log" 2>&1 && { cat "$R/tools-bad.log"; exit 1; }
grep -Fq 'invalid profile at' "$R/tools-bad.log"
grep -Fq 'tools[0] needs a non-empty check argument array' "$R/tools-bad.log"
echo 'ok 12 - a tools entry without a check array is rejected by profile validate and by setup'

# 13. an install for another platform is never run here; the hint is shown
PNAME=$(node -p 'process.platform')
OTHER=darwin; [[ $PNAME == darwin ]] && OTHER=linux
cat > "$P/gojo.json" <<JSON
{"schemaVersion":1,"name":"test","tools":[
 {"name":"other platform","check":["other-platform-tool","--version"],
  "install":{"$OTHER":["sh","-c","touch $R/other-platform-ran"]},
  "hint":"https://example.invalid/other-platform"}]}
JSON
G setup --trust --no-mcp -y > "$R/tools-platform.log" 2>&1 || { cat "$R/tools-platform.log"; exit 1; }
[[ ! -e "$R/other-platform-ran" ]] || { cat "$R/tools-platform.log"; exit 1; }
grep -Fq 'other platform: other-platform-tool not found - https://example.invalid/other-platform' "$R/tools-platform.log"
echo 'ok 13 - an install declared for another platform is not run; the hint is shown instead'

# 14. an unknown install platform is rejected by profile validate
printf '%s\n' '{"schemaVersion":1,"name":"test","tools":[{"name":"bad","check":["x","--version"],"install":{"plan9":["sh","-c","true"]}}]}' > "$P/gojo.json"
G profile validate "$P" > "$R/tools-platform-bad.log" 2>&1 && { cat "$R/tools-platform-bad.log"; exit 1; }
grep -Fq "install platform 'plan9' must be one of darwin, linux, win32" "$R/tools-platform-bad.log"
echo 'ok 14 - an unknown install platform is rejected by profile validate'

# 15. the workspace declares its own tools (the agent CLI); they merge over the environment's by name
cat > "$P/gojo.json" <<JSON
{"schemaVersion":1,"name":"test","tools":[
 {"name":"env tool","check":["env-tool","--version"],"install":["sh","-c","touch $R/env-tool-ran"]},
 {"name":"agent","check":["agent-from-env","--version"],"install":["sh","-c","touch $R/agent-env-ran"]}]}
JSON
cat > "$GOJO_WORKSPACE/domain.json" <<JSON
{"profile":"test","tools":[
 {"name":"agent","check":["agent-cli","--version"],"install":["sh","-c","touch $R/agent-ws-ran"]}]}
JSON
# The fake installers only leave a mark, so both tools stay missing: setup says so and exits 1.
G setup --trust --no-mcp -y --install-tools > "$R/tools-ws.log" 2>&1 && { cat "$R/tools-ws.log"; exit 1; }
[[ -e "$R/env-tool-ran" && -e "$R/agent-ws-ran" && ! -e "$R/agent-env-ran" ]] || { cat "$R/tools-ws.log"; exit 1; }
grep -Fq 'not installed: env tool, agent' "$R/tools-ws.log" || { cat "$R/tools-ws.log"; exit 1; }
echo 'ok 15 - workspace tools are installed with the environment’s, and replace an environment tool of the same name'

# 16. a malformed workspace tools entry is refused
printf '%s\n' '{"profile":"test","tools":[{"name":"broken","check":"not-an-array"}]}' > "$GOJO_WORKSPACE/domain.json"
G setup --trust --no-mcp -y > "$R/tools-ws-bad.log" 2>&1 && { cat "$R/tools-ws-bad.log"; exit 1; }
grep -Fq 'domain.json: tools[0] needs a non-empty check argument array' "$R/tools-ws-bad.log" || { cat "$R/tools-ws-bad.log"; exit 1; }
echo 'ok 16 - a malformed domain.json tools entry is refused'
printf '%s\n' '{"profile":"test"}' > "$GOJO_WORKSPACE/domain.json"

# 17. the PATH, lookup, sudo-shim and shell-block helpers (pure; nothing is installed)
node --input-type=module - "$B/src/core/tools.mjs" "$R/helpers" <<'JS' || { echo 'helper checks failed' >&2; exit 1; }
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const [, , mod, dir] = process.argv;
const t = await import(mod);
const assert = (cond, msg) => { if (!cond) { console.error(msg); process.exit(1); } };
fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
assert(t.pathWith('/a:/b', ['/b', '/c']) === '/a:/b:/c', 'pathWith appends only what is missing');
assert(t.pathWith('', ['/c']) === '/c', 'pathWith on an empty PATH');
assert(JSON.stringify(t.userToolDirs({ home: '/h', platform: 'linux' })) === JSON.stringify(['/h/.local/bin']), 'userToolDirs on Linux');
assert(t.userToolDirs({ home: '/h', platform: 'win32' }).length === 0, 'no user tool dirs on Windows');
const tool = path.join(dir, 'bin', 'probe-me');
fs.writeFileSync(tool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
fs.writeFileSync(path.join(dir, 'bin', 'not-exec'), 'x', { mode: 0o644 });
assert(t.findOnPath('probe-me', `/nonexistent:${path.join(dir, 'bin')}`) === tool, 'findOnPath finds an executable');
assert(t.findOnPath('not-exec', path.join(dir, 'bin')) === null, 'findOnPath skips a file without the execute bit');
assert(t.findOnPath('', path.join(dir, 'bin')) === null, 'findOnPath ignores an empty name');
// The shim exists only as root, without sudo, off Windows.
const shim = path.join(dir, 'shims');
assert(t.installShimDirs({ dir: shim, uid: 1000, envPath: '/nonexistent', platform: 'linux' }).length === 0, 'no shim for a normal user');
assert(t.installShimDirs({ dir: shim, uid: 0, envPath: path.join(dir, 'bin'), platform: 'win32' }).length === 0, 'no shim on Windows');
fs.writeFileSync(path.join(dir, 'bin', 'sudo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
assert(t.installShimDirs({ dir: shim, uid: 0, envPath: path.join(dir, 'bin'), platform: 'linux' }).length === 0, 'no shim when sudo exists');
assert(!fs.existsSync(shim), 'nothing written when no shim is needed');
fs.rmSync(path.join(dir, 'bin', 'sudo'));
const dirs = t.installShimDirs({ dir: shim, uid: 0, envPath: path.join(dir, 'bin'), platform: 'linux' });
assert(dirs.length === 1 && dirs[0] === shim && fs.statSync(path.join(shim, 'sudo')).mode & 0o111, 'root without sudo gets an executable shim');
const run = (...args) => spawnSync(path.join(shim, 'sudo'), args, { encoding: 'utf8' });
assert(run('-E', 'sh', '-c', 'echo "$0:$1"', 'a', 'b').stdout === 'a:b\n', 'the shim drops flags and runs the command with its arguments');
assert(run('-u', 'root', 'echo', 'hi').stdout === 'hi\n', 'the shim drops an option and its value');
assert(run('-n', '--', 'echo', 'after').stdout === 'after\n', 'the shim stops reading options at --');
assert(run('-v').status === 0, 'sudo with only options does nothing and succeeds');
assert(run('sh', '-c', 'exit 7').status === 7, 'the shim passes the exit code through');
assert(run('GOJO_T=v', 'sh', '-c', 'echo "$GOJO_T"').stdout === 'v\n', 'sudo NAME=value cmd sets the variable for the command');
assert(run('-u', 'root', 'echo', 'root ok').stdout === 'root ok\n', 'sudo -u root runs');
const other = run('-u', 'alice', 'echo', 'never');
assert(other.status !== 0 && !other.stdout && /needs a real sudo/.test(other.stderr), 'sudo -u <other user> is refused, not run as root');
assert(run('--user=alice', 'true').status !== 0, '--user=<other> is refused too');
// The shell block: appended once, idempotent, and it puts ~/.local/bin on PATH.
const home = path.join(dir, 'home');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, '.profile'), 'echo existing');
const changed = t.ensureShellPathBlock({ home });
assert(changed.length === 2, 'both rc files changed the first time');
assert(t.ensureShellPathBlock({ home }).length === 0, 'the second run changes nothing');
const profile = fs.readFileSync(path.join(home, '.profile'), 'utf8');
assert(profile.startsWith('echo existing\n\n# >>> gojo') && profile.split(t.PATH_BLOCK_BEGIN).length === 2, 'the block is appended after existing content, once');
const sh = spawnSync('sh', ['-c', `${t.shellPathBlock()}\n${t.shellPathBlock()}\nprintf %s "$PATH"`], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } });
assert(sh.stdout === `${home}/.local/bin:/usr/bin:/bin`, `the block adds ~/.local/bin once: ${sh.stdout}`);
// The login-shell probe starts from the PATH it is given, not gojo's own.
const lhome = path.join(dir, 'lhome');
fs.mkdirSync(lhome, { recursive: true });
process.env.HOME = lhome;
process.env.PATH = `/gojo-probe-dir:${process.env.PATH}`;
assert(t.loginShellHasDir('/gojo-probe-dir', { envPath: '/usr/bin:/bin' }) === false, 'a directory only on gojo\'s PATH is not on the login PATH');
assert(t.loginShellHasDir('/gojo-probe-dir', { envPath: '/usr/bin:/bin:/gojo-probe-dir' }) === true, 'a directory on the given PATH is');
fs.writeFileSync(path.join(lhome, '.profile'), t.shellPathBlock());
assert(t.loginShellHasDir(path.join(lhome, '.local', 'bin'), { envPath: '/usr/bin:/bin' }) === true, 'the block in ~/.profile reaches a login shell');
JS
echo 'ok 17 - PATH, lookup, root sudo shim and shell PATH block helpers'

# 18. a tool installed into ~/.local/bin is found there even though PATH lacks it
LOCALBIN="$HOME/.local/bin"
cat > "$P/gojo.json" <<JSON
{"schemaVersion":1,"name":"test","tools":[
 {"name":"user tool","check":["gojo-user-tool","--version"],
  "install":["sh","-c","mkdir -p $LOCALBIN && printf '#!/bin/sh\\\\necho user-tool 2.0\\\\n' > $LOCALBIN/gojo-user-tool && chmod +x $LOCALBIN/gojo-user-tool"]}]}
JSON
rm -f "$HOME/.profile" "$HOME/.bashrc"
G setup --trust --no-mcp -y --install-tools > "$R/tools-local.log" 2>&1 || { cat "$R/tools-local.log"; exit 1; }
grep -Fq 'user tool: user-tool 2.0' "$R/tools-local.log" || { cat "$R/tools-local.log"; exit 1; }
if [[ $(node -p process.platform) == linux ]]; then
  grep -Fq '# >>> gojo: tools in ~/.local/bin >>>' "$HOME/.profile" && grep -Fq '# >>> gojo: tools in ~/.local/bin >>>' "$HOME/.bashrc" \
    || { cat "$R/tools-local.log"; echo 'the PATH block was not added on Linux' >&2; exit 1; }
  G setup --trust --no-mcp -y > "$R/tools-local2.log" 2>&1 || { cat "$R/tools-local2.log"; exit 1; }
  grep -Fq 'user tool: already installed' "$R/tools-local2.log" && ! grep -Fq 'which a new shell does not have on PATH' "$R/tools-local2.log" \
    || { cat "$R/tools-local2.log"; echo 'the second run did not see the PATH block' >&2; exit 1; }
  # Tools already installed, no block yet: plain setup only says what to add; --install-tools adds it.
  rm -f "$HOME/.profile" "$HOME/.bashrc"
  G setup --trust --no-mcp -y > "$R/tools-local3.log" 2>&1 || { cat "$R/tools-local3.log"; exit 1; }
  grep -Fq 'which a new shell does not have on PATH' "$R/tools-local3.log" && [[ ! -e "$HOME/.profile" ]] \
    || { cat "$R/tools-local3.log"; echo 'setup without consent changed rc files' >&2; exit 1; }
  G setup --trust --no-mcp -y --install-tools > "$R/tools-local4.log" 2>&1 || { cat "$R/tools-local4.log"; exit 1; }
  grep -Fq '# >>> gojo: tools in ~/.local/bin >>>' "$HOME/.profile" || { cat "$R/tools-local4.log"; echo '--install-tools did not add the PATH block' >&2; exit 1; }
else
  [[ ! -e "$HOME/.profile" && ! -e "$HOME/.bashrc" ]] || { echo 'rc files changed off Linux' >&2; exit 1; }
fi
echo 'ok 18 - a tool the installer puts in ~/.local/bin is found, and (Linux) put on the login PATH under consent'

# 19. doctor lists declared tools by PATH lookup and never runs their checks
cat > "$P/gojo.json" <<JSON
{"schemaVersion":1,"name":"test","tools":[
 {"name":"user tool","check":["gojo-user-tool","--version"]},
 {"name":"absent","check":["sh","-c","touch $R/doctor-ran-check"],"install":["sh","-c","true"]},
 {"name":"gone","check":["gojo-absent-tool-xyz","--version"],"hint":"see the team wiki"}]}
JSON
cp "$GOJO_WORKSPACE/domain.json" "$R/domain.saved"
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"test","source":"workspace","path":".gojo/profiles/test"},"repositories":{"root":"repos","items":[],"submodules":false},"skills":[],"mcp":{"enabled":false,"servers":[]}}' > "$GOJO_WORKSPACE/domain.json"
G doctor > "$R/tools-doctor.log" 2>&1 || true
cp "$R/domain.saved" "$GOJO_WORKSPACE/domain.json"
grep -q 'ok   tool user tool: .*/home/\.local/bin/gojo-user-tool$' "$R/tools-doctor.log" \
  && grep -Fq 'WARN tool gone: gojo-absent-tool-xyz not found; see the team wiki' "$R/tools-doctor.log" \
  && [[ ! -e "$R/doctor-ran-check" ]] || { cat "$R/tools-doctor.log"; echo 'doctor tool rows' >&2; exit 1; }
echo 'ok 19 - doctor reports declared tools by PATH lookup without running them'
printf '%s\n' '{"schemaVersion":1,"name":"test"}' > "$P/gojo.json"

# 20. installers run in a scratch directory with stdin closed when there is no terminal
cat > "$P/gojo.json" <<JSON
{"schemaVersion":1,"name":"test","tools":[
 {"name":"dropper","check":["gojo-dropper-tool","--version"],
  "install":["sh","-c","touch ./dropped-by-installer; cat > $R/installer-stdin; pwd > $R/installer-cwd"]}]}
JSON
rm -f "$R/installer-stdin" "$R/installer-cwd"
(cd "$GOJO_WORKSPACE" && printf 'should-not-reach-installer\n' | G setup --trust --no-mcp -y --install-tools > "$R/tools-scratch.log" 2>&1) && { cat "$R/tools-scratch.log"; exit 1; }
[[ ! -e "$GOJO_WORKSPACE/dropped-by-installer" && -f "$R/installer-cwd" && ! -s "$R/installer-stdin" ]] \
  || { cat "$R/tools-scratch.log"; echo 'installer ran in the workspace or read stdin' >&2; exit 1; }
[[ ! -d $(cat "$R/installer-cwd") ]] || { echo 'the scratch directory was left behind' >&2; exit 1; }
echo 'ok 20 - installers run in a removed scratch directory and read no stdin without a terminal'
printf '%s\n' '{"schemaVersion":1,"name":"test"}' > "$P/gojo.json"
