// `gojo repo update`: fast-forward a main clone's declared branch to
// origin/<ref>. Main clones are read-only, so this is one of the two explicit
// mutation exceptions (with worktree prune's fetch): it fetches, then moves only
// the declared branch, and only by fast-forward. It never checks out another
// branch, merges, rebases, resets, stashes, touches task worktrees, recurses into
// submodules, or writes the lock.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const FETCH_TIMEOUT_MS = 120000;
const DIAGNOSTIC_LIMIT = 200;

const git = (dest, args, options = {}) => spawnSync('git', ['-C', dest, ...args], { encoding: 'utf8', ...options });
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

const row = (status, extra = {}) => ({ status, reason: null, from: null, to: null, ...extra });

/**
 * Fast-forward one main clone. `declaredRef` is the branch domain.json declares
 * (may be empty). The branch check happens before any fetch: a clone on another
 * branch is reported and never touched. Result: { status, reason, from, to },
 * status up-to-date | updated | skipped | error.
 */
export function updateMainClone(dest, declaredRef, { fetch = fetchOrigin, mask = (s) => s } = {}) {
  if (!fs.existsSync(path.join(dest, '.git'))) return row('skipped', { reason: 'not cloned; run gojo sync' });
  const status = git(dest, ['status', '--porcelain', '--untracked-files=normal']);
  if (status.status !== 0) return row('error', { reason: `cannot read the working tree: ${gitDiagnostic(status.stderr, mask, 'git status failed')}` });
  if ((status.stdout || '').trim()) return row('skipped', { reason: 'uncommitted changes' });
  const onBranch = gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD']) || '';
  if (onBranch && declaredRef && onBranch !== declaredRef) return row('skipped', { reason: `on branch ${onBranch}, declared ref ${declaredRef}` });
  if (!onBranch && !declaredRef) return row('skipped', { reason: 'no declared ref and a detached HEAD' });
  const ref = declaredRef || onBranch;
  const head = gitText(dest, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  if (!head) return row('skipped', { reason: `${onBranch || 'HEAD'} has no commits` });

  const fetched = fetch(dest, { mask });
  if (!fetched.ok) return row('error', { reason: fetched.reason });
  const target = gitText(dest, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${ref}^{commit}`]);
  if (!target) return row('skipped', { reason: `origin/${ref} missing` });
  if (head === target) return row('up-to-date');
  if (git(dest, ['merge-base', '--is-ancestor', head, target]).status !== 0) {
    const ahead = Number(gitText(dest, ['rev-list', '--count', head, '--not', target]) || 0);
    return row('skipped', { reason: `diverged (${ahead} local commit${ahead === 1 ? '' : 's'} not on origin/${ref})` });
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

export const needsAttention = (r) => r.status !== 'up-to-date' && r.status !== 'updated';
