import path from 'node:path';
import fs from 'node:fs';
import { resolveContextRoot, selectBaseBranch, taskDirectoryName } from './policy.mjs';
import { fail, softly } from '../cli/output.mjs';
import { isWithin, realpathLoose, safeDomainPath } from '../core/paths.mjs';
import { normalizeRepo, SHARED_FOLDERS, slashTrim } from '../domain/load.mjs';
import { isFormerArtifactsLink } from '../domain/organization.mjs';
import { readDomainLock } from '../domain/store.mjs';
import { lockIdentityProblems } from '../domain/lock.mjs';
import { ensureDomainIgnores } from '../domain/workspace-git.mjs';
import { gitOutput, gitText } from '../core/git.mjs';
import { GOJO_REF } from '../gojo-branch.mjs';
import { createLifecycleWorktree, markerPath } from './lifecycle.mjs';
import { findWorktreeMarker } from './identity.mjs';
import { spawnSync } from 'node:child_process';
import { readJson } from '../core/files.mjs';
import { taskContext } from '../tasks/state.mjs';
import { readTaskRecord } from '../tasks/record.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { WORKSPACE_REF } from '../docs-sessions.mjs';
/** Where a task's local notes live (the directory exists once the worktree was created). */
export function ensureActiveContextPath(ws, policy, group, repo, taskDir) {
  return path.resolve(resolveContextRoot(ws, policy.contextRoot), group, repo, taskDir);
}

export function worktreeParts(group, repo, task) {
  for (const [label, value] of [['group', group], ['repository', repo]]) {
    if (!/^[A-Za-z0-9._-]+$/.test(value || '')) fail(`${label} must be one safe path segment`);
  }
  if (!task || task.startsWith('/') || task.includes('\\') || task.split('/').some((p) => !p || p === '.' || p === '..')) {
    fail('task must be a safe relative branch/path name');
  }
}

/** The worktree of docs session `name`: <worktrees.root>/_workspace/<name>, whatever worktrees.layout says. */
export function docsWorktreePath(ws, domain, name) {
  return path.join(safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true), WORKSPACE_REF.split('/')[0], name);
}

export function worktreeDestination(ws, domain, group, repo, task, taskDir = task) {
  worktreeParts(group, repo, task);
  if (`${group}/${repo}` === WORKSPACE_REF) return docsWorktreePath(ws, domain, taskDir);
  const layout = domain.worktrees.layout || '{group}/{repo}/{task}';
  for (const token of ['{group}', '{repo}', '{task}']) if (!layout.includes(token)) fail(`worktrees.layout must contain ${token}`);
  const relative = layout.replaceAll('{group}', group).replaceAll('{repo}', repo).replaceAll('{task}', taskDir);
  const root = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true);
  const dest = path.resolve(root, relative);
  if (dest !== root && !dest.startsWith(`${root}${path.sep}`)) fail('worktrees.layout escapes worktrees.root');
  return dest;
}

/**
 * The wiki and artifacts repositories are top-level (not under repositories.root).
 * They are worktree-capable like any declared repository: the group is the
 * setting name ('artifacts' or 'wiki') and the repo is the folder name, so
 * gojo worktree create artifacts <task> works. Only configured repositories count.
 */
export function topLevelRepos(ws, domain) {
  const found = new Map();
  for (const group of ['wiki', ...SHARED_FOLDERS]) {
    const section = domain[group];
    if (!section?.repo || typeof section.path !== 'string') continue;
    // Just pulled: until the next sync the folder is still the link to the organization's artifacts, not this repository.
    if (group === 'artifacts' && isFormerArtifactsLink(ws, domain)) continue;
    const repo = path.basename(section.path.replace(/\/+$/, ''));
    if (!/^[A-Za-z0-9._-]+$/.test(repo) || repo === '.' || repo === '..') continue;
    found.set(`${group}/${repo}`, { group, repo, source: safeDomainPath(ws, section.path, `${group}.path`) });
  }
  return found;
}

export function worktreeSource(ws, domain, group, repo) {
  worktreeParts(group, repo, 'task');
  if (`${group}/${repo}` === WORKSPACE_REF) return path.resolve(ws); // a docs session (gojo docs)
  const top = topLevelRepos(ws, domain).get(`${group}/${repo}`);
  if (top) return top.source;
  return safeDomainPath(ws, `${domain.repositories.root}/${group}/${repo}`, 'worktree source');
}

