#!/bin/bash
# The shared context folder: scaffold, the generated repos.md, gojo context and
# gojo context check, and what a session is told at each place. Local
# repositories, isolated HOME, no network.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-context.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in.
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-context.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
export HOME="$R/home" ROOT="$PWD" R; mkdir -p "$HOME"
export GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_AUTO_UPDATE_MINUTES=0
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_WORKSPACE_HOME GOJO_CONFIG_HOME GOJO_MCP_GATEWAY GOJO_DOCS_DIR CLAUDE_PLUGIN_ROOT CLAUDE_PROJECT_DIR
node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
const { R, ROOT } = process.env;
const load = (file) => import(`${ROOT}/${file}`);
const files = await load('src/context-files.mjs');
const { contextProblems, markdownLinks } = await load('src/context-check.mjs');
const { fitSession, SESSION_CHARS, SESSION_LINES, plainLine } = await load('src/context-layers.mjs');
const { findWorkspace, renderManagedBlock } = await load('src/agent.mjs');
const { checkMarkdown } = await load('tools/command-contract.mjs');
const { softly } = await load('src/cli/output.mjs');
const owner = await load('src/workspace-owner.mjs');
let n = 0;
const ok = (name) => console.log(`ok ${++n} - ${name}`);
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`); };
const read = (file) => fs.readFileSync(file, 'utf8');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// Changing commands want a registered workspace: name the one the directory belongs to.
const G = (cwd, args, { env = {}, input = '' } = {}) => spawnSync('node', [`${ROOT}/gojo.mjs`, ...args, ...(args[0] === 'hook' ? [] : ['--workspace', findWorkspace(cwd).ws])], { cwd, input, encoding: 'utf8', env: { ...process.env, ...env } });
const start = (cwd, env = {}) => {
  const r = G(cwd, ['hook', 'session-start'], { input: JSON.stringify({ hook_event_name: 'SessionStart', cwd }), env });
  assert.ok(r.stdout.trim(), `no session start text: ${r.stderr} ${fs.existsSync(`${R}/state/hook-errors.log`) ? read(`${R}/state/hook-errors.log`) : ''}`);
  return JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
};
const within = (text) => { assert.ok(text.length < 10000, `${text.length} characters`); assert.ok(text.split('\n').length <= 150, `${text.split('\n').length} lines`); };

// Repositories with a bare origin, and a clone of one.
const origin = {};
for (const name of ['api', 'web', 'zoo']) {
  const seed = `${R}/seed/${name}`; put(`${seed}/README.md`, `# ${name}\n`);
  git(seed, 'init', '-q', '-b', 'develop'); git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'start');
  origin[name] = `${R}/remotes/shop/${name}.git`; fs.mkdirSync(path.dirname(origin[name]), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', seed, origin[name]]);
}
const domain = (source, items = [], extra = {}) => ({ schemaVersion: 1, teamName: 'shop', profile: 'base', repositories: { root: 'repos', submodules: false, items },
  ...(source ? { context: { source } } : {}), mcp: { enabled: false, servers: [] }, ...extra });
const api = { path: 'repos/shop/api', repo: origin.api, ref: 'develop', description: 'Orders | and\npayments' };
const web = { path: 'repos/shop/web', repo: origin.web, ref: 'main' };
const ws = `${R}/ws`;
put(`${ws}/domain.json`, domain('context', [web, 'tools', api]));
git(ws, 'init', '-q', '-b', 'shop');
execFileSync('git', ['clone', '-q', origin.api, `${ws}/repos/shop/api`]);

// ── repos.md ────────────────────────────────────────────────────────────────
const text = files.renderReposFile(domain('context', [web, 'tools', api]));
assert.equal(text, files.renderReposFile(domain('context', [api, web, 'tools'])));
assert.deepEqual(text.split('\n').filter((l) => l.startsWith('| `')), [
  '| `repos/shop/api` | Orders \\| and payments | develop | `context/repos/shop/api/` |',
  '| `repos/shop/web` | - | main | `context/repos/shop/web/` |',
  '| `tools` | - | - | - |']);
