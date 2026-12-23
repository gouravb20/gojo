#!/bin/bash
# Plugin/standalone dedupe and the safe handling of Claude CLI errors. A fake
# `claude` answers `claude plugin list --json` from a scenario file, so nothing
# here needs a real Claude Code, a model, a network or a credential.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-plugin-hooks.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-plugin-hooks.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
NODE=$(command -v node)
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }

mkdir -p "$R/home" "$R/fake" "$R/nopath"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/home/.gojo.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/home/gojo"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME GOJO_AGENT GOJO_NO_WRAP GOJO_HERDR

# gojo wrapper (absolute node, so a PATH without node still runs it) and a fake claude
printf '#!/bin/bash\nexec "%s" "%s/gojo.mjs" "$@"\n' "$NODE" "$SOURCE" > "$R/fake/gojo"; chmod +x "$R/fake/gojo"
cat > "$R/fake/claude" <<'FAKE'
#!/bin/bash
# Scenario files, all in $FAKE_CLAUDE_DIR: argv.log (appended), mode, stdout.json, stderr.txt.
d=$FAKE_CLAUDE_DIR
printf '%s\n' "$*" >> "$d/argv.log"
printf '%s|%s\n' "${CLAUDE_CONFIG_DIR:-}" "$PWD" >> "$d/env.log"
mode=$(cat "$d/mode" 2>/dev/null || echo ok)
case "$mode" in
  ok) cat "$d/stdout.json"; exit 0 ;;
  exit1) cat "$d/stderr.txt" >&2; exit 1 ;;
  exit1-stdout) cat "$d/stderr.txt"; exit 1 ;;
  garbage) cat "$d/stderr.txt"; exit 0 ;;
  empty) exit 0 ;;
esac
FAKE
chmod +x "$R/fake/claude"
export FAKE_CLAUDE_DIR="$R/fake-state"; mkdir -p "$FAKE_CLAUDE_DIR"
# PATH with the fake claude first, and one with no claude at all: only node, git and
# the system utilities are linked in (node usually sits next to a real claude).
PATH_WITH="$R/fake:$PATH"
for tool in node git python3; do ln -sf "$(command -v $tool)" "$R/nopath/$tool"; done
ln -sf "$R/fake/gojo" "$R/nopath/gojo"
PATH_WITHOUT="$R/nopath:/usr/bin:/bin"
PATH="$PATH_WITHOUT" command -v claude > /dev/null 2>&1 && fail 'the without-claude PATH still finds a claude'

G() { PATH="$PATH_WITH" gojo "$@"; }
GN() { PATH="$PATH_WITHOUT" gojo "$@"; }
scenario() { # scenario MODE [JSON-or-text]: reset the fake and choose what `claude plugin list --json` does
  : > "$FAKE_CLAUDE_DIR/argv.log"; : > "$FAKE_CLAUDE_DIR/env.log"; printf '%s' "$1" > "$FAKE_CLAUDE_DIR/mode"
  case "$1" in ok) printf '%s\n' "$2" > "$FAKE_CLAUDE_DIR/stdout.json" ;; *) printf '%s\n' "${2:-}" > "$FAKE_CLAUDE_DIR/stderr.txt" ;; esac
}
row() { # row ID SCOPE ENABLED [PROJECTPATH]
  node -e 'const [id,scope,enabled,pp]=process.argv.slice(1);const r={id,version:"1.0.0",scope,enabled:enabled==="true",installPath:"/x"};if(pp)r.projectPath=pp;process.stdout.write(JSON.stringify(r))' "$@"
}
list() { printf '[%s]' "$(IFS=,; echo "$*")"; }

