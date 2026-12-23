// Per-client MCP intent: which of the workspace's selected routes each client
// (Claude Code, Cursor, Claude Desktop, Codex) lists. The state is a DENYLIST
// in the git-ignored domain.local.json:
//
//   {"mcp": {"clients": {"cursor": {"disabled": ["bigquery"]}}}}
//
// Absence means "enabled everywhere", so a machine that never toggled keeps
// registering every selected route in every client, and a newly selected route
// registers everywhere. The route selection itself (mcp.servers, `gojo mcp
// use`) is unchanged: a client can only list a route the workspace selects.
// The denylist only ever removes entries, so it adds nothing to the trust
// surface; `gojo sync` and `gojo mcp use [--reset]` leave it in place.
//
// Claude Code's entries live in the workspace (.mcp.json); Cursor, Claude
// Desktop and Codex are user-global files shared by every workspace on the
// machine, so the last workspace to sync a user-global client wins.
import path from 'node:path';
import { cfg, gatewayBase } from '../core/env.mjs';
import { fail } from '../cli/output.mjs';
import { readJson } from '../core/files.mjs';
import { readDomainLocal } from '../domain/store.mjs';
import { manifestMcps, updateDomainLocal } from './selection.mjs';
import { activeProfileName } from '../domain/profiles.mjs';
import { claudeDesktopConfigFile, cursorUserConfigFile, isGatewayEntryAt, readCodexServers } from './client-servers.mjs';

export const CLIENT_IDS = Object.freeze(['claude-code', 'cursor', 'claude-desktop', 'codex']);
export const CLIENT_LABELS = Object.freeze({ 'claude-code': 'Claude Code', cursor: 'Cursor', 'claude-desktop': 'Claude Desktop', codex: 'Codex' });
export const CLIENT_SCOPES = Object.freeze({ 'claude-code': 'workspace', cursor: 'user', 'claude-desktop': 'user', codex: 'user' });
/** The engine's route-name rule: names starting with '_' can never be routes. */
export const ROUTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const isClientId = (id) => typeof id === 'string' && CLIENT_IDS.includes(id);

/**
 * Client ids from --client values (repeatable, comma-separated). Unknown ids
 * fail; none given means every client. Returned in CLIENT_IDS order.
 */
export function parseClientIds(values) {
  const ids = new Set();
  for (const value of [].concat(values ?? [])) {
    for (const part of String(value).split(',')) {
      const id = part.trim().toLowerCase();
      if (!id) continue;
      if (!isClientId(id)) fail(`--client ${part.trim()}: unknown client (one of ${CLIENT_IDS.join(', ')})`);
      ids.add(id);
    }
  }
  return ids.size ? CLIENT_IDS.filter((id) => ids.has(id)) : [...CLIENT_IDS];
}

/** The denylist per client from domain.local.json: { [id]: string[] } (sorted, deduplicated). */
export function clientDenylist(ws) {
  const raw = readDomainLocal(ws).mcp?.clients;
  const out = {};
  for (const id of CLIENT_IDS) {
    const list = raw && typeof raw === 'object' ? raw[id]?.disabled : undefined;
    out[id] = Array.isArray(list) ? [...new Set(list.filter((n) => typeof n === 'string'))].sort() : [];
  }
  return out;
}

/**
 * Effective intent: enabled(name, client) = selected(name) && !disabled[client].includes(name).
 * Returns { selected, clients: { [id]: { enabled, disabled } }, servers: { [name]: { [id]: bool } } };
 * `disabled` lists only selected routes (a stale denylist entry for a route the
 * workspace no longer selects is ignored).
 */
export function clientPlan(ws) {
  const selected = [...new Set(manifestMcps(ws))].sort();
  const deny = clientDenylist(ws);
  const clients = {};
  const servers = Object.fromEntries(selected.map((name) => [name, {}]));
  for (const id of CLIENT_IDS) {
    const denied = new Set(deny[id]);
    clients[id] = { enabled: selected.filter((n) => !denied.has(n)), disabled: selected.filter((n) => denied.has(n)) };
    for (const name of selected) servers[name][id] = !denied.has(name);
  }
  return { selected, clients, servers };
}

/**
 * Turn routes on or off for clients in domain.local.json. Every name must be a
 * route this workspace selects. Writes the denylist only: it neither syncs
 * client configs nor rewrites the manifest (syncClients does both).
 * Returns { changes: [{ server, client }], enabled }.
 */
