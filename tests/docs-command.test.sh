#!/bin/bash
# gojo docs: a session writes docs about product repositories in a worktree of
# the workspace repository and sends them as one pull request. Everything is
# local: bare Git remotes on disk, a sandbox HOME, stateful gh/az fakes and a
# fake claude on PATH.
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
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_TITLE_LOOKUP=0
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_ALLOW_PROTOCOL=file
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME GOJO_DOCS_DIR GH_TOKEN GITHUB_TOKEN AZURE_DEVOPS_EXT_PAT GIT_DIR GIT_WORK_TREE
export PATH="$R/bin:$PATH" FAKE="$R/fake"; mkdir -p "$FAKE"
git config --global user.name Ann; git config --global user.email ann@example.invalid

pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
commit() { git -C "$1" add -A && git -C "$1" commit -qm "$2"; }
js() { node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const v=new Function("j","R",process.argv[2])(j,process.env.R0);if(!v){console.error("assertion failed: "+process.argv[2]+"\n"+JSON.stringify(j,null,1).slice(0,3000));process.exit(1)}' "$1" "$2"; }
export R0=$R
refuses() { local want=$1; shift; if "$@" > "$R/out" 2>&1; then cat "$R/out"; return 1; fi; grep -q -- "$want" "$R/out" || { cat "$R/out"; return 1; }; }

# --- provider and claude fakes ----------------------------------------------
cat > "$R/fake-provider.mjs" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const [tool, ...args] = process.argv.slice(2);
const file = path.join(process.env.FAKE, `${tool}.json`);
fs.appendFileSync(path.join(process.env.FAKE, 'calls'), `${JSON.stringify([tool, ...args])}\n`);
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
const save = () => fs.writeFileSync(file, JSON.stringify(prs, null, 2));
const flag = (name) => args[args.indexOf(name) + 1];
const out = (v) => { process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v)}\n`); process.exit(0); };
// A pull request follows its branch until it is merged or closed, as on the real host.
const tip = (branch) => spawnSync('git', ['ls-remote', process.env.ORIGIN, `refs/heads/${branch}`], { encoding: 'utf8' }).stdout.split('\t')[0];
if (args[0] === '--version') out('fake 1');
if (tool === 'gh') {
  const verb = args[1];
  if (verb === 'list') out(prs.filter((p) => p.repo === flag('--repo') && p.headRefName === flag('--head')).map((p) => ({ ...p, headRefOid: p.state === 'OPEN' ? tip(p.headRefName) : p.headRefOid, headRepository: { name: p.repo.split('/')[1] }, headRepositoryOwner: { login: p.repo.split('/')[0] } })));
  if (verb === 'create') {
    const number = prs.length + 1;
    prs.push({ repo: flag('--repo'), number, url: `https://github.com/${flag('--repo')}/pull/${number}`, state: 'OPEN', headRefName: flag('--head'), baseRefName: flag('--base'),
      title: flag('--title'), body: flag('--body'), isDraft: args.includes('--draft'), reviewers: args.filter((a, i) => args[i - 1] === '--reviewer'),
      createdAt: new Date(Date.UTC(2026, 1, 1, 0, 0, number)).toISOString(), mergedAt: null });
    save(); out(prs.at(-1).url);
  }
  const pr = prs.find((p) => p.url === args[2]);
  if (verb === 'view') out({ body: pr.body });
  if (verb === 'edit') { pr.body = flag('--body'); save(); out(pr.url); }
}
if (tool === 'az') {
  const verb = args[2];
  if (verb === 'list') out(prs.filter((p) => p.repository === flag('--repository') && p.sourceRefName === flag('--source-branch')));
  if (verb === 'create') {
    prs.push({ repository: flag('--repository'), project: flag('--project'), pullRequestId: 500 + prs.length, status: 'active', sourceRefName: flag('--source-branch'), targetRefName: flag('--target-branch'),
      description: flag('--description'), reviewers: args.slice(args.indexOf('--reviewers') + 1), lastMergeSourceCommit: { commitId: tip(flag('--source-branch').slice(11)) }, isDraft: false, creationDate: '2026-02-01T00:00:00Z' });
    save(); out(prs.at(-1));
  }
  const pr = prs.find((p) => String(p.pullRequestId) === flag('--id'));
  if (verb === 'show') out(pr);
  if (verb === 'update') { pr.description = flag('--description'); save(); out(pr); }
}
process.stderr.write(`unsupported ${tool} ${args.join(' ')}\n`); process.exit(2);
JS
for tool in gh az; do printf '#!/bin/sh\nexec node "%s/fake-provider.mjs" %s "$@"\n' "$R" "$tool" > "$R/bin/$tool"; done
cat > "$R/bin/claude" <<'SH'
#!/bin/sh
{ echo "cwd=$(pwd -P)"; echo "docs=${GOJO_DOCS_DIR-unset}"; for a in "$@"; do echo "arg=$a"; done; } > "$FAKE/claude"
exit 7
SH
chmod +x "$R/bin/"*
# pty CMD...: run with a terminal on stdin and stdout.
pty() { python3 -I -c 'import os,pty,sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' "$@" < /dev/null; }

# --- a published workspace on a personal branch, dirty, with a stale lock ----
remote() { git init -qb main "$R/seed-$1"; mkdir "$R/seed-$1/docs"; echo "$1" > "$R/seed-$1/README.md"; echo code > "$R/seed-$1/app.js"; printf 'build/\n' > "$R/seed-$1/.gitignore"; commit "$R/seed-$1" init; git clone -q --bare "$R/seed-$1" "$R/$1.git"; }
for n in api web dash1 dash2; do remote "$n"; done
SHOP=$R/shop.git; export ORIGIN=$SHOP
git init -qb shop "$R/seed"; mkdir -p "$R/seed/context/repos/shop/web"
python3 -I - "$SOURCE/domain.example.json" "$R/seed/domain.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
paths = {'shop/api': 'api', 'shop/web': 'web', 'a-b/c': 'dash1', 'a/b-c': 'dash2'}
d['repositories'] = {'root': 'repos', 'submodules': False, 'items': [{'path': f'repos/{p}', 'repo': f'git@github.com:acme/{n}.git', 'ref': 'main'} for p, n in paths.items()]}
d.update(teamName='shop', context={'source': 'context', 'reviewers': ['acme/docs-team', 'ann']})
json.dump(d, open(sys.argv[2], 'w'), indent=2)
PY
echo '# Shop' > "$R/seed/context/README.md"; echo '# Web' > "$R/seed/context/repos/shop/web/README.md"
printf '/.claude/\n/repos/\n' > "$R/seed/.gitignore"
# One main clone is a real submodule: git refuses to remove a worktree in which submodules were populated.
printf '[submodule "api"]\n\tpath = repos/shop/api\n\turl = git@github.com:acme/api.git\n' > "$R/seed/.gitmodules"
git -C "$R/seed" update-index --add --cacheinfo "160000,$(git -C "$R/api.git" rev-parse main),repos/shop/api"
git -C "$R/seed" add domain.json context .gitignore .gitmodules && git -C "$R/seed" commit -qm workspace
git clone -q --bare "$R/seed" "$SHOP"
WS=$R/ws; git clone -q "$SHOP" "$WS"
git -C "$WS" remote set-url origin git@github.com:acme/shop-workspace.git
git config --global "url.$SHOP.insteadOf" git@github.com:acme/shop-workspace.git
for pair in shop/api:api shop/web:web a-b/c:dash1 a/b-c:dash2; do mkdir -p "$WS/repos/$(dirname "${pair%%:*}")"; git clone -q "$R/${pair##*:}.git" "$WS/repos/${pair%%:*}"; done
git -C "$WS" switch -qc ann/mac; echo 'my change' >> "$WS/context/README.md"; echo mine > "$WS/untracked.txt"
echo '{"schemaVersion":1,"lockFormat":2,"domainSha256":"stale","repositories":{}}' > "$WS/domain.lock.json"
snapshot() { git -C "$WS" rev-parse HEAD; git -C "$WS" branch --show-current; git -C "$WS" status --porcelain --untracked-files=all; cksum "$WS/.gitignore" "$WS/context/README.md"; for r in shop/api shop/web; do git -C "$WS/repos/$r" status --porcelain; git -C "$WS/repos/$r" for-each-ref; done; }
G() { node "$B/gojo.mjs" "$@"; }
G workspaces add shop "$WS" > "$R/add.log" 2>&1 || { cat "$R/add.log"; fail 'register the workspace'; }
cd "$WS" || exit 1
snapshot > "$R/before"
TASKS=$WS/.gojo/state/tasks; TREES=$WS/.worktrees/_workspace
merge_pr() { # merge_pr BRANCH [keep]: squash into the team branch, delete the branch unless kept
  local tmp="$R/merge-$RANDOM$RANDOM"
  git clone -q -b shop "$SHOP" "$tmp" && git -C "$tmp" merge -q --squash "origin/$1" > /dev/null && git -C "$tmp" commit -qm "squash $1" && git -C "$tmp" push -q origin shop || return 1
  node -e 'const fs=require("fs"),f=process.argv[1],a=JSON.parse(fs.readFileSync(f));for(const p of a)if(p.headRefName===process.argv[2]&&p.state==="OPEN"){p.state="MERGED";p.headRefOid=process.argv[3];p.mergedAt=new Date(Date.now()+1000).toISOString()}fs.writeFileSync(f,JSON.stringify(a))' "$FAKE/gh.json" "$1" "$(git -C "$SHOP" rev-parse "$1")"
  [[ ${2:-} == keep ]] || git -C "$SHOP" branch -qD "$1"
}

