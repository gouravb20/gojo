#!/bin/bash
# Agent support: scoped skills, the managed CLAUDE.md block, Claude Code hooks,
# status/doctor/mcps/repo JSON, worktree remove/prune, repo update, task
# worktrees and foreach. Local repositories, isolated HOME, no network.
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
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/home/.gojo.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/home/gojo"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME GOJO_AGENT GOJO_NO_WRAP GOJO_HERDR HERDR_SESSION HERDR_SOCKET_PATH

G() { node "$SOURCE/gojo.mjs" "$@"; }
printf '#!/bin/bash\nexec node "%s/gojo.mjs" "$@"\n' "$SOURCE" > "$R/bin/gojo"; chmod +x "$R/bin/gojo"
export PATH="$R/bin:$PATH"
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }
jq_() { node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=(function(){return eval(process.argv[1])})();if(!v){console.error("assertion failed: "+process.argv[1]);process.exit(1)}' "$1"; }

SEED="$R/seed"; git init -qb main "$SEED"; echo hi > "$SEED/README.md"; echo '{}' > "$SEED/package.json"
git -C "$SEED" add . && git -C "$SEED" commit -qm init
BARE="$R/code.git"; git clone -q --bare "$SEED" "$BARE"
BARE2="$R/lib.git"; git clone -q --bare "$SEED" "$BARE2"
W="$R/ws"; mkdir -p "$W/.gojo/profiles/p"
echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
echo '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"
echo '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
cat > "$W/domain.json" <<EOF
{"schemaVersion":1,"profile":"p","teamName":"team","repositories":{"root":"repos","submodules":false,"items":[
 {"path":"repos/Team/code","repo":"$BARE","ref":"main","description":"The | main service"},
 {"path":"repos/Team/lib","repo":"$BARE2","ref":"main"}]}}
EOF
git -C "$W" init -qb main
G sync --workspace "$W" --update-lock --no-plugins --no-mcp > "$R/sync.log" 2>&1 || { cat "$R/sync.log"; fail 'sync failed'; }
MAIN="$W/repos/Team/code"

# ── managed CLAUDE.md block ─────────────────────────────────────────────────
grep -q '<!-- gojo:begin' "$W/CLAUDE.md" && grep -q '^## Workspace rules' "$W/CLAUDE.md" && ok 'sync writes the managed block into CLAUDE.md' || { cat "$R/sync.log"; fail 'no managed block'; }
grep -q '| repos/Team/code | main | The \\| main service |' "$W/CLAUDE.md" && grep -q '| repos/Team/lib | main | - |' "$W/CLAUDE.md" && ok 'the repository table is built from domain.json (description escaped, - when absent)' || { cat "$W/CLAUDE.md"; fail 'repo table'; }
printf '# My notes\n\nkeep me\n' > "$R/head.md"; { cat "$R/head.md"; echo; sed -n '/gojo:begin/,/gojo:end/p' "$W/CLAUDE.md"; printf '\ntrailing text\n'; } > "$R/mixed.md"; cp "$R/mixed.md" "$W/CLAUDE.md"
sed -i.bak 's/^- Never edit .domain.lock.json.*$/- stale line/' "$W/CLAUDE.md"; rm -f "$W/CLAUDE.md.bak"
G agents-md --check --workspace "$W" > "$R/chk.log" 2>&1 && fail 'agents-md --check passed on a stale block' || ok 'agents-md --check exits 1 on a stale block'
G agents-md --workspace "$W" > /dev/null 2>&1 && grep -q 'keep me' "$W/CLAUDE.md" && grep -q 'trailing text' "$W/CLAUDE.md" && ! grep -q 'stale line' "$W/CLAUDE.md" && ok 'agents-md rewrites only the managed block and keeps surrounding text' || { cat "$W/CLAUDE.md"; fail 'agents-md rewrite'; }
cp "$W/CLAUDE.md" "$R/before.md"; G agents-md --workspace "$W" > /dev/null 2>&1; cmp -s "$R/before.md" "$W/CLAUDE.md" && G agents-md --check --workspace "$W" > /dev/null 2>&1 && ok 'a second agents-md changes nothing and --check passes' || fail 'agents-md idempotent'
cp "$W/CLAUDE.md" "$R/good.md"; sed -i.bak '/gojo:end/d' "$W/CLAUDE.md"; rm -f "$W/CLAUDE.md.bak"
G agents-md --workspace "$W" > "$R/dmg.log" 2>&1 && fail 'damaged block accepted' || grep -q 'managed block is damaged' "$R/dmg.log" && ok 'a half-open managed block is refused, not overwritten' || { cat "$R/dmg.log"; fail 'damaged'; }
cp "$R/good.md" "$W/CLAUDE.md"

# ── hooks registration ──────────────────────────────────────────────────────
SETTINGS="$W/.claude/settings.local.json"
# The PATH gojo here is a wrapper script, so the hooks use the absolute <node> <gojo.mjs> form.
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const ev={SessionStart:"session-start",PreToolUse:"pre-tool-use",Stop:"stop"};for(const [e,n] of Object.entries(ev)){const c=j.hooks[e].flatMap(x=>x.hooks).map(h=>h.command).find(c=>c.endsWith(" hook "+n));if(!c||!c.includes(process.argv[2]+"/gojo.mjs"))process.exit(1)}' "$SETTINGS" "$(cd "$SOURCE" && pwd -P)" && ok 'sync installs the SessionStart, PreToolUse and Stop hooks in .claude/settings.local.json' || fail 'hooks not installed'
node -e 'const fs=require("fs");const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f));j.permissions={allow:["Bash(ls:*)"]};j.hooks.PreToolUse.push({matcher:"Bash",hooks:[{type:"command",command:"my-own-hook"}]});fs.writeFileSync(f,JSON.stringify(j))' "$SETTINGS"
G hooks install --workspace "$W" > /dev/null 2>&1
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1]));const own=JSON.stringify(j.hooks.PreToolUse).split("hook pre-tool-use").length-1;if(own!==1||!JSON.stringify(j).includes("my-own-hook")||j.permissions.allow[0]!=="Bash(ls:*)")process.exit(1)' "$SETTINGS" && ok 'hooks install is idempotent and keeps other settings and hooks' || { cat "$SETTINGS"; fail 'hooks merge'; }
G hooks uninstall --workspace "$W" > /dev/null 2>&1
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1]));if(/hook (session-start|pre-tool-use|stop)/.test(JSON.stringify(j))||!JSON.stringify(j).includes("my-own-hook"))process.exit(1)' "$SETTINGS" && ok 'hooks uninstall removes only gojo entries' || fail 'hooks uninstall'
G hooks install --workspace "$W" > /dev/null 2>&1
G hooks install --scope user --workspace "$W" > /dev/null 2>&1 && grep -q 'gojo.mjs'"'"' hook session-start' "$CLAUDE_CONFIG_DIR/settings.json" && ok 'hooks install --scope user writes the Claude config home' || fail 'user hooks'
G hooks uninstall --scope user --workspace "$W" > /dev/null 2>&1
echo '{ nope' > "$W/.claude/broken.json"; cp "$SETTINGS" "$R/settings.keep"; echo '{ nope' > "$SETTINGS"
G hooks install --workspace "$W" > "$R/hb.log" 2>&1 && fail 'hooks install overwrote invalid settings' || { grep -q 'is not a JSON object' "$R/hb.log" && [[ $(cat "$SETTINGS") == '{ nope' ]] && ok 'invalid settings are never overwritten'; } || fail 'invalid settings'
cp "$R/settings.keep" "$SETTINGS"
G sync --workspace "$W" --no-plugins --no-mcp --no-agents > /dev/null 2>&1 && ok 'sync --no-agents is accepted'

