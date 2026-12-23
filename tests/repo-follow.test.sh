#!/bin/bash
# Main clones follow origin: gojo sync, gojo start, gojo repo update and the
# throttled session-start refresh fast-forward them, and skip (never touch)
# dirty, diverged, busy and pinned ones. Local file remotes, isolated HOME.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-follow.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-follow.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
mkdir -p "$R/home"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/home/.gojo.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/home/gojo" GOJO_CONFIG_HOME="$R/home/.config/gojo"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_AGENT GOJO_NO_WRAP GOJO_FOLLOW GOJO_AUTO_UPDATE_MINUTES GIT_SSH GIT_SSH_COMMAND

G() { node "$SOURCE/gojo.mjs" "$@"; }
H() { printf '%s' "$2" | node "$SOURCE/gojo.mjs" hook "$1"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
sha() { git -C "$1" rev-parse "${2:-HEAD}"; }
NOFX=(--no-plugins --no-mcp --no-agents)

mkremote() {
  local seed="$R/seed-$1"
  git init -qb main "$seed"; echo "$1" > "$seed/README.md"; git -C "$seed" add . && git -C "$seed" commit -qm init
  git clone -q --bare "$seed" "$R/$1.git"
}
advance() {
  local tmp="$R/push-$1-$RANDOM"
  git clone -q -b main "$R/$1.git" "$tmp" && echo "$RANDOM" >> "$tmp/README.md" && git -C "$tmp" commit -qam "advance" && git -C "$tmp" push -q origin main && rm -rf "$tmp"
}
mkws() { # <dir> <extra repositories json> <follow json fragment> <items...>
  local dir=$1 follow=$2; shift 2
  mkdir -p "$dir/.gojo/profiles/p"
  echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$dir/.gojo/profiles/p/gojo.json"
  echo '{"servers":{}}' > "$dir/.gojo/profiles/p/mcp-catalog.json"
  echo '{"plugins":[]}' > "$dir/.gojo/profiles/p/plugins.json"
  local items=''
  for spec in "$@"; do
    local name=${spec%%:*} extra=${spec#*:}; [ "$extra" = "$spec" ] && extra=''
    items="$items${items:+,}{\"path\":\"repos/g/$name\",\"repo\":\"$R/$name.git\",\"ref\":\"main\"${extra:+,$extra}}"
  done
  echo "{\"schemaVersion\":1,\"profile\":\"p\",\"teamName\":\"team\",\"repositories\":{\"root\":\"repos\",\"submodules\":false${follow:+,$follow},\"items\":[$items]}}" > "$dir/domain.json"
  git -C "$dir" init -qb main
}

for name in a b c d e; do mkremote "$name"; done
W=$R/ws
mkws "$W" "" a b c 'd:"pinned":true' e
G sync --workspace "$W" --update-lock "${NOFX[@]}" > "$R/sync0.log" 2>&1 || { cat "$R/sync0.log"; fail 'first sync'; }
for name in a b c d e; do advance "$name"; done
echo dirty >> "$W/repos/g/b/README.md"
echo local >> "$W/repos/g/c/README.md"; git -C "$W/repos/g/c" commit -qam local
touch "$W/repos/g/e/.git/index.lock"
BEFORE_B=$(sha "$W/repos/g/b"); BEFORE_C=$(sha "$W/repos/g/c"); BEFORE_D=$(sha "$W/repos/g/d"); BEFORE_E=$(sha "$W/repos/g/e")

# ── sync fast-forwards followed clones, never the skipped ones ──────────────
G sync --workspace "$W" "${NOFX[@]}" > "$R/sync1.log" 2>&1 || { cat "$R/sync1.log"; fail 'sync with followed clones'; }
[ "$(sha "$W/repos/g/a")" = "$(sha "$R/a.git" main)" ] && ok 'gojo sync fast-forwards a followed main clone to origin' || { cat "$R/sync1.log"; fail 'a not updated'; }
grep -Fq 'main clones: 1 current (1 updated), 3 skipped' "$R/sync1.log" && ok 'sync prints one summary line' || { cat "$R/sync1.log"; fail 'summary line'; }
[ "$(sha "$W/repos/g/b")" = "$BEFORE_B" ] && [ -n "$(git -C "$W/repos/g/b" status --porcelain)" ] && ok 'a dirty clone is skipped and left as it was' || fail 'dirty touched'
[ "$(sha "$W/repos/g/c")" = "$BEFORE_C" ] && ok 'a diverged clone is skipped' || fail 'diverged touched'
[ "$(sha "$W/repos/g/e")" = "$BEFORE_E" ] && ok 'a clone with index.lock is skipped (another Git process may be writing)' || fail 'busy touched'
[ "$(sha "$W/repos/g/d")" = "$BEFORE_D" ] && ok 'a pinned clone is never moved' || fail 'pinned moved'
rm -f "$W/repos/g/e/.git/index.lock"

# ── the lock is not a nag in follow mode, and --frozen still enforces it ───
G status --workspace "$W" > "$R/status.log" 2>&1; grep -Fq 'main clones: 1 current' "$R/status.log" && grep -Fq 'updated just now' "$R/status.log" && ok 'gojo status shows the main clones line' || { cat "$R/status.log"; fail 'status line'; }
G status --json --workspace "$W" 2>/dev/null | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));if(!/main clones/.test(j.follow))process.exit(1);const a=j.repositories.find(r=>r.path==="repos/g/a");if(a.drift)process.exit(2)' && ok 'status --json carries the line and does not call a followed clone drift' || fail 'status json'
G doctor --workspace "$W" > "$R/doctor.log" 2>&1
! grep -Fq 'repos/g/a: HEAD differs from domain.lock.json' "$R/doctor.log" && grep -Fq 'main clones:' "$R/doctor.log" && ok 'doctor does not fail a followed clone for being ahead of the lock' || { cat "$R/doctor.log"; fail 'doctor drift'; }
G sync --frozen --workspace "$W" "${NOFX[@]}" > "$R/frozen.log" 2>&1 && fail 'frozen accepted a clone ahead of the lock'
grep -Fq 'repos/g/a: HEAD differs from domain.lock.json' "$R/frozen.log" && ok 'sync --frozen still enforces the locked commits' || { cat "$R/frozen.log"; fail 'frozen message'; }

