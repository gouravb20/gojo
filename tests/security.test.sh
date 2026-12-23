#!/bin/bash
# Adversarial regression tests for gojo.mjs hardening (audit items N1, N2, N5,
# N7, 6-10, 13-15, 20). Hermetic: temp HOME/state, local Git fixtures, a fake
# gateway engine on a random port. Never touches port 3100 or real secrets.
set -uo pipefail

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-sec.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-sec.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # canonical: macOS TMPDIR lives behind /var -> /private/var
started=''
cleanup() { if [[ -n $started ]]; then GOJO_WORKSPACE="$started" node "$R/bundle/gojo.mjs" mcp down >/dev/null 2>&1; fi; { r_ok && rm -rf "$R"; }; }
trap cleanup EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin" "$R/outside"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_CONFIG_HOME="$R/config"
export PATH="$R/bin:$PATH"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_MCP_GATEWAY GOJO_MCP_PORT GOJO_MCP_SYNC_CLIENTS GOJO_TRUST_PROFILE GOJO_GIT_SSH AGENT_WORKSPACE_GIT_SSH

G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
commit() { git -C "$1" add -A; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }
mode() { python3 -I -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$1"; }
# jset FILE 'python statement on d': edit a JSON file in place
# Atomic like a real editor: write a sibling then rename, so a concurrent
# reader sees the old file or the new one, never a half-written file.
jset() { python3 -I - "$1" "$2" <<'PY'
import json, os, sys
p, stmt = sys.argv[1:]
d = json.load(open(p))
exec(stmt)
tmp = p + '.jset-new'
with open(tmp, 'w') as f:
    json.dump(d, f, indent=2)
os.replace(tmp, p)
PY
}
# mkws NAME: a minimal base-profile workspace with a Git main clone at repos/group/code
mkws() {
  local ws=$R/ws-$1
  mkdir -p "$ws/repos/group"
  cp "$SOURCE/domain.example.json" "$ws/domain.json"
  jset "$ws/domain.json" "d['repositories']['wiki']=[]"
  git -C "$ws" init -qb main
  git init -qb main "$ws/repos/group/code" && printf 'x\n' > "$ws/repos/group/code/f" && commit "$ws/repos/group/code" init
  printf '%s\n' "$ws"
}
expect_fail() { # expect_fail LABEL PATTERN cmd...
  local label=$1 pattern=$2; shift 2
  if "$@" > "$R/out.log" 2>&1; then cat "$R/out.log"; fail "$label (command succeeded)"; fi
  grep -Eq -- "$pattern" "$R/out.log" && ok "$label" || { cat "$R/out.log"; fail "$label (no '$pattern')"; }
}
wait_for_sync_start() { # the writer has read its inputs and is blocked by our holder lock
  local log=$1 i
  for ((i=0; i<200; i++)); do
    grep -q 'syncing domain' "$log" && return 0
    sleep 0.05
  done
  return 1
}
printf '#!/bin/sh\nprintf "%%s\\n" "apm $*" >> "%s/apm.calls"\nexit 0\n' "$R" > "$R/bin/apm"; chmod +x "$R/bin/apm"

# ── N1: plugin names and paths from plugins.json ───────────────────────────
WS=$(mkws plugins); export GOJO_WORKSPACE=$WS
PROF=$WS/.gojo/profiles/plug; mkdir -p "$PROF"
printf '%s\n' '{"schemaVersion":1,"name":"plug","sync":{"plugins":true,"mcp":false}}' > "$PROF/gojo.json"
jset "$WS/domain.json" "d['profile']='plug'"
mkdir -p "$R/home/.claude/skills" && printf 'keep\n' > "$R/home/sentinel"
plugins() { printf '%s\n' "$1" > "$PROF/plugins.json"; }
plugins '{"plugins":[{"name":"../../sentinel","kind":"apm","package":"x#1"}]}'
expect_fail 'N1: plugin name with ../ is rejected before anything is removed' 'must be a simple name' G plugins sync
[[ -f $R/home/sentinel ]] && ok 'N1: file outside the skills dir survives a traversal name' || fail 'sentinel removed'
plugins '{"plugins":[{"name":"p1","kind":"git-subdir","repo":"https://example.invalid/r.git","ref":"main","path":"../../.."}]}'
expect_fail 'N1: plugin path escaping the repository is rejected' 'path must be a relative path inside' G plugins status
plugins '{"plugins":[{"name":"p1","kind":"git-subdir","repo":"https://example.invalid/r.git","ref":"main","sanitize":["../../x"]}]}'
expect_fail 'N1: sanitize entries escaping the plugin are rejected' 'sanitize must list relative paths' G plugins status
plugins '{"plugins":[{"name":"p1","kind":"apm","package":"x#1","aliasOf":"../evil"}]}'
expect_fail 'N1: aliasOf must be a simple skill name' 'aliasOf must be another simple skill name' G plugins status
plugins '{"plugins":[{"name":"p1","kind":"git-subdir","repo":"ext::sh -c touch% /tmp/x","ref":"main"}]}'
expect_fail 'N1: plugin repo using a remote helper is rejected' 'remote helper' G plugins status
plugins '{"plugins":[{"name":"p1","kind":"git-subdir","repo":"https://example.invalid/r.git","ref":"--upload-pack=touch"}]}'
expect_fail 'N1: option-looking plugin ref is rejected' "ref must not start with '-'" G plugins status
# A symlink in the cloned plugin repository must not redirect the copy or the sanitize removals.
PR=$R/plugrepo; mkdir -p "$PR/pkg/.apm/skills/p1"; git -C "$PR" init -qb main
printf -- '---\nname: p1\n---\n' > "$PR/pkg/.apm/skills/p1/SKILL.md"
printf 'victim\n' > "$R/outside/victim"
ln -s "$R/outside" "$PR/escape"; ln -s "$R/outside" "$PR/pkg/lnk"; commit "$PR" plugin
plugins "{\"plugins\":[{\"name\":\"p1\",\"kind\":\"git-subdir\",\"repo\":\"$PR\",\"ref\":\"main\",\"path\":\"escape\"}]}"
expect_fail 'N1: plugin path that is a symlink out of the clone is refused (realpath)' 'resolves outside its repository' G plugins sync
plugins "{\"plugins\":[{\"name\":\"p1\",\"kind\":\"git-subdir\",\"repo\":\"$PR\",\"ref\":\"main\",\"path\":\"pkg\",\"sanitize\":[\"lnk/victim\"]}]}"
expect_fail 'N1: sanitize through a symlinked component is refused' 'symbolic link' G plugins sync
[[ -f $R/outside/victim ]] && ok 'N1: file behind the plugin symlink survives sanitize' || fail 'sanitize removed a file outside the plugin'
unset GOJO_WORKSPACE

# ── N2: materialization never writes through symlinked workspace paths ─────
WS=$(mkws claude); export GOJO_WORKSPACE=$WS
mkdir -p "$WS/.gojo/claude/agents" "$R/globalclaude"
printf '# agent\n' > "$WS/.gojo/claude/agents/a.md"
printf '{"keep":true}\n' > "$R/globalclaude/settings.json"
jset "$WS/domain.json" "d['skills']=[{'source':'local','path':'.gojo/claude','target':'claude'}]"
ln -s "$R/globalclaude" "$WS/.claude"
expect_fail 'N2: a tracked .claude -> global config symlink is refused' 'symbolic link; refusing to write through it' G sync --no-plugins --update-lock
[[ ! -e $R/globalclaude/agents ]] && grep -q keep "$R/globalclaude/settings.json" && ok 'N2: global Claude config untouched' || fail 'global config modified'
rm "$WS/.claude"; mkdir -p "$WS/.claude" "$R/globalskills"
mkdir -p "$WS/.gojo/skills/s1" && printf 'x\n' > "$WS/.gojo/skills/s1/SKILL.md"
jset "$WS/domain.json" "d['skills']=[{'source':'local','path':'.gojo/skills','target':'skills'}]"
ln -s "$R/globalskills" "$WS/.claude/skills"
expect_fail 'N2: a symlinked .claude/skills is refused' 'symbolic link' G sync --no-plugins --update-lock
[[ -z $(ls -A "$R/globalskills") ]] && ok 'N2: nothing written through .claude/skills symlink' || fail 'wrote through symlink'
rm "$WS/.claude/skills"; mkdir -p "$WS/.claude/skills"; ln -s "$R/outside" "$WS/.claude/skills/s1"
expect_fail 'N2: a symlinked destination entry is not replaced or followed' 'symbolic link' G sync --no-plugins --update-lock
[[ -f $R/outside/victim ]] && ok 'N2: target of a symlinked entry survives' || fail 'symlink target damaged'
rm "$WS/.claude/skills/s1"
G sync --no-plugins --update-lock > "$R/ok.log" 2>&1 && [[ -f $WS/.claude/skills/s1/SKILL.md ]] && ok 'N2: real directories still materialize' || { cat "$R/ok.log"; fail 'materialize'; }
mv "$WS/.gitignore" "$R/outside/gitignore-target"; printf 'keep\n' > "$R/outside/gitignore-target"; ln -s "$R/outside/gitignore-target" "$WS/.gitignore"
G sync --no-plugins > "$R/gi.log" 2>&1; grep -q 'is a symbolic link; not editing it' "$R/gi.log" && [[ $(cat "$R/outside/gitignore-target") == keep ]] \
  && ok 'N2: a symlinked .gitignore is not appended through' || { cat "$R/gi.log"; fail 'gitignore written through link'; }
rm "$WS/.gitignore"
# A Git profile whose files link outside the profile must not copy foreign files into the cache.
GPR=$R/gitprofile; mkdir -p "$GPR"; git -C "$GPR" init -qb main
printf '%s\n' '{"schemaVersion":1,"name":"remote"}' > "$GPR/gojo.json"; ln -s "$R/outside/victim" "$GPR/stolen"; commit "$GPR" profile
jset "$WS/domain.json" "d['profile']={'name':'remote','source':'$GPR','ref':'main'}"
G sync --no-plugins --update-lock > "$R/gp.log" 2>&1 || { cat "$R/gp.log"; fail 'git profile sync'; }
[[ -z $(find "$GOJO_CONFIG_HOME/cache/profiles" -name stolen) ]] && grep -q 'links outside the profile' "$R/gp.log" && ok 'N1: Git profile links outside the profile are not copied into the cache' || fail 'profile link copied'
unset GOJO_WORKSPACE

# ── N5: env --export is eval-safe ──────────────────────────────────────────
python3 -I - "$GOJO_SECRETS_FILE" "$R" <<'PY'
import json, sys
f, r = sys.argv[1:]
json.dump({"GOOD": f"it's $(touch {r}/pwned1) `touch {r}/pwned2` \"q\" \\n", f"BAD;touch {r}/pwned3;X": "v", "1BAD": "v"}, open(f, "w"))
PY
G env --export > "$R/export.sh" 2> "$R/export.err"; rc=$?
[[ $rc != 0 ]] && grep -q 'not a valid environment variable name' "$R/export.err" && ok 'N5: invalid variable names are skipped with an error' || fail 'invalid names exported'
GOT=$(bash -c 'eval "$(cat "$1")"; printf "%s" "$GOOD"' _ "$R/export.sh")
WANT=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["GOOD"], end="")' "$GOJO_SECRETS_FILE")
[[ "$GOT" == "$WANT" ]] && ok 'N5: values round-trip exactly through eval (POSIX single quotes)' || fail "value mangled: $GOT"
[[ ! -e $R/pwned1 && ! -e $R/pwned2 && ! -e $R/pwned3 ]] && ok 'N5: eval of the export runs no injected command' || fail 'command injection via env --export'

