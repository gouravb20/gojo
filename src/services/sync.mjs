import path from 'node:path';
import { workspaceDir } from '../core/workspace.mjs';
import { assertWorkspaceStillTrusted, gateWorkspaceTrust } from './trust-gate.mjs';
import { executePreparedPlugins, haveCmd, prefetchLockedPluginSources, preparePlugins, runApm } from '../plugins/stage.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { activeProfileDir, activeProfileName, refreshProfilesFromSource } from '../domain/profiles.mjs';
import { loadDomain, normalizeRepo, repositoryEntries, SHARED_FOLDERS, slashTrim } from '../domain/load.mjs';
import { cloneRepositories, ensureDomainIgnores, ensureWorkspaceGit, IGNORED_SUBMODULES_TEXT, ignoredRepositorySubmodules, planRepository, registerDeclaredRepositories, syncSubmodules, unregisterUndeclaredRepositories } from '../domain/workspace-git.mjs';
import { VERSION } from '../core/env.mjs';
import { followedItems, runFollowUpdate } from '../repo-follow.mjs';
import { maskTextUrls } from '../core/git.mjs';
import { usernameOverride } from '../core/settings.mjs';
import { ensureSshAccess } from '../ssh/access.mjs';
import { domainFile, domainLockFile, jsonSha256, rawDomain, readDomainLock } from '../domain/store.mjs';
import { readJson, withFileLock, writeJson } from '../core/files.mjs';
import { pluginConfig } from '../domain/plugin-config.mjs';
import { materializeDomainAssets, preflightDomainAssetTargets } from './assets.mjs';
import { assertLockableRepositories, buildDomainLock, lockedRepositoryProblems, lockIdentityProblems, validatePackagePins } from '../domain/lock.mjs';
import { adoptLocalFolders, reconcileSharedFolder, wikiNonMarkdownFiles } from './adoption.mjs';
import { existingRepositoryOriginProblems } from '../domain/repositories.mjs';
import { ensureDomainLayout } from '../domain/layout.mjs';
import { ensureDomainSchemas } from '../domain/schema-files.mjs';
import { syncAgentFiles } from '../agent-files.mjs';
import { offerGojoPlugin } from '../plugins/gojo-install.mjs';
import { mcpUp } from '../mcp/control.mjs';
import { refreshArtifactsMap } from '../mcp/artifacts.mjs';
import { repairArtifactsLink, syncOrganizationArtifacts } from '../org-artifacts.mjs';
import { installForPlatform, mergeTools } from '../core/tools.mjs';
export function syncDomainApmPackages(domain, ws = workspaceDir()) {
  const packages = (domain.skills || []).filter((item) => item.source === 'apm');
  if (!packages.length) return;
  assertWorkspaceStillTrusted(ws);
  if (!haveCmd('apm')) fail('apm CLI not found; install APM or rerun with --no-plugins');
  for (const item of packages) {
    say(`APM package ${item.package}`);
    const r = runApm(['install', item.package, '-g', '-t', 'claude'], { stdio: 'inherit' });
    if (r.status !== 0) fail(`APM install failed for ${item.package}`);
  }
}

