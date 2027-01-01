// Scratch worktrees of a docs session (gojo docs --scratch): a throwaway copy of
// a product repository where a skill may build and run things. It is cut from the
// declared branch, never pushed, and removed with everything in it at cleanup.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../cli/output.mjs';
import { gitOutput, gitText } from '../core/git.mjs';
import { blockPush } from '../gojo-branch.mjs';
import { findWorktreeMarker } from './identity.mjs';
import { createLifecycleWorktree, writeWorktreeMarker } from './lifecycle.mjs';
import { declaredRef, removeTaskWorktree, topLevelRepos, worktreeDestination, worktreeSource } from './paths.mjs';
import { taskDirectoryName } from './policy.mjs';

const git = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
const hasBranch = (source, branch) => git(source, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
const gitDirOf = (source) => gitOutput(source, ['rev-parse', '--absolute-git-dir'], `could not resolve the Git directory of ${source}`);

/** The scratch branch of session `name`; its folder is called the same. */
export const scratchBranch = (name) => `${name}-scratch`;

/** Where the scratch worktree of `ref` for session `name` is: { source, group, repo, branch, dest }. */
export function scratchPlace(ws, domain, policy, ref, name) {
  const [group, repo] = ref.split('/');
  const branch = scratchBranch(name);
  return { source: worktreeSource(ws, domain, group, repo), group, repo, branch, dest: worktreeDestination(ws, domain, group, repo, branch, taskDirectoryName(branch, policy)) };
}

/** What already uses the scratch name of `ref`, or null. */
export function scratchTaken(ws, domain, policy, ref, name) {
  const { source, branch, dest } = scratchPlace(ws, domain, policy, ref, name);
  if (gitText(source, ['for-each-ref', '--count=1', '--format=%(refname)', `refs/heads/${branch}`])) return `branch ${branch} already exists in ${ref}`;
  return fs.existsSync(dest) ? `${dest} already exists` : null;
}

/** Create one: { dest, commit, baseRef }. The lock is not consulted: docs describe the declared branch as it is now. */
export function createScratchWorktree(ws, domain, policy, ref, { name, taskId }) {
  const { source, group, repo, branch, dest } = scratchPlace(ws, domain, policy, ref, name);
  const made = createLifecycleWorktree({
    ws, source, sourceGitDir: gitDirOf(source), group, repoName: repo, branch, destination: dest,
    baseOverride: '', lockedCommit: '', policy, declaredRef: declaredRef(domain, group, repo),
    topLevel: topLevelRepos(ws, domain).has(ref), taskId });
  if (blockPush(source, branch) === null) {
    removeScratchWorktree(ws, domain, ref, { dest, name });
    fail(`could not block pushes of ${branch} in ${ref}`);
  }
  return { dest, commit: made.commit, baseRef: made.baseRef };
}

/**
 * One that a start made for this very task but was stopped before it could be
 * recorded: like createScratchWorktree, or null. Without gojo's note about it,
 * nobody has been told of it either: it is removed when nothing is in it yet.
 */
export function adoptScratchWorktree(ws, domain, policy, ref, { name, taskId }) {
  const { source, branch, dest } = scratchPlace(ws, domain, policy, ref, name);
  if (!fs.existsSync(dest)) return null;
  const marker = findWorktreeMarker(gitDirOf(source), dest)?.marker;
  if (!marker && gitText(dest, ['branch', '--show-current']) === branch && gitText(dest, ['status', '--porcelain', '--untracked-files=all']) === ''
    && gitText(dest, ['rev-list', '--count', 'HEAD', '--not', '--remotes']) === '0') {
    if (git(source, ['worktree', 'remove', dest]).status === 0) git(source, ['branch', '-D', branch]);
    return null;
  }
  if (marker?.created_by !== 'gojo' || marker.task_id !== taskId || marker.branch !== branch || !marker.base_commit) return null;
  if (gitText(dest, ['branch', '--show-current']) !== branch) return null;
  blockPush(source, branch);
  return { dest, commit: marker.base_commit, baseRef: marker.base_ref || '' };
}

/** Put back a scratch worktree whose folder was deleted, from its branch. False when the branch is gone too. */
export function restoreScratchWorktree(ws, domain, ref, { dest, name, taskId, base, baseRef }) {
  const [group, repo] = ref.split('/');
  const source = worktreeSource(ws, domain, group, repo);
  const branch = scratchBranch(name);
  if (!hasBranch(source, branch)) return false;
  git(source, ['worktree', 'remove', '--force', dest]); // forget the vanished folder, and only that one
  const added = git(source, ['worktree', 'add', dest, branch]);
  if (added.status !== 0) fail(`could not put the scratch worktree of ${ref} back: ${(added.stderr || '').trim().slice(-400)}`);
  blockPush(source, branch);
  const gitDir = gitDirOf(source);
  if (!findWorktreeMarker(gitDir, dest)) {
    writeWorktreeMarker(source, gitDir, { destination: dest, branch, base: baseRef.replace(/^origin\//, ''), baseRef, baseCommit: base, group, repoName: repo, taskDir: path.basename(dest), taskId });
  }
  return true;
}

/**
 * Remove one with everything in it: uncommitted files, commits and its branch.
 * It refuses a folder that is not this session's scratch worktree, and one that
 * was switched to another branch: that is somebody's work, not scratch.
 */
export function removeScratchWorktree(ws, domain, ref, { dest, name }) {
  const [group, repo] = ref.split('/');
  const source = worktreeSource(ws, domain, group, repo);
  const branch = scratchBranch(name);
  if (fs.existsSync(dest)) {
    const marker = findWorktreeMarker(gitDirOf(source), dest)?.marker;
    if (marker?.created_by !== 'gojo' || marker.branch !== branch) fail(`${dest} is not the scratch worktree of ${name}`);
    const there = gitText(dest, ['branch', '--show-current']);
    if (there !== branch) fail(`${dest} is on ${there ? `branch ${there}` : 'a detached commit'}, not ${branch}; move that work away, switch back and run this again`);
    removeTaskWorktree(source, dest, { force: true });
  } else git(source, ['worktree', 'remove', '--force', dest]);
  if (!hasBranch(source, branch)) return;
  const deleted = git(source, ['branch', '-D', branch]);
  if (deleted.status !== 0) fail(`could not delete the scratch branch ${branch} of ${ref}: ${(deleted.stderr || '').trim().slice(-400)}`);
}