# =============================================================================
# 1. Start
G docs shop/api > "$R/start" 2> "$R/start.err" || { cat "$R/start" "$R/start.err"; fail 'gojo docs shop/api'; }
D=$TREES/docs-shop-api; DOCS=$D/context/repos/shop/api
[[ $(git -C "$D" branch --show-current) == docs-shop-api && $(git -C "$D" rev-parse HEAD) == $(git -C "$SHOP" rev-parse shop) ]] && ok 'a session is a worktree of the workspace repository on its own branch from the team branch' || fail 'docs worktree'
grep -qF "cd $WS/repos/shop/api && GOJO_DOCS_DIR=$DOCS claude --add-dir $DOCS" "$R/start" && [[ ! -e $FAKE/claude ]] && ok 'without a terminal the exact command is printed and Claude is not started' || { cat "$R/start"; fail 'launch line'; }
grep -q '^# shop/api' "$DOCS/README.md" && ok 'the docs folder is created with a README.md' || fail 'docs folder'
snapshot | diff "$R/before" - && ok 'a dirty workspace on a personal branch with a stale lock is left as it was' || fail 'workspace touched'
js "$TASKS/docs-shop-api.json" 'const r=j.repos[0],d=j.docsRepos;return j.schema===1&&j.kind==="docs"&&j.id==="docs-shop-api"&&j.slug===j.id&&j.branch===j.id&&j.status==="active"&&j.scratch===false&&j.repos.length===1&&r.ref==="_workspace/repository"&&r.path===".worktrees/_workspace/docs-shop-api"&&r.base==="shop"&&r.baseRef==="origin/shop"&&/^[0-9a-f]{40}$/.test(r.baseCommit)&&JSON.stringify(d)===JSON.stringify([{ref:"shop/api",docs:"context/repos/shop/api",code:"repos/shop/api"}])&&j.mergeOrder.join()===r.ref' && ok 'the record has the documented shape' || fail record
[[ -z $(ls -A "$D/repos/shop/api") ]] && ok 'submodules are not populated in the docs worktree' || fail 'submodule populated'

# 2. Resume, names and the set of repositories
G docs api --json > "$R/again.json" 2> "$R/err" || { cat "$R/err"; fail resume; }
js "$R/again.json" 'return j.id==="docs-shop-api"' && [[ $(ls "$TREES") == docs-shop-api ]] && ok 'the same command resumes the open session, also by short name' || fail 'resume'
G docs a-b/c > "$R/x1" 2>&1 && G docs a/b-c > "$R/x2" 2>&1 || { cat "$R/x1" "$R/x2"; fail 'slug clash'; }
js "$TASKS/docs-a-b-c.json" 'return j.docsRepos[0].ref==="a-b/c"' && js "$TASKS/docs-a-b-c-2.json" 'return j.docsRepos[0].ref==="a/b-c"' && ok 'repositories that give the same name get separate sessions' || fail 'slug clash names'
G docs a-b/c --json 2> /dev/null > "$R/x3" && js "$R/x3" 'return j.id==="docs-a-b-c"' && G docs a/b-c --json 2> /dev/null > "$R/x3" && js "$R/x3" 'return j.id==="docs-a-b-c-2"' && ok 'and each is resumed by its repository, not by its name' || fail 'resume by set'
G docs shop/api,shop/web --no-open > "$R/multi" 2>&1 || { cat "$R/multi"; fail 'two repositories'; }
M=$TREES/docs-shop-api-and-1-more
grep -qF "cd $WS/repos/shop/api && claude --add-dir $M/context/repos/shop/api --add-dir $M/context/repos/shop/web --add-dir $WS/repos/shop/web" "$R/multi" \
  && grep -qF "cd $WS/repos/shop/web && GOJO_DOCS_DIR=$M/context/repos/shop/web claude --add-dir $M/context/repos/shop/web" "$R/multi" && ok 'several repositories share one session, with one more command per repository' || { cat "$R/multi"; fail 'multi launch'; }
[[ $(cat "$M/context/repos/shop/web/README.md") == '# Web' ]] && ok 'docs that exist already are not touched' || fail 'existing README'
G docs shop/web,shop/api --json > "$R/multi.json" 2> /dev/null && js "$R/multi.json" 'return j.id==="docs-shop-api-and-1-more"' && ok 'the order of the repositories does not matter' || fail 'set order'
git -C "$SHOP" branch docs-shop-web shop; git -C "$WS" branch docs-shop-web-2 HEAD
G docs shop/web --json > "$R/web.json" 2> "$R/err" && js "$R/web.json" 'return j.id==="docs-shop-web-3"' && ok 'a branch of that name here or on origin: the next free name' || { cat "$R/err"; fail 'free name'; }
G docs shop/web --name guide --json > "$R/guide.json" 2> "$R/err" && js "$R/guide.json" 'return j.id==="guide"&&j.branch==="guide"' && ok '--name overrides the name' || { cat "$R/err"; fail '--name'; }
refuses 'is about shop/web' G docs shop/api --name guide && refuses 'must be letters' G docs shop/api --name 'a/b' && refuses 'already exists' G docs shop/api --name docs-shop-web && ok 'a name that is taken or unusable is refused' || fail '--name refusals'
refuses 'several open docs sessions are about shop/web' G docs shop/web && ok 'two sessions for the same repository must be named' || fail ambiguous
refuses "'shop/nope' is not declared" G docs shop/nope && refuses 'usage: gojo docs' G docs && ok 'an undeclared repository is refused' || fail undeclared
(G docs a-b/c,shop/web --json > "$R/r1" 2>&1 & G docs a-b/c,shop/web --json > "$R/r2" 2>&1 & wait)
js "$R/r1" 'return j.id==="docs-a-b-c-and-1-more"' && js "$R/r2" 'return j.id==="docs-a-b-c-and-1-more"' && ok 'two runs at the same moment end in one session' || fail concurrent

