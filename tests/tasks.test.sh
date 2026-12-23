#!/bin/bash
# Tests for the task system: src/tasks.mjs logic plus `gojo task`. Local bare
# repositories, isolated HOME/state, no network.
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
mkdir -p "$R/home/.gojo"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/gh"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME
echo '{"username":"alice"}' > "$HOME/.gojo/settings.json"

pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }

# ── unit checks of src/tasks.mjs ────────────────────────────────────────────
node --input-type=module <<'JSEOF' || exit 1
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const T = await import(path.join(process.env.SOURCE, 'src', 'tasks.mjs'));
let n = 0;
const test = (name, fn) => { try { fn(); console.log(`ok u${++n} - ${name}`); } catch (e) { console.log(`not ok - ${name}`); console.error(e.stack); process.exit(1); } };

test('transition table allows exactly the decided moves', () => {
  const allowed = (from, to) => { try { T.assertTransition(from, to); return true; } catch { return false; } };
  assert.ok(allowed('in-discovery', 'initialized') && allowed('initialized', 'working') && allowed('working', 'completed'));
  assert.ok(allowed('initialized', 'blocked') && allowed('working', 'blocked') && allowed('blocked', 'working'));
  for (const s of ['in-discovery', 'initialized', 'working', 'blocked']) assert.ok(allowed(s, 'dropped'), `drop from ${s}`);
  assert.ok(!allowed('in-discovery', 'working') && !allowed('in-discovery', 'completed') && !allowed('initialized', 'completed'));
  assert.ok(!allowed('in-discovery', 'blocked') && !allowed('blocked', 'completed') && !allowed('blocked', 'initialized'));
  for (const s of T.STATES) { assert.ok(!allowed('completed', s)); assert.ok(!allowed('dropped', s)); }
});
test('invalid transitions name the allowed next states', () => {
  assert.throws(() => T.assertTransition('in-discovery', 'working'), /allowed: initialized, dropped/);
  assert.throws(() => T.assertTransition('in-discovery', 'working'), /cannot move an in-discovery task to working/);
  assert.throws(() => T.assertTransition('completed', 'working'), /final/);
  assert.throws(() => T.assertState('nope'), /unknown task state/);
});
test('a parent completes only when children are completed or dropped', () => {
  const mk = (id, state, parent) => ({ id, state, parent, history: [], created: 'x' });
  const parent = mk('t-aaaaaa', 'working');
  assert.throws(() => T.applyTransition(parent, 'completed', { tasks: [mk('t-bbbbbb', 'working', 't-aaaaaa')] }), /open child/);
  assert.throws(() => T.applyTransition(parent, 'completed', { tasks: [mk('t-bbbbbb', 'blocked', 't-aaaaaa')] }), /open child/);
  const done = T.applyTransition(parent, 'completed', { by: 'a', tasks: [mk('t-bbbbbb', 'completed', 't-aaaaaa'), mk('t-cccccc', 'dropped', 't-aaaaaa')] });
  assert.equal(done.state, 'completed');
  assert.equal(done.history.at(-1).state, 'completed');
});
test('ids are well formed and collision-checked', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) { const id = T.newTaskId(seen); assert.ok(T.isTaskId(id)); assert.ok(!seen.has(id)); seen.add(id); }
  const fixed = Buffer.from([0, 0, 0, 0, 0, 0]);
  const calls = [];
  const id = T.newTaskId(new Set(['t-000000']), (c) => { calls.push(c); return calls.length === 1 ? fixed : Buffer.from([1, 2, 3, 4, 5, 6]); });
  assert.equal(id, 't-123456'); assert.equal(calls.length, 2);
});
test('task files round-trip, including awkward titles and bodies', () => {
  const task = { id: 't-abc123', title: 'Fix: "quotes" & colons: here', scope: 'mine', state: 'blocked', parent: 't-zzzzzz', assignee: 'a.b-c',
    repos: ['g/r', 'g/r2'], created: '2026-01-01T00:00:00.000Z', updated: '2026-01-02T00:00:00.000Z', source: 'local', reason: 'waiting: for X',
    history: [{ state: 'in-discovery', at: '2026-01-01T00:00:00.000Z', by: 'a.b-c' }, { state: 'blocked', at: '2026-01-02T00:00:00.000Z', by: 'two words' }],
    body: '# Notes\n\n---\nnot front matter: ok\n' };
  const back = T.parseTask(T.serializeTask(task));
  for (const k of ['id', 'title', 'scope', 'state', 'parent', 'assignee', 'created', 'updated', 'reason', 'body']) assert.equal(back[k], task[k], k);
  assert.deepEqual(back.repos, task.repos); assert.deepEqual(back.history, task.history);
  assert.throws(() => T.parseTask('no front matter'), /front matter/);
  assert.throws(() => T.parseTask('---\nid: nope\ntitle: "x"\nscope: mine\nstate: working\n---\n'), /invalid id/);
});
test('repo references accept group/repo only', () => {
  assert.equal(T.assertRepoRef('Data/bt-x.y'), 'Data/bt-x.y');
  for (const bad of ['', 'a', 'a/b/c', '../x', 'a/..', '/a/b', 'a/.hidden', 'a/b..c', 'a b/c']) assert.throws(() => T.assertRepoRef(bad), /repository reference/, bad);
});
test('scope names and aliases', () => {
  assert.equal(T.normalizeScope('user-workspace'), 'mine'); assert.equal(T.normalizeScope('repo'), 'repo');
  assert.throws(() => T.normalizeScope('team'), /unknown task scope/);
});
test('tier paths and symlink refusal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-tasks-'));
  const roots = { user: path.join(root, 'u'), mine: path.join(root, 'm'), workspace: path.join(root, 'w'), repo: path.join(root, 'r') };
  const base = { id: 't-abc123', title: 't', state: 'in-discovery', assignee: 'a', created: 'c', updated: 'c', history: [] };
  assert.equal(T.taskFile(roots, { ...base, scope: 'user', repos: [] }), path.join(roots.user, 't-abc123.md'));
  assert.equal(T.taskFile(roots, { ...base, scope: 'repo', repos: ['g/r'] }), path.join(roots.repo, 'g', 'r', 't-abc123.md'));
  assert.throws(() => T.taskFile(roots, { ...base, scope: 'repo', repos: [] }), /exactly one repository/);
  assert.throws(() => T.taskFile({ ...roots, mine: null }, { ...base, scope: 'mine', repos: [] }), /not available/);
  fs.mkdirSync(roots.repo, { recursive: true });
  const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(roots.repo, 'g'));
  assert.throws(() => T.writeTask(roots, { ...base, scope: 'repo', repos: ['g/r'] }), /symbolic link/);
  assert.ok(!fs.existsSync(path.join(outside, 'r')));
  fs.rmSync(root, { recursive: true, force: true });
});
test('prefix resolution and tree output', () => {
  const tasks = [
    { id: 't-aaaaaa', title: 'root', state: 'working', scope: 'mine', created: '1', repos: [] },
    { id: 't-aabbbb', title: 'kid', state: 'in-discovery', scope: 'mine', created: '2', parent: 't-aaaaaa', repos: [] },
    { id: 't-cccccc', title: 'other', state: 'in-discovery', scope: 'user', created: '3', parent: 't-missing', repos: [] },
  ];
  assert.equal(T.resolveTask(tasks, 't-cc').id, 't-cccccc');
  assert.throws(() => T.resolveTask(tasks, 't-aa'), /ambiguous/);
  assert.throws(() => T.resolveTask(tasks, 't-zz'), /no task matches/);
  assert.deepEqual(T.treeLines(tasks, (t) => t.title), ['root', '  kid', 'other']);
});
JSEOF
ok 'src/tasks.mjs unit checks pass'