# ── a workspace like the one agent-skills uses, with a bundled-named and a custom local skill ──
SEED="$R/seed"; git init -qb main "$SEED"; echo hi > "$SEED/README.md"; git -C "$SEED" add . && git -C "$SEED" commit -qm init
BARE="$R/code.git"; git clone -q --bare "$SEED" "$BARE"
W="$R/ws"; mkdir -p "$W/.gojo/profiles/p" "$W/.gojo/skills/gojo-workspace" "$W/.gojo/skills/my-custom"
echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
echo '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"; echo '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
printf -- '---\nname: gojo-workspace\ndescription: local copy that the plugin would also supply, for the dedupe test\n---\nlocal\n' > "$W/.gojo/skills/gojo-workspace/SKILL.md"
printf -- '---\nname: my-custom\ndescription: a team skill that is not a gojo bundled skill and must always sync\n---\ncustom\n' > "$W/.gojo/skills/my-custom/SKILL.md"
cat > "$W/domain.json" <<DOM
{"schemaVersion":1,"profile":"p","teamName":"team","repositories":{"root":"repos","submodules":false,"items":[{"path":"repos/Team/code","repo":"$BARE","ref":"main"}]},
 "skills":[{"source":"local","path":".gojo/skills"}]}
DOM
git -C "$W" init -qb main
scenario ok '[]'
G sync --workspace "$W" --update-lock --no-plugins --no-mcp > "$R/sync0.log" 2>&1 || { cat "$R/sync0.log"; fail 'baseline sync failed'; }
[[ -f $W/.claude/skills/gojo-workspace/SKILL.md && -f $W/.claude/skills/my-custom/SKILL.md && -f $W/.claude/settings.local.json ]] \
  && ok 'with no plugin installed, sync materializes bundled-named and custom skills and installs the hooks' || { cat "$R/sync0.log"; fail 'baseline sync content'; }
rm -rf "$W/.claude"
cp "$W/.gojo/skills/gojo-workspace/SKILL.md" "$R/src-gojo-workspace.md"; cp "$W/domain.lock.json" "$R/domain.lock.good"
SETTINGS="$W/.claude/settings.local.json"
fresh() { # forget everything a previous step installed, and restore the workspace's own skill sources and lock
  rm -rf "$W/.claude" "$CLAUDE_CONFIG_DIR" "$GOJO_WORKSPACE_HOME/.claude"
  cp "$R/src-gojo-workspace.md" "$W/.gojo/skills/gojo-workspace/SKILL.md"; cp "$R/domain.lock.good" "$W/domain.lock.json" 2> /dev/null || true
}
only_list_calls() { # every call to claude was exactly `plugin list --json`
  [[ -s $FAKE_CLAUDE_DIR/argv.log ]] && ! grep -qvx 'plugin list --json' "$FAKE_CLAUDE_DIR/argv.log"
}
tree_empty() { [[ -z $(find "$@" -type f 2>/dev/null) ]]; }
ENABLED_USER=$(list "$(row gojo@gojo user true)")

# ── detection reads only `claude plugin list --json` ───────────────────────────
fresh; scenario ok "$ENABLED_USER"
G skills install gojo-workspace --workspace "$W" > "$R/i1.log" 2>&1 && fail 'skills install ran with the plugin enabled'
only_list_calls && ok 'detection runs exactly "claude plugin list --json" and never installs, enables or disables anything' || { cat "$FAKE_CLAUDE_DIR/argv.log"; fail 'claude argv'; }
grep -q 'gojo@gojo is enabled and supplies the bundled gojo skills' "$R/i1.log" && grep -q 'no files were changed' "$R/i1.log" && tree_empty "$W/.claude" "$CLAUDE_CONFIG_DIR" \
  && ok 'skills install refuses when the plugin is enabled, names it, and writes nothing' || { cat "$R/i1.log"; fail 'skills install dedupe'; }
for scope in user workspace directory; do
  scenario ok "$ENABLED_USER"
  G skills install --scope "$scope" --workspace "$W" > "$R/i1-$scope.log" 2>&1 && fail "skills install --scope $scope ran with the plugin enabled"
  tree_empty "$W/.claude" "$CLAUDE_CONFIG_DIR" "$GOJO_WORKSPACE_HOME/.claude" || fail "files written for --scope $scope"
