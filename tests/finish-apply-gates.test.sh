#!/bin/bash
# gojo finish --apply gates: declared per-repository tests run before any push
# or PR mutation, missing tests are explicit, reviewers come from domain.json,
# and multi-repo PRs stay drafts until every sibling exists and is linked.
# Everything is local: bare Git remotes on disk, a sandbox HOME, and stateful
# gh/az fakes on PATH that keep PR state between CLI runs.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-finish-gates.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-finish-gates.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export PATH="$R/bin:$PATH" PROBE="$R/probe.sh"
unset GOJO_PROFILE GOJO_CONFIG_HOME GH_TOKEN GITHUB_TOKEN AZURE_DEVOPS_EXT_PAT

# --- stateful provider fake -------------------------------------------------
# State lives in $FAKE_STATE/<tool>.json; every call is appended to
# $FAKE_STATE/calls.jsonl as exact argv. FAKE_FAIL=tool:op[,tool:op] makes an
# operation fail (ops: create, view, edit, ready, show, update-description,
# update-draft, list). Azure create returns the REST url, as the real CLI does.
cat > "$R/fake-provider.mjs" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const [tool, ...args] = process.argv.slice(2);
const dir = process.env.FAKE_STATE;
fs.mkdirSync(dir, { recursive: true });
fs.appendFileSync(path.join(dir, 'calls.jsonl'), `${JSON.stringify({ tool, args, dyn: process.env.AZURE_EXTENSION_USE_DYNAMIC_INSTALL ?? null })}\n`);
const file = path.join(dir, `${tool}.json`);
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { next: tool === 'gh' ? 101 : 501, clock: 0, prs: [] };
const save = () => fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
const failing = new Set(String(process.env.FAKE_FAIL || '').split(',').filter(Boolean));
const maybeFail = (op) => {
  if (!failing.has(`${tool}:${op}`)) return;
  process.stderr.write(`${tool}: injected ${op} failure\n`);
  process.exit(1);
};
const out = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
const bad = (message) => { process.stderr.write(`${message}\n`); process.exit(2); };
const stamp = () => new Date(Date.UTC(2026, 2, 1, 10, 0, state.clock++)).toISOString();
const head = () => spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
const bare = (ref) => String(ref || '').replace(/^refs\/heads\//, '');
// Parse argv: value flags, multi-value flags (consume until the next -flag), booleans.
function parse(list, { values = [], multi = [], booleans = [], optionalBool = [] }) {
  const o = { _: [], multi: {} };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (values.includes(a)) { if (i + 1 >= list.length) bad(`${a} needs a value`); (o[a] ||= []).push(list[++i]); }
    else if (multi.includes(a)) { const got = []; while (i + 1 < list.length && !list[i + 1].startsWith('-')) got.push(list[++i]); if (!got.length) bad(`${a} needs a value`); (o.multi[a] ||= []).push(got); }
    else if (booleans.includes(a)) o[a] = true;
    else if (optionalBool.includes(a)) { if (['true', 'false'].includes(list[i + 1])) o[a] = list[++i] === 'true'; else o[a] = true; }
    else if (a.startsWith('-')) bad(`unknown flag ${a}`);
    else o._.push(a);
  }
  return o;
}
const one = (o, flag) => o[flag]?.at(-1);
if (args[0] === '--version') { out(`${tool} fake 1.0`); process.exit(0); }

if (tool === 'gh') {
  const [group, verb, ...rest] = args;
  if (group !== 'pr') bad(`unsupported gh ${args.join(' ')}`);
  if (verb === 'list') {
    maybeFail('list');
    const o = parse(rest, { values: ['--repo', '--head', '--state', '--json'] });
    const states = one(o, '--state') === 'all' ? ['OPEN', 'MERGED', 'CLOSED'] : ['OPEN'];
    out(state.prs.filter((pr) => pr.repo === one(o, '--repo') && pr.headRefName === one(o, '--head') && states.includes(pr.state)).map((pr) => ({
      number: pr.number, url: pr.url, state: pr.state, headRefName: pr.headRefName, baseRefName: pr.baseRefName,
      headRefOid: pr.headRefOid, headRepository: { name: pr.repo.split('/')[1] }, headRepositoryOwner: { login: pr.repo.split('/')[0] },
      body: pr.body, isDraft: pr.isDraft, createdAt: pr.createdAt, mergedAt: null,
    })));
    process.exit(0);
  }
  if (verb === 'create') {
    maybeFail('create');
    const o = parse(rest, { values: ['--repo', '--head', '--base', '--title', '--body', '--reviewer'], booleans: ['--draft'] });
    for (const f of ['--repo', '--head', '--base', '--title', '--body']) if (one(o, f) === undefined) bad(`missing ${f}`);
    const number = state.next++;
    const pr = { repo: one(o, '--repo'), number, url: `https://github.com/${one(o, '--repo')}/pull/${number}`, state: 'OPEN',
      headRefName: one(o, '--head'), baseRefName: one(o, '--base'), headRefOid: head(), title: one(o, '--title'),
      body: one(o, '--body'), isDraft: Boolean(o['--draft']), reviewers: o['--reviewer'] || [], createdAt: stamp() };
    state.prs.push(pr); save();
    fs.appendFileSync(path.join(dir, 'creates'), `${pr.url}\n`);
    out(pr.url); process.exit(0);
  }
  const o = parse(rest, { values: ['--json', '--body', '--add-reviewer'], booleans: ['--undo'] });
  const pr = state.prs.find((item) => item.url === o._[0]);
  if (!pr) bad(`no pull request found for ${o._[0]}`);
  if (verb === 'view') { maybeFail('view'); out({ body: pr.body }); process.exit(0); }
  if (verb === 'edit') {
    maybeFail('edit');
    if (one(o, '--body') !== undefined) pr.body = one(o, '--body');
    if (o['--add-reviewer']) pr.reviewers.push(...o['--add-reviewer']);
    save(); out(pr.url); process.exit(0);
  }
  if (verb === 'ready') { maybeFail('ready'); pr.isDraft = Boolean(o['--undo']); save(); process.exit(0); }
  bad(`unsupported gh ${args.join(' ')}`);
}

