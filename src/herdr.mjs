import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { UserError } from './errors.mjs';

const LOCK_RETRY_MS = 50;
const waitArray = new Int32Array(new SharedArrayBuffer(4));

function requiredText(value, label) {
  if (typeof value !== 'string' || !value || value.includes('\0')) {
    throw new UserError(`${label} must be a non-empty string without NUL bytes`);
  }
  return value;
}

function canonicalDirectory(value, label) {
  requiredText(value, label);
  if (!path.isAbsolute(value)) throw new UserError(`${label} must be an absolute path`);
  try {
    const resolved = fs.realpathSync(value);
    if (!fs.statSync(resolved).isDirectory()) throw new UserError('not a directory');
    return resolved;
  } catch {
    throw new UserError(`${label} is not an accessible directory: ${value}`);
  }
}

function canonicalOwnedCwds(cwd, ownedCwds) {
  if (ownedCwds !== undefined && !Array.isArray(ownedCwds)) throw new UserError('herdr ownedCwds must be an array');
  return [...new Set([cwd, ...(ownedCwds || []).map((value, index) => (
    canonicalDirectory(value, `herdr ownedCwds[${index}]`)
  ))])];
}

function pathInside(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function panePath(value) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value)) return null;
  try {
    return fs.realpathSync(value);
  } catch {
    return null;
  }
}

function paneHasCwd(panes, roots) {
  return panes.some((pane) => [pane?.foreground_cwd || pane?.cwd].some((value) => {
    const resolved = panePath(value);
    return resolved && roots.some((root) => pathInside(resolved, root));
  }));
}

function snapshotArray(snapshot, key) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot[key])) {
    throw new UserError(`herdr snapshot is missing ${key}[]`);
  }
  return snapshot[key];
}

function createPlan(kind) {
  return kind === 'workspace'
    ? { status: 'create', workspaceId: null, warnings: [] }
    : { status: 'create', tabId: null, warnings: [] };
}

function attentionPlan(kind, id, reason) {
  return {
    status: 'needs-attention',
    ...(kind === 'workspace' ? { workspaceId: id || null } : { tabId: id || null }),
    reason: `${reason}; rerun with --recreate to create a fresh object`,
    warnings: [],
  };
}

function reuseWarnings(kind, id, entry, labelMatches, cwdMatches) {
  const warnings = [];
  if (!labelMatches) warnings.push(`herdr ${kind} '${id}' label changed; reused using mapped cwd evidence`);
  if (!cwdMatches) warnings.push(`herdr ${kind} '${id}' has no pane within '${entry.cwd}'; reused using its mapped label`);
  return warnings;
}

/** Validate a mapped workspace against one live snapshot; never adopt by label/cwd. */
export function planSpace(snapshot, mappingEntry, { label, cwd, ownedCwds } = {}) {
  requiredText(label, 'herdr workspace label');
  requiredText(cwd, 'herdr workspace cwd');
  if (!mappingEntry) return createPlan('workspace');
  const id = mappingEntry.workspaceId;
  if (typeof id !== 'string' || !id) return attentionPlan('workspace', null, 'mapped herdr workspace has no workspaceId');
  const matches = snapshotArray(snapshot, 'workspaces').filter((workspace) => workspace?.workspace_id === id);
  if (matches.length !== 1) {
    return attentionPlan('workspace', id, matches.length
      ? `mapped herdr workspace '${id}' appears more than once`
      : `mapped herdr workspace '${id}' is missing`);
  }
  const roots = [cwd, ...(ownedCwds || [])].map((root) => path.resolve(root));
  const labelMatches = matches[0].label === mappingEntry.label;
  const cwdMatches = paneHasCwd(
    snapshotArray(snapshot, 'panes').filter((pane) => pane?.workspace_id === id),
    roots,
  );
  if (!labelMatches && !cwdMatches) {
    return attentionPlan('workspace', id, `mapped herdr workspace '${id}' matches neither its label nor an owned cwd`);
  }
  return {
    status: 'reused',
    workspaceId: id,
    warnings: reuseWarnings('workspace', id, mappingEntry, labelMatches, cwdMatches),
  };
}

