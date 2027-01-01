// Main clones follow origin. A team workspace's repos/ are read-only reference
// clones, so keeping them current is a fast-forward and nothing else: a dirty,
// diverged, wrong-branch or busy (index.lock) clone is skipped and reported,
// never touched. Every Git call is non-interactive. gojo start, gojo sync, the
// session-start hook (in the background, throttled) and gojo repo update all
// come through here; the result of the last run is kept per workspace so
// gojo status and gojo doctor can say when the clones were last current.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { HERE, stateDir } from './core/env.mjs';
import { onDiskSpelling, safeDomainPath } from './core/paths.mjs';
import { normalizeRepo } from './domain/load.mjs';
import { clonedArtifacts } from './org-artifacts-clone.mjs';
import { fetchOriginAsync, preflightMainClone, updateMainClone } from './repo-update.mjs';

export const AUTO_UPDATE_MINUTES = 30;
const LOCK_STALE_MS = 15 * 60 * 1000;
const AUTH_FAILURE = /permission denied|publickey|authentication failed|could not read from remote|host key verification|terminal prompts disabled|no such identity|agent refused|invalid username or password/i;

// ── what follows ────────────────────────────────────────────────────────────

/** 'origin': keep main clones at the tip of their branch. 'lock': leave them where they are. */
export const followMode = (domain, env = process.env) => {
  if (env.GOJO_FOLLOW === '0') return 'lock'; // kill switch for a machine or a CI job
  return domain?.repositories?.follow || (domain?.teamName ? 'origin' : 'lock');
};

/** The declared repositories (not the wiki) this workspace keeps current. */
export function followedItems(domain) {
  if (followMode(domain) !== 'origin') return [];
  return (domain?.repositories?.items || []).map(normalizeRepo).filter((item) => item && item.repo && !item.pinned);
}

export const isFollowed = (domain, repoPath) => {
  const want = String(repoPath).replace(/^\/+|\/+$/g, '');
  return followedItems(domain).some((item) => String(item.path).replace(/^\/+|\/+$/g, '') === want);
};

// ── state: the last run, and a lock so two runs never overlap ───────────────

const followDir = (ws) => path.join(stateDir(), 'follow', crypto.createHash('sha256').update(onDiskSpelling(ws)).digest('hex').slice(0, 16));
const stateFile = (ws) => path.join(followDir(ws), 'state.json');

export function readFollowState(ws) {
  try {
    const doc = JSON.parse(fs.readFileSync(stateFile(ws), 'utf8'));
    return doc && typeof doc === 'object' ? doc : null;
  } catch { return null; }
}