if (tool === 'az') {
  if (process.env.AZURE_EXTENSION_USE_DYNAMIC_INSTALL !== 'no') bad('az called without AZURE_EXTENSION_USE_DYNAMIC_INSTALL=no');
  const [g1, g2, verb, ...rest] = args;
  if (g1 !== 'repos' || g2 !== 'pr') bad(`unsupported az ${args.join(' ')}`);
  const requireFlags = (o, flags) => { for (const flag of flags) if (one(o, flag) === undefined) bad(`missing ${flag}`); };
  const noPositionals = (o) => { if (o._.length) bad(`unexpected argument ${o._[0]}`); };
  const web = (pr) => `https://dev.azure.com/acme/Shop/_git/${pr.repository}/pullrequest/${pr.pullRequestId}`;
  const view = (pr) => ({ pullRequestId: pr.pullRequestId, status: pr.status, sourceRefName: pr.sourceRefName, targetRefName: pr.targetRefName,
    lastMergeSourceCommit: { commitId: pr.commit }, isDraft: pr.isDraft, creationDate: pr.creationDate, closedDate: null,
    description: pr.description, title: pr.title, reviewers: pr.reviewers.map((r) => ({ uniqueName: r })),
    repository: { name: pr.repository }, url: `https://dev.azure.com/acme/0f0f/_apis/git/repositories/${pr.repository}/pullRequests/${pr.pullRequestId}` });
  if (verb === 'list') {
    maybeFail('list');
    const o = parse(rest, { values: ['--repository', '--source-branch', '--org', '--project', '--status', '-o'] });
    requireFlags(o, ['--repository', '--source-branch', '--org', '--project']); noPositionals(o);
    const statuses = one(o, '--status') === 'all' ? ['active', 'completed', 'abandoned'] : ['active'];
    out(state.prs.filter((pr) => pr.repository === one(o, '--repository') && bare(pr.sourceRefName) === bare(one(o, '--source-branch'))
      && statuses.includes(pr.status)).map(view));
    process.exit(0);
  }
  if (verb === 'create') {
    maybeFail('create');
    const o = parse(rest, {
      values: ['--repository', '--source-branch', '--target-branch', '--org', '--project', '--title', '--description', '-o'],
      multi: ['--reviewers', '--work-items'], optionalBool: ['--draft'],
    });
    requireFlags(o, ['--repository', '--source-branch', '--target-branch', '--org', '--project', '--title', '--description']); noPositionals(o);
    const id = state.next++;
    const pr = { repository: one(o, '--repository'), pullRequestId: id, status: 'active', sourceRefName: one(o, '--source-branch'),
      targetRefName: one(o, '--target-branch'), commit: head(), title: one(o, '--title'), description: one(o, '--description'),
      isDraft: o['--draft'] === true, reviewers: (o.multi['--reviewers'] || []).flat(), reviewerFlags: (o.multi['--reviewers'] || []).length,
      workItems: (o.multi['--work-items'] || []).flat(), creationDate: stamp() };
    state.prs.push(pr); save();
    fs.appendFileSync(path.join(dir, 'creates'), `${web(pr)}\n`);
    out(view(pr)); process.exit(0);
  }
  if (!['show', 'update'].includes(verb)) bad(`unsupported az ${args.join(' ')}`);
  const o = parse(rest, {
    values: verb === 'show' ? ['--id', '--org', '-o'] : ['--id', '--org', '--description', '--status', '-o'],
    optionalBool: verb === 'update' ? ['--draft'] : [],
  });
  requireFlags(o, ['--id', '--org']); noPositionals(o);
  const pr = state.prs.find((item) => String(item.pullRequestId) === String(one(o, '--id')));
  if (!pr) bad(`pull request ${one(o, '--id')} not found`);
  if (verb === 'show') { maybeFail('show'); out(view(pr)); process.exit(0); }
  if (verb === 'update') {
    if (one(o, '--description') !== undefined) { maybeFail('update-description'); pr.description = one(o, '--description'); }
    if (o['--draft'] !== undefined) { maybeFail('update-draft'); pr.isDraft = o['--draft']; }
    save(); out(view(pr)); process.exit(0);
  }
  bad(`unsupported az ${args.join(' ')}`);
}
bad(`unsupported tool ${tool}`);
JS
for tool in gh az; do printf '#!/bin/sh\nexec node "%s/fake-provider.mjs" %s "$@"\n' "$R" "$tool" > "$R/bin/$tool"; chmod +x "$R/bin/$tool"; done

# A declared test command: records, at the moment it runs, whether any task
# branch already reached origin and how many PRs the fakes have created. It
# prints to stdout and stderr so JSON cleanliness is checked too.
cat > "$PROBE" <<'SH'
#!/bin/sh
name=$1; code=${2:-0}
pushed=$(git ls-remote --heads origin | grep -vc 'refs/heads/main$')
creates=$(cat "$FAKE_STATE/creates" 2>/dev/null | wc -l | tr -d ' ')
echo "$name pushed=$pushed creates=$creates" >> "$TESTLOG"
echo "probe stdout noise from $name"
echo "probe stderr noise from $name" >&2
[ "$code" = signal ] && kill -TERM $$
[ "$code" = dirty ] && { echo junk > left-behind.txt; code=0; }
[ "$code" = commit ] && { git -c user.name=Probe -c user.email=probe@example.invalid commit --allow-empty -qm 'probe commit'; code=0; }
exit "$code"
SH
chmod +x "$PROBE"

# CONTINUE=1 reports every failing case instead of stopping at the first.
pass=0; failed=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { failed=$((failed+1)); echo "not ok - $1" >&2; [[ "${CONTINUE:-}" == 1 ]] || exit 1; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }
SEED=$R/seed; mkdir "$SEED"; git -C "$SEED" init -qb main
printf 'one\n' > "$SEED/file.txt"; commit "$SEED" initial

# new_ws NAME TASK SPEC: a workspace whose repositories (in merge order) are the
# keys of the JSON SPEC: {"schema": {"host": "github"|"azure", "test": "...", "reviewers": [...]}}.
new_ws() {
  W=$R/$1; TASK=$2; export FAKE_STATE=$R/fake-$1 TESTLOG=$R/tests-$1.log
  mkdir -p "$W/.gojo" "$W/repos/shop" "$FAKE_STATE"
  local repos; repos=$(SPEC=$3 node -e 'console.log(Object.keys(JSON.parse(process.env.SPEC)).join(" "))')
  for repo in $repos; do
    git clone -q --bare "$SEED" "$R/$1-$repo.git"
    git clone -q "$R/$1-$repo.git" "$W/repos/shop/$repo"
  done
  SPEC=$3 python3 -I - "$W" "$SOURCE" <<'PY'
import json, os, sys
ws, source = sys.argv[1:3]
spec = json.loads(os.environ['SPEC'])
d = json.load(open(f'{source}/domain.example.json'))
items = []
for name, s in spec.items():
    url = f'git@github.com:acme/{name}.git' if s['host'] == 'github' else f'git@ssh.dev.azure.com:v3/acme/Shop/{name}'
    item = {'path': f'repos/shop/{name}', 'repo': url}
    for key in ('test', 'reviewers'):
        if key in s: item[key] = s[key]
    items.append(item)
d['repositories'] = {'root': 'repos', 'items': items, 'submodules': False}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
json.dump({'version': 1, 'repository_groups': ['shop'], 'task_directory': 'preserve', 'context_root': '.gojo/context/active',
           'development_branch_priority': ['main'], 'master_first_patterns': [], 'master_branch_priority': ['main']},
          open(f'{ws}/.gojo/worktree-policy.json', 'w'), indent=2)
PY
  git -C "$W" init -qb main
  GW start "$TASK" --repos "${repos// /,}" > "$R/start-$1.log" 2>&1 || { cat "$R/start-$1.log"; fail "start $1"; }
  RECORD="$W/.gojo/context/tasks/$TASK.json"
  trust_ws
}
GW() { GOJO_WORKSPACE="$W" node "$B/gojo.mjs" "$@"; }
# Declared test commands are part of the trust surface: accept the current domain.json, as a member would with gojo trust.
trust_ws() { GW trust > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; fail 'gojo trust'; }; }
wt() { echo "$W/.worktrees/shop/$1/$TASK"; }
work() { printf '%s\n' "$2" > "$(wt "$1")/$1-$2.txt"; commit "$(wt "$1")" "$1: $2"; }
remote_has_task() { git --git-dir="$R/$(basename "$W")-$1.git" show-ref --verify --quiet "refs/heads/$TASK"; }
sum() { cksum < "$RECORD"; }
calls() { cat "$FAKE_STATE/calls.jsonl" 2>/dev/null || true; }
mutations() { calls | grep -Ec '"(create|edit|ready)"|"update"' || true; }