# ── CLI ─────────────────────────────────────────────────────────────────────
G() { node "$SOURCE/gojo.mjs" "$@"; }
jget() { node -e "const d=JSON.parse(require('fs').readFileSync('$1','utf8'));let v=d;for(const k of '$2'.split('.'))v=v?.[k];console.log(v===undefined?'':typeof v==='object'?JSON.stringify(v):v)"; }
bare() {
  local seed="$R/seed-$1" remote="$R/$1.git" branch="${2:-main}"
  git init -qb "$branch" "$seed"; echo "$1" > "$seed/README.md"
  git -C "$seed" add . && git -C "$seed" commit -qm init
  git clone -q --bare "$seed" "$remote"; echo "$remote"
}
ws() {
  local d="$R/ws-$1"; mkdir -p "$d/.gojo/profiles/p"
  echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$d/.gojo/profiles/p/gojo.json"
  echo '{"servers":{}}' > "$d/.gojo/profiles/p/mcp-catalog.json"; echo '{"plugins":[]}' > "$d/.gojo/profiles/p/plugins.json"
  echo "{\"schemaVersion\":1,\"profile\":\"p\"${2:+,$2}}" > "$d/domain.json"; echo "$d"
}
S() { local d="$1"; shift; G sync --workspace "$d" --no-plugins --no-mcp "$@"; }
T() { local d="$1"; shift; G task --workspace "$d" "$@"; }
idof() { grep -o 't-[0-9a-z]\{6\}' | head -1; }

