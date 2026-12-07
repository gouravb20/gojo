import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { namedProfile, workspaceProfilesRoot } from '../domain/profiles.mjs';
import { HERE } from '../core/env.mjs';
import { gojoConfigHome } from '../core/settings.mjs';
import { domainFile } from '../domain/store.mjs';
import { readJsonStrict, withFileLock, writeJson } from '../core/files.mjs';
import { fail } from '../cli/output.mjs';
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
