#!/bin/bash
# gojo finish: read-only planning over real gojo start records. Git remotes are
# local; gh/az are fakes that only answer version and PR-list calls.
set -uo pipefail
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-finish.XXXXXX")
trap '[[ "${KEEP:-}" == 1 ]] || rm -rf "$R"' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin"
WS=$R/ws; mkdir -p "$WS/.gojo" "$WS/repos/shop"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$WS"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export CALLS="$R/tool-calls" PATH="$R/bin:$PATH"
unset GOJO_PROFILE GOJO_CONFIG_HOME
: > "$CALLS"
cat > "$R/bin/gh" <<'SCRIPT'
#!/bin/sh
S=$(dirname "$0")/..
echo "gh $*" >> "$CALLS"
if [ "$1" = "--version" ]; then
  [ "${GH_AVAILABLE:-yes}" = yes ] || exit 127
  echo 'gh version test'; exit 0
fi
if [ "$1 $2" = "pr create" ]; then
  shift 2; repo=''; head=''; base=''
  while [ $# -gt 0 ]; do case "$1" in
    --repo) repo=$2; shift 2;; --head) head=$2; shift 2;; --base) base=$2; shift 2;;
    --title|--body) shift 2;; *) shift;; esac; done
  n=$(( $(cat "$S/gh-n" 2>/dev/null || echo 41) + 1 )); echo "$n" > "$S/gh-n"
  tip=$(git rev-parse HEAD)
  printf '{"number":%s,"url":"https://github.com/%s/pull/%s","state":"OPEN","headRefName":"%s","baseRefName":"%s","headRefOid":"%s","headRepository":{"name":"%s"},"headRepositoryOwner":{"login":"%s"}}\n' \
    "$n" "$repo" "$n" "$head" "$base" "$tip" "${repo#*/}" "${repo%%/*}" >> "$S/gh-rows"
  echo "https://github.com/$repo/pull/$n"
  exit 0
fi
if [ "$1 $2" = "pr edit" ]; then
  shift 2; printf '%s\n' "$*" >> "$S/gh-edits"; exit 0
fi
[ "${GH_QUERY_FAIL:-}" != 1 ] || { echo 'network unavailable' >&2; exit 1; }
if [ -n "${GH_PR_JSON+x}" ]; then printf '%s\n' "$GH_PR_JSON"; exit 0; fi
if [ -s "$S/gh-rows" ]; then printf '[%s]\n' "$(paste -sd, "$S/gh-rows")"; else echo '[]'; fi
SCRIPT
cat > "$R/bin/az" <<'SCRIPT'
#!/bin/sh
S=$(dirname "$0")/..
echo "az $* [dyn=${AZURE_EXTENSION_USE_DYNAMIC_INSTALL:-}]" >> "$CALLS"
if [ "$1" = "--version" ]; then
  [ "${AZ_AVAILABLE:-yes}" = yes ] || exit 127
  echo 'azure-cli test'; exit 0
fi
if [ "$1 $2 $3" = "repos pr create" ]; then
  shift 3; repo=''; source=''; target=''
  while [ $# -gt 0 ]; do case "$1" in
    --repository) repo=$2; shift 2;; --source-branch) source=$2; shift 2;;
    --target-branch) target=$2; shift 2;; --org|--project|--title|--description) shift 2;;
    *) shift;; esac; done
  n=$(( $(cat "$S/az-n" 2>/dev/null || echo 72) + 1 )); echo "$n" > "$S/az-n"
  tip=$(git rev-parse HEAD)
  printf '{"pullRequestId":%s,"url":"https://dev.azure.com/acme/Shop/_git/%s/pullrequest/%s","status":"active","sourceRefName":"%s","targetRefName":"%s","lastMergeSourceCommit":{"commitId":"%s"}}\n' \
    "$n" "$repo" "$n" "$source" "$target" "$tip" >> "$S/az-rows"
  printf '{"pullRequestId":%s,"url":"https://dev.azure.com/acme/Shop/_git/%s/pullrequest/%s"}\n' "$n" "$repo" "$n"
  exit 0
fi
if [ "$1 $2 $3" = "repos pr update" ]; then
  printf '%s\n' "$*" >> "$S/az-edits"; echo '{}'; exit 0
fi
[ "${AZ_QUERY_FAIL:-}" != 1 ] || { echo 'network unavailable' >&2; exit 1; }
if [ -n "${AZ_PR_JSON+x}" ]; then printf '%s\n' "$AZ_PR_JSON"; exit 0; fi
if [ -s "$S/az-rows" ]; then printf '[%s]\n' "$(paste -sd, "$S/az-rows")"; else echo '[]'; fi
SCRIPT
chmod +x "$R/bin/gh" "$R/bin/az"
G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }

