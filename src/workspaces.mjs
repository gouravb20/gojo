import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';
import { ownerAt } from './workspace-owner.mjs';

const SIMPLE_NAME = /^[A-Za-z0-9._-]+$/;
const samePath = (a, b) => {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};
/** Rows keep the path they were registered with; an older gojo stored it as typed, maybe in another letter case. */
const sameFolder = (a, b) => samePath(a, b)
  || (path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() && realOrResolved(a) === realOrResolved(b));
/** The index of the row for `dir`, exact spelling first (an old registry can have both), or -1. */
const rowOf = (entries, dir) => {
  const exact = entries.findIndex((entry) => samePath(entry.path, dir));
  return exact >= 0 ? exact : entries.findIndex((entry) => sameFolder(entry.path, dir));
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
  if (settings.workspace && rowOf(entries, settings.workspace) < 0) {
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
    return entries[rowOf(entries, selector)];
  }
  return undefined;
}

export function registerWorkspace(settings, { name, directory, teamName }, { activate = true } = {}) {
  const resolved = path.resolve(directory);
  const entries = workspaceEntries(settings);
  // A row that spells the same folder in another letter case is this workspace, and takes the new spelling.
  const byPath = rowOf(entries, resolved);
  // Registering a path again without a name keeps the one it has.
  name ||= byPath >= 0 ? entries[byPath].name : path.basename(resolved);
  if (!validName(name)) throw new UserError('workspace name must be one simple path segment');
  if (teamName && !validName(teamName)) throw new UserError('teamName must be a safe branch segment');
  const byName = entries.findIndex((entry) => entry.name === name);
  if (byName >= 0 && byName !== byPath) throw new UserError(`workspace name '${name}' already points to ${entries[byName].path}`);
  const previous = byPath >= 0 ? entries[byPath] : {};
  const entry = { name, path: resolved };
  const team = teamName || previous.teamName;
  if (team) entry.teamName = team;
  if (byPath >= 0) entries[byPath] = entry;
  else entries.push(entry);
  const next = { ...settings, workspaces: entries };
  if (activate || (next.workspace && previous.path && samePath(next.workspace, previous.path))) next.workspace = resolved;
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
  const entries = workspaceEntries(settings);
  if (settings.workspace && samePath(entries[rowOf(entries, settings.workspace)].path, entry.path)) {
    throw new UserError(`workspace '${entry.name}' is active; switch to another workspace before forgetting it`);
  }
  return { ...settings, workspaces: workspaceEntries(settings).filter((candidate) => !samePath(candidate.path, entry.path)) };
}

/**
 * Drop registry rows whose folder is gone and that are in the way of a new
 * workspace: the same name, or a path in `places`. Without this, somebody who
 * deleted a workspace to clone it again would be stopped by its own old row.
 */
export function forgetMissingWorkspaces(settings, { name, places = [] }) {
  const missing = workspaceEntries(settings).filter((entry) => !fs.existsSync(entry.path)
    && (entry.name === name || places.some((place) => samePath(entry.path, place))));
  if (!missing.length) return settings;
  const gone = (dir) => missing.some((entry) => samePath(entry.path, dir));
  const next = { ...settings, workspaces: workspaceEntries(settings).filter((entry) => !gone(entry.path)) };
  if (next.workspace && gone(next.workspace)) delete next.workspace;
  return next;
}

const realOrResolved = (dir) => {
  try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); }
};
const normalizeCase = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
export const isWithin = (child, parent) => {
  const relative = path.relative(normalizeCase(parent), normalizeCase(child));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

/** Quiet check: a directory is a workspace when its domain.json is an object with a numeric schemaVersion. */
export function looksLikeWorkspace(dir) {
  try {
    const domain = JSON.parse(fs.readFileSync(path.join(dir, 'domain.json'), 'utf8'));
    return Boolean(domain) && typeof domain === 'object' && !Array.isArray(domain) && typeof domain.schemaVersion === 'number';
  } catch { return false; }
}

/** `here`, or the workspace that owns it when it is a docs worktree or a folder of an artifacts clone; null when nobody does. */
function owningPlace(here) {
  for (let dir = here; ; dir = path.dirname(dir)) {
    const owner = ownerAt(dir, here);
    if (owner !== undefined) return owner && realOrResolved(owner);
    if (path.dirname(dir) === dir) return here;
  }
}

/**
 * The workspace that contains `cwd`: the registered entry with the longest
 * matching path (compared by realpath), else the nearest ancestor that looks
 * like a workspace. Returns { path, name?, registered } or null. A registered
 * entry keeps its stored path string so output stays stable.
 */
export function workspaceContaining(cwd, entries = []) {
  const here = owningPlace(realOrResolved(cwd));
  if (!here) return null;
  let best = null;
  let bestLength = -1;
  for (const entry of entries) {
    const root = realOrResolved(entry.path);
    if (isWithin(here, root) && root.length > bestLength) { best = entry; bestLength = root.length; }
  }
  if (best) return { path: best.path, name: best.name, registered: true };
  for (let dir = here; ; dir = path.dirname(dir)) {
    if (looksLikeWorkspace(dir)) return { path: dir, registered: false };
    if (path.dirname(dir) === dir) return null;
  }
}
