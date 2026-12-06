// Recovery state for `gojo new`: a gojo-owned, machine-local marker plus
// non-destructive copy helpers. No Git, registry, settings or prompting lives
// here; cmdNew owns that orchestration.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { UserError } from './errors.mjs';
import { branchSegment, normalizeUsername } from './identity.mjs';

export const INCOMPLETE_SETUP_RELATIVE = '.gojo/incomplete-setup.json';
export const INCOMPLETE_SETUP_IGNORE = '/.gojo/incomplete-setup.json';
export const incompleteSetupFile = (workspace) => path.join(workspace, INCOMPLETE_SETUP_RELATIVE);

const TOP_LEVEL_FIELDS = ['schemaVersion', 'marker', 'name', 'createdAt', 'engineVersion', 'options'];
const OPTION_FIELDS = ['team', 'user', 'profile', 'envFrom', 'wiki', 'artifacts', 'makeDefault', 'noPlugins', 'noMcp', 'noAgents'];
const SIMPLE_NAME = /^[A-Za-z0-9._-]+$/;
const CREDENTIAL_QUERY = /token|secret|key|password|sig|credential/i;

const markerError = (file, detail) => new UserError(`${file}: invalid incomplete-setup marker (${detail}); nothing was changed`);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function exactFields(value, fields, file, label) {
  if (!isObject(value)) throw markerError(file, `${label} must be an object`);
  for (const key of fields) if (!Object.hasOwn(value, key)) throw markerError(file, `${label}.${key} is missing`);
  for (const key of Object.keys(value)) if (!fields.includes(key)) throw markerError(file, `${label}.${key} is not supported`);
}

function validRepository(value) {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('-')) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(value) || /[\s\0-\x1f\x7f]/.test(value)) return false;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(value)?.[1]?.toLowerCase();
  if (!scheme) return true; // assertGitSource accepts local paths and scp-like sources.
  if (!['https', 'ssh', 'file'].includes(scheme)) return false;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (scheme === 'file') {
    return !parsed.username && !parsed.password &&
      (!parsed.hostname || parsed.hostname.toLowerCase() === 'localhost') &&
      parsed.pathname.startsWith('/') && !parsed.search && !parsed.hash;
  }
  if (parsed.password || (scheme === 'https' && parsed.username) || !parsed.hostname) return false;
  for (const key of parsed.searchParams.keys()) if (CREDENTIAL_QUERY.test(key)) return false;
  return true;
}

/** Validate and return a detached, normalized marker record. */
export function validateIncompleteSetup(value, file = 'incomplete-setup.json') {
  exactFields(value, TOP_LEVEL_FIELDS, file, 'marker');
  if (value.schemaVersion !== 1) throw markerError(file, `unsupported schemaVersion ${JSON.stringify(value.schemaVersion)}`);
  if (value.marker !== 'gojo-new-incomplete') throw markerError(file, 'wrong marker identity');
  if (typeof value.name !== 'string' || !SIMPLE_NAME.test(value.name) || value.name.startsWith('.')) {
    throw markerError(file, 'name must be one simple path segment');
  }
  if (typeof value.createdAt !== 'string' || !value.createdAt || !Number.isFinite(Date.parse(value.createdAt))) {
    throw markerError(file, 'createdAt must be a valid timestamp string');
  }
  if (typeof value.engineVersion !== 'string' || !value.engineVersion.trim() || /[\r\n\0]/.test(value.engineVersion)) {
    throw markerError(file, 'engineVersion must be a non-empty string');
  }
  exactFields(value.options, OPTION_FIELDS, file, 'options');
  const options = value.options;
  for (const key of ['team', 'user']) {
    const item = options[key];
    if (item === null) continue;
    try {
      const normalized = key === 'team' ? branchSegment(item, 'team') : normalizeUsername(item);
      if (normalized !== item) throw new Error('not normalized');
    } catch { throw markerError(file, `options.${key} is malformed`); }
  }
  if (options.team !== null && options.user === null) throw markerError(file, 'options.user must record the effective normalized username when a team is set');
  if (typeof options.profile !== 'string' || !SIMPLE_NAME.test(options.profile) || options.profile === '.' || options.profile === '..') {
    throw markerError(file, 'options.profile must be a simple environment name');
  }
  if (options.envFrom !== null && (typeof options.envFrom !== 'string' || options.envFrom.includes('\0') || !path.isAbsolute(options.envFrom))) {
    throw markerError(file, 'options.envFrom must be null or an absolute path');
  }
  for (const key of ['wiki', 'artifacts']) {
    if (options[key] !== null && !validRepository(options[key])) throw markerError(file, `options.${key} must be null or a validated repository string`);
  }
  for (const key of ['makeDefault', 'noPlugins', 'noMcp', 'noAgents']) {
    if (typeof options[key] !== 'boolean') throw markerError(file, `options.${key} must be a boolean`);
  }
  return {
    schemaVersion: 1,
    marker: 'gojo-new-incomplete',
    name: value.name,
    createdAt: value.createdAt,
    engineVersion: value.engineVersion,
    options: {
      team: options.team,
      user: options.user,
      profile: options.profile,
      envFrom: options.envFrom === null ? null : path.normalize(options.envFrom),
      wiki: options.wiki,
      artifacts: options.artifacts,
      makeDefault: options.makeDefault,
      noPlugins: options.noPlugins,
      noMcp: options.noMcp,
      noAgents: options.noAgents,
    },
  };
}

