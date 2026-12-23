#!/bin/bash
# Tests for src/superproject.mjs (gojo publish). Everything runs in a temp dir
# against local bare repositories; no network, no real pushes, isolated HOME.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # normalize TMPDIR trailing slash
trap '{ r_ok && rm -rf "$R"; }' EXIT
mkdir -p "$R/home"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME
export GOJO_TEST_ROOT="$R"

node --input-type=module <<'JSEOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const {
  planSuperproject, applySuperproject, formatPlan,
  assertCleanRemoteUrl, normalizeRemoteUrl,
} = await import(path.join(process.env.SOURCE, 'src', 'superproject.mjs'));

const R = process.env.GOJO_TEST_ROOT;
let pass = 0;
const ok = (name) => { pass += 1; console.log(`ok ${pass} - ${name}`); };
const fail = (name, error) => { console.log(`not ok - ${name}`); console.error(error?.stack || error || ''); process.exit(1); };
const test = (name, fn) => { try { fn(); ok(name); } catch (e) { fail(name, e); } };

const git = (cwd, args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const maybeGit = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
let n = 0;
const dir = (label) => { const d = path.join(R, `${String(++n).padStart(2, '0')}-${label}`); fs.mkdirSync(d, { recursive: true }); return d; };

// A seed repository with one commit, plus its bare "remote".
function seedRepo(label) {
  const seed = dir(`${label}-seed`);
  git(seed, ['init', '-qb', 'main', '.']);
  fs.writeFileSync(path.join(seed, 'README.md'), `${label}\n`);
  git(seed, ['add', '.']);
  git(seed, ['commit', '-qm', 'initial']);
  const bare = `${dir(`${label}-remote`)}.git`;
  git(R, ['clone', '-q', '--bare', seed, bare]);
  return { seed, bare, head: git(seed, ['rev-parse', 'HEAD']) };
}

// A hand-built workspace: domain.json, lock, docs asset, declared repositories.
function workspace(label, { repos = [], lock = true, teamName = null, cloned = [] } = {}) {
  const ws = dir(label);
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'docs', 'guide.md'), '# guide\n');
  const domain = {
    schemaVersion: 1, profile: 'base',
    repositories: { root: 'repos', wiki: [], items: repos.map((r) => ({ path: r.path, repo: r.url, ref: 'main' })), submodules: true },
    context: { source: 'docs' },
  };
  if (teamName) domain.teamName = teamName;
  fs.writeFileSync(path.join(ws, 'domain.json'), `${JSON.stringify(domain, null, 2)}\n`);
  if (lock) {
    const repositories = {};
    for (const r of repos) if (r.commit) repositories[r.path] = { commit: r.commit, requestedRef: 'main' };
    fs.writeFileSync(path.join(ws, 'domain.lock.json'), `${JSON.stringify({ schemaVersion: 1, repositories }, null, 2)}\n`);
  }
  for (const r of cloned) git(ws, ['clone', '-q', r.url, path.join(ws, r.path)]);
  return ws;
}
const baseOptions = (ws, repos, extra = {}) => ({
  ws,
  declared: repos.map((r) => ({ path: r.path, repo: r.url, ref: r.ref || 'main' })),
  repositoriesRoot: 'repos',
  lock: fs.existsSync(path.join(ws, 'domain.lock.json'))
    ? JSON.parse(fs.readFileSync(path.join(ws, 'domain.lock.json'), 'utf8')) : null,
  assetPaths: ['docs'],
  submodulesMode: true,
  teamName: null, branchTarget: null,
  origin: path.join(R, 'origin.git'),
  forceOrigin: false, skipUncloned: false, resolveRemote: false,
  ...extra,
});

test('normalizeRemoteUrl treats scp-like and ssh URLs as equal', () => {
  assert.equal(normalizeRemoteUrl('git@example.invalid:org/repo.git'), normalizeRemoteUrl('ssh://git@example.invalid/org/repo'));
  assert.equal(normalizeRemoteUrl('https://EXAMPLE.invalid/org/repo.git/'), normalizeRemoteUrl('https://example.invalid/org/repo'));
});
test('assertCleanRemoteUrl refuses HTTP credentials and query tokens', () => {
  assert.throws(() => assertCleanRemoteUrl('https://user:secret@example.invalid/org/repo.git'), /password/);
  assert.throws(() => assertCleanRemoteUrl('https://token123@example.invalid/org/repo.git'), /credentials/);
  assert.throws(() => assertCleanRemoteUrl('https://example.invalid/org/repo.git?access_token=abc'), /query parameter/);
});
test('assertCleanRemoteUrl accepts ssh and local bare paths', () => {
  assert.equal(assertCleanRemoteUrl('git@example.invalid:org/repo.git'), 'git@example.invalid:org/repo.git');
  assert.equal(assertCleanRemoteUrl(path.join(R, 'some.git')), path.join(R, 'some.git'));
});