# =============================================================================
# 1. Gate failure: an earlier passing test, then a failing one. Nothing moves.
P='sh \"$PROBE\"'
new_ws gate ADO-1234 "{\"schema\":{\"host\":\"github\",\"test\":\"$P schema\"},\"producer\":{\"host\":\"azure\",\"test\":\"$P producer 3\"},\"consumer\":{\"host\":\"github\",\"test\":\"$P consumer\"}}"
for repo in schema producer consumer; do work "$repo" gate; done
G_BEFORE=$(sum)

GW finish ADO-1234 --json > "$R/gate-dry.json" 2> "$R/gate-dry.err" || { cat "$R/gate-dry.err"; fail 'dry run with declared tests'; }
[[ ! -e "$TESTLOG" ]] && ok 'a dry run never executes declared test commands' || { cat "$TESTLOG"; fail 'dry run executed tests'; }

GW finish ADO-1234 --apply --json > "$R/gate.out" 2> "$R/gate.err"; rc=$?
[[ $rc -ne 0 ]] && ok 'a failing declared test makes --apply exit nonzero' || { cat "$R/gate.out"; fail 'failing test exited 0'; }
[[ "$(cut -d' ' -f1 "$TESTLOG" | paste -sd, -)" == schema,producer ]] \
  && ok 'tests run sequentially in merge order and stop at the first failure (consumer never runs)' || { cat "$TESTLOG"; fail 'test order/stop'; }
grep -q 'shop/producer' "$R/gate.err" && grep -q 'producer 3' "$R/gate.err" && grep -q 'exit 3' "$R/gate.err" \
  && ok 'the failure names the repository, the exact command and its exit status' || { cat "$R/gate.err"; fail 'failure diagnostic'; }
! remote_has_task schema && ! remote_has_task producer && ! remote_has_task consumer \
  && ok 'no branch is pushed when any declared test fails, even repositories whose test passed' || fail 'branch pushed despite failing test'
[[ "$(mutations)" == 0 && ! -e "$FAKE_STATE/creates" ]] \
  && ok 'no PR create, edit or ready call is made after a test failure' || { calls; fail 'provider mutated after test failure'; }
[[ "$G_BEFORE" == "$(sum)" ]] && ok 'the task record is byte-identical after a failed test gate' || fail 'record changed after failed tests'
! grep -q 'probe stdout noise' "$R/gate.out" && grep -q 'probe stdout noise from schema' "$R/gate.err" \
  && ok 'test output goes to stderr in --json mode, never to stdout' || { cat "$R/gate.out"; fail 'test stdout leaked into JSON'; }

# A signal is a failure too.
python3 -I - "$W/domain.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p))
d['repositories']['items'][1]['test'] = 'sh "$PROBE" producer signal'
json.dump(d, open(p, 'w'), indent=2)
PY
trust_ws
: > "$TESTLOG"
GW finish ADO-1234 --apply --json > "$R/gate-signal.out" 2> "$R/gate-signal.err" && fail 'a signalled test passed the gate' || true
# With shell:true, Linux /bin/sh may report the child's SIGTERM as exit 143
# rather than reporting signal=SIGTERM on the wrapper; both are failed tests.
grep -Eq 'signal SIGTERM|exit 143' "$R/gate-signal.err" && ! remote_has_task schema && [[ "$(mutations)" == 0 && "$G_BEFORE" == "$(sum)" ]] \
  && ok 'a test killed by a signal stops the apply with no push, PR call or record change' || { cat "$R/gate-signal.err"; fail 'signal gate'; }

# A test that leaves files behind must not get its worktree pushed.
python3 -I - "$W/domain.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p))
d['repositories']['items'][1]['test'] = 'sh "$PROBE" producer dirty'
json.dump(d, open(p, 'w'), indent=2)
PY
trust_ws
GW finish ADO-1234 --apply --json > "$R/gate-dirty.out" 2> "$R/gate-dirty.err" && fail 'a test that dirtied the worktree passed the gate' || true
grep -q 'left uncommitted changes' "$R/gate-dirty.err" && ! remote_has_task schema && [[ "$(mutations)" == 0 && "$G_BEFORE" == "$(sum)" ]] \
  && ok 'a test that dirties its worktree aborts before any push, PR call or record change' || { cat "$R/gate-dirty.err"; fail 'dirty-after-test gate'; }
rm -f "$(wt producer)/left-behind.txt"

# A test that commits moves HEAD: the new, untested commit must not be pushed.
python3 -I - "$W/domain.json" <<'PY2'
import json, sys
p = sys.argv[1]; d = json.load(open(p))
d['repositories']['items'][1]['test'] = 'sh "$PROBE" producer commit'
json.dump(d, open(p, 'w'), indent=2)
PY2
trust_ws
PRODUCER_HEAD=$(git -C "$(wt producer)" rev-parse HEAD)
GW finish ADO-1234 --apply --json > "$R/gate-commit.out" 2> "$R/gate-commit.err" && fail 'a test that committed passed the gate' || true
grep -q 'changed the worktree' "$R/gate-commit.err" && ! remote_has_task schema && ! remote_has_task producer && [[ "$(mutations)" == 0 && "$G_BEFORE" == "$(sum)" ]] \
  && ok 'a test that commits (moves HEAD) aborts before any push, PR call or record change' || { cat "$R/gate-commit.err"; fail 'commit-during-test gate'; }
git -C "$(wt producer)" reset -q --hard "$PRODUCER_HEAD"

# A test command that changed after the workspace was trusted never runs: a
# teammate who can push domain.json cannot make members run it on finish.
python3 -I - "$W/domain.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p))
d['repositories']['items'][1]['test'] = 'sh "$PROBE" producer untrusted'
json.dump(d, open(p, 'w'), indent=2)
PY
: > "$TESTLOG"
GW finish ADO-1234 --apply --json > "$R/gate-untrusted.out" 2> "$R/gate-untrusted.err" && fail 'an untrusted test command ran' || true
grep -q 'not trusted' "$R/gate-untrusted.err" && grep -q 'shop/producer' "$R/gate-untrusted.err" && grep -q 'producer untrusted' "$R/gate-untrusted.err" && grep -q 'gojo trust --show' "$R/gate-untrusted.err" \
  && [[ ! -s "$TESTLOG" ]] && ! remote_has_task schema && ! remote_has_task producer && [[ "$(mutations)" == 0 && "$G_BEFORE" == "$(sum)" ]] \
  && ok 'a new or changed test command is refused before any test runs, naming it and gojo trust; nothing is pushed, created or recorded' || { cat "$R/gate-untrusted.err"; cat "$TESTLOG"; fail 'untrusted test gate'; }