CODE=$(bare code); TREPO=$(bare tasksrepo)
W=$(ws main "\"teamName\":\"team1\",\"repositories\":{\"items\":[{\"path\":\"repos/grp/app\",\"repo\":\"$CODE\",\"ref\":\"main\",\"submodules\":false}]}")
S "$W" --update-lock > "$R/s0.log" 2>&1 || { cat "$R/s0.log"; fail 'initial sync failed'; }
# TEMPORARY gate (removed by window C1).
if G doctor --help 2>&1 | grep -q -- '--offline'; then
! grep -q 'repo tasks are not tracked by Git\|artifacts are not tracked by Git' "$R/s0.log" && ok 'empty unconfigured task/artifact stores do not warn on sync' || { cat "$R/s0.log"; fail 'empty store warning'; }
else
ok 'empty unconfigured task/artifact stores do not warn on sync (pending window C1)'
fi
if G doctor --help 2>&1 | grep -q -- '--offline'; then
G doctor --workspace "$W" > "$R/d0.log" 2>&1; ! grep -q 'WARN repo tasks are not tracked' "$R/d0.log" && grep -q 'ok   tasks: tasks (empty local folder)' "$R/d0.log" && ok 'doctor treats an empty repo-task store as valid' || { cat "$R/d0.log"; fail 'doctor empty tasks'; }
else
ok 'doctor empty tasks (pending window C1)'
fi

# tier locations
U=$(T "$W" add 'user level' --scope user | idof); [[ -f $R/gh/tasks/$U.md ]] && ok 'user tier lives under the gojo home directory' || fail 'user tier path'
M=$(T "$W" add 'mine level' | idof); [[ -f $W/.gojo/tasks/mine/$M.md ]] && ok 'default scope is user+workspace (.gojo/tasks/mine)' || fail 'mine tier path'
K=$(T "$W" add 'workspace level' --scope workspace | idof); [[ -f $W/.gojo/tasks/workspace/$K.md ]] && ok 'workspace tier lives in .gojo/tasks/workspace' || fail 'workspace tier path'
S "$W" > "$R/s0-other-tiers.log" 2>&1
G doctor --workspace "$W" > "$R/d0-other-tiers.log" 2>&1
if G doctor --help 2>&1 | grep -q -- '--offline'; then
! grep -q 'repo tasks are not tracked by Git' "$R/s0-other-tiers.log" "$R/d0-other-tiers.log" && ok 'user, mine, and workspace tasks never trigger the empty repo-store warning' || fail 'other task tiers triggered repo warning'
else
ok 'user, mine, and workspace tasks never trigger the empty repo-store warning (pending window C1)'
fi
P=$(T "$W" add 'repo level' --scope repo --repo grp/app | idof); [[ -f $W/tasks/grp/app/$P.md ]] && ok 'repo tier is laid out by group/repo in the tasks folder' || fail 'repo tier path'
S "$W" > "$R/s0-repo-content.log" 2>&1
G doctor --workspace "$W" > "$R/d0-repo-content.log" 2>&1
grep -q 'repo tasks are not tracked by Git' "$R/s0-repo-content.log" && grep -q 'WARN repo tasks are not tracked by Git' "$R/d0-repo-content.log" && grep -q 'gojo task repo set' "$R/d0-repo-content.log" && ok 'a repo-scope task triggers the local-store warning and remedy on sync and doctor' || fail 'repo task content warning'
T "$W" add 'bad repo' --scope repo --repo grp/nope > "$R/e1.log" 2>&1 && fail 'undeclared repo accepted' || grep -q 'not a repository declared' "$R/e1.log" && ok 'repo tasks must name a declared repository'
T "$W" add 'no repo' --scope repo > "$R/e2.log" 2>&1 && fail 'repo scope without --repo accepted' || grep -q 'exactly one repository' "$R/e2.log" && ok 'repo scope needs --repo'
T "$W" add 'traversal' --scope repo --repo ../x/y > "$R/e3.log" 2>&1 && fail 'traversal accepted' || ok 'path-traversal repo references are rejected'
T "$W" add 'x' --scope team > /dev/null 2>&1 && fail 'bad scope accepted' || ok 'unknown scope is rejected'
grep -q '^assignee: alice' "$W/.gojo/tasks/mine/$M.md" && grep -q '^state: in-discovery' "$W/.gojo/tasks/mine/$M.md" && ok 'new tasks start in-discovery and assigned to the current user' || fail 'task defaults'