export async function syncDomain(opts = {}) {
  refreshProfilesFromSource(Boolean(opts.updateLock));
  const ws = opts.workspacePath || workspaceDir();
  // A link to a folder this workspace no longer uses would make loadDomain refuse it.
  repairArtifactsLink(ws);
  const domain = loadDomain(ws);
  // A locally scaffolded workspace is still a Git workspace. Ordinary sync
  // repairs a missing repository; new/resume have already selected branches.
  ensureWorkspaceGit(ws, domain, { username: usernameOverride(opts) });
  await ensureSshAccess(ws, [], { bundles: false, plugins: !opts.noPlugins, acceptHostKeys: opts.acceptHostKeys });
  const domainSha = jsonSha256(rawDomain(ws));
  if (opts.frozen && opts.updateLock) fail('--frozen and --update-lock are mutually exclusive');
  const previous = readDomainLock(ws, opts.frozen);
  let updateLock = !opts.frozen && (opts.updateLock || !previous);
  let lockDeferred = false;
  const profile = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
  if (updateLock && !previous && opts.noPlugins && profile.sync?.plugins) {
    const unresolved = (pluginConfig().plugins || []).filter((plugin) => plugin.kind === 'git-subdir');
    if (unresolved.length) {
      updateLock = false;
      lockDeferred = true;
      warn(`lockfile deferred until profile Git plugins are resolved: ${unresolved.map((plugin) => plugin.name).join(', ')}`);
    }
  }
  // Fetch/stage Git plugins first so trust covers immutable content, then gate
  // before any repository reconciliation, asset copy, install or registration.
  if (profile.sync?.plugins && !opts.noPlugins && !updateLock && previous) await prefetchLockedPluginSources(ws, previous);
  const preparedPlugins = profile.sync?.plugins && !opts.noPlugins
    ? preparePlugins({ ws, lock: updateLock ? null : previous }) : null;
  preflightDomainAssetTargets(ws, domain);
  await gateWorkspaceTrust(ws, opts);
  // The official gojo plugin is installed only after trust, and only with
  // interactive consent or an explicit --install-plugin. --no-plugins,
  // --no-agents and --frozen retain the standalone agent-file behavior.
  if (opts.offerPlugin) await offerGojoPlugin(ws, { ...opts, command: 'sync' });

  if (previous && !updateLock) {
    const problems = lockIdentityProblems(ws, domain, previous);
    if (problems.length) fail(`domain lock is stale:\n  - ${problems.join('\n  - ')}`);
  }
  // Adopt local folders first: a refusal then leaves the workspace untouched, and
  // the later phases see an ordinary clone.
  const adopted = opts.frozen ? new Set() : adoptLocalFolders(ws, domain, updateLock ? null : previous?.repositories);
  if (updateLock) {
    validatePackagePins(ws, domain);
    assertLockableRepositories(ws, domain, true, { adopted });
  }
  if (opts.frozen) {
    const problems = lockedRepositoryProblems(ws, domain, previous, true, { strict: true });
    if (problems.length) fail(`frozen domain check failed:\n  - ${problems.join('\n  - ')}`);
  }

  say(`syncing domain: ${ws} (profile ${activeProfileName(ws)})${opts.frozen ? ' [frozen]' : updateLock ? ' [updating lock]' : ''}`);
  if (ignoredRepositorySubmodules(domain)) warn(IGNORED_SUBMODULES_TEXT);
  // An existing clone whose origin is not the declared URL is reported, not
  // repaired: silently rewriting a remote could repoint someone's checkout.
  for (const problem of existingRepositoryOriginProblems(ws, domain)) {
    if (!problem.missing) warn(`${problem.path}: ${problem.text}; the remote was not changed`);
  }
  ensureDomainIgnores(ws, domain);
  ensureDomainLayout(ws, domain);
  for (const { name, action } of ensureDomainSchemas(ws, { refresh: !opts.frozen })) {
    note(`${action} ${name} (gojo ${VERSION}); commit it with the domain`);
  }
  if (domain.repositories.submodules) syncSubmodules(ws);
  // Check every declaration first, then clone what is missing in parallel.
  const clones = repositoryEntries(domain)
    .map((item) => planRepository(ws, item, updateLock ? null : previous?.repositories?.[normalizeRepo(item).path], item === domain.wiki ? 'wiki' : null))
    .filter(Boolean);
  await cloneRepositories(clones);
  // Main clones follow origin (fast-forward only); --frozen and --update-lock leave them where they are.
  if (!opts.frozen && !updateLock && followedItems(domain).length) await followClones(ws, domain);
  if (!opts.frozen && !opts.deferSubmoduleRegistration) {
    unregisterUndeclaredRepositories(ws, domain, new Set(Object.keys(previous?.repositories || {}).map(slashTrim)), { commit: Boolean(opts.commit) });
    registerDeclaredRepositories(ws, domain, { commit: Boolean(opts.commit), pins: updateLock ? null : previous?.repositories });
  }
  for (const key of SHARED_FOLDERS) reconcileSharedFolder(ws, domain, key, { deferSubmoduleRegistration: Boolean(opts.deferSubmoduleRegistration), commit: Boolean(opts.commit) });
  await syncOrganizationArtifacts(ws, domain, { agents: !opts.noAgents });
  refreshArtifactsMap(); // a running gateway serves the link from now on, whatever happens in the steps below
  const nonMarkdown = wikiNonMarkdownFiles(ws, domain);
  if (nonMarkdown.length) {
    warn(`${domain.wiki.path}/ has ${nonMarkdown.length} non-Markdown file(s); the wiki is Markdown-only, put HTML in ${domain.artifacts.path}/ (gojo doctor lists them)`);
  }
  materializeDomainAssets(ws, domain);
  if (!opts.noAgents) syncAgentFiles(ws, domain);
  // A fresh machine's first sync (gojo clone) runs before gojo setup has
  // installed APM: the plugins are staged and trusted above, and their install
  // waits for setup instead of stopping the clone half way.
  const needsApm = Boolean(preparedPlugins?.config?.plugins?.length) || (domain.skills || []).some((item) => item.source === 'apm');
  const deferPlugins = Boolean(opts.deferPluginsWithoutApm && !opts.noPlugins && needsApm && !haveCmd('apm'));
  if (deferPlugins) {
    // Promise an install only when the environment or workspace declares one.
    const apmDeclared = mergeTools(Array.isArray(profile.tools) ? profile.tools : [], rawDomain(ws)?.tools || [])
      .some((tool) => Array.isArray(tool?.check) && tool.check[0] === 'apm' && installForPlatform(tool.install));
    warn(`APM is not installed yet, so the mandatory plugins and APM skills wait; ${apmDeclared
      ? 'gojo setup --install-tools installs APM and then them'
      : 'install APM (https://microsoft.github.io/apm/), then run gojo setup'}`);
  }
  if (!opts.noPlugins && !deferPlugins) syncDomainApmPackages(domain, ws);
  const resolutions = !preparedPlugins ? {} : deferPlugins ? preparedPlugins.resolutions : syncPlugins({ ws, prepared: preparedPlugins });
  if (domain.mcp.enabled && !opts.noMcp) await mcpUp({ ws, nestedTrust: true });
  else refreshArtifactsMap(); // artifacts.path may have changed in the pulled domain.json

  if (updateLock) {
    // The critical section re-reads both inputs and recomputes the lock under
    // the lock: a concurrent writer must not lose its update to a stale
    // last-writer, and the written lock must match the current domain.json.
    const lockFile = domainLockFile(ws);
    const previousSha = jsonSha256(previous ?? null);
    withFileLock(lockFile, () => {
      if (jsonSha256(rawDomain(ws)) !== domainSha) {
        fail(`${domainFile(ws)} changed while this sync was running; rerun gojo sync --update-lock`);
      }
      const current = readDomainLock(ws, false);
      if (jsonSha256(current ?? null) !== previousSha) {
        fail(`${lockFile} changed while this sync was running; rerun gojo sync --update-lock`);
      }
      writeJson(lockFile, buildDomainLock(ws, domain, current, resolutions || {}), false);
    });
    note(`lockfile: ${lockFile}`);
  } else if (lockDeferred) {
    note('no lock written; rerun gojo sync with plugins enabled to complete the replication contract');
  }
  if (opts.frozen) {
    const problems = lockedRepositoryProblems(ws, domain, previous, false, { strict: true });
    if (problems.length) fail(`frozen domain verification failed:\n  - ${problems.join('\n  - ')}`);
    note('frozen lock verified');
  } else if (previous && !updateLock) {
    const drift = lockedRepositoryProblems(ws, domain, previous);
    if (drift.length) warn(`repository drift remains (gojo doctor will fail):\n  - ${drift.join('\n  - ')}`);
  }
  note('domain sync complete');
}

async function followClones(ws, domain) {
  try {
    const result = await runFollowUpdate(ws, domain, { source: 'sync', mask: maskTextUrls });
    if (!result.ran) return;
    const { current, updated, skipped, errors } = result.summary;
    const bad = skipped + errors;
    if (updated || bad) note(`main clones: ${current + updated} current${updated ? ` (${updated} updated)` : ''}${bad ? `, ${bad} skipped (gojo repo update shows why)` : ''}`);
  } catch (e) { warn(`could not update the main clones: ${e.message}`); }
}

export function syncPlugins(opts = {}) {
  return executePreparedPlugins(opts.prepared || preparePlugins(opts), opts);
}
