import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { fail, note, paint, say, softly, warn } from '../cli/output.mjs';
import { askText } from '../cli/prompt.mjs';
import { rawDomain } from '../domain/store.mjs';
import { activeProfileName, copyProfileContents, namedProfile, profilePackageProblems, workspaceProfileDir } from '../domain/profiles.mjs';
import { readJson, readJsonStrict, writeJson } from '../core/files.mjs';
import { KNOWN_TOOLS, installForPlatform, probeTool } from '../core/tools.mjs';
import { USER, discoverClientServers, variableNamesOf } from '../mcp/client-servers.mjs';
import { moveClientServers } from '../mcp/move.mjs';
import { assertWorkspaceStillTrusted } from '../services/trust-gate.mjs';

/**
 * `gojo init-profile`: a deterministic inventory of the machine's CLIs and of
 * the MCP servers you configured yourself in your clients, written out as a
 * new environment. No model and no guessing: the tools are a fixed public
 * catalog (plus whatever the source profile already declares, which is how an
 * organization's own CLIs get in). MCP servers come from your user-scope
 * client configs only - never a workspace's - because the gateway serves the
 * environment for the user, not for one workspace; you choose which of them
 * move into the new environment. Nothing is installed here, and a shared
 * environment's own check commands run only once the workspace is trusted.
 */

/**
 * Parse an answer to "which servers": a comma list, `all` or `none` (blank is
 * none). Returns { names } or { error }.
 */
export function parseServerChoice(answer, available) {
  const text = String(answer || '').trim();
  if (!text || text === 'none') return { names: [] };
  if (text === 'all') return { names: [...available] };
  const names = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  const unknown = names.filter((n) => !available.includes(n));
  return unknown.length ? { error: `not among your client MCP servers: ${unknown.join(', ')}` } : { names };
}

/** True when the workspace's current trust record covers what it would run. */
function workspaceTrusted(ws) {
  try { softly(() => assertWorkspaceStillTrusted(ws)); return true; } catch { return false; }
}

