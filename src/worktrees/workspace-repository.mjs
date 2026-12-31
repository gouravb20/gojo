// The workspace repository as a place to work in: a docs session (gojo docs)
// writes in a second worktree of it, on a branch from the team branch. The
// workspace's own working tree is never touched, whatever branch it is on and
// however dirty it is.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gitOriginUrl, gitOutput, gitText, maskTextUrls } from '../core/git.mjs';
import { fail } from '../cli/output.mjs';
import { WORKSPACE_REF } from '../docs-sessions.mjs';
import { domainIgnoreRules, ensureIgnoreRules } from '../domain/layout.mjs';
import { workspaceIsGitRoot } from '../domain/workspace-git.mjs';
import { markDocsWorktree } from '../workspace-owner.mjs';
import { createLifecycleWorktree, writeWorktreeMarker } from './lifecycle.mjs';
import { findWorktreeMarker } from './identity.mjs';
import { docsWorktreePath } from './paths.mjs';

const [GROUP, REPO] = WORKSPACE_REF.split('/');
// submodule.recurse off: the main clones are submodules of the workspace, and nothing here may reach into them.
const git = (ws, args) => spawnSync('git', ['-C', ws, '-c', 'submodule.recurse=false', ...args], { encoding: 'utf8' });
const has = (ws, ref) => git(ws, ['show-ref', '--verify', '--quiet', ref]).status === 0;

/** The branch pull requests to the workspace repository target, as origin has it, or null. */
function teamBranch(ws, domain) {
  const onOrigin = (name) => (name && has(ws, `refs/remotes/origin/${name}`) ? name : null);
  if (domain.teamName) return onOrigin(domain.teamName);
  const head = gitText(ws, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  return onOrigin(head?.replace(/^refs\/remotes\/origin\//, '')) || onOrigin(gitText(ws, ['branch', '--show-current']));
}

/** Fetch the workspace repository and name its team branch. Ends the command when there is nothing to send docs to. */
export function fetchTeamBranch(ws, domain) {
  if (!workspaceIsGitRoot(ws)) fail(`${ws} is not a Git repository, so its docs cannot be shared; publish the workspace first (gojo publish --help)`);
  if (!gitOriginUrl(ws)) fail('this workspace has no origin remote, so there is nowhere to send docs to; publish the workspace first (gojo publish --help)');
  const fetched = git(ws, ['fetch', '--no-recurse-submodules', '--prune', 'origin']);
  if (fetched.status !== 0) fail(`could not fetch the workspace repository: ${maskTextUrls((fetched.stderr || '').trim()).slice(-400)}`);
  const team = teamBranch(ws, domain);
  if (!team) {
    fail(domain.teamName
      ? `the workspace repository has no branch ${domain.teamName} on origin; publish the workspace first (gojo publish --help)`
      : 'the workspace repository has no team branch on origin; publish the workspace first (gojo publish --help), or set teamName in domain.json');
  }
  return team;
}

/** What already uses `name` as a branch of the workspace repository or as a session folder, or null. */
export function docsNameTaken(ws, domain, name, branch = name) {
  // The pattern also matches branches below it (name/x), which leave no room for a branch called name.
  if (gitText(ws, ['for-each-ref', '--count=1', '--format=%(refname)', `refs/heads/${branch}`])) return `branch ${branch} already exists in the workspace repository`;
  if (gitText(ws, ['for-each-ref', '--count=1', '--format=%(refname)', `refs/remotes/origin/${branch}`])) return `branch ${branch} already exists on the workspace repository's origin`;
  const dest = docsWorktreePath(ws, domain, name);
  return fs.existsSync(dest) ? `${dest} already exists` : null;
}

/** Local state stays out of Git through .git/info/exclude; .gitignore is a file of the working tree. */
function excludeLocalState(ws, domain) {
  const file = gitText(ws, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']);
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  ensureIgnoreRules(file, domainIgnoreRules(domain, ws));
}

const gitDirOf = (ws) => gitOutput(ws, ['rev-parse', '--absolute-git-dir'], `could not resolve the Git directory of ${ws}`);

/** The worktree of session `name` on `branch`, from origin/<team>, or from origin/<branch> when the branch was pushed before. */
export function createDocsWorktree(ws, domain, policy, { name, branch, team, taskId }) {
  excludeLocalState(ws, domain);
  const made = createLifecycleWorktree({
    ws, source: ws, sourceGitDir: gitDirOf(ws), group: GROUP, repoName: REPO, branch, destination: docsWorktreePath(ws, domain, name),
    baseOverride: has(ws, `refs/remotes/origin/${branch}`) ? `origin/${branch}` : '', lockedCommit: '', policy, declaredRef: team,
    workspaceRepository: true, taskId });
  markDocsWorktree(made.destination, { ws, name });
  return made;
}

/**
 * Put a session's worktree back when its folder was deleted but its branch,
 * with the commits on it, is still here. Returns false when there is no branch.
 */
export function restoreDocsWorktree(ws, domain, record) {
  const { slug: name, branch, id, repos: [home] } = record;
  if (!has(ws, `refs/heads/${branch}`)) return false;
  const dest = docsWorktreePath(ws, domain, name);
  git(ws, ['worktree', 'remove', '--force', dest]); // forget the vanished folder, and only that one
  const added = git(ws, ['worktree', 'add', dest, branch]);
  if (added.status !== 0) fail(`could not put the worktree of ${name} back: ${(added.stderr || '').trim().slice(-400)}`);
  adoptDocsWorktree(ws, { dest, name, branch, id, home });
  return true;
}

/** Make sure an existing worktree of a session carries both of gojo's markers. */
export function adoptDocsWorktree(ws, { dest, name, branch, id, home }) {
  const gitDir = gitDirOf(ws);
  if (!findWorktreeMarker(gitDir, dest)) {
    writeWorktreeMarker(ws, gitDir, { destination: dest, branch, base: home.base, baseRef: home.baseRef, baseCommit: home.baseCommit, group: GROUP, repoName: REPO, taskDir: name, taskId: id });
  }
  markDocsWorktree(dest, { ws, name });
}
