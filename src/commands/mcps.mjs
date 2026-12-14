import { fail, note, say, warn } from '../cli/output.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { mcpInventory } from '../mcp/control.mjs';
import { activeProfileName } from '../domain/profiles.mjs';
import { catalogSources, catalogWarnings } from '../mcp/catalog.mjs';
export function run(opts = { positionals: [] }) {
  const filter = opts.positionals?.[0] || 'all';
  const views = { all: () => true, available: () => true, needed: (r) => r.needed, configured: (r) => r.configured,
    missing: (r) => r.needed && !r.configured };
  if (!views[filter]) fail(`usage: gojo mcps [available|needed|configured|missing]`);
  const ws = workspaceDir();
  const { rows, unknown } = mcpInventory(ws);
  const env = activeProfileName(ws);
  const needed = rows.filter((r) => r.needed).length;
  const configured = rows.filter((r) => r.configured).length;
  const catalogs = catalogSources(ws).map((source) => ({ kind: source.kind, label: source.label, file: source.file }));
  const aliases = catalogWarnings(ws);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ environment: env, catalogs, aliases, available: rows.length, needed, configured, unknown, servers: rows.filter(views[filter]) }, null, 2)}\n`);
    return;
  }
  say(`MCP servers from ${catalogs.length} catalog(s), environment ${env}: ${rows.length} available, ${needed} needed by this workspace, ${configured} configured on this machine`);
  for (const warning of aliases) warn(warning);
  for (const r of rows.filter(views[filter])) {
    const state = r.unavailable ? `unavailable here: ${r.unavailable}`
      : r.configured ? (r.needed ? 'configured' : 'configured (not needed by this workspace)')
      : r.needed ? `NEEDED, not configured${r.missing.length ? ` (missing ${r.missing.join(', ')})` : ''}: gojo add-mcp ${r.name}`
      : '';
    note(`${r.name.padEnd(32)} ${r.kind.padEnd(5)} ${(r.needed ? 'needed' : '-').padEnd(7)} ${(r.bundle || '').padEnd(22)} ${state}`);
  }
  for (const n of unknown) warn(`domain.json needs MCP '${n}', which environment ${env} does not provide`);
}