/** Validate a mapped tab and its parent against the same live snapshot. */
export function planTask(snapshot, mappingEntry, { parentWorkspaceId, label, cwd } = {}) {
  requiredText(parentWorkspaceId, 'herdr parent workspace id');
  requiredText(label, 'herdr task label');
  requiredText(cwd, 'herdr task cwd');
  if (!mappingEntry) return createPlan('tab');
  const id = mappingEntry.tabId;
  if (typeof id !== 'string' || !id) return attentionPlan('tab', null, 'mapped herdr tab has no tabId');
  if (mappingEntry.parentWorkspaceId !== parentWorkspaceId) {
    return attentionPlan('tab', id, `mapped herdr tab '${id}' belongs to a different parent mapping`);
  }
  const matches = snapshotArray(snapshot, 'tabs').filter((tab) => tab?.tab_id === id);
  if (matches.length !== 1) {
    return attentionPlan('tab', id, matches.length
      ? `mapped herdr tab '${id}' appears more than once`
      : `mapped herdr tab '${id}' is missing`);
  }
  if (matches[0].workspace_id !== mappingEntry.parentWorkspaceId) {
    return attentionPlan('tab', id, `mapped herdr tab '${id}' is no longer under workspace '${mappingEntry.parentWorkspaceId}'`);
  }
  const labelMatches = matches[0].label === mappingEntry.label;
  const cwdMatches = paneHasCwd(
    snapshotArray(snapshot, 'panes').filter((pane) => pane?.tab_id === id),
    [path.resolve(cwd)],
  );
  if (!labelMatches && !cwdMatches) {
    return attentionPlan('tab', id, `mapped herdr tab '${id}' matches neither its label nor its mapped cwd`);
  }
  return {
    status: 'reused',
    tabId: id,
    warnings: reuseWarnings('tab', id, mappingEntry, labelMatches, cwdMatches),
  };
}

function sessionContext(env) {
  let socketKey = null;
  if (typeof env.HERDR_SOCKET_PATH === 'string' && env.HERDR_SOCKET_PATH.trim()) {
    try {
      socketKey = `socket:${fs.realpathSync(env.HERDR_SOCKET_PATH)}`;
    } catch {
      throw new UserError(`HERDR_SOCKET_PATH does not resolve: ${env.HERDR_SOCKET_PATH}`);
    }
  }
  if (typeof env.HERDR_SESSION === 'string' && env.HERDR_SESSION.trim()) {
    if (socketKey) {
      const socket = socketKey.slice('socket:'.length);
      return { key: `session+socket:${JSON.stringify([env.HERDR_SESSION, socket])}` };
    }
    return { key: `session:${env.HERDR_SESSION}` };
  }
  if (socketKey) return { key: socketKey };
  return { key: 'default' };
}

function mappingKey(sessionKey, kind, label, cwd) {
  return JSON.stringify([sessionKey, kind, label, cwd]);
}

function emptyMapping() {
  return { version: 1, entries: {}, pending: {} };
}

function assertOwnerAndMode(stat, label, directory = false) {
  if (process.platform === 'win32') return;
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new UserError(`insecure ${label}: owner does not match the current user`);
  if (stat.mode & 0o077) {
    throw new UserError(`insecure ${label}: expected ${directory ? '0700' : '0600'} or stricter permissions`);
  }
}

