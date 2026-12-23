#!/bin/bash
# gojo init: the current directory becomes a workspace. Environment detection,
# repository detection, registration, refusals, and the deprecated init <url>.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-init.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-init.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle
mkdir -p "$B" "$R/home"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home"
export GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE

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
jget() { node -e 'let v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(typeof v==="string"?v:JSON.stringify(v??null))' "$1" "$2"; }
default_ws() { jget "$GOJO_CONFIG_HOME/settings.json" workspace; }
mkprofile() { # mkprofile DIR NAME
  mkdir -p "$1"; printf '{"schemaVersion":1,"name":"%s","features":{},"sync":{"plugins":false,"mcp":false}}\n' "$2" > "$1/gojo.json"
}

# 1. an empty directory: bundled base, registered, first workspace is the default
mkdir -p "$R/p1"; cd "$R/p1"
G init --no-plugins > "$R/i1.log" 2>&1 < /dev/null || { cat "$R/i1.log"; fail 'init in an empty directory'; }
[[ -f "$R/p1/domain.json" && $(jget domain.json profile) == base ]] && ok 'an empty directory gets domain.json with the bundled base environment' || { cat "$R/i1.log"; fail 'no domain.json'; }
grep -Fq 'no environment in this directory' "$R/i1.log" && ok 'the chosen environment and why are reported' || fail 'no environment report'
[[ $(default_ws) == "$R/p1" ]] && ok 'the directory is registered and, being the first, is the default' || fail "default: $(default_ws)"
[[ -d "$R/p1/.git" ]] && ok 'the directory becomes a Git workspace' || fail 'no git repository'

# 2. an environment carried by the directory wins over the default
mkdir -p "$R/p2"; mkprofile "$R/p2/.gojo/profiles/team-env" team-env; cd "$R/p2"
G init --no-plugins --trust > "$R/i2.log" 2>&1 < /dev/null || { cat "$R/i2.log"; fail 'init with .gojo/profiles/<name>'; }
[[ $(jget domain.json profile) == team-env ]] && ok 'a single .gojo/profiles/<name> is used as the environment' || { cat "$R/i2.log"; fail "profile: $(jget domain.json profile)"; }
[[ $(default_ws) == "$R/p1" ]] && grep -Fq 'default stays' "$R/i2.log" && ok 'a later init keeps the default unless --default is given' || fail 'default stolen'

mkdir -p "$R/p3"; mkprofile "$R/p3/.gojo/profile" shared-env; cd "$R/p3"
G init --no-plugins --trust > "$R/i3.log" 2>&1 < /dev/null || { cat "$R/i3.log"; fail 'init with .gojo/profile'; }
[[ $(jget domain.json profile.name) == shared-env && $(jget domain.json profile.path) == .gojo/profile ]] && ok '.gojo/profile is declared as a workspace-sourced environment' || fail 'profile object'

mkdir -p "$R/p4"; mkprofile "$R/p4/.gojo/profiles/a" a; mkprofile "$R/p4/.gojo/profiles/b" b; cd "$R/p4"
expect_fail 'several environments in the directory need an explicit choice' 'choose one: gojo init --profile NAME' G init --no-plugins
[[ ! -e "$R/p4/domain.json" ]] && ok 'a refused init writes nothing' || fail 'domain.json written on refusal'
G init --profile b --no-plugins --trust > "$R/i4.log" 2>&1 < /dev/null && [[ $(jget domain.json profile) == b ]] && ok '--profile picks among several' || { cat "$R/i4.log"; fail '--profile'; }
mkdir -p "$R/p5"; cd "$R/p5"
expect_fail 'an unknown --profile is refused' "environment 'nope' is not available" G init --profile nope --no-plugins

# 3. an existing domain.json is respected, not rewritten
mkdir -p "$R/p6"; cd "$R/p6"
printf '%s\n' '{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":false,"servers":[]},"teamName":"keepme"}' > domain.json
sum=$(shasum domain.json | cut -d' ' -f1)
G init --no-plugins > "$R/i6.log" 2>&1 < /dev/null || { cat "$R/i6.log"; fail 'init on an existing domain'; }
[[ $(jget domain.json teamName) == keepme ]] && grep -Fq 'already has a domain.json' "$R/i6.log" && ok 'an existing domain.json is registered and kept' || { cat "$R/i6.log"; fail 'domain rewritten'; }

