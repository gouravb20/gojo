// The main-clone guard is an allowlist. The first word must be an allowed
// subcommand (so global options such as -c, -C, --git-dir, --exec-path can
// never precede it); some subcommands only allow specific sub-subcommands or
// exact forms; and options that write files or run programs are denied
// everywhere, including inside short-option clusters (-nO<pager>).
import path from 'node:path';
import fs from 'node:fs';
import { markerPath } from './lifecycle.mjs';
import { readJson } from '../core/files.mjs';
import { AGENT_NAME_RE, realpathLoose, safeDomainPath } from '../core/paths.mjs';
import { guardedGitText } from '../git-guard.mjs';
import { spawnSync } from 'node:child_process';
import { docsWorktreeAt } from '../workspace-owner.mjs';
import { openDocsSessions, WORKSPACE_REF } from '../docs-sessions.mjs';
import { topLevelRepos } from './paths.mjs';
import { normalizeRepo, repositoryEntries, slashTrim } from '../domain/load.mjs';
export const GUARD_SUBCOMMANDS = {
  status: {}, diff: {}, log: {}, show: {}, 'rev-parse': {}, 'rev-list': {}, describe: {}, shortlog: {},
  'cat-file': {}, 'name-rev': {}, grep: {}, 'count-objects': {}, 'ls-files': {}, 'ls-tree': {},
  'for-each-ref': {}, 'show-ref': {}, 'merge-base': {}, blame: {}, annotate: {},
  reflog: { sub: ['show'], bare: true }, // expire/delete rewrite the reflog
  worktree: { sub: ['list'] },
  fetch: { exact: [['origin', '--prune']] } };

export const GUARD_DENIED_LONG = ['--output', '--output-directory', '--exec-path', '--exec', '--upload-pack', '--receive-pack',
  '--config-env', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--open-files-in-pager', '--ext-diff',
  '--config'];

export const GUARD_DENIED_SHORT = new Set(['o', 'O', 'c']);

export function guardDenial(gitArgs) {
  const [sub, ...args] = gitArgs;
  const rule = Object.hasOwn(GUARD_SUBCOMMANDS, sub) ? GUARD_SUBCOMMANDS[sub] : null;
  if (!rule) return `'${sub}' is not a read-only subcommand`;
  if (rule.exact) {
    return rule.exact.some((form) => form.length === args.length && form.every((v, i) => v === args[i]))
      ? null : `only 'git ${sub} ${rule.exact.map((f) => f.join(' ')).join("' or '")}' is allowed`;
  }
  if (rule.sub) {
    if (!args.length) { if (!rule.bare) return `'git ${sub}' needs one of: ${rule.sub.join(', ')}`; }
    else if (!rule.sub.includes(args[0])) return `only 'git ${sub} ${rule.sub.join('|')}' is allowed`;
  }
  let pathspec = false;
  for (const arg of args) {
    if (pathspec) continue;
    if (arg === '--') { pathspec = true; continue; }
    if (arg.startsWith('--')) {
      // Git accepts any unambiguous prefix of a long option (--outp = --output).
      const name = arg.split('=')[0];
      if (GUARD_DENIED_LONG.some((d) => d === name || (name.length >= 3 && d.startsWith(name)))) return `option ${name} is not allowed`;
    } else if (/^-[^-]/.test(arg)) {
      // A short-option cluster; option values attached to it count too, which
      // only ever over-denies.
      for (const ch of arg.slice(1)) if (GUARD_DENIED_SHORT.has(ch)) return `option -${ch} is not allowed`;
    }
  }
  return null;
}

/**
 * Who is working here: the agent identity of a directory inside this
 * workspace. Linked worktrees of a declared repository resolve through the
 * main clone (git common dir), so their group/repo is the real repository even
 * when the worktree folder is named after a branch. Returns null outside the
 * workspace's repositories.
 */
/**
 * The ownership marker of a worktree. Markers are keyed by the path the worktree
 * was created at; Git reports the resolved path (/var vs /private/var on macOS),
 * so fall back to comparing resolved paths.
 */
export function findWorktreeMarker(gitCommonDir, dir) {
  if (!gitCommonDir) return null;
  const file = markerPath(gitCommonDir, dir);
  const direct = readJson(file, null);
  if (direct) return { marker: direct, file };
  const folder = path.join(gitCommonDir, 'gojo-worktrees');
  const want = realpathLoose(dir);
  for (const name of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
    const found = readJson(path.join(folder, name), null);
    if (found?.path && realpathLoose(found.path) === want) return { marker: found, file: path.join(folder, name) };
  }
  return null;
}

// The folder is wherever the user stands, also one that a pull brought.
const gitText = (dir, args) => guardedGitText(dir, args)?.trim() ?? null;