function writeFollowState(ws, patch) {
  try {
    fs.mkdirSync(followDir(ws), { recursive: true, mode: 0o700 });
    const next = { ...(readFollowState(ws) || {}), ...patch };
    const tmp = `${stateFile(ws)}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, stateFile(ws));
  } catch { /* the state is a convenience; an update never fails for it */ }
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Take the per-workspace update lock, or return null when a live run holds it. */
export function acquireFollowLock(ws, now = Date.now()) {
  const dir = path.join(followDir(ws), 'lock');
  try { fs.mkdirSync(followDir(ws), { recursive: true, mode: 0o700 }); } catch { return null; }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'owner'), `${process.pid} ${now}\n`);
      return () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
      let owner = '';
      try { owner = fs.readFileSync(path.join(dir, 'owner'), 'utf8'); } catch { /* ownerless lock: stale */ }
      const [pid, since] = owner.trim().split(/\s+/).map(Number);
      const live = Number.isInteger(pid) && pid > 0 && pidAlive(pid) && now - (since || 0) < LOCK_STALE_MS;
      if (live) return null;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { return null; }
    }
  }
  return null;
}

// ── the update itself ───────────────────────────────────────────────────────

async function pool(items, jobs, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

export const cloneJobs = () => {
  const n = Number(process.env.GOJO_CLONE_JOBS);
  return Number.isInteger(n) && n >= 1 && n <= 64 ? n : 24;
};

/**
 * Fast-forward the given declared repositories: fetches run in parallel, the
 * (cheap, local) fast-forwards one after another. Rows: { path, status, reason,
 * from, to }, in input order.
 */
export async function updateRepositories(ws, items, { mask = (s) => s, jobs = cloneJobs(), skipFetch = false } = {}) {
  const targets = items.map((item) => ({ item, dest: safeDomainPath(ws, item.path, 'repository path') }));
  const fetched = new Map();
  if (!skipFetch) {
    // A clone that would be skipped anyway (dirty, wrong branch, busy) is not fetched.
    await pool(targets.filter(({ item, dest }) => !preflightMainClone(dest, item.ref, { mask }).skip), jobs, async ({ dest }) => {
      fetched.set(dest, await fetchOriginAsync(dest, { mask }));
    });
  }
  return targets.map(({ item, dest }) => ({
    path: item.path,
    ...updateMainClone(dest, item.ref, { mask, fetch: (d) => (skipFetch ? { ok: true } : fetched.get(d) || { ok: false, reason: 'not fetched' }) }),
  }));
}

/**
 * After a command that has just fetched these clones (gojo start): move the
 * followed ones to the fetched tip without a second fetch. Never throws.
 */
export function fastForwardFetched(ws, domain, sources) {
  const moved = [];
  try {
    const items = followedItems(domain);
    for (const source of sources) {
      const item = items.find((candidate) => safeDomainPath(ws, candidate.path, 'repository path') === path.resolve(source));
      if (!item) continue;
      const row = updateMainClone(path.resolve(source), item.ref, { fetch: () => ({ ok: true }) });
      if (row.status === 'updated') moved.push({ path: item.path, ...row });
    }
    if (moved.length) quietGitlinks(ws, moved);
  } catch { /* the worktree is already created from a fetched base; this is housekeeping */ }
  return moved;
}

/**
 * Updating a main clone moves the gitlink the workspace repository records for
 * it. Tell Git to leave that out of the workspace's own status (local config,
 * never committed); gojo publish writes gitlinks explicitly and is unaffected.
 */
export function quietGitlinks(ws, items) {
  try {
    if (!fs.existsSync(path.join(ws, '.gitmodules')) || !fs.existsSync(path.join(ws, '.git'))) return;
    const listed = spawnSync('git', ['--no-optional-locks', '-C', ws, 'config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], { encoding: 'utf8' });
    if (listed.status !== 0) return;
    const wanted = new Set(items.map((item) => String(item.path).replace(/^\/+|\/+$/g, '')));
    for (const line of (listed.stdout || '').split('\n').filter(Boolean)) {
      const m = /^submodule\.(.+)\.path (.+)$/.exec(line);
      if (!m || !wanted.has(m[2])) continue;
      const key = `submodule.${m[1]}.ignore`;
      const current = spawnSync('git', ['--no-optional-locks', '-C', ws, 'config', '--local', '--get', key], { encoding: 'utf8' });
      if ((current.stdout || '').trim() !== 'all') spawnSync('git', ['-C', ws, 'config', '--local', key, 'all'], { encoding: 'utf8' });
    }
  } catch { /* cosmetic */ }
}

export function summarizeRows(rows) {
  const count = (status) => rows.filter((r) => r.status === status).length;
  const problems = rows.filter((r) => r.status === 'skipped' || r.status === 'error').map((r) => ({ path: r.path, status: r.status, reason: r.reason }));
  return {
    total: rows.length, current: count('up-to-date'), updated: count('updated'), skipped: count('skipped'), errors: count('error'),
    ...(rows.some((r) => r.gojo) ? { gojo: rows.filter((r) => r.gojo).length } : {}),
    problems: problems.slice(0, 20),
    auth: problems.some((p) => AUTH_FAILURE.test(String(p.reason || ''))),
  };
}

/**
 * One followed update with its bookkeeping. Returns { ran, rows, summary }, or
 * { ran: false, reason } when another run holds the lock.
 */
export async function runFollowUpdate(ws, domain, { source = 'manual', items = null, ...options } = {}) {
  const release = acquireFollowLock(ws);
  if (!release) return { ran: false, reason: 'another gojo update is running' };
  const started = new Date().toISOString();
  writeFollowState(ws, { lastAttemptAt: started, source });
  try {
    const chosen = items || followedItems(domain);
    quietGitlinks(ws, chosen);
    const rows = await updateRepositories(ws, chosen, options);
    const summary = summarizeRows(rows);
    writeFollowState(ws, { lastAttemptAt: started, lastRunAt: new Date().toISOString(), source, summary });
    return { ran: true, rows, summary };
  } finally { release(); }
}

// ── session-start background refresh ────────────────────────────────────────

export const autoUpdateMinutes = (env = process.env) => {
  if (env.GOJO_AUTO_UPDATE_MINUTES === undefined || env.GOJO_AUTO_UPDATE_MINUTES === '') return AUTO_UPDATE_MINUTES;
  const n = Number(env.GOJO_AUTO_UPDATE_MINUTES);
  return Number.isFinite(n) && n >= 0 ? n : AUTO_UPDATE_MINUTES;
};

/** Whether a background refresh is due: following, enabled, not run recently, not already running. */
export function autoUpdateDue(ws, domain, { now = Date.now(), env = process.env } = {}) {
  const minutes = autoUpdateMinutes(env);
  if (minutes === 0 || !(followedItems(domain).length || clonedArtifacts(ws, domain))) return false;
  const last = Date.parse(readFollowState(ws)?.lastAttemptAt || '');
  return !(Number.isFinite(last) && now - last < minutes * 60 * 1000);
}

/**
 * Start `gojo autoupdate run` for this workspace detached when it is due (main
 * clones and the organization's artifacts). Never throws and
 * never waits: a session must not slow down or fail because of it.
 */
export function startBackgroundUpdate(ws, domain, { env = process.env, spawnFn = spawn } = {}) {
  try {
    if (!autoUpdateDue(ws, domain, { env })) return false;
    // Claim the slot first, so sessions opened together start one refresh.
    writeFollowState(ws, { lastAttemptAt: new Date().toISOString(), source: 'background' });
    const child = spawnFn(process.execPath, [path.join(HERE, 'gojo.mjs'), 'autoupdate', 'run', '--workspace', ws], {
      detached: true, stdio: 'ignore', env: { ...env, GOJO_FOLLOW_SOURCE: 'background' }, cwd: ws,
    });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch { return false; }
}

// ── reporting ───────────────────────────────────────────────────────────────

export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return null;
  const minutes = Math.max(0, Math.round((now - t) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/** The one-line status of the main clones, or null when the workspace does not follow. */
export function followStatusLine(ws, domain, now = Date.now()) {
  const followed = followedItems(domain);
  if (!followed.length) return null;
  const state = readFollowState(ws);
  const s = state?.summary;
  if (!s || !state.lastRunAt) return `main clones: ${followed.length} follow origin; not updated yet (gojo repo update)`;
  const skipped = s.skipped + s.errors;
  let line = `main clones: ${s.current + s.updated} current`;
  if (skipped) {
    const first = s.problems.slice(0, 2).map((p) => `${p.path}: ${p.reason}`).join('; ');
    line += `, ${skipped} skipped (${first}${s.problems.length > 2 || skipped > 2 ? '; gojo repo update shows all' : ''})`;
  }
  if (s.gojo) line += `; ${s.gojo} on a local gojo branch (team docs in gojo-docs/, this machine only)`;
  line += `; updated ${ago(state.lastRunAt, now)}`;
  if (s.auth) line += '; some fetches were refused for authentication: load your key with ssh-add (macOS: ssh-add --apple-use-keychain ~/.ssh/<key>)';
  return line;
}