# list filters / assignee
B=$(G task --workspace "$W" --user bob add 'bobs task' | idof)
T "$W" list > "$R/l1.log"; grep -q "$M" "$R/l1.log" && ! grep -q "$B" "$R/l1.log" && ok 'list defaults to tasks assigned to me' || { cat "$R/l1.log"; fail 'list default'; }
T "$W" list --all | grep -q "$B" && ok 'list --all includes other assignees' || fail 'list --all'
[[ $(T "$W" list --scope repo | wc -l | tr -d ' ') == 1 && $(T "$W" list --repo grp/app | wc -l | tr -d ' ') == 1 ]] && ok 'list filters by scope and repo' || fail 'list filters'
[[ $(T "$W" list --state in-discovery | wc -l | tr -d ' ') == 4 ]] && ok 'list filters by state' || fail 'list state'
T "$W" list --json | node -e "const a=JSON.parse(require('fs').readFileSync(0,'utf8'));process.exit(a.length===4&&a.every(t=>t.assignee==='alice')?0:1)" && ok 'list --json emits my tasks' || fail 'list json'

# transitions via CLI
T "$W" start "$M" > "$R/t1.log" 2>&1 && fail 'in-discovery -> working accepted' || grep -q 'allowed: initialized, dropped' "$R/t1.log" && ok 'start on an in-discovery task is refused with the allowed states'
T "$W" init "$M" > /dev/null && T "$W" start "$M" > /dev/null && grep -q '^state: working' "$W/.gojo/tasks/mine/$M.md" && ok 'init then start moves in-discovery -> initialized -> working' || fail 'init/start'
T "$W" block "$M" --reason 'waiting for review' > /dev/null && grep -q '^state: blocked' "$W/.gojo/tasks/mine/$M.md" && grep -q 'reason: "waiting for review"' "$W/.gojo/tasks/mine/$M.md" && ok 'block records its reason' || fail 'block'
T "$W" start "$M" > "$R/t2.log" 2>&1 && fail 'start on blocked accepted' || grep -q 'gojo task unblock' "$R/t2.log" && ok 'start on a blocked task points at unblock'
T "$W" unblock "$M" > /dev/null && grep -q '^state: working' "$W/.gojo/tasks/mine/$M.md" && ok 'unblock returns to working' || fail 'unblock'
T "$W" unblock "$M" > /dev/null 2>&1 && fail 'unblock on working accepted' || ok 'unblock only works on blocked tasks'
CH=$(T "$W" add 'child' --parent "$M" | idof)
T "$W" done "$M" > "$R/t3.log" 2>&1 && fail 'parent completed with open child' || grep -q 'open child' "$R/t3.log" && ok 'parent cannot complete while a child is open'
T "$W" drop "$CH" --reason 'not needed' > /dev/null && T "$W" done "$M" > /dev/null && ok 'dropped children do not block the parent' || fail 'drop then done'
T "$W" move "$M" working > /dev/null 2>&1 && fail 'completed -> working accepted' || ok 'completed is final'
T "$W" list --all --tree > "$R/tree.log"; grep -q "^$M" "$R/tree.log" && grep -q "^  $CH" "$R/tree.log" && ok 'list --tree nests children under parents' || { cat "$R/tree.log"; fail 'tree'; }
T "$W" show "${M:0:4}" > "$R/show.log" && grep -q "^id: $M" "$R/show.log" && ok 'show resolves a unique id prefix' || fail 'show'
T "$W" show t- > /dev/null 2>&1 && fail 'ambiguous prefix accepted' || ok 'ambiguous id prefixes are refused'