# ── worktrees, status ───────────────────────────────────────────────────────
G worktree create Team code feature/one --workspace "$W" --base origin/main > "$R/c1.log" 2>&1 || { cat "$R/c1.log"; fail 'worktree create'; }
WT=$(G worktree path Team code feature/one --workspace "$W")
grep -q '^- Never read' "$W/CLAUDE.md" || true
(cd "$WT" && G status --json --workspace "$W") > "$R/st.json" || fail 'status json'
jq_ 'j.here.kind==="worktree" && j.gojo && j.workspace.team==="team" && j.lock.ok===true && j.repositories.length===2 && j.worktrees[0].worktrees.length===1 && j.agents.claudeMd==="current" && j.agents.hooks.workspace===true' < "$R/st.json" && ok 'status --json in a worktree: identity, lock, repositories, worktrees, agent setup' || { cat "$R/st.json"; fail 'status shape'; }
(cd "$MAIN" && G status --json --workspace "$W") | jq_ 'j.here.kind==="main" && j.here.repo==="code"' && ok 'status --json in a main clone says main' || fail 'status main'
(cd "$R" && G status --json --workspace "$R/nowhere" > "$R/st2.json"); [[ $? -ne 0 ]] && jq_ 'j.workspace===null' < "$R/st2.json" && ok 'status --json outside a workspace exits non-zero with workspace:null' || fail 'status outside'
(cd "$WT" && G status --workspace "$W") | grep -q 'task worktree' && ok 'status text names the task worktree' || fail 'status text'
echo "x" >> "$MAIN/README.md"
G status --json --workspace "$W" | jq_ 'j.repositories.find(r=>r.path==="repos/Team/code").dirty===true' && ok 'status flags a dirty main clone' || fail 'status dirty'
git -C "$MAIN" checkout -q -- README.md