assert.ok(!text.includes(R) && !text.includes('.git'), 'no URL and no machine path');
const mixed = ['repos/a/b', 'repos/a/B', 'repos/a/ä', 'repos/a/z', 'repos/A/b'].map((p) => ({ path: p }));
const inLocale = (LC_ALL) => execFileSync('node', ['--input-type=module', '-e', `import { renderReposFile as r } from '${ROOT}/src/context-files.mjs'; process.stdout.write(r(${JSON.stringify(domain('context', mixed))}))`], { encoding: 'utf8', env: { ...process.env, LC_ALL, LANG: LC_ALL } });
assert.equal(inLocale('C'), inLocale('sv_SE.UTF-8'));
ok('repos.md comes from domain.json only, sorted, and is the same in every locale');

const written = files.scaffoldContext(ws, domain('context', [web, api]));
assert.deepEqual(written, ['README.md', 'workspace.md', 'architecture.md', 'glossary.md', 'decisions/README.md', 'repos.md'].map((f) => `context/${f}`));
put(`${ws}/context/README.md`, 'ours\n'); fs.rmSync(`${ws}/context/glossary.md`);
assert.deepEqual(files.scaffoldContext(ws, domain('context', [web, api])), ['context/glossary.md']);
assert.equal(read(`${ws}/context/README.md`), 'ours\n');
fs.mkdirSync(`${R}/elsewhere`); const linked = `${R}/linked`; fs.mkdirSync(linked); fs.symlinkSync(`${R}/elsewhere`, `${linked}/context`);
assert.throws(() => softly(() => files.scaffoldContext(linked, domain('context'))), /symbolic link/);
assert.deepEqual(fs.readdirSync(`${R}/elsewhere`), []);
ok('the scaffold writes each file once, overwrites nothing and follows no link');

// ── gojo repo add and remove ────────────────────────────────────────────────
let r = G(ws, ['repo', 'add', origin.zoo, '--path', 'repos/shop/zoo']);
assert.equal(r.status, 0, r.stderr);
assert.match(read(`${ws}/context/repos.md`), /^\| `repos\/shop\/zoo` \| - \| develop \| `context\/repos\/shop\/zoo\/` \|$/m);
assert.equal(read(`${ws}/context/repos.md`), files.renderReposFile(JSON.parse(read(`${ws}/domain.json`))));
assert.equal(G(ws, ['repo', 'remove', 'shop/zoo']).status, 0);
assert.ok(!read(`${ws}/context/repos.md`).includes('zoo'));
ok('gojo repo add and remove change repos.md together with domain.json');
const stale = `${read(`${ws}/context/repos.md`)}\nmine\n`; put(`${ws}/context/repos.md`, stale);
G(ws, ['agents-md']); G(ws, ['status']); start(ws);
assert.equal(read(`${ws}/context/repos.md`), stale);
r = G(ws, ['context', 'check']); assert.equal(r.status, 1); assert.match(r.stderr, /context\/repos\.md: does not match domain\.json; run gojo context update/);
assert.equal(G(ws, ['context', 'update']).status, 0);
assert.equal(G(ws, ['context', 'check']).status, 0);
assert.match(G(ws, ['context', 'update']).stdout, /up to date/);
ok('status, agents-md and session start leave repos.md alone; check reports a stale one and gojo context update repairs it');

// ── a workspace from before 0.42.0 ──────────────────────────────────────────
const old = `${R}/old`;
put(`${old}/domain.json`, domain(null, [api])); put(`${old}/docs/map.md`, '# Map\n'); git(old, 'init', '-q', '-b', 'shop');
assert.equal(G(old, ['repo', 'add', origin.zoo, '--path', 'repos/shop/zoo']).status, 0);
assert.deepEqual(fs.readdirSync(`${old}/docs`), ['map.md']);
ok('a workspace on docs/ gets no new files from gojo repo add');
put(`${old}/docs/repos.md`, 'our own list\n');
r = G(old, ['context', 'update']); assert.equal(r.status, 1); assert.match(r.stderr, /was not generated by gojo/);
G(old, ['repo', 'remove', 'shop/zoo']);
assert.equal(read(`${old}/docs/repos.md`), 'our own list\n');
ok('a repos.md people wrote is never overwritten');
fs.rmSync(`${old}/docs/repos.md`);
assert.equal(G(old, ['context', 'update']).status, 0);
assert.equal(G(old, ['repo', 'add', origin.zoo, '--path', 'repos/shop/zoo']).status, 0);
assert.match(read(`${old}/docs/repos.md`), /`docs\/repos\/shop\/zoo\/`/);
ok('gojo context update opts it in; from then on repo add keeps the file current');