# 3. Opening Claude
pty env GOJO_DOCS_DIR=/elsewhere node "$B/gojo.mjs" docs shop/api > "$R/pty" 2>&1; rc=$?
[[ $rc == 7 && $(cat "$FAKE/claude") == "cwd=$WS/repos/shop/api
docs=$DOCS
arg=--add-dir
arg=$DOCS" ]] && ok 'in a terminal Claude opens in the code folder with the docs folder attached' || { cat "$R/pty" "$FAKE/claude"; fail "claude rc=$rc"; }
pty env GOJO_DOCS_DIR=/elsewhere node "$B/gojo.mjs" docs shop/api,shop/web > "$R/pty" 2>&1
grep -q '^docs=unset$' "$FAKE/claude" && [[ $(grep -c '^arg=--add-dir$' "$FAKE/claude") == 3 ]] && ok 'with several repositories GOJO_DOCS_DIR is not set' || { cat "$FAKE/claude"; fail 'multi env'; }
rm "$FAKE/claude"; pty node "$B/gojo.mjs" docs shop/api --no-open > "$R/pty" 2>&1; [[ ! -e $FAKE/claude ]] && grep -q 'claude --add-dir' "$R/pty" && ok '--no-open only prints the command' || fail '--no-open'

# 4. The other commands see the session and do not break on it
G docs list > "$R/list" 2>&1 && grep -q '^docs-shop-api  shop/api$' "$R/list" && G docs list --json > "$R/list.json" 2> /dev/null && js "$R/list.json" 'return j.length===7&&j.every((s)=>s.exists&&s.lifecycle==="active")&&j.find((s)=>s.name==="docs-shop-api").repositories[0].docs.endsWith("context/repos/shop/api")' && ok 'gojo docs list' || { cat "$R/list"; fail list; }
G status --json > "$R/status.json" 2> "$R/err" || { cat "$R/err"; fail status; }
js "$R/status.json" 'return j.tasks.active.some((t)=>t.id==="docs-shop-api"&&t.lifecycle==="active")&&j.tasks.invalid===0' && G metrics --json > "$R/metrics.json" 2>&1 && js "$R/metrics.json" 'return j.tasks.total===7' && ok 'status and metrics count it like any task' || fail 'status/metrics'
G worktree list --json > "$R/wt.json" 2> "$R/err" && js "$R/wt.json" 'const g=j.find((x)=>x.group==="_workspace");return g&&g.worktrees.some((w)=>w.path===".worktrees/_workspace/docs-shop-api"&&w.managed)' && G worktree list > "$R/wt" 2>&1 && G worktree prune --merged --apply > "$R/prune" 2>&1 && grep -q 'a docs session' "$R/prune" && [[ -d $D ]] && ok 'worktree list shows it and worktree prune leaves it alone' || { cat "$R/wt" "$R/prune"; fail 'worktree list/prune'; }
refuses 'belongs to a docs session' G worktree create _workspace repository other && ok 'gojo worktree create does not take the workspace as a source' || fail 'worktree create'
(cd "$DOCS" && G worktree whoami --json) > "$R/who.json" 2> /dev/null && js "$R/who.json" 'return j.kind==="docs"&&j.task==="docs-shop-api"' && ok 'whoami inside the docs folder names the session' || fail whoami

# 5. The finish plan
G docs finish docs-shop-api > "$R/plan" 2>&1 && grep -q 'nothing to send' "$R/plan" && ok 'a session with only the generated README has nothing to send' || { cat "$R/plan"; fail 'nothing to send'; }
G docs finish docs-shop-api --apply > "$R/empty" 2>&1 && grep -q 'nothing to send' "$R/empty" && ! git -C "$SHOP" show-ref -q docs-shop-api && [[ ! -e $FAKE/gh.json ]] && ok 'and --apply says so without pushing' || { cat "$R/empty"; fail 'empty apply'; }
printf '# Architecture\n\n```mermaid\ngraph TD; A-->B\n```\n' > "$DOCS/ARCHITECTURE.md"; mkdir "$DOCS/flows"; echo 'graph TD; A-->B' > "$DOCS/flows/pay ment.mmd"
G docs finish shop/api > "$R/plan" 2>&1 || { cat "$R/plan"; fail plan; }
grep -q 'new  ARCHITECTURE.md' "$R/plan" && grep -q 'new  flows/pay ment.mmd' "$R/plan" && grep -q 'github (acme/shop-workspace), pull request into shop' "$R/plan" && [[ -n $(git -C "$D" status --porcelain) ]] && ! git -C "$SHOP" show-ref -q docs-shop-api && ok 'the plan lists the files and the provider and changes nothing' || { cat "$R/plan"; fail 'plan text'; }
echo 'x' > "$D/deploy.sh"
refuses 'only files in context/ can be sent' G docs finish shop/api --apply && [[ $(git -C "$D" rev-parse HEAD) == $(git -C "$SHOP" rev-parse shop) ]] && ok 'a changed file outside the context folder is refused before anything is committed' || fail outside
git -C "$D" add deploy.sh && git -C "$D" commit -qm code; refuses 'deploy.sh' G docs finish shop/api --apply && ok 'also when it is already committed' || fail 'outside, committed'
git -C "$D" reset -q --hard HEAD~1; [[ -f $DOCS/ARCHITECTURE.md ]] || fail 'reset lost the docs'
mv "$R/bin/gh" "$R/gh.away"; printf '#!/bin/sh\nexit 1\n' > "$R/bin/gh"; chmod +x "$R/bin/gh"
refuses 'gh is required' G docs finish shop/api --apply && [[ $(git -C "$D" rev-parse HEAD) == $(git -C "$SHOP" rev-parse shop) ]] && ok 'without gh nothing is committed' || fail 'no gh'
mv "$R/gh.away" "$R/bin/gh"

# 6. --apply: commit, push, one pull request
(cd "$WS/repos/shop/web" && G docs finish guide --json) > "$R/none.json" 2>/dev/null; js "$R/none.json" 'return j.docs.nothingToSend===true' && ok '--json reports the same plan' || fail 'plan json'
G docs finish shop/api --apply > "$R/apply" 2>&1 || { cat "$R/apply"; fail apply; }
[[ $(git -C "$SHOP" diff --name-only shop docs-shop-api | tr '\n' ' ') == 'context/repos/shop/api/ARCHITECTURE.md context/repos/shop/api/README.md context/repos/shop/api/flows/pay ment.mmd ' && $(git -C "$SHOP" rev-list --count shop..docs-shop-api) == 1 ]] && ok '--apply pushes one commit with only the docs' || { cat "$R/apply"; fail 'pushed files'; }
js "$FAKE/gh.json" 'const p=j[0];return j.length===1&&p.repo==="acme/shop-workspace"&&p.baseRefName==="shop"&&p.headRefName==="docs-shop-api"&&!p.isDraft&&p.reviewers.join()==="acme/docs-team,ann"&&p.title==="Docs for shop/api"&&p.body.includes("**shop/api**")&&p.body.includes("`ARCHITECTURE.md` (new)")&&!/Tests|Sibling|Merge order/.test(p.body)' && ok 'the pull request targets the team branch, asks the context reviewers and lists the docs' || fail 'pull request'
[[ -z $(git -C "$D" status --porcelain) ]] && snapshot | grep -v docs-shop-web-2 | diff "$R/before" - && ok 'the product repositories and the workspace itself are untouched' || fail 'touched'
G docs finish shop/api --apply > "$R/apply2" 2>&1 && js "$FAKE/gh.json" 'return j.length===1' && [[ $(git -C "$SHOP" rev-list --count shop..docs-shop-api) == 1 ]] && ok 'running it again changes nothing' || { cat "$R/apply2"; fail 'second apply'; }
refuses 'still open' G docs finish shop/api --cleanup && [[ -d $D ]] && ok '--cleanup before the merge keeps the worktree' || fail 'early cleanup'
echo '# Runbook' > "$DOCS/runbook.md"; G docs finish shop/api --apply > "$R/apply3" 2>&1 || { cat "$R/apply3"; fail 'update apply'; }
js "$FAKE/gh.json" 'return j.length===1&&j[0].body.includes("runbook.md")&&(j[0].body.match(/gojo:begin changes/g)||[]).length===1' && [[ $(git -C "$SHOP" rev-list --count shop..docs-shop-api) == 2 ]] && ok 'more docs update the same pull request' || fail 'updated PR'

# 7. Cleanup after a squash merge whose branch was deleted, then a new session
merge_pr docs-shop-api || fail 'merge helper'
echo late > "$DOCS/late.md"; refuses 'uncommitted changes' G docs finish shop/api --cleanup && [[ -f $DOCS/late.md ]] && ok 'cleanup keeps docs that were not sent' || fail 'late docs'
rm "$DOCS/late.md"; (cd "$DOCS" && refuses 'inside this worktree' G docs finish --cleanup) && ok 'and refuses from inside the worktree' || fail 'cwd inside'
G docs finish shop/api --cleanup > "$R/clean" 2>&1 || { cat "$R/clean"; fail cleanup; }
[[ ! -e $D && -z $(git -C "$WS" branch --list docs-shop-api) && -f $WS/.gojo/state/active/_workspace/repository/docs-shop-api/README.md ]] && js "$TASKS/docs-shop-api.json" 'return j.status==="merged"&&j.repos[0].cleanedAt' && ok '--cleanup after the merge removes the worktree and its branch, and keeps notes' || { cat "$R/clean"; fail 'cleanup result'; }
snapshot | grep -v docs-shop-web-2 | diff "$R/before" - && ok 'cleanup leaves the workspace as it was too' || fail 'workspace after cleanup'
G docs finish docs-shop-api --cleanup > "$R/clean2" 2>&1 && grep -q 'already cleaned up' "$R/clean2" && refuses 'no open docs session is about' G docs finish shop/web,a/b-c && ok 'cleaning up twice is harmless' || { cat "$R/clean2"; fail 'cleanup twice'; }
refuses 'already finished' G docs shop/api --name docs-shop-api && G docs shop/api --json > "$R/new.json" 2> /dev/null && js "$R/new.json" 'return j.id==="docs-shop-api-2"' && [[ -f $TREES/docs-shop-api-2/context/repos/shop/api/ARCHITECTURE.md ]] && ok 'a new session gets -2 and starts with the merged docs' || fail 'second session'

# 8. One pull request for two repositories
echo a > "$M/context/repos/shop/api/a.md"; echo w > "$M/context/repos/shop/web/w.md"
(cd "$M/context" && G docs finish --apply) > "$R/multi" 2>&1 || { cat "$R/multi"; fail 'multi apply from the docs worktree'; }
js "$FAKE/gh.json" 'const p=j.filter((x)=>x.headRefName==="docs-shop-api-and-1-more");return p.length===1&&p[0].body.includes("**shop/api**")&&p[0].body.includes("**shop/web**")&&!p[0].isDraft' && ok 'two repositories are one pull request, finished from the current directory' || fail 'multi PR'
G docs shop/web --name guide > /dev/null 2>&1; echo g > "$TREES/guide/context/repos/shop/web/g.md"
G docs finish guide --apply --draft > "$R/draft" 2>&1 && js "$FAKE/gh.json" 'return j.find((x)=>x.headRefName==="guide").isDraft===true' && ok '--draft opens a draft' || { cat "$R/draft"; fail draft; }

# 9. Which session is meant
refuses 'several docs sessions are open' G docs finish && ok 'without a name, several open sessions must be named' || fail 'ambiguous finish'
(cd "$WS/repos/a/b-c" && G docs finish --json) > "$R/here.json" 2> /dev/null; js "$R/here.json" 'return j.task.id==="docs-a-b-c-2"' && ok 'inside a code folder its own session is meant' || fail 'session of the code folder'
(cd "$WS/repos/shop/api" && GOJO_DOCS_DIR="$TREES/docs-shop-api-2/context/repos/shop/api" G docs finish --json) > "$R/here.json" 2> /dev/null; js "$R/here.json" 'return j.task.id==="docs-shop-api-2"' && ok 'GOJO_DOCS_DIR settles it between two' || fail 'GOJO_DOCS_DIR'
G docs finish docs-a-b-c-2 --cleanup > "$R/drop" 2>&1 && [[ ! -e $TREES/docs-a-b-c-2 && -z $(git -C "$WS" branch --list docs-a-b-c-2) ]] && ok 'an unused session is removed without a pull request' || { cat "$R/drop"; fail 'drop empty'; }

# 10. A deleted worktree folder, a merge of the team branch, a teammate on the team branch
D3=$TREES/docs-shop-web-3; echo kept > "$D3/context/repos/shop/web/kept.md"; git -C "$D3" add -A; git -C "$D3" commit -qm wip; rm -rf "$D3"
G docs shop/web --name docs-shop-web-3 > "$R/back" 2>&1 && [[ $(cat "$D3/context/repos/shop/web/kept.md") == kept ]] && ok 'a deleted worktree folder comes back with its commits' || { cat "$R/back"; fail restore; }
git clone -q -b shop "$SHOP" "$R/mate"; echo mate > "$R/mate/other.txt"; commit "$R/mate" 'teammate' ; git -C "$R/mate" push -q origin shop
git -C "$WS" fetch -q origin; git -C "$D3" merge -q --no-edit origin/shop > /dev/null
G docs finish docs-shop-web-3 --apply > "$R/merged" 2>&1 && js "$FAKE/gh.json" 'const p=j.find((x)=>x.headRefName==="docs-shop-web-3");return p.body.includes("kept.md")&&!p.body.includes("other.txt")' && ok 'files that came with the team branch are not taken for changes of the session' || { cat "$R/merged"; fail 'merged team branch'; }

# 11. gojo start --docs and gojo finish
G start ADO-12 --repos a-b/c --docs -m 'Payment docs' > "$R/sd" 2>&1 || { cat "$R/sd"; fail 'start --docs'; }
js "$TASKS/ADO-12.json" 'return j.kind==="docs"&&j.title==="Payment docs"&&j.docsRepos[0].ref==="a-b/c"&&!("docs" in j)' && grep -q 'claude --add-dir' "$R/sd" && ok 'gojo start --docs starts the same kind of session' || fail 'start --docs record'
G start ADO-12 > "$R/sd2" 2>&1 && grep -q resumed "$R/sd2" && ok 'gojo start resumes it without --docs' || { cat "$R/sd2"; fail 'start resume'; }
echo p > "$TREES/ADO-12/context/repos/a-b/c/p.md"
G finish ADO-12 > "$R/fd" 2>&1 && grep -q 'new  p.md' "$R/fd" && G finish ADO-12 --apply > "$R/fd" 2>&1 && js "$FAKE/gh.json" 'return j.find((x)=>x.headRefName==="ADO-12").title==="Payment docs"' && merge_pr ADO-12 && G finish ADO-12 --cleanup > "$R/fd" 2>&1 && [[ ! -e $TREES/ADO-12 ]] && ok 'gojo finish plans, applies and cleans it up' || { cat "$R/fd"; fail 'gojo finish'; }
refuses 'leave out --base' G start d2 --repos shop/api --docs --base origin/main && refuses '--order does not apply' G start d2 --repos shop/api --docs --order shop/api && refuses 'only applies to a docs session' G finish nothing --exclude '*.md' && ok 'options that do not fit are refused' || fail options

# 12. Scratch worktrees and harvest
G docs shop/api,shop/web --name try --scratch > "$R/try" 2>&1 || { cat "$R/try"; fail 'scratch start'; }
SA=$WS/.worktrees/shop/api/try-scratch; SW=$WS/.worktrees/shop/web/try-scratch; TD=$TREES/try/context/repos/shop
js "$TASKS/try.json" 'return j.scratch===true&&j.repos.length===1&&j.docsRepos[0].code===".worktrees/shop/api/try-scratch"&&/^[0-9a-f]{40}$/.test(j.docsRepos[0].scratchBase)' && [[ $(git -C "$SA" rev-parse HEAD) == $(git -C "$R/api.git" rev-parse main) ]] && grep -qF "cd $SA && claude --add-dir $TD/api --add-dir $TD/web --add-dir $SW" "$R/try" && ok '--scratch reads the code in throwaway worktrees of the declared branch' || { cat "$R/try"; fail 'scratch record'; }
echo 'console.log(1)' >> "$SA/app.js"; mkdir "$SA/build"; echo x > "$SA/build/out.md"
! git -C "$SA" push > "$R/push" 2>&1 && ! git -C "$SA" -c push.default=current push > "$R/push" 2>&1 && [[ -z $(git -C "$R/api.git" branch --list '*scratch*') ]] && ok 'a git push there fails' || { cat "$R/push"; fail 'scratch push'; }
G docs finish try > "$R/plan" 2>&1; grep -q 'shop/api, scratch worktree: no other docs' "$R/plan" && ok 'code changes and ignored files are not harvested' || { cat "$R/plan"; fail 'harvest noise'; }
mkdir -p "$SA/docs/flows"; echo '# Mine' > "$SA/docs/ARCHITECTURE.md"; echo 'graph LR; A-->B' > "$SA/docs/flows/sync.mmd"; echo '# api, longer' > "$SA/README.md"
echo '# Notes' > "$SA/notes.md"; git -C "$SA" add notes.md; git -C "$SA" commit -qm notes; ln -s /etc/hosts "$SA/link.md"; echo draft > "$SA/draft.md"; echo '# Setup' > "$SW/setup.md"
G docs finish try --json > "$R/plan.json" 2> /dev/null
js "$R/plan.json" 'const s=Object.fromEntries(j.docs.harvest.map((h)=>[`${h.ref}:${h.source}`,`${h.state} ${h.target}`]));return !j.ok&&Object.keys(s).length===6&&s["shop/api:docs/flows/sync.mmd"]==="copy context/repos/shop/api/flows/sync.mmd"&&s["shop/api:README.md"].startsWith("copy ")&&s["shop/api:notes.md"].startsWith("copy ")&&s["shop/web:setup.md"].startsWith("copy ")&&s["shop/api:docs/ARCHITECTURE.md"].startsWith("blocked ")' && ok 'the plan lists new, changed and committed docs, without a leading docs/, and no symlink' || fail 'harvest plan'
refuses 'docs/ARCHITECTURE.md from the scratch worktree differs from context/repos/shop/api/ARCHITECTURE.md' G docs finish try --apply && [[ ! -e $TD/api/notes.md && $(git -C "$TREES/try" status --porcelain) == '' ]] && ok 'a different file in the docs folder stops --apply before anything is copied' || fail 'harvest conflict'
refuses 'matches no doc' G docs finish try --apply --exclude 'nope/*' && refuses 'differs from' G docs finish try --apply --exclude '*.md' && ok '* stays in one folder, and an --exclude that matches nothing is refused' || fail 'exclude rules'
G docs finish try --apply --exclude 'docs/ARCH*.md' --exclude '**/draft.md' > "$R/ap" 2>&1 || { cat "$R/ap"; fail 'harvest apply'; }
[[ $(git -C "$SHOP" diff --name-only shop try | tr '\n' ' ') == 'context/repos/shop/api/README.md context/repos/shop/api/flows/sync.mmd context/repos/shop/api/notes.md context/repos/shop/web/setup.md ' && $(git -C "$SHOP" show try:context/repos/shop/api/README.md) == '# api, longer' ]] && ok '--apply copies them into the docs folders and sends them; --exclude leaves files out' || { cat "$R/ap"; fail 'harvested files'; }
echo 'edited by hand' >> "$TD/api/notes.md"; echo 'graph LR; A-->C' > "$SA/docs/flows/sync.mmd"; rm "$TD/web/setup.md"
G docs finish try --apply > "$R/ap" 2>&1 && git -C "$SHOP" show try:context/repos/shop/api/notes.md | grep -q 'by hand' && git -C "$SHOP" show try:context/repos/shop/api/flows/sync.mmd | grep -q C && ! git -C "$SHOP" cat-file -e try:context/repos/shop/web/setup.md 2> /dev/null && ! git -C "$SHOP" cat-file -e try:context/repos/shop/api/draft.md 2> /dev/null && [[ $(git -C "$SHOP" show try:context/repos/shop/api/ARCHITECTURE.md) != '# Mine' ]] && ok 'a file left out once stays out of later runs; they keep edits and deletions in the docs folder and follow a file nobody edited there' || { cat "$R/ap"; fail 'second harvest'; }
echo more >> "$SA/notes.md"; refuses 'notes.md from the scratch worktree differs' G docs finish try --apply && ok 'a file edited on both sides is never overwritten' || fail 'both edited'
head -c 1100000 /dev/zero | tr '\0' a > "$SA/huge.md"; refuses 'larger than 1 MiB' G docs finish try --apply && rm "$SA/huge.md" && echo '# Notes' > "$SA/notes.md" && ok 'a file over the size limit is refused' || fail 'huge file'
refuses 'still open' G docs finish try --cleanup && [[ -d $SA && -d $SW ]] && ok 'cleanup before the merge keeps the scratch worktrees' || fail 'early scratch cleanup'
merge_pr try; echo late > "$SW/late.md"
refuses 'docs that were not sent: late.md' G docs finish try --cleanup && [[ -f $SW/late.md && -d $TREES/try ]] && js "$TASKS/try.json" 'return j.status==="active"' && ok 'docs that were not sent keep the scratch worktree and the session' || fail 'unsent docs'
G docs finish try --cleanup --exclude late.md > "$R/cl" 2>&1 || { cat "$R/cl"; fail 'scratch cleanup'; }
[[ ! -e $SA && ! -e $SW && ! -e $TREES/try ]] && js "$TASKS/try.json" 'return j.status==="merged"&&j.scratch===false&&j.docsRepos[0].code==="repos/shop/api"' && snapshot | diff "$R/before" - && [[ -z $(git -C "$R/api.git" branch --list '*scratch*' 'try*') ]] && ok 'cleanup removes them with their branches; the main clones and their remotes never saw them' || { cat "$R/cl"; fail 'scratch left'; }
G start S-1 --repos a-b/c --docs --scratch > /dev/null 2> "$R/err" && js "$TASKS/S-1.json" 'return j.kind==="docs"&&j.scratch===true&&j.docsRepos[0].code.endsWith("S-1-scratch")' && G finish S-1 --cleanup > /dev/null 2>&1 && [[ ! -e $WS/.worktrees/a-b/c/S-1-scratch ]] && ok 'gojo start --docs --scratch and gojo finish do the same' || { cat "$R/err"; fail 'start --scratch'; }
# A folder deleted by hand, the declared branch pulled in, and a switch to another branch
G docs a-b/c --name spare > /dev/null 2>&1 && js "$TASKS/spare.json" 'return j.scratch===false' && G docs a-b/c --name spare --scratch > "$R/sp" 2>&1 && js "$TASKS/spare.json" 'return j.scratch===true' && ok '--scratch can be added to an open session' || { cat "$R/sp"; fail 'add scratch'; }
SP=$WS/.worktrees/a-b/c/spare-scratch; rm -rf "$SP"; G docs a-b/c --name spare > "$R/sp" 2>&1 && [[ -f $SP/app.js && $(git -C "$SP" branch --show-current) == spare-scratch ]] && ok 'a deleted scratch folder comes back' || { cat "$R/sp"; fail 'restore scratch'; }
git clone -q "$R/dash1.git" "$R/mate2"; echo up > "$R/mate2/upstream.md"; commit "$R/mate2" up; git -C "$R/mate2" push -q origin main; git -C "$SP" pull -q --ff-only origin main; git -C "$SP" fetch -q origin
[[ -f $SP/upstream.md ]] && G docs finish spare > "$R/sp" 2>&1 && grep -q 'nothing to send' "$R/sp" && ok 'docs pulled from the declared branch are not harvested' || { cat "$R/sp"; fail 'pulled docs'; }
(cd "$SP" && refuses 'inside this worktree' G docs finish spare --cleanup) && git -C "$SP" switch -qc real-work && refuses 'is on branch real-work' G docs finish spare --cleanup && [[ -d $SP && -d $TREES/spare ]] && ok 'a scratch worktree switched to other work is kept' || fail 'switched scratch'
git -C "$SP" switch -q spare-scratch; G docs finish spare --cleanup > "$R/sp" 2>&1 && [[ ! -e $SP && ! -e $TREES/spare && -n $(git -C "$WS/repos/a-b/c" branch --list real-work) ]] && ok 'an unused scratch session is removed' || { cat "$R/sp"; fail 'drop scratch session'; }
git -C "$WS/repos/a/b-c" branch docs-a-b-c-3-scratch; G docs a/b-c --scratch --json > "$R/n.json" 2> "$R/err" && js "$R/n.json" 'return j.id==="docs-a-b-c-4"' && G docs finish docs-a-b-c-4 --cleanup > /dev/null 2>&1 && ok 'a taken scratch branch means the next name' || { cat "$R/err"; fail 'scratch free name'; }
mv "$R/web.git" "$R/web.away"; ! G docs shop/api,shop/web --name half --scratch > "$R/half" 2>&1 && [[ ! -e $TREES/half && ! -e $WS/.worktrees/shop/api/half-scratch && ! -e $TASKS/half.json && -z $(git -C "$WS/repos/shop/api" branch --list 'half*')$(git -C "$WS" branch --list half) ]] && ok 'a start that fails half-way leaves nothing behind' || { cat "$R/half"; fail rollback; }
mv "$R/web.away" "$R/web.git"
refuses 'matches no doc' G docs finish docs-shop-api-2 --exclude '*.md' && ok '--exclude needs a scratch worktree' || fail '--exclude without scratch'

# 13. Docs the workspace's .gitignore matches
git clone -q -b shop "$SHOP" "$R/ign"; printf 'build/\n*.local.md\n.DS_Store\n' >> "$R/ign/.gitignore"; commit "$R/ign" ignore; git -C "$R/ign" push -q origin shop
start() { G docs "$2" --name "$1" "${@:3}" > "$R/start" 2>&1 || { cat "$R/start"; fail "start $1"; }; } # start NAME REPOS [OPTIONS]
start ign a-b/c; IG=$TREES/ign/context; mkdir "$IG/repos/a-b/c/build"; echo '# Build' > "$IG/repos/a-b/c/build/pipeline.md"; echo '# Mine' > "$IG/plan.local.md"; touch "$IG/.DS_Store"
G docs finish ign > "$R/ig1" 2>&1; G docs finish ign --apply > "$R/ig2" 2>&1
for f in ig1 ig2; do grep -q 'the only docs here are ignored' "$R/$f" && grep -q 'not sent: .*build/pipeline.md.*plan.local.md\|not sent: .*plan.local.md.*build/pipeline.md' "$R/$f" || { cat "$R/$f"; fail "ignored docs in $f"; }; done; ok 'docs that .gitignore matches are named when there is nothing to send'
refuses 'never sent.*build/pipeline.md' G docs finish ign --cleanup && refuses 'never sent.*plan.local.md' G docs finish ign --cleanup --exclude 'build/*' && [[ -f $IG/repos/a-b/c/build/pipeline.md && -f $IG/plan.local.md ]] && ok 'they keep the worktree at cleanup, wherever they are in the context folder' || fail 'ignored docs deleted'
G docs finish ign --cleanup --exclude 'build/*' --exclude 'context/*.local.md' > "$R/ig" 2>&1 && [[ ! -e $TREES/ign ]] && ok '--exclude drops them; .DS_Store never keeps a worktree' || { cat "$R/ig"; fail 'ignored exclude'; }
start ign2 a-b/c; IG=$TREES/ign2/context/repos/a-b/c; echo ok > "$IG/ok.md"; mkdir "$IG/build"; echo lost > "$IG/build/x.md"
G docs finish ign2 --apply > "$R/ig" 2>&1 && merge_pr ign2 && refuses 'never sent.*build/x.md' G docs finish ign2 --cleanup && [[ -f $IG/build/x.md ]] && rm "$IG/build/x.md" && G docs finish ign2 --cleanup > "$R/ig" 2>&1 && [[ ! -e $TREES/ign2 ]] && ok 'the same after the merge' || { cat "$R/ig" "$R/out"; fail 'ignored after merge'; }

# 14. Teammates on the same branch
tip() { git -C "$SHOP" rev-parse "$1"; }
mutations() { grep -c '"create"\|"edit"' "$FAKE/calls"; }
mate() { rm -rf "$R/m"; git clone -q -b "$1" "$SHOP" "$R/m"; } # mate BRANCH: a fresh clone at R/m
start pair a-b/c; P=$TREES/pair/context/repos/a-b/c; printf 'one\ntwo\n' > "$P/a.md"; G docs finish pair --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'pair apply'; }
git clone -q -b shop "$SHOP" "$R/ci"; echo ci > "$R/ci/ci.yml"; commit "$R/ci" ci; git -C "$R/ci" push -q origin shop
mate pair; git -C "$R/m" merge -q --no-edit origin/shop > /dev/null; echo fix > "$R/m/context/repos/a-b/c/fix.md"; commit "$R/m" 'review fix'; git -C "$R/m" push -q
echo b > "$P/b.md"; G docs finish pair > "$R/p" 2>&1 && grep -q 'commit(s) of somebody else; --apply merges them' "$R/p" && ok 'the plan sees what a teammate pushed, without a git fetch' || { cat "$R/p"; fail 'behind plan'; }
theirs=$(tip pair); G docs finish pair --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'behind apply'; }
git -C "$SHOP" merge-base --is-ancestor "$theirs" pair && git -C "$SHOP" cat-file -e pair:context/repos/a-b/c/b.md && [[ -f $P/fix.md ]] && js "$FAKE/gh.json" 'const p=j.filter((x)=>x.headRefName==="pair");return p.length===1&&p[0].body.includes("b.md")&&!p[0].body.includes("ci.yml")' && ok '--apply merges it, keeps their commits and updates the same pull request' || { cat "$R/p"; fail 'merged teammate'; }
n=$(mutations); cp "$TASKS/pair.json" "$R/pair.json"; G docs finish pair > "$R/p" 2>&1 && grep -q 'everything is sent' "$R/p" && G docs finish pair --apply > "$R/p" 2>&1 && grep -q 'already sent' "$R/p" && cmp -s "$TASKS/pair.json" "$R/pair.json" && [[ $(mutations) == "$n" ]] && ok 'then everything is sent, and a second --apply does nothing' || { cat "$R/p"; fail 'quiet second apply'; }
mate pair; printf 'one\nTHEIRS\n' > "$R/m/context/repos/a-b/c/a.md"; commit "$R/m" theirs; git -C "$R/m" push -q; theirs=$(tip pair); printf 'one\nOURS\n' > "$P/a.md"
refuses "conflict.*edit context/repos/a-b/c/a.md in $TREES/pair.*then run gojo docs finish pair --apply again" G docs finish pair --apply && [[ $(tip pair) == "$theirs" ]] && grep -q OURS "$P/a.md" && ok 'a conflict names the file and the next step, and pushes nothing' || { cat "$R/out"; fail conflict; }
refuses 'not resolved: edit context/repos/a-b/c/a.md' G docs finish pair --apply && refuses 'not resolved' G docs finish pair && [[ $(tip pair) == "$theirs" ]] && ok 'an unresolved conflict is never sent' || fail 'unresolved sent'
printf 'one\nBOTH\n' > "$P/a.md"; G docs finish pair --apply > "$R/p" 2>&1 && [[ $(git -C "$SHOP" show pair:context/repos/a-b/c/a.md) == $'one\nBOTH' ]] && git -C "$SHOP" merge-base --is-ancestor "$theirs" pair && [[ -z $(git -C "$TREES/pair" status --porcelain) ]] && ok 'with the file edited, --apply finishes the merge and sends it' || { cat "$R/p"; fail 'resolved conflict'; }
mate pair; echo last > "$R/m/context/repos/a-b/c/last.md"; commit "$R/m" last; git -C "$R/m" push -q; merge_pr pair
G docs finish pair --cleanup > "$R/p" 2>&1 && [[ ! -e $TREES/pair && -z $(git -C "$WS" branch --list pair) ]] && ok 'a commit a teammate added right before the merge does not stop the cleanup' || { cat "$R/p"; fail 'cleanup after teammate'; }

