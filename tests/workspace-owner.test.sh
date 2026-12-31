#!/bin/bash
# Which workspace a place belongs to (docs worktrees, the organization's artifacts
# clone), the organization settings of a profile, and local state from before 0.42.0.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-owner.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
R=$(cd "$R" && pwd -P) || { echo "cannot resolve the temp directory" >&2; exit 1; }
temp_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-owner.?????? && $R != / ]]; }
temp_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap 'temp_ok && rm -rf "$R"' EXIT
export HOME="$R/home" ROOT="$PWD" R; mkdir -p "$HOME"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_WORKSPACE_HOME
node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const { R, ROOT } = process.env;
const load = (file) => import(`${ROOT}/src/${file}`);
const owner = await load('workspace-owner.mjs');
const agent = await load('agent.mjs');
const registry = await load('workspaces.mjs');
const org = await load('domain/organization.mjs');
const names = await load('domain/organization-manifest.mjs');
const state = await load('domain/local-state.mjs');
const record = await load('tasks/record.mjs');
const { ensureActiveContext } = await load('worktrees/lifecycle.mjs');
const { loadDomain } = await load('domain/load.mjs');
const { worktreeIdentity } = await load('worktrees/identity.mjs');
const { openDocsSessions, WORKSPACE_REF } = await load('docs-sessions.mjs');
const rules = await load('docs-rules.mjs');
const { softly } = await load('cli/output.mjs');
let n = 0;
const ok = (name) => console.log(`ok ${++n} - ${name}`);
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
const real = (p) => fs.realpathSync.native(p);

const home = `${process.env.HOME}/gojo`;
const ws = `${home}/acme/shop`;
put(`${ws}/.gojo/profile/gojo.json`, { schemaVersion: 1, name: 'acme-qa', organization: 'acme', artifacts: { repo: 'git@git.example.com:acme/artifacts.git' } });
put(`${ws}/domain.json`, { schemaVersion: 1, teamName: 'shop', profile: { name: 'acme-qa', source: 'workspace' }, context: { source: 'context', reviewers: [' ann ', 'ann'] } });
git(ws, 'init', '-q', '-b', 'shop'); git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'start');

// A docs worktree has its own domain.json but belongs to the workspace.
const docs = `${ws}/.worktrees/_workspace/docs-shop-api`;
git(ws, 'worktree', 'add', '-q', '-b', 'docs-shop-api', docs);
assert.equal(agent.findWorkspace(docs).ws, docs);
owner.markDocsWorktree(docs, { ws, name: 'docs-shop-api' });
fs.mkdirSync(`${docs}/context/repos`, { recursive: true });
assert.equal(real(agent.findWorkspace(`${docs}/context/repos`).ws), real(ws));
assert.equal(real(registry.workspaceContaining(`${docs}/context`, []).path), real(ws));
assert.equal(git(docs, 'status', '--porcelain'), '', 'the marker is not in the worktree');
ok('a docs worktree belongs to the workspace it was made from');
const id = worktreeIdentity(ws, loadDomain(ws), docs);
assert.deepEqual([id.kind, id.agent, id.branch], ['docs', 'docs/docs-shop-api', 'docs-shop-api']);
ok('worktree identity names the docs session');
const other = `${R}/plain-worktree`;
git(ws, 'worktree', 'add', '-q', '-b', 'other', other);
assert.equal(real(agent.findWorkspace(other).ws), real(other));
ok('any other worktree of the workspace repository stays a workspace of its own');

// The organization's artifacts clone.
const clone = `${home}/acme/artifacts`;
for (const folder of ['shop', 'platform', 'nobody']) fs.mkdirSync(`${clone}/${folder}/deep`, { recursive: true });
git(clone, 'init', '-q');
owner.writeArtifactsOwners(clone, { shop: ws, platform: `${home}/acme/platform` });
assert.deepEqual(org.organizationArtifacts(ws), { organization: 'acme', repo: 'git@git.example.com:acme/artifacts.git', ref: 'main', folder: 'shop',
  clone, dir: `${clone}/shop`, link: `${ws}/artifacts`, maxFileMiB: 25, problem: null });
ok('a workspace knows its folder in the organization artifacts');
assert.equal(real(agent.findWorkspace(`${clone}/shop/deep`).ws), real(ws));
assert.equal(real(registry.workspaceContaining(`${clone}/shop/deep`, []).path), real(ws));
assert.equal(owner.artifactsOwner(`${clone}/shop/new/report.html`).folder, 'shop');
for (const outside of [clone, `${clone}/nobody/deep`, `${clone}/__proto__`]) {
  assert.equal(owner.artifactsOwner(outside).ws, null); assert.equal(agent.findWorkspace(outside), null);
}
assert.equal(registry.workspaceContaining(`${clone}/nobody`, []), null);
assert.equal(owner.artifactsOwner(ws), null);
ok('a folder of the clone belongs to its workspace; the rest belongs to nobody');

