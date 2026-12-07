#!/usr/bin/env node
// gojo — declarative agent-workspace CLI.
//
// No dependencies: Node 18+ built-ins only. Runs on macOS, Linux, WSL2 and
// native Windows. Docker/Orca image packaging is intentionally not bundled.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';
import { UserError, describeFatal } from './src/errors.mjs';
import { fail, invocation, note, say, sleep, softly, warn } from './src/cli/output.mjs';
import { readPackageVersion } from './src/version.mjs';
import { commandHelp as registryHelp, fullHelp, help, topLevelHelp, workspaceHelp } from './src/cli-help.mjs';
import { findCommand } from './src/commands/registry.mjs';
import { gitmodulesNamesForPaths, undeclaredGitlinks } from './src/superproject.mjs';
import { adoptionLeftovers, copyLocalInto, countLocalFiles, isAdoptableFolder, isSymlinkedFolder, preflightLocalFolder, removeQuietly, siblingPath, swapIn } from './src/adopt.mjs';
import { sshHostsOf, probeSshHost, sshProblemText, hasLocalSshKey, sshKeyPolicy, generateSshKey } from './src/ssh.mjs';
import { workspaceIdentity, currentUsername, normalizeUsername, platformName } from './src/identity.mjs';
import { inspectBranches, selectWorkspaceBranch } from './src/branches.mjs';
import { loadWorktreePolicy, resolveContextRoot, taskDirectoryName } from './src/worktrees/policy.mjs';
import * as agent from './src/agent.mjs';
import { createLifecycleWorktree, ensureActiveContext, markerPath } from './src/worktrees/lifecycle.mjs';
import { formatUpdateRow, needsAttention, updateMainClone } from './src/repo-update.mjs';
import {
  TrustError, assertTrusted, assertStillTrusted, canPrompt, collectTrustSurface,
  compareTrust, describe, showDocument, recordDocument, revokeDocument,
  recordedMessage, revokedMessage, notRecordedMessage, unknownMessage,
  resumeChangedMessage, recordTrust, recordOwnEdit, revokeTrust, readTrust,
  migrationCandidates, migrateExistingWorkspaces, nextMigrationSettings,
  migrationSettingsProblems, migrationPendingWarning } from './src/trust.mjs';
import { bundleSourceProblems, declaredBundleSources, bundleCacheRoot, bundleSourceSynced, syncBundleSources, bundleSearchPath, maskRepository } from './src/mcpb-sources.mjs';
import { activateWorkspace, findWorkspace, registerWorkspace, removeWorkspace, validateWorkspaceRegistry, workspaceContaining, workspaceEntries } from './src/workspaces.mjs';
import { cfg, DEFAULT_WORKSPACE_NAME, defaultWorkspaceDir, ENV_FILE, ENV_NAME_RE, EXAMPLE_FILE, gatewayBase, hasCmd, HERE, inMsys, posixPath, readEnv, secretsFile, shellQuote, stateDir, VERSION, winNative, workspaceHome } from './src/core/env.mjs';
import { backupDestination, heldLocks, pidAlive, readJson, readJsonStrict, setEnvKey, tryChmod, withFileLock, writeFileAtomic, writeJson } from './src/core/files.mjs';
import { readSecrets, secretEnv, updateSecrets } from './src/core/secrets.mjs';
import { gojoConfigHome, gojoSettingsFile, readGojoSettings, rememberUsername, settingsUsername, updateGojoSettings, usernameOverride, usernameSource } from './src/core/settings.mjs';
import { computeWorkspace, currentDirectory, resolveWorkspace, samePlace, sourceLabel, warnWorkspaceOverride, workspaceDir, workspaceLabel } from './src/core/workspace.mjs';
import { AGENT_NAME_RE, assertNoSymlinkBelow, containedRelative, isWithin, realpathLoose, safeDomainPath, SIMPLE_NAME_RE, simpleName } from './src/core/paths.mjs';
import { assertCommit, assertGitSource, COMMIT_RE, CREDENTIAL_QUERY_RE, gitOriginUrl, gitOutput, gitRefProblem, gitSourceProblem, gitText, maskDeepUrls, maskGitUrl, maskTextUrls, normalizeOriginUrl, repositoryDirty, repositoryHead, warnedLocalSources } from './src/core/git.mjs';
import { canonicalValue, DOMAIN_FILE, DOMAIN_IGNORES, DOMAIN_LOCAL_FILE, DOMAIN_LOCK_FILE, DOMAIN_LOCK_SCHEMA_FILE, domainFile, domainLockFile, jsonSha256, LOCK_FORMAT, rawDomain, readDomainLocal, readDomainLock, warnedLockEngine, warnLockEngine } from './src/domain/store.mjs';
import { activeProfileDir, activeProfileInfo, activeProfileName, bundledProfileDir, copyProfileContents, deepMerge, DEFAULT_PROFILE, gitProfile, homeProfileDir, namedProfile, profileAsset, profileDeclaration, profileFeature, profilePackageProblems, refreshProfilesFromSource, refreshProfileSources, resolvedProfiles, resolveProfile, workspaceProfileDir, workspaceProfilesRoot } from './src/domain/profiles.mjs';
import { domainSchemaCache, domainSchemaProblems, jsonType, SCHEMA_ANNOTATIONS, SCHEMA_KEYWORDS, schemaErrors } from './src/domain/schema.mjs';
import { declaredRepositories, loadDomain, normalizeRepo, normalizeWikiAndArtifacts, repositoryEntries, RESERVED_TOP_LEVEL, reservedDestinationProblem, SHARED_FOLDERS, slashPath, slashTrim, validateDomainLocal, validateDomainSemantics, warnedExperimentalBlock } from './src/domain/load.mjs';
import { comparePathSegments, existingRepositoryOriginProblems, fileTreeHash, lockTreeHash, notClonedMessage, replaceTree, repositoryDestinationMissing, repositoryOriginProblem } from './src/domain/repositories.mjs';
import { pluginConfig, pluginConfigProblems } from './src/domain/plugin-config.mjs';
import { assertLockableRepositories, buildDomainLock, domainAssetLocks, lockedRepositoryProblems, lockIdentityProblems, packageLocks, packageVersion, repositoryLock, validatePackagePins } from './src/domain/lock.mjs';
import { domainIgnoreRules, ensureDomainLayout, ensureIgnoreRules, localWorktreePath, removeIgnoreRules } from './src/domain/layout.mjs';
import { artifactsBranch, artifactsUntrackedText, commitPathsFromHead, ensureDomainIgnores, ensureDomainSchemas, ensureIncompleteSetupExclude, ensureTasksUserBranch, ensureWorkspaceGit, IGNORED_SUBMODULES_TEXT, ignoredRepositorySubmodules, reconcileRepository, registerDeclaredRepositories, registerSharedSubmodule, registerWorkspaceSubmodules, sharedUntrackedText, submoduleCommitMessage, switchTasksUserBranch, syncSubmodules, trackedIgnoredPaths, undeclaredRepositoryGitlinks, unregisterUndeclaredRepositories, workspaceIsGitRoot } from './src/domain/workspace-git.mjs';
import { rememberWorkspace, setDefaultProfile, setDefaultWorkspace } from './src/domain/workspaces.mjs';
import { backupSkill, claudeConfigDir, claudeSkillsDir, ensureMarketplace, haveCmd, pluginSourceDir, pluginStageRoot, pluginStateRoot, preparedPluginSurfaces, preparePlugins, removeStaleStagedDeps, runApm, skillDir, stagedPluginResolutions, stageGitPlugin, syncSkillAlias } from './src/plugins/stage.mjs';
import { engineSource, GATEWAY_SCRIPT, gatewayHome, gatewayLogDir, gatewayPidFile, gatewayRunDir, mcpMode, mcpPort } from './src/mcp/gateway.mjs';
import { declaredMcpServers, manifestMcps, neededVars, setLocalMcpSelection, updateDomainLocal } from './src/mcp/selection.mjs';
import { catalog, catalogFiles, catalogServers, environmentBundleDir, environmentCatalog, environmentCatalogFile, legacyWorkspaceCatalog, resolveMcp, routeKind } from './src/mcp/catalog.mjs';
import { askTrust, assertWorkspaceStillTrusted, ensureTrustPluginPreparation, gateWorkspaceTrust, runTrustMigration, trustContext, trustGateOptions, trustProfile } from './src/services/trust-gate.mjs';
import { askText } from './src/cli/prompt.mjs';
import { adoptableFolder, adoptFolder, adoptionRecovery, adoptLocalFolders, detectRemoteBranch, excludeLocally, gitFailureReason, probeAdoptionRemote, reconcileSharedFolder, reconcileSharedFolderCore, remoteLocation, resolveRemoteRef, trackedInWorkspace, wikiNonMarkdownFiles } from './src/services/adoption.mjs';
import { materializeDomainAssets, materializeOne, preflightDomainAssetTargets } from './src/services/assets.mjs';
import { ALWAYS_READ_ONLY, announceWorkspace, DEFAULT_SUBCOMMAND, isMutatingCommand, NO_ANNOUNCE, READ_ONLY_SUBCOMMANDS, requireRegisteredWorkspace } from './src/host/announce.mjs';
import { hasBrew, installHerdr, installOrca, orcaCli, orcaLogFile, orcaPidFile, orcaVersion, readPid } from './src/host/orca.mjs';
import { bundledSkillNames, bundledSkillsDir, SKILL_SCOPES, skillKind, skillTarget, USER_SKILLS } from './src/host/skills.mjs';
import { profileRows, selectDomainProfile, updateDomain } from './src/host/domain-config.mjs';
import { assertNoClaudeHomeShim, claudeHomeShimProblems } from './src/host/guards.mjs';
import { askMcpSelection, checkRoute, clearLocalMcpSelection, credentialDigest, credentialsChanged, credentialStateFile, engineSupports, ensureNodeRuntime, fileHash, GATEWAY_ENV_ALLOW, gatewayControl, gatewayCredentials, gatewayPidRecord, gatewayToken, gatewayTokenFile, gwInfo, gwRequest, gwRoutes, gwRunning, gwShutdown, hostPython, listenerPid, mcpCheck, mcpDown, mcpInventory, mcpStatus, mcpTarget, mcpUp, needsPackages, nodeMajor, openGatewayLog, packagesDir, packagesState, parseMcpSelection, parseRpc, pidIsGateway, prepareGatewayCredentials, promptFirstMcpSelection, promptSecret, provisionEngine, readPrivateFile, recordCredentials, removeGatewayCredentialFiles, repairPackages, reportMcpSelection, routeCredentialNames, sameGateway, scrubbedGatewayEnv, STALE_SOCKET, syncClients } from './src/mcp/control.mjs';
import { bundleEnvironment, bundleEnvVar, bundleFileName, declaredBundleSourcesFor, inspectBundle, parseSets, pruneBundleFiles, syncBundleSourcesForSetup, syncDeclaredBundleSources, userConfigFromEnv } from './src/mcp/bundles.mjs';
import { cmdMcpBundle } from './src/commands/mcp.mjs';
import { declaredRemoteUrls, ensureProfileSshKey, ensureSshAccess, probeSshRemote, sshAccessRows, sshProbes } from './src/ssh/access.mjs';
import { HOOK_ERROR_LOG_LINES, HOOK_ERROR_WINDOW_DAYS, HOOK_GUARDED_TOOLS, hookCommandPrefix, hookErrorLog, hookProbeCache, hooksFile, hooksHealth, hooksState, logHookError, manageHooks, probeHookCommand, readAllStdin, readSettingsFile, recentHookErrors, tryReadSettingsFile } from './src/hooks/infra.mjs';
import { agentsMdFiles, agentsMdState, renderAgentsBlock, syncAgentFiles, syncAgentsMd } from './src/agent-files.mjs';
import { buildStatus, requireWorkspace, statusLines } from './src/services/status.mjs';
import { agentHook } from './src/hooks/session-start.mjs';
import { } from './src/commands/status.mjs';
import { } from './src/commands/hooks.mjs';
import { } from './src/commands/agents-md.mjs';
import { findWorktreeMarker, groupedWorktrees, GUARD_DENIED_LONG, GUARD_DENIED_SHORT, GUARD_SUBCOMMANDS, guardDenial, identityShellLines, worktreeIdentity } from './src/worktrees/identity.mjs';
import { agentRepoRef, createTaskWorktree, ensureActiveContextPath, mainCloneDirs, pruneWorktrees, removeTaskWorktree, resolveTaskBranch, topLevelRepos, worktreeDestination, worktreeParts, worktreeSource } from './src/worktrees/paths.mjs';
import { gitInspect, herdrClient, herdrDeclaredRepo, herdrExistingTask, herdrOpenTask, herdrOwnedCwds, herdrPreflight, herdrRepoDeclarations, herdrSpaceRequest, isMainCheckout, reportHerdr, samePathReal } from './src/herdr/adapters.mjs';
import { cleanupTaskWorktrees, startTaskWorktrees, TASK_STATE_COMMANDS, taskContext, taskLine, tasksGit, tasksRepoDir, taskWorktreeStatus } from './src/tasks/state.mjs';
import { cmdWikiOrArtifacts } from './src/services/outputs.mjs';
import { } from './src/commands/task.mjs';
import { } from './src/commands/foreach.mjs';
import { } from './src/commands/herdr.mjs';
import { } from './src/commands/worktree.mjs';
import { cmdOrcaStart, cmdOrcaStatus, cmdOrcaStop } from './src/commands/orca.mjs';
import {
  INCOMPLETE_SETUP_IGNORE, INCOMPLETE_SETUP_RELATIVE, assertCopyTreeMissing,
  assertDomainMatchesIncompleteSetup, armPendingRecovery, clearPendingRecovery,
  copyTreeMissing, installPendingRecoveryHint, pendingRecoveryCommand,
  physicalChildPath, readIncompleteSetup, removeIncompleteSetup, resolveResumeCreationOptions,
  resumeCommand, tryReadIncompleteSetup, writeIncompleteSetup } from './src/new-setup.mjs';

