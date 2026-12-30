// The artifacts folders the gateway serves: one per workspace on this machine,
// at /artifacts/<workspace>/, and the folders of each organization's shared clone
// at /profile/<organization>/artifacts/<folder>/. gojo writes them to
// <state>/mcp/artifacts.json and the engine reads that file again whenever it
// changes, so registering or forgetting a workspace needs no restart and never
// talks to the gateway.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from '../core/files.mjs';
import { gitText } from '../core/git.mjs';
import { realpathLoose, safeDomainPath } from '../core/paths.mjs';
import { readGojoSettings } from '../core/settings.mjs';
import { samePlace } from '../core/workspace.mjs';
import { softly, warn } from '../cli/output.mjs';
import { isArtifactsLink, organizationArtifacts, organizationNameProblem } from '../domain/organization.mjs';
import {
  cachedGitProfile, isGitProfile, profileDeclaration, refreshProfilesFromSource, refreshProfileSources, resolvedProfiles,
} from '../domain/profiles.mjs';
import { rawDomain } from '../domain/store.mjs';
import { workspaceEntries } from '../workspaces.mjs';
import { gatewayRunDir } from './gateway.mjs';

export const artifactsMapFile = () => path.join(gatewayRunDir(), 'artifacts.json');

/**
 * Run `fn`, which reads the profile of `ws`, without ever reaching a Git remote:
 * the map covers every workspace on this machine, and writing it must not clone or
 * fetch the profile of another one. null when that profile is not on this machine.
 */
function withLocalProfile(ws, fn) {
  const key = path.resolve(ws);
  const known = resolvedProfiles.get(key);
  const refresh = refreshProfileSources;
  const declaration = profileDeclaration(ws);
  if (!isGitProfile(declaration) || known?.refresh === refresh) return fn();
  if (!cachedGitProfile(ws, declaration)) return null;
  refreshProfilesFromSource(false); // the locked version, also during sync --update-lock
  try { return fn(); } finally {
    refreshProfilesFromSource(refresh);
    if (known) resolvedProfiles.set(key, known); else resolvedProfiles.delete(key);
  }
}

/** `fn()`, or null when it fails: another workspace's broken domain.json must not end the command. */
function quietly(fn) {
  try { return softly(fn) || null; } catch { return null; }
}

/**
 * The artifacts folder a workspace declares (or the default), whether or not it
 * exists; null when unusable. The link gojo makes to the organization's shared
 * clone counts as the folder it leads to; any other link is refused.
 */
function declaredArtifactsDir(ws) {
  return quietly(() => {
    const domain = rawDomain(ws);
    if (!domain) return null;
    const linked = quietly(() => withLocalProfile(ws, () => isArtifactsLink(ws, domain) && organizationArtifacts(ws, domain).dir));
    if (linked) return realpathLoose(linked);
    const dir = safeDomainPath(ws, domain.artifacts?.path || 'artifacts', 'artifacts.path');
    // The whole workspace is never an artifacts folder: that would serve every file in it.
    return dir === path.resolve(ws) ? null : dir;
  });
}

/** The artifacts folder the gateway serves read-only, or null: declared, existing, a real directory (see above for the link). */
export function artifactsServeDir(ws) {
  const dir = declaredArtifactsDir(ws);
  try {
    const info = dir && fs.lstatSync(dir);
    return info && info.isDirectory() && !info.isSymbolicLink() ? dir : null;
  } catch { return null; }
}

/** A name as one URL segment; the registry already allows only such names, a folder name may not be one. */
const segment = (name) => String(name).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 100) || 'workspace';

/**
 * Every workspace with a usable artifacts path: the registered ones, plus `ws`
 * when it is not registered (GOJO_WORKSPACE, --workspace). Each row is
 * { name, path, dir, registered }; `default` is the registry's default
 * workspace, where addresses without a workspace name go.
 */