function lstat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/**
 * Prove the marker path is gojo-owned without following links. The workspace,
 * .gojo and the marker itself must not be symlinks. Missing .gojo/marker are
 * allowed only when requested (for the initial marker write/removal check).
 */
export function assertSafeIncompleteSetupPath(workspace, { markerRequired = true } = {}) {
  const root = path.resolve(workspace);
  const rootStat = lstat(root);
  if (!rootStat) throw new UserError(`${root}: no incomplete gojo setup was found; nothing was changed`);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new UserError(`${root}: incomplete-setup workspace must be a real, non-symlink directory; nothing was changed`);
  }
  const gojo = path.join(root, '.gojo');
  const gojoStat = lstat(gojo);
  if (gojoStat && (gojoStat.isSymbolicLink() || !gojoStat.isDirectory())) {
    throw new UserError(`${gojo}: incomplete-setup path component must be a real, non-symlink directory; nothing was changed`);
  }
  const file = incompleteSetupFile(root);
  const markerStat = lstat(file);
  if (!markerStat) {
    if (markerRequired) throw new UserError(`${file}: no valid incomplete-setup marker; refusing to resume an arbitrary directory (nothing was changed)`);
  } else if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
    throw new UserError(`${file}: marker must be a regular, non-symlink file; nothing was changed`);
  }
  return file;
}

export function readIncompleteSetup(workspace) {
  const file = assertSafeIncompleteSetupPath(workspace);
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw markerError(file, `invalid JSON: ${error.message}`); }
  return validateIncompleteSetup(value, file);
}

function fsyncDirectory(dir) {
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* not supported on every platform */ }
}

/** Atomically create the mode-0600 marker. Existing files are never replaced. */
export function writeIncompleteSetup(workspace, record) {
  const file = assertSafeIncompleteSetupPath(workspace, { markerRequired: false });
  if (lstat(file)) throw new UserError(`${file} already exists; refusing to replace an incomplete-setup marker`);
  const valid = validateIncompleteSetup(record, file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  assertSafeIncompleteSetupPath(workspace, { markerRequired: false });
  const temp = path.join(path.dirname(file), `.incomplete-setup.json.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(valid, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(temp, 0o600);
    // Linking a fully-written sibling into place is atomic and, unlike rename,
    // cannot clobber a marker created concurrently.
    fs.linkSync(temp, file);
    fs.unlinkSync(temp);
    fsyncDirectory(path.dirname(file));
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* best effort */ } }
    try { fs.unlinkSync(temp); } catch { /* best effort */ }
    throw error;
  }
  return valid;
}

/** Remove only a valid, safe marker, optionally bound to the expected workspace name. */
export function removeIncompleteSetup(workspace, expectedName) {
  const marker = readIncompleteSetup(workspace);
  if (expectedName !== undefined && marker.name !== expectedName) {
    throw new UserError(`${incompleteSetupFile(workspace)}: marker name '${marker.name}' does not match '${expectedName}'; nothing was changed`);
  }
  const file = assertSafeIncompleteSetupPath(workspace);
  fs.unlinkSync(file);
  fsyncDirectory(path.dirname(file));
}

/** Resolve every existing ancestor, but never follow the final path itself. */
export function physicalChildPath(target) {
  const absolute = path.resolve(target);
  const missing = [path.basename(absolute)];
  let current = path.dirname(absolute);
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...missing.reverse()); }
    catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...missing.reverse());
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;
export function shellQuote(value) {
  const text = String(value);
  return SHELL_SAFE.test(text) && text ? text : `'${text.replace(/'/g, `'"'"'`)}'`;
}

export function resumeCommand(name, workspace) {
  return `gojo new ${shellQuote(name)} --resume --path ${shellQuote(physicalChildPath(workspace))}`;
}

let pendingRecovery = '';
let recoveryListenerInstalled = false;
export function armPendingRecovery(command) { pendingRecovery = String(command || ''); }
export function clearPendingRecovery() { pendingRecovery = ''; }
export function pendingRecoveryCommand() { return pendingRecovery; }

/** Install once beside reportFatal; normal error text is written before exit. */
export function installPendingRecoveryHint() {
  if (recoveryListenerInstalled) return;
  recoveryListenerInstalled = true;
  process.on('exit', (code) => {
    if (!code || !pendingRecovery) return;
    try { process.stderr.write(`resume with: ${pendingRecovery}\n`); } catch { /* closed stderr/EPIPE: preserve the original exit */ }
  });
}

/** Read a marker for reporting/adoption guidance; invalid markers stay foreign. */
export function tryReadIncompleteSetup(workspace) {
  try { return readIncompleteSetup(workspace); } catch { return null; }
}

