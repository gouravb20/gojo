import { namedProfile } from './profiles.mjs';
import { warnWorkspaceOverride, workspaceDir } from '../core/workspace.mjs';
import { fail, note } from '../cli/output.mjs';
import { gojoSettingsFile, updateGojoSettings } from '../core/settings.mjs';
import { rawDomain } from './store.mjs';
import { registerWorkspace } from '../workspaces.mjs';
import { refreshArtifactsMap } from '../mcp/artifacts.mjs';
import { posixPath } from '../core/env.mjs';
export function setDefaultProfile(name) {
  if (!namedProfile(workspaceDir(), name)) fail(`unknown bundled/home profile '${name}'`);
  updateGojoSettings((settings) => ({ ...settings, defaultProfile: name }));
}

export function rememberWorkspace(dir, { name, teamName, activate = true } = {}) {
  try {
    const domain = rawDomain(dir);
    const settings = updateGojoSettings((current) => registerWorkspace(current, {
      name, directory: posixPath(dir), teamName: teamName || domain?.teamName,
    }, { activate }));
    refreshArtifactsMap();
    return settings;
  } catch (e) { fail(e.message); }
}

export function setDefaultWorkspace(dir, options = {}) {
  const settings = rememberWorkspace(dir, options);
  note(`workspace=${settings.workspace} (${gojoSettingsFile()})`);
  warnWorkspaceOverride(dir);
}