SEED=$R/seed; mkdir "$SEED"; git -C "$SEED" init -qb main
printf 'one\n' > "$SEED/file.txt"; commit "$SEED" initial
BASE=$(git -C "$SEED" rev-parse HEAD)
for repo in schema producer; do
  git -C "$SEED" clone -q --bare "$SEED" "$R/shared-$repo.git"
  git -C "$SEED" clone -q "$R/shared-$repo.git" "$WS/repos/shop/$repo"
done
python3 -I - "$WS" "$SOURCE" <<'PY'
import json, sys
ws, source = sys.argv[1], sys.argv[2]
d = json.load(open(f'{source}/domain.example.json'))
d['repositories'] = {'root': 'repos', 'items': [
  {'path': 'repos/shop/schema', 'repo': 'git@github.com:acme/schema.git'},
  {'path': 'repos/shop/producer', 'repo': 'git@ssh.dev.azure.com:v3/acme/Shop/producer.git'},
], 'submodules': False}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
json.dump({'version': 1, 'repository_groups': ['shop'], 'task_directory': 'preserve',
           'context_root': '.gojo/context/active', 'development_branch_priority': ['main'],
           'master_first_patterns': [], 'master_branch_priority': ['main']},
          open(f'{ws}/.gojo/worktree-policy.json', 'w'), indent=2)
PY
git -C "$WS" init -qb main
G start ADO-1234 --repos schema,producer > "$R/start.log" 2>&1 || { cat "$R/start.log"; fail 'start'; }
SCHEMA="$WS/.worktrees/shop/schema/ADO-1234"
PRODUCER="$WS/.worktrees/shop/producer/ADO-1234"
RECORD="$WS/.gojo/context/tasks/ADO-1234.json"
checksum() { cksum "$RECORD"; }

# 1. a fresh task: no actions, no writes, both providers inspected read-only
before=$(checksum)
G finish ADO-1234 --json > "$R/fresh.json" 2> "$R/fresh.err" || { cat "$R/fresh.err"; fail 'fresh finish'; }
BASE="$BASE" node - "$R/fresh.json" <<'JS' && ok 'fresh task produces a complete dry-run with no publish actions' || fail 'fresh plan'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(p.dryRun, true); assert.equal(p.ok, true); assert.equal(p.testsRun, false);
assert.equal(p.task.branch, 'ADO-1234');
assert.equal(p.task.workItem.url, 'https://dev.azure.com/acme/Shop/_workitems/edit/1234');
assert.deepEqual(p.mergeOrder, ['shop/schema', 'shop/producer']);
assert.deepEqual(p.repositories.map((r) => r.status), ['nothing-to-ship', 'nothing-to-ship']);
assert.deepEqual(p.repositories.map((r) => r.provider.kind), ['github', 'azure-devops']);
assert.deepEqual(p.repositories.map((r) => r.prStatus), ['none', 'none']);
assert.deepEqual(p.repositories.map((r) => r.aheadBase), [0, 0]);
assert.deepEqual(p.actions, []);
assert.ok(p.repositories.every((r) => r.tool.available && r.checks[0].status === 'not-run'));
JS
[[ "$before" == "$(checksum)" ]] && ok 'planning never writes the task record' || fail 'record changed'
grep -q 'gh pr list --repo acme/schema --head ADO-1234 --state all' "$CALLS" \
  && grep -q 'az repos pr list --repository producer --source-branch refs/heads/ADO-1234' "$CALLS" \
  && ! grep -Eq 'pr create|push -u' "$CALLS" && ok 'host calls are read-only PR lookups for the recorded branch' || { cat "$CALLS"; fail 'tool calls'; }

# 2. dirty work blocks the plan and names a commit action
printf 'change\n' > "$SCHEMA/change.txt"
G finish ADO-1234 --json > "$R/dirty.json" 2>&1 && fail 'dirty plan passed' || true
node - "$R/dirty.json" <<'JS' && ok 'uncommitted changes block the plan and produce a commit action' || fail 'dirty plan'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const r = p.repositories[0];
assert.equal(p.ok, false); assert.equal(r.dirty, true); assert.equal(r.status, 'dirty');
assert.ok(r.problems.includes('uncommitted changes'));
assert.equal(r.actions[0].type, 'commit');
JS