process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); throw e; });

// ── host mode: workspace, tools, Orca and herdr on this machine ─────────────

async function cmdNew(opts) {
  const resuming = Boolean(opts.resume);
  if (resuming && opts.workspacePath) fail('--workspace cannot be combined with --resume; use --path to select the incomplete workspace');

  let name = opts.positionals[0] || DEFAULT_WORKSPACE_NAME;
  let ws = posixPath(opts.path ? path.resolve(opts.path) : path.join(workspaceHome(), name));
  let marker = null;
  let creation;
  let existingDomain = null;

  if (resuming) {
    // A resume never prompts: every creation choice comes from the marker.
    marker = readIncompleteSetup(ws);
    if (opts.positionals[0] && opts.positionals[0] !== marker.name) {
      fail(`workspace name '${opts.positionals[0]}' does not match the incomplete setup '${marker.name}'; nothing was changed`);
    }
    name = marker.name;
    creation = resolveResumeCreationOptions(marker, opts);
    for (const key of ['wiki', 'artifacts']) if (creation[key]) assertGitSource(creation[key], key);
    if (creation.team) workspaceIdentity({ teamName: creation.team }, { username: creation.user });
    existingDomain = rawDomain(ws);
    assertDomainMatchesIncompleteSetup(existingDomain, marker, domainFile(ws));
  } else {
    // Team comes first in interactive setup: it names the shared workspace branch.
    if (!opts.team && !opts.yes && process.stdin.isTTY) {
      opts.team = await askText('Team name (shared branch)', DEFAULT_WORKSPACE_NAME);
    }
    if (opts.user) opts.user = normalizeUsername(opts.user);
    if (!opts.user && !opts.yes && process.stdin.isTTY) {
      opts.user = await askText(`Username (user branch <user>/${platformName()})`, settingsUsername() || currentUsername());
    }
    if (opts.wiki === undefined && !opts.yes && process.stdin.isTTY) {
      opts.wiki = await askText('Wiki repository URL (blank = wiki/ inside this workspace)', '');
    }
    if (opts.artifacts === undefined && !opts.yes && process.stdin.isTTY) {
      opts.artifacts = await askText('Artifacts repository URL (blank = local only, not tracked)', '');
    }
    for (const [label, url] of [['wiki', opts.wiki], ['artifacts', opts.artifacts]]) if (url) assertGitSource(url, label);
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith('.')) fail('workspace name must be one simple path segment, e.g. gojo');
    if (fs.existsSync(ws) && fs.readdirSync(ws).filter((n) => n !== '.DS_Store').length) {
      const incomplete = tryReadIncompleteSetup(ws);
      if (incomplete) fail(`valid incomplete-setup marker found; run ${resumeCommand(incomplete.name, ws)}`);
      fail(`${ws} already exists and is not empty; choose another name or remove it first`);
    }
  }

  const source = creation?.envFrom || (opts.envFrom ? physicalChildPath(opts.envFrom) : null);
  const profile = creation?.profile || opts.profile || (source ? path.basename(source) : '') ||
    cfg('GOJO_PROFILE', '') || readGojoSettings().defaultProfile || DEFAULT_PROFILE;
  if (!/^[A-Za-z0-9._-]+$/.test(profile) || profile === '.' || profile === '..') fail('environment name must be one simple path segment');
  const workspaceEnvironment = path.join(ws, '.gojo', 'profiles', profile, 'gojo.json');
  const sourceAvailable = Boolean(source && fs.existsSync(path.join(source, 'gojo.json')));
  if (source && !sourceAvailable && (!resuming || !fs.existsSync(workspaceEnvironment))) {
    fail(`${source} is not an environment (no gojo.json); nothing was changed`);
  }

  if (!creation) {
    const effectiveUser = opts.user
      ? normalizeUsername(opts.user)
      : opts.team ? normalizeUsername(settingsUsername() || currentUsername()) : null;
    if (opts.team) workspaceIdentity({ teamName: opts.team }, { username: effectiveUser });
    creation = {
      team: opts.team || null,
      user: effectiveUser,
      profile,
      envFrom: source,
      wiki: opts.wiki || null,
      artifacts: opts.artifacts || null,
      makeDefault: Boolean(opts.makeDefault),
      noPlugins: Boolean(opts.noPlugins),
      noMcp: Boolean(opts.noMcp),
      noAgents: Boolean(opts.noAgents) };
  }
  assertNoClaudeHomeShim(ws);

  // Validate every copy destination before the first write. In particular, a
  // symlinked .gojo/profiles must not turn resume into a partial scaffold.
  const environmentFilter = (f) => !/(^|\/)(\.DS_Store|out|__pycache__|logs)$/.test(f) && !/\/mcp\/\.env(\..*)?$/.test(f);
  const copies = [];
  if (sourceAvailable) copies.push({ source, destination: path.join(ws, '.gojo', 'profiles', profile), filter: environmentFilter });
  for (const skill of bundledSkillNames()) {
    copies.push({ source: path.join(bundledSkillsDir(), skill), destination: path.join(ws, '.gojo', 'skills', skill), filter: () => true });
  }
  for (const item of copies) assertCopyTreeMissing(item.source, item.destination, { filter: item.filter, destinationRoot: ws });

  const recovery = resumeCommand(name, ws);
  if (resuming) {
    say(`resuming workspace ${name} at ${ws}`);
    armPendingRecovery(recovery);
  } else {
    say(`creating workspace ${name} at ${ws}`);
    fs.mkdirSync(ws, { recursive: true });
    writeIncompleteSetup(ws, {
      schemaVersion: 1,
      marker: 'gojo-new-incomplete',
      name,
      createdAt: new Date().toISOString(),
      engineVersion: VERSION,
      options: creation });
    armPendingRecovery(recovery);
  }
  // Everything below targets the new workspace whether or not it becomes default.
  invocation.workspaceOverride = ws;
  opts.workspacePath = ws;

  for (const item of copies) copyTreeMissing(item.source, item.destination, { filter: item.filter, destinationRoot: ws });
  if (sourceAvailable) note(`copied environment ${profile} from ${source} (credentials stay in ${secretsFile()})`);
  else if (source) note(`source environment ${source} is unavailable; using the existing workspace copy`);

  if (!existingDomain) {
    const scaffold = readJson(path.join(HERE, 'domain.example.json'), null);
    if (!scaffold) fail('packaged domain.example.json is invalid');
    scaffold.profile = profile;
    if (creation.team) scaffold.teamName = creation.team;
    if (creation.wiki) scaffold.wiki = { ...(scaffold.wiki || {}), path: scaffold.wiki?.path || 'wiki', repo: creation.wiki };
    if (creation.artifacts) scaffold.artifacts = { ...(scaffold.artifacts || {}), path: scaffold.artifacts?.path || 'artifacts', repo: creation.artifacts };
    writeJson(domainFile(ws), scaffold, false);
    note(`created ${domainFile(ws)} with profile ${profile}`);
  }
  const schemaDest = path.join(ws, 'domain.schema.json');
  if (!fs.existsSync(schemaDest)) fs.copyFileSync(path.join(HERE, 'domain.schema.json'), schemaDest);

  // Git and branch selection precede every fallible reconciliation step. Resume
  // deliberately uses the persisted domain, preserving edits to other fields.
  const branchDomain = rawDomain(ws);
  const branchState = ensureWorkspaceGit(ws, branchDomain, { username: creation.user, selectBranch: true });
  if (branchDomain?.teamName) note(`branches: common ${branchState.commonBranch}, user ${branchState.userBranch}; now on ${branchState.target}`);
  else note('team not set; run gojo branch --team <teamName> when ready');
  if (!namedProfile(ws, profile)) fail(`environment '${profile}' is not available (use --env-from DIR or gojo profile list)`);

  const before = readGojoSettings();
  const activate = creation.makeDefault || !before.workspace || !fs.existsSync(domainFile(before.workspace));
  if (activate) setDefaultWorkspace(ws, { name, teamName: branchDomain?.teamName });
  else {
    rememberWorkspace(ws, { name, teamName: branchDomain?.teamName, activate: false });
    const kept = workspaceEntries(before).find((entry) => path.resolve(entry.path) === path.resolve(before.workspace));
    note(`default stays ${kept?.name || path.basename(before.workspace)}; run gojo workspaces use ${name} (or pass --default)`);
  }
  if (creation.user) rememberUsername(creation.user);
  await promptFirstMcpSelection(ws, { interactive: !resuming && !opts.yes });
  await syncDomain({ ...opts, ...creation, workspacePath: ws, deferSubmoduleRegistration: true, recordCreationTrust: !resuming });
  syncBundleSourcesForSetup(ws, { ...opts, ...creation });

  // A soft bundle/plugin warning is still a completed setup. Only a fully
  // successful marker removal disarms the process-exit recovery hint.
  removeIncompleteSetup(ws, name);
  clearPendingRecovery();
  say(`workspace ${name} ready: ${ws}`);
  note('next: gojo configure, then gojo doctor');
}

