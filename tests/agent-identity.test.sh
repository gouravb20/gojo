#!/bin/bash
# Agent identity (<repo>/<task>), grouped worktree listing, whoami and the
# opt-in claude shell function. Local repositories, isolated HOME, no network.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
mkdir -p "$R/home" "$R/bin"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME GOJO_AGENT GOJO_NO_WRAP GOJO_HERDR HERDR_SESSION HERDR_SOCKET_PATH

G() { node "$SOURCE/gojo.mjs" "$@"; }
# A gojo shim on PATH for the shell function, plus a fake claude that reports what it saw.
printf '#!/bin/bash\nexec node "%s/gojo.mjs" "$@"\n' "$SOURCE" > "$R/bin/gojo"
printf '#!/bin/bash\necho "fake-claude agent=${GOJO_AGENT:-none} args=$*"\n' > "$R/bin/claude"
chmod +x "$R/bin/gojo" "$R/bin/claude"
export PATH="$R/bin:$PATH"
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }

# Workspace with one declared repo.
SEED="$R/seed"; git init -qb main "$SEED"; echo hi > "$SEED/README.md"; git -C "$SEED" add . && git -C "$SEED" commit -qm init
BARE="$R/code.git"; git clone -q --bare "$SEED" "$BARE"
W="$R/ws"; mkdir -p "$W/.gojo/profiles/p"
echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
echo '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"
echo '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
echo "{\"schemaVersion\":1,\"profile\":\"p\",\"repositories\":{\"root\":\"repos\",\"submodules\":false,\"items\":[{\"path\":\"repos/Team/code\",\"repo\":\"$BARE\"}]}}" > "$W/domain.json"
G sync --workspace "$W" --no-plugins --no-mcp > "$R/sync.log" 2>&1 || { cat "$R/sync.log"; fail 'sync failed'; }
git -C "$W" init -qb main
G worktree create Team code feature/login-page --workspace "$W" --base origin/main > "$R/c1.log" 2>&1 || { cat "$R/c1.log"; fail 'worktree create failed'; }
WT=$(G worktree path Team code feature/login-page --workspace "$W")
MARK=$(grep 'owner:' "$R/c1.log" | awk '{print $2}')

