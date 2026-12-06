// File primitives: JSON reads, atomic writes, cross-process file locks, and
// the one writer of gojo's .env file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, sleep, warn } from '../cli/output.mjs';
import { cfg, ENV_FILE, ENV_NAME_RE, EXAMPLE_FILE, stateDir } from './env.mjs';

/** Set KEY in .env (creates it from .env.example). LF endings, no BOM. */
export function setEnvKey(key, value) {
  if (!ENV_NAME_RE.test(key) || /[\r\n\0]/.test(String(value))) fail(`refusing to write ${key} to ${ENV_FILE}: invalid name or multi-line value`);
  withFileLock(ENV_FILE, () => {
    let text = fs.existsSync(ENV_FILE)
      ? fs.readFileSync(ENV_FILE, 'utf8')
      : (fs.existsSync(EXAMPLE_FILE) ? fs.readFileSync(EXAMPLE_FILE, 'utf8') : '');
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    if (re.test(text)) text = text.replace(re, line);
    else {
      if (text && !text.endsWith('\n')) text += '\n';
      text += `${line}\n`;
    }
    writeFileAtomic(ENV_FILE, text);
  });
}

export function tryChmod(p, mode) { try { fs.chmodSync(p, mode); } catch { /* not supported (Windows) */ } }

/**
 * Read a JSON file. A missing file yields `fallback`; a file that exists but
 * does not parse is reported (warning) and also yields `fallback`. Callers that
 * will write the file back must use readJsonStrict instead, so a corrupt file is
 * never silently replaced by a default.
 */
export function readJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return fallback;
    warn(`cannot read ${file}: ${e.message}`);
    return fallback;
  }
  try { return JSON.parse(text); }
  catch (e) { warn(`${file} is invalid JSON (ignored): ${e.message}`); return fallback; }
}

/** Like readJson, but a parse or read error (anything except ENOENT) is fatal. */
export function readJsonStrict(file, fallback, { object = true } = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return fallback;
    return fail(`cannot read ${file}: ${e.message}`);
  }
  let doc;
  try { doc = JSON.parse(text); }
  catch (e) { return fail(`${file} is invalid JSON; fix or move it aside (nothing was changed): ${e.message}`); }
  if (object && (!doc || typeof doc !== 'object' || Array.isArray(doc))) fail(`${file} must contain a JSON object`);
  return doc;
}

/**
 * Atomic replace: write a sibling temp file (created exclusively), fsync it,
 * then rename over the target. `mode` defaults to the target's current mode.
 */
export function writeFileAtomic(file, data, { mode } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  let want = mode;
  if (want === undefined) {
    try { want = fs.statSync(file).mode & 0o777; } catch { want = 0o666; }
  }
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', want);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  if (mode !== undefined) tryChmod(tmp, mode); // umask must not widen nor narrow an explicit mode
  try { fs.renameSync(tmp, file); }
  catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  try { const d = fs.openSync(dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* not supported (Windows) */ }
}

export function writeJson(file, obj, backup = true, options = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (backup && fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  writeFileAtomic(file, `${JSON.stringify(obj, null, 2)}\n`, options);
}

/**
 * Cross-process mutual exclusion for read-modify-write of one file: an atomic
 * mkdir of `<file>.lock` holding the owner's pid and host. A lock whose owner
 * is a dead process on this host is reclaimed; any other lock is waited for.
 */
export function withFileLock(file, fn, { timeoutMs = Number(cfg('GOJO_LOCK_TIMEOUT_MS', '15000')) } = {}) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const owner = path.join(lock, 'owner');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, host: os.hostname() }));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let info = null;
      try { info = JSON.parse(fs.readFileSync(owner, 'utf8')); } catch { /* being written */ }
      if (info?.host === os.hostname() && Number.isInteger(info.pid) && !pidAlive(info.pid)) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) fail(`${file} is locked by ${info ? `pid ${info.pid} on ${info.host}` : 'another gojo process'}; retry, or remove ${lock} if no gojo is running`);
      sleep(50);
    }
  }
  heldLocks.add(lock); // fail() exits without running finally blocks
  try { return fn(); }
  finally { fs.rmSync(lock, { recursive: true, force: true }); heldLocks.delete(lock); }
}

export const heldLocks = new Set();
// fail() exits without running finally blocks: release held locks on exit.
process.on('exit', () => { for (const lock of heldLocks) { try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* best effort */ } } });

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** A fresh, unique directory name under the state backups dir. */
export function backupDestination(label) {
  const safe = String(label).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'backup';
  const dir = path.join(stateDir(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${safe}-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`);
}