async function askYes(question, fallback = true) {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
  rl.close();
  if (!answer) return fallback;
  return answer === 'y' || answer === 'yes';
}

async function askChoice(question, options, fallback) {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  options.forEach((option, i) => process.stdout.write(`  ${i + 1}) ${option}${option === fallback ? ' (current)' : ''}\n`));
  const answer = (await rl.question(`${question} [${fallback}] `)).trim();
  rl.close();
  if (!answer) return fallback;
  const picked = options[Number(answer) - 1] || (options.includes(answer) ? answer : null);
  return picked || fail(`'${answer}' is not one of: ${options.join(', ')}`);
}

/**
 * Tool checks an environment declares in its gojo.json, e.g.
 *   "checks": [{"name": "vpn", "command": ["vpnctl", "status"],
 *               "missing": "install vpnctl", "failing": "run vpnctl up"}]
 * gojo only runs the command and reports; it never installs or logs in.
 */
function runEnvironmentChecks(ws) {
  const checks = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}).checks || [];
  if (!checks.length) return;
  assertWorkspaceStillTrusted(ws);
  for (const c of checks) {
    const st = spawnSync(c.command[0], c.command.slice(1), { encoding: 'utf8', timeout: 20000 });
    if (st.error?.code === 'ENOENT') {
      warn(`${c.name}: ${c.command[0]} not found${c.missing ? ` - ${c.missing}` : ''}`);
      continue;
    }
    note(`${c.name}: ${st.status === 0 ? ((st.stdout || '').trim().split('\n')[0] || 'ok') : (c.failing || `'${c.command.join(' ')}' failed`)}`);
  }
}

// ── SSH access ──────────────────────────────────────────────────────────────

/** Select (when asked) and verify the one profile this domain or machine uses. */
async function configureProfile(ws, opts) {
  say('profile');
  const hasDomain = Boolean(rawDomain(ws));
  let requested = opts.profile || '';
  if (requested && !namedProfile(ws, requested)) {
    fail(`unknown bundled/home profile '${requested}'; see gojo profile list`);
  }
  if (hasDomain) {
    if (requested && selectDomainProfile(ws, requested)) {
      note(`domain profile set to ${requested}; run gojo sync --update-lock to refresh domain.lock.json`);
    }
  } else {
    const names = profileRows().map((row) => row.name).filter((name, i, all) => all.indexOf(name) === i);
    if (!requested && !opts.yes) requested = await askChoice('Default profile for new domains', names, activeProfileName(ws));
    if (requested && requested !== readGojoSettings().defaultProfile) {
      setDefaultProfile(requested);
      note(`defaultProfile=${requested} (${gojoSettingsFile()}); used when scaffolding new domains`);
    }
  }
  const resolved = resolveProfile(ws);
  const manifest = readJson(path.join(resolved.dir, 'gojo.json'), {});
  const at = resolved.info.commit ? ` @ ${resolved.info.commit.slice(0, 12)}` : '';
  note(`${hasDomain ? 'domain profile' : 'default profile'}: ${manifest.name}${manifest.version ? ` ${manifest.version}` : ''} (${resolved.info.kind}${at})`);
  note(`location: ${resolved.dir}`);
  const features = Object.entries(manifest.features || {}).filter(([, v]) => v).map(([k]) => k);
  note(`features: ${features.length ? features.join(', ') : '(none)'}`);
  return resolved;
}