# ── 6: corrupt files that gojo writes back fail hard ───────────────────────
printf '{broken' > "$GOJO_SECRETS_FILE"
expect_fail '6: corrupt ~/.gojo.json is reported, not treated as empty' 'invalid JSON' G env
printf 'X=1\n' > "$R/import.env"
expect_fail '6: mcp import refuses to overwrite a corrupt credential store' 'invalid JSON' G mcp import --from "$R/import.env"
[[ $(cat "$GOJO_SECRETS_FILE") == '{broken' ]] && ok '6: corrupt credential store left byte-for-byte intact' || fail 'store rewritten'
mkdir -p "$GOJO_CONFIG_HOME"; printf '{bad' > "$GOJO_CONFIG_HOME/settings.json"
expect_fail '6: corrupt settings.json is not replaced' 'invalid JSON' G settings set username someone
[[ $(cat "$GOJO_CONFIG_HOME/settings.json") == '{bad' ]] && ok '6: corrupt settings left intact' || fail 'settings rewritten'
[[ ! -e $GOJO_CONFIG_HOME/settings.json.lock ]] && ok '7: a failed locked update releases its lock' || fail 'lock left after failure'
rm "$GOJO_CONFIG_HOME/settings.json"
WS=$(mkws catalog); export GOJO_WORKSPACE=$WS
mkdir -p "$WS/.gojo/profiles/cat"; printf '%s\n' '{"schemaVersion":1,"name":"cat"}' > "$WS/.gojo/profiles/cat/gojo.json"
printf '{bad' > "$WS/.gojo/profiles/cat/mcp-catalog.json"; jset "$WS/domain.json" "d['profile']='cat'"
expect_fail '6: corrupt catalog is not rewritten by bundle commands' 'invalid JSON' G mcp bundle list
[[ $(cat "$WS/.gojo/profiles/cat/mcp-catalog.json") == '{bad' ]] && ok '6: corrupt catalog left intact' || fail 'catalog rewritten'

# ── 7: atomic 0600 credential writes and locked read-modify-write ──────────
printf '%s\n' '{"servers":{"r":{"url":"https://example.invalid/mcp","requiredEnv":["IMPORTED_TOKEN"]}}}' > "$WS/.gojo/profiles/cat/mcp-catalog.json"
printf '{}\n' > "$GOJO_SECRETS_FILE"; chmod 644 "$GOJO_SECRETS_FILE"
printf 'IMPORTED_TOKEN="value-1"\nUNRELATED=x\n' > "$R/import.env"
G mcp import --from "$R/import.env" > "$R/import.log" 2>&1 || { cat "$R/import.log"; fail 'import'; }
[[ $(mode "$GOJO_SECRETS_FILE") == 0o600 ]] && ok '7: credential store is rewritten at 0600 even if it was wider' || fail "mode $(mode "$GOJO_SECRETS_FILE")"
[[ -z $(find "$R" -maxdepth 1 \( -name '.secrets.json.tmp-*' -o -name 'secrets.json.lock' \)) ]] && ok '7: no temp file or lock left behind' || fail 'leftovers'
grep -q '"IMPORTED_TOKEN": "value-1"' "$GOJO_SECRETS_FILE" && ! grep -q UNRELATED "$GOJO_SECRETS_FILE" && ok '7: import stores only catalog credentials' || fail 'import content'
unset GOJO_WORKSPACE
for i in 1 2 3 4 5 6 7 8; do mkdir -p "$R/reg$i"; printf '%s\n' '{"schemaVersion":1,"profile":"base"}' > "$R/reg$i/domain.json"; done
for i in 1 2 3 4 5 6 7 8; do G workspaces add "w$i" "$R/reg$i" > "$R/reg$i.log" 2>&1 & done; wait
n=$(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["workspaces"]))' "$GOJO_CONFIG_HOME/settings.json")
[[ $n == 8 ]] && ok '7: 8 concurrent registry updates are all kept (settings lock)' || { cat "$GOJO_CONFIG_HOME/settings.json"; for f in "$R"/reg*.log; do echo "== $f"; cat "$f"; done; fail "lost updates: $n/8"; }
mkdir "$GOJO_CONFIG_HOME/settings.json.lock"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({pid: 2147483646, host: require("os").hostname()}))' "$GOJO_CONFIG_HOME/settings.json.lock/owner"
G settings set username stale-ok > "$R/stale.log" 2>&1 && grep -q '"username": "stale-ok"' "$GOJO_CONFIG_HOME/settings.json" && ok '7: a lock left by a dead process is reclaimed' || { cat "$R/stale.log"; fail 'stale lock'; }
mkdir "$GOJO_CONFIG_HOME/settings.json.lock"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({pid: Number(process.argv[2]), host: require("os").hostname()}))' "$GOJO_CONFIG_HOME/settings.json.lock/owner" $$
GOJO_LOCK_TIMEOUT_MS=300 expect_fail '7: a lock held by a live process is waited for, then reported' 'is locked by pid' G settings set username blocked
grep -q '"username": "stale-ok"' "$GOJO_CONFIG_HOME/settings.json" && ok '7: blocked writer changed nothing' || fail 'write under foreign lock'
rm -rf "$GOJO_CONFIG_HOME/settings.json.lock"

# ── 8: skills install backs up a differing install ─────────────────────────
G skills install gojo-setup > /dev/null 2>&1 || fail 'skills install'
printf 'local edit\n' >> "$CLAUDE_CONFIG_DIR/skills/gojo-setup/SKILL.md"
G skills install gojo-setup > "$R/sk.log" 2>&1 || { cat "$R/sk.log"; fail 'reinstall'; }
BK=$(ls -d "$GOJO_STATE_DIR"/backups/skill-gojo-setup-* 2>/dev/null | head -1)
[[ -n $BK ]] && grep -q 'local edit' "$BK/SKILL.md" && ok '8: differing install is backed up before replacement' || fail 'no backup'
cmp -s "$CLAUDE_CONFIG_DIR/skills/gojo-setup/SKILL.md" "$B/skills/gojo-setup/SKILL.md" && ok '8: bundled version installed' || fail 'not replaced'
G skills install gojo-setup > "$R/sk2.log" 2>&1; grep -q 'already up to date' "$R/sk2.log" && [[ $(ls -d "$GOJO_STATE_DIR"/backups/skill-gojo-setup-* | wc -l) -eq 1 ]] && ok '8: identical install is left alone (no new backup)' || fail 'redundant backup'

# ── 9: GOJO_WORKSPACE is never persisted into the install .env ─────────────
WS=$(mkws persist)
G setup -y --no-mcp --workspace "$WS" > "$R/cfg.log" 2>&1 || true
G doctor --workspace "$WS" > /dev/null 2>&1 || true
GOJO_WORKSPACE="$WS" G setup -y --no-mcp > /dev/null 2>&1 || true
! grep -qs '^GOJO_WORKSPACE=' "$B/.env" && ok '9: setup and --workspace never write GOJO_WORKSPACE to .env' || fail '.env persisted GOJO_WORKSPACE'
G settings show --workspace "$WS" 2>&1 | grep -q "(active: $WS)" && ok '9: --workspace is a per-invocation override' || fail '--workspace override'
G settings set workspace "$WS" > /dev/null 2>&1
printf 'GOJO_WORKSPACE=%s\n' "$R/stale-ws" >> "$B/.env"
G settings show > "$R/stale-pin.log" 2>&1
grep -q 'no longer read' "$R/stale-pin.log" && grep -q "(active: $WS)\|active: $WS" "$R/stale-pin.log" && ok '9: a stale .env GOJO_WORKSPACE is reported and ignored; the registry decides' || { cat "$R/stale-pin.log"; fail 'stale pin not ignored'; }
sed -i.bak '/^GOJO_WORKSPACE=/d' "$B/.env"

# ── 13: main-clone guard is a per-subcommand allowlist ─────────────────────
export GOJO_WORKSPACE=$WS
guard_ok() { G worktree guard group code "$@" > "$R/g.log" 2>&1 && ok "13: allows git $*" || { cat "$R/g.log"; fail "13: denied git $*"; }; }
guard_no() { if G worktree guard group code "$@" > "$R/g.log" 2>&1; then fail "13: allowed git $*"; fi; grep -q 'main clone is read-only' "$R/g.log" && ok "13: denies git $*" || { cat "$R/g.log"; fail "13: message for git $*"; }; }
guard_ok status --short
guard_ok log --oneline -5
guard_ok reflog
guard_ok reflog show HEAD
guard_ok worktree list --porcelain
guard_ok fetch origin --prune
guard_no reflog expire --expire=now --all
guard_no reflog delete HEAD@{0}
guard_no log --output=/tmp/gojo-guard-out
guard_no log --outp=/tmp/gojo-guard-out
guard_no diff -o /tmp/gojo-guard-out
guard_no grep -nOvim pattern
guard_no grep --open-files-in-pager=vim pattern
guard_no log -c
guard_no -c core.pager=touch status
guard_no --exec-path=/tmp status
guard_no show --exec-path
guard_no worktree add ../x
guard_no fetch origin --prune --upload-pack=touch
unset GOJO_WORKSPACE

