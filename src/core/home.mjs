// The gojo home: the directory new and cloned workspaces live in by default.
// Resolution: GOJO_WORKSPACE_HOME, else `defaultGojoHome` in
// ~/.gojo/settings.json (gojo setup records ~/gojo there; change it with
// `gojo settings set defaultGojoHome <dir>`), else ~/gojo.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cfg, DEFAULT_WORKSPACE_NAME, posixPath } from './env.mjs';
import { readGojoSettings } from './settings.mjs';

/** ~/gojo, the built-in default of the gojo home. */
export const builtInGojoHome = () => path.join(os.homedir(), DEFAULT_WORKSPACE_NAME);

export const workspaceHome = () =>
  posixPath(cfg('GOJO_WORKSPACE_HOME', '') || readGojoSettings().defaultGojoHome || builtInGojoHome());

export const defaultWorkspaceDir = () => {
  const home = workspaceHome();
  const nested = path.join(home, DEFAULT_WORKSPACE_NAME);
  // Keep pre-registry installations at ~/gojo working until they are moved or
  // explicitly registered at another path. New installations use ~/gojo/gojo.
  if (fs.existsSync(path.join(home, 'domain.json')) && !fs.existsSync(path.join(nested, 'domain.json'))) return home;
  return nested;
};
