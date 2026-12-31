import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { safeDomainPath } from '../core/paths.mjs';
import { lockTreeHash, notClonedMessage, repositoryDestinationMissing, repositoryOriginProblem } from './repositories.mjs';
import { DOMAIN_LOCK_SCHEMA_FILE, jsonSha256, LOCK_FORMAT, rawDomain, warnLockEngine } from './store.mjs';
import { activeProfileDir, activeProfileInfo, activeProfileName } from './profiles.mjs';
import { fail } from '../cli/output.mjs';
import { readJson } from '../core/files.mjs';
import { pluginConfig } from './plugin-config.mjs';
import { repositoryDirty } from '../core/git.mjs';
import { contentCommit, localHeadProblem } from '../gojo-branch.mjs';
import { declaredRepositories } from './load.mjs';
import { isFollowed } from '../repo-follow.mjs';
import { VERSION } from '../core/env.mjs';
export function domainAssetLocks(ws, domain) {
  const assets = (domain.skills || []).filter((item) => item.source === 'local').map((item) => ({
    path: item.path,
    target: item.target || 'skills',
  }));
  assets.push({ path: domain.context.source, target: 'context' });
  return assets.map((item) => {
    const source = safeDomainPath(ws, item.path, `${item.target} asset path`);
    return {
      ...item,
      // Git does not preserve empty directories; a missing declared source is
      // equivalent to an empty one until sync creates the layout.
      sha256: fs.existsSync(source) ? lockTreeHash(source) : crypto.createHash('sha256').digest('hex'),
    };
  }).sort((a, b) => `${a.path}\0${a.target}`.localeCompare(`${b.path}\0${b.target}`));
}

export function lockIdentityProblems(ws, domain, lock) {
  const problems = [];
  const domainHash = jsonSha256(rawDomain(ws));
  if (lock.domainSha256 !== domainHash) problems.push('domain.json changed (run gojo sync --update-lock)');
  // The engine is not content-pinned: a different gojo version only warns.
  // Reproducibility rests on the content hashes below and the repository commits.
  warnLockEngine(lock);
  const profileHash = lockTreeHash(activeProfileDir(ws));
  if (lock.profile?.name !== activeProfileName(ws) || lock.profile?.source !== activeProfileInfo(ws).kind ||
    lock.profile?.commit !== activeProfileInfo(ws).commit || lock.profile?.ref !== (activeProfileInfo(ws).ref || null) ||
    (lock.profile?.path || '') !== (activeProfileInfo(ws).path || '') ||
    lock.profile?.assetsSha256 !== profileHash) {
    const onlyFiles = lock.profile?.name === activeProfileName(ws) && lock.profile?.commit === activeProfileInfo(ws).commit;
    problems.push(`profile assets changed${onlyFiles ? ` in ${activeProfileDir(ws)} (untracked, non-ignored files there count too)` : ''} (run gojo sync --update-lock)`);
  }
  // The shared context folder is recorded but not compared: it is documentation the
  // team changes in every docs pull request, and nothing that runs depends on it.
  const pinned = (assets) => assets.filter((item) => item?.target !== 'context');
  const lockedAssets = pinned(lock.assets || []);
  const actualAssets = pinned(domainAssetLocks(ws, domain));
  if (JSON.stringify(lockedAssets) !== JSON.stringify(actualAssets)) {
    // Name what changed: the hash covers untracked, non-ignored files too, so a
    // folder nobody edited in Git can still be the cause.
    const key = (item) => `${item.path}\0${item.target}`;
    const locked = new Map(lockedAssets.map((item) => [key(item), item.sha256]));
    const current = new Map(actualAssets.map((item) => [key(item), item.sha256]));
    const changed = [...new Set([...locked.keys(), ...current.keys()])]
      .filter((k) => locked.get(k) !== current.get(k)).map((k) => k.split('\0')[0]);
    problems.push(`local skill, hook or Claude sources changed${changed.length ? `: ${changed.join(', ')} (untracked, non-ignored files there count too)` : ''} (run gojo sync --update-lock)`);
  }
  return problems;
}

export function packageVersion(spec) {
  if (typeof spec !== 'string') return null;
  const index = spec.lastIndexOf('#');
  return index > 0 && index < spec.length - 1 ? spec.slice(index + 1) : null;
}

export function validatePackagePins(ws, domain) {
  for (const item of domain.skills || []) {
    if (item.source === 'apm' && !packageVersion(item.package)) {
      fail(`APM package '${item.package}' must include an immutable #version before a lock can be written`);
    }
  }
  const profile = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
  if (profile.sync?.plugins) {
    for (const plugin of pluginConfig().plugins || []) {
      if (plugin.kind === 'apm' && !packageVersion(plugin.package)) {
        fail(`profile APM package '${plugin.package}' must include an immutable #version before a lock can be written`);
      }
    }
  }
}

