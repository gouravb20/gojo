// Environments ("profiles"): where a workspace's profile comes from (the
// workspace, the ones bundled with gojo, the home directory, or Git, pinned by
// the lock), resolving and validating it, and reading its assets.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rawDomain, readDomainLock } from './store.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { cfg, HERE, stateDir } from '../core/env.mjs';
import { gojoConfigHome, readGojoSettings } from '../core/settings.mjs';
import { fail, warn } from '../cli/output.mjs';
import { containedRelative, isWithin, safeDomainPath, simpleName } from '../core/paths.mjs';
import { toolsProblems } from '../core/tools.mjs';
import { assertCommit, assertGitSource, COMMIT_RE, gitRefProblem, maskTextUrls, repositoryHead } from '../core/git.mjs';
import { spawnSync } from 'node:child_process';
import { readJson } from '../core/files.mjs';
import { bundleSourceProblems } from '../mcpb-sources.mjs';
import crypto from 'node:crypto';
import { organizationManifestProblems } from './organization-manifest.mjs';

export function profileDeclaration(ws) {
  const declaration = rawDomain(ws)?.profile;
  if (typeof declaration === 'string') return { name: declaration, source: 'auto' };
  return declaration || null;
}

export const DEFAULT_PROFILE = 'base';

let warnedEnvProfile = false;
/** GOJO_PROFILE, deprecated since 0.16.1: gojo keeps this state itself (the
 * workspace's domain.json `profile`, else `gojo settings set defaultProfile`). */
export function envProfile() {
  const name = cfg('GOJO_PROFILE', '');
  if (name && !warnedEnvProfile) {
    warnedEnvProfile = true;
    warn("GOJO_PROFILE is deprecated since 0.16.1 and will be removed in a later minor release; gojo keeps this itself: gojo profile use <name> for a workspace, gojo settings set defaultProfile <name> for new ones");
  }
  return name;
}

export const activeProfileName = (ws = workspaceDir()) =>
  profileDeclaration(ws)?.name || envProfile() || readGojoSettings().defaultProfile || DEFAULT_PROFILE;

export const bundledProfileDir = (name) => path.join(HERE, 'profiles', name);

export const workspaceProfilesRoot = (ws) => path.join(ws, '.gojo', 'profiles');

export const workspaceProfileDir = (ws, name) => path.join(workspaceProfilesRoot(ws), name);

export const homeProfileDir = (name) => path.join(gojoConfigHome(), 'profiles', name);

export const resolvedProfiles = new Map();

export let refreshProfileSources = false;

/** sync --update-lock: resolve Git profiles from their source, not the locked commit. */
export function refreshProfilesFromSource(on) { refreshProfileSources = on; }

export function copyProfileContents(source, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const sourceReal = fs.realpathSync(source);
  fs.cpSync(source, dest, {
    recursive: true,
    dereference: true,
    filter: (item) => {
      const rel = path.relative(source, item);
      if (!rel) return true;
      const parts = rel.split(path.sep);
      if (parts.some((part) => ['.git', '.env', 'logs', 'mcp-servers', '__pycache__'].includes(part))) return false;
      // Links are dereferenced, so one pointing outside the profile (e.g. at
      // ~/.ssh) would copy foreign files into the profile cache: skip it.
      let real;
      try { real = fs.realpathSync(item); } catch { warn(`profile ${source}: skipped dangling link ${rel}`); return false; }
      if (!isWithin(sourceReal, real)) { warn(`profile ${source}: skipped ${rel} (links outside the profile)`); return false; }
      return true;
    },
  });
}

export function namedProfile(ws, name) {
  // The workspace's own environments win: a workspace can carry several and switch.
  if (ws) {
    const own = workspaceProfileDir(ws, name);
    if (fs.existsSync(path.join(own, 'gojo.json'))) return { dir: own, info: { kind: 'workspace', commit: null } };
  }
  const bundled = bundledProfileDir(name);
  if (fs.existsSync(path.join(bundled, 'gojo.json'))) return { dir: bundled, info: { kind: 'bundled', commit: null } };
  const home = homeProfileDir(name);
  if (fs.existsSync(path.join(home, 'gojo.json'))) return { dir: home, info: { kind: 'home', commit: null } };
  return null;
}

