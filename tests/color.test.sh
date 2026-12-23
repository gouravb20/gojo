#!/bin/bash
# Color is decoration only: with a terminal (FORCE_COLOR, or a pty) the
# prefixes and status rows carry ANSI codes, and the text with the codes
# stripped is identical to the plain output; in a pipe, with NO_COLOR, with
# FORCE_COLOR=0 or with TERM=dumb there are no codes at all.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-color.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-color.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
NODE=$(command -v node)
# A private bundle copy: the CLI reads a .env next to gojo.mjs, so running it
# from a checkout that has one (GOJO_PROFILE and the like) would change results.
B=$R/bundle
mkdir -p "$B"
(cd "$SOURCE" && cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/" && cp -R profiles mcp skills src "$B/")
mkdir -p "$R/home" "$R/outside" "$R/profile"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
unset GOJO_WORKSPACE GOJO_PROFILE NO_COLOR FORCE_COLOR
esc=$'\x1b'

G() { (cd "$R/outside" && "$NODE" "$B/gojo.mjs" "$@"); }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
same_text() { "$NODE" -e 'const fs=require("fs");const strip=(t)=>t.replace(/\x1b\[[0-9;]*m/g,"");process.exit(strip(fs.readFileSync(process.argv[1],"utf8"))===fs.readFileSync(process.argv[2],"utf8")?0:1)' "$1" "$2"; }

printf '%s\n' '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$R/profile/gojo.json"

# 1. a pipe: plain text, no escapes, and the same rows as always
G profile validate "$R/profile" > "$R/plain.log" 2>&1 || { cat "$R/plain.log"; fail 'profile validate in a pipe'; }
grep -Fq "ok   $R/profile" "$R/plain.log" && ! grep -Fq "$esc" "$R/plain.log" && ok 'a pipe gets plain status rows' || { cat "$R/plain.log"; fail 'pipe plain'; }

# 2. FORCE_COLOR paints the prefixes and status rows, never the message text
FORCE_COLOR=1 G profile validate "$R/profile" > "$R/force.log" 2>&1 || { cat "$R/force.log"; fail 'profile validate with FORCE_COLOR'; }
grep -Fq "${esc}[32mok${esc}[0m   $R/profile" "$R/force.log" && ok 'FORCE_COLOR=1 colors the ok row, the path stays uncolored' || { cat "$R/force.log"; fail 'ok row color'; }
same_text "$R/force.log" "$R/plain.log" && ok 'with the codes stripped the output is byte-identical to the pipe' || fail 'colored text differs from plain'
FORCE_COLOR=1 G settings show > "$R/say.log" 2>&1 && grep -Fq "${esc}[1m${esc}[36m==>${esc}[0m settings:" "$R/say.log" && ok 'the ==> prefix is bold cyan' || { cat "$R/say.log"; fail 'say color'; }
FORCE_COLOR=1 G profile use > "$R/err.log" 2>&1 && fail 'profile use without a name succeeded' || grep -Fq "${esc}[1m${esc}[31merror:${esc}[0m usage: gojo profile use" "$R/err.log" && ok 'the error: prefix is bold red' || { cat "$R/err.log"; fail 'error color'; }

# 2b. an error that reaches the top level as a thrown UserError is red too
FATAL_MOD="file://$B/src/cli/output.mjs" "$NODE" --input-type=module -e 'const { fatalText } = await import(process.env.FATAL_MOD); process.stdout.write(fatalText("error: mandatory plugins not installed\n"))' > "$R/fatal-plain.log" 2>&1
grep -Fq 'error: mandatory plugins not installed' "$R/fatal-plain.log" && ! grep -Fq "$esc" "$R/fatal-plain.log" \
  && ok 'a thrown error is plain in a pipe' || { cat "$R/fatal-plain.log"; fail 'thrown error plain'; }
FORCE_COLOR=1 FATAL_MOD="file://$B/src/cli/output.mjs" "$NODE" --input-type=module -e 'const { fatalText } = await import(process.env.FATAL_MOD); process.stdout.write(fatalText("error: mandatory plugins not installed\n"))' > "$R/fatal-color.log" 2>&1
grep -Fq "${esc}[1m${esc}[31merror:${esc}[0m mandatory plugins not installed" "$R/fatal-color.log" \
  && ok 'a thrown error has the same bold red prefix as a printed one' || { cat "$R/fatal-color.log"; fail 'thrown error color'; }
FORCE_COLOR=1 FATAL_MOD="file://$B/src/cli/output.mjs" "$NODE" --input-type=module -e 'const { fatalText } = await import(process.env.FATAL_MOD); process.stdout.write(fatalText("internal error: boom; rerun with GOJO_DEBUG=1 for the stack\n"))' > "$R/fatal-internal.log" 2>&1
grep -Fq "${esc}[1m${esc}[31minternal error:${esc}[0m boom" "$R/fatal-internal.log" && ok 'internal error: is colored too' || { cat "$R/fatal-internal.log"; fail 'internal error color'; }

# 3. NO_COLOR and FORCE_COLOR=0 win over a terminal; FORCE_COLOR wins over NO_COLOR
for off in NO_COLOR=1 FORCE_COLOR=0; do
  (cd "$R/outside" && env $off "$NODE" "$B/gojo.mjs" settings show) > "$R/off.log" 2>&1
  ! grep -Fq "$esc" "$R/off.log" && ok "$off turns color off" || { cat "$R/off.log"; fail "$off"; }
done
FORCE_COLOR=1 NO_COLOR=1 G settings show > "$R/both.log" 2>&1 && grep -Fq "${esc}[1m${esc}[36m==>" "$R/both.log" && ok 'FORCE_COLOR wins over NO_COLOR' || { cat "$R/both.log"; fail 'precedence'; }
TERM=dumb FORCE_COLOR=1 G settings show > "$R/dumb.log" 2>&1 && ! grep -Fq "$esc" "$R/dumb.log" && ok 'TERM=dumb never colors' || { cat "$R/dumb.log"; fail 'dumb'; }

# 4. a terminal gets color with no variable at all
if command -v expect >/dev/null 2>&1; then
  expect -c "set timeout 30; log_file -noappend $R/tty.log; spawn $NODE $B/gojo.mjs profile validate $R/profile; expect -timeout 30 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/tty.log"; fail 'tty run'; }
  grep -Fq "${esc}[32mok${esc}[0m" "$R/tty.log" && ok 'a terminal gets color without FORCE_COLOR' || { cat "$R/tty.log"; fail 'tty color'; }
else
  ok 'tty color (expect not installed)'
fi

echo "PASS: $pass color tests"