async function cmdSetup(opts) {
  if (inMsys) fail('Git Bash/MSYS is not supported; use WSL2 or PowerShell/cmd.');
  const ws = workspaceDir();
  assertNoClaudeHomeShim(ws);
  // GOJO_GIT_SSH is the name; AGENT_WORKSPACE_GIT_SSH is the legacy one, still read.
  const url = opts.gitSsh || cfg('GOJO_GIT_SSH') || cfg('AGENT_WORKSPACE_GIT_SSH');
  say(`workspace: ${ws}`);
  const existingDomain = rawDomain(ws);
  if (existingDomain) ensureWorkspaceGit(ws, existingDomain, { username: usernameOverride(opts) });
  ensureProfileSshKey(ws, opts);
  ensureSshAccess(ws, url ? [url] : [], { bundles: false });

  if (fs.existsSync(path.join(ws, '.git')) && rawDomain(ws)?.repositories?.submodules === false) {
    note('inventory-only workspace; skipping submodule checkout');
  } else if (fs.existsSync(path.join(ws, '.git'))) {
    note('already a git clone; initialising submodules');
    const r = spawnSync('git', ['-C', ws, 'submodule', 'update', '--init'], { stdio: 'inherit' });
    if (r.status !== 0) warn('submodule update failed; re-run later with git submodule update --init');
  } else if (!url) {
    warn('GOJO_GIT_SSH is not set, so no repository was cloned.');
    note('set it in .env or pass --git-ssh git@<host>:<owner>/<repo>.git');
  } else {
    if (fs.existsSync(ws) && fs.readdirSync(ws).length) {
      fail(`${ws} exists and is not empty but is not a git clone. Move it aside or set GOJO_WORKSPACE elsewhere.`);
    }
    say(`cloning agent workspace: ${url}`);
    assertGitSource(url, 'agent workspace');
    const r = spawnSync('git', ['clone', '--', url, ws], {
      stdio: 'inherit', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (r.status !== 0) fail('git clone failed (check SSH access and that the URL is the SSH form)');
    ensureSshAccess(ws, [], { bundles: false }); // the clone brought the domain: its repositories may use other hosts
    // Same rule as gojo init: an inventory-only superproject must not check
    // out its gitlinks; submodule-mode domains initialize after the clone.
    if (rawDomain(ws)?.repositories?.submodules !== false) syncSubmodules(ws);
  }

  if (fs.existsSync(ws)) {
    if (fs.existsSync(path.join(ws, '.gojo'))) note('.gojo/ present');
    else if (fs.existsSync(path.join(ws, '.agent-workspace'))) note('legacy .agent-workspace/ present (rename it to .gojo when ready)');
    else warn('this workspace has no .gojo/ directory');

    // Local-only state stays out of git without editing the repo's .gitignore.
    for (const d of ['.gojo', '.claude']) fs.mkdirSync(path.join(ws, d), { recursive: true });
    const exclude = path.join(ws, '.git', 'info', 'exclude');
    if (fs.existsSync(path.dirname(exclude))) {
      const cur = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
      if (!cur.split(/\r?\n/).includes('.claude/')) fs.appendFileSync(exclude, '\n.claude/\n');
    }
    if (!rawDomain(ws)) note('no domain.json yet; run gojo init in the workspace directory to create it');
    const name = spawnSync('git', ['-C', ws, 'config', 'user.name'], { encoding: 'utf8' }).stdout?.trim();
    if (!name) note("git identity not set in this workspace; set user.name/user.email before committing");
  }

  // The workspace is machine state (~/.gojo/settings.json registry) or a
  // per-invocation override; it is never persisted into the install .env.
  if (url) setEnvKey('GOJO_GIT_SSH', url);

  await configureProfile(ws, opts);
  const preparedPlugins = !opts.noPlugins && pluginConfig(ws).plugins?.length ? preparePlugins({ ws }) : null;
  await gateWorkspaceTrust(ws, opts);
  if (!opts.noMcp && !(await syncClients(ws, { nestedTrust: true }))) process.exitCode = 1;
  syncBundleSourcesForSetup(ws, opts);

  runEnvironmentChecks(ws);

  // The compatibility flags are explicit opt-ins; normal setup never probes or installs these tools.
  if (opts.orca) installOrca();
  if (opts.herdr) installHerdr();

  if (rawDomain(ws)) ensureDomainIgnores(ws);
  if (preparedPlugins) {
    const previousSoftErrors = invocation.softErrors;
    invocation.softErrors = true;
    try { syncPlugins({ ws, prepared: preparedPlugins }); } catch (e) { warn(`mandatory plugins not synced: ${e.message}`); } finally { invocation.softErrors = previousSoftErrors; }
  }

  await offerUserScopeHooks(ws, opts);

  process.stdout.write(`
Done. Workspace: ${ws}
  Optional tools (not required): Orca (gojo orca install), herdr (gojo herdr)
`);
}

/**
 * Sessions started inside a main clone or task worktree read only the user
 * Claude settings. Interactive configure offers user-scope hooks; -y and non-TTY
 * runs only print the command (user settings are never written silently).
 */
async function offerUserScopeHooks(ws, opts) {
  let clones = 0;
  // An advisory hint must never abort configure: fail() exits unless run softly.
  try { if (rawDomain(ws)) clones = softly(() => mainCloneDirs(ws, loadDomain(ws)).length); } catch { return; }
  if (!clones || hooksState('user', ws)) return;
  const hint = 'user-scope gojo hooks guard Claude sessions started inside a main clone or task worktree: gojo hooks install --scope user';
  if (opts.yes || !process.stdin.isTTY) { note(hint); return; }
  if (!(await askYes('install user-scope gojo hooks (Claude settings in your home directory)?', true))) { note(hint); return; }
  try {
    manageHooks('user', ws);
    note(`installed gojo hooks in ${hooksFile('user', ws)}`);
  } catch (e) { warn(`user-scope gojo hooks were not installed: ${e.message}`); }
}

// ── domain and profiles ─────────────────────────────────────────────────────

// ── shared-content trust ────────────────────────────────────────────────────

// ── Git sources ─────────────────────────────────────────────────────────────

// ── domain.json structural validation (stdlib subset of JSON Schema) ───────

// ── reproducibility contract and domain.lock.json ───────────────────────────

// ── adopting local folders ──────────────────────────────────────────────────
// artifacts/, tasks/ and the wiki start life as local folders. When a repository
// is declared for one that already has files, sync clones the repository beside
// it, copies the local files in as uncommitted changes and swaps the two. Files
// already on the remote win; clashes are kept as <name>.local. See src/adopt.mjs.

function syncDomainApmPackages(domain, ws = workspaceDir()) {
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

async function syncDomain(opts = {}) {
  refreshProfilesFromSource(Boolean(opts.updateLock));
  const ws = opts.workspacePath || workspaceDir();
  const domain = loadDomain(ws);
  // A locally scaffolded workspace is still a Git workspace. Ordinary sync
  // repairs a missing repository; new/resume have already selected branches.
  ensureWorkspaceGit(ws, domain, { username: usernameOverride(opts) });
  ensureSshAccess(ws, [], { bundles: false });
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
  const preparedPlugins = profile.sync?.plugins && !opts.noPlugins
    ? preparePlugins({ ws, lock: updateLock ? null : previous }) : null;
  preflightDomainAssetTargets(ws, domain);
  await gateWorkspaceTrust(ws, opts);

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
    const problems = lockedRepositoryProblems(ws, domain, previous, true);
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
  ensureDomainSchemas(ws);
  if (domain.repositories.submodules) syncSubmodules(ws);
  for (const item of repositoryEntries(domain)) {
    const repo = normalizeRepo(item);
    reconcileRepository(ws, item, updateLock ? null : previous?.repositories?.[repo.path], item === domain.wiki ? 'wiki' : null);
  }
  if (!opts.frozen && !opts.deferSubmoduleRegistration) {
    registerDeclaredRepositories(ws, domain);
    unregisterUndeclaredRepositories(ws, domain, new Set(Object.keys(previous?.repositories || {}).map(slashTrim)));
  }
  for (const key of SHARED_FOLDERS) reconcileSharedFolder(ws, domain, key, { deferSubmoduleRegistration: Boolean(opts.deferSubmoduleRegistration) });
  const nonMarkdown = wikiNonMarkdownFiles(ws, domain);
  if (nonMarkdown.length) {
    warn(`${domain.wiki.path}/ has ${nonMarkdown.length} non-Markdown file(s); the wiki is Markdown-only, put HTML in ${domain.artifacts.path}/ (gojo doctor lists them)`);
  }
  materializeDomainAssets(ws, domain);
  if (!opts.noAgents) syncAgentFiles(ws, domain);
  if (!opts.noPlugins) syncDomainApmPackages(domain, ws);
  const resolutions = preparedPlugins ? syncPlugins({ ws, prepared: preparedPlugins }) : {};
  if (domain.mcp.enabled && !opts.noMcp) await mcpUp({ ws, nestedTrust: true });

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
    const problems = lockedRepositoryProblems(ws, domain, previous);
    if (problems.length) fail(`frozen domain verification failed:\n  - ${problems.join('\n  - ')}`);
    note('frozen lock verified');
  } else if (previous && !updateLock) {
    const drift = lockedRepositoryProblems(ws, domain, previous);
    if (drift.length) warn(`repository drift remains (gojo doctor will fail):\n  - ${drift.join('\n  - ')}`);
  }
  note('domain sync complete');
}

/** Refuse a destination inside another workspace or a name another path already owns. */
function assertWorkspaceDestination(dest, before = readGojoSettings()) {
  const outer = workspaceContaining(path.dirname(dest), workspaceEntries(before));
  if (outer && !samePlace(outer.path, dest)) {
    fail(`${dest} would be inside the workspace ${outer.path}; run this from outside it, or pass a directory elsewhere`);
  }
  const clash = workspaceEntries(before).find((entry) => entry.name === path.basename(dest) && !samePlace(entry.path, dest));
  if (clash) fail(`a workspace named '${path.basename(dest)}' is already registered at ${clash.path}; use a directory with a different name`);
}

/** After creating a workspace: it becomes the default only when none works yet, or with --default. */
function finishRegistration(dest, before, opts) {
  const activate = opts.makeDefault || !before.workspace || !fs.existsSync(domainFile(before.workspace));
  if (activate) { setDefaultWorkspace(dest, { teamName: rawDomain(dest)?.teamName }); return; }
  const kept = workspaceEntries(before).find((entry) => path.resolve(entry.path) === path.resolve(before.workspace));
  note(`default stays ${kept?.name || path.basename(before.workspace)}; run gojo workspaces use ${path.basename(dest)} (or pass --default)`);
}

/** Repository name from a Git URL or scp-style path: the last segment without `.git`. */
function repoNameFromGitUrl(url) {
  const tail = String(url).replace(/[?#].*$/, '').replace(/\/+$/, '').split(/[/:\\]/).pop() || '';
  return tail.replace(/\.git$/, '');
}

/**
 * gojo clone <git-url> [dir]: clone a team workspace and run its first sync.
 * The destination is `dir`, else ./<repo-name> in the directory the command runs
 * in, else (--home) <gojo directory>/<repo-name>. A workspace may live anywhere:
 * the registry stores its absolute path. It may not live inside another
 * workspace, where commands would resolve to the outer one.
 */
async function cmdClone(opts) {
  const url = opts.positionals[0] || fail('usage: gojo clone <git-url> [dir] [--home] [--branch NAME] [--default] [--trust]');
  const dirArg = opts.positionals[1];
  if (opts.home && dirArg) fail('--home and an explicit directory are mutually exclusive');
  assertGitSource(url, 'workspace repository');
  let dest;
  if (dirArg) dest = path.resolve(dirArg);
  else {
    const name = repoNameFromGitUrl(url);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) fail(`cannot derive a directory name from the URL; pass one: gojo clone <git-url> <dir>`);
    dest = path.join(opts.home ? workspaceHome() : path.resolve(currentDirectory() || '.'), name);
  }
  dest = posixPath(dest);
  if (fs.existsSync(dest) && (!fs.statSync(dest).isDirectory() || fs.readdirSync(dest).length)) {
    fail(`${dest} already exists and is not empty; pick another directory, or cd there and run gojo init to use it as a workspace`);
  }
  const before = readGojoSettings();
  assertWorkspaceDestination(dest, before);
  opts.workspacePath = dest;
  invocation.workspaceOverride = dest;
  await initDomain({ ...opts, positionals: [url], scaffold: false });
  finishRegistration(dest, before, opts);
  note(`cloned into ${dest}; next: cd ${dest} && gojo doctor`);
}

const INIT_SKIP_DIRS = new Set(['node_modules', 'wiki', 'artifacts', 'tasks', 'docs', 'repos', '.worktrees']);

/** Git checkouts already in the directory (one or two levels deep), for `gojo init`. */
function detectLocalRepos(ws) {
  const found = [];
  const isCheckout = (dir) => { try { return fs.statSync(path.join(dir, '.git')).isDirectory(); } catch { return false; } };
  const consider = (rel) => {
    const dir = path.join(ws, rel);
    const origin = gitText(dir, ['remote', 'get-url', 'origin']) || '';
    const branch = gitText(dir, ['symbolic-ref', '-q', '--short', 'HEAD']) || '';
    found.push({ path: rel, ...(origin ? { repo: origin } : {}), ...(branch ? { ref: branch } : {}) });
  };
  const visible = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !INIT_SKIP_DIRS.has(e.name)); } catch { return []; } };
  for (const top of visible(ws)) {
    if (isCheckout(path.join(ws, top.name))) { consider(top.name); continue; }
    for (const inner of visible(path.join(ws, top.name))) if (isCheckout(path.join(ws, top.name, inner.name))) consider(`${top.name}/${inner.name}`);
  }
  // `repos/<group>/<repo>` is gojo's own layout: those are declared normally.
  return found;
}

