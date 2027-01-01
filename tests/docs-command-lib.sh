#!/bin/bash
# Shared by the docs-command suites, which source it: a temp folder with a published
# workspace, its product clones and helpers. Everything is local: bare Git remotes on
# disk, a sandbox HOME, stateful gh/az fakes and a fake claude on PATH.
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
merge_pr() { # merge_pr BRANCH [keep] [commit]: squash (or merge) into the team branch, delete the branch unless kept
  local tmp="$R/merge-$RANDOM$RANDOM"
  git clone -q -b shop "$SHOP" "$tmp" || return 1
  if [[ ${3:-} == commit ]]; then git -C "$tmp" merge -q --no-ff --no-edit "origin/$1" > /dev/null || return 1
  else git -C "$tmp" merge -q --squash "origin/$1" > /dev/null 2>&1 && git -C "$tmp" commit -qm "squash $1" || return 1; fi
  git -C "$tmp" push -q origin shop || return 1
  node -e 'const fs=require("fs"),f=process.argv[1],a=JSON.parse(fs.readFileSync(f));for(const p of a)if(p.headRefName===process.argv[2]&&p.state==="OPEN"){p.state="MERGED";p.headRefOid=process.argv[3];p.mergedAt=new Date(Date.now()+1000).toISOString()}fs.writeFileSync(f,JSON.stringify(a))' "$FAKE/gh.json" "$1" "$(git -C "$SHOP" rev-parse "$1")"
  [[ ${2:-} == keep ]] || git -C "$SHOP" branch -qD "$1"
}
start() { G docs "$2" --name "$1" "${@:3}" > "$R/start" 2>&1 || { cat "$R/start"; fail "start $1"; }; } # start NAME REPOS [OPTIONS]

tip() { git -C "$SHOP" rev-parse "$1"; }
mutations() { grep -c '"create"\|"edit"' "$FAKE/calls"; }
mate() { rm -rf "$R/m"; git clone -q -b "$1" "$SHOP" "$R/m"; } # mate BRANCH: a fresh clone at R/m
# second_member: a clone of one branch at W2, as gojo clone --team makes it, for G2
second_member() {
  W2=$R/ws2; git clone -q --branch shop --single-branch "$SHOP" "$W2"; git -C "$W2" remote set-url origin git@github.com:acme/shop-workspace.git
  for pair in shop/api:api shop/web:web a-b/c:dash1; do mkdir -p "$W2/repos/$(dirname "${pair%%:*}")"; [[ ! -d $W2/repos/${pair%%:*} ]] || rmdir "$W2/repos/${pair%%:*}"; git clone -q "$R/${pair##*:}.git" "$W2/repos/${pair%%:*}"; done
}
G2() { node "$B/gojo.mjs" "$@" --workspace "$W2"; }

# finish <suite> <checks>: the last line of every suite. The number is part of the
# test: a helper that is missing would otherwise skip its checks without a word.
finish() {
  [ "$pass" = "$2" ] || fail "$1 ran $pass checks, not $2"
  echo "all $pass $1 checks passed"
}
