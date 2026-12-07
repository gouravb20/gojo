// A bundle is a route of the environment catalog (mcp-catalog.json). Its file
// lives in the environment's bundles/ directory, so it ships with the
// environment package and is pinned by sha256; the engine unpacks it into
// gojo's state dir and launches it from its manifest. Sensitive and required
// user_config values become ${VARS} resolved from ~/.gojo.json, so the catalog
// never holds a credential. Workspaces pick the routes they need with
// `gojo add-mcp <name>` (domain.json mcp.servers).
import path from 'node:path';
import fs from 'node:fs';
import { gatewayControl } from './control.mjs';
import { fail, invocation, note, warn } from '../cli/output.mjs';
import { bundleCacheRoot, declaredBundleSources, maskRepository, syncBundleSources } from '../mcpb-sources.mjs';
import { readJson, readJsonStrict } from '../core/files.mjs';
import { activeProfileDir, activeProfileInfo, activeProfileName } from '../domain/profiles.mjs';
import { rawDomain } from '../domain/store.mjs';
import { stateDir } from '../core/env.mjs';
import { UserError } from '../errors.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { catalogServers } from './catalog.mjs';
export function inspectBundle(file) {
  const r = gatewayControl().run(['--inspect-bundle', file]);
  if (r.status !== 0) fail((r.stderr || r.stdout || 'not a valid .mcpb bundle').trim().replace(/^gojo-mcp: /, ''));
  return JSON.parse(r.stdout);
}

export const bundleEnvVar = (route, key) =>
  `${route}_${key}`.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');

export function parseSets(list) {
  const out = {};
  for (const item of list || []) {
    const i = item.indexOf('=');
    if (i < 1) fail(`--set expects key=value, got '${item}'`);
    out[item.slice(0, i)] = item.slice(i + 1);
  }
  return out;
}

/** Bundle files are shared by every route with the same build: <name>-<version>-<sha8>.mcpb. */
export const bundleFileName = (b) => `${String(b.name).replace(/[^A-Za-z0-9._-]+/g, '-')}-${String(b.version).replace(/[^A-Za-z0-9._-]+/g, '-')}-${b.sha256.slice(0, 8)}.mcpb`;

export function declaredBundleSourcesFor(ws) {
  return declaredBundleSources(ws, readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}), rawDomain(ws) || {});
}

export function syncDeclaredBundleSources(ws) {
  const sources = declaredBundleSourcesFor(ws);
  if (!sources.length) return [];
  return syncBundleSources({
    sources, stateDir: stateDir(), cacheRoot: bundleCacheRoot(stateDir(), ws, activeProfileDir(ws)),
    inspectBundle, bundleFileName, log: note });
}

/**
 * `new`/`configure`: bundle sources never block the workspace. --no-mcp skips
 * them entirely; otherwise one failing source warns and the rest still sync.
 * fail() must throw (invocation.softErrors) because inspectBundle and the gateway calls
 * inside sync exit the process otherwise.
 */
export function syncBundleSourcesForSetup(ws, opts) {
  let sources;
  try { sources = declaredBundleSourcesFor(ws); } catch (error) {
    if (opts.noMcp) return [];
    warn(`${maskRepository(error.message)}; the workspace is usable, retry with gojo mcp bundle sync`);
    return [];
  }
  if (!sources.length) return [];
  if (opts.noMcp) { note('bundle sources skipped (--no-mcp)'); return []; }
  const previousSoftErrors = invocation.softErrors;
  invocation.softErrors = true;
  try {
    return syncBundleSources({
      sources, stateDir: stateDir(), cacheRoot: bundleCacheRoot(stateDir(), ws, activeProfileDir(ws)),
      inspectBundle, bundleFileName, log: note, nonInteractive: true,
      onSourceError: (source, error) => {
        if (!(error instanceof UserError) && !error?.code) throw error;
        warn(`${maskRepository(error.message)}; the workspace is usable, retry with gojo mcp bundle sync`);
      } });
  } finally { invocation.softErrors = previousSoftErrors; }
}

/** Delete bundle files no route references any more (only *.mcpb directly inside bundles/). */
export function pruneBundleFiles(envDir, doc) {
  const dir = path.join(envDir, 'bundles');
  if (!fs.existsSync(dir)) return [];
  const used = new Set(Object.values(doc.servers).filter((d) => d?.mcpb).map((d) => path.resolve(envDir, d.mcpb)));
  const gone = [];
  for (const f of fs.readdirSync(dir)) {
    const full = path.join(dir, f);
    if (f.endsWith('.mcpb') && fs.statSync(full).isFile() && !used.has(full)) { fs.rmSync(full, { force: true }); gone.push(f); }
  }
  return gone;
}

/** The active environment, writable: bundled with gojo, in ~/.gojo, or in the workspace. */
export function bundleEnvironment() {
  const ws = workspaceDir();
  if (!fs.existsSync(ws)) fail(`workspace ${ws} does not exist; run 'gojo clone <workspace-repository>' or 'gojo new' first`);
  if (!rawDomain(ws)) fail(`no domain.json in ${ws}; run 'gojo init' in that directory first`);
  const dir = activeProfileDir(ws);
  const info = activeProfileInfo(ws);
  if (info.kind === 'git') {
    fail(`environment ${activeProfileName(ws)} comes from git (${info.ref || 'remote'} @ ${String(info.commit || '').slice(0, 12)}); `
      + 'add the bundle in a checkout of that repository and push it - bundles ship with the environment');
  }
  const catFile = path.join(dir, 'mcp-catalog.json');
  const raw = readJsonStrict(catFile, { servers: {} }); // written back below: never replace a corrupt catalog
  const doc = { servers: catalogServers(raw), ...(raw.hooks ? { hooks: raw.hooks } : {}) };
  return { ws, dir, catFile, doc, name: activeProfileName(ws) };
}

/** Map a replaced stdio route's env onto the bundle's user_config (keys are lower-cased env var names). */
export function userConfigFromEnv(b, env) {
  const mapped = {};
  const rest = {};
  for (const [k, v] of Object.entries(env || {})) {
    const key = Object.keys(b.user_config).find((u) => u === k.toLowerCase());
    if (!key) { rest[k] = v; continue; }
    const literal = !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(String(v));
    if (b.user_config[key].sensitive && literal) continue; // never carry a literal secret over
    if (String(b.user_config[key].default) === String(v)) continue; // the bundle's default already says so
    mapped[key] = String(v);
  }
  return { mapped, rest };
}
