// The gojo home: the directory new and cloned workspaces live in by default, at
// <gojo home>/<organization>/<workspace>. Workspaces from before 0.42.0 are
// directly in it, at <gojo home>/<workspace>, and stay there.
// Resolution: GOJO_WORKSPACE_HOME, else `defaultGojoHome` in
// ~/.gojo/settings.json (gojo setup records ~/gojo there; change it with
// `gojo settings set defaultGojoHome <dir>`), else ~/gojo.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ORGANIZATION_ARTIFACTS } from '../domain/organization-manifest.mjs';
import { artifactsCloneAt } from '../workspace-owner.mjs';
import { looksLikeWorkspace, workspaceEntries } from '../workspaces.mjs';
import { cfg, DEFAULT_WORKSPACE_NAME, posixPath } from './env.mjs';
import { isWithin, onDiskSpelling, realpathLoose } from './paths.mjs';
import { readGojoSettings } from './settings.mjs';

/** ~/gojo, the built-in default of the gojo home. */
export const builtInGojoHome = () => path.join(os.homedir(), DEFAULT_WORKSPACE_NAME);

export const workspaceHome = () =>
  posixPath(cfg('GOJO_WORKSPACE_HOME', '') || readGojoSettings().defaultGojoHome || builtInGojoHome());

/** Where gojo clone keeps a workspace until its files name the organization. Holds one private folder per run. */
export const incomingRoot = () => path.join(workspaceHome(), '.incoming');

/**
 * The organization folders on this machine, as { name, dir } with the real path.
 * The rule: a folder directly in the gojo home that is not a workspace itself
 * (no domain.json, not registered) and that holds a workspace or an
 * organization's artifacts clone. An empty folder is not one yet, so a project
 * folder somebody made in the gojo home can still become a workspace.
 */
export function organizationFolders(entries = workspaceEntries(readGojoSettings())) {
  const home = workspaceHome();
  const visible = (dir) => { try { return fs.readdirSync(dir).filter((name) => !name.startsWith('.')); } catch { return []; } };
  const registered = new Set(entries.map((entry) => realpathLoose(entry.path)));
  const isWorkspace = (dir) => registered.has(realpathLoose(dir)) || looksLikeWorkspace(dir);
  return visible(home).map((name) => ({ name, dir: realpathLoose(path.join(home, name)) }))
    .filter(({ dir }) => !fs.existsSync(path.join(dir, 'domain.json')) && !isWorkspace(dir)
      && (artifactsCloneAt(path.join(dir, ORGANIZATION_ARTIFACTS)) || visible(dir).some((name) => isWorkspace(path.join(dir, name)))));
}

/** Why no workspace may be at `dir`: it is an organization folder, a name reserved in one, or a clone in progress. Null when it may. */
export function reservedPlaceProblem(dir, entries) {
  const real = realpathLoose(onDiskSpelling(dir));
  if (isWithin(realpathLoose(incomingRoot()), real)) return `is inside ${incomingRoot()}, where gojo clone keeps unfinished clones`;
  for (const organization of organizationFolders(entries)) {
    if (!isWithin(organization.dir, real)) continue;
    const [first] = path.relative(organization.dir, real).split(path.sep);
    if (!first) return `is the folder of the organization '${organization.name}', which holds workspaces and is not one itself`;
    if (first.startsWith('.') || first.toLowerCase() === ORGANIZATION_ARTIFACTS) {
      return `uses '${first}', a name gojo reserves in the folder of the organization '${organization.name}'`;
    }
  }
  return null;
}

export const defaultWorkspaceDir = () => {
  const home = workspaceHome();
  const nested = path.join(home, DEFAULT_WORKSPACE_NAME);
  // Keep pre-registry installations at ~/gojo working until they are moved or
  // explicitly registered at another path.
  if (fs.existsSync(path.join(home, 'domain.json')) && !fs.existsSync(path.join(nested, 'domain.json'))) return home;
  // An organization may be named gojo too: its folder is never the workspace.
  return reservedPlaceProblem(nested) ? path.join(nested, DEFAULT_WORKSPACE_NAME) : nested;
};