/** A declaration that names a Git repository, not one of the local sources. */
export const isGitProfile = (declaration) =>
  Boolean(declaration) && !['auto', 'bundled', 'home', 'workspace'].includes(declaration.source);

/**
 * The folder of a Git profile inside its repository, '' for the top level.
 * One repository can hold several profiles, one per folder.
 */
export function gitProfilePath(declaration) {
  const value = declaration?.path;
  if (value === undefined || value === '') return '';
  const rel = typeof value === 'string' ? path.posix.normalize(value.replace(/\/+$/, '')) : value;
  if (!containedRelative(value.replace?.(/\/+$/, '')) || !containedRelative(rel) || rel.split('/').some((part) => part.toLowerCase() === '.git')) {
    fail(`profile ${declaration.name}: path ${JSON.stringify(value)} must be a folder inside the repository`);
  }
  return rel === '.' ? '' : rel;
}

/**
 * Where one version of a Git profile is cached. The folder is part of the
 * key: two profiles from the same commit are different content.
 */
export function gitProfileCacheDir(commit, folder = '') {
  const suffix = folder ? `-${crypto.createHash('sha256').update(folder).digest('hex').slice(0, 12)}` : '';
  return path.join(gojoConfigHome(), 'cache', 'profiles', `${commit}${suffix}`);
}

/** The commit domain.lock.json pins for this Git profile declaration, or null when the lock is about another one. */
export function lockedProfileCommit(ws, declaration) {
  const locked = readDomainLock(ws, false)?.profile;
  return locked?.name === declaration.name && locked.source === 'git' && locked.ref === (declaration.ref || 'HEAD') &&
    (locked.path || '') === gitProfilePath(declaration) ? locked.commit : null;
}

/** The locked version of a Git profile when it is already on this machine ({ dir, commit }), else null. Never uses the network. */
export function cachedGitProfile(ws, declaration) {
  const commit = lockedProfileCommit(ws, declaration);
  if (!COMMIT_RE.test(String(commit || ''))) return null;
  const dir = gitProfileCacheDir(commit, gitProfilePath(declaration));
  return fs.existsSync(path.join(dir, 'gojo.json')) ? { dir, commit } : null;
}

/** The folder to copy from a checkout of the profile's repository. */
function gitProfileFolder(stage, name, folder) {
  const dir = path.join(stage, folder);
  const inside = fs.existsSync(dir) && isWithin(fs.realpathSync(stage), fs.realpathSync(dir));
  if (inside && fs.existsSync(path.join(dir, 'gojo.json'))) return dir;
  if (folder) return fail(`Git profile ${name} has no gojo.json in the folder ${folder} of its repository`);
  const found = fs.readdirSync(stage).filter((entry) => fs.existsSync(path.join(stage, entry, 'gojo.json'))).sort();
  return fail(`Git profile ${name} has no gojo.json at its repository root` +
    (found.length ? `; set "path" in domain.json profile to one of its folders: ${found.join(', ')}` : ''));
}