# Merged with a teammate's commit before the last push: that push is in no merge
start late a-b/c; L=$TREES/late/context/repos/a-b/c; echo 1 > "$L/late1.md"; G docs finish late --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'late start'; }
mv "$R/bin/gh" "$R/bin/gh-real"; printf '#!/bin/sh\n"%s/bin/gh-real" "$@"; rc=$?\n[ "$2" = view ] && [ ! -e "$FAKE/merged" ] && { touch "$FAKE/merged"; bash "$FAKE/merge-late"; }\nexit $rc\n' "$R" > "$R/bin/gh"; chmod +x "$R/bin/gh"
{ declare -f merge_pr; echo "R='$R' SHOP='$SHOP' FAKE='$FAKE'; exec > /dev/null 2>&1; git clone -q -b late \"\$SHOP\" \"\$R/lm\"; echo t > \"\$R/lm/context/repos/a-b/c/t.md\"; git -C \"\$R/lm\" add -A; git -C \"\$R/lm\" commit -qm t; git -C \"\$R/lm\" push -q; merge_pr late; sleep 1.2"; } > "$FAKE/merge-late"
echo 2 > "$L/late2.md"; G docs finish late --apply > "$R/p" 2>&1; mv "$R/bin/gh-real" "$R/bin/gh"
[[ -e $FAKE/merged ]] && js "$FAKE/gh.json" 'return j.find((x)=>x.headRefName==="late").state==="MERGED"' && git -C "$SHOP" cat-file -e late:context/repos/a-b/c/late2.md && ! G docs finish late --cleanup > "$R/p" 2>&1 && [[ -f $L/late2.md ]] && ok 'docs pushed after the merge are not taken for merged' || { cat "$R/p"; fail 'late push cleaned up'; }
# A picture changed on both sides has no conflict markers
start pic a-b/c; PI=$TREES/pic/context/repos/a-b/c; printf 'PNG\0one' > "$PI/d.png"; echo d > "$PI/d.md"; G docs finish pic --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'pic start'; }
mate pic; printf 'PNG\0theirs' > "$R/m/context/repos/a-b/c/d.png"; commit "$R/m" pic; git -C "$R/m" push -q; printf 'PNG\0ours' > "$PI/d.png"
refuses 'd.png: Git could not combine both versions' env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=merge.ff GIT_CONFIG_VALUE_0=only node "$B/gojo.mjs" docs finish pic --apply && G docs finish pic > "$R/p" 2>&1 && grep -q 'd.png was changed on both sides; the version in the folder now is the one that is sent' "$R/p" && G docs finish pic --apply > "$R/p" 2>&1 && grep -q 'd.png was changed on both sides' "$R/p" && ok 'a conflict without markers is named until it is sent, also with merge.ff=only' || { cat "$R/out" "$R/p"; fail 'picture conflict'; }