# ── 14: Docker/container mode is gone; host-mode Orca remains ──────────────
# all shipped JavaScript, not only gojo.mjs: code moves into src/ over time
! grep -rEq --include='*.mjs' 'ensureContainerGojo|dockerfileArg|requireDocker|docker-compose|ensureDeb' "$B/gojo.mjs" "$B/src" && ok '14: no Docker/container code remains' || fail 'docker code left'
expect_fail '14: container commands are unknown' 'unknown command' G build
G orca status 2>&1 | grep -q 'orca cli:' && ok '14: host-mode orca status still works' || fail 'orca status'

# ── 15: structural and semantic domain validation ──────────────────────────
WS=$(mkws schema); export GOJO_WORKSPACE=$WS
cp "$WS/domain.json" "$R/domain.good"
reset() { cp "$R/domain.good" "$WS/domain.json"; }
bad() { reset; jset "$WS/domain.json" "$1"; expect_fail "15: $2" "$3" G sync --no-plugins; }
bad "d['surprise']=1" 'unknown top-level property' "unexpected property 'surprise'"
bad "d['repositories']['items']='repos/x'" 'wrong type' '/repositories/items: must be array'
bad "d['skills']=[{'source':'local'}]" 'conditional required (local needs path)' "missing required property 'path'"
bad "d['runtime']={'target':'cloud'}" 'enum' 'must be one of'
bad "d['teamName']='a b'" 'pattern' 'does not match'
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'ext::sh -c touch% $R/pwned'}]" 'ext:: remote helper URL' 'remote helper'
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'https://user:secret@example.invalid/x.git'}]" 'credentials in the URL' 'embed credentials'
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'https://example.invalid/x.git?access_token=SUPERSECRETVALUE'}]" 'credential query parameter' 'query string'
! grep -q SUPERSECRETVALUE "$R/out.log" && ok '15: the credential query value is never echoed' || fail 'query secret echoed'
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'file://user:pw@localhost$R/local.git'}]" 'file URL with credentials' 'is not a valid URL'
! grep -q 'pw@' "$R/out.log" && ok '15: a rejected file URL with userinfo is not echoed' || fail 'file URL echoed'
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'file://example.invalid/tmp/x.git'}]" 'file URL naming a remote host' 'not a remote host'
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'file:///tmp/x.git?token=abc'}]" 'file URL with a query string' 'query string or fragment'
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'--upload-pack=touch'}]" 'option-looking URL' "must not start with '-'"
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'http://example.invalid/x.git'}]" 'plain http transport' 'is not allowed'
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'git@example.invalid:-oProxyCommand=x'}]" 'scp-like path starting with -' "path must not start with '-'"
bad "d['repositories']['items']=[{'path':'repos/group/x','repo':'https://example.invalid/x.git','ref':'--upload-pack=x'}]" 'option-looking ref' "ref must not start with '-'"
bad "d['repositories']['items']=[{'path':'.git/hooks'}]" 'reserved destination .git' 'reserved'
bad "d['repositories']['items']=[{'path':'.claude/agents'}]" 'reserved destination .claude' 'reserved'
bad "d['repositories']['items']=[{'path':'domain.json'}]" 'reserved destination domain.json' 'reserved'
bad "d['repositories']['items']=[{'path':'.worktrees/x'}]" 'repository inside worktrees.root' 'inside worktrees.root'
bad "d['repositories']['root']='.'" 'repositories.root at the workspace root' 'workspace root'
bad "d['repositories']['items']=[{'path':'repos/a'},{'path':'repos/a'}]" 'duplicate repository path' 'declared twice'
[[ ! -e $R/pwned ]] && ok '15: no rejected URL was ever handed to Git' || fail 'git ran a rejected URL'
reset; jset "$WS/domain.json" "d['repositories']['items']=[{'path':'repos/group/local','repo':'$WS/repos/group/code'}]"
G sync --no-plugins --update-lock > "$R/file.log" 2>&1 && grep -q 'local/file repository' "$R/file.log" && ok '15: local repository paths work with a warning' || { cat "$R/file.log"; fail 'local repo'; }

# ── N7: worktree roots ─────────────────────────────────────────────────────
bad "d['worktrees']['root']='$R/abs-worktrees'" 'N7 absolute worktrees.root in shared domain.json' 'domain.local.json'
reset; printf '{"worktrees":{"root":"%s"}}\n' "$R/abs-worktrees" > "$WS/domain.local.json"
G worktree path group code t1 2>&1 | grep -qx "$R/abs-worktrees/group/code/t1" && ok 'N7: absolute worktrees.root is allowed from domain.local.json' || fail 'local absolute root'
rm "$WS/domain.local.json"; ln -s "$R/outside" "$WS/wt-link"
bad "d['worktrees']['root']='wt-link'" 'N7 worktrees.root through a symlink out of the workspace' 'through a symbolic link'
ln -s "$R/outside" "$WS/repo-link"
bad "d['repositories']['root']='repo-link'" 'repositories.root through a symlink out of the workspace' 'through a symbolic link'
reset; rm -f "$WS/wt-link" "$WS/repo-link"

# ── 10: lockFormat + engine.version instead of the engine hash ─────────────
G sync --no-plugins --update-lock > "$R/lock.log" 2>&1 || { cat "$R/lock.log"; fail 'lock write'; }
LOCK=$WS/domain.lock.json
python3 -I - "$LOCK" <<'PY' && ok '10: lock records lockFormat 2 and engine.version, no engine hash' || fail 'lock layout'
import json, sys
d = json.load(open(sys.argv[1]))
assert d['lockFormat'] == 2 and d['engine'] == {'version': d['engine']['version']} and d['engine']['version'], d
PY
python3 -I - "$SOURCE/domain.lock.schema.json" <<'PY' && ok '10: lock schema declares lockFormat and both engine shapes' || fail 'lock schema'
import json, sys
s = json.load(open(sys.argv[1]))
assert s['properties']['lockFormat'] == {'type': 'integer', 'minimum': 1}, s['properties'].get('lockFormat')
e = s['properties']['engine']
assert e['properties']['version']['type'] == 'string' and 'cliSha256' in e['properties'], e
reqs = [set(x.get('required', [])) for x in e.get('anyOf', [])]
assert {'version'} in reqs and {'cliSha256'} in reqs, reqs
PY
python3 -I - "$SOURCE/domain.lock.schema.json" <<'PY' && ok '10: lock schema declares format 2 and accepts both engine forms' || fail 'lock schema'
import json, sys
s = json.load(open(sys.argv[1]))
assert s['properties']['lockFormat'] == {'type': 'integer', 'minimum': 1}
e = s['properties']['engine']
assert e['properties']['version']['type'] == 'string' and 'cliSha256' in e['properties']
required = [set(x.get('required', [])) for x in e['anyOf']]
assert {'version'} in required and {'cliSha256'} in required
PY
jset "$LOCK" "d['engine']['version']='0.0.1'"
G sync --no-plugins > "$R/v.log" 2>&1 && grep -q 'written by gojo 0.0.1' "$R/v.log" && ok '10: a different engine version only warns' || { cat "$R/v.log"; fail 'engine version'; }
G sync --no-plugins --frozen > "$R/fz.log" 2>&1 && ok '10: sync --frozen ignores the engine version' || { cat "$R/fz.log"; fail 'frozen engine'; }
jset "$LOCK" "d.pop('lockFormat'); d['engine']={'cliSha256':'0'*64}"
G sync --no-plugins > "$R/old.log" 2>&1 && grep -q 'lockFormat 1' "$R/old.log" && ok '10: a format-1 lock (engine.cliSha256) is read without failing' || { cat "$R/old.log"; fail 'old lock'; }
jset "$LOCK" "d['lockFormat']=99"
expect_fail '10: a newer lockFormat fails with an upgrade hint' 'upgrade gojo' G sync --no-plugins
jset "$LOCK" "d['lockFormat']=2; d['engine']={'version':'0.0.1'}"
jset "$WS/domain.json" "d['context']={'source':'notes'}"
expect_fail '10: sync --frozen stays strict on content hashes' 'domain.json changed' G sync --no-plugins --frozen
unset GOJO_WORKSPACE

# ── 15b: existing clone origins are verified, never rewritten ──────────────
WS=$(mkws origin); export GOJO_WORKSPACE=$WS
CODE=$WS/repos/group/code
jset "$WS/domain.json" "d['repositories']['items']=[{'path':'repos/group/code','repo':'https://git.example.invalid/group/code.git'}]"
git -C "$CODE" remote add origin https://git.example.invalid/group/code.git
G sync --no-plugins --update-lock > "$R/origin-ok.log" 2>&1 || { cat "$R/origin-ok.log"; fail 'matching origin sync'; }
G doctor > "$R/doc.log" 2>&1 && ! grep -Eq 'FAIL.*(origin|repos/group/code)' "$R/doc.log" \
  && ok '15b: a clone whose origin matches domain.json passes doctor' || { cat "$R/doc.log"; fail 'matching origin doctor'; }