# 3. a local commit produces push and create-PR actions
commit "$SCHEMA" 'change schema'
G finish ADO-1234 --json > "$R/commit.json" 2>&1 || { cat "$R/commit.json"; fail 'commit plan'; }
node - "$R/commit.json" <<'JS' && ok 'one unpushed commit produces push and create-pr in structured form' || fail 'commit actions'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const r = p.repositories[0];
assert.equal(p.ok, true); assert.equal(r.aheadBase, 1); assert.equal(r.unpushed, 1);
assert.deepEqual(r.actions.map((a) => a.type), ['push', 'create-pr']);
assert.match(r.actions[0].command, /push -u origin 'ADO-1234'$/);
assert.deepEqual(p.repositories[1].actions, []);
JS

# 4. after a real local push, only PR creation remains
git -C "$SCHEMA" push -qu origin ADO-1234 > "$R/push.log" 2>&1 || { cat "$R/push.log"; fail 'test push'; }
G finish ADO-1234 --json > "$R/pushed.json" 2>&1 || fail 'pushed plan'
node - "$R/pushed.json" <<'JS' && ok 'a pushed branch retains create-pr but drops the push action' || fail 'pushed actions'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[0];
assert.equal(r.unpushed, 0); assert.equal(r.upstream, 'origin/ADO-1234'); assert.equal(r.aheadBase, 1);
assert.deepEqual(r.actions.map((a) => a.type), ['create-pr']);
JS

# 5. an open PR is reused; a new commit asks to update it, not create another
ghpr() { printf '[{"number":%s,"url":"https://github.com/acme/schema/pull/%s","state":"%s","headRefName":"ADO-1234","baseRefName":"%s","headRefOid":"%s","headRepository":{"name":"%s"},"headRepositoryOwner":{"login":"%s"}}]' "$1" "$1" "$2" "${3:-main}" "$4" "${5:-schema}" "${6:-acme}"; }
export GH_PR_JSON=$(ghpr 42 OPEN main "$(git -C "$SCHEMA" rev-parse HEAD)")
G finish ADO-1234 --json > "$R/open.json" 2>&1 || fail 'open PR plan'
node - "$R/open.json" <<'JS' && ok 'an open GitHub PR is reported for review instead of duplicated' || fail 'open PR'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[0];
assert.equal(r.pullRequests[0].id, 42); assert.equal(r.pullRequests[0].state, 'open');
assert.deepEqual(r.actions.map((a) => a.type), ['review-pr']);
JS
printf 'second\n' >> "$SCHEMA/file.txt"; commit "$SCHEMA" 'update schema'
G finish ADO-1234 --json > "$R/update.json" 2>&1 || fail 'update PR plan'
node - "$R/update.json" <<'JS' && ok 'new unpushed work becomes push plus update-pr for the existing PR' || fail 'update PR'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[0];
assert.deepEqual(r.actions.map((a) => a.type), ['push', 'update-pr']);
assert.equal(r.actions[1].url, 'https://github.com/acme/schema/pull/42');
JS

# 6. Azure's active status is an open PR too
export AZ_PR_JSON=$(printf '[{"pullRequestId":73,"status":"active","sourceRefName":"refs/heads/ADO-1234","targetRefName":"refs/heads/main","lastMergeSourceCommit":{"commitId":"%s"}}]' "$(git -C "$PRODUCER" rev-parse HEAD)")
G finish ADO-1234 --json > "$R/azure.json" 2>&1 || fail 'Azure PR plan'
node - "$R/azure.json" <<'JS' && ok 'Azure active PRs normalize to open with a web URL' || fail 'Azure PR'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[1];
assert.equal(r.pullRequests[0].state, 'open'); assert.equal(r.pullRequests[0].id, 73);
assert.equal(r.pullRequests[0].url, 'https://dev.azure.com/acme/Shop/_git/producer/pullrequest/73');
assert.deepEqual(r.actions.map((a) => a.type), ['review-pr']);
JS
unset AZ_PR_JSON

# 7. query and tooling failures block only work that needs shipping
GH_QUERY_FAIL=1 G finish ADO-1234 --json > "$R/query-fail.json" 2>&1 && fail 'failed PR query passed' || true
node - "$R/query-fail.json" <<'JS' && ok 'a failed PR query blocks a branch with work and preserves the diagnostic' || fail 'query failure'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(p.ok, false); assert.equal(p.repositories[0].prStatus, 'unknown');
assert.match(p.problems.join('\n'), /could not determine existing PRs/);
assert.match(p.warnings.join('\n'), /network unavailable/);
JS
GH_AVAILABLE=no G finish ADO-1234 --json > "$R/no-gh.json" 2>&1 && fail 'missing gh passed' || true
node - "$R/no-gh.json" <<'JS' && ok 'missing gh blocks PR planning without hiding the local commit state' || fail 'missing gh'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[0];
assert.equal(r.tool.available, false); assert.equal(r.prStatus, 'unavailable');
assert.equal(r.unpushed, 1); assert.ok(r.problems.some((p) => p.includes('gh is required')));
JS

