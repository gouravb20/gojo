#!/bin/bash
set -uo pipefail

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
R="$(dirname "$R")/$(basename "$R")" # normalize TMPDIR trailing slash
trap 'rm -rf "$R"' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home"
WS=$R/ws; mkdir -p "$WS/.gojo" "$WS/repos/group"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$WS"
unset GOJO_PROFILE GOJO_CONFIG_HOME
OS_NAME=$(node -p "process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'")

G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }
SEED=$R/seed; mkdir "$SEED"; git -C "$SEED" init -qb main
printf 'one\n' > "$SEED/file.txt"; commit "$SEED" initial
for b in develop master release; do git -C "$SEED" checkout -qb "$b" main; echo "$b" > "$SEED/$b.txt"; commit "$SEED" "$b"; done
git -C "$SEED" checkout -q develop
REMOTE=$R/remote.git; git clone -q --bare "$SEED" "$REMOTE"
for repo in code code-infra special; do git clone -q "$REMOTE" "$WS/repos/group/$repo"; done
python3 -I - "$WS" <<'PY'
import json,sys,os
ws=sys.argv[1]
d=json.load(open(os.environ['SOURCE']+'/domain.example.json')); d['profile']='base'; d['mcp']={'enabled':False,'servers':[]}
json.dump(d,open(ws+'/domain.json','w'),indent=2)
p={
 'version':1,'repository_groups':['group'],'master_first_patterns':['*infra*'],
 'development_branch_priority':['develop','master'],'master_branch_priority':['master','develop'],
 'base_branch_overrides':{'group/special':'release'},'task_directory':'dash','context_root':'.gojo/context/active'
}
json.dump(p,open(ws+'/.gojo/worktree-policy.json','w'),indent=2)
PY
G worktree create group code agent/claude/123-demo > "$R/create.log" 2>&1 || { cat "$R/create.log"; fail 'policy create failed'; }
DEST="$WS/.worktrees/group/code/agent-claude-123-demo"
[[ -d "$DEST/.git" || -f "$DEST/.git" ]] && ok 'policy creation uses dashed task directory' || fail 'destination'
[[ "$(git -C "$DEST" branch --show-current)" == agent/claude/123-demo ]] && ok 'full task branch name retained' || fail 'branch'
[[ "$(git -C "$DEST" rev-parse HEAD)" == "$(git -C "$SEED" rev-parse develop)" ]] && ok 'development repository uses origin/develop' || fail 'develop base'
MAIN_HEAD=$(git -C "$WS/repos/group/code" rev-parse HEAD)
MARKERS=$(find "$WS/repos/group/code/.git/gojo-worktrees" -name '*.json' | wc -l | tr -d ' ')
[[ "$MARKERS" == 1 ]] && grep -q '"created_by": "gojo"' "$WS/repos/group/code/.git/gojo-worktrees/"*.json && ok 'ownership marker recorded in main clone Git metadata' || fail 'marker'
[[ -f "$WS/.gojo/context/active/group/code/agent-claude-123-demo/README.md" ]] && ok 'active context created with task notes' || fail 'context'
[[ "$(G worktree path group code agent/claude/123-demo)" == "$DEST" ]] && ok 'worktree path uses the same policy mapping' || fail 'path'
[[ "$(G worktree context-path group code agent/claude/123-demo)" == "$WS/.gojo/context/active/group/code/agent-claude-123-demo" ]] && ok 'context-path resolves identically' || fail 'context-path'
# Advance develop after cloning: creation must fetch, not use stale origin/develop.
git -C "$SEED" checkout -q develop; echo fresh > "$SEED/fresh.txt"; commit "$SEED" fresh; git -C "$SEED" push -q "$REMOTE" develop
FRESH=$(git -C "$SEED" rev-parse develop)
G worktree create group code agent/claude/124-fresh >/dev/null 2>&1
FRESH_DEST="$WS/.worktrees/group/code/agent-claude-124-fresh"
[[ "$(git -C "$FRESH_DEST" rev-parse HEAD)" == "$FRESH" ]] && ok 'creation fetches and cuts from fresh origin/develop' || fail 'fresh fetch'
[[ "$(git -C "$WS/repos/group/code" rev-parse HEAD)" == "$MAIN_HEAD" ]] && ok 'fetch does not move the main clone HEAD' || fail 'main clone moved'
G worktree create group code-infra agent/claude/125-infra >/dev/null 2>&1
[[ "$(git -C "$WS/.worktrees/group/code-infra/agent-claude-125-infra" rev-parse HEAD)" == "$(git -C "$SEED" rev-parse master)" ]] && ok 'master-first pattern selects origin/master' || fail 'master first'
G worktree create group special agent/claude/126-release >/dev/null 2>&1
[[ "$(git -C "$WS/.worktrees/group/special/agent-claude-126-release" rev-parse HEAD)" == "$(git -C "$SEED" rev-parse release)" ]] && ok 'per-repository override selects its configured base' || fail 'override'
G worktree create group code agent/claude/123-demo > "$R/existing.log" 2>&1; rc=$?
[[ $rc == 1 ]] && ok 're-creating an existing worktree exits 1' || { cat "$R/existing.log"; fail "existing worktree exit code $rc"; }
grep -q 'already exists' "$R/existing.log" && ok 'existing task/branch is never reused silently' || fail 'existing branch refusal'
# P3: uncaught user errors print one "error:" line, never a Node stack.
grep -q '^error: worktree already exists' "$R/existing.log" && ok 'an existing worktree reports a single error: line' || { cat "$R/existing.log"; fail 'missing error: prefix'; }
! grep -q '^    at ' "$R/existing.log" && ! grep -q '^Error: ' "$R/existing.log" && ok 'an existing worktree prints no stack trace' || { cat "$R/existing.log"; fail 'stack leaked'; }
G worktree create group code 'bad name!' > "$R/badname.log" 2>&1; rc=$?
[[ $rc == 1 ]] && ok 'an invalid branch name exits 1' || { cat "$R/badname.log"; fail "invalid name exit code $rc"; }
grep -q '^error: invalid Git branch name: bad name!' "$R/badname.log" && ok 'an invalid branch name reports a single error: line' || { cat "$R/badname.log"; fail 'invalid name message'; }
! grep -q '^    at ' "$R/badname.log" && ok 'an invalid branch name prints no stack trace' || { cat "$R/badname.log"; fail 'invalid name stack'; }
# GOJO_DEBUG=1 must not regress; a stack there is allowed.
GOJO_DEBUG=1 G worktree create group code agent/claude/123-demo > "$R/existing-debug.log" 2>&1; rc=$?
[[ $rc == 1 ]] && grep -q 'already exists' "$R/existing-debug.log" && ok 'GOJO_DEBUG=1 still reports the same user error and exit code' || { cat "$R/existing-debug.log"; fail 'GOJO_DEBUG regression'; }
GOJO_DEBUG=1 G worktree create group code 'bad name!' > "$R/badname-debug.log" 2>&1; rc=$?
[[ $rc == 1 ]] && grep -q 'invalid Git branch name' "$R/badname-debug.log" && ok 'GOJO_DEBUG=1 does not crash on an invalid branch name' || { cat "$R/badname-debug.log"; fail 'GOJO_DEBUG invalid name'; }
mkdir -p "$WS/repos/other/code"; git clone -q "$REMOTE" "$WS/repos/other/code"
if G worktree create other code agent/claude/127-group > "$R/group.log" 2>&1; then fail 'disallowed group accepted'; fi
grep -q 'group is not allowed' "$R/group.log" && ok 'repository group policy is enforced' || fail 'group guard'
# A local-only repository needs an explicit base; it is never silently based on HEAD otherwise.
LOCAL=$R/local; git init -qb main "$LOCAL"; echo local > "$LOCAL/a"; commit "$LOCAL" local
mkdir -p "$WS/repos/group"; cp -R "$LOCAL" "$WS/repos/group/local"
if G worktree create group local agent/claude/128-no-base > "$R/nobase.log" 2>&1; then fail 'missing origin accepted without base'; fi
grep -q 'no origin remote' "$R/nobase.log" && ok 'local-only source requires an explicit base' || fail 'no origin guard'
G worktree create group local agent/claude/129-local --base HEAD >/dev/null 2>&1
[[ "$(git -C "$WS/.worktrees/group/local/agent-claude-129-local" rev-parse HEAD)" == "$(git -C "$LOCAL" rev-parse HEAD)" ]] && ok 'explicit base supports local-only repositories' || fail 'explicit base'
# Base precedence is explicit, fresh policy remote, then an explicitly enabled lock.
node --input-type=module - "$B/src/worktrees/lifecycle.mjs" "$WS" "$WS/repos/group/code" "$LOCAL" \
  "$(git -C "$SEED" rev-parse release)" "$(git -C "$SEED" rev-parse develop)" "$(git -C "$LOCAL" rev-parse HEAD)" <<'JSEOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const { createLifecycleWorktree } = await import(process.argv[2]);