/** The branch (or tag or commit) domain.json declares for a repository, the wiki or artifacts; '' when it names none. */
export function declaredRef(domain, group, repo) {
  const rel = `${slashTrim(domain.repositories?.root || 'repos')}/${group}/${repo}`;
  const item = (domain.repositories?.items || []).map(normalizeRepo).find((entry) => slashTrim(entry.path) === rel);
  if (item) return item.ref || '';
  const section = ['wiki', ...SHARED_FOLDERS].includes(group) ? domain[group] : null;
  return section?.repo && path.basename(slashTrim(section.path)) === repo ? section.ref || '' : '';
}

/** One line when domain.json and the worktree policy disagree on where work starts, else ''. */
export const baseChoiceNote = (ref, result) => (result.policyBase
  ? `${ref} starts from ${result.base}, the branch domain.json declares; the worktree policy alone would pick ${result.policyBase}`
  : '');

/** Create one task worktree (`gojo worktree create`, `gojo task start --worktrees` and `gojo start`). */
export function createTaskWorktree(ws, domain, policy, topLevel, group, repo, task, { base = '', lockedBase = false, taskId = '' } = {}) {
  if (`${group}/${repo}` === WORKSPACE_REF) fail('a worktree of the workspace repository belongs to a docs session; start one with gojo docs <group/repo>');
  const source = worktreeSource(ws, domain, group, repo);
  if (!fs.existsSync(path.join(source, '.git'))) fail(`worktree source is not a Git repository: ${source}`);
  const lock = readDomainLock(ws, false);
  if (lock) {
    const problems = lockIdentityProblems(ws, domain, lock);
    if (problems.length) fail(`cannot create a reproducible worktree with a stale lock:\n  - ${problems.join('\n  - ')}`);
  }
  const repoPath = `${domain.repositories.root}/${group}/${repo}`.replaceAll(path.sep, '/');
  const lockedCommit = lock?.repositories?.[repoPath]?.commit;
  const taskDir = taskDirectoryName(task, policy);
  const dest = worktreeDestination(ws, domain, group, repo, task, taskDir);
  ensureDomainIgnores(ws, domain);
  const sourceGitDir = gitOutput(source, ['rev-parse', '--absolute-git-dir'], `could not resolve Git directory for ${source}`);
  return createLifecycleWorktree({
    ws, source, sourceGitDir, group, repoName: repo, branch: task, destination: dest,
    baseOverride: base || '', lockedCommit: lockedCommit || '', useLockedBase: Boolean(lockedBase), policy,
    declaredRef: declaredRef(domain, group, repo),
    topLevel: topLevel.has(`${group}/${repo}`), taskId });
}

/**
 * Remove one task worktree; refuses unmanaged, dirty or unpushed work unless
 * forced. `providerMerged` is a head-bound attestation from finish cleanup,
 * not a general force flag: it only permits branch -D after the normal checks
 * and Git's own branch -d refusal (needed for a provider-side squash merge).
 */
