// The artifacts folders the gateway serves: one per workspace on this machine,
// at /artifacts/<workspace>/, and the folders of each organization's shared clone
// at /profile/<organization>/artifacts/<folder>/. The same file says where each
// workspace's docs are, for the console's Docs view. gojo writes them to
// <state>/mcp/artifacts.json and the engine reads that file again whenever it
// changes, so registering or forgetting a workspace, or opening a docs session,
// needs no restart and never talks to the gateway.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, withFileLock, writeJson } from '../core/files.mjs';
import { isWithin, onDiskSpelling, realpathLoose, safeDomainPath } from '../core/paths.mjs';
import { readGojoSettings } from '../core/settings.mjs';
import { samePlace } from '../core/workspace.mjs';
import { softly, warn } from '../cli/output.mjs';
import { contextSource } from '../docs-rules.mjs';
import { openDocsSessions } from '../docs-sessions.mjs';
import { commitsWithoutGit, guardedGitText } from '../git-guard.mjs';
import { isArtifactsLink, organizationArtifacts, organizationNameProblem } from '../domain/organization.mjs';
import {
  cachedGitProfile, isGitProfile, profileDeclaration, refreshProfilesFromSource, refreshProfileSources, resolvedProfiles,
} from '../domain/profiles.mjs';
import { normalizeRepo } from '../domain/load.mjs';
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
 * Every workspace on this machine under the name it has in addresses: the
 * registered ones, plus `ws` when it is not registered (GOJO_WORKSPACE,
 * --workspace). Each row is { name, path, dir, registered }; `dir` is the
 * artifacts folder, or null when the declared one is unusable.
 */
function machineWorkspaces(settings, ws) {
  const rows = [];
  const add = (wanted, dir, registered) => {
    let name = segment(wanted);
    for (let n = 2; rows.some((row) => row.name === name); n++) name = `${segment(wanted)}-${n}`;
    rows.push({ name, path: dir, dir: declaredArtifactsDir(dir), registered });
  };
  for (const entry of workspaceEntries(settings)) add(entry.name, entry.path, true);
  if (ws && !rows.some((row) => samePlace(row.path, ws))) add(path.basename(path.resolve(ws)), path.resolve(ws), false);
  return rows;
}

/**
 * Every workspace with a usable artifacts path (rows as above); `default` is the
 * registry's default workspace, where addresses without a workspace name go.
 */
export function artifactsWorkspaces(ws = null, rows = null) {
  const settings = readGojoSettings();
  const usable = (rows || machineWorkspaces(settings, ws)).filter((row) => row.dir);
  const chosen = usable.find((row) => settings.workspace && samePlace(row.path, settings.workspace))
    || usable.find((row) => ws && samePlace(row.path, ws)) || usable[0];
  return { default: chosen?.name || null, workspaces: usable };
}

/** The name `ws` has in the gateway's addresses, whether or not it has an artifacts folder. */
export const gatewayWorkspaceName = (ws) =>
  machineWorkspaces(readGojoSettings(), ws).find((row) => samePlace(row.path, ws))?.name || null;

/** The name `ws` has under /artifacts/, or null when it has no folder to serve. */
export function artifactsWorkspaceName(ws) {
  if (!artifactsServeDir(ws)) return null;
  return artifactsWorkspaces(ws).workspaces.find((row) => samePlace(row.path, ws))?.name || null;
}

/** The workspaces whose artifacts folder exists now. */
export const servableArtifacts = (ws = null) => artifactsWorkspaces(ws).workspaces.filter((row) => artifactsServeDir(row.path));

/**
 * The real path of a folder a workspace declares, or null: the whole workspace, a
 * path that goes through a link, and one in a dot folder (.git, .gojo, .claude),
 * which holds no docs but may hold what is not for a browser.
 */
function realFolder(root, value, label) {
  const dir = safeDomainPath(root, value, label);
  if (path.relative(path.resolve(root), dir).split(path.sep).some((part) => part.startsWith('.'))) return null;
  const base = realpathLoose(root);
  const real = onDiskSpelling(path.join(base, path.relative(path.resolve(root), dir)));
  return real === base || realpathLoose(dir) !== real ? null : real;
}

const posix = (p) => p.split(path.sep).join('/');

// Blob ids in the map, which an engine reads only up to 1 MiB: one session's, and all sessions' together.
const BASE_FILES_MAX = 1000;
const BASE_BYTES_MAX = 512 * 1024;
const DOCS_FILE_RE = /\.(?:md|markdown|mmd|mermaid|svg|png)$/i;

/** The docs in `folders` at the merge base of HEAD and `ref`: { path below `source`: blob id }; null when Git cannot say. */
function docsAtMergeBase(worktree, ref, source, folders) {
  const commit = guardedGitText(worktree, ['merge-base', 'HEAD', ref])?.trim();
  if (!commit) return null;
  const listed = guardedGitText(worktree, ['ls-tree', '-r', '-z', commit, '--', ...folders.map((folder) => `${source}/${folder}`)]);
  if (listed === null) return null;
  const base = {};
  for (const row of listed.split('\0')) {
    const [, id, file] = /^100(?:644|755) blob ([0-9a-f]{40,64})\t(.+)$/s.exec(row) || [];
    if (id && DOCS_FILE_RE.test(file)) base[file.slice(source.length + 1)] = id;
  }
  return base;
}

/**
 * What a docs session started from: { base, baseKey } for its row in the map. `base`
 * is { path below the context folder: blob id } of the docs about its own
 * repositories, at the merge base of its worktree and the branch it started from.
 * It is left out when that is unknown or too long to list: the Docs view then
 * compares with the workspace's files alone. `baseKey` stands for all it was
 * computed from, so the next map takes both from `known` (the row before) without
 * running Git.
 */
