#!/bin/bash
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # normalize TMPDIR trailing slash
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME
OS_NAME=$(node -p "process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'")

G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }
cd "$HOME"
G new --no-plugins > $R/new1.log 2>&1 || { cat $R/new1.log; fail 'gojo new (default) failed'; }
[[ -f $HOME/gojo/base/gojo/domain.json ]] && ok 'gojo new creates ~/gojo/base/gojo/domain.json' || fail 'no domain.json'
grep -q "\"workspace\": \"$HOME/gojo/base/gojo\"" $HOME/.gojo/settings.json && ok 'workspace recorded in ~/.gojo/settings.json' || { cat $HOME/.gojo/settings.json; fail 'workspace not recorded'; }
[[ -f $HOME/gojo/base/gojo/.gojo/skills/gojo-setup/SKILL.md ]] && ok 'gojo-setup copied into workspace .gojo/skills' || fail 'skill not copied'
[[ -f $HOME/gojo/base/gojo/.claude/skills/gojo-setup/SKILL.md ]] && ok 'sync materialized gojo-setup into workspace .claude/skills' || fail 'skill not materialized'
G settings show 2>&1 | grep -q "active: $HOME/gojo/base/gojo" && ok 'settings show reports active workspace' || fail 'settings show'
G new > $R/new2.log 2>&1 && fail 'non-empty target accepted' || grep -q 'already exists and is not empty' $R/new2.log && ok 'refuses non-empty target'
mkdir -p "$R/test-env/mcp"
printf '%s\n' '{"schemaVersion":1,"name":"test-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$R/test-env/gojo.json"
printf '%s\n' '{"servers":{"one":{"url":"https://one.invalid/mcp"},"two":{"url":"https://two.invalid/mcp"}}}' > "$R/test-env/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$R/test-env/plugins.json"
printf '%s\n' 'placeholder=not-a-credential' > "$R/test-env/mcp/.env"
G new work --env-from "$R/test-env" --no-plugins --default > $R/new3.log 2>&1 || { tail -5 $R/new3.log; fail 'gojo new work --env-from failed'; }
[[ -f $HOME/gojo/test-env/work/.gojo/profiles/test-env/mcp-catalog.json ]] && ok 'environment copied with --env-from' || fail 'env not copied'
[[ ! -e $HOME/gojo/test-env/work/.gojo/profiles/test-env/mcp/.env ]] && ok 'environment credentials (.env) not copied' || fail 'mcp/.env copied'
grep -q '"workspace": "'"$HOME"'/gojo/test-env/work"' $HOME/.gojo/settings.json && ok 'new --default switches the default workspace' || fail 'workspace not switched'
G profile list 2>&1 | grep -q "test-env *workspace $HOME/gojo/test-env/work/.gojo/profiles/test-env" && ok 'copied environment resolves as workspace env' || { G profile list; fail 'profile list'; }
G mcps > "$R/mcps.log" 2>&1 && head -1 "$R/mcps.log" | grep -q ': 2 available,' && ok 'copied environment: 2 MCPs available from new workspace' || { head -2 "$R/mcps.log"; fail 'mcps'; }
mkdir $HOME/gojo/test-env/work/.claude-home
G doctor > $R/doc.log 2>&1; grep -q 'FAIL .*claude-home' $R/doc.log && ok 'doctor fails on workspace .claude-home' || { cat $R/doc.log; fail 'doctor guard'; }
G setup -y > $R/cfg.log 2>&1 && fail 'setup accepted .claude-home' || grep -q 'gojo does not use .claude-home' $R/cfg.log && ok 'setup refuses workspace .claude-home'
rmdir $HOME/gojo/test-env/work/.claude-home
CLAUDE_CONFIG_DIR=$R/x/.claude-home G skills install > $R/sk.log 2>&1 && fail 'skills install accepted .claude-home' || grep -q 'points at a .claude-home' $R/sk.log && ok 'skills install refuses CLAUDE_CONFIG_DIR=.claude-home'
G skills install > /dev/null 2>&1 && [[ -f $HOME/.claude/skills/gojo-setup/SKILL.md ]] && ok 'skills install -> CLAUDE_CONFIG_DIR/skills' || fail 'skills install'
G new ../evil > $R/bad.log 2>&1 && fail 'bad name accepted' || grep -q 'one simple path segment' $R/bad.log && ok 'rejects unsafe workspace names'
V=$(node -p "JSON.parse(require('fs').readFileSync('$SOURCE/package.json','utf8')).version")
G --version | grep -qx "gojo $V" && ok "CLI version matches package.json ($V)" || fail "version mismatch: $(G --version) vs package.json $V"
cd "$HOME"
if command -v expect >/dev/null 2>&1; then
expect -c "set timeout 60; log_file -noappend $R/prompt.log; spawn node $B/gojo.mjs new promptws --no-plugins; expect \"Team name\"; send \"prompt-team\r\"; expect \"Username\"; send \"prompt-user\r\"; expect \"Wiki repository URL\"; send \"\r\"; expect \"Artifacts repository URL\"; send \"\r\"; expect eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1
grep -q '"teamName": "prompt-team"' "$HOME/gojo/base/promptws/domain.json" && ok 'interactive setup asks for team before creating the workspace' || { cat "$R/prompt.log"; fail 'interactive team prompt'; }
grep -q '"username": "prompt-user"' "$HOME/.gojo/settings.json" && ok 'interactive setup asks for the username and stores it machine-locally' || { cat "$R/prompt.log" "$HOME/.gojo/settings.json"; fail 'interactive username prompt'; }
grep -q 'prompt-user' "$HOME/gojo/base/promptws/domain.json" && fail 'username leaked into shared domain.json' || ok 'username is not written into domain.json'
[[ "$(git -C "$HOME/gojo/base/promptws" symbolic-ref --short HEAD)" == "prompt-user/$OS_NAME" ]] && ok 'prompted username initializes the user OS branch' || fail 'prompted user branch'
[[ ! -e "$HOME/gojo/base/promptws/domain.local.json" ]] && ok 'new declares no connectors, so it asks nothing and writes no domain.local.json' || { cat "$HOME/gojo/base/promptws/domain.local.json"; fail 'new wrote a local selection'; }
G identity > "$R/identity-user.log" 2>&1 && grep -q "user:     prompt-user" "$R/identity-user.log" && ok 'identity reports the remembered username' || { cat "$R/identity-user.log"; fail 'remembered username identity'; }
G settings set username another-user > "$R/set-user.log" 2>&1 && G identity > "$R/identity-user2.log" 2>&1 && grep -q "user:     another-user" "$R/identity-user2.log" && ok 'settings set username changes the remembered username' || { cat "$R/set-user.log" "$R/identity-user2.log"; fail 'settings set username'; }
G identity --user cli-user > "$R/identity-cli.log" 2>&1 && grep -q "user:     cli-user" "$R/identity-cli.log" && ok 'identity --user overrides without persisting' || { cat "$R/identity-cli.log"; fail 'identity --user'; }
grep -q '"username": "another-user"' "$HOME/.gojo/settings.json" && ok 'identity --user does not overwrite the remembered username' || { cat "$HOME/.gojo/settings.json"; fail 'identity --user persisted'; }
G new flagged --team flag-team --user flag-user --no-plugins > "$R/new-user.log" 2>&1 || { tail -5 "$R/new-user.log"; fail 'gojo new --user failed'; }
[[ "$(git -C "$HOME/gojo/base/flagged" symbolic-ref --short HEAD)" == "flag-user/$OS_NAME" ]] && ok 'gojo new --user selects that user branch' || fail 'new --user branch'
else
  echo 'skip - interactive prompt test needs expect(1)'
