import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { selectBaseBranch, taskDirectoryName } from './policy.mjs';

const fail = (message) => { throw new Error(message); };
const run = (repo, args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
const output = (repo, args, label) => {
  const r = run(repo, args);
  if (r.status !== 0) fail(`${label || `git ${args.join(' ')}`}: ${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout.trim();
};

export function ensureActiveContext(ws, root, group, repoName, taskDir) {
  const base = path.resolve(ws, root);
  const workspace = path.resolve(ws);
  if (base === workspace || !base.startsWith(`${workspace}${path.sep}`)) fail('worktree context root escapes the workspace');
  const dir = path.join(base, group, repoName, taskDir);
  fs.mkdirSync(dir, { recursive: true });
  const brief = path.join(dir, 'README.md');
  if (!fs.existsSync(brief)) {
    fs.writeFileSync(brief, `# ${taskDir}\n\nLocal task notes for ${group}/${repoName}. Keep secrets, customer data and raw query rows out.\n`);
  }
  return dir;
}

export function markerPath(sourceGitDir, destination) {
  const digest = crypto.createHash('sha256').update(path.resolve(destination)).digest('hex').slice(0, 24);
  return path.join(sourceGitDir, 'gojo-worktrees', `${digest}.json`);
}

export function createLifecycleWorktree({ ws, source, sourceGitDir, group, repoName, branch, destination, baseOverride, lockedCommit, policy, now = new Date() }) {
  if (policy.repositoryGroups.length && !policy.repositoryGroups.includes(group)) {
    fail(`${group}/${repoName}: group is not allowed by worktree policy (${policy.repositoryGroups.join(', ')})`);
  }
  const workspace = path.resolve(ws);
  const main = path.resolve(source);
  if (main === workspace || main.includes(`${path.sep}.worktrees${path.sep}`)) fail('refusing to use the workspace or a linked worktree as the main clone');
  if (fs.existsSync(destination)) fail(`worktree already exists: ${destination}`);
  if (run(source, ['check-ref-format', '--branch', branch]).status !== 0) fail(`invalid Git branch name: ${branch}`);
  const branchExists = run(source, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
  if (branchExists) fail(`branch ${branch} already exists; choose a fresh task/branch name`);

  const hasOrigin = run(source, ['remote', 'get-url', 'origin']).status === 0;
  if (hasOrigin) output(source, ['fetch', 'origin', '--prune'], 'fetch origin --prune failed');
  else if (!baseOverride && !lockedCommit) fail(`${source}: no origin remote; pass --base explicitly`);

  let selected;
  if (lockedCommit) selected = { base: 'domain.lock.json', baseRef: lockedCommit, source: 'lock' };
  else if (baseOverride) selected = { base: baseOverride, baseRef: baseOverride, source: 'explicit' };
  else selected = selectBaseBranch({ git: (args) => run(source, args) }, group, repoName, policy);
  const commit = output(source, ['rev-parse', '--verify', `${selected.baseRef}^{commit}`], `base ${selected.baseRef} is not a commit`);

  fs.mkdirSync(path.dirname(destination), { recursive: true });
  output(source, ['worktree', 'add', '-b', branch, destination, commit], 'git worktree add failed');
  const marker = markerPath(sourceGitDir, destination);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, `${JSON.stringify({
    path: path.resolve(destination), branch, base: selected.base, base_ref: selected.baseRef,
    created_by: 'gojo', created_at: now.toISOString(),
  }, null, 2)}\n`);
  const context = ensureActiveContext(ws, policy.contextRoot, group, repoName, taskDirectoryName(branch, policy));
  return { destination, branch, base: selected.base, baseRef: selected.baseRef, commit, marker, context };
}