export function setClientsEnabled(ws, names, clients, enabled) {
  const want = Boolean(enabled);
  const list = [...new Set(names)];
  if (!list.length) fail('name at least one MCP route');
  for (const id of clients) if (!isClientId(id)) fail(`unknown client '${id}' (one of ${CLIENT_IDS.join(', ')})`);
  const selected = new Set(manifestMcps(ws));
  for (const name of list) {
    if (typeof name !== 'string' || !ROUTE_NAME_RE.test(name)) fail(`'${name}' is not a valid MCP route name`);
    if (!selected.has(name)) fail(`${name} is not selected in this workspace (gojo mcp use selects routes; gojo mcp status lists them)`);
  }
  const changes = [];
  updateDomainLocal(ws, (doc) => {
    changes.length = 0;
    const mcp = doc.mcp && typeof doc.mcp === 'object' && !Array.isArray(doc.mcp) ? { ...doc.mcp } : {};
    const current = mcp.clients && typeof mcp.clients === 'object' && !Array.isArray(mcp.clients) ? mcp.clients : {};
    const next = {};
    for (const id of CLIENT_IDS) {
      const denied = new Set(Array.isArray(current[id]?.disabled) ? current[id].disabled : []);
      if (clients.includes(id)) {
        for (const name of list) {
          if (denied.has(name) !== want) continue; // already in the wanted state
          if (want) denied.delete(name); else denied.add(name);
          changes.push({ server: name, client: id });
        }
      }
      if (denied.size) next[id] = { disabled: [...denied].sort() };
    }
    if (!changes.length) return null;
    if (Object.keys(next).length) mcp.clients = next; else delete mcp.clients;
    const out = { ...doc };
    if (Object.keys(mcp).length) out.mcp = mcp; else delete out.mcp;
    return out;
  });
  return { changes: [...changes], enabled: want };
}

/** One route, one client. Returns { server, client, enabled, changed }. */
export function setClientEnabled(ws, name, client, enabled) {
  const { changes } = setClientsEnabled(ws, [name], [client], enabled);
  return { server: name, client, enabled: Boolean(enabled), changed: changes.length > 0 };
}

/**
 * What each client config holds right now (read-only): { [id]: { [name]: true } }
 * for every entry that reaches the route on this gateway: /mcp/<name>, the
 * /<name> alias, or /profile/<profile>/mcp/<name> for this workspace's profile
 * (an entry naming another profile is refused there, so it is not
 * registered; a sync moves it). A missing or unreadable file reads as empty.
 * Codex is read through the engine's TOML adapter (Python 3.11+); without it
 * Codex reads as empty.
 */
export function clientRegistrations(ws, { base = gatewayBase(), profile = activeProfileName(ws) } = {}) {
  const out = Object.fromEntries(CLIENT_IDS.map((id) => [id, {}]));
  const files = {
    'claude-code': path.join(ws, '.mcp.json'),
    cursor: cursorUserConfigFile(),
    'claude-desktop': claudeDesktopConfigFile(),
  };
  for (const [id, file] of Object.entries(files)) {
    const servers = readJson(file, null)?.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    for (const [name, def] of Object.entries(servers)) if (isGatewayEntryAt(name, def, base, { profile })) out[id][name] = true;
  }
  for (const [name, def] of Object.entries(readCodexServers())) if (isGatewayEntryAt(name, def, base, { profile })) out.codex[name] = true;
  return out;
}

/**
 * The URL form Claude Code's .mcp.json entries use: 'profile'
 * (/profile/<profile>/mcp/<name>, the default, like every other client),
 * 'mcp' (/mcp/<name>, for a managed allowlist that matches /mcp/*) or
 * 'legacy' (the deprecated /<name> alias, for an allowlist that only matches
 * one path segment). GOJO_MCP_CLAUDE_CODE_URLS, from the environment or
 * gojo's .env.
 */
export const CLAUDE_CODE_URLS_ENV = 'GOJO_MCP_CLAUDE_CODE_URLS';
export const CLAUDE_CODE_URL_STYLES = ['profile', 'mcp', 'legacy'];
export const claudeCodeUrlStyleProblem = (raw) => (CLAUDE_CODE_URL_STYLES.includes(raw) ? null
  : `${CLAUDE_CODE_URLS_ENV} must be profile, mcp or legacy (got '${raw}')`);
export function claudeCodeUrlStyle() {
  const raw = cfg(CLAUDE_CODE_URLS_ENV, 'profile').trim().toLowerCase();
  const problem = claudeCodeUrlStyleProblem(raw);
  return problem ? fail(problem) : raw;
}