export async function run(opts) {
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
  const known = KNOWN_TOOLS.map((t) => ({ ...t, ...(declared.get(t.name) || {}) }));
  for (const [toolName, tool] of declared) if (!KNOWN_TOOLS.some((t) => t.name === toolName)) known.push(tool);
  // The agent CLIs are a team's choice: they are reported, and belong in the
  // workspace's domain.json `tools`, never in the environment.
  const strip = ({ scope, ...rest }) => rest;
  const tools = known.filter((t) => t.scope !== 'workspace').map(strip);
  const workspaceOnly = known.filter((t) => t.scope === 'workspace');

  // A workspace environment is shared content: its own check commands run only
  // when it is the active environment of a trusted workspace (the trust review
  // lists them). Until then a catalog tool is probed with the catalog's own
  // check and the environment's other tools are listed, not run.
  const reviewed = source.info.kind !== 'workspace' || (from === activeProfileName(ws) && workspaceTrusted(ws));
  const report = [...tools, ...workspaceOnly].map((tool) => {
    const base = { scope: tool.scope === 'workspace' ? 'workspace' : 'environment', install: installForPlatform(tool.install) || null, hint: tool.hint || '' };
    const catalog = KNOWN_TOOLS.find((t) => t.name === tool.name);
    if (reviewed || !declared.has(tool.name)) return { ...probeTool(tool), ...base };
    if (catalog) return { ...probeTool(catalog), ...base };
    return { name: tool.name, present: null, version: '', unchecked: true, ...base };
  });
  const present = report.filter((r) => r.present);
  const missing = report.filter((r) => r.present === false);
  const unchecked = report.filter((r) => r.unchecked);
  // Only servers configured in your own (user-scope) clients: a workspace's
  // client entries belong to that workspace and are moved with gojo mcp move.
  const servers = discoverClientServers(ws, USER).map((row) => ({ ...row, requiredEnv: variableNamesOf(row.name, row.def) }));

  say(`tools on this machine: ${present.length} present, ${missing.length} missing${unchecked.length ? `, ${unchecked.length} not checked` : ''} (${report.length} known)`);
  const width = Math.max(10, ...report.map((r) => r.name.length));
  for (const r of report) {
    const where = r.scope === 'workspace' ? '  [workspace: declare in domain.json tools]' : '';
    const status = r.unchecked ? paint(process.stdout, 'yellow', 'not checked')
      : r.present ? paint(process.stdout, 'green', r.version || 'present') : paint(process.stdout, ['bold', 'red'], 'missing');
    note(`${r.name.padEnd(width)} ${status}${!r.present && r.install ? `  ->  ${r.install.join(' ')}` : ''}${where}`);
  }
  if (unchecked.length) note(`${unchecked.map((r) => r.name).join(', ')}: not checked - ${from} is a shared environment whose commands run only after review (gojo trust --show, then gojo trust)`);
  say(`MCP servers in your clients (user scope, not via the gateway): ${servers.length}`);
  for (const row of servers) {
    note(`${row.name.padEnd(24)} ${row.kind.padEnd(6)} ${row.clients.map((c) => c.client).join(', ')}${row.requiredEnv.length ? `  needs ${row.requiredEnv.join(', ')}` : ''}`);
  }

  if (opts.json) {
    const mcp = servers.map((row) => ({ name: row.name, kind: row.kind, clients: row.clients.map((c) => c.client), requiredEnv: row.requiredEnv }));
    process.stdout.write(`${JSON.stringify({ tools: report, mcp, source: from }, null, 2)}\n`);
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
  manifest.description = `${name} environment (tools and MCP servers detected on this machine)`;
  manifest.version = '0.1.0';
  manifest.tools = tools;
  writeJson(path.join(dest, 'gojo.json'), manifest, false);

  const problems = profilePackageProblems(dest);
  if (problems.length) fail(`created profile is invalid: ${problems.join('; ')}`);

  // Which of your own client MCP servers become part of the environment.
  const available = servers.map((row) => row.name);
  let chosen = [];
  if (opts.mcp !== undefined) {
    const parsed = parseServerChoice(opts.mcp, available);
    if (parsed.error) fail(`--mcp: ${parsed.error}`);
    chosen = parsed.names;
  } else if (available.length && process.stdin.isTTY && !opts.yes) {
    for (;;) {
      const parsed = parseServerChoice(await askText(`Move which of your MCP servers into ${name}? (comma-separated, all, none)`, 'none'), available);
      if (!parsed.error) { chosen = parsed.names; break; }
      warn(parsed.error);
    }
  }
  if (chosen.length) {
    await moveClientServers({ ws, rows: servers.filter((row) => chosen.includes(row.name)), profileDir: dest, profileName: name });
    note(`your client entries are unchanged; once this workspace uses ${name} (gojo profile use ${name}), run gojo mcp move ${chosen.join(' ')} to enable them and replace the client entries with gateway routes`);
  } else if (available.length) {
    note(`no MCP servers moved; move one later with gojo mcp move <name> in a workspace that uses ${name}`);
  }

  const finalProblems = profilePackageProblems(dest);
  if (finalProblems.length) fail(`created profile is invalid: ${finalProblems.join('; ')}`);
  say(`created ${name} (from ${from}) at ${dest}`);
  const missingHere = missing.filter((r) => r.scope !== 'workspace');
  if (missingHere.length) {
    note(`${missingHere.length} environment tool(s) are not installed here; gojo setup will offer to install them on each platform`);
    for (const r of missingHere.filter((t) => !t.install)) warn(`${r.name}: no automatic install on ${process.platform}${r.hint ? ` - ${r.hint}` : ''}`);
  }
  note(`agent CLIs (${workspaceOnly.map((t) => t.name).join(', ')}) are not written into the environment: declare the one your team uses in domain.json tools`);
  note(`next: gojo profile use ${name} (switches this workspace), then gojo setup`);
  note('the new environment is shared content: review it and commit it so the team gets the same tools');
}
