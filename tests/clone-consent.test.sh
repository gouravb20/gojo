#!/bin/bash
# gojo clone is the consent: a short summary with a default of yes, --review for
# the full list, --trust / GOJO_TRUST=1 for scripts, and source trust mode for
# the workspace afterwards. Local file:// fixture, isolated HOME/config/state.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-clone-consent.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-clone-consent.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle
mkdir -p "$B" "$R/home" "$R/cwd"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home"
export GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_TRUST

G() { node "$B/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
NOFX=(--no-plugins --no-mcp --no-agents)

# A team workspace that runs things: a tool, an environment check and a test command.
S=$R/seed
mkdir -p "$S/.gojo/profile"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false},"checks":[{"name":"probe","command":["true"],"failing":"probe failed"}]}' > "$S/.gojo/profile/gojo.json"
printf '%s\n' '{"plugins":[]}' > "$S/.gojo/profile/plugins.json"
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"tools":[{"name":"jf","check":["true"],"install":["true"]}],"mcp":{"enabled":false,"servers":[]}}' > "$S/domain.json"
git -C "$S" init -qb shop && git -C "$S" add -A && git -C "$S" commit -qm team
git clone -q --bare "$S" "$R/shop.git"
URL="file://$R/shop.git"

tty_clone() { # <name> <answer to the consent question> [extra args...]
  local name=$1 answer=$2; shift 2
  cat > "$R/$name.exp" <<EXP
set timeout 60
log_user 1
spawn node $B/gojo.mjs clone $URL --team shop {*}[lrange \$argv 1 end]
expect {
  -re {Continue\? \[Y/n\]} { send "$answer\r"; exp_continue }
  -re {Trust this workspace and run these\? \[y/N\]} { send "$answer\r"; exp_continue }
  eof
}
catch wait result
exit [lindex \$result 3]
EXP
  expect "$R/$name.exp" "${NOFX[@]}" "$@" > "$R/$name.log" 2>&1
}
store_by() { node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const r=Object.values(d.workspaces)[0];console.log(r?r.trustedBy:"none")' "$GOJO_STATE_DIR/trust.json" 2>/dev/null || echo none; }
reset() { rm -rf "$R/gojohome" "$GOJO_STATE_DIR" "$GOJO_CONFIG_HOME"; }

# 1. the default is the summary, and Enter accepts it
reset
tty_clone summary "" || { cat "$R/summary.log"; fail 'clone with the default answer'; }
grep -Fq 'This workspace will:' "$R/summary.log" && grep -Fq 'offer to install 1 tool (jf)' "$R/summary.log" && grep -Fq 'run 1 environment check (probe)' "$R/summary.log" \
  && ok 'a TTY clone shows a short summary of tools and checks' || { cat "$R/summary.log"; fail 'summary text'; }
! grep -Fq 'would make gojo run or install' "$R/summary.log" && ok 'the summary is not the full list' || fail 'full list shown'
[ "$(store_by)" = prompt ] && ok 'Enter accepts: the record says trustedBy prompt' || { cat "$R/summary.log"; fail "trustedBy $(store_by)"; }
grep -Fq 'trust mode: source' "$R/summary.log" && G trust --show --workspace "$R/gojohome/team/shop" 2>&1 | grep -Fq 'trust mode: source' \
  && ok 'an accepted clone follows its team branch (source mode)' || { cat "$R/summary.log"; fail 'source mode after clone'; }

# 2. an explicit no stops before anything runs
reset
tty_clone no n && { cat "$R/no.log"; fail 'declined clone succeeded'; }
grep -Fq 'was not trusted; nothing was run' "$R/no.log" && [ "$(store_by)" = none ] && ok 'answering n declines and records nothing' || { cat "$R/no.log"; fail 'decline'; }

# 3. --review is the full list, default no
reset
tty_clone review "" --review && { cat "$R/review.log"; fail 'review default accepted'; }
grep -Fq 'would make gojo run or install' "$R/review.log" && grep -Fq 'Trust this workspace and run these? [y/N]' "$R/review.log" \
  && ok '--review shows the full list and asks [y/N]' || { cat "$R/review.log"; fail 'review text'; }
reset
tty_clone review-yes y --review || { cat "$R/review-yes.log"; fail 'review yes'; }
[ "$(store_by)" = prompt ] && ok '--review accepts an explicit y' || fail 'review yes record'

# 4. without a terminal: closed, -y does not open it, --trust and GOJO_TRUST=1 do
reset
G clone "$URL" --team shop "${NOFX[@]}" </dev/null >"$R/n1.log" 2>&1 && { cat "$R/n1.log"; fail 'non-TTY clone ran'; }
grep -Fq 'is not trusted' "$R/n1.log" && ok 'a clone without a terminal fails closed' || { cat "$R/n1.log"; fail 'non-TTY message'; }
reset
G clone "$URL" --team shop -y "${NOFX[@]}" </dev/null >"$R/n2.log" 2>&1 && { cat "$R/n2.log"; fail '-y clone ran'; }
ok '-y alone never answers the consent'
reset
GOJO_TRUST=1 G clone "$URL" --team shop "${NOFX[@]}" </dev/null >"$R/n3.log" 2>&1 || { cat "$R/n3.log"; fail 'GOJO_TRUST=1 clone'; }
[ "$(store_by)" = flag ] && ok 'GOJO_TRUST=1 clones without a terminal and records trustedBy flag' || fail 'GOJO_TRUST record'
G trust --show --workspace "$R/gojohome/team/shop" 2>&1 | grep -Fq 'trust mode: source' && ok 'a scripted clone also follows the team branch' || fail 'scripted source mode'
reset
GOJO_TRUST=0 G clone "$URL" --team shop "${NOFX[@]}" </dev/null >"$R/n4.log" 2>&1 && fail 'GOJO_TRUST=0 trusted'
ok 'only GOJO_TRUST=1 counts'
G sync --review >"$R/n5.log" 2>&1; grep -Fq 'only valid with gojo clone' "$R/n5.log" && ok '--review is only valid with clone' || fail '--review scope'

echo "all $pass checks passed"
