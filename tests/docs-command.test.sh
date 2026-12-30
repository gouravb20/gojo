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
  node -e 'const fs=require("fs"),f=process.argv[1],a=JSON.parse(fs.readFileSync(f));for(const p of a)if(p.headRefName===process.argv[2]&&p.state==="OPEN"){p.state="MERGED";p.headRefOid=process.argv[3];p.mergedAt="2026-02-02T00:00:00Z"}fs.writeFileSync(f,JSON.stringify(a))' "$FAKE/gh.json" "$1" "$(git -C "$SHOP" rev-parse "$1")"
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

# 12. Azure DevOps, another host, and a workspace nobody published
git -C "$WS" remote set-url origin git@ssh.dev.azure.com:v3/acme/Shop/shop-workspace; git config --global "url.$SHOP.insteadOf" git@ssh.dev.azure.com:v3/acme/Shop/shop-workspace
echo z > "$TREES/docs-a-b-c/context/repos/a-b/c/z.md"
G docs finish docs-a-b-c --apply > "$R/az" 2>&1 && js "$FAKE/az.json" 'const p=j[0];return p.repository==="shop-workspace"&&p.project==="Shop"&&p.targetRefName==="refs/heads/shop"&&p.reviewers.join()==="acme/docs-team,ann"' && grep -q 'https://dev.azure.com/acme/Shop/_git/shop-workspace/pullrequest/500' "$R/az" && ok 'Azure DevOps works the same way' || { cat "$R/az"; fail azure; }
git -C "$WS" remote set-url origin https://git.example.com/acme/shop.git; git config --global "url.$SHOP.insteadOf" https://git.example.com/acme/shop.git
echo n > "$TREES/docs-shop-api-2/context/repos/shop/api/n.md"; H=$(git -C "$TREES/docs-shop-api-2" rev-parse HEAD)
refuses 'GitHub and Azure DevOps only' G docs finish docs-shop-api-2 --apply && [[ $(git -C "$TREES/docs-shop-api-2" rev-parse HEAD) == "$H" ]] && ok 'another Git host is refused before anything is committed' || fail 'other host'
new_ws() { mkdir -p "$R/$1/repos/shop"; cp "$R/seed/domain.json" "$R/$1/"; git clone -q "$R/api.git" "$R/$1/repos/shop/api"; }
new_ws plain; new_ws local; git -C "$R/local" init -qb shop; new_ws unpublished; git -C "$R/unpublished" init -qb shop; git init -q --bare "$R/blank.git"; git -C "$R/unpublished" remote add origin "$R/blank.git"
refuses 'is not a Git repository' G docs shop/api --workspace "$R/plain" && refuses 'has no origin remote' G docs shop/api --workspace "$R/local" && refuses 'has no branch shop on origin' G docs shop/api --workspace "$R/unpublished" && [[ ! -e $R/unpublished/.worktrees && -z $(ls "$R/unpublished/.gojo/state/tasks" 2> /dev/null) ]] && ok 'a workspace without a published team branch gets a clear error and nothing is created' || fail unpublished

# 13. A 0.41.0 workspace: no teamName, docs/ as the context folder
git init -qb trunk "$R/old-seed"; python3 -I - "$R/seed/domain.json" "$R/old-seed/domain.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d.pop('teamName'); d.pop('context'); json.dump(d, open(sys.argv[2], 'w'))
PY
commit "$R/old-seed" init; git clone -q --bare "$R/old-seed" "$R/old.git"; git clone -q "$R/old.git" "$R/old"; mkdir -p "$R/old/repos/shop"; git clone -q "$R/api.git" "$R/old/repos/shop/api"; git -C "$R/old" switch -qc side
G docs shop/api --json --workspace "$R/old" > "$R/old.json" 2> "$R/err" && js "$R/old.json" 'return j.repos[0].base==="trunk"&&j.docsRepos[0].docs==="docs/repos/shop/api"' && [[ -f $R/old/.worktrees/_workspace/docs-shop-api/docs/repos/shop/api/README.md ]] && ok 'without teamName the default branch of origin is the team branch, and docs/ stays the context folder' || { cat "$R/err"; fail 'old workspace'; }
echo "docs-command: $pass checks passed"
