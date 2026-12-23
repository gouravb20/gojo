// MCP servers configured directly in a client (Claude Code, Cursor, Claude
// Desktop, Codex), outside the gojo gateway. The gateway is bound to the user and the
// environment, not to a workspace: a server someone set up by hand in a client
// can be moved into the environment's catalog, served by the gateway, and the
// hand-made client entry replaced by the gateway route.
//
// Scopes:
//   user       ~/.claude.json mcpServers (Claude Code user scope), Cursor
//              ~/.cursor/mcp.json, Claude Desktop's config, Codex config.toml
//   workspace  <ws>/.mcp.json, <ws>/.cursor/mcp.json and Claude Code's
//              per-project entries (~/.claude.json projects[<ws>].mcpServers)
//
// Client definitions often carry credentials (env values, an Authorization
// header, a token in a URL or argv). Converting one to a catalog route moves
// every such value into the local credential store and leaves only a ${VAR}
// reference in the route: values are never printed and never written to the
// environment, the workspace or a log.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cfg, ENV_NAME_RE, HERE } from '../core/env.mjs';
import { spawnSync } from 'node:child_process';
import { readJson, writeFileAtomic } from '../core/files.mjs';
import { gatewayRouteForm, gatewayUrlParts } from './gateway.mjs';

export const USER = 'user';
export const WORKSPACE = 'workspace';

/** Claude Code's own config file: $CLAUDE_CONFIG_DIR/.claude.json, else ~/.claude.json. */
export function claudeUserConfigFile() {
  const dir = cfg('CLAUDE_CONFIG_DIR', '');
  return dir ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json');
}

/** Claude Desktop's config, at the same place the gateway's client sync writes it. */
export function claudeDesktopConfigFile() {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude', 'claude_desktop_config.json');
}

export const cursorUserConfigFile = () => path.join(os.homedir(), '.cursor', 'mcp.json');
export const codexUserConfigFile = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');

/**
 * Where each scope's client servers live. `keys` is the path to the
 * mcpServers object inside the file. Claude Code comes first: when the same
 * name is defined differently in several clients, its definition is kept.
 */
export function clientSources(ws, scope) {
  if (scope === USER) {
    return [
      { client: 'Claude Code', file: claudeUserConfigFile(), keys: ['mcpServers'] },
      { client: 'Cursor', file: cursorUserConfigFile(), keys: ['mcpServers'] },
      { client: 'Claude Desktop', file: claudeDesktopConfigFile(), keys: ['mcpServers'] },
      { client: 'Codex', file: codexUserConfigFile(), keys: ['mcpServers'], format: 'codex' },
    ];
  }
  const abs = path.resolve(ws);
  return [
    { client: 'Claude Code (project)', file: path.join(abs, '.mcp.json'), keys: ['mcpServers'] },
    { client: 'Claude Code (local)', file: claudeUserConfigFile(), keys: ['projects', abs, 'mcpServers'] },
    { client: 'Cursor (project)', file: path.join(abs, '.cursor', 'mcp.json'), keys: ['mcpServers'] },
  ];
}

const dig = (doc, keys) => keys.reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), doc);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Every URL a client definition points at: `url`, plus http(s) arguments (mcp-remote). */
function definitionUrls(def) {
  const urls = [];
  if (typeof def?.url === 'string') urls.push(def.url);
  for (const arg of Array.isArray(def?.args) ? def.args : []) if (typeof arg === 'string' && /^https?:\/\//.test(arg)) urls.push(arg);
  return urls;
}

/**
 * True for an entry that looks like one gojo's gateway wrote: a loopback http
 * URL, any port, whose path is /profile/<any profile>/mcp/<name> (0.39 on),
 * /mcp/<name> (every client before 0.39) or the deprecated /<name> alias. Those
 * are gateway routes, not servers to move. Deliberately loose (the parsed,
 * normalized path, a trailing slash ignored): it only guards gojo mcp move, where
 * accepting too much refuses a move. Never use it to decide what to write or
 * remove; isGatewayEntryAt and gatewayOwnedForms match raw strings like the engine.
 */
export function isGatewayEntry(name, def) {
  return definitionUrls(def).some((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' && LOOPBACK.has(url.hostname)
        && gatewayRouteForm(url.pathname.replace(/\/+$/, ''), name) !== null;
    } catch { return false; }
  });
}