const [ws, source, local, release, oldDevelop, localHead] = process.argv.slice(3);
const policy = {
  repositoryGroups: [], masterFirstPatterns: [], developmentBranchPriority: ['develop', 'main', 'master'],
  masterBranchPriority: ['master', 'main', 'develop'], baseBranchOverrides: {},
  taskDirectory: 'dash', contextRoot: '.gojo/context/active',
};
const gitDir = (repo) => spawnSync('git', ['-C', repo, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim();
const make = (name, sourceRepo, baseOverride, lockedCommit, useLockedBase) => createLifecycleWorktree({
  ws, source: sourceRepo, sourceGitDir: gitDir(sourceRepo), group: 'group', repoName: 'direct', branch: `agent/claude/${name}`,
  destination: `${ws}/.worktrees/direct/${name}`, baseOverride, lockedCommit, useLockedBase, policy,
});
assert.equal(make('base-explicit', source, 'origin/release', oldDevelop, true).commit, release);
assert.equal(make('base-policy', source, '', oldDevelop, false).commit, spawnSync('git', ['-C', source, 'rev-parse', 'origin/develop'], { encoding: 'utf8' }).stdout.trim());
assert.equal(make('base-policy-before-lock', source, '', release, true).commit, spawnSync('git', ['-C', source, 'rev-parse', 'origin/develop'], { encoding: 'utf8' }).stdout.trim());
assert.equal(make('base-lock', local, '', localHead, true).commit, localHead);
const invalidDestination = `${ws}/.worktrees/direct/base-invalid-lock`;
assert.throws(() => make('base-invalid-lock', local, '', '0'.repeat(40), true), /locked base.*not a commit/);
assert.equal(fs.existsSync(invalidDestination), false);
JSEOF
ok 'explicit, fresh-policy and validated locked bases follow the required precedence'
# Existing symlinks in the context destination are refused before Git mutation.
mv "$WS/.gojo/context" "$R/context-real"
mkdir "$R/context-outside"
ln -s "$R/context-outside" "$WS/.gojo/context"
if G worktree create group code agent/claude/130-context-link > "$R/context-link.log" 2>&1; then fail 'symlinked context root accepted'; fi
grep -q 'must not contain symlinks' "$R/context-link.log" && ok 'context policy rejects symlinked destination components' || { cat "$R/context-link.log"; fail 'context symlink validation'; }
[[ ! -e "$R/context-outside/active/group" ]] && ok 'context symlink refusal writes nothing outside the workspace' || fail 'context escape write'
[[ ! -e "$WS/.worktrees/group/code/agent-claude-130-context-link" \
  && -z "$(git -C "$WS/repos/group/code" branch --list 'agent/claude/130-context-link')" \
  && -z "$(find "$WS/repos/group/code/.git/gojo-worktrees" -type f -name '*.json' -exec grep -l '130-context-link' {} + 2>/dev/null)" ]] \
  && ok 'invalid context leaves no worktree, branch or ownership marker' || fail 'context preflight Git artifacts'
node --input-type=module - "$B/src/worktrees/lifecycle.mjs" "$WS" "$LOCAL" <<'JSEOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const { createLifecycleWorktree, markerPath } = await import(process.argv[2]);
const [ws, source] = process.argv.slice(3);
const sourceGitDir = spawnSync('git', ['-C', source, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim();
const branch = 'agent/claude/direct-context-link';
const destination = `${ws}/.worktrees/direct/direct-context-link`;
const policy = { repositoryGroups: [], contextRoot: '.gojo/context/active', taskDirectory: 'dash' };
assert.throws(() => createLifecycleWorktree({
  ws, source, sourceGitDir, group: 'group', repoName: 'direct', branch, destination,
  baseOverride: 'HEAD', lockedCommit: '', policy,
}), /must not contain symlinks/);
assert.equal(fs.existsSync(destination), false);
assert.notEqual(spawnSync('git', ['-C', source, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status, 0);
assert.equal(fs.existsSync(markerPath(sourceGitDir, destination)), false);
JSEOF
ok 'direct lifecycle context validation precedes every Git mutation'
rm "$WS/.gojo/context"; mv "$R/context-real" "$WS/.gojo/context"
# Direct module guard: the workspace itself can never be a source.
node --input-type=module - "$B/src/worktrees/lifecycle.mjs" "$WS" <<'JSEOF'
const { createLifecycleWorktree } = await import(process.argv[2]);
const ws = process.argv[3];
let refused = false;
try {
  createLifecycleWorktree({ ws, source: ws, sourceGitDir: ws + '/.git', group: 'group', repoName: 'x', branch: 'agent/claude/self', destination: ws + '/.worktrees/x', baseOverride: 'HEAD', lockedCommit: '', policy: { repositoryGroups: [], contextRoot: '.gojo/context/active', taskDirectory: 'dash' } });
} catch (e) { refused = /refusing to use the workspace/.test(e.message); }
if (!refused) throw new Error('workspace source was not refused');
JSEOF
ok 'workspace itself is rejected as a worktree source'
grep -q '^/.gojo/context/active/$' "$WS/.gitignore" && ok 'active context is excluded from Git' || fail 'context ignore'
G worktree guard group code status >/dev/null 2>&1 && ok 'guard allows read-only Git inspection in a main clone' || fail 'read-only guard'
G worktree guard group code fetch origin --prune >/dev/null 2>&1 && ok 'guard allows exactly fetch origin --prune' || fail 'fetch guard'
if G worktree guard group code checkout develop > "$R/guard-checkout.log" 2>&1; then fail 'guard allowed checkout in main clone'; fi
grep -q 'main clone is read-only' "$R/guard-checkout.log" && ok 'guard denies checkout in a main clone' || fail 'checkout guard'
if G worktree guard group code fetch origin > "$R/guard-fetch.log" 2>&1; then fail 'guard allowed non-prune fetch'; fi
grep -q 'main clone is read-only' "$R/guard-fetch.log" && ok 'guard denies every other fetch form' || fail 'fetch form guard'
if G worktree guard group code commit -m no > "$R/guard-commit.log" 2>&1; then fail 'guard allowed commit in main clone'; fi
grep -q 'use a task worktree' "$R/guard-commit.log" && ok 'guard directs writes to a task worktree' || fail 'commit guard'
# The real CLI uses a valid locked commit only with --locked-base and no fresh remote base.
python3 -I - "$WS/domain.json" "$LOCAL" <<'PY'
import json,sys
p,repo=sys.argv[1:]; d=json.load(open(p)); d.setdefault('repositories',{})['items']=[{'path':'repos/group/local','repo':repo}]; json.dump(d,open(p,'w'),indent=2)
PY
G sync --no-plugins --no-mcp --update-lock > "$R/lock-sync.log" 2>&1 || { cat "$R/lock-sync.log"; fail 'lock generation for CLI fallback'; }
if G worktree create group local agent/claude/131-cli-without-lock > "$R/without-lock.log" 2>&1; then fail 'local-only CLI create used lock without opt-in'; fi
grep -q 'no origin remote' "$R/without-lock.log" && ok 'CLI does not use a locked commit without --locked-base' || { cat "$R/without-lock.log"; fail 'CLI lock opt-in guard'; }
G worktree create group local agent/claude/132-cli-locked --locked-base > "$R/with-lock.log" 2>&1 || { cat "$R/with-lock.log"; fail 'CLI locked-base fallback'; }
[[ "$(git -C "$WS/.worktrees/group/local/agent-claude-132-cli-locked" rev-parse HEAD)" == "$(git -C "$LOCAL" rev-parse HEAD)" ]] \
  && ok 'CLI --locked-base falls back to the validated lock when no policy remote exists' || fail 'CLI locked-base commit'
# P3: src/errors.mjs contract (pure, no process needed).
node --input-type=module - "$B/src/errors.mjs" <<'JSEOF'
import assert from 'node:assert/strict';
const { UserError, describeFatal } = await import(process.argv[2]);
const user = new UserError('nope');
assert.equal(user.name, 'UserError');
assert.ok(user instanceof Error);
assert.deepEqual(describeFatal(user), { text: 'error: nope', exitCode: 1 });
assert.deepEqual(describeFatal(new UserError('go away', { exitCode: 2 })), { text: 'error: go away', exitCode: 2 });
const internal = describeFatal(new TypeError('boom'));
assert.equal(internal.exitCode, 1);
assert.ok(internal.text.startsWith('internal error: boom'), internal.text);
assert.ok(internal.text.includes('GOJO_DEBUG=1'), internal.text);
assert.ok(!internal.text.includes(' at '), 'no stack without debug');
const debugged = describeFatal(new TypeError('boom'), { debug: true });
assert.equal(debugged.exitCode, 1);
assert.ok(debugged.text.includes(' at '), 'stack with debug');
assert.deepEqual(describeFatal(new ReferenceError('x is not defined')).text.startsWith('internal error:'), true);
for (const code of ['EACCES', 'ENOENT', 'ENOSPC']) {
  assert.deepEqual(describeFatal(Object.assign(new Error('cannot do it'), { code })), { text: 'error: cannot do it', exitCode: 1 }, code);
}
const bare = describeFatal('plain string');
assert.ok(bare.text.startsWith('internal error:'), bare.text);
assert.ok(bare.text.includes('plain string'), bare.text);
assert.ok(describeFatal('plain string', { debug: true }).text.includes('plain string'));
assert.deepEqual(describeFatal(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })), { text: '', exitCode: 0 });
// A numeric or non-system `code` is not a user error.
assert.ok(describeFatal(Object.assign(new Error('x'), { code: 42 })).text.startsWith('internal error:'));
assert.ok(describeFatal(Object.assign(new Error('x'), { code: 'not-a-code' })).text.startsWith('internal error:'));
JSEOF
[[ $? -eq 0 ]] && ok 'describeFatal classifies user, system, internal, debug and EPIPE errors' || fail 'errors.mjs contract'
# A3: a large listing piped into head must exit quietly, not raise an unhandled EPIPE.
python3 -I - "$WS/domain.json" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p))
d.setdefault('repositories',{})['items']=[{'path':f'repos/bulk/r{i}','repo':f'file:///nonexistent/bulk-{i}.git','ref':'main'} for i in range(4000)]
json.dump(d,open(p,'w'))
PY
G repo list --workspace "$WS" 2> "$R/epipe.err" | head -1 > "$R/epipe.out"
[[ $(wc -l < "$R/epipe.out" | tr -d ' ') == 1 ]] && grep -q '^repos/bulk/r' "$R/epipe.out" && ok 'a large listing piped into head yields its first line' || { head -2 "$R/epipe.out"; fail 'epipe first line'; }
! grep -q "Unhandled 'error' event" "$R/epipe.err" && ! grep -q 'EPIPE' "$R/epipe.err" && ok 'closing stdout early raises no unhandled EPIPE' || { cat "$R/epipe.err"; fail 'unhandled EPIPE'; }
echo "PASS: $pass worktree lifecycle tests"
