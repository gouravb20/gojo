#!/bin/bash
# Tests for src/superproject.mjs (gojo publish). Everything runs in a temp dir
# against local bare repositories; no network, no real pushes, isolated HOME.
set -uo pipefail

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
R="$(dirname "$R")/$(basename "$R")" # normalize TMPDIR trailing slash
trap 'rm -rf "$R"' EXIT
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
    schemaVersion: 1, name: label, profile: 'base',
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
  declared: repos.map((r) => ({ path: r.path, repo: r.url, ref: 'main' })),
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
const GOJO = path.join(process.env.SOURCE, 'gojo.mjs');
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
console.log(`PASS: ${pass} superproject tests`);
JSEOF