done
ok 'every skills install scope is refused while the plugin is enabled'
scenario ok "$ENABLED_USER"
G skills install --workspace "$W" > "$R/i1-default.log" 2>&1 && fail 'default skills install ran with the plugin enabled'
tree_empty "$W/.claude" "$CLAUDE_CONFIG_DIR" && ok 'a bare skills install is refused too' || fail 'bare install wrote files'
G skills install no-such-skill --workspace "$W" > "$R/i1-unknown.log" 2>&1 && fail 'an unknown skill was accepted'
grep -q "unknown bundled skill 'no-such-skill'" "$R/i1-unknown.log" && ok 'argument errors are reported before any plugin probe' || { cat "$R/i1-unknown.log"; fail 'unknown skill'; }

# ── hooks install ──────────────────────────────────────────────────────────────
fresh; scenario ok "$ENABLED_USER"
G hooks install --workspace "$W" > "$R/h1.log" 2>&1 || { cat "$R/h1.log"; fail 'hooks install should skip, not fail, with the plugin enabled'; }
grep -q 'gojo@gojo is enabled and already supplies gojo hooks; skipping standalone installation' "$R/h1.log" && [[ ! -e $SETTINGS ]] && ok 'hooks install skips with a warning when the plugin is enabled, and creates no settings file' || { cat "$R/h1.log"; fail 'hooks install dedupe'; }
G hooks install --scope user --workspace "$W" > "$R/h2.log" 2>&1 || fail 'user-scope hooks install failed'
[[ ! -e $CLAUDE_CONFIG_DIR/settings.json ]] && ok 'user-scope hooks install is skipped as well' || fail 'user settings written'
# uninstall is never blocked: stale standalone hooks must always be removable
mkdir -p "$W/.claude"; scenario ok '[]'; G hooks install --workspace "$W" > /dev/null 2>&1 && grep -q 'hook pre-tool-use' "$SETTINGS" || fail 'seeding standalone hooks'
scenario ok "$ENABLED_USER"
G hooks uninstall --workspace "$W" > "$R/h3.log" 2>&1 && ! grep -q 'hook pre-tool-use' "$SETTINGS" && ok 'hooks uninstall still removes standalone hooks while the plugin is enabled' || { cat "$R/h3.log" "$SETTINGS"; fail 'hooks uninstall'; }
scenario ok '[]'
G hooks install --workspace "$W" > /dev/null 2>&1 && grep -q 'hook pre-tool-use' "$SETTINGS" && ok 'with the plugin absent from the list, hooks install proceeds' || fail 'hooks install without plugin'

# ── sync ───────────────────────────────────────────────────────────────────────
fresh; scenario ok "$ENABLED_USER"
G sync --workspace "$W" --no-plugins --no-mcp > "$R/s1.log" 2>&1 || { cat "$R/s1.log"; fail 'sync failed with the plugin enabled'; }
[[ ! -e $W/.claude/skills/gojo-workspace && -f $W/.claude/skills/my-custom/SKILL.md ]] \
  && grep -q 'skipped bundled skill gojo-workspace: gojo@gojo supplies it' "$R/s1.log" && ok 'sync skips plugin-supplied bundled skills but still syncs custom team skills' || { cat "$R/s1.log"; ls "$W/.claude/skills"; fail 'sync skills dedupe'; }
[[ ! -e $SETTINGS ]] && grep -q 'skipped standalone workspace hooks: gojo@gojo supplies them' "$R/s1.log" && ok 'sync installs no standalone hooks while the plugin supplies them' || { cat "$R/s1.log"; fail 'sync hooks dedupe'; }
grep -q '<!-- gojo:begin' "$W/CLAUDE.md" && ok 'the managed CLAUDE.md block is still synced' || fail 'CLAUDE.md block'
only_list_calls && ok 'sync probes the plugin only through claude plugin list --json' || { cat "$FAKE_CLAUDE_DIR/argv.log"; fail 'sync claude argv'; }