export function removeTaskWorktree(source, dest, { force = false, providerMerged = null } = {}) {
  if (!fs.existsSync(path.join(source, '.git'))) fail(`worktree source is not a Git repository: ${source}`);
  const sourceGitDir = gitOutput(source, ['rev-parse', '--absolute-git-dir'], `could not resolve Git directory for ${source}`);
  const listed = gitOutput(source, ['worktree', 'list', '--porcelain'], `could not list the worktrees of ${source}`).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => realpathLoose(l.slice(9)));
  if (!listed.includes(realpathLoose(dest))) fail(`${dest} is not a worktree of ${source}`);
  if (isWithin(realpathLoose(dest), realpathLoose(process.cwd()))) fail('the current directory is inside this worktree; leave it before removing it');
  const found = findWorktreeMarker(sourceGitDir, dest);
  const markerFile = found?.file || markerPath(sourceGitDir, dest);
  const marker = found?.marker ?? null;
  if (marker?.created_by !== 'gojo' && !force) fail(`${dest} was not created by gojo; pass --force to remove it anyway`);
  const branch = gitText(dest, ['branch', '--show-current']) || null;
  // A head-bound provider attestation ({ head, branch?, provider?, id?, url? })
  // is resolved before anything is removed. It must name this worktree's
  // current HEAD (and branch, when given); anything else waives nothing.
  const attestedHead = typeof providerMerged?.head === 'string' ? providerMerged.head.toLowerCase() : '';
  const headBeforeRemoval = gitText(dest, ['rev-parse', '--verify', 'HEAD']);
  const attested = Boolean(!force && branch && providerMerged && typeof providerMerged === 'object'
    && /^[0-9a-f]{40,64}$/.test(attestedHead)
    && (providerMerged.branch === undefined || providerMerged.branch === null || providerMerged.branch === branch)
    && headBeforeRemoval === attestedHead
    && gitText(source, ['rev-parse', '--verify', `refs/heads/${branch}`]) === attestedHead);
  if (!force) {
    const dirty = gitText(dest, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--no-renames']);
    if (dirty) fail(`${dest} has uncommitted changes (commit or discard them, or pass --force):\n  ${dirty.split('\n').slice(0, 8).join('\n  ')}`);
    const count = branch ? gitText(source, ['rev-list', '--count', branch, '--not', '--remotes']) : '0';
    if (count === null || !/^\d+$/.test(count)) fail(`could not verify that branch ${branch || '(detached)'} is fully pushed`);
    const unpushed = Number(count);
    if (unpushed && !attested) fail(`branch ${branch} has ${unpushed} commit(s) that are on no remote (push them, or pass --force)`);
  }
  gitOutput(source, ['worktree', 'remove', ...(force ? ['--force'] : []), dest], `git worktree remove failed for ${dest}`);
  fs.rmSync(markerFile, { force: true });
  // Only a branch gojo made can be deleted. Normally Git itself must consider
  // it merged. A squash merge needs -D, but only when the provider attested the
  // exact local HEAD removed above and after the ordinary -d attempt failed.
  let branchDeleted = false;
  let branchForceDeleted = false;
  if (branch && marker?.created_by === 'gojo') {
    branchDeleted = spawnSync('git', ['-C', source, 'branch', '-d', branch], { encoding: 'utf8' }).status === 0;
    // -D only for the attested squash/rebase case, and only while the local
    // branch still points at exactly the attested commit.
    if (!branchDeleted && attested && gitText(source, ['rev-parse', '--verify', `refs/heads/${branch}`]) === attestedHead) {
      branchForceDeleted = spawnSync('git', ['-C', source, 'branch', '-D', branch], { encoding: 'utf8' }).status === 0;
      branchDeleted = branchForceDeleted;
    }
  }
  return {
    destination: dest, branch, branchDeleted, branchForceDeleted,
    branchDeleteMode: branchForceDeleted ? 'provider-merged' : (branchDeleted ? 'ancestor' : 'kept'),
  };
}

/**
 * The ref a worktree's work has to reach to count as merged, or { reason } when
 * there is none. It is the branch new work starts from, not the base the marker
 * recorded: that can be a feature branch, even this work's own branch on the
 * server, where every push would look like a merge. Docs worktrees merge into the
 * local gojo branch, and a clone without origin only has the recorded base.
 */
function mergedInto(source, domain, policy, group, repo, marker) {
  if (marker.base_ref === GOJO_REF) return { ref: GOJO_REF };
  if (gitText(source, ['remote', 'get-url', 'origin']) === null) {
    return marker.base_ref && marker.base_ref !== marker.branch ? { ref: marker.base_ref } : { reason: 'no origin and no recorded base branch' };
  }
  const repository = { git: (args) => spawnSync('git', ['-C', source, ...args], { encoding: 'utf8' }) };
  try { return { ref: selectBaseBranch(repository, group, repo, policy, declaredRef(domain, group, repo)).baseRef }; }
  catch (error) { return { reason: error.message }; }
}

/** The workspace repository, when a docs session ever had a worktree of it. */
function docsSource(ws) {
  const [group, repo] = WORKSPACE_REF.split('/');
  const gitDir = fs.existsSync(path.join(ws, '.git')) ? gitText(ws, ['rev-parse', '--absolute-git-dir']) : null;
  return gitDir && fs.existsSync(path.join(gitDir, 'gojo-worktrees')) ? [{ group, repo, source: path.resolve(ws), docs: true }] : [];
}