export function artifactsWorkspaces(ws = null) {
  const settings = readGojoSettings();
  const rows = [];
  const add = (wanted, dir, registered) => {
    let name = segment(wanted);
    for (let n = 2; rows.some((row) => row.name === name); n++) name = `${segment(wanted)}-${n}`;
    rows.push({ name, path: dir, dir: declaredArtifactsDir(dir), registered });
  };
  for (const entry of workspaceEntries(settings)) add(entry.name, entry.path, true);
  if (ws && !rows.some((row) => samePlace(row.path, ws))) add(path.basename(path.resolve(ws)), path.resolve(ws), false);
  const usable = rows.filter((row) => row.dir);
  const chosen = usable.find((row) => settings.workspace && samePlace(row.path, settings.workspace))
    || usable.find((row) => ws && samePlace(row.path, ws)) || usable[0];
  return { default: chosen?.name || null, workspaces: usable };
}

/** The name `ws` has under /artifacts/, or null when it has no folder to serve. */
export function artifactsWorkspaceName(ws) {
  if (!artifactsServeDir(ws)) return null;
  return artifactsWorkspaces(ws).workspaces.find((row) => samePlace(row.path, ws))?.name || null;
}

/** The workspaces whose artifacts folder exists now. */
export const servableArtifacts = (ws = null) => artifactsWorkspaces(ws).workspaces.filter((row) => artifactsServeDir(row.path));

/** The folders of an organization's clone that are on this machine: its sparse set, one folder name each. */
function sparseFolders(clone) {
  const listed = (gitText(clone, ['sparse-checkout', 'list']) || '').split(/\r?\n/);
  return [...new Set(listed)].filter((name) => !organizationNameProblem(name, { reserved: [] })).sort();
}

/**
 * The organizations of these workspaces whose artifacts clone is on this machine:
 * [{ name, root, folders }]. Only `folders` are served, so a folder somebody left
 * in the clone, or its .git, never is.
 */
export function artifactsOrganizations(workspaces) {
  const found = new Map();
  for (const ws of workspaces) {
    const shared = quietly(() => withLocalProfile(ws, () => organizationArtifacts(ws)));
    if (!shared || shared.problem || found.has(shared.organization)) continue;
    let info = null;
    try { info = fs.lstatSync(shared.clone); } catch { /* not cloned yet */ }
    if (!info?.isDirectory() || !fs.existsSync(path.join(shared.clone, '.git'))) continue;
    found.set(shared.organization, { name: shared.organization, root: realpathLoose(shared.clone), folders: sparseFolders(shared.clone) });
  }
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** Write the map for a gateway about to start or already running. */
export function writeArtifactsMap(ws = null) {
  const file = artifactsMapFile();
  const rows = artifactsWorkspaces(ws);
  const paths = workspaceEntries(readGojoSettings()).map((entry) => entry.path);
  const organizations = artifactsOrganizations(ws ? [...paths, path.resolve(ws)] : paths);
  // An engine from before a key ignores it; without an organization the file is what it was.
  const next = { schemaVersion: 1, ...rows, ...(organizations.length ? { organizations } : {}) };
  if (JSON.stringify(readJson(file, null)) !== JSON.stringify(next)) writeJson(file, next, false, { mode: 0o600 });
  return file;
}

/**
 * Follow a registry change. Only an existing map is updated (without one no
 * gateway has served artifacts here yet; the next start writes it), keeping an
 * unregistered workspace the gateway was started from. Never fails the command.
 */
export function refreshArtifactsMap() {
  try {
    const file = artifactsMapFile();
    if (!fs.existsSync(file)) return;
    const rows = readJson(file, null)?.workspaces;
    const extra = Array.isArray(rows) ? rows.find((row) => row?.registered === false && typeof row.path === 'string') : null;
    softly(() => writeArtifactsMap(extra && fs.existsSync(extra.path) ? extra.path : null));
  } catch (e) { warn(`artifacts: the workspace list was not updated (${e.message}); gojo artifacts up does it`); }
}