# ── what counts as "enabled for this workspace" ────────────────────────────────
expect_enabled() { # expect_enabled LABEL EXPECT(yes|no) LIST-JSON
  fresh; scenario ok "$3"
  G sync --workspace "$W" --no-plugins --no-mcp > "$R/e.log" 2>&1 || { cat "$R/e.log"; fail "sync ($1)"; }
  local skipped=no; [[ ! -e $W/.claude/skills/gojo-workspace ]] && skipped=yes
  [[ $skipped == "$2" ]] && ok "$1" || { cat "$R/e.log"; fail "$1 (expected dedupe=$2)"; }
}
expect_enabled 'a disabled gojo plugin does not suppress standalone skills' no "$(list "$(row gojo@gojo user false)")"
expect_enabled 'a plugin with another id is not the gojo plugin' no "$(list "$(row gojo@some-fork user true)" "$(row other@gojo user true)")"
expect_enabled 'a project-scope plugin whose project contains the workspace counts' yes "$(list "$(row gojo@gojo project true "$R")")"
expect_enabled 'a local-scope plugin for the workspace itself counts' yes "$(list "$(row gojo@gojo local true "$W")")"
expect_enabled 'a project-scope plugin for an unrelated project does not count' no "$(list "$(row gojo@gojo project true "$R/elsewhere")")"
expect_enabled 'a project-scope plugin for a sibling whose name prefixes the workspace does not count' no "$(list "$(row gojo@gojo project true "$R/ws-other")")"
expect_enabled 'a project-scope plugin with a relative projectPath does not count' no "$(list "$(row gojo@gojo project true ".")")"
expect_enabled 'one enabled row among disabled and foreign rows is enough' yes "$(list "$(row gojo@gojo user false)" "$(row other@x user true)" "$(row gojo@gojo project true "$W")")"
expect_enabled 'an enabled flag that is not the boolean true does not count' no '[{"id":"gojo@gojo","scope":"user","enabled":"true"}]'
expect_enabled 'an empty plugin list means no plugin' no '[]'
ln -s "$W" "$R/ws-link"
expect_enabled 'a symlinked projectPath is resolved before comparing' yes "$(list "$(row gojo@gojo project true "$R/ws-link")")"

# ── applicability edge cases: containment direction, task worktrees, ambiguous rows ──
# A project row applies when the session directory is AT or UNDER projectPath, never the reverse.
mkdir -p "$W/repos/Team/code/sub" "$W/.worktrees/Team/code/t1"
inst() { # inst LIST-JSON [CWD]: explicit install from CWD; sets RC and OUT
  fresh; scenario ok "$1"
  OUT=$(cd "${2:-$W}" && PATH="$PATH_WITH" gojo skills install gojo-workspace --workspace "$W" 2>&1); RC=$?
}
inst "$(list "$(row gojo@gojo project true "$W")")";                    [[ $RC -ne 0 && $OUT == *'no files were changed'* ]] && ok 'a project row equal to the session directory applies' || { echo "$OUT"; fail 'projectPath == cwd'; }
inst "$(list "$(row gojo@gojo project true "$R")")" "$W/.worktrees/Team/code/t1"; [[ $RC -ne 0 ]] && ok 'a project row for a parent applies inside a nested task worktree' || { echo "$OUT"; fail 'nested worktree'; }
inst "$(list "$(row gojo@gojo project true "$W/.worktrees/Team/code/t1")")" "$W"; [[ $RC -eq 0 ]] && ok 'a project row that is a CHILD of the session directory does not apply (reversed-containment trap)' || { echo "$OUT"; fail 'reversed containment'; }
inst "$(list "$(row gojo@gojo project true "$W/repos/Team/code/sub")")" "$W"; [[ $RC -eq 0 ]] && ok 'a deeper project row never enables the plugin for a shallower session' || fail 'deeper row'
inst "$(list "$(row gojo@gojo project true "$R/other")")" "$W";               [[ $RC -eq 0 ]] && ok 'a sibling project row is ignored without an error' || { echo "$OUT"; fail 'sibling'; }
inst "$(list "$(row gojo@gojo project true "$R/other")" "$(row gojo@gojo user true)")" "$W"; [[ $RC -ne 0 && $OUT == *'is enabled and supplies'* ]] && ok 'an applicable user row wins over a non-applicable project row' || { echo "$OUT"; fail 'mixed scopes'; }
ln -s "$W" "$R/alias-ws"
inst "$(list "$(row gojo@gojo project true "$R/alias-ws")")" "$W/.worktrees/Team/code/t1"; [[ $RC -ne 0 ]] && ok 'a symlinked project path is compared by real path' || { echo "$OUT"; fail 'realpath alias'; }
# ambiguity is reported, not guessed: an enabled project/local row we cannot place, or a scope we do not know
for bad in '[{"id":"gojo@gojo","scope":"project","enabled":true}]' '[{"id":"gojo@gojo","scope":"local","enabled":true,"projectPath":"relative/dir"}]' '[{"id":"gojo@gojo","scope":"managed","enabled":true}]' '[{"id":"gojo@gojo","enabled":true}]'; do
  inst "$bad"
  [[ $RC -ne 0 && $OUT == *'could not verify whether gojo@gojo is enabled'* && $OUT == *'no files were changed'* ]] && tree_empty "$W/.claude" "$CLAUDE_CONFIG_DIR" || { echo "$bad => $OUT"; fail "ambiguous row accepted: $bad"; }
