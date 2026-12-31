// Which workspace this invocation works on, and comparing places on disk.
import fs from 'node:fs';
import path from 'node:path';
import { invocation, warn } from '../cli/output.mjs';
import { findWorkspace, workspaceContaining, workspaceEntries } from '../workspaces.mjs';
import { ENV_FILE, posixPath, readEnv } from './env.mjs';
import { defaultWorkspaceDir } from './home.mjs';
import { onDiskSpelling } from './paths.mjs';
import { readGojoSettings } from './settings.mjs';

let warnedEnvPin = false; // the removed-pin notice is printed once per invocation

export const currentDirectory = () => { try { return process.cwd(); } catch { return ''; } };

/**
 * A workspace directory as every command must see it: absolute, in the letter case
 * it has on disk. However it was typed or registered, Git reports that spelling,
 * and worktrees, records and lookups compare with it.
 */
export const workspacePlace = (dir) => posixPath(onDiskSpelling(dir));

// Precedence: --workspace, GOJO_WORKSPACE (process environment), the workspace
// containing the current directory, the registry default, ~/gojo/gojo. A
// GOJO_WORKSPACE line in gojo's .env (an old pin) is no longer read; it is
// reported once so that nobody keeps working on a different workspace unaware.
export function resolveWorkspace() {
  if (invocation.workspaceOverride) return { dir: workspacePlace(invocation.workspaceOverride), source: 'flag' };
  if (invocation.resolvedWorkspace) return invocation.resolvedWorkspace;
  return (invocation.resolvedWorkspace = computeWorkspace());
}

export function computeWorkspace() {
  if (process.env.GOJO_WORKSPACE) return { dir: workspacePlace(process.env.GOJO_WORKSPACE), source: 'env' };
  const settings = readGojoSettings();
  const entries = workspaceEntries(settings);
  const cwd = currentDirectory();
  const inside = cwd ? workspaceContaining(cwd, entries) : null;
  const pinned = readEnv().GOJO_WORKSPACE;
  if (pinned && !warnedEnvPin && !invocation.guarded) {
    warnedEnvPin = true;
    warn(`GOJO_WORKSPACE=${pinned} in ${ENV_FILE} is no longer read (removed in 0.16.1); delete that line. Pick a workspace with --workspace, by standing in it, or with gojo workspaces use <name>`);
  }
  if (inside) return { dir: workspacePlace(inside.path), source: 'cwd', name: inside.name, registered: inside.registered };
  if (settings.workspace) return { dir: workspacePlace(settings.workspace), source: 'default' };
  return { dir: workspacePlace(defaultWorkspaceDir()), source: 'fallback' };
}

export function workspaceDir() { return resolveWorkspace().dir; }

export function sourceLabel(effective) {
  if (effective.source === 'fallback') return 'default';
  return effective.source;
}

export function samePlace(a, b) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

export function workspaceLabel(dir) {
  try {
    return findWorkspace(readGojoSettings(), dir)?.name || path.basename(path.resolve(dir));
  } catch { return path.basename(path.resolve(dir)); }
}

export function warnWorkspaceOverride(dir) {
  const fromEnv = process.env.GOJO_WORKSPACE;
  if (fromEnv && !samePlace(fromEnv, dir)) warn(`GOJO_WORKSPACE=${fromEnv} (environment) still takes precedence; unset it to use this workspace`);
}
