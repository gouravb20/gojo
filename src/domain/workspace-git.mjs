import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fail, note, say, warn } from '../cli/output.mjs';
import { notClonedMessage, repositoryDestinationMissing } from './repositories.mjs';
import { normalizeRepo } from './load.mjs';
import { realpathLoose, safeDomainPath } from '../core/paths.mjs';
import { assertCommit, assertGitSource, gitText, maskGitUrl, maskTextUrls } from '../core/git.mjs';
import { INCOMPLETE_SETUP_IGNORE } from '../new-setup.mjs';
import { inspectBranches, selectWorkspaceBranch } from '../branches.mjs';
/**
 * Initialise workspace submodules that are not cloned yet (a fresh `git clone`
 * of a published workspace). Submodules that already exist are left alone: gojo
 * never moves a clone to its gitlink commit and never rewrites its remote.
 * One level only; nested submodules are never initialised.
 */
export function syncSubmodules(ws, label = 'workspace') {
  if (!fs.existsSync(path.join(ws, '.gitmodules'))) return;
  const status = spawnSync('git', ['-C', ws, 'submodule', 'status'], { encoding: 'utf8' });
  if (status.status !== 0) fail(`git submodule status failed in ${ws}: ${(status.stderr || '').trim()}`);
  const missing = (status.stdout || '').split('\n').filter((line) => line.startsWith('-')).map((line) => line.slice(1).trim().split(/\s+/)[1]).filter(Boolean);
  if (!missing.length) return;
  // A gitlink that is "missing" because its folder holds local files is an
  // adoption, not something to clone over: cloning fails and the user gets a
  // raw git error. Explain the way forward instead and leave the folder alone.
  const pendingAdoption = missing.filter((rel) => {
    const dir = path.join(ws, rel);
    try { return fs.existsSync(dir) && fs.readdirSync(dir).length > 0; } catch { return false; }
  });
  for (const rel of pendingAdoption) warn(notClonedMessage(path.basename(rel), rel));
  const toInit = missing.filter((rel) => !pendingAdoption.includes(rel));
  if (!toInit.length) return;
  say(`initialising ${toInit.length} submodule${toInit.length === 1 ? '' : 's'}: ${label}`);
  const update = spawnSync('git', ['-C', ws, 'submodule', 'update', '--init', '--', ...toInit], { encoding: 'utf8' });
  if (update.status !== 0) fail(`git submodule update failed in ${ws}: ${(update.stderr || '').trim().slice(-500)}`);
}

export function reconcileRepository(ws, item, locked = null, key = null) {
  const repo = normalizeRepo(item);
  const dest = safeDomainPath(ws, repo.path, 'repository path');
  if (repositoryDestinationMissing(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!repo.repo) { fs.mkdirSync(dest, { recursive: true }); note(`created ${repo.path}`); return; }
    assertGitSource(repo.repo, `repository ${repo.path}`);
    if (locked?.commit) assertCommit(locked.commit, `domain.lock.json repositories.${repo.path}`);
    say(`cloning ${repo.path}${locked?.commit ? ` at ${locked.commit.slice(0, 12)}` : ''}`);
    const args = ['clone'];
    if (locked?.commit) args.push('--no-checkout');
    if (repo.ref) args.push('--branch', repo.ref);
    args.push('--', repo.repo, dest);
    const r = spawnSync('git', args, { encoding: 'utf8' });
    if (r.status !== 0) fail(`could not clone ${key ? `${key} ` : ''}${maskGitUrl(repo.repo)}: ${maskTextUrls((r.stderr || '').trim().slice(-500))}`);
    if (locked?.commit) {
      const checkout = spawnSync('git', ['-C', dest, 'checkout', '--detach', locked.commit], { encoding: 'utf8' });
      if (checkout.status !== 0) fail(`locked commit ${locked.commit} is unavailable in ${repo.path}: ${(checkout.stderr || '').trim().slice(-400)}`);
    }
    return;
  }
  if (repo.repo && !fs.existsSync(path.join(dest, '.git'))) fail(key ? notClonedMessage(key, repo.path) : `${dest} exists but is not a Git repository`);
}

