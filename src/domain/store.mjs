// The workspace's domain files on disk: domain.json, domain.local.json and
// domain.lock.json. Raw reads only; validation and merging are in load.mjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail, warn } from '../cli/output.mjs';
import { VERSION } from '../core/env.mjs';

// domain.json is desired state for ONE workspace. A profile supplies reusable
// organization behavior/defaults; gojo performs the reconciliation. Local
// runtime state remains outside the shared domain.
export const DOMAIN_FILE = 'domain.json';

export const DOMAIN_LOCAL_FILE = 'domain.local.json';

export const DOMAIN_LOCK_FILE = 'domain.lock.json';

export const DOMAIN_LOCK_SCHEMA_FILE = 'domain.lock.schema.json';

// Layout version of domain.lock.json. 1: engine.cliSha256 (pre-0.7);
// 2: lockFormat + engine.version, engine content no longer pinned.
export const LOCK_FORMAT = 2;

export const DOMAIN_IGNORES = ['/.claude/', '/.worktrees/', '/domain.local.json', '/.gojo/state/', '/.gojo/context/active/', '/.gojo/context/tasks/'];

export const domainFile = (ws) => path.join(ws, DOMAIN_FILE);

export function rawDomain(ws) {
  const file = domainFile(ws);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`${file} is invalid JSON: ${e.message}`); }
}

export function readDomainLocal(ws) {
  const file = path.join(ws, DOMAIN_LOCAL_FILE);
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`${file} is invalid JSON: ${e.message}`); }
}

// The lock contains shared resolved inputs only. Local overrides, credentials,
// transcripts, caches and absolute repository source paths never enter it.
export const domainLockFile = (ws) => path.join(ws, DOMAIN_LOCK_FILE);

export function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]));
  }
  return value;
}

export const jsonSha256 = (value) => crypto.createHash('sha256').update(JSON.stringify(canonicalValue(value))).digest('hex');

export function readDomainLock(ws, required = false) {
  const file = domainLockFile(ws);
  if (!fs.existsSync(file)) {
    if (required) fail(`missing ${file}; run 'gojo sync --update-lock'`);
    return null;
  }
  let lock;
  try { lock = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`${file} is invalid JSON: ${e.message}`); }
  if (lock?.schemaVersion !== 1) fail(`${file}: schemaVersion must be 1`);
  // lockFormat versions the lock's own layout; locks written before it existed
  // are format 1 and stay readable.
  const format = lock.lockFormat === undefined ? 1 : lock.lockFormat;
  if (!Number.isInteger(format) || format < 1) fail(`${file}: lockFormat must be a positive integer`);
  if (format > LOCK_FORMAT) {
    fail(`${file} uses lockFormat ${format}, but this gojo ${VERSION} reads up to ${LOCK_FORMAT}; upgrade gojo`);
  }
  return { ...lock, lockFormat: format };
}

export let warnedLockEngine = false;

/** Engine differences never fail a lock; they are reported once per run. */
export function warnLockEngine(lock) {
  if (warnedLockEngine) return;
  warnedLockEngine = true;
  if (lock.lockFormat < LOCK_FORMAT) {
    warn(`domain.lock.json uses lockFormat ${lock.lockFormat} (current ${LOCK_FORMAT}); gojo sync --update-lock upgrades it`);
  } else if (lock.engine?.version && lock.engine.version !== VERSION) {
    warn(`domain.lock.json was written by gojo ${lock.engine.version}; this is gojo ${VERSION}`);
  }
}
