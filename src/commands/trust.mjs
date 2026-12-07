import path from 'node:path';
import { fail, warn } from '../cli/output.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { canPrompt, collectTrustSurface, compareTrust, describe, notRecordedMessage, readTrust, recordDocument, recordedMessage, recordTrust, revokedMessage, revokeDocument, revokeTrust, showDocument, TrustError, unknownMessage } from '../trust.mjs';
import { stateDir, VERSION } from '../core/env.mjs';
import { rawDomain } from '../domain/store.mjs';
import { ensureTrustPluginPreparation, trustContext } from '../services/trust-gate.mjs';
export async function run(opts) {
  if (opts.show && opts.revoke) fail('gojo trust --show and --revoke are mutually exclusive');
  const ws = opts.workspacePath || workspaceDir();
  if (opts.revoke) {
    const result = revokeTrust({ stateDir: stateDir(), workspace: path.resolve(ws) });
    if (opts.json) process.stdout.write(`${JSON.stringify(revokeDocument(result.workspace, result.revoked), null, 2)}\n`);
    else process.stdout.write(`${result.revoked ? revokedMessage(result.workspace) : notRecordedMessage(result.workspace)}\n`);
    return;
  }
  if (!rawDomain(ws)) fail(`no domain.json in ${ws}; select a workspace first`);
  if (!opts.show) ensureTrustPluginPreparation(ws, opts);
  const surface = collectTrustSurface(trustContext(ws, opts));
  const store = readTrust({ stateDir: stateDir() });
  const comparison = compareTrust(surface, store);
  if (opts.show) {
    if (opts.json) process.stdout.write(`${JSON.stringify(showDocument(surface, comparison), null, 2)}\n`);
    else for (const line of describe(surface, comparison)) process.stdout.write(`${line}\n`);
    return;
  }
  if (!surface.resolvable) throw new TrustError(unknownMessage(surface.workspace, surface.reasons.join('; ')), 'unknown');
  // Bare `gojo trust` is the one operation allowed to replace a corrupt store.
  // Show the problem first; recordTrust moves the old file aside, never follows it.
  if (store.corrupt) warn(store.corrupt);
  if (canPrompt({ json: Boolean(opts.json) })) for (const line of describe(surface, comparison)) process.stderr.write(`${line}\n`);
  recordTrust({ stateDir: stateDir(), surface, trustedBy: 'command', cliVersion: VERSION, replaceCorrupt: true });
  if (opts.json) process.stdout.write(`${JSON.stringify(recordDocument(surface.workspace, surface.digest), null, 2)}\n`);
  else process.stdout.write(`${recordedMessage(surface.workspace, surface.digest)}\n`);
}
