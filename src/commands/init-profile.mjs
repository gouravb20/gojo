import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { rawDomain } from '../domain/store.mjs';
import { activeProfileName, copyProfileContents, namedProfile, profilePackageProblems, workspaceProfileDir } from '../domain/profiles.mjs';
import { readJson, readJsonStrict, writeJson } from '../core/files.mjs';
import { KNOWN_TOOLS, installForPlatform, probeTool } from '../core/tools.mjs';
import { gatewayRunDir } from '../mcp/gateway.mjs';

/**
 * `gojo init-profile`: a deterministic inventory of the machine's CLIs and the
 * gateway's MCP routes, written out as a new environment. No model and no
 * guessing: the tools are a fixed public catalog (plus whatever the source
 * profile already declares, which is how an organization's own CLIs get in),
 * and the routes come from the gateway's combined manifest. Install commands
 * are recorded per platform; nothing is installed here.
 */

/** Routes from the gateway's combined manifest, or null when there is none. */
export function gatewayManifestRoutes(ws) {
  const file = path.join(gatewayRunDir(), 'manifest.json');
  if (!fs.existsSync(file)) return null;
  const doc = readJson(file, null);
  if (!doc || !Array.isArray(doc.servers)) return null;
  return { file, servers: doc.servers };
}

/**
 * A catalog entry carries only the route's shape, never its credentials:
 * url/command/args and the NAMES of the variables it needs. Bundle routes are
 * skipped (a .mcpb and its sha256 pin cannot be rebuilt from a manifest).
 */
export function manifestCatalogEntries(servers) {
  const entries = {};
  const skipped = [];
  for (const server of servers) {
    const name = server?.name;
    if (!name) continue;
    const def = {};
    if (typeof server.url === 'string' && server.url) def.url = server.url;
    if (Array.isArray(server.command) && server.command.length) def.command = server.command;
    if (Array.isArray(server.args) && server.args.length) def.args = server.args;
    if (Array.isArray(server.requiredEnv) && server.requiredEnv.length) def.requiredEnv = server.requiredEnv;
    if (!def.url && !def.command) { skipped.push(name); continue; }
    entries[name] = def;
  }
  return { entries, skipped };
}

export function run(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const domain = rawDomain(ws);
  const name = opts.positionals[0] || '';
  if (name && !/^[A-Za-z0-9._-]+$/.test(name)) fail('profile name may use letters, digits, dot, underscore and dash');
  if (name && !domain) fail(`no domain.json in ${ws}; create the workspace first, or run without a name for a detection report only`);

  const from = opts.from || (domain ? activeProfileName(ws) : 'base');
  const source = namedProfile(ws, from) || fail(`source profile '${from}' was not found (gojo profile list)`);
  const baseManifest = readJson(path.join(source.dir, 'gojo.json'), {});

  // The source profile's own tools (an organization's internal CLIs) are kept
  // and merged over the public catalog entry of the same name.
  const declared = new Map((Array.isArray(baseManifest.tools) ? baseManifest.tools : []).map((t) => [t.name, t]));
  const tools = KNOWN_TOOLS.map((t) => ({ ...t, ...(declared.get(t.name) || {}) }));
  for (const [toolName, tool] of declared) if (!KNOWN_TOOLS.some((t) => t.name === toolName)) tools.push(tool);

  const report = tools.map((tool) => {
    const probe = probeTool(tool);
    return { ...probe, install: installForPlatform(tool.install) || null, hint: tool.hint || '' };
  });
  const present = report.filter((r) => r.present);
  const missing = report.filter((r) => !r.present);
  const manifestRoutes = domain ? gatewayManifestRoutes(ws) : null;

  say(`tools on this machine: ${present.length} present, ${missing.length} missing (${tools.length} declared)`);
  for (const r of report) note(`${r.name.padEnd(10)} ${r.present ? (r.version || 'present') : 'missing'}${!r.present && r.install ? `  ->  ${r.install.join(' ')}` : ''}`);
  if (!manifestRoutes) note('no gateway manifest yet; run gojo mcp manifest to write one (routes are otherwise copied from the source profile)');
  else note(`gateway manifest: ${manifestRoutes.servers.length} MCP route(s) in ${manifestRoutes.file}`);

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ tools: report, mcp: manifestRoutes?.servers || [], source: from }, null, 2)}\n`);
    if (!name) return;
  }
  if (!name) {
    note('create an environment from this: gojo init-profile <name> [--from NAME]');
    return;
  }

  const dest = workspaceProfileDir(ws, name);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) fail(`profile destination is not empty: ${dest}`);
  copyProfileContents(source.dir, dest);
  const manifest = readJsonStrict(path.join(dest, 'gojo.json'), {});
  manifest.name = name;
  manifest.description = `${name} environment (tools and MCP routes detected on this machine)`;
  manifest.version = '0.1.0';
  manifest.tools = tools;
  writeJson(path.join(dest, 'gojo.json'), manifest, false);

  if (manifestRoutes) {
    const { entries, skipped } = manifestCatalogEntries(manifestRoutes.servers);
    if (Object.keys(entries).length) {
      const catalogFile = path.join(dest, 'mcp-catalog.json');
      const catalogDoc = readJson(catalogFile, {});
      catalogDoc.servers = { ...(catalogDoc.servers || {}), ...entries };
      writeJson(catalogFile, catalogDoc, false);
      note(`mcp-catalog.json: ${Object.keys(entries).length} route(s) from the gateway manifest (credentials are never copied)`);
    }
    if (skipped.length) note(`routes left to the source profile (bundle-pinned or shapeless): ${skipped.join(', ')}`);
  }

  const problems = profilePackageProblems(dest);
  if (problems.length) fail(`created profile is invalid: ${problems.join('; ')}`);
  say(`created ${name} (from ${from}) at ${dest}`);
  if (missing.length) {
    note(`${missing.length} tool(s) are not installed here; gojo setup will offer to install them on each platform`);
    for (const r of missing.filter((t) => !t.install)) warn(`${r.name}: no automatic install on ${process.platform}${r.hint ? ` - ${r.hint}` : ''}`);
  }
  note(`next: gojo profile use ${name} (switches this workspace), then gojo setup`);
  note('the new environment is shared content: review it and commit it so the team gets the same tools');
}