function privateDirectory(directory, label, { create = false } = {}) {
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let stat;
  try {
    stat = fs.lstatSync(directory);
  } catch (error) {
    if (error?.code === 'ENOENT' && !create) return false;
    throw new UserError(`invalid ${label} ${directory}: ${error.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new UserError(`invalid ${label} ${directory}: expected a real directory`);
  assertOwnerAndMode(stat, `${label} ${directory}`, true);
  return true;
}

function parseMappingKey(key, stateFile) {
  let parts;
  try {
    parts = JSON.parse(key);
  } catch {
    throw new UserError(`invalid herdr state file ${stateFile}: malformed entry key`);
  }
  if (!Array.isArray(parts) || parts.length !== 4 || parts.some((part) => typeof part !== 'string' || !part)) {
    throw new UserError(`invalid herdr state file ${stateFile}: malformed entry key`);
  }
  const [, kind, label, cwd] = parts;
  if (!['workspace', 'tab'].includes(kind)) throw new UserError(`invalid herdr state file ${stateFile}: unknown entry kind`);
  return { kind, label, cwd };
}

function validateMappingEntry(key, entry, stateFile) {
  const { kind, label, cwd } = parseMappingKey(key, stateFile);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new UserError(`invalid herdr state file ${stateFile}: malformed entry '${key}'`);
  }
  const id = kind === 'workspace' ? entry.workspaceId : entry.tabId;
  if (typeof id !== 'string' || !id || entry.label !== label || entry.cwd !== cwd || typeof entry.createdAt !== 'string') {
    throw new UserError(`invalid herdr state file ${stateFile}: malformed ${kind} entry '${key}'`);
  }
  if (kind === 'workspace' && entry.parentWorkspaceId !== null) {
    throw new UserError(`invalid herdr state file ${stateFile}: workspace entry has a parent`);
  }
  if (kind === 'tab' && (typeof entry.parentWorkspaceId !== 'string' || !entry.parentWorkspaceId)) {
    throw new UserError(`invalid herdr state file ${stateFile}: tab entry has no parent`);
  }
}

function validatePendingEntry(key, entry, stateFile) {
  const { kind, label, cwd } = parseMappingKey(key, stateFile);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || entry.label !== label || entry.cwd !== cwd || typeof entry.createdAt !== 'string'
      || typeof entry.operationId !== 'string' || !entry.operationId) {
    throw new UserError(`invalid herdr state file ${stateFile}: malformed pending ${kind} entry '${key}'`);
  }
  if (kind === 'workspace' && entry.parentWorkspaceId !== null) {
    throw new UserError(`invalid herdr state file ${stateFile}: pending workspace has a parent`);
  }
  if (kind === 'tab' && (typeof entry.parentWorkspaceId !== 'string' || !entry.parentWorkspaceId)) {
    throw new UserError(`invalid herdr state file ${stateFile}: pending tab has no parent`);
  }
}

function readMapping(stateFile) {
  privateDirectory(path.dirname(stateFile), 'herdr state directory');
  let stat;
  try {
    stat = fs.lstatSync(stateFile);
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyMapping();
    throw new UserError(`invalid herdr state file ${stateFile}: ${error.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new UserError(`invalid herdr state file ${stateFile}: expected a regular, non-symlink file`);
  }
  assertOwnerAndMode(stat, `herdr state file ${stateFile}`);
  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch (error) {
    throw new UserError(`invalid herdr state file ${stateFile}: ${error.message}`);
  }
  if (!state || state.version !== 1 || !state.entries || typeof state.entries !== 'object' || Array.isArray(state.entries)) {
    throw new UserError(`invalid herdr state file ${stateFile}: expected version 1 and entries`);
  }
  if (state.pending === undefined) state.pending = {};
  if (!state.pending || typeof state.pending !== 'object' || Array.isArray(state.pending)) {
    throw new UserError(`invalid herdr state file ${stateFile}: pending must be an object`);
  }
  for (const [key, entry] of Object.entries(state.entries)) validateMappingEntry(key, entry, stateFile);
  for (const [key, entry] of Object.entries(state.pending)) validatePendingEntry(key, entry, stateFile);
  return state;
}

function writeMapping(stateFile, state) {
  privateDirectory(path.dirname(stateFile), 'herdr state directory', { create: true });
  const temporary = `${stateFile}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, stateFile);
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* preserve the original error */ }
    }
    try { fs.unlinkSync(temporary); } catch { /* preserve the original error */ }
    throw new UserError(`could not write herdr state file ${stateFile}: ${error.message}`);
  }
}

function mappingLockKey(stateFile) {
  return crypto.createHash('sha256').update(stateFile).digest('hex');
}

function probeWritableDirectory(directory, label) {
  const temporary = path.join(directory, `.write-check-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.closeSync(descriptor);
    descriptor = undefined;
  } catch (error) {
    throw new UserError(`${label} is not writable: ${error.message}`);
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* best effort */ }
    }
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
  }
}

