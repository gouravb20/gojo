#!/bin/bash
# gojo repo update / repos update (P1-2, N1): fetch, then fast-forward only the
# declared branch; every skip or error exits 1. Local file remotes, isolated
# HOME, no network.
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
mkdir -p "$R/home"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/home/.gojo.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/home/gojo" GOJO_CONFIG_HOME="$R/home/.config/gojo"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_AGENT GOJO_NO_WRAP GOJO_HERDR HERDR_SESSION HERDR_SOCKET_PATH GIT_SSH GIT_SSH_COMMAND

G() { node "$SOURCE/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }
jq_() { node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=(function(){return eval(process.argv[1])})();if(!v){console.error("assertion failed: "+process.argv[1]);process.exit(1)}' "$1"; }
sha() { git -C "$1" rev-parse "${2:-HEAD}"; }

# One bare remote per scenario, each with main and develop.
mkremote() {
  local seed="$R/seed-$1"
  git init -qb main "$seed"; echo "$1" > "$seed/README.md"; git -C "$seed" add . && git -C "$seed" commit -qm init
  git -C "$seed" branch develop
  git clone -q --bare "$seed" "$R/$1.git"
}
# Push one new commit to <remote> <branch> from a scratch clone.
advance() {
  local tmp="$R/push-$1-$2-$RANDOM"
  git clone -q -b "$2" "$R/$1.git" "$tmp" && echo "$RANDOM" >> "$tmp/README.md" && git -C "$tmp" commit -qam "advance $2" && git -C "$tmp" push -q origin "$2" && rm -rf "$tmp"
}
for name in behind dirty diverged wrong detached missing gone; do mkremote "$name"; done

W="$R/ws"; mkdir -p "$W/.gojo/profiles/p"
echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
echo '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"
echo '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
items=''
for name in behind dirty diverged wrong detached missing gone; do items="$items${items:+,}{\"path\":\"repos/T/$name\",\"repo\":\"$R/$name.git\",\"ref\":\"main\"}"; done
echo "{\"schemaVersion\":1,\"profile\":\"p\",\"teamName\":\"team\",\"repositories\":{\"root\":\"repos\",\"submodules\":false,\"items\":[$items]}}" > "$W/domain.json"
git -C "$W" init -qb main
G sync --workspace "$W" --update-lock --no-plugins --no-mcp --no-agents > "$R/sync.log" 2>&1 || { cat "$R/sync.log"; fail 'setup sync'; }
C="$W/repos/T"
cp "$W/domain.lock.json" "$R/lock.before"
U() { G repo update "$@" --workspace "$W"; }

# ── fast-forward, up-to-date, selection ─────────────────────────────────────
advance behind main
OLD=$(sha "$C/behind")
U T/behind > "$R/b1.err" 2>&1; rc=$?
[[ $rc -eq 0 && $(sha "$C/behind") == $(sha "$R/behind.git" main) && $(git -C "$C/behind" branch --show-current) == main ]] \
  && grep -q "^  repos/T/behind: updated ${OLD:0:9}\.\." "$R/b1.err" && ! grep -q '^  next:' "$R/b1.err" \
  && ok 'a clone one commit behind is fast-forwarded (exit 0); a following workspace gets no lock reminder' || { cat "$R/b1.err"; fail 'behind'; }
cmp -s "$W/domain.lock.json" "$R/lock.before" && ok 'repo update never writes the lock' || fail 'lock written'
G sync --frozen --workspace "$W" --no-plugins --no-mcp --no-agents > "$R/frozen.log" 2>&1 && fail 'frozen sync accepted a moved clone'
grep -v 'uses a local/file repository' "$R/frozen.log" | grep -q 'repos/T/behind' && ! grep -q 'domain.json changed' "$R/frozen.log" && cmp -s "$W/domain.lock.json" "$R/lock.before" \
  && ok 'sync --frozen after an update still fails on the moved clone (lock semantics unchanged)' || { cat "$R/frozen.log"; fail 'frozen drift'; }
U repos/T/behind > "$R/b2.err" 2>&1; rc=$?
[[ $rc -eq 0 ]] && grep -q '^  repos/T/behind: up-to-date$' "$R/b2.err" && ! grep -q 'need attention\|^  next:' "$R/b2.err" && ok 'a current clone is up-to-date (selected by its full path), no reminder' || { cat "$R/b2.err"; fail 'up-to-date'; }
U nope/nope > /dev/null 2>&1 && fail 'undeclared accepted' || ok 'an undeclared repository is rejected'

# ── dirty ───────────────────────────────────────────────────────────────────
advance dirty main
OLD=$(sha "$C/dirty"); echo scratch > "$C/dirty/untracked.txt"
U T/dirty > "$R/d.err" 2>&1; rc=$?
[[ $rc -eq 1 && $(sha "$C/dirty") == "$OLD" ]] && grep -q '^  repos/T/dirty: skipped (uncommitted changes)$' "$R/d.err" \
  && grep -q '^  1 repository needs attention (gojo repo update --json for details)$' "$R/d.err" && ok 'an untracked file is a dirty clone: skipped, exit 1, HEAD unchanged, summary line' || { cat "$R/d.err"; fail 'dirty'; }
rm "$C/dirty/untracked.txt"

# ── diverged ────────────────────────────────────────────────────────────────
advance diverged main
echo local >> "$C/diverged/README.md"; git -C "$C/diverged" commit -qam local1; echo local >> "$C/diverged/README.md"; git -C "$C/diverged" commit -qam local2
OLD=$(sha "$C/diverged")
U T/diverged > "$R/v.err" 2>&1; rc=$?
[[ $rc -eq 1 && $(sha "$C/diverged") == "$OLD" ]] && grep -q '^  repos/T/diverged: skipped (diverged (2 local commits not on origin/main))$' "$R/v.err" && ok 'a diverged clone is skipped with the local commit count, HEAD unchanged' || { cat "$R/v.err"; fail 'diverged'; }

# ── N1: on main, declared develop ───────────────────────────────────────────
node -e 'const fs=require("fs");const f=process.argv[1];const d=JSON.parse(fs.readFileSync(f));d.repositories.items.find(i=>i.path==="repos/T/wrong").ref="develop";fs.writeFileSync(f,JSON.stringify(d,null,2))' "$W/domain.json"
advance wrong develop
MAIN_BEFORE=$(sha "$C/wrong" main); TRACK_BEFORE=$(sha "$C/wrong" origin/develop)
U T/wrong > "$R/n1.err" 2>&1; rc=$?
[[ $rc -eq 1 && $(sha "$C/wrong" main) == "$MAIN_BEFORE" && $(git -C "$C/wrong" branch --show-current) == main ]] \
  && grep -q '^  repos/T/wrong: skipped (on branch main, declared ref develop)$' "$R/n1.err" && ok 'N1: a clone on main with develop declared is skipped and local main is not moved' || { cat "$R/n1.err"; fail 'N1'; }
[[ $(sha "$C/wrong" origin/develop) == "$TRACK_BEFORE" ]] && ok 'N1: an already rejected wrong-branch clone is not even fetched' || fail 'wrong branch was fetched'
git -C "$C/wrong" checkout -q develop 2>/dev/null || git -C "$C/wrong" checkout -q -b develop origin/develop
U T/wrong > "$R/n1b.err" 2>&1; rc=$?
[[ $rc -eq 0 && $(sha "$C/wrong" develop) == $(sha "$R/wrong.git" develop) && $(sha "$C/wrong" main) == "$MAIN_BEFORE" ]] && grep -q 'repos/T/wrong: updated' "$R/n1b.err" \
  && ok 'on the declared branch the same clone updates that branch only' || { cat "$R/n1b.err"; fail 'declared branch update'; }

# ── detached HEAD ───────────────────────────────────────────────────────────
git -C "$C/detached" checkout -q --detach HEAD
advance detached main
U T/detached > "$R/dt.err" 2>&1; rc=$?
[[ $rc -eq 0 && $(sha "$C/detached") == $(sha "$R/detached.git" main) && -z $(git -C "$C/detached" branch --show-current) ]] && ok 'a detached HEAD that is an ancestor moves (detached) to origin/<ref>' || { cat "$R/dt.err"; fail 'detached ancestor'; }
echo x >> "$C/detached/README.md"; git -C "$C/detached" commit -qam detached-local; OLD=$(sha "$C/detached")
U T/detached > "$R/dt2.err" 2>&1; rc=$?
[[ $rc -eq 1 && $(sha "$C/detached") == "$OLD" ]] && grep -q 'skipped (diverged (1 local commit not on origin/main))' "$R/dt2.err" && ok 'a detached HEAD that is not an ancestor is skipped' || { cat "$R/dt2.err"; fail 'detached non-ancestor'; }
git -C "$C/detached" checkout -q --detach "$(sha "$R/detached.git" main)"

# ── missing origin ref, unreachable origin ──────────────────────────────────
node -e 'const fs=require("fs");const f=process.argv[1];const d=JSON.parse(fs.readFileSync(f));d.repositories.items.find(i=>i.path==="repos/T/missing").ref="release";fs.writeFileSync(f,JSON.stringify(d,null,2))' "$W/domain.json"
git -C "$C/missing" checkout -q -b release
U T/missing > "$R/m.err" 2>&1; rc=$?
[[ $rc -eq 1 ]] && grep -q '^  repos/T/missing: skipped (origin/release missing)$' "$R/m.err" && ok 'a declared ref missing on origin is skipped, exit 1' || { cat "$R/m.err"; fail 'missing ref'; }
git -C "$C/gone" remote set-url origin "$R/does-not-exist.git"; OLD=$(sha "$C/gone")
U T/gone > "$R/g.err" 2>&1; rc=$?
[[ $rc -eq 1 && $(sha "$C/gone") == "$OLD" ]] && grep -q '^  repos/T/gone: error (fetch failed: ' "$R/g.err" && ok 'an unreachable origin is an error, exit 1' || { cat "$R/g.err"; fail 'unreachable'; }

# ── JSON document and exit codes ────────────────────────────────────────────
U --json > "$R/all.json" 2> "$R/all.err"; rc=$?
[[ $rc -eq 1 ]] && jq_ 'Array.isArray(j) && j.length===7 && j.every(r=>JSON.stringify(Object.keys(r))===JSON.stringify(["path","status","reason","from","to"])) && j.find(r=>r.path==="repos/T/behind").status==="up-to-date" && j.find(r=>r.path==="repos/T/behind").reason===null && j.find(r=>r.path==="repos/T/wrong").status==="up-to-date" && j.find(r=>r.path==="repos/T/gone").status==="error" && j.find(r=>r.path==="repos/T/diverged").reason.startsWith("diverged (2 ")' < "$R/all.json" \
  && ! grep -q 'need attention' "$R/all.json" && ok 'repo update --json: one array of {path,status,reason,from,to}, exit 1 when any needs attention' || { cat "$R/all.json" "$R/all.err"; fail 'json'; }
U T/behind --json > "$R/one.json"; rc=$?
[[ $rc -eq 0 ]] && jq_ 'j.length===1 && j[0].status==="up-to-date" && j[0].from===null' < "$R/one.json" && ok 'repo update --json exits 0 when every selected clone is current' || fail 'json exit 0'
advance behind main; U T/behind --json > "$R/up.json"; rc=$?
[[ $rc -eq 0 ]] && jq_ 'j[0].status==="updated" && /^[0-9a-f]{40}$/.test(j[0].from) && j[0].to==="'"$(sha "$R/behind.git" main)"'"' < "$R/up.json" && ok 'an updated row carries full from/to SHAs' || { cat "$R/up.json"; fail 'json updated'; }

# ── repos alias ─────────────────────────────────────────────────────────────
U --json > "$R/repo.json" 2>/dev/null; rc1=$?
G repos update --json --workspace "$W" > "$R/repos.json" 2>/dev/null; rc2=$?
[[ $rc1 -eq $rc2 ]] && cmp -s "$R/repo.json" "$R/repos.json" && ok 'gojo repos update behaves exactly like gojo repo update' || fail 'alias update'
[[ "$(G repos list --workspace "$W" 2>/dev/null)" == "$(G repo list --workspace "$W" 2>/dev/null)" && "$(G repos --workspace "$W" 2>/dev/null)" == "$(G repo list --workspace "$W" 2>/dev/null)" ]] && ok 'gojo repos / repos list match gojo repo list' || fail 'alias list'
G repos --help | grep -q '^  gojo repo update' && ok 'gojo repos --help shows the repo commands' || fail 'alias help'
G repos update a b --workspace "$W" > "$R/ar.err" 2>&1; grep -q "unexpected argument 'b' for gojo repos update" "$R/ar.err" && ok 'gojo repos update shares the repo arity rules' || { cat "$R/ar.err"; fail 'alias arity'; }

# ── non-interactive fetch environment ───────────────────────────────────────
node --input-type=module - "$SOURCE/src/repo-update.mjs" <<'JSEOF' || fail 'nonInteractiveGitEnv'
import assert from 'node:assert/strict';
const M = await import(process.argv[2]);
const plain = M.nonInteractiveGitEnv(null, { PATH: '/bin' });
assert.equal(plain.GIT_TERMINAL_PROMPT, '0');
assert.equal(plain.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');
assert.equal(M.nonInteractiveGitEnv(null, { GIT_SSH_COMMAND: 'ssh -i k' }).GIT_SSH_COMMAND, 'ssh -i k -o BatchMode=yes');
assert.equal(M.nonInteractiveGitEnv(null, { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }).GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');
assert.equal(M.nonInteractiveGitEnv(null, { GIT_SSH: '/x/plink' }).GIT_SSH_COMMAND, undefined);
assert.equal(M.gitDiagnostic('hint: x\nfatal: ' + 'a'.repeat(400)).length, 203);
assert.equal(M.gitDiagnostic('fatal: https://u:p@h/x', (s) => s.replace(/u:p@/, '***@')), 'https://***@h/x');
JSEOF
ok 'fetch runs with no terminal prompt and SSH BatchMode (user ssh command kept); diagnostics are masked and bounded'

echo "all $pass repo update tests passed"