# 8. wrong branches and missing worktrees are explicit blockers
git -C "$PRODUCER" checkout -qb other > /dev/null 2>&1
G finish ADO-1234 --json > "$R/branch.json" 2>&1 && fail 'wrong branch passed' || true
node - "$R/branch.json" <<'JS' && ok 'a worktree on the wrong branch is refused' || fail 'wrong branch'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(p.ok, false); assert.match(p.problems.join('\n'), /expected branch ADO-1234, found other/);
JS
git -C "$PRODUCER" checkout -q ADO-1234
mv "$PRODUCER" "$PRODUCER.moved"
G finish ADO-1234 --json > "$R/missing.json" 2>&1 && fail 'missing worktree passed' || true
node - "$R/missing.json" <<'JS' && ok 'a missing worktree is named and never recreated by the planner' || fail 'missing worktree'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(p.repositories[1].exists, false); assert.equal(p.repositories[1].status, 'missing');
assert.match(p.problems.join('\n'), /worktree is missing/);
JS
[[ -d "$PRODUCER.moved" && ! -e "$PRODUCER" ]] && ok 'the planner does not restore or mutate missing worktrees' || fail 'worktree mutated'
mv "$PRODUCER.moved" "$PRODUCER"

# 9. apply-like flags and legacy records fail closed; text output stays a dry run
before=$(checksum)
G finish ADO-1234 --push > "$R/apply.log" 2>&1 && fail '--push was accepted' || true
grep -q -- '--push is not implemented' "$R/apply.log" && [[ "$before" == "$(checksum)" ]] \
  && ok 'the unimplemented --push flag is refused without changing the record' || { cat "$R/apply.log"; fail 'apply refusal'; }
G finish t-abc123 > "$R/legacy.log" 2>&1 && fail 'legacy task id was accepted' || true
grep -q 'no gojo start task record' "$R/legacy.log" && grep -q 'legacy gojo task IDs are not supported' "$R/legacy.log" \
  && ok 'legacy task IDs are not silently routed through the new planner' || { cat "$R/legacy.log"; fail 'legacy refusal'; }
G finish ADO-1234 > "$R/text.log" 2>&1 || true
grep -q 'dry run; nothing will be pushed, created or removed' "$R/text.log" && grep -q 'tests: not run' "$R/text.log" \
  && grep -q 'merge order: shop/schema -> shop/producer' "$R/text.log" \
  && ok 'text output says dry run, merge order and tests-not-run' || { cat "$R/text.log"; fail 'text output'; }
# 10. only origin/<task-branch> counts as published: a backup branch is not
export GH_PR_JSON='[]'
git -C "$SCHEMA" push -q origin HEAD:refs/heads/backup > "$R/backup.log" 2>&1 || { cat "$R/backup.log"; fail 'backup push'; }
G finish ADO-1234 --json > "$R/backup.json" 2>&1 || fail 'backup plan'
node - "$R/backup.json" <<'JS' && ok 'a push to another branch does not count as publishing the task branch' || fail 'backup branch'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[0];
assert.equal(r.unpushed, 1); assert.ok(r.actions.some((a) => a.type === 'push'));
JS

# 11. PRs for another base or another fork never satisfy the recorded task
HEAD_SCHEMA=$(git -C "$SCHEMA" rev-parse HEAD)
for variant in "release schema acme" "main schema someone-else"; do
  set -- $variant
  GH_PR_JSON=$(ghpr 50 OPEN "$1" "$HEAD_SCHEMA" "$2" "$3") G finish ADO-1234 --json > "$R/foreign.json" 2>&1 || fail 'foreign PR plan'
  node - "$R/foreign.json" <<'JS' || fail "foreign PR ($variant)"
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[0];
assert.ok(r.actions.some((a) => a.type === 'create-pr')); assert.ok(!r.actions.some((a) => a.type === 'review-pr'));
assert.match(r.warnings.join('\n'), /did not match the recorded base and head repository/);
JS
done
ok 'open PRs into another base or from another fork are not reused'

# 12. empty or unusable host output is a failed query, not "no PR"
for payload in '' '[{}]' 'not json'; do
  GH_PR_JSON="$payload" G finish ADO-1234 --json > "$R/bad-pr.json" 2>&1 && fail "unusable PR response accepted: $payload" || true
  node - "$R/bad-pr.json" <<'JS' || fail "unusable PR response: $payload"
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const r = p.repositories[0];
assert.equal(r.prStatus, 'unknown'); assert.equal(p.ok, false);
assert.ok(!r.actions.some((a) => a.type === 'create-pr'));
JS
done
ok 'blank output, rows without identity and invalid JSON block instead of planning create-pr'

