// Machine settings (~/.gojo/settings.json): the workspace registry, the
// default workspace and environment, and the machine-local username.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, invocation } from '../cli/output.mjs';
import { normalizeUsername } from '../identity.mjs';
import { migrationSettingsProblems } from '../trust.mjs';
import { validateWorkspaceRegistry } from '../workspaces.mjs';
import { cfg } from './env.mjs';
import { withFileLock, writeJson } from './files.mjs';

/**
 * Locked read-modify-write of ~/.gojo/settings.json: `mutate` receives the
 * current (validated) settings and returns the next object, written atomically.
 */
export function updateGojoSettings(mutate) {
  fs.mkdirSync(gojoConfigHome(), { recursive: true });
  return withFileLock(gojoSettingsFile(), () => {
    const next = mutate(readGojoSettings());
    writeJson(gojoSettingsFile(), next, false);
    invocation.resolvedWorkspace = null; // the registry changed; resolve again on next use
    return next;
  });
}

export const gojoConfigHome = () => cfg('GOJO_CONFIG_HOME', path.join(os.homedir(), '.gojo'));

export const gojoSettingsFile = () => path.join(gojoConfigHome(), 'settings.json');

export function readGojoSettings() {
  const file = gojoSettingsFile();
  if (!fs.existsSync(file)) return {};
  let settings;
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`${file} is invalid JSON: ${e.message}`); }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) fail(`${file} must contain a JSON object`);
  for (const key of Object.keys(settings)) if (!['defaultProfile', 'defaultGojoHome', 'workspace', 'workspaces', 'username', 'trustMigrated', 'trustMigrationPending'].includes(key)) fail(`${file}: unsupported setting '${key}'`);
  for (const problem of migrationSettingsProblems(settings)) fail(`${file}: ${problem}`);
  try { validateWorkspaceRegistry(settings.workspaces); }
  catch (e) { fail(`${file}: ${e.message}`); }
  if (settings.workspace !== undefined && (typeof settings.workspace !== 'string' || !path.isAbsolute(settings.workspace))) {
    fail(`${file}: workspace must be an absolute path`);
  }
  if (settings.defaultGojoHome !== undefined && (typeof settings.defaultGojoHome !== 'string' || !path.isAbsolute(settings.defaultGojoHome))) {
    fail(`${file}: defaultGojoHome must be an absolute path`);
  }
  if (settings.defaultProfile !== undefined && !/^[A-Za-z0-9._-]+$/.test(settings.defaultProfile)) {
    fail(`${file}: defaultProfile must be a simple profile name`);
  }
  if (settings.username !== undefined) {
    if (typeof settings.username !== 'string') fail(`${file}: username must be a string`);
    try { normalizeUsername(settings.username); } catch (e) { fail(`${file}: ${e.message}`); }
  }
  return settings;
}

// Identity is machine-local. The username names the `<user>/<os>` branch inside
// every workspace, so it lives in ~/.gojo/settings.json and never in a shared
// domain.json. An empty value means "use the OS account".
export function settingsUsername() {
  return readGojoSettings().username || '';
}

export function usernameOverride(opts = {}) {
  return opts.user ? normalizeUsername(opts.user) : settingsUsername();
}

export function rememberUsername(value) {
  const username = normalizeUsername(value);
  if (readGojoSettings().username !== username) updateGojoSettings((settings) => ({ ...settings, username }));
  return username;
}

export function usernameSource(opts = {}) {
  if (opts.user) return 'command line (--user)';
  if (settingsUsername()) return `${gojoSettingsFile()} (username)`;
  return 'detected from the operating system (gojo settings set username to change it)';
}
