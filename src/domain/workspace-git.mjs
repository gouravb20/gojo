import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fail, note, say, warn } from '../cli/output.mjs';
import { notClonedMessage, repositoryDestinationMissing } from './repositories.mjs';
import { declaredRepositories, normalizeRepo, repositoryEntries, SHARED_FOLDERS, slashPath } from './load.mjs';
import { isWithin, realpathLoose, safeDomainPath } from '../core/paths.mjs';
import { assertCommit, assertGitSource, gitAsync, gitText, maskGitUrl, maskTextUrls, repositoryDirty } from '../core/git.mjs';
import { INCOMPLETE_SETUP_IGNORE, INCOMPLETE_SETUP_RELATIVE } from '../new-setup.mjs';
import { inspectBranches, selectWorkspaceBranch } from '../branches.mjs';
import { workspaceIdentity } from '../identity.mjs';
import { settingsUsername } from '../core/settings.mjs';
import { domainIgnoreRules, ensureIgnoreRules, localWorktreePath, removeIgnoreRules } from './layout.mjs';
import { guardedGitText } from '../git-guard.mjs';
import { gitmodulesNamesForPaths, undeclaredGitlinks } from '../superproject.mjs';
import { writeJson } from '../core/files.mjs';
import { commitOf, contentCommit, isLocalOnly, localHeadProblem, publishedBase } from '../gojo-branch.mjs';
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
  const update = spawnSync('git', ['-C', ws, 'submodule', 'update', '--init', '--jobs', String(cloneJobs()), '--', ...toInit], { encoding: 'utf8' });
  if (update.status !== 0) fail(`git submodule update failed in ${ws}: ${(update.stderr || '').trim().slice(-500)}`);
}

/**
 * Check one declared repository and return the clone it still needs, or null.
 * Everything that needs no network happens here, so a bad declaration fails
 * before any clone starts.
 */
export function planRepository(ws, item, locked = null, key = null) {
  const repo = normalizeRepo(item);
  const dest = safeDomainPath(ws, repo.path, 'repository path');
  if (repositoryDestinationMissing(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!repo.repo) { fs.mkdirSync(dest, { recursive: true }); note(`created ${repo.path}`); return null; }
    assertGitSource(repo.repo, `repository ${repo.path}`);
    if (locked?.commit) assertCommit(locked.commit, `domain.lock.json repositories.${repo.path}`);
    return { repo, dest, commit: locked?.commit || null, key };
  }
  if (repo.repo && !fs.existsSync(path.join(dest, '.git'))) fail(key ? notClonedMessage(key, repo.path) : `${dest} exists but is not a Git repository`);
  return null;
}

const MAX_CLONE_JOBS = 32;
const SSH_URL = /^(ssh:\/\/|[^/:@\s]+@[^/:\s]+:)/;

/** How many repositories are cloned at once: GOJO_CLONE_JOBS, default 24; 1 clones one after another. */
export function cloneJobs(env = process.env) {
  const raw = env.GOJO_CLONE_JOBS;
  if (raw === undefined || raw === '') return 24;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CLONE_JOBS) fail(`GOJO_CLONE_JOBS must be a whole number from 1 to ${MAX_CLONE_JOBS}, not ${JSON.stringify(raw)}`);
  return n;
}

/**
 * Blobless clones (full history, file contents fetched when Git needs them)
 * unless GOJO_FULL_CLONE=1. A server without filter support sends everything.
 */
export const cloneFilterArgs = (env = process.env) => (env.GOJO_FULL_CLONE === '1' ? [] : ['--filter=blob:none']);

/** Remove what a failed clone left, keeping an uninitialised gitlink's empty folder. */
function clearFailedClone(plan) {
  fs.rmSync(plan.dest, { recursive: true, force: true });
  if (plan.placeholder) fs.mkdirSync(plan.dest, { recursive: true });
}

