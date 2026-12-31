#!/bin/bash
# What must never happen with a local gojo branch: its commits reaching a
# gitlink, the lock or a pull request, and docs being lost.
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
jq_() { node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=new Function("j",process.argv[1])(j);if(!v){console.error("assertion failed: "+process.argv[1]);process.exit(1)}' "$1"; }
sha() { git -C "$1" rev-parse "${2:-HEAD}"; }
refuses() { local want=$1; shift; if "$@" > "$R/out" 2>&1; then cat "$R/out"; return 1; fi; grep -q -- "$want" "$R/out" || { cat "$R/out"; return 1; }; }

mkremote() { # develop with a source file, all under one bare remote
  local seed="$R/seed-$1"
  git init -qb develop "$seed"; mkdir "$seed/src"; echo one > "$seed/src/a.txt"; echo "$1" > "$seed/README.md"
  [[ -z ${2:-} ]] || { mkdir "$seed/$2"; echo x > "$seed/$2/x.md"; }
  # Rules from the repository must not make gojo-docs/ look modified.
  printf '* text eol=crlf\n' > "$seed/.gitattributes"
  git -C "$seed" add . && git -C "$seed" commit -qm init && git clone -q --bare "$seed" "$R/$1.git"
}
advance() {
  local tmp="$R/push-$RANDOM"
  git clone -q -b develop "$R/$1.git" "$tmp" && echo "$RANDOM" >> "$tmp/src/a.txt" && git -C "$tmp" commit -qam advance && git -C "$tmp" push -q origin develop && rm -rf "$tmp"
}

# mkws NAME SUBMODULES TEAM REPO...: a workspace with those repositories, locked and cloned.
mkws() {
  W="$R/$1"; local sub=$2 team=$3 items='' n; shift 3; mkdir -p "$W/.gojo/profiles/p"
  echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
  echo '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"; echo '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
  for n in "$@"; do items="$items${items:+,}{\"path\":\"repos/T/$n\",\"repo\":\"$R/$n.git\",\"ref\":\"develop\"}"; done
  echo "{\"schemaVersion\":1,\"profile\":\"p\",$team\"repositories\":{\"root\":\"repos\",\"submodules\":$sub,\"items\":[$items]}}" > "$W/domain.json"
  git -C "$W" init -qb main; git -C "$W" add domain.json; git -C "$W" commit -qm start; C="$W/repos/T"
}
S() { G sync --workspace "$W" --no-plugins --no-mcp --no-agents "$@"; }
B() { G repo branch "$@" --workspace "$W"; }
U() { G repo update "$@" --workspace "$W"; }
F() { G finish "$@" --workspace "$W"; }
quiet() { "$@" > "$R/q" 2>&1 || { cat "$R/q"; fail "$*"; }; }
wt() { node -e 'const p=require("path"),r=JSON.parse(require("fs").readFileSync(process.argv[1]+"/.gojo/state/tasks/"+process.argv[2]+".json"));console.log(p.resolve(process.argv[1],r.repos.find(x=>x.ref===process.argv[3]).path))' "$W" "$1" "$2"; }
link() { git -C "$W" ls-tree HEAD "repos/T/$1" | awk '{print $3}'; }
lock() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).repositories["repos/T/"+process.argv[2]].commit)' "$W/domain.lock.json" "$1"; }
export GOJO_TITLE_LOOKUP=0
T='"teamName":"team",'