# A second member, with the clone gojo clone --team makes: one branch only
W2=$R/ws2; git clone -q --branch shop --single-branch "$SHOP" "$W2"; git -C "$W2" remote set-url origin git@github.com:acme/shop-workspace.git
for pair in shop/api:api shop/web:web a-b/c:dash1; do mkdir -p "$W2/repos/$(dirname "${pair%%:*}")"; [[ ! -d $W2/repos/${pair%%:*} ]] || rmdir "$W2/repos/${pair%%:*}"; git clone -q "$R/${pair##*:}.git" "$W2/repos/${pair%%:*}"; done
G2() { node "$B/gojo.mjs" "$@" --workspace "$W2"; }
G2 docs shop/web --json > "$R/b.json" 2> "$R/err" && js "$R/b.json" 'return j.id==="docs-shop-web-2"' && ok 'a name on origin is seen from a clone of one branch' || { cat "$R/err"; fail 'single-branch name'; }
for n in idle clash; do G2 docs shop/api --name $n > "$R/b" 2>&1 || { cat "$R/b"; fail "bob $n"; }; start $n shop/api; echo "$n by Ann" > "$TREES/$n/context/repos/shop/api/ann.md"; G docs finish $n --apply > "$R/p" 2>&1 || { cat "$R/p"; fail "ann $n"; }; done
G2 docs finish idle > "$R/b" 2>&1 && ! grep -q 'pull request:' "$R/b" && G2 docs finish idle --cleanup > "$R/b" 2>&1 && [[ ! -e $W2/.worktrees/_workspace/idle ]] && ok "an empty session whose name somebody else took is removed; their pull request is not shown as its own" || { cat "$R/b"; fail 'foreign empty cleanup'; }
BD=$W2/.worktrees/_workspace/clash; echo bob > "$BD/context/repos/shop/api/bob.md"; ann=$(tip clash)
G2 docs finish clash > "$R/b" 2>&1 && ! grep -q 'pull request:' "$R/b" && grep -q 'pushed by somebody else; this session will use clash-2' "$R/b" && ok 'the plan says which branch it will use instead' || { cat "$R/b"; fail 'foreign plan'; }
G2 docs finish clash --apply > "$R/b" 2>&1 && grep -q 'is now clash-2' "$R/b" && [[ $(tip clash) == "$ann" ]] && js "$FAKE/gh.json" 'return ["clash","clash-2"].every((b)=>j.filter((x)=>x.headRefName===b).length===1)&&!j.find((x)=>x.headRefName==="clash").body.includes("bob.md")' && git -C "$SHOP" cat-file -e clash-2:context/repos/shop/api/bob.md && ok '--apply takes the next free branch and leaves theirs alone' || { cat "$R/b"; fail 'foreign apply'; }
n=$(mutations); before=$(tip clash-2); G2 docs finish clash > "$R/b" 2>&1 && grep -q 'everything is sent' "$R/b" && G2 docs finish clash --apply > "$R/b" 2>&1 && grep -q 'already sent' "$R/b" && [[ $(mutations) == "$n" && $(tip clash-2) == "$before" ]] && G2 docs shop/api --name clash > "$R/b" 2>&1 && grep -q 'branch clash-2' "$R/b" && ok 'a clone of one branch knows that everything is sent; the session keeps its name' || { cat "$R/b"; fail 'single-branch second apply'; }
start away shop/web; start away2 shop/web; echo x > "$TREES/away2/context/repos/shop/web/x.md"; H=$(git -C "$TREES/away2" rev-parse HEAD); mv "$SHOP" "$SHOP.away"
refuses 'its state is unknown' G docs finish away2 && refuses 'its state is unknown' G docs finish away2 --apply && [[ $(git -C "$TREES/away2" rev-parse HEAD) == "$H" ]] && G docs finish away --cleanup > "$R/p" 2>&1 && [[ ! -e $TREES/away ]] && ok 'when origin cannot be asked the state is unknown: nothing is committed or sent, and an empty session can still go' || { cat "$R/out" "$R/p"; fail offline; }
mv "$SHOP.away" "$SHOP"; rm "$TREES/away2/context/repos/shop/web/x.md"; G docs finish away2 --cleanup > /dev/null 2>&1