// Only the link gojo makes may lead out of the workspace.
fs.symlinkSync('../artifacts/shop', `${ws}/artifacts`);
assert.equal(loadDomain(ws).artifacts.path, 'artifacts');
for (const target of ['../artifacts/platform', '../artifacts', '..', R]) {
  fs.rmSync(`${ws}/artifacts`); fs.symlinkSync(target, `${ws}/artifacts`);
  assert.throws(() => softly(() => loadDomain(ws)), /through a symbolic link/, target);
}
fs.rmSync(`${clone}/shop`, { recursive: true }); fs.symlinkSync(R, `${clone}/shop`);
fs.rmSync(`${ws}/artifacts`); fs.symlinkSync('../artifacts/shop', `${ws}/artifacts`);
assert.throws(() => softly(() => loadDomain(ws)), /through a symbolic link/);
fs.rmSync(`${ws}/artifacts`);
ok('the artifacts path may leave the workspace only for its own organization folder');
assert.deepEqual(loadDomain(ws).context.reviewers, ['ann']);
ok('context reviewers are trimmed and unique');
const raw = JSON.parse(fs.readFileSync(`${ws}/domain.json`));
assert.equal(org.organizationArtifacts(ws, { ...raw, artifacts: { repo: 'git@h:own.git' } }), null);
assert.equal(org.organizationArtifacts(ws, { ...raw, artifacts: { folder: 'other' } }).folder, 'other');
assert.match(org.organizationArtifacts(ws, { ...raw, teamName: undefined }).problem, /artifacts.folder/);
put(`${home}/acme/domain.json`, { schemaVersion: 1, profile: 'base' });
assert.match(org.organizationArtifacts(ws).problem, /is a workspace itself/);
ok('opt-out, an explicit folder, a missing name and a workspace in the way');

for (const bad of ['', '.', '..', '.x', 'a/b', 'a\\b', 'Artifacts', 'a b', 'x.', '-x', 7]) assert.ok(names.organizationNameProblem(bad), String(bad));
for (const good of ['acme', 'Acme-1', 'a.b_c']) assert.equal(names.organizationNameProblem(good), null, good);
const problems = (extra) => names.organizationManifestProblems(extra).join();
assert.equal(problems({ organization: 'acme', artifacts: { repo: 'https://git.example.com/a.git', ref: 'main' } }), '');
assert.match(problems({ organization: '../up' }), /organization must be one folder name/);
assert.match(problems({ artifacts: { repo: 'https://u:p@git.example.com/a.git' } }), /credentials/);
assert.match(problems({ artifacts: { repo: 'ext::sh -c x' } }), /remote helper/);
assert.match(problems({ artifacts: { repo: 'git@h:a.git', ref: '--upload-pack=x', extra: 1 } }), /unsupported artifacts setting 'extra'.*artifacts.ref/s);
ok('organization settings from a shared profile are validated');

// State from before 0.42.0 is read; only the new place is written.
const old = { schema: 1, id: 'T-1', slug: 'T-1', branch: 'T-1', status: 'active', repos: [] };
put(`${ws}/.gojo/context/tasks/T-1.json`, old);
assert.equal(record.readTaskRecord(ws, 'T-1').id, 'T-1');
record.updateTaskRecord(ws, 'T-1', (r) => { r.title = 'new'; });
assert.equal(record.readTaskRecord(ws, 'T-1').title, 'new');
assert.deepEqual(JSON.parse(fs.readFileSync(`${ws}/.gojo/context/tasks/T-1.json`)), old);
assert.deepEqual(record.listTaskRecords(ws).map((r) => r.title), ['new']);
assert.deepEqual(state.taskRecordFiles(ws), [`${ws}/.gojo/state/tasks/T-1.json`]);
put(`${ws}/.gojo/context/active/shop/api/T-1/README.md`, 'my notes');
const notes = ensureActiveContext(ws, state.ACTIVE_NOTES, 'shop', 'api', 'T-1');
assert.equal(path.relative(ws, notes), '.gojo/state/active/shop/api/T-1');
assert.equal(fs.readFileSync(`${notes}/README.md`, 'utf8'), 'my notes');
put(`${notes}/README.md`, 'newer');
ensureActiveContext(ws, state.ACTIVE_NOTES, 'shop', 'api', 'T-1');
assert.equal(fs.readFileSync(`${notes}/README.md`, 'utf8'), 'newer');
ok('older task records and notes are read, and written only in .gojo/state');

put(`${ws}/.gojo/state/tasks/docs-shop-api.json`, { schema: 1, kind: 'docs', id: 'docs-shop-api', slug: 'docs-shop-api', branch: 'docs-shop-api', status: 'active',
  repos: [{ ref: WORKSPACE_REF, path: '.worktrees/_workspace/docs-shop-api' }], docsRepos: [{ ref: 'shop/api', docs: 'context/repos/shop/api', code: 'repos/shop/api' }] });
assert.deepEqual(openDocsSessions(ws), [{ id: 'docs-shop-api', branch: 'docs-shop-api', baseRef: null, worktree: docs, scratch: false,
  repos: [{ ref: 'shop/api', docs: `${docs}/context/repos/shop/api`, code: `${ws}/repos/shop/api` }] }]);
ok('open docs sessions are read from their records');
assert.deepEqual(['docs/A.md', './docs/x/B.md', 'docs', 'README.md', 'src/docs/C.md'].map(rules.redirectedDoc), ['A.md', 'x/B.md', 'docs', 'README.md', 'src/docs/C.md']);
assert.equal(rules.contextFileProblem('a/B.MD', 10), null);
assert.match(rules.contextFileProblem('a/x.js'), /only documentation/);
assert.match(rules.contextFileProblem('a/x.png', 2 ** 21), /larger than 1 MiB/);
ok('docs rules: redirect, types and sizes');
JS