# ── gitlinks (submodule workspaces) ─────────────────────────────────────────
for n in s1 s2 s3; do mkremote $n; done
mkws subs true "$T" s1 s2 s3
quiet S --update-lock                 # stages the gitlinks
quiet B T/s1 T/s2 --apply
echo x >> "$C/s2/src/a.txt"; git -C "$C/s2" commit -qam 'by hand' 2>/dev/null
S --commit > "$R/sc" 2>&1
[[ $(link s1) = $(sha "$R/s1.git" develop) ]] && ok 'sync --commit records the develop commit of a gojo clone' || { cat "$R/sc"; fail "gitlink $(link s1)"; }
[[ $(link s2) != "$(sha "$C/s2")" ]] && ok 'a hand-made commit on gojo never becomes a gitlink' || fail 'gitlink of a broken clone'
mkremote s4; mkws late false "$T" s4; quiet S; quiet B T/s4 --apply
sed -i.bak 's/"submodules":false/"submodules":true/' "$W/domain.json"; S --update-lock --commit > "$R/sc" 2>&1
[[ $(link s4) = $(sha "$R/s4.git" develop) ]] && ok 'registering a clone that is already on gojo records develop too' || { cat "$R/sc"; fail "added gitlink '$(link s4)'"; }
W="$R/subs"; C="$W/repos/T"
git -C "$C/s2" reset -q --hard HEAD~1
G setup --workspace "$W" --no-plugins --no-mcp < /dev/null > "$R/setup" 2>&1
[[ $(git -C "$C/s1" symbolic-ref HEAD) = refs/heads/gojo && -d $C/s1/gojo-docs ]] && ok 'gojo setup leaves clones on their gojo branch' || { tail -20 "$R/setup"; fail setup; }

# One gojo clone and one ordinary clone: gitlinks follow the lock, not an old staging.
mkremote g1; mkremote g2; mkws agree true "$T" g1 g2; quiet S --update-lock; quiet B T/g1 --apply
advance g1; advance g2; quiet U; quiet S --update-lock --commit
[[ $(link g1) = $(lock g1) && $(link g2) = $(lock g2) && $(lock g1) = $(sha "$R/g1.git" develop) ]] && ok 'committed gitlinks agree with the lock for every clone' || fail 'gitlink/lock agreement'
[[ -z $(git -C "$W" status --porcelain repos) ]] && ok 'a gojo clone does not show as modified in the workspace' || { git -C "$W" status --short; fail 'noisy status'; }
git -C "$W" add -A 2>/dev/null; git -C "$W" commit -qm routine > /dev/null 2>&1
if [[ $(link g1) = $(sha "$C/g1") ]]; then
  refuses 'teammates cannot fetch' G doctor --offline --workspace "$W" || fail 'doctor misses a recorded gojo commit'
  S --commit > /dev/null 2>&1
fi
[[ $(link g1) = $(sha "$R/g1.git" develop) ]] && ok 'a routine git add -A commit is harmless, or doctor reports it and sync --commit repairs it' || fail "routine commit $(link g1)"
git config -f "$W/.gitmodules" submodule.left.path repos/T/left; git config -f "$W/.gitmodules" submodule.left.url "$R/g2.git"
rm -rf "$C/g2"; mkdir "$C/g2"; rm -rf "$W/.git/modules/repos/T/g2"
G setup --workspace "$W" --no-plugins --no-mcp < /dev/null > "$R/setup" 2>&1
[[ -e $C/g2/.git ]] && ! grep -q pathspec "$R/setup" && ok 'setup still initialises other clones despite a leftover .gitmodules section' || { tail -20 "$R/setup"; fail 'setup leftover'; }

