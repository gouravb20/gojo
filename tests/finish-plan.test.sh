#!/bin/bash
# gojo finish: read-only planning over real gojo start records. Git remotes are
# local; gh/az are fakes that only answer version and PR-list calls.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-finish.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-finish.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin"
WS=$R/ws; mkdir -p "$WS/.gojo" "$WS/repos/shop"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$WS"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export CALLS="$R/tool-calls" EVENTS="$R/finish-events" PATH="$R/bin:$PATH"
export REAL_GIT=$(command -v git)
unset GOJO_PROFILE GOJO_CONFIG_HOME
: > "$CALLS"; : > "$EVENTS"
cat > "$R/bin/provider-stub.mjs" <<'SCRIPT'
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const provider = process.argv[2];
const args = process.argv.slice(3);
const root = path.dirname(path.dirname(process.argv[1]));
const file = path.join(root, provider === 'gh' ? 'gh-rows' : 'az-rows');
const counter = path.join(root, provider === 'gh' ? 'gh-n' : 'az-n');
const calls = process.env.CALLS;
const dyn = provider === 'az' ? ` [dyn=${process.env.AZURE_EXTENSION_USE_DYNAMIC_INSTALL || ''}]` : '';
const event = `${provider} ${args.join(' ')}${dyn}`;
fs.appendFileSync(calls, `${event}\n`);
if (process.env.EVENTS) fs.appendFileSync(process.env.EVENTS, `${event}\n`);
const rows = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line, order) => ({ ...JSON.parse(line), __order: order })) : [];
const save = (items) => fs.writeFileSync(file, items.map(({ __order, ...row }) => JSON.stringify(row)).join('\n') + (items.length ? '\n' : ''));
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };
// Enforce the real verb-specific CLI surface. In particular Azure PR show/update
// are org-only: --project is valid on list/create, never on show/update.
const checkArgs = (list, { values = [], multi = [], booleans = [], optionalBool = [] } = {}) => {
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    if (values.includes(arg)) { if (i + 1 >= list.length) fail(`${arg} needs a value`); i++; }
    else if (multi.includes(arg)) {
      const start = ++i;
      while (i < list.length && !list[i].startsWith('-')) i++;
      if (i === start) fail(`${arg} needs a value`);
      i--;
    } else if (booleans.includes(arg)) continue;
    else if (optionalBool.includes(arg)) { if (['true', 'false'].includes(list[i + 1])) i++; }
    else fail(`fake ${provider}: unsupported argument ${arg}`);
  }
};
const requireFlags = (list, flags) => { for (const flag of flags) if (!list.includes(flag)) fail(`fake ${provider}: missing ${flag}`); };
const value = (flag, fallback = '') => { const i = args.indexOf(flag); return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback; };
const idOf = (row) => provider === 'gh' ? row.number : row.pullRequestId;
const bodyOf = (row) => provider === 'gh' ? (row.body || '') : (row.description || '');
const setBody = (row, body) => { if (provider === 'gh') row.body = body; else row.description = body; };
if (args[0] === '--version') {
  const available = process.env[`${provider.toUpperCase()}_AVAILABLE`] || 'yes';
  if (available !== 'yes') process.exit(127);
  process.stdout.write(provider === 'gh' ? 'gh version test\n' : 'azure-cli test\n'); process.exit(0);
}
if (provider === 'gh' && args[0] === 'pr' && args[1] === 'list') {
  checkArgs(args.slice(2), { values: ['--repo', '--head', '--state', '--json'] });
  requireFlags(args, ['--repo', '--head', '--state']);
}
if (provider === 'az' && args.slice(0, 3).join(' ') === 'repos pr list') {
  checkArgs(args.slice(3), { values: ['--repository', '--source-branch', '--org', '--project', '--status', '-o', '--output'] });
  requireFlags(args, ['--repository', '--source-branch', '--org', '--project']);
  if (value('--status') !== 'all') fail('stateful az stub requires --status all');
}
if (process.env[`${provider.toUpperCase()}_QUERY_FAIL`] === '1' && ((provider === 'gh' && args[0] === 'pr' && args[1] === 'list') || (provider === 'az' && args.slice(0, 3).join(' ') === 'repos pr list'))) fail('network unavailable');
const injected = process.env[`${provider.toUpperCase()}_PR_JSON`];
if (injected !== undefined && ((provider === 'gh' && args[0] === 'pr' && args[1] === 'list') || (provider === 'az' && args.slice(0, 3).join(' ') === 'repos pr list'))) {
  process.stdout.write(`${injected}\n`); process.exit(0);
}
if (provider === 'gh' && args[0] === 'pr' && args[1] === 'create') {
  checkArgs(args.slice(2), { values: ['--repo', '--head', '--base', '--title', '--body', '--reviewer'], booleans: ['--draft'] });
  requireFlags(args, ['--repo', '--head', '--base', '--title', '--body']);
  if (process.env.GH_CREATE_FAIL === '1') fail('injected gh create failure');
  const repo = value('--repo'); const n = Number(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8') : 41) + 1;
  fs.writeFileSync(counter, String(n));
  const tip = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const draftIndex = args.indexOf('--draft');
  const isDraft = draftIndex >= 0 && !['false', '--'].includes(args[draftIndex + 1]);
  const reviewers = []; for (let i = 0; i < args.length; i++) if (args[i] === '--reviewer') reviewers.push(args[++i]);
  const row = { number: n, url: `https://github.com/${repo}/pull/${n}`, state: 'OPEN', headRefName: value('--head'), baseRefName: value('--base'), headRefOid: tip,
    headRepository: { name: repo.split('/')[1] }, headRepositoryOwner: { login: repo.split('/')[0] }, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(), mergedAt: null, closedAt: null,
    isDraft, body: value('--body'), title: value('--title'), reviewers };
  save([...rows(), row]); if (process.env.RECORD_CHMOD_ON_CREATE) fs.chmodSync(process.env.RECORD_CHMOD_ON_CREATE, 0o500); process.stdout.write(`${row.url}\n`); process.exit(0);
}
if (provider === 'az' && args.slice(0, 3).join(' ') === 'repos pr create') {
  checkArgs(args.slice(3), {
    values: ['--repository', '--source-branch', '--target-branch', '--org', '--project', '--title', '--description', '-o', '--output'],
    multi: ['--reviewers', '--work-items'], optionalBool: ['--draft'],
  });
  requireFlags(args, ['--repository', '--source-branch', '--target-branch', '--org', '--project', '--title', '--description']);
  if (process.env.AZ_CREATE_FAIL === '1') fail('injected az create failure');
  const repo = value('--repository'); const n = Number(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8') : 72) + 1;
  fs.writeFileSync(counter, String(n));
  const tip = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const org = value('--org').split('/').filter(Boolean).at(-1); const project = value('--project');
  const reviewers = []; const ri = args.indexOf('--reviewers');
  if (ri >= 0) for (let i = ri + 1; i < args.length && !args[i].startsWith('--'); i++) reviewers.push(args[i]);
  const workItems = []; const wi = args.indexOf('--work-items');
  if (wi >= 0) for (let i = wi + 1; i < args.length && !args[i].startsWith('--'); i++) workItems.push(args[i]);
  const row = { pullRequestId: n, url: `https://dev.azure.com/${org}/${project}/_git/${repo}/pullrequest/${n}`, status: 'active', sourceRefName: value('--source-branch'), targetRefName: value('--target-branch'),
    lastMergeSourceCommit: { commitId: tip }, creationDate: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(), closedDate: null, isDraft: value('--draft') === 'true',
    description: value('--description'), title: value('--title'), reviewers: reviewers.map((displayName) => ({ displayName })), workItems };
  save([...rows(), row]); if (process.env.RECORD_CHMOD_ON_CREATE) fs.chmodSync(process.env.RECORD_CHMOD_ON_CREATE, 0o500); process.stdout.write(`${JSON.stringify({ pullRequestId: n, url: row.url })}\n`); process.exit(0);
}
if (provider === 'gh' && args[0] === 'pr' && args[1] === 'view') {
  checkArgs(args.slice(3), { values: ['--json'] });
  if (process.env.GH_SHOW_FAIL === '1') fail('injected gh show failure');
  const row = rows().find((x) => x.url === args[2]); if (!row) fail('PR not found');
  process.stdout.write(`${JSON.stringify({ body: bodyOf(row) })}\n`); process.exit(0);
}
if (provider === 'az' && args.slice(0, 3).join(' ') === 'repos pr show') {
  checkArgs(args.slice(3), { values: ['--id', '--org', '-o', '--output'] });
  requireFlags(args, ['--id', '--org']);
  if (process.env.AZ_SHOW_FAIL === '1') fail('injected az show failure');
  const row = rows().find((x) => String(idOf(x)) === value('--id')); if (!row) fail('PR not found');
  process.stdout.write(`${JSON.stringify(row)}\n`); process.exit(0);
}
if (provider === 'gh' && args[0] === 'pr' && args[1] === 'edit') {
  checkArgs(args.slice(3), { values: ['--body'] });
  if (process.env.GH_EDIT_FAIL === '1') fail('injected gh edit failure');
  const items = rows(); const row = items.find((x) => x.url === args[2]); if (!row) fail('PR not found');
  setBody(row, value('--body')); save(items); fs.appendFileSync(path.join(root, 'gh-edits'), `${args.slice(3).join(' ')}\n`); process.exit(0);
}
if (provider === 'gh' && args[0] === 'pr' && args[1] === 'ready') {
  checkArgs(args.slice(3));
  if (process.env.GH_READY_FAIL === '1') fail('injected gh ready failure');
  const items = rows(); const row = items.find((x) => x.url === args[2]); if (!row) fail('PR not found');
  row.isDraft = false; save(items); process.exit(0);
}
if (provider === 'az' && args.slice(0, 3).join(' ') === 'repos pr update') {
  checkArgs(args.slice(3), { values: ['--id', '--org', '--description', '-o', '--output'], optionalBool: ['--draft'] });
  requireFlags(args, ['--id', '--org']);
  if (process.env.AZ_EDIT_FAIL === '1' && args.includes('--description')) fail('injected az link failure');
  if (process.env.AZ_READY_FAIL === '1' && args.includes('--draft')) fail('injected az ready failure');
  const items = rows(); const row = items.find((x) => String(idOf(x)) === value('--id')); if (!row) fail('PR not found');
  if (args.includes('--description')) { setBody(row, value('--description')); fs.appendFileSync(path.join(root, 'az-edits'), `${args.slice(3).join(' ')}\n`); }
  if (args.includes('--draft')) row.isDraft = value('--draft') === 'true';
  save(items); process.stdout.write(`${JSON.stringify(row)}\n`); process.exit(0);
}
if ((provider === 'gh' && args[0] === 'pr' && args[1] === 'list') || (provider === 'az' && args.slice(0, 3).join(' ') === 'repos pr list')) {
  const branch = provider === 'gh' ? value('--head') : value('--source-branch').replace(/^refs\/heads\//, '');
  const repo = provider === 'gh' ? value('--repo') : value('--repository');
  const found = rows().filter((row) => {
    const head = provider === 'gh' ? row.headRefName : String(row.sourceRefName || '').replace(/^refs\/heads\//, '');
    const rowRepo = provider === 'gh' ? `${row.headRepositoryOwner?.login}/${row.headRepository?.name}` : String(row.url).split('/_git/')[1]?.split('/')[0];
    return head === branch && rowRepo === repo;
  }).map(({ __order, ...row }) => row);
  process.stdout.write(`${JSON.stringify(found)}\n`); process.exit(0);
}
fail(`unsupported ${provider} invocation: ${args.join(' ')}`);
SCRIPT
cat > "$R/bin/gh" <<SCRIPT
#!/bin/sh
exec node "$R/bin/provider-stub.mjs" gh "\$@"
SCRIPT
cat > "$R/bin/az" <<SCRIPT
#!/bin/sh
exec node "$R/bin/provider-stub.mjs" az "\$@"
SCRIPT
cat > "$R/bin/git" <<SCRIPT
#!/bin/sh
if [ "\${LOG_GIT_PUSH:-}" = 1 ]; then
  for arg in "\$@"; do
    if [ "\$arg" = push ]; then
      printf 'git %s\n' "\$*" >> "\$CALLS"
      printf 'git %s\n' "\$*" >> "\$EVENTS"
      break
    fi
  done
fi
exec "$REAL_GIT" "\$@"
SCRIPT
chmod +x "$R/bin/gh" "$R/bin/az" "$R/bin/git"
G() { node "$B/gojo.mjs" "$@"; }
# CONTINUE=1 reports every failing assertion instead of stopping at the first (diagnostics only).
pass=0; failures=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; failures=$((failures+1)); [[ "${CONTINUE:-}" == 1 ]] || exit 1; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }

SEED=$R/seed; mkdir "$SEED"; git -C "$SEED" init -qb main
printf 'one\n' > "$SEED/file.txt"; commit "$SEED" initial
BASE=$(git -C "$SEED" rev-parse HEAD)
for repo in schema producer; do
  git -C "$SEED" clone -q --bare "$SEED" "$R/shared-$repo.git"
  git -C "$SEED" clone -q "$R/shared-$repo.git" "$WS/repos/shop/$repo"
done
python3 -I - "$WS" "$SOURCE" "$R" <<'PY'
import json, sys
ws, source, root = sys.argv[1], sys.argv[2], sys.argv[3]
d = json.load(open(f'{source}/domain.example.json'))
d['repositories'] = {'root': 'repos', 'items': [
  {'path': 'repos/shop/schema', 'repo': 'git@github.com:acme/schema.git', 'test': f"printf 'schema-test\n' >> {root}/test-events", 'reviewers': ['alice', 'bob']},
  {'path': 'repos/shop/producer', 'repo': 'git@ssh.dev.azure.com:v3/acme/Shop/producer.git', 'test': f"printf 'producer-test\n' >> {root}/test-events", 'reviewers': ['carol', 'dave']},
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
  && grep -q -- '--status all -o json' "$CALLS" \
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

# 6b. the newest matching PR wins by creation time, regardless of list order or numeric id
GH_PR_JSON=$(node - "$(git -C "$SCHEMA" rev-parse HEAD)" <<'JS'
const head=process.argv[2];
const pr=(number,state,createdAt,oid=head)=>({number,url:`https://github.com/acme/schema/pull/${number}`,state,headRefName:'ADO-1234',baseRefName:'main',headRefOid:oid,headRepository:{name:'schema'},headRepositoryOwner:{login:'acme'},createdAt});
process.stdout.write(JSON.stringify([pr(99,'CLOSED','2026-01-01T00:00:00Z'),pr(91,'MERGED','2026-02-01T00:00:00Z'),pr(42,'OPEN','2026-03-01T00:00:00Z')]));
JS
) G finish ADO-1234 --json > "$R/newest-gh.json" 2>&1 || fail 'newest GitHub PR plan'
node - "$R/newest-gh.json" <<'JS' && ok 'GitHub selection is chronological, not file order or numeric id' || fail 'newest GitHub PR'
const assert=require('node:assert/strict'); const r=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8')).repositories[0];
assert.equal(r.pr.id,42); assert.equal(r.pr.state,'open'); assert.equal(r.pullRequests.length,3);
assert.ok(r.actions.some((a)=>a.type==='update-pr')); assert.ok(!r.actions.some((a)=>a.type==='create-pr'));
JS
GH_PR_JSON=$(node - "$(git -C "$SCHEMA" rev-parse HEAD)" "$(git -C "$SCHEMA" rev-parse HEAD~1)" <<'JS'
const [head,old]=process.argv.slice(2);
const pr=(number,state,createdAt,oid)=>({number,url:`https://github.com/acme/schema/pull/${number}`,state,headRefName:'ADO-1234',baseRefName:'main',headRefOid:oid,headRepository:{name:'schema'},headRepositoryOwner:{login:'acme'},createdAt});
process.stdout.write(JSON.stringify([pr(42,'OPEN','2026-01-01T00:00:00Z',head),pr(60,'MERGED','2026-02-01T00:00:00Z',old)]));
JS
) G finish ADO-1234 --json > "$R/newest-merged.json" 2>&1 && fail 'older open plus newer merged PR passed' || true
node - "$R/newest-merged.json" <<'JS' && ok 'an older open PR behind a newer merged PR blocks instead of being reused or duplicated' || fail 'older open behind merged'
const assert=require('node:assert/strict'); const p=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8')); const r=p.repositories[0];
assert.equal(p.ok,false); assert.match(r.problems.join('\n'),/newest PR 60 is merged, but older open PR 42/);
assert.ok(!r.actions.some((a)=>a.type==='create-pr'||a.type==='push'));
JS
GH_PR_JSON=$(node - "$(git -C "$SCHEMA" rev-parse HEAD)" "$(git -C "$SCHEMA" rev-parse HEAD~1)" <<'JS'
const [head,old]=process.argv.slice(2);
const pr=(number,state,createdAt,oid)=>({number,url:`https://github.com/acme/schema/pull/${number}`,state,headRefName:'ADO-1234',baseRefName:'main',headRefOid:oid,headRepository:{name:'schema'},headRepositoryOwner:{login:'acme'},createdAt});
process.stdout.write(JSON.stringify([pr(42,'CLOSED','2026-01-01T00:00:00Z',old),pr(60,'MERGED','2026-02-01T00:00:00Z',old)]));
JS
) G finish ADO-1234 --json > "$R/newest-merged-work.json" 2>&1 || fail 'newer merged PR with new work plan'
node - "$R/newest-merged-work.json" <<'JS' && ok 'new work after the newest merged PR, with no open PR, plans a new PR' || fail 'merged-then-new-work'
const assert=require('node:assert/strict'); const r=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8')).repositories[0];
assert.equal(r.pr.id,60); assert.ok(r.actions.some((a)=>a.type==='create-pr')); assert.notEqual(r.status,'merged');
JS
GH_PR_JSON=$(node - "$(git -C "$SCHEMA" rev-parse HEAD)" <<'JS'
const head=process.argv[2];
const pr=(number,createdAt)=>({number,url:`https://github.com/acme/schema/pull/${number}`,state:'OPEN',headRefName:'ADO-1234',baseRefName:'main',headRefOid:head,headRepository:{name:'schema'},headRepositoryOwner:{login:'acme'},createdAt});
process.stdout.write(JSON.stringify([pr(42,'2026-01-01T00:00:00Z'),pr(43,'2026-02-01T00:00:00Z')]));
JS
) G finish ADO-1234 --json > "$R/multi-open.json" 2>&1 && fail 'two open PRs passed' || true
node - "$R/multi-open.json" <<'JS' && ok 'two open PRs for the task branch block with a multiple-open diagnostic' || fail 'multiple open PRs'
const assert=require('node:assert/strict'); const p=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8')); const r=p.repositories[0];
assert.equal(p.ok,false); assert.match(r.problems.join('\n'),/multiple open PRs/); assert.ok(!r.actions.some((a)=>a.type==='create-pr'));
JS
export GH_PR_JSON=$(ghpr 42 OPEN main "$(git -C "$SCHEMA" rev-parse HEAD)")
AZ_PR_JSON=$(node - "$(git -C "$PRODUCER" rev-parse HEAD)" <<'JS'
const head=process.argv[2];
const pr=(pullRequestId,status,creationDate)=>({pullRequestId,status,sourceRefName:'refs/heads/ADO-1234',targetRefName:'refs/heads/main',lastMergeSourceCommit:{commitId:head},creationDate});
process.stdout.write(JSON.stringify([pr(99,'abandoned','2026-01-01T00:00:00Z'),pr(73,'active','2026-03-01T00:00:00Z')]));
JS
) G finish ADO-1234 --json > "$R/newest-az.json" 2>&1 || fail 'newest Azure PR plan'
node - "$R/newest-az.json" <<'JS' && ok 'Azure selection uses creationDate across all statuses' || fail 'newest Azure PR'
const assert=require('node:assert/strict'); const r=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8')).repositories[1];
assert.equal(r.pr.id,73); assert.equal(r.pr.state,'open'); assert.deepEqual(r.actions.map((a)=>a.type),['review-pr']);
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
# declared test commands run only once the member has trusted the workspace
G trust > "$R/trust-main.log" 2>&1 || { cat "$R/trust-main.log"; fail 'trust main workspace'; }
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

# Cleanup shares apply's whole-operation lock: no provider read or record write races it.
mkdir "$RECORD.apply.lock"
node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({pid:Number(process.argv[2]),host:require("os").hostname()}))' "$RECORD.apply.lock/owner" "$$"
before=$(checksum); calls_before=$(cksum "$CALLS")
GOJO_LOCK_TIMEOUT_MS=50 G finish ADO-1234 --cleanup --json > "$R/cleanup-locked.out" 2> "$R/cleanup-locked.err" && fail 'cleanup ignored the apply lock' || true
grep -q 'locked by' "$R/cleanup-locked.err" && rm -rf "$RECORD.apply.lock"   && [[ "$before" == "$(checksum)" && "$calls_before" == "$(cksum "$CALLS")" && -d "$SCHEMA" && -d "$PRODUCER" ]]   && ok 'cleanup honors the live apply lock before provider calls or record writes' || { cat "$R/cleanup-locked.err"; rm -rf "$RECORD.apply.lock"; fail 'cleanup apply lock'; }

# 24b. a merged PR for an older head never authorizes cleanup of newer work
cp "$R/gh-rows" "$R/gh-rows.open"
node - "$R/gh-rows" "$(git -C "$SCHEMA" rev-parse HEAD~1)" <<'JS'
const fs=require('node:fs'); const f=process.argv[2]; const rows=fs.readFileSync(f,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
rows[0].state='MERGED'; rows[0].headRefOid=process.argv[3]; rows[0].mergedAt='2026-04-01T00:00:00Z';
fs.writeFileSync(f,rows.map(JSON.stringify).join('\n')+'\n');
JS
before=$(checksum)
G finish ADO-1234 --cleanup --json > "$R/clean-stale-head.json" 2>&1 && fail 'stale-head cleanup passed' || true
node - "$R/clean-stale-head.json" <<'JS' && [[ -d "$SCHEMA" && -d "$PRODUCER" && "$before" == "$(checksum)" ]] && ok 'cleanup refuses a merged PR whose head is not the current worktree HEAD' || fail 'stale merged head cleanup'
const assert=require('node:assert/strict'); const p=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8'));
assert.deepEqual(p.removed,[]); assert.equal(p.kept.length,2);
assert.match(p.kept.find((x)=>x.repo==='shop/schema').reason,/no merged PR covers the current commits|current HEAD/);
JS
mv "$R/gh-rows.open" "$R/gh-rows"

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
node - "$RECORD" "$R/clean-dirty.json" <<'JS' && ok 'dirty provider-merged cleanup records the merge observation without marking the worktree cleaned' || fail 'dirty merge observation'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const record = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const producer = record.repos.find((repo) => repo.ref === 'shop/producer');
assert.equal(producer.mergedPr.provider, 'azure-devops');
assert.equal(producer.mergedPr.id, record.repos[1].pr.pullRequestId);
assert.equal(producer.mergedPr.head, producer.pr.lastMergeSourceCommit.commitId);
assert.ok(producer.mergedPr.url);
assert.equal(producer.cleanedAt, undefined);
assert.equal(record.status, 'active');
assert.deepEqual(out.removed, []);
assert.ok(out.kept.some((item) => item.repo === 'shop/producer' && /uncommitted changes/.test(item.reason)));
JS
G metrics --json > "$R/dirty-metrics.json" 2> "$R/dirty-metrics.err" || { cat "$R/dirty-metrics.err"; fail 'metrics after dirty merged cleanup'; }
node - "$R/dirty-metrics.json" <<'JS' && ok 'metrics distinguish merged-but-kept from cleaned: one of two merged repositories is clean' || fail 'merged-but-kept metrics'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const metrics = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(metrics.cleanup, { mergedRepositories: 2, cleanedRepositories: 1, completion: 0.5, tasksFullyCleaned: 0 });
assert.equal(metrics.repositories.merged, 2);
assert.equal(metrics.repositories.cleaned, 1);
JS
before=$(checksum)
G finish ADO-1234 --cleanup --json > "$R/clean-dirty-again.json" 2>&1 && fail 'repeated dirty cleanup exited 0' || true
[[ "$before" == "$(checksum)" && -d "$PRODUCER" ]] && ok 'an identical dirty merge observation is byte-identical on rerun' || fail 'dirty merge observation idempotency'
# A commit on top of the observed merge is new review work, not still merged.
OLD_MERGED_HEAD=$(git -C "$PRODUCER" rev-parse HEAD)
commit "$PRODUCER" 'post-merge producer work'
G finish ADO-1234 --apply --json > "$R/apply-after-merge.json" 2> "$R/apply-after-merge.err" || { cat "$R/apply-after-merge.err"; fail 'apply after older merge observation'; }
node - "$RECORD" "$OLD_MERGED_HEAD" <<'JS' && ok 'a follow-up apply replaces the older merged PR with the new active head' || fail 'follow-up PR after merge'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const record = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const producer = record.repos.find((repo) => repo.ref === 'shop/producer');
assert.equal(producer.pr.status, 'active');
assert.notEqual(producer.pr.lastMergeSourceCommit.commitId, process.argv[3]);
assert.equal(producer.pr.isDraft, false);
JS
G metrics --json > "$R/reopened-metrics.json" 2> "$R/reopened-metrics.err" || { cat "$R/reopened-metrics.err"; fail 'metrics after follow-up apply'; }
node - "$R/reopened-metrics.json" <<'JS' && ok 'a new apply after an older merge returns the kept repository to in-review metrics' || fail 'stale merge observation after apply'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const metrics = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.equal(metrics.repositories.merged, 1, 'only the already-cleaned schema remains merged');
assert.equal(metrics.repositories.cleaned, 1);
assert.equal(metrics.cleanup.mergedRepositories, 1);
assert.equal(metrics.cleanup.cleanedRepositories, 1);
assert.equal(metrics.cleanup.completion, 1);
JS
node - "$R/az-rows" "$RECORD" <<'JS' || fail 'pin follow-up ADO PR'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const [file, recordFile] = process.argv.slice(2);
const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
const id = record.repos.find((repo) => repo.ref === 'shop/producer').pr.pullRequestId;
const rows = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const followUp = rows.find((row) => row.pullRequestId === id);
assert.ok(followUp, 'the recorded follow-up ADO PR exists in the fake');
assert.equal(followUp.status, 'active');
followUp.status = 'completed';
fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
JS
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


# 27. isolated reliability workspace: all provider and remote state stays local.
W3=$R/reliability-ws; mkdir -p "$W3/.gojo" "$W3/repos/shop"
for repo in schema producer consumer; do git -C "$SEED" clone -q "$R/shared-$repo.git" "$W3/repos/shop/$repo" 2>/dev/null || {
  git -C "$SEED" clone -q --bare "$SEED" "$R/shared-$repo.git"
  git -C "$SEED" clone -q "$R/shared-$repo.git" "$W3/repos/shop/$repo"
}; done
python3 -I - "$W3" "$SOURCE" "$R" <<'PY'
import json, sys
ws, source, root = sys.argv[1:4]
d = json.load(open(f'{source}/domain.example.json'))
d['repositories'] = {'root': 'repos', 'items': [
  {'path': 'repos/shop/schema', 'repo': 'git@github.com:acme/schema.git', 'test': f"printf 'r-schema\\n' >> {root}/reliability-tests; printf 'test:r-schema\\n' >> {root}/finish-events", 'reviewers': ['alice', 'bob']},
  {'path': 'repos/shop/producer', 'repo': 'git@ssh.dev.azure.com:v3/acme/Shop/producer.git', 'test': f"printf 'r-producer\\n' >> {root}/reliability-tests; printf 'test:r-producer\\n' >> {root}/finish-events", 'reviewers': ['carol', 'dave']},
  {'path': 'repos/shop/consumer', 'repo': 'git@github.com:acme/consumer.git', 'test': f"printf 'r-consumer\\n' >> {root}/reliability-tests; printf 'test:r-consumer\\n' >> {root}/finish-events"},
], 'submodules': False}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
json.dump({'version': 1, 'repository_groups': ['shop'], 'task_directory': 'preserve',
           'context_root': '.gojo/context/active', 'development_branch_priority': ['main'],
           'master_first_patterns': [], 'master_branch_priority': ['main']},
          open(f'{ws}/.gojo/worktree-policy.json', 'w'), indent=2)
PY
git -C "$W3" init -qb main
GOJO_WORKSPACE=$W3 G start AB#321 --repos schema,producer,consumer > "$R/r-start.log" 2>&1 || { cat "$R/r-start.log"; fail 'reliability start'; }
GOJO_WORKSPACE=$W3 G trust > "$R/trust-w3.log" 2>&1 || { cat "$R/trust-w3.log"; fail 'trust reliability workspace'; }
R3RECORD="$W3/.gojo/context/tasks/AB-321.json"
[[ -f "$R3RECORD" ]] || R3RECORD="$W3/.gojo/context/tasks/AB#321.json"
R3SCHEMA="$W3/.worktrees/shop/schema/AB-321"
R3PRODUCER="$W3/.worktrees/shop/producer/AB-321"
R3CONSUMER="$W3/.worktrees/shop/consumer/AB-321"
[[ -d "$R3SCHEMA" ]] || R3SCHEMA="$W3/.worktrees/shop/schema/AB#321"
[[ -d "$R3PRODUCER" ]] || R3PRODUCER="$W3/.worktrees/shop/producer/AB#321"
[[ -d "$R3CONSUMER" ]] || R3CONSUMER="$W3/.worktrees/shop/consumer/AB#321"
for wt in "$R3SCHEMA" "$R3PRODUCER" "$R3CONSUMER"; do printf 'reliability\n' >> "$wt/file.txt"; commit "$wt" 'reliability work'; done
# Missing baseRef is a global apply preflight failure: no tests or mutations.
node - "$R3RECORD" <<'JS'
const fs=require('node:fs'); const f=process.argv[2]; const r=JSON.parse(fs.readFileSync(f,'utf8'));
r.repos[1].baseRef=''; fs.writeFileSync(f,JSON.stringify(r,null,2));
JS
before=$(cksum "$R3RECORD"); : > "$CALLS"; rm -f "$R/reliability-tests"
GOJO_WORKSPACE=$W3 G finish AB#321 --json > "$R/missing-base-ref.json" 2>&1 && fail 'missing baseRef plan passed' || true
node - "$R/missing-base-ref.json" <<'JS' && ok 'missing baseRef blocks the shipping row with the exact restoration diagnostic' || fail 'missing baseRef plan'
const assert=require('node:assert/strict'); const p=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8'));
assert.equal(p.ok,false); assert.ok(p.problems.some((x)=>x.includes('task record has no usable base branch; restore baseRef before finishing')));
JS
LOG_GIT_PUSH=1 GOJO_WORKSPACE=$W3 G finish AB#321 --apply --json > "$R/missing-base-apply.log" 2>&1 && fail 'missing baseRef apply passed' || true
[[ "$before" == "$(cksum "$R3RECORD")" && ! -e "$R/reliability-tests" ]] && ! grep -Eq 'pr create|pr edit|pr ready|repos pr (create|update)' "$CALLS" \
  && ok 'missing baseRef apply runs no tests and performs zero provider or record mutations' || { cat "$R/missing-base-apply.log" "$CALLS"; fail 'missing baseRef preflight'; }
node - "$R3RECORD" <<'JS'
const fs=require('node:fs'); const f=process.argv[2]; const r=JSON.parse(fs.readFileSync(f,'utf8'));
r.repos[1].baseRef='origin/main'; fs.writeFileSync(f,JSON.stringify(r,null,2));
JS

# A dirty later repository is also a global preflight failure before tests or pushes.
printf 'dirty consumer\n' > "$R3CONSUMER/dirty.txt"; before=$(cksum "$R3RECORD"); : > "$CALLS"; rm -f "$R/reliability-tests"
GOJO_WORKSPACE=$W3 G finish AB#321 --apply --json > "$R/dirty-later.out" 2> "$R/dirty-later.err" && fail 'dirty later repository apply passed' || true
[[ "$before" == "$(cksum "$R3RECORD")" && ! -e "$R/reliability-tests" ]] && ! grep -Eq 'pr create|pr edit|pr ready|repos pr (create|update)' "$CALLS" \
  && ! git --git-dir="$R/shared-schema.git" show-ref --verify --quiet refs/heads/AB-321 && ok 'dirty later repository prevents every earlier test, push and provider write' || { cat "$R/dirty-later.err" "$CALLS"; fail 'global dirty preflight'; }
rm "$R3CONSUMER/dirty.txt"

# 28. partial apply checkpoints survive a later provider failure and resume across runs.
: > "$CALLS"; : > "$EVENTS"; rm -f "$R/reliability-tests" "$R/gh-rows" "$R/az-rows" "$R/gh-edits" "$R/az-edits"
AZ_CREATE_FAIL=1 LOG_GIT_PUSH=1 GOJO_WORKSPACE=$W3 G finish AB#321 --apply --json > "$R/partial-1.json" 2> "$R/partial-1.err" && fail 'partial apply unexpectedly passed' || true
node - "$R3RECORD" "$R/reliability-tests" <<'JS' && ok 'push and create checkpoints persist before a later repository fails' || { cat "$R/partial-1.err"; fail 'partial checkpoints'; }
const assert=require('node:assert/strict'); const fs=require('node:fs');
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const tests=fs.readFileSync(process.argv[3],'utf8').trim().split('\n');
assert.deepEqual(tests,['r-schema','r-producer','r-consumer']);
const [a,b,c]=r.repos;
assert.ok(a.pr); assert.equal(a.finish.head,a.pr.headRefOid); assert.ok(a.finish.pushedAt); assert.ok(a.finish.prCreatedAt);
assert.ok(b.finish.pushedAt); assert.ok(!b.pr); assert.equal(b.finish.prCreatedAt,undefined);
assert.ok(!c.pr); assert.equal(c.finish.pushedAt,undefined); assert.equal(c.finish.prCreatedAt,undefined);
for (const repo of [a,b,c]) { assert.equal(repo.finish.test.status,'passed'); assert.ok(repo.finish.test.ranAt); assert.equal(repo.finish.test.output,undefined); }
JS
# The second run reuses the real first PR, creates the missing siblings, links all three and readies automatic drafts.
: > "$EVENTS"
LOG_GIT_PUSH=1 GOJO_WORKSPACE=$W3 G finish AB#321 --apply --json > "$R/partial-2.json" 2> "$R/partial-2.err" || { cat "$R/partial-2.err"; fail 'partial resume'; }
node - "$R3RECORD" "$R/gh-rows" "$R/az-rows" "$R/partial-2.json" <<'JS' && ok 'cross-run resume backfills reused PRs, links every sibling and readies automatic drafts' || { cat "$R/partial-2.err"; fail 'partial resume state'; }
const assert=require('node:assert/strict'); const fs=require('node:fs');
const read=(f)=>fs.readFileSync(f,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const r=JSON.parse(fs.readFileSync(process.argv[2],'utf8')); const rows=[...read(process.argv[3]),...read(process.argv[4])];
const result=JSON.parse(fs.readFileSync(process.argv[5],'utf8')); assert.equal(result.testsRun,true); assert.equal(result.testsComplete,true);
const prs=r.repos.map((x)=>x.pr); assert.ok(prs.every(Boolean));
const urls=prs.map((x)=>x.url || `https://dev.azure.com/acme/Shop/_git/producer/pullrequest/${x.pullRequestId}`);
for (const row of rows.filter((x)=>urls.includes(x.url))) {
  const body=row.body ?? row.description ?? '';
  for (const url of urls) assert.ok(body.includes(url),`missing ${url} in ${row.url}`);
  assert.equal(row.isDraft,false,`${row.url} was not readied`);
  assert.ok(body.includes('<!-- gojo:begin changes -->')); assert.ok(body.includes('<!-- gojo:begin tests -->'));
}
for (const repo of r.repos) {
  assert.ok(repo.finish.linkedAt); assert.ok(repo.finish.siblingDigest); assert.ok(repo.finish.bodyDigest);
  assert.equal(repo.finish.draftReason,'multi-repo'); assert.equal(repo.finish.isDraft,false); assert.ok(repo.finish.readyAt);
  assert.deepEqual(repo.finish.test.status,'passed'); assert.ok(repo.finish.test.ranAt); assert.equal(repo.finish.test.output,undefined);
}
JS
# A fully no-op apply does not rewrite the record or issue body edits.
before=$(cksum "$R3RECORD"); edits_before=$(grep -Ec 'pr edit|repos pr update.*--description' "$CALLS" || true)
LOG_GIT_PUSH=1 GOJO_WORKSPACE=$W3 G finish AB#321 --apply --json > "$R/noop.json" 2> "$R/noop.err" || { cat "$R/noop.err"; fail 'no-op apply'; }
edits_after=$(grep -Ec 'pr edit|repos pr update.*--description' "$CALLS" || true)
[[ "$before" == "$(cksum "$R3RECORD")" && "$edits_before" == "$edits_after" ]] && ok 'no-op apply preserves the record checksum and issues no provider edits' || fail 'no-op apply mutated state'
# Removing a managed sibling section from every provider requires a reused-only repair pass.
node - "$R/gh-rows" "$R/az-rows" <<'JS'
const fs=require('node:fs');
for (const f of process.argv.slice(2)) { const rows=fs.readFileSync(f,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  for (const row of rows) { const key='body' in row?'body':'description'; row[key]=String(row[key]||'').replace(/\n?<!-- gojo:begin siblings -->[\s\S]*?<!-- gojo:end siblings -->\n?/g,''); }
  fs.writeFileSync(f,rows.map(JSON.stringify).join('\n')+'\n'); }
JS
LOG_GIT_PUSH=1 GOJO_WORKSPACE=$W3 G finish AB#321 --apply --json > "$R/reused-links.json" 2> "$R/reused-links.err" || { cat "$R/reused-links.err"; fail 'reused-only link repair'; }
node - "$R/gh-rows" "$R/az-rows" "$R3RECORD" <<'JS' && ok 'an apply with every PR reused repairs every missing sibling section' || fail 'reused sibling repair'
const assert=require('node:assert/strict'); const fs=require('node:fs'); const r=JSON.parse(fs.readFileSync(process.argv[4],'utf8'));
const urls=r.repos.map((x)=>x.pr.url || `https://dev.azure.com/acme/Shop/_git/producer/pullrequest/${x.pr.pullRequestId}`);
for (const f of process.argv.slice(2,4)) for (const row of fs.readFileSync(f,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)) {
  const body=row.body ?? row.description ?? ''; for (const url of urls) assert.ok(body.includes(url)); }
JS

# 29. provider chronology chooses one newest PR, never independent finds by state.
R3HEAD=$(git -C "$R3SCHEMA" rev-parse HEAD); R3OLD=$(git -C "$R3SCHEMA" rev-parse HEAD~1)
AZ3HEAD=$(git -C "$R3PRODUCER" rev-parse HEAD); AZ3OLD=$(git -C "$R3PRODUCER" rev-parse HEAD~1)
chronology_rows() { node - "$R3HEAD" "$R3OLD" "$AZ3HEAD" "$AZ3OLD" <<'JS'
const fs=require('node:fs'); const [head,old,ahead,aold]=process.argv.slice(2);
const gh=(id,state,tip,createdAt)=>({number:id,url:`https://github.com/acme/schema/pull/${id}`,state,headRefName:'AB-321',baseRefName:'main',headRefOid:tip,headRepository:{name:'schema'},headRepositoryOwner:{login:'acme'},createdAt});
const az=(id,status,tip,creationDate)=>({pullRequestId:id,url:`https://dev.azure.com/acme/Shop/_git/producer/pullrequest/${id}`,status,sourceRefName:'refs/heads/AB-321',targetRefName:'refs/heads/main',lastMergeSourceCommit:{commitId:tip},creationDate});
const write=(key,value)=>fs.writeFileSync(`${process.env.R || '/tmp'}/${key}`,JSON.stringify(value));
const scenario=process.env.SCENARIO;
if (scenario==='newest-open') write('gh-scenario',[gh(301,'MERGED',head,'2026-01-01T00:00:00Z'),gh(303,'OPEN',head,'2026-01-03T00:00:00Z'),gh(302,'CLOSED',head,'2026-01-02T00:00:00Z')]);
if (scenario==='multiple-open') write('gh-scenario',[gh(311,'OPEN',head,'2026-01-01T00:00:00Z'),gh(312,'OPEN',head,'2026-01-02T00:00:00Z')]);
if (scenario==='open-terminal') write('gh-scenario',[gh(321,'OPEN',head,'2026-01-01T00:00:00Z'),gh(322,'MERGED',head,'2026-01-02T00:00:00Z')]);
if (scenario==='merged-old') write('gh-scenario',[gh(331,'MERGED',head,'2026-01-01T00:00:00Z'),gh(332,'MERGED',old,'2026-01-02T00:00:00Z')]);
if (scenario==='merged-current') write('gh-scenario',[gh(332,'MERGED',old,'2026-01-02T00:00:00Z'),gh(333,'MERGED',head,'2026-01-03T00:00:00Z'),gh(331,'MERGED',head,'2026-01-01T00:00:00Z')]);
if (scenario==='abandoned-current') write('gh-scenario',[gh(341,'CLOSED',head,'2026-01-02T00:00:00Z')]);
if (scenario==='abandoned-old') write('gh-scenario',[gh(342,'CLOSED',old,'2026-01-02T00:00:00Z')]);
if (scenario==='id-current') write('gh-scenario',[gh(350,'MERGED',old,'2026-02-01T00:00:00Z'),gh(351,'MERGED',head,'2026-02-01T00:00:00Z')]);
if (scenario==='id-old') write('gh-scenario',[gh(352,'MERGED',head,'2026-02-01T00:00:00Z'),gh(353,'MERGED',old,'2026-02-01T00:00:00Z')]);
if (scenario==='stable-current') write('gh-scenario',[gh(354,'MERGED',head,'2026-02-01T00:00:00Z'),gh(354,'MERGED',old,'2026-02-01T00:00:00Z')]);
if (scenario==='az-open') write('az-scenario',[az(401,'completed',ahead,'2026-01-01T00:00:00Z'),az(402,'active',ahead,'2026-01-02T00:00:00Z')]);
if (scenario==='az-merged') write('az-scenario',[az(403,'completed',aold,'2026-01-01T00:00:00Z'),az(404,'completed',ahead,'2026-01-02T00:00:00Z')]);
if (scenario==='az-abandoned') write('az-scenario',[az(405,'abandoned',ahead,'2026-01-02T00:00:00Z')]);
JS
}
run_chronology() { SCENARIO=$1 R=$R chronology_rows; GH_PR_JSON=$(cat "$R/gh-scenario") GOJO_WORKSPACE=$W3 G finish AB#321 --json > "$R/chronology-$1.json" 2>&1; }
for scenario in newest-open multiple-open open-terminal merged-old merged-current abandoned-current abandoned-old id-current id-old stable-current; do
  run_chronology "$scenario" || true
done
node - "$R" <<'JS' && ok 'GitHub newest chronology handles open, terminal, duplicate-open, id and stable-order cases' || fail 'GitHub chronology'
const assert=require('node:assert/strict'),fs=require('node:fs'),root=process.argv[2];
const row=(name)=>JSON.parse(fs.readFileSync(`${root}/chronology-${name}.json`,'utf8')).repositories[0];
let r=row('newest-open'); assert.deepEqual(r.actions.map((x)=>x.type),['review-pr']); assert.ok(r.actions[0].url.endsWith('/303'));
for (const name of ['multiple-open','open-terminal']) { r=row(name); assert.ok(r.problems.length); assert.ok(!r.actions.some((x)=>x.type==='create-pr')); }
r=row('merged-old'); assert.ok(r.actions.some((x)=>x.type==='create-pr')); assert.notEqual(r.status,'merged');
r=row('merged-current'); assert.equal(r.status,'merged'); assert.deepEqual(r.actions.map((x)=>x.type),['cleanup']);
r=row('abandoned-current'); assert.deepEqual(r.actions.map((x)=>x.type),['review-pr']); assert.ok(!r.actions.some((x)=>x.type==='create-pr'));
r=row('abandoned-old'); assert.ok(r.actions.some((x)=>x.type==='create-pr'));
r=row('id-current'); assert.equal(r.status,'merged'); r=row('id-old'); assert.ok(r.actions.some((x)=>x.type==='create-pr'));
r=row('stable-current'); assert.equal(r.status,'merged');
JS
run_az_chronology() { SCENARIO=$1 R=$R chronology_rows; AZ_PR_JSON=$(cat "$R/az-scenario") GOJO_WORKSPACE=$W3 G finish AB#321 --json > "$R/chronology-$1.json" 2>&1; }
for scenario in az-open az-merged az-abandoned; do run_az_chronology "$scenario" || true; done
node - "$R" <<'JS' && ok 'Azure creationDate chronology handles active, completed and abandoned PRs' || fail 'Azure chronology'
const assert=require('node:assert/strict'),fs=require('node:fs'),root=process.argv[2];
const row=(name)=>JSON.parse(fs.readFileSync(`${root}/chronology-${name}.json`,'utf8')).repositories[1];
let r=row('az-open'); assert.deepEqual(r.actions.map((x)=>x.type),['review-pr']); assert.ok(r.actions[0].url.endsWith('/402'));
r=row('az-merged'); assert.equal(r.status,'merged'); assert.deepEqual(r.actions.map((x)=>x.type),['cleanup']);
r=row('az-abandoned'); assert.deepEqual(r.actions.map((x)=>x.type),['review-pr']); assert.ok(!r.actions.some((x)=>x.type==='create-pr'));
JS
grep '^az repos pr list ' "$CALLS" | grep -q -- '--status all' && ok 'every Azure PR lookup includes --status all' || { grep '^az repos pr list ' "$CALLS" | tail -3; fail 'AZ status all'; }
unset GH_PR_JSON AZ_PR_JSON
# A merged PR without a source OID is proof only when there is no work ahead of base.
node - "$R3RECORD" "$R3HEAD" <<'JS'
const fs=require('node:fs'),f=process.argv[2],r=JSON.parse(fs.readFileSync(f,'utf8')); r.repos[0].baseCommit=process.argv[3]; fs.writeFileSync(f,JSON.stringify(r,null,2));
JS
node - "$R3HEAD" "$R" <<'JS'
const fs=require('node:fs'),head=process.argv[2]; fs.writeFileSync(process.argv[3]+'/gh-no-oid',JSON.stringify([{number:501,url:'https://github.com/acme/schema/pull/501',state:'MERGED',headRefName:'AB-321',baseRefName:'main',headRepository:{name:'schema'},headRepositoryOwner:{login:'acme'},createdAt:'2026-03-01T00:00:00Z'}]));
JS
GH_PR_JSON=$(cat "$R/gh-no-oid") GOJO_WORKSPACE=$W3 G finish AB#321 --json > "$R/no-oid.json" 2>&1 || fail 'missing headOid zero-ahead plan'
node - "$R/no-oid.json" <<'JS' && ok 'missing headOid is merged only with zero commits ahead of base' || fail 'missing headOid proof'
const assert=require('node:assert/strict'),r=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8')).repositories[0]; assert.equal(r.aheadBase,0); assert.equal(r.status,'merged');
JS


# 30. a fresh three-repository workspace for the remaining provider cases.
new_finish_ws() {
  local ws=$1; mkdir -p "$ws/.gojo" "$ws/repos/shop"
  for repo in schema producer consumer; do git -C "$SEED" clone -q "$R/shared-$repo.git" "$ws/repos/shop/$repo"; done
  cp "$W3/domain.json" "$ws/domain.json"; cp "$W3/.gojo/worktree-policy.json" "$ws/.gojo/worktree-policy.json"; git -C "$ws" init -qb main
  GOJO_WORKSPACE=$ws G trust > "$R/trust-new.log" 2>&1 || { cat "$R/trust-new.log"; fail "trust $ws"; }
}

# 31. managed body updates preserve human text and retry link/ready failures.
node - "$R3RECORD" "$R/gh-rows" "$R/az-rows" <<'JS'
const fs=require('node:fs'),r=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
for(const f of process.argv.slice(3)){const rows=fs.readFileSync(f,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);for(const row of rows){
 if(row.number===r.repos[0].pr.number) row.body='Human prefix\n<!-- gojo:begin changes -->\nold changes\n<!-- gojo:end changes -->\nHuman between\n<!-- gojo:begin tests -->\nold tests\n<!-- gojo:end tests -->\nHuman suffix\n';
 if(row.pullRequestId===r.repos[1].pr.pullRequestId) row.description='Human ADO prefix\nSibling pull requests are listed below once they are open.\n';
}fs.writeFileSync(f,rows.map(JSON.stringify).join('\n')+'\n');}
JS
LOG_GIT_PUSH=1 GOJO_WORKSPACE=$W3 G finish AB#321 --apply --json > "$R/body-preserve.json" 2> "$R/body-preserve.err" || { cat "$R/body-preserve.err"; fail 'managed body preservation apply'; }
node - "$R3RECORD" "$R/gh-rows" "$R/az-rows" <<'JS' && ok 'managed sections replace while human bytes survive and legacy sibling text disappears' || fail 'managed body preservation'
const assert=require('node:assert/strict'),fs=require('node:fs'),r=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const gh=fs.readFileSync(process.argv[3],'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).find((x)=>x.number===r.repos[0].pr.number);
assert.ok(gh.body.startsWith('Human prefix\n<!-- gojo:begin changes -->'));assert.ok(gh.body.includes('<!-- gojo:end changes -->\nHuman between\n<!-- gojo:begin tests -->'));assert.ok(gh.body.includes('<!-- gojo:end tests -->\nHuman suffix\n'));
assert.ok(!gh.body.includes('old changes'));assert.ok(!gh.body.includes('old tests'));assert.equal((gh.body.match(/<!-- gojo:begin siblings -->/g)||[]).length,1);
const az=fs.readFileSync(process.argv[4],'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).find((x)=>x.pullRequestId===r.repos[1].pr.pullRequestId);
assert.ok(az.description.startsWith('Human ADO prefix\n'));assert.ok(!/^Work item:/m.test(az.description),'a deleted header must not be re-added');assert.ok(!az.description.includes('Sibling pull requests are listed below once they are open.'));
const at=['changes','tests','siblings'].map((key)=>{assert.equal((az.description.match(new RegExp(`<!-- gojo:begin ${key} -->`,'g'))||[]).length,1);return az.description.indexOf(`<!-- gojo:begin ${key} -->`);});
assert.ok(at[0]<at[1]&&at[1]<at[2],'managed sections are appended in order');
JS
cp "$R/gh-rows" "$R/body-gh.snap"; cp "$R/az-rows" "$R/body-az.snap"; : > "$CALLS"
GOJO_WORKSPACE=$W3 G finish AB#321 --apply --json > "$R/body-again.json" 2> "$R/body-again.err" || { cat "$R/body-again.err"; fail 'second apply after body preservation'; }
cmp -s "$R/gh-rows" "$R/body-gh.snap" && cmp -s "$R/az-rows" "$R/body-az.snap" && ! grep -Eq 'pr edit|repos pr update' "$CALLS" \
  && ok 'a second apply leaves the preserved human bodies unchanged with no provider edit' || { cat "$CALLS"; fail 'body idempotency'; }

# 32. a single-repository PR body caps the commit list and diff stat.
W5=$R/body-ws; new_finish_ws "$W5"
python3 -I - "$W5/domain.json" <<'PY'
import json,sys
p=sys.argv[1];d=json.load(open(p));d['repositories']['items'][0]['reviewers']=[' alice ','alice','bob'];json.dump(d,open(p,'w'),indent=2)
PY
GOJO_WORKSPACE=$W5 G start SINGLE-1 --repos schema > "$R/single-start.log" 2>&1 || { cat "$R/single-start.log"; fail 'single start'; }
S5WT="$W5/.worktrees/shop/schema/SINGLE-1";for n in $(seq 1 22);do printf '%s\n' "$n" >> "$S5WT/file.txt";commit "$S5WT" "subject $n";done
mkdir "$S5WT/stats";for n in $(seq 1 210);do printf '%s\n' "$n" > "$S5WT/stats/file-$n.txt";done;git -C "$S5WT" add .;git -C "$S5WT" -c user.name=Test -c user.email=test@example.invalid commit -q --amend --no-edit
# A NUL reviewer is rejected before tests or mutation; valid handles are trimmed/deduped.
before=$(cksum "$W5/.gojo/context/tasks/SINGLE-1.json"); rm -f "$R/reliability-tests"
python3 -I - "$W5/domain.json" <<'PY'
import json,sys
p=sys.argv[1];d=json.load(open(p));d['repositories']['items'][0]['reviewers']=['bad\0handle'];json.dump(d,open(p,'w'),indent=2)
PY
GOJO_WORKSPACE=$W5 G finish SINGLE-1 --apply > "$R/nul-reviewer.log" 2>&1 && fail 'NUL reviewer accepted' || true
[[ "$before" == "$(cksum "$W5/.gojo/context/tasks/SINGLE-1.json")" && ! -e "$R/reliability-tests" ]] && ! git --git-dir="$R/shared-schema.git" show-ref --verify --quiet refs/heads/SINGLE-1 && ok 'NUL reviewer rejects before tests, push or record mutation' || { cat "$R/nul-reviewer.log"; fail 'NUL reviewer guard'; }
python3 -I - "$W5/domain.json" <<'PY'
import json,sys
p=sys.argv[1];d=json.load(open(p));d['repositories']['items'][0]['reviewers']=[' alice ','alice','bob'];json.dump(d,open(p,'w'),indent=2)
PY
GOJO_WORKSPACE=$W5 G finish SINGLE-1 --apply --json > "$R/single.json" 2> "$R/single.err" || { cat "$R/single.err"; fail 'single apply'; }
node - "$W5/.gojo/context/tasks/SINGLE-1.json" "$R/gh-rows" <<'JS' && ok 'the changes section caps commits with an omission notice and truncates a long diff stat' || fail 'single body caps'
const assert=require('node:assert/strict'),fs=require('node:fs'),r=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),rows=fs.readFileSync(process.argv[3],'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),row=rows.find((x)=>x.number===r.repos[0].pr.number);assert.equal((row.body.match(/^- `[0-9a-f]+` subject /gm)||[]).length,20);assert.ok(row.body.includes('2 earlier commit(s) omitted'));assert.ok(row.body.includes('```\n')&&row.body.includes('file.txt'));assert.ok(row.body.includes('… diff stat truncated'));assert.ok(!row.body.includes('` subject 2\n'));assert.ok(row.body.includes('` subject 22'));assert.deepEqual(row.reviewers,['alice','bob']);
JS


# 33. cleanup passes a head-bound provider attestation only for the selected exact merged PR.
node --input-type=module - "$B/src/tasks/finish-cleanup.mjs" "$B/src/domain/load.mjs" "$W3" "$R/cleanup-attestation" <<'JS' && ok 'cleanup attests only the selected merged PR at the exact HEAD, including the squash case' || fail 'cleanup attestation'
import assert from 'node:assert/strict';
const {cleanupFinishedTask}=await import(process.argv[2]); const {loadDomain}=await import(process.argv[3]); const [sourceWs,ws]=process.argv.slice(4); const domain=loadDomain(sourceWs);
const pr={id:77,url:'https://github.com/acme/schema/pull/77',state:'merged',headRefOid:'abc',headRefName:'AB-321',mergedAt:'2026-01-05T00:00:00Z'};
const base={ref:'shop/schema',path:'/nonexistent/gojo-attestation',branch:'AB-321',status:'merged',exists:true,trusted:true,dirty:false,unpushed:0,behindOrigin:0,prStatus:'found',head:'abc',
  provider:{kind:'github'},pr,selectedPr:pr,pullRequests:[pr],mergedPr:{provider:'github',id:77,url:pr.url,head:'abc'},warnings:[]};
const attestation={providerMerged:{branch:'AB-321',head:'abc',provider:'github',id:77,url:pr.url,mergedAt:'2026-01-05T00:00:00Z'}};
const record=()=>({schema:1,id:'ATTEST',slug:'ATTEST',branch:'AB-321',status:'active',repos:[{ref:'shop/schema'}]});
const attempt=(change)=>{const row={...base,...change};if(change.pr){row.selectedPr=change.pr;row.pullRequests=change.pullRequests||[change.pr];}let options=null;
  const out=cleanupFinishedTask({repositories:[row]},record(),ws,domain,{remove:(source,dest,opts)=>{options=opts;return{branchDeleted:true,branchDeleteMode:opts.providerMerged?'provider-merged':'merged'};}});return {out,options};};
const keep=[
  {unpushed:null},
  {unpushed:1,mergedPr:null},
  {head:'old'},
  {mergedPr:{...base.mergedPr,id:99}},
  {pr:{...pr,state:'open'},pullRequests:[{...pr,state:'open'},pr],status:'ready',mergedPr:null},
  {pr:{...pr,state:'closed'},status:'ready',mergedPr:null},
  {dirty:true},
  {prStatus:'unknown'},
];
for (const change of keep) { const {out,options}=attempt(change); assert.equal(options,null,JSON.stringify(change)); assert.deepEqual(out.removed,[]); assert.equal(out.kept.length,1); }
let {out,options}=attempt({}); assert.deepEqual(options,attestation); assert.deepEqual(out.removed,['shop/schema']);
({out,options}=attempt({unpushed:1})); assert.deepEqual(options,attestation,'squash merge with the source branch deleted'); assert.deepEqual(out.removed,['shop/schema']);
({out,options}=attempt({mergedPr:null})); assert.deepEqual(options,{},'an ordinary merge-commit merge needs no attestation'); assert.deepEqual(out.removed,['shop/schema']);
JS
# Damaged managed markers warn and preserve the provider body byte-for-byte.
node - "$R3RECORD" "$R/gh-rows" "$R/damaged-body" <<'JS'
const fs=require('node:fs'),r=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),rows=fs.readFileSync(process.argv[3],'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),row=rows.find((x)=>x.number===r.repos[0].pr.number);row.body='Human\n<!-- gojo:begin changes -->\none\n<!-- gojo:end changes -->\n<!-- gojo:begin changes -->\ntwo\n<!-- gojo:end changes -->\n';fs.writeFileSync(process.argv[4],row.body);fs.writeFileSync(process.argv[3],rows.map(JSON.stringify).join('\n')+'\n');
JS
GOJO_WORKSPACE=$W3 G finish AB#321 --apply --json > "$R/damaged.json" 2> "$R/damaged.err" || true
node - "$R3RECORD" "$R/gh-rows" "$R/damaged-body" "$R/damaged.json" "$R/damaged.err" <<'JS' && ok 'duplicate managed markers warn without changing the remote body' || fail 'damaged marker preservation'
const assert=require('node:assert/strict'),fs=require('node:fs'),r=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),rows=fs.readFileSync(process.argv[3],'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),row=rows.find((x)=>x.number===r.repos[0].pr.number);assert.equal(row.body,fs.readFileSync(process.argv[4],'utf8'));const text=fs.readFileSync(process.argv[5],'utf8')+fs.readFileSync(process.argv[6],'utf8');assert.ok(/marker|managed|duplicate|damage/i.test(text));
JS
# start resume is record-preserving, including terminal cleanup metadata and activity.
node - "$R3RECORD" <<'JS'
const fs=require('node:fs'),f=process.argv[2],r=JSON.parse(fs.readFileSync(f,'utf8'));r.activity={...(r.activity||{}),applyAttempts:2,resumes:1,firstApplyAt:'2026-01-01T00:00:00Z'};r.repos[2].cleanedAt='2026-01-02T00:00:00Z';fs.writeFileSync(f,JSON.stringify(r,null,2));fs.writeFileSync(f+'.expected',JSON.stringify({pr:r.repos.map((x)=>x.pr),finish:r.repos.map((x)=>x.finish),cleanedAt:r.repos[2].cleanedAt,activity:r.activity}));
JS
mv "$R3CONSUMER" "$R3CONSUMER.cleaned"; GOJO_WORKSPACE=$W3 G start AB#321 --repos schema,producer,consumer > "$R/resume-start.log" 2>&1 || { cat "$R/resume-start.log"; fail 'start resume'; }
node - "$R3RECORD" "$R3CONSUMER" <<'JS' && ok 'start resume preserves PR, finish, cleanedAt and activity without recreating cleaned worktrees' || fail 'start resume preservation'
const assert=require('node:assert/strict'),fs=require('node:fs'),f=process.argv[2],r=JSON.parse(fs.readFileSync(f,'utf8')),expected=JSON.parse(fs.readFileSync(f+'.expected','utf8'));assert.deepEqual(r.repos.map((x)=>x.pr),expected.pr);assert.deepEqual(r.repos.map((x)=>x.finish),expected.finish);assert.equal(r.repos[2].cleanedAt,expected.cleanedAt);assert.deepEqual(r.activity,expected.activity);assert.equal(fs.existsSync(process.argv[3]),false);
JS
# GitHub issue linkage is Related, never an auto-closing cross-repo keyword.
GOJO_WORKSPACE=$W5 G start acme/schema#987 --repos schema,producer > "$R/issue-start.log" 2>&1 || { cat "$R/issue-start.log"; fail 'issue start'; }
ISSUE_RECORD="$W5/.gojo/context/tasks/acme-schema-987.json";for repo in schema producer;do wt="$W5/.worktrees/shop/$repo/acme-schema-987";printf 'issue\n' >> "$wt/file.txt";commit "$wt" 'issue work';done
GOJO_WORKSPACE=$W5 G finish acme/schema#987 --apply --draft --json > "$R/issue.json" 2> "$R/issue.err" || { cat "$R/issue.err"; fail 'issue apply'; }
node - "$ISSUE_RECORD" "$R/gh-rows" <<'JS' && ok 'GitHub sibling bodies use Related and never Closes or Fixes' || fail 'GitHub issue body'
const assert=require('node:assert/strict'),fs=require('node:fs'),r=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),rows=fs.readFileSync(process.argv[3],'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),row=rows.find((x)=>x.number===r.repos[0].pr.number);assert.ok(row.body.includes('Related: acme/schema#987'));assert.ok(!/Closes|Fixes/i.test(row.body));
JS
# Provider create succeeded but its record checkpoint failed: rerun reuses, never duplicates.
W6=$R/checkpoint-ws; new_finish_ws "$W6"; GOJO_WORKSPACE=$W6 G start CHECKPOINT-1 --repos schema > "$R/checkpoint-start.log" 2>&1 || { cat "$R/checkpoint-start.log"; fail 'checkpoint start'; }
C6WT="$W6/.worktrees/shop/schema/CHECKPOINT-1";printf 'checkpoint\n' >> "$C6WT/file.txt";commit "$C6WT" 'checkpoint work';C6DIR="$W6/.gojo/context/tasks";C6RECORD="$C6DIR/CHECKPOINT-1.json"
# A finish.test checkpoint failure after all tests pass still permits no push.
before=$(cksum "$C6RECORD"); rm -f "$R/reliability-tests"; cp "$W6/domain.json" "$R/c6-domain.json"
python3 -I - "$W6/domain.json" "$C6DIR" <<'PY'
import json,sys
p,tasks=sys.argv[1:];d=json.load(open(p));d['repositories']['items'][0]['test'] += f"; chmod 500 {tasks}";json.dump(d,open(p,'w'),indent=2)
PY
GOJO_WORKSPACE=$W6 G trust > "$R/trust-w6.log" 2>&1 || { cat "$R/trust-w6.log"; fail 'trust checkpoint workspace'; }
GOJO_WORKSPACE=$W6 G finish CHECKPOINT-1 --apply --json > "$R/test-checkpoint.out" 2> "$R/test-checkpoint.err" && fail 'test checkpoint failure apply passed' || true
chmod 700 "$C6DIR"; mv "$R/c6-domain.json" "$W6/domain.json"
GOJO_WORKSPACE=$W6 G trust > "$R/trust-w6b.log" 2>&1 || { cat "$R/trust-w6b.log"; fail 'trust restored checkpoint workspace'; }
[[ "$before" == "$(cksum "$C6RECORD")" && -s "$R/reliability-tests" ]] && ! git --git-dir="$R/shared-schema.git" show-ref --verify --quiet refs/heads/CHECKPOINT-1 && ok 'finish.test checkpoint failure follows tests but causes zero push or record mutation' || { cat "$R/test-checkpoint.err"; fail 'finish.test checkpoint gate'; }
rm -rf "$C6RECORD.apply.lock"
RECORD_CHMOD_ON_CREATE="$C6DIR" GOJO_WORKSPACE=$W6 G finish CHECKPOINT-1 --apply --json > "$R/create-checkpoint.out" 2> "$R/create-checkpoint.err" && fail 'create checkpoint failure passed' || true
chmod 700 "$C6DIR"; before=$(grep -c 'gh pr create ' "$CALLS" || true)
# The record directory was unwritable at exit, so the apply lock could not be released.
# Recover exactly as the lock diagnostic instructs (no gojo process is running).
rm -rf "$C6RECORD.apply.lock"
node - "$C6RECORD" "$R/gh-rows" <<'JS' && ok 'provider create plus record failure leaves a real reusable PR and no saved duplicate' || fail 'create failure fixture'
const assert=require('node:assert/strict'),fs=require('node:fs'),r=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),n=fs.readFileSync(process.argv[3],'utf8').trim().split('\n').filter(Boolean).filter((x)=>JSON.parse(x).headRefName==='CHECKPOINT-1').length;assert.equal(n,1);assert.equal(r.repos[0].pr,undefined);
JS
GOJO_WORKSPACE=$W6 G finish CHECKPOINT-1 --apply --json > "$R/create-checkpoint-retry.json" 2> "$R/create-checkpoint-retry.err" || { cat "$R/create-checkpoint-retry.err"; fail 'create checkpoint retry'; }
node - "$C6RECORD" "$R/gh-rows" "$R/create-checkpoint-retry.json" <<'JS' && ok 'retry after create-checkpoint failure backfills and links the same PR without duplication' || fail 'create checkpoint recovery'
const assert=require('node:assert/strict'),fs=require('node:fs'),r=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),rows=fs.readFileSync(process.argv[3],'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter((x)=>x.headRefName==='CHECKPOINT-1');assert.equal(rows.length,1);assert.equal(r.repos[0].pr.number,rows[0].number);assert.ok(r.repos[0].finish.prCreatedAt);assert.ok(r.repos[0].finish.linkedAt);assert.ok(rows[0].body.includes('<!-- gojo:begin siblings -->'));
JS

(( failures == 0 )) || { echo "FAIL: $failures failing, $pass passing finish-plan tests" >&2; exit 1; }
echo "PASS: $pass finish-plan tests"