# 13. a merged PR only covers the tip it merged
git -C "$SCHEMA" push -q origin ADO-1234 > "$R/p2.log" 2>&1 || { cat "$R/p2.log"; fail 'push for merged test'; }
OLD_TIP=$(git -C "$SCHEMA" rev-parse HEAD~1)
GH_PR_JSON=$(ghpr 60 MERGED main "$OLD_TIP") G finish ADO-1234 --json > "$R/merged-old.json" 2>&1 || fail 'merged-old plan'
GH_PR_JSON=$(ghpr 60 MERGED main "$HEAD_SCHEMA") G finish ADO-1234 --json > "$R/merged-tip.json" 2>&1 || fail 'merged-tip plan'
node - "$R/merged-old.json" "$R/merged-tip.json" <<'JS' && ok 'follow-up work after a merged PR plans a new PR; the merged tip itself is done' || fail 'merged tip'
const assert = require('node:assert/strict');
const [o, t] = process.argv.slice(2).map((f) => JSON.parse(require('node:fs').readFileSync(f, 'utf8')).repositories[0]);
assert.ok(o.actions.some((a) => a.type === 'create-pr')); assert.notEqual(o.status, 'merged');
assert.equal(t.status, 'merged'); assert.deepEqual(t.actions.map((a) => a.type), ['cleanup']);
JS
export GH_PR_JSON='[]'

# 14. diverged origin/<task> is a reconcile blocker, never a plain push
git clone -q "$R/shared-schema.git" "$R/other" && git -C "$R/other" checkout -q ADO-1234 \
  && printf 'remote\n' > "$R/other/remote.txt" && commit "$R/other" 'remote work' && git -C "$R/other" push -q origin ADO-1234 \
  || fail 'divergence setup'
git -C "$SCHEMA" fetch -q origin
printf 'local\n' > "$SCHEMA/local.txt"; commit "$SCHEMA" 'local work'
G finish ADO-1234 --json > "$R/diverged.json" 2>&1 && fail 'diverged plan passed' || true
node - "$R/diverged.json" <<'JS' && ok 'diverged history produces reconcile and no push' || fail 'divergence'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const r = p.repositories[0];
assert.equal(p.ok, false); assert.equal(r.behindOrigin, 1); assert.equal(r.unpushed, 1);
assert.ok(r.actions.some((a) => a.type === 'reconcile')); assert.ok(!r.actions.some((a) => a.type === 'push' || a.type === 'create-pr'));
JS
git -C "$SCHEMA" reset -q --hard origin/ADO-1234

# 15. status.showUntrackedFiles=no cannot hide untracked work
git -C "$SCHEMA" config status.showUntrackedFiles no; printf 'x\n' > "$SCHEMA/hidden.txt"
G finish ADO-1234 --json > "$R/hidden.json" 2>&1 && fail 'hidden untracked passed' || true
node - "$R/hidden.json" <<'JS' && ok 'untracked files block the plan even when Git config hides them' || fail 'hidden untracked'
const assert = require('node:assert/strict');
assert.equal(JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[0].dirty, true);
JS
git -C "$SCHEMA" config --unset status.showUntrackedFiles; rm "$SCHEMA/hidden.txt"

# 16. a different clone at the recorded path is not trusted and gets no actions
mv "$PRODUCER" "$PRODUCER.real"
git clone -q "$R/shared-producer.git" "$PRODUCER" && git -C "$PRODUCER" checkout -qb ADO-1234
G finish ADO-1234 --json > "$R/impostor.json" 2>&1 && fail 'impostor clone passed' || true
node - "$R/impostor.json" <<'JS' && ok 'a different clone at the recorded path is refused with no publish actions' || fail 'impostor'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[1];
assert.equal(r.trusted, false); assert.equal(r.status, 'blocked'); assert.deepEqual(r.actions, []);
JS
rm -rf "$PRODUCER"; mv "$PRODUCER.real" "$PRODUCER"

# 17. GitHub remote spellings and read-only Azure invocation
node --input-type=module - "$SOURCE" <<'JS' && ok 'GitHub ssh://, https trailing-slash and .git URL forms resolve' || fail 'github url forms'
import assert from 'node:assert/strict';
const { githubRepoOf } = await import(`${process.argv[2]}/src/tasks/record.mjs`);
for (const url of ['ssh://git@github.com/acme/schema.git', 'ssh://git@github.com:22/acme/schema', 'https://github.com/acme/schema/', 'https://github.com/acme/schema.git', 'git@github.com:acme/schema.git']) {
  assert.equal(githubRepoOf(url), 'acme/schema', url);
}
assert.equal(githubRepoOf('https://example.com/acme/schema'), null);
JS
grep '^az ' "$CALLS" | grep -vq 'dyn=no' && { grep '^az ' "$CALLS"; fail 'az without dynamic-install disabled'; } || ok 'every az call disables dynamic extension installation'