# Recorded gojo commits (`git add -A` + commit) that are harder to put right.
routine() { git -C "$W" add -A 2>/dev/null; git -C "$W" commit -qm routine > /dev/null 2>&1; [[ $(link "$1") = $(sha "$C/$1") ]]; }
for n in h1 h2 h3 h4 hp; do mkremote $n; done
mkws hard true "$T" h1 h2 h3 h4 hp; sed -i.bak 's|"path":"repos/T/hp"|"path":"repos/T/h p"|' "$W/domain.json"; quiet S --update-lock --commit; quiet B --all --apply
quiet G setup --workspace "$W" --no-plugins --no-mcp < /dev/null
[[ $(git -C "$C/h p" symbolic-ref HEAD) = refs/heads/gojo ]] && ok 'setup keeps a clone whose path has a space on gojo' || fail 'setup with a space'
echo x >> "$C/h2/src/a.txt"; git -C "$C/h2" commit -qam 'by hand' 2>/dev/null
if routine h1; then
  advance h1; quiet B T/h1 --untrack --apply; quiet G setup --workspace "$W" --no-plugins --no-mcp < /dev/null
  [[ $(git -C "$C/h1" symbolic-ref HEAD) = refs/heads/develop ]] || fail 'setup checked out a recorded gojo commit'
  git -C "$W" config -f .gitmodules submodule.repos/T/h3.shallow true
  quiet S --commit; for n in h1 h2 h3; do [[ $(link $n) = $(lock $n) ]] || fail "repair of $n"; done
  [[ $(git -C "$W" show HEAD:.gitmodules) = "$(git -C "$W" show :.gitmodules)" ]] || fail 'index .gitmodules is behind the repair commit'
  git -C "$W" commit -qam routine; [[ $(link h3) = $(sha "$C/h3") ]] || fail 'expected a recorded gojo commit in h3'
  git -C "$W" rm -q --cached repos/T/h3; quiet S --commit; [[ $(link h3) = $(lock h3) ]] || fail 'repair after git rm --cached'
  sed -i.bak 's/"submodules":true/"submodules":false/' "$W/domain.json"; git -C "$C/h2" reset -q --hard HEAD~1; quiet S --update-lock
  routine h4 || fail 'expected a recorded gojo commit'
  quiet S --commit; [[ $(link h4) = $(lock h4) ]] || fail 'repair without submodules'
  routine h4; git -C "$W" rm -q --cached repos/T/h4; quiet S
  [[ -z $(git -C "$W" ls-files -s repos/T/h4) ]] || fail 'sync put back a gitlink the user removed'
fi
ok 'sync --commit repairs after untrack and setup, with a hand-made commit, and without submodules; links equal the lock'

mkremote f1; mkws refuse false "$T" f1; quiet S; quiet B T/f1 --apply
echo x >> "$C/f1/src/a.txt"; git -C "$C/f1" commit -qam 'by hand' 2>/dev/null
printf '[submodule "repos/T/f1"]\n\tpath = repos/T/f1\n\turl = mine\n' > "$W/.gitmodules"; git -C "$W" add .gitmodules; git -C "$W" commit -qm mods
sed -i.bak 's/"submodules":false/"submodules":true/' "$W/domain.json"; S --commit > "$R/sc" 2>&1
[[ -z $(git -C "$W" status --porcelain .gitmodules) && -z $(link f1) ]] && ok 'a refused registration leaves .gitmodules alone' || { cat "$R/sc"; fail refusal; }

# ── the lock ────────────────────────────────────────────────────────────────
mkremote l1; mkws locks false "$T" l1; quiet S --update-lock; quiet B T/l1 --apply
git -C "$R/l1.git" tag gojo develop; advance l1; quiet U T/l1
[[ $(git -C "$C/l1" rev-parse -q --verify refs/tags/gojo) && $(git -C "$C/l1" rev-parse HEAD^2) = $(sha "$R/l1.git" develop) ]] && ok 'an upstream tag named gojo changes nothing' || fail 'tag'
quiet S --update-lock; [[ $(lock l1) = $(sha "$R/l1.git" develop) ]] && ok 'and the lock still pins develop' || fail 'lock with tag'
quiet G start tagged --repos T/l1 --docs --local --workspace "$W"; [[ -d $(wt tagged T/l1)/gojo-docs ]] && ok 'docs tasks start from the branch, not the tag' || fail 'docs base'
git -C "$C/l1" checkout -q --detach
refuses 'local gojo commit' S --update-lock && ok 'a clone detached at a gojo commit cannot be locked' || fail 'detached lock'
quiet git -C "$C/l1" checkout -q gojo --