// ── the managed block ───────────────────────────────────────────────────────
const legacyLine = '- Outputs: HTML -> `artifacts/`, Markdown for people -> `wiki/`, agent context -> `docs/`. Diagrams are Mermaid.';
assert.ok(renderManagedBlock().includes(legacyLine) && !renderManagedBlock().includes('Four folders'));
const block = renderManagedBlock({ docs: 'context' });
for (const want of ['`repos/` is code', '`context/` is reviewed documentation', '`wiki/` is Markdown', '`artifacts/` is HTML', '`context/repos/<group>/<repo>/`', 'gojo docs <group/repo>']) assert.ok(block.includes(want), want);
assert.deepEqual(checkMarkdown(block, { file: 'block' }).problems, []);
G(ws, ['agents-md']); assert.ok(read(`${ws}/CLAUDE.md`).includes('Four folders'));
assert.equal(G(ws, ['agents-md', '--check']).status, 0);
assert.equal(JSON.parse(G(ws, ['status', '--json']).stdout).agents.claudeMd, 'current');
ok('CLAUDE.md names the four folders; on docs/ the block is what it was');

// ── gojo context check ──────────────────────────────────────────────────────
const C = `${ws}/context`;
const problems = (options) => contextProblems(ws, JSON.parse(read(`${ws}/domain.json`)), options).map((p) => `${p.path}: ${p.problem}`);
assert.deepEqual(problems(), []);
put(`${C}/repos/shop/api/GOOD.md`, ['[a](../../../workspace.md#x) [b](<with space.md>) [c](with%20space.md "t") ![i](pic.png) [w](https://git.example.com/x) [m](mailto:a@example.com)',
  '[code](../../../../repos/shop/api/src/gone.js) [abs](/nowhere.md) `[no](gone.md)` [p](a_(b).md) [here](#top)', '```', '[no](gone.md)', '```', '~~~md', '```', '[no](gone.md)', '~~~', '<!-- [no](gone.md) -->', '[ref]: with%20space.md'].join('\n'));
put(`${C}/repos/shop/api/with space.md`, 'x'); put(`${C}/repos/shop/api/a_(b).md`, 'x'); put(`${C}/repos/shop/api/pic.png`, 'x'); put(`${C}/.DS_Store`, 'x'); put(`${C}/empty/.gitkeep`, '');
assert.deepEqual(problems(), []);
ok('links that work, lead out of the folder or are code are not reported');
put(`${C}/BAD.md`, '[a](gone.md) [again](gone.md)\n\n[r]: ./gone-too.md#x\n![p](gone.png)\n');
put(`${C}/run.sh`, 'x'); put(`${C}/big.svg`, 'x'.repeat(1024 * 1024 + 1)); put(`${C}/repos/shop/gone/A.md`, 'x');
fs.symlinkSync('/etc/hosts', `${C}/link.md`);
for (let i = 0; i < 9; i++) put(`${C}/repos/shop/web/p${i}.png`, 'x'.repeat(1000 * 1000));
assert.deepEqual(problems().sort(), [
  'context/BAD.md: broken link: ./gone-too.md#x', 'context/BAD.md: broken link: gone.md', 'context/BAD.md: broken link: gone.png',
  'context/big.svg: is larger than 1 MiB', 'context/link.md: is a symbolic link; only regular files are shared',
  'context/repos/shop/gone: domain.json does not declare the repository shop/gone; move or remove its docs',
  'context/repos/shop/web: holds 8.6 MiB; the limit is 8 MiB per repository',
  'context/run.sh: only documentation belongs here (.md, .markdown, .mmd, .mermaid, .svg, .png)'].sort());