export function worktreeIdentity(ws, domain, dir = process.cwd()) {
  const top = gitText(dir, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const gitDir = gitText(dir, ['rev-parse', '--absolute-git-dir']);
  const common = gitText(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const branch = gitText(dir, ['branch', '--show-current']) || null;
  if (realpathLoose(top) === realpathLoose(ws)) return { kind: 'workspace', agent: `workspace/${path.basename(ws)}`, path: top, branch };
  // A docs session's worktree of the workspace repository itself (gojo docs).
  const docs = docsWorktreeAt(top);
  if (docs) return realpathLoose(docs.ws) === realpathLoose(ws) ? { kind: 'docs', agent: `docs/${docs.name}`, task: docs.name, path: top, branch, managed: true } : null;
  const linked = Boolean(gitDir && common && realpathLoose(gitDir) !== realpathLoose(common));
  // The first entry of `git worktree list` is the main working tree, wherever its
  // Git data lives (a submodule's Git directory is under the workspace's .git/modules).
  const listed = linked ? gitText(top, ['worktree', 'list', '--porcelain']) : null;
  let main = linked ? (/^worktree (.+)$/m.exec(listed || '')?.[1] || path.dirname(common)) : top;
  // An absorbed submodule lists its Git directory as the main worktree; its real
  // working tree is recorded in core.worktree, relative to that Git directory.
  if (linked && common && realpathLoose(main) === realpathLoose(common)) {
    const r = spawnSync('git', ['--git-dir', common, 'config', 'core.worktree'], { encoding: 'utf8' });
    const wt = r.status === 0 ? (r.stdout || '').trim() : '';
    if (wt) main = path.resolve(common, wt);
  }
  let group; let repo;
  const topLevel = [...topLevelRepos(ws, domain).values()].find((t) => realpathLoose(t.source) === realpathLoose(main));
  if (topLevel) ({ group, repo } = topLevel);
  else {
    const root = realpathLoose(safeDomainPath(ws, domain.repositories.root, 'repositories.root'));
    const parts = path.relative(root, realpathLoose(main)).split(path.sep);
    if (parts.length !== 2 || parts.some((p) => !AGENT_NAME_RE.test(p) || p === '..' || p === '.')) return null;
    [group, repo] = parts;
  }
  if (!linked) return { kind: 'main', group, repo, task: null, agent: `${repo}/main`, path: top, branch, managed: false };
  const marker = findWorktreeMarker(common, top)?.marker ?? null;
  const task = marker?.task && AGENT_NAME_RE.test(marker.task) ? marker.task : path.basename(top);
  return {
    kind: 'worktree', group, repo, task, agent: `${repo}/${task}`, path: top, branch,
    managed: marker?.created_by === 'gojo', taskId: marker?.task_id || null };
}

/** Linked worktrees of every main clone, grouped by the real repository. */
export function groupedWorktrees(ws, domain) {
  const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
  const declaredPaths = new Set(repositoryEntries(domain).map((item) => slashTrim(normalizeRepo(item).path)));
  const groups = [];
  if (!fs.existsSync(root)) return groups;
  for (const group of fs.readdirSync(root).sort()) {
    const groupDir = path.join(root, group);
    if (!fs.statSync(groupDir).isDirectory()) continue;
    for (const repo of fs.readdirSync(groupDir).sort()) {
      const source = path.join(groupDir, repo);
      if (!fs.existsSync(path.join(source, '.git'))) continue;
      const r = spawnSync('git', ['-C', source, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
      if (r.status !== 0) continue;
      const worktrees = [];
      for (const block of r.stdout.split(/\n\n+/).filter(Boolean)) {
        const wt = /^worktree (.+)$/m.exec(block)?.[1];
        if (!wt || realpathLoose(wt) === realpathLoose(source) || !fs.existsSync(wt)) continue;
        const id = worktreeIdentity(ws, domain, wt);
        if (id?.kind !== 'worktree') continue;
        worktrees.push({ agent: id.agent, task: id.task, branch: id.branch, path: path.relative(ws, wt) || '.', managed: id.managed });
      }
      if (worktrees.length) {
        const declared = declaredPaths.has(path.relative(ws, source).split(path.sep).join('/'));
        groups.push({ group, repo, declared, worktrees: worktrees.sort((a, b) => a.task.localeCompare(b.task)) });
      }
    }
  }
  for (const top of topLevelRepos(ws, domain).values()) {
    if (!fs.existsSync(path.join(top.source, '.git'))) continue;
    const r = spawnSync('git', ['-C', top.source, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
    if (r.status !== 0) continue;
    const worktrees = [];
    for (const block of r.stdout.split(/\n\n+/).filter(Boolean)) {
      const wt = /^worktree (.+)$/m.exec(block)?.[1];
      if (!wt || realpathLoose(wt) === realpathLoose(top.source) || !fs.existsSync(wt)) continue;
      const id = worktreeIdentity(ws, domain, wt);
      if (id?.kind !== 'worktree') continue;
      worktrees.push({ agent: id.agent, task: id.task, branch: id.branch, path: path.relative(ws, wt) || '.', managed: id.managed });
    }
    if (worktrees.length) groups.push({ group: top.group, repo: top.repo, declared: true, worktrees: worktrees.sort((a, b) => a.task.localeCompare(b.task)) });
  }
  return groups;
}

/**
 * The worktrees of docs sessions as one more group of `gojo worktree list`. Not
 * part of groupedWorktrees: those are repositories a command may run in.
 */
export function docsWorktrees(ws, domain) {
  const worktrees = openDocsSessions(ws).map((session) => worktreeIdentity(ws, domain, session.worktree)).filter((id) => id?.kind === 'docs')
    .map((id) => ({ agent: id.agent, task: id.task, branch: id.branch, path: path.relative(ws, id.path) || '.', managed: id.managed }));
  const [group, repo] = WORKSPACE_REF.split('/');
  return worktrees.length ? [{ group, repo, declared: true, worktrees }] : [];
}

/** Shell lines for `eval`: every value is a validated name or a quoted path. */
export function identityShellLines(id) {
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  const lines = [`GOJO_AGENT=${q(id.agent)}`, `GOJO_AGENT_KIND=${q(id.kind)}`];
  if (id.group) lines.push(`GOJO_GROUP=${q(id.group)}`, `GOJO_REPO=${q(id.repo)}`);
  if (id.task) lines.push(`GOJO_TASK=${q(id.task)}`);
  return lines.map((l) => `export ${l}`).join('\n');
}