export function packageLocks(ws, domain, previous, resolutions, { allowPending = false } = {}) {
  const result = [];
  for (const item of domain.skills || []) {
    if (item.source !== 'apm') continue;
    result.push({ name: `domain:${item.package}`, source: 'apm', package: item.package, version: packageVersion(item.package) });
  }
  const profile = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
  if (profile.sync?.plugins) {
    for (const plugin of pluginConfig().plugins || []) {
      const name = `profile:${plugin.name}`;
      if (plugin.kind === 'apm') {
        result.push({ name, source: 'apm', package: plugin.package, version: packageVersion(plugin.package) });
        continue;
      }
      if (plugin.kind !== 'git-subdir') fail(`unsupported profile plugin kind '${plugin.kind}'`);
      const resolved = resolutions[name] || (previous?.packages || []).find((item) =>
        item.name === name && item.source === 'git' && item.repository === plugin.repo &&
        item.ref === plugin.ref && item.path === (plugin.path || '') && item.commit);
      if (!resolved?.commit) {
        if (allowPending) {
          result.push({
            name, source: 'git', repository: plugin.repo, ref: plugin.ref,
            path: plugin.path || '', pending: true,
          });
          continue;
        }
        fail(`cannot lock ${plugin.name} without a resolved Git commit; run without --no-plugins first`);
      }
      result.push({
        name, source: 'git', repository: plugin.repo, ref: plugin.ref,
        path: plugin.path || '', commit: resolved.commit,
      });
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

export function repositoryLock(ws, repo) {
  const dest = safeDomainPath(ws, repo.path, 'repository path');
  const commit = contentCommit(dest);
  const local = localHeadProblem(dest);
  if (local) fail(`cannot lock ${repo.path}: ${local}`);
  if (!commit) fail(`could not resolve repository HEAD in ${dest}`);
  return { commit, requestedRef: repo.ref || null };
}

export function assertLockableRepositories(ws, domain, allowMissing = true, { adopted = new Set() } = {}) {
  for (const repo of declaredRepositories(domain)) {
    const dest = safeDomainPath(ws, repo.path, 'repository path');
    if (repositoryDestinationMissing(dest)) {
      if (!allowMissing) fail(`locked repository is missing: ${repo.path}`);
      continue;
    }
    if (!fs.existsSync(path.join(dest, '.git'))) fail(repo.path === domain.wiki?.path ? notClonedMessage('wiki', repo.path) : `cannot lock ${repo.path}: not a Git repository`);
    const origin = repositoryOriginProblem(ws, repo, dest);
    // A lock records what this clone contains, so it must be the declared repository.
    if (origin && !origin.missing) fail(`cannot lock ${repo.path}: ${origin.text}`);
    // On a local gojo branch the lock records the reference commit under it, never the local one.
    const local = localHeadProblem(dest);
    if (local) fail(`cannot lock ${repo.path}: ${local}`);
    // Files adopted from the local folder are uncommitted by design; the lock records HEAD.
    if (!adopted.has(repo.path) && repositoryDirty(dest)) fail(`cannot lock ${repo.path}: commit, stash, or remove its uncommitted changes first`);
  }
}

/**
 * What differs between the declared repositories and the lock. A repository
 * the workspace follows (repositories.follow origin) is allowed to be ahead of
 * its locked commit; `strict` (sync --frozen) never allows it.
 */
export function lockedRepositoryProblems(ws, domain, lock, allowMissing = false, { strict = false } = {}) {
  const problems = [];
  const entries = lock?.repositories || {};
  for (const repo of declaredRepositories(domain)) {
    const entry = entries[repo.path];
    if (!entry?.commit) { problems.push(`${repo.path}: no locked commit`); continue; }
    const dest = safeDomainPath(ws, repo.path, 'repository path');
    if (repositoryDestinationMissing(dest)) {
      if (!allowMissing) problems.push(`${repo.path}: repository is missing`);
      continue;
    }
    if (!fs.existsSync(path.join(dest, '.git'))) {
      problems.push(`${repo.path}: ${repo.path === domain.wiki?.path ? notClonedMessage('wiki', repo.path) : 'exists but is not a Git repository'}`);
      continue;
    }
    if (contentCommit(dest) !== entry.commit && (strict || !isFollowed(domain, repo.path))) problems.push(`${repo.path}: HEAD differs from domain.lock.json`);
    const local = localHeadProblem(dest);
    if (local) problems.push(`${repo.path}: ${local}`);
    if (repositoryDirty(dest)) problems.push(`${repo.path}: uncommitted changes`);
    // A clean HEAD from another repository is still the wrong content: fail
    // closed so --frozen cannot bless a clone whose origin was repointed.
    const origin = repositoryOriginProblem(ws, repo, dest);
    if (origin && !origin.missing) problems.push(`${repo.path}: ${origin.text}`);
  }
  for (const key of Object.keys(entries)) {
    if (!declaredRepositories(domain).some((repo) => repo.path === key)) problems.push(`${key}: stale lock entry not declared by domain.json`);
  }
  return problems;
}

export function buildDomainLock(ws, domain, previous, resolutions, { allowPendingPlugins = false } = {}) {
  const repositories = {};
  for (const repo of declaredRepositories(domain)) {
    repositories[repo.path] = repositoryLock(ws, repo);
  }
  const raw = rawDomain(ws);
  const runtime = { target: raw.runtime?.target || 'host' };
  if (raw.runtime?.image) runtime.image = raw.runtime.image;
  return {
    $schema: `./${DOMAIN_LOCK_SCHEMA_FILE}`,
    schemaVersion: 1,
    lockFormat: LOCK_FORMAT,
    domainSha256: jsonSha256(raw),
    engine: { version: VERSION },
    profile: {
      name: activeProfileName(ws),
      source: activeProfileInfo(ws).kind,
      ref: activeProfileInfo(ws).ref || null,
      // Only for a Git profile kept in a folder, so every other lock stays as it was.
      ...(activeProfileInfo(ws).path ? { path: activeProfileInfo(ws).path } : {}),
      commit: activeProfileInfo(ws).commit,
      assetsSha256: lockTreeHash(activeProfileDir(ws)),
    },
    repositories,
    assets: domainAssetLocks(ws, domain),
    packages: packageLocks(ws, domain, previous, resolutions, { allowPending: allowPendingPlugins }),
    runtime,
  };
}