# 18. an empty task record is refused
node -e "
const fs=require('fs');const r=JSON.parse(fs.readFileSync('$RECORD','utf8'));
r.id='ADO-9999';r.repos=[];r.mergeOrder=[];
fs.writeFileSync('$WS/.gojo/context/tasks/ADO-9999.json',JSON.stringify(r,null,2));"
G finish ADO-9999 > "$R/empty.log" 2>&1 && fail 'empty record planned' || true
grep -q 'lists no repositories' "$R/empty.log" && ok 'a record with no repositories is refused' || { cat "$R/empty.log"; fail 'empty record'; }

# 19. external worktree root (with a space), adopted record without a base commit
W2=$R/ws2; EXT="$R/ext root"; mkdir -p "$W2/.gojo" "$W2/repos/shop" "$EXT"
git -C "$SEED" clone -q "$R/shared-schema.git" "$W2/repos/shop/schema"
python3 -I - "$W2" "$SOURCE" "$EXT" <<'PY'
import json, sys
ws, source, ext = sys.argv[1:4]
d = json.load(open(f'{source}/domain.example.json'))
d['repositories'] = {'root': 'repos', 'items': [{'path': 'repos/shop/schema', 'repo': 'git@github.com:acme/schema.git'}], 'submodules': False}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
json.dump({'worktrees': {'root': ext}}, open(f'{ws}/domain.local.json', 'w'), indent=2)
json.dump({'version': 1, 'repository_groups': ['shop'], 'task_directory': 'preserve', 'context_root': '.gojo/context/active',
           'development_branch_priority': ['main'], 'master_first_patterns': [], 'master_branch_priority': ['main']},
          open(f'{ws}/.gojo/worktree-policy.json', 'w'), indent=2)
PY
git -C "$W2" init -qb main
GOJO_WORKSPACE=$W2 G start ADO-2000 --repos schema > "$R/start2.log" 2>&1 || { cat "$R/start2.log"; fail 'external-root start'; }
EXTWT="$EXT/shop/schema/ADO-2000"; [[ -d "$EXTWT" ]] || { cat "$R/start2.log"; fail 'external worktree missing'; }
printf 'ext\n' > "$EXTWT/ext.txt"; commit "$EXTWT" 'external work'
GOJO_WORKSPACE=$W2 G finish ADO-2000 --json > "$R/ext.json" 2>&1 || { cat "$R/ext.json"; fail 'external-root plan'; }
node - "$R/ext.json" <<'JS' && ok 'a worktree under an external absolute root is planned, with a shell-quoted push' || fail 'external root'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[0];
assert.equal(r.trusted, true); assert.equal(r.unpushed, 1);
assert.match(r.actions.find((a) => a.type === 'push').command, /^git -C '[^']*ext root[^']*' push -u origin 'ADO-2000'$/);
JS
git -C "$EXTWT" push -qu origin ADO-2000 > "$R/p3.log" 2>&1 || { cat "$R/p3.log"; fail 'external push'; }
node -e "
const fs=require('fs');const f='$W2/.gojo/context/tasks/ADO-2000.json';const r=JSON.parse(fs.readFileSync(f,'utf8'));
r.repos[0].baseCommit=null;fs.writeFileSync(f,JSON.stringify(r,null,2));"
GOJO_WORKSPACE=$W2 G finish ADO-2000 --json > "$R/nobase.json" 2>&1 || { cat "$R/nobase.json"; fail 'no-base plan'; }
node - "$R/nobase.json" <<'JS' && ok 'a record without a base commit still detects pushed work that needs a PR' || fail 'no base'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).repositories[0];
assert.equal(r.aheadBase, 1); assert.ok(r.actions.some((a) => a.type === 'create-pr'));
JS

node --input-type=module - "$SOURCE" <<'JS' && ok 'finish is classified read-only, so it works from an unregistered checkout like status' || fail 'read-only classification'
import assert from 'node:assert/strict';
const { isMutatingCommand } = await import(`${process.argv[2]}/src/host/announce.mjs`);
assert.equal(isMutatingCommand('finish', { positionals: ['ADO-1'] }), false);
JS
! grep -Eq 'pr create|push -u' "$CALLS" && ok 'no fake host ever received a push or PR-create call' || { cat "$CALLS"; fail 'write call'; }