# 15. What earlier commits touched
start hist a-b/c; HI=$TREES/hist; echo k=v > "$HI/oops.env"; echo k=v > "$HI/context/oops.env"; echo d > "$HI/context/repos/a-b/c/d.md"; commit "$HI" oops; git -C "$HI" rm -q oops.env context/oops.env; git -C "$HI" commit -qm undo; bad=$(git -C "$HI" rev-parse --short=12 HEAD~1)
refuses "commit $bad touches context/oops.env, oops.env" G docs finish hist --apply && ! git -C "$SHOP" show-ref -q hist && ok 'a file outside the rules is not pushed because a later commit removed it' || { cat "$R/out"; fail 'stray commit pushed'; }
fix=$(sed -n 's/.*run yourself: \(git .*\); --apply then.*/\1/p' "$R/out" | head -1); [[ -n $fix ]] && eval "$fix" && G docs finish hist --apply > "$R/p" 2>&1 && [[ $(git -C "$SHOP" log --format= --name-only shop..hist | sort -u | grep -v '^$' | tr '\n' ' ') == 'context/repos/a-b/c/d.md ' ]] && ok 'the step it names sends the docs without those commits' || { cat "$R/p"; fail 'stray fix'; }

start hist2 a-b/c; HI=$TREES/hist2; echo d > "$HI/context/repos/a-b/c/d2.md"; G docs finish hist2 --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'hist2'; }
mate hist2; echo fix > "$R/m/context/repos/a-b/c/fix2.md"; commit "$R/m" fix; git -C "$R/m" push -q; echo k > "$HI/oops.env"; echo e > "$HI/context/repos/a-b/c/e2.md"; commit "$HI" oops; git -C "$HI" rm -q oops.env; git -C "$HI" commit -qm undo
refuses 'touches oops.env' G docs finish hist2 --apply; fix=$(sed -n 's/.*run yourself: \(git .*\); --apply then.*/\1/p' "$R/out" | head -1); [[ -n $fix ]] && eval "$fix" && G docs finish hist2 --apply > "$R/p" 2>&1 && git -C "$SHOP" cat-file -e hist2:context/repos/a-b/c/fix2.md && git -C "$SHOP" cat-file -e hist2:context/repos/a-b/c/e2.md && ok 'and it keeps what a teammate pushed in the meantime' || { cat "$R/p"; fail 'stray fix reverted a teammate'; }

