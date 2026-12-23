// Read-side of the console bridge: which workspaces and environments this
// machine has, and what one workspace looks like. Every document is built by
// an allowlist serializer (fixed keys, plain values); nothing is copied from a
// catalog, a domain file or CLI output as is. Paths are local paths the user
// already owns; credential values, env values, tokens, upstream URLs and
// bundle hashes never appear.
//
// Workspaces are resolved BY NAME from the registry (~/.gojo/settings.json via
// readGojoSettings()); a request never carries a path.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CREDENTIAL_NAME_RE, credentialNameStatus, routeEnvRows } from '../core/credential-names.mjs';
import { gojoConfigHome, readGojoSettings } from '../core/settings.mjs';
import { gitText } from '../core/git.mjs';
import { tryReadIncompleteSetup } from '../new-setup.mjs';
import { listTaskRecords } from '../tasks/record.mjs';
import { invocation } from '../cli/output.mjs';
import { looksLikeWorkspace, workspaceEntries } from '../workspaces.mjs';
import { profileRows } from '../host/domain-config.mjs';
import { activeProfileName, bundledProfileDir, homeProfileDir, namedProfile, profileDeclaration } from '../domain/profiles.mjs';
import { rawDomain, readDomainLock } from '../domain/store.mjs';
import { safeDomainPath } from '../core/paths.mjs';
import { readJson } from '../core/files.mjs';
import { stateDir } from '../core/env.mjs';
import { manifestMcps } from '../mcp/selection.mjs';
import { catalog } from '../mcp/catalog.mjs';
import { mcpManifestFile } from '../mcp/manifest.mjs';
import { CLIENT_IDS, clientPlan, clientRegistrations } from '../mcp/client-state.mjs';
import { artifactsPreference } from '../mcp/features.mjs';

export const SCHEMA = 1;

/** Same shape as an MCP route name and a registry workspace name (engine validates with the same regex). */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const validName = (value) => typeof value === 'string' && value.length <= 128 && NAME_RE.test(value);

/**
 * A request error the bridge reports as {"error":{code,message}}. Codes are the
 * console API's: bad_request, not_found, bridge_unavailable, internal.
 */
export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const samePath = (a, b) => {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};

// ── client state (src/mcp/client-state.mjs) ────────────────────────────────
export const clientIds = () => [...CLIENT_IDS];

/**
 * Per selected server, per client: `enabled` (intent: selected and not in the
 * client's denylist, clientPlan) and `registered` (the client's config holds
 * an entry for this gateway under either URL form, clientRegistrations; read
 * only). Plain booleans only, so nothing else from those files can leak.
 */
export function clientMatrix(ws) {
  const plan = clientPlan(ws);
  const held = clientRegistrations(ws);
  const servers = new Map();
  for (const name of plan.selected || []) {
    if (!validName(name)) continue;
    const enabled = {};
    const registered = {};
    for (const id of CLIENT_IDS) {
      enabled[id] = plan.servers?.[name]?.[id] === true;
      registered[id] = held?.[id]?.[name] === true;
    }
    servers.set(name, { enabled, registered });
  }
  return { ids: clientIds(), servers, held };
}

// ── registry ────────────────────────────────────────────────────────────────
export function registry() {
  const settings = readGojoSettings();
  return { settings, entries: workspaceEntries(settings) };
}

/**
 * The registered workspace called `name`: exact name match only (never a path,
 * never findWorkspace's path fallback), and it must still be a workspace.
 */
export function workspaceByName(name) {
  if (!validName(name)) throw new BridgeError('bad_request', 'workspace name must be one simple name segment');
  const { entries } = registry();
  const entry = entries.find((candidate) => candidate.name === name);
  // C26: the requested name is the client's own string: never echoed.
  if (!entry) throw new BridgeError('not_found', 'no registered workspace has that name');
  if (!looksLikeWorkspace(entry.path)) throw new BridgeError('not_found', `workspace ${name} has no readable domain.json at ${entry.path}`);
  return { name: entry.name, path: entry.path, teamName: entry.teamName || null };
}