/** The environment (profile) for a directory: explicit, then what the directory carries, then the machine default. */
function detectInitProfile(ws, opts) {
  if (opts.profile) {
    if (!/^[A-Za-z0-9._-]+$/.test(opts.profile) || !namedProfile(ws, opts.profile)) fail(`environment '${opts.profile}' is not available (gojo profile list)`);
    return { value: opts.profile, why: 'from --profile' };
  }
  const single = path.join(ws, '.gojo', 'profile');
  if (fs.existsSync(path.join(single, 'gojo.json'))) {
    const name = readJson(path.join(single, 'gojo.json'), {})?.name;
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) fail(`${single}/gojo.json has no usable name`);
    return { value: { name, source: 'workspace', path: '.gojo/profile' }, why: 'found .gojo/profile in this directory' };
  }
  const own = [];
  try {
    for (const e of fs.readdirSync(path.join(ws, '.gojo', 'profiles'), { withFileTypes: true })) {
      if (e.isDirectory() && fs.existsSync(path.join(ws, '.gojo', 'profiles', e.name, 'gojo.json'))) own.push(e.name);
    }
  } catch { /* none */ }
  if (own.length === 1) return { value: own[0], why: `found .gojo/profiles/${own[0]} in this directory` };
  if (own.length > 1) fail(`this directory carries several environments (${own.sort().join(', ')}); choose one: gojo init --profile NAME`);
  const fallback = cfg('GOJO_PROFILE', '') || readGojoSettings().defaultProfile || '';
  if (fallback) {
    if (!namedProfile(ws, fallback)) fail(`environment '${fallback}' (your default) is not available (gojo profile list)`);
    return { value: fallback, why: 'your default environment' };
  }
  return { value: DEFAULT_PROFILE, why: 'no environment in this directory; using the bundled base' };
}

/**
 * gojo init: treat the current directory (or --workspace DIR) as a workspace.
 * Writes domain.json with the environment it finds, registers the directory and
 * runs the first sync. Existing checkouts are listed; --repos declares them
 * (which makes them read-only main clones, so it is never implicit).
 * `gojo init <url>` still works for now but is deprecated: use gojo clone.
 */
async function cmdInit(opts) {
  if (opts.positionals[0]) {
    // Deprecation policy (README): keeps working, one stderr warning naming the replacement.
    warn('gojo init <url> is deprecated since 0.13.0 and will be removed in a later minor release; use gojo clone <url> instead (gojo init now turns the current directory into a workspace)');
    return initDomain(opts);
  }
  const ws = posixPath(path.resolve(opts.workspacePath || currentDirectory() || '.'));
  if (samePlace(ws, os.homedir()) || path.dirname(ws) === ws) fail(`${ws} is too broad to be a workspace; cd into a project folder, or use gojo new`);
  const before = readGojoSettings();
  assertWorkspaceDestination(ws, before);
  opts.workspacePath = ws;
  invocation.workspaceOverride = ws;
  const repos = detectLocalRepos(ws);
  if (rawDomain(ws)) {
    note(`${ws} already has a domain.json; registering it and syncing`);
  } else {
    const env = detectInitProfile(ws, opts);
    note(`environment: ${typeof env.value === 'string' ? env.value : env.value.name} (${env.why})`);
    opts.initProfile = env.value;
    if (repos.length && opts.repos) opts.initRepos = repos;
    else if (repos.length) {
      note(`found ${repos.length} existing checkout${repos.length === 1 ? '' : 's'}: ${repos.map((r) => r.path).join(', ')}`);
      note('not declared: gojo treats declared clones as read-only and moves work to worktrees; pass --repos to declare them');
    }
  }
  await initDomain({ ...opts, positionals: [], scaffold: true });
  finishRegistration(ws, before, opts);
  note(`${ws} is a workspace; next: gojo doctor`);
}

async function initDomain(opts) {
  const repo = opts.positionals[0];
  if (!repo && !opts.scaffold) fail('usage: gojo init <workspace-repository> | gojo init --scaffold [--team NAME]');
  const ws = opts.workspacePath || workspaceDir();
  if (repo) {
    if (opts.branch) {
      const problem = gitRefProblem(opts.branch);
      if (problem) fail(`--branch ${problem}`);
    }
    if (fs.existsSync(ws) && fs.readdirSync(ws).length) {
      if (!fs.existsSync(path.join(ws, '.git'))) fail(`${ws} is not empty and is not a Git workspace`);
      note(`using existing workspace ${ws}`);
    } else {
      fs.mkdirSync(path.dirname(ws), { recursive: true });
      say(`cloning workspace ${repo}${opts.branch ? ` (branch ${opts.branch})` : ''}`);
      assertGitSource(repo, 'workspace repository');
      const args = ['clone'];
      if (opts.branch) args.push('--branch', opts.branch);
      args.push('--', repo, ws);
      const r = spawnSync('git', args, { encoding: 'utf8' });
      if (r.status !== 0) fail(`workspace clone failed: ${maskTextUrls((r.stderr || '').trim().slice(-500))}`);
      // Never pre-checkout gitlinks: an inventory-only superproject (52
      // gitlinks + .gitmodules) would materialize every submodule. Even in
      // submodule mode the domain decides, so initialize after reading it.
      if (rawDomain(ws)?.repositories?.submodules !== false) syncSubmodules(ws);
    }
  }
  if (!fs.existsSync(domainFile(ws))) {
    if (!opts.scaffold) fail(`${domainFile(ws)} is missing; add it or rerun with --scaffold`);
    fs.mkdirSync(ws, { recursive: true });
    const scaffold = readJson(path.join(HERE, 'domain.example.json'), null);
    if (!scaffold) fail('packaged domain.example.json is invalid');
    scaffold.profile = opts.initProfile || cfg('GOJO_PROFILE', '') || readGojoSettings().defaultProfile || DEFAULT_PROFILE;
    if (opts.initRepos?.length) scaffold.repositories.items = opts.initRepos;
    writeJson(domainFile(ws), scaffold, false);
    const schemaDest = path.join(ws, 'domain.schema.json');
    if (!fs.existsSync(schemaDest)) fs.copyFileSync(path.join(HERE, 'domain.schema.json'), schemaDest);
    note(`created ${domainFile(ws)} with profile ${scaffold.profile}; review the repository declarations`);
  }
  if (opts.team || rawDomain(ws)?.teamName) {
    let domain = rawDomain(ws);
    if (opts.team) {
      if (domain.teamName && domain.teamName !== opts.team) fail(`teamName is already '${domain.teamName}' in ${domainFile(ws)}`);
      workspaceIdentity({ ...domain, teamName: opts.team });
      domain = updateDomain(ws, (current) => {
        if (current.teamName && current.teamName !== opts.team) fail(`teamName is already '${current.teamName}' in ${domainFile(ws)}`);
        if (current.teamName) return null;
        current.teamName = opts.team;
        return current;
      });
    }
    const state = selectWorkspaceBranch(ws, domain, { username: settingsUsername() });
    note(`branches: common ${state.commonBranch}, user ${state.userBranch}; now on ${state.target}`);
  }
  await promptFirstMcpSelection(ws, { interactive: !opts.yes });
  await syncDomain(opts);
  rememberWorkspace(ws, { activate: false });
}

