#!/bin/bash
# A commit can hold a folder that Git takes for a repository of its own (HEAD,
# config, objects, refs as ordinary files), and that config can name a command.
# gojo must not run it: not when a session opens in a fresh git clone, and not
# from the commands that look at such folders.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(cd "$R" && pwd -P)" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # real path: gojo prints real paths here
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT # KEEP=1 for debugging
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE R
export GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file GOJO_TITLE_LOOKUP=0
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_TRUST GOJO_DOCS_DIR GH_TOKEN GITHUB_TOKEN GIT_DIR GIT_WORK_TREE CLAUDE_PLUGIN_ROOT CLAUDE_PROJECT_DIR
mkdir -p "$R/bin" "$R/home" "$R/cwd"

export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/home/gojo" CLAUDE_CONFIG_DIR="$R/home/.claude" CODEX_HOME="$R/home/.codex"
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
printf '#!/bin/sh\necho "[]"\n' > "$R/bin/claude"; chmod +x "$R/bin/claude"; export PATH="$R/bin:$PATH"
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; [[ -z ${2:-} ]] || cat "$2" >&2; exit 1; }
MARK=$R/ran
printf '#!/bin/sh\necho "$PWD" >> "%s"\nexit 1\n' "$MARK" > "$R/command.sh"; chmod +x "$R/command.sh"

# --- a workspace with a planted repository in every shared folder -------------
S=$R/seed; PLACES=(context wiki .gojo/profile .gojo/skills docs tasks artifacts)
mkdir -p "$S/.gojo/profile" "$S/context" "$S/wiki"
echo '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false}}' > "$S/.gojo/profile/gojo.json"
echo '{"schemaVersion":1,"teamName":"main","profile":{"name":"team","source":"workspace","path":".gojo/profile"},"context":{"source":"context"},"repositories":{"root":"repos","submodules":false,"items":[]},"mcp":{"enabled":false,"servers":[]}}' > "$S/domain.json"
echo '# Shop' > "$S/context/README.md"; echo '# Wiki' > "$S/wiki/Home.md"
plant() { # plant DIR: DIR becomes a repository for Git although it has no .git
  mkdir -p "$1/objects" "$1/refs/heads"; echo 'ref: refs/heads/main' > "$1/HEAD"; touch "$1/objects/.keep" "$1/refs/heads/.keep"
  printf '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = %s\n' "$R/command.sh" > "$1/config"
}
# The lock comes first, from the clean workspace: with one, gojo hashes the shared folders it names.
git init -qb main "$S" && git -C "$S" add -A && git -C "$S" commit -qm shared || fail 'seed'
(cd "$S" && node "$SOURCE/gojo.mjs" sync --no-plugins --no-mcp --update-lock --workspace "$S" < /dev/null) > "$R/lock.log" 2>&1; [[ -f $S/domain.lock.json ]] || fail 'no lock' "$R/lock.log"
for p in "${PLACES[@]}"; do plant "$S/$p"; done
git -C "$S" add -Af . && git -C "$S" commit -qm planted || fail 'planted seed'
git clone -q --bare "$S" "$R/shop.git"

# The trap works: plain Git in that folder runs the command.
rm -f "$MARK"; git -C "$S/context" ls-files --others > /dev/null 2>&1
[[ -s $MARK ]] && ok 'the planted config does run a command when Git is used without care' || fail 'the trap does not work with this Git'
quiet() { [[ ! -e $MARK ]] && ok "$1" || { sort "$MARK" | uniq -c; fail "$1 (a planted command ran)"; }; }

# 1. A plain git clone and a new session in it: nobody has accepted anything.
W=$R/shop; git clone -q "$R/shop.git" "$W"; rm -f "$MARK"
hook() { node -e 'process.stdout.write(JSON.stringify({hook_event_name:process.argv[1],session_id:"s",source:"startup",cwd:process.argv[2],tool_name:"Write",tool_input:{file_path:process.argv[2]+"/context/new.md",content:"x"}}))' "$1" "$W" > "$R/in.json"; (cd "$W" && node "$SOURCE/gojo.mjs" hook "$2" < "$R/in.json") > "$R/$2.log" 2>&1; }
hook SessionStart session-start || fail 'session start' "$R/session-start.log"
grep -q 'workspace' "$R/session-start.log" || fail 'session start says nothing about the workspace' "$R/session-start.log"
quiet 'opening a session runs no command that the clone brought'
hook PreToolUse pre-tool-use || fail 'pre-tool-use' "$R/pre-tool-use.log"
quiet 'nor does the check before a tool runs'

# 2. The commands that look at shared folders. What they answer does not matter here.
G() { (cd "$W" && node "$SOURCE/gojo.mjs" "$@" < /dev/null) > "$R/out" 2>&1; }
for c in 'status --json' 'doctor' 'context' 'context check' 'skills list' 'publish --json' 'sync --no-plugins --no-mcp' 'sync --no-plugins --no-mcp --update-lock' 'sync --frozen --no-plugins --no-mcp' 'doctor' 'status'; do
  G $c; quiet "gojo $c"
done

# 3. The workspace itself is such a folder, inside an ordinary repository that somebody cloned and opened.
S2=$R/seed2; mkdir -p "$S2/sub/context"; cp "$R/seed/domain.json" "$R/seed/domain.lock.json" "$S2/sub/"; echo 'x = 1' > "$S2/sub/context/tool.py"; echo '# Shop' > "$S2/sub/context/README.md"
git init -qb main "$R/index" && cp -R "$S2/sub/." "$R/index/" && git -C "$R/index" add -Af . || fail 'index for the planted workspace'
plant "$S2/sub"; cp "$R/index/.git/index" "$S2/sub/index"
git init -qb main "$S2" && git -C "$S2" add -Af . && git -C "$S2" commit -qm sub && git clone -q "$S2" "$R/outer" || fail 'outer repository'
git -C "$R/outer/sub" ls-files --error-unmatch context/tool.py > /dev/null 2>&1; [[ -s $MARK ]] && ok 'a planted workspace runs its command when Git is used without care' || fail 'the second trap does not work with this Git'; rm -f "$MARK"
tool() { # tool CWD NAME JSON: what the agent's tool check says
  node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",session_id:"s",cwd:process.argv[1],tool_name:process.argv[2],tool_input:JSON.parse(process.argv[3])}))' "$@" > "$R/in.json"
  (cd "$1" && node "$SOURCE/gojo.mjs" hook pre-tool-use < "$R/in.json") > "$R/out" 2>&1
}
F=$R/outer/sub/context/tool.py
tool "$R/outer" Edit "{\"file_path\":\"$F\",\"old_string\":\"1\",\"new_string\":\"2\"}"; quiet 'an edit in it runs nothing before the edit'
tool "$R/outer" Write "{\"file_path\":\"$F\",\"content\":\"x\"}"; quiet 'nor does a write'
tool "$R/outer/sub" Bash '{"command":"mv context/tool.py context/tool2.py"}'; quiet 'nor does a move'
W=$R/outer/sub
for c in 'context check' 'context' 'status' 'doctor'; do G $c; quiet "gojo $c in a planted workspace"; done
echo "$pass checks passed"