const nullable = (value) => value === undefined || value === null || value === '' ? null : value;
const CREATION_FLAGS = [
  { key: 'team', flag: '--team', normalize: (value) => nullable(value) },
  { key: 'user', flag: '--user', normalize: (value) => nullable(value) === null ? null : normalizeUsername(value) },
  { key: 'profile', flag: '--profile', normalize: (value) => nullable(value) },
  { key: 'envFrom', flag: '--env-from', normalize: (value) => nullable(value) === null ? null : physicalChildPath(value) },
  { key: 'wiki', flag: '--wiki', normalize: nullable },
  { key: 'artifacts', flag: '--artifacts', normalize: nullable },
  { key: 'makeDefault', flag: '--default', normalize: Boolean },
  { key: 'noPlugins', flag: '--no-plugins', normalize: Boolean },
  { key: 'noMcp', flag: '--no-mcp', normalize: Boolean },
  { key: 'noAgents', flag: '--no-agents', normalize: Boolean },
];

/**
 * Resolve every creation choice from the marker. Explicit values must match;
 * absent values inherit. No supplied value is echoed (a bad URL could contain
 * sensitive text). Operational flags such as --strict are deliberately absent.
 */
export function resolveResumeCreationOptions(marker, supplied = {}) {
  const options = {};
  for (const { key, flag, normalize } of CREATION_FLAGS) {
    const present = Object.hasOwn(supplied, key) && supplied[key] !== undefined;
    const value = present ? normalize(supplied[key]) : marker.options[key];
    if (present && value !== marker.options[key]) {
      throw new UserError(`${flag} conflicts with the recorded incomplete-setup option; omit it or use the recorded value (nothing was changed)`);
    }
    options[key] = value;
  }
  return options;
}

/** Existing shared declarations must agree with the marker before any write. */
export function assertDomainMatchesIncompleteSetup(domain, marker, file = 'domain.json') {
  if (domain === null || domain === undefined) return;
  if (!isObject(domain)) throw new UserError(`${file}: existing domain must be an object; nothing was changed`);
  const options = marker.options;
  const team = domain.teamName || null;
  if (team !== options.team) throw new UserError(`${file}: teamName does not match the recorded incomplete setup; restore it or edit the marker deliberately (nothing was changed)`);
  const profile = typeof domain.profile === 'string'
    ? domain.profile
    : domain.profile?.source === 'auto' ? domain.profile.name : null;
  if (profile !== options.profile) throw new UserError(`${file}: profile does not match the recorded incomplete setup; nothing was changed`);
  for (const key of ['wiki', 'artifacts']) {
    const repo = domain[key]?.repo || null;
    if (repo !== options[key]) throw new UserError(`${file}: ${key}.repo does not match the recorded incomplete setup; nothing was changed`);
  }
}

function assertRealCopyComponents(root, target) {
  const base = path.resolve(root);
  const full = path.resolve(target);
  const relative = path.relative(base, full);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new UserError(`${full}: copy destination is outside ${base}; nothing was copied`);
  }
  let current = base;
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
    if (stat.isSymbolicLink()) throw new UserError(`${current}: copy-destination component is a symbolic link; refusing to write through it`);
    if (current !== full && !stat.isDirectory()) throw new UserError(`${current}: copy-destination component is not a directory`);
  }
}

/**
 * Merge source into destination without replacing any existing entry. Existing
 * files, directories and type clashes are left untouched; missing children of
 * an existing directory are still copied. Every destination component from
 * destinationRoot down is checked first, and a symlink is a byte-preserving
 * refusal rather than a write target. The filter matches fs.cpSync's contract.
 */
export function assertCopyTreeMissing(source, destination, { filter = () => true, destinationRoot = destination } = {}) {
  const preflight = (from, to) => {
    if (!filter(from)) return;
    const stat = fs.lstatSync(from);
    assertRealCopyComponents(destinationRoot, to);
    const existing = lstat(to);
    if (stat.isDirectory() && existing?.isDirectory() && !existing.isSymbolicLink()) {
      for (const entry of fs.readdirSync(from)) preflight(path.join(from, entry), path.join(to, entry));
    }
  };
  preflight(source, destination);
}

export function copyTreeMissing(source, destination, { filter = () => true, destinationRoot = destination } = {}) {
  const result = { copied: 0, preserved: 0 };
  assertCopyTreeMissing(source, destination, { filter, destinationRoot });
  const copy = (from, to) => {
    if (!filter(from)) return;
    const stat = fs.lstatSync(from);
    const existing = lstat(to);
    if (existing) { result.preserved += 1; if (!stat.isDirectory() || !existing.isDirectory()) return; }
    if (stat.isSymbolicLink()) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.symlinkSync(fs.readlinkSync(from), to);
      result.copied += 1;
      return;
    }
    if (stat.isDirectory()) {
      if (!existing) { fs.mkdirSync(to, { recursive: true, mode: stat.mode }); result.copied += 1; }
      for (const entry of fs.readdirSync(from)) copy(path.join(from, entry), path.join(to, entry));
      return;
    }
    if (!stat.isFile()) throw new UserError(`${from}: cannot copy a special filesystem entry into an environment or skill tree`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(to, stat.mode & 0o7777);
    result.copied += 1;
  };
  copy(source, destination);
  return result;
}