G doctor --json --workspace "$W" > "$R/doc.json"; jq_ 'typeof j.ok==="boolean" && Array.isArray(j.checks) && j.checks.every(c=>["ok","warn","fail"].includes(c.level)) && j.failures===j.checks.filter(c=>c.level==="fail").length' < "$R/doc.json" && ok 'doctor --json lists checks with levels' || { cat "$R/doc.json"; fail 'doctor json'; }
G doctor --workspace "$W" | grep -q 'all domain checks passed\|FAIL' && ok 'doctor text output is unchanged' || fail 'doctor text'
G mcps --json --workspace "$W" | jq_ 'j.environment==="p" && Array.isArray(j.servers) && j.needed===0' && ok 'mcps --json' || fail 'mcps json'
G repo list --json --workspace "$W" | jq_ 'j.length===2 && j[0].group==="Team" && j[0].name==="code" && j[0].cloned===true && j[0].description==="The | main service" && !JSON.stringify(j).includes("code.git?")' && ok 'repo list --json' || fail 'repo list json'

# ── hook decisions ──────────────────────────────────────────────────────────
H() { printf '%s' "$2" | G hook "$1"; }
deny_of() { node -e 'const t=require("fs").readFileSync(0,"utf8");if(!t.trim())process.exit(1);const j=JSON.parse(t);process.exit(j.hookSpecificOutput&&j.hookSpecificOutput.permissionDecision==="deny"?0:1)'; }
H pre-tool-use "{\"tool_name\":\"Edit\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":\"$MAIN/README.md\"}}" | deny_of && ok 'PreToolUse denies Edit inside a main clone' || fail 'edit main allowed'
H pre-tool-use "{\"tool_name\":\"Write\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":\"repos/Team/code/new.txt\"}}" | grep -q 'gojo worktree create Team code <task>' && ok 'the denial carries the exact worktree create command (relative paths resolved)' || fail 'deny message'
H pre-tool-use "{\"tool_name\":\"Edit\",\"cwd\":\"$WT\",\"tool_input\":{\"file_path\":\"$WT/README.md\"}}" | deny_of && fail 'edit in worktree denied' || ok 'PreToolUse allows Edit inside a task worktree'
H pre-tool-use "{\"tool_name\":\"Write\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":\"$W/docs/a.md\"}}" | deny_of && fail 'docs denied' || ok 'PreToolUse allows docs/, wiki/ and artifacts/ writes'
H pre-tool-use "{\"tool_name\":\"Write\",\"cwd\":\"$R\",\"tool_input\":{\"file_path\":\"$R/x.txt\"}}" | deny_of && fail 'outside denied' || ok 'PreToolUse does nothing outside a gojo workspace'
H pre-tool-use "{\"tool_name\":\"Edit\",\"cwd\":\"$R\",\"tool_input\":{\"file_path\":\"$MAIN/README.md\"}}" | deny_of && ok 'a main clone path is protected even when the session started elsewhere' || fail 'edit by path'
H pre-tool-use "{\"tool_name\":\"Read\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":\"$MAIN/README.md\"}}" | deny_of && fail 'read main denied' || ok 'reading a main clone is allowed'
H pre-tool-use "{\"tool_name\":\"Read\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":\"$HOME/.gojo.json\"}}" | deny_of && ok 'PreToolUse denies reading the credentials file' || fail 'secrets read'
H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$MAIN\",\"tool_input\":{\"command\":\"git commit -am x\"}}" | deny_of && ok 'Bash: git commit in a main clone is denied' || fail 'git commit main'
H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$W\",\"tool_input\":{\"command\":\"cd repos/Team/code && git checkout -b x\"}}" | deny_of && ok 'Bash: cd into a main clone then git write is denied' || fail 'cd main'
H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$W\",\"tool_input\":{\"command\":\"git -C repos/Team/code push origin main\"}}" | deny_of && ok 'Bash: git -C <main clone> push is denied' || fail 'git -C main'
H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$MAIN\",\"tool_input\":{\"command\":\"git status && git log --oneline\"}}" | deny_of && fail 'read-only git denied' || ok 'Bash: read-only git in a main clone is allowed'
H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$WT\",\"tool_input\":{\"command\":\"git commit -am x\"}}" | deny_of && fail 'git commit worktree denied' || ok 'Bash: git commit in a task worktree is allowed'
H pre-tool-use "{\"tool_name\":\"Monitor\",\"cwd\":\"$MAIN\",\"tool_input\":{\"command\":\"git commit -am x\"}}" | deny_of && ok 'Monitor: git commit in a main clone is denied like Bash' || fail 'Monitor git commit main'
H pre-tool-use "{\"tool_name\":\"Monitor\",\"cwd\":\"$MAIN\",\"tool_input\":{\"command\":\"git log --oneline -1\"}}" | deny_of && fail 'Monitor read-only git denied' || ok 'Monitor: read-only git in a main clone is allowed'
H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$W\",\"tool_input\":{\"command\":\"cat ~/.gojo.json\"}}" | deny_of && ok 'Bash: reading ~/.gojo.json is denied' || fail 'bash secrets'
H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$W\",\"tool_input\":{\"command\":\"gojo env --export\"}}" | deny_of && ok 'Bash: gojo env --export is denied' || fail 'env export'
H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$W\",\"tool_input\":{\"command\":\"gojo env\"}}" | deny_of && fail 'gojo env denied' || ok 'Bash: plain gojo env (names only) is allowed'
for c in 'gojo trust' 'gojo trust --json' 'gojo --workspace . trust' 'gojo sync --trust' 'cd repos && gojo setup -y --trust' 'gojo trust --show && gojo trust'; do
  H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$W\",\"tool_input\":{\"command\":\"$c\"}}" | deny_of || fail "agent trust not denied: $c"
