// Source trust: instead of asking again for every change a teammate merged,
// accept a workspace whose trust-relevant content is byte-identical to the
// team branch on its origin remote (the branch the team reviews). Anything
// that did not come through that branch still asks, and without a terminal it
// fails closed:
//   - the origin URL or team branch is not the one the mode was set for;
//   - uncommitted edits, local commits, ignored files or a domain.local.json
//     overlay that add or change anything gojo would run;
//   - a profile or catalog that lives outside the workspace and is not pinned
//     by domain.lock.json (a machine-local `home` profile);
//   - the remote branch cannot be fetched right now.
// The mode lives in its own state file (trust-mode.json), never in trust.json,
// so an older gojo keeps reading the store it knows. Every doubt means strict.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HERE } from './core/env.mjs';
import { nonInteractiveGitEnv } from './repo-update.mjs';
import { canonicalJson, diffTrustSurfaces, recordKey } from './trust.mjs';

export const TRUST_MODE_FILE = 'trust-mode.json';
export const MODES = Object.freeze(['strict', 'source']);
const FETCH_TIMEOUT_MS = 60000;
const MAX_FILES = 20000;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ── mode file ───────────────────────────────────────────────────────────────

export const trustModePath = (stateDir) => path.join(stateDir, TRUST_MODE_FILE);

/** Remove any credential from a remote URL before it is stored or compared. */
export const normalizeRemote = (url) => String(url || '').trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1');

function readModeDoc(stateDir) {
  const file = trustModePath(stateDir);
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT') return { doc: { schemaVersion: 1, workspaces: {} } };
    return { problem: `cannot read ${file}: ${e.code || e.message}` };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { problem: `${file} is not a regular file` };
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { problem: `${file} is owned by another user` };
    if (st.mode & 0o022) return { problem: `${file} is writable by others` };
  }
  if (st.size > 1024 * 1024) return { problem: `${file} is too large` };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { problem: `${file} is not valid JSON` }; }
  if (!isObject(doc) || doc.schemaVersion !== 1 || !isObject(doc.workspaces)) return { problem: `${file} is not a trust mode file` };
  return { doc };
}

function validMode(ws, rec) {
  if (!path.isAbsolute(ws) || !isObject(rec)) return false;
  if (!MODES.includes(rec.mode)) return false;
  if (rec.mode === 'source' && !(typeof rec.origin === 'string' && rec.origin && typeof rec.branch === 'string' && rec.branch)) return false;
  return true;
}

/** The mode for one workspace: { mode, ... }; a missing or damaged file is strict. */
export function readTrustMode({ stateDir, workspace }) {
  const { doc, problem } = readModeDoc(stateDir);
  if (problem) return { mode: 'strict', problem };
  const rec = doc.workspaces[recordKey(doc.workspaces, workspace)];
  if (rec === undefined) return { mode: 'strict' };
  if (!validMode(workspace, rec)) return { mode: 'strict', problem: `the trust mode record for ${workspace} is malformed` };
  return rec;
}

export function writeTrustMode({ stateDir, workspace, mode, origin, branch, acceptedCommit, now = new Date() }) {
  if (!MODES.includes(mode)) throw new Error(`trust mode must be one of ${MODES.join('|')}`);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const { doc, problem } = readModeDoc(stateDir);
  const base = problem ? { schemaVersion: 1, workspaces: {} } : doc;
  const priorKey = recordKey(base.workspaces, workspace);
  const prior = base.workspaces[priorKey];
  const record = { mode, setAt: now.toISOString() };
  if (mode === 'source') {
    Object.assign(record, { origin: normalizeRemote(origin), branch });
    const accepted = acceptedCommit || (isObject(prior) && prior.mode === 'source' && prior.origin === record.origin && prior.branch === branch ? prior.acceptedCommit : undefined);
    if (accepted) { record.acceptedCommit = accepted; record.acceptedAt = acceptedCommit ? now.toISOString() : prior.acceptedAt; }
  }
  delete base.workspaces[priorKey]; // possibly the same folder in another letter case
  base.workspaces[workspace] = record;
  const file = trustModePath(stateDir);
  const tmp = path.join(stateDir, `.${TRUST_MODE_FILE}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(base, null, 2)}\n`); } catch (e) { fs.closeSync(fd); fs.rmSync(tmp, { force: true }); throw e; }
  fs.closeSync(fd);
  try { fs.chmodSync(tmp, 0o600); } catch { /* not supported (Windows) */ }
  if (problem) { try { fs.renameSync(file, `${file}.invalid-${Date.now()}`); } catch { /* nothing to move */ } }
  fs.renameSync(tmp, file);
  return record;
}