/**
 * Every other registered workspace whose trust surface can be computed here
 * without the network (ruling C14): still a workspace, and its profile local
 * or already in the Git profile cache. One entry per directory (the first
 * name registered for it), the target's own directory left out. Anything that
 * cannot be read is skipped, never fetched.
 */
export function otherOfflineWorkspaces(target) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const seen = new Set([real(target)]);
  const out = [];
  for (const entry of registry().entries) {
    try {
      const dir = real(entry.path);
      if (seen.has(dir)) continue;
      seen.add(dir);
      if (!looksLikeWorkspace(dir) || !profileAvailableOffline(dir)) continue;
      out.push({ name: entry.name, path: dir });
    } catch { /* unreadable: skipped */ }
  }
  return out;
}

/** Make every library call that defaults to workspaceDir() work on this workspace. */
export function useWorkspace(entry) {
  invocation.workspaceOverride = entry.path;
  invocation.resolvedWorkspace = null;
}

/** The workspace the gateway's manifest describes (cli writes workspace.name into it), or null. */
export function servingWorkspaceName() {
  try {
    const name = readJson(mcpManifestFile(), null)?.workspace?.name;
    return validName(name) ? name : null;
  } catch { return null; }
}

// ── overview ────────────────────────────────────────────────────────────────
/** Which profile directory a workspace uses, resolved without the network (a Git profile is named, not fetched). */
function usedProfile(ws) {
  const declaration = profileDeclaration(ws) || { name: activeProfileName(ws), source: 'auto' };
  const name = declaration.name;
  if (!validName(name)) return null;
  if (declaration.source === 'auto') {
    const found = namedProfile(ws, name);
    return found ? { name, kind: found.info.kind, dir: found.dir } : { name, kind: 'missing', dir: null };
  }
  if (declaration.source === 'bundled') return { name, kind: 'bundled', dir: bundledProfileDir(name) };
  if (declaration.source === 'home') return { name, kind: 'home', dir: homeProfileDir(name) };
  if (declaration.source === 'workspace') return { name, kind: 'workspace', dir: safeDomainPath(ws, declaration.path || '.gojo/profile', 'profile.path') };
  // A Git profile's directory is its locked commit's content cache when that is
  // on this machine (the directory a gateway serving it was started with), else null.
  return { name, kind: 'git', dir: lockedGitCacheDir(ws, declaration) };
}

const profileKey = (row) => `${row.kind}\0${row.dir || row.name}`;

/** The artifacts folder a workspace would serve, relative to it, or null. */
function artifactsFolder(ws) {
  try {
    const rel = rawDomain(ws)?.artifacts?.path || 'artifacts';
    const dir = safeDomainPath(ws, rel, 'artifacts.path');
    const info = fs.lstatSync(dir);
    return info.isDirectory() && !info.isSymbolicLink() ? rel : null;
  } catch { return null; }
}

/** The machine's artifacts preference (features.json): 'enabled', 'disabled', or null when never chosen. */
function artifactsPref() {
  const value = artifactsPreference();
  return value === 'enabled' || value === 'disabled' ? value : null;
}

/**
 * Bridge op `overview`: the registry, every environment on this machine and
 * which workspaces use it, and the artifacts preference. The engine adds the
 * live `gateway` object and artifacts mounted/url.
 */
