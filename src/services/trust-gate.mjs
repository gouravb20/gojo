// The context deliberately uses the same fallbacks as the real sync path. Git
// plugin resolutions come from the prepare phase; without them collection
// fails closed instead of trusting a mutable ref.
import path from 'node:path';
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { activeProfileName, deepMerge, profileDeclaration, resolveProfile } from '../domain/profiles.mjs';
import { domainLockFile, rawDomain, readDomainLocal, readDomainLock } from '../domain/store.mjs';
import { gojoConfigHome, readGojoSettings, updateGojoSettings } from '../core/settings.mjs';
import { fail, invocation, softly, warn } from '../cli/output.mjs';
import { catalogAliases, catalogSources } from '../mcp/catalog.mjs';
import { pluginConfig } from '../domain/plugin-config.mjs';
import { manifestMcps } from '../mcp/selection.mjs';
import { readSecrets } from '../core/secrets.mjs';
import { prefetchLockedPluginSources, preparedPluginSurfaces, preparePlugins, stagedPluginResolutions } from '../plugins/stage.mjs';
import { stateDir, VERSION } from '../core/env.mjs';
import { evaluateSourceTrust, readTrustMode, sourceEligibility, writeTrustMode } from '../trust-source.mjs';
import { workspaceIdentity } from '../identity.mjs';
import { assertStillTrusted, assertTrusted, canPrompt, collectTrustSurface, migrateExistingWorkspaces, migrationCandidates, migrationPendingWarning, nextMigrationSettings, recordTrust, resumeChangedMessage, TrustError, unknownMessage } from '../trust.mjs';
import { workspaceEntries } from '../workspaces.mjs';
export function trustProfile(ws, { migration = false } = {}) {
  const declaration = profileDeclaration(ws) || { name: activeProfileName(ws), source: 'auto' };
  const gitBacked = !['auto', 'bundled', 'home', 'workspace'].includes(declaration.source);
  if (migration && gitBacked) {
    // Upgrade migration is inspection-only: use an already locked/cached Git
    // profile, never fetch whatever the shared ref points at now.
    const locked = readDomainLock(ws, false)?.profile;
    const commit = locked?.name === declaration.name && locked.source === 'git' && locked.ref === (declaration.ref || 'HEAD')
      ? locked.commit : null;
    const dir = commit ? path.join(gojoConfigHome(), 'cache', 'profiles', commit) : '';
    if (!dir || !fs.existsSync(path.join(dir, 'gojo.json'))) {
      fail(`Git profile ${declaration.name} is not resolved in the local cache`);
    }
    return { name: declaration.name, kind: 'git', dir, ref: declaration.ref || 'HEAD', commit, url: declaration.source };
  }
  const resolved = resolveProfile(ws);
  return {
    name: declaration.name, kind: resolved.info.kind, dir: resolved.dir,
    ref: resolved.info.ref || undefined, commit: resolved.info.commit || undefined,
    url: gitBacked ? declaration.source : undefined,
  };
}

export function trustContext(ws, opts = invocation.options, extras = {}) {
  const raw = rawDomain(ws) || {};
  // ignoreLocal computes the surface of the committed domain alone, so source
  // trust can tell what domain.local.json adds on top of the shared workspace.
  const domain = extras.ignoreLocal ? raw : deepMerge(raw, readDomainLocal(ws));
  return {
    workspace: path.resolve(ws),
    profile: trustProfile(ws, extras),
    domain,
    catalogs: catalogSources(ws).map((source) => ({
      file: source.file,
      aliases: Object.fromEntries(catalogAliases(ws).filter((alias) => alias.file === source.file).map((alias) => [alias.from, alias.to])),
    })),
    plugins: pluginConfig(ws),
    selectedRoutes: extras.ignoreLocal ? (raw.mcp?.servers || []) : manifestMcps(ws),
    secrets: Object.values(readSecrets()),
    pluginResolutions: extras.pluginResolutions || preparedPluginSurfaces.get(path.resolve(ws)) || stagedPluginResolutions(ws),
    options: { noPlugins: Boolean(opts.noPlugins), noMcp: Boolean(opts.noMcp) },
  };
}