G sync --no-plugins --no-mcp --frozen > "$R/fz-ok.log" 2>&1 && ok '15b: frozen sync accepts a clone whose origin matches' || { cat "$R/fz-ok.log"; fail 'frozen matching origin'; }
# Domain-lock critical section: a lock written while this sync was computing
# must not be overwritten by the stale writer.
LOCK=$WS/domain.lock.json
cp "$LOCK" "$R/lock.concurrent"; jset "$R/lock.concurrent" "d['note']='concurrent writer'"
mkdir "$LOCK.lock"; printf '{"pid":%s,"host":"%s"}' "$$" "$(hostname)" > "$LOCK.lock/owner"
( GOJO_LOCK_TIMEOUT_MS=20000 G sync --no-plugins --no-mcp --update-lock > "$R/stale.log" 2>&1; echo $? > "$R/stale.rc" ) &
stale_pid=$!
wait_for_sync_start "$R/stale.log" || { kill "$stale_pid" 2>/dev/null; wait "$stale_pid" 2>/dev/null; rm -rf "$LOCK.lock"; fail 'stale writer did not start'; }
cp "$R/lock.concurrent" "$LOCK"
rm -rf "$LOCK.lock"
wait "$stale_pid"
[[ $(cat "$R/stale.rc") -ne 0 ]] && grep -q 'domain.lock.json changed while this sync was running' "$R/stale.log" \
  && grep -q 'concurrent writer' "$LOCK" \
  && ok '7: a concurrent domain.lock write is not overwritten by a stale writer' || { cat "$R/stale.log"; fail 'stale lock write'; }
# Same for domain.json: changing it mid-sync makes the would-be lock stale.
cp "$WS/domain.json" "$R/domain.concurrent.json"
mkdir "$LOCK.lock"; printf '{"pid":%s,"host":"%s"}' "$$" "$(hostname)" > "$LOCK.lock/owner"
( GOJO_LOCK_TIMEOUT_MS=20000 G sync --no-plugins --no-mcp --update-lock > "$R/stale2.log" 2>&1; echo $? > "$R/stale2.rc" ) &
stale_pid=$!
wait_for_sync_start "$R/stale2.log" || { kill "$stale_pid" 2>/dev/null; wait "$stale_pid" 2>/dev/null; rm -rf "$LOCK.lock"; fail 'second stale writer did not start'; }
jset "$WS/domain.json" "d['teamName']='changed-mid-sync'"
rm -rf "$LOCK.lock"
wait "$stale_pid"
[[ $(cat "$R/stale2.rc") -ne 0 ]] && grep -q 'domain.json changed while this sync was running' "$R/stale2.log" \
  && ok '7: a domain.json change during sync is not locked from the stale read' || { cat "$R/stale2.log"; fail 'stale domain write'; }
cp "$R/domain.concurrent.json" "$WS/domain.json"
G sync --no-plugins --no-mcp --update-lock > "$R/stale3.log" 2>&1 || { cat "$R/stale3.log"; fail 'post-stale resync'; }
git -C "$CODE" remote set-url origin 'https://user:topsecret@git.example.invalid/other/code.git'
expect_fail '15b: sync --update-lock refuses to lock a clone from another origin' 'cannot lock repos/group/code: origin' G sync --no-plugins --update-lock
G sync --no-plugins > "$R/origin-sync.log" 2>&1; grep -q 'repos/group/code: origin .* does not match domain.json' "$R/origin-sync.log" \
  && ! grep -q topsecret "$R/origin-sync.log" && ok '15b: sync warns on a mismatched origin with the credential masked' || { cat "$R/origin-sync.log"; fail 'origin warning'; }
[[ $(git -C "$CODE" config --get remote.origin.url) == *'other/code.git'* ]] && ok '15b: a mismatched origin is never rewritten' || fail 'remote rewritten'
G doctor > "$R/doc2.log" 2>&1; rc=$?
[[ $rc -ne 0 ]] && grep -Eq 'FAIL .*repos/group/code: origin' "$R/doc2.log" && ! grep -q topsecret "$R/doc2.log" \
  && ok '15b: doctor fails on a mismatched origin with the credential masked' || { cat "$R/doc2.log"; fail 'origin doctor'; }
expect_fail '15b: frozen sync fails closed on a clone from another origin' 'repos/group/code: origin .* does not match' G sync --no-plugins --no-mcp --frozen
git -C "$CODE" remote remove origin
G sync --no-plugins --update-lock > "$R/no-origin.log" 2>&1 && ok '15b: a clone without an origin can still be locked' || { cat "$R/no-origin.log"; fail 'no-origin lock'; }
G doctor > "$R/doc3.log" 2>&1 && grep -q 'ok   repos/group/code: no origin remote to verify' "$R/doc3.log" \
  && ok '15b: a missing origin is informational, not a failure' || { cat "$R/doc3.log"; fail 'no-origin doctor'; }

# ── 15c: publish output never prints credentials from an existing origin ───
WS=$(mkws publish); export GOJO_WORKSPACE=$WS
jset "$WS/domain.json" "d['repositories']['items']=[{'path':'repos/group/code','repo':'https://git.example.invalid/group/code.git'}]"
G sync --no-plugins --update-lock > "$R/pub-sync.log" 2>&1 || { cat "$R/pub-sync.log"; fail 'publish fixture sync'; }
git -C "$WS" remote add origin 'https://user:PUBLISHSECRET@git.example.invalid/old/ws.git'
G publish --origin 'git@git.example.invalid:team/ws.git' > "$R/pub.log" 2>&1; rc=$?
[[ $rc -ne 0 ]] && grep -q 'BLOCKING' "$R/pub.log" && grep -Fq '***@git.example.invalid/old/ws.git' "$R/pub.log" && ! grep -q PUBLISHSECRET "$R/pub.log" \
  && ok '15c: a blocked publish plan masks the existing origin credentials (text)' || { cat "$R/pub.log"; fail 'publish text leak'; }
G publish --origin 'git@git.example.invalid:team/ws.git' --json > "$R/pub.json" 2> "$R/pub.err"; rc=$?
[[ $rc -eq 1 ]] && node -e 'const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (p.ok !== false || !p.blocking.some(s => s.includes("origin already points"))) process.exit(1)' "$R/pub.json" \
  && grep -Fq '***@git.example.invalid/old/ws.git' "$R/pub.json" && ! grep -q PUBLISHSECRET "$R/pub.json" "$R/pub.err" \
  && ok '15c: a blocked publish plan masks the existing origin credentials (--json)' || { cat "$R/pub.json" "$R/pub.err"; fail 'publish json leak'; }

# ── 20: gateway launch contract (fake engine, random port) ─────────────────
FAKE_TEMPLATE=$R/fake-engine.py
cat > "$FAKE_TEMPLATE" <<'PY'
import hashlib, http.server, json, os, sys, threading, urllib.request
FLAGS = ["--routes", "--no-env-file"]  # FLAGS-LINE
argv = sys.argv[1:]
def opt(name):
    return argv[argv.index(name) + 1] if name in argv else ""
def multi(name):
    out, on = [], False
    for a in argv:
        if a == name: on = True; continue
        if on and a.startswith("--"): on = False
        if on: out.append(a)
    return out
routes = multi('--routes')  # single-quoted on purpose: only the flags line above advertises support
cats = [argv[i + 1] for i, a in enumerate(argv) if a == "--catalog"]
names = sorted({n for c in cats for n in json.load(open(c)).get("servers", {})})
if routes: names = [n for n in names if n in routes]
fp = hashlib.sha256(json.dumps(names).encode()).hexdigest()
port = int(opt("--port") or 0)
dump = os.environ.get("GOJO_MCP_TEST_DUMP")
# 0.39.0: only an engine advertising the flag (the FLAGS list) reports a profile in its health
served_profile = opt('--profile-name') if '--profile-name' in globals().get('FLAGS', []) else None
if "--client-workspace" in argv:
    if dump: open(dump + ".clients", "a").write(json.dumps(argv) + "\n")
    sys.exit(0)
if "--status" in argv:
    try: urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=2); print("running")
    except Exception: print("stopped")
    sys.exit(0)
if "--describe" in argv:
    if dump: open(dump + ".describe", "a").write(json.dumps(argv) + "\n")
    if os.environ.get("GOJO_MCP_TEST_DESCRIBE"):
        sys.stdout.write(open(os.environ["GOJO_MCP_TEST_DESCRIBE"]).read()); sys.exit(0)
    print(json.dumps({"fingerprint": fp, "routes": names, "unavailable": {}, "bundles": {}})); sys.exit(0)
if "--serve" in argv:
    json.dump({"argv": argv, "env": dict(os.environ)}, open(os.environ["GOJO_MCP_TEST_DUMP"], "w"))
    me = hashlib.sha256(open(__file__, "rb").read()).hexdigest()
    # Engine control-file contract: 0600 token beside the installed engine,
    # 0600 JSON pidfile {pid, started, token}; /__shutdown needs the bearer token.
    import secrets, time
    tok_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "token")
    if not os.path.exists(tok_path):
        fd = os.open(tok_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600); os.write(fd, (secrets.token_urlsafe(32) + "\n").encode()); os.close(fd)
    token = open(tok_path).read().strip()
    pid_path = os.path.join(opt("--log-dir"), "custom-mcps.pid")
    fd = os.open(pid_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, json.dumps({"pid": os.getpid(), "started": time.time(), "token": token}).encode()); os.close(fd)
    shut_log = os.environ["GOJO_MCP_TEST_DUMP"] + ".shutdown"
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def _send(self, obj):
            body = json.dumps(obj).encode(); self.send_response(200)
            self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(body)))
            self.end_headers(); self.wfile.write(body)
        def do_GET(self):
            doc = {"engine": "gojo-mcp", "fingerprint": fp, "engine_sha256": me, "servers": names, "unavailable": {}}
            if '--profile-name' in globals().get('FLAGS', []): doc["profile"] = served_profile or None
            self._send(doc)
        def do_POST(self):
            authorized = self.headers.get("Authorization") == f"Bearer {token}" and not os.environ.get("GOJO_MCP_TEST_REFUSE")
            open(shut_log, "a").write("authorized\n" if authorized else "refused\n")
            if not authorized:
                self.send_response(401); self.send_header("Content-Length", "0"); self.end_headers(); return
            self._send({}); threading.Thread(target=srv.shutdown).start()
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), H)
    srv.serve_forever(); sys.exit(0)
