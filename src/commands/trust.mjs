import fs from 'node:fs';
import path from 'node:path';
import { fail, warn } from '../cli/output.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { canPrompt, collectTrustSurface, compareTrust, describe, notRecordedMessage, readTrust, recordDocument, recordedMessage, recordTrust, revokedMessage, revokeDocument, revokeTrust, showDocument, TrustError, unknownMessage } from '../trust.mjs';
import { stateDir, VERSION } from '../core/env.mjs';
import { maskGitUrl } from '../core/git.mjs';
import { organizationArtifacts } from '../domain/organization.mjs';
import { rawDomain } from '../domain/store.mjs';
import { enableSourceMode, ensureTrustPluginPreparation, trustContext } from '../services/trust-gate.mjs';
import { readTrustMode, writeTrustMode } from '../trust-source.mjs';

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

function modeLine(mode) {
  if (mode.mode !== 'source') return `trust mode: strict${mode.problem ? ` (${mode.problem})` : ''}`;
  return `trust mode: source (changes that match ${mode.branch} on ${mode.origin} are accepted without asking)`;
}

/** The organization's artifacts repository, for information: it is content that gojo never runs, so it is not part of what is trusted. */
function sharedArtifacts(ws) {
  const shared = organizationArtifacts(ws);
  return shared && { repo: maskGitUrl(shared.repo), ref: shared.ref, folder: shared.folder };
}

export async function run(opts) {
  if (opts.show && opts.revoke) fail('gojo trust --show and --revoke are mutually exclusive');
  if (opts.mode !== undefined && !['source', 'strict'].includes(opts.mode)) fail('--mode must be source or strict');
  if (opts.mode && (opts.show || opts.revoke)) fail('--mode cannot be combined with --show or --revoke');
  const ws = opts.workspacePath || workspaceDir();
  const mode = readTrustMode({ stateDir: stateDir(), workspace: realpath(ws) });
  if (opts.revoke) {
    const result = revokeTrust({ stateDir: stateDir(), workspace: path.resolve(ws) });
    if (opts.json) process.stdout.write(`${JSON.stringify(revokeDocument(result.workspace, result.revoked), null, 2)}\n`);
    else process.stdout.write(`${result.revoked ? revokedMessage(result.workspace) : notRecordedMessage(result.workspace)}\n`);
    return;
  }
  if (!rawDomain(ws)) fail(`no domain.json in ${ws}; select a workspace first`);
  if (opts.mode === 'strict') {
    // Tightening only: it never records trust.
    writeTrustMode({ stateDir: stateDir(), workspace: realpath(ws), mode: 'strict' });
    if (opts.json) process.stdout.write(`${JSON.stringify({ workspace: realpath(ws), mode: 'strict' }, null, 2)}\n`);
    else process.stdout.write(`trust mode for ${realpath(ws)} is strict; every change asks again\n`);
    return;
  }
  if (!opts.show) ensureTrustPluginPreparation(ws, opts);
  const surface = collectTrustSurface(trustContext(ws, opts));
  const store = readTrust({ stateDir: stateDir() });
  const comparison = compareTrust(surface, store);
  if (opts.show) {
    const artifacts = sharedArtifacts(ws);
    if (opts.json) process.stdout.write(`${JSON.stringify({ ...showDocument(surface, comparison), mode: mode.mode, ...(mode.mode === 'source' ? { origin: mode.origin, branch: mode.branch } : {}), ...(artifacts ? { artifacts } : {}) }, null, 2)}\n`);
    else {
      for (const line of describe(surface, comparison)) process.stdout.write(`${line}\n`);
      if (artifacts) process.stdout.write(`artifacts repository (content, never run; not part of trust): ${artifacts.repo} @ ${artifacts.ref}${artifacts.folder ? `, folder ${artifacts.folder}/` : ''}\n`);
      process.stdout.write(`${modeLine(mode)}\n`);
    }
    return;
  }
  if (!surface.resolvable) throw new TrustError(unknownMessage(surface.workspace, surface.reasons.join('; ')), 'unknown');
  // Bare `gojo trust` is the one operation allowed to replace a corrupt store.
  // Show the problem first; recordTrust moves the old file aside, never follows it.
  if (store.corrupt) warn(store.corrupt);
  if (canPrompt({ json: Boolean(opts.json) })) for (const line of describe(surface, comparison)) process.stderr.write(`${line}\n`);
  let source = null;
  if (opts.mode === 'source') {
    source = enableSourceMode(ws);
    if (!source.ok) fail(`source trust is not available here: ${source.reason}; the workspace stays strict`);
  }
  recordTrust({ stateDir: stateDir(), surface, trustedBy: 'command', cliVersion: VERSION, replaceCorrupt: true });
  if (opts.json) process.stdout.write(`${JSON.stringify({ ...recordDocument(surface.workspace, surface.digest), ...(source ? { mode: 'source', branch: source.branch } : {}) }, null, 2)}\n`);
  else {
    process.stdout.write(`${recordedMessage(surface.workspace, surface.digest)}\n`);
    if (source) process.stdout.write(`trust mode is source: later changes that match ${source.branch} on origin are accepted without asking\n`);
  }
}
