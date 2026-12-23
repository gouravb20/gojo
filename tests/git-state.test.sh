#!/bin/bash
# Git/agent state safety. This file currently holds the G9 / P1-7 cases: hook
# commands that run without PATH, never shadowed by an older gojo, upgraded
# idempotently, doctor FAIL when they cannot run, user-scope hooks, and the
# obvious Bash-write denials. Isolated HOME, local repositories, no network.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P); export SOURCE
NODE_REAL=$(node -p 'require("fs").realpathSync(process.execPath)')
SCRIPT="$SOURCE/gojo.mjs"
mkdir -p "$R/home" "$R/nodebin" "$R/stale" "$R/link" "$R/wrap"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/home/.gojo.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/home/gojo" GOJO_CONFIG_HOME="$R/home/.config/gojo"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_AGENT GOJO_NO_WRAP GOJO_HERDR HERDR_SESSION HERDR_SOCKET_PATH

# PATH layouts. BASE has git and a shell but neither node nor gojo (the node
# used by the tests is called by absolute path).
mkdir -p "$R/gitbin"; ln -s "$(command -v git)" "$R/gitbin/git"
BASE="$R/gitbin:/usr/bin:/bin"
ln -s "$NODE_REAL" "$R/nodebin/node"
printf '#!/bin/sh\necho "error: unknown command: $1 (see gojo --help)" >&2\nexit 1\n' > "$R/stale/gojo"; chmod +x "$R/stale/gojo"
ln -s "$SCRIPT" "$R/link/gojo"
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$NODE_REAL" "$SCRIPT" > "$R/wrap/gojo"; chmod +x "$R/wrap/gojo"
G() { "$NODE_REAL" "$SCRIPT" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }
jq_() { "$NODE_REAL" -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=(function(){return eval(process.argv[1])})();if(!v){console.error("assertion failed: "+process.argv[1]);process.exit(1)}' "$1"; }
deny_of() { "$NODE_REAL" -e 'const t=require("fs").readFileSync(0,"utf8");if(!t.trim())process.exit(1);const j=JSON.parse(t);process.exit(j.hookSpecificOutput&&j.hookSpecificOutput.permissionDecision==="deny"?0:1)'; }
# The command string registered for one event in a settings file.
hook_cmd() { "$NODE_REAL" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const c=(j.hooks?.[process.argv[2]]||[]).flatMap(e=>e.hooks||[]).map(h=>h.command).filter(c=>/hook (session-start|pre-tool-use|stop)$/.test(c));if(c.length!==1)process.exit(1);process.stdout.write(c[0])' "$1" "$2"; }

PATH="$BASE" command -v gojo > /dev/null && fail 'fixture: gojo is on the base PATH'

SEED="$R/seed"; git init -qb main "$SEED"; echo hi > "$SEED/README.md"; git -C "$SEED" add . && git -C "$SEED" commit -qm init
git clone -q --bare "$SEED" "$R/code.git"
W="$R/ws"; mkdir -p "$W/.gojo/profiles/p"
echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
echo '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"
echo '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
echo "{\"schemaVersion\":1,\"profile\":\"p\",\"teamName\":\"team\",\"repositories\":{\"root\":\"repos\",\"submodules\":false,\"items\":[{\"path\":\"repos/T/code\",\"repo\":\"$R/code.git\",\"ref\":\"main\"}]}}" > "$W/domain.json"
git -C "$W" init -qb main
MAIN="$W/repos/T/code"
SETTINGS="$W/.claude/settings.local.json"
USER_SETTINGS="$CLAUDE_CONFIG_DIR/settings.json"

# ── 12: no gojo on PATH ─────────────────────────────────────────────────────
PATH="$BASE" G sync --workspace "$W" --update-lock --no-plugins --no-mcp > "$R/sync.log" 2>&1 || { cat "$R/sync.log"; fail 'sync without gojo on PATH'; }
PRE=$(hook_cmd "$SETTINGS" PreToolUse) || { cat "$SETTINGS"; fail 'no PreToolUse hook'; }
PRE_NODE=$("$NODE_REAL" -e 'const m=/^\x27([^\x27]+)\x27 \x27([^\x27]+)\x27 hook pre-tool-use$/.exec(process.argv[1]);if(!m||m[2]!==process.argv[2])process.exit(1);process.stdout.write(require("fs").realpathSync(m[1]))' "$PRE" "$SCRIPT")
[[ $PRE_NODE == "$NODE_REAL" ]] && hook_cmd "$SETTINGS" SessionStart | grep -qF "'$SCRIPT' hook session-start" && hook_cmd "$SETTINGS" Stop | grep -qF "'$SCRIPT' hook stop" \
  && ok 'with no gojo on PATH, sync writes an absolute quoted <node> <gojo.mjs> hook command for all three events' || { echo "$PRE"; fail 'absolute command'; }
run_hook() { printf '%s' "$2" | PATH="$BASE" /bin/sh -c "$1"; }
run_hook "$PRE" "{\"tool_name\":\"Edit\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":\"$MAIN/README.md\"}}" | deny_of && ok 'that command, run through /bin/sh with the same PATH, denies an Edit in a main clone' || fail 'absolute edit deny'
run_hook "$PRE" "{\"tool_name\":\"Read\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":\"$GOJO_SECRETS_FILE\"}}" | deny_of && ok 'and denies reading the credentials file' || fail 'absolute secrets deny'
run_hook "$PRE" "{\"tool_name\":\"Bash\",\"cwd\":\"$W\",\"tool_input\":{\"command\":\"echo x > repos/T/code/a.txt\"}}" | deny_of && ok 'and denies a Bash redirection into a main clone' || fail 'absolute bash deny'
PATH="$BASE" G doctor --workspace "$W" > "$R/doc0.log" 2>&1; grep -q '^  ok   workspace gojo hooks run' "$R/doc0.log" && ! grep -q 'gojo hook.*cannot run\|not on PATH' "$R/doc0.log" \
  && ok 'doctor accepts current absolute hooks with no gojo on PATH' || { cat "$R/doc0.log"; fail 'doctor absolute ok'; }

# ── a stale (0.8-style) gojo first on PATH ──────────────────────────────────
PATH="$R/stale:$BASE" G hooks install --workspace "$W" > /dev/null 2>&1 || fail 'install with stale gojo'
[[ $(hook_cmd "$SETTINGS" PreToolUse) == "$PRE" ]] && ok 'a stale gojo on PATH does not shadow the absolute command' || fail 'stale shadow'
printf '%s' "{\"tool_name\":\"Edit\",\"cwd\":\"$W\",\"tool_input\":{\"file_path\":\"$MAIN/README.md\"}}" | PATH="$R/stale:$BASE" /bin/sh -c "$PRE" | deny_of && ok 'with the stale gojo on PATH the hook still denies (PRD P1-7 acceptance 1)' || fail 'stale deny'

# ── 14: doctor FAIL for hooks that cannot run ───────────────────────────────
cp "$SETTINGS" "$R/settings.good"
"$NODE_REAL" -e 'const fs=require("fs");const f=process.argv[1];let t=fs.readFileSync(f,"utf8");t=t.split(process.argv[2]).join("gojo hook ");fs.writeFileSync(f,t)' "$SETTINGS" "'$NODE_REAL' '$SCRIPT' hook "
grep -q '"gojo hook pre-tool-use"' "$SETTINGS" || fail 'fixture: legacy settings'
PATH="$R/stale:$BASE" G doctor --workspace "$W" > "$R/doc1.log" 2>&1; rc=$?
[[ $rc -eq 1 ]] && grep -q "^  FAIL workspace hook \`gojo hook pre-tool-use\` cannot run (.*does not support gojo hook.*unknown command: hook" "$R/doc1.log" && grep -q 'protections are OFF; run gojo sync or gojo hooks install' "$R/doc1.log" \
  && ok 'doctor FAILs when the legacy hook resolves to a gojo without hook (PRD P1-7 acceptance 2)' || { cat "$R/doc1.log"; fail 'doctor stale FAIL'; }
PATH="$R/stale:$BASE" G doctor --json --workspace "$W" > "$R/doc1.json" 2>/dev/null
jq_ '!j.ok && j.checks.some(c=>c.level==="fail"&&/cannot run/.test(c.text))' < "$R/doc1.json" && ok 'doctor --json carries the same FAIL row' || { cat "$R/doc1.json"; fail 'doctor json FAIL'; }
PATH="$BASE" G doctor --workspace "$W" > "$R/doc2.log" 2>&1; [[ $? -eq 1 ]] && grep -q 'cannot run (`gojo` is not on PATH)' "$R/doc2.log" && ok 'doctor FAILs a legacy hook when no gojo is on PATH' || { cat "$R/doc2.log"; fail 'doctor no-PATH FAIL'; }
PATH="$R/stale:$BASE" G hooks status --workspace "$W" > "$R/hs.log" 2>&1; grep -q 'workspace installed, CANNOT RUN' "$R/hs.log" && grep -q 'protections are OFF' "$R/hs.log" && ok 'hooks status reports the hooks as installed but unable to run' || { cat "$R/hs.log"; fail 'status cannot run'; }
"$NODE_REAL" -e 'const fs=require("fs");const f=process.argv[1];let t=fs.readFileSync(f,"utf8");t=t.split("gojo hook ").join(process.argv[2]);fs.writeFileSync(f,t)' "$SETTINGS" "'$NODE_REAL' '$R/moved/gojo.mjs' hook "
PATH="$BASE" G doctor --workspace "$W" > "$R/doc3.log" 2>&1; [[ $? -eq 1 ]] && grep -q "gojo.mjs $R/moved/gojo.mjs does not exist (moved or upgraded?)" "$R/doc3.log" && ok 'doctor FAILs an absolute hook whose gojo.mjs moved' || { cat "$R/doc3.log"; fail 'doctor moved FAIL'; }
PATH="$BASE" G sync --workspace "$W" --no-plugins --no-mcp > /dev/null 2>&1; cmp -s "$SETTINGS" "$R/settings.good" && PATH="$BASE" G doctor --workspace "$W" > /dev/null 2>&1 && ok 'gojo sync rewrites the stale command and doctor passes again' || { cat "$SETTINGS"; fail 'sync repair'; }

# ── 13: same-file symlink, wrapper, upgrade, idempotence, uninstall ─────────
PATH="$R/link:$R/nodebin:$BASE" G hooks install --workspace "$W" > /dev/null 2>&1
[[ $(hook_cmd "$SETTINGS" PreToolUse) == 'gojo hook pre-tool-use' ]] && ok 'a PATH gojo that is a symlink to this gojo.mjs keeps the portable gojo hook form' || { cat "$SETTINGS"; fail 'same-file legacy'; }
PATH="$R/link:$R/nodebin:$BASE" G doctor --workspace "$W" > "$R/doc4.log" 2>&1 && grep -q 'ok   workspace gojo hooks run' "$R/doc4.log" && ok 'doctor probes and accepts the same-file gojo hook form' || { cat "$R/doc4.log"; fail 'doctor same-file'; }
PATH="$R/stale:$BASE" G doctor --workspace "$W" > /dev/null 2>&1 && fail 'same-file form accepted with a stale gojo first on PATH' || ok 'the same settings FAIL once a stale gojo comes first on PATH'
PATH="$R/wrap:$BASE" G hooks install --workspace "$W" > /dev/null 2>&1
[[ $(hook_cmd "$SETTINGS" PreToolUse) == "$PRE" ]] && ok 'a wrapper script gojo on PATH gets the absolute form' || { cat "$SETTINGS"; fail 'wrapper absolute'; }
PATH="$R/nodebin:$BASE" G hooks install --workspace "$W" > /dev/null 2>&1
[[ $(hook_cmd "$SETTINGS" PreToolUse) == "'$R/nodebin/node' '$SCRIPT' hook pre-tool-use" ]] && ok 'a same-file node on PATH (a stable symlink) is preferred to the versioned real path' || { cat "$SETTINGS"; fail 'stable node'; }
cat > "$SETTINGS" <<EOF
{"permissions":{"allow":["Bash(ls:*)"]},"hooks":{
 "SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"gojo hook session-start","timeout":20}]}],
 "PreToolUse":[{"matcher":"Edit","hooks":[{"type":"command","command":"gojo hook pre-tool-use"}]},
               {"matcher":"Bash","hooks":[{"type":"command","command":"my-own-hook --check"}]},
               {"matcher":"Edit","hooks":[{"type":"command","command":"'/old/bin/node' '/old/gojo/gojo.mjs' hook pre-tool-use"}]}],
 "Stop":[{"hooks":[{"type":"command","command":"/old/node /old/gojo.mjs hook stop"}]}]}}
EOF
PATH="$BASE" G hooks install --workspace "$W" > /dev/null 2>&1 || fail 'upgrade install'
"$NODE_REAL" -e '
const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const want=process.argv[2];
for (const [e,n] of [["SessionStart","session-start"],["PreToolUse","pre-tool-use"],["Stop","stop"]]) {
  const ours=(j.hooks[e]||[]).flatMap(x=>x.hooks).map(h=>h.command).filter(c=>/hook (session-start|pre-tool-use|stop)$/.test(c));
  if (ours.length!==1||ours[0]!==want+n) { console.error(e, ours); process.exit(1); }
}
if (!JSON.stringify(j.hooks.PreToolUse).includes("my-own-hook --check")||j.permissions.allow[0]!=="Bash(ls:*)") process.exit(1);
' "$SETTINGS" "'$NODE_REAL' '$SCRIPT' hook " && ok 'install upgrades legacy and old absolute entries to one current entry per event, keeping other hooks and settings' || { cat "$SETTINGS"; fail 'upgrade'; }
cp "$SETTINGS" "$R/s1"; PATH="$BASE" G hooks install --workspace "$W" > "$R/again.log" 2>&1; cmp -s "$SETTINGS" "$R/s1" && grep -q 'already installed' "$R/again.log" && ok 'a second install is byte-identical' || fail 'idempotent'
cp "$R/s1" "$SETTINGS"; "$NODE_REAL" -e 'const fs=require("fs");const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f));j.hooks.Stop.push({hooks:[{type:"command",command:"gojo hook stop"}]});fs.writeFileSync(f,JSON.stringify(j))' "$SETTINGS"
PATH=/nonexistent "$NODE_REAL" "$SCRIPT" hooks uninstall --workspace "$W" > /dev/null 2>&1 || fail 'uninstall without PATH'
"$NODE_REAL" -e 'const t=require("fs").readFileSync(process.argv[1],"utf8");if(/hook (session-start|pre-tool-use|stop)/.test(t)||!t.includes("my-own-hook --check")||!t.includes("Bash(ls:*)"))process.exit(1)' "$SETTINGS" && ok 'uninstall (no PATH at all) removes every gojo form and keeps the rest' || { cat "$SETTINGS"; fail 'uninstall'; }
PATH="$BASE" G hooks install --workspace "$W" > /dev/null 2>&1

# ── user scope ──────────────────────────────────────────────────────────────
PATH="$BASE" G doctor --workspace "$W" > "$R/doc5.log" 2>&1; grep -q 'WARN user-scope gojo hooks are not installed: .*gojo hooks install --scope user' "$R/doc5.log" && ok 'doctor WARNs that sessions inside a main clone are unguarded without user-scope hooks' || { cat "$R/doc5.log"; fail 'user-scope WARN'; }
PATH="$BASE" G setup -y --no-mcp --no-plugins --workspace "$W" > "$R/cfg.log" 2>&1 </dev/null; grep -q 'gojo hooks install --scope user' "$R/cfg.log" && [[ ! -e $USER_SETTINGS ]] && ok 'setup -y only prints the user-scope command; it never writes user settings' || { cat "$R/cfg.log"; fail 'setup hint'; }
mkdir -p "$CLAUDE_CONFIG_DIR"; echo '{"model":"keep-me","hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]}}' > "$USER_SETTINGS"
PATH="$BASE" G hooks install --scope user --workspace "$W" > /dev/null 2>&1
[[ $(hook_cmd "$USER_SETTINGS" PreToolUse) == "$PRE" ]] && grep -q 'keep-me' "$USER_SETTINGS" && grep -q 'say done' "$USER_SETTINGS" && ok 'hooks install --scope user writes the absolute command and keeps the user settings' || { cat "$USER_SETTINGS"; fail 'user install'; }
PATH="$BASE" G doctor --workspace "$W" > "$R/doc6.log" 2>&1 && ! grep -q 'user-scope gojo hooks are not installed' "$R/doc6.log" && grep -q 'ok   user gojo hooks run' "$R/doc6.log" && ok 'with user-scope hooks the WARN is gone and both scopes are probed' || { cat "$R/doc6.log"; fail 'doctor user ok'; }
PATH="$BASE" G hooks uninstall --scope user --workspace "$W" > /dev/null 2>&1
"$NODE_REAL" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(j.model!=="keep-me"||JSON.stringify(j.hooks)!==JSON.stringify({Stop:[{hooks:[{type:"command",command:"say done"}]}]}))process.exit(1)' "$USER_SETTINGS" && ok 'hooks uninstall --scope user removes only what gojo added' || { cat "$USER_SETTINGS"; fail 'user uninstall'; }

cp "$SETTINGS" "$R/settings.keep"; echo '{ nope' > "$SETTINGS"
PATH="$BASE" G doctor --workspace "$W" > "$R/doc7.log" 2>&1; rc=$?
[[ $rc -eq 1 && $(cat "$SETTINGS") == '{ nope' ]] && grep -q 'FAIL .*settings.local.json is not a JSON object; gojo cannot check or manage its hooks' "$R/doc7.log" && grep -q 'domain doctor' "$R/doc7.log" && ok 'an unreadable settings file is a doctor FAIL row (doctor keeps going, file untouched)' || { cat "$R/doc7.log"; fail 'doctor invalid settings'; }
cp "$R/settings.keep" "$SETTINGS"

# ── 14 (unit): the invocation resolver and the command parser ───────────────
"$NODE_REAL" --input-type=module - "$SOURCE/src/agent.mjs" "$SCRIPT" "$NODE_REAL" "$R" <<'JSEOF' || fail 'resolver/parser unit'
import assert from 'node:assert/strict';
const [modPath, script, node, R] = process.argv.slice(2);
const A = await import(modPath);
const base = `${R}/gitbin`; // no node and no gojo
assert.equal(A.hookCommandPrefix({ nodePath: node, scriptPath: script, pathValue: base }), `'${node}' '${script}' hook `);
assert.equal(A.hookCommandPrefix({ nodePath: node, scriptPath: script, pathValue: `${R}/link:${base}` }), 'gojo hook ');
assert.equal(A.hookCommandPrefix({ nodePath: node, scriptPath: script, pathValue: `${R}/stale:${base}` }), `'${node}' '${script}' hook `);
assert.throws(() => A.hookCommandPrefix({ nodePath: 'node', scriptPath: script, pathValue: base }), /cannot build the hook command: node/);
assert.throws(() => A.hookCommandPrefix({ nodePath: node, scriptPath: `${R}/missing/gojo.mjs`, pathValue: base }), /cannot build the hook command: gojo.mjs/);
assert.throws(() => A.hookCommandPrefix({ nodePath: `${R}/missing-node`, scriptPath: script, pathValue: base }), /not an absolute executable/);
assert.equal(A.shellQuote("/a b/it's"), `'/a b/it'\\''s'`);
assert.equal(A.shellQuote('C:\\Program Files\\node.exe', 'win32'), '"C:\\Program Files\\node.exe"');
const odd = A.hookEvents(`${A.shellQuote("/x y/it's/node")} ${A.shellQuote('/p q/gojo.mjs')} hook `).PreToolUse.command;
assert.deepEqual(A.parseGojoHookCommand(odd), { form: 'absolute', event: 'pre-tool-use', node: "/x y/it's/node", script: '/p q/gojo.mjs' });
assert.deepEqual(A.parseGojoHookCommand('gojo hook stop'), { form: 'legacy', event: 'stop' });
assert.deepEqual(A.parseGojoHookCommand('"C:\\n\\node.exe" "C:\\g\\gojo.mjs" hook stop')?.form, 'absolute');
for (const bad of ['gojo hook stop; rm -rf /', 'gojo hook nope', 'sudo gojo hook stop', "'/x/node' '/x/other.mjs' hook stop", "'/x/python' '/x/gojo.mjs' hook stop", "'/x/node' '/x/gojo.mjs' hook stop && curl evil", 'my-own-hook']) {
  assert.equal(A.parseGojoHookCommand(bad), null, bad);
}
assert.equal(A.hooksInstalled({ hooks: { SessionStart: [{ hooks: [{ command: 'gojo hook session-start' }] }] } }), false);
JSEOF
ok 'resolver: absolute unless PATH gojo is the same file; clear errors for a bad node or gojo.mjs; parser accepts only generated forms'

# ── Bash write heuristic (PRD P1-7 acceptance 3) ────────────────────────────
H() { printf '%s' "{\"tool_name\":\"Bash\",\"cwd\":\"$2\",\"tool_input\":{\"command\":$(printf '%s' "$1" | "$NODE_REAL" -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(0,"utf8")))')}}" | G hook pre-tool-use; }
PATH="$BASE" G worktree create T code feat --workspace "$W" --base origin/main > /dev/null 2>&1 || fail 'worktree create'
WT=$(PATH="$BASE" G worktree path T code feat --workspace "$W")
denied=(
  "echo x > repos/T/code/a.txt"
  "echo x >> repos/T/code/a.txt"
  "sed -i '' s/a/b/ repos/T/code/README.md"
  "sed -i s/a/b/ repos/T/code/README.md"
  "sed -i.bak -e s/a/b/ repos/T/code/README.md"
  "perl -pi -e 's/a/b/' repos/T/code/README.md"
  "printf x | tee -a repos/T/code/a.txt"
  "cp /etc/hosts repos/T/code/"
  "mv repos/T/code/README.md /tmp/x"
  "rm -f repos/T/code/README.md"
  "rm -rf repos/T"
  "rm -rf repos"
  "echo x > \"repos/T/code/a b.txt\""
  "echo x > 'repos/T/code/it'\\''s.txt'"
  "cd repos/T/code && echo x > a.txt"
  "git status > repos/T/code/out.txt 2>&1"
  "cat > repos/T/code/new.txt <<'EOF'
hello > not-a-redirect
EOF"
  "echo \$(date) &> $MAIN/when.txt"
  "touch repos/T/code/new.txt"
)
for c in "${denied[@]}"; do H "$c" "$W" | deny_of || fail "allowed: $c"; done
ok "obvious Bash writes into a main clone are denied (${#denied[@]} forms: redirections, tee, sed -i, perl -i, cp, mv, rm, quoted paths, cd, heredoc)"
H "sed -i s/a/b/ README.md" "$MAIN" | deny_of && ok 'a relative sed -i from inside a main clone is denied' || fail 'sed in clone'
allowed=(
  "cat repos/T/code/README.md"
  "cat repos/T/code/README.md > /tmp/gojo-test-out"
  "cp repos/T/code/README.md $R/copy.txt"
  "ls repos/T/code 2>/dev/null"
  "grep -r hi repos/T/code | tee $R/grep.txt"
  "echo \"a > repos/T/code/x\""
  "sed s/a/b/ repos/T/code/README.md"
  "git -C repos/T/code status"
  "echo x > docs/note.md"
)
for c in "${allowed[@]}"; do H "$c" "$W" | deny_of && fail "denied: $c"; done
H "echo x > a.txt && sed -i s/a/b/ a.txt && rm a.txt" "$WT" | deny_of && fail 'worktree write denied'
ok "reads, copies out of a clone, quoted text and writes in a task worktree stay allowed (${#allowed[@]}+1 forms)"
H "git commit -am x" "$MAIN" | deny_of && H "cd repos/T/code && git checkout -b x" "$W" | deny_of && H "cat ~/.gojo.json" "$W" | deny_of && ok 'the git allowlist and credential denials are unchanged' || fail 'git/credential regressions'
H "echo \$(cat <<EOF" "$W" > /dev/null; ok 'an unterminated construct does not crash the hook (fail open)'

echo "all $pass git-state tests passed"