/** Resolve a Git profile: at the locked commit, or with `ignoreLock` at the newest commit of its ref. */
export function gitProfile(ws, declaration, { ignoreLock = refreshProfileSources } = {}) {
  const name = declaration.name;
  const folder = gitProfilePath(declaration);
  const repository = assertGitSource(declaration.source, `profile ${name}`);
  const ref = declaration.ref || 'HEAD';
  const refProblem = gitRefProblem(ref);
  if (refProblem) fail(`profile ${name}: ref ${refProblem}`);
  const pinned = ignoreLock ? null : lockedProfileCommit(ws, declaration);
  const locked = pinned === null ? null : assertCommit(pinned, 'domain.lock.json profile.commit');
  const info = (commit) => ({ kind: 'git', commit, ref, ...(folder ? { path: folder } : {}) });
  const sourceKey = `${repository}#${ref}`;
  const slug = `${name}-${crypto.createHash('sha256').update(sourceKey).digest('hex').slice(0, 12)}`;
  const stage = path.join(stateDir(), 'profile-sources', slug);

  if (locked) {
    const cache = gitProfileCacheDir(locked, folder);
    if (fs.existsSync(path.join(cache, 'gojo.json'))) return { dir: cache, info: info(locked) };
    if (!fs.existsSync(path.join(stage, '.git'))) {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(stage), { recursive: true });
      const clone = spawnSync('git', ['clone', '--no-checkout', '--', repository, stage], { encoding: 'utf8' });
      if (clone.status !== 0) fail(`could not clone profile ${name}: ${maskTextUrls((clone.stderr || '').trim().slice(-400))}`);
    }
    if (spawnSync('git', ['-C', stage, 'cat-file', '-e', `${locked}^{commit}`], { encoding: 'utf8' }).status !== 0) {
      const fetch = spawnSync('git', ['-C', stage, 'fetch', '--depth', '1', '--', 'origin', locked], { encoding: 'utf8' });
      if (fetch.status !== 0) fail(`locked profile commit ${locked} is unavailable: ${(fetch.stderr || '').trim().slice(-400)}`);
    }
    const checkout = spawnSync('git', ['-C', stage, 'checkout', '--detach', locked], { encoding: 'utf8' });
    if (checkout.status !== 0) fail(`could not check out locked profile ${name}: ${(checkout.stderr || '').trim().slice(-400)}`);
  } else if (fs.existsSync(path.join(stage, '.git'))) {
    const fetch = spawnSync('git', ['-C', stage, 'fetch', '--depth', '1', '--', 'origin', ref], { encoding: 'utf8' });
    if (fetch.status !== 0) fail(`could not fetch profile ${name}: ${(fetch.stderr || '').trim().slice(-400)}`);
    const reset = spawnSync('git', ['-C', stage, 'reset', '--hard', 'FETCH_HEAD'], { encoding: 'utf8' });
    if (reset.status !== 0) fail(`could not update profile ${name}: ${(reset.stderr || '').trim().slice(-400)}`);
  } else {
    fs.mkdirSync(path.dirname(stage), { recursive: true });
    const args = ['clone', '--depth', '1'];
    if (declaration.ref) args.push('--branch', ref);
    args.push('--', repository, stage);
    const clone = spawnSync('git', args, { encoding: 'utf8' });
    if (clone.status !== 0) fail(`could not clone profile ${name}: ${maskTextUrls((clone.stderr || '').trim().slice(-400))}`);
  }

  const commit = assertCommit(repositoryHead(stage), `profile ${name} HEAD`);
  const from = gitProfileFolder(stage, name, folder);
  const cache = gitProfileCacheDir(commit, folder);
  if (!fs.existsSync(path.join(cache, 'gojo.json'))) {
    fs.rmSync(cache, { recursive: true, force: true });
    copyProfileContents(from, cache);
  }
  return { dir: cache, info: info(commit) };
}

