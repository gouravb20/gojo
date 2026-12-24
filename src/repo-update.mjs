// `gojo repo update`: fast-forward a main clone's declared branch to
// origin/<ref>. Main clones are read-only, so this is one of the two explicit
// mutation exceptions (with worktree prune's fetch): it fetches, then moves only
// the declared branch, and only by fast-forward. It never checks out another
// branch, merges, rebases, resets, stashes, touches task worktrees, recurses into
// submodules, or writes the lock. A clone on its local `gojo` branch is the one
// variation: the reference branch is merged into it (src/gojo-branch.mjs).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GOJO_BRANCH, gojoCheckout, mergeBase } from './gojo-branch.mjs';

export const FETCH_TIMEOUT_MS = 120000;
const DIAGNOSTIC_LIMIT = 200;

// --no-optional-locks: a status read must never take (or race for) .git/index.lock.
const git = (dest, args, options = {}) => spawnSync('git', ['--no-optional-locks', '-C', dest, ...args], { encoding: 'utf8', ...options });
const gitText = (dest, args) => {
  const r = git(dest, args);
  return r.status === 0 ? (r.stdout || '').trim() : null;
};

/**
 * The environment for a Git network operation that must never prompt: no
 * terminal credential prompt, no Git Credential Manager dialog, and SSH in
 * BatchMode (added to the user's own ssh command rather than replacing it).
 */
export function nonInteractiveGitEnv(dest, base = process.env) {
  const env = { ...base, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  if (env.GIT_SSH_COMMAND) {
    if (!/BatchMode/i.test(env.GIT_SSH_COMMAND)) env.GIT_SSH_COMMAND = `${env.GIT_SSH_COMMAND} -o BatchMode=yes`;
  } else if (!env.GIT_SSH) {
    const configured = dest ? gitText(dest, ['config', '--get', 'core.sshCommand']) : null;
    env.GIT_SSH_COMMAND = configured && /BatchMode/i.test(configured) ? configured : `${configured || 'ssh'} -o BatchMode=yes`;
  }
  return env;
}

/** The line of Git's stderr that says why it failed, masked and bounded. */
export function gitDiagnostic(stderr, mask = (s) => s, fallback = 'git failed') {
  const lines = String(stderr || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /^(fatal|error):/.test(l)) || lines[0] || fallback;
  const text = mask(line.replace(/^(fatal|error):\s*/, ''));
  return text.length > DIAGNOSTIC_LIMIT ? `${text.slice(0, DIAGNOSTIC_LIMIT)}...` : text;
}

/**
 * `git fetch origin --prune`, bounded and non-interactive. Shared by repo update
 * and worktree prune. Returns { ok: true } or { ok: false, reason }.
 */
export function fetchOrigin(dest, { timeout = FETCH_TIMEOUT_MS, mask = (s) => s, env = process.env } = {}) {
  const r = git(dest, ['-c', 'submodule.recurse=false', 'fetch', '--no-recurse-submodules', 'origin', '--prune'], {
    env: nonInteractiveGitEnv(dest, env), timeout, killSignal: 'SIGTERM', maxBuffer: 4 * 1024 * 1024,
  });
  if (r.error?.code === 'ETIMEDOUT') return { ok: false, reason: `fetch timed out after ${Math.round(timeout / 1000)} s` };
  if (r.error) return { ok: false, reason: `fetch failed: ${gitDiagnostic(r.error.message, mask)}` };
  if (r.status !== 0) return { ok: false, reason: `fetch failed: ${gitDiagnostic(r.stderr, mask, 'git fetch failed')}` };
  return { ok: true };
}

/** The async twin of fetchOrigin, so many clones can fetch at once. */
export function fetchOriginAsync(dest, { timeout = FETCH_TIMEOUT_MS, mask = (s) => s, env = process.env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', ['--no-optional-locks', '-C', dest, '-c', 'submodule.recurse=false', 'fetch', '--no-recurse-submodules', 'origin', '--prune'], {
        env: nonInteractiveGitEnv(dest, env), stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (e) { resolve({ ok: false, reason: `fetch failed: ${gitDiagnostic(e.message, mask)}` }); return; }
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeout);
    child.stderr.on('data', (d) => { if (stderr.length < 64 * 1024) stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, reason: `fetch failed: ${gitDiagnostic(e.message, mask)}` }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) resolve({ ok: false, reason: `fetch timed out after ${Math.round(timeout / 1000)} s` });
      else if (code !== 0) resolve({ ok: false, reason: `fetch failed: ${gitDiagnostic(stderr, mask, 'git fetch failed')}` });
      else resolve({ ok: true });
    });
  });
}

