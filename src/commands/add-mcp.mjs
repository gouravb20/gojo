import fs from 'node:fs';
import { fail, note, say } from '../cli/output.mjs';
import { catalog, resolveMcp } from '../mcp/catalog.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { domainFile, rawDomain } from '../domain/store.mjs';
import { gateWorkspaceTrust, trustContext } from '../services/trust-gate.mjs';
import { ENV_NAME_RE, secretsFile, stateDir, VERSION } from '../core/env.mjs';
import { readSecrets, updateSecrets } from '../core/secrets.mjs';
import { checkRoute, mcpTarget, mcpUp, promptSecret, syncClients } from '../mcp/control.mjs';
import { updateDomain } from '../host/domain-config.mjs';
import { collectTrustSurface, recordOwnEdit } from '../trust.mjs';
export async function run(opts) {
  const arg = opts.positionals[0] || fail('usage: gojo add-mcp <name>[-<env>] [--no-start]');
  const name = resolveMcp(arg);
  const def = catalog()[name];
  const ws = workspaceDir();
  if (!fs.existsSync(ws)) fail(`workspace ${ws} does not exist; run 'gojo clone <workspace-repository>' or 'gojo new' first`);
  if (!rawDomain(ws)) fail(`no domain.json in ${ws}; run 'gojo init' in that directory first`);
  say(`configuring MCP ${name}`);
  // What the workspace already runs must be trusted before we add to it, so a
  // pulled shared edit is never blessed by this command.
  await gateWorkspaceTrust(ws, opts);

  // 1. credentials -> local store outside the workspace (0600, no .bak copies)
  const secPath = secretsFile();
  const stored = readSecrets();
  const entered = {};
  for (const v of def.requiredEnv || []) {
    if (!ENV_NAME_RE.test(v)) fail(`catalog route ${name}: requiredEnv '${v}' is not a valid environment variable name`);
    if (stored[v]) note(`${v}: already stored`);
    else entered[v] = await promptSecret(v);
  }
  // Prompting happens outside the lock; the store is re-read under it so a
  // concurrent gojo's writes are merged, never lost.
  const changed = Object.keys(entered).length > 0;
  if (changed) updateSecrets((store) => { Object.assign(store, entered); });
  if (def.requiredEnv?.length) note(`credentials: ${secPath} (outside the workspace, mode 0600)`);

  // 2. Shared domain: route names only, never credentials.
  const manifestPath = domainFile(ws);
  updateDomain(ws, (manifest) => {
    manifest.mcp = { ...(manifest.mcp || {}), servers: [...new Set([...(manifest.mcp?.servers || []), name])].sort() };
    return manifest;
  });
  note(`domain: ${manifestPath} (run gojo sync --update-lock after this shared change)`);
  // The only change since the gate is the route the user named here: record it,
  // or the client sync below would refuse the user's own edit.
  const surface = collectTrustSurface(trustContext(ws, opts));
  if (surface.resolvable) {
    recordOwnEdit({ stateDir: stateDir(), surface, cliVersion: VERSION });
    note(`trusted the added route ${name} for this workspace (gojo trust --show lists it)`);
  }

  // 3. Register clients even if the user does not want to start the gateway.
  if (opts.noStart) {
    if (!(await syncClients(ws))) process.exitCode = 1;
    note('not starting the gateway (--no-start)');
    return;
  }
  await mcpUp({ force: changed });
  const t = mcpTarget();
  const r = await checkRoute(t, name);
  note(`${r.ok ? 'verified' : 'NOT verified'}: ${name} (${r.detail})`);
  if (!r.ok) process.exitCode = 1;
}