# 21. --apply pushes both branches and opens linked GitHub and Azure PRs
unset GH_PR_JSON AZ_PR_JSON
git -C "$PRODUCER" fetch -q origin || true
git -C "$PRODUCER" rev-parse --verify --quiet origin/ADO-1234 >/dev/null && git -C "$PRODUCER" reset -q --hard origin/ADO-1234 || true
printf 'apply\n' > "$SCHEMA/apply.txt"; commit "$SCHEMA" 'apply schema'
printf 'apply\n' > "$PRODUCER/apply.txt"; commit "$PRODUCER" 'apply producer'
before=$(checksum)
G finish ADO-1234 --apply --json > "$R/apply-out.json" 2>&1 || { cat "$R/apply-out.json"; fail 'apply'; }
node - "$R/apply-out.json" <<'JS' && ok '--apply pushes each branch and opens one linked PR per repository' || fail 'apply result'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(p.applied, true);
assert.deepEqual(p.pushed, ['shop/schema', 'shop/producer']);
assert.deepEqual(p.pullRequests.map((pr) => [pr.repo, pr.provider]), [['shop/schema', 'github'], ['shop/producer', 'azure-devops']]);
assert.match(p.pullRequests[0].url, /^https:\/\/github\.com\/acme\/schema\/pull\/\d+$/);
assert.match(p.pullRequests[1].url, /_git\/producer\/pullrequest\/\d+$/);
JS
[[ "$before" != "$(checksum)" ]] && ok 'apply records the PR links in the task record' || fail 'record not updated'
node - "$RECORD" <<'JS' && ok 'the recorded PRs name the branch, base and tip apply saw' || fail 'recorded pr'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const [g, a] = r.repos.map((x) => x.pr);
assert.equal(g.headRefName, 'ADO-1234'); assert.equal(g.baseRefName, 'main'); assert.ok(g.headRefOid);
assert.equal(a.sourceRefName, 'refs/heads/ADO-1234'); assert.equal(a.targetRefName, 'refs/heads/main');
assert.ok(a.lastMergeSourceCommit.commitId);
JS
git -C "$SCHEMA" show-ref --verify --quiet refs/remotes/origin/ADO-1234 \
  && git -C "$PRODUCER" show-ref --verify --quiet refs/remotes/origin/ADO-1234 \
  && ok 'both task branches are pushed to origin' || fail 'branch not pushed'
[[ "$(wc -l < "$R/gh-edits")" -ge 1 && "$(wc -l < "$R/az-edits")" -ge 1 ]] \
  && grep -q 'Sibling pull requests' "$R/gh-edits" && grep -q 'Sibling pull requests' "$R/az-edits" \
  && ok 'cross-repo PR descriptions name the sibling PRs and merge order' || { cat "$R/gh-edits" "$R/az-edits"; fail 'sibling links'; }
grep -q 'gh pr create --repo acme/schema --head ADO-1234 --base main' "$CALLS" \
  && grep -q 'az repos pr create --repository producer --source-branch refs/heads/ADO-1234 --target-branch refs/heads/main' "$CALLS" \
  && ok 'apply uses only documented create calls with the recorded base' || { cat "$CALLS"; fail 'create calls'; }

# 22. a second apply does not duplicate the PRs it already opened
creates=$(grep -c 'pr create' "$CALLS")
before=$(checksum)
G finish ADO-1234 --apply --json > "$R/apply-again.json" 2>&1 || { cat "$R/apply-again.json"; fail 'second apply'; }
[[ "$(grep -c 'pr create' "$CALLS")" == "$creates" && "$before" == "$(checksum)" ]] \
  && ok 'applying again makes no push, no duplicate PR and no record rewrite' || fail 'second apply wrote'
G finish ADO-1234 --json > "$R/after-apply.json" 2>&1 || fail 'plan after apply'
node - "$R/after-apply.json" <<'JS' && ok 'the plan after apply reuses both open PRs for review' || fail 'plan after apply'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(p.repositories.map((r) => r.prStatus), ['found', 'found']);
assert.deepEqual(p.repositories.map((r) => r.actions.map((a) => a.type)), [['review-pr'], ['review-pr']]);
assert.deepEqual(p.actions.filter((a) => a.type === 'create-pr'), []);
JS

# 23. apply refuses a blocked plan before pushing anything
printf 'dirty\n' > "$SCHEMA/dirty.txt"
creates=$(grep -c 'pr create' "$CALLS")
G finish ADO-1234 --apply > "$R/apply-dirty.log" 2>&1 && fail 'dirty apply passed' || true
grep -q 'uncommitted changes' "$R/apply-dirty.log" \
  && [[ "$(grep -c 'pr create' "$CALLS")" == "$creates" ]] \
  && ok 'apply refuses a dirty plan without creating another PR' || { cat "$R/apply-dirty.log"; fail 'dirty apply'; }
rm "$SCHEMA/dirty.txt"