/** Clone and check out one planned repository; returns an error text or null. */
async function cloneOne(plan, filter) {
  const { repo, dest, commit, key } = plan;
  // A repository nested in another one is cloned after it, and its folder may
  // now hold the outer repository's files: never clone over (or clean up) them.
  if (!repositoryDestinationMissing(dest)) return key ? notClonedMessage(key, repo.path) : `${dest} exists but is not a Git repository`;
  plan.placeholder = fs.existsSync(dest);
  const args = ['clone', '-q', ...filter];
  if (commit) args.push('--no-checkout');
  if (repo.ref) args.push('--branch', repo.ref);
  args.push('--', repo.repo, dest);
  let r = await gitAsync(args);
  if (r.status !== 0) {
    // A dropped connection is common on a long run; one retry covers it.
    clearFailedClone(plan);
    warn(`${repo.path}: clone failed, retrying once (${maskTextUrls(r.stderr.trim().split('\n').pop() || 'no output')})`);
    r = await gitAsync(args);
  }
  if (r.status !== 0) {
    clearFailedClone(plan);
    return `could not clone ${key ? `${key} ` : ''}${maskGitUrl(repo.repo)}: ${maskTextUrls(r.stderr.trim().slice(-500))}`;
  }
  if (commit) {
    const checkout = await gitAsync(['-C', dest, 'checkout', '-q', '--detach', commit]);
    if (checkout.status !== 0) return `locked commit ${commit} is unavailable in ${repo.path}: ${checkout.stderr.trim().slice(-400)}`;
  }
  return null;
}

/**
 * Clone the planned repositories, GOJO_CLONE_JOBS at a time. One failure does
 * not stop the others; all failures are reported together at the end, so a
 * re-run only clones what is still missing.
 */