# ── pull requests ───────────────────────────────────────────────────────────
mkremote p1; mkws prs false "$T" p1; quiet S --update-lock; quiet B T/p1 --apply
for t in c1 c2; do quiet G start $t --repos T/p1 --workspace "$W"; quiet git -C "$(wt $t T/p1)" merge -q --no-edit gojo; done
K=$(wt c2 T/p1); quiet git -C "$K" rm -rq gojo-docs; quiet git -C "$K" commit -qm 'drop docs'
advance p1; quiet U T/p1; quiet git -C "$K" merge -q --no-edit origin/develop
refuses 'commits from the local gojo branch' F c2 && ok 'the guard holds with docs deleted and develop merged again' || fail 'merge bases'
quiet B T/p1 --untrack --apply
refuses 'commits from the local gojo branch' F c1 && ok 'the guard holds after --untrack' || fail 'untracked guard'
[[ $(git -C "$R/p1.git" for-each-ref --format='%(refname)') = refs/heads/develop ]] && ok 'nothing reached the remote' || fail 'remote'

# ── docs are not lost ───────────────────────────────────────────────────────
mkremote d1; mkremote d2; mkws docs false "$T" d1 d2; quiet S --update-lock; quiet B --all --apply
quiet G start t1 --repos T/d1 --docs --local --workspace "$W"; D=$(wt t1 T/d1)
echo one > "$D/gojo-docs/n.md"; git -C "$D" add .; git -C "$D" commit -qm n; quiet F t1 --apply
echo two > "$D/gojo-docs/n.md"; git -C "$D" commit -qam n2; quiet F t1 --apply
[[ $(cat "$C/d1/gojo-docs/n.md") = two ]] && ok 'a docs task can be finished again after more edits' || fail 'second round'
( cd "$D" && ! git -c push.autoSetupRemote=true push -q 2>/dev/null ) && ok 'a plain push from a docs worktree fails' || fail 'docs push'
git -C "$C/d1" reset -q --hard HEAD~2
F t1 --cleanup > "$R/cl" 2>&1; [[ -f $D/gojo-docs/n.md ]] && ok 'cleanup keeps a worktree whose docs are no longer on gojo' || { cat "$R/cl"; fail 'docs deleted'; }
quiet F t1 --apply; quiet F t1 --cleanup; [[ ! -e $D && $(cat "$C/d1/gojo-docs/n.md") = two ]] && ok 'finishing again restores them, then cleanup works' || fail 'restore'
G repo remove T/d1 --workspace "$W" > "$R/rm" 2>&1; grep -q 'exist nowhere else' "$R/rm" && ok 'repo remove warns about docs' || { cat "$R/rm"; fail 'remove warning'; }

git -C "$C/d2" remote set-url origin "$R/none.git"; mkremote d3
mkws roll false "$T" d3 d2; quiet S --update-lock; quiet B --all --apply; mv "$R/d2.git" "$R/d2.away"
G start r1 --repos T/d3,T/d2 --docs --local --workspace "$W" > "$R/r" 2>&1; mv "$R/d2.away" "$R/d2.git"
grep -q 'nothing was created' "$R/r" && ! grep -q 'push them' "$R/r" && [[ -z $(git -C "$C/d3" branch --list r1) && $(git -C "$C/d3" worktree list | wc -l) -eq 1 ]] && ok 'a failed docs start rolls back and shows the real error' || { cat "$R/r"; fail rollback; }

