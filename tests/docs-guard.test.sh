#!/bin/bash
# The guard around shared docs, driven through the real `gojo hook pre-tool-use`:
# the redirect out of the code of an open docs session, the docs worktree, what
# the context folder takes, the organization's artifacts clone, and the team skills
# a session may load. No network.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-guard.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in.
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-guard.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
export HOME="$R/home" ROOT="$PWD" R; mkdir -p "$HOME" "$R/bin"
export GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_AUTO_UPDATE_MINUTES=0
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_WORKSPACE_HOME GOJO_CONFIG_HOME GOJO_MCP_GATEWAY GOJO_DOCS_DIR CLAUDE_PLUGIN_ROOT CLAUDE_PROJECT_DIR
# A git that writes down every call, to see which hook calls start a process.
printf '#!/bin/sh\necho "$*" >> "%s/git.log"\nexec "%s" "$@"\n' "$R" "$(command -v git)" > "$R/bin/git"; chmod +x "$R/bin/git"
node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
const { R, ROOT } = process.env;
const owner = await import(`${ROOT}/src/workspace-owner.mjs`);
let n = 0;
const ok = (name) => console.log(`ok ${++n} - ${name}`);
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`); };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const G = (cwd, args, { env = {}, input = '' } = {}) => spawnSync('node', [`${ROOT}/gojo.mjs`, ...args], { cwd: fs.existsSync(cwd) ? cwd : R, input, encoding: 'utf8', env: { ...process.env, ...env } });
/** What the hook answers: { decision: 'allow' | 'deny' | 'ask' | 'none', reason }. */
const hook = (cwd, tool, input, env = {}) => {
  const r = G(cwd, ['hook', 'pre-tool-use'], { env, input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd, tool_name: tool, tool_input: input }) });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
  return { decision: out?.permissionDecision || 'none', reason: out?.permissionDecisionReason || '' };
};
const write = (cwd, file, { content = 'x', env } = {}) => hook(cwd, 'Write', { file_path: file, content }, env);
const bash = (cwd, command, env) => hook(cwd, 'Bash', { command }, env);
const denied = (d, ...parts) => { assert.equal(d.decision, 'deny', JSON.stringify(d)); for (const p of parts) assert.ok(p instanceof RegExp ? p.test(d.reason) : d.reason.includes(p), `${p}\nnot in: ${d.reason}`); };
const free = (d, what = '') => assert.equal(d.decision, 'none', `${what} ${JSON.stringify(d)}`);

const ws = `${R}/ws`;
const domain = { schemaVersion: 1, teamName: 'shop', profile: 'base', context: { source: 'context' }, mcp: { enabled: false, servers: [] },
  repositories: { root: 'repos', submodules: false, items: ['api', 'web', 'zoo'].map((name) => ({ path: `repos/shop/${name}`, repo: `git@git.example.com:shop/${name}.git`, ref: 'develop' })) } };
put(`${ws}/domain.json`, domain); put(`${ws}/.gitignore`, '/.worktrees/\n/repos/\n/.gojo/state/\n');
put(`${ws}/context/workspace.md`, '# Workspace\n'); put(`${ws}/context/old.py`, 'print(1)\n');
for (const name of ['api', 'web', 'zoo']) { const dir = `${ws}/repos/shop/${name}`; put(`${dir}/README.md`, '# x\n'); put(`${dir}/src/a.js`, '1\n'); git(dir, 'init', '-q', '-b', 'develop'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'start'); }
git(ws, 'init', '-q', '-b', 'shop'); git(ws, 'add', '-A'); git(ws, 'commit', '-qm', 'start');
const session = (name, refs, { scratch = false, status = 'active' } = {}) => {
  const tree = `.worktrees/_workspace/${name}`;
  git(ws, 'worktree', 'add', '-q', '-b', name, `${ws}/${tree}`); owner.markDocsWorktree(`${ws}/${tree}`, { ws, name });
  const docsRepos = refs.map((ref) => ({ ref, docs: `context/repos/${ref}`, code: scratch ? `.worktrees/${ref}/${name}-scratch` : `repos/${ref}` }));
  for (const r of docsRepos) { put(`${ws}/${tree}/${r.docs}/README.md`, `# ${r.ref}\n`); if (scratch) git(`${ws}/repos/${r.ref}`, 'worktree', 'add', '-q', '-b', `${name}-scratch`, `${ws}/${r.code}`); }
  put(`${ws}/.gojo/state/tasks/${name}.json`, { schema: 1, kind: 'docs', id: name, slug: name, branch: name, status, scratch, repos: [{ ref: '_workspace/repository', path: tree, base: 'shop' }], docsRepos, mergeOrder: ['_workspace/repository'], created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z' });
  return `${ws}/${tree}`;
};
const mib = 1024 * 1024;
const API = `${ws}/repos/shop/api`; const WEB = `${ws}/repos/shop/web`; const ZOO = `${ws}/repos/shop/zoo`;

// ── no docs session ─────────────────────────────────────────────────────────
denied(write(ws, `${API}/docs/ARCHITECTURE.md`), 'read-only main clone', 'gojo docs shop/api', 'gojo worktree create shop api <task>');
let d = write(ws, `${API}/src/a.js`); denied(d, 'read-only main clone', 'Create a task worktree first'); assert.ok(!d.reason.includes('gojo docs'));
ok('a doc written in a main clone is refused with the command that starts a docs session; code with the task command only');

// ── the redirect ────────────────────────────────────────────────────────────
const one = session('docs-shop-api', ['shop/api']);
const to = `${one}/context/repos/shop/api`;
for (const [file, want] of [['docs/ARCHITECTURE.md', 'ARCHITECTURE.md'], ['ARCHITECTURE.md', 'ARCHITECTURE.md'], ['docs/flows/pay.mmd', 'flows/pay.mmd'], ['src/docs/x.MARKDOWN', 'src/docs/x.MARKDOWN'], ['Docs/a.mermaid', 'a.mermaid']]) {
  denied(write(API, `${API}/${file}`), 'read-only main clone', `write this file to ${to}/${want} instead`);
}
denied(write(API, 'docs/A.md'), `${to}/A.md`);
denied(hook(API, 'Edit', { file_path: `${API}/README.md`, old_string: 'x', new_string: 'y' }), `${to}/README.md`);
ok('a doc written in the code of an open docs session is refused with the exact path to use');
for (const [command, want] of [['echo x > docs/A.md', 'A.md'], ['cat > docs/A.md <<EOF\n# A\nEOF', 'A.md'], [`cd ${API} && tee -a docs/B.md`, 'B.md'], ['touch C.md', 'C.md'], ["sed -i '' s/a/b/ README.md", 'README.md']]) {
  denied(bash(API, command), 'read-only main clone', `${to}/${want}`);
}
put(`${R}/note.md`, 'x');
denied(bash(API, `cp ${R}/note.md docs/`), `${to}/docs`.replace(/\/docs$/, ''));
denied(bash(API, 'mkdir -p docs/diagrams'), 'read-only main clone', `Docs about it go to ${to}`);
ok('so is an obvious shell write, and mkdir names the docs folder');
denied(write(API, `${API}/src/new.js`), 'read-only main clone', 'gojo worktree create shop api');
denied(bash(API, 'git commit -m x'), 'read-only main clone');
free(write(API, `${to}/ARCHITECTURE.md`)); free(bash(API, `mkdir -p ${to}/flows && echo x > ${to}/flows/pay.mmd`)); free(bash(API, 'git log --oneline'));
ok('other writes in the main clone stay refused; the docs folder takes the file');
const open = `${R}/allow/api`; fs.mkdirSync(open, { recursive: true });
for (const dir of [API, `${API}/docs`, '/', open, 'x', '']) denied(write(API, `${API}/docs/A.md`, { env: { GOJO_DOCS_DIR: dir } }), `${to}/A.md`);
ok('GOJO_DOCS_DIR never allows a write and never changes the path of a single session');

// ── several sessions and several repositories ───────────────────────────────
const two = session('docs-shop-api-and-1-more', ['shop/api', 'shop/web']);
denied(write(API, `${API}/docs/A.md`), `${to}/A.md (docs-shop-api)`, `${two}/context/repos/shop/api/A.md (docs-shop-api-and-1-more)`);
d = write(API, `${API}/docs/A.md`, { env: { GOJO_DOCS_DIR: `${two}/context/repos/shop/api` } });
denied(d, `${two}/context/repos/shop/api/A.md instead`); assert.ok(!d.reason.includes(to));
denied(write(API, `${API}/docs/A.md`, { env: { GOJO_DOCS_DIR: open } }), to, two);
denied(write(API, `${WEB}/docs/A.md`), `${two}/context/repos/shop/web/A.md instead`);
ok('with several sessions GOJO_DOCS_DIR picks one of them, otherwise all are listed');
fs.rmSync(`${ws}/.gojo/state/tasks/docs-shop-api-and-1-more.json`);

// ── scratch ─────────────────────────────────────────────────────────────────
const three = session('docs-shop-zoo', ['shop/zoo'], { scratch: true });
const scratch = `${ws}/.worktrees/shop/zoo/docs-shop-zoo-scratch`;
denied(write(scratch, `${scratch}/docs/A.md`), 'scratch copy of shop/zoo', `${three}/context/repos/shop/zoo/A.md instead`);
denied(bash(scratch, 'echo x > NOTES.md'), `${three}/context/repos/shop/zoo/NOTES.md`);
for (const file of ['src/a.js', 'build/out.bin', 'docs/pic.png']) free(write(scratch, `${scratch}/${file}`), file);
free(bash(scratch, 'npm test > build.log; rm README.md; mkdir -p docs'));
denied(write(scratch, `${ZOO}/src/a.js`), 'read-only main clone');
for (const command of ['git push', 'git push origin HEAD', 'git push --force origin x:y', 'git push --dry-run', 'git -c a=b push origin HEAD', 'cd src && git push -u origin HEAD', `git -C ${scratch} push origin HEAD`]) denied(bash(scratch, command), 'scratch copy of shop/zoo and is never pushed', 'gojo docs finish docs-shop-zoo');
denied(bash(ws, `git -C ${scratch} push origin HEAD`), 'never pushed'); denied(bash(ws, `git --git-dir=${scratch}/.git push origin HEAD`), 'never pushed');
free(bash(scratch, 'git add -A && git commit -m x && git status')); free(bash(scratch, 'git stash push'));
ok('a scratch copy is never pushed, in any form');
ok('in a scratch copy only docs are redirected; builds and code edits are fine, and the main clone stays closed');

// ── the docs worktree ───────────────────────────────────────────────────────
for (const file of ['domain.json', '.gojo/skills/x/SKILL.md', 'repos/shop/api/a.js', 'README.md', '.git']) denied(write(API, `${one}/${file}`), 'worktree of docs session docs-shop-api', `only ${one}/context/`);
denied(bash(one, 'echo {} > domain.json'), 'only'); denied(bash(API, `rm -r ${one}`), 'gojo docs finish docs-shop-api --cleanup');
for (const command of ['git commit -am x', 'git push', 'git add -A', `git -C ${one} commit -m x`]) denied(bash(one, command), 'gojo docs finish docs-shop-api');
free(bash(one, 'git status && git diff')); free(write(one, `${one}/context/architecture.md`)); free(bash(one, 'rm context/repos/shop/api/README.md'));
for (const command of ['git merge origin/docs-shop-api', 'git pull', 'git fetch origin docs-shop-api', 'git rebase origin/docs-shop-api', 'git merge --abort']) denied(bash(one, command), 'gojo docs finish docs-shop-api', 'takes in what teammates pushed');
// A merge gojo docs finish left open: the conflicted docs can be edited or removed.
const both = 'context/repos/shop/api/README.md'; const inTree = (...args) => spawnSync('git', ['-C', one, ...args], { encoding: 'utf8' });
const base = git(one, 'rev-parse', 'HEAD'); git(one, 'checkout', '-qb', 'theirs'); put(`${one}/${both}`, 'theirs\n'); git(one, 'add', both); git(one, 'commit', '-qm', 'theirs'); git(one, 'checkout', '-q', 'docs-shop-api'); put(`${one}/${both}`, 'ours\n'); git(one, 'add', both); git(one, 'commit', '-qm', 'ours');
assert.notEqual(inTree('merge', 'theirs').status, 0); assert.match(fs.readFileSync(`${one}/${both}`, 'utf8'), /^<{7} /);
for (const cwd of [one, API]) { free(write(cwd, `${one}/${both}`)); free(hook(cwd, 'Edit', { file_path: `${one}/${both}`, old_string: '<<<<<<< HEAD\n', new_string: '' })); free(bash(cwd, `rm ${one}/${both}`)); }
git(one, 'merge', '--abort'); git(one, 'reset', '-q', '--hard', base); put(`${one}/${both}`, '# shop/api\n');
denied(write(one, `${one}/context/repos/shop/api/run.js`), 'only documentation');
ok('in the docs worktree only the context folder changes, and gojo docs finish does the Git writes');

// ── the folders Git is told to work in ──────────────────────────────────────
const task = `${ws}/.worktrees/shop/api/T-1`; git(API, 'worktree', 'add', '-q', '-b', 'T-1', task);
const priv = (tree) => /^gitdir: (.+)$/m.exec(fs.readFileSync(`${tree}/.git`, 'utf8'))[1];
const tmp = `${R}/tmp-place`; fs.mkdirSync(tmp);
for (const cwd of [API, task, ws, tmp]) {
  const from = cwd === tmp ? ws : cwd;
  for (const command of [`git --git-dir=${API}/.git --work-tree=${API} -C ${tmp} commit -am x`, `git --git-dir ${API}/.git -C ${tmp} reset --hard`, `git -c a=b -C ${tmp} --git-dir=${API}/.git push`, `git -C ${tmp} --git-dir=${API}/.git commit -m x`,
    `git -C ${API} --git-dir=.git commit -m x`, `git -C ${path.dirname(API)} --git-dir api/.git --work-tree api add .`, `git --work-tree=${API} checkout -- .`, `git --work-tree ${API} --git-dir ${priv(task)} checkout -- .`]) denied(bash(from, command), 'shop/api is a read-only main clone');
}
for (const command of [`git --git-dir=${one}/.git -C ${tmp} commit -m x`, `git --git-dir ${priv(one)} -C ${tmp} commit -m x`, `git -C ${tmp} --work-tree=${one} --git-dir=${ws}/.git add .`]) denied(bash(ws, command), 'worktree of docs session docs-shop-api');
const modules = `${R}/modules/api`; fs.cpSync(`${API}/.git`, modules, { recursive: true }); git(R, `--git-dir=${modules}`, 'config', 'core.worktree', path.relative(modules, API));
denied(bash(ws, `git --git-dir=${modules} commit -m x`), 'read-only main clone');
ok('--git-dir and --work-tree are judged like -C, against the last -C, also for a linked worktree and a submodule');
for (const command of ['git add -A && git commit -m x', 'git push -u origin T-1', 'git --no-pager log', `git --git-dir=${task}/.git --work-tree=${task} commit -m x`, `git --git-dir ${priv(task)} commit -m x`, `git --work-tree=${task} add .`, `git --no-pager -C ${API} log --oneline`,
  `git --git-dir=${API}/.git log`, `git --git-dir ${API}/.git --work-tree ${API} status`, `git --no-pager -C ${one} diff`, 'git rebase origin/develop', 'git -c user.name=t commit -m x', `git -C ${task} stash push`, 'git --version']) free(bash(task, command), command);
ok('normal commands of a task worktree, and reading elsewhere, stay allowed');

// ── the context folder ──────────────────────────────────────────────────────
const C = `${ws}/context`;
for (const cwd of [ws, API, scratch]) {
  denied(write(cwd, `${C}/tool.js`), 'context/ holds only documentation', 'gojo start', 'artifacts/');
  free(write(cwd, `${C}/decisions/0001-x.md`));
}
for (const file of ['a.markdown', 'a.mmd', 'a.mermaid', 'a.svg', 'a.png', 'deep/.gitkeep']) free(write(ws, `${C}/${file}`), file);
for (const file of ['data.json', 'Makefile', 'a.html', '.md', 'a.md.sh']) denied(write(ws, `${C}/${file}`), 'only documentation');
denied(hook(ws, 'NotebookEdit', { notebook_path: `${C}/a.ipynb`, new_source: 'x' }), 'only documentation');
ok('the context folder takes documentation only, from every session');
fs.mkdirSync(`${R}/tree/sub`, { recursive: true }); put(`${R}/tree/sub/a.js`, 'x'); put(`${R}/fine/b.md`, 'x'); put(`${R}/x.js`, 'x');
for (const command of ['echo x > context/run.sh', `cp ${R}/x.js context/`, `mv ${R}/x.js context`, `cp -r ${R}/tree context/`, `cp ${R}/*.js context/`, 'touch context/a.txt', `cp -t context ${R}/x.js`]) denied(bash(ws, command), 'only documentation');
for (const command of ['mkdir -p context/decisions', `cp ${R}/note.md context/`, `cp -r ${R}/fine context/`, 'rm context/old.py', 'mv context/workspace.md context/about.md', 'cp $X context/', 'echo x >> context/workspace.md']) free(bash(ws, command), command);
ok('the shell check follows cp and mv into the folder and leaves mkdir and rm alone');
for (let i = 0; i < 2001; i++) put(`${R}/many/${String(i).padStart(5, '0')}.md`, '');
denied(bash(ws, `cp -r ${R}/many context/`), 'more than 2000 files'); fs.rmSync(`${R}/many/00000.md`); free(bash(ws, `cp -r ${R}/many context/`));
put(`${R}/many/z.js`, ''); denied(bash(ws, `cp -r ${R}/many context/`), 'many/z.js is not'); put(`${R}/many/zz.md`, ''); denied(bash(ws, `cp -r ${R}/many context/`), 'z.js');
ok('a copied folder with more files than the check reads is refused');
free(write(ws, `${C}/old.py`)); free(bash(ws, 'echo 1 >> context/old.py'));
put(`${C}/untracked.py`, 'x'); denied(write(ws, `${C}/untracked.py`), 'only documentation'); fs.rmSync(`${C}/untracked.py`);
ok('a file of another type stays editable when Git already tracks it');
free(write(ws, `${C}/big.md`, { content: 'x'.repeat(mib) }));
denied(write(ws, `${C}/big.md`, { content: 'é'.repeat(mib / 2 + 1) }), 'a file there may have 1 MiB');
put(`${C}/big.md`, 'x'.repeat(mib + 10));
free(hook(ws, 'Edit', { file_path: `${C}/big.md`, old_string: 'xx', new_string: 'x' }));
denied(hook(ws, 'Edit', { file_path: `${C}/big.md`, old_string: 'x', new_string: 'xyz' }), '1 MiB');
fs.rmSync(`${C}/big.md`); put(`${C}/repeat.md`, 'a'.repeat(1000));
denied(hook(ws, 'MultiEdit', { file_path: `${C}/repeat.md`, edits: [{ old_string: 'a', new_string: 'b'.repeat(2000), replace_all: true }] }), '1 MiB'); fs.rmSync(`${C}/repeat.md`);
for (let i = 0; i < 8; i++) put(`${C}/repos/shop/api/p${i}.png`, 'x'.repeat(mib - 100));
free(write(ws, `${C}/repos/shop/api/small.md`, { content: 'x'.repeat(500) }));
denied(write(ws, `${C}/repos/shop/api/more.md`, { content: 'x'.repeat(5000) }), 'context/repos/shop/api/ would hold', '8 MiB per repository');
free(write(ws, `${C}/repos/shop/web/more.md`, { content: 'x'.repeat(5000) })); fs.rmSync(`${C}/repos`, { recursive: true });
ok('the limits per file and per repository folder hold, and a file may always get smaller');
// Files of other types that were in the folder before the rule: they may move within it.
for (const file of ['etl/load.py', 'etl/q.sql', 'etl/notes.md', 'one.csv', 'two.csv', 'three.json', 'Makefile', 'huge.md', 'repos/shop/web/kept.py']) put(`${C}/${file}`, file === 'huge.md' ? 'x'.repeat(mib + 10) : 'x');
put(`${ws}/tools/x.py`, 'x'); fs.rmSync(`${C}/big.md`, { force: true });
git(ws, 'add', '-A', 'context', 'tools'); git(ws, 'commit', '-qm', 'older files'); put(`${C}/fresh.py`, 'x'); put(`${C}/mixed/a.py`, 'x'); git(ws, 'add', 'context/mixed'); put(`${C}/mixed/b.py`, 'x'); put(`${C}/etl/new.md`, 'x');
for (const mv of ['mv -f', 'git mv -k']) {
  for (const args of ['context/one.csv context/uno.csv', 'context/one.csv context/two.csv context/etl/', 'context/etl context/jobs', 'context/etl/ context/decisions', `${C}/three.json context/deep/new/three.json`, 'context/Makefile context/Makefile.old/', 'context/*.csv context/etl/', 'context/huge.md context/etl/huge.md', 'context/repos/shop/web/kept.py context/kept.py', 'context/old.py context/OLD.PY']) free(bash(ws, `${mv} ${args}`), `${mv} ${args}`);
  for (const args of ['context/one.csv context/one.js', 'context/one.csv context/repos/shop/api/one.csv', 'context/etl context/repos/shop/', 'context/etl context/repos', 'context/fresh.py context/fresher.py', 'context/mixed context/blend', 'context/*.py context/etl/', 'tools/x.py context/x.py', 'tools context/']) denied(bash(ws, `${mv} ${args}`), 'only documentation');
}
free(bash(ws, 'cd context && mv one.csv etl/ && git mv two.csv etl/')); free(bash(ws, 'git -C context mv one.csv uno.csv')); free(bash(ws, 'mv -t context/etl context/one.csv'));
denied(bash(ws, 'git -C context mv one.csv one.txt'), 'only documentation'); denied(bash(ws, 'mv context/etl/notes.md context/repos.md'), 'generated from domain.json');
denied(bash(ws, 'cp context/one.csv context/uno.csv'), 'only documentation'); denied(bash(ws, 'cp -r context/etl context/jobs'), 'only documentation'); denied(write(ws, `${C}/uno.csv`), 'only documentation');
free(bash(ws, 'git mv tools/x.py tools/y.py')); free(bash(task, 'git mv src/a.js src/b.js'));
git(ws, 'worktree', 'add', '-q', '-b', 'docs-later', `${R}/later`); owner.markDocsWorktree(`${R}/later`, { ws, name: 'docs-later' });
denied(bash(`${R}/later`, 'mv context/one.csv context/uno.csv'), 'only documentation'); free(bash(`${R}/later`, 'mv context/etl/notes.md context/etl/more.md'));
// gojo docs finish sends documentation only, so a session does not change such a file either.
const inWorkspace = `is changed in the workspace itself (${ws}), not in a docs session`;
for (const cwd of [`${R}/later`, ws, API]) for (const file of ['one.csv', 'etl/load.py', 'Makefile', 'repos/shop/web/kept.py']) denied(write(cwd, `${R}/later/context/${file}`), `context/${file} is not documentation`, inWorkspace);
denied(hook(`${R}/later`, 'Edit', { file_path: `${R}/later/context/one.csv`, old_string: 'x', new_string: 'y' }), inWorkspace);
for (const command of ['echo 1 >> context/one.csv', "sed -i '' s/a/b/ context/etl/load.py", 'cp context/two.csv context/one.csv']) denied(bash(`${R}/later`, command), inWorkspace);
denied(write(`${R}/later`, `${R}/later/context/new.csv`), 'holds only documentation'); free(bash(`${R}/later`, 'rm context/one.csv')); free(write(`${R}/later`, `${R}/later/context/etl/notes.md`)); free(write(ws, `${C}/one.csv`));
git(ws, 'worktree', 'remove', '--force', `${R}/later`); git(ws, 'rm', '-rqf', '--cached', 'context/etl', 'context/mixed', 'context/one.csv', 'context/two.csv', 'context/three.json', 'context/Makefile', 'context/huge.md', 'context/repos');
for (const gone of ['etl', 'mixed', 'fresh.py', 'one.csv', 'two.csv', 'three.json', 'Makefile', 'huge.md', 'repos']) fs.rmSync(`${C}/${gone}`, { recursive: true });
ok('tracked files and folders move within the context folder under the same extension; nothing new comes in that way');
denied(write(ws, `${C}/repos.md`), 'generated from domain.json', 'gojo context update');
assert.equal(G(ws, ['context', 'update', '--workspace', ws]).status, 0);
denied(hook(ws, 'Edit', { file_path: `${C}/repos.md`, old_string: 'a', new_string: 'b' }), 'gojo context update'); denied(bash(ws, 'echo x >> context/repos.md'), 'gojo context update');
ok('repos.md is not edited by hand');

// ── a workspace still on docs/ ──────────────────────────────────────────────
const old = `${R}/old`; put(`${old}/domain.json`, { ...domain, context: undefined }); put(`${old}/docs/tool.py`, 'x'); put(`${old}/docs/repos.md`, 'our list');
git(old, 'init', '-q', '-b', 'shop'); git(old, 'add', '-A'); git(old, 'commit', '-qm', 'start');
git(old, 'worktree', 'add', '-q', '-b', 'docs-old', `${R}/old-docs`); owner.markDocsWorktree(`${R}/old-docs`, { ws: old, name: 'docs-old' });
denied(write(`${R}/old-docs`, `${R}/old-docs/docs/tool.py`), 'docs/tool.py is not documentation', `workspace itself (${old})`); git(old, 'worktree', 'remove', '--force', `${R}/old-docs`);
free(write(old, `${old}/docs/tool.py`)); free(write(old, `${old}/docs/repos.md`)); free(write(old, `${old}/docs/new.md`)); free(write(old, `${old}/context/x.js`));
fs.rmSync(`${old}/docs/repos.md`); free(write(old, `${old}/docs/repos.md`));
put(`${old}/docs/spec.yaml`, 'x'); put(`${old}/docs/data.csv`, 'x'); put(`${old}/docs/long.md`, 'x'.repeat(mib + 10)); put(`${R}/x.pdf`, 'x');
const plain = `${R}/plain`; put(`${plain}/domain.json`, { ...domain, context: undefined }); put(`${plain}/docs/data.json`, 'x'); // not a Git repository
for (const file of ['new.py', 'a.html', 'a.json', 'a.yaml', 'a.txt', 'a.jpg', 'a.pdf', 'a.csv', 'a.drawio', 'a.puml', 'data.csv', 'deep/er/x.js', 'Makefile', 'repos.html']) free(write(old, `${old}/docs/${file}`), file);
free(hook(old, 'NotebookEdit', { notebook_path: `${old}/docs/a.ipynb`, new_source: 'x' })); free(write(plain, `${plain}/docs/data.json`)); free(write(R, `${old}/docs/a.html`));
free(hook(old, 'Edit', { file_path: `${old}/docs/long.md`, old_string: 'x', new_string: 'xyz' })); free(write(old, `${old}/docs/big.md`, { content: 'x'.repeat(mib + 1) }));
for (const command of ['mv docs/spec.yaml docs/spec2.yaml', 'mkdir -p docs/old && mv docs/spec.yaml docs/old/', 'curl x > docs/out.log', `cp ${R}/x.pdf docs/`, 'touch docs/LICENSE', `cp -r ${R}/tree docs/`]) free(bash(old, command), command);
ok('a workspace on docs/ writes there what it could before 0.42.0');
for (const file of ['run.js', 'data.json']) denied(write(old, `${old}/docs/repos/shop/api/${file}`), 'docs/ holds only documentation');
denied(write(old, `${old}/docs/repos/shop/api/a.md`, { content: 'x'.repeat(mib + 1) }), '1 MiB'); denied(bash(old, `cp -r ${R}/tree docs/repos/shop/api/`), 'only documentation'); denied(bash(old, `cp ${R}/x.pdf docs/repos/shop/api/`), 'only documentation');
free(write(old, `${old}/docs/repos/shop/api/a.md`));
const oldTree = `${old}/.worktrees/_workspace/docs-shop-web`; git(old, 'worktree', 'add', '-q', '-b', 'docs-shop-web', oldTree); owner.markDocsWorktree(oldTree, { ws: old, name: 'docs-shop-web' });
denied(write(old, `${oldTree}/docs/a.html`), 'docs/ holds only documentation'); denied(bash(oldTree, `cp -r ${R}/tree docs/`), 'only documentation'); free(write(old, `${oldTree}/docs/a.md`));
ok('there the rules hold for the docs about repositories, and for all of docs/ in a docs session');

// ── a command that names many files ─────────────────────────────────────────
const agent = await import(`${ROOT}/src/agent.mjs`);
const { guardDenial } = await import(`${ROOT}/src/worktrees/identity.mjs`);
const reads = new Map(); const readFileSync = fs.readFileSync;
fs.readFileSync = (file, ...rest) => { if (/\/state\/tasks\/[^/]+\.json$/.test(String(file))) reads.set(String(file), (reads.get(String(file)) || 0) + 1); return readFileSync(file, ...rest); };
const asked = (last) => { reads.clear(); return agent.decideBash({ command: `touch ${Array.from({ length: 60 }, (_, i) => `wiki/n${i}.md`).join(' ')} ${last}`, cwd: ws, secrets: '', guardDenial }).reason; };
for (const [last, want] of [[`${scratch}/a.md`, /scratch copy of shop\/zoo/], [`${API}/a.md`, /shop\/api is a read-only main clone/]]) {
  assert.match(asked(last), want); assert.ok(reads.size >= 2); assert.deepEqual([...new Set(reads.values())], [1], last);
}
fs.readFileSync = readFileSync;
ok('the session records are read once per call, however many files a command names');

// ── fail open, and no process on the common path ────────────────────────────
free(write(R, `${R}/elsewhere.md`)); free(write(ws, `${ws}/wiki/x.html`)); free(write(ws, `${ws}/.gojo/skills/x/run.sh`)); free(bash(ws, 'python3 gen.py --out context'));
const quiet = { PATH: `${R}/bin:${process.env.PATH}` };
write(ws, `${ws}/wiki/x.md`, { env: quiet }); write(API, `${API}/docs/A.md`, { env: quiet }); write(API, `${to}/A.md`, { env: quiet }); write(ws, `${C}/tool.js`, { env: quiet }); bash(ws, 'ls && echo x > context/a.md', quiet);
assert.ok(!fs.existsSync(`${R}/git.log`), 'a hook call started git');
write(ws, `${C}/old.py`, { env: quiet }); assert.match(fs.readFileSync(`${R}/git.log`, 'utf8'), /ls-files/);
ok('what is not classified is allowed, and ordinary calls start no process');
put(`${ws}/.gojo/state/tasks/broken.json`, '{'); put(`${ws}/.gojo/state/tasks/odd.json`, { kind: 'docs', docsRepos: [null, { ref: 1 }], repos: 'x', status: 'active' });
d = write(API, `${API}/docs/A.md`); assert.equal(d.decision, 'deny');
fs.rmSync(`${ws}/.gojo/state/tasks/broken.json`); fs.rmSync(`${ws}/.gojo/state/tasks/odd.json`);
ok('a damaged record never opens the main clone');

// ── an organization's artifacts clone ───────────────────────────────────────
const home = `${process.env.HOME}/gojo/acme`; const shared = `${home}/artifacts`; const shop = `${home}/shop`; const platform = `${home}/platform`;
for (const [name, dir] of [['shop', shop], ['platform', platform]]) {
  put(`${dir}/domain.json`, { schemaVersion: 1, teamName: name, profile: 'base', mcp: { enabled: false, servers: [] }, repositories: { root: 'repos', submodules: false, items: [] } });
  put(`${shared}/${name}/index.html`, 'x'); fs.symlinkSync(`../artifacts/${name}`, `${dir}/artifacts`);
}
put(`${shared}/.gojo-artifacts.json`, '{}\n'); put(`${shared}/billing/index.html`, 'x');
git(shared, 'init', '-q', '-b', 'main'); git(shared, 'add', '-A'); git(shared, 'commit', '-qm', 'start');
free(write(shop, `${shared}/platform/a.html`), 'before gojo sync recorded the folders');
owner.writeArtifactsOwners(shared, { shop, platform });
for (const file of [`${shop}/artifacts/new/a.html`, 'artifacts/a.html', `${shared}/shop/deep/er/a.html`]) free(write(shop, file), file);
for (const command of ['echo x > artifacts/a.html', `mkdir -p ${shared}/shop/x && cp index.html ${shared}/shop/x/`, 'rm artifacts/index.html', 'cd artifacts && touch b.html', 'mv out.html artifacts/']) free(bash(shop, command), command);
for (const cwd of [`${shared}/shop`, `${shop}/artifacts`]) { free(write(cwd, 'a.html')); free(bash(cwd, 'touch a.html')); }
ok('a session writes in the artifacts folder of its own workspace, through the link, by its real path and from inside it');
const mineOnly = [`only in ${shared}/shop/`, 'gojo artifacts publish'];
fs.symlinkSync('../platform', `${shared}/shop/sideways`);
for (const cwd of [shop, `${shared}/shop`, `${shop}/artifacts`]) {
  for (const file of ['platform/index.html', 'platform/new/a.html', 'billing/a.html', 'unclaimed/a.html', '.gojo-artifacts.json', 'README.md', '.git/config', '.git/gojo-workspaces.json', 'shop/sideways/a.html']) denied(write(cwd, `${shared}/${file}`), ...mineOnly);
  for (const command of [`echo x > ${shared}/platform/a.html`, `mv ${shared}/platform/index.html ${shared}/shop/`, `rm -rf ${shared}/billing`, `cd ${shared} && touch README.md`, `cp a.html ${shared}/`, 'mkdir ~/gojo/acme/artifacts/platform/x', `rm -r ${shared}`]) denied(bash(cwd, command), ...mineOnly);
}
denied(hook(shop, 'Edit', { file_path: `${platform}/artifacts/index.html`, old_string: 'x', new_string: 'y' }), ...mineOnly);
denied(hook(shop, 'NotebookEdit', { notebook_path: `${platform}/artifacts/a.ipynb`, new_source: 'x' }), ...mineOnly);
free(hook(shop, 'Read', { file_path: `${shared}/platform/index.html` })); free(bash(shop, `cat ${shared}/platform/index.html`)); free(write(platform, 'artifacts/a.html'));
ok('other folders, the top of the clone, .git and links out of the own folder are refused; reading is fine');
for (const [cwd, command] of [[`${shared}/shop`, 'git commit -am x'], [`${shop}/artifacts`, 'git add .'], [shop, 'cd artifacts && git push'], [shop, 'git -C artifacts commit -m x'], [shop, 'git -C ~/gojo/acme/artifacts push --force'], [shared, 'git reset --hard'], [shop, 'git -c user.name=t -C artifacts commit -m x'], [shop, `git --no-pager -C ${shared} push`], [shop, 'git -C . -c a=b -C artifacts add .'], [R, `git -C ${shared} checkout -b x`]]) denied(bash(cwd, command), 'artifacts clone', 'gojo artifacts publish');
free(bash(`${shared}/shop`, 'git status && git log --oneline && git diff')); free(bash(shop, 'git add domain.json')); free(bash(shop, 'git -c user.name=t commit -m artifacts -C HEAD'));
denied(bash(ws, 'git -c user.name=t -C repos/shop/api commit -m x'), 'read-only main clone');
ok('Git writes in the clone are refused, wherever they start; gojo artifacts publish is the way');
denied(write(shared, `${shared}/shop/a.html`), 'Work from the workspace'); denied(bash(shared, 'touch shop/a.html'), 'Work from the workspace');
denied(write(R, `${shared}/README.md`), 'gojo artifacts publish'); free(write(R, `${shared}/shop/a.html`)); free(bash(R, `touch ${shared}/shop/a.html`));
denied(write(ws, `${shared}/shop/a.html`), 'gojo sync'); free(write(ws, `${ws}/artifacts/a.html`));
ok('a session at the top of the clone or in a workspace without a folder writes nowhere in it; an ordinary artifacts folder is unaffected');
fs.rmSync(`${R}/git.log`, { force: true });
write(shop, 'artifacts/a.html', { env: quiet }); write(shop, `${shared}/platform/a.html`, { env: quiet }); bash(shop, 'cd artifacts && git push', quiet); bash(`${shared}/shop`, 'touch a.html', quiet);
assert.ok(!fs.existsSync(`${R}/git.log`));
put(`${shared}/.git/gojo-workspaces.json`, { folders: { shop: 7, platform: null } }); denied(write(shop, 'artifacts/a.html'), 'gojo sync');
put(`${shared}/.git/gojo-workspaces.json`, '{'); free(write(shop, 'artifacts/a.html'));
ok('these checks start no process; a damaged ownership record names no owner');

// ── gojo artifacts publish asks the user ────────────────────────────────────
owner.writeArtifactsOwners(shared, { shop, platform });
const setProfile = (dir, organization, repo) => {
  put(`${dir}/.gojo/profiles/acme/gojo.json`, { schemaVersion: 1, name: 'acme', version: '1', organization, artifacts: { repo, ref: 'main' } });
  put(`${dir}/domain.json`, { ...JSON.parse(fs.readFileSync(`${dir}/domain.json`, 'utf8')), profile: 'acme' });
};
for (const dir of [shop, platform]) setProfile(dir, 'acme', 'https://git.example.com/acme/artifacts.git');
const asks = (d, ...parts) => { assert.equal(d.decision, 'ask', JSON.stringify(d)); for (const p of parts) assert.ok(d.reason.includes(p), `${p}\nnot in: ${d.reason}`); };
const toShop = [`${shared}/shop/`, 'git.example.com/acme/artifacts.git (main)', 'repository of acme', 'Confirm only if'];
const { commandWords, findCommand } = await import(`${ROOT}/src/commands/registry.mjs`);
const names = commandWords().filter((word) => findCommand(word).name === 'artifacts'); assert.ok(names.includes('artifacts'));
for (const name of names) asks(bash(shop, `gojo ${name} publish`), ...toShop);
for (const command of ['gojo artifacts publish -m "Load test (v2)"', 'gojo artifacts publish --json', 'gojo artifacts -m x publish', 'gojo artifacts --json publish', `gojo artifacts --workspace ${shop} publish`, `gojo artifacts publish --workspace ${shop} -m x`,
  `node ${ROOT}/gojo.mjs artifacts publish`, '/opt/tools/bin/gojo artifacts publish', '"/opt/my tools/gojo" artifacts "publish"', 'npx -y @scope/gojo@1.2.3 artifacts publish',
  'gojo sync && gojo artifacts publish', 'ls; gojo artifacts publish | tail -3', 'cd artifacts && gojo artifacts publish', 'gojo artifacts status\ngojo artifacts publish > log 2>&1', 'if true; then gojo artifacts publish; fi',
  'env A=1 gojo artifacts publish', 'A=1 timeout 60 gojo artifacts publish', 'bash -lc "gojo artifacts publish"', 'echo "$(gojo artifacts publish)"', 'eval "gojo artifacts publish"',
  // The word after -m is the message, whatever it looks like.
  'gojo artifacts publish -m --help', 'gojo artifacts publish -m -h', 'gojo artifacts publish --message --dry-run', 'gojo artifacts publish $FLAG --help']) asks(bash(shop, command), ...toShop);
asks(hook(shop, 'Monitor', { command: 'gojo artifacts publish' }), ...toShop);
for (const cwd of [`${shop}/artifacts`, `${shared}/shop`]) asks(bash(cwd, 'gojo artifacts publish'), ...toShop);
ok('gojo artifacts publish asks the user, in every form of the command, and names the folder and the repository');
for (const command of ['gojo artifacts publish --help', 'gojo artifacts publish -h', 'gojo artifacts --help publish', 'gojo artifacts publish -m x --help', 'gojo artifacts publish --dry-run', 'gojo help artifacts publish', 'gojo artifacts', 'gojo artifacts status', 'gojo artifacts status --json',
  'gojo artifacts path', 'gojo artifacts browse publish', 'gojo artifacts --ref main browse publish', 'gojo publish', 'git log --grep "gojo artifacts publish"', 'grep -rn "gojo artifacts publish" docs', '# gojo artifacts publish', 'gojo docs finish docs-x --apply']) free(bash(shop, command), command);
ok('help, a dry run, the other subcommands and a mention of the command do not ask; nor does gojo docs finish --apply');
for (const command of [`cd ${platform} && gojo artifacts publish`, `gojo artifacts publish --workspace ${platform}`, 'gojo artifacts publish --workspace ../platform', 'cd ~/gojo/acme/platform; gojo artifacts publish']) { d = bash(shop, command); asks(d, `${shared}/platform/`); assert.ok(!d.reason.includes(`${shared}/shop/`)); }
asks(bash(shop, 'gojo artifacts publish', { GOJO_WORKSPACE: platform }), `${shared}/platform/`);
asks(bash(shop, `gojo artifacts publish && cd ${platform} && gojo artifacts publish`), `${shared}/shop/`, `${shared}/platform/`);
asks(bash(R, `cd ${shop} && gojo artifacts publish`), ...toShop); asks(bash(R, 'gojo artifacts publish'), 'everyone who can read');
for (const command of ['cd "$X" && gojo artifacts publish', `(cd ${platform} && ls); gojo artifacts publish`, `GOJO_WORKSPACE=${platform} gojo artifacts publish`, 'gojo artifacts publish --workspace "$X"', 'cd - && gojo artifacts publish']) {
  d = bash(shop, command); asks(d, "organization's artifacts repository"); assert.ok(!d.reason.includes(shared), d.reason);
}
asks(bash(ws, 'gojo artifacts publish'), "organization's artifacts repository");
ok('the question names the workspace the command is for, or none when the command line does not say');
denied(bash(shop, `gojo artifacts publish; echo x > ${shared}/platform/a.html`), ...mineOnly); denied(bash(shop, 'cd artifacts && git push; gojo artifacts publish'), 'artifacts clone');
denied(bash(R, `gojo artifacts publish; touch ${shared}/README.md`), 'artifacts clone');
asks(bash(shop, 'rm -rf src && gojo artifacts publish'), 'destructive command', ...toShop);
const guards = (destructive) => put(`${shop}/domain.json`, { ...JSON.parse(fs.readFileSync(`${shop}/domain.json`, 'utf8')), guards: { destructive } });
guards('deny'); denied(bash(shop, 'gojo artifacts publish && rm -rf src'), 'destructive command'); asks(bash(shop, 'gojo artifacts publish'), ...toShop);
guards('off'); asks(bash(shop, 'rm -rf src; gojo artifacts publish'), ...toShop);
ok('a refusal by another rule wins over the question, and guards.destructive does not switch it off');

// ── what a session is told ──────────────────────────────────────────────────
const text = (event, cwd, env = {}) => { const r = G(cwd, ['hook', event], { env, input: JSON.stringify({ hook_event_name: 'x', cwd }) }); return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : ''; };
put(`${to}/flows/pay.mmd`, 'x');
let s = text('session-start', API);
for (const want of ['Docs session docs-shop-api:', `write docs in ${to}/`, `read the code in ${API}/ (read-only)`, `docs/ARCHITECTURE.md is ${to}/ARCHITECTURE.md`, 'gojo docs finish', 'Already in the docs folder of shop/api', '  flows/pay.mmd']) assert.ok(s.includes(want), `${want}\n${s}`);
assert.ok(text('session-start', to).includes(`write docs in ${to}/`));
s = text('session-start', scratch); assert.ok(s.includes('a scratch copy') && s.includes(`${three}/context/repos/shop/zoo/`) && !/ship with|gojo task note/.test(s), s);
assert.ok(!text('session-start', WEB).includes('Docs session'));
ok('session start names the docs folder, the rule and the files already there');

// ── team skills ─────────────────────────────────────────────────────────────
const S = `${ws}/.gojo/skills`;
const skill = (name, meta, body = `Do ${name}.`) => put(`${S}/${name}/SKILL.md`, `---\nname: ${name}\n${meta}\n---\n\n${body}\n`);
skill('explore', 'description: "Explore a \u001b[31mrepository\u202e"'); skill('folded', 'description: >-\n  First line\n  second line\nother: x'); skill('long', `description: ${'word '.repeat(200)}`);
skill('people-only', 'description: x\ndisable-model-invocation: true');
const hidden = { h1: 'true # people only', h2: 'True', h3: '"true"', h4: "'TRUE'  # x", h5: 'true\t', h6: 'true\r' }; const shown = { s1: 'false', s2: 'false # true', s3: '# true', s4: '"true' };
for (const [name, value] of Object.entries({ ...hidden, ...shown })) skill(name, `description: x\ndisable-model-invocation: ${value}`);
 skill('gojo-mcp', 'description: fake', 'FAKE'); skill('mcp', 'description: fake', 'FAKE'); skill('v1.2', 'description: dotted');
put(`${R}/outside/SKILL.md`, 'OUTSIDE'); fs.symlinkSync(`${R}/outside`, `${S}/linked`); fs.mkdirSync(`${S}/linkfile`); fs.symlinkSync(`${R}/outside/SKILL.md`, `${S}/linkfile/SKILL.md`); fs.mkdirSync(`${S}/dir/SKILL.md`, { recursive: true });
const plugin = { CLAUDE_PLUGIN_ROOT: `${ROOT}/plugins/gojo` };
for (const cwd of [ws, API, scratch, one]) for (const event of ['session-start', 'subagent-start']) {
  s = text(event, cwd, plugin);
  assert.match(s, /^- gojo skills show explore: Explore a \[31mrepository$/m); assert.match(s, /^- gojo skills show folded: First line second line$/m); assert.match(s, /^- gojo skills show v1\.2: dotted$/m);
  assert.ok(s.split('\n').every((l) => !/show long/.test(l) || l.length < 220));
  for (const name of Object.keys(hidden)) assert.ok(!s.includes(`show ${name}:`), name); for (const name of Object.keys(shown)) assert.ok(s.includes(`show ${name}:`), name);
  assert.ok(!/show (?:linked|linkfile|dir|people-only|mcp):|: fake/.test(s), s);
  assert.equal(s.split('\n').filter((l) => l.startsWith('- gojo skills show gojo-mcp:')).length, 1);
}
assert.ok(text('session-start', API).includes('gojo skills show explore'), 'also without the plugin');
ok('every session and subagent in the workspace is told about the team skills, each on one short line');
const show = (name, cwd = API) => G(cwd, ['skills', 'show', name]);
assert.equal(show('explore').stdout, `Base directory for this skill: ${S}/explore\n\nDo explore.\n`);
for (const name of ['linked', 'linkfile', 'dir', '../../context', 'nope', '.', '', 'Explore']) { const r = show(name); assert.notEqual(r.status, 0, name); assert.equal(r.stdout, '', name); }
for (const name of ['mcp', 'gojo-mcp']) assert.ok(!show(name).stdout.includes('FAKE'));
assert.match(G(ws, ['skills', 'list']).stdout, /explore/);
ok('gojo skills show prints one; a link, another path or a name gojo ships never reads a team file');
for (const cwd of [ws, API, scratch, one]) assert.equal(bash(cwd, 'gojo skills show explore').decision, 'allow');
for (const command of ['gojo skills show linked', 'gojo skills show linkfile', 'gojo skills show dir', 'gojo skills show people-only', 'gojo skills show ../explore', 'gojo skills show nope', 'gojo skills show explore; id', 'gojo skills show explore\n', 'gojo skills show explore > x', 'gojo skills show  explore', 'X=1 gojo skills show explore', 'gojo skills show explore folded']) free(bash(ws, command), command);
for (const name of Object.keys(hidden)) free(bash(ws, `gojo skills show ${name}`), name); assert.equal(bash(ws, 'gojo skills show s2').decision, 'allow');
assert.equal(hook(ws, 'Monitor', { command: 'gojo skills show explore' }).decision, 'none'); free(bash(old, 'gojo skills show explore')); free(bash(R, 'gojo skills show explore'));
ok('the guard lets exactly that command through, for a regular file of this workspace');
fs.renameSync(S, `${R}/skills`); fs.symlinkSync(`${R}/skills`, S);
free(bash(ws, 'gojo skills show explore')); assert.ok(!text('session-start', API).includes('show explore'));
ok('a linked skills folder is not read');
JS
