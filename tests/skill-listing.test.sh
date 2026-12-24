#!/bin/bash
# gojo's plugin skills outside and inside a workspace: the plugin hides them from
# Claude, SessionStart lists them inside a workspace, `gojo skills show` prints
# one, and only that exact command runs without asking the user.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-listing.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in.
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-listing.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # normalize TMPDIR trailing slash
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
WS=$R/ws; mkdir -p "$WS/.gojo/context/tasks" "$WS/repos/shop/api/.git" "$R/home" "$R/outside"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_AUTO_UPDATE_MINUTES=0
unset GOJO_PROFILE GOJO_CONFIG_HOME GOJO_WORKSPACE CLAUDE_PLUGIN_ROOT CLAUDE_PROJECT_DIR
G() { node "$SOURCE/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
PLUGIN=$SOURCE/plugins/gojo

# 80 repositories and 12 active tasks: a session start text about as long as they get
python3 -I - "$WS" "$SOURCE" <<'PY'
import json, sys
ws, source = sys.argv[1:]
d = json.load(open(f'{source}/domain.example.json'))
d['profile'] = 'base'; d['mcp'] = {'enabled': False, 'servers': []}
name = lambda n: f'shop/a-service-with-a-long-name-{n:02d}'
d['repositories'] = {'root': 'repos', 'submodules': False, 'items': [{'path': f'repos/{name(n)}', 'repo': f'git@github.com:acme/{n}.git', 'ref': 'develop'} for n in range(80)]}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
for n in range(12):
    task = f'ADO-{1000 + n}'
    json.dump({'schema': 1, 'id': task, 'slug': task, 'title': 'A task title of a usual length for a work item', 'branch': task, 'status': 'active',
               'mergeOrder': [name(n), name(n + 1), name(n + 2)], 'created': '2026-01-01T00:00:00.000Z', 'updated': '2026-01-01T00:00:00.000Z',
               'repos': [{'ref': name(n + i), 'path': f'.worktrees/{name(n + i)}/{task}', 'base': 'develop', 'baseRef': 'origin/develop', 'baseCommit': '0' * 40} for i in range(3)]},
              open(f'{ws}/.gojo/context/tasks/{task}.json', 'w'))
PY
start() { # start PLUGIN_ROOT CWD: the text SessionStart gives Claude, empty when the hook says nothing
  printf '{"hook_event_name":"SessionStart","cwd":"%s"}' "$2" | CLAUDE_PLUGIN_ROOT="$1" G hook session-start 2>"$R/start.err" \
    | node -e 'const t=require("fs").readFileSync(0,"utf8");if(t.trim())process.stdout.write(JSON.parse(t).hookSpecificOutput.additionalContext)'
}

# ── the plugin hides its skills, the standalone copies do not ───────────────
for f in "$PLUGIN"/skills/*/SKILL.md; do [[ $(grep -c '^disable-model-invocation: true$' "$f") == 1 ]] || fail "$f does not hide itself"; done
! grep -rq '^disable-model-invocation' "$SOURCE/skills" && ok 'every plugin skill is hidden from Claude; the copies for a standalone install are not' || fail 'flag in skills/'

# ── SessionStart lists them inside a workspace only ─────────────────────────
start "$PLUGIN" "$WS" > "$R/in.txt"; cat "$R/start.err" >&2
for d in "$SOURCE"/skills/*/; do n=$(basename "$d"); want=1; [[ $n == gojo-setup ]] && want=0
  [[ $(grep -c "^- gojo skills show $n: ." "$R/in.txt") == "$want" ]] || { cat "$R/in.txt"; fail "$n listed the wrong number of times"; }
done
ok 'inside a workspace SessionStart lists every workspace skill once with its command, and not gojo-setup'
grep -q '^gojo .* workspace ' "$R/in.txt" && grep -q '80 declared' "$R/in.txt" && grep -q '^active tasks: .*ADO-1011' "$R/in.txt" && grep -q '^Rules: ' "$R/in.txt" && ok 'the usual status and rules still follow' || { cat "$R/in.txt"; fail 'status lost'; }
start "$PLUGIN" "$WS/repos/shop/api" | grep -q '^- gojo skills show gojo-workspace: ' && ok 'a session started in a clone gets the list too' || fail 'listing in a clone'
# Claude Code cuts additionalContext at 10,000 characters; the list comes first so it is never what gets cut
SIZE=$(wc -m < "$R/in.txt" | tr -d ' '); LIST=$(grep -E '^(gojo skills for|- gojo skills show)' "$R/in.txt" | wc -m | tr -d ' ')
[[ $SIZE -lt 10000 && $LIST -lt 5000 ]] && head -1 "$R/in.txt" | grep -q '^gojo skills for this workspace' && ok "80 repositories and 12 tasks stay under Claude Code's 10,000 characters (list $LIST, all $SIZE)" || fail "too long: list $LIST, all $SIZE"
[[ -z $(start "$PLUGIN" "$R/outside") ]] && ok 'outside a workspace SessionStart says nothing' || fail 'listing outside'
! start '' "$WS" | grep -q 'gojo skills show' && ok 'hooks gojo installed itself do not list them: Claude Code already does' || fail 'listed for standalone hooks'
mkdir -p "$R/old/skills/workspace" "$R/bare"; grep -v '^disable-model-invocation' "$PLUGIN/skills/workspace/SKILL.md" > "$R/old/skills/workspace/SKILL.md"
! start "$R/old" "$WS" | grep -q 'gojo skills show' && ok 'nor does an older plugin whose skills Claude Code still lists' || fail 'listed twice for an old plugin'
start "$R/bare" "$WS" | grep -q 'gojo skills show' && ok 'a plugin that ships no skill files gets the list' || fail 'bare plugin'
# a subagent does not see what SessionStart said: it gets the list, and only the list, from the plugin's own hook command
printf '#!/bin/sh\nexec node "%s/gojo.mjs" "$@"\n' "$SOURCE" > "$R/gojo"; printf '#!/bin/sh\necho "error: usage: gojo hook session-start|pre-tool-use|stop" >&2; exit 1\n' > "$R/old/gojo"; chmod +x "$R/gojo" "$R/old/gojo"
subagent() { printf '{"hook_event_name":"SubagentStart","agent_type":"general-purpose","cwd":"%s"}' "$2" | GOJO_BIN="$1" CLAUDE_PLUGIN_ROOT="$PLUGIN" sh "$PLUGIN/hooks/gojo-hook.sh" subagent-start; }
subagent "$R/gojo" "$WS" | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")).hookSpecificOutput;if(j.hookEventName!=="SubagentStart")process.exit(1);process.stdout.write(j.additionalContext+"\n")' > "$R/sub.txt" \
  && cmp -s "$R/sub.txt" <(grep -E '^(gojo skills for|- gojo skills show)' "$R/in.txt") && [[ -z $(subagent "$R/gojo" "$R/outside") ]] && ok 'a subagent gets the same list inside a workspace, and nothing outside' || { cat "$R/sub.txt"; fail 'subagent list'; }
OUT=$(subagent "$R/old/gojo" "$WS" 2>&1); [[ $? == 0 && -z $OUT ]] && ok 'with a gojo that does not know the event, the subagent hook stays silent' || fail "old gojo: $OUT"

# ── gojo skills show ────────────────────────────────────────────────────────
G skills show gojo-task-start > "$R/show.txt" 2> "$R/show.err" || { cat "$R/show.err"; fail 'show'; }
sed '1,/^---$/d' "$SOURCE/skills/gojo-task-start/SKILL.md" | sed '/./,$!d' | cmp -s - "$R/show.txt" && [[ ! -s $R/show.err ]] && ok 'skills show prints the instructions, without the frontmatter' || { diff <(cat "$SOURCE/skills/gojo-task-start/SKILL.md") "$R/show.txt"; cat "$R/show.err"; fail 'show body'; }
for n in task-start gojo:task-start /gojo:task-start; do G skills show "$n" 2>/dev/null | cmp -s - "$R/show.txt" || fail "show $n"; done; ok 'it takes the short and the plugin form of the name too'
G skills show no-such-skill > "$R/none.out" 2> "$R/none.err" && fail 'an unknown skill was accepted'
[[ ! -s $R/none.out ]] && grep -q "unknown bundled skill 'no-such-skill' (gojo skills list)" "$R/none.err" && ok 'an unknown name is an error that says where to look' || { cat "$R/none.err"; fail 'unknown name'; }
for n in ../../package.json gojo- '' constructor; do G skills show "$n" > "$R/bad.out" 2>/dev/null && fail "show accepted '$n'"; [[ ! -s $R/bad.out ]] || fail "show printed something for '$n'"; done; ok 'nothing but a bundled name is ever read'
G skills list 2>&1 | grep -q 'read one: gojo skills show <name>' && ok 'skills list says how to read one' || fail 'list hint'

# ── the guard lets exactly that command through ─────────────────────────────
ask() { # ask TOOL CWD COMMAND: allow, deny or none (Claude Code then asks the user as usual)
  node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",tool_name:process.argv[1],cwd:process.argv[2],tool_input:{command:process.argv[3]}}))' "$1" "$2" "$3" \
    | CLAUDE_PLUGIN_ROOT="$PLUGIN" G hook pre-tool-use 2>/dev/null | node -e 'const t=require("fs").readFileSync(0,"utf8");console.log(t.trim()?JSON.parse(t).hookSpecificOutput.permissionDecision:"none")'
}
for n in gojo-task-start task-start gojo:mcp gojo-setup; do [[ $(ask Bash "$WS" "gojo skills show $n") == allow ]] || fail "show $n still asks"; done
[[ $(ask Bash "$WS/repos/shop/api" 'gojo skills show gojo-workspace') == allow ]] && ok 'inside a workspace Claude may load a bundled skill without asking the user' || fail 'allow'
NL=$'\n'; i=0
for c in 'gojo skills show gojo-mcp; id' 'gojo skills show gojo-mcp && id' 'gojo skills show gojo-mcp | sh' 'gojo skills show $(id)' 'gojo skills show `id`' \
  "gojo skills show gojo-mcp${NL}id" "gojo skills show gojo-mcp${NL}" 'gojo skills show gojo-mcp > out.txt' 'gojo skills show gojo-mcp &' 'X=1 gojo skills show gojo-mcp' './gojo skills show gojo-mcp' \
  'gojo skills show no-such-skill' 'gojo skills show ../../x' 'gojo skills show gojo-mcp gojo-doctor' 'gojo skills show' 'gojo skills install' 'gojo skills list' ' gojo skills show gojo-mcp' 'echo gojo skills show gojo-mcp'; do
  i=$((i+1)); r=$(ask Bash "$WS" "$c"); [[ $r == none ]] || fail "'$c' got '$r' instead of the usual question"
done
ok "and nothing else: $i variations still go through the usual question"
[[ $(ask Monitor "$WS" 'gojo skills show gojo-mcp') == none && $(ask Bash "$R/outside" 'gojo skills show gojo-mcp') == none ]] && ok 'not for Monitor, and not outside a workspace' || fail 'scope of the approval'
[[ $(ask Bash "$WS" "git -C $WS/repos/shop/api commit -m x") == deny ]] && ok 'a denied command stays denied' || fail 'deny lost'
BLOCKS=$(cat "$R"/state/guard-blocks/* 2>/dev/null | grep -c .); [[ $BLOCKS == 1 ]] && ok 'only the denial counts as a guard block' || { ls -R "$R/state"; fail "guard blocks: $BLOCKS"; }

echo "$pass checks passed"
