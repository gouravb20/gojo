import path from 'node:path';
import { UserError } from './errors.mjs';

const SIMPLE_NAME = /^[A-Za-z0-9._-]+$/;
const samePath = (a, b) => {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};
const validName = (name) => SIMPLE_NAME.test(name) && !name.startsWith('.');

export function validateWorkspaceRegistry(value) {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new UserError('workspaces must be an array');
  const names = new Set();
  const paths = [];
  for (const [index, entry] of value.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new UserError(`workspaces[${index}] must be an object`);
    for (const key of Object.keys(entry)) {
      if (!['name', 'path', 'teamName'].includes(key)) throw new UserError(`workspaces[${index}]: unsupported field '${key}'`);
    }
    if (typeof entry.name !== 'string' || !validName(entry.name)) throw new UserError(`workspaces[${index}].name must be one simple path segment`);
    if (typeof entry.path !== 'string' || !path.isAbsolute(entry.path)) throw new UserError(`workspaces[${index}].path must be an absolute path`);
    if (entry.teamName !== undefined && (typeof entry.teamName !== 'string' || !validName(entry.teamName))) {
      throw new UserError(`workspaces[${index}].teamName must be a safe branch segment`);
    }
    if (names.has(entry.name)) throw new UserError(`duplicate workspace name '${entry.name}'`);
    if (paths.some((p) => samePath(p, entry.path))) throw new UserError(`duplicate workspace path '${entry.path}'`);
    names.add(entry.name);
    paths.push(entry.path);
  }
}

// Older settings contain only `workspace`. Present that path as a registry row
// without rewriting the file until the user changes the registry.
export function workspaceEntries(settings) {
  const entries = (settings.workspaces || []).map((entry) => ({ ...entry }));
  if (settings.workspace && !entries.some((entry) => samePath(entry.path, settings.workspace))) {
    let name = path.basename(settings.workspace);
    let suffix = 2;
    while (entries.some((entry) => entry.name === name)) name = `${path.basename(settings.workspace)}-${suffix++}`;
    entries.unshift({ name, path: settings.workspace });
  }
  return entries;
}

export function findWorkspace(settings, selector) {
  const entries = workspaceEntries(settings);
  const byName = entries.find((entry) => entry.name === selector);
  if (byName) return byName;
  if (typeof selector === 'string' && selector) {
    const resolved = path.resolve(selector);
    return entries.find((entry) => samePath(entry.path, resolved));
  }
  return undefined;
}

export function registerWorkspace(settings, { name, directory, teamName }, { activate = true } = {}) {
  const resolved = path.resolve(directory);
  name ||= path.basename(resolved);
  if (!validName(name)) throw new UserError('workspace name must be one simple path segment');
  if (teamName && !validName(teamName)) throw new UserError('teamName must be a safe branch segment');
  const entries = workspaceEntries(settings);
  const byPath = entries.findIndex((entry) => samePath(entry.path, resolved));
  const byName = entries.findIndex((entry) => entry.name === name);
  if (byName >= 0 && byName !== byPath) throw new UserError(`workspace name '${name}' already points to ${entries[byName].path}`);
  const previous = byPath >= 0 ? entries[byPath] : {};
  const entry = { name, path: resolved };
  const team = teamName || previous.teamName;
  if (team) entry.teamName = team;
  if (byPath >= 0) entries[byPath] = entry;
  else entries.push(entry);
  const next = { ...settings, workspaces: entries };
  if (activate) next.workspace = resolved;
  return next;
}

export function activateWorkspace(settings, selector) {
  const entry = findWorkspace(settings, selector);
  if (!entry) throw new UserError(`unknown workspace '${selector}'; run gojo workspaces list`);
  return { ...settings, workspace: entry.path, workspaces: workspaceEntries(settings) };
}

export function removeWorkspace(settings, selector) {
  const entry = findWorkspace(settings, selector);
  if (!entry) throw new UserError(`unknown workspace '${selector}'; run gojo workspaces list`);
  if (settings.workspace && samePath(settings.workspace, entry.path)) {
    throw new UserError(`workspace '${entry.name}' is active; switch to another workspace before forgetting it`);
  }
  return { ...settings, workspaces: workspaceEntries(settings).filter((candidate) => !samePath(candidate.path, entry.path)) };
}