export async function cloneRepositories(plans, { jobs = null, filter = cloneFilterArgs() } = {}) {
  if (!plans.length) return;
  const total = plans.length;
  let chosen = jobs ?? cloneJobs();
  // Without an agent, every SSH connection may ask for the key's passphrase on
  // the terminal; parallel clones would ask all at once.
  if (jobs === null && !process.env.GOJO_CLONE_JOBS && chosen > 1 && total > 1 && process.stdin.isTTY
    && !process.env.SSH_AUTH_SOCK && plans.some((plan) => SSH_URL.test(plan.repo.repo))) {
    note('no ssh-agent is running, so repositories are cloned one at a time (a key passphrase is asked per clone); start ssh-agent and ssh-add, or set GOJO_CLONE_JOBS, to clone in parallel');
    chosen = 1;
  }
  const width = Math.min(chosen, total);
  if (total > 1) say(`cloning ${total} repositories, ${width} at a time`);
  const failures = [];
  const failed = [];
  let done = 0;
  const runRound = async (round) => {
    let next = 0;
    const worker = async () => {
      while (next < round.length) {
        const plan = round[next++];
        if (total === 1) say(`cloning ${plan.repo.path}${plan.commit ? ` at ${plan.commit.slice(0, 12)}` : ''}`);
        const error = await cloneOne(plan, filter);
        done += 1;
        if (error) { failures.push(error); failed.push(plan.dest); }
        else if (total > 1) note(`[${done}/${total}] cloned ${plan.repo.path}${plan.commit ? ` at ${plan.commit.slice(0, 12)}` : ''}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(width, round.length) }, worker));
  };
  // Rounds by nesting: a repository inside another planned one waits for it,
  // and is skipped when that one failed. Usually there is a single round.
  let pending = plans;
  while (pending.length) {
    const round = pending.filter((plan) => !pending.some((other) => other !== plan && isWithin(other.dest, plan.dest)));
    await runRound(round);
    pending = pending.filter((plan) => !round.includes(plan));
    for (const plan of pending.filter((p) => failed.some((dest) => isWithin(dest, p.dest)))) {
      failures.push(`${plan.repo.path} was not cloned: the repository around it failed`);
      failed.push(plan.dest);
    }
    pending = pending.filter((plan) => !failed.includes(plan.dest));
  }
  if (failures.length === 1) fail(failures[0]);
  if (failures.length) {
    fail(`could not clone ${failures.length} of ${total} repositories (the others are cloned; run the same command again to retry):\n  - ${failures.join('\n  - ')}`);
  }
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
function pendingUnregisterFile(ws) {
  const dir = gitText(ws, ['rev-parse', '--absolute-git-dir']);
  return dir ? path.join(dir, 'gojo-pending-unregister.json') : null;
}

function readPendingUnregister(ws) {
  const file = pendingUnregisterFile(ws);
  if (!file || !fs.existsSync(file)) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    const paths = [...new Set((Array.isArray(value.paths) ? value.paths : []).filter((rel) => typeof rel === 'string'
      && (gitText(ws, ['ls-tree', 'HEAD', '--', rel]) || '').startsWith('160000 ')))];
    if (!paths.length) { fs.rmSync(file, { force: true }); return null; }
    if (paths.length !== value.paths.length) writeJson(file, { paths }, true);
    return { paths };
  } catch { return null; }
}

function writePendingUnregister(ws, rels) {
  const file = pendingUnregisterFile(ws);
  if (file) writeJson(file, { paths: rels }, true);
}

function clearPendingUnregister(ws) {
  const file = pendingUnregisterFile(ws);
  if (file) fs.rmSync(file, { force: true });
}

function commitStagedSubmodules(ws, message, rels, commit, pins = null) {
  if (readPendingUnregister(ws)) {
    warn('pending submodule removals must be committed before other .gitmodules changes; rerun gojo sync --commit');
    return false;
  }
  const paths = ['.gitmodules', ...rels];
  // `git commit -- <path>` records a clone's HEAD again, not the staged gitlink. When that HEAD, or the
  // gitlink committed earlier, is a local gojo commit, build the commit from the reference commits instead.
  const local = rels.some((rel) => {
    const dest = path.resolve(ws, rel);
    return isLocalOnly(dest, gitText(dest, ['rev-parse', '--verify', '-q', 'HEAD'])) || isLocalOnly(dest, recordedGitlink(ws, rel));
  });
  // submodule.<name>.ignore=all hides a staged gitlink from this comparison.
  const staged = spawnSync('git', ['-C', ws, 'diff', '--cached', '--quiet', ...(local ? ['--ignore-submodules=none'] : []), '--', ...paths], { encoding: 'utf8' });
  if (staged.status === 0) return false;
  if (!commit) {
    note(`submodule changes staged, not committed: ${rels.join(', ')}; rerun gojo sync --commit or commit exactly ${paths.join(' ')}`);
    return false;
  }
  if (local) {
    const gitlinks = rels.map((rel) => ({ rel, commit: gitlinkCommit(ws, rel, pins) })).filter((link) => link.commit);
    for (const { rel, commit: oid } of gitlinks) spawnSync('git', ['-C', ws, 'update-index', '--cacheinfo', `160000,${oid},${rel}`], { encoding: 'utf8' });
    if (commitPathsFromHead(ws, message, { files: ['.gitmodules'], gitlinks })) {
      // The commit took .gitmodules from the working tree, as `git commit -- <path>` does: so must the index.
      if (fs.existsSync(path.join(ws, '.gitmodules'))) spawnSync('git', ['-C', ws, 'add', '--', '.gitmodules'], { encoding: 'utf8' });
      return true;
    }
    warn(`${rels.join(', ')}: staged as submodules but not committed (the workspace needs a first commit and a Git identity); rerun gojo sync --commit`);
    return false;
  }
  const result = spawnSync('git', ['-C', ws, 'commit', '--no-verify', '-q', '-m', message, '--', ...paths], { encoding: 'utf8' });
  if (result.status !== 0) {
    warn(`${rels.join(', ')} ${rels.length === 1 ? 'is' : 'are'} staged as submodules but not committed; commit ${paths.join(' ')} before publishing`);
    return false;
  }
  return true;
}

/** The commit staged for a gitlink path, or ''. */
const stagedGitlink = (ws, rel) => /^160000 ([0-9a-f]+) /.exec(gitText(ws, ['ls-files', '--stage', '--', rel]) || '')?.[1] || '';

/** The commit the workspace's HEAD records for a gitlink path, or ''. */
const recordedGitlink = (ws, rel) => /^160000 commit ([0-9a-f]+)/.exec(gitText(ws, ['ls-tree', 'HEAD', '--', rel]) || '')?.[1] || '';

/**
 * True when the workspace has staged or committed a local gojo commit for this
 * clone. A plain `git add -A` or `git commit -a` does that, and `git status`
 * does not show it (gojo sets submodule.<name>.ignore=all).
 */
export const recordsLocalCommit = (ws, rel) => [stagedGitlink(ws, rel), recordedGitlink(ws, rel)].some((oid) => isLocalOnly(path.resolve(ws, rel), oid));

/**
 * What a gitlink should record for a registered clone: the locked commit
 * (`pins`: the lock's repositories, null while it is being rewritten), else the
 * clone's reference commit. A clone in an unsafe state keeps what is staged, or
 * the reference commit under it when that is a local gojo commit. '' = nothing safe.
 */
function gitlinkCommit(ws, rel, pins) {
  const dest = path.resolve(ws, rel);
  const staged = stagedGitlink(ws, rel);
  if (!staged || !fs.existsSync(path.join(dest, '.git'))) return staged;
  const pin = Object.entries(pins || {}).find(([key]) => key.replace(/^\/+|\/+$/g, '') === rel)?.[1]?.commit;
  if (pin && commitOf(dest, pin) && !isLocalOnly(dest, pin)) return pin;
  if (!localHeadProblem(dest)) return contentCommit(dest) || staged;
  return isLocalOnly(dest, staged) ? publishedBase(dest, staged) || '' : staged;
}

export function registerWorkspaceSubmodules(ws, entries, { message, commit = false, pins = null }) {
  if (!entries.length || !workspaceIsGitRoot(ws) || readPendingUnregister(ws)) return [];
  const registered = [];
  for (const entry of entries) {
    const rel = String(entry.path).replace(/^\/+|\/+$/g, ''); // relative to the workspace root
    if (!rel) continue;
    if ((gitText(ws, ['ls-files', '--stage', '--', rel]) || '').startsWith('160000 ')) {
      // A previous default sync may have staged the gitlink deliberately.
      registered.push({ rel, branch: entry.branch || null, added: false });
      continue;
    }
    if (gitText(ws, ['ls-files', '--', rel])) {
      warn(`${rel} is tracked as normal files in the workspace repository; refusing to turn it into a submodule`);
      continue;
    }
    const dest = path.resolve(ws, rel);
    const unsafe = fs.existsSync(path.join(dest, '.git')) ? localHeadProblem(dest) : null;
    if (unsafe) { warn(`${rel}: not registered as a submodule: ${unsafe}`); continue; }
    const args = ['submodule', 'add', '--force', ...(entry.branch ? ['--branch', entry.branch] : []), '--', entry.repo, rel];
    const r = spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8' });
    if (r.status !== 0) { warn(`could not register ${rel} as a submodule: ${maskTextUrls((r.stderr || '').trim().slice(-300))}`); continue; }
    registered.push({ rel, branch: entry.branch || null, added: true });
  }
  // A local gojo commit exists in one clone only: a gitlink records the reference commit under it.
  for (const entry of [...registered]) {
    const dest = path.resolve(ws, entry.rel);
    if (!isLocalOnly(dest, stagedGitlink(ws, entry.rel))) continue;
    const oid = gitlinkCommit(ws, entry.rel, pins);
    if (oid && spawnSync('git', ['-C', ws, 'update-index', '--cacheinfo', `160000,${oid},${entry.rel}`], { encoding: 'utf8' }).status === 0) continue;
    warn(`${entry.rel}: not registered as a submodule: ${localHeadProblem(dest) || 'its reference commit could not be staged'}`);
    // Back to what the workspace has committed for it, or out of the index.
    const recorded = recordedGitlink(ws, entry.rel);
    spawnSync('git', ['-C', ws, 'update-index', ...(recorded ? ['--cacheinfo', `160000,${recorded},${entry.rel}`] : ['--force-remove', '--', entry.rel])], { encoding: 'utf8' });
    registered.splice(registered.indexOf(entry), 1);
  }
  if (!registered.length) return [];
  const rels = registered.map((r) => r.rel);
  commitStagedSubmodules(ws, message(rels), rels, commit, pins);
  for (const r of registered.filter((r) => r.added)) note(`${r.rel}: registered as a submodule${r.branch ? ` on ${r.branch}` : ''}`);
  return rels;
}

export const sharedUntrackedText = (key, rel) => (key === 'tasks'
  ? `repo tasks are not tracked by Git: ${rel}/ is local to this machine and may be lost; ` +
    'declare tasks.repo in domain.json (gojo task repo set <git-url>) to share them'
  : `artifacts are not tracked by Git: ${rel}/ is local to this machine and may be lost; ` +
    'declare artifacts.repo in domain.json (gojo artifacts set <git-url>) to share them');

export const artifactsUntrackedText = (rel) => sharedUntrackedText('artifacts', rel);

export function registerSharedSubmodule(ws, domain, key, { commit = false } = {}) {
  if (readPendingUnregister(ws)) return;
  const artifacts = domain[key];
  if (!artifacts?.repo) return;
  const rel = artifacts.path.replace(/^\/+|\/+$/g, '');
  if (!rel) return;
  if (gitText(ws, ['rev-parse', '--git-dir']) === null) return; // no workspace repository yet; publish initialises it
  const message = `gojo: register ${rel} as the ${key} submodule`;
  if ((gitText(ws, ['ls-files', '--stage', '--', rel]) || '').startsWith('160000 ')) {
    commitStagedSubmodules(ws, message, [rel], commit);
    return;
  }
  if (gitText(ws, ['ls-files', '--', rel])) {
    warn(`${rel} is tracked as normal files in the workspace repository; refusing to turn it into a submodule`);
    return;
  }
  const branch = artifacts.ref || artifactsBranch(path.resolve(ws, rel), null);
  const r = spawnSync('git', ['-C', ws, 'submodule', 'add', '--force', ...(branch ? ['--branch', branch] : []), '--', artifacts.repo, rel], { encoding: 'utf8' });
  if (r.status !== 0) { warn(`could not register ${rel} as a submodule: ${maskTextUrls((r.stderr || '').trim().slice(-300))}`); return; }
  if (key === 'tasks' && branch) {
    // The clone may sit on the user branch; the recorded gitlink is the shared branch tip.
    const tip = gitText(path.resolve(ws, rel), ['rev-parse', '--verify', `refs/heads/${branch}`]);
    if (tip) spawnSync('git', ['-C', ws, 'update-index', '--cacheinfo', `160000,${tip},${rel}`], { encoding: 'utf8' });
  }
  commitStagedSubmodules(ws, message, [rel], commit);
  note(`${rel}: registered as a submodule${branch ? ` on ${branch}` : ''}`);
}

/** The branch an artifacts clone should be on: the declared ref, else origin's default. */
export function artifactsBranch(dest, declared) {
  if (declared) return declared;
  const head = gitText(dest, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  return head ? head.replace(/^origin\//, '') : null;
}

/**
 * The tasks clone works on the user's own branch (named after the username);
 * the repository's default branch is the team branch that gojo task land
 * merges into. Never switches a dirty clone.
 */
export function ensureTasksUserBranch(ws, domain) {
  switchTasksUserBranch(safeDomainPath(ws, domain.tasks.path, 'tasks.path'), domain);
}

export function switchTasksUserBranch(dest, domain) {
  if (!fs.existsSync(path.join(dest, '.git'))) return;
  let username;
  try { username = workspaceIdentity(domain, { username: settingsUsername() }).username; }
  catch (e) { warn(`tasks: cannot derive the user branch (${e.message})`); return; }
  const current = gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD']);
  if (current === username) return;
  if (repositoryDirty(dest)) { warn(`${domain.tasks.path} has uncommitted changes; staying on ${current || 'a detached HEAD'} instead of ${username}`); return; }
  const base = artifactsBranch(dest, domain.tasks.ref);
  let sw = spawnSync('git', ['-C', dest, 'switch', '-q', username], { encoding: 'utf8' });
  if (sw.status !== 0) sw = spawnSync('git', ['-C', dest, 'switch', '-q', '-c', username, ...(base ? [base] : [])], { encoding: 'utf8' });
  if (sw.status !== 0) { warn(`${domain.tasks.path}: could not switch to ${username}: ${(sw.stderr || '').trim().slice(-200)}`); return; }
  note(`${domain.tasks.path}: working on branch ${username}`);
}

export const IGNORED_SUBMODULES_TEXT = 'repositories[].submodules is ignored: nested submodules are not supported; remove it from domain.json';

/** True when any repository (or the wiki) still carries the removed per-repository submodules field. */
export function ignoredRepositorySubmodules(domain) {
  return repositoryEntries(domain).map(normalizeRepo).some((repo) => repo && typeof repo === 'object' && Object.hasOwn(repo, 'submodules'));
}

export function ensureDomainIgnores(ws, domain = null) {
  const rules = domainIgnoreRules(domain, ws);
  const stale = [
    // With and without the final slash: the second line hid the link to an organization's artifacts.
    ...SHARED_FOLDERS.filter((key) => domain?.[key]?.repo).map((key) => slashPath(domain[key].path)).flatMap((rule) => [rule, rule.replace(/\/$/, '')]),
    ...(domain && domain.repositories?.submodules !== false
      ? repositoryEntries(domain).map(normalizeRepo).filter((r) => r.repo).map((r) => slashPath(r.path)) : []),
  ];
  ensureIgnoreRules(path.join(ws, '.gitignore'), rules);
  if (stale.length) removeIgnoreRules(path.join(ws, '.gitignore'), stale);
  const gitDir = path.join(ws, '.git');
  if (fs.existsSync(gitDir) && fs.statSync(gitDir).isDirectory()) {
    const info = path.join(gitDir, 'info');
    fs.mkdirSync(info, { recursive: true });
    ensureIgnoreRules(path.join(info, 'exclude'), rules);
    if (stale.length) removeIgnoreRules(path.join(info, 'exclude'), stale);
  }
}

export function trackedIgnoredPaths(ws, domain = null) {
  if (!fs.existsSync(path.join(ws, '.git'))) return [];
  const paths = ['.claude', '.worktrees', 'domain.local.json', INCOMPLETE_SETUP_RELATIVE];
  const worktree = localWorktreePath(ws, domain);
  if (worktree) paths.push(worktree);
  const r = spawnSync('git', ['-C', ws, 'ls-files', '-z', '--', ...new Set(paths)], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').split('\0').filter(Boolean) : [];
}

export const submoduleCommitMessage = (rels) =>
  `gojo: register ${rels.length} ${rels.length === 1 ? 'repository as a submodule' : 'repositories as submodules'}`;

/** Declared repositories (those with a URL) that are cloned and not yet a gitlink in the workspace. */
export function registerDeclaredRepositories(ws, domain, { commit = false, pins = null } = {}) {
  // An inventory-only workspace registers nothing, but a recorded local gojo commit is still put right.
  const repairOnly = domain.repositories.submodules === false;
  const pending = declaredRepositories(domain).filter((repo) => {
    const rel = String(repo.path).replace(/^\/+|\/+$/g, '');
    const dest = safeDomainPath(ws, repo.path, 'repository path');
    // Compare with HEAD, not the index: a default sync intentionally leaves
    // registration staged, and a later --commit must be able to finish it.
    return fs.existsSync(path.join(dest, '.git')) && workspaceIsGitRoot(ws)
      && ((!repairOnly && !recordedGitlink(ws, rel)) || recordsLocalCommit(ws, rel))
      // An inventory-only workspace: a gitlink the user has just taken out of the index is not put back.
      && (!repairOnly || stagedGitlink(ws, rel));
  });
  if (!pending.length) return [];
  // Not a Git repository yet (a fresh `gojo new` workspace): nothing to register; a later sync does it.
  if (!workspaceIsGitRoot(ws)) return [];
  return registerWorkspaceSubmodules(ws, pending.map((repo) => ({ path: repo.path, repo: repo.repo, branch: repo.ref || null })), { message: submoduleCommitMessage, commit, pins });
}

/** Gitlinks under repositories.root that no declaration claims any more (needs a Git workspace). */
export function undeclaredRepositoryGitlinks(ws, domain) {
  if (!workspaceIsGitRoot(ws)) return [];
  const declared = [
    ...repositoryEntries(domain).map((item) => normalizeRepo(item).path),
    ...SHARED_FOLDERS.map((key) => domain[key].path),
  ];
  return undeclaredGitlinks(guardedGitText(ws, ['ls-files', '--stage']) || '', domain.repositories.root || 'repos', declared);
}

/**
 * Commit only the given path changes on top of HEAD, without touching the index or anything
 * else the user staged. `git commit -- <path>` cannot do this for a removed gitlink: it would
 * re-add the clone that is still on disk. Built with plumbing in a temporary index.
 * `remove` paths are deleted from the tree; `files` take their working-tree content (or are
 * deleted when absent); `gitlinks` record the given commit. Returns false when it could not commit (no HEAD, no identity, ...).
 */
export function commitPathsFromHead(ws, message, { remove = [], files = [], gitlinks = [] }) {
  const head = gitText(ws, ['rev-parse', '--verify', '-q', 'HEAD']);
  const gitDir = gitText(ws, ['rev-parse', '--absolute-git-dir']);
  if (!head || !gitDir) return false;
  const index = path.join(gitDir, `gojo-index-${process.pid}`);
  const git = (args) => spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: index } });
  try {
    if (git(['read-tree', 'HEAD']).status !== 0) return false;
    for (const rel of remove) if (git(['update-index', '--force-remove', '--', rel]).status !== 0) return false;
    for (const { rel, commit } of gitlinks) if (git(['update-index', '--add', '--cacheinfo', `160000,${commit},${rel}`]).status !== 0) return false;
    for (const rel of files) {
      if (!fs.existsSync(path.join(ws, rel))) { git(['update-index', '--force-remove', '--', rel]); continue; }
      const blob = git(['hash-object', '-w', '--', rel]);
      if (blob.status !== 0 || git(['update-index', '--add', '--cacheinfo', `100644,${blob.stdout.trim()},${rel}`]).status !== 0) return false;
    }
    const tree = git(['write-tree']);
    if (tree.status !== 0) return false;
    if (tree.stdout.trim() === gitText(ws, ['rev-parse', 'HEAD^{tree}'])) return true;
    const commit = git(['commit-tree', tree.stdout.trim(), '-p', head, '-m', message]);
    if (commit.status !== 0) return false;
    return git(['update-ref', '-m', `commit: ${message}`, 'HEAD', commit.stdout.trim(), head]).status === 0;
  } finally { fs.rmSync(index, { force: true }); }
}

/**
 * Drop the gitlink and .gitmodules section of repositories that are no longer
 * declared, in ONE path-limited local commit. The clone on disk is never touched.
 */
export function unregisterUndeclaredRepositories(ws, domain, lockedPaths = new Set(), { commit = false } = {}) {
  if (domain.repositories.submodules === false) return [];
  // Only what gojo registered: a path that was locked before and is not declared now.
  // Hand-added submodules are left alone (doctor warns about them). Read HEAD as
  // well as the index so `sync` followed by `sync --commit` resumes cleanly.
  const declared = new Set([
    ...repositoryEntries(domain).map((item) => normalizeRepo(item).path),
    ...SHARED_FOLDERS.map((key) => domain[key].path),
  ].map((rel) => String(rel).replace(/^\/+|\/+$/g, '')));
  const root = String(domain.repositories.root || 'repos').replace(/^\/+|\/+$/g, '');
  const pending = readPendingUnregister(ws);
  const candidates = new Set([...lockedPaths, ...(pending?.paths || [])]);
  const gone = [...candidates].map((rel) => String(rel).replace(/^\/+|\/+$/g, ''))
    .filter((rel) => (rel === root || rel.startsWith(`${root}/`)) && !declared.has(rel)
      && (gitText(ws, ['ls-tree', 'HEAD', '--', rel]) || '').startsWith('160000 '))
    .sort();
  if (!gone.length) return [];
  const removed = [];
  for (const rel of gone) {
    if ((gitText(ws, ['ls-files', '--stage', '--', rel]) || '').startsWith('160000 ')) {
      const r = spawnSync('git', ['-C', ws, 'rm', '--cached', '-q', '--', rel], { encoding: 'utf8' });
      if (r.status !== 0) { warn(`could not unregister ${rel}: ${(r.stderr || '').trim().slice(-200)}`); continue; }
    }
    removed.push(rel);
  }
  if (!removed.length) return [];
  const modules = path.join(ws, '.gitmodules');
  const touchedModules = fs.existsSync(modules) || Boolean(gitText(ws, ['ls-tree', 'HEAD', '--', '.gitmodules']));
  const absorbed = [];
  if (fs.existsSync(modules)) {
    const names = gitmodulesNamesForPaths(fs.readFileSync(modules, 'utf8'), removed);
    for (const name of names) {
      const dir = path.join(ws, '.git', 'modules', name);
      if (fs.existsSync(dir)) absorbed.push({ name, dir });
    }
    for (const name of names) {
      spawnSync('git', ['-C', ws, 'config', '-f', '.gitmodules', '--remove-section', `submodule.${name}`], { encoding: 'utf8' });
      spawnSync('git', ['-C', ws, 'config', '--remove-section', `submodule.${name}`], { encoding: 'utf8' }); // .git/config may not have it
    }
    if (/^\[submodule /m.test(fs.readFileSync(modules, 'utf8'))) spawnSync('git', ['-C', ws, 'add', '--', '.gitmodules'], { encoding: 'utf8' });
    else {
      spawnSync('git', ['-C', ws, 'rm', '-q', '--cached', '--ignore-unmatch', '--', '.gitmodules'], { encoding: 'utf8' });
      fs.rmSync(modules, { force: true });
    }
  }
  const message = `gojo: unregister ${removed.length} ${removed.length === 1 ? 'repository' : 'repositories'}`;
  if (commit) {
    if (!commitPathsFromHead(ws, message, { remove: removed, files: touchedModules ? ['.gitmodules'] : [] })) {
      warn(`${removed.join(', ')} ${removed.length === 1 ? 'is' : 'are'} unregistered in the index but not committed; commit the removal before publishing`);
    } else clearPendingUnregister(ws);
  } else {
    writePendingUnregister(ws, removed);
    note(`submodule removals staged, not committed: ${removed.join(', ')}; rerun gojo sync --commit to make "${message}" with exactly those gitlinks and .gitmodules`);
  }
  for (const rel of removed) note(`${rel}: unregistered (clone left on disk; git status will list it as untracked until you delete it)`);
  for (const { dir } of absorbed) note(`git data: ${dir} still holds the clone's history; deleting only the clone directory leaves it, deleting it loses unpushed commits`);
  return removed;
}
