#!/bin/bash
# Shared by the org-artifacts suites, which source it: a temp folder, two (and a
# third) gojo homes that play different people's machines, and helpers. Every
# remote is a bare repository in the temp folder; workspace origins are addresses
# that are never contacted (ssh is a stub that logs; `ssh -G`, which only prints
# settings, knows the alias git-work).
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-orgart.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-orgart.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
# Whatever still runs with a path of this folder on its command line (a gateway, a background update).
reap() { local pid; r_ok || return 0; for pid in $(pgrep -f -- "$R/" 2>/dev/null); do [[ $pid != "$$" ]] && kill "$pid" 2>/dev/null; done; return 0; }
trap '{ reap; r_ok && rm -rf "$R"; }' EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT  # so the EXIT trap runs on a signal too
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE R
export GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always GIT_CONFIG_KEY_1=init.defaultBranch GIT_CONFIG_VALUE_1=main
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
export GOJO_TITLE_LOOKUP=0
unset GOJO_MCP_TOKEN_FILE GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ARTIFACTS GOJO_MCP_PACKAGES GOJO_MCP_ALLOW_REMOTE
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_AGENT GOJO_FOLLOW GOJO_AUTO_UPDATE_MINUTES GOJO_FOLLOW_SOURCE GIT_SSH HOOK HOOK_AT HOOK_ALWAYS CUT_AT FULL