export async function overviewDocument() {
  const { settings, entries } = registry();
  const serving = servingWorkspaceName();
  const profiles = new Map();
  const addProfile = (row, user) => {
    if (!row || !validName(row.name)) return;
    const key = profileKey(row);
    if (!profiles.has(key)) profiles.set(key, { name: row.name, kind: row.kind, dir: row.dir || null, used_by: [] });
    if (user && !profiles.get(key).used_by.includes(user)) profiles.get(key).used_by.push(user);
  };
  const workspaces = entries.map((entry) => {
    const row = {
      name: entry.name, path: entry.path, team: entry.teamName || null,
      default: Boolean(settings.workspace && samePath(settings.workspace, entry.path)),
      serving: entry.name === serving, profile: null, valid: false };
    if (!looksLikeWorkspace(entry.path)) return row;
    try {
      const raw = rawDomain(entry.path) || {};
      if (!row.team && typeof raw.teamName === 'string' && validName(raw.teamName)) row.team = raw.teamName;
      for (const profile of profileRows(entry.path)) addProfile(profile, null);
      const used = usedProfile(entry.path);
      row.profile = used?.name || null;
      if (used && used.kind !== 'missing') addProfile(used, entry.name);
      row.valid = true;
    } catch { row.valid = false; }
    return row;
  });
  // Environments that exist without any workspace (bundled, ~/.gojo/profiles).
  for (const profile of profileRows(stateDir())) if (profile.kind !== 'workspace') addProfile(profile, null);
  const kindOrder = { workspace: 0, bundled: 1, home: 2, git: 3 };
  const profileList = [...profiles.values()].sort((a, b) => a.name.localeCompare(b.name)
    || (kindOrder[a.kind] ?? 9) - (kindOrder[b.kind] ?? 9) || String(a.dir).localeCompare(String(b.dir)));
  const folderOf = workspaces.find((w) => w.serving && w.valid) || workspaces.find((w) => w.default && w.valid);
  return {
    schema: SCHEMA,
    workspaces,
    profiles: profileList,
    artifacts: {
      enabled_pref: artifactsPref(),
      folder: folderOf ? artifactsFolder(folderOf.path) : null },
  };
}

// ── one workspace ───────────────────────────────────────────────────────────
/** The catalog's route-kind vocabulary (GET /mcp uses command|url|mcpb). */
const KIND = { stdio: 'command', http: 'url', mcpb: 'mcpb' };