done
ok 'an enabled project or local row without a usable projectPath, or with an unknown scope, fails explicit install closed with no writes'
fresh; scenario ok '[{"id":"gojo@gojo","scope":"project","enabled":true}]'
G hooks install --workspace "$W" > "$R/amb-h.log" 2>&1 && fail 'hooks install proceeded on an ambiguous row'
grep -q 'could not verify' "$R/amb-h.log" && [[ ! -e $SETTINGS ]] && ok 'hooks install fails closed on an ambiguous row too' || { cat "$R/amb-h.log"; fail 'ambiguous hooks'; }
fresh; scenario ok '[{"id":"gojo@gojo","scope":"project","enabled":true}]'
G sync --workspace "$W" --no-plugins --no-mcp > "$R/amb-s.log" 2>&1 || { cat "$R/amb-s.log"; fail 'sync aborted on an ambiguous row'; }
grep -q 'could not verify whether gojo@gojo is enabled' "$R/amb-s.log" && [[ -f $W/.claude/skills/gojo-workspace/SKILL.md && -f $SETTINGS ]] && ok 'sync warns on an ambiguous row and keeps the standalone behaviour' || { cat "$R/amb-s.log"; fail 'ambiguous sync'; }
fresh; scenario ok '[{"id":"gojo@gojo","scope":"project","enabled":true},{"id":"gojo@gojo","scope":"user","enabled":true}]'
G sync --workspace "$W" --no-plugins --no-mcp > "$R/amb-s2.log" 2>&1 || fail 'sync failed'
[[ ! -e $W/.claude/skills/gojo-workspace ]] && ! grep -q 'could not verify' "$R/amb-s2.log" && ok 'an applicable enabled row wins over an ambiguous one, with no warning' || { cat "$R/amb-s2.log"; fail 'applicable beats ambiguous'; }

# ── skipping never rewrites what is already on disk ────────────────────────────
fresh; scenario ok '[]'
G sync --workspace "$W" --no-plugins --no-mcp > /dev/null 2>&1 || fail 'seed sync'
printf 'local edit that must survive\n' >> "$W/.claude/skills/gojo-workspace/SKILL.md"
node -e 'const fs=require("fs");const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f));j.permissions={allow:["Bash(ls:*)"]};j.hooks.PreToolUse.push({matcher:"Bash",hooks:[{type:"command",command:"my-own-hook"}]});fs.writeFileSync(f,JSON.stringify(j,null,2))' "$SETTINGS"
cp "$W/.claude/skills/gojo-workspace/SKILL.md" "$R/skill.before"; cp "$SETTINGS" "$R/settings.before"
scenario ok "$ENABLED_USER"
G sync --workspace "$W" --no-plugins --no-mcp > "$R/keep.log" 2>&1 || { cat "$R/keep.log"; fail 'sync with plugin and existing files'; }
cmp -s "$R/skill.before" "$W/.claude/skills/gojo-workspace/SKILL.md" && cmp -s "$R/settings.before" "$SETTINGS" \
  && ok 'with the plugin enabled, an existing standalone skill and the existing settings (including foreign hooks and permissions) stay byte-identical' || { diff "$R/settings.before" "$SETTINGS"; fail 'existing bytes rewritten'; }