export async function askTrust(lines, question) {
  for (const line of lines) process.stderr.write(`${line}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try { return await rl.question(`${question} `); } finally { rl.close(); }
}

export const trustGateOptions = (opts) => ({
  stateDir: stateDir(), cliVersion: VERSION,
  trustFlag: Boolean(opts.trust), interactive: canPrompt({ json: Boolean(opts.json) }),
  json: Boolean(opts.json), ask: askTrust,
  // gojo clone shows a short summary (default yes) unless --review asks for the full list.
  consent: opts.cloneConsent && !opts.review ? 'summary' : 'full',
  print: (line) => process.stderr.write(`${line}\n`),
});

const canonicalPath = (p) => { try { return fs.realpathSync(p); } catch { return p; } };

/**
 * The source-trust check for one workspace, or null when it is not in source
 * mode. The hook is cheap until a change is found: the remote fetch, the raw
 * surface and the content comparison only run when the gate would ask.
 */
export function sourceAcceptFor(ws, opts = invocation.options, extras = {}) {
  const workspace = canonicalPath(path.resolve(ws));
  if (readTrustMode({ stateDir: stateDir(), workspace }).mode !== 'source') return null;
  return async (surface, comparison) => {
    let commonBranch = null;
    try { commonBranch = workspaceIdentity(rawDomain(ws) || {}).commonBranch; } catch { /* no usable team name: use the current branch */ }
    let rawSurface;
    try { rawSurface = collectTrustSurface(trustContext(ws, opts, { ...extras, ignoreLocal: true })); } catch (e) {
      return { ok: false, active: true, reason: `the committed workspace cannot be evaluated: ${e.message}` };
    }
    const context = trustContext(ws, opts, extras);
    const lock = fs.existsSync(domainLockFile(ws)) ? readDomainLock(ws, false) : null;
    const verdict = evaluateSourceTrust({
      workspace: surface.workspace, stateDir: stateDir(), commonBranch, surface, rawSurface, comparison,
      profile: context.profile, lock,
    });
    if (verdict.ok) {
      verdict.accepted = () => {
        try {
          writeTrustMode({ stateDir: stateDir(), workspace: surface.workspace, mode: 'source', origin: verdict.origin, branch: verdict.branch, acceptedCommit: verdict.commit });
        } catch { /* the record is the trust; this is bookkeeping */ }
      };
    }
    return verdict;
  };
}

/** Set a workspace to source mode for its current origin and team branch (a human decision). */
export function enableSourceMode(ws) {
  const workspace = canonicalPath(path.resolve(ws));
  const commonBranch = workspaceIdentity(rawDomain(ws) || {}).commonBranch;
  const eligible = sourceEligibility(workspace, commonBranch);
  if (!eligible.ok) return eligible;
  writeTrustMode({ stateDir: stateDir(), workspace, mode: 'source', origin: eligible.origin, branch: eligible.branch });
  return { ok: true, origin: eligible.origin, branch: eligible.branch };
}

/**
 * Quietly apply source trust before a path that only reads the trust record
 * (finish --apply checks test commands against it). Never prompts, never
 * throws: when source trust does not apply, the caller's own check decides.
 */
export async function refreshSourceTrust(ws, opts = invocation.options) {
  try {
    const accept = sourceAcceptFor(ws, opts);
    if (!accept) return;
    ensureTrustPluginPreparation(ws, opts);
    await assertTrusted(trustContext(ws, opts), {
      ...trustGateOptions({ ...opts, trust: false, json: true }), interactive: false, sourceAccept: accept,
    });
  } catch { /* an untrusted workspace is reported by the caller */ }
}

export async function gateWorkspaceTrust(ws, opts = invocation.options, extras = {}) {
  // A fresh clone stages its locked Git plugins here: fetch them in parallel first.
  if (!opts.noPlugins && !preparedPluginSurfaces.has(path.resolve(ws)) && fs.existsSync(domainLockFile(ws))) {
    await prefetchLockedPluginSources(ws, readDomainLock(ws, false));
  }
  ensureTrustPluginPreparation(ws, opts);
  if (opts.recordCreationTrust) {
    const surface = collectTrustSurface(trustContext(ws, opts, extras));
    if (!surface.resolvable) throw new TrustError(unknownMessage(surface.workspace, surface.reasons.join('; ')), 'unknown');
    recordTrust({ stateDir: stateDir(), surface, trustedBy: opts.trust ? 'flag' : 'new', cliVersion: VERSION });
    return assertStillTrusted(trustContext(ws, opts, extras), { stateDir: stateDir() });
  }
  try {
    return await assertTrusted(trustContext(ws, opts, extras), { ...trustGateOptions(opts), sourceAccept: sourceAcceptFor(ws, opts, extras) });
  } catch (e) {
    if (opts.resume && e instanceof TrustError && e.trustCode === 'changed') {
      throw new TrustError(resumeChangedMessage(e.comparison?.workspace || path.resolve(ws)), 'changed', { comparison: e.comparison });
    }
    throw e;
  }
}

export function assertWorkspaceStillTrusted(ws, opts = invocation.options, extras = {}) {
  return assertStillTrusted(trustContext(ws, opts, extras), { stateDir: stateDir() });
}

export function runTrustMigration(cmd) {
  if (!cmd || cmd === 'hook' || cmd === 'help' || invocation.guarded) return;
  const settings = readGojoSettings();
  const entries = workspaceEntries(settings);
  const candidates = migrationCandidates(settings, entries.map((entry) => entry.path));
  if (!candidates.firstRun && !candidates.paths.length) return;
  const byPath = new Map(entries.map((entry) => [path.resolve(entry.path), entry.name]));
  if (!candidates.firstRun) {
    // A pending path is not a second chance to bless whatever content appeared
    // after upgrade. Only the initial snapshot may auto-record; later retries
    // merely drop gone paths and keep asking for explicit review.
    const pending = candidates.paths.filter((workspace) => {
      try { return fs.statSync(workspace).isDirectory(); } catch { return false; }
    });
    for (const workspace of pending) {
      const name = byPath.get(path.resolve(workspace)) || path.basename(workspace);
      warn(migrationPendingWarning(name, 'explicit review is required after the initial upgrade migration'));
    }
    if (pending.length !== candidates.paths.length) {
      updateGojoSettings((current) => nextMigrationSettings(current, { pending }));
    }
    return;
  }
  const migrated = migrateExistingWorkspaces({
    stateDir: stateDir(), cliVersion: VERSION,
    candidates: candidates.paths.map((workspace) => ({
      workspace, name: byPath.get(path.resolve(workspace)) || path.basename(workspace),
      // fail() must throw here: an unavailable profile makes this one
      // workspace pending instead of aborting the whole migration.
      context: () => softly(() => trustContext(workspace, {}, { migration: true })),
    })),
  });
  for (const result of migrated.results) {
    if (result.note) process.stderr.write(`note: ${result.note}\n`);
    if (result.warning) warn(result.warning);
  }
  updateGojoSettings((current) => nextMigrationSettings(current, migrated));
}

export function ensureTrustPluginPreparation(ws, opts = invocation.options) {
  if (opts.noPlugins || preparedPluginSurfaces.has(path.resolve(ws))) return;
  const config = pluginConfig(ws);
  if (!(config.plugins || []).some((plugin) => plugin.kind === 'git-subdir')) return;
  const lock = fs.existsSync(domainLockFile(ws)) ? readDomainLock(ws, false) : null;
  preparePlugins({ ws, lock });
}