sys.exit(2)
PY
WS=$(mkws gateway); export GOJO_WORKSPACE=$WS
GP=$WS/.gojo/profiles/gw; mkdir -p "$GP"
printf '%s\n' '{"schemaVersion":1,"name":"gw","features":{"mcpGateway":true}}' > "$GP/gojo.json"
cat > "$GP/mcp-catalog.json" <<'JSON'
{"servers":{
 "sel":{"url":"https://example.invalid/sel","requiredEnv":["SEL_TOKEN"],"headers":{"X-Ref":"${REF_TOKEN}"}},
 "other":{"url":"https://example.invalid/other","requiredEnv":["OTHER_TOKEN"]}}}
JSON
jset "$WS/domain.json" "d['profile']='gw'; d['mcp']={'enabled':False,'servers':['sel']}"
printf '%s\n' '{"SEL_TOKEN":"sel-marker","REF_TOKEN":"ref-marker","OTHER_TOKEN":"other-marker","UNRELATED":"unrelated-marker"}' > "$GOJO_SECRETS_FILE"
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
[[ $GOJO_MCP_PORT != 3100 ]] || fail 'refusing to test on port 3100'
export GOJO_MCP_GATEWAY="http://127.0.0.1:$GOJO_MCP_PORT" GOJO_MCP_SYNC_CLIENTS=0 GOJO_MCP_TEST_DUMP=$R/dump.json
fake_engine() { # fake_engine VARIANT: 'new' (supports --routes/--no-env-file), 'profile' (also --profile-name, 0.39),
                # 'profiledir' (also --profile-dir) or 'legacy'
  case $1 in
    new) cp "$FAKE_TEMPLATE" "$B/mcp/engine.py" ;;
    profile) sed 's/^FLAGS = \["--routes", "--no-env-file"\]/FLAGS = ["--routes", "--no-env-file", "--profile-name"]/' "$FAKE_TEMPLATE" > "$B/mcp/engine.py"
             grep -q '"--profile-name"\]  # FLAGS-LINE' "$B/mcp/engine.py" || fail 'profile fake engine' ;;
    profiledir) sed 's/^FLAGS = \["--routes", "--no-env-file"\]/FLAGS = ["--routes", "--no-env-file", "--profile-name", "--profile-dir"]/' "$FAKE_TEMPLATE" > "$B/mcp/engine.py"
             grep -q '"--profile-dir"\]  # FLAGS-LINE' "$B/mcp/engine.py" || fail 'profiledir fake engine' ;;
    *) grep -v 'FLAGS-LINE' "$FAKE_TEMPLATE" > "$B/mcp/engine.py" ;;
  esac
}
run_gateway() { # run_gateway VARIANT (see fake_engine)
  fake_engine "$1"
  rm -f "$GOJO_MCP_TEST_DUMP"; mkdir -p "$GOJO_STATE_DIR/mcp"; printf 'STALE_SECRET="old"\n' > "$GOJO_STATE_DIR/mcp/.env"
  started=$WS
  # These fixtures are created by this suite, so record trust for them
  # explicitly; the fail-closed path is covered in tests/trust-cli.test.sh.
  G trust --workspace "$WS" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; fail "gojo trust"; }
  CALLER_SECRET=caller-marker AWS_SECRET_ACCESS_KEY=aws-marker G mcp up > "$R/up.log" 2>&1 || { cat "$R/up.log"; fail "mcp up ($1)"; }
}
run_gateway new
python3 -I - "$GOJO_MCP_TEST_DUMP" <<'PY' && ok '20: gateway env = OS basics + the selected routes'"'"' credentials only' || fail 'gateway environment'
import json, sys
d = json.load(open(sys.argv[1])); env = d['env']
assert env.get('SEL_TOKEN') == 'sel-marker', 'requiredEnv of selected route missing'
assert env.get('REF_TOKEN') == 'ref-marker', '${VAR} referenced by selected route missing'
for k in ('OTHER_TOKEN', 'UNRELATED', 'CALLER_SECRET', 'AWS_SECRET_ACCESS_KEY'):
    assert k not in env, f'{k} leaked into the gateway env'
assert 'PATH' in env and 'HOME' in env
PY
python3 -I - "$GOJO_MCP_TEST_DUMP" <<'PY' && ok '20: gateway launched with --routes <needed servers> and --no-env-file' || fail 'gateway argv'
import json, sys
a = json.load(open(sys.argv[1]))['argv']
i = a.index('--routes'); assert a[i + 1] == 'sel' and (i + 2 == len(a) or a[i + 2].startswith('--')), a
assert '--no-env-file' in a, a
PY
[[ ! -e $GOJO_STATE_DIR/mcp/.env ]] && ok '20: no second credential copy (legacy gateway .env deleted)' || fail '.env still present'
! grep -rqs -- 'sel-marker' "$GOJO_STATE_DIR" && ok '20: no credential value persisted anywhere under gojo state' || fail 'credential persisted in state'
[[ $(mode "$GOJO_STATE_DIR/mcp/logs/custom-mcps.log") == 0o600 ]] && ok '20: gateway log is created 0600' || fail "log mode $(mode "$GOJO_STATE_DIR/mcp/logs/custom-mcps.log")"
G mcp down > "$R/down.log" 2>&1 || { cat "$R/down.log"; fail 'mcp down'; }
started=''
[[ $(cat "$GOJO_MCP_TEST_DUMP.shutdown") == authorized ]] && ! grep -q 'stopping unmanaged' "$R/down.log" \
  && ok '20: mcp down shuts down gracefully with the bearer token' || { cat "$R/down.log" "$GOJO_MCP_TEST_DUMP.shutdown"; fail 'graceful token shutdown'; }
! grep -rq "$(cat "$GOJO_STATE_DIR/gateway/token")" "$R/down.log" "$R/up.log" && ok '20: the gateway token is never printed' || fail 'token printed'
[[ ! -e $GOJO_STATE_DIR/mcp/credentials.state ]] && ok '20: mcp down removes gateway credential state' || fail 'credential state left'
# A gateway that refuses shutdown is stopped through the token-verified JSON pidfile.
rm -f "$GOJO_MCP_TEST_DUMP.shutdown"
export GOJO_MCP_TEST_REFUSE=1; run_gateway new; unset GOJO_MCP_TEST_REFUSE
G mcp down > "$R/down.log" 2>&1 && grep -q 'stopping unmanaged gateway pid' "$R/down.log" && grep -q refused "$GOJO_MCP_TEST_DUMP.shutdown" \
  && ok '20: refused shutdown falls back to the verified gateway pid' || { cat "$R/down.log"; fail 'pid fallback'; }
started=''
# A pidfile whose token does not match is never trusted: an innocent process it names survives.
run_gateway new
sleep 300 & INNOCENT=$!
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({pid:Number(process.argv[2]),started:0,token:"forged"}),{mode:0o600})' "$GOJO_STATE_DIR/mcp/logs/custom-mcps.pid" $INNOCENT
GOJO_MCP_TEST_REFUSE=1 true
G mcp down > "$R/down.log" 2>&1; kill -0 $INNOCENT 2>/dev/null && ok '20: a forged pidfile never gets an unrelated process killed' || fail 'innocent process killed'
kill $INNOCENT 2>/dev/null; wait $INNOCENT 2>/dev/null
started=''
# 0.39.0: the profile reaches --describe, --serve and the client sync only when the engine advertises
# "--profile-name"; the engines above never got it.
! grep -qs -- '--profile-name' "$GOJO_MCP_TEST_DUMP" "$GOJO_MCP_TEST_DUMP.describe" && ok '20: an engine without "--profile-name" never gets the flag' || fail 'flag passed to an older engine'
rm -f "$GOJO_MCP_TEST_DUMP.describe" "$GOJO_MCP_TEST_DUMP.clients"
run_gateway profile
GOJO_MCP_SYNC_CLIENTS=1 G mcp clients > "$R/pclients.log" 2>&1 || { cat "$R/pclients.log"; fail 'mcp clients (profile engine)'; }
python3 -I - "$GOJO_MCP_TEST_DUMP" <<'PY' && ok '20: with "--profile-name" the profile is in --describe, --serve and client sync alike' || fail 'profile argv'
import json, sys
def prof(argv):
    return argv[argv.index('--profile-name') + 1] if '--profile-name' in argv else None
serve = json.load(open(sys.argv[1]))['argv']
assert prof(serve) == 'gw', serve
described = [json.loads(line) for line in open(sys.argv[1] + '.describe')]
assert described and all(prof(a) == 'gw' for a in described), described
synced = [json.loads(line) for line in open(sys.argv[1] + '.clients')]
assert synced and prof(synced[-1]) == 'gw', synced
PY
! grep -q 'predates profile URLs' "$R/pclients.log" && ok '20: a running 0.39 gateway (health with profile) gets no fallback note' || { cat "$R/pclients.log"; fail 'fallback with a 0.39 gateway'; }
! grep -qs -- '--profile-dir' "$GOJO_MCP_TEST_DUMP" "$GOJO_MCP_TEST_DUMP.describe" "$GOJO_MCP_TEST_DUMP.clients" \
  && ok '20: an engine without "--profile-dir" never gets that flag' || fail '--profile-dir passed to an engine without it'
G mcp down > "$R/down.log" 2>&1 || { cat "$R/down.log"; fail 'mcp down (profile)'; }
started=''
# --profile-dir (the resolved profile directory) goes with --profile-name to --serve and --describe
# alike (so a second mcp up does not restart), never to the client sync.
rm -f "$GOJO_MCP_TEST_DUMP.describe" "$GOJO_MCP_TEST_DUMP.clients"
run_gateway profiledir
GOJO_MCP_SYNC_CLIENTS=1 G mcp clients > "$R/pdclients.log" 2>&1 || { cat "$R/pdclients.log"; fail 'mcp clients (profiledir engine)'; }
python3 -I - "$GOJO_MCP_TEST_DUMP" "$(cd "$GP" && pwd -P)" <<'PY' && ok '20: with "--profile-dir" the profile directory is in --describe and --serve, not the client sync' || fail 'profile-dir argv'
import json, os, sys
def val(argv, flag):
    return argv[argv.index(flag) + 1] if flag in argv else None