G hooks uninstall --workspace "$W" > /dev/null 2>&1
grep -q 'my-own-hook' "$SETTINGS" && grep -q 'Bash(ls:\*)' "$SETTINGS" && ! grep -q 'hook pre-tool-use' "$SETTINGS" && ok 'uninstall of the stale standalone hooks keeps foreign hooks and permissions' || fail 'uninstall keeps foreign'

# ── safe CLI-error behaviour ───────────────────────────────────────────────────
SECRET_STDERR='boom Authorization: Bearer sk-ant-api03-SECRETSECRETSECRET https://user:hunter2@example.invalid/x?token=abcd1234 '$'\033[31m''red'$'\033[0m'
for mode in exit1 exit1-stdout garbage empty; do
  fresh; scenario "$mode" "$SECRET_STDERR"
  G skills install gojo-workspace --workspace "$W" > "$R/c-$mode.log" 2>&1 && fail "skills install proceeded on a Claude CLI error ($mode)"
  grep -q 'could not verify whether gojo@gojo is enabled' "$R/c-$mode.log" && grep -q 'no files were changed' "$R/c-$mode.log" && tree_empty "$W/.claude" "$CLAUDE_CONFIG_DIR" \
    || { cat "$R/c-$mode.log"; fail "skills install on $mode"; }
  if grep -qE 'sk-ant-api03-SECRET|hunter2|abcd1234|Bearer sk-|'$'\033' "$R/c-$mode.log"; then cat -v "$R/c-$mode.log"; fail "a secret or terminal control leaked in the $mode diagnostic"; fi
  fresh; scenario "$mode" "$SECRET_STDERR"
  G hooks install --workspace "$W" > "$R/c2-$mode.log" 2>&1 && fail "hooks install proceeded on a Claude CLI error ($mode)"
  grep -q 'no files were changed' "$R/c2-$mode.log" && [[ ! -e $SETTINGS ]] || { cat "$R/c2-$mode.log"; fail "hooks install on $mode"; }
  grep -qE 'sk-ant-api03-SECRET|hunter2|abcd1234|'$'\033' "$R/c2-$mode.log" && fail "secret leaked by hooks install on $mode"
