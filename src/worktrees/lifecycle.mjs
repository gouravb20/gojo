import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveContextRoot, selectBaseBranch, taskDirectoryName } from './policy.mjs';
import { ACTIVE_NOTES, LEGACY_ACTIVE_NOTES } from '../domain/local-state.mjs';
import { UserError } from '../errors.mjs';

const fail = (message) => { throw new UserError(message); };
const run = (repo, args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
const output = (repo, args, label) => {
  const r = run(repo, args);
  if (r.status !== 0) fail(`${label || `git ${args.join(' ')}`}: ${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout.trim();
};

const inside = (candidate, root) => {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

function activeContextDestination(ws, root, group, repoName, taskDir) {
  const base = resolveContextRoot(ws, root);
  for (const [label, value] of [['group', group], ['repository', repoName]]) {
    if (!/^[A-Za-z0-9._-]+$/.test(value || '') || value === '.' || value === '..') fail(`${label} must be one safe path segment`);
  }
  if (typeof taskDir !== 'string' || !taskDir || path.isAbsolute(taskDir) || taskDir.split(/[\\/]/).some((part) => !part || part === '.' || part === '..')) {
    fail('task directory must be a safe relative path');
  }
  const dir = path.resolve(base, group, repoName, taskDir);
  if (!inside(dir, base)) fail('worktree context destination escapes its root');
  let current = base;
  for (const segment of path.relative(base, dir).split(path.sep)) {
    current = path.join(current, segment);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error?.code === 'ENOENT') break;
      throw error;
    }
    if (stat.isSymbolicLink()) fail(`worktree context destination must not contain symlinks: ${current}`);
    if (!stat.isDirectory()) fail(`worktree context destination is not a directory: ${current}`);
  }
  return { base, dir };
}

/** Notes from before 0.42.0 for the same worktree, or null. Checked like the new place: no symlinks. */
function legacyNotes(ws, root, group, repoName, taskDir) {
  if (path.normalize(root) !== path.normalize(ACTIVE_NOTES)) return null; // the policy names its own place
  try {
    const { dir } = activeContextDestination(ws, LEGACY_ACTIVE_NOTES, group, repoName, taskDir);
    return fs.existsSync(dir) ? dir : null;
  } catch { return null; }
}

export function ensureActiveContext(ws, root, group, repoName, taskDir) {
  const { dir } = activeContextDestination(ws, root, group, repoName, taskDir);
  if (!fs.existsSync(dir)) {
    const before = legacyNotes(ws, root, group, repoName, taskDir);
    fs.mkdirSync(dir, { recursive: true });
    // Carry the notes over once; the old copy stays where it is.
    if (before) fs.cpSync(before, dir, { recursive: true, filter: (file) => !fs.lstatSync(file).isSymbolicLink() });
  }
  const canonicalBase = fs.realpathSync(resolveContextRoot(ws, root));
  if (!inside(fs.realpathSync(dir), canonicalBase)) fail('worktree context destination resolves outside its root');
  const brief = path.join(dir, 'README.md');
  let briefStat = null;
  try { briefStat = fs.lstatSync(brief); } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (briefStat && (briefStat.isSymbolicLink() || !briefStat.isFile())) fail(`worktree context brief is not a regular file: ${brief}`);
  if (!briefStat) {
    fs.writeFileSync(brief, `# ${taskDir}\n\nLocal task notes for ${group}/${repoName}. Keep secrets, customer data and raw query rows out.\n`, { flag: 'wx' });
  }
  return dir;
}

export function markerPath(sourceGitDir, destination) {
  const digest = crypto.createHash('sha256').update(path.resolve(destination)).digest('hex').slice(0, 24);
  return path.join(sourceGitDir, 'gojo-worktrees', `${digest}.json`);
}

/**
 * What the work on `branch` merges into, for a worktree that starts at `start`:
 * { base, baseRef, commit }. Normally that is `from`, the base it was cut from.
 * But `--base origin/<branch>` resumes a branch that is already on the server:
 * it is where the worktree starts, never its target, because a pull request
 * cannot target its own branch and pushed work would look merged. Then the
 * target is the branch new work starts from, and the base commit is where the
 * two parted.
 */
export function mergeTarget(source, { group, repoName, branch, from, start, policy, declaredRef = '' }) {
  const recorded = { base: from.base, baseRef: from.baseRef, commit: start };
  if (![`origin/${branch}`, `refs/remotes/origin/${branch}`].includes(from.baseRef)) return recorded;
  let target;
  try { target = selectBaseBranch({ git: (args) => run(source, args) }, group, repoName, policy, declaredRef); }
  catch { return recorded; }
  const parted = run(source, ['merge-base', start, target.baseRef]);
  return parted.status === 0 && target.base !== branch ? { base: target.base, baseRef: target.baseRef, commit: parted.stdout.trim() } : recorded;
}

/** gojo's own note about a worktree it made: what it is, where it started and what it merges into. */
export function writeWorktreeMarker(source, sourceGitDir, { destination, branch, base, baseRef, baseCommit, group, repoName, taskDir, taskId = '', now = new Date() }) {
  const marker = markerPath(sourceGitDir, destination);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  // The agent identity is <repo>/<task>: grouping uses the real repository,
  // never the worktree folder or branch name. The remote is credential-free.
  const url = run(source, ['config', '--local', '--get', 'remote.origin.url']);
  const remote = url.status === 0 ? url.stdout.trim().replace(/\/\/[^/@]*@/, '//') : null;
  fs.writeFileSync(marker, `${JSON.stringify({
    path: path.resolve(destination), branch, base, base_ref: baseRef, base_commit: baseCommit,
    group, repo: repoName, task: taskDir, agent: `${repoName}/${taskDir}`, remote,
    created_by: 'gojo', created_at: now.toISOString(),
    ...(taskId ? { task_id: taskId } : {}),
  }, null, 2)}\n`);
  return marker;
}

/**
 * `workspaceRepository`: the source is the workspace repository itself, for the
 * worktree of a docs session. Only gojo docs passes it, after its own fetch:
 * everywhere else the workspace is never a source.
 */
export function createLifecycleWorktree({ ws, source, sourceGitDir, group, repoName, branch, destination, baseOverride, lockedCommit, policy, declaredRef = '', useLockedBase = false, topLevel = false, workspaceRepository = false, taskId = '', now = new Date() }) {
  // The wiki and artifacts repositories sit outside the organization's repository groups.
  if (!topLevel && !workspaceRepository && policy.repositoryGroups.length && !policy.repositoryGroups.includes(group)) {
    fail(`${group}/${repoName}: group is not allowed by worktree policy (${policy.repositoryGroups.join(', ')})`);
  }
  const workspace = path.resolve(ws);
  const main = path.resolve(source);
  if ((main === workspace) !== workspaceRepository || main.includes(`${path.sep}.worktrees${path.sep}`)) fail('refusing to use the workspace or a linked worktree as the main clone');
  if (fs.existsSync(destination)) fail(`worktree already exists: ${destination}`);
  if (run(source, ['check-ref-format', '--branch', branch]).status !== 0) fail(`invalid Git branch name: ${branch}`);
  const branchExists = run(source, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
  if (branchExists) fail(`branch ${branch} already exists; choose a fresh task/branch name`);

  // A docs session's folder is its name, also when its branch is called something else.
  const taskDir = workspaceRepository ? path.basename(destination) : taskDirectoryName(branch, policy);
  // Validate the complete destination before any fetch, ref or worktree mutation.
  activeContextDestination(ws, policy.contextRoot, group, repoName, taskDir);

  const hasOrigin = run(source, ['remote', 'get-url', 'origin']).status === 0;
  const lockAllowed = Boolean(useLockedBase && lockedCommit);
  if (hasOrigin && !workspaceRepository) output(source, ['fetch', 'origin', '--prune'], 'fetch origin --prune failed');
  if (!hasOrigin && !baseOverride && !lockAllowed) fail(`${source}: no origin remote; pass --base explicitly or enable the locked base`);

  const select = (declared) => selectBaseBranch({ git: (args) => run(source, args) }, group, repoName, policy, declared);
  let selected = null;
  let policyBase = null; // what the policy alone would have picked, when domain.json decides otherwise
  if (baseOverride) selected = { base: baseOverride, baseRef: baseOverride, source: 'explicit' };
  else {
    if (hasOrigin) {
      try { selected = select(declaredRef); }
      catch (error) { if (!lockAllowed) throw error; }
    }
    if (selected?.source === 'domain.json') {
      try { policyBase = select('').base; } catch { /* the policy names no branch origin has */ }
      if (policyBase === selected.base) policyBase = null;
    }
    if (!selected && lockAllowed) selected = { base: 'domain.lock.json', baseRef: lockedCommit, source: 'lock' };
  }
  if (!selected) fail(`${group}/${repoName}: no usable base was selected`);
  if (selected.source === 'lock') {
    if (!/^[0-9a-f]{40}$/i.test(lockedCommit)) fail('locked base must be a full 40-character commit SHA');
    output(source, ['cat-file', '-e', `${lockedCommit}^{commit}`], `locked base ${lockedCommit} is not a commit`);
  }
  const commit = output(source, ['rev-parse', '--verify', `${selected.baseRef}^{commit}`], `base ${selected.baseRef} is not a commit`);
  const target = mergeTarget(source, { group, repoName, branch, from: selected, start: commit, policy, declaredRef });

  fs.mkdirSync(path.dirname(destination), { recursive: true });
  // The workspace's submodules (the main clones) are never populated in a second worktree.
  output(source, [...(workspaceRepository ? ['-c', 'submodule.recurse=false'] : []), 'worktree', 'add', '-b', branch, destination, commit], 'git worktree add failed');
  const marker = writeWorktreeMarker(source, sourceGitDir, { destination, branch, base: target.base, baseRef: target.baseRef, baseCommit: target.commit, group, repoName, taskDir, taskId, now });
  const context = ensureActiveContext(ws, policy.contextRoot, group, repoName, taskDir);
  return { destination, branch, base: target.base, baseRef: target.baseRef, baseCommit: target.commit, commit, policyBase, marker, context };
}