GW trust --show > "$R/trust-show.log" 2>&1; grep -q 'Repository tests - gojo finish --apply runs' "$R/trust-show.log" && grep -q 'repos/shop/producer: sh "$PROBE" producer untrusted' "$R/trust-show.log" \
  && ok 'gojo trust --show lists the changed test command under Repository tests' || { cat "$R/trust-show.log"; fail 'trust --show test entry'; }
GW trust --show --json > "$R/trust-show.json" 2>/dev/null; node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if (d.status!=="changed"||!d.diff.changed.includes("repo-test:repos/shop/producer")) process.exit(1)' "$R/trust-show.json" \
  && ok 'the trust diff reports the changed test command as repo-test:<path>' || { cat "$R/trust-show.json"; fail 'trust diff entry'; }
GW finish ADO-1234 --apply > "$R/gate-untrusted-tty.err" 2>&1 < /dev/null && fail 'an untrusted test command ran without --json' || true
[[ ! -s "$TESTLOG" ]] && grep -q 'not trusted' "$R/gate-untrusted-tty.err" && ok 'the gate never prompts and also refuses without --json' || { cat "$R/gate-untrusted-tty.err"; fail 'untrusted gate (text mode)'; }

# A declared timeout replaces the 120 s default; a test still running at the limit fails the gate.
python3 -I - "$W/domain.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p))
d['repositories']['items'][0]['test'] = 'sleep 5'
d['repositories']['items'][0]['testTimeoutSeconds'] = 1
json.dump(d, open(p, 'w'), indent=2)
PY
trust_ws
GW finish ADO-1234 --apply --json > "$R/gate-timeout.out" 2> "$R/gate-timeout.err" && fail 'a test past its testTimeoutSeconds passed the gate' || true
grep -q 'timeout after 1 s; raise testTimeoutSeconds in domain.json' "$R/gate-timeout.err" && ! remote_has_task schema && [[ "$(mutations)" == 0 && "$G_BEFORE" == "$(sum)" ]] \
  && ok 'testTimeoutSeconds limits the test; at the limit the gate fails, names the setting and changes nothing' || { cat "$R/gate-timeout.err"; fail 'test timeout'; }
python3 -I - "$W/domain.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p))
d['repositories']['items'][0]['test'] = 'sh "$PROBE" schema'
d['repositories']['items'][0]['testTimeoutSeconds'] = 30
json.dump(d, open(p, 'w'), indent=2)
PY

# =============================================================================
# 2. All declared tests pass, one repository declares none. Then the full
#    multi-repo publish: reviewers, drafts, links, and ready only at the end.
python3 -I - "$W/domain.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); items = d['repositories']['items']
items[0]['reviewers'] = ['alice', ' acme/core ', 'alice', 'bob']
items[1]['test'] = 'sh "$PROBE" producer'
items[1]['reviewers'] = ['carol@example.invalid', 'Dev Team']
items[2].pop('test', None)
json.dump(d, open(p, 'w'), indent=2)
PY
trust_ws
: > "$TESTLOG"
GW finish ADO-1234 --apply --json > "$R/pass.json" 2> "$R/pass.err" || { cat "$R/pass.err"; fail 'apply with passing tests'; }
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$R/pass.json" \
  && ok '--apply --json stdout is a single valid JSON document despite noisy tests' || { cat "$R/pass.json"; fail 'apply JSON'; }
[[ "$(cat "$TESTLOG")" == $'schema pushed=0 creates=0\nproducer pushed=0 creates=0' ]] \
  && ok 'every declared test ran before the first push and the first PR create' || { cat "$TESTLOG"; fail 'tests not all before first mutation'; }
remote_has_task schema && remote_has_task producer && remote_has_task consumer \
  && ok 'after the gate passes every branch is pushed, including the repository without tests' || fail 'pushes after passing gate'
node - "$R/pass.json" <<'JS' && ok 'apply JSON reports per-repo test results, testsRun and testsComplete' || fail 'apply test results JSON'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(p.testsRun, true);
assert.equal(p.testsComplete, false, 'consumer declares no test, so the set is incomplete');
assert.deepEqual(p.tests.map((t) => [t.repo, t.status, t.command]), [
  ['shop/schema', 'passed', 'sh "$PROBE" schema'],
  ['shop/producer', 'passed', 'sh "$PROBE" producer'],
  ['shop/consumer', 'not-run', null],
]);
assert.ok(p.tests.slice(0, 2).every((t) => !Number.isNaN(Date.parse(t.ranAt))));
assert.ok(p.warnings.includes('shop/consumer: tests not run; no test command is declared in domain.json'), p.warnings.join('\n'));
JS
node - "$RECORD" <<'JS' && ok 'the record keeps passed results and marks the missing test not-run, with no raw output' || fail 'recorded test results'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const [s, p, c] = r.repos;
assert.deepEqual([s.finish.test.command, s.finish.test.status], ['sh "$PROBE" schema', 'passed']);
assert.deepEqual([p.finish.test.command, p.finish.test.status], ['sh "$PROBE" producer', 'passed']);
assert.ok(c.finish, 'consumer has a finish checkpoint');
assert.deepEqual(c.finish.test, { command: null, status: 'not-run' }, 'a missing test is recorded as not-run (not declared)');
assert.ok(!JSON.stringify(r).includes('probe stdout noise'), 'raw test output must not be stored');
JS

node - "$FAKE_STATE/calls.jsonl" <<'JS' && ok 'reviewers come from each repository: repeated --reviewer for gh, one multi-value --reviewers for az, none when undeclared' || fail 'reviewer argv'
const assert = require('node:assert/strict');
const calls = require('node:fs').readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
const creates = calls.filter((c) => c.args.includes('create'));
const gh = (repo) => creates.find((c) => c.tool === 'gh' && c.args.includes(repo)).args;
const flagValues = (args, flag) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
assert.deepEqual(flagValues(gh('acme/schema'), '--reviewer'), ['alice', 'acme/core', 'bob'], 'trimmed, deduped, order kept');
assert.deepEqual(flagValues(gh('acme/consumer'), '--reviewer'), []);
const az = creates.find((c) => c.tool === 'az').args;
const at = az.indexOf('--reviewers');
assert.equal(az.filter((a) => a === '--reviewers').length, 1);
assert.deepEqual(az.slice(at + 1, at + 3), ['carol@example.invalid', 'Dev Team']);
assert.ok(at + 3 >= az.length || az[at + 3].startsWith('-'));
assert.ok(!calls.some((c) => c.args.includes('--add-reviewer') || c.args.includes('reviewer')));
JS
node - "$FAKE_STATE/calls.jsonl" "$FAKE_STATE" <<'JS' && ok 'multi-repo PRs are created as drafts and marked ready only after every create and link succeeded' || fail 'multi-repo draft lifecycle'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const calls = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
const kind = (c) => (c.args.includes('create') ? 'create'
  : c.args[1] === 'ready' || (c.args[2] === 'update' && c.args.includes('--draft')) ? 'ready'
  : c.args[1] === 'edit' || (c.args[2] === 'update' && c.args.includes('--description')) ? 'edit' : 'read');