/** True when `ws` is itself the top level of a Git repository (not merely inside one). */
export function workspaceIsGitRoot(ws) {
  const top = gitText(ws, ['rev-parse', '--show-toplevel']);
  return top !== null && realpathLoose(top) === realpathLoose(ws);
}

/** Keep the gojo-owned recovery marker out of Git without editing .gitignore. */
export function ensureIncompleteSetupExclude(ws) {
  const gitDir = path.join(ws, '.git');
  try {
    if (!fs.lstatSync(gitDir).isDirectory()) return;
    const info = path.join(gitDir, 'info');
    fs.mkdirSync(info, { recursive: true });
    const file = path.join(info, 'exclude');
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current.split(/\r?\n/).includes(INCOMPLETE_SETUP_IGNORE)) return;
    fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${INCOMPLETE_SETUP_IGNORE}\n`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/** Create a missing workspace repository; new/resume also selects its branches. */
export function ensureWorkspaceGit(ws, domain, { username = null, selectBranch = false } = {}) {
  const missing = !workspaceIsGitRoot(ws);
  if (missing) {
    fs.mkdirSync(ws, { recursive: true });
    const result = spawnSync('git', ['-C', ws, 'init'], { encoding: 'utf8' });
    if (result.status !== 0) fail(`could not initialize workspace Git repository: ${(result.stderr || result.stdout || '').trim()}`);
    note('initialized workspace Git repository');
  }
  ensureIncompleteSetupExclude(ws);
  if (domain?.teamName && (missing || selectBranch)) {
    return selectWorkspaceBranch(ws, domain, { username: username || undefined });
  }
  return { ...inspectBranches(ws, domain, username ? { username } : {}), target: null, changed: false };
}

/**
 * Register clones as Git submodules of the workspace repository: `.gitmodules`
 * plus a gitlink per path, committed locally in ONE commit that contains only
 * those paths (anything else the user staged stays staged). Without it a plain
 * `git add` offers to record the directory as an embedded repository.
 *
 * `entries` are { path, repo, branch? }. A path that already has a gitlink is
 * skipped (so this is idempotent); a path tracked as normal files is refused.
 * Returns the registered paths. It never pushes, never rewrites .gitmodules
 * sections it does not own, and does nothing outside a Git repository.
 */
export function registerWorkspaceSubmodules(ws, entries, { message }) {
  if (!entries.length || !workspaceIsGitRoot(ws)) return [];
  const registered = [];
  for (const entry of entries) {
    const rel = String(entry.path).replace(/^\/+|\/+$/g, ''); // relative to the workspace root
    if (!rel) continue;
    if ((gitText(ws, ['ls-files', '--stage', '--', rel]) || '').startsWith('160000 ')) continue;
    if (gitText(ws, ['ls-files', '--', rel])) {
      warn(`${rel} is tracked as normal files in the workspace repository; refusing to turn it into a submodule`);
      continue;
    }
    const args = ['submodule', 'add', '--force', ...(entry.branch ? ['--branch', entry.branch] : []), '--', entry.repo, rel];
    const r = spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8' });
    if (r.status !== 0) { warn(`could not register ${rel} as a submodule: ${maskTextUrls((r.stderr || '').trim().slice(-300))}`); continue; }
    registered.push({ rel, branch: entry.branch || null });
  }
  if (!registered.length) return [];
  const rels = registered.map((r) => r.rel);
  const commit = spawnSync('git', ['-C', ws, 'commit', '--no-verify', '-q', '-m', message(rels), '--', '.gitmodules', ...rels], { encoding: 'utf8' });
  if (commit.status !== 0) {
    warn(`${rels.join(', ')} ${rels.length === 1 ? 'is' : 'are'} staged as submodules but not committed; commit .gitmodules and ${rels.length === 1 ? 'it' : 'them'} before publishing`);
    return rels;
  }
  for (const r of registered) note(`${r.rel}: registered as a submodule${r.branch ? ` on ${r.branch}` : ''}`);
  return rels;
}