# ── leaving and returning ───────────────────────────────────────────────────
mkremote m1; mkws moves false '' m1; quiet S --update-lock; rm -rf "$C/m1"; advance m1; quiet S
old=$(sha "$C/m1"); [[ -z $(git -C "$C/m1" symbolic-ref -q HEAD) ]] || fail 'expected a detached clone'
quiet B T/m1 --apply; quiet B T/m1 --untrack --apply
[[ $(sha "$C/m1") = "$old" ]] && ok 'untrack works for a clone made from the lock, at the same commit' || fail 'detached untrack'
mkdir -p "$C/m1/gojo-docs"; echo '.DS_Store' >> "$C/m1/.git/info/exclude"; touch "$C/m1/gojo-docs/.DS_Store"
quiet git -C "$C/m1" checkout -q develop; quiet U T/m1; quiet S --update-lock
quiet B T/m1 --apply; quiet S --frozen
ok 'returning ignores a stray .DS_Store and keeps the newer locked commit'
git -C "$R/m1.git" branch main develop; sed -i.bak 's/"develop"/"main"/' "$W/domain.json"
U T/m1 2>&1 | grep 'repo branch' > /dev/null; quiet git -C "$C/m1" fetch -q origin; quiet B T/m1 --apply; advance m1; quiet U T/m1
[[ $(git -C "$C/m1" config gojo.branchBase) = main && -f $C/m1/gojo-docs/README.md ]] && ok 'a changed declared ref can be followed, with the docs kept' || fail retarget

# main behind develop, by retarget (n1) and by untrack + switch (n2); then main moves in two steps
for n in n1 n2; do
  mkremote $n; git -C "$R/$n.git" branch main develop; advance $n; advance $n
  mkws "ref-$n" false "$T" $n; quiet S --update-lock; quiet B T/$n --apply
  [[ $n = n1 ]] || { quiet B T/$n --untrack --apply; quiet git -C "$C/$n" checkout -q main; }
  sed -i.bak 's/"develop"/"main"/' "$W/domain.json"; quiet B T/$n --apply
  [[ -z $(git -C "$C/$n" diff --name-only origin/main HEAD -- . ':!gojo-docs') ]] || fail "$n holds the wrong files"
  for step in develop~1 develop; do
    git -C "$R/$n.git" update-ref refs/heads/main "$(sha "$R/$n.git" $step)"; quiet U T/$n
    [[ $(git -C "$C/$n" rev-parse HEAD^2) = $(sha "$R/$n.git" main) && -f $C/$n/gojo-docs/README.md ]] || fail "$n did not follow main to $step"
  done
  quiet S --update-lock; [[ $(lock $n) = $(sha "$R/$n.git" main) ]] || fail "$n lock"
done
ok 'a new ref that is behind the old one can be followed, by retarget and by switch'
W="$R/moves"; C="$W/repos/T"

# develop renamed upstream after the clone was made, by retarget (r1) and by untrack + switch (r2)
for n in r1 r2; do
  mkremote $n; mkws "ren-$n" false "$T" $n; quiet S --update-lock; quiet B T/$n --apply
  # The newest merge was made by hand.
  advance $n; quiet git -C "$C/$n" fetch -q; quiet git -C "$C/$n" merge -q --no-edit origin/develop; quiet U T/$n
  [[ $n = r1 ]] || quiet B T/$n --untrack --apply
  git -C "$R/$n.git" branch -m develop main; U T/$n > "$R/u" 2>&1
  sed -i.bak 's/"develop"/"main"/' "$W/domain.json"
  if [[ $n = r1 ]]; then U T/$n 2>&1 | grep 'repo branch' > /dev/null; else quiet git -C "$C/$n" checkout -q -b main; fi
  quiet B T/$n --apply; quiet U T/$n; quiet S --update-lock
  [[ $(git -C "$C/$n" config gojo.branchBase) = main && -f $C/$n/gojo-docs/README.md && $(lock $n) = $(sha "$R/$n.git" main) ]] || fail "$n after the rename"
