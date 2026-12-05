import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { workspaceIdentity } from './identity.mjs';
import { UserError } from './errors.mjs';

const run = (ws, args) => spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8' });
const ok = (ws, args) => run(ws, args).status === 0;
const output = (ws, args) => {
  const r = run(ws, args);
  if (r.status !== 0) throw new UserError(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout.trim();
};
const localBranchExists = (ws, name) => ok(ws, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
const hasCommits = (ws) => ok(ws, ['rev-parse', '--verify', 'HEAD']);
const currentBranch = (ws) => run(ws, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout?.trim() || '';

export function inspectBranches(ws, domain, overrides = {}) {
  const identity = workspaceIdentity(domain, overrides);
  const repo = fs.existsSync(path.join(ws, '.git'));
  if (!repo) return { ...identity, repo: false, currentBranch: null, commonExists: false, userExists: false, commits: false };
  return {
    ...identity,
    repo: true,
    currentBranch: currentBranch(ws) || null,
    commonExists: identity.commonBranch ? localBranchExists(ws, identity.commonBranch) : false,
    userExists: identity.userBranch ? localBranchExists(ws, identity.userBranch) : false,
    commits: hasCommits(ws),
  };
}

/** Initialize on the team branch, or create the team ref at the current HEAD. */
function ensureCommonBranch(ws, state) {
  const { commonBranch } = state;
  if (!state.repo) {
    const r = run(ws, ['init', '-b', commonBranch, '.']);
    if (r.status !== 0) throw new UserError(`git init -b ${commonBranch} failed: ${(r.stderr || '').trim()}`);
    return { ...state, repo: true, currentBranch: commonBranch, commits: false };
  }
  if (!state.currentBranch) throw new UserError('workspace is on a detached HEAD; check out a branch first');
  if (!state.commits) {
    // An unborn branch has no ref yet; point HEAD at the requested team branch.
    output(ws, ['symbolic-ref', 'HEAD', `refs/heads/${commonBranch}`]);
    return { ...state, currentBranch: commonBranch };
  }
  if (!localBranchExists(ws, commonBranch)) {
    const remoteRef = `refs/remotes/origin/${commonBranch}`;
    const startPoint = ok(ws, ['rev-parse', '--verify', '--quiet', remoteRef]) ? `origin/${commonBranch}` : 'HEAD';
    output(ws, ['branch', commonBranch, startPoint]);
  }
  return { ...state, commonExists: true };
}

/**
 * Ensure <teamName> and <username>/<os>, then select the requested one.
 * Never commits, pushes, resets, cleans or force-updates a ref.
 */
export function selectWorkspaceBranch(ws, domain, { common = false, username } = {}) {
  if (!domain?.teamName) throw new UserError('domain.json teamName is not set; use gojo branch --team <teamName>');
  // username comes from `gojo settings set username` (machine-local), never from domain.json.
  let state = ensureCommonBranch(ws, inspectBranches(ws, domain, username ? { username } : {}));
  const target = common ? state.commonBranch : state.userBranch;
  if (state.currentBranch === target) return { ...state, target, changed: false };

  if (!state.commits) {
    // The first commit will create this ref; HEAD still records the branch name.
    output(ws, ['symbolic-ref', 'HEAD', `refs/heads/${target}`]);
  } else if (!localBranchExists(ws, target)) {
    output(ws, ['switch', '-c', target, state.commonBranch]);
  } else {
    output(ws, ['switch', target]);
  }
  return { ...inspectBranches(ws, domain, username ? { username } : {}), target, changed: true };
}