function sessionBase(session, source, folders, room, known) {
  const ref = session.baseRef;
  if (!ref || ref.startsWith('-') || !folders.length) return {};
  const commits = commitsWithoutGit(session.worktree, ['HEAD', ref]);
  const baseKey = commits && crypto.createHash('sha256').update(JSON.stringify([commits, ref, source, folders, BASE_FILES_MAX])).digest('hex');
  const same = baseKey && known?.baseKey === baseKey;
  const base = same ? known.base || null : docsAtMergeBase(session.worktree, ref, source, folders);
  if (!base && !same) return {};
  const key = baseKey ? { baseKey } : {};
  if (!base || Object.keys(base).length > BASE_FILES_MAX) return key;
  const size = Buffer.byteLength(JSON.stringify(base, null, 10));
  if (size > room.bytes) return {}; // there may be room the next time
  room.bytes -= size;
  return { base, ...key };
}

/**
 * Where the Docs view finds a workspace's docs, or null when its domain.json is
 * unusable: absolute real paths of the context folder and the wiki (each may be
 * null, and need not exist yet), and one entry per open docs session with the
 * folders its repositories' docs go to and, in `base`, what was in them when it
 * started (sessionBase(); `room` is what is left for that in the map, `known` the
 * sessions of the map before by their context folder). `contextPath` and `wikiPath` are the
 * same folders relative to the workspace: links between docs are resolved there.
 */
export function workspaceDocs(ws, room = { bytes: BASE_BYTES_MAX }, known = new Map()) {
  return quietly(() => {
    const domain = rawDomain(ws);
    if (!domain) return null;
    const source = contextSource(domain);
    const listed = domain.repositories?.wiki?.[0];
    const wiki = domain.wiki?.path || (listed && normalizeRepo(listed).path) || 'wiki';
    const base = realpathLoose(ws);
    const context = quietly(() => realFolder(ws, source, 'context.source'));
    const wikiDir = quietly(() => realFolder(ws, wiki, 'wiki.path'));
    const sessions = [];
    for (const session of quietly(() => openDocsSessions(ws)) || []) {
      const worktree = realpathLoose(session.worktree);
      const folder = worktree !== base && isWithin(base, worktree) ? quietly(() => realFolder(worktree, source, 'context.source')) : null;
      if (!folder) continue;
      const folders = session.repos.map((repo) => posix(path.relative(path.resolve(session.worktree, source), repo.docs)))
        .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel));
      const started = quietly(() => sessionBase(session, posix(path.relative(worktree, folder)), folders, room, known.get(folder)));
      sessions.push({ name: String(session.id), context: folder, folders, ...started });
    }
    if (!context && !wikiDir) return null;
    return {
      context, contextPath: context && posix(path.relative(base, context)),
      wiki: wikiDir, wikiPath: wikiDir && posix(path.relative(base, wikiDir)), sessions,
    };
  });
}

/** The folders of an organization's clone that are on this machine: its sparse set, one folder name each. */
function sparseFolders(clone) {
  const listed = (guardedGitText(clone, ['sparse-checkout', 'list']) || '').split(/\r?\n/);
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

/**
 * Write the map: `choose` names the workspace to add although it is not
 * registered, given the map before. The registry is read and the map written under
 * one lock: of two commands at once, the later one sees what the earlier changed.
 */
function updateArtifactsMap(choose) {
  const file = artifactsMapFile();
  withFileLock(file, () => {
    const before = readJson(file, null);
    const ws = choose(before);
    const rows = machineWorkspaces(readGojoSettings(), ws);
    const organizations = artifactsOrganizations(rows.map((row) => row.path));
    const room = { bytes: BASE_BYTES_MAX };
    const known = new Map((Array.isArray(before?.workspaces) ? before.workspaces : []).flatMap((row) => row?.docs?.sessions || []).map((s) => [s?.context, s]));
    for (const row of rows) {
      const docs = workspaceDocs(row.path, room, known);
      if (docs) row.docs = docs;
    }
    // A workspace without a usable artifacts path stays out, unless it has docs to show.
    const listed = rows.filter((row) => row.dir || [row.docs?.context, row.docs?.wiki].some((dir) => dir && fs.existsSync(dir)));
    // An engine from before a key ignores it.
    const next = {
      schemaVersion: 1, default: artifactsWorkspaces(ws, rows).default, workspaces: listed,
      ...(organizations.length ? { organizations } : {}),
    };
    if (JSON.stringify(before) !== JSON.stringify(next)) writeJson(file, next, false, { mode: 0o600 });
  });
  return file;
}

/** Write the map for a gateway about to start or already running. */
export const writeArtifactsMap = (ws = null) => updateArtifactsMap(() => ws);

/**
 * Follow a registry change. Only an existing map is updated (without one no
 * gateway has served artifacts here yet; the next start writes it), keeping an
 * unregistered workspace the gateway was started from. Never fails the command.
 */
export function refreshArtifactsMap() {
  try {
    if (!fs.existsSync(artifactsMapFile())) return;
    softly(() => updateArtifactsMap((before) => {
      const extra = Array.isArray(before?.workspaces) ? before.workspaces.find((row) => row?.registered === false && typeof row.path === 'string') : null;
      return extra && fs.existsSync(extra.path) ? extra.path : null;
    }));
  } catch (e) { warn(`artifacts: the workspace list was not updated (${e.message}); gojo artifacts up does it`); }
}