done
ok 'a declared branch that was renamed upstream can be followed without a manual fetch'
W="$R/ren-r1"; C="$W/repos/T"; git -C "$C/r1" checkout -q -b side; echo hi > "$C/r1/gojo-docs/s.md"; git -C "$C/r1" add . 2>/dev/null; git -C "$C/r1" commit -qm side
git -C "$C/r1" checkout -q gojo --; git -C "$C/r1" merge -q --no-ff --no-edit side
quiet git -C "$R/r1.git" branch develop main; quiet U T/r1; quiet S --update-lock
ok 'a docs branch merged by hand is accepted'
quiet G start ff --repos T/r1 --docs --local --workspace "$W"; K=$(wt ff T/r1); echo ff > "$K/gojo-docs/ff.md"; git -C "$K" add .; git -C "$K" commit -qm ff
git clone -q -b main "$R/r1.git" "$R/r1push"; echo new > "$R/r1push/src/new.txt"; git -C "$R/r1push" add . 2>/dev/null; git -C "$R/r1push" commit -qm new; git -C "$R/r1push" push -q origin main main:develop
quiet U T/r1; quiet git -C "$K" merge -q --no-edit heads/gojo; quiet git -C "$C/r1" merge -q --ff-only "$(sha "$K")"
echo newer > "$R/r1push/src/new.txt"; git -C "$R/r1push" commit -qam newer; git -C "$R/r1push" push -q origin main main:develop
quiet U T/r1; [[ $(git -C "$C/r1" rev-parse HEAD^2) = $(sha "$R/r1.git" main) && -f $C/r1/gojo-docs/ff.md ]] && ok 'so is a fast-forward to a docs branch that had merged gojo' || fail 'hand fast-forward'
git -C "$C/r1" checkout -q -b work origin/main; echo mine > "$C/r1/mine.txt"; git -C "$C/r1" add mine.txt; git -C "$C/r1" commit -qm mine
git -C "$C/r1" checkout -q gojo --; git -C "$C/r1" merge -q --no-ff --no-edit work
refuses 'a commit was made on it' U T/r1 || fail 'hand-merged code accepted'
sed -i.bak 's/"main"/"develop"/' "$W/domain.json"
refuses 'a commit was made on it' B T/r1 --apply && [[ -f $C/r1/mine.txt ]] && ok 'hand-merged code is reported and kept, also when the declared branch changes' || fail 'retarget dropped code'
W="$R/moves"; C="$W/repos/T"

# ── byte-exact names, init ──────────────────────────────────────────────────
node --input-type=module - "$SOURCE" "$R" "$C/m1" <<'JS' || fail 'module checks'
import assert from 'node:assert/strict'; import { execFileSync as x } from 'node:child_process';
const [src, tmp, clone] = process.argv.slice(2);
const { mergeBase } = await import(`${src}/src/gojo-branch.mjs`); const { detectLocalRepos } = await import(`${src}/src/services/init.mjs`);
const g = (args, input) => x('git', ['-C', clone, ...args], { input, stdio: ['pipe', 'pipe', 'ignore'] }).toString('latin1').trim();
const base = g(['rev-parse', 'origin/main']); const blob = g(['hash-object', '-w', '--stdin'], 'x');
const odd = Buffer.concat([Buffer.from(x('git', ['-C', clone, 'ls-tree', '-z', base])), Buffer.from(`100644 blob ${blob}\tcaf\xe9.txt\0`, 'latin1')]);
const target = g(['commit-tree', g(['mktree', '-z'], odd), '-p', base, '-m', 'odd']);
const head = g(['rev-parse', 'HEAD']);
try { mergeBase(clone, { base: 'main', head }, target); } catch { /* some filesystems refuse the name at checkout; the object is what counts */ }
const made = g(['fsck', '--no-reflogs', '--lost-found']).match(/dangling commit ([0-9a-f]+)/g)?.map((l) => l.split(' ')[2]) || [];
const all = [g(['rev-parse', 'HEAD']), ...made].map((c) => x('git', ['-C', clone, 'ls-tree', '-z', c]).toString('latin1'));
assert.ok(all.some((t) => t.includes('gojo-docs') && t.includes('caf\xe9.txt'))); assert.ok(!all.some((t) => t.includes('caf\xef\xbf\xbd')));
assert.ok(detectLocalRepos(`${tmp}/moves/repos`).every((r) => r.ref !== 'gojo'));
JS
ok 'non-UTF-8 file names survive a merge, and init never declares ref gojo'
echo "$pass checks passed"
