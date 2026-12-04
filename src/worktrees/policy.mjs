import fs from 'node:fs';
import path from 'node:path';

const DEFAULTS = {
  version: 1,
  repositoryGroups: [],
  masterFirstPatterns: [],
  developmentBranchPriority: ['develop', 'main', 'master'],
  masterBranchPriority: ['master', 'main', 'develop'],
  baseBranchOverrides: {},
  taskDirectory: 'preserve',
  contextRoot: '.gojo/context/active',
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
const fail = (message) => { throw new Error(message); };
const strings = (value, label) => {
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string' || !x)) fail(`${label} must be an array of non-empty strings`);
  return value;
};

export function loadWorktreePolicy(ws, environmentDir) {
  const candidates = [path.join(ws, '.gojo', 'worktree-policy.json'), path.join(environmentDir || '', 'worktree-policy.json')];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) return { ...DEFAULTS, file: null };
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
  if (typeof policy.contextRoot !== 'string' || !policy.contextRoot || path.isAbsolute(policy.contextRoot) || policy.contextRoot.split(/[\\/]/).includes('..')) {
    fail(`${file}: context_root must be a safe workspace-relative path`);
  }
  if (!policy.baseBranchOverrides || typeof policy.baseBranchOverrides !== 'object' || Array.isArray(policy.baseBranchOverrides)) {
    fail(`${file}: base_branch_overrides must be an object`);
  }
  return policy;
}

const glob = (pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`);

export function taskDirectoryName(branch, policy) {
  return policy.taskDirectory === 'dash' ? branch.replaceAll('/', '-') : branch;
}

export function selectBaseBranch(repo, group, repoName, policy) {
  const relative = `${group}/${repoName}`;
  const override = policy.baseBranchOverrides[relative];
  if (override) return { base: override, baseRef: `origin/${override}`, source: 'override' };
  const masterFirst = policy.masterFirstPatterns.some((pattern) => glob(pattern).test(relative) || glob(pattern).test(repoName));
  const priorities = masterFirst ? policy.masterBranchPriority : policy.developmentBranchPriority;
  for (const base of priorities) {
    const r = repo.git(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${base}`]);
    if (r.status === 0) return { base, baseRef: `origin/${base}`, source: masterFirst ? 'master-first' : 'development' };
  }
  fail(`${relative}: none of the configured base branches exist on origin (${priorities.join(', ')})`);
}