done
ok 'an unreadable, failing or empty claude plugin list fails skills install and hooks install closed, changes nothing and leaks no secret'
scenario exit1 "$SECRET_STDERR"; fresh
G skills install gojo-workspace --workspace "$W" > "$R/mask.log" 2>&1; grep -q 'https://\*\*\*:\*\*\*@example.invalid/x?token=\*\*\*' "$R/mask.log" && grep -q 'Authorization: <redacted>' "$R/mask.log" && ok 'diagnostics keep the host and context but mask URL credentials, query tokens and bearer tokens' || { cat -v "$R/mask.log"; fail 'mask style'; }
# each redaction rule must stand on its own: a bare API key with no Bearer prefix, and a Bearer value that is not an sk- key
scenario exit1 'failed with key sk-ant-api03-BAREKEYBAREKEY and header Bearer opaque.jwt.value-1234'; fresh
G skills install gojo-workspace --workspace "$W" > "$R/c-bare.log" 2>&1 && fail 'bare-key CLI error accepted'
! grep -qE 'BAREKEYBAREKEY|opaque\.jwt' "$R/c-bare.log" && grep -q 'could not verify' "$R/c-bare.log" && ok 'a bare sk- key and a non-sk Bearer value are each redacted independently' || { cat "$R/c-bare.log"; fail 'independent redaction'; }
scenario garbage 'not json at all but with a secret sk-ant-api03-LEAKLEAKLEAK'; fresh
G skills install gojo-workspace --workspace "$W" > "$R/c-garb.log" 2>&1 && fail 'garbage accepted'
grep -q 'returned invalid JSON' "$R/c-garb.log" && ! grep -q 'LEAKLEAK' "$R/c-garb.log" && ok 'malformed stdout is reported as invalid JSON without echoing it' || { cat "$R/c-garb.log"; fail 'garbage echo'; }
scenario ok '{"id":"gojo@gojo","enabled":true}'; fresh
G skills install gojo-workspace --workspace "$W" > "$R/c-obj.log" 2>&1 && fail 'a non-array answer was accepted'
grep -q 'did not return an array' "$R/c-obj.log" && ok 'a JSON object instead of an array is an error, not "plugin enabled"' || { cat "$R/c-obj.log"; fail 'object answer'; }
scenario ok 'null'; fresh
G skills install gojo-workspace --workspace "$W" > "$R/c-null.log" 2>&1 && fail 'null accepted'; ok 'a JSON null answer is an error as well'

# sync does not abort on a Claude error: it warns, then keeps the previous (standalone) behaviour
fresh; scenario exit1 "$SECRET_STDERR"
G sync --workspace "$W" --no-plugins --no-mcp > "$R/s2.log" 2>&1 || { cat "$R/s2.log"; fail 'sync aborted on a Claude CLI error'; }
grep -q 'could not verify whether gojo@gojo is enabled' "$R/s2.log" && grep -q 'may duplicate plugin' "$R/s2.log" \
  && [[ -f $W/.claude/skills/gojo-workspace/SKILL.md && -f $SETTINGS ]] && ok 'sync warns that it cannot verify the plugin and keeps standalone skills and hooks' || { cat "$R/s2.log"; fail 'sync on cli error'; }
grep -qE 'sk-ant-api03-SECRET|hunter2|abcd1234|'$'\033' "$R/s2.log" && fail 'secret leaked by sync' || ok 'the sync warning is masked too'

# an absent claude is not an error
fresh
GN sync --workspace "$W" --no-plugins --no-mcp > "$R/s3.log" 2>&1 || { cat "$R/s3.log"; fail 'sync failed without claude'; }
! grep -qi 'could not verify' "$R/s3.log" && [[ -f $W/.claude/skills/gojo-workspace/SKILL.md && -f $SETTINGS ]] && ok 'without a claude executable nothing is detected, nothing warns and everything syncs' || { cat "$R/s3.log"; fail 'no claude sync'; }
fresh; GN skills install gojo-workspace --workspace "$W" > "$R/s4.log" 2>&1 && [[ -f $W/.claude/skills/gojo-workspace/SKILL.md ]] && ok 'skills install works without a claude executable' || { cat "$R/s4.log"; fail 'no claude install'; }
GN hooks install --workspace "$W" > /dev/null 2>&1 && grep -q 'hook pre-tool-use' "$SETTINGS" && ok 'hooks install works without a claude executable' || fail 'no claude hooks'

# Claude is invoked from the workspace and with the caller's own Claude config, never a gojo-made one
fresh; scenario ok '[]'; CLAUDE_CONFIG_DIR="$R/custom-claude" G sync --workspace "$W" --update-lock --no-plugins --no-mcp > "$R/env-sync.log" 2>&1 || { cat "$R/env-sync.log"; fail 'sync for the claude env check'; }
grep -q "^$R/custom-claude|$W\$" "$FAKE_CLAUDE_DIR/env.log" && ok 'claude plugin list runs in the workspace with the caller'"'"'s CLAUDE_CONFIG_DIR' || { cat "$FAKE_CLAUDE_DIR/env.log"; fail 'claude env'; }

echo "PASS: $pass plugin-hooks tests"