const seq = calls.map(kind).filter((k) => k !== 'read');
const creates = calls.filter((c) => kind(c) === 'create');
assert.equal(creates.length, 3);
assert.ok(creates.every((c) => (c.tool === 'gh' ? c.args.includes('--draft') : c.args[c.args.indexOf('--draft') + 1] === 'true')), 'every create is a draft');
assert.equal(seq.filter((k) => k === 'ready').length, 3, 'all three automatic drafts are readied');
const firstReady = seq.indexOf('ready');
assert.ok(seq.slice(firstReady).every((k) => k === 'ready'), `ready calls come last: ${seq.join(',')}`);
assert.equal(seq.filter((k) => k === 'edit').length >= 3, true, 'every PR got its sibling links');
const gh = JSON.parse(fs.readFileSync(`${process.argv[3]}/gh.json`, 'utf8'));
const az = JSON.parse(fs.readFileSync(`${process.argv[3]}/az.json`, 'utf8'));
assert.ok([...gh.prs, ...az.prs].every((pr) => pr.isDraft === false), 'provider state: none left as draft');
JS
node - "$FAKE_STATE" "$RECORD" <<'JS' && ok 'PR bodies carry native work-item links, per-repo test results and web links to every sibling' || fail 'PR bodies'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
const az = JSON.parse(fs.readFileSync(`${process.argv[2]}/az.json`, 'utf8')).prs;
const schema = gh.find((p) => p.repo === 'acme/schema'), consumer = gh.find((p) => p.repo === 'acme/consumer'), producer = az[0];
const azWeb = `https://dev.azure.com/acme/Shop/_git/producer/pullrequest/${producer.pullRequestId}`;
assert.match(schema.body, /Passed during `gojo finish --apply` before any push in this run: `sh "\$PROBE" schema`/);
assert.match(producer.description, /Passed during `gojo finish --apply` before any push in this run: `sh "\$PROBE" producer`/);
assert.match(consumer.body, /Not run: no test command is declared for this repository in `domain.json`\./);
assert.doesNotMatch(consumer.body, /Passed during/);
assert.match(producer.description, /Work item: AB#1234/);
assert.deepEqual(producer.workItems, ['1234']);
for (const body of [schema.body, consumer.body, producer.description]) {
  assert.ok(body.includes(schema.url) && body.includes(consumer.url), 'GitHub sibling links');
  assert.ok(body.includes(azWeb), `Azure sibling is the web URL, not the REST url:\n${body}`);
  assert.doesNotMatch(body, /_apis\//);
  assert.match(body, /Merge order: shop\/schema -> shop\/producer -> shop\/consumer/);
}
const r = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.ok(r.repos.every((x) => x.finish.draftReason === 'multi-repo' && x.finish.isDraft === false && x.finish.readyAt && x.finish.linkedAt));
JS

# Rerun: nothing to do, so no tests, no provider writes and no record write.
G_SUM=$(sum); G_CALLS=$(mutations); : > "$TESTLOG"
GW finish ADO-1234 --apply --json > "$R/again.json" 2> "$R/again.err" || { cat "$R/again.err"; fail 'no-op apply'; }
[[ ! -s "$TESTLOG" && "$(mutations)" == "$G_CALLS" && "$G_SUM" == "$(sum)" ]] \
  && ok 'a no-op apply runs no tests, makes no provider write and leaves the record unchanged' || { cat "$TESTLOG"; fail 'no-op apply wrote'; }

# Later reviewer changes never touch an existing PR.
python3 -I - "$W/domain.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d['repositories']['items'][0]['reviewers'] = ['mallory']
json.dump(d, open(p, 'w'), indent=2)
PY
python3 -I - "$RECORD" <<'PY'
import json, sys
p = sys.argv[1]; r = json.load(open(p)); r['activity']['resumes'] = 2
json.dump(r, open(p, 'w'), indent=2)
PY
work schema followup
GW finish ADO-1234 --apply --json > "$R/followup.json" 2> "$R/followup.err" || { cat "$R/followup.err"; fail 'follow-up apply'; }
node - "$FAKE_STATE" "$RECORD" <<'JS' && ok 'an ordinary review-fix apply reuses reviewers and counts as a repeated mutating apply' || fail 'reviewer reuse'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
assert.equal(gh.length, 2, 'no duplicate PR');
assert.deepEqual(gh.find((p) => p.repo === 'acme/schema').reviewers, ['alice', 'acme/core', 'bob']);
const calls = fs.readFileSync(`${process.argv[2]}/calls.jsonl`, 'utf8');
assert.ok(!calls.includes('mallory'));
const record = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.equal(record.activity.applyAttempts, 2, 'the intervening no-op apply was not counted');
assert.equal(record.activity.repeatApplies, 3, 'two legacy repeats plus this ordinary review fix are preserved');
assert.equal(record.activity.resumes, 2, 'the legacy counter remains for older readers');
JS

# Text mode must not claim tests were not run after they passed.
work schema textmode
GW finish ADO-1234 --apply > "$R/text.log" 2>&1 || { cat "$R/text.log"; fail 'text-mode apply'; }
! grep -q 'tests: not run; run them before merging' "$R/text.log" && grep -Eq 'shop/schema.*passed|passed.*shop/schema' "$R/text.log" \
  && ok 'text-mode apply reports the tests that passed instead of "tests: not run"' || { cat "$R/text.log"; fail 'text-mode apply test summary'; }

# --draft on a task whose PRs are already ready never demotes them.
work schema nodemote
GW finish ADO-1234 --apply --draft --json > "$R/nodemote.json" 2> "$R/nodemote.err" || { cat "$R/nodemote.err"; fail 'apply --draft on ready PRs'; }
node - "$FAKE_STATE" <<'JS' && ok '--draft never demotes an already-ready PR back to draft' || fail 'draft demotion'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const calls = fs.readFileSync(`${process.argv[2]}/calls.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
assert.ok(!calls.some((c) => c.args.includes('--undo')));
assert.ok(!calls.some((c) => c.args[2] === 'update' && c.args[c.args.indexOf('--draft') + 1] === 'true'));
for (const t of ['gh', 'az']) assert.ok(JSON.parse(fs.readFileSync(`${process.argv[2]}/${t}.json`, 'utf8')).prs.every((pr) => pr.isDraft === false));
JS

# =============================================================================
# 3. Resume: the second create fails. The first PR stays a draft; the rerun
#    reuses it, creates the missing sibling, links both, then readies both.
new_ws resume ADO-2000 "{\"schema\":{\"host\":\"github\",\"test\":\"$P schema\"},\"producer\":{\"host\":\"azure\",\"test\":\"$P producer\"}}"
work schema resume; work producer resume
FAKE_FAIL=az:create GW finish ADO-2000 --apply --json > "$R/resume-1.out" 2> "$R/resume-1.err" && fail 'apply with a failing az create exited 0' || true
node - "$FAKE_STATE" "$RECORD" <<'JS' && ok 'a failed sibling create leaves the first PR a checkpointed draft and makes no ready call' || fail 'partial create'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
assert.equal(gh.length, 1); assert.equal(gh[0].isDraft, true);
const calls = fs.readFileSync(`${process.argv[2]}/calls.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
assert.ok(!calls.some((c) => c.args[1] === 'ready' || (c.args[2] === 'update' && c.args.includes('--draft'))));
const r = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.equal(r.repos[0].pr.number, gh[0].number);
assert.equal(r.repos[0].finish.draftReason, 'multi-repo');
assert.ok(r.repos[0].finish.pushedAt && r.repos[0].finish.prCreatedAt);
assert.ok(!r.repos[1].pr);
JS
: > "$TESTLOG"
GW finish ADO-2000 --apply --json > "$R/resume-2.json" 2> "$R/resume-2.err" || { cat "$R/resume-2.err"; fail 'resume apply'; }
node - "$FAKE_STATE" "$RECORD" <<'JS' && ok 'the rerun reuses the draft, creates only the missing sibling, links both, then readies both' || fail 'resume ready'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
const az = JSON.parse(fs.readFileSync(`${process.argv[2]}/az.json`, 'utf8')).prs;
assert.equal(gh.length, 1, 'no duplicate GitHub PR'); assert.equal(az.length, 1);
assert.equal(gh[0].isDraft, false); assert.equal(az[0].isDraft, false);
assert.ok(gh[0].body.includes(`_git/producer/pullrequest/${az[0].pullRequestId}`), 'reused PR now links the new sibling');
assert.ok(az[0].description.includes(gh[0].url));
const r = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.ok(r.repos.every((x) => x.finish.readyAt && x.finish.isDraft === false && x.finish.draftReason === 'multi-repo'));
JS
[[ "$(cut -d' ' -f1 "$TESTLOG" | paste -sd, -)" == schema,producer ]] \
  && ok 'the resumed apply re-runs every declared test before mutating again' || { cat "$TESTLOG"; fail 'resume tests'; }

# =============================================================================
# 4. A failed link edit keeps automatic drafts draft; the rerun links then readies.
new_ws link ADO-3000 "{\"schema\":{\"host\":\"github\"},\"producer\":{\"host\":\"azure\"}}"
work schema link; work producer link
FAKE_FAIL=az:update-description GW finish ADO-3000 --apply --json > "$R/link-1.json" 2> "$R/link-1.err"
node - "$FAKE_STATE" "$R/link-1.json" <<'JS' && ok 'when a sibling link edit fails, both PRs stay drafts and the failure is reported' || { cat "$R/link-1.err"; fail 'link failure drafts'; }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
const az = JSON.parse(fs.readFileSync(`${process.argv[2]}/az.json`, 'utf8')).prs;
assert.equal(gh[0].isDraft, true); assert.equal(az[0].isDraft, true);
const calls = fs.readFileSync(`${process.argv[2]}/calls.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
assert.ok(!calls.some((c) => c.args[1] === 'ready' || (c.args[2] === 'update' && c.args.includes('--draft'))));
const out = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.match(out.warnings.join('\n'), /shop\/producer: PR \d+ exists but its managed sections could not be updated/);
assert.equal(out.testsComplete, false);
JS
cp "$FAKE_STATE/calls.jsonl" "$R/link-before-retry.calls"
GW finish ADO-3000 --apply --json > "$R/link-2.json" 2> "$R/link-2.err" || { cat "$R/link-2.err"; fail 'link retry'; }
node - "$FAKE_STATE" "$R/link-before-retry.calls" <<'JS' && ok 'ADO existing-PR retry updates its managed body and readies it with org-only show/update calls' || fail 'link retry ready'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
const az = JSON.parse(fs.readFileSync(`${process.argv[2]}/az.json`, 'utf8')).prs;
assert.equal(gh.length + az.length, 2);
assert.equal(gh[0].isDraft, false); assert.equal(az[0].isDraft, false);
assert.ok(az[0].description.includes(gh[0].url));
const before = fs.readFileSync(process.argv[3], 'utf8').trim().split('\n').filter(Boolean).length;
const retry = fs.readFileSync(`${process.argv[2]}/calls.jsonl`, 'utf8').trim().split('\n').filter(Boolean).slice(before).map(JSON.parse)
  .filter((c) => c.tool === 'az' && ['repos pr show', 'repos pr update'].includes(c.args.slice(0, 3).join(' ')));
assert.ok(retry.some((c) => c.args[2] === 'show'), 'the existing ADO PR was read');
assert.ok(retry.some((c) => c.args[2] === 'update' && c.args.includes('--description')), 'the managed ADO body was updated');
assert.ok(retry.some((c) => c.args[2] === 'update' && c.args.includes('--draft') && c.args.includes('false')), 'the automatic ADO draft was readied');
for (const call of retry) {
  assert.ok(['show', 'update'].includes(call.args[2]));
  assert.ok(call.args.includes('--id'), 'missing --id');
  assert.ok(call.args.includes('--org'), 'missing mandatory --org');
  assert.ok(!call.args.includes('--project'), `--project is invalid on ${call.args[2]}`);
}
JS

# =============================================================================
# 5. --draft: drafts are requested, never readied, not even by a later plain apply.
new_ws draft ADO-4000 "{\"schema\":{\"host\":\"github\"},\"producer\":{\"host\":\"azure\"}}"
work schema draft; work producer draft
GW finish ADO-4000 --apply --draft --json > "$R/draft-1.json" 2> "$R/draft-1.err" || { cat "$R/draft-1.err"; fail 'apply --draft'; }
ready_calls() { calls | node -e 'const l=require("fs").readFileSync(0,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);console.log(l.filter(c=>c.args[1]==="ready"||(c.args[2]==="update"&&c.args.includes("--draft"))).length)'; }
node - "$FAKE_STATE" "$RECORD" <<'JS' && [[ "$(ready_calls)" == 0 ]] && ok '--draft creates every PR as a draft, links them and makes no ready call' || fail '--draft'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
const az = JSON.parse(fs.readFileSync(`${process.argv[2]}/az.json`, 'utf8')).prs;
assert.equal(gh[0].isDraft, true); assert.equal(az[0].isDraft, true);
assert.ok(az[0].description.includes(gh[0].url) && gh[0].body.includes(`pullrequest/${az[0].pullRequestId}`));
const r = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.ok(r.repos.every((x) => x.finish.draftReason === 'requested' && x.finish.isDraft === true && !x.finish.readyAt));
JS
work schema draft-more
GW finish ADO-4000 --apply --json > "$R/draft-2.json" 2> "$R/draft-2.err" || { cat "$R/draft-2.err"; fail 'plain apply after --draft'; }
[[ "$(ready_calls)" == 0 ]] && node -e '
const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(s.prs[0].isDraft===true?0:1)' "$FAKE_STATE/gh.json" \
  && ok 'explicitly requested drafts are never auto-readied by a later apply without --draft' || fail 'requested draft auto-readied'

# =============================================================================
# 6. Single repository: ready by default, a draft only with --draft.
new_ws single ADO-5000 "{\"schema\":{\"host\":\"github\",\"reviewers\":[\"alice\"]}}"
work schema single
GW finish ADO-5000 --apply --json > "$R/single.json" 2> "$R/single.err" || { cat "$R/single.err"; fail 'single apply'; }
node - "$FAKE_STATE" <<'JS' && [[ "$(ready_calls)" == 0 ]] && ok 'a single-repository PR is created ready (no --draft, no ready call)' || fail 'single default'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const calls = fs.readFileSync(`${process.argv[2]}/calls.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
const create = calls.find((c) => c.args[1] === 'create').args;
assert.ok(!create.includes('--draft'));
assert.deepEqual(create.slice(create.indexOf('--reviewer'), create.indexOf('--reviewer') + 2), ['--reviewer', 'alice']);
assert.equal(JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs[0].isDraft, false);
JS
new_ws single-draft ADO-5001 "{\"schema\":{\"host\":\"github\"}}"
work schema single
GW finish ADO-5001 --apply --draft --json > "$R/single-draft.json" 2> "$R/single-draft.err" || { cat "$R/single-draft.err"; fail 'single --draft'; }
node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(s.prs[0].isDraft===true?0:1)' "$FAKE_STATE/gh.json" \
  && [[ "$(ready_calls)" == 0 ]] && ok 'a single-repository PR with --draft stays a draft' || fail 'single --draft'

# =============================================================================
# 6b. A reused draft gojo did not create (no draftReason) is never readied,
#     while gojo's own automatic draft sibling still is.
new_ws unknown ADO-6000 "{\"schema\":{\"host\":\"github\"},\"producer\":{\"host\":\"azure\"}}"
work schema unknown; work producer unknown
git -C "$(wt schema)" push -qu origin "$TASK" 2>/dev/null || fail 'manual push'
node - "$FAKE_STATE" "$(git -C "$(wt schema)" rev-parse HEAD)" "$TASK" <<'JS' || fail 'seed human draft'
const fs = require('node:fs');
const [dir, head, branch] = process.argv.slice(2);
fs.writeFileSync(`${dir}/gh.json`, JSON.stringify({ next: 101, clock: 1, prs: [{ repo: 'acme/schema', number: 90,
  url: 'https://github.com/acme/schema/pull/90', state: 'OPEN', headRefName: branch, baseRefName: 'main', headRefOid: head,
  title: 'human draft', body: 'Opened by a human.', isDraft: true, reviewers: ['zed'], createdAt: '2026-03-01T09:00:00Z' }] }));
JS
GW finish ADO-6000 --apply --json > "$R/unknown.json" 2> "$R/unknown.err" || { cat "$R/unknown.err"; fail 'apply with human draft'; }
node - "$FAKE_STATE" "$RECORD" "$R/unknown.json" <<'JS' && ok 'unknown-origin draft warns and stays manual while the known automatic sibling readies' || fail 'unknown draft provenance'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
const az = JSON.parse(fs.readFileSync(`${process.argv[2]}/az.json`, 'utf8')).prs;
assert.equal(gh.length, 1, 'the human PR is reused, not duplicated');
assert.equal(gh[0].isDraft, true);
assert.ok(gh[0].body.startsWith('Opened by a human.'));
assert.ok(gh[0].body.includes(`pullrequest/${az[0].pullRequestId}`), 'the reused PR still gains its sibling link');
assert.deepEqual(gh[0].reviewers, ['zed']);
assert.equal(az[0].isDraft, false);
const calls = fs.readFileSync(`${process.argv[2]}/calls.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
assert.ok(!calls.some((c) => c.args[1] === 'ready' && c.args.includes(gh[0].url)));
const record = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.equal(record.repos[0].finish.draftReason, undefined);
assert.equal(record.repos[0].finish.readyAt, undefined);
assert.equal(record.repos[1].finish.draftReason, 'multi-repo');
assert.ok(record.repos[1].finish.readyAt);
const out = JSON.parse(fs.readFileSync(process.argv[4], 'utf8'));
assert.match(out.warnings.join('\n'), /shop\/schema: PR 90 remains a draft because its origin is unknown; review it and mark it ready manually/);
JS
UNKNOWN_SUM=$(sum); UNKNOWN_CALLS=$(mutations)
GW finish ADO-6000 --apply --json > "$R/unknown-again.json" 2> "$R/unknown-again.err" || { cat "$R/unknown-again.err"; fail 'unknown-origin no-op rerun'; }
[[ "$UNKNOWN_SUM" == "$(sum)" && "$UNKNOWN_CALLS" == "$(mutations)" ]]   && node - "$R/unknown-again.json" "$FAKE_STATE/gh.json" <<'JS' && ok 'the unknown-origin no-op rerun repeats the manual-ready warning without writes or auto-ready' || fail 'unknown-origin no-op warning'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const out = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.match(out.warnings.join('\n'), /origin is unknown; review it and mark it ready manually/);
assert.equal(JSON.parse(fs.readFileSync(process.argv[3], 'utf8')).prs[0].isDraft, true);
JS

# 6c. A sibling that was merged and cleaned up counts as present for readiness.
new_ws cleaned ADO-7000 "{\"schema\":{\"host\":\"github\"},\"producer\":{\"host\":\"azure\"}}"
work schema cleaned; work producer cleaned
FAKE_FAIL=az:create GW finish ADO-7000 --apply --json > "$R/cleaned-1.out" 2> "$R/cleaned-1.err" && fail 'apply with failing az create exited 0' || true
node - "$FAKE_STATE" <<'JS' || fail 'merge schema PR in fake'
const fs = require('node:fs'); const f = `${process.argv[2]}/gh.json`;
const s = JSON.parse(fs.readFileSync(f, 'utf8')); s.prs[0].state = 'MERGED'; fs.writeFileSync(f, JSON.stringify(s));
JS
GW finish ADO-7000 --cleanup --json > "$R/cleaned-cleanup.json" 2> "$R/cleaned-cleanup.err" || true
[[ ! -e "$(wt schema)" ]] || { cat "$R/cleaned-cleanup.json" "$R/cleaned-cleanup.err"; fail 'schema was not cleaned up'; }
: > "$TESTLOG"
GW finish ADO-7000 --apply --json > "$R/cleaned-2.json" 2> "$R/cleaned-2.err" || { cat "$R/cleaned-2.err"; fail 'apply after sibling cleanup'; }
node - "$FAKE_STATE" "$R/cleaned-2.json" <<'JS' && ok 'a cleaned sibling satisfies readiness: the remaining automatic draft is created, linked and readied' || fail 'cleaned sibling readiness'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const az = JSON.parse(fs.readFileSync(`${process.argv[2]}/az.json`, 'utf8')).prs;
assert.equal(az.length, 1); assert.equal(az[0].isDraft, false);
const out = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.ok(!out.tests.some((t) => t.repo === 'shop/schema' && t.status === 'passed'), 'the cleaned repository is not tested');
JS

# 6d. A sibling with nothing to ship (no commits, no PR) does not hold back
#     readiness: the two automatic drafts are linked and readied in one run.
THREE='{"schema":{"host":"github"},"producer":{"host":"azure"},"consumer":{"host":"github"}}'
new_ws nowork ADO-8000 "$THREE"
work schema nowork; work producer nowork
GW finish ADO-8000 --apply --json > "$R/nowork.json" 2> "$R/nowork.err" || { cat "$R/nowork.err"; fail 'apply with a no-work sibling'; }
node - "$FAKE_STATE" <<'JS' && ! remote_has_task consumer && ok 'a nothing-to-ship sibling counts as satisfied: two drafts created, linked and readied; none for it' || fail 'no-work sibling readiness'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
const az = JSON.parse(fs.readFileSync(`${process.argv[2]}/az.json`, 'utf8')).prs;
assert.deepEqual(gh.map((p) => p.repo), ['acme/schema'], 'no PR for the no-work repository');
assert.equal(az.length, 1);
assert.equal(gh[0].isDraft, false); assert.equal(az[0].isDraft, false);
const calls = fs.readFileSync(`${process.argv[2]}/calls.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
const creates = calls.filter((c) => c.args.includes('create'));
assert.equal(creates.length, 2);
assert.ok(creates.every((c) => (c.tool === 'gh' ? c.args.includes('--draft') : c.args[c.args.indexOf('--draft') + 1] === 'true')), 'both start as drafts');
for (const body of [gh[0].body, az[0].description]) {
  assert.doesNotMatch(body, /^- shop\/consumer:/m, 'no sibling line for the repository without a PR');
  assert.ok(body.includes(gh[0].url) && body.includes(`pullrequest/${az[0].pullRequestId}`));
}
JS

# Negative control: the no-work sibling's newest PR is closed at its HEAD, so
# it is not satisfied and the automatic drafts stay drafts.
new_ws closedsib ADO-8001 "$THREE"
work schema closedsib; work producer closedsib
git -C "$(wt consumer)" push -qu origin "$TASK" 2>/dev/null || fail 'push consumer branch'
node - "$FAKE_STATE" "$(git -C "$(wt consumer)" rev-parse HEAD)" "$TASK" <<'JS' || fail 'seed closed consumer PR'
const fs = require('node:fs');
const [dir, head, branch] = process.argv.slice(2);
fs.writeFileSync(`${dir}/gh.json`, JSON.stringify({ next: 101, clock: 1, prs: [{ repo: 'acme/consumer', number: 95,
  url: 'https://github.com/acme/consumer/pull/95', state: 'CLOSED', headRefName: branch, baseRefName: 'main', headRefOid: head,
  title: 'closed', body: 'Closed by a human.', isDraft: false, reviewers: [], createdAt: '2026-03-01T09:00:00Z' }] }));
JS
GW finish ADO-8001 --apply --json > "$R/closedsib.json" 2> "$R/closedsib.err" || { cat "$R/closedsib.err"; fail 'apply with closed sibling'; }
node - "$FAKE_STATE" "$R/closedsib.json" <<'JS' && ok 'a sibling whose newest PR is closed at HEAD does not count: drafts stay drafts with no ready call' || fail 'closed sibling negative control'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gh = JSON.parse(fs.readFileSync(`${process.argv[2]}/gh.json`, 'utf8')).prs;
const az = JSON.parse(fs.readFileSync(`${process.argv[2]}/az.json`, 'utf8')).prs;
const schema = gh.find((p) => p.repo === 'acme/schema');
assert.equal(schema.isDraft, true); assert.equal(az[0].isDraft, true);
assert.equal(gh.find((p) => p.repo === 'acme/consumer').state, 'CLOSED', 'the closed PR is never reopened');
assert.equal(gh.length, 2, 'no new PR for the consumer');
const calls = fs.readFileSync(`${process.argv[2]}/calls.jsonl`, 'utf8').trim().split('\n').map(JSON.parse);
assert.ok(!calls.some((c) => c.args[1] === 'ready' || (c.args[2] === 'update' && c.args.includes('--draft') && c.args[c.args.indexOf('--draft') + 1] === 'false')));
const out = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.match(out.warnings.join('\n'), /remains a draft/);
JS

# =============================================================================
# 7. Flags and declarations fail closed.
GW finish "$TASK" --draft > "$R/draft-dry.log" 2>&1 && fail '--draft without --apply accepted' || true
grep -q -- '--draft is only valid with gojo finish --apply' "$R/draft-dry.log" && ok '--draft is refused without --apply' || { cat "$R/draft-dry.log"; fail 'draft refusal'; }
for flag in --tested --reviewer; do
  GW finish "$TASK" --apply "$flag" x > "$R/flag.log" 2>&1 && fail "$flag accepted" || true
  grep -q "unknown option: $flag" "$R/flag.log" || { cat "$R/flag.log"; fail "$flag not refused"; }
done
ok 'there are no --tested or --reviewer flags; tests and reviewers come only from domain.json'
work producer pending-after-bad-reviewer
remote_tip() { git --git-dir="$R/$(basename "$W")-$1.git" rev-parse --verify --quiet "refs/heads/$TASK" || echo none; }
BAD_CALLS=$(mutations); BAD_SUM=$(sum); BAD_TIP=$(remote_tip producer); : > "$TESTLOG"
for bad in '"-oops"' '"two\nlines"' '" "'; do
  python3 -I - "$W/domain.json" "$bad" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d['repositories']['items'][0]['reviewers'] = [json.loads(sys.argv[2])]
json.dump(d, open(p, 'w'), indent=2)
PY
  GW finish "$TASK" --apply --json > "$R/bad-reviewer.log" 2>&1 && fail "invalid reviewer accepted: $bad" || true
  grep -q 'reviewers must be non-empty handles' "$R/bad-reviewer.log" && grep -q 'repos/shop/schema' "$R/bad-reviewer.log" \
    || { cat "$R/bad-reviewer.log"; fail "reviewer validation: $bad"; }
done
[[ ! -s "$TESTLOG" && "$(mutations)" == "$BAD_CALLS" && "$BAD_SUM" == "$(sum)" && "$BAD_TIP" == "$(remote_tip producer)" ]] \
  || { cat "$TESTLOG"; fail 'bad reviewer reached tests, a push or a provider call'; }
ok 'an invalid reviewer (leading dash, newline, blank) rejects --apply, naming the repository, before any test, push, PR call or record write'
python3 -I - "$W/domain.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); i = d['repositories']['items'][0]; i.pop('reviewers'); i['test'] = ['npm', 'test']
json.dump(d, open(p, 'w'), indent=2)
PY
GW finish "$TASK" --json > "$R/bad-test.log" 2>&1 && fail 'array test command accepted' || true
grep -q 'does not match domain.schema.json' "$R/bad-test.log" && ok 'test must be one command string, not an array' || { cat "$R/bad-test.log"; fail 'test type validation'; }
for bad in 0 86401 1.5 '"60"'; do
  python3 -I - "$W/domain.json" "$bad" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); i = d['repositories']['items'][0]; i['test'] = 'true'; i['testTimeoutSeconds'] = json.loads(sys.argv[2])
json.dump(d, open(p, 'w'), indent=2)
PY
  GW finish "$TASK" --json > "$R/bad-timeout.log" 2>&1 && fail "testTimeoutSeconds $bad accepted" || true
  grep -Eq 'does not match domain.schema.json|testTimeoutSeconds must be a whole number' "$R/bad-timeout.log" || { cat "$R/bad-timeout.log"; fail "testTimeoutSeconds validation: $bad"; }
done
ok 'testTimeoutSeconds must be a whole number of seconds from 1 to 86400'

[[ $failed == 0 ]] || { echo "FAIL: $failed failing, $pass passing finish-apply-gates tests" >&2; exit 1; }
echo "PASS: $pass finish-apply-gates tests"