# 24. cleanup keeps repositories whose PR is still open and changes nothing
before=$(checksum)
G finish ADO-1234 --cleanup --json > "$R/clean-open.json" 2>&1 && fail 'cleanup passed with open PRs' || true
node - "$R/clean-open.json" <<'JS' && [[ -d "$SCHEMA" && -d "$PRODUCER" && "$before" == "$(checksum)" ]] && ok 'cleanup keeps worktrees whose PRs are open and writes nothing' || fail 'cleanup open'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(p.removed, []); assert.equal(p.kept.length, 2);
assert.match(p.kept[0].reason, /still open/); assert.equal(p.taskStatus, 'active');
JS
G finish ADO-1234 --apply --cleanup > "$R/both.log" 2>&1 && fail 'apply and cleanup together passed' || true
grep -q 'choose one of --apply' "$R/both.log" && ok '--apply and --cleanup cannot be combined' || fail 'both flags'

# 25. a merged GitHub PR frees only its own repository; the Azure one stays
sed -i.bak 's/"state":"OPEN"/"state":"MERGED"/' "$R/gh-rows"
G finish ADO-1234 --json > "$R/merged-plan.json" 2>&1 || fail 'plan with merged PR'
node - "$R/merged-plan.json" <<'JS' && ok 'a merged PR at the current tip plans a cleanup action' || fail 'merged plan'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(p.repositories[0].status, 'merged');
assert.deepEqual(p.repositories[0].actions.map((a) => a.type), ['cleanup']);
assert.deepEqual(p.repositories[1].actions.map((a) => a.type), ['review-pr']);
JS
G finish ADO-1234 --cleanup --json > "$R/clean-1.json" 2>&1 && fail 'partial cleanup exited 0' || true
node - "$R/clean-1.json" "$RECORD" <<'JS' && [[ ! -e "$SCHEMA" && -d "$PRODUCER" ]] && ok 'cleanup removes the merged repository and reports the rest' || fail 'partial cleanup'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const p = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const r = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.deepEqual(p.removed, ['shop/schema']); assert.deepEqual(p.kept.map((k) => k.repo), ['shop/producer']);
assert.equal(p.taskStatus, 'active'); assert.equal(p.notesKept, true);
assert.ok(r.repos[0].cleanedAt); assert.equal(r.repos[1].cleanedAt, undefined); assert.equal(r.status, 'active');
JS
find "$WS/.gojo/context/active" -type d -name ADO-1234 | grep -q schema && ok 'task notes survive worktree cleanup' || fail 'notes removed'

# 26. a dirty merged worktree is kept; once clean, the last cleanup finishes the task
sed -i.bak 's/"status":"active"/"status":"completed"/' "$R/az-rows"
printf 'late\n' > "$PRODUCER/late.txt"
G finish ADO-1234 --cleanup --json > "$R/clean-dirty.json" 2>&1 && fail 'dirty cleanup exited 0' || true
grep -q 'uncommitted changes' "$R/clean-dirty.json" && [[ -d "$PRODUCER" ]] && ok 'a dirty worktree is never removed by cleanup' || { cat "$R/clean-dirty.json"; fail 'dirty cleanup'; }
rm "$PRODUCER/late.txt"
G finish ADO-1234 --cleanup --json > "$R/clean-2.json" 2>&1 || { cat "$R/clean-2.json"; fail 'final cleanup'; }
node - "$R/clean-2.json" "$RECORD" <<'JS' && [[ ! -e "$PRODUCER" ]] && ok 'the last cleanup removes the worktree and marks the task merged' || fail 'final cleanup result'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const p = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const r = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.deepEqual(p.removed, ['shop/producer']); assert.deepEqual(p.alreadyRemoved, ['shop/schema']);
assert.equal(p.taskStatus, 'merged'); assert.equal(r.status, 'merged'); assert.ok(r.repos.every((x) => x.cleanedAt));
JS
G finish ADO-1234 --json > "$R/after-clean.json" 2>&1 || { cat "$R/after-clean.json"; fail 'plan after cleanup'; }
node - "$R/after-clean.json" <<'JS' && ok 'a finished task plans cleanly with both repositories cleaned' || fail 'plan after cleanup'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(p.ok, true); assert.deepEqual(p.repositories.map((r) => r.status), ['cleaned', 'cleaned']); assert.deepEqual(p.actions, []);
JS
G status --json 2> /dev/null | node -e "
const s=JSON.parse(require('fs').readFileSync(0,'utf8'));
process.exit(s.tasks.active.some((t)=>t.id==='ADO-1234')?1:0)" && ok 'a finished task leaves gojo status tasks.active' || fail 'task still active'

echo "PASS: $pass finish-plan tests"