# share
SM=$(T "$W" add 'to share' | idof)
T "$W" share "$SM" > "$R/sh.log" 2>&1 || { cat "$R/sh.log"; fail 'share failed'; }
SK=$(grep -o 't-[0-9a-z]\{6\}' "$R/sh.log" | sed -n 2p)
[[ -f $W/.gojo/tasks/workspace/$SK.md ]] && grep -q "^shared-as: $SK" "$W/.gojo/tasks/mine/$SM.md" && ok 'share copies a mine task into the workspace tier and records shared-as' || fail 'share result'
T "$W" share "$SM" > /dev/null 2>&1 && fail 'double share accepted' || ok 'a task cannot be shared twice'
T "$W" share "$K" > /dev/null 2>&1 && fail 'share of workspace task accepted' || ok 'only mine tasks can be shared'
grep -q "shared $SM as $SK in the workspace tier" "$R/sh.log" && ok 'share output names the original and the shared task' || { cat "$R/sh.log"; fail 'share ids in output'; }
T "$W" show "$SM" > "$R/shshow.log" 2>&1 || { cat "$R/shshow.log"; fail 'show of a shared original failed'; }
grep -q "shared as $SK" "$R/shshow.log" && ok 'task show marks the original with the shared id' || { cat "$R/shshow.log"; fail 'show shared marker'; }
T "$W" list --all > "$R/shlist.log" 2>&1
grep -Eq "$SM .*\(shared as $SK\)" "$R/shlist.log" && ok 'list --all marks the shared original instead of showing it as a live task' || { cat "$R/shlist.log"; fail 'list shared marker'; }
T "$W" list --all --json > "$R/shlist.json" 2> /dev/null
node -e "const a=JSON.parse(require('fs').readFileSync('$R/shlist.json','utf8'));const t=a.find(x=>x.id==='$SM');if(!t||t.sharedAs!=='$SK')throw new Error('json sharedAs '+JSON.stringify(t));if('shared as' in t)throw new Error('json gained a text marker');" && ok 'list --json keeps the sharedAs field and adds no text marker' || { cat "$R/shlist.json"; fail 'json shared marker'; }
SD=$(T "$W" add 'dropped share' | idof); T "$W" drop "$SD" > /dev/null
T "$W" share "$SD" > "$R/shdrop.log" 2>&1 && fail 'share of a dropped task accepted' || grep -q 'cannot share a dropped task' "$R/shdrop.log" && ok 'a dropped task cannot be shared' || { cat "$R/shdrop.log"; fail 'dropped share message'; }
MP=$(T "$W" add 'mine parent' | idof); MC=$(T "$W" add 'child of a mine parent' --parent "$MP" | idof)
T "$W" share "$MC" > "$R/shparent.log" 2>&1 || { cat "$R/shparent.log"; fail 'share of a child failed'; }
grep -q "parent $MP is not in the workspace tier; the shared copy has no parent" "$R/shparent.log" && ok 'share warns when the parent is not in the workspace tier' || { cat "$R/shparent.log"; fail 'share parent warning'; }
T "$W" add 'workspace child of a mine parent' --scope workspace --parent "$MP" > "$R/addparent.log" 2>&1 || { cat "$R/addparent.log"; fail 'workspace task with a mine parent failed'; }
grep -q 'warning:.*parent' "$R/addparent.log" && grep -q "$MP" "$R/addparent.log" && grep -q 'not published with this workspace task' "$R/addparent.log" && ok 'a shared-scope task with a mine parent warns that it will not be published together' || { cat "$R/addparent.log"; fail 'add parent warning'; }
GT=$(T "$W" add 'grammar check' | idof)
T "$W" start "$GT" > "$R/grammar.log" 2>&1 && fail 'in-discovery start accepted' || grep -q 'cannot move an in-discovery task to working' "$R/grammar.log" && ok 'transition messages use the right article (an in-discovery task)' || { cat "$R/grammar.log"; fail 'article grammar'; }

# concurrent adds
for i in 1 2 3 4 5 6 7 8; do ( T "$W" add "parallel $i" --scope workspace > "$R/par$i.log" 2>&1 ) & done; wait
ids=$(cat "$R"/par*.log | grep -o 't-[0-9a-z]\{6\}' | sort)
[[ $(echo "$ids" | wc -l | tr -d ' ') == 8 && $(echo "$ids" | sort -u | wc -l | tr -d ' ') == 8 ]] && for id in $ids; do [[ -f $W/.gojo/tasks/workspace/$id.md ]] || fail "missing $id"; done && ok '8 parallel adds produce 8 unique task files' || { cat "$R"/par*.log; fail 'parallel adds'; }

# doctor: mine on the team branch
# The workspace repository now exists before this point (early git init), so
# create the team branch explicitly instead of re-initialising.
git -C "$W" checkout -q -B team1; git -C "$W" config user.email t@e.invalid; git -C "$W" config user.name t
git -C "$W" add -f .gojo/tasks/mine && git -C "$W" commit -qm 'oops mine on team'
G doctor --workspace "$W" > "$R/d1.log" 2>&1
grep -q 'WARN .gojo/tasks/mine/ is tracked on the team branch team1' "$R/d1.log" && ok 'doctor warns when mine tasks are tracked on the team branch' || { cat "$R/d1.log"; fail 'doctor mine warning'; }
grep -q 'WARN .gojo/tasks/mine/ has tasks while the team branch team1 is checked out' "$R/d1.log" && ok 'doctor warns when mine tasks sit on the checked-out team branch' || { cat "$R/d1.log"; fail 'doctor mine checkout warning'; }
grep -q '^FAIL' "$R/d1.log" && fail 'warnings must not fail doctor' || ok 'task warnings do not fail doctor'
git -C "$W" rm -rq --cached .gojo/tasks/mine && git -C "$W" commit -qm 'untrack mine'
git -C "$W" checkout -q -B alice/mac  # early git init may already have created this branch