ok('types, sizes, links, symbolic links and folders of unknown repositories are reported');
assert.deepEqual(problems({ only: ['context/repos/shop/api/GOOD.md'] }), []);
assert.deepEqual(problems({ only: ['context/run.sh', 'context/repos/shop/web/p1.png'] }).map((p) => p.split(':')[0]), ['context/run.sh', 'context/repos/shop/web']);
ok('with a list of files only those are judged, and the size of the folders they are in');
r = G(ws, ['context', 'check', '--json']); assert.equal(r.status, 1);
const checked = JSON.parse(r.stdout); assert.equal(checked.ok, false); assert.equal(checked.folder, 'context'); assert.equal(checked.problems.length, 8);
ok('gojo context check exits 1 and has a JSON form');
for (const gone of ['BAD.md', 'run.sh', 'big.svg', 'link.md', 'repos/shop/gone', 'repos/shop/web', '.DS_Store', 'empty']) fs.rmSync(`${C}/${gone}`, { recursive: true });
assert.deepEqual(markdownLinks('[a]( b.md ) [x](y.md \'t\')\n[^1]: note'), ['b.md', 'y.md']);

// Files of other types that Git already tracks may stay: one warning, exit 0.
const kept = ['etl/a.py', 'etl/b.sql', 'etl/é.csv', 'x.json', 'z.html'].map((f) => `context/${f}`); for (const file of kept) put(`${ws}/${file}`, 'x');
r = G(ws, ['context', 'check']); assert.equal(r.status, 1); assert.match(r.stdout, /5 problems in context\//);
git(ws, 'add', '-A', 'context');
r = G(ws, ['context', 'check']); assert.equal(r.status, 0, r.stderr);
assert.equal(r.stderr.split('\n').filter((l) => l.startsWith('warning: ') && !l.startsWith('warning: repository ')).length, 1, r.stderr); assert.match(r.stdout, /context\/ is fine otherwise/);
assert.match(r.stderr, /^warning: 5 files that are not documentation, but tracked by Git already, may stay in context\/: context\/etl\/a\.py, context\/etl\/b\.sql, context\/\S+ and 2 more \(--json lists them\)$/m);
r = G(ws, ['context', 'check', '--json']); assert.equal(r.status, 0);
const listed = JSON.parse(r.stdout); assert.equal(listed.ok, true); assert.deepEqual(listed.problems.map((p) => [p.path.normalize(), p.severity]).sort(), kept.map((f) => [f.normalize(), 'warning']).sort());
put(`${C}/new.py`, 'x'); put(`${C}/repos/shop/api/in.py`, 'x'); put(`${C}/huge.md`, 'x'.repeat(1024 * 1024 + 1)); git(ws, 'add', 'context/repos', 'context/huge.md');
r = G(ws, ['context', 'check', '--json']); assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).ok, false);
assert.deepEqual(JSON.parse(r.stdout).problems.filter((p) => p.severity === 'error').map((p) => p.path), ['context/huge.md', 'context/new.py', 'context/repos/shop/api/in.py']);
r = G(ws, ['context', 'check']); assert.equal(r.status, 1); assert.match(r.stderr, /5 files that are not/); assert.match(r.stdout, /3 problems in context\//);
git(ws, 'rm', '-rqf', '--cached', 'context'); for (const gone of ['etl', 'x.json', 'z.html', 'new.py', 'huge.md', 'repos/shop/api/in.py']) fs.rmSync(`${C}/${gone}`, { recursive: true });
ok('files of other types that Git tracks are one warning; new ones, large docs and those below repos/ still fail');

// On docs/ the check agrees with the guard: other files are fine, except in the docs about repositories.
put(`${old}/docs/data.json`, '{}'); put(`${old}/docs/tool.py`, 'x'); put(`${old}/docs/long.md`, 'x'.repeat(1024 * 1024 + 1)); fs.symlinkSync('map.md', `${old}/docs/link.md`); G(old, ['context', 'update']);
assert.equal(G(old, ['context', 'check']).status, 0, G(old, ['context', 'check']).stderr);
put(`${old}/docs/repos/shop/api/run.js`, 'x'); put(`${old}/docs/repos/shop/api/long.md`, 'x'.repeat(1024 * 1024 + 1));
const oldDomain = JSON.parse(read(`${old}/domain.json`));
assert.deepEqual(contextProblems(old, oldDomain).map((p) => p.path), ['docs/repos/shop/api/long.md', 'docs/repos/shop/api/run.js']);
git(old, 'add', '-A', 'docs', 'domain.json'); git(old, 'commit', '-qm', 'start');
const oldDocs = `${old}/.worktrees/_workspace/docs-shop-api`; git(old, 'worktree', 'add', '-q', '-b', 'docs-shop-api', oldDocs); owner.markDocsWorktree(oldDocs, { ws: old, name: 'docs-shop-api' });
assert.deepEqual(contextProblems(oldDocs, oldDomain).map((p) => p.path), ['docs/data.json', 'docs/link.md', 'docs/long.md', 'docs/repos/shop/api/long.md', 'docs/repos/shop/api/run.js', 'docs/tool.py']);
assert.ok(contextProblems(oldDocs, oldDomain).every((p) => p.severity === 'error'), 'gojo docs finish judges tracked files as before');
git(old, 'worktree', 'remove', '--force', oldDocs); for (const gone of ['data.json', 'tool.py', 'long.md', 'link.md', 'repos/shop/api']) fs.rmSync(`${old}/docs/${gone}`, { recursive: true });
ok('on docs/ the check fails for nothing the guard allows; in a docs session it judges all of docs/');

// ── gojo context and session start, by place ────────────────────────────────
r = G(ws, ['context', '--json']); assert.equal(r.status, 0, r.stderr);
let layers = JSON.parse(r.stdout).layers;
assert.deepEqual(layers.map((l) => l.layer), ['workspace', 'outputs', 'wiki']);
assert.equal(layers[0].path, C); assert.ok(layers[0].files >= 9);
layers = JSON.parse(G(`${ws}/repos/shop/api`, ['context', '--json']).stdout).layers;
assert.equal(layers.find((l) => l.layer === 'repository').path, `${C}/repos/shop/api`);
assert.equal(G(ws, ['context', 'nope']).status, 1);
ok('gojo context lists the layers for the current directory');
put(`${C}/workspace.md`, '# Workspace\n\n<!-- hidden hint -->\n\nSells \u001b[31mshoes\u202e.\n');
let s = start(ws); within(s);
for (const want of [`${C}/`, `${ws}/artifacts/`, `${ws}/wiki/`, `From ${C}/workspace.md:`, 'shoes', '  architecture.md', '`repos/shop/api`']) assert.ok(s.includes(want), `${want}\n${s}`);
assert.ok(!s.includes('hidden hint') && !s.includes('\u001b') && !s.includes('\u202e'));
ok('at the workspace root: the layers, the start of workspace.md, the files and repos.md');
put(`${C}/workspace.md`, '# Workspace\n\n<!-- hint -->\n\n## Purpose\n');
assert.ok(!start(ws).includes('workspace.md:'));
ok('an unwritten workspace.md is not shown');
s = start(`${ws}/repos/shop/api`); within(s);
for (const want of ['READ-ONLY main clone', `${C}/repos/shop/api/`, '  GOOD.md', `${C}/`]) assert.ok(s.includes(want), want);
assert.ok(!s.includes('  architecture.md'));
ok('in a main clone: the docs about that repository and a pointer to the rest');
r = G(ws, ['worktree', 'create', 'shop', 'api', 'T-1']); assert.equal(r.status, 0, r.stderr);
s = start(`${ws}/.worktrees/shop/api/T-1`); within(s);
for (const want of ['task worktree, branch T-1', `${C}/repos/shop/api/`, '  GOOD.md', `${ws}/.gojo/state/active/shop/api/T-1/`, `${ws}/wiki/`]) assert.ok(s.includes(want), `${want}\n${s}`);
ok('in a task worktree: also where the notes of the task are');
const mine = start(old); within(mine);
assert.ok(mine.includes(`${old}/docs/`) && mine.includes('  map.md') && !mine.includes(`${old}/context`));
ok('a workspace on docs/ is told about docs/');

// ── the lock and the context folder ─────────────────────────────────────────
const { lockIdentityProblems } = await load('src/domain/lock.mjs');
const { loadDomain } = await load('src/domain/load.mjs');
const pinned = `${R}/pinned`;
put(`${pinned}/domain.json`, domain('context', [api], { skills: [{ source: 'local', path: 'team/skills', target: 'skills' }, { source: 'local', path: 'team/hooks', target: 'hooks' }] }));
put(`${pinned}/team/skills/explore/SKILL.md`, '---\nname: explore\ndescription: x\n---\n'); put(`${pinned}/team/hooks/check.sh`, '#!/bin/sh\n'); put(`${pinned}/context/workspace.md`, '# One\n');
git(pinned, 'init', '-q', '-b', 'shop'); git(pinned, 'add', 'domain.json', 'team', 'context'); git(pinned, 'commit', '-qm', 'start');
const lockFile = `${pinned}/domain.lock.json`;
const relock = () => { const done = G(pinned, ['sync', '--update-lock', '--trust', '--no-plugins']); assert.equal(done.status, 0, done.stderr); return JSON.parse(read(lockFile)); };
const drift = () => lockIdentityProblems(pinned, loadDomain(pinned), JSON.parse(read(lockFile)));
const first = relock();
const pin = (lock) => lock.assets.find((a) => a.target === 'context');
assert.deepEqual(first.assets.map((a) => [a.path, a.target]), [['context', 'context'], ['team/hooks', 'hooks'], ['team/skills', 'skills']]);
assert.match(pin(first).sha256, /^[0-9a-f]{64}$/); assert.deepEqual(drift(), []);
const frozen = () => G(pinned, ['sync', '--frozen', '--no-plugins']);
r = frozen(); assert.equal(r.status, 0, r.stderr);
put(`${pinned}/context/workspace.md`, '# Two\n'); put(`${pinned}/context/repos/shop/api/ARCHITECTURE.md`, '# API\n');
assert.deepEqual(drift(), []);
r = frozen(); assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(G(pinned, ['status', '--json']).stdout).lock.ok, true);
r = G(pinned, ['start', 'T-1', '--repos', 'shop/api']); assert.equal(r.status, 0, r.stderr); assert.ok(fs.existsSync(`${pinned}/.worktrees/shop/api/T-1/README.md`));
r = G(pinned, ['worktree', 'create', 'shop', 'api', 'T-2']); assert.equal(r.status, 0, r.stderr);
ok('a changed context folder does not make the lock stale: sync --frozen, status, gojo start and gojo worktree create go on');
// A changed hook is refused even earlier: the user has to trust it again.
for (const [file, folder, refusal] of [['team/skills/explore/SKILL.md', 'team/skills', /domain lock is stale:[\s\S]*sources changed: team\/skills/], ['team/hooks/check.sh', 'team/hooks', /is not trusted/]]) {
  const before = read(`${pinned}/${file}`); put(`${pinned}/${file}`, `${before}# changed\n`);
  assert.equal(drift().length, 1); assert.ok(drift()[0].startsWith(`local skill, hook or Claude sources changed: ${folder} (`), drift()[0]);
  r = G(pinned, ['start', 'T-3', '--repos', 'shop/api']); assert.equal(r.status, 1); assert.match(r.stderr, /stale lock/); assert.ok(!fs.existsSync(`${pinned}/.worktrees/shop/api/T-3`));
  r = frozen(); assert.equal(r.status, 1); assert.match(r.stderr, refusal);
  put(`${pinned}/${file}`, before); assert.deepEqual(drift(), []);
}
ok('a changed skill or hook still does');
const second = relock();
assert.ok(pin(second) && pin(second).sha256 !== pin(first).sha256, 'the entry is still written');
put(lockFile, { ...second, assets: second.assets.filter((a) => a.target !== 'context') }); assert.deepEqual(drift(), []);
put(lockFile, { ...second, assets: second.assets.filter((a) => a.target !== 'skills') }); assert.equal(drift().length, 1);
ok('a new lock still records the context folder; one without the entry is read too');