const a = seedRepo('a');
const b = seedRepo('b');
const declared = [
  { path: 'repos/group/a', url: a.bare, commit: a.head },
  { path: 'repos/group/b', url: b.bare, commit: b.head },
];

test('dry run plans without writing anything (no git init, no .gitmodules)', () => {
  const ws = workspace('dry', { repos: declared, cloned: [declared[0]] });
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.equal(plan.init, true);
  assert.equal(plan.repos.length, 2);
  assert.equal(plan.repos.find((r) => r.path.endsWith('/b')).source, 'lock');
  assert.ok(plan.files.includes('domain.json'));
  assert.ok(plan.files.includes('domain.lock.json'));
  assert.ok(plan.files.includes('docs/guide.md'));
  assert.ok(plan.files.includes('.gitmodules'));
  assert.equal(fs.existsSync(path.join(ws, '.git')), false);
  assert.equal(fs.existsSync(path.join(ws, '.gitmodules')), false);
  assert.match(formatPlan(plan), /Dry run/);
});
test('uncloned repository with a lock entry pins the lock commit', () => {
  const ws = workspace('lockpin', { repos: declared });
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.deepEqual(plan.repos.map((r) => r.commit).sort(), [a.head, b.head].sort());
  assert.ok(plan.repos.every((r) => r.source === 'lock'));
});
test('missing domain.lock.json blocks with the sync hint', () => {
  const ws = workspace('nolock', { repos: declared, lock: false });
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('run gojo sync --update-lock first')));
});
test('cloned HEAD differing from the lock is blocking', () => {
  const ws = workspace('drift', { repos: declared, cloned: [declared[0]] });
  const repo = path.join(ws, 'repos/group/a');
  fs.writeFileSync(path.join(repo, 'extra.txt'), 'extra\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'extra']);
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('differs from domain.lock.json')));
});
test('uncloned repository without a lock entry blocks by default', () => {
  const repos = [{ path: 'repos/group/a', url: a.bare, commit: null }];
  const ws = workspace('uncloned', { repos });
  const plan = planSuperproject(baseOptions(ws, repos));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('--skip-uncloned')));
});
test('--skip-uncloned drops that repository from the plan', () => {
  const repos = [{ path: 'repos/group/a', url: a.bare, commit: null }];
  const ws = workspace('skip', { repos });
  const plan = planSuperproject(baseOptions(ws, repos, { skipUncloned: true }));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.equal(plan.repos.length, 0);
});
test('--resolve-remote resolves the commit from a local bare remote', () => {
  const repos = [{ path: 'repos/group/a', url: a.bare, commit: null }];
  const ws = workspace('resolve', { repos });
  const plan = planSuperproject(baseOptions(ws, repos, { resolveRemote: true }));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.equal(plan.repos[0].commit, a.head);
  assert.equal(plan.repos[0].source, 'remote');
});
test('denylist excludes .env from assets without blocking', () => {
  const ws = workspace('deny', { repos: declared });
  fs.writeFileSync(path.join(ws, 'docs', '.env'), 'TOKEN=abc\n');
  fs.writeFileSync(path.join(ws, 'docs', 'id_rsa'), 'not-a-real-key\n');
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.ok(!plan.files.some((f) => f.endsWith('.env')));
  assert.ok(!plan.files.some((f) => f.endsWith('id_rsa')));
  assert.ok(plan.warnings.some((w) => w.includes('.env')));
});
test('secret content blocks the plan and is masked in the report', () => {
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz012345';
  const ws = workspace('secret', { repos: declared });
  fs.writeFileSync(path.join(ws, 'docs', 'leak.md'), `token: ${secret}\n`);
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  const report = `${plan.blocking.join('\n')}\n${formatPlan(plan)}`;
  assert.ok(plan.blocking.some((l) => l.includes('secret scan')));
  assert.ok(!report.includes(secret), 'full secret leaked into output');
});
test('symlinks and oversized files are blocking', () => {
  const ws = workspace('links', { repos: declared });
  fs.symlinkSync('guide.md', path.join(ws, 'docs', 'alias.md'));
  fs.writeFileSync(path.join(ws, 'docs', 'big.bin'), Buffer.alloc(11 * 1024 * 1024));
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('symlinks are not published')));
  assert.ok(plan.blocking.some((l) => l.includes('10 MiB')));
});
test('legacy .gojo/mcp/catalog.json is part of the publish set', () => {
  const ws = workspace('legacy', { repos: declared });
  fs.mkdirSync(path.join(ws, '.gojo', 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.gojo', 'mcp', 'catalog.json'), '{"servers":{}}\n');
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.ok(plan.files.includes('.gojo/mcp/catalog.json'));
});
test('detached HEAD is refused', () => {
  const ws = workspace('detached', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  fs.writeFileSync(path.join(ws, 'note.txt'), 'x\n');
  git(ws, ['add', 'note.txt']); git(ws, ['commit', '-qm', 'x']);
  git(ws, ['checkout', '-q', '--detach', 'HEAD']);
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('detached HEAD')));
});
test('--branch changes only the remote target refspec', () => {
  const ws = workspace('branch', { repos: declared, teamName: 'team-x' });
  const plan = planSuperproject(baseOptions(ws, declared, { teamName: 'team-x', branchTarget: 'release' }));
  assert.equal(plan.refspec, 'HEAD:refs/heads/release');
  assert.equal(plan.startBranch, 'team-x');
  applySuperproject(ws, plan, { push: false });
  assert.equal(git(ws, ['symbolic-ref', '--short', 'HEAD']), 'team-x');
});
test('apply initialises on main when no teamName is set', () => {
  const ws = workspace('apply', { repos: declared, cloned: [declared[0]] });
  const plan = planSuperproject(baseOptions(ws, declared));
  const result = applySuperproject(ws, plan, { push: false });
  assert.equal(git(ws, ['symbolic-ref', '--short', 'HEAD']), 'main');
  assert.equal(result.pushed, false);
  assert.equal(git(ws, ['rev-parse', 'HEAD']), result.commit);
  assert.equal(git(ws, ['remote', 'get-url', 'origin']), plan.origin.url);
  const treeA = git(ws, ['ls-tree', 'HEAD', 'repos/group/a']);
  assert.match(treeA, /^160000 commit /);
  assert.ok(treeA.includes(a.head));
  const treeB = git(ws, ['ls-tree', 'HEAD', 'repos/group/b']);
  assert.ok(treeB.includes(b.head), 'uncloned repo is pinned from the lock');
  const modules = fs.readFileSync(path.join(ws, '.gitmodules'), 'utf8');
  assert.ok(modules.includes(`url = ${a.bare}`));
  assert.ok(modules.includes('path = repos/group/b'));
  assert.ok(fs.readFileSync(path.join(ws, '.gitignore'), 'utf8').includes('/repos/group/a/'));
  assert.match(git(ws, ['log', '-1', '--pretty=%s']), /gojo publish: 2 repositories/);
});
test('apply with push publishes HEAD to a local bare origin, no tags', () => {
  const origin = `${dir('push-origin')}.git`;
  git(R, ['init', '-q', '--bare', origin]);
  const ws = workspace('push', { repos: declared });
  const plan = planSuperproject(baseOptions(ws, declared, { origin, branchTarget: 'publish-target' }));
  const result = applySuperproject(ws, plan, { push: true, message: 'custom message' });
  assert.equal(result.pushed, true);
  assert.equal(git(origin, ['rev-parse', 'refs/heads/publish-target']), result.commit);
  assert.equal(git(ws, ['log', '-1', '--pretty=%s']), 'custom message');
  assert.equal(maybeGit(origin, ['tag', '--list']).stdout.trim(), '');
  assert.equal(git(ws, ['symbolic-ref', '--short', 'HEAD']), 'main', 'local branch unchanged');
});
test('a different existing origin blocks unless --force-origin', () => {
  const ws = workspace('origin', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  git(ws, ['remote', 'add', 'origin', a.bare]);
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('--force-origin')));
  const same = planSuperproject(baseOptions(ws, declared, { origin: a.bare }));
  assert.equal(same.origin.action, 'keep');
  assert.equal(same.ok, true, same.blocking.join('\n'));
  const forced = planSuperproject(baseOptions(ws, declared, { forceOrigin: true }));
  assert.equal(forced.origin.action, 'replace');
  applySuperproject(ws, forced, { push: false });
  assert.equal(git(ws, ['remote', 'get-url', 'origin']), forced.origin.url);
});
test('insteadOf rewrites do not block publish: the stored clone origin is compared', () => {
  fs.writeFileSync(path.join(R, 'home', '.gitconfig'), `[url "file://${R}/"]\n\tinsteadOf = https://git.example.invalid/\n`);
  const s = seedRepo('insteadof');
  const httpsUrl = `https://git.example.invalid/${path.basename(s.bare)}`;
  const repos = [{ path: 'repos/group/s', url: httpsUrl, commit: s.head }];
  const ws = workspace('insteadof', { repos, cloned: [{ url: httpsUrl, path: 'repos/group/s' }] });
  assert.equal(git(path.join(ws, 'repos/group/s'), ['config', '--local', '--get', 'remote.origin.url']), httpsUrl, 'clone stores the URL as typed');
  assert.equal(git(path.join(ws, 'repos/group/s'), ['remote', 'get-url', 'origin']), `file://${R}/${path.basename(s.bare)}`, 'the rewrite is active (the pre-fix read would differ)');
  const plan = planSuperproject(baseOptions(ws, repos));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.ok(!plan.blocking.some((l) => l.includes('differs')));
  fs.writeFileSync(path.join(R, 'home', '.gitconfig'), '');
});
test('pushInsteadOf on the workspace origin does not block publish', () => {
  fs.writeFileSync(path.join(R, 'home', '.gitconfig'), `[url "file://${R}/"]\n\tinsteadOf = https://git.example.invalid/\n\tpushInsteadOf = https://git.example.invalid/\n`);
  const origin = `${dir('pushinstead-origin')}.git`;
  git(R, ['init', '-q', '--bare', origin]);
  const httpsOrigin = `https://git.example.invalid/${path.basename(origin)}`;
  const ws = workspace('pushinstead', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  git(ws, ['remote', 'add', 'origin', httpsOrigin]);
  const plan = planSuperproject(baseOptions(ws, declared, { origin: httpsOrigin }));
  assert.equal(plan.origin.action, 'keep');
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.ok(!plan.blocking.some((l) => l.includes('differs')));
  fs.writeFileSync(path.join(R, 'home', '.gitconfig'), '');
});
test('a stored pushurl that really differs blocks the publish', () => {
  const origin = `${dir('divpush-origin')}.git`;
  git(R, ['init', '-q', '--bare', origin]);
  const other = `${dir('divpush-other')}.git`;
  git(R, ['init', '-q', '--bare', other]);
  const ws = workspace('divpush', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  git(ws, ['remote', 'add', 'origin', origin]);
  git(ws, ['config', 'remote.origin.pushurl', other]);
  const plan = planSuperproject(baseOptions(ws, declared, { origin }));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('origin pushurl differs from its URL; fix the remote before publishing')));
});
test('apply refuses a blocked plan and reports all blockers', () => {
  const ws = workspace('blocked', { repos: declared, lock: false });
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.throws(() => applySuperproject(ws, plan, { push: true }), /publish is blocked/);
  assert.equal(fs.existsSync(path.join(ws, '.git')), false, 'blocked apply must not init');
});
test('apply refuses to run after the branch changed since planning', () => {
  const ws = workspace('moved', { repos: declared });
  const plan = planSuperproject(baseOptions(ws, declared));
  applySuperproject(ws, plan, { push: false });
  git(ws, ['checkout', '-qb', 'other']);
  const stale = { ...plan, init: false, currentBranch: 'main' };
  assert.throws(() => applySuperproject(ws, stale, { push: false }), /branch changed since planning/);
});
test('credential-bearing declared URL is blocking and never printed', () => {
  const credUrl = 'https://user:pw123456789@example.invalid/org/repo.git';
  const repos = [{ path: 'repos/group/a', url: credUrl, commit: a.head }];
  const ws = workspace('credurl', { repos });
  const plan = planSuperproject(baseOptions(ws, repos));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('carries credentials')));
  assert.equal(plan.repos.length, 0, 'credential repo must not enter the plan');
  const report = `${formatPlan(plan)}\n${plan.warnings.join('\n')}\n${plan.blocking.join('\n')}\n${JSON.stringify(plan)}`;
  assert.ok(!report.includes('pw123456789'), 'credential leaked into report');
  assert.ok(!report.includes(credUrl), 'raw URL leaked into report');
  assert.throws(() => applySuperproject(ws, plan, { push: false }), /publish is blocked/);
  assert.equal(fs.existsSync(path.join(ws, '.gitmodules')), false);
});
test('dirty cloned repository only warns and is flagged dirty', () => {
  const ws = workspace('dirty', { repos: declared, cloned: [declared[0]] });
  fs.writeFileSync(path.join(ws, 'repos/group/a', 'uncommitted.txt'), 'dirty\n');
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.ok(plan.warnings.some((w) => w.includes('uncommitted changes')));
  assert.equal(plan.repos.find((r) => r.path.endsWith('/a')).dirty, true);
});
test('repository tracked as normal files instead of a gitlink is refused', () => {
  const ws = workspace('tracked', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  fs.mkdirSync(path.join(ws, 'repos/group/a'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'repos/group/a', 'file.txt'), 'tracked\n');
  git(ws, ['add', '.']); git(ws, ['commit', '-qm', 'tracked files']);
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('tracked as normal files')));
});
test('plan carries plannedSteps and the design report shape', () => {
  const ws = workspace('shape', { repos: declared });
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.workspace, path.resolve(ws));
  assert.ok(plan.plannedSteps.some((s) => s.startsWith('git init -b main')));
  assert.ok(plan.plannedSteps.some((s) => s.includes(`160000,${a.head},repos/group/a`)));
  assert.deepEqual(plan.skippedRepositories, []);
  const report = formatPlan(plan);
  assert.match(report, /^Workspace: /);
  assert.match(report, /Remote target: HEAD:refs\/heads\/main/);
});
test('inactive second profile dir is not committed', () => {
  const ws = workspace('profiles', { repos: declared });
  for (const name of ['active', 'other']) {
    fs.mkdirSync(path.join(ws, '.gojo', 'profiles', name), { recursive: true });
    fs.writeFileSync(path.join(ws, '.gojo', 'profiles', name, 'gojo.json'), `{"schemaVersion":1,"name":"${name}"}\n`);
  }
  const plan = planSuperproject(baseOptions(ws, declared, { assetPaths: ['docs', '.gojo/profiles/active'] }));
  assert.ok(plan.files.includes('.gojo/profiles/active/gojo.json'));
  assert.ok(!plan.files.some((f) => f.includes('profiles/other')));
  applySuperproject(ws, plan, { push: false });
  const tracked = git(ws, ['ls-tree', '-r', '--name-only', 'HEAD']);
  assert.ok(tracked.includes('.gojo/profiles/active/gojo.json'));
  assert.ok(!tracked.includes('profiles/other'), 'inactive profile was committed');
});
test('dry run accepts an empty origin; push without an origin fails', () => {
  const ws = workspace('noorigin', { repos: declared });
  const plan = planSuperproject(baseOptions(ws, declared, { origin: '' }));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.equal(plan.origin.action, 'none');
  assert.throws(() => applySuperproject(ws, plan, { push: true }), /no origin/);
  const result = applySuperproject(ws, plan, { push: false });
  assert.equal(result.pushed, false);
  assert.equal(maybeGit(ws, ['remote', 'get-url', 'origin']).status !== 0, true);
});
test('second apply is idempotent (no new commit)', () => {
  const ws = workspace('idem', { repos: declared });
  const first = applySuperproject(ws, planSuperproject(baseOptions(ws, declared)), { push: false });
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.ok(plan.repos.every((r) => r.action === 'keep'));
  const second = applySuperproject(ws, plan, { push: false });
  assert.equal(second.committed, false);
  assert.equal(second.commit, first.commit);
});
test('undeclared managed gitlink is removed; clone stays on disk', () => {
  const ws = workspace('remove', { repos: declared, cloned: [declared[0]] });
  applySuperproject(ws, planSuperproject(baseOptions(ws, declared)), { push: false });
  const onlyB = [declared[1]];
  const plan = planSuperproject(baseOptions(ws, onlyB));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  assert.deepEqual(plan.removals, ['repos/group/a']);
  applySuperproject(ws, plan, { push: false });
  assert.equal(maybeGit(ws, ['ls-tree', 'HEAD', 'repos/group/a']).stdout.trim(), '');
  assert.ok(fs.existsSync(path.join(ws, 'repos/group/a/.git')), 'clone was deleted');
  assert.ok(!fs.readFileSync(path.join(ws, '.gitmodules'), 'utf8').includes('repos/group/a'));
  assert.ok(git(ws, ['ls-tree', 'HEAD', 'repos/group/b']).includes(b.head));
});
test('missing git identity blocks before any mutation', () => {
  const ws = workspace('noid', { repos: declared });
  const env = { ...process.env };
  delete env.GIT_AUTHOR_NAME; delete env.GIT_AUTHOR_EMAIL;
  delete env.GIT_COMMITTER_NAME; delete env.GIT_COMMITTER_EMAIL;
  const saved = { ...process.env };
  for (const key of Object.keys(env)) if (!(key in saved)) process.env[key] = env[key];
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete process.env[key];
  try {
    const plan = planSuperproject(baseOptions(ws, declared));
    assert.equal(plan.ok, false);
    assert.ok(plan.blocking.some((l) => l.includes('user.name')));
  } finally {
    Object.assign(process.env, saved);
  }
  assert.equal(fs.existsSync(path.join(ws, '.git')), false);
});
// ── CLI-level tests through the real `node gojo.mjs publish` wiring ──
let GOJO = path.join(process.env.SOURCE, 'gojo.mjs');
function cliWorkspace(label) {
  const ws = workspace(label, { repos: declared, cloned: [declared[0]] });
  const profileDir = path.join(ws, '.gojo', 'profiles', 'base');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'gojo.json'), '{"schemaVersion":1,"name":"base","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}\n');
  return ws;
}
const gojoCli = (ws, args) => spawnSync(process.execPath, [GOJO, 'publish', '--workspace', ws, ...args], { encoding: 'utf8' });
test('CLI dry run exits 0 and creates no .git', () => {
  const ws = cliWorkspace('cli-dry');
  const r = gojoCli(ws, ['--origin', path.join(R, 'origin.git')]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /Workspace: /);
  assert.equal(fs.existsSync(path.join(ws, '.git')), false);
  assert.equal(fs.existsSync(path.join(ws, '.gitmodules')), false);
});
test('CLI --apply commits the superproject locally', () => {
  const ws = cliWorkspace('cli-apply');
  const r = gojoCli(ws, ['--origin', path.join(R, 'origin.git'), '--apply']);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(git(ws, ['symbolic-ref', '--short', 'HEAD']), 'main');
  assert.ok(git(ws, ['ls-tree', 'HEAD', 'repos/group/a']).includes(a.head));
  assert.match(git(ws, ['log', '-1', '--pretty=%s']), /gojo publish: 2 repositories/);
  assert.equal(maybeGit(ws, ['push', '--dry-run']).status !== 0, true, 'nothing pushed without --push');
});
test('CLI --push publishes only the target branch to a bare origin', () => {
  const origin = `${dir('cli-origin')}.git`;
  git(R, ['init', '-q', '--bare', origin]);
  const ws = cliWorkspace('cli-push');
  const setup = gojoCli(ws, ['--origin', origin, '--apply']);
  assert.equal(setup.status, 0, `${setup.stdout}\n${setup.stderr}`);
  git(ws, ['tag', 'local-only-tag']); // tags must never follow the push
  git(ws, ['branch', 'other-local']); // nor may any other branch
  const r = gojoCli(ws, ['--origin', origin, '--branch', 'cli-target', '--push']);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(git(origin, ['rev-parse', 'refs/heads/cli-target']), git(ws, ['rev-parse', 'HEAD']));
  const refs = git(origin, ['for-each-ref', '--format=%(refname)']);
  assert.equal(refs, 'refs/heads/cli-target');
  assert.equal(git(ws, ['symbolic-ref', '--short', 'HEAD']), 'main');
});
test('.gitmodules symlink is refused; the target file is never written', () => {
  const ws = workspace('symlinkmod', { repos: declared });
  const outside = path.join(R, 'outside.txt');
  fs.writeFileSync(outside, 'precious\n');
  fs.symlinkSync(outside, path.join(ws, '.gitmodules'));
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('.gitmodules') && l.includes('symlink')));
  assert.throws(() => applySuperproject(ws, plan, { push: false }), /publish is blocked/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'precious\n');
});
test('.git/info/exclude symlink is refused', () => {
  const ws = workspace('symlinkexc', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  const outside = path.join(R, 'exclude-target.txt');
  fs.writeFileSync(outside, 'precious\n');
  fs.rmSync(path.join(ws, '.git', 'info', 'exclude'));
  fs.symlinkSync(outside, path.join(ws, '.git', 'info', 'exclude'));
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('.git/info/exclude')));
});
test('credential-bearing existing origin is blocked and masked everywhere', () => {
  const credUrl = 'https://user:pw123456789@example.invalid/repo.git';
  const ws = workspace('credorigin', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  git(ws, ['remote', 'add', 'origin', credUrl]);
  const plan = planSuperproject(baseOptions(ws, declared, { origin: '' }));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('existing origin URL')));
  const report = `${formatPlan(plan)}\n${JSON.stringify(plan)}`;
  assert.ok(!report.includes('pw123456789'), 'existing origin password leaked');
  assert.ok(!report.includes('user:pw'), 'existing origin userinfo leaked');
  assert.ok(report.includes('***@example.invalid'), 'masked origin not shown');
});
test('retained foreign .gitmodules sections are URL-validated and scanned', () => {
  const ws = workspace('foreignmod', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  fs.writeFileSync(path.join(ws, '.gitmodules'),
    '[submodule "vendor/x"]\n\tpath = vendor/x\n\turl = https://user:pw123456789@example.invalid/x.git\n');
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  const report = `${formatPlan(plan)}\n${JSON.stringify(plan)}\n${plan.blocking.join('\n')}`;
  assert.ok(!report.includes('pw123456789'), 'retained section credential leaked');
});
test('tracked files outside the allowlist are content-scanned', () => {
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz012345';
  const ws = workspace('trackedsecret', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  fs.writeFileSync(path.join(ws, 'notes.txt'), `token ${secret}\n`);
  git(ws, ['add', 'notes.txt']); git(ws, ['commit', '-qm', 'notes']);
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('notes.txt')));
  assert.ok(!plan.blocking.join('\n').includes(secret));
  const clean = workspace('trackedclean', { repos: declared });
  git(clean, ['init', '-qb', 'main', '.']);
  fs.writeFileSync(path.join(clean, 'notes.txt'), 'harmless notes\n');
  git(clean, ['add', 'notes.txt']); git(clean, ['commit', '-qm', 'notes']);
  const cleanPlan = planSuperproject(baseOptions(clean, declared));
  assert.equal(cleanPlan.ok, true, cleanPlan.blocking.join('\n'));
});
test('generic secret scan catches JSON and unquoted forms, skips placeholders', () => {
  const ws = workspace('jsonsecret', { repos: declared });
  fs.writeFileSync(path.join(ws, 'docs', 'config.json'), '{"password":"correct-horse-123"}\n');
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(!plan.blocking.join('\n').includes('correct-horse-123'));
  const ws2 = workspace('shellsecret', { repos: declared });
  fs.writeFileSync(path.join(ws2, 'docs', 'settings.sh'), 'TOKEN=unquotedvalue\n');
  assert.equal(planSuperproject(baseOptions(ws2, declared)).ok, false);
  const ws3 = workspace('placeholder', { repos: declared });
  fs.writeFileSync(path.join(ws3, 'docs', 'config.json'), '{"password":"changeme","token":"example-value"}\n');
  assert.equal(planSuperproject(baseOptions(ws3, declared)).ok, true);
});
test('secret scan does not flag function calls or environment references', () => {
  const cases = [
    'token = rest.pop(0)\n',
    'api_key = os.getenv("CORALOGIX_API_KEY")\n',
    'var apiKey = Environment.GetEnvironmentVariable("CORALOGIX_API_KEY");\n',
    'const apiKey = process.env.CORALOGIX_API_KEY;\n',
    'api_key = os.environ.CORALOGIX_API_KEY\n',
  ];
  for (const [i, content] of cases.entries()) {
    const ws = workspace(`codecredential${i}`, { repos: declared });
    fs.writeFileSync(path.join(ws, 'docs', 'example.md'), content);
    const plan = planSuperproject(baseOptions(ws, declared));
    assert.equal(plan.ok, true, plan.blocking.join('\n'));
  }
  // A literal after the same keys still fails closed.
  const ws = workspace('literalcredential', { repos: declared });
  fs.writeFileSync(path.join(ws, 'docs', 'example.md'), 'password: hunter2secret99\n');
  assert.equal(planSuperproject(baseOptions(ws, declared)).ok, false);
});
test('ignored allowlisted files are force-staged deliberately and committed', () => {
  const ws = workspace('ignored', { repos: declared });
  fs.writeFileSync(path.join(ws, '.gitignore'), 'domain.json\ndocs/ignored.md\n');
  fs.writeFileSync(path.join(ws, 'docs', 'ignored.md'), 'ignored but declared\n');
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, true, plan.blocking.join('\n'));
  applySuperproject(ws, plan, { push: false });
  const tracked = git(ws, ['ls-files']);
  assert.ok(tracked.includes('domain.json'));
  assert.ok(tracked.includes('docs/ignored.md'));
});
test('domain strings cannot inject gitmodules sections or git options', () => {
  assert.throws(() => assertCleanRemoteUrl('--upload-pack=/bin/echo'), /must not start/);
  assert.throws(() => assertCleanRemoteUrl('https://example.invalid/repo.git\ninjected'), /control characters|whitespace/);
  const evil = [{ path: 'repos/group/a\n[submodule "foreign"]', url: a.bare, commit: a.head }];
  const ws = workspace('inject', { repos: declared });
  assert.throws(() => planSuperproject(baseOptions(ws, evil)), /control characters/);
  const badRef = [{ path: 'repos/group/a', url: a.bare, commit: a.head, ref: 'main\ninjected' }];
  const ws2 = workspace('badref', { repos: declared });
  const plan = planSuperproject(baseOptions(ws2, badRef));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('unsafe ref')));
});
// ── consumer round-trip: publish -> clone -> sync --frozen + doctor ──
// Use a private engine copy so concurrent edits to the working repo cannot
// change the consumer's CLI mid-test.
const ENGINE = dir('engine');
fs.copyFileSync(GOJO, path.join(ENGINE, 'gojo.mjs'));
fs.copyFileSync(path.join(process.env.SOURCE, 'package.json'), path.join(ENGINE, 'package.json'));
for (const f of ['domain.schema.json', 'domain.lock.schema.json']) {
  fs.copyFileSync(path.join(process.env.SOURCE, f), path.join(ENGINE, f));
}
for (const d of ['src', 'profiles', 'mcp', 'skills']) {
  const src = path.join(process.env.SOURCE, d);
  if (fs.existsSync(src)) fs.cpSync(src, path.join(ENGINE, d), { recursive: true });
}
GOJO = path.join(ENGINE, 'gojo.mjs');
function lockedWorkspace(label, submodules) {
  const ws = cliWorkspace(label);
  const domainFile = path.join(ws, 'domain.json');
  const domain = JSON.parse(fs.readFileSync(domainFile, 'utf8'));
  domain.repositories.submodules = submodules;
  fs.writeFileSync(domainFile, `${JSON.stringify(domain, null, 2)}\n`);
  const sync = spawnSync(process.execPath, [GOJO, 'sync', '--update-lock', '--commit', '--no-plugins'], {
    encoding: 'utf8', env: { ...process.env, GOJO_WORKSPACE: ws },
  });
  assert.equal(sync.status, 0, `source sync --update-lock: ${sync.stdout}\n${sync.stderr}`);
  return ws;
}
function publishTo(ws, origin) {
  const r = gojoCli(ws, ['--origin', origin, '--push']);
  assert.equal(r.status, 0, `publish --push: ${r.stdout}\n${r.stderr}`);
  // A fresh bare repo's HEAD defaults to master; point it at what we published.
  git(origin, ['symbolic-ref', 'HEAD', `refs/heads/${git(ws, ['symbolic-ref', '--short', 'HEAD'])}`]);
}
function consumerEnv(home, ws) {
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env, HOME: home, GOJO_WORKSPACE: ws,
    GOJO_CONFIG_HOME: path.join(home, '.gojo'), GOJO_STATE_DIR: path.join(home, 'state'),
    GOJO_SECRETS_FILE: path.join(home, 'secrets.json'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
  };
}
function consumerChecks(consumer, env, recursive) {
  for (const [name, seed] of [['a', a], ['b', b]]) {
    const gitlink = git(consumer, ['ls-tree', 'HEAD', `repos/group/${name}`]);
    assert.ok(gitlink.includes(seed.head), `${name} gitlink != seed HEAD`);
    assert.equal(git(path.join(consumer, 'repos/group', name), ['rev-parse', 'HEAD']), seed.head,
      `${name} checkout != gitlink (${recursive ? 'recursive' : 'inventory'} clone)`);
  }
  const sync = spawnSync(process.execPath, [GOJO, 'sync', '--frozen', '--no-plugins'], { encoding: 'utf8', env });
  assert.equal(sync.status, 0, `consumer sync --frozen: ${sync.stdout}\n${sync.stderr}`);
  const doctor = spawnSync(process.execPath, [GOJO, 'doctor'], { encoding: 'utf8', env });
  assert.equal(doctor.status, 0, `consumer doctor: ${doctor.stdout}\n${doctor.stderr}`);
}
test('consumer round-trip (submodules=true): recursive clone passes sync --frozen and doctor', () => {
  const ws = lockedWorkspace('rt-sub', true);
  const origin = `${dir('rt-sub-origin')}.git`;
  git(R, ['init', '-q', '--bare', origin]);
  publishTo(ws, origin);
  const home = dir('rt-sub-home');
  const consumer = path.join(home, 'consumer');
  const env = consumerEnv(home, consumer);
  const clone = spawnSync('git', ['clone', '--recurse-submodules', origin, consumer], { encoding: 'utf8', env });
  assert.equal(clone.status, 0, `recursive clone: ${clone.stdout}\n${clone.stderr}`);
  consumerChecks(consumer, env, true);
});
test('consumer round-trip (inventory-only): plain clone + sync --frozen passes doctor', () => {
  const ws = lockedWorkspace('rt-inv', false);
  const origin = `${dir('rt-inv-origin')}.git`;
  git(R, ['init', '-q', '--bare', origin]);
  publishTo(ws, origin);
  const home = dir('rt-inv-home');
  const consumer = path.join(home, 'consumer');
  const env = consumerEnv(home, consumer);
  const clone = spawnSync('git', ['clone', origin, consumer], { encoding: 'utf8', env });
  assert.equal(clone.status, 0, `plain clone: ${clone.stdout}\n${clone.stderr}`);
  const sync = spawnSync(process.execPath, [GOJO, 'sync', '--frozen', '--no-plugins'], { encoding: 'utf8', env });
  assert.equal(sync.status, 0, `inventory consumer sync --frozen: ${sync.stdout}\n${sync.stderr}`);
  consumerChecks(consumer, env, false);
});
test('index blobs are scanned even when the working copy is clean or deleted', () => {
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz012345';
  const ws = workspace('wt-clean', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  fs.writeFileSync(path.join(ws, 'notes.txt'), `token ${secret}\n`);
  git(ws, ['add', 'notes.txt']); git(ws, ['commit', '-qm', 'notes']);
  fs.writeFileSync(path.join(ws, 'notes.txt'), 'clean working copy\n'); // unstaged
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false, 'unstaged clean copy hid the index blob');
  assert.ok(plan.blocking.some((l) => l.includes('notes.txt')));
  const ws2 = workspace('wt-deleted', { repos: declared });
  git(ws2, ['init', '-qb', 'main', '.']);
  fs.writeFileSync(path.join(ws2, 'notes.txt'), `token ${secret}\n`);
  git(ws2, ['add', 'notes.txt']); git(ws2, ['commit', '-qm', 'notes']);
  fs.rmSync(path.join(ws2, 'notes.txt')); // deleted in the working tree only
  const plan2 = planSuperproject(baseOptions(ws2, declared));
  assert.equal(plan2.ok, false, 'deleted working copy hid the index blob');
  assert.ok(plan2.blocking.some((l) => l.includes('notes.txt')));
});
test('symlinked .git/info parent directory is refused, nothing written outside', () => {
  const ws = workspace('info-parent', { repos: declared });
  git(ws, ['init', '-qb', 'main', '.']);
  const external = dir('external-info');
  fs.rmSync(path.join(ws, '.git', 'info'), { recursive: true });
  fs.symlinkSync(external, path.join(ws, '.git', 'info'));
  const plan = planSuperproject(baseOptions(ws, declared));
  assert.equal(plan.ok, false);
  assert.ok(plan.blocking.some((l) => l.includes('.git/info')));
  assert.throws(() => applySuperproject(ws, plan, { push: false }), /publish is blocked/);
  assert.equal(fs.existsSync(path.join(external, 'exclude')), false);
});
console.log(`PASS: ${pass} superproject tests`);
JSEOF
