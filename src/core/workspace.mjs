// Which workspace this invocation works on, and comparing places on disk.
import fs from 'node:fs';
import path from 'node:path';
import { invocation, warn } from '../cli/output.mjs';
import { findWorkspace, workspaceContaining, workspaceEntries } from '../workspaces.mjs';
import { defaultWorkspaceDir, ENV_FILE, posixPath, readEnv } from './env.mjs';
import { readGojoSettings } from './settings.mjs';

let warnedEnvShadow = false; // the .env shadow warning is printed once per invocation

export const currentDirectory = () => { try { return process.cwd(); } catch { return ''; } };

// Precedence: --workspace, GOJO_WORKSPACE (process environment), the workspace
// containing the current directory, GOJO_WORKSPACE persisted in .env, the
// registry default, ~/gojo/gojo.
export function resolveWorkspace() {
  if (invocation.workspaceOverride) return { dir: invocation.workspaceOverride, source: 'flag' };
  if (invocation.resolvedWorkspace) return invocation.resolvedWorkspace;
  return (invocation.resolvedWorkspace = computeWorkspace());
}

export function computeWorkspace() {
  if (process.env.GOJO_WORKSPACE) return { dir: posixPath(process.env.GOJO_WORKSPACE), source: 'env', origin: 'process' };
  const settings = readGojoSettings();
  const entries = workspaceEntries(settings);
  const cwd = currentDirectory();
  const inside = cwd ? workspaceContaining(cwd, entries) : null;
  const persisted = readEnv().GOJO_WORKSPACE;
  // Older gojo versions wrote GOJO_WORKSPACE into the install .env. It is a
  // machine-wide pin: it applies outside any workspace, but a workspace you
  // stand in wins (only the process environment variable beats the cwd).
  if (persisted && inside && !invocation.guarded && !samePlace(persisted, inside.path) && !warnedEnvShadow) {
    warnedEnvShadow = true;
    warn(`GOJO_WORKSPACE in ${ENV_FILE} is ignored here (the current directory is in ${inside.name || path.basename(inside.path)}); it applies only outside any workspace`);
  }
  if (persisted && !inside) {
    if (!warnedEnvShadow && settings.workspace && !samePlace(persisted, settings.workspace)) {
      warnedEnvShadow = true;
      warn(`GOJO_WORKSPACE=${persisted} in ${ENV_FILE} shadows the registry's workspace ${settings.workspace}; remove that line to use the registry`);
    }
    return { dir: posixPath(persisted), source: 'env', origin: 'file' };
  }
  if (inside) return { dir: posixPath(inside.path), source: 'cwd', name: inside.name, registered: inside.registered };
  if (settings.workspace) return { dir: posixPath(settings.workspace), source: 'default' };
  return { dir: posixPath(defaultWorkspaceDir()), source: 'fallback' };
}

export function workspaceDir() { return resolveWorkspace().dir; }

export function sourceLabel(effective) {
  if (effective.source === 'fallback') return 'default';
  if (effective.source === 'env' && effective.origin === 'file') return 'GOJO_WORKSPACE in .env';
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
  const fromFile = readEnv().GOJO_WORKSPACE;
  if (fromEnv) {
    if (path.resolve(fromEnv) !== path.resolve(dir)) warn(`GOJO_WORKSPACE=${fromEnv} (environment) still takes precedence; unset it to use this workspace`);
  } else if (fromFile && path.resolve(fromFile) !== path.resolve(dir)) {
    warn(`GOJO_WORKSPACE in ${ENV_FILE} still applies outside any workspace and shadows the registry default; remove that line to use ${dir} there`);
  }
}