// The limits hold for a large workspace, with the plugin's skill list in front.
const items = Array.from({ length: 80 }, (_, i) => ({ path: `repos/shop/a-service-with-a-long-name-${String(i).padStart(2, '0')}`, repo: `git@git.example.com:shop/${i}.git`, ref: 'develop', description: 'A purpose of the usual length for one repository of a team' }));
const big = `${R}/big`; put(`${big}/domain.json`, domain('context', items)); git(big, 'init', '-q', '-b', 'shop'); files.scaffoldContext(big, domain('context', items));
put(`${big}/context/workspace.md`, Array.from({ length: 400 }, (_, i) => `Line ${i} ${'word '.repeat(200)}`).join('\n'));
for (let i = 0; i < 300; i++) put(`${big}/context/decisions/${String(i).padStart(4, '0')}-a-decision-with-a-title.md`, 'x');
s = start(big, { CLAUDE_PLUGIN_ROOT: `${ROOT}/plugins/gojo` }); within(s);
assert.match(s.split('\n')[0], /^gojo skills for this workspace/);
for (const want of ['80 declared', '\nRules: ', `${big}/context/`, `${big}/artifacts/`, `${big}/wiki/`, ' more: ']) assert.ok(s.includes(want), `${want}\n${s}`);
ok(`a large workspace stays short (${s.length} characters, ${s.split('\n').length} lines) and still names every layer`);
s = fitSession(Array.from({ length: 400 }, (_, i) => `line ${i}`)); assert.ok(s.split('\n').length <= SESSION_LINES && /cut here/.test(s));
s = fitSession(['x'.repeat(50000), 'y'.repeat(50000), 'z'.repeat(50000)]); assert.ok(s.length <= SESSION_CHARS && /cut here/.test(s));
assert.equal(plainLine('a\nb\u200b\tc'), 'a b c');
ok('the limit holds whatever the text is');

