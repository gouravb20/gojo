#!/bin/bash
set -euo pipefail
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
trap 'rm -rf "$R"' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle
export HOME="$R/home" GOJO_WORKSPACE="$R/workspace" GOJO_CONFIG_HOME="$R/config"
export CALLS="$R/calls" PATH="$R/bin:$PATH"
P="$GOJO_WORKSPACE/.gojo/profiles/test"
mkdir -p "$B" "$HOME" "$R/bin" "$P"
cp "$SOURCE"/{gojo.mjs,package.json,.env.example} "$B/"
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
G() { node "$B/gojo.mjs" "$@"; }
G setup --trust --no-mcp > "$R/setup.log" 2>&1 || { cat "$R/setup.log"; exit 1; }
[[ $(cat "$CALLS") == 'setup-check status' ]]
grep -Fq 'Orca (gojo orca install), herdr (gojo herdr)' "$R/setup.log"
echo 'ok 1 - setup lists optional tools without probing them and runs only the declared environment check'
node -e 'const p=require("path");const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).defaultGojoHome;process.exit(v&&p.resolve(v)===p.resolve(process.argv[2],"gojo")?0:1)' "$GOJO_CONFIG_HOME/settings.json" "$HOME" && grep -Fq 'gojo home: ' "$R/setup.log" \
  && echo 'ok 1b - setup records the gojo home (~/gojo) in settings.json' || { cat "$R/setup.log"; ls -la "$GOJO_CONFIG_HOME"; cat "$GOJO_CONFIG_HOME/settings.json"; echo 'setup did not record defaultGojoHome' >&2; exit 1; }
if command -v expect >/dev/null 2>&1; then
  export B
  expect <<'EXPECT'
set timeout 15
spawn node $env(B)/gojo.mjs setup --no-mcp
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
spawn node $env(B)/gojo.mjs setup --trust --no-mcp -y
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
spawn node $env(B)/gojo.mjs setup --trust --no-mcp --install-tools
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
spawn node $env(B)/gojo.mjs setup --trust --no-mcp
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
spawn node $env(B)/gojo.mjs setup --trust --no-mcp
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
G setup --trust --no-mcp -y --install-tools > "$R/tools-ws.log" 2>&1 || { cat "$R/tools-ws.log"; exit 1; }
[[ -e "$R/env-tool-ran" && -e "$R/agent-ws-ran" && ! -e "$R/agent-env-ran" ]] || { cat "$R/tools-ws.log"; exit 1; }
echo 'ok 15 - workspace tools are installed with the environment’s, and replace an environment tool of the same name'

# 16. a malformed workspace tools entry is refused
printf '%s\n' '{"profile":"test","tools":[{"name":"broken","check":"not-an-array"}]}' > "$GOJO_WORKSPACE/domain.json"
G setup --trust --no-mcp -y > "$R/tools-ws-bad.log" 2>&1 && { cat "$R/tools-ws-bad.log"; exit 1; }
grep -Fq 'domain.json: tools[0] needs a non-empty check argument array' "$R/tools-ws-bad.log" || { cat "$R/tools-ws-bad.log"; exit 1; }
echo 'ok 16 - a malformed domain.json tools entry is refused'
printf '%s\n' '{"profile":"test"}' > "$GOJO_WORKSPACE/domain.json"
