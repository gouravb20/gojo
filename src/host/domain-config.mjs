import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { gitProfile, gitProfilePath, namedProfile, profilePackageProblems, workspaceProfilesRoot } from '../domain/profiles.mjs';
import { HERE } from '../core/env.mjs';
import { gojoConfigHome } from '../core/settings.mjs';
import { domainFile } from '../domain/store.mjs';
import { readJsonStrict, withFileLock, writeJson } from '../core/files.mjs';
import { fail } from '../cli/output.mjs';
import { simpleName } from '../core/paths.mjs';
export function profileRows(ws = workspaceDir()) {
  const rows = [];
  for (const [kind, root] of [['workspace', workspaceProfilesRoot(ws)], ['bundled', path.join(HERE, 'profiles')], ['home', path.join(gojoConfigHome(), 'profiles')]]) {
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root).sort()) {
      const dir = path.join(root, name);
      if (fs.existsSync(path.join(dir, 'gojo.json'))) rows.push({ name, kind, dir });
    }
  }
  return rows;
}

/**
 * Locked read-modify-write of a workspace domain.json. `mutate` receives the
 * file as parsed under the lock and returns the next object, or null to leave
 * the file untouched; the effective domain is returned either way. Never write
 * a domain object that was read before the lock was taken.
 */
export function updateDomain(ws, mutate, { backup = false } = {}) {
  const file = domainFile(ws);
  return withFileLock(file, () => {
    const domain = readJsonStrict(file, null);
    if (!domain) fail(`${file} is missing; create the workspace first`);
    const next = mutate(domain);
    if (!next) return domain;
    writeJson(file, next, backup);
    return next;
  });
}

export function selectDomainProfile(ws, name) {
  if (!namedProfile(ws, name)) fail(`unknown profile '${name}' (not in ${workspaceProfilesRoot(ws)}, bundled or home)`);
  let same = false;
  updateDomain(ws, (domain) => {
    same = domain.profile === name;
    if (same) return null;
    domain.profile = name;
    return domain;
  });
  return !same;
}

/**
 * Point the workspace at a profile kept in a Git repository, in `folder` when
 * the repository holds several. The profile is fetched and checked first, so a
 * wrong address or folder never reaches domain.json.
 */
export function selectGitProfile(ws, name, { source, folder, ref }) {
  if (!simpleName(name)) fail(`profile name ${JSON.stringify(name)} must be a simple name`);
  if (['auto', 'bundled', 'home', 'workspace'].includes(source)) fail('--source must be a Git repository address');
  const rel = gitProfilePath({ name, path: folder });
  const declaration = { name, source, ...(rel ? { path: rel } : {}), ...(ref ? { ref } : {}) };
  // The lock may still pin another repository under the same name, ref and folder.
  const resolved = gitProfile(ws, declaration, { ignoreLock: true });
  const problems = profilePackageProblems(resolved.dir);
  if (problems.length) fail(`profile ${name} is invalid: ${problems.join('; ')}`);
  updateDomain(ws, (domain) => ({ ...domain, profile: declaration }));
  return resolved.info;
}
