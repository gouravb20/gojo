// Every MCP comes from the environment: its mcp-catalog.json lists the
// available routes and its bundles/ directory holds their .mcpb files, so they
// ship with the environment package (gojo's bundled profiles, or the
// environment's git repository). A workspace only says which of them it needs
// (domain.json mcp.servers); credentials stay in ~/.gojo.json.
import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { activeProfileDir, profileAsset } from '../domain/profiles.mjs';
import { HERE } from '../core/env.mjs';
import { readJson } from '../core/files.mjs';
import { fail } from '../cli/output.mjs';
export const environmentBundleDir = (ws = workspaceDir()) => path.join(activeProfileDir(ws), 'bundles');

export const legacyWorkspaceCatalog = (ws = workspaceDir()) => path.join(ws, '.gojo', 'mcp', 'catalog.json');

export const catalogServers = (doc) => {
  if (!doc || typeof doc !== 'object') return {};
  // New-format catalogs carry {"servers": {...}, "hooks": {...}}; older ones are flat.
  if (typeof doc.servers === 'object' && !Array.isArray(doc.servers)) return doc.servers;
  const { hooks, ...flat } = doc;
  return flat;
};

export const environmentCatalogFile = (ws = workspaceDir()) => {
  const file = profileAsset('mcp-catalog.json', ws);
  return fs.existsSync(file) ? file : path.join(HERE, 'mcp-catalog.json');
};

export const catalogFiles = (ws = workspaceDir()) => [environmentCatalogFile(ws)].filter((f) => fs.existsSync(f));

export const environmentCatalog = (ws = workspaceDir()) => catalogServers(readJson(environmentCatalogFile(ws), {}));

export const catalog = environmentCatalog;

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