function doctorWikiAndArtifacts(ws, domain, report, warnRow) {
  const wiki = domain.wiki;
  const wikiDir = safeDomainPath(ws, wiki.path, 'wiki.path');
  report(fs.existsSync(wikiDir), `wiki: ${wiki.path} (${wiki.repo ? `own repository ${maskGitUrl(wiki.repo)}` : 'folder in this workspace'})`);
  if (wiki.repo && isAdoptableFolder(wikiDir)) warnRow(`wiki: ${wiki.path}/ is not cloned yet; run gojo sync (local files are adopted, never overwritten)`);
  const nonMarkdown = wikiNonMarkdownFiles(ws, domain);
  if (nonMarkdown.length) {
    warnRow(`wiki is Markdown-only; ${nonMarkdown.length} other file(s) (put HTML in ${domain.artifacts.path}/):`);
    for (const rel of nonMarkdown.slice(0, 10)) warnRow(`  ${wiki.path}/${rel}`);
    if (nonMarkdown.length > 10) warnRow(`  ... and ${nonMarkdown.length - 10} more`);
  }
  for (const key of SHARED_FOLDERS) doctorSharedFolder(ws, domain, key, report, warnRow);
  for (const key of ['wiki', ...SHARED_FOLDERS]) {
    const entry = domain[key];
    for (const left of adoptionLeftovers(safeDomainPath(ws, entry.path, `${key}.path`))) {
      warnRow(left.kind === 'prev'
        ? `${entry.path}: your original folder was kept after adoption at ${left.path}; once the clone is checked, remove it with rm -rf '${left.path}'`
        : `${entry.path}: unfinished adoption left ${left.path}; inspect it, then remove it with rm -rf '${left.path}'`);
    }
  }
}

/** User+workspace tasks must stay on user branches, never on the team branch. */
function doctorTaskTiers(ws, domain, warnRow) {
  if (!domain.teamName || gitText(ws, ['rev-parse', '--git-dir']) === null) return;
  const team = domain.teamName;
  if (gitText(ws, ['rev-parse', '--verify', '-q', `refs/heads/${team}`]) === null) return;
  const tracked = gitText(ws, ['ls-tree', '-r', '--name-only', `refs/heads/${team}`, '--', '.gojo/tasks/mine']);
  if (tracked) warnRow(`.gojo/tasks/mine/ is tracked on the team branch ${team}; user+workspace tasks belong on user branches only (gojo task share copies one into the workspace tier)`);
  const here = gitText(ws, ['branch', '--show-current']);
  const dir = path.join(ws, '.gojo', 'tasks', 'mine');
  if (here === team && fs.existsSync(dir) && fs.readdirSync(dir).some((n) => n.endsWith('.md'))) {
    warnRow(`.gojo/tasks/mine/ has tasks while the team branch ${team} is checked out; switch to your user branch (gojo branch) before committing`);
  }
}