const row = (status, extra = {}) => ({ status, reason: null, from: null, to: null, ...extra });

/** Whether another Git process holds this clone's index. */
export const indexLocked = (dest) => fs.existsSync(path.join(dest, '.git', 'index.lock'));

/**
 * Everything checked before a fetch: a clone that fails here is never fetched.
 * Returns { skip: row } or { ref, onBranch, head }.
 */
export function preflightMainClone(dest, declaredRef, { mask = (s) => s } = {}) {
  if (!fs.existsSync(path.join(dest, '.git'))) return { skip: row('skipped', { reason: 'not cloned; run gojo sync' }) };
  if (indexLocked(dest)) return { skip: row('skipped', { reason: 'another Git process is using it (index.lock)' }) };
  const status = git(dest, ['status', '--porcelain', '--untracked-files=normal']);
  if (status.status !== 0) return { skip: row('error', { reason: `cannot read the working tree: ${gitDiagnostic(status.stderr, mask, 'git status failed')}` }) };
  if ((status.stdout || '').trim()) return { skip: row('skipped', { reason: 'uncommitted changes' }) };
  const onBranch = (gitText(dest, ['symbolic-ref', '-q', 'HEAD']) || '').replace(/^refs\/heads\//, '');
  const gojo = onBranch === GOJO_BRANCH ? gojoCheckout(dest) : null;
  if (gojo) {
    if (declaredRef && gojo.base !== declaredRef) return { skip: row('skipped', { reason: `${GOJO_BRANCH} follows ${gojo.base}, declared ref ${declaredRef}; run gojo repo branch <group/repo> --apply`, gojo: true }) };
    if (gojo.problem) return { skip: row('skipped', { reason: gojo.problem, gojo: true }) };
    return { ref: gojo.base, onBranch, head: gojo.commit, gojo };
  }
  if (onBranch && declaredRef && onBranch !== declaredRef) return { skip: row('skipped', { reason: `on branch ${onBranch}, declared ref ${declaredRef}` }) };
  if (!onBranch && !declaredRef) return { skip: row('skipped', { reason: 'no declared ref and a detached HEAD' }) };
  const ref = declaredRef || onBranch;
  const head = gitText(dest, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  if (!head) return { skip: row('skipped', { reason: `${onBranch || 'HEAD'} has no commits` }) };
  return { ref, onBranch, head };
}

/**
 * Fast-forward one main clone. `declaredRef` is the branch domain.json declares
 * (may be empty). The branch check happens before any fetch: a clone on another
 * branch is reported and never touched. Result: { status, reason, from, to },
 * status up-to-date | updated | skipped | error.
 */
export function updateMainClone(dest, declaredRef, { fetch = fetchOrigin, mask = (s) => s } = {}) {
  const pre = preflightMainClone(dest, declaredRef, { mask });
  if (pre.skip) return pre.skip;
  const { ref, onBranch, head, gojo } = pre;
  const extra = gojo ? { gojo: true } : {};
  const fetched = fetch(dest, { mask });
  if (!fetched.ok) return row('error', { reason: fetched.reason, ...extra });
  const target = gitText(dest, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${ref}^{commit}`]);
  if (!target) return row('skipped', { reason: `origin/${ref} missing` });
  if (head === target) return row('up-to-date', extra);
  if (git(dest, ['merge-base', '--is-ancestor', head, target]).status !== 0) {
    const ahead = Number(gitText(dest, ['rev-list', '--count', head, '--not', target]) || 0);
    return row('skipped', { reason: `diverged (${ahead} local commit${ahead === 1 ? '' : 's'} not on origin/${ref})`, ...extra });
  }
  if (gojo) {
    try { mergeBase(dest, gojo, target); } catch (e) { return row('error', { reason: gitDiagnostic(e.message, mask), ...extra }); }
    return row('updated', { from: head, to: target, ...extra });
  }
  const moved = onBranch
    ? git(dest, ['-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-stat', '-q', target])
    : git(dest, ['-c', 'submodule.recurse=false', 'checkout', '-q', '--detach', target]);
  if (moved.status !== 0) return row('error', { reason: gitDiagnostic(moved.stderr, mask, 'fast-forward failed') });
  return row('updated', { from: head, to: target });
}

/** The human line for one result row. */
export function formatUpdateRow(r) {
  return `${r.path}: ${r.status}${r.reason ? ` (${r.reason})` : ''}${r.from ? ` ${r.from.slice(0, 9)}..${r.to.slice(0, 9)}` : ''}`;
}

export const needsAttention = (r) => r.status !== 'up-to-date' && r.status !== 'updated' && r.status !== 'pinned';