want = sys.argv[2]
serve = json.load(open(sys.argv[1]))['argv']
assert val(serve, '--profile-name') == 'gw' and os.path.realpath(val(serve, '--profile-dir') or '/nonexistent') == want, serve
described = [json.loads(line) for line in open(sys.argv[1] + '.describe')]
assert described and all(val(a, '--profile-name') == 'gw' and val(a, '--profile-dir') == val(serve, '--profile-dir')
                         for a in described), described
synced = [json.loads(line) for line in open(sys.argv[1] + '.clients')]
assert synced and val(synced[-1], '--profile-name') == 'gw' and '--profile-dir' not in synced[-1], synced
PY
# (that a second mcp up then keeps the gateway is checked with the real engine in mcp-profiles.test.sh)
G mcp down > "$R/down.log" 2>&1 || { cat "$R/down.log"; fail 'mcp down (profiledir)'; }
started=''
# A pre-0.39 gateway still running (health without "profile") after the engine was upgraded:
# the client sync writes /mcp/<name> (no --profile-name) so clients keep working, and says why.
run_gateway new
fake_engine profile
rm -f "$GOJO_MCP_TEST_DUMP.clients"
GOJO_MCP_SYNC_CLIENTS=1 G mcp clients > "$R/fallback.log" 2>&1 || { cat "$R/fallback.log"; fail 'mcp clients (fallback)'; }
python3 -I - "$GOJO_MCP_TEST_DUMP.clients" <<'PY' && grep -Fq 'the running gateway predates profile URLs; clients keep /mcp/<name> until gojo mcp up restarts it' "$R/fallback.log" \
  && ok '20: while a pre-0.39 gateway runs, the client sync keeps /mcp/<name> and says so' || { cat "$R/fallback.log"; fail 'pre-0.39 fallback'; }
import json, sys
synced = [json.loads(line) for line in open(sys.argv[1])]
assert synced and '--profile-name' not in synced[-1], synced
PY
fake_engine new
G mcp down > "$R/down.log" 2>&1 || { cat "$R/down.log"; fail 'mcp down (fallback)'; }
started=''
run_gateway legacy
F=$GOJO_STATE_DIR/mcp/.env
[[ $(mode "$F") == 0o600 ]] && grep -q '^SEL_TOKEN=' "$F" && grep -q '^REF_TOKEN=' "$F" && ! grep -Eq 'OTHER_TOKEN|UNRELATED|STALE_SECRET' "$F" \
  && ok '20: legacy engine: .env rewritten at 0600 with only the active set' || { cat "$F"; fail 'legacy .env'; }
G mcp down > "$R/down.log" 2>&1 || { cat "$R/down.log"; fail 'mcp down (legacy)'; }
started=''
[[ ! -e $F ]] && ok '20: legacy engine: mcp down deletes the .env' || fail 'legacy .env kept'
jset "$WS/domain.json" "d['mcp']['servers']=[]"
rm -f "$GOJO_MCP_TEST_DUMP"
G mcp up > "$R/none.log" 2>&1 && grep -q 'selects no MCP servers' "$R/none.log" && [[ ! -e $GOJO_MCP_TEST_DUMP ]] \
  && ok '20: nothing selected never falls back to serving every route' || { cat "$R/none.log"; fail 'empty selection'; }
cp "$SOURCE/mcp/engine.py" "$B/mcp/engine.py"
unset GOJO_WORKSPACE GOJO_MCP_PORT GOJO_MCP_GATEWAY GOJO_MCP_SYNC_CLIENTS

# ── 21: bundle list fails closed on integrity, stays 0 for the environment ─
cp "$FAKE_TEMPLATE" "$B/mcp/engine.py"
WS=$(mkws bundles); export GOJO_WORKSPACE=$WS
BP=$WS/.gojo/profiles/b; mkdir -p "$BP"
printf '%s\n' '{"schemaVersion":1,"name":"b","features":{"mcpGateway":true}}' > "$BP/gojo.json"
cat > "$BP/mcp-catalog.json" <<'JSON'
{"servers":{
 "good":{"mcpb":"./bundles/good.mcpb","sha256":"aaaa"},
 "plat":{"mcpb":"./bundles/plat.mcpb","sha256":"bbbb"},
 "cred":{"mcpb":"./bundles/cred.mcpb","sha256":"cccc"}}}
JSON
jset "$WS/domain.json" "d['profile']='b'; d['mcp']={'enabled':False,'servers':[]}"
describe_payload() { cat > "$R/describe.json"; }
describe_payload <<'JSON'
{"fingerprint":"fp","routes":["good"],"unavailable":{
 "plat":"bundle supports linux, not darwin",
 "cred":"required user_config 'app_key' has no value (set APP_KEY)"},
 "bundles":{
 "good":{"name":"good","version":"1.0.0","type":"node","sha256":"aaaa"},
 "plat":{"name":"plat","version":"1.0.0","type":"node","sha256":"bbbb"},
 "cred":{"name":"cred","version":"1.0.0","type":"node","sha256":"cccc"}}}
JSON
GOJO_MCP_TEST_DESCRIBE=$R/describe.json G mcp bundle list > "$R/bl-env.log" 2>&1; rc=$?
[[ $rc -eq 0 ]] && grep -q 'unavailable: bundle supports linux, not darwin' "$R/bl-env.log" && grep -q "required user_config 'app_key' has no value" "$R/bl-env.log" \
  && ok '21: platform and missing-credential unavailability stay exit 0' || { cat "$R/bl-env.log"; fail 'environmental unavailability'; }
# An unreadable pinned bundle: the engine raises before recording metadata, and
# the message carries no keyword the old heuristic matched.
describe_payload <<'JSON'
{"fingerprint":"fp","routes":[],"unavailable":{
 "good":"[Errno 13] Permission denied: '/tmp/x/bundles/good.mcpb'"},"bundles":{}}
JSON
GOJO_MCP_TEST_DESCRIBE=$R/describe.json G mcp bundle list > "$R/bl-io.log" 2> "$R/bl-io.err"; rc=$?
[[ $rc -ne 0 ]] && grep -q 'bundle integrity check failed for good' "$R/bl-io.err" \
  && ok '21: an unreadable pinned bundle exits 1 (structured, not message text)' || { cat "$R/bl-io.log" "$R/bl-io.err"; fail 'unreadable bundle'; }
# Older engines report no bundles map: the phrase heuristic still classifies.
describe_payload <<'JSON'
{"fingerprint":"fp","routes":[],"unavailable":{"good":"good.mcpb has sha256 deadbeef, the catalog pins cafe"}}
JSON
GOJO_MCP_TEST_DESCRIBE=$R/describe.json G mcp bundle list > /dev/null 2> "$R/bl-old.err"; rc=$?
[[ $rc -ne 0 ]] && grep -q 'bundle integrity check failed for good' "$R/bl-old.err" \
  && ok '21: legacy engine without bundles map still fails a SHA mismatch' || { cat "$R/bl-old.err"; fail 'legacy integrity'; }
describe_payload <<'JSON'
{"fingerprint":"fp","routes":[],"unavailable":{"plat":"bundle supports linux, not darwin"}}
JSON
GOJO_MCP_TEST_DESCRIBE=$R/describe.json G mcp bundle list > "$R/bl-old2.log" 2>&1 \
  && ok '21: legacy engine without bundles map keeps platform unavailability at 0' || { cat "$R/bl-old2.log"; fail 'legacy platform'; }
unset GOJO_WORKSPACE

# ── 22: per-machine MCP selection (domain.local.json mcp.servers) ──────────
WS=$(mkws mcpuse); export GOJO_WORKSPACE=$WS
UP=$WS/.gojo/profiles/gw2; mkdir -p "$UP"
printf '%s\n' '{"schemaVersion":1,"name":"gw2","features":{"mcpGateway":true}}' > "$UP/gojo.json"
cat > "$UP/mcp-catalog.json" <<'JSON'
{"servers":{
 "alpha":{"url":"https://example.invalid/alpha","requiredEnv":["ALPHA_TOKEN"]},
 "beta":{"url":"https://example.invalid/beta"},
 "gamma":{"url":"https://example.invalid/gamma"}}}
JSON
jset "$WS/domain.json" "d['profile']='gw2'; d['mcp']={'enabled':False,'servers':['alpha','beta']}"
mkdir -p "$R/mcpuse-worktrees"
printf '{"worktrees":{"root":"%s"}}\n' "$R/mcpuse-worktrees" > "$WS/domain.local.json"
G mcp use alpha > "$R/use1.log" 2>&1 || { cat "$R/use1.log"; fail 'mcp use alpha'; }
python3 -I - "$WS/domain.local.json" <<'PY' && ok '22: mcp use writes only mcp.servers and keeps other local keys' || fail 'local merge'
import json, sys
d = json.load(open(sys.argv[1]))
assert d['mcp']['servers'] == ['alpha'], d
assert d['worktrees']['root'].endswith('mcpuse-worktrees'), d
PY
grep -q 'missing credentials for alpha: ALPHA_TOKEN (run gojo add-mcp alpha)' "$R/use1.log" \
  && ok '22: the selection report names missing credentials per route' || { cat "$R/use1.log"; fail 'missing credential hint'; }
G mcps > "$R/use-mcps.log" 2>&1 && grep -q '1 needed by this workspace' "$R/use-mcps.log" \
  && ok '22: a local mcp.servers subset is the effective selection' || { cat "$R/use-mcps.log"; fail 'effective selection'; }
G mcp use --none > "$R/use-none.log" 2>&1 || { cat "$R/use-none.log"; fail 'mcp use --none'; }
G mcps > "$R/use-none-mcps.log" 2>&1 && grep -q '0 needed by this workspace' "$R/use-none-mcps.log" \
  && ok '22: --none selects no routes for this machine' || { cat "$R/use-none-mcps.log"; fail 'none selection'; }
G mcp use --declared > "$R/use-all.log" 2>&1 || { cat "$R/use-all.log"; fail 'mcp use --declared'; }
G mcps > "$R/use-all-mcps.log" 2>&1 && grep -q '2 needed by this workspace' "$R/use-all-mcps.log" \
  && ok '22: --declared selects the shared declared set' || { cat "$R/use-all-mcps.log"; fail 'all selection'; }