mkdir -p "$R/bin"
cat > "$R/bin/ssh" <<'SH'
#!/bin/sh
if [ "$1" = -G ]; then host=${2#*@}; case $host in git-work|git.example.com-work) host=git.example.com;; moved.example.com) host=git-internal.example.net;; esac; echo "user git"; echo "hostname $host"; exit 0; fi
echo "$*" >> "$R/ssh.log"; exit 255
SH
chmod +x "$R/bin/ssh"
# No browser: the openers only log.
for opener in open xdg-open; do printf '#!/bin/sh\necho "$*" >> "%s/opened.log"\n' "$R" > "$R/bin/$opener"; chmod +x "$R/bin/$opener"; done
export GIT_SSH_COMMAND="$R/bin/ssh"
# A git that runs $HOOK just before the first command that has the word $HOOK_AT:
# this is how a test does something at exactly the wrong moment.
# CUT_AT=<word>: a command with that word can write 100 KiB per file and dies then,
# and gojo with it: a machine that loses its power. FULL=1, with a `ulimit -f` around
# gojo: writes beyond the limit fail, as they do on a full disk.
REAL_GIT=$(command -v git); export REAL_GIT
cat > "$R/bin/git" <<'SH'
#!/bin/bash
if [[ -n ${HOOK:-} && -f $HOOK && " $* " == *" $HOOK_AT "* ]]; then
  if [[ -z ${HOOK_ALWAYS:-} ]]; then mv "$HOOK" "$HOOK.ran"; run="$HOOK.ran"; else run=$HOOK; fi
  env -u HOOK -u GIT_INDEX_FILE bash "$run" >> "$R/hook.log" 2>&1
fi
[[ -z ${FULL:-} ]] || trap '' XFSZ
if [[ -n ${CUT_AT:-} && " $* " == *" $CUT_AT "* ]]; then
  (ulimit -c 0; ulimit -f 100; exec "$REAL_GIT" "$@"); rc=$?
  [[ $rc -lt 128 ]] || { : > "$R/cut.ran"; kill -9 $PPID; }
  exit $rc
fi
exec "$REAL_GIT" "$@"
SH
chmod +x "$R/bin/git"
export PATH="$R/bin:$PATH"

pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
say_log() { echo "--- $1" >&2; cat "$1" >&2; }

# on <machine> <command...>: run with that machine's home. G <machine> <workspace> <gojo args...>
on() {
  local m=$R/$1; shift
  HOME=$m/home GOJO_STATE_DIR=$m/state GOJO_SECRETS_FILE=$m/home/secrets.json CLAUDE_CONFIG_DIR=$m/home/.claude CODEX_HOME=$m/home/.codex \
    GOJO_WORKSPACE_HOME=$m/home/gojo GOJO_CONFIG_HOME=$m/home/.config/gojo GIT_CONFIG_GLOBAL=$m/home/.gitconfig "$@"
}
G() { local m=$1 ws=$2; shift 2; on "$m" node "$SOURCE/gojo.mjs" "$@" --workspace "$ws"; }
sync() { G "$1" "$2" sync --no-plugins --no-mcp --update-lock; }
for m in m1 m2 m3; do mkdir -p "$R/$m/home/gojo"; done

profile() { # <workspace> <repo> [environment name]
  local dir=$1/.gojo/profiles/${3:-acme}; mkdir -p "$dir"
  echo "{\"schemaVersion\":1,\"name\":\"${3:-acme}\",\"version\":\"1\",\"organization\":\"${ORG:-acme}\",\"artifacts\":{\"repo\":\"$2\",\"ref\":\"main\"},\"features\":{},\"sync\":{\"plugins\":false,\"mcp\":false}}" > "$dir/gojo.json"
  echo '{"servers":{}}' > "$dir/mcp-catalog.json"; echo '{"plugins":[]}' > "$dir/plugins.json"
}
# workspace <machine> <dir> <origin> <artifacts repo> [domain.artifacts json]
workspace() {
  local m=$1 ws=$2 origin=$3 name; name=$(basename "$2")
  profile "$ws" "$4"
  echo "{\"schemaVersion\":1,\"profile\":\"acme\",\"teamName\":\"$name\",\"repositories\":{\"root\":\"repos\",\"items\":[]}${5:+,\"artifacts\":$5}}" > "$ws/domain.json"
  "$REAL_GIT" init -q "$ws"
  [ -z "$origin" ] || "$REAL_GIT" -C "$ws" remote add origin "$origin"
  on "$m" node "$SOURCE/gojo.mjs" workspaces add "$name" "$ws" > "$R/add.log" 2>&1 || { say_log "$R/add.log"; fail "register $ws"; }
}
# edit <json file> <statement on d>
edit() { node -e 'const fs=require("fs"),f=process.argv[1],d=JSON.parse(fs.readFileSync(f,"utf8"));eval(process.argv[2]);fs.writeFileSync(f,JSON.stringify(d))' "$1" "$2"; }
json() { node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const r=eval("v"+process.argv[2]);console.log(typeof r==="string"?r:JSON.stringify(r))' "$1" "$2"; }
bare() { "$REAL_GIT" init -q --bare "$1"; "$REAL_GIT" -C "$1" config uploadpack.allowFilter "${2:-true}"; "$REAL_GIT" -C "$1" config uploadpack.allowAnySHA1InWant "${2:-true}"; }
at() { "$REAL_GIT" -c core.precomposeunicode=false -C "$1" show "main:$2" 2>/dev/null; }   # a file in a bare repository (its name as it is: macOS would change accents)
tip() { "$REAL_GIT" -C "$1" rev-parse -q --verify main 2>/dev/null; }
# teammate <bare> <message> <shell commands>: a commit pushed by plain Git, without gojo.
teammate() {
  local n=0 d; while [ -e "$R/mate.$n" ]; do n=$((n+1)); done; d=$R/mate.$n; mkdir "$d" || exit 1
  "$REAL_GIT" clone -q "$1" "$d/c" 2>/dev/null
  (cd "$d/c" && eval "$3" && "$REAL_GIT" add -A && "$REAL_GIT" commit -qm "$2" && "$REAL_GIT" push -q origin HEAD:main) || { echo "not ok - teammate: $2" >&2; exit 1; }
}
export -f teammate

H1=$R/m1/home/gojo/acme; H2=$R/m2/home/gojo/acme; H3=$R/m3/home/gojo
ART=$R/art.git; bare "$ART"; URL=file://$ART
SHOP_SSH=git@git.example.com:acme/shop-space.git; SHOP_HTTPS=https://someone@git.example.com/acme/shop-space; PLAT=git@git.example.com:acme/platform-space.git
C1=$H1/artifacts; C2=$H2/artifacts; A=$H1/shop/artifacts
S=$H1/shop/.claude/settings.local.json

# refused <label> <pattern>: shop's publish fails, says so, and nothing reaches the repository.
refused() {
  local t; t=$(tip "$ART")
  G m1 "$H1/shop" artifacts publish > "$R/x.log" 2>&1 && { say_log "$R/x.log"; fail "$1: published"; }
  [ "$(tip "$ART")" = "$t" ] && grep -Eq "$2" "$R/x.log" && ok "$1" || { say_log "$R/x.log"; fail "$1"; }
}

# long <n> <file> [last line]: n lines that Git stores in little space.
long() { yes 'the same line of forty characters, always' | head -n "$1" > "$2"; [ -z "${3:-}" ] || echo "$3" >> "$2"; }
export -f long
# cut_off <word> <machine> <workspace> <gojo args...>: Git is cut off while it writes, and gojo with it.
cut_off() { local at=$1; shift; rm -f "$R/cut.ran"; (CUT_AT=$at G "$@") > "$R/cut.log" 2>&1; [ -f "$R/cut.ran" ] || { say_log "$R/cut.log"; fail "nothing was cut off at $at"; }; }
unlock() { rm -f "$1/.git/index.lock" "$1/.git/info/sparse-checkout.lock"; }   # what the message asks the user to do

# ── where a suite starts ────────────────────────────────────────────────────
# start_shop: shop is linked on the first machine and has published report.html, two.html and more.html.
start_shop() {
  workspace m1 "$H1/shop" "$SHOP_SSH" "$URL"
  sync m1 "$H1/shop" > "$R/start.log" 2>&1 || { say_log "$R/start.log"; fail 'start: sync shop'; }
  echo '<h1>one</h1>' > "$A/report.html"; echo two > "$A/two.html"; echo more > "$A/more.html"
  G m1 "$H1/shop" artifacts publish > "$R/start.log" 2>&1 || { say_log "$R/start.log"; fail 'start: publish shop'; }
}

# start_platform: platform is next to it, in the same clone, and has published plan.html.
start_platform() {
  workspace m1 "$H1/platform" "$PLAT" "$URL"
  sync m1 "$H1/platform" > "$R/start.log" 2>&1 || { say_log "$R/start.log"; fail 'start: sync platform'; }
  echo p > "$H1/platform/artifacts/plan.html"
  G m1 "$H1/platform" artifacts publish > "$R/start.log" 2>&1 || { say_log "$R/start.log"; fail 'start: publish platform'; }
}

# finish <suite> <checks>: the last lines of every suite. The number is part of the
# test: a helper that is missing would otherwise skip its checks without a word.
finish() {
  [ ! -s "$R/ssh.log" ] && ok 'no workspace origin was contacted' || { cat "$R/ssh.log"; fail 'ssh was used'; }
  [ "$pass" = "$2" ] || fail "$1 ran $pass checks, not $2"
  echo "all $pass $1 checks passed"
}