# ── repo update: parallel, quiet, no lock reminder ─────────────────────────
advance a
G repo update --workspace "$W" > "$R/up.log" 2>&1; rc=$?
[ "$(sha "$W/repos/g/a")" = "$(sha "$R/a.git" main)" ] && [ $rc -eq 1 ] && grep -Fq 'repos/g/a: updated' "$R/up.log" && ! grep -q '^  next:' "$R/up.log" && ok 'repo update moves the clone, reports skips (exit 1) and prints no lock reminder' || { cat "$R/up.log"; fail 'repo update'; }
advance a
G repo update --quiet --workspace "$W" > "$R/quiet.log" 2>&1; rc=$?
! grep -Eq ': (updated|skipped|up-to-date)|need attention' "$R/quiet.log" && [ $rc -eq 0 ] && [ "$(sha "$W/repos/g/a")" = "$(sha "$R/a.git" main)" ] && ok 'repo update --quiet prints no result rows, exits 0 and still updates' || { cat "$R/quiet.log"; fail 'quiet'; }
G sync --quiet --workspace "$W" >/dev/null 2>&1 && fail '--quiet outside repo'; ok '--quiet is only for repo update'

# ── opt-outs ────────────────────────────────────────────────────────────────
advance a
GOJO_FOLLOW=0 G sync --workspace "$W" "${NOFX[@]}" > "$R/off.log" 2>&1 || { cat "$R/off.log"; fail 'sync with GOJO_FOLLOW=0'; }
[ "$(sha "$W/repos/g/a")" != "$(sha "$R/a.git" main)" ] && ok 'GOJO_FOLLOW=0 turns following off' || fail 'kill switch'
L=$R/lockws
mkws "$L" '"follow":"lock"' a
G sync --workspace "$L" --update-lock "${NOFX[@]}" > "$R/l0.log" 2>&1 || { cat "$R/l0.log"; fail 'lock-mode first sync'; }
advance a
G sync --workspace "$L" "${NOFX[@]}" > "$R/l1.log" 2>&1
[ "$(sha "$L/repos/g/a")" != "$(sha "$R/a.git" main)" ] && ok 'follow "lock" leaves the clone where it is' || fail 'lock mode moved'
G repo update --workspace "$L" > "$R/l2.log" 2>&1
grep -Fq 'next: gojo sync --update-lock' "$R/l2.log" && ok 'follow "lock" keeps the lock reminder' || { cat "$R/l2.log"; fail 'lock reminder'; }