/** group/repo of a declared repository: its path below the repositories root. */
function repositoryRef(item, root) {
  const rel = String(item.path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const base = String(root || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return base && rel.startsWith(`${base}/`) ? rel.slice(base.length + 1) : rel;
}

/**
 * Doctor's --offline rule: a Git profile resolves without the network only
 * from the content cache of its locked commit. Every other source is local.
 */
export function profileAvailableOffline(ws) {
  const declaration = profileDeclaration(ws);
  if (!declaration || ['auto', 'bundled', 'home', 'workspace'].includes(declaration.source)) return true;
  return lockedGitCacheDir(ws, declaration) !== null;
}

/**
 * The content cache of a Git profile's locked commit (where gitProfile resolves
 * it without the network), or null when the lock does not pin this declaration
 * or the cache is not on this machine. File system only, never the network.
 */
function lockedGitCacheDir(ws, declaration) {
  const ref = declaration.ref || 'HEAD';
  const lock = readDomainLock(ws, false);
  const locked = lock?.profile?.name === declaration.name && lock.profile.source === 'git' && lock.profile.ref === ref
    && /^[0-9a-f]{40}$/.test(String(lock.profile.commit || '')) ? lock.profile.commit : null;
  const dir = locked ? path.join(gojoConfigHome(), 'cache', 'profiles', locked) : null;
  return dir && fs.existsSync(path.join(dir, 'gojo.json')) ? dir : null;
}

/**
 * The workspace page when its Git profile is not on this machine: everything
 * that loading the domain would need the profile for (lock check, MCP
 * catalog) would clone or fetch, which a page read must never do. Built from
 * domain.json and the file system only; Refresh (gojo sync) fetches the profile.
 */
function workspaceWithoutProfile(entry) {
  const ws = entry.path;
  const raw = rawDomain(ws) || {};
  const root = raw.repositories?.root || 'repos';
  const items = Array.isArray(raw.repositories?.items) ? raw.repositories.items : [];
  const cloned = (rel) => { try { return fs.existsSync(path.join(safeDomainPath(ws, rel, 'repository path'), '.git')); } catch { return false; } };
  let active = 0;
  try { active = listTaskRecords(ws, { strict: false }).filter((record) => record.status !== 'merged').length; } catch { active = 0; }
  const name = profileDeclaration(ws)?.name || null;
  return {
    schema: SCHEMA,
    workspace: {
      name: entry.name, path: ws, team: entry.teamName || (validName(raw.teamName) ? raw.teamName : null),
      branch: gitText(ws, ['branch', '--show-current']) || null, profile: validName(name) ? name : null },
    setup: { complete: !tryReadIncompleteSetup(ws) },
    lock: {
      present: Boolean(readDomainLock(ws, false)), ok: false,
      problems: [`profile ${validName(name) ? name : ''} comes from Git and is not on this machine yet; Refresh (gojo sync) fetches it`] },
    repositories: items.map((item) => (typeof item === 'string' ? { path: item } : item))
      .filter((item) => typeof item?.path === 'string')
      .map((item) => ({ ref: repositoryRef(item, root), cloned: cloned(item.path), dirty: null, drift: false })),
    tasks: { active },
    mcp: { servers: [], unknown: [] },
    doctor: null,
  };
}

// ── MCP server variables ────────────────────────────────────────────────────
/** A variable name the console accepts (cli's pattern; the engine checks the same one). */
export const VAR_NAME_RE = CREDENTIAL_NAME_RE;
/** The per-request key for env_digests: 32 random bytes from the engine, hex. */
export const NONCE_RE = /^[0-9a-fA-F]{64}$/;

/** Why a row is not settable (C9(a), C12, C13); anything else is sent as null. */
export const ENV_REASONS = new Set(['unsafe_slot', 'not_selected', 'bundle_unknown']);

/**
 * Placement of every credential name of `cat` (cli's credentialNameStatus):
 * this workspace's selected routes, and ONE bundle reader for the request
 * (control.mjs bundleManifestReader: the unpacked copy, else the pinned .mcpb
 * archive; each bundle inspected once). Without the reader every name a bundle
 * takes through user_config would read bundle_unknown. Rows and env-set use
 * the same map, so they never disagree.
 */
export function envStatus(cat, selected, bundleManifest) {
  return credentialNameStatus(cat, { selected: [...selected], bundleManifest });
}

/**
 * The `env` rows of one route, allowlisted: {name, required, stored, used_by,
 * settable, reason}. Names, booleans and a reason code only; a value never
 * enters a row. Denied names get no row. `settable` and `reason` come from
 * `status` (envStatus): unsafe_slot, not_selected (ruling C8: the trust record
 * covers selected routes only) or bundle_unknown, the rule env-set enforces.
 */
export function envRows(route, cat, store, status) {
  const rows = Object.hasOwn(cat, route) ? routeEnvRows(route, cat, store, { status }) : [];
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => typeof row?.name === 'string' && VAR_NAME_RE.test(row.name))
    .map((row) => {
      const settable = row.settable === true;
      return {
        name: row.name, required: row.required === true, stored: row.stored === true,
        used_by: (Array.isArray(row.used_by) ? row.used_by : []).filter(validName),
        settable, reason: !settable && ENV_REASONS.has(row.reason) ? row.reason : null };
    });
}

/** Every route of the catalog with its variable rows (env-set's answer). */
export function envServers(cat, store, status) {
  return Object.keys(cat).filter(validName).sort().map((name) => ({ name, env: envRows(name, cat, store, status) }));
}

/**
 * {NAME: hex HMAC-SHA256(key = the nonce's 32 bytes, msg = the stored value)} for
 * every stored name in the rows. The engine compares them with its own
 * environment to tell whether a restart is needed, then drops them: a digest
 * never reaches the browser. Built from the uncleaned rows and the same store
 * snapshot the rows came from.
 */
export function envDigests(servers, store, nonce) {
  const key = Buffer.from(nonce, 'hex');
  const out = {};
  for (const server of servers || []) {
    for (const row of server.env || []) {
      if (!row.stored || Object.hasOwn(out, row.name) || !Object.hasOwn(store, row.name)) continue;
      const value = store[row.name];
      if (typeof value !== 'string' || !value) continue;
      out[row.name] = crypto.createHmac('sha256', key).update(value, 'utf8').digest('hex');
    }
  }
  return out;
}

/**
 * Bridge op `workspace`: status summary, lock, repositories, task count and the
 * MCP x client matrix with each route's variable rows (`store`: the credential
 * store snapshot the caller also scrubs and digests with). `doctor` is null
 * here; the engine fills in its cached run.
 */
export async function workspaceDocument(entry, { store = {} } = {}) {
  const ws = entry.path;
  if (!profileAvailableOffline(ws)) return workspaceWithoutProfile(entry);
  const { buildStatus } = await import('../services/status.mjs');
  const { bundleManifestReader, mcpInventory } = await import('../mcp/control.mjs');
  const status = await buildStatus(ws, { light: true });
  const root = rawDomain(ws)?.repositories?.root || 'repos';
  const doc = {
    schema: SCHEMA,
    workspace: {
      name: entry.name, path: ws, team: status.workspace?.team || entry.teamName || null,
      branch: status.workspace?.branch || null, profile: status.workspace?.profile || null },
    setup: { complete: status.setup?.complete !== false },
    lock: {
      present: Boolean(status.lock?.present), ok: Boolean(status.lock?.ok),
      problems: (status.lock?.problems || []).slice(0, 200).map(String) },
    repositories: (status.repositories || []).map((repo) => ({
      ref: repositoryRef(repo, root), cloned: Boolean(repo.cloned),
      dirty: typeof repo.dirty === 'boolean' ? repo.dirty : null, drift: Boolean(repo.drift) })),
    tasks: { active: Number(status.tasks?.open) || 0 },
    mcp: { servers: [], unknown: [] },
    doctor: null,
  };
  // mcp.enabled only decides whether gojo sync starts the gateway; a workspace that
  // selects routes with it off is still served by `gojo mcp up` and has variables.
  if (status.mcp?.enabled || manifestMcps(ws).length) {
    const { rows, unknown } = mcpInventory(ws);
    const matrix = clientMatrix(ws);
    const cat = catalog(ws);
    const placed = envStatus(cat, manifestMcps(ws), bundleManifestReader(ws));
    doc.mcp.unknown = (unknown || []).filter(validName);
    doc.mcp.servers = rows.filter((row) => validName(row.name)).map((row) => {
      // A route the workspace does not select is enabled nowhere; it may still
      // be registered (a client entry left from an earlier selection).
      const clients = matrix.servers.get(row.name) || {
        enabled: Object.fromEntries(matrix.ids.map((id) => [id, false])),
        registered: Object.fromEntries(matrix.ids.map((id) => [id, matrix.held?.[id]?.[row.name] === true])) };
      return {
        name: row.name, kind: KIND[row.kind] || row.kind, needed: Boolean(row.needed), configured: Boolean(row.configured),
        missing: (row.missing || []).filter((v) => typeof v === 'string'), unavailable: row.unavailable || null,
        enabled: clients.enabled, registered: clients.registered, env: envRows(row.name, cat, store, placed) };
    });
  }
  return doc;
}

/**
 * The server a client toggle names, re-validated: a route of this workspace's
 * catalog that the workspace selects. Returns the name.
 */
export function selectedRoute(ws, server) {
  if (!validName(server)) throw new BridgeError('bad_request', 'server must be an MCP route name');
  const cat = catalog(ws);
  // C26: echoed only once it is known to be a catalog route (below).
  if (!Object.hasOwn(cat, server)) throw new BridgeError('not_found', 'this workspace\'s catalog has no MCP server with that name');
  if (!manifestMcps(ws).includes(server)) throw new BridgeError('bad_request', `${server} is not selected in this workspace (gojo mcp use ${server}, then gojo mcp restart)`);
  return server;
}