function validateWritableMapping(stateFile) {
  privateDirectory(path.dirname(stateFile), 'herdr state directory', { create: true });
  readMapping(stateFile);
  let stat = null;
  try {
    stat = fs.lstatSync(stateFile);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (stat && process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) {
    throw new UserError(`insecure herdr state file ${stateFile}: expected exactly 0600 permissions`);
  }
  probeWritableDirectory(path.dirname(stateFile), 'herdr state directory');
}

function errorDetail(stderr, stdout) {
  const text = String(stderr || stdout || '').trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    return parsed?.error?.message || parsed?.message || text;
  } catch {
    return text;
  }
}

function parseJson(stdout, description) {
  const text = String(stdout || '').trim();
  if (!text) throw new UserError(`${description} returned empty output`);
  try {
    return JSON.parse(text);
  } catch {
    throw new UserError(`${description} returned invalid JSON`);
  }
}

function liveSnapshot(payload) {
  const result = payload?.result ?? payload;
  const snapshot = result?.snapshot ?? result;
  for (const key of ['workspaces', 'tabs', 'panes']) snapshotArray(snapshot, key);
  return snapshot;
}

function requiredId(value, description) {
  if (typeof value !== 'string' || !value) throw new UserError(`${description} returned no stable id`);
  return value;
}

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readLockOwner(lockPath) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lockPath, 'owner'), 'utf8'));
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || typeof owner.token !== 'string' || !owner.token) {
      return { invalid: true };
    }
    return owner;
  } catch (error) {
    if (error?.code !== 'ENOENT') return { invalid: true };
  }
  try {
    const pid = Number(fs.readFileSync(path.join(lockPath, 'pid'), 'utf8').trim());
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, token: null, legacy: true } : { invalid: true };
  } catch (error) {
    return error?.code === 'ENOENT' ? null : { invalid: true };
  }
}

function sameLockOwner(left, right) {
  return left && right && left.pid === right.pid && left.token === right.token;
}