function doctorSharedFolder(ws, domain, key, report, warnRow) {
  const artifacts = domain[key];
  if (!artifacts.repo) { warnRow(sharedUntrackedText(key, artifacts.path)); return; }
  const dest = safeDomainPath(ws, artifacts.path, `${key}.path`);
  const cloned = fs.existsSync(path.join(dest, '.git'));
  report(cloned, `${key}: ${artifacts.path} (submodule ${maskGitUrl(artifacts.repo)})${cloned ? '' : isAdoptableFolder(dest) ? ' is not cloned; run gojo sync (local files are adopted, never overwritten)' : ' is not cloned; run gojo sync'}`);
  if (!cloned) return;
  const origin = repositoryOriginProblem(ws, artifacts, dest);
  if (origin?.missing) warnRow(`${artifacts.path}: ${origin.text}`);
  else if (origin) report(false, `${artifacts.path}: ${origin.text}`);
  if (!gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD'])) warnRow(`${artifacts.path} is on a detached HEAD; check out a branch before committing ${key}`);
  if (repositoryDirty(dest)) warnRow(`${artifacts.path} has uncommitted ${key}; commit and push them to share them`);
  const unpushed = Number(gitText(dest, ['rev-list', '--count', 'HEAD', '--not', '--remotes']) || 0);
  if (unpushed) warnRow(`${artifacts.path} has ${unpushed} unpushed commit(s); push them so others can fetch them`);
  if (gitText(ws, ['rev-parse', '--git-dir']) !== null) {
    // Recorded means committed in HEAD: a gitlink that is only staged (or not
    // tracked at all) still disappears for anyone who clones the workspace.
    const recorded = gitText(ws, ['ls-tree', 'HEAD', '--', artifacts.path]) || '';
    if (!recorded.startsWith('160000 ')) warnRow(`${artifacts.path} is not recorded in the workspace repository yet; run gojo publish to record it`);
  }
}

/**
 * Checks for the agent guidance gojo sync maintains. An installed gojo hook that
 * cannot run is a FAIL: Claude Code treats a failing hook as non-blocking, so
 * the main-clone and credential guards would silently be off.
 */
function doctorAgents(ws, domain, warnRow, report) {
  const md = agentsMdState(ws, domain);
  if (md !== 'current') warnRow(`CLAUDE.md gojo block is ${md}; run gojo agents-md (gojo sync does it too)`);
  const health = { workspace: hooksHealth('workspace', ws), user: hooksHealth('user', ws) };
  if (!health.workspace.present && !health.user.present) warnRow('gojo hooks are not installed, so nothing stops an agent editing a main clone; run gojo sync (or gojo hooks install)');
  for (const [scope, h] of Object.entries(health)) {
    if (h.error) report(false, h.error);
    if (!h.present) continue;
    const install = `gojo hooks install${scope === 'user' ? ' --scope user' : ''}`;
    for (const b of h.broken) report(false, `${scope} hook \`${b.command}\` cannot run (${b.reason}): main-clone and credential protections are OFF; run ${scope === 'workspace' ? 'gojo sync or ' : ''}${install}`);
    if (h.broken.length) continue;
    if (!h.complete) warnRow(`${scope} gojo hooks are incomplete (not every event is registered); run ${install}`);
    else if (h.stale.length) warnRow(`${scope} gojo hooks use a different gojo than this one (${h.stale[0]}); run ${scope === 'workspace' ? 'gojo sync or ' : ''}${install}`);
    else report(true, `${scope} gojo hooks run (${h.file})`);
  }
  const hookErrors = recentHookErrors();
  if (hookErrors.length) warnRow(`gojo hooks logged ${hookErrors.length} error(s) in the last ${HOOK_ERROR_WINDOW_DAYS} days (${hookErrorLog()}); latest: ${hookErrors.at(-1)}`);
  if (!health.user.present && mainCloneDirs(ws, domain).length) {
    warnRow('user-scope gojo hooks are not installed: Claude sessions started inside a main clone or task worktree read only user settings, so nothing guards them; run gojo hooks install --scope user');
  }
}

function doctorDomain(opts = {}) {
  const ws = opts.workspacePath || workspaceDir();
  let failures = 0;
  const rows = [];
  const report = (ok, text) => { rows.push({ level: ok ? 'ok' : 'fail', text }); if (!opts.json) note(`${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failures++; };
  const warnRow = (text) => { rows.push({ level: 'warn', text }); if (!opts.json) note(`WARN ${text}`); }; // advisory, never fails the doctor
  if (!opts.json) say(`domain doctor: ${ws}`);
  const incomplete = tryReadIncompleteSetup(ws);
  if (incomplete) warnRow(`incomplete setup: run ${resumeCommand(incomplete.name, ws)}`);
  const shim = claudeHomeShimProblems(ws);
  report(shim.length === 0, shim.length ? shim.join('; ') : 'no .claude-home shim (Claude config: ' + claudeConfigDir() + ')');
  const domain = loadDomain(ws);
  report(fs.existsSync(path.join(activeProfileDir(ws), 'gojo.json')), `profile ${activeProfileName(ws)} (${activeProfileInfo(ws).kind})`);
  const gitignore = fs.existsSync(path.join(ws, '.gitignore')) ? fs.readFileSync(path.join(ws, '.gitignore'), 'utf8').split(/\r?\n/) : [];
  for (const rule of domainIgnoreRules(domain, ws)) report(gitignore.includes(rule), `.gitignore contains ${rule}`);
  const tracked = trackedIgnoredPaths(ws, domain);
  report(tracked.length === 0, tracked.length ? `${tracked.length} ignored path(s) are still tracked; untrack them before relying on ignore rules` : 'no generated local paths tracked');
  for (const [label, p] of [
    ['repositories', safeDomainPath(ws, domain.repositories.root, 'repositories.root')],
    ['docs', safeDomainPath(ws, domain.context.source, 'context.source')],
    ['worktrees', safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true)],
  ]) report(fs.existsSync(p), `${label} directory: ${p}`);
  if (ignoredRepositorySubmodules(domain)) warnRow(IGNORED_SUBMODULES_TEXT);
  doctorWikiAndArtifacts(ws, domain, report, warnRow);
  doctorTaskTiers(ws, domain, warnRow);
  doctorAgents(ws, domain, warnRow, report);
  if (domain.repositories.submodules && fs.existsSync(path.join(ws, '.gitmodules'))) {
    const r = spawnSync('git', ['-C', ws, 'submodule', 'status'], { encoding: 'utf8' });
    const bad = (r.stdout || '').split(/\r?\n/).filter((l) => /^[-U]/.test(l));
    report(r.status === 0 && bad.length === 0, bad.length ? `${bad.length} uninitialized/conflicted submodule(s)` : 'submodules initialized');
  } else if (fs.existsSync(path.join(ws, '.gitmodules'))) {
    report(true, 'submodule reconciliation disabled (inventory-only superproject)');
  }
  const lock = readDomainLock(ws, false);
  const lockedPaths = new Set(Object.keys(lock?.repositories || {}).map(slashTrim));
  for (const rel of undeclaredRepositoryGitlinks(ws, domain)) {
    if (domain.repositories.submodules === false) warnRow(`${rel}: submodule of a repository no longer declared; gojo publish drops it`);
    else if (lockedPaths.has(rel)) warnRow(`${rel}: submodule of a repository no longer declared; run gojo sync to unregister it (gojo publish also drops it)`);
    else warnRow(`${rel}: submodule under ${slashTrim(domain.repositories.root || 'repos')}/ that domain.json does not declare; gojo sync leaves it alone, gojo publish drops it, or remove it yourself with git rm --cached ${rel}`);
  }
  report(Boolean(lock), 'domain.lock.json exists');
  if (lock) {
    const identityProblems = lockIdentityProblems(ws, domain, lock);
    for (const problem of identityProblems) report(false, `lock ${problem}`);
    for (const problem of lockedRepositoryProblems(ws, domain, lock)) report(false, `lock ${problem}`);
    for (const item of lock.packages || []) {
      if (item.pending) warnRow(`locked package ${item.name} is pending plugin resolution; install APM (see README) and run gojo sync --update-lock, or use --no-plugins`);
      else report(!(item.source === 'apm' && !item.version) && !(item.source === 'git' && !item.commit), `locked package ${item.name}`);
    }
    if (!identityProblems.length) report(true, 'domain, profile and local assets match lock');
  }
  // With a lock, lockedRepositoryProblems has already reported origin
  // mismatches; a missing origin is informational either way.
  for (const problem of existingRepositoryOriginProblems(ws, domain)) {
    if (problem.missing || !lock) report(problem.missing, `${problem.path}: ${problem.text}`);
  }
  const profile = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
  if (profile.sync?.plugins) {
    for (const p of pluginConfig().plugins || []) {
      report(fs.existsSync(path.join(claudeSkillsDir(), p.name, 'SKILL.md')), `mandatory plugin ${p.name}`);
    }
  }
  for (const row of sshAccessRows(ws)) {
    if (row.status === 'network') warnRow(row.text);
    else report(row.status === 'ok', row.text);
  }
  // Advisory only: no network, and an invalid declaration is reported elsewhere.
  try {
    const manifest = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
    const cacheRoot = bundleCacheRoot(stateDir(), ws, activeProfileDir(ws));
    const neverSynced = declaredBundleSources(ws, manifest, domain).filter((src) => !bundleSourceSynced(cacheRoot, src));
    if (neverSynced.length) warnRow(`bundle source(s) never synced: ${neverSynced.map((src) => maskRepository(src.repository)).join(', ')}; run gojo mcp bundle sync`);
  } catch { /* an invalid bundle source declaration is reported elsewhere */ }
  if (domain.mcp.enabled) {
    const t = mcpTarget(ws);
    report(gwRunning(t), `MCP gateway ${gatewayBase()}`);
    // domain.json mcp.servers is what this workspace needs to work.
    const { rows, unknown } = mcpInventory(ws);
    for (const n of unknown) report(false, `needed MCP ${n}: environment ${activeProfileName(ws)} does not provide it`);
    for (const r of rows.filter((x) => x.needed)) {
      const why = r.unavailable ? `: unavailable here (${r.unavailable})`
        : r.configured ? '' : `: not configured${r.missing.length ? ` (missing ${r.missing.join(', ')})` : ''} - gojo add-mcp ${r.name}`;
      report(!r.unavailable && r.configured, `needed MCP ${r.name}${why}`);
    }
  }
  if (failures) process.exitCode = 1;
  else if (!opts.json) note('all domain checks passed');
  if (opts.json) process.stdout.write(`${JSON.stringify({ ok: failures === 0, failures, warnings: rows.filter((r) => r.level === 'warn').length, workspace: ws, checks: rows }, null, 2)}\n`);
}

// ── MCP gateway supervision ─────────────────────────────────────────────────

// ── per-machine MCP selection ───────────────────────────────────────────────

// ── gateway control files ───────────────────────────────────────────────────

// ── MCP Bundles (.mcpb) ─────────────────────────────────────────────────────

// ── mandatory plugins (APM) ─────────────────────────────────────────────────

/** Install an already prepared surface; the trust re-check precedes all APM/Claude writes. */
function executePreparedPlugins(prepared, opts = {}) {
  const { ws, config, resolutions, stages } = prepared;
  const cfgPlugins = config.plugins || [];
  if (!cfgPlugins.length) { note('no mandatory plugins configured'); return resolutions; }
  assertWorkspaceStillTrusted(ws, opts);
  if (!haveCmd('apm')) fail('apm CLI not found; install APM before syncing mandatory plugins');
  fs.mkdirSync(claudeSkillsDir(), { recursive: true });
  ensureMarketplace(config);

  for (const plugin of cfgPlugins) {
    say(`plugin ${plugin.name} (mandatory)`);
    if (plugin.kind === 'git-subdir') {
      const stage = stages[plugin.name];
      backupSkill(plugin.name, path.join(stage, '.apm', 'skills', plugin.name, 'SKILL.md'));
      removeStaleStagedDeps(stage);
      const r = runApm(['install', stage, '-g', '-t', 'claude', '--force'], { stdio: 'inherit' });
      if (r.status !== 0) fail(`APM install failed for ${plugin.name}`);
      const deployed = path.join(claudeSkillsDir(), plugin.name, 'SKILL.md');
      if (!fs.existsSync(deployed)) fail(`APM reported success but ${plugin.name} is not deployed`);
      note(`${plugin.name}: installed at ${path.dirname(deployed)}`);
    } else if (plugin.kind === 'apm') {
      const r = runApm(['install', plugin.package, '-g', '-t', 'claude'], { stdio: 'inherit' });
      if (r.status !== 0) fail(`APM install failed for ${plugin.package}`);
      if (plugin.aliasOf) syncSkillAlias(plugin);
    }
  }
  return resolutions;
}

function syncPlugins(opts = {}) {
  return executePreparedPlugins(opts.prepared || preparePlugins(opts), opts);
}

async function cmdPlugins(opts) {
  const sub = opts.positionals[0] || 'status';
  const plugins = pluginConfig().plugins || [];
  if (sub === 'status' || sub === 'list') {
    say(`mandatory plugins (${plugins.length})`);
    for (const p of plugins) {
      const dir = path.join(claudeSkillsDir(), p.name);
      note(`${fs.existsSync(path.join(dir, 'SKILL.md')) ? 'ok  ' : '--  '}${p.name.padEnd(26)} ${dir}`);
    }
    note(`claude config: ${claudeConfigDir()}`);
    return;
  }
  if (sub === 'sync') {
    const ws = workspaceDir();
    let lock = null;
    if (rawDomain(ws)) {
      const domain = loadDomain(ws);
      lock = readDomainLock(ws, false);
      if (lock) {
        const problems = lockIdentityProblems(ws, domain, lock);
        if (problems.length) fail(`domain lock is stale:\n  - ${problems.join('\n  - ')}`);
      }
    }
    const prepared = preparePlugins({ ws, lock });
    await gateWorkspaceTrust(ws, opts);
    return syncPlugins({ ws, prepared });
  }
  return fail(`unknown plugins subcommand: ${sub} (status|sync)`);
}

// ── gojo task ───────────────────────────────────────────────────────────────

// ── agent support: status, managed CLAUDE.md, hooks, foreach ────────────────
// Everything an agent inside a workspace needs in one call, and the Claude Code
// hooks that enforce the workspace rules. Read-only except agents-md/hooks.

// ── managed CLAUDE.md / AGENTS.md ───────────────────────────────────────────

// ── Claude Code hooks ───────────────────────────────────────────────────────

// ── foreach ─────────────────────────────────────────────────────────────────

// ── worktree removal ────────────────────────────────────────────────────────

/** `gojo <command> --help` (narrowed to one subcommand when given); '' for an unknown command. */
function commandHelp(cmd, sub = '') { return registryHelp(cmd, { sub }); }

/** Bare `gojo`: a short status summary inside a workspace, the full short help outside one. */
function bareHelp() {
  const cwd = currentDirectory();
  let inside = null;
  try { inside = cwd ? workspaceContaining(cwd, workspaceEntries(readGojoSettings())) : null; } catch { inside = null; }
  if (!inside || !fs.existsSync(domainFile(inside.path))) return help();
  const ws = inside.path;
  let summary;
  try {
    summary = softly(() => {
      const raw = rawDomain(ws) || {};
      const team = workspaceIdentity(raw, { username: settingsUsername() }).teamName;
      const branch = gitText(ws, ['branch', '--show-current']) || '(detached)';
      const repos = declaredRepositories(loadDomain(ws));
      const cloned = repos.filter((repo) => fs.existsSync(path.join(safeDomainPath(ws, repo.path, 'repository path'), '.git'))).length;
      return [
        `Workspace  ${inside.name || path.basename(ws)}  ${ws}`,
        `Branch     ${branch}${team ? `  (team ${team})` : ''}`,
        `Repos      ${repos.length} declared, ${cloned} cloned; gojo status shows drift and worktrees`,
      ];
    });
  } catch {
    summary = [`Workspace  ${inside.name || path.basename(ws)}  ${ws}`, 'gojo doctor names the fix for what could not be read here'];
  }
  process.stdout.write(workspaceHelp(summary));
}

// ── positional arity ────────────────────────────────────────────────────────
// Each registry entry's `arity` (src/commands/registry.mjs) says how many
// positionals follow the command word.
// A specific stray argument that deserves a pointer instead of the generic text.
const STRAY_HINTS = {
  'mcp clients status': "use gojo mcp status (read-only) to check the gateway" };

function checkArity(cmd, opts, rest) {
  const entry = cmd ? findCommand(cmd) : null;
  if (!entry || (cmd === 'worktree' && rest[0] === 'guard')) return;
  let rule = entry.arity;
  let used = 0; // positionals consumed by subcommand words
  let label = cmd;
  while (rule && typeof rule === 'object') {
    const sub = opts.positionals[used];
    if (sub === undefined || !Object.hasOwn(rule, sub)) return;
    rule = rule[sub];
    label += ` ${sub}`;
    used += 1;
  }
  const strays = opts.positionals.slice(used + (Number.isFinite(rule) ? rule : opts.positionals.length));
  if (!strays.length) return;
  const hint = STRAY_HINTS[`${label} ${strays[0]}`];
  const more = strays.length > 1 ? ` (+${strays.length - 1} more)` : '';
  const help = commandHelp(cmd) ? `gojo ${cmd} --help` : 'gojo --help';
  fail(`unexpected argument '${strays[0]}'${more} for gojo ${label}${hint ? `; ${hint}` : ` (see ${help})`}`);
}

// ── dispatch ────────────────────────────────────────────────────────────────
// The code each registry command runs, keyed by its canonical name (aliases
// resolve through the registry first). A test checks this matches the
// registry exactly. As commands move into src/commands/<name>.mjs, their
// registry entry gains a load() and the row here goes away.
const HANDLERS = {
  clone: cmdClone, new: cmdNew, init: cmdInit, doctor: doctorDomain,
  sync: syncDomain,
  configure: cmdSetup, plugins: cmdPlugins,
};

async function main(argv) {
  let cmd = argv[0];
  let rest = argv.slice(1);
  if (cmd === 'run' && rest.length === 1 && ['-h', '--help'].includes(rest[0])) { process.stdout.write(commandHelp('run')); return; }
  if (cmd === 'run') return (await import('./src/commands/run.mjs')).run({ positionals: rest });
  if (cmd && cmd.startsWith('-')) { rest = argv; cmd = undefined; }

  const opts = { hostCreds: false, up: false, noLink: false, workdir: '', follow: false, print: false, positionals: [] };
  if (cmd === 'foreach') { const at = rest.indexOf('--'); if (at >= 0) { opts.foreachArgs = rest.slice(at + 1); rest = rest.slice(0, at); } }
  const rawGuardArgs = cmd === 'worktree' && rest[0] === 'guard';
  invocation.guarded = rawGuardArgs;
  for (let i = 0; i < rest.length; i++) {
    if (rawGuardArgs) { opts.positionals = rest; break; } // Git flags belong to the guarded command
    const a = rest[i];
    if (a === '-f' || a === '--follow') opts.follow = true;
    else if (a === '--git-ssh') opts.gitSsh = rest[++i] || '';
    else if (a === '--workspace') {
      const dir = rest[++i] || fail('--workspace needs a path');
      opts.workspacePath = posixPath(path.resolve(dir));
      invocation.workspaceOverride = opts.workspacePath; // this invocation only; never persisted
    }
    else if (a === '--default') opts.makeDefault = true;
    else if (a === '--home') opts.home = true;
    else if (a === '--repos') opts.repos = true;
    else if (a === '--orca') opts.orca = true;
    else if (a === '--herdr') opts.herdr = true;
    else if (a === '--origin') opts.origin = rest[++i] || '';
    else if (a === '--branch') opts.branch = rest[++i] || '';
    else if (a === '--apply') opts.apply = true;
    else if (a === '--push') opts.push = true;
    else if (a === '--force-origin') opts.forceOrigin = true;
    else if (a === '--skip-uncloned') opts.skipUncloned = true;
    else if (a === '--resolve-remote') opts.resolveRemote = true;
    else if (a === '--focus') opts.focus = true;
    else if (a === '--no-focus') opts.focus = false;
    else if (a === '--recreate') opts.recreate = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--trust') opts.trust = true;
    else if (a === '--show') opts.show = true;
    else if (a === '--revoke') opts.revoke = true;
    else if (a === '--shell') opts.shell = true;
    else if (a === '--group') opts.group = rest[++i] || '';
    else if (a === '-y' || a === '--yes') opts.yes = true;
    else if (a === '--export') opts.export = true;
    else if (a === '--scaffold') opts.scaffold = true;
    else if (a === '--no-plugins') opts.noPlugins = true;
    else if (a === '--no-mcp') opts.noMcp = true;
    else if (a === '--no-agents') opts.noAgents = true;
    else if (a === '--resume') opts.resume = true;
    else if (a === '--worktrees') opts.worktrees = true;
    else if (a === '--merged') opts.merged = true;
    else if (a === '--cleanup') opts.cleanup = true;
    else if (a === '--ff-only') opts.ffOnly = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--task') opts.task = rest[++i] || '';
    else if (a === '--update-lock') opts.updateLock = true;
    else if (a === '--frozen') opts.frozen = true;
    else if (a === '--base') opts.base = rest[++i] || '';
    else if (a === '--locked-base') opts.lockedBase = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--verify') opts.verify = true;
    else if (a === '--no-start') opts.noStart = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--none') opts.none = true;
    else if (a === '--reset') opts.reset = true;
    else if (a === '--replace') opts.replace = true;
    else if (a === '--overwrite') opts.overwrite = true;
    else if (a === '--from') opts.from = rest[++i] || '';
    else if (a === '--path') opts.path = rest[++i] || '';
    else if (a === '--in-domain') opts.inDomain = true;
    else if (a === '--env-from') {
      const value = rest[i + 1];
      if (!value || value.startsWith('-')) fail('--env-from needs a value');
      opts.envFrom = rest[++i];
    }
    else if (a === '--team') {
      const value = rest[i + 1];
      if (!value || value.startsWith('-')) fail('--team needs a value');
      opts.team = rest[++i];
    }
    else if (a === '--wiki') opts.wiki = rest[++i] || '';
    else if (a === '--artifacts') opts.artifacts = rest[++i] || '';
    else if (a === '--ref') opts.ref = rest[++i] || '';
    else if (a === '--scope') opts.scope = rest[++i] || '';
    else if (a === '--repo') (opts.repoFlags ||= []).push(rest[++i] || '');
    else if (a === '--parent') opts.parent = rest[++i] || '';
    else if (a === '--state') opts.state = rest[++i] || '';
    else if (a === '--tree') opts.tree = true;
    else if (a === '-m' || a === '--message') opts.message = rest[++i] || '';
    else if (a === '--body') opts.body = rest[++i] || '';
    else if (a === '--reason') opts.reason = rest[++i] || '';
    else if (a === '--user') {
      const value = rest[i + 1];
      if (!value || value.startsWith('-')) fail('--user needs a value');
      opts.user = rest[++i];
    }
    else if (a === '--common') opts.common = true;
    else if (a === '--profile') opts.profile = rest[++i] || '';
    else if (a === '--name') opts.name = rest[++i] || '';
    else if (a === '--set') (opts.set ||= []).push(rest[++i] || '');
    else if (a === '-h' || a === '--help') { const text = cmd ? commandHelp(cmd, opts.positionals[0]) : ''; if (text) process.stdout.write(text); else help(); return; }
    else if (a === '-v' || a === '--version') { console.log(`gojo ${VERSION}`); return; }
    else if (a.startsWith('-')) fail(`unknown option: ${a} (see gojo --help)`);
    else opts.positionals.push(a); // e.g. `gojo orca start`
  }

  invocation.options = opts;
  checkArity(cmd, opts, rest);
  if (opts.resume && cmd !== 'new') fail('--resume is only valid with gojo new');
  if (opts.home && cmd !== 'clone') fail('--home is only valid with gojo clone');
  if (opts.repos && cmd !== 'init') fail('--repos is only valid with gojo init');
  if (opts.trust && !['new', 'init', 'clone', 'sync', 'configure', 'setup'].includes(cmd)) {
    fail('--trust is only valid with gojo new, init, clone, sync or configure');
  }
  if (cmd && findCommand(cmd)) runTrustMigration(cmd);
  requireRegisteredWorkspace(cmd, opts);
  announceWorkspace(cmd, opts);
  if (cmd === undefined) return bareHelp();
  const entry = findCommand(cmd); // aliases resolve to their command
  // A command in src/commands/ loads on use: the registry entry carries a
  // load(), so starting up only pays for the command being run.
  const loaded = entry?.load ? await entry.load() : null; // a module may export per-command functions
  const handler = entry && (HANDLERS[entry.name] || (loaded && (loaded[entry.name] || loaded.run)?.bind(loaded)));
  if (!handler) fail(`unknown command: ${cmd} (see gojo --help)`);
  return handler(opts);
}

// A closed pipe (e.g. `gojo task list | head -1`) is a normal way to stop reading.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (e) => { if (e?.code === 'EPIPE') process.exit(0); throw e; });
}
const reportFatal = (e) => {
  const { text, exitCode } = describeFatal(e, { debug: process.env.GOJO_DEBUG === '1' });
  if (text) { try { process.stderr.write(`${text}\n`); } catch { /* stderr closed */ } }
  process.exit(exitCode);
};
process.on('uncaughtException', reportFatal);
process.on('unhandledRejection', reportFatal);
installPendingRecoveryHint();
try {
  await main(process.argv.slice(2));
} catch (e) {
  reportFatal(e);
}