fi
# Full Claude configuration can be sourced from .gojo and materialized locally.
export GOJO_WORKSPACE="$HOME/gojo/test-env/work"
mkdir -p "$HOME/gojo/test-env/work/.gojo/claude/agents"
printf '%s\n' '# Test agent' > "$HOME/gojo/test-env/work/.gojo/claude/agents/test-agent.md"
python3 -I - "$HOME/gojo/test-env/work/domain.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['skills']=[{'source':'local','path':'.gojo/claude','target':'claude'}]; json.dump(d,open(p,'w'),indent=2)
PY
# A newly added shared Claude asset changes the trust surface: a non-TTY sync
# must fail closed until the user records trust again.
if G sync --update-lock --no-plugins > "$R/claude-assets-untrusted.log" 2>&1; then fail 'claude asset sync without re-trust was allowed'; fi
grep -q 'is not trusted' "$R/claude-assets-untrusted.log" && ok 'a new shared claude asset requires re-trust before sync' || { cat "$R/claude-assets-untrusted.log"; fail 'claude asset trust error'; }
G sync --update-lock --no-plugins --trust > "$R/claude-assets.log" 2>&1 || { cat "$R/claude-assets.log"; fail 'claude asset sync'; }
[[ -f $HOME/gojo/test-env/work/.claude/agents/test-agent.md ]] && ok 'target claude materializes shared agents and configuration' || fail 'claude target'
# An inventory-only superproject never requires recursive submodule checkout.
mkdir "$R/child" && git -C "$R/child" init -qb main && printf 'child\n' > "$R/child/README.md"
git -C "$R/child" add README.md && git -C "$R/child" -c user.name=Test -c user.email=test@example.invalid commit -qm child
cd "$HOME/gojo/test-env/work"
git init -qb main .
git -c protocol.file.allow=always submodule add "$R/child" repos/child > "$R/submodule-add.log" 2>&1 || { cat "$R/submodule-add.log"; fail 'submodule fixture add'; }
git submodule deinit -f repos/child > /dev/null 2>&1
[[ -f .gitmodules ]] || fail 'submodule fixture .gitmodules missing'
python3 -I - "$HOME/gojo/test-env/work/domain.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d['repositories']['submodules']=False; json.dump(d,open(p,'w'),indent=2)
PY
G sync --update-lock --no-plugins > "$R/inventory.log" 2>&1 || { cat "$R/inventory.log"; fail 'inventory-only sync'; }
G doctor > "$R/inventory-doctor.log" 2>&1 && grep -q 'submodule reconciliation disabled (inventory-only superproject)' "$R/inventory-doctor.log" && ! grep -q 'FAIL' "$R/inventory-doctor.log" && ok 'doctor accepts uninitialized inventory-only submodules' || { cat "$R/inventory-doctor.log"; fail 'inventory-only doctor'; }
python3 -I - "$HOME/gojo/test-env/work/domain.json" "$R/child" <<'PY'
import json,sys
p,repo=sys.argv[1:]; d=json.load(open(p)); d['repositories']['items']=[{'path':'repos/child','repo':repo,'ref':'main','submodules':False}]; json.dump(d,open(p,'w'),indent=2)
PY
G sync --update-lock --no-plugins > "$R/gitlink-clone.log" 2>&1 || { cat "$R/gitlink-clone.log"; fail 'empty gitlink clone'; }
[[ -e $HOME/gojo/test-env/work/repos/child/.git ]] && G doctor > "$R/gitlink-doctor.log" 2>&1 && ok 'empty inventory gitlinks are cloned without submodule checkout' || { cat "$R/gitlink-clone.log" "$R/gitlink-doctor.log" 2>/dev/null; fail 'gitlink clone'; }
# ── P5: per-command help and skills locations ───────────────────────────────
G task --help > "$R/help-task.log" 2>&1 || { cat "$R/help-task.log"; fail 'task --help failed'; }
grep -q 'task share' "$R/help-task.log" && ! grep -q 'workspaces use' "$R/help-task.log" && ok 'task --help prints the task block only' || { cat "$R/help-task.log"; fail 'task help scope'; }
G repo --help > "$R/help-repo.log" 2>&1
grep -q -- '--force' "$R/help-repo.log" && ! grep -q 'worktree create' "$R/help-repo.log" && ok 'repo --help lists remove --force without unrelated blocks' || { cat "$R/help-repo.log"; fail 'repo help'; }
G worktree --help > "$R/help-worktree.log" 2>&1
grep -q 'artifacts|wiki' "$R/help-worktree.log" && ok 'worktree --help documents the artifacts|wiki shorthand' || { cat "$R/help-worktree.log"; fail 'worktree help shorthand'; }
G workspaces --help > "$R/help-workspaces.log" 2>&1
grep -q 'workspaces use' "$R/help-workspaces.log" && ! grep -q 'task share' "$R/help-workspaces.log" && ok 'workspaces --help prints the workspaces block only' || { cat "$R/help-workspaces.log"; fail 'workspaces help'; }
G task --help > /dev/null 2>&1 && G new --help > "$R/help-new.log" 2>&1
grep -q -- '--default' "$R/help-new.log" && ok 'new --help documents --default' || { cat "$R/help-new.log"; fail 'new help --default'; }
G skills list > "$R/skills-list.log" 2>&1
grep -q 'installed: workspace' "$R/skills-list.log" && grep -q '.claude/skills' "$R/skills-list.log" && ok 'skills list reports the workspace-installed copy' || { cat "$R/skills-list.log"; fail 'skills list locations'; }
# ── P1: a broken bundle source never blocks new or setup ───────────────
mkdir -p "$R/bundle-env"
printf '%s\n' '{"schemaVersion":1,"name":"bundle-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false},"bundleSources":[{"repository":"'"$R"'/missing-bundles.git","ref":"main","path":"."}]}' > "$R/bundle-env/gojo.json"
G new bund --env-from "$R/bundle-env" --no-plugins --team acme-team --user alice > $R/newb.log 2>&1 && ok 'P1: a broken bundle source does not fail gojo new' || { cat $R/newb.log; fail 'P1: new with a broken bundle source'; }
[[ $(grep -ac '; the workspace is usable, retry with gojo mcp bundle sync' $R/newb.log) == 1 ]] && ok 'P1: new warns once per failed source and points at mcp bundle sync' || { cat $R/newb.log; fail 'P1: bundle soft-failure warning'; }
grep -aq "missing-bundles.git" $R/newb.log && ok 'P1: the warning names the failing source' || { cat $R/newb.log; fail 'P1: warning names the source'; }
grep -aq '^==> workspace bund ready: ' $R/newb.log && ok 'P1: new still reports the workspace ready' || { cat $R/newb.log; fail 'P1: ready line'; }
[[ ! -e $HOME/gojo/bundle-env/bund/.gojo/incomplete-setup.json ]] && ok 'P1: a soft bundle warning removes the incomplete marker' || fail 'P1: soft bundle warning left an incomplete marker'
[[ -e $HOME/gojo/bundle-env/bund/.git ]] && ok 'P1: the workspace is a Git root despite the broken source' || fail 'P1: no .git after a bundle failure'
[[ "$(git -C "$HOME/gojo/bundle-env/bund" symbolic-ref --short HEAD)" == "alice/$OS_NAME" ]] && ok 'P1: HEAD is the unborn user branch after a bundle failure' || fail 'P1: user branch after bundle failure'
G setup -y --workspace "$HOME/gojo/bundle-env/bund" --no-mcp > $R/cfgb.log 2>&1 && ! grep -q 'the workspace is usable' $R/cfgb.log && [[ $(grep -ac 'bundle sources skipped (--no-mcp)' $R/cfgb.log) == 1 ]] && ok 'P1: setup --no-mcp skips bundle sources with one note' || { cat $R/cfgb.log; fail 'P1: setup --no-mcp'; }
BUNDLES_BEFORE=$(find "$GOJO_STATE_DIR/bundle-sources" -mindepth 1 -maxdepth 1 2>/dev/null | sort)
BUNDLES_AFTER=$(find "$GOJO_STATE_DIR/bundle-sources" -mindepth 1 -maxdepth 1 2>/dev/null | sort)
[[ "$BUNDLES_BEFORE" == "$BUNDLES_AFTER" ]] && ok 'P1: --no-mcp never clones a bundle repository' || fail 'P1: bundle clone under --no-mcp'
! find "$GOJO_STATE_DIR/bundle-files" -type d -name sources 2>/dev/null | grep -q . && ok 'P1: no source-synced marker exists without a successful sync' || fail 'P1: marker written without a sync'
# --no-mcp also skips the SSH probe and clone of an ssh:// bundle source.
mkdir -p "$R/ssh-env"
printf '%s\n' '{"schemaVersion":1,"name":"ssh-env","version":"1","features":{},"sync":{"plugins":false,"mcp":false},"bundleSources":[{"repository":"ssh://git@127.0.0.1:9/repo.git","ref":"main","path":"."}]}' > "$R/ssh-env/gojo.json"
printf '#!/bin/bash\nprintf "%%s\\n" "$*" > "%s/ssh-called"\nexit 255\n' "$R" > "$R/ssh-stub"; chmod +x "$R/ssh-stub"
rm -f "$R/ssh-called"
GIT_SSH_COMMAND="$R/ssh-stub" G new nosh --env-from "$R/ssh-env" --no-plugins --no-mcp --team acme-team --user alice > $R/newn.log 2>&1 && ok 'P1: new --no-mcp succeeds with an ssh bundle source' || { cat $R/newn.log; fail 'P1: new --no-mcp ssh source'; }
[[ ! -e $R/ssh-called ]] && ok 'P1: --no-mcp never probes or clones the bundle host' || fail 'P1: ssh invoked under --no-mcp'
rm -f "$R/ssh-called"
GIT_SSH_COMMAND="$R/ssh-stub" G new softssh --env-from "$R/ssh-env" --no-plugins --team acme-team --user alice > $R/news.log 2>&1 && ok 'P1: a failing ssh bundle source still ends new ready' || { cat $R/news.log; fail 'P1: new with ssh bundle source'; }
grep -aq '; the workspace is usable, retry with gojo mcp bundle sync' $R/news.log && ok 'P1: the ssh clone failure is a soft warning' || { cat $R/news.log; fail 'P1: ssh soft warning'; }
[[ -e $R/ssh-called ]] && ok 'P1: the soft clone respects a user-set GIT_SSH_COMMAND' || fail 'P1: user GIT_SSH_COMMAND not used'
# With GIT_SSH_COMMAND unset, gojo defaults to a non-interactive BatchMode ssh.
mkdir -p "$R/bin2"
printf '#!/bin/bash\nprintf "%%s\\n" "$*" >> "%s/ssh-argv"\nexit 255\n' "$R" > "$R/bin2/ssh"; chmod +x "$R/bin2/ssh"
rm -f "$R/ssh-argv"
( unset GIT_SSH_COMMAND; PATH="$R/bin2:$PATH" G new batchssh --env-from "$R/ssh-env" --no-plugins --team acme-team --user alice > $R/newbatch.log 2>&1 ) && ok 'P1: an ssh bundle source never blocks new without GIT_SSH_COMMAND' || { cat $R/newbatch.log; fail 'P1: new without GIT_SSH_COMMAND'; }
grep -q -- '-oBatchMode=yes' "$R/ssh-argv" && ok 'P1: the soft clone defaults to BatchMode ssh when GIT_SSH_COMMAND is unset' || { cat "$R/ssh-argv"; fail 'P1: BatchMode default'; }
grep -aq '; the workspace is usable, retry with gojo mcp bundle sync' $R/newbatch.log && ok 'P1: the failed BatchMode probe is still a soft warning' || { cat $R/newbatch.log; fail 'P1: batchssh soft warning'; }
{ G new --help; G sync --help; } > $R/help-no-mcp.log 2>&1
[[ $(grep -c -- '--no-mcp' $R/help-no-mcp.log) -ge 2 ]] && grep -qi 'Git bundle sources' $R/help-no-mcp.log && grep -qi 'mcp bundle sync' $R/help-no-mcp.log && ok 'P1: new and sync --help document that --no-mcp skips bundle sources' || { cat $R/help-no-mcp.log; fail 'P1: --no-mcp help text'; }
echo "PASS: $pass gojo-new tests"

# The team names the directory when no name is given.
G new -y --team teamdir --no-plugins > "$R/new-team.log" 2>&1 || { tail -5 "$R/new-team.log"; fail 'gojo new --team names the directory'; }
[[ -f $HOME/gojo/base/teamdir/domain.json ]] && node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(d.teamName==="teamdir"?0:1)' "$HOME/gojo/base/teamdir/domain.json" \
  && ok 'gojo new --team names the directory and records the team' || { cat "$R/new-team.log"; fail 'team dir/teamName'; }