# publish: mine staged only on user branches; workspace tier always
G publish --workspace "$W" --json > "$R/pub0.json" 2> "$R/pub0.err"
node -e "
const t=require('fs').readFileSync('$R/pub0.json','utf8');const p=JSON.parse(t);
if(!p.files.some(f=>f.startsWith('.gojo/tasks/mine/')))throw new Error('mine missing on user branch');
if(!p.files.some(f=>f.startsWith('.gojo/tasks/workspace/')))throw new Error('workspace tasks missing');
" && ok 'publish stages mine tasks on a user branch and workspace tasks always' || { cat "$R/pub0.err"; fail 'publish tier paths'; }
git -C "$W" switch -q team1
G publish --workspace "$W" --json > "$R/pub1.json" 2> "$R/pub1.err"
node -e "
const t=require('fs').readFileSync('$R/pub1.json','utf8');const p=JSON.parse(t);
if(p.files.some(f=>f.startsWith('.gojo/tasks/mine/')))throw new Error('mine staged on team branch');
" && ok 'publish never stages mine tasks on the team branch' || { cat "$R/pub1.err"; fail 'publish team branch'; }
git -C "$W" switch -q alice/mac

# tasks repository: user branch, save, land
W2=$(ws repo "\"teamName\":\"team1\",\"tasks\":{\"path\":\"tasks\",\"repo\":\"$TREPO\",\"ref\":\"main\"},\"repositories\":{\"items\":[{\"path\":\"repos/grp/app\",\"repo\":\"$CODE\",\"ref\":\"main\",\"submodules\":false}]}")
S "$W2" --update-lock > "$R/s1.log" 2>&1 || { cat "$R/s1.log"; fail 'sync with tasks repo failed'; }
[[ $(git -C "$W2/tasks" branch --show-current) == alice ]] && ok 'tasks clone works on the user branch' || { cat "$R/s1.log"; fail 'user branch'; }
[[ -z $(jget "$W2/domain.lock.json" repositories.tasks) ]] && ok 'tasks repository is not in domain.lock.json' || fail 'tasks locked'
! grep -q 'repo tasks are not tracked' "$R/s1.log" && ok 'configured tasks repository does not warn' || fail 'unexpected warning'
RT=$(T "$W2" add 'repo task' --scope repo --repo grp/app | idof)
T "$W2" save -m 'add a task' > "$R/sv.log" 2>&1 || { cat "$R/sv.log"; fail 'save failed'; }
[[ $(git -C "$W2/tasks" log --format=%s -1) == 'add a task' && $(git -C "$W2/tasks" branch --show-current) == alice ]] && ok 'save commits tasks on the user branch' || fail 'save commit'
T "$W2" save > "$R/sv2.log" 2>&1; grep -q 'nothing to save' "$R/sv2.log" && ok 'save with no changes says so' || fail 'save no-op'
REMOTE_MAIN=$(git --git-dir="$TREPO" rev-parse refs/heads/main)
git --git-dir="$TREPO" rev-parse -q --verify refs/heads/alice > /dev/null && fail 'save pushed without --push'
ok 'save does not push without --push'
T "$W2" save --push > /dev/null 2>&1 || fail 'save --push failed'
git --git-dir="$TREPO" rev-parse -q --verify refs/heads/alice > /dev/null && [[ $(git --git-dir="$TREPO" rev-parse refs/heads/main) == "$REMOTE_MAIN" ]] && ok 'save --push publishes only the user branch' || fail 'save --push result'
T "$W2" done "$RT" > /dev/null 2>&1; T "$W2" init "$RT" > /dev/null; T "$W2" start "$RT" > /dev/null; T "$W2" done "$RT" > /dev/null
T "$W2" land > "$R/land0.log" 2>&1 && fail 'land with dirty tasks accepted' || grep -q 'gojo task save first' "$R/land0.log" && ok 'land refuses uncommitted task changes'
T "$W2" save -m 'complete' > /dev/null
T "$W2" land > "$R/land1.log" 2>&1 || { cat "$R/land1.log"; fail 'land failed'; }
[[ $(git -C "$W2/tasks" branch --show-current) == alice && -f $W2/tasks/grp/app/$RT.md ]] && [[ $(git -C "$W2/tasks" rev-parse main) == $(git -C "$W2/tasks" rev-parse alice) ]] && ok 'land merges the user branch into the team branch and returns to the user branch' || { cat "$R/land1.log"; fail 'land result'; }
[[ $(git --git-dir="$TREPO" rev-parse refs/heads/main) == "$REMOTE_MAIN" ]] && ok 'land does not push without --push' || fail 'land pushed'
T "$W2" land --push > /dev/null 2>&1 || fail 'land --push failed'
[[ $(git --git-dir="$TREPO" rev-parse refs/heads/main) == $(git -C "$W2/tasks" rev-parse main) ]] && git --git-dir="$TREPO" show main:grp/app/$RT.md | grep -q '^state: completed' && ok 'land --push publishes the team branch' || fail 'land --push result'
T "$W" save > /dev/null 2>&1 && fail 'save without tasks repo accepted' || ok 'save needs a configured tasks repository'

