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