/**
 * True for an entry that points at THIS gateway (`base`, e.g.
 * http://127.0.0.1:3100: any loopback host, same port) under a form that
 * reaches the route there: /mcp/<name>, the /<name> alias, or
 * /profile/<profile>/mcp/<name>, the path matched as a raw string (see
 * gatewayUrlParts and gatewayRouteForm). With `profile` given, a profile-form
 * entry counts only for that profile (the gateway refuses another profile's,
 * so it is not registered); without it, any profile. Used to report what a
 * client really has registered.
 */
export function isGatewayEntryAt(name, def, base, { profile } = {}) {
  let want;
  try { want = new URL(base); } catch { return false; }
  const wantPort = want.port || (want.protocol === 'https:' ? '443' : '80');
  return definitionUrls(def).some((value) => {
    const parts = gatewayUrlParts(value);
    const form = parts && parts.port === wantPort ? gatewayRouteForm(parts.path, name) : null;
    return Boolean(form) && (form.form !== 'profile' || profile === undefined || form.profile === profile);
  });
}

/**
 * The address forms of an entry's URLs that the engine's client sync treats as
 * its own for route `name` at `base`: exactly `${base}/<name>`, `${base}/mcp/<name>`
 * or `${base}/profile/<q>/mcp/<name>` (engine _owned_route_url). Only these
 * does gojo mcp clients move or remove.
 */
export function gatewayOwnedForms(name, def, base) {
  const prefix = String(base).replace(/\/+$/, '');
  return definitionUrls(def).flatMap((value) => {
    if (!value.startsWith(`${prefix}/`) || !gatewayUrlParts(value)) return [];
    const form = gatewayRouteForm(value.slice(prefix.length), name);
    return form ? [form] : [];
  });
}

/** Codex's MCP servers (config.toml) as client definitions; {} when the file is absent or unreadable. */
export function readCodexServers(file = codexUserConfigFile()) {
  const { ok, doc } = readClientFile({ file, format: 'codex' });
  const servers = ok ? doc.mcpServers : null;
  return servers && typeof servers === 'object' && !Array.isArray(servers) ? servers : {};
}