grep -q '"agent": "code/' "$MARK" && grep -q '"repo": "code"' "$MARK" && grep -q '"group": "Team"' "$MARK" && ok 'the ownership marker records group, repo, task and agent' || { cat "$MARK"; fail 'marker identity'; }
AGENT=$(cd "$WT" && G worktree whoami --workspace "$W")
[[ $AGENT == code/* && $AGENT != */*/* ]] && ok "whoami in a worktree prints <repo>/<task> ($AGENT)" || fail "whoami: $AGENT"
(mkdir -p "$WT/sub" && cd "$WT/sub" && G worktree whoami --workspace "$W") | grep -qx "$AGENT" && ok 'whoami works from a subdirectory of the worktree' || fail 'whoami subdir'
(cd "$W/repos/Team/code" && G worktree whoami --workspace "$W" 2> "$R/w2.err") | grep -qx 'code/main' && grep -q 'read-only main clone' "$R/w2.err" && ok 'whoami in a main clone names it and points at worktree create' || { cat "$R/w2.err"; fail 'whoami main'; }
(cd "$W" && G worktree whoami --workspace "$W") | grep -qx 'workspace/ws' && ok 'whoami at the workspace root names the workspace' || fail 'whoami workspace'
(cd "$R" && G worktree whoami --workspace "$W" > /dev/null 2>&1) && fail 'whoami outside succeeded' || ok 'whoami outside the workspace exits non-zero'
(cd "$WT" && G worktree whoami --workspace "$W" --shell) | grep -q "^export GOJO_REPO='code'$" && ok 'whoami --shell exports quoted identity variables' || fail 'whoami --shell'

# A worktree folder moved away from its task name still groups under the real repository.
mv "$WT" "$R/elsewhere-wt" && git -C "$W/repos/Team/code" worktree repair "$R/elsewhere-wt" > /dev/null 2>&1
(cd "$R/elsewhere-wt" && G worktree whoami --workspace "$W" --json) | grep -q '"repo": "code"' && ok 'identity follows the real repository, not the folder name' || fail 'renamed worktree identity'
mv "$R/elsewhere-wt" "$WT" && git -C "$W/repos/Team/code" worktree repair "$WT" > /dev/null 2>&1

git -C "$W/repos/Team/code" worktree add -q -b manual "$W/.worktrees/Team/code/manual" origin/main
G worktree list --workspace "$W" > "$R/l1.log" 2>&1
grep -q '^Team/code  (2 worktrees)$' "$R/l1.log" && ok 'worktree list groups worktrees under their repository' || { cat "$R/l1.log"; fail 'grouped list'; }
grep -q 'code/manual .*(not created by gojo)' "$R/l1.log" && ok 'worktree list marks worktrees gojo did not create' || { cat "$R/l1.log"; fail 'unmanaged marker'; }
G worktree list --workspace "$W" --json | node -e 'const g=JSON.parse(require("fs").readFileSync(0));if(g.length!==1||g[0].repo!=="code"||g[0].worktrees.length!==2)process.exit(1)' && ok 'worktree list --json returns one group with both worktrees' || fail 'list json'

# Shell integration.
G shell-init bash > "$R/init.sh" && bash -n "$R/init.sh" && ok 'shell-init bash is valid bash' || fail 'shell-init bash syntax'
if command -v zsh > /dev/null; then G shell-init zsh > "$R/init.zsh" && zsh -n "$R/init.zsh" && ok 'shell-init zsh is valid zsh' || fail 'shell-init zsh syntax'; fi
G shell-init fish > /dev/null 2>&1 && fail 'fish accepted' || ok 'shell-init rejects unsupported shells'
OUT=$(cd "$WT" && GOJO_WORKSPACE="$W" bash -c "source '$R/init.sh'; claude --resume x")
[[ $OUT == "fake-claude agent=$AGENT args=--resume x" ]] && ok 'claude in a worktree runs the real binary with GOJO_AGENT set and args intact' || fail "wrapper output: $OUT"
ERR=$(cd "$W/repos/Team/code" && GOJO_WORKSPACE="$W" bash -c "source '$R/init.sh'; claude" 2>&1 >/dev/null)
[[ $ERR == *'read-only main clone'* ]] && ok 'claude in a main clone warns and still starts' || fail "main-clone warning: $ERR"
OUT=$(cd "$R" && GOJO_WORKSPACE="$W" bash -c "source '$R/init.sh'; claude")
[[ $OUT == 'fake-claude agent=none args=' ]] && ok 'claude outside a gojo workspace is untouched' || fail "outside: $OUT"
OUT=$(cd "$WT" && GOJO_NO_WRAP=1 GOJO_WORKSPACE="$W" bash -c "source '$R/init.sh'; claude")
[[ $OUT == 'fake-claude agent=none args=' ]] && ok 'GOJO_NO_WRAP=1 bypasses the wrapper' || fail "no-wrap: $OUT"
# Whether or not herdr is installed here, no herdr server runs in this isolated HOME,
# so the attempt to open it must fail and the wrapper must still start plain claude.
OUT=$(cd "$WT" && GOJO_HERDR=1 GOJO_WORKSPACE="$W" bash -c "source '$R/init.sh'; claude" 2>/dev/null)
[[ $OUT == "fake-claude agent=$AGENT args=" ]] && ok 'GOJO_HERDR=1 with no herdr session falls back to plain claude' || fail "herdr fallback: $OUT"

# ── P2: the ownership marker records the declared URL, not an insteadOf rewrite ──
printf '[url "file://%s/"]\n\tinsteadOf = https://git.example.invalid/\n' "$R" > "$R/home/.gitconfig"
W2="$R/ws2"; mkdir -p "$W2/.gojo/profiles/p"
echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W2/.gojo/profiles/p/gojo.json"
echo '{"servers":{}}' > "$W2/.gojo/profiles/p/mcp-catalog.json"
echo '{"plugins":[]}' > "$W2/.gojo/profiles/p/plugins.json"
HTTPS_URL="https://git.example.invalid/code.git"
echo "{\"schemaVersion\":1,\"profile\":\"p\",\"repositories\":{\"root\":\"repos\",\"submodules\":false,\"items\":[{\"path\":\"repos/Team/code\",\"repo\":\"$HTTPS_URL\"}]}}" > "$W2/domain.json"
G sync --workspace "$W2" --no-plugins --no-mcp > "$R/sync2.log" 2>&1 || { cat "$R/sync2.log"; fail 'sync through insteadOf failed'; }
[[ $(git -C "$W2/repos/Team/code" config --local --get remote.origin.url) == "$HTTPS_URL" ]] && ok 'the clone stores the URL as typed' || fail 'clone rewrote the stored origin'
G worktree create Team code marker-insteadof --workspace "$W2" --base origin/main > "$R/c2.log" 2>&1 || { cat "$R/c2.log"; fail 'worktree create on an insteadOf clone'; }
MARK2=$(grep 'owner:' "$R/c2.log" | awk '{print $2}')
grep -q "\"remote\": \"$HTTPS_URL\"" "$MARK2" && ok 'the marker records the declared URL, not the insteadOf rewrite' || { cat "$MARK2"; fail 'marker remote'; }
: > "$R/home/.gitconfig"

echo "all $pass agent identity tests passed"
