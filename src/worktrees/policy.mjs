import fs from 'node:fs';
import path from 'node:path';
import { COMMIT_RE } from '../core/git.mjs';
import { ACTIVE_NOTES } from '../domain/local-state.mjs';
import { UserError } from '../errors.mjs';

const DEFAULTS = {
  version: 1,
  repositoryGroups: [],
  masterFirstPatterns: [],
  developmentBranchPriority: ['develop', 'main', 'master'],
  masterBranchPriority: ['master', 'main', 'develop'],
  baseBranchOverrides: {},
  taskDirectory: 'preserve',
  contextRoot: ACTIVE_NOTES,
};
const KEYS = {
  repository_groups: 'repositoryGroups',
  master_first_patterns: 'masterFirstPatterns',
  development_branch_priority: 'developmentBranchPriority',
  master_branch_priority: 'masterBranchPriority',
  base_branch_overrides: 'baseBranchOverrides',
  task_directory: 'taskDirectory',
  context_root: 'contextRoot',
};
const fail = (message) => { throw new UserError(message); };
const strings = (value, label) => {
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string' || !x)) fail(`${label} must be an array of non-empty strings`);
  return value;
};

const inside = (candidate, root) => {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

/** Resolve and validate the context destination without following symlinks. */
export function resolveContextRoot(ws, root) {
  if (typeof root !== 'string' || !root || path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) {
    fail('worktree context root must be a safe workspace-relative path');
  }
  const workspace = path.resolve(ws);
  const base = path.resolve(workspace, root);
  if (base === workspace || !inside(base, workspace)) fail('worktree context root escapes the workspace');
  const workspaceReal = fs.realpathSync(workspace);
  let current = workspaceReal;
  for (const segment of path.relative(workspace, base).split(path.sep)) {
    current = path.join(current, segment);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error?.code === 'ENOENT') break;
      throw error;
    }
    if (stat.isSymbolicLink()) fail(`worktree context root must not contain symlinks: ${current}`);
    if (!stat.isDirectory()) fail(`worktree context root is not a directory: ${current}`);
  }
  let existing = base;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  if (!inside(fs.realpathSync(existing), workspaceReal)) fail('worktree context root resolves outside the workspace');
  return base;
}

export function loadWorktreePolicy(ws, environmentDir) {
  const candidates = [path.join(ws, '.gojo', 'worktree-policy.json'), path.join(environmentDir || '', 'worktree-policy.json')];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) {
    resolveContextRoot(ws, DEFAULTS.contextRoot);
    return { ...DEFAULTS, file: null };
  }
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`${file}: invalid JSON: ${e.message}`); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${file}: expected a JSON object`);
  const policy = { ...DEFAULTS, file };
  // A policy file opts into the Projects convention unless it says otherwise.
  policy.taskDirectory = 'dash';
  for (const [source, target] of Object.entries(KEYS)) {
    if (raw[source] !== undefined) policy[target] = raw[source];
    else if (raw[target] !== undefined) policy[target] = raw[target];
  }
  if (raw.version !== 1) fail(`${file}: unsupported policy version ${raw.version}`);
  for (const key of ['repositoryGroups', 'masterFirstPatterns', 'developmentBranchPriority', 'masterBranchPriority']) strings(policy[key], `${file}: ${key}`);
  if (!policy.developmentBranchPriority.length || !policy.masterBranchPriority.length) fail(`${file}: branch priorities cannot be empty`);
  if (!['dash', 'preserve'].includes(policy.taskDirectory)) fail(`${file}: task_directory must be dash or preserve`);
  try { resolveContextRoot(ws, policy.contextRoot); } catch (error) { fail(`${file}: ${error.message}`); }
  if (!policy.baseBranchOverrides || typeof policy.baseBranchOverrides !== 'object' || Array.isArray(policy.baseBranchOverrides)) {
    fail(`${file}: base_branch_overrides must be an object`);
  }
  return policy;
}

const glob = (pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`);

export function taskDirectoryName(branch, policy) {
  return policy.taskDirectory === 'dash' ? branch.replaceAll('/', '-') : branch;
}

/**
 * The branch new work in a repository starts from: the one domain.json declares
 * (`declared`, its ref). The policy decides only for a repository without one,
 * or whose ref is a tag or a commit. A declared branch that origin does not have
 * is an error: starting somewhere else without saying so would also send the
 * pull request to the wrong branch.
 */
export function selectBaseBranch(repo, group, repoName, policy, declared = '') {
  const relative = `${group}/${repoName}`;
  const has = (ref) => repo.git(['show-ref', '--verify', '--quiet', ref]).status === 0;
  if (declared) {
    if (has(`refs/remotes/origin/${declared}`)) return { base: declared, baseRef: `origin/${declared}`, source: 'domain.json' };
    if (!COMMIT_RE.test(declared) && !has(`refs/tags/${declared}`)) {
      fail(`${relative}: domain.json declares branch ${declared}, but origin does not have it; correct the ref in domain.json or pass --base`);
    }
  }
  const override = policy.baseBranchOverrides[relative];
  if (override) return { base: override, baseRef: `origin/${override}`, source: 'override' };
  const masterFirst = policy.masterFirstPatterns.some((pattern) => glob(pattern).test(relative) || glob(pattern).test(repoName));
  const priorities = masterFirst ? policy.masterBranchPriority : policy.developmentBranchPriority;
  for (const base of priorities) {
    if (has(`refs/remotes/origin/${base}`)) return { base, baseRef: `origin/${base}`, source: masterFirst ? 'master-first' : 'development' };
  }
  fail(`${relative}: none of the configured base branches exist on origin (${priorities.join(', ')})`);
}