# 16. Starting scratch while --apply runs
start race shop/web; echo r > "$TREES/race/context/repos/shop/web/r.md"; mv "$R/bin/gh" "$R/bin/gh-real"
printf '#!/bin/sh\n[ "$2" = create ] && { touch "$FAKE/creating"; sleep 3; }\nexec "%s/bin/gh-real" "$@"\n' "$R" > "$R/bin/gh"; chmod +x "$R/bin/gh"
G docs finish race --apply > "$R/p" 2>&1 & job=$!
for _ in $(seq 100); do [[ -e $FAKE/creating ]] && break; sleep 0.1; done
G docs shop/web --name race --scratch > "$R/s" 2>&1; rc=$?; wait $job; mv "$R/bin/gh-real" "$R/bin/gh"
[[ $rc == 0 ]] && js "$TASKS/race.json" 'return j.scratch===true&&j.docsRepos[0].code===".worktrees/shop/web/race-scratch"&&/^[0-9a-f]{40}$/.test(j.docsRepos[0].scratchBase)&&j.repos[0].pr.number>0&&Boolean(j.repos[0].finish.pushedAt)' && ok 'neither loses what the other wrote in the record' || { cat "$R/p" "$R/s"; fail 'record race'; }

# 17. Links in generated docs
start links shop/api --scratch; LS=$WS/.worktrees/shop/api/links-scratch; LD=$TREES/links/context/repos/shop/api; mkdir -p "$LS/docs/img" "$LS/assets"
echo '<svg/>' > "$LS/docs/img/a.svg"; echo png > "$LS/docs/img/b c.png"; echo jpg > "$LS/docs/img/d.jpg"; echo '<svg/>' > "$LS/assets/up.svg"; mkdir "$R/private"; echo secret > "$R/private/s.png"; ln -s "$R/private" "$LS/docs/linked"
printf '# Sys\n[app](../app.js) [gone](gone.md)\n![a](img/a.svg) ![b](<img/b c.png>)\n<img src="img/d.jpg"> ![up](../assets/up.svg) ![s](linked/s.png)\n' > "$LS/docs/SYS.md"; printf '# Top\n![a](docs/img/a.svg)\n' > "$LS/TOP.md"
G docs finish links --json > "$R/l.json" 2> /dev/null; js "$R/l.json" 'const t=j.docs.harvest.filter((h)=>h.state==="copy").map((h)=>h.target.replace("context/repos/shop/api/","")).sort();const w=j.warnings.join("\n");return j.ok&&t.join()==="SYS.md,TOP.md,docs/img/a.svg,img/a.svg,img/b c.png"&&/docs\/SYS.md shows docs\/img\/d.jpg, which is not copied: only/.test(w)&&/assets\/up.svg, which is not copied: the link leads out/.test(w)&&/linked\/s.png, which is not copied: it is behind a symbolic link/.test(w)' && ok 'images a harvested doc shows come along; the plan names the ones that cannot' || fail 'harvested images'
G docs finish links --apply > "$R/l" 2>&1 && grep -q 'broken link: gone.md' "$R/l" && [[ -f "$LD/img/b c.png" ]] && git -C "$SHOP" cat-file -e "links:context/repos/shop/api/docs/img/a.svg" && ok 'a broken link is a warning and does not stop --apply' || { cat "$R/l"; fail 'broken link blocks'; }