/** `worktree prune`: forget vanished worktrees; with --merged, list (or with --apply remove) finished ones. */
export function pruneWorktrees(ws, domain, policy, opts) {
  const report = { pruned: [], merged: [], removed: [], kept: [] };
  for (const c of [...mainCloneDirs(ws, domain), ...docsSource(ws)]) {
    const out = spawnSync('git', ['-C', c.source, 'worktree', 'prune', '-v'], { encoding: 'utf8' });
    for (const line of `${out.stdout || ''}${out.stderr || ''}`.split('\n').filter(Boolean)) report.pruned.push(`${c.group}/${c.repo}: ${line}`);
    const gitDir = gitText(c.source, ['rev-parse', '--absolute-git-dir']);
    if (!gitDir) continue;
    const markers = path.join(gitDir, 'gojo-worktrees');
    const live = new Set((gitText(c.source, ['worktree', 'list', '--porcelain']) || '').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => realpathLoose(l.slice(9))));
    for (const name of fs.existsSync(markers) ? fs.readdirSync(markers) : []) {
      const file = path.join(markers, name);
      const marker = readJson(file, null);
      if (marker?.path && !live.has(realpathLoose(marker.path)) && !fs.existsSync(marker.path)) { fs.rmSync(file, { force: true }); report.pruned.push(`${c.group}/${c.repo}: stale marker for ${marker.path}`); continue; }
      if (!opts.merged || !marker?.path || !live.has(realpathLoose(marker.path)) || marker.created_by !== 'gojo') continue;
      const wt = marker.path;
      const label = `${c.group}/${c.repo} ${marker.task}`;
      if (c.docs) { report.kept.push(`${label}: a docs session; gojo docs finish ${marker.task} --cleanup removes it after the merge`); continue; }
      const tip = gitText(wt, ['rev-parse', 'HEAD']);
      const clean = !gitText(wt, ['status', '--porcelain']);
      // A fresh worktree has no commits of its own: only finished work (commits that reached the target) is a candidate.
      const target = mergedInto(c.source, domain, policy, c.group, c.repo, marker);
      const reason = !marker.base_commit ? 'created before merge tracking'
        : !clean ? 'uncommitted changes'
        : !tip || tip === marker.base_commit ? 'no commits of its own yet'
        : !target.ref ? target.reason
        : spawnSync('git', ['-C', wt, 'merge-base', '--is-ancestor', 'HEAD', target.ref], { encoding: 'utf8' }).status === 0 ? null
        : `not merged into ${target.ref}`;
      if (reason) { report.kept.push(`${label}: ${reason}`); continue; }
      report.merged.push(label);
      if (opts.apply) {
        try { softly(() => removeTaskWorktree(c.source, wt)); report.removed.push(label); } catch (e) { report.kept.push(`${label}: ${e.message}`); }
      }
    }
  }
  return report;
}

/** Every main clone of the workspace: declared repositories plus the wiki/artifacts/tasks repositories. */
export function mainCloneDirs(ws, domain) {
  const found = [];
  const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
  if (fs.existsSync(root)) {
    for (const group of fs.readdirSync(root).sort()) {
      if (!fs.statSync(path.join(root, group)).isDirectory()) continue;
      for (const repo of fs.readdirSync(path.join(root, group)).sort()) {
        const source = path.join(root, group, repo);
        if (fs.existsSync(path.join(source, '.git'))) found.push({ group, repo, source });
      }
    }
  }
  for (const top of topLevelRepos(ws, domain).values()) if (fs.existsSync(path.join(top.source, '.git'))) found.push(top);
  return found;
}

/** The branch a task works on: --task may be a task record id, a legacy task id or a plain branch name. */
export async function resolveTaskBranch(opts, ref) {
  const record = readTaskRecord(opts.workspacePath || workspaceDir(), String(ref));
  if (record) return { branch: record.branch, task: record };
  if (/^t-[0-9a-z]{6}$/.test(ref)) {
    const T = await import('../tasks.mjs');
    const ctx = taskContext(opts);
    const task = T.loadTasks(ctx.roots).tasks.find((t) => t.id === ref);
    if (task) return { branch: task.branch || task.id, task };
  }
  return { branch: ref, task: null };
}

/** Run `fn` with fail() throwing instead of exiting, so a caller can report one failure and go on. */
export function agentRepoRef(ref) {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(String(ref))) fail(`'${ref}' is not a repository reference (use group/repo)`);
  return ref;
}