G mcp use gamma > "$R/use-gamma.log" 2>&1 || { cat "$R/use-gamma.log"; fail 'mcp use gamma'; }
python3 -I - "$WS/domain.local.json" <<'PY' && ok '22: an explicit name may be any catalog route, not only declared ones' || fail 'explicit route'
import json, sys
d = json.load(open(sys.argv[1]))
assert d['mcp']['servers'] == ['gamma'], d
PY
G mcp use --reset > "$R/use-reset.log" 2>&1 || { cat "$R/use-reset.log"; fail 'mcp use --reset'; }
python3 -I - "$WS/domain.local.json" <<'PY' && ok '22: --reset removes the override and leaves other local keys' || fail 'reset'
import json, sys
d = json.load(open(sys.argv[1]))
assert 'mcp' not in d and d['worktrees']['root'].endswith('mcpuse-worktrees'), d
PY
G mcps > "$R/use-reset-mcps.log" 2>&1 && grep -q '2 needed by this workspace' "$R/use-reset-mcps.log" \
  && ok '22: --reset falls back to the shared domain.json selection' || { cat "$R/use-reset-mcps.log"; fail 'reset fallback'; }
expect_fail '22: an unknown route name is rejected' 'unknown MCP route' G mcp use nosuch
printf '{"mcp":{"routes":[]}}\n' > "$WS/domain.local.json"
expect_fail '22: other nested mcp keys remain disallowed' "mcp.routes' is not an allowed machine override" G sync --no-plugins --no-mcp
rm -f "$WS/domain.local.json"; printf 'keep\n' > "$R/outside/local.json"
ln -s "$R/outside/local.json" "$WS/domain.local.json"
expect_fail '22: a symlinked domain.local.json is refused' 'symbolic link; refusing to write through it' G mcp use alpha
[[ $(cat "$R/outside/local.json") == keep ]] && ok '22: the symlink target was not written' || fail 'symlink target written'
rm -f "$WS/domain.local.json"
unset GOJO_WORKSPACE

# ── 23: lock hashes cover what a clone contains, not machine-local files ───
WS=$(mkws lockhash); export GOJO_WORKSPACE=$WS
LH=$WS/.gojo/profiles/lh; mkdir -p "$LH/mcp/__pycache__" "$WS/.gojo/skills/s1" "$WS/docs"
printf '%s\n' '{"schemaVersion":1,"name":"lh","features":{"mcpGateway":true}}' > "$LH/gojo.json"
printf 'bytecode\n' > "$LH/mcp/__pycache__/mod.cpython-311.pyc"
printf 'skill\n' > "$WS/.gojo/skills/s1/SKILL.md"
printf 'machine-local\n' > "$WS/.gojo/skills/s1/local.tmp"
jset "$WS/domain.json" "d['profile']='lh'; d['repositories']={'root':'repos','items':[],'wiki':[],'submodules':False}; d['skills']=[{'source':'local','path':'.gojo/skills','target':'skills'}]; d['context']={'source':'docs'}"
printf '.gojo/skills/s1/local.tmp\n.gojo/profiles/lh/mcp/__pycache__/\n' >> "$WS/.gitignore"
G sync --no-plugins --no-mcp --update-lock > "$R/lh-lock.log" 2>&1 || { cat "$R/lh-lock.log"; fail 'lockhash lock'; }
commit "$WS" lockhash
CLONE=$R/lockhash-clone
git clone -q "$WS" "$CLONE" || fail 'lockhash clone'
export GOJO_WORKSPACE=$CLONE
G sync --no-plugins --no-mcp --frozen > "$R/lh-frozen.log" 2>&1 \
  && ok '23: a fresh clone reproduces the lock despite ignored files and __pycache__' || { cat "$R/lh-frozen.log"; fail 'frozen clone'; }
G doctor > "$R/lh-doctor.log" 2>&1; rc=$?
[[ $rc -eq 0 ]] && ! grep -q 'FAIL .*lock\|profile assets changed\|sources changed' "$R/lh-doctor.log" \
  && ok '23: doctor has no lock failure on the clone' || { cat "$R/lh-doctor.log"; fail 'clone doctor'; }
# A clone gains its own machine-local files: they are git-ignored, never in the
# lock, and must not make it stale.
printf 'machine-local\n' > "$CLONE/.gojo/skills/s1/local.tmp"
mkdir -p "$CLONE/.gojo/profiles/lh/mcp/__pycache__"
printf 'bytecode\n' > "$CLONE/.gojo/profiles/lh/mcp/__pycache__/mod.cpython-311.pyc"
G sync --no-plugins --no-mcp --frozen > "$R/lh-ignored.log" 2>&1 \
  && ok '23: machine-local git-ignored files in the clone do not invalidate the lock' || { cat "$R/lh-ignored.log"; fail 'ignored edit'; }
printf 'edited\n' >> "$CLONE/.gojo/skills/s1/SKILL.md"
expect_fail '23: editing a tracked asset still makes the lock stale' 'domain lock is stale' G sync --no-plugins --no-mcp --frozen
git -C "$CLONE" checkout -q -- .gojo/skills/s1/SKILL.md
printf 'new\n' > "$CLONE/.gojo/skills/s1/new.md"
expect_fail '23: an untracked non-ignored asset file makes the lock stale' 'domain lock is stale' G sync --no-plugins --no-mcp --frozen
rm -f "$CLONE/.gojo/skills/s1/new.md"
G sync --no-plugins --no-mcp --frozen > /dev/null 2>&1 \
  && ok '23: the clone is frozen-valid again once the untracked file is gone' || fail 'frozen recovery'
unset GOJO_WORKSPACE

# ── 24: init --branch from a bare origin + inventory-only gitlinks ─────────
CHILD=$R/wsrepo-child
git init -qb main "$CHILD"; printf 'child\n' > "$CHILD/f"; commit "$CHILD" init
# source workspace: default branch master, real branch team, one gitlink
SRC=$R/wsrepo-src; git init -qb master "$SRC"; mkdir -p "$SRC/docs"
cp "$SOURCE/domain.example.json" "$SRC/domain.json"
jset "$SRC/domain.json" "d['profile']='base'; d['repositories']={'root':'repos','wiki':[],'items':[{'path':'repos/child','repo':'$CHILD'}],'submodules':False}; d['skills']=[]"
git -C "$SRC" -c protocol.file.allow=always submodule add -q "$CHILD" repos/child >/dev/null 2>&1 || fail 'fixture submodule add'
commit "$SRC" master-layout
git -C "$SRC" branch team && git -C "$SRC" checkout -q master
BARE=$R/wsrepo.git; git clone -q --bare "$SRC" "$BARE"
[[ $(git -C "$BARE" symbolic-ref --short HEAD) == master ]] || fail 'fixture default branch'
export GOJO_WORKSPACE=$R/init-inventory
G init "$BARE" --branch team --no-plugins --no-mcp > "$R/init-inv.log" 2>&1 || { cat "$R/init-inv.log"; fail 'init --branch'; }
INV=$R/init-inventory
[[ $(git -C "$INV" symbolic-ref --short HEAD) == team ]] && ok '24: init --branch checks out the named branch, not the origin default' \
  || fail "init branch $(git -C "$INV" symbolic-ref --short HEAD)"
[[ -d "$INV/repos/child/.git" && ! -e "$INV/.git/modules/repos/child" ]] \
  && ok '24: inventory-only init leaves no submodule worktree (independent clone)' || fail 'gitlink initialized'
G sync --no-plugins --no-mcp --frozen > "$R/init-frozen.log" 2>&1 && ok '24: sync --frozen passes after init --branch' || { cat "$R/init-frozen.log"; fail 'frozen after init'; }
unset GOJO_WORKSPACE
# setup clones with the same rule
export GOJO_WORKSPACE=$R/setup-inventory
# Deprecated: the legacy key still clones, with one warning naming gojo clone, and is no longer written to .env.
AGENT_WORKSPACE_GIT_SSH=$BARE G setup -y --no-mcp --no-plugins > "$R/setup-inv.log" 2>&1 || { cat "$R/setup-inv.log"; fail 'setup inventory clone'; }
[[ -d "$R/setup-inventory/.git" ]] && ! grep -qs 'GIT_SSH' "$B/.env" \
  && [[ $(grep -c 'AGENT_WORKSPACE_GIT_SSH is deprecated since 0.16.1' "$R/setup-inv.log") == 1 ]] && grep -q 'gojo clone <url>' "$R/setup-inv.log" \
  && ok 'setup still clones from the legacy AGENT_WORKSPACE_GIT_SSH, warns once naming gojo clone, and writes nothing to .env' || { cat "$R/setup-inv.log"; cat "$B/.env" 2>&1; fail 'git ssh key'; }
# setup may not reconcile repositories yet; the point is that no gitlink
# worktree was checked out by the clone itself.
[[ ! -e "$R/setup-inventory/.git/modules/repos/child" ]] \
  && { [[ ! -e "$R/setup-inventory/repos/child/.git" ]] || [[ -d "$R/setup-inventory/repos/child/.git" ]]; } \
  && ok '24: setup clone leaves no submodule worktree for an inventory-only domain' \
  || { ls -la "$R/setup-inventory/repos/child" 2>&1; fail 'setup gitlink initialized'; }