function acquireLock(lockDir, key, timeoutMs) {
  privateDirectory(lockDir, 'herdr lock directory', { create: true });
  const lockPath = path.join(lockDir, `${key}.lock`);
  const token = crypto.randomBytes(24).toString('hex');
  const owner = { pid: process.pid, token };
  const started = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lockPath);
      try {
        fs.writeFileSync(path.join(lockPath, 'owner'), `${JSON.stringify(owner)}\n`, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        try { fs.rmdirSync(lockPath); } catch { /* preserve the original error */ }
        throw error;
      }
      const assertOwner = () => {
        if (!sameLockOwner(readLockOwner(lockPath), owner)) {
          throw new UserError(`lost herdr reconciliation lock ownership: ${lockPath}`);
        }
      };
      assertOwner();
      let released = false;
      return {
        assertOwner,
        release: () => {
          if (released) return;
          released = true;
          if (!sameLockOwner(readLockOwner(lockPath), owner)) return;
          try { fs.unlinkSync(path.join(lockPath, 'owner')); } catch { /* stale recovery handles leftovers */ }
          try { fs.rmdirSync(lockPath); } catch { /* stale recovery handles leftovers */ }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const current = readLockOwner(lockPath);
      if (current && !current.invalid && !pidIsAlive(current.pid)) {
        const quarantine = `${lockPath}.stale-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
        try {
          fs.renameSync(lockPath, quarantine);
        } catch {
          continue;
        }
        const quarantined = readLockOwner(quarantine);
        if (sameLockOwner(current, quarantined) && !pidIsAlive(quarantined.pid)) {
          fs.rmSync(quarantine, { recursive: true, force: true });
          continue;
        }
        try {
          if (!fs.existsSync(lockPath)) fs.renameSync(quarantine, lockPath);
        } catch { /* the owner check below fails closed */ }
        throw new UserError(`herdr reconciliation lock changed during stale recovery: ${lockPath}`);
      }
      // Missing or malformed ownership is never proof of staleness. In
      // particular, do not steal the mkdir-to-owner-write window of a live creator.
      if (Date.now() - started >= timeoutMs) {
        throw new UserError(`timed out waiting for herdr reconciliation lock: ${lockPath}`);
      }
      Atomics.wait(waitArray, 0, 0, LOCK_RETRY_MS);
    }
  }
}

function attentionResult(plan, workspaceId, tabId) {
  return {
    status: 'needs-attention',
    workspaceId: workspaceId || null,
    ...(tabId !== undefined ? { tabId: plan.tabId || tabId || null } : {}),
    reason: plan.reason,
    warnings: plan.warnings || [],
  };
}

function pendingAttention(kind, pending, workspaceId = null, tabId = null) {
  const idText = kind === 'workspace' ? `workspace '${pending.label}'` : `tab '${pending.label}'`;
  return {
    status: 'needs-attention',
    workspaceId,
    ...(kind === 'tab' || tabId ? { tabId } : {}),
    reason: `previous herdr ${idText} creation has an uncertain outcome; inspect the target session for an unmapped object, then rerun with --recreate to create a fresh Gojo-managed object`,
    warnings: [],
  };
}

function newIntent(kind, label, cwd, parentWorkspaceId) {
  return {
    parentWorkspaceId: kind === 'workspace' ? null : parentWorkspaceId,
    label,
    cwd,
    createdAt: new Date().toISOString(),
    operationId: crypto.randomBytes(24).toString('hex'),
  };
}

function journalIntent(stateFile, state, key, intent, assertLockOwner) {
  assertLockOwner();
  state.pending[key] = intent;
  writeMapping(stateFile, state);
}

function commitMapping(stateFile, state, key, entry, assertLockOwner) {
  assertLockOwner();
  state.entries[key] = entry;
  delete state.pending[key];
  writeMapping(stateFile, state);
}

function createNative(execute, args, kind, label) {
  try {
    return execute(args);
  } catch (error) {
    throw new UserError(`${error.message}; herdr ${kind} creation for '${label}' is uncertain and its pending intent was retained; inspect the session before using --recreate`);
  }
}

/** Create a mapped-ID Herdr CLI adapter. Methods are synchronous and await-compatible. */
export function createHerdrClient({
  bin = 'herdr',
  env = process.env,
  lockDir,
  stateFile,
  lockTimeoutMs = 10000,
} = {}) {
  requiredText(bin, 'herdr binary');
  requiredText(stateFile, 'herdr stateFile');
  if (!path.isAbsolute(stateFile)) throw new UserError('herdr stateFile must be an absolute path');
  const locks = lockDir || path.join(
    env.GOJO_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'gojo'),
    'herdr-locks',
  );

  function execute(args, { snapshot = false } = {}) {
    const result = spawnSync(bin, args, {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error) {
      if (result.error.code === 'ENOENT') {
        throw new UserError("herdr executable not found; run 'gojo herdr' to install it");
      }
      throw new UserError(`could not execute herdr: ${result.error.message}`);
    }
    const description = `herdr ${args.join(' ')}`;
    if (result.status !== 0) {
      const detail = errorDetail(result.stderr, result.stdout);
      if (snapshot) throw new UserError(`no running herdr session${detail ? `: ${detail}` : ''}`);
      throw new UserError(`${description} failed${detail ? `: ${detail}` : ''}`);
    }
    const payload = parseJson(result.stdout, description);
    if (payload?.error) {
      const detail = payload.error.message || String(payload.error);
      if (snapshot) throw new UserError(`no running herdr session: ${detail}`);
      throw new UserError(`${description} failed: ${detail}`);
    }
    return payload?.result ?? payload;
  }

  function readSnapshot() {
    return liveSnapshot(execute(['api', 'snapshot'], { snapshot: true }));
  }

  function withMappingLock(operation) {
    const key = mappingLockKey(stateFile);
    const lock = acquireLock(locks, key, lockTimeoutMs);
    try {
      return operation(lock.assertOwner);
    } finally {
      lock.release();
    }
  }

  function available() {
    let lock = null;
    try {
      sessionContext(env);
      // worktree create --herdr calls this before any Git-backed domain work.
      // Validate all local recovery state before contacting the native backend.
      lock = acquireLock(locks, mappingLockKey(stateFile), 0);
      lock.assertOwner();
      validateWritableMapping(stateFile);
      lock.release();
      lock = null;
      readSnapshot();
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error.message };
    } finally {
      if (lock) lock.release();
    }
  }

  function ensureSpace({ label, cwd, ownedCwds } = {}, { focus = false, recreate = false } = {}) {
    requiredText(label, 'herdr workspace label');
    const spaceCwd = canonicalDirectory(cwd, 'herdr workspace cwd');
    const roots = canonicalOwnedCwds(spaceCwd, ownedCwds);
    const session = sessionContext(env);
    return withMappingLock((assertLockOwner) => {
      assertLockOwner();
      const state = readMapping(stateFile);
      const key = mappingKey(session.key, 'workspace', label, spaceCwd);
      const entry = state.entries[key] || null;
      const pending = state.pending[key] || null;
      if (pending && !recreate) return pendingAttention('workspace', pending, entry?.workspaceId || null);
      const snapshot = readSnapshot();
      let plan = planSpace(snapshot, entry, { label, cwd: spaceCwd, ownedCwds: roots });
      if (pending && recreate) plan = createPlan('workspace');
      if (plan.status === 'needs-attention' && !recreate) return attentionResult(plan, plan.workspaceId);
      if (plan.status === 'needs-attention') plan = createPlan('workspace');
      let created = false;
      if (plan.status === 'create') {
        journalIntent(stateFile, state, key, newIntent('workspace', label, spaceCwd, null), assertLockOwner);
        assertLockOwner();
        const result = createNative(execute, [
          'workspace', 'create', '--cwd', spaceCwd, '--label', label, focus ? '--focus' : '--no-focus',
        ], 'workspace', label);
        const workspaceId = requiredId(result?.workspace?.workspace_id, 'herdr workspace create');
        try {
          commitMapping(stateFile, state, key, {
            workspaceId,
            parentWorkspaceId: null,
            label,
            cwd: spaceCwd,
            createdAt: new Date().toISOString(),
          }, assertLockOwner);
        } catch (error) {
          throw new UserError(`${error.message}; native workspace '${workspaceId}' was created but its mapping was not committed; the pending intent was retained`);
        }
        plan = { status: 'created', workspaceId, warnings: [] };
        created = true;
      }
      if (focus) {
        assertLockOwner();
        execute(['workspace', 'focus', plan.workspaceId]);
      }
      return {
        status: created ? 'created' : 'reused',
        workspaceId: plan.workspaceId,
        warnings: plan.warnings,
      };
    });
  }

  function openTask({ spaceLabel, spaceCwd, ownedCwds, taskLabel, cwd } = {}, { focus = true, recreate = false } = {}) {
    requiredText(spaceLabel, 'herdr workspace label');
    requiredText(taskLabel, 'herdr task label');
    const canonicalSpaceCwd = canonicalDirectory(spaceCwd, 'herdr workspace cwd');
    const destination = canonicalDirectory(cwd, 'herdr task cwd');
    const roots = canonicalOwnedCwds(canonicalSpaceCwd, ownedCwds);
    const session = sessionContext(env);
    return withMappingLock((assertLockOwner) => {
      assertLockOwner();
      const state = readMapping(stateFile);
      const spaceKey = mappingKey(session.key, 'workspace', spaceLabel, canonicalSpaceCwd);
      const taskKey = mappingKey(session.key, 'tab', taskLabel, destination);
      const spaceEntry = state.entries[spaceKey] || null;
      const taskEntry = state.entries[taskKey] || null;
      const pendingSpace = state.pending[spaceKey] || null;
      const pendingTask = state.pending[taskKey] || null;
      if (pendingSpace && !recreate) {
        return pendingAttention('workspace', pendingSpace, spaceEntry?.workspaceId || null, taskEntry?.tabId || null);
      }
      if (pendingTask && !recreate) {
        return pendingAttention('tab', pendingTask, spaceEntry?.workspaceId || null, taskEntry?.tabId || null);
      }
      const snapshot = readSnapshot();
      let spacePlan = planSpace(snapshot, spaceEntry, {
        label: spaceLabel, cwd: canonicalSpaceCwd, ownedCwds: roots,
      });
      if (spacePlan.status === 'needs-attention' && !recreate) {
        return { ...attentionResult(spacePlan, spacePlan.workspaceId), tabId: taskEntry?.tabId || null };
      }
      const recreatingSpace = Boolean(pendingSpace) || spacePlan.status === 'needs-attention';
      if (recreatingSpace) spacePlan = createPlan('workspace');
      if (spacePlan.status === 'create' && taskEntry && !recreate) {
        return {
          status: 'needs-attention',
          workspaceId: spaceEntry?.workspaceId || null,
          tabId: taskEntry.tabId,
          reason: 'task mapping exists without a reusable workspace mapping; rerun with --recreate to create fresh objects',
          warnings: [],
        };
      }

      let taskPlan = null;
      if (spacePlan.status === 'reused') {
        taskPlan = planTask(snapshot, taskEntry, {
          parentWorkspaceId: spacePlan.workspaceId, label: taskLabel, cwd: destination,
        });
        if (pendingTask && recreate) taskPlan = createPlan('tab');
        if (taskPlan.status === 'needs-attention' && !recreate) {
          return attentionResult(taskPlan, spacePlan.workspaceId, taskPlan.tabId);
        }
        if (taskPlan.status === 'needs-attention') taskPlan = createPlan('tab');
      } else {
        taskPlan = createPlan('tab');
      }

      let workspaceId = spacePlan.workspaceId;
      let tabId = taskPlan.tabId;
      let workspaceCreated = false;
      let tabCreated = false;
      const warnings = [...(spacePlan.warnings || []), ...(taskPlan.warnings || [])];
      if (spacePlan.status === 'create') {
        journalIntent(
          stateFile, state, spaceKey, newIntent('workspace', spaceLabel, canonicalSpaceCwd, null), assertLockOwner,
        );
        assertLockOwner();
        const result = createNative(execute, [
          'workspace', 'create', '--cwd', canonicalSpaceCwd, '--label', spaceLabel,
          focus ? '--focus' : '--no-focus',
        ], 'workspace', spaceLabel);
        workspaceId = requiredId(result?.workspace?.workspace_id, 'herdr workspace create');
        workspaceCreated = true;
        assertLockOwner();
        delete state.entries[taskKey];
        delete state.pending[taskKey];
        try {
          commitMapping(stateFile, state, spaceKey, {
            workspaceId,
            parentWorkspaceId: null,
            label: spaceLabel,
            cwd: canonicalSpaceCwd,
            createdAt: new Date().toISOString(),
          }, assertLockOwner);
        } catch (error) {
          throw new UserError(`${error.message}; native workspace '${workspaceId}' was created but its mapping was not committed; the pending intent was retained`);
        }
      }
      if (taskPlan.status === 'create') {
        journalIntent(
          stateFile, state, taskKey, newIntent('tab', taskLabel, destination, workspaceId), assertLockOwner,
        );
        assertLockOwner();
        const result = createNative(execute, [
          'tab', 'create', '--workspace', workspaceId, '--cwd', destination, '--label', taskLabel,
          focus ? '--focus' : '--no-focus',
        ], 'tab', taskLabel);
        tabId = requiredId(result?.tab?.tab_id, 'herdr tab create');
        tabCreated = true;
        try {
          commitMapping(stateFile, state, taskKey, {
            tabId,
            parentWorkspaceId: workspaceId,
            label: taskLabel,
            cwd: destination,
            createdAt: new Date().toISOString(),
          }, assertLockOwner);
        } catch (error) {
          throw new UserError(`${error.message}; native tab '${tabId}' was created but its mapping was not committed; the pending intent was retained`);
        }
      }
      if (focus) {
        assertLockOwner();
        execute(['workspace', 'focus', workspaceId]);
        assertLockOwner();
        execute(['tab', 'focus', tabId]);
      }
      return {
        status: workspaceCreated || tabCreated ? 'created' : 'reused',
        workspaceId,
        tabId,
        warnings,
      };
    });
  }

  return { available, ensureSpace, openTask };
}