function codexAdapter(file, operation, name = '') {
  const engine = path.join(HERE, 'mcp', 'engine.py');
  const args = ['-I', engine, '--codex-config', file, operation];
  if (name) args.push(name);
  for (const python of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    const result = spawnSync(python, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (!result.error) return result;
  }
  return null;
}

/** `{ ok, doc }` for a client config file; a missing or unreadable file is skipped. */
function readClientFile(source) {
  const { file } = source;
  try {
    if (!fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink()) return { ok: false };
    if (source.format === 'codex') {
      const result = codexAdapter(file, '--codex-list');
      if (result?.status !== 0) return { ok: false };
      const doc = JSON.parse(result.stdout);
      return doc && typeof doc === 'object' && !Array.isArray(doc) ? { ok: true, doc } : { ok: false };
    }
    const doc = readJson(file, null);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? { ok: true, doc } : { ok: false };
  } catch { return { ok: false }; }
}

/**
 * Servers configured directly in this scope's clients, gateway routes
 * excluded. One row per name: `{ name, scope, kind, clients: [{client, file,
 * keys}], def, differs }`, where `def` is the kept (Claude Code first)
 * definition and `differs` says another client defines it differently.
 */
export function discoverClientServers(ws, scope = USER) {
  const byName = new Map();
  for (const source of clientSources(ws, scope)) {
    const { ok, doc } = readClientFile(source);
    if (!ok) continue;
    const servers = dig(doc, source.keys);
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    for (const [name, def] of Object.entries(servers)) {
      if (!def || typeof def !== 'object' || isGatewayEntry(name, def)) continue;
      const row = byName.get(name);
      if (!row) {
        byName.set(name, { name, scope, kind: serverKind(def), clients: [source], def, differs: false });
        continue;
      }
      row.clients.push(source);
      if (JSON.stringify(row.def) !== JSON.stringify(def)) row.differs = true;
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const serverKind = (def) => (typeof def?.url === 'string' ? 'http' : def?.command ? 'stdio' : 'unknown');

const SECRET_FLAG = /^(?:--?(?:token|access-token|api-key|apikey|password|secret|auth|authorization|bearer|bearer-token|key)|-H|--header)$/i;
const SECRET_ASSIGNMENT = /^(--[A-Za-z0-9_-]*(?:token|secret|password|api[-_]?key|auth|key)[A-Za-z0-9_-]*)=(.+)$/i;
const SECRET_QUERY = /token|secret|password|api[-_]?key|auth|sig|key/i;
const isReference = (value) => /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}$/.test(value);
const referenced = (value) => [...String(value).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
const upperName = (text) => {
  const s = String(text).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[A-Z_]/.test(s) ? s : `V_${s}`;
};

/**
 * Convert a client definition into a catalog route. Every value that may be a
 * credential (env values, header values, URL userinfo and token-like query
 * parameters, credential argv values) becomes a ${VAR} reference; the values
 * are returned in `secrets` for the local credential store. `store` is the
 * current credential store: a name it already holds with a different value is
 * not clobbered, the variable gets the route's prefix instead.
 * Returns `{ route, secrets, notes }`.
 */
export function convertClientServer(name, def, { store = {} } = {}) {
  const prefix = upperName(name);
  const secrets = {};
  const notes = [];
  const required = new Set();
  // ${VAR} references the client already used: the gateway passes them
  // through from its own environment, so they are reported, not required.
  const references = new Set();
  const taken = (v, value) => (Object.hasOwn(store, v) && store[v] !== value) || (Object.hasOwn(secrets, v) && secrets[v] !== value);
  const variable = (preferred, value) => {
    let v = ENV_NAME_RE.test(preferred) ? preferred : upperName(preferred);
    if (taken(v, value)) v = v.startsWith(`${prefix}_`) ? v : `${prefix}_${v}`;
    for (let i = 2; taken(v, value); i += 1) v = `${prefix}_${upperName(preferred)}_${i}`;
    secrets[v] = value;
    required.add(v);
    return v;
  };
  const route = {};

  if (typeof def.url === 'string') {
    let url = def.url;
    try {
      const u = new URL(def.url);
      let changed = false;
      if (u.username || u.password) {
        const v = variable(`${prefix}_URL_CREDENTIALS`, decodeURIComponent(`${u.username}${u.password ? `:${u.password}` : ''}`));
        u.username = ''; u.password = '';
        url = u.toString().replace('://', `://\${${v}}@`);
        changed = true;
      }
      const params = [...u.searchParams.entries()];
      if (params.some(([k]) => SECRET_QUERY.test(k))) {
        const base = new URL(changed ? url.replace(/\$\{[^}]+\}@/, '') : u.toString());
        const userinfo = changed ? /:\/\/(\$\{[^}]+\}@)/.exec(url)[1] : '';
        const query = params.map(([k, value]) => {
          if (!SECRET_QUERY.test(k) || isReference(value)) return `${encodeURIComponent(k)}=${value}`;
          return `${encodeURIComponent(k)}=\${${variable(`${prefix}_${upperName(k)}`, value)}}`;
        }).join('&');
        url = `${base.protocol}//${userinfo}${base.host}${base.pathname}?${query}${base.hash}`;
      }
    } catch { /* not a parseable URL: kept as written */ }
    route.url = url;
    if (def.type && !['http', 'streamable-http', 'streamableHttp'].includes(def.type)) {
      notes.push(`${name}: the client used transport '${def.type}'; the gateway proxies streamable HTTP, so check it works once moved`);
    }
    const headers = def.headers && typeof def.headers === 'object' ? def.headers : {};
    if (Object.keys(headers).length) {
      route.headers = {};
      for (const [h, value] of Object.entries(headers)) {
        const text = String(value);
        if (isReference(text)) { route.headers[h] = text; referenced(text).forEach((v) => references.add(v)); continue; }
        const bearer = /^Bearer\s+(.+)$/i.exec(text);
        if (bearer && !isReference(bearer[1])) route.headers[h] = `Bearer \${${variable(`${prefix}_TOKEN`, bearer[1])}}`;
        else if (bearer) { route.headers[h] = text; referenced(text).forEach((v) => references.add(v)); }
        else route.headers[h] = `\${${variable(`${prefix}_${upperName(h)}`, text)}}`;
      }
    }
  } else if (def.command) {
    const argv = [...(Array.isArray(def.command) ? def.command : [def.command]), ...(Array.isArray(def.args) ? def.args : [])].map(String);
    const out = [];
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      const assignment = SECRET_ASSIGNMENT.exec(arg);
      if (i > 0 && assignment && !isReference(assignment[2])) {
        out.push(`${assignment[1]}=\${${variable(`${prefix}_${upperName(assignment[1])}`, assignment[2])}}`);
      } else if (i > 0 && SECRET_FLAG.test(arg) && i + 1 < argv.length && !isReference(argv[i + 1])) {
        out.push(arg);
        const value = argv[i + 1];
        const bearer = /^(Authorization:\s*Bearer\s+)(.+)$/i.exec(value);
        out.push(bearer ? `${bearer[1]}\${${variable(`${prefix}_TOKEN`, bearer[2])}}` : `\${${variable(`${prefix}_${upperName(arg)}`, value)}}`);
        i += 1;
      } else {
        out.push(arg);
        referenced(arg).forEach((v) => references.add(v));
      }
    }
    route.command = out;
    const env = def.env && typeof def.env === 'object' ? def.env : {};
    if (Object.keys(env).length) {
      route.env = {};
      for (const [k, value] of Object.entries(env)) {
        const text = String(value);
        if (text === '' || isReference(text)) { route.env[k] = text; referenced(text).forEach((v) => references.add(v)); continue; }
        route.env[k] = `\${${variable(k, text)}}`;
      }
    }
    if (def.cwd) notes.push(`${name}: the client's working directory (cwd) is machine-specific and was not copied`);
  } else {
    notes.push(`${name}: neither a url nor a command; not converted`);
    return { route: null, secrets: {}, notes };
  }
  if (required.size) route.requiredEnv = [...required].sort();
  if (references.size) notes.push(`${name}: keeps the reference(s) ${[...references].sort().map((v) => `\${${v}}`).join(', ')}; the gateway reads them from its environment or the credential store`);
  return { route, secrets, notes };
}

/** Variable NAMES a definition needs once moved (never values). */
export function variableNamesOf(name, def) {
  return convertClientServer(name, def, { store: {} }).route?.requiredEnv || [];
}

/**
 * Remove one server from every client file that defines it, after writing a
 * timestamped backup of each file next to it. Returns the edited files.
 */
export function removeClientEntries(row) {
  const edited = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const source of row.clients) {
    const { ok, doc } = readClientFile(source);
    if (!ok) continue;
    const servers = dig(doc, source.keys);
    if (!servers || !Object.hasOwn(servers, row.name)) continue;
    const backup = `${source.file}.gojo-${stamp}.bak`;
    if (!edited.some((e) => e.file === source.file)) {
      fs.copyFileSync(source.file, backup);
      fs.chmodSync(backup, fs.statSync(source.file).mode & 0o777);
    }
    const mode = fs.statSync(source.file).mode & 0o777;
    if (source.format === 'codex') {
      const result = codexAdapter(source.file, '--codex-remove', row.name);
      if (result?.status !== 0) throw new Error(`could not update Codex config ${source.file}; it was left untouched`);
    } else {
      delete servers[row.name];
      writeFileAtomic(source.file, `${JSON.stringify(doc, null, 2)}\n`, { mode });
    }
    edited.push({ file: source.file, backup, client: source.client });
  }
  return edited;
}