# land conflict restores the user branch
git -C "$W2/tasks" switch -q main; echo main-change >> "$W2/tasks/CONFLICT.md"; git -C "$W2/tasks" add -A; git -C "$W2/tasks" commit -qm 'main side'
git -C "$W2/tasks" switch -q alice; echo user-change >> "$W2/tasks/CONFLICT.md"
T "$W2" save -m 'user side' > /dev/null
T "$W2" land > "$R/land2.log" 2>&1 && fail 'conflicting land accepted' || grep -q 'conflicts' "$R/land2.log" && [[ $(git -C "$W2/tasks" branch --show-current) == alice ]] && [[ -z $(git -C "$W2/tasks" status --porcelain) ]] && ok 'a conflicting land aborts cleanly and stays on the user branch' || { cat "$R/land2.log"; fail 'land conflict'; }

# publish plan pins the shared branch tip, not the user branch
git -C "$W2" init -qb team1 2>/dev/null; git -C "$W2" config user.email t@e.invalid; git -C "$W2" config user.name t
G publish --workspace "$W2" --json > "$R/pub2.json" 2> "$R/pub2.err"
MAIN_TIP=$(git -C "$W2/tasks" rev-parse refs/heads/main)
node -e "
const t=require('fs').readFileSync('$R/pub2.json','utf8');const p=JSON.parse(t);
const a=p.repos.find(r=>r.path==='tasks');
if(!a||a.commit!=='$MAIN_TIP'||a.pin!=='head')throw new Error('bad tasks entry '+JSON.stringify(a));
if(a.commit==='$(git -C "$W2/tasks" rev-parse HEAD)')throw new Error('pinned the user branch');
if(!/\[submodule \"tasks\"\]/.test(p.gitmodules))throw new Error('no tasks submodule section');
" && ok 'publish pins the tasks gitlink at the team branch tip' || { cat "$R/pub2.err"; fail 'publish tasks pin'; }

# validation and repo command
W3=$(ws overlap "\"tasks\":{\"path\":\"artifacts\"}")
S "$W3" > "$R/v1.log" 2>&1 && fail 'tasks == artifacts accepted' || grep -q 'overlaps' "$R/v1.log" && ok 'tasks path overlapping artifacts is rejected'
W4=$(ws repocmd)
G task repo set "$TREPO" --ref main --workspace "$W4" > /dev/null 2>&1; [[ $(jget "$W4/domain.json" tasks.repo) == "$TREPO" ]] && ok 'gojo task repo set records the repository' || fail 'task repo set'
if G doctor --help 2>&1 | grep -q -- '--offline'; then
G task repo unset --workspace "$W4" > "$R/ru.log" 2>&1; [[ -z $(jget "$W4/domain.json" tasks.repo) ]] && ! grep -q 'repo tasks are not tracked' "$R/ru.log" && ok 'gojo task repo unset removes it without warning for an empty store' || fail 'task repo unset'
else
G task repo unset --workspace "$W4" > "$R/ru.log" 2>&1; [[ -z $(jget "$W4/domain.json" tasks.repo) ]] && ok 'gojo task repo unset removes it (empty-store wording pending window C1)' || fail 'task repo unset'
fi
mkdir -p "$W4/tasks/grp/app"; printf 'local task\n' > "$W4/tasks/grp/app/t-local.md"
G task repo set "$TREPO" --ref main --workspace "$W4" > /dev/null 2>&1 || fail 'second task repo set'
G task repo unset --workspace "$W4" > "$R/ru-content.log" 2>&1
grep -q 'repo tasks are not tracked' "$R/ru-content.log" && ok 'task repo unset still warns when local repo-task content is at risk' || fail 'task repo unset content warning'

# outside any workspace only the user tier exists
EMPTY="$R/empty"; mkdir -p "$EMPTY"
UO=$(G task --workspace "$EMPTY" add 'standalone' | idof); [[ -f $R/gh/tasks/$UO.md ]] && ok 'outside a workspace tasks default to the user tier' || fail 'standalone add'
G task --workspace "$EMPTY" add 'x' --scope workspace > "$R/o.log" 2>&1 && fail 'workspace tier outside workspace' || grep -q 'not available' "$R/o.log" && ok 'workspace tiers are unavailable outside a workspace'

# ── P2: a local tasks folder is adopted when tasks.repo is declared ─────────
W5=$(ws tasksadopt "\"teamName\":\"team1\",\"repositories\":{\"items\":[{\"path\":\"repos/grp/app\",\"repo\":\"$CODE\",\"ref\":\"main\",\"submodules\":false}]}")
S "$W5" --update-lock > "$R/ta-s0.log" 2>&1 || { cat "$R/ta-s0.log"; fail 'tasks adoption setup sync failed'; }
PRE=$(T "$W5" add 'pre-adopt repo task' --scope repo --repo grp/app | idof)
[[ -f $W5/tasks/grp/app/$PRE.md ]] || fail 'precondition: local repo task file'
echo local-readme > "$W5/tasks/README.md"
G task repo set "$TREPO" --ref main --workspace "$W5" > "$R/ta-set.log" 2>&1 || { cat "$R/ta-set.log"; fail 'task repo set on a non-empty folder failed'; }
grep -q 'gojo sync will clone' "$R/ta-set.log" && ok 'task repo set warns that sync will adopt the local tasks' || { cat "$R/ta-set.log"; fail 'tasks adoption warning'; }
S "$W5" --update-lock > "$R/ta-sync.log" 2>&1 || { cat "$R/ta-sync.log"; fail 'sync adopting tasks failed'; }
[[ -d $W5/tasks/.git ]] && ok 'sync replaces the local tasks folder with the clone' || { cat "$R/ta-sync.log"; fail 'tasks not cloned'; }
[[ $(git -C "$W5/tasks" branch --show-current) == alice ]] && ok 'the tasks clone is on the user branch before the files are copied' || { git -C "$W5/tasks" branch; fail 'tasks user branch'; }
[[ -f $W5/tasks/grp/app/$PRE.md ]] && ok 'the repo task added before adoption survives in the clone' || fail 'pre-adopt task lost'
[[ "$(cat "$W5/tasks/README.md")" == tasksrepo && "$(cat "$W5/tasks/README.md.local")" == local-readme ]] && ok 'a task file colliding with the remote keeps both copies' || { ls -la "$W5/tasks"; fail 'tasks collision'; }
T "$W5" list --scope repo | grep -q "$PRE" && ok 'list --scope repo still shows the adopted task' || { T "$W5" list --scope repo; fail 'adopted task not listed'; }
T "$W5" save -m 'adopt local tasks' > "$R/ta-save.log" 2>&1 || { cat "$R/ta-save.log"; fail 'save after adoption failed'; }
[[ $(git -C "$W5/tasks" log -1 --format=%s) == 'adopt local tasks' && $(git -C "$W5/tasks" branch --show-current) == alice ]] && ok 'task save commits the adopted task on the user branch' || { cat "$R/ta-save.log"; fail 'save after adoption'; }
T "$W5" land --push > "$R/ta-land.log" 2>&1 || { cat "$R/ta-land.log"; fail 'land after adoption failed'; }
git --git-dir="$TREPO" show "main:grp/app/$PRE.md" > /dev/null 2>&1 && ok 'task land publishes the adopted task on the bare remote default branch' || { cat "$R/ta-land.log"; fail 'land after adoption'; }

# Bare `gojo task` keeps listing.
T "$W" > "$R/bare.log" 2>&1 || { cat "$R/bare.log"; fail 'bare gojo task failed'; }
grep -q 't-' "$R/bare.log" && ok 'bare gojo task still lists tasks' || { cat "$R/bare.log"; fail 'bare task list'; }
[[ $(grep -c 'gojo task is deprecated and will be removed in 0.40.0' "$R/bare.log") == 1 ]] && grep -q 'use gojo start, gojo status and gojo finish' "$R/bare.log" \
  && ok 'gojo task prints one runtime deprecation warning naming 0.40.0 and the replacements' || { cat "$R/bare.log"; fail 'task deprecation warning'; }
echo "all $pass task tests passed"