unset GOJO_WORKSPACE
# submodule-mode domains still initialize their gitlinks after the clone
SRC2=$R/wsrepo2-src; git init -qb master "$SRC2"; mkdir -p "$SRC2/docs"
cp "$SOURCE/domain.example.json" "$SRC2/domain.json"
jset "$SRC2/domain.json" "d['profile']='base'; d['repositories']={'root':'repos','wiki':[],'items':[]}; d['skills']=[]; d['teamName']='team2'"
git -C "$SRC2" -c protocol.file.allow=always submodule add -q "$CHILD" repos/child >/dev/null 2>&1 || fail 'fixture submodule add 2'
commit "$SRC2" master-layout
git -C "$SRC2" branch team2 && git -C "$SRC2" checkout -q master
BARE2=$R/wsrepo2.git; git clone -q --bare "$SRC2" "$BARE2"
export GOJO_WORKSPACE=$R/init-submodule
G settings set username tester > /dev/null 2>&1 || fail 'settings username'
HOST_OS=$(node -p "process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'")
GIT_ALLOW_PROTOCOL=file G init "$BARE2" --branch team2 --no-plugins --no-mcp > "$R/init-sub.log" 2>&1 || { cat "$R/init-sub.log"; fail 'init submodule mode'; }
[[ -f "$R/init-submodule/repos/child/.git" ]] && ok '24: submodule-mode init still initializes gitlinks' || fail 'submodule not initialized'
[[ $(git -C "$R/init-submodule" symbolic-ref --short HEAD) == "tester/$HOST_OS" ]] \
  && ok '24: init --branch with a teamName still ends on the <user>/<os> branch' || fail "init ended on $(git -C "$R/init-submodule" symbolic-ref --short HEAD)"
export GOJO_WORKSPACE=$R/init-badref
expect_fail '24: init --branch rejects an unsafe ref name' "branch must not start with '-'|not a valid Git ref" G init "$BARE" --branch '--upload-pack=x' --no-plugins --no-mcp
unset GOJO_WORKSPACE

# ── P2: apm marketplace registration splits repo#ref (stub apm) ────────────
APMDIR=$R/apm-bin; mkdir -p "$APMDIR"
cat > "$APMDIR/apm" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$(dirname "$0")/../apm-argv"
if [[ $1 == marketplace && $2 == add ]]; then
  hash=0; ref=0
  for a in "$@"; do [[ $a == *'#'* ]] && hash=1; [[ $a == --ref || $a == --branch ]] && ref=1; done
  if [[ $hash == 1 && $ref == 1 ]]; then echo 'Do not combine a git URL #ref with --ref or --branch' >&2; exit 2; fi
fi
exit 0
SH
chmod +x "$APMDIR/apm"
WSP=$(mkws plugmp); export GOJO_WORKSPACE=$WSP
PROFP=$WSP/.gojo/profiles/plugmp; mkdir -p "$PROFP"
printf '%s\n' '{"schemaVersion":1,"name":"plugmp","sync":{"plugins":true,"mcp":false}}' > "$PROFP/gojo.json"
jset "$WSP/domain.json" "d['profile']='plugmp'"
python3 -I - "$PROFP/plugins.json" "$R" <<'PY'
import json, sys
json.dump({'marketplace': {'name': 'acme-market', 'repo': sys.argv[2] + '/mp.git#main', 'ref': 'main'},
           'plugins': [{'name': 'hello', 'kind': 'apm', 'package': 'hello'}]}, open(sys.argv[1], 'w'))
PY
# A marketplace install is gated by trust; this fixture is written by the suite.
G trust --workspace "$WSP" > "$R/mp-trust.log" 2>&1 || { cat "$R/mp-trust.log"; fail 'trust for the marketplace fixture'; }
PATH="$APMDIR:$PATH" G plugins sync > "$R/mp1.log" 2>&1 || { cat "$R/mp1.log"; fail 'plugins sync with a marketplace'; }
grep -Eq '^==> registering APM marketplace acme-market at [^#]+ \(main\)$' "$R/mp1.log" && ok 'P2: the say line prints the base and the ref without #' || { cat "$R/mp1.log"; fail 'P2: marketplace say line'; }
grep -q "^marketplace add $R/mp.git --name acme-market --ref main$" "$R/apm-argv" && ok 'P2: marketplace add passes --ref once and never a repo#ref' || { cat "$R/apm-argv"; fail 'P2: marketplace add argv'; }
! grep -q '#' "$R/apm-argv" && ok 'P2: no apm invocation ever sees a #' || { cat "$R/apm-argv"; fail 'P2: hash in apm argv'; }
: > "$R/apm-argv"
python3 -I - "$PROFP/plugins.json" "$R" <<'PY'
import json, sys
json.dump({'marketplace': {'name': 'acme-market', 'repo': sys.argv[2] + '/mp.git#v1', 'ref': 'v2'},
           'plugins': [{'name': 'hello', 'kind': 'apm', 'package': 'hello'}]}, open(sys.argv[1], 'w'))
PY
G trust --workspace "$WSP" > "$R/mp-trust-728.log" 2>&1 || { cat "$R/mp-trust-728.log"; fail 'trust for the marketplace fixture'; }
PATH="$APMDIR:$PATH" G plugins sync > "$R/mp2.log" 2>&1 || { cat "$R/mp2.log"; fail 'plugins sync embedded ref'; }
grep -q "^marketplace add $R/mp.git --name acme-market --ref v2$" "$R/apm-argv" && ok 'P2: an embedded #ref is split out and the declared ref wins' || { cat "$R/apm-argv"; fail 'P2: embedded ref split'; }
: > "$R/apm-argv"
python3 -I - "$PROFP/plugins.json" "$R" <<'PY'
import json, sys
json.dump({'marketplace': {'name': 'acme-market', 'repo': sys.argv[2] + '/mp.git#v1'},
           'plugins': [{'name': 'hello', 'kind': 'apm', 'package': 'hello'}]}, open(sys.argv[1], 'w'))
PY
G trust --workspace "$WSP" > "$R/mp-trust-736.log" 2>&1 || { cat "$R/mp-trust-736.log"; fail 'trust for the marketplace fixture'; }
PATH="$APMDIR:$PATH" G plugins sync > "$R/mp2b.log" 2>&1 || { cat "$R/mp2b.log"; fail 'plugins sync embedded-only ref'; }
grep -q "^marketplace add $R/mp.git --name acme-market --ref v1$" "$R/apm-argv" && ok 'P2: an embedded #ref alone is split into --ref' || { cat "$R/apm-argv"; fail 'P2: embedded-only ref split'; }
python3 -I - "$PROFP/plugins.json" "$R" <<'PY'
import json, sys
json.dump({'marketplace': {'name': 'acme-market', 'repo': sys.argv[2] + '/mp.git#bad..ref'},
           'plugins': [{'name': 'hello', 'kind': 'apm', 'package': 'hello'}]}, open(sys.argv[1], 'w'))
PY
# No trust recorded here: the invalid marketplace ref must remain the reported error.
if PATH="$APMDIR:$PATH" G plugins sync > "$R/mp2c.log" 2>&1; then cat "$R/mp2c.log"; fail 'P2: an invalid embedded ref was accepted'; fi
grep -q 'marketplace.repo #ref is not a valid Git ref name' "$R/mp2c.log" && ok 'P2: an invalid embedded #ref is reported' || { cat "$R/mp2c.log"; fail 'P2: invalid embedded ref'; }
# A marketplace with neither a declared ref nor an embedded one is rejected.
python3 -I - "$PROFP/plugins.json" "$R" <<'PY'
import json, sys
json.dump({'marketplace': {'name': 'acme-market', 'repo': sys.argv[2] + '/mp.git'},
           'plugins': [{'name': 'hello', 'kind': 'apm', 'package': 'hello'}]}, open(sys.argv[1], 'w'))
PY
# No trust recorded here: the invalid marketplace ref must remain the reported error.
if PATH="$APMDIR:$PATH" G plugins sync > "$R/mp3.log" 2>&1; then cat "$R/mp3.log"; fail 'P2: a ref-less marketplace was accepted'; fi
grep -q 'marketplace.ref must be a non-empty string' "$R/mp3.log" && ok 'P2: a ref-less marketplace config is rejected by validation' || { cat "$R/mp3.log"; fail 'P2: ref-less marketplace'; }
# ── P3: one failing plugin does not stop the others; every failure is reported ──
FAILAPM=$R/apm-fail-bin; mkdir -p "$FAILAPM"
cat > "$FAILAPM/apm" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$(dirname "$0")/../apm-fail-argv"
[[ $1 == install && $2 == acme/needs-login* ]] && { echo 'No registry configured' >&2; exit 1; }
exit 0
SH
chmod +x "$FAILAPM/apm"
python3 -I - "$PROFP/plugins.json" <<'PY'
import json, sys
json.dump({'plugins': [
  {'name': 'gated', 'kind': 'apm', 'package': 'acme/needs-login#1.0.0', 'hint': 'run jf setup apm first'},
  {'name': 'open', 'kind': 'apm', 'package': 'acme/open#1.0.0'}]}, open(sys.argv[1], 'w'))
PY
G trust --workspace "$WSP" > "$R/p3-trust.log" 2>&1 || { cat "$R/p3-trust.log"; fail 'trust for the P3 fixture'; }
if PATH="$FAILAPM:$PATH" G plugins sync > "$R/p3.log" 2>&1; then cat "$R/p3.log"; fail 'P3: a failed plugin install exited 0'; fi
grep -q '^install acme/open#1.0.0 ' "$R/apm-fail-argv" && ok 'P3: the plugin after a failed one is still installed' || { cat "$R/apm-fail-argv" "$R/p3.log"; fail 'P3: stopped at the first failure'; }
grep -Fq 'APM install failed for acme/needs-login#1.0.0 - run jf setup apm first' "$R/p3.log" && grep -Fq 'warning: not installed: gated' "$R/p3.log" \
  && ok 'P3: the failure names the plugin, prints its hint and ends as a warning' || { cat "$R/p3.log"; fail 'P3: failure report'; }
grep -Fq 'plugin open (mandatory)' "$R/p3.log" && ! grep -q '^error:' "$R/p3.log" \
  && ok 'P3: a failed mandatory plugin is a warning, not an error that aborts the run' || { cat "$R/p3.log"; fail 'P3: a plugin failure aborted the run'; }
printf '%s\n' '{"plugins":[{"name":"x","kind":"apm","package":"acme/x#1","hint":42}]}' > "$PROFP/plugins.json"
if G plugins sync > "$R/p3b.log" 2>&1; then cat "$R/p3b.log"; fail 'P3: a non-text hint was accepted'; fi
grep -Fq 'plugins[0].hint must be a short text' "$R/p3b.log" && ok 'P3: a hint must be text' || { cat "$R/p3b.log"; fail 'P3: hint validation'; }
unset GOJO_WORKSPACE

echo "PASS: $pass security tests"
