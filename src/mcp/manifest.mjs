// One combined, machine-readable description of the MCP routes this workspace
// serves: the gateway's catalog(s) plus this machine's selection and which
// required variables are configured. It is a description, not a probe - it
// works with the gateway stopped and never starts or restarts anything.
//
// It must never carry a credential. Route declarations can hold literal
// values (env, headers, a token in a URL or an argv flag), so those are
// redacted structurally, and the finished document is scrubbed once more
// against every value in the local credential store.
import fs from 'node:fs';
import path from 'node:path';
import { catalog, catalogFiles, routeKind } from './catalog.mjs';
import { manifestMcps } from './selection.mjs';
import { readSecrets } from '../core/secrets.mjs';
import { writeFileAtomic } from '../core/files.mjs';
import { gatewayRunDir } from './gateway.mjs';
import { warn } from '../cli/output.mjs';
import { readGojoSettings } from '../core/settings.mjs';
import { workspaceContaining, workspaceEntries } from '../workspaces.mjs';
import { CLIENT_IDS, clientPlan } from './client-state.mjs';

/** The workspace's registered name (the registry is ~/.gojo/settings.json), else its folder name. */
export function workspaceName(ws) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  try {
    const hit = workspaceContaining(ws, workspaceEntries(readGojoSettings()));
    if (hit?.registered && hit.name && real(hit.path) === real(ws)) return hit.name;
  } catch { /* unreadable registry: fall back to the folder name */ }
  return path.basename(path.resolve(ws));
}

export const REDACTED = '<redacted>';
export const mcpManifestFile = () => path.join(gatewayRunDir(), 'manifest.json');

const SECRET_FLAGS = new Set(['--token', '--access-token', '--api-key', '--apikey', '--password',
  '--secret', '--header', '-H', '--auth', '--authorization', '--bearer', '--bearer-token']);
const SECRET_ASSIGNMENT = /^(--[A-Za-z0-9_-]*(?:token|secret|password|api[-_]?key|auth|header)[A-Za-z0-9_-]*)=(.*)$/i;

/** Strip credentials from a URL: userinfo and token-like query parameters. */
export function redactUrl(value) {
  const text = String(value);
  try {
    const url = new URL(text);
    if (url.username || url.password) { url.username = ''; url.password = ''; }
    for (const key of [...url.searchParams.keys()]) {
      if (/token|secret|password|api[-_]?key|auth|sig/i.test(key)) url.searchParams.set(key, REDACTED);
    }
    return url.toString();
  } catch {
    return text.replace(/\/\/[^/@\s]+@/, '//');
  }
}

/** Redact argv: KEY=VALUE assignments and the values of credential flags. */
export function redactArgv(argv) {
  let hideNext = false;
  return argv.map((arg) => {
    const text = String(arg);
    if (hideNext) { hideNext = false; return REDACTED; }
    if (SECRET_FLAGS.has(text)) { hideNext = true; return text; }
    const flag = SECRET_ASSIGNMENT.exec(text);
    if (flag) return `${flag[1]}=${REDACTED}`;
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(text);
    if (assignment) return `${assignment[1]}=${REDACTED}`;
    return text;
  });
}

/** Replace every known credential value in a manifest fragment. */
function scrubSecrets(value, secrets) {
  if (typeof value === 'string') {
    let out = value;
    for (const secret of secrets) out = out.split(secret).join(REDACTED);
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => scrubSecrets(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubSecrets(v, secrets)]));
  }
  return value;
}

/** Credential values worth scrubbing: the store plus the variables routes ask for. */
function secretValues(cat) {
  const names = new Set();
  for (const def of Object.values(cat)) for (const v of def?.requiredEnv || []) names.add(v);
  const values = [...Object.values(readSecrets()), ...[...names].map((n) => process.env[n])];
  // Short values ("1", "true") would mangle the document without hiding anything.
  return [...new Set(values.filter((v) => typeof v === 'string' && v.length >= 4))].sort((a, b) => b.length - a.length);
}

/**
 * The combined manifest. `target` is an mcpTarget (passed in, so this module
 * stays below the control layer); describe({all}) covers the whole catalog,
 * otherwise only the routes this machine would serve.
 */
export function buildMcpManifest(ws, { target, all = false } = {}) {
  const described = target.describe({ all });
  const cat = catalog(ws);
  const selected = new Set(manifestMcps(ws));
  const store = readSecrets();
  const bundles = described.bundles || {};
  const unavailable = described.unavailable || {};
  // Per-client intent (domain.local.json mcp.clients): the engine serves the
  // console's server x client matrix from this file without running gojo.
  const intent = clientPlan(ws).servers;
  const off = Object.fromEntries(CLIENT_IDS.map((id) => [id, false]));
  const servers = (described.servers || []).map((name) => {
    const def = cat[name] || {};
    const required = [...(def.requiredEnv || [])];
    const bundle = bundles[name];
    const missing = required.filter((v) => !store[v] && !process.env[v]);
    return {
      name,
      kind: bundle ? 'mcpb' : routeKind(def),
      ...(def.url ? { url: redactUrl(def.url) } : {}),
      ...(def.command ? { command: redactArgv(Array.isArray(def.command) ? def.command : [def.command, ...(def.args || [])]) } : {}),
      requiredEnv: required,
      env: Object.keys(def.env || {}),
      enabled: selected.has(name),
      configured: missing.length === 0,
      source: bundle ? 'bundle' : 'profile',
      ...(bundle ? { bundle: Object.fromEntries(['name', 'version', 'type', 'sha256'].filter((k) => bundle[k] !== undefined).map((k) => [k, bundle[k]])) } : {}),
      ...(unavailable[name] ? { unavailable: unavailable[name] } : {}),
      clients: selected.has(name) && intent[name] ? { ...intent[name] } : { ...off },
    };
  });
  return scrubSecrets({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    workspace: { name: workspaceName(ws) },
    fingerprint: described.fingerprint,
    servers,
    unavailable,
    bundles,
  }, secretValues(cat));
}

export const manifestText = (manifest) => `${JSON.stringify(manifest, null, 2)}\n`;

/**
 * Best-effort snapshot next to the gateway's other state. Never fails the
 * operation it follows: a missing python or a broken catalog is a warning.
 */
export function writeMcpManifest(ws, target) {
  try {
    // A workspace without an MCP catalog has nothing to describe: stay quiet
    // instead of warning on every sync.
    if (!catalogFiles(ws).length) return null;
    const file = mcpManifestFile();
    const resolved = typeof target === 'function' ? target() : target;
    writeFileAtomic(file, manifestText(buildMcpManifest(ws, { target: resolved })), { mode: 0o600 });
    return file;
  } catch (e) {
    warn(`MCP manifest not written: ${e.message}`);
    return null;
  }
}