// ── the git baseline ────────────────────────────────────────────────────────

const git = (cwd, args, options = {}) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
const gitOut = (cwd, args) => { const r = git(cwd, args); return r.status === 0 ? (r.stdout || '').trim() : null; };

/**
 * The remote branch the workspace is compared with: the team branch when the
 * domain names one, otherwise the checked-out branch. Needs a real origin.
 */
export function sourceBranch(workspace, commonBranch) {
  if (commonBranch) return commonBranch;
  const current = gitOut(workspace, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return current || null;
}

export function sourceEligibility(workspace, commonBranch) {
  const top = gitOut(workspace, ['rev-parse', '--show-toplevel']);
  if (!top) return { ok: false, reason: 'the workspace is not a Git repository' };
  let real;
  try { real = fs.realpathSync(top); } catch { return { ok: false, reason: 'the workspace Git root cannot be resolved' }; }
  if (real !== workspace) return { ok: false, reason: 'the workspace is inside a larger Git repository' };
  const origin = gitOut(workspace, ['remote', 'get-url', 'origin']);
  if (!origin) return { ok: false, reason: 'the workspace has no origin remote' };
  const branch = sourceBranch(workspace, commonBranch);
  if (!branch) return { ok: false, reason: 'the workspace is on a detached HEAD and names no team branch' };
  if (branch.startsWith('-') || git(workspace, ['check-ref-format', '--branch', branch]).status !== 0) {
    return { ok: false, reason: `the branch name ${JSON.stringify(branch)} is not usable` };
  }
  return { ok: true, origin: normalizeRemote(origin), branch };
}

function fetchBaseline(workspace, branch, fetchRemote) {
  if (fetchRemote) {
    const r = fetchRemote(workspace, branch);
    if (!r.ok) return r;
  } else {
    const r = git(workspace, ['-c', 'submodule.recurse=false', 'fetch', '--no-tags', '--no-recurse-submodules', 'origin',
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      env: nonInteractiveGitEnv(workspace), timeout: FETCH_TIMEOUT_MS, killSignal: 'SIGTERM',
    });
    if (r.status !== 0) return { ok: false, reason: `cannot fetch origin/${branch} (offline or no access)` };
  }
  const commit = gitOut(workspace, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}^{commit}`]);
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) return { ok: false, reason: `origin/${branch} does not exist` };
  return { ok: true, commit };
}

// ── content verification against a commit ───────────────────────────────────

/**
 * True when every path under `rel` (a file or a directory, ignored and
 * untracked files included) is exactly what `commit` holds: same files, same
 * bytes, same executable bit. Symlinks and submodules are never covered.
 */
export function pathMatchesCommit(workspace, commit, rel) {
  const clean = rel.split(path.sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean || clean.startsWith('..') || path.isAbsolute(clean) || clean.split('/').includes('.git')) return { ok: false, reason: `${rel} is not a workspace path` };
  const ls = git(workspace, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', clean]);
  if (ls.status !== 0) return { ok: false, reason: `cannot read ${clean} from the remote branch` };
  const tree = new Map();
  for (const row of (ls.stdout || '').split('\0').filter(Boolean)) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(row);
    if (!m) return { ok: false, reason: `unreadable tree entry under ${clean}` };
    const [, mode, type, oid, file] = m;
    if (type !== 'blob' || mode === '120000') return { ok: false, reason: `${file} is a symlink or submodule` };
    if (oid.length !== 40) return { ok: false, reason: 'the repository does not use SHA-1 object ids' };
    tree.set(file, { mode, oid });
  }
  const files = [];
  const walk = (relPath) => {
    const full = path.join(workspace, relPath);
    let st;
    try { st = fs.lstatSync(full); } catch (e) { if (e.code === 'ENOENT') return true; return false; }
    if (st.isSymbolicLink()) return false;
    if (st.isDirectory()) {
      let names;
      try { names = fs.readdirSync(full); } catch { return false; }
      for (const name of names) {
        if (name === '.DS_Store') continue;
        if (name === '.git') return false;
        if (!walk(path.join(relPath, name))) return false;
      }
      return true;
    }
    if (!st.isFile()) return false;
    const posix = relPath.split(path.sep).join('/');
    if (/[\n\0]/.test(posix)) return false;
    files.push({ rel: posix, exec: process.platform !== 'win32' && (st.mode & 0o111) !== 0 });
    return files.length <= MAX_FILES;
  };
  if (!walk(clean)) return { ok: false, reason: `${clean} has symlinks, nested repositories or too many files` };
  if (files.length !== tree.size || files.some((f) => !tree.has(f.rel))) {
    const extra = files.find((f) => !tree.has(f.rel));
    if (extra) return { ok: false, reason: `${extra.rel} is not in the remote branch` };
    const have = new Set(files.map((f) => f.rel));
    return { ok: false, reason: `${[...tree.keys()].find((k) => !have.has(k))} is missing from the workspace but is in the remote branch` };
  }
  if (!files.length) return { ok: true };
  const hashed = git(workspace, ['hash-object', '--no-filters', '--stdin-paths'], { input: `${files.map((f) => f.rel).join('\n')}\n` });
  const oids = (hashed.stdout || '').trim().split('\n');
  if (hashed.status !== 0 || oids.length !== files.length) return { ok: false, reason: `cannot hash ${clean}` };
  for (let i = 0; i < files.length; i++) {
    const want = tree.get(files[i].rel);
    if (!want) return { ok: false, reason: `${files[i].rel} is not in the remote branch` };
    if (want.oid !== oids[i]) return { ok: false, reason: `${files[i].rel} differs from the remote branch` };
    if (process.platform !== 'win32' && (want.mode === '100755') !== files[i].exec) return { ok: false, reason: `${files[i].rel} has a different executable bit` };
  }
  return { ok: true };
}

// ── provenance of the entries that changed ──────────────────────────────────

const within = (root, file) => { const rel = path.relative(root, file); return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null; };

/**
 * What must hold for one changed entry to be trusted by source: the workspace
 * paths whose content has to equal the remote branch, or a refusal.
 */
function provenance(entry, { workspace, profile, lock }) {
  // The lock only matters for what it pins (a Git profile, a Git plugin).
  const roots = new Set(['domain.json']);
  const refuse = (reason) => ({ ok: false, reason });
  const fromProfile = () => {
    const kind = String(profile?.kind || '');
    if (kind === 'bundled') return null;
    if (kind === 'workspace') {
      const rel = profile?.dir ? within(workspace, profile.dir) : null;
      if (!rel) return refuse('the profile is outside the workspace');
      roots.add(rel);
      return null;
    }
    if (kind === 'git') {
      const locked = lock?.profile;
      if (locked?.source === 'git' && profile.commit && locked.commit === profile.commit && (locked.path || '') === (profile.path || '')) { roots.add('domain.lock.json'); return null; }
      return refuse('the Git profile is not pinned by domain.lock.json');
    }
    return refuse(`the ${kind || 'unknown'} profile lives on this machine only`);
  };
  const source = String(entry.source || '');
  if (entry.kind === 'profile-source') {
    const bad = fromProfile();
    return bad || { ok: true, roots };
  }
  if (entry.kind === 'git-plugin') {
    const locked = (lock?.packages || []).find((p) => p.name === entry.id && p.source === 'git');
    if (!locked || !entry.commit || String(locked.commit || '').toLowerCase() !== entry.commit) return refuse(`${entry.id} is not pinned by domain.lock.json`);
    roots.add('domain.lock.json');
  }
  if (entry.kind === 'mcp-bundle' && (entry.pinMismatch || entry.unpinnedPresent)) return refuse(`MCP bundle ${entry.id} is not pinned`);
  if (source === 'profile' || source.startsWith('profile/')) {
    const bad = fromProfile();
    return bad || { ok: true, roots };
  }
  if (source === 'workspace/domain.json') return { ok: true, roots };
  if (source.startsWith('workspace/')) { roots.add(source.slice('workspace/'.length)); return { ok: true, roots }; }
  if (path.isAbsolute(source)) {
    if (within(HERE, source) !== null) return { ok: true, roots };
    const rel = within(workspace, source);
    if (!rel) return refuse(`${entry.kind} ${entry.id} comes from ${source}, outside the workspace`);
    roots.add(rel);
    if (entry.kind === 'mcp-hook') {
      const module = within(workspace, path.resolve(path.dirname(source), String(entry.id)));
      if (!module) return refuse(`the MCP hooks module ${entry.id} is outside the workspace`);
      roots.add(module);
    }
    return { ok: true, roots };
  }
  return refuse(`${entry.kind} ${entry.id} has no verifiable source`);
}

// ── the decision ────────────────────────────────────────────────────────────

const PHRASE = {
  'mcp-route': (id) => `MCP server ${id}`, tool: (id) => `tool ${id}`, 'repo-test': (id) => `test for ${id}`,
  'profile-check': (id) => `check ${id}`, 'apm-install': (id) => `plugin ${id.replace(/^[a-z]+:/, '')}`,
  'git-plugin': (id) => `plugin ${id.replace(/^[a-z]+:/, '')}`, 'hook-asset': () => 'hook files', 'claude-asset': () => 'Claude assets',
  'mcp-hook': () => 'MCP hooks', 'mcp-bundle': (id) => `MCP bundle ${id}`, 'profile-source': () => 'profile',
};

export function describeUpdate(diff, limit = 6) {
  const parts = [];
  const add = (sign, keys) => {
    for (const key of keys) {
      const at = key.indexOf(':');
      const kind = key.slice(0, at);
      const id = key.slice(at + 1);
      parts.push(`${sign} ${(PHRASE[kind] || (() => key))(id)}`);
    }
  };
  add('+', diff.added); add('~', diff.changed); add('-', diff.removed);
  const shown = parts.slice(0, limit);
  if (parts.length > limit) shown.push(`and ${parts.length - limit} more`);
  return `workspace update: ${shown.join(', ')}`;
}

/**
 * Decide whether the current workspace may be accepted without asking.
 * `comparison` is compareTrust's result (status 'changed'), `surface` the
 * merged surface, `rawSurface` the same computed without domain.local.json.
 * Returns { ok: true, commit, line } or { ok: false, reason, active }.
 */
export function evaluateSourceTrust({
  workspace, stateDir, commonBranch, surface, rawSurface, comparison, profile, lock, fetchRemote = null,
}) {
  const mode = readTrustMode({ stateDir, workspace });
  if (mode.mode !== 'source') return { ok: false, active: false, reason: mode.problem || 'the workspace uses strict trust' };
  const no = (reason) => ({ ok: false, active: true, reason });
  if (comparison.status !== 'changed' || !comparison.record) return no('only a change to an already trusted workspace can be accepted by source');
  const eligible = sourceEligibility(workspace, commonBranch);
  if (!eligible.ok) return no(eligible.reason);
  if (eligible.origin !== mode.origin) return no('the origin remote is not the one this workspace was trusted for');
  if (eligible.branch !== mode.branch) return no(`the team branch is ${eligible.branch}, not ${mode.branch}`);
  if (!rawSurface?.resolvable || !surface.resolvable) return no('the workspace surface cannot be resolved');

  const wanted = new Set([...comparison.diff.added, ...comparison.diff.changed]);
  const byKey = (s) => new Map(s.entries.map((e) => [`${e.kind}:${e.id}`, e]));
  const merged = byKey(surface);
  const raw = byKey(rawSurface);
  for (const key of wanted) {
    const a = merged.get(key);
    const b = raw.get(key);
    if (!a) continue;
    // Anything domain.local.json adds or changes never came through the branch.
    if (!b || canonicalJson(a) !== canonicalJson(b)) return no(`${key} comes from domain.local.json`);
  }
  const roots = new Set(['domain.json']);
  for (const key of wanted) {
    const entry = merged.get(key);
    if (!entry) continue;
    const p = provenance(entry, { workspace, profile, lock });
    if (!p.ok) return no(p.reason);
    for (const r of p.roots) roots.add(r);
  }
  const baseline = fetchBaseline(workspace, eligible.branch, fetchRemote);
  if (!baseline.ok) return no(baseline.reason);
  for (const rel of [...roots].sort()) {
    const verdict = pathMatchesCommit(workspace, baseline.commit, rel);
    if (!verdict.ok) return no(`${verdict.reason}; commit and push it to ${eligible.branch}, or review it with gojo trust`);
  }
  // An entry the overlay would add would already have returned above; double
  // check that no overlay-only key remains beyond the record.
  const overlay = diffTrustSurfaces(rawSurface.entries, surface.entries);
  const recorded = new Map((comparison.record.entries || []).map((e) => [`${e.kind}:${e.id}`, e]));
  for (const key of [...overlay.added, ...overlay.changed]) {
    const have = recorded.get(key);
    if (!have || canonicalJson(have) !== canonicalJson(merged.get(key))) return no(`${key} comes from domain.local.json`);
  }
  return { ok: true, active: true, commit: baseline.commit, origin: eligible.origin, branch: eligible.branch, line: describeUpdate(comparison.diff) };
}
