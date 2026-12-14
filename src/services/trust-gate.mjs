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
  return {
    workspace: path.resolve(ws),
    profile: trustProfile(ws, extras),
    domain: deepMerge(raw, readDomainLocal(ws)),
    catalogs: catalogSources(ws).map((source) => ({
      file: source.file,
      aliases: Object.fromEntries(catalogAliases(ws).filter((alias) => alias.file === source.file).map((alias) => [alias.from, alias.to])),
    })),
    plugins: pluginConfig(ws),
    selectedRoutes: manifestMcps(ws),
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
  print: (line) => process.stderr.write(`${line}\n`),
});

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
    return await assertTrusted(trustContext(ws, opts, extras), trustGateOptions(opts));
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
