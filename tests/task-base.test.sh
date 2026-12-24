#!/bin/bash
# Where task work starts and what it merges into: the branch domain.json declares
# (ref) decides, the worktree policy only fills the gaps, and `worktree prune
# --merged` measures against that branch, never against the work's own branch.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-base.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in.
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-base.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # normalize TMPDIR trailing slash
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
WS=$R/ws; mkdir -p "$WS/.gojo" "$WS/repos/shop" "$R/home"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$WS"
unset GOJO_PROFILE GOJO_CONFIG_HOME
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
G() { node "$SOURCE/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
commit() { git -C "$1" add -A; git -C "$1" commit -qm "$2"; }
json() { node -e "const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));process.exit(($2)?0:1)" "$1"; }

# One seed: main <- develop, master, release; feature/pushed is work already on the server.
SEED=$R/seed; git init -qb main "$SEED"; echo one > "$SEED/file.txt"; commit "$SEED" initial
for b in develop master release; do git -C "$SEED" checkout -qb "$b" main; echo "$b" > "$SEED/$b.txt"; commit "$SEED" "$b"; done
git -C "$SEED" checkout -qb feature/pushed develop; echo pushed > "$SEED/pushed.txt"; commit "$SEED" 'work on the server'
git -C "$SEED" tag v1 main; git -C "$SEED" checkout -q develop
tip() { git -C "$SEED" rev-parse "$1"; }
for repo in follow-master override tagged pinned missing undeclared api; do
  git clone -q --bare "$SEED" "$R/$repo.git"; git clone -q "$R/$repo.git" "$WS/repos/shop/$repo"
done
git clone -q --bare "$SEED" "$R/artifacts.git"; git clone -q "$R/artifacts.git" "$WS/artifacts"
python3 -I - "$WS" "$SOURCE" "$(tip main)" "$R" <<'PY'
import json, sys
ws, source, commit, r = sys.argv[1:]
d = json.load(open(f'{source}/domain.example.json'))
d['profile'] = 'base'; d['mcp'] = {'enabled': False, 'servers': []}
item = lambda name, ref: {'path': f'repos/shop/{name}', 'repo': f'git@github.com:acme/{name}.git', 'ref': ref}
d['repositories'] = {'root': 'repos', 'submodules': False, 'items': [
  item('follow-master', 'master'), item('override', 'master'), item('tagged', 'v1'),
  item('pinned', commit), item('missing', 'gone'), item('api', 'develop')]}
d['artifacts'] = {'path': 'artifacts', 'repo': 'git@github.com:acme/artifacts.git', 'ref': 'release'}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
json.dump({'version': 1, 'task_directory': 'preserve', 'development_branch_priority': ['develop', 'master'],
           'base_branch_overrides': {'shop/override': 'release', 'shop/undeclared': 'release', 'shop/tagged': 'release'}},
          open(f'{ws}/.gojo/worktree-policy.json', 'w'), indent=2)
PY
git -C "$WS" init -qb main
wt() { echo "$WS/.worktrees/shop/$1/$2"; }
head_of() { git -C "$(wt "$1" "$2")" rev-parse HEAD; }

# ── the declared branch decides ─────────────────────────────────────────────
G start T-1 --repos follow-master,api > "$R/t1.log" 2>&1 || { cat "$R/t1.log"; fail 'start failed'; }
[[ $(head_of follow-master T-1) == "$(tip master)" && $(head_of api T-1) == "$(tip develop)" ]] && ok 'gojo start cuts each worktree from the branch domain.json declares' || { cat "$R/t1.log"; fail 'declared base'; }
json "$WS/.gojo/context/tasks/T-1.json" "j.repos.map((r)=>r.baseRef).join()==='origin/master,origin/develop' && j.repos[0].baseCommit==='$(tip master)'" && ok 'the task record names that branch, so gojo finish targets it' || fail 'record base'
grep -q 'shop/follow-master: .*(from origin/master)' "$R/t1.log" && grep -q 'shop/follow-master starts from master, the branch domain.json declares; the worktree policy alone would pick develop' "$R/t1.log" \
  && ok 'start says where the work starts, and when the policy disagrees' || { cat "$R/t1.log"; fail 'base note'; }
! grep -q 'shop/api starts from' "$R/t1.log" && ok 'and says nothing extra when they agree' || { cat "$R/t1.log"; fail 'noise'; }
G finish T-1 --json > "$R/f1.json" 2>/dev/null; json "$R/f1.json" "j.repositories.find((r)=>r.ref==='shop/follow-master').baseRef==='origin/master'" && ok 'the finish plan compares with the declared branch' || { cat "$R/f1.json"; fail 'finish base'; }

G worktree create shop override T-2 > "$R/t2.log" 2>&1 || { cat "$R/t2.log"; fail 'create override'; }
[[ $(head_of override T-2) == "$(tip master)" ]] && grep -q 'base:    origin/master' "$R/t2.log" && ok 'the declared branch wins over base_branch_overrides' || { cat "$R/t2.log"; fail 'override wins'; }
G doctor > "$R/d.log" 2>&1
grep -q 'WARN worktree policy: base_branch_overrides names release for shop/override, but domain.json declares master and decides' "$R/d.log" && ! grep -qE 'base_branch_overrides names release for shop/(undeclared|tagged)' "$R/d.log" \
  && ok 'gojo doctor names an override that decides nothing, and only that one' || { grep -i 'worktree policy' "$R/d.log"; fail 'doctor override'; }

# ── the policy fills the gaps ───────────────────────────────────────────────
G worktree create shop undeclared T-3 > "$R/t3.log" 2>&1 && [[ $(head_of undeclared T-3) == "$(tip release)" ]] && ok 'a repository domain.json does not declare uses the policy' || { cat "$R/t3.log"; fail 'undeclared'; }
for pair in tagged:release pinned:develop; do repo=${pair%:*}
  G worktree create shop $repo T-3 > "$R/t3-$repo.log" 2>&1 && [[ $(head_of $repo T-3) == "$(tip "${pair#*:}")" ]] || { cat "$R/t3-$repo.log"; fail "$repo base"; }
done
ok 'a ref that is a tag or a commit leaves the choice to the policy, its overrides included'
G worktree create artifacts T-3 > "$R/t3-a.log" 2>&1 && [[ $(git -C "$WS/.worktrees/artifacts/artifacts/T-3" rev-parse HEAD) == "$(tip release)" ]] && ok 'the artifacts repository starts from its own declared branch' || { cat "$R/t3-a.log"; fail 'artifacts base'; }

# ── a declared branch origin does not have is never replaced silently ───────
G start T-4 --repos missing > "$R/t4.log" 2>&1 && fail 'a missing declared branch was accepted'
grep -q 'shop/missing: domain.json declares branch gone, but origin does not have it' "$R/t4.log" && [[ ! -e $(wt missing T-4) && ! -e $WS/.gojo/context/tasks/T-4.json ]] \
  && ! git -C "$WS/repos/shop/missing" show-ref --verify --quiet refs/heads/T-4 && ok 'a declared branch missing on origin stops the task and leaves nothing behind' || { cat "$R/t4.log"; fail 'missing branch'; }
G worktree create shop missing T-4 --base origin/develop > "$R/t4b.log" 2>&1 && [[ $(head_of missing T-4) == "$(tip develop)" ]] && ok '--base still picks any other start' || { cat "$R/t4b.log"; fail 'explicit base'; }

# ── resuming a branch that is already on the server ─────────────────────────
G worktree create shop api feature/pushed --base origin/feature/pushed > "$R/r1.log" 2>&1 || { cat "$R/r1.log"; fail 'resume'; }
MARKER=$(grep -l '"branch": "feature/pushed"' "$WS"/repos/shop/api/.git/gojo-worktrees/*.json)
[[ $(head_of api feature/pushed) == "$(tip feature/pushed)" ]] && json "$MARKER" "j.base_ref==='origin/develop' && j.base_commit==='$(tip develop)'" \
  && grep -q 'starts:  origin/feature/pushed' "$R/r1.log" && ok 'a resumed branch starts at its own tip but merges into the declared branch' || { cat "$R/r1.log" "$MARKER"; fail 'resume target'; }
# a marker written before this rule recorded the branch itself as its base
cp "$MARKER" "$R/marker.json"
old_marker() { node -e "const fs=require('fs');const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f));j.base=j.base_ref=process.argv[2];j.base_commit=process.argv[3];fs.writeFileSync(f,JSON.stringify(j,null,2))" "$MARKER" "$1" "$2"; }
old_marker origin/feature/pushed "$(tip feature/pushed)"
G start T-5 --repos api --branch feature/pushed > "$R/r2.log" 2>&1 || { cat "$R/r2.log"; fail 'adopt'; }
json "$WS/.gojo/context/tasks/T-5.json" "j.repos[0].baseRef==='origin/develop' && j.repos[0].baseCommit==='$(tip develop)'" && ok 'adopting an older worktree of that kind corrects its pull request target' || { cat "$WS/.gojo/context/tasks/T-5.json"; fail 'adopt target'; }

# ── prune --merged: pushed is not merged ────────────────────────────────────
API=$WS/repos/shop/api; WT=$(wt api feature/pushed)
echo more > "$WT/more.txt"; commit "$WT" more; git -C "$WT" push -q origin HEAD:refs/heads/feature/pushed; git -C "$API" fetch -q origin
prune() { G worktree prune --merged "$@" > "$R/p.log" 2>&1; }
prune; grep -q 'kept shop/api feature/pushed: not merged into origin/develop' "$R/p.log" && ok 'work pushed to its own branch is not merged' || { cat "$R/p.log"; fail 'own branch'; }
# the same work under a local name that differs from the branch on the server
G worktree create shop api local-name --base origin/feature/pushed > /dev/null 2>&1; LN=$(wt api local-name)
echo again > "$LN/again.txt"; commit "$LN" again; git -C "$LN" push -q origin HEAD:refs/heads/feature/pushed; git -C "$API" fetch -q origin
prune --apply; [[ -d $LN && -d $WT ]] && grep -q 'kept shop/api local-name: not merged into origin/develop' "$R/p.log" && ok 'nor is work pushed to the feature branch it was cut from, and --apply keeps both' || { cat "$R/p.log"; fail 'other name'; }
grep -q 'kept shop/api T-1: no commits of its own yet' "$R/p.log" && ok 'a worktree without commits of its own is kept, and the reason says so' || { cat "$R/p.log"; fail 'fresh reason'; }
git -C "$LN" push -q origin HEAD:refs/heads/develop; git -C "$API" fetch -q origin
prune; [[ $(grep -c 'would remove shop/api .*(merged)' "$R/p.log") == 2 ]] && ok 'once it reaches the declared branch both count as merged' || { cat "$R/p.log"; fail 'merged'; }
prune --apply; [[ ! -e $LN && ! -e $WT && -d $(wt api T-1) ]] && ok 'and --apply removes exactly those' || { cat "$R/p.log"; fail 'prune apply'; }
prune; grep -q 'kept shop/missing T-4: no commits of its own yet' "$R/p.log" && echo x > "$(wt missing T-4)/x" && commit "$(wt missing T-4)" x && prune \
  && grep -q 'kept shop/missing T-4: shop/missing: domain.json declares branch gone' "$R/p.log" && ok 'without a branch to compare with, the worktree is kept with the reason' || { cat "$R/p.log"; fail 'no target'; }

# ── gojo repo add says what the branch is for ───────────────────────────────
G repo add "$R/api.git" --ref develop --path repos/shop/added > "$R/add.log" 2>&1 || { cat "$R/add.log"; fail 'repo add'; }
grep -q 'develop is the branch the clone follows, tasks start from and pull requests target' "$R/add.log" && ok 'repo add explains what the declared branch decides' || { cat "$R/add.log"; fail 'repo add note'; }

echo "$pass checks passed"