done
H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$W\",\"tool_input\":{\"command\":\"gojo trust\"}}" | grep -q 'only the user may do that' || fail 'trust denial reason'
ok 'Bash: an agent recording trust (gojo trust, --trust) is denied with a reason that sends it to the user'
for c in 'gojo trust --show' 'gojo trust --show --json' 'gojo trust --revoke' 'gojo start trust-fix --repos code'; do
  H pre-tool-use "{\"tool_name\":\"Bash\",\"cwd\":\"$W\",\"tool_input\":{\"command\":\"$c\"}}" | deny_of && fail "trust read denied: $c"
done
ok 'Bash: gojo trust --show, --revoke and unrelated words containing trust are allowed'
HOOKLOG="$GOJO_STATE_DIR/hook-errors.log"
G doctor --workspace "$W" 2>&1 | grep -q 'hooks logged' && fail 'doctor warned with no hook errors' || ok 'doctor does not warn about hook errors before there are any'
printf 'not json secret-token-x' | G hook pre-tool-use > "$R/bad.out" 2>&1; [[ $? -eq 0 && ! -s "$R/bad.out" ]] && ok 'a hook given garbage input allows (no tool name to guard)' || fail 'fail open'
grep -q 'pre-tool-use tool=- unparseable hook input' "$HOOKLOG" && ! grep -q 'secret-token-x' "$HOOKLOG" && ok 'unparseable hook input is logged without its contents' || { cat "$HOOKLOG"; fail 'bad input log'; }
# A file_path whose String() conversion throws forces an exception inside the guard.
H pre-tool-use "{\"tool_name\":\"Write\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":{\"toString\":1,\"valueOf\":1}}}" > "$R/err.out" 2>&1
deny_of < "$R/err.out" && grep -q "hook-errors.log" "$R/err.out" && grep -q 'gojo doctor' "$R/err.out" && ok 'a guard error on Write fails closed, naming the log and gojo doctor' || { cat "$R/err.out"; fail 'fail closed'; }
grep -q 'pre-tool-use tool=Write TypeError' "$HOOKLOG" && ok 'the guard error is logged with the event and tool' || { cat "$HOOKLOG"; fail 'error log'; }
H pre-tool-use "{\"tool_name\":\"Read\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":{\"toString\":1,\"valueOf\":1}}}" > "$R/err2.out" 2>&1
[[ ! -s "$R/err2.out" ]] && grep -q 'tool=Read' "$HOOKLOG" && ok 'a guard error on a read-only tool allows but is logged' || { cat "$R/err2.out"; fail 'read error'; }
for i in $(seq 1 205); do echo "2020-01-01T00:00:00.000Z pre-tool-use tool=- old $i"; done > "$R/old.log"; cat "$HOOKLOG" >> "$R/old.log"; cp "$R/old.log" "$HOOKLOG"
printf 'x' | G hook pre-tool-use > /dev/null 2>&1
[[ $(wc -l < "$HOOKLOG") -eq 200 ]] && ok 'the hook error log keeps only the last 200 lines' || { wc -l "$HOOKLOG"; fail 'log bound'; }
G doctor --workspace "$W" > "$R/doc-hook.log" 2>&1; grep -q "WARN gojo hooks logged .* error(s) in the last 7 days ($HOOKLOG); latest: .*unparseable hook input" "$R/doc-hook.log" && ok 'doctor warns about recent hook errors, naming the log and the latest' || { cat "$R/doc-hook.log"; fail 'doctor hook errors'; }
rm -f "$HOOKLOG"
G hook bogus < /dev/null > /dev/null 2>&1 && fail 'unknown hook event accepted' || ok 'an unknown hook event is a usage error'
H session-start "{\"cwd\":\"$MAIN\"}" | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")).hookSpecificOutput;if(j.hookEventName!=="SessionStart"||!/READ-ONLY main clone/.test(j.additionalContext)||!/gojo worktree create Team code <task>/.test(j.additionalContext)||!/lock: ok/.test(j.additionalContext))process.exit(1)' && ok 'SessionStart injects identity, the create command and lock state' || fail 'session-start'
[[ -z $(H session-start "{\"cwd\":\"$R\"}") ]] && ok 'SessionStart is silent outside a workspace' || fail 'session-start outside'

# Stop: notes behind changes block once, then pass.
[[ -z $(H stop "{\"cwd\":\"$WT\"}") ]] && ok 'Stop does nothing when the worktree is clean' || fail 'stop clean'
sleep 1; echo change >> "$WT/README.md"
H stop "{\"cwd\":\"$WT\"}" | grep -q '"decision":"block"' && ok 'Stop reminds once when the notes are older than the changes' || fail 'stop remind'
[[ -z $(H stop "{\"cwd\":\"$WT\",\"stop_hook_active\":true}") ]] && ok 'Stop never blocks twice in a row' || fail 'stop loop'
NOTES=$(G worktree context-path Team code feature/one --workspace "$W"); sleep 1; echo "- did the thing" >> "$NOTES/README.md"
[[ -z $(H stop "{\"cwd\":\"$WT\"}") ]] && ok 'Stop passes once the notes are updated' || fail 'stop after notes'

# ── worktree remove / prune ─────────────────────────────────────────────────
(cd "$WT" && G worktree remove Team code feature/one --workspace "$W" > "$R/rm0.log" 2>&1) && fail 'removed from inside' || grep -q 'current directory is inside' "$R/rm0.log" && ok 'worktree remove refuses from inside the worktree' || { cat "$R/rm0.log"; fail 'remove inside'; }
G worktree remove Team code feature/one --workspace "$W" > "$R/rm1.log" 2>&1 && fail 'removed a dirty worktree' || grep -q 'uncommitted changes' "$R/rm1.log" && ok 'worktree remove refuses uncommitted changes' || { cat "$R/rm1.log"; fail 'remove dirty'; }
git -C "$WT" commit -qam work
G worktree remove Team code feature/one --workspace "$W" > "$R/rm2.log" 2>&1 && fail 'removed unpushed work' || grep -q 'on no remote' "$R/rm2.log" && ok 'worktree remove refuses unpushed commits' || { cat "$R/rm2.log"; fail 'remove unpushed'; }
git -C "$WT" push -q origin HEAD:refs/heads/feature/one
G worktree remove Team code feature/one --workspace "$W" > "$R/rm3.log" 2>&1 || { cat "$R/rm3.log"; fail 'remove pushed'; }
[[ ! -e $WT ]] && ! git -C "$MAIN" worktree list | grep -q feature/one && [[ -f $NOTES/README.md ]] && grep -q 'notes kept' "$R/rm3.log" && ok 'worktree remove deletes the worktree, keeps the notes' || { cat "$R/rm3.log"; fail 'remove result'; }
G worktree remove Team code nothing --workspace "$W" > /dev/null 2>&1 && fail 'removed a missing worktree' || ok 'worktree remove of an unknown worktree fails'
git -C "$MAIN" worktree add -q -b manual "$W/.worktrees/Team/code/manual" origin/main
G worktree remove Team code manual --workspace "$W" > "$R/rm4.log" 2>&1 && fail 'removed an unmanaged worktree' || grep -q 'not created by gojo' "$R/rm4.log" && ok 'worktree remove refuses worktrees gojo did not create' || { cat "$R/rm4.log"; fail 'unmanaged'; }
git -C "$MAIN" worktree remove --force "$W/.worktrees/Team/code/manual"

# prune: vanished directories and merged work
G worktree create Team code feature/gone --workspace "$W" --base origin/main > /dev/null 2>&1; GONE=$(G worktree path Team code feature/gone --workspace "$W"); rm -rf "$GONE"
G worktree prune --workspace "$W" > "$R/pr1.log" 2>&1; ! git -C "$MAIN" worktree list | grep -q feature/gone && grep -q 'pruned' "$R/pr1.log" && ok 'worktree prune forgets worktrees whose directory vanished' || { cat "$R/pr1.log"; fail 'prune vanished'; }
G worktree create Team code feature/fresh --workspace "$W" --base origin/main > /dev/null 2>&1
G worktree prune --merged --apply --workspace "$W" > "$R/pr2.log" 2>&1; [[ -d $(G worktree path Team code feature/fresh --workspace "$W") ]] && ok 'prune --merged keeps a fresh worktree with no commits of its own' || { cat "$R/pr2.log"; fail 'prune removed fresh'; }
G worktree create Team code feature/done --workspace "$W" --base origin/main > /dev/null 2>&1; DONE=$(G worktree path Team code feature/done --workspace "$W")
echo done > "$DONE/done.txt"; git -C "$DONE" add -A; git -C "$DONE" commit -qm done; git -C "$DONE" push -q origin HEAD:main; git -C "$MAIN" fetch -q origin
G worktree prune --merged --workspace "$W" > "$R/pr3.log" 2>&1; grep -q 'would remove Team/code .*(merged)' "$R/pr3.log" && [[ -d $DONE ]] && ok 'prune --merged is a dry run without --apply' || { cat "$R/pr3.log"; fail 'prune dry run'; }
G worktree prune --merged --apply --workspace "$W" > "$R/pr4.log" 2>&1; [[ ! -d $DONE && -d $(G worktree path Team code feature/fresh --workspace "$W") ]] && ok 'prune --merged --apply removes only the finished worktree' || { cat "$R/pr4.log"; fail 'prune apply'; }
G worktree remove Team code feature/fresh --workspace "$W" --force > /dev/null 2>&1

# ── repo update ─────────────────────────────────────────────────────────────
G repo update Team/code --workspace "$W" > "$R/ru.log" 2>&1; grep -q 'updated' "$R/ru.log" && [[ $(git -C "$MAIN" rev-parse HEAD) == $(git -C "$BARE" rev-parse main) ]] && ok 'repo update fast-forwards a main clone to origin/<ref>' || { cat "$R/ru.log"; fail 'repo update'; }
G repo update --json --workspace "$W" | jq_ 'j.length===2 && j.find(r=>r.path==="repos/Team/code").status==="up-to-date"' && ok 'repo update --json reports up-to-date clones' || fail 'repo update json'
echo dirty >> "$W/repos/Team/lib/README.md"
G repo update Team/lib --workspace "$W" > "$R/rud.log" 2>&1; rc=$?
[[ $rc -eq 1 ]] && grep -q 'skipped (uncommitted changes)' "$R/rud.log" && ok 'repo update skips a dirty clone and exits 1' || { cat "$R/rud.log"; fail 'repo update dirty'; }
git -C "$W/repos/Team/lib" checkout -q -- README.md
G repo update nope/nope --workspace "$W" > /dev/null 2>&1 && fail 'unknown repo accepted' || ok 'repo update rejects an undeclared repository'

# ── tasks: start --worktrees, status, note, foreach, done --cleanup ─────────
G task add "Cross repo change" --repo Team/code --repo Team/lib --workspace "$W" > "$R/t1.log" 2>&1 || { cat "$R/t1.log"; fail 'task add'; }
TID=$(grep -o 't-[0-9a-z]\{6\}' "$R/t1.log" | head -1)
G task init "$TID" --workspace "$W" > /dev/null 2>&1
G task start "$TID" --worktrees --workspace "$W" --base origin/main > "$R/t2.log" 2>&1 || { cat "$R/t2.log"; fail 'task start --worktrees'; }
G task status "$TID" --json --workspace "$W" > "$R/ts.json"
jq_ "j.state==='working' && j.branch==='$TID' && j.worktrees.length===2 && j.worktrees.every(w=>w.exists&&w.branch==='$TID'&&w.dirty===false)" < "$R/ts.json" && ok 'task start --worktrees creates one worktree per repository on one branch' || { cat "$R/t2.log" "$R/ts.json"; fail 'task start worktrees'; }
G task show "$TID" --workspace "$W" | grep -q '^## Worktrees' && ok 'the worktrees are recorded in the task notes' || fail 'task body worktrees'
G task note "$TID" "plan: change both" --workspace "$W" > /dev/null 2>&1; G task note "$TID" "merge order: lib then code" --workspace "$W" > /dev/null 2>&1
[[ $(G task show "$TID" --workspace "$W" | grep -c '^- .*: \(plan\|merge order\)') -eq 2 && $(G task show "$TID" --workspace "$W" | grep -c '^## Notes') -eq 1 ]] && ok 'task note appends dated lines under one Notes heading' || { G task show "$TID" --workspace "$W"; fail 'task note'; }
G task start "$TID" --worktrees --workspace "$W" > "$R/t3.log" 2>&1 && grep -q 'already exists' "$R/t3.log" && ok 'task start --worktrees again is idempotent' || { cat "$R/t3.log"; fail 'task start again'; }
G foreach --task "$TID" --workspace "$W" -- git rev-parse --abbrev-ref HEAD > "$R/fe.log" 2>&1 && [[ $(grep -c "^$TID$" "$R/fe.log") -eq 2 ]] && grep -q '^==> Team/code' "$R/fe.log" && ok 'foreach --task runs in every worktree of the task' || { cat "$R/fe.log"; fail 'foreach task'; }
G foreach --task "$TID" --workspace "$W" -- sh -c 'exit 3' > /dev/null 2>&1; [[ $? -eq 1 ]] && ok 'foreach exits 1 when a command fails' || fail 'foreach exit'
G foreach --task "$TID" --repo Team/lib --json --workspace "$W" -- git status --short | jq_ 'j.length===1 && j[0].repo==="Team/lib" && j[0].status===0' && ok 'foreach --repo narrows the run; --json captures it' || fail 'foreach json'
G foreach --workspace "$W" -- git status --short > "$R/fe2.log" 2>&1 && [[ $(grep -c '^==> Team/' "$R/fe2.log") -eq 2 ]] && ok 'foreach without --task runs in every main clone' || { cat "$R/fe2.log"; fail 'foreach mains'; }
G foreach --workspace "$W" -- git commit --allow-empty -m x > "$R/fe3.log" 2>&1 && fail 'foreach committed in a main clone' || grep -q 'main clone is read-only' "$R/fe3.log" && ok 'foreach refuses git writes in main clones' || { cat "$R/fe3.log"; fail 'foreach guard'; }
G foreach --task t-zzzzzz --workspace "$W" -- true > /dev/null 2>&1 && fail 'unknown task accepted' || ok 'foreach --task with no worktrees fails'
G foreach --workspace "$W" > /dev/null 2>&1 && fail 'foreach without a command accepted' || ok 'foreach needs a command after --'
T1=$(G task status "$TID" --json --workspace "$W" | node -e 'const j=JSON.parse(require("fs").readFileSync(0));console.log(j.worktrees[0].path)')
echo wip > "$W/$T1/wip.txt"
G task done "$TID" --cleanup --workspace "$W" > "$R/t4.log" 2>&1 || { cat "$R/t4.log"; fail 'task done --cleanup'; }
grep -q 'kept worktree Team/code' "$R/t4.log" && [[ -d $W/$T1 ]] && ok 'task done --cleanup keeps a dirty worktree and says why' || { cat "$R/t4.log"; fail 'cleanup dirty'; }
G task status "$TID" --json --workspace "$W" | jq_ 'j.state==="completed" && j.worktrees.filter(w=>w.exists).length===1' && ok 'task done --cleanup completed the task and removed the clean worktree' || fail 'cleanup result'
G task start t-zzzzzz --worktrees --workspace "$W" > /dev/null 2>&1 && fail 'start on unknown task' || ok 'task start on an unknown task fails'
G task add "No repos" --workspace "$W" > "$R/t5.log" 2>&1; NID=$(grep -o 't-[0-9a-z]\{6\}' "$R/t5.log" | head -1); G task init "$NID" --workspace "$W" > /dev/null 2>&1
G task start "$NID" --worktrees --workspace "$W" > "$R/t6.log" 2>&1 && fail 'started worktrees with no repos' || grep -q 'names no repositories' "$R/t6.log" && ok 'task start --worktrees needs repositories' || { cat "$R/t6.log"; fail 'no repos'; }
G task status "$NID" --workspace "$W" | grep -q 'no repositories on this task' && ok 'task status handles a task without repositories' || fail 'status no repos'

# ── scoped skills ───────────────────────────────────────────────────────────
G skills install --workspace "$W" > "$R/sk1.log" 2>&1 && [[ -f $CLAUDE_CONFIG_DIR/skills/gojo-setup/SKILL.md && ! -e $CLAUDE_CONFIG_DIR/skills/gojo-workspace ]] && ok 'skills install (no scope) installs only the home-directory skill into the Claude config home' || { cat "$R/sk1.log"; fail 'default install'; }
G skills install gojo-workspace --workspace "$W" > "$R/sk2.log" 2>&1; [[ -f $W/.claude/skills/gojo-workspace/SKILL.md && ! -e $CLAUDE_CONFIG_DIR/skills/gojo-workspace ]] && ok 'a workspace skill installs into the workspace .claude/skills by default' || { cat "$R/sk2.log"; fail 'workspace default'; }
G skills install --scope user gojo-workspace --workspace "$W" > "$R/sk3.log" 2>&1 && [[ -f $CLAUDE_CONFIG_DIR/skills/gojo-workspace/SKILL.md ]] && ok 'a workspace skill installs into the Claude config home with --scope user' || { cat "$R/sk3.log"; fail 'user scope install'; }
G skills install --scope user --workspace "$W" > "$R/sk3b.log" 2>&1; [[ -f $CLAUDE_CONFIG_DIR/skills/gojo-publish/SKILL.md ]] && ok '--scope user without names installs every skill into the Claude config home' || { cat "$R/sk3b.log"; fail 'user scope all'; }
G skills install --scope workspace --workspace "$W" > /dev/null 2>&1; N=$(ls -d "$SOURCE"/skills/gojo-*/ | wc -l); H2=$(ls -d "$W"/.claude/skills/gojo-*/ | wc -l)
[[ $H2 -eq $((N-1)) ]] && ok "--scope workspace without names installs every workspace skill ($H2)" || fail "workspace skill count $H2 vs $N"
G skills install --scope directory --workspace "$W" > /dev/null 2>&1; [[ -f $GOJO_WORKSPACE_HOME/.claude/skills/gojo-task-start/SKILL.md && ! -e $GOJO_WORKSPACE_HOME/.claude/skills/gojo-setup ]] && ok '--scope directory installs the workspace skills into the gojo directory only' || fail 'directory scope'
G skills install --scope workspace gojo-setup --workspace "$W" > /dev/null 2>&1 && fail 'gojo-setup installed into a workspace' || ok 'gojo-setup is refused for workspace scope'
G skills install --scope nowhere --workspace "$W" > /dev/null 2>&1 && fail 'bad scope accepted' || ok 'an unknown skills scope is rejected'
G skills list --workspace "$W" 2>&1 | grep -q 'gojo-doctor .*workspace .*installed: workspace' && ok 'skills list shows each skill kind and where it is installed' || { G skills list --workspace "$W"; fail 'skills list'; }
(cd "$R" && G skills install --scope workspace gojo-doctor --workspace "$R/nowhere" > "$R/sk4.log" 2>&1) && fail 'installed outside a workspace' || grep -q 'not a gojo workspace' "$R/sk4.log" && ok 'workspace scope outside a workspace fails' || { cat "$R/sk4.log"; fail 'outside workspace'; }
echo x >> "$W/.claude/skills/gojo-workspace/SKILL.md"; G skills install gojo-workspace --workspace "$W" > "$R/sk5.log" 2>&1; grep -q 'backup:' "$R/sk5.log" && cmp -s "$SOURCE/skills/gojo-workspace/SKILL.md" "$W/.claude/skills/gojo-workspace/SKILL.md" && ok 'a locally edited skill is backed up before it is replaced' || { cat "$R/sk5.log"; fail 'skill backup'; }

# Every bundled skill has valid front matter that names its folder and a description.
for d in "$SOURCE"/skills/*/; do n=$(basename "$d"); head -1 "$d/SKILL.md" | grep -qx -- '---' && grep -q "^name: $n$" "$d/SKILL.md" && grep -q '^description: .\{40,\}' "$d/SKILL.md" || fail "front matter of $n"; done
ok 'every bundled skill has front matter with a matching name and a description'
for d in "$SOURCE"/skills/gojo-*/; do n=$(basename "$d"); [[ $n == gojo-setup ]] && continue; grep -q '^  gojo-scope: workspace$' "$d/SKILL.md" && grep -q 'gojo status --json' "$d/SKILL.md" && grep -Eq '^  min-gojo: "[0-9]+\.[0-9]+\.[0-9]+"$' "$d/SKILL.md" || fail "workspace guard in $n"; done
ok 'every workspace skill checks it is inside a workspace and states the minimum gojo version'

# The deprecated domain.json "experimental" block is still accepted, with one warning.
cp "$W/domain.json" "$R/domain.saved"
node -e 'const f=process.argv[1],fs=require("fs");const d=JSON.parse(fs.readFileSync(f));d.experimental={tasks:false};fs.writeFileSync(f,JSON.stringify(d,null,2))' "$W/domain.json"
G status --workspace "$W" > /dev/null 2> "$R/exp.err"; rc=$?
[[ $rc -eq 0 && $(grep -c '"experimental" block is deprecated and ignored' "$R/exp.err") -eq 1 ]] && ok 'a domain.json experimental block warns once and is otherwise ignored' || { cat "$R/exp.err"; fail 'experimental block'; }
cp "$R/domain.saved" "$W/domain.json"

echo "all $pass agent skills tests passed"
