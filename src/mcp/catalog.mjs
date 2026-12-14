// MCP routes come from every catalog visible to this workspace: gojo's bundled
// base, the active environment, and the workspace's own .gojo/mcp/catalog.json.
// Higher-precedence catalogs keep a colliding route's plain name; the other
// definitions receive deterministic source prefixes. No version is guessed and
// no definition is silently discarded. Credentials stay in ~/.gojo.json.
import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { activeProfileDir, activeProfileName, profileAsset } from '../domain/profiles.mjs';
import { HERE } from '../core/env.mjs';
import { readJson } from '../core/files.mjs';
import { fail } from '../cli/output.mjs';
export const environmentBundleDir = (ws = workspaceDir()) => path.join(activeProfileDir(ws), 'bundles');

export const legacyWorkspaceCatalog = (ws = workspaceDir()) => path.join(ws, '.gojo', 'mcp', 'catalog.json');
export const workspaceCatalog = legacyWorkspaceCatalog;
export const bundledCatalogFile = () => path.join(HERE, 'mcp-catalog.json');

export const catalogServers = (doc) => {
  if (!doc || typeof doc !== 'object') return {};
  // New-format catalogs carry {"servers": {...}, "hooks": {...}}; older ones are flat.
  if (typeof doc.servers === 'object' && !Array.isArray(doc.servers)) return doc.servers;
  const { hooks, ...flat } = doc;
  return flat;
};

export const environmentCatalogFile = (ws = workspaceDir()) => {
  const file = profileAsset('mcp-catalog.json', ws);
  return fs.existsSync(file) ? file : bundledCatalogFile();
};

const routeLabel = (value, fallback) => {
  const label = String(value || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+|[-._]+$/g, '');
  return label || fallback;
};

/** Ordered low to high precedence. Duplicate paths (the base environment) load once. */
export function catalogSources(ws = workspaceDir()) {
  const environment = environmentCatalogFile(ws);
  const candidates = [
    { kind: 'base', label: 'base', file: bundledCatalogFile() },
    { kind: 'environment', label: routeLabel(activeProfileName(ws), 'environment'), file: environment },
    { kind: 'workspace', label: routeLabel(path.basename(path.resolve(ws)), 'workspace'), file: workspaceCatalog(ws) },
  ];
  const found = [];
  const files = new Set();
  for (const source of candidates) {
    const file = path.resolve(source.file);
    if (!fs.existsSync(file) || files.has(file)) continue;
    files.add(file);
    found.push({ ...source, file });
  }
  return found;
}

export const catalogFiles = (ws = workspaceDir()) => catalogSources(ws).map((source) => source.file);

export const environmentCatalog = (ws = workspaceDir()) => catalogServers(readJson(environmentCatalogFile(ws), {}));

/**
 * Resolve all catalogs and the aliases the engine must apply. Plain names are
 * reserved first for the highest-precedence definition. Prefixed aliases avoid
 * every plain name and every earlier alias, adding -2, -3, ... if necessary.
 */
export function resolveCatalog(ws = workspaceDir()) {
  const sources = catalogSources(ws).map((source) => ({ ...source, servers: catalogServers(readJson(source.file, {})) }));
  const occurrences = [];
  const plain = new Set();
  const last = new Map();
  sources.forEach((source, index) => {
    for (const name of Object.keys(source.servers).sort()) {
      plain.add(name);
      last.set(name, index);
      occurrences.push({ source, index, name, def: source.servers[name] });
    }
  });
  const servers = {};
  for (const item of occurrences) if (last.get(item.name) === item.index) servers[item.name] = item.def;
  const used = new Set(plain);
  const aliases = [];
  const warnings = [];
  const losers = occurrences.filter((item) => last.get(item.name) !== item.index)
    .sort((a, b) => a.name.localeCompare(b.name) || b.index - a.index);
  for (const item of losers) {
    const stem = `${item.source.label}-${item.name}`;
    let exposed = stem;
    for (let n = 2; used.has(exposed); n++) exposed = `${stem}-${n}`;
    used.add(exposed);
    servers[exposed] = item.def;
    aliases.push({ file: item.source.file, from: item.name, to: exposed });
    warnings.push(`MCP route '${item.name}' from ${item.source.file} is exposed as '${exposed}' because a higher-precedence catalog uses the plain name`);
  }
  return { sources, servers, aliases, warnings };
}

export const catalog = (ws = workspaceDir()) => resolveCatalog(ws).servers;
export const catalogAliases = (ws = workspaceDir()) => resolveCatalog(ws).aliases;
export const catalogWarnings = (ws = workspaceDir()) => resolveCatalog(ws).warnings;

export const routeKind = (def) => (def.mcpb ? 'mcpb' : def.url ? 'http' : 'stdio');

export function resolveMcp(arg) {
  const cat = catalog();
  if (cat[arg]) return arg;
  const lower = arg.toLowerCase();
  const exact = Object.keys(cat).find((k) => k.toLowerCase() === lower);
  if (exact) return exact;
  const prefixed = Object.keys(cat).filter((k) => k.toLowerCase().startsWith(lower));
  if (prefixed.length === 1) return prefixed[0];
  fail(`unknown MCP '${arg}'. Run 'gojo mcps' to list the ${Object.keys(cat).length} preconfigured servers.`);
}