# 18. A start that is killed half-way
real=$(command -v git)
kill_at() { # kill_at N COMMAND...: kill gojo right after its Nth git worktree add
  printf '#!/bin/sh\n"%s" "$@"; rc=$?\ncase " $* " in *" worktree add "*) echo x >> "$FAKE/adds"; [ "$(wc -l < "$FAKE/adds")" -eq %s ] && kill -9 $PPID;; esac\nexit $rc\n' "$real" "$1" > "$R/bin/git"; chmod +x "$R/bin/git"; rm -f "$FAKE/adds"; shift; ("$@") > /dev/null 2>&1; local rc=$?; rm "$R/bin/git"; hash -r; [[ $rc -ne 0 ]]; }
kill_at 1 G docs a-b/c,shop/api && [[ -d $TREES/docs-a-b-c-and-1-more-2 || -d $TREES/docs-a-b-c-and-1-more ]] && G docs list > "$R/k" 2>&1 && grep -q 'a-b/c, shop/api' "$R/k" && G docs shop/api,a-b/c --json > "$R/k.json" 2> "$R/err" && js "$R/k.json" 'return !j.starting&&/^docs-a-b-c-and-1-more(-2)?$/.test(j.id)&&j.repos[0].baseCommit.length===40' && [[ $(ls -d "$TREES"/docs-a-b-c-and-1-more* | wc -l) -eq 2 ]] && ok 'the next run completes a start that was killed, instead of starting another' || { cat "$R/err" "$R/k"; ls "$TREES"; fail 'killed start'; }
kill_at 2 G docs shop/web --name cut --scratch && G docs shop/web --name cut > "$R/k" 2>&1 && js "$TASKS/cut.json" 'return j.scratch===true&&!j.starting&&j.docsRepos[0].code===".worktrees/shop/web/cut-scratch"&&j.docsRepos[0].scratchBase.length===40' && G docs finish cut --cleanup > "$R/k" 2>&1 && [[ ! -e $WS/.worktrees/shop/web/cut-scratch && ! -e $TREES/cut ]] && ok 'also with a scratch worktree' || { cat "$R/k"; fail 'killed scratch start'; }

# 19. Damaged records, and one read per hook call
echo '{"schema":1,"kind":"docs","id":"bad1","branch":"b","status":"active","repos":{},"docsRepos":[]}' > "$TASKS/bad1.json"
echo '{"schema":1,"kind":"docs","id":"bad2","branch":"b","status":"active","repos":[{"ref":"_workspace/repository","path":".worktrees/x"}],"docsRepos":[null]}' > "$TASKS/bad2.json"
printf '{"cwd":"%s","tool_name":"Write","tool_input":{"file_path":"%s/wiki/a.md","content":"x"}}' "$WS" "$WS" | G hook pre-tool-use > "$R/hook" 2>&1; ! grep -q 'deny' "$R/hook" && ok 'a damaged docs record does not block other writes' || { cat "$R/hook"; fail 'damaged record blocks writes'; }
G docs list --json > "$R/d.json" 2> "$R/err" && js "$R/d.json" 'return j.length>3&&!j.some((s)=>/^bad/.test(s.name))' && ok 'gojo docs list skips it' || { cat "$R/err"; fail 'damaged record in list'; }
G status --json > "$R/d.json" 2> "$R/err" && js "$R/d.json" 'return j.tasks.invalid===1||j.tasks.active.length>3' && ok 'and so does gojo status' || { cat "$R/err"; fail 'damaged record in status'; }
rm "$TASKS/bad1.json" "$TASKS/bad2.json"
node --input-type=module - "$B" "$WS" <<'JS' && ok 'readDocsSessionsOnce reads the records once' || fail 'one read'
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const [bundle, ws] = process.argv.slice(2);
const { openDocsSessions, readDocsSessionsOnce } = await import(pathToFileURL(`${bundle}/src/docs-sessions.mjs`));
const real = fs.readFileSync; let reads = 0;
fs.readFileSync = (...args) => { reads += 1; return real(...args); };
const all = openDocsSessions(ws); const one = reads; reads = 0;
readDocsSessionsOnce(() => { for (let i = 0; i < 50; i += 1) if (openDocsSessions(ws).length !== all.length) process.exit(1); });
const inside = reads; reads = 0; openDocsSessions(ws);
if (!(all.length && one && inside === one && reads === one)) { console.error({ one, inside, after: reads }); process.exit(1); }
JS

# 20. Azure DevOps, another host, and a workspace nobody published
git -C "$WS" remote set-url origin git@ssh.dev.azure.com:v3/acme/Shop/shop-workspace; git config --global "url.$SHOP.insteadOf" git@ssh.dev.azure.com:v3/acme/Shop/shop-workspace
echo z > "$TREES/docs-a-b-c/context/repos/a-b/c/z.md"
G docs finish docs-a-b-c --apply > "$R/az" 2>&1 && js "$FAKE/az.json" 'const p=j[0];return p.repository==="shop-workspace"&&p.project==="Shop"&&p.targetRefName==="refs/heads/shop"&&p.reviewers.join()==="acme/docs-team,ann"' && grep -q 'https://dev.azure.com/acme/Shop/_git/shop-workspace/pullrequest/500' "$R/az" && ok 'Azure DevOps works the same way' || { cat "$R/az"; fail azure; }
git -C "$WS" remote set-url origin https://git.example.com/acme/shop.git; git config --global "url.$SHOP.insteadOf" https://git.example.com/acme/shop.git
echo n > "$TREES/docs-shop-api-2/context/repos/shop/api/n.md"; H=$(git -C "$TREES/docs-shop-api-2" rev-parse HEAD)
refuses 'GitHub and Azure DevOps only' G docs finish docs-shop-api-2 --apply && [[ $(git -C "$TREES/docs-shop-api-2" rev-parse HEAD) == "$H" ]] && ok 'another Git host is refused before anything is committed' || fail 'other host'
new_ws() { mkdir -p "$R/$1/repos/shop"; cp "$R/seed/domain.json" "$R/$1/"; git clone -q "$R/api.git" "$R/$1/repos/shop/api"; }
new_ws plain; new_ws local; git -C "$R/local" init -qb shop; new_ws unpublished; git -C "$R/unpublished" init -qb shop; git init -q --bare "$R/blank.git"; git -C "$R/unpublished" remote add origin "$R/blank.git"
refuses 'is not a Git repository' G docs shop/api --workspace "$R/plain" && refuses 'has no origin remote' G docs shop/api --workspace "$R/local" && refuses 'has no branch shop on origin' G docs shop/api --workspace "$R/unpublished" && [[ ! -e $R/unpublished/.worktrees && -z $(ls "$R/unpublished/.gojo/state/tasks" 2> /dev/null) ]] && ok 'a workspace without a published team branch gets a clear error and nothing is created' || fail unpublished

# 21. A 0.41.0 workspace: no teamName, docs/ as the context folder
git init -qb trunk "$R/old-seed"; python3 -I - "$R/seed/domain.json" "$R/old-seed/domain.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d.pop('teamName'); d.pop('context'); json.dump(d, open(sys.argv[2], 'w'))
PY
commit "$R/old-seed" init; git clone -q --bare "$R/old-seed" "$R/old.git"; git clone -q "$R/old.git" "$R/old"; mkdir -p "$R/old/repos/shop"; git clone -q "$R/api.git" "$R/old/repos/shop/api"; git -C "$R/old" switch -qc side
G docs shop/api --json --workspace "$R/old" > "$R/old.json" 2> "$R/err" && js "$R/old.json" 'return j.repos[0].base==="trunk"&&j.docsRepos[0].docs==="docs/repos/shop/api"' && [[ -f $R/old/.worktrees/_workspace/docs-shop-api/docs/repos/shop/api/README.md ]] && ok 'without teamName the default branch of origin is the team branch, and docs/ stays the context folder' || { cat "$R/err"; fail 'old workspace'; }
echo "docs-command: $pass checks passed"