// ── status with a docs session ──────────────────────────────────────────────
git(ws, 'add', 'domain.json', 'context'); git(ws, 'commit', '-qm', 'start');
const docs = `${ws}/.worktrees/_workspace/docs-shop-api`;
git(ws, 'worktree', 'add', '-q', '-b', 'docs-shop-api', docs); owner.markDocsWorktree(docs, { ws, name: 'docs-shop-api' });
const record = { schema: 1, kind: 'docs', id: 'docs-shop-api', slug: 'docs-shop-api', branch: 'docs-shop-api', status: 'active', scratch: false,
  repos: [{ ref: '_workspace/repository', path: '.worktrees/_workspace/docs-shop-api', base: 'shop' }],
  docsRepos: [{ ref: 'shop/api', docs: 'context/repos/shop/api', code: 'repos/shop/api' }], mergeOrder: ['_workspace/repository'], created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z' };
put(`${ws}/.gojo/state/tasks/docs-shop-api.json`, record);
const st = JSON.parse(G(ws, ['status', '--json']).stdout);
assert.deepEqual(st.docs.map((d) => [d.id, d.worktree, d.here, d.repos[0].docs]), [['docs-shop-api', docs, false, `${docs}/context/repos/shop/api`]]);
assert.equal(st.tasks.active[0].kind, 'docs');
let out = G(ws, ['status']).stdout;
assert.match(out, /docs sessions: docs-shop-api \[shop\/api\] - send them with gojo docs finish/); assert.ok(!out.includes('active tasks:'), out);
ok('gojo status shows an open docs session once');
out = G(docs, ['status']).stdout;
assert.match(out, /here: docs session docs-shop-api/); assert.ok(!/ship with|workspace root/.test(out), out);
assert.equal(JSON.parse(G(docs, ['context', '--json']).stdout).layers.find((l) => l.layer === 'repository').path, `${docs}/context/repos/shop/api`);
ok('inside its worktree status and gojo context name the session');
JS