# ── gojo start brings the followed clone to the tip it just fetched ────────
git -C "$W/repos/g/b" checkout -q . && git -C "$W/repos/g/c" reset -q --hard origin/main
advance a
G sync --workspace "$W" --update-lock "${NOFX[@]}" > "$R/relock.log" 2>&1 || { cat "$R/relock.log"; fail 'relock'; }
advance a
G start WI-1 --repos g/a --workspace "$W" > "$R/start.log" 2>&1 || { cat "$R/start.log"; fail 'gojo start'; }
[ "$(sha "$W/repos/g/a")" = "$(sha "$R/a.git" main)" ] && ok 'gojo start fast-forwards the main clone after its fetch' || { cat "$R/start.log"; fail 'start did not update'; }

# ── the session-start hook refreshes in the background, throttled ──────────
advance a
rm -rf "$GOJO_STATE_DIR/follow"
OUT=$(H session-start "{\"cwd\":\"$W\"}")
echo "$OUT" | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")).hookSpecificOutput;if(j.hookEventName!=="SessionStart")process.exit(1)' && ok 'the hook still answers immediately' || fail 'hook output'
for _ in $(seq 1 60); do [ "$(sha "$W/repos/g/a")" = "$(sha "$R/a.git" main)" ] && break; sleep 0.5; done
[ "$(sha "$W/repos/g/a")" = "$(sha "$R/a.git" main)" ] && ok 'a due session start updates the clones in the background' || fail 'background update'
STATE=$(ls "$GOJO_STATE_DIR"/follow/*/state.json)
for _ in $(seq 1 40); do grep -q lastRunAt "$STATE" && break; sleep 0.25; done
grep -q '"source": "background"' "$STATE" && ok 'the state file records a background run' || { cat "$STATE"; fail 'state source'; }
ATTEMPT=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).lastAttemptAt)' "$STATE")
advance a
H session-start "{\"cwd\":\"$W\"}" >/dev/null; sleep 2
[ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).lastAttemptAt)' "$STATE")" = "$ATTEMPT" ] && [ "$(sha "$W/repos/g/a")" != "$(sha "$R/a.git" main)" ] && ok 'a second session within 30 minutes does not start another refresh' || fail 'throttle'
rm -rf "$GOJO_STATE_DIR/follow"
GOJO_AUTO_UPDATE_MINUTES=0 H session-start "{\"cwd\":\"$W\"}" >/dev/null; sleep 2
[ ! -e "$GOJO_STATE_DIR/follow" ] && ok 'GOJO_AUTO_UPDATE_MINUTES=0 turns the background refresh off' || fail 'auto update off'

# ── authentication failures are named ──────────────────────────────────────
node --input-type=module -e '
import { summarizeRows, followStatusLine } from "'"$SOURCE"'/src/repo-follow.mjs";
const s = summarizeRows([{ path: "repos/g/a", status: "error", reason: "fetch failed: Permission denied (publickey)" }, { path: "repos/g/b", status: "up-to-date" }]);
if (!s.auth || s.errors !== 1 || s.current !== 1) { console.error(JSON.stringify(s)); process.exit(1); }
' && ok 'an authentication failure is recognised in the run summary' || fail 'auth summary'

echo "all $pass checks passed"