# 4. existing checkouts: reported by default, declared only with --repos
mkdir -p "$R/p7"; cd "$R/p7"
git init -qb main api && git -C api commit -q --allow-empty -m a && git -C api remote add origin "file://$R/api.git"
mkdir -p lib/core && git init -qb develop lib/core && git -C lib/core commit -q --allow-empty -m b
mkdir -p notes node_modules/x && git init -qb main node_modules/x
G init --no-plugins > "$R/i7.log" 2>&1 < /dev/null || { cat "$R/i7.log"; fail 'init with checkouts'; }
grep -Fq 'found 2 existing checkouts: api, lib/core' "$R/i7.log" && grep -Fq 'pass --repos' "$R/i7.log" && ok 'existing checkouts are listed and node_modules is skipped' || { cat "$R/i7.log"; fail 'detection'; }
[[ $(jget domain.json repositories.items) == '[]' ]] && ok 'they are not declared without --repos' || fail 'declared implicitly'
mkdir -p "$R/p8"; cd "$R/p8"; cp -R "$R/p7/api" "$R/p7/lib" .
G init --repos --no-plugins > "$R/i8.log" 2>&1 < /dev/null || { cat "$R/i8.log"; fail 'init --repos'; }
[[ $(jget domain.json repositories.items.0.path) == api && $(jget domain.json repositories.items.0.repo) == "file://$R/api.git" && $(jget domain.json repositories.items.1.ref) == develop ]] \
  && ok '--repos declares them with origin URL and current branch' || { cat "$R/i8.log"; jget domain.json repositories.items; fail 'declaration'; }

# 5. refusals
cd "$R/p1"; mkdir -p inner; cd inner
expect_fail 'refuses to nest a workspace inside another one' 'would be inside the workspace' G init --no-plugins
cd "$HOME"
expect_fail 'refuses the home directory as a workspace' 'too broad to be a workspace' G init --no-plugins
mkdir -p "$R/other/p1"; cd "$R/other/p1"
expect_fail 'refuses a folder name another workspace already owns' "is already registered at" G init --no-plugins
G init --workspace "$R/explicit" --no-plugins > "$R/i9.log" 2>&1 < /dev/null; [[ -f "$R/explicit/domain.json" ]] && ok '--workspace DIR initializes that directory instead of the current one' || { cat "$R/i9.log"; fail '--workspace'; }
expect_fail '--repos belongs to init only' '--repos is only valid with gojo init' G sync --repos

# 6. init <url> keeps working but warns
git init -qb main "$R/team-src" && mkdir -p "$R/team-src/.gojo/profile" && mkprofile "$R/team-src/.gojo/profile" team
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":false,"servers":[]}}' > "$R/team-src/domain.json"
git -C "$R/team-src" add -A && git -C "$R/team-src" commit -qm s
cd "$R"; G init "file://$R/team-src" --workspace "$R/urlws" --no-plugins --trust > "$R/i10.log" 2> "$R/i10.err" < /dev/null || { cat "$R/i10.log" "$R/i10.err"; fail 'init <url>'; }
[[ -f "$R/urlws/domain.json" && $(grep -c 'deprecated' "$R/i10.err") -eq 1 ]] && grep -q '^warning: gojo init <url> is deprecated since 0.13.0 .*use gojo clone <url> instead' "$R/i10.err" && ! grep -q deprecated "$R/i10.log" \
  && ok 'init <url> still clones, with one stderr deprecation warning naming gojo clone' || { cat "$R/i10.log" "$R/i10.err"; fail 'deprecated path'; }
# Team prompts under a terminal. Every expect has a timeout and exits non-zero on it,
# so an unexpected prompt fails the test instead of hanging the suite.
if command -v expect >/dev/null 2>&1; then
  mkdir -p "$R/tty-new" && cd "$R/tty-new"
  expect -c "set timeout 30; log_file -noappend $R/tty-new.log; spawn node $B/gojo.mjs init --no-plugins --no-mcp; expect -timeout 30 \"Team name\" {send \"squad\\r\"} timeout {exit 9}; expect -timeout 60 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/tty-new.log"; fail 'init asked no team under a terminal'; }
  node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(d.teamName==="squad"?0:1)' "$R/tty-new/domain.json" \
    && ok 'init on a new directory asks for the team under a terminal and records it' || { cat "$R/tty-new.log"; fail 'team not recorded by init'; }
  mkdir -p "$R/tty-old" && printf '%s\n' '{"schemaVersion":1,"profile":"base","repositories":{"submodules":false}}' > "$R/tty-old/domain.json" && cd "$R/tty-old"
  expect -c "set timeout 30; log_file -noappend $R/tty-old.log; spawn node $B/gojo.mjs init --no-plugins --no-mcp; expect -timeout 30 \"Team name\" {exit 7} eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 \
    && ok 'init on a directory that already has a domain.json asks nothing' || { cat "$R/tty-old.log"; fail 'init asked the team of an existing workspace'; }
  cd "$R"
else
  ok 'init team prompt (expect not installed)'
fi

printf 'PASS: %s init tests\n' "$pass"
