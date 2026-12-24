import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { rawDomain } from '../domain/store.mjs';
import { declaredRepositories, loadDomain } from '../domain/load.mjs';
import { stateDir } from '../core/env.mjs';
import { workspaceHome } from '../core/home.mjs';
import { safeDomainPath } from '../core/paths.mjs';
import { workspaceIdentity } from '../identity.mjs';
import { usernameOverride } from '../core/settings.mjs';
import { loadWorktreePolicy, taskDirectoryName } from '../worktrees/policy.mjs';
import { activeProfileDir } from '../domain/profiles.mjs';
import { baseChoiceNote, createTaskWorktree, removeTaskWorktree, topLevelRepos, worktreeDestination, worktreeSource } from '../worktrees/paths.mjs';
import { gitText, maskTextUrls } from '../core/git.mjs';
import { UserError } from '../errors.mjs';
import { fail, note, softly, warn } from '../cli/output.mjs';
import { spawnSync } from 'node:child_process';
export const TASK_STATE_COMMANDS = { init: 'initialized', start: 'working', block: 'blocked', unblock: 'working', done: 'completed', drop: 'dropped' };

export function taskContext(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const domain = rawDomain(ws) ? loadDomain(ws) : null;
  const roots = {
    user: path.join(workspaceHome(), 'tasks'),
    mine: domain ? path.join(ws, '.gojo', 'tasks', 'mine') : null,
    workspace: domain ? path.join(ws, '.gojo', 'tasks', 'workspace') : null,
    repo: domain ? safeDomainPath(ws, domain.tasks.path, 'tasks.path') : null };
  const username = workspaceIdentity(domain || {}, { username: usernameOverride(opts) }).username;
  const lockFile = path.join(stateDir(), 'locks', `tasks-${crypto.createHash('sha256').update(`${ws}\0${roots.user}`).digest('hex').slice(0, 16)}`);
  return { ws, domain, roots, username, lockFile };
}

/** One entry per repository of the task: where its worktree is and what state it is in. */
export function taskWorktreeStatus(ctx, task) {
  if (!ctx.domain) return [];
  const policy = loadWorktreePolicy(ctx.ws, activeProfileDir(ctx.ws));
  const branch = task.branch || task.id;
  return (task.repos || []).map((ref) => {
    const [group, repo] = ref.split('/');
    const source = worktreeSource(ctx.ws, ctx.domain, group, repo);
    const dest = worktreeDestination(ctx.ws, ctx.domain, group, repo, branch, taskDirectoryName(branch, policy));
    const exists = fs.existsSync(path.join(dest, '.git'));
    return {
      repo: ref, path: path.relative(ctx.ws, dest), exists,
      branch: exists ? gitText(dest, ['branch', '--show-current']) || null : null,
      dirty: exists ? Boolean(gitText(dest, ['status', '--porcelain'])) : null,
      unpushed: exists ? Number(gitText(source, ['rev-list', '--count', branch, '--not', '--remotes']) || 0) : null };
  });
}

/** `gojo task start --worktrees`: one worktree per repository, all on the same branch (the task id by default). */
export function startTaskWorktrees(ctx, T, task, opts) {
  if (!ctx.domain) throw new UserError('worktrees need a workspace');
  const added = (opts.repoFlags || []).map(T.assertRepoRef);
  const repos = [...new Set([...(task.repos || []), ...added])];
  if (!repos.length) throw new UserError('this task names no repositories; pass --repo group/repo (repeatable)');
  if (task.scope === 'repo' && repos.length > 1) throw new UserError('a repo task names exactly one repository');
  for (const ref of repos) {
    if (!declaredRepositories(ctx.domain).some((r) => r.path === `${ctx.domain.repositories.root}/${ref}`)) throw new UserError(`${ref} is not a repository declared in domain.json`);
  }
  const branch = opts.branch || task.branch || task.id;
  const policy = loadWorktreePolicy(ctx.ws, activeProfileDir(ctx.ws));
  const topLevel = topLevelRepos(ctx.ws, ctx.domain);
  const lines = [];
  for (const ref of repos) {
    const [group, repo] = ref.split('/');
    const dest = worktreeDestination(ctx.ws, ctx.domain, group, repo, branch, taskDirectoryName(branch, policy));
    if (fs.existsSync(dest)) { note(`${ref}: worktree already exists (${path.relative(ctx.ws, dest)})`); continue; }
    const result = createTaskWorktree(ctx.ws, ctx.domain, policy, topLevel, group, repo, branch, { base: opts.base, lockedBase: opts.lockedBase });
    note(`${ref}: ${result.destination} (branch ${branch}, base ${result.baseRef})`);
    const choice = baseChoiceNote(ref, result);
    if (choice) note(choice);
    lines.push(`- ${ref}: ${path.relative(ctx.ws, result.destination)} (branch ${branch}, base ${result.baseRef})`);
  }
  let body = String(task.body || '').replace(/\s+$/, '');
  if (lines.length) {
    if (!/^## Worktrees\s*$/m.test(body)) body += `${body ? '\n\n' : ''}## Worktrees`;
    body += `\n${lines.join('\n')}\n`;
  } else body = task.body;
  return { ...task, repos, branch, body, updated: new Date().toISOString() };
}

/** `gojo task done --cleanup`: remove the task's clean, pushed worktrees; report what had to stay. */
export function cleanupTaskWorktrees(ctx, task) {
  const policy = loadWorktreePolicy(ctx.ws, activeProfileDir(ctx.ws));
  const branch = task.branch || task.id;
  for (const ref of task.repos || []) {
    const [group, repo] = ref.split('/');
    const dest = worktreeDestination(ctx.ws, ctx.domain, group, repo, branch, taskDirectoryName(branch, policy));
    if (!fs.existsSync(dest)) continue;
    try {
      const r = softly(() => removeTaskWorktree(worktreeSource(ctx.ws, ctx.domain, group, repo), dest));
      note(`removed worktree ${ref} (${path.relative(ctx.ws, r.destination)})${r.branchDeleted ? '' : '; branch kept'}`);
    } catch (e) { warn(`kept worktree ${ref}: ${e.message}`); }
  }
}

export function taskLine(t) {
  return `${t.id} ${t.state.padEnd(12)} ${t.scope.padEnd(9)} ${(t.assignee || '-').padEnd(10)} ${(t.repos || []).join(',') || '-'}  ${t.title}${t.sharedAs ? `  (shared as ${t.sharedAs})` : ''}`;
}

export function tasksRepoDir(ctx) {
  const entry = ctx.domain?.tasks;
  if (!entry?.repo) fail('no tasks repository is configured; run gojo task repo set <git-url>');
  const dir = ctx.roots.repo;
  if (!fs.existsSync(path.join(dir, '.git'))) fail(`${dir} is not cloned; run gojo sync`);
  return dir;
}

export function tasksGit(dir, args, label) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) fail(`${label}: ${maskTextUrls((r.stderr || r.stdout || '').trim().slice(-400))}`);
  return (r.stdout || '').trim();
}