export function resolveProfile(ws = workspaceDir()) {
  const key = path.resolve(ws);
  const cached = resolvedProfiles.get(key);
  if (cached && cached.refresh === refreshProfileSources) return cached;
  const declaration = profileDeclaration(ws) || { name: activeProfileName(ws), source: 'auto' };
  // The name becomes a directory under several roots; never a path.
  if (!simpleName(declaration.name)) fail(`profile name ${JSON.stringify(declaration.name)} must be a simple name`);
  let resolved;
  if (declaration.source === 'auto') {
    resolved = namedProfile(ws, declaration.name) ||
      fail(`unknown gojo profile '${declaration.name}'; create it with 'gojo profile create ${declaration.name}' or install it under ${homeProfileDir(declaration.name)}`);
  } else if (declaration.source === 'bundled') {
    const dir = bundledProfileDir(declaration.name);
    if (!fs.existsSync(path.join(dir, 'gojo.json'))) fail(`unknown bundled profile '${declaration.name}'`);
    resolved = { dir, info: { kind: 'bundled', commit: null } };
  } else if (declaration.source === 'home') {
    const dir = homeProfileDir(declaration.name);
    if (!fs.existsSync(path.join(dir, 'gojo.json'))) fail(`home profile '${declaration.name}' is missing at ${dir}`);
    resolved = { dir, info: { kind: 'home', commit: null } };
  } else if (declaration.source === 'workspace') {
    const dir = safeDomainPath(ws, declaration.path || '.gojo/profile', 'profile.path');
    if (!fs.existsSync(path.join(dir, 'gojo.json'))) fail(`workspace profile '${declaration.name}' is missing at ${dir}`);
    resolved = { dir, info: { kind: 'workspace', commit: null } };
  } else {
    resolved = gitProfile(ws, declaration);
  }
  const problems = profilePackageProblems(resolved.dir);
  if (problems.length) fail(`invalid profile at ${resolved.dir}:\n  - ${problems.join('\n  - ')}`);
  const result = { ...resolved, refresh: refreshProfileSources };
  resolvedProfiles.set(key, result);
  return result;
}

export const activeProfileDir = (ws = workspaceDir()) => resolveProfile(ws).dir;

export const activeProfileInfo = (ws = workspaceDir()) => resolveProfile(ws).info;

export const profileAsset = (rel, ws = workspaceDir()) => path.join(activeProfileDir(ws), rel);

export function deepMerge(base, override) {
  if (Array.isArray(override)) return override;
  if (!override || typeof override !== 'object') return override === undefined ? base : override;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(override)) out[k] = deepMerge(out[k], v);
  return out;
}

export function profilePackageProblems(dir) {
  const problems = [];
  const file = path.join(dir, 'gojo.json');
  if (!fs.existsSync(file)) return [`missing ${file}`];
  const manifest = readJson(file, null);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return ['gojo.json must contain a JSON object'];
  if (manifest.schemaVersion !== 1) problems.push('gojo.json schemaVersion must be 1');
  if (!/^[A-Za-z0-9._-]+$/.test(manifest.name || '')) problems.push('gojo.json name must be a simple name');
  if (manifest.version !== undefined && (typeof manifest.version !== 'string' || !manifest.version.trim())) problems.push('version must be a non-empty string');
  if (manifest.checks !== undefined) {
    if (!Array.isArray(manifest.checks)) problems.push('checks must be an array');
    else manifest.checks.forEach((c, i) => {
      if (!c || typeof c.name !== 'string' || !Array.isArray(c.command) || !c.command.length || !c.command.every((x) => typeof x === 'string')) {
        problems.push(`checks[${i}] needs a name and a non-empty command array`);
      }
    });
  }
  problems.push(...toolsProblems(manifest.tools));
  problems.push(...organizationManifestProblems(manifest));
  if (manifest.sync !== undefined) {
    if (!manifest.sync || typeof manifest.sync !== 'object' || Array.isArray(manifest.sync)) problems.push('sync must be an object');
    else for (const [key, value] of Object.entries(manifest.sync)) {
      if (!['plugins', 'mcp'].includes(key)) problems.push(`unsupported sync setting '${key}'`);
      else if (typeof value !== 'boolean') problems.push(`sync.${key} must be boolean`);
    }
  }
  const plugins = path.join(dir, 'plugins.json');
  if (fs.existsSync(plugins)) {
    const doc = readJson(plugins, null);
    if (!doc || !Array.isArray(doc.plugins)) problems.push('plugins.json must contain a plugins array');
  }
  problems.push(...bundleSourceProblems(manifest.bundleSources, 'gojo.json bundleSources'));
  const catalog = path.join(dir, 'mcp-catalog.json');
  if (fs.existsSync(catalog) && !readJson(catalog, null)) problems.push('mcp-catalog.json must contain a JSON object');
  if (fs.existsSync(path.join(dir, 'mcp', '.env'))) problems.push('mcp/.env is runtime credential state and must not be packaged');
  return problems;
}

export const profileFeature = (ws, key) =>
  Boolean(readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}).features?.[key]);
