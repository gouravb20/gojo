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

function cmdOrcaStart() {
  const cli = orcaCli();
  if (!cli) fail('orca CLI not found — run `gojo orca install` first');
  const existing = readPid(orcaPidFile());
  if (existing) fail(`orca serve already running (pid ${existing}); use \`gojo orca stop\` first`);
  const port = cfg('GOJO_ORCA_PORT', '6768');
  const log = orcaLogFile();
  const out = fs.openSync(log, 'a');
  const child = spawn(cli, ['serve', '--port', String(port), '--pairing-address', '127.0.0.1'], {
    cwd: fs.existsSync(workspaceDir()) ? workspaceDir() : os.homedir(),
    detached: true, stdio: ['ignore', out, out], env: process.env });
  child.unref();
  fs.writeFileSync(orcaPidFile(), String(child.pid));
  fs.closeSync(out);
  say(`orca serve started (pid ${child.pid})`);
  note(`port:   ${port} (loopback)`);
  note(`log:    ${log}`);
  note(`pairing: watch the log for the access link — it is a secret`);
}

function cmdOrcaStop() {
  const pid = readPid(orcaPidFile());
  if (!pid) { note('orca serve is not running (no live pidfile)'); fs.rmSync(orcaPidFile(), { force: true }); return; }
  process.kill(pid, 'SIGTERM');
  fs.rmSync(orcaPidFile(), { force: true });
  say(`sent SIGTERM to orca serve (pid ${pid})`);
}

function cmdOrcaStatus() {
  const pid = readPid(orcaPidFile());
  const port = cfg('GOJO_ORCA_PORT', '6768');
  say(`orca cli: ${orcaCli() || `not installed (pinned release ${orcaVersion()})`}`);
  say(`serve:    ${pid ? `running (pid ${pid})` : 'not running'}`);
  note(`port ${port}, log ${orcaLogFile()}`);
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

/** Where a task's local notes live (the directory exists once the worktree was created). */
function ensureActiveContextPath(ws, policy, group, repo, taskDir) {
  return path.resolve(resolveContextRoot(ws, policy.contextRoot), group, repo, taskDir);
}

function worktreeParts(group, repo, task) {
  for (const [label, value] of [['group', group], ['repository', repo]]) {
    if (!/^[A-Za-z0-9._-]+$/.test(value || '')) fail(`${label} must be one safe path segment`);
  }
  if (!task || task.startsWith('/') || task.includes('\\') || task.split('/').some((p) => !p || p === '.' || p === '..')) {
    fail('task must be a safe relative branch/path name');
  }
}

function worktreeDestination(ws, domain, group, repo, task, taskDir = task) {
  worktreeParts(group, repo, task);
  const layout = domain.worktrees.layout || '{group}/{repo}/{task}';
  for (const token of ['{group}', '{repo}', '{task}']) if (!layout.includes(token)) fail(`worktrees.layout must contain ${token}`);
  const relative = layout.replaceAll('{group}', group).replaceAll('{repo}', repo).replaceAll('{task}', taskDir);
  const root = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true);
  const dest = path.resolve(root, relative);
  if (dest !== root && !dest.startsWith(`${root}${path.sep}`)) fail('worktrees.layout escapes worktrees.root');
  return dest;
}

/**
 * The wiki and artifacts repositories are top-level (not under repositories.root).
 * They are worktree-capable like any declared repository: the group is the
 * setting name ('artifacts' or 'wiki') and the repo is the folder name, so
 * gojo worktree create artifacts <task> works. Only configured repositories count.
 */
function topLevelRepos(ws, domain) {
  const found = new Map();
  for (const group of ['wiki', ...SHARED_FOLDERS]) {
    const section = domain[group];
    if (!section?.repo || typeof section.path !== 'string') continue;
    const repo = path.basename(section.path.replace(/\/+$/, ''));
    if (!/^[A-Za-z0-9._-]+$/.test(repo) || repo === '.' || repo === '..') continue;
    found.set(`${group}/${repo}`, { group, repo, source: safeDomainPath(ws, section.path, `${group}.path`) });
  }
  return found;
}

function worktreeSource(ws, domain, group, repo) {
  worktreeParts(group, repo, 'task');
  const top = topLevelRepos(ws, domain).get(`${group}/${repo}`);
  if (top) return top.source;
  return safeDomainPath(ws, `${domain.repositories.root}/${group}/${repo}`, 'worktree source');
}

// Herdr only opens declared repositories; it neither clones nor creates Git worktrees.
function herdrRepoDeclarations(ws, domain) {
  const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
  const repos = new Map();
  for (const item of repositoryEntries(domain)) {
    const source = safeDomainPath(ws, normalizeRepo(item).path, 'repository path');
    const parts = path.relative(root, source).split(path.sep);
    if (parts.length !== 2 || !parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p) && p !== '..' && p !== '.')) continue;
    const [group, repo] = parts;
    repos.set(`${group}/${repo}`, { group, repo, source });
  }
  for (const [key, top] of topLevelRepos(ws, domain)) repos.set(key, top);
  return repos;
}

function gitInspect(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.replace(/\r?\n$/, '') : null;
}

function isMainCheckout(source) {
  if (!fs.existsSync(path.join(source, '.git'))) return false;
  const root = gitInspect(source, 'rev-parse', '--show-toplevel');
  const own = gitInspect(source, 'rev-parse', '--absolute-git-dir');
  const common = gitInspect(source, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return Boolean(root && own && common && fs.realpathSync(root) === fs.realpathSync(source)
    && fs.realpathSync(own) === fs.realpathSync(common));
}

function samePathReal(a, b) {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}

function herdrExistingTask(ws, domain, repo, task) {
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  const destination = worktreeDestination(ws, domain, repo.group, repo.repo, task, taskDirectoryName(task, policy));
  const common = gitInspect(repo.source, 'rev-parse', '--absolute-git-dir');
  const taskRoot = gitInspect(destination, 'rev-parse', '--show-toplevel');
  const taskCommon = gitInspect(destination, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const taskGitDir = gitInspect(destination, 'rev-parse', '--absolute-git-dir');
  const branch = gitInspect(destination, 'symbolic-ref', '--quiet', 'HEAD');
  // The marker name hashes the path used at creation; a symlinked workspace path hashes differently, so fall back
  // to scanning this clone's markers for one whose recorded path is the same directory.
  let marker = common && readJson(markerPath(common, destination), null);
  if (common && !marker) {
    const dir = path.join(common, 'gojo-worktrees');
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')) : []) {
      const candidate = readJson(path.join(dir, name), null);
      if (candidate?.path && samePathReal(candidate.path, destination)) { marker = candidate; break; }
    }
  }
  const listed = gitInspect(repo.source, 'worktree', 'list', '--porcelain', '-z') || '';
  const registered = listed.split('\0\0').some((entry) => {
    const fields = entry.split('\0');
    if (!fields[0].startsWith('worktree ') || !fields.includes(`branch refs/heads/${task}`)) return false;
    const listedPath = fields[0].slice('worktree '.length);
    try { return fs.realpathSync(listedPath) === fs.realpathSync(destination); } catch { return false; }
  });
  if (!registered || !marker || marker.created_by !== 'gojo' || !samePathReal(marker.path, destination)
      || marker.branch !== task || branch !== `refs/heads/${task}` || !taskRoot || !taskCommon || !taskGitDir
      || fs.realpathSync(taskRoot) !== fs.realpathSync(destination)
      || fs.realpathSync(taskCommon) !== fs.realpathSync(common)
      || fs.realpathSync(taskGitDir) === fs.realpathSync(common)) {
    fail(`not an existing Gojo-owned task worktree: ${destination}`);
  }
  return { ...repo, task, destination };
}

// The native herdr adapter is loaded lazily so plain worktree commands never touch herdr.
async function herdrClient() {
  const { createHerdrClient } = await import('./src/herdr.mjs');
  const dir = path.join(stateDir(), 'herdr');
  return createHerdrClient({ lockDir: path.join(dir, 'locks'), stateFile: path.join(dir, 'mapping.json') });
}

async function herdrPreflight(client) {
  const status = await client.available();
  if (!status?.ok) fail(`herdr is not available: ${status?.reason || 'unknown reason'} (gojo never installs or starts herdr implicitly)`);
}

function herdrOwnedCwds(repo) {
  const listed = gitInspect(repo.source, 'worktree', 'list', '--porcelain', '-z') || '';
  const cwds = new Set([fs.realpathSync(repo.source)]);
  for (const field of listed.split('\0')) {
    if (field.startsWith('worktree ') && fs.existsSync(field.slice(9))) cwds.add(fs.realpathSync(field.slice(9)));
  }
  return [...cwds];
}

function herdrSpaceRequest(repo) {
  return { label: `${repo.group}/${repo.repo}`, cwd: fs.realpathSync(repo.source), ownedCwds: herdrOwnedCwds(repo) };
}

async function herdrOpenTask(client, repo, task, opts) {
  const space = herdrSpaceRequest(repo);
  return client.openTask({
    spaceLabel: space.label, spaceCwd: space.cwd, ownedCwds: space.ownedCwds,
    taskLabel: path.basename(task.destination), cwd: fs.realpathSync(task.destination) }, { focus: opts.focus !== false, recreate: Boolean(opts.recreate) });
}

function reportHerdr(results, opts) {
  if (opts.json) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  let attention = 0;
  for (const r of results) {
    for (const w of r.warnings || []) warn(`herdr ${r.target}: ${w}`);
    if (r.status === 'needs-attention' || r.status === 'error') attention++;
    if (opts.json) continue;
    const ids = [r.workspaceId, r.tabId].filter(Boolean).join(' ');
    note(`${r.status.padEnd(15)} ${r.target}${ids ? `  (${ids})` : ''}${r.reason ? `  - ${r.reason}` : ''}`);
  }
  if (attention) {
    warn(`${attention} herdr object(s) need attention; nothing was changed for them (rerun with --recreate to replace Gojo's record)`);
    process.exitCode = 1;
  }
}

function herdrDeclaredRepo(ws, domain, group, repo) {
  const found = herdrRepoDeclarations(ws, domain).get(`${group}/${repo}`);
  if (!found) fail(`${group}/${repo}: not a repository declared in domain.json`);
  if (!isMainCheckout(found.source)) fail(`${group}/${repo}: main checkout missing or not a Git main clone (${found.source}); run gojo sync`);
  return found;
}

async function cmdHerdr(opts) {
  const sub = opts.positionals[0];
  if (!sub || sub === 'install') return installHerdr();
  if (sub !== 'sync' && sub !== 'open') return fail(`unknown herdr subcommand: ${sub} (install|sync|open)`);
  const ws = opts.workspacePath || workspaceDir();
  const domain = loadDomain(ws);
  const client = await herdrClient();
  await herdrPreflight(client);
  const results = [];
  if (sub === 'sync') {
    if (opts.focus) fail('gojo herdr sync never focuses; use gojo herdr open <group> <repo> [task]');
    if (!opts.json) say(`herdr: one space per declared repository (${ws})`);
    for (const repo of herdrRepoDeclarations(ws, domain).values()) {
      const target = `${repo.group}/${repo.repo}`;
      if (!isMainCheckout(repo.source)) { results.push({ target, status: 'skipped', reason: 'not cloned (run gojo sync)' }); continue; }
      try {
        results.push({ target, ...(await client.ensureSpace(herdrSpaceRequest(repo), { focus: false, recreate: Boolean(opts.recreate) })) });
      } catch (e) {
        results.push({ target, status: 'error', reason: e.message });
      }
    }
    return reportHerdr(results, opts);
  }
  const [, group, repoName, task] = opts.positionals;
  if (!group || !repoName) fail('usage: gojo herdr open <group> <repo> [task] [--no-focus] [--recreate] [--json]');
  const repo = herdrDeclaredRepo(ws, domain, group, repoName);
  if (task) {
    const owned = herdrExistingTask(ws, domain, repo, task);
    const target = `${group}/${repoName}:${path.basename(owned.destination)}`;
    try { results.push({ target, ...(await herdrOpenTask(client, repo, owned, opts)) }); }
    catch (e) { results.push({ target, status: 'error', reason: e.message }); }
  } else {
    const target = `${group}/${repoName}`;
    try { results.push({ target, ...(await client.ensureSpace(herdrSpaceRequest(repo), { focus: opts.focus !== false, recreate: Boolean(opts.recreate) })) }); }
    catch (e) { results.push({ target, status: 'error', reason: e.message }); }
  }
  return reportHerdr(results, opts);
}

// The main-clone guard is an allowlist. The first word must be an allowed
// subcommand (so global options such as -c, -C, --git-dir, --exec-path can
// never precede it); some subcommands only allow specific sub-subcommands or
// exact forms; and options that write files or run programs are denied
// everywhere, including inside short-option clusters (-nO<pager>).
const GUARD_SUBCOMMANDS = {
  status: {}, diff: {}, log: {}, show: {}, 'rev-parse': {}, 'rev-list': {}, describe: {}, shortlog: {},
  'cat-file': {}, 'name-rev': {}, grep: {}, 'count-objects': {}, 'ls-files': {}, 'ls-tree': {},
  'for-each-ref': {}, 'show-ref': {}, 'merge-base': {}, blame: {}, annotate: {},
  reflog: { sub: ['show'], bare: true }, // expire/delete rewrite the reflog
  worktree: { sub: ['list'] },
  fetch: { exact: [['origin', '--prune']] } };
const GUARD_DENIED_LONG = ['--output', '--output-directory', '--exec-path', '--exec', '--upload-pack', '--receive-pack',
  '--config-env', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--open-files-in-pager', '--ext-diff',
  '--config'];
const GUARD_DENIED_SHORT = new Set(['o', 'O', 'c']);

function guardDenial(gitArgs) {
  const [sub, ...args] = gitArgs;
  const rule = Object.hasOwn(GUARD_SUBCOMMANDS, sub) ? GUARD_SUBCOMMANDS[sub] : null;
  if (!rule) return `'${sub}' is not a read-only subcommand`;
  if (rule.exact) {
    return rule.exact.some((form) => form.length === args.length && form.every((v, i) => v === args[i]))
      ? null : `only 'git ${sub} ${rule.exact.map((f) => f.join(' ')).join("' or '")}' is allowed`;
  }
  if (rule.sub) {
    if (!args.length) { if (!rule.bare) return `'git ${sub}' needs one of: ${rule.sub.join(', ')}`; }
    else if (!rule.sub.includes(args[0])) return `only 'git ${sub} ${rule.sub.join('|')}' is allowed`;
  }
  let pathspec = false;
  for (const arg of args) {
    if (pathspec) continue;
    if (arg === '--') { pathspec = true; continue; }
    if (arg.startsWith('--')) {
      // Git accepts any unambiguous prefix of a long option (--outp = --output).
      const name = arg.split('=')[0];
      if (GUARD_DENIED_LONG.some((d) => d === name || (name.length >= 3 && d.startsWith(name)))) return `option ${name} is not allowed`;
    } else if (/^-[^-]/.test(arg)) {
      // A short-option cluster; option values attached to it count too, which
      // only ever over-denies.
      for (const ch of arg.slice(1)) if (GUARD_DENIED_SHORT.has(ch)) return `option -${ch} is not allowed`;
    }
  }
  return null;
}

/**
 * Who is working here: the agent identity of a directory inside this
 * workspace. Linked worktrees of a declared repository resolve through the
 * main clone (git common dir), so their group/repo is the real repository even
 * when the worktree folder is named after a branch. Returns null outside the
 * workspace's repositories.
 */
/**
 * The ownership marker of a worktree. Markers are keyed by the path the worktree
 * was created at; Git reports the resolved path (/var vs /private/var on macOS),
 * so fall back to comparing resolved paths.
 */
function findWorktreeMarker(gitCommonDir, dir) {
  if (!gitCommonDir) return null;
  const file = markerPath(gitCommonDir, dir);
  const direct = readJson(file, null);
  if (direct) return { marker: direct, file };
  const folder = path.join(gitCommonDir, 'gojo-worktrees');
  const want = realpathLoose(dir);
  for (const name of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
    const found = readJson(path.join(folder, name), null);
    if (found?.path && realpathLoose(found.path) === want) return { marker: found, file: path.join(folder, name) };
  }
  return null;
}

function worktreeIdentity(ws, domain, dir = process.cwd()) {
  const top = gitText(dir, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const gitDir = gitText(dir, ['rev-parse', '--absolute-git-dir']);
  const common = gitText(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const branch = gitText(dir, ['branch', '--show-current']) || null;
  if (realpathLoose(top) === realpathLoose(ws)) return { kind: 'workspace', agent: `workspace/${path.basename(ws)}`, path: top, branch };
  const linked = Boolean(gitDir && common && realpathLoose(gitDir) !== realpathLoose(common));
  // The first entry of `git worktree list` is the main working tree, wherever its
  // Git data lives (a submodule's Git directory is under the workspace's .git/modules).
  const listed = linked ? gitText(top, ['worktree', 'list', '--porcelain']) : null;
  let main = linked ? (/^worktree (.+)$/m.exec(listed || '')?.[1] || path.dirname(common)) : top;
  // An absorbed submodule lists its Git directory as the main worktree; its real
  // working tree is recorded in core.worktree, relative to that Git directory.
  if (linked && common && realpathLoose(main) === realpathLoose(common)) {
    const r = spawnSync('git', ['--git-dir', common, 'config', 'core.worktree'], { encoding: 'utf8' });
    const wt = r.status === 0 ? (r.stdout || '').trim() : '';
    if (wt) main = path.resolve(common, wt);
  }
  let group; let repo;
  const topLevel = [...topLevelRepos(ws, domain).values()].find((t) => realpathLoose(t.source) === realpathLoose(main));
  if (topLevel) ({ group, repo } = topLevel);
  else {
    const root = realpathLoose(safeDomainPath(ws, domain.repositories.root, 'repositories.root'));
    const parts = path.relative(root, realpathLoose(main)).split(path.sep);
    if (parts.length !== 2 || parts.some((p) => !AGENT_NAME_RE.test(p) || p === '..' || p === '.')) return null;
    [group, repo] = parts;
  }
  if (!linked) return { kind: 'main', group, repo, task: null, agent: `${repo}/main`, path: top, branch, managed: false };
  const marker = findWorktreeMarker(common, top)?.marker ?? null;
  const task = marker?.task && AGENT_NAME_RE.test(marker.task) ? marker.task : path.basename(top);
  return {
    kind: 'worktree', group, repo, task, agent: `${repo}/${task}`, path: top, branch,
    managed: marker?.created_by === 'gojo' };
}

/** Linked worktrees of every main clone, grouped by the real repository. */
function groupedWorktrees(ws, domain) {
  const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
  const declaredPaths = new Set(repositoryEntries(domain).map((item) => slashTrim(normalizeRepo(item).path)));
  const groups = [];
  if (!fs.existsSync(root)) return groups;
  for (const group of fs.readdirSync(root).sort()) {
    const groupDir = path.join(root, group);
    if (!fs.statSync(groupDir).isDirectory()) continue;
    for (const repo of fs.readdirSync(groupDir).sort()) {
      const source = path.join(groupDir, repo);
      if (!fs.existsSync(path.join(source, '.git'))) continue;
      const r = spawnSync('git', ['-C', source, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
      if (r.status !== 0) continue;
      const worktrees = [];
      for (const block of r.stdout.split(/\n\n+/).filter(Boolean)) {
        const wt = /^worktree (.+)$/m.exec(block)?.[1];
        if (!wt || realpathLoose(wt) === realpathLoose(source) || !fs.existsSync(wt)) continue;
        const id = worktreeIdentity(ws, domain, wt);
        if (id?.kind !== 'worktree') continue;
        worktrees.push({ agent: id.agent, task: id.task, branch: id.branch, path: path.relative(ws, wt) || '.', managed: id.managed });
      }
      if (worktrees.length) {
        const declared = declaredPaths.has(path.relative(ws, source).split(path.sep).join('/'));
        groups.push({ group, repo, declared, worktrees: worktrees.sort((a, b) => a.task.localeCompare(b.task)) });
      }
    }
  }
  for (const top of topLevelRepos(ws, domain).values()) {
    if (!fs.existsSync(path.join(top.source, '.git'))) continue;
    const r = spawnSync('git', ['-C', top.source, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
    if (r.status !== 0) continue;
    const worktrees = [];
    for (const block of r.stdout.split(/\n\n+/).filter(Boolean)) {
      const wt = /^worktree (.+)$/m.exec(block)?.[1];
      if (!wt || realpathLoose(wt) === realpathLoose(top.source) || !fs.existsSync(wt)) continue;
      const id = worktreeIdentity(ws, domain, wt);
      if (id?.kind !== 'worktree') continue;
      worktrees.push({ agent: id.agent, task: id.task, branch: id.branch, path: path.relative(ws, wt) || '.', managed: id.managed });
    }
    if (worktrees.length) groups.push({ group: top.group, repo: top.repo, declared: true, worktrees: worktrees.sort((a, b) => a.task.localeCompare(b.task)) });
  }
  return groups;
}

/** Shell lines for `eval`: every value is a validated name or a quoted path. */
function identityShellLines(id) {
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  const lines = [`GOJO_AGENT=${q(id.agent)}`, `GOJO_AGENT_KIND=${q(id.kind)}`];
  if (id.group) lines.push(`GOJO_GROUP=${q(id.group)}`, `GOJO_REPO=${q(id.repo)}`);
  if (id.task) lines.push(`GOJO_TASK=${q(id.task)}`);
  return lines.map((l) => `export ${l}`).join('\n');
}

/** Create one task worktree (`gojo worktree create` and `gojo task start --worktrees`). */
function createTaskWorktree(ws, domain, policy, topLevel, group, repo, task, { base = '', lockedBase = false } = {}) {
  const source = worktreeSource(ws, domain, group, repo);
  if (!fs.existsSync(path.join(source, '.git'))) fail(`worktree source is not a Git repository: ${source}`);
  const lock = readDomainLock(ws, false);
  if (lock) {
    const problems = lockIdentityProblems(ws, domain, lock);
    if (problems.length) fail(`cannot create a reproducible worktree with a stale lock:\n  - ${problems.join('\n  - ')}`);
  }
  const repoPath = `${domain.repositories.root}/${group}/${repo}`.replaceAll(path.sep, '/');
  const lockedCommit = lock?.repositories?.[repoPath]?.commit;
  const taskDir = taskDirectoryName(task, policy);
  const dest = worktreeDestination(ws, domain, group, repo, task, taskDir);
  ensureDomainIgnores(ws, domain);
  const sourceGitDir = gitOutput(source, ['rev-parse', '--absolute-git-dir'], `could not resolve Git directory for ${source}`);
  return createLifecycleWorktree({
    ws, source, sourceGitDir, group, repoName: repo, branch: task, destination: dest,
    baseOverride: base || '', lockedCommit: lockedCommit || '', useLockedBase: Boolean(lockedBase), policy,
    topLevel: topLevel.has(`${group}/${repo}`) });
}

async function cmdWorktree(opts) {
  const sub = opts.positionals[0] || 'list';
  const ws = opts.workspacePath || workspaceDir();
  let herdr = null;
  if (sub === 'create' && opts.herdr) {
    // Preflight before anything that can touch Git, including Git-backed profile resolution in loadDomain.
    herdr = await herdrClient();
    await herdrPreflight(herdr);
  }
  const domain = loadDomain(ws);
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  const topLevel = topLevelRepos(ws, domain);
  // `gojo worktree create artifacts <task>` is shorthand for `... artifacts <folder> <task>`.
  if (['create', 'path', 'context-path', 'remove'].includes(sub) && opts.positionals.length === 3) {
    const top = [...topLevel.values()].find((t) => t.group === opts.positionals[1]);
    if (top) opts.positionals.splice(2, 0, top.repo);
  }
  if (sub === 'guard') {
    const group = opts.positionals[1];
    const repo = opts.positionals[2];
    const gitArgs = opts.positionals.slice(3);
    if (!group || !repo || !gitArgs.length) fail('usage: gojo worktree guard <group> <repo> <git-subcommand> [args...]');
    const source = worktreeSource(ws, domain, group, repo);
    if (!fs.existsSync(path.join(source, '.git'))) fail(`main clone is not a Git repository: ${source}`);
    if (!topLevel.has(`${group}/${repo}`) && policy.repositoryGroups.length && !policy.repositoryGroups.includes(group)) fail(`${group}/${repo}: group is not allowed by worktree policy`);
    const denied = guardDenial(gitArgs);
    if (denied) fail(`main clone is read-only: git ${gitArgs.join(' ')} is not allowed in ${source} (${denied}); use a task worktree`);
    note(`allowed: git ${gitArgs.join(' ')} (read-only main-clone operation)`);
    return;
  }
  if (sub === 'create') {
    const group = opts.positionals[1];
    const repo = opts.positionals[2];
    const task = opts.positionals[3];
    if (!group || !repo || !task) fail('usage: gojo worktree create <group> <repo> <task> [--base ref] [--locked-base] [--herdr] | gojo worktree create artifacts|wiki <task>');
    const source = worktreeSource(ws, domain, group, repo);
    if (herdr && (!herdrRepoDeclarations(ws, domain).has(`${group}/${repo}`) || !isMainCheckout(source))) {
      fail(`${group}/${repo}: --herdr requires a declared main checkout`);
    }
    const result = createTaskWorktree(ws, domain, policy, topLevel, group, repo, task, { base: opts.base, lockedBase: opts.lockedBase });
    say(`created worktree ${result.destination}`);
    note(`branch:  ${result.branch}`);
    note(`base:    ${result.baseRef} (${result.commit})`);
    note(`owner:   ${result.marker}`);
    note(`context: ${result.context}`);
    if (herdr) {
      const repoInfo = herdrRepoDeclarations(ws, domain).get(`${group}/${repo}`);
      const target = `${group}/${repo}:${path.basename(result.destination)}`;
      let opened;
      try { opened = { target, ...(await herdrOpenTask(herdr, repoInfo, { destination: result.destination }, opts)) }; }
      catch (e) { opened = { target, status: 'error', reason: e.message }; }
      reportHerdr([opened], opts);
      if (process.exitCode) warn(`the worktree was created; retry the herdr tab with: gojo herdr open ${group} ${repo} ${task}`);
    }
    return;
  }
  if (sub === 'path') {
    const [, group, repo, task] = opts.positionals;
    if (!group || !repo || !task) fail('usage: gojo worktree path <group> <repo> <task>');
    process.stdout.write(`${worktreeDestination(ws, domain, group, repo, task, taskDirectoryName(task, policy))}\n`);
    return;
  }
  if (sub === 'context-path') {
    const [, group, repo, task] = opts.positionals;
    if (!group || !repo || !task) fail('usage: gojo worktree context-path <group> <repo> <task>');
    const taskDir = taskDirectoryName(task, policy);
    worktreeParts(group, repo, task);
    process.stdout.write(`${ensureActiveContext(ws, policy.contextRoot, group, repo, taskDir)}\n`);
    return;
  }
  if (sub === 'list') {
    const groups = groupedWorktrees(ws, domain);
    if (opts.json) { process.stdout.write(`${JSON.stringify(groups, null, 2)}\n`); return; }
    if (!groups.length) { note('no task worktrees'); return; }
    for (const g of groups) {
      process.stdout.write(`${g.group}/${g.repo}  (${g.worktrees.length} worktree${g.worktrees.length === 1 ? '' : 's'})${g.declared === false ? '  (undeclared)' : ''}\n`);
      const width = Math.max(...g.worktrees.map((w) => w.agent.length));
      for (const w of g.worktrees) {
        process.stdout.write(`  ${w.agent.padEnd(width)}  ${w.branch || '(detached)'}  ${w.path}${w.managed ? '' : '  (not created by gojo)'}\n`);
      }
    }
    return;
  }
  if (sub === 'remove') {
    const [, group, repo, task] = opts.positionals;
    if (!group || !repo || !task) fail('usage: gojo worktree remove <group> <repo> <task> [--force] | gojo worktree remove artifacts|wiki <task>');
    const source = worktreeSource(ws, domain, group, repo);
    const result = removeTaskWorktree(source, worktreeDestination(ws, domain, group, repo, task, taskDirectoryName(task, policy)), { force: Boolean(opts.force) });
    say(`removed worktree ${result.destination}`);
    note(result.branch ? (result.branchDeleted ? `branch ${result.branch} deleted (it was merged)` : `branch ${result.branch} kept (delete it with git branch -D when you no longer need it)`) : 'no branch');
    note(`notes kept in ${ensureActiveContextPath(ws, policy, group, repo, taskDirectoryName(task, policy))}`);
    return;
  }
  if (sub === 'prune') {
    const report = pruneWorktrees(ws, domain, opts);
    if (opts.json) { process.stdout.write(`${JSON.stringify(report, null, 2)}\n`); return; }
    for (const line of report.pruned) note(`pruned ${line}`);
    for (const label of report.merged) note(`${opts.apply ? 'removed' : 'would remove'} ${label} (merged)`);
    for (const line of report.kept) note(`kept ${line}`);
    if (opts.merged && report.merged.length && !opts.apply) note('dry run: add --apply to remove the merged worktrees');
    if (!report.pruned.length && !report.merged.length && !report.kept.length) note('nothing to prune');
    return;
  }
  if (sub === 'whoami') {
    const id = worktreeIdentity(ws, domain, process.cwd());
    if (!id) { if (!opts.shell) warn('not inside this gojo workspace or one of its repositories'); process.exitCode = 1; return; }
    if (opts.shell) { process.stdout.write(`${identityShellLines(id)}\n`); return; }
    if (opts.json) { process.stdout.write(`${JSON.stringify(id, null, 2)}\n`); return; }
    process.stdout.write(`${id.agent}\n`);
    if (id.kind === 'main') warn(`${id.group}/${id.repo} is a read-only main clone; start work with: gojo worktree create ${id.group} ${id.repo} <task>`);
    return;
  }
  return fail(`unknown worktree subcommand: ${sub} (guard|create|remove|prune|path|context-path|list|whoami)`);
}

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

/** gojo wiki|artifacts [show|set <url> [--ref R]|unset] */
async function cmdWikiOrArtifacts(kind, opts) {
  const ws = opts.workspacePath || workspaceDir();
  const [sub = 'show', url] = opts.positionals;
  if (sub === 'show') {
    const domain = loadDomain(ws);
    const entry = domain[kind];
    say(`${kind}: ${entry.path}/`);
    if (entry.repo) {
      note(`repository: ${maskGitUrl(entry.repo)}${entry.ref ? ` (ref ${entry.ref})` : ''}`);
      note(kind === 'wiki' ? 'cloned and locked like a declared repository' : kind === 'tasks'
        ? 'Git submodule of the workspace; works on your user branch, default branch is the team branch'
        : 'Git submodule of the workspace; gojo publish records its commit');
    } else if (kind === 'wiki') {
      note('folder tracked by the workspace repository (Markdown only)');
    } else {
      warn(sharedUntrackedText(kind, entry.path));
    }
    return;
  }
  if (sub === 'set') {
    if (!url) fail(`usage: gojo ${kind} set <git-url> [--ref BRANCH]`);
    assertGitSource(url, kind);
    if (opts.ref) { const p = gitRefProblem(opts.ref); if (p) fail(`--ref ${p}`); }
    // A folder with files will be adopted into the clone by the next sync: prove the
    // repository is usable now, before domain.json changes.
    const local = loadDomain(ws)[kind];
    const localDest = safeDomainPath(ws, local.path, `${kind}.path`);
    const adopting = isAdoptableFolder(localDest);
    const heads = adopting ? probeAdoptionRemote(url, opts.ref, local.path, kind) : null;
    // A wiki repository keeps its pages on a `wiki` branch; artifacts use the remote default.
    let ref = opts.ref;
    if (kind === 'wiki') {
      if (!opts.ref && heads?.has('wiki')) { note('wiki: using branch wiki'); ref = 'wiki'; }
      else ref = await resolveRemoteRef(url, opts.ref, ['wiki'], 'wiki');
    }
    updateDomain(ws, (doc) => {
      const current = doc[kind] && typeof doc[kind] === 'object' ? doc[kind] : {};
      const next = { ...current, path: current.path || kind, repo: url };
      if (ref) next.ref = ref;
      if (kind === 'wiki' && Array.isArray(doc.repositories?.wiki)) {
        // Fold a single list-style declaration into the top-level object.
        const listed = doc.repositories.wiki;
        if (listed.length > 1) fail('domain.json declares more than one wiki; keep one');
        if (listed.length && !current.path) next.path = normalizeRepo(listed[0]).path || 'wiki';
        delete doc.repositories.wiki;
      }
      doc[kind] = next;
      return doc;
    });
    say(`${kind} repository set to ${maskGitUrl(url)}`);
    if (adopting) {
      warn(`${local.path}/ has ${countLocalFiles(localDest)} local file(s); gojo sync will clone ${maskGitUrl(url)} beside it, move them in as uncommitted changes (files already on the remote win; clashes are kept as <name>.local) and register the submodule`);
    }
    note('next: gojo sync --update-lock');
    return;
  }
  if (sub === 'unset') {
    updateDomain(ws, (doc) => {
      if (!doc[kind]?.repo) return null;
      const { repo, ref, ...rest } = doc[kind];
      doc[kind] = { ...rest, path: rest.path || kind };
      return doc;
    });
    say(`${kind} repository removed from domain.json; the local folder was left in place`);
    if (kind !== 'wiki') warn(sharedUntrackedText(kind, loadDomain(ws)[kind].path));
    note('next: gojo sync --update-lock');
    return;
  }
  fail(`unknown ${kind} subcommand: ${sub} (show|set|unset)`);
}

// ── gojo task ───────────────────────────────────────────────────────────────

const TASK_STATE_COMMANDS = { init: 'initialized', start: 'working', block: 'blocked', unblock: 'working', done: 'completed', drop: 'dropped' };

function taskContext(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const domain = rawDomain(ws) ? loadDomain(ws) : null;
  const roots = {
    user: path.join(workspaceHome(), 'tasks'),
    mine: domain ? path.join(ws, '.gojo', 'tasks', 'mine') : null,
    workspace: domain ? path.join(ws, '.gojo', 'tasks', 'workspace') : null,
    repo: domain ? safeDomainPath(ws, domain.tasks.path, 'tasks.path') : null };
  const username = workspaceIdentity(domain || {}, { username: usernameOverride(opts) }).username;
  const lockFile = path.join(stateDir(), 'locks', `tasks-${crypto.createHash('sha256').update(`${ws}\0${roots.user}`).digest('hex').slice(0, 16)}`);
  return { ws, domain, roots, username, lockFile };
}

/** One entry per repository of the task: where its worktree is and what state it is in. */
function taskWorktreeStatus(ctx, task) {
  if (!ctx.domain) return [];
  const policy = loadWorktreePolicy(ctx.ws, activeProfileDir(ctx.ws));
  const branch = task.branch || task.id;
  return (task.repos || []).map((ref) => {
    const [group, repo] = ref.split('/');
    const source = worktreeSource(ctx.ws, ctx.domain, group, repo);
    const dest = worktreeDestination(ctx.ws, ctx.domain, group, repo, branch, taskDirectoryName(branch, policy));
    const exists = fs.existsSync(path.join(dest, '.git'));
    return {
      repo: ref, path: path.relative(ctx.ws, dest), exists,
      branch: exists ? gitText(dest, ['branch', '--show-current']) || null : null,
      dirty: exists ? Boolean(gitText(dest, ['status', '--porcelain'])) : null,
      unpushed: exists ? Number(gitText(source, ['rev-list', '--count', branch, '--not', '--remotes']) || 0) : null };
  });
}

/** `gojo task start --worktrees`: one worktree per repository, all on the same branch (the task id by default). */
function startTaskWorktrees(ctx, T, task, opts) {
  if (!ctx.domain) throw new UserError('worktrees need a workspace');
  const added = (opts.repoFlags || []).map(T.assertRepoRef);
  const repos = [...new Set([...(task.repos || []), ...added])];
  if (!repos.length) throw new UserError('this task names no repositories; pass --repo group/repo (repeatable)');
  if (task.scope === 'repo' && repos.length > 1) throw new UserError('a repo task names exactly one repository');
  for (const ref of repos) {
    if (!declaredRepositories(ctx.domain).some((r) => r.path === `${ctx.domain.repositories.root}/${ref}`)) throw new UserError(`${ref} is not a repository declared in domain.json`);
  }
  const branch = opts.branch || task.branch || task.id;
  const policy = loadWorktreePolicy(ctx.ws, activeProfileDir(ctx.ws));
  const topLevel = topLevelRepos(ctx.ws, ctx.domain);
  const lines = [];
  for (const ref of repos) {
    const [group, repo] = ref.split('/');
    const dest = worktreeDestination(ctx.ws, ctx.domain, group, repo, branch, taskDirectoryName(branch, policy));
    if (fs.existsSync(dest)) { note(`${ref}: worktree already exists (${path.relative(ctx.ws, dest)})`); continue; }
    const result = createTaskWorktree(ctx.ws, ctx.domain, policy, topLevel, group, repo, branch, { base: opts.base, lockedBase: opts.lockedBase });
    note(`${ref}: ${result.destination} (branch ${branch}, base ${result.baseRef})`);
    lines.push(`- ${ref}: ${path.relative(ctx.ws, result.destination)} (branch ${branch}, base ${result.baseRef})`);
  }
  let body = String(task.body || '').replace(/\s+$/, '');
  if (lines.length) {
    if (!/^## Worktrees\s*$/m.test(body)) body += `${body ? '\n\n' : ''}## Worktrees`;
    body += `\n${lines.join('\n')}\n`;
  } else body = task.body;
  return { ...task, repos, branch, body, updated: new Date().toISOString() };
}

/** `gojo task done --cleanup`: remove the task's clean, pushed worktrees; report what had to stay. */
function cleanupTaskWorktrees(ctx, task) {
  const policy = loadWorktreePolicy(ctx.ws, activeProfileDir(ctx.ws));
  const branch = task.branch || task.id;
  for (const ref of task.repos || []) {
    const [group, repo] = ref.split('/');
    const dest = worktreeDestination(ctx.ws, ctx.domain, group, repo, branch, taskDirectoryName(branch, policy));
    if (!fs.existsSync(dest)) continue;
    try {
      const r = softly(() => removeTaskWorktree(worktreeSource(ctx.ws, ctx.domain, group, repo), dest));
      note(`removed worktree ${ref} (${path.relative(ctx.ws, r.destination)})${r.branchDeleted ? '' : '; branch kept'}`);
    } catch (e) { warn(`kept worktree ${ref}: ${e.message}`); }
  }
}

function taskLine(t) {
  return `${t.id} ${t.state.padEnd(12)} ${t.scope.padEnd(9)} ${(t.assignee || '-').padEnd(10)} ${(t.repos || []).join(',') || '-'}  ${t.title}${t.sharedAs ? `  (shared as ${t.sharedAs})` : ''}`;
}

function tasksRepoDir(ctx) {
  const entry = ctx.domain?.tasks;
  if (!entry?.repo) fail('no tasks repository is configured; run gojo task repo set <git-url>');
  const dir = ctx.roots.repo;
  if (!fs.existsSync(path.join(dir, '.git'))) fail(`${dir} is not cloned; run gojo sync`);
  return dir;
}

function tasksGit(dir, args, label) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) fail(`${label}: ${maskTextUrls((r.stderr || r.stdout || '').trim().slice(-400))}`);
  return (r.stdout || '').trim();
}

async function cmdTask(opts) {
  const [sub = 'list', ...args] = opts.positionals;
  if (sub === 'repo') { opts.positionals = args; return cmdWikiOrArtifacts('tasks', opts); }
  const T = await import('./src/tasks.mjs');
  const ctx = taskContext(opts);
  const guard = (fn) => { try { return fn(); } catch (e) { return fail(e.message); } };
  const locked = (fn) => withFileLock(ctx.lockFile, fn);
  const load = () => {
    const { tasks, problems } = T.loadTasks(ctx.roots);
    for (const problem of problems) warn(`skipped unreadable task ${problem}`);
    return tasks;
  };

  if (sub === 'add') {
    const title = args.join(' ').trim();
    if (!title) fail('usage: gojo task add <title> [--scope S] [--repo group/repo] [--parent ID]');
    return locked(() => guard(() => {
      const tasks = load();
      const scope = T.normalizeScope(opts.scope || (ctx.domain ? 'mine' : 'user'));
      const repos = (opts.repoFlags || []).map(T.assertRepoRef);
      if (scope === 'repo') {
        if (repos.length !== 1) throw new UserError('a repo task names exactly one repository (--repo group/repo)');
        const declared = declaredRepositories(ctx.domain).some((r) => r.path === `${ctx.domain.repositories.root}/${repos[0]}`);
        if (!declared) throw new UserError(`${repos[0]} is not a repository declared in domain.json`);
      }
      const parentTask = opts.parent ? T.resolveTask(tasks, opts.parent) : null;
      const parent = parentTask?.id;
      if (parentTask && ['workspace', 'repo'].includes(scope) && ['mine', 'user'].includes(parentTask.scope)) {
        warn(`parent ${parentTask.id} is a ${parentTask.scope} task and is not published with this ${scope} task`);
      }
      const now = new Date().toISOString();
      const task = {
        id: T.newTaskId(new Set(tasks.map((t) => t.id))), title, scope, state: 'in-discovery', parent, assignee: ctx.username,
        repos, created: now, updated: now, source: 'local', body: opts.body || '',
        history: [{ state: 'in-discovery', at: now, by: ctx.username }] };
      T.writeTask(ctx.roots, task);
      say(`created ${task.id} (${scope}, in-discovery): ${title}`);
    }));
  }

  if (sub === 'list') {
    return guard(() => {
      const scope = opts.scope ? T.normalizeScope(opts.scope) : null;
      if (opts.state) T.assertState(opts.state);
      if (opts.repoFlags?.length) T.assertRepoRef(opts.repoFlags[0]);
      const shown = T.filterTasks(load(), { assignee: opts.all ? null : ctx.username, scope, repo: opts.repoFlags?.[0] || null, state: opts.state || null })
        .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
      if (opts.json) { process.stdout.write(`${JSON.stringify(shown.map(({ file, ...t }) => t), null, 2)}\n`); return; }
      if (!shown.length) { note(opts.all ? 'no tasks' : `no tasks assigned to ${ctx.username} (--all shows everyone's)`); return; }
      for (const line of opts.tree ? T.treeLines(shown, taskLine) : shown.map(taskLine)) process.stdout.write(`${line}\n`);
    });
  }

  if (sub === 'show') {
    return guard(() => {
      const task = T.resolveTask(load(), args[0] || fail('usage: gojo task show <id>'));
      process.stdout.write(`${fs.readFileSync(task.file, 'utf8')}`);
      if (task.sharedAs) note(`shared as ${task.sharedAs}; the workspace copy is the live task`);
      note(`file: ${task.file}`);
    });
  }

  if (sub in TASK_STATE_COMMANDS || sub === 'move') {
    const ref = args[0] || fail(`usage: gojo task ${sub} <id>${sub === 'move' ? ' <state>' : ''}`);
    return locked(() => guard(() => {
      const tasks = load();
      const task = T.resolveTask(tasks, ref);
      const to = sub === 'move' ? T.assertState(args[1] || fail('usage: gojo task move <id> <state>')) : TASK_STATE_COMMANDS[sub];
      if (sub === 'start' && task.state === 'blocked') throw new UserError('this task is blocked; use gojo task unblock');
      if (sub === 'unblock' && task.state !== 'blocked') throw new UserError(`only a blocked task can be unblocked (this one is ${task.state})`);
      const wantTrees = sub === 'start' && Boolean(opts.worktrees || opts.repoFlags?.length);
      // `start --worktrees` on a task that already works only adds the missing worktrees.
      const resume = wantTrees && task.state === 'working';
      let next = resume ? { ...task } : T.applyTransition(task, to, { by: ctx.username, reason: opts.reason, tasks });
      if (wantTrees) next = startTaskWorktrees(ctx, T, next, opts);
      T.writeTask(ctx.roots, next);
      if (!resume) say(`${task.id}: ${task.state} -> ${to}`);
      if (sub === 'done' && opts.cleanup) cleanupTaskWorktrees(ctx, next);
      const open = to === 'dropped' ? T.openChildren(task, tasks) : [];
      if (open.length) warn(`${open.length} child task(s) stay open: ${open.map((t) => t.id).join(', ')}`);
    }));
  }

  if (sub === 'note') {
    const [ref, ...words] = args;
    const text = words.join(' ').trim();
    if (!ref || !text) fail('usage: gojo task note <id> <text>');
    return locked(() => guard(() => {
      const task = T.resolveTask(load(), ref);
      const body = String(task.body || '').replace(/\s+$/, '');
      const heading = /^## Notes\s*$/m.test(body) ? '' : `${body ? '\n\n' : ''}## Notes\n`;
      const entry = `- ${new Date().toISOString().slice(0, 10)} ${ctx.username}: ${text.replace(/\s*\n\s*/g, ' ')}`;
      T.writeTask(ctx.roots, { ...task, body: `${body}${heading}${heading ? '' : '\n'}${entry}\n`, updated: new Date().toISOString() });
      note(`noted on ${task.id}`);
    }));
  }

  if (sub === 'status') {
    return guard(() => {
      const task = T.resolveTask(load(), args[0] || fail('usage: gojo task status <id> [--json]'));
      const info = taskWorktreeStatus(ctx, task);
      if (opts.json) { const { file, body, ...rest } = task; process.stdout.write(`${JSON.stringify({ ...rest, branch: task.branch || task.id, worktrees: info }, null, 2)}\n`); return; }
      say(`${task.id} ${task.state} (${task.scope}): ${task.title}`);
      if (!info.length) note('no repositories on this task (gojo task start <id> --repo group/repo)');
      for (const w of info) {
        note(`${w.repo.padEnd(32)} ${w.exists ? `${w.branch || '(detached)'}${w.dirty ? '  uncommitted changes' : ''}${w.unpushed ? `  ${w.unpushed} unpushed` : ''}  ${w.path}` : 'no worktree yet'}`);
      }
    });
  }

  if (sub === 'share') {
    const ref = args[0] || fail('usage: gojo task share <id>');
    return locked(() => guard(() => {
      const tasks = load();
      const task = T.resolveTask(tasks, ref);
      if (task.state === 'dropped') throw new UserError('cannot share a dropped task');
      if (task.scope !== 'mine') throw new UserError(`only a user+workspace (mine) task can be shared; ${task.id} is ${task.scope}`);
      if (task.sharedAs) throw new UserError(`${task.id} was already shared as ${task.sharedAs}`);
      const now = new Date().toISOString();
      const copy = {
        ...task, id: T.newTaskId(new Set(tasks.map((t) => t.id))), scope: 'workspace', created: now, updated: now,
        parent: tasks.some((t) => t.id === task.parent && t.scope === 'workspace') ? task.parent : undefined,
        sharedAs: undefined, history: [...(task.history || []), { state: task.state, at: now, by: ctx.username }] };
      if (task.parent && !copy.parent) {
        warn(`parent ${task.parent} is not in the workspace tier; the shared copy has no parent (share the parent first, then link it)`);
      }
      T.writeTask(ctx.roots, copy);
      T.writeTask(ctx.roots, { ...task, sharedAs: copy.id, updated: now });
      say(`shared ${task.id} as ${copy.id} in the workspace tier (commit it on the team branch)`);
      note(`${task.id} stays as your private record and now points at ${copy.id}; work on ${copy.id}`);
    }));
  }

  if (sub === 'save' || sub === 'land') {
    return locked(() => {
      const dir = tasksRepoDir(ctx);
      const branch = tasksGit(dir, ['symbolic-ref', '-q', '--short', 'HEAD'], 'tasks repository is on a detached HEAD');
      if (branch !== ctx.username) fail(`the tasks repository is on ${branch}, not your branch ${ctx.username}; run gojo sync`);
      const team = artifactsBranch(dir, ctx.domain.tasks.ref) || fail('cannot tell the tasks default (team) branch; set tasks.ref');
      if (sub === 'save') {
        tasksGit(dir, ['add', '-A'], 'git add failed');
        const staged = spawnSync('git', ['-C', dir, 'diff', '--cached', '--quiet'], { encoding: 'utf8' }).status !== 0;
        if (staged) {
          tasksGit(dir, ['commit', '--no-verify', '-q', '-m', opts.message || 'tasks: update'], 'git commit failed');
          say(`saved tasks on ${branch}`);
        } else note('nothing to save');
        if (opts.push) { tasksGit(dir, ['push', '-u', 'origin', branch], 'push failed'); say(`pushed ${branch} to origin`); }
        return;
      }
      if (repositoryDirty(dir)) fail('uncommitted task changes; run gojo task save first');
      const hasOrigin = Boolean(gitText(dir, ['remote', 'get-url', 'origin']));
      if (hasOrigin) {
        const f = spawnSync('git', ['-C', dir, 'fetch', '-q', 'origin', '--prune'], { encoding: 'utf8' });
        if (f.status !== 0) warn(`could not fetch the tasks repository: ${maskTextUrls((f.stderr || '').trim().slice(-200))}`);
      }
      tasksGit(dir, ['switch', '-q', team], `could not switch to ${team}`);
      // fail() exits without running finally; soft errors let the restore below always run.
      let problem = null;
      invocation.softErrors = true;
      try {
        if (hasOrigin && gitText(dir, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${team}`])) {
          tasksGit(dir, ['merge', '--ff-only', '-q', `origin/${team}`], `${team} has diverged from origin/${team}; resolve it in ${dir}`);
        }
        const merged = spawnSync('git', ['-C', dir, 'merge', '--no-edit', '-q', branch], { encoding: 'utf8' });
        if (merged.status !== 0) {
          spawnSync('git', ['-C', dir, 'merge', '--abort'], { encoding: 'utf8' });
          fail(`merging ${branch} into ${team} conflicts; resolve it in ${dir}: ${(merged.stdout || merged.stderr || '').trim().slice(-200)}`);
        }
        say(`landed ${branch} on ${team}`);
        if (opts.push) { tasksGit(dir, ['push', 'origin', team], 'push failed'); say(`pushed ${team} to origin`); }
      } catch (e) {
        problem = e.message;
      } finally {
        invocation.softErrors = false;
        spawnSync('git', ['-C', dir, 'switch', '-q', branch], { encoding: 'utf8' });
        spawnSync('git', ['-C', dir, 'merge', '--ff-only', '-q', team], { encoding: 'utf8' });
      }
      if (problem) fail(problem);
    });
  }

  return fail(`unknown task subcommand: ${sub} (add|list|show|init|start|block|unblock|done|drop|move|share|save|land|repo)`);
}

// ── agent support: status, managed CLAUDE.md, hooks, foreach ────────────────
// Everything an agent inside a workspace needs in one call, and the Claude Code
// hooks that enforce the workspace rules. Read-only except agents-md/hooks.

function requireWorkspace(opts) {
  const ws = opts.workspacePath || workspaceDir();
  if (!fs.existsSync(domainFile(ws))) fail(`${ws} is not a gojo workspace (no domain.json); run gojo from inside one or pass --workspace`);
  return ws;
}

/** One object describing the workspace, the current directory, drift, tasks and MCP health. */
async function buildStatus(ws, { cwd = process.cwd(), light = false } = {}) {
  const domain = loadDomain(ws);
  const raw = rawDomain(ws) || {};
  const ident = workspaceIdentity(raw, { username: settingsUsername() });
  const status = {
    gojo: VERSION,
    workspace: {
      name: workspaceLabel(ws), path: ws, team: ident.teamName, branch: gitText(ws, ['branch', '--show-current']) || null,
      profile: activeProfileName(ws), username: ident.username, userBranch: ident.userBranch } };
  const incomplete = tryReadIncompleteSetup(ws);
  status.setup = incomplete
    ? { complete: false, resume: resumeCommand(incomplete.name, ws) }
    : { complete: true, resume: null };
  try { status.here = worktreeIdentity(ws, domain, cwd); } catch { status.here = null; }
  const lock = readDomainLock(ws, false);
  const problems = lock ? [...lockIdentityProblems(ws, domain, lock), ...lockedRepositoryProblems(ws, domain, lock)] : [];
  status.lock = { present: Boolean(lock), ok: Boolean(lock) && problems.length === 0, problems };
  status.repositories = (domain.repositories.items || []).map(normalizeRepo).map((item) => {
    const dest = safeDomainPath(ws, item.path, 'repository path');
    const cloned = fs.existsSync(path.join(dest, '.git'));
    const commit = cloned ? gitText(dest, ['rev-parse', 'HEAD']) : null;
    const locked = lock?.repositories?.[slashTrim(item.path)]?.commit || null;
    return {
      path: item.path, ref: item.ref || null, description: item.description || null, cloned,
      branch: cloned ? gitText(dest, ['branch', '--show-current']) || null : null,
      dirty: cloned ? Boolean(gitText(dest, ['status', '--porcelain'])) : null,
      commit, locked, drift: Boolean(commit && locked && commit !== locked) };
  });
  status.worktrees = groupedWorktrees(ws, domain).map((g) => ({
    group: g.group, repo: g.repo, declared: g.declared,
    worktrees: g.worktrees.map((w) => ({ ...w, dirty: light ? undefined : Boolean(gitText(path.resolve(ws, w.path), ['status', '--porcelain'])) })) }));
  status.tasks = { active: [], open: 0 };
  try {
    const T = await import('./src/tasks.mjs');
    const ctx = taskContext({ workspacePath: ws });
    const mine = T.loadTasks(ctx.roots).tasks.filter((t) => t.assignee === ctx.username && T.OPEN_STATES.includes(t.state));
    status.tasks = {
      open: mine.length,
      active: mine.filter((t) => t.state === 'working').map((t) => ({ id: t.id, title: t.title, scope: t.scope, repos: t.repos || [], branch: t.branch || t.id })) };
  } catch { /* no task tiers here */ }
  if (domain.mcp.enabled) {
    let rows = []; let unknown = [];
    try { ({ rows, unknown } = mcpInventory(ws)); } catch { /* inventory unavailable */ }
    const needed = rows.filter((r) => r.needed);
    status.mcp = {
      enabled: true, needed: needed.map((r) => r.name), unknown,
      missing: needed.filter((r) => r.unavailable || !r.configured).map((r) => r.name),
      gateway: light ? null : (() => { try { return gwRunning(mcpTarget(ws)); } catch { return false; } })() };
  } else status.mcp = { enabled: false, needed: [], unknown: [], missing: [], gateway: null };
  if (!light) status.herdr = { installed: haveCmd('herdr') };
  status.agents = {
    claudeMd: agentsMdState(ws, domain),
    hooks: { workspace: hooksState('workspace', ws), user: hooksState('user', ws) } };
  return status;
}

/** A few lines for a human or an agent's session context. */
function statusLines(s) {
  const lines = [`gojo ${s.gojo} workspace ${s.workspace.name} (${s.workspace.path})${s.workspace.team ? `, team ${s.workspace.team}` : ''}${s.workspace.branch ? `, branch ${s.workspace.branch}` : ''}`];
  const h = s.here;
  if (!h) lines.push('here: outside any known repository of this workspace');
  else if (h.kind === 'main') lines.push(`here: ${h.agent} - READ-ONLY main clone. Do not edit or commit here; run: gojo worktree create ${h.group} ${h.repo} <task>`);
  else if (h.kind === 'worktree') lines.push(`here: ${h.agent} (task worktree, branch ${h.branch || 'detached'})`);
  else lines.push(`here: ${h.agent} (workspace root)`);
  lines.push(s.lock.present ? (s.lock.ok ? 'lock: ok' : `lock: DRIFT (${s.lock.problems.length}) - ${s.lock.problems.slice(0, 3).join('; ')}${s.lock.problems.length > 3 ? '; ...' : ''}. Ask the user before gojo sync --update-lock`) : 'lock: none (domain.lock.json missing)');
  if (s.setup && !s.setup.complete) lines.push(`setup: INCOMPLETE - run ${s.setup.resume}`);
  const trees = s.worktrees.reduce((n, g) => n + g.worktrees.length, 0);
  lines.push(`repositories: ${s.repositories.length} declared, ${s.repositories.filter((r) => !r.cloned).length} not cloned; task worktrees: ${trees}`);
  if (s.tasks.active.length) lines.push(`active tasks: ${s.tasks.active.map((t) => `${t.id} "${t.title}"${t.repos.length ? ` [${t.repos.join(', ')}]` : ''}`).join('; ')}`);
  if (s.mcp.enabled) lines.push(`mcp: ${s.mcp.needed.length} needed${s.mcp.missing.length ? `, MISSING ${s.mcp.missing.join(', ')} (gojo mcps missing; the user enters credentials)` : ', none missing'}${s.mcp.gateway === null ? '' : `, gateway ${s.mcp.gateway ? 'up' : 'down'}`}`);
  return lines;
}

async function cmdStatus(opts) {
  const ws = opts.workspacePath || workspaceDir();
  if (!fs.existsSync(domainFile(ws))) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ gojo: VERSION, workspace: null, reason: 'not a gojo workspace' })}\n`);
    else warn(`${ws} is not a gojo workspace (no domain.json)`);
    process.exitCode = 1;
    return;
  }
  const status = await buildStatus(ws);
  if (opts.json) { process.stdout.write(`${JSON.stringify(status, null, 2)}\n`); return; }
  say(statusLines(status)[0]);
  for (const line of statusLines(status).slice(1)) note(line);
  for (const g of status.worktrees) for (const w of g.worktrees) note(`worktree ${w.agent}  ${w.branch || '(detached)'}${w.dirty ? '  (uncommitted changes)' : ''}  ${w.path}`);
  note(`CLAUDE.md block: ${status.agents.claudeMd}; hooks: workspace ${status.agents.hooks.workspace ? 'installed' : 'not installed'}, user ${status.agents.hooks.user ? 'installed' : 'not installed'}`);
}

// ── managed CLAUDE.md / AGENTS.md ───────────────────────────────────────────

const agentsMdFiles = (ws) => ['CLAUDE.md', ...(fs.existsSync(path.join(ws, 'AGENTS.md')) ? ['AGENTS.md'] : [])].map((n) => path.join(ws, n));

function renderAgentsBlock(ws, domain) {
  return agent.renderManagedBlock({
    repositories: (domain.repositories.items || []).map(normalizeRepo).map((r) => ({ path: r.path, ref: r.ref, description: r.description })),
    docs: slashTrim(domain.context.source), wiki: slashTrim(domain.wiki?.path || 'wiki'),
    artifacts: slashTrim(domain.artifacts?.path || 'artifacts'), root: slashTrim(domain.repositories.root) });
}

/** 'current' | 'stale' | 'missing' for the workspace's CLAUDE.md. */
function agentsMdState(ws, domain) {
  const file = path.join(ws, 'CLAUDE.md');
  if (!fs.existsSync(file)) return 'missing';
  try {
    const { changed } = agent.applyManagedBlock(fs.readFileSync(file, 'utf8'), renderAgentsBlock(ws, domain));
    return changed ? (/gojo:begin/.test(fs.readFileSync(file, 'utf8')) ? 'stale' : 'missing') : 'current';
  } catch { return 'stale'; }
}

/** Write (or with check, only compare) the managed block; returns the files that changed or differ. */
function syncAgentsMd(ws, domain, { check = false } = {}) {
  const block = renderAgentsBlock(ws, domain);
  const changed = [];
  for (const file of agentsMdFiles(ws)) {
    assertNoSymlinkBelow(ws, file, path.basename(file));
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    let result;
    try { result = agent.applyManagedBlock(before, block); } catch (e) { fail(`${file}: ${e.message}`); }
    if (!result.changed) continue;
    changed.push(file);
    if (!check) writeFileAtomic(file, result.text);
  }
  return changed;
}

function cmdAgentsMd(opts) {
  const ws = requireWorkspace(opts);
  const domain = loadDomain(ws);
  const changed = syncAgentsMd(ws, domain, { check: Boolean(opts.check) });
  if (opts.check) {
    if (changed.length) { for (const f of changed) warn(`${path.relative(ws, f)}: managed gojo block is out of date (run gojo agents-md)`); process.exitCode = 1; } else note('managed gojo blocks are current');
    return;
  }
  if (changed.length) for (const f of changed) note(`updated ${path.relative(ws, f)} (managed gojo block)`);
  else note('CLAUDE.md managed block already up to date');
}

// ── Claude Code hooks ───────────────────────────────────────────────────────

function hooksFile(scope, ws) {
  return scope === 'user' ? path.join(claudeConfigDir(), 'settings.json') : path.join(ws, '.claude', 'settings.local.json');
}

function readSettingsFile(file) {
  if (!fs.existsSync(file)) return {};
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* fall through */ }
  fail(`${file} is not a JSON object; fix or remove it before gojo can manage its hooks`);
}

/** Whether gojo's hooks are registered (in any generated form) for every event of one scope. */
const hooksState = (scope, ws) => { const r = tryReadSettingsFile(hooksFile(scope, ws)); return !r.error && agent.hooksInstalled(r.value); };

/** readSettingsFile without exiting: { value } or { error }. */
function tryReadSettingsFile(file) {
  if (!fs.existsSync(file)) return { value: {} };
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return { value };
  } catch { /* fall through */ }
  return { error: `${file} is not a JSON object; gojo cannot check or manage its hooks until it is fixed` };
}

/**
 * The hook invocation this installation writes: `gojo hook ` when `gojo` on
 * PATH is this very gojo.mjs, else `<node> <absolute gojo.mjs> hook `, so the
 * hooks run without PATH and a stale gojo elsewhere on PATH cannot shadow them.
 */
function hookCommandPrefix() {
  const script = realpathLoose(path.join(HERE, 'gojo.mjs'));
  try { return agent.hookCommandPrefix({ nodePath: process.execPath, scriptPath: script, pathValue: process.env.PATH || '' }); }
  catch (e) { throw new UserError(e.message); }
}

const hookProbeCache = new Map();
/**
 * Can this configured gojo hook command run here, and does what it runs
 * support `hook`? Probes `<command> hook --help` by direct argv (never through
 * a shell): legacy `gojo` through its PATH resolution, absolute forms as given.
 */
function probeHookCommand(parsed) {
  let argv;
  if (parsed.form === 'legacy') {
    const exe = agent.whichOnPath('gojo', process.env.PATH || '');
    if (!exe) return { ok: false, reason: '`gojo` is not on PATH' };
    argv = [exe, 'hook', '--help'];
  } else {
    for (const [label, file] of [['node', parsed.node], ['gojo.mjs', parsed.script]]) {
      if (!path.isAbsolute(file) || !fs.existsSync(file)) return { ok: false, reason: `${label} ${file} does not exist (moved or upgraded?)` };
    }
    argv = [parsed.node, parsed.script, 'hook', '--help'];
  }
  const key = JSON.stringify(argv);
  if (!hookProbeCache.has(key)) {
    const r = spawnSync(argv[0], argv.slice(1), {
      encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(argv[0]) });
    let result = { ok: true };
    if (r.error) result = { ok: false, reason: `cannot run ${argv[0]}: ${r.error.code || r.error.message}` };
    else if (r.status !== 0 || !/\bhook session-start\|pre-tool-use\|stop\b/.test(r.stdout || '')) {
      const said = gitFailureReason(r.stderr || r.stdout, `exit ${r.status}`).slice(0, 160);
      result = { ok: false, reason: `${parsed.form === 'legacy' ? argv[0] : 'it'} does not support gojo hook (${said})` };
    }
    hookProbeCache.set(key, result);
  }
  return hookProbeCache.get(key);
}

/**
 * Health of one scope's gojo hooks: { file, present, complete, current,
 * broken:[{ command, reason }], stale:[command] }. `current` compares with the
 * invocation this installation would write (null when it cannot build one).
 */
function hooksHealth(scope, ws) {
  const file = hooksFile(scope, ws);
  const read = tryReadSettingsFile(file);
  if (read.error) return { file, present: false, complete: false, current: false, broken: [], stale: [], error: read.error };
  const settings = read.value;
  const commands = agent.gojoHookCommands(settings);
  let prefix = null;
  try { prefix = hookCommandPrefix(); } catch { /* reported by doctor through the probe */ }
  const broken = [];
  const stale = [];
  for (const command of [...new Set(commands.map((c) => c.command))]) {
    const parsed = agent.parseGojoHookCommand(command);
    const probe = probeHookCommand(parsed);
    if (!probe.ok) broken.push({ command, reason: probe.reason });
    else if (prefix && command !== `${prefix}${parsed.event}`) stale.push(command);
  }
  return {
    file, present: commands.length > 0, complete: agent.hooksInstalled(settings),
    current: Boolean(prefix) && agent.hooksInstalled(settings, { commandPrefix: prefix }), broken, stale };
}

/** Install or remove gojo's hook entries; returns true when the file changed. */
function manageHooks(scope, ws, { remove = false } = {}) {
  const file = hooksFile(scope, ws);
  assertNoSymlinkBelow(scope === 'user' ? claudeConfigDir() : ws, file, 'Claude settings');
  const current = readSettingsFile(file);
  // Removal needs no PATH or node resolution: it drops every generated form.
  const next = remove ? agent.removeHookSettings(current) : agent.mergeHookSettings(current, { commandPrefix: hookCommandPrefix() });
  const ours = (s) => JSON.stringify(Object.keys(agent.HOOK_EVENTS).map((e) => (s.hooks?.[e] || []).filter(agent.isGojoHookEntry)));
  if (ours(current) === ours(next)) return false;
  writeJson(file, next, scope === 'user');
  return true;
}

function cmdHooks(opts) {
  const sub = opts.positionals[0] || 'status';
  const scope = opts.scope || 'workspace';
  if (!['workspace', 'user'].includes(scope)) fail(`unknown hooks scope '${scope}' (workspace|user)`);
  const ws = scope === 'workspace' || sub === 'status' ? requireWorkspace(opts) : null;
  if (sub === 'status') {
    for (const s of ['workspace', 'user']) {
      const h = hooksHealth(s, ws);
      const state = h.error ? 'unreadable' : !h.present ? 'not installed' : h.broken.length ? 'installed, CANNOT RUN' : !h.complete ? 'incomplete' : h.stale.length ? 'installed (stale command)' : 'installed';
      note(`${s.padEnd(9)} ${state}  ${h.file}`);
      for (const b of h.broken) warn(`${s} hook \`${b.command}\` cannot run: ${b.reason}; main-clone and credential protections are OFF. Run gojo hooks install${s === 'user' ? ' --scope user' : ''}`);
      if (!h.broken.length && (h.stale.length || (h.present && !h.complete))) warn(`${s} hooks do not use this gojo's command; run gojo hooks install${s === 'user' ? ' --scope user' : ''} (gojo sync rewrites the workspace hooks)`);
    }
    return;
  }
  if (sub !== 'install' && sub !== 'uninstall') return fail('usage: gojo hooks [status]|install|uninstall [--scope workspace|user]');
  const changed = manageHooks(scope, ws, { remove: sub === 'uninstall' });
  note(`${changed ? (sub === 'install' ? 'installed' : 'removed') : 'already ' + (sub === 'install' ? 'installed' : 'absent')}: ${hooksFile(scope, ws)}`);
  if (sub === 'install' && scope === 'workspace') note('Claude sessions started inside a repository checkout (a main clone or task worktree) read that checkout\'s settings, not the workspace\'s; use --scope user for those (the hooks do nothing outside a gojo workspace)');
}

/** Sync's share of the agent setup: the CLAUDE.md block and the workspace hooks. */
function syncAgentFiles(ws, domain) {
  for (const f of syncAgentsMd(ws, domain)) note(`updated ${path.relative(ws, f)} (managed gojo block)`);
  try { if (manageHooks('workspace', ws)) note('installed gojo hooks in .claude/settings.local.json'); }
  catch (e) { warn(`gojo hooks were not installed (${e.message}): main-clone and credential protections are OFF; fix it and run gojo hooks install`); }
}

async function agentHook(event, input) {
  const cwd = input.cwd || process.cwd();
  if (event === 'pre-tool-use') {
    const tool = input.tool_name;
    const args = input.tool_input || {};
    const decision = tool === 'Bash'
      ? agent.decideBash({ command: args.command, cwd, secrets: secretsFile(), guardDenial })
      : agent.decideFileTool({ tool, input: args, cwd, secrets: secretsFile() });
    return agent.preToolUseDecision(decision);
  }
  const info = agent.findWorkspace(cwd);
  if (!info) return null; // outside a gojo workspace the hooks do nothing
  if (event === 'session-start') {
    const status = await buildStatus(info.ws, { cwd, light: true });
    const text = [...statusLines(status), 'Rules: see the gojo section of CLAUDE.md; the gojo-workspace skill explains the layout.'].join('\n');
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } };
  }
  if (event === 'stop') {
    if (input.stop_hook_active) return null;
    const domain = loadDomain(info.ws);
    const id = worktreeIdentity(info.ws, domain, cwd);
    if (id?.kind !== 'worktree' || !id.managed) return null;
    // Not gitText: it trims, which would eat the first status column.
    const changes = (spawnSync('git', ['-C', id.path, 'status', '--porcelain'], { encoding: 'utf8' }).stdout || '').split('\n').filter(Boolean);
    if (!changes.length) return null;
    const newest = (files) => files.reduce((m, f) => { try { return Math.max(m, fs.statSync(f).mtimeMs); } catch { return m; } }, 0);
    const changed = newest(changes.map((l) => path.join(id.path, l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''))));
    const policy = loadWorktreePolicy(info.ws, activeProfileDir(info.ws));
    // The marker keeps the exact notes directory name (a nested task name is not a valid agent name).
    const common = gitText(id.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const marker = findWorktreeMarker(common, id.path)?.marker ?? null;
    const dir = ensureActiveContext(info.ws, policy.contextRoot, id.group, id.repo, marker?.task || id.task);
    if (newest(fs.readdirSync(dir).map((n) => path.join(dir, n))) >= changed) return null;
    return { decision: 'block', reason: `Your task notes are behind your changes in ${id.agent}. Update ${path.join(dir, 'README.md')} (what changed, decisions, how to verify, PR links)${' and, for a tracked task, gojo task note <id> "<update>"'}, then finish.` };
  }
  return null;
}

// Stream the whole of stdin. fs.readFileSync(0) can throw EAGAIN on a
// non-blocking pipe under load, which would silently turn a hook decision into
// "allow"; the async iterator waits for the data instead.
async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const hookErrorLog = () => path.join(stateDir(), 'hook-errors.log');
const HOOK_ERROR_LOG_LINES = 200;
const HOOK_ERROR_WINDOW_DAYS = 7;
// Tools whose action a broken guard must not let through: file writes and Bash.
const HOOK_GUARDED_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash']);

/**
 * Append one line to the bounded hook error log. Only the event, the tool name
 * and the error message are written - never the hook input, which can hold
 * commands, file contents or credentials. Returns the log path, or null when
 * even the log cannot be written (the hook must still answer).
 */
function logHookError(event, tool, message) {
  try {
    const file = hookErrorLog();
    const text = String(message || 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 300);
    const line = `${new Date().toISOString()} ${event} tool=${tool || '-'} ${text}`;
    let lines = [];
    try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { /* first entry */ }
    lines.push(line);
    fs.writeFileSync(file, `${lines.slice(-HOOK_ERROR_LOG_LINES).join('\n')}\n`, { mode: 0o600 });
    return file;
  } catch { return null; }
}

/** Hook error log entries newer than the doctor's window, oldest first. */
function recentHookErrors(now = Date.now()) {
  let lines;
  try { lines = fs.readFileSync(hookErrorLog(), 'utf8').split('\n').filter(Boolean); } catch { return []; }
  const since = now - HOOK_ERROR_WINDOW_DAYS * 86400000;
  return lines.filter((l) => { const t = Date.parse(l.split(' ', 1)[0]); return Number.isFinite(t) && t >= since; });
}

async function cmdHook(opts) {
  const event = opts.positionals[0];
  if (!['session-start', 'pre-tool-use', 'stop'].includes(event)) fail('usage: gojo hook session-start|pre-tool-use|stop (Claude Code passes the event as JSON on stdin)');
  invocation.quietWarnings = true;
  invocation.softErrors = true; // a hook never takes the session down
  let input = {};
  try {
    if (!process.stdin.isTTY) input = JSON.parse((await readAllStdin()) || '{}');
  } catch (e) {
    // The parser's message quotes the input, so it is not logged. Without a
    // tool name there is nothing to guard: allow.
    logHookError(event, null, `unparseable hook input (${e.name})`);
    return;
  }
  const tool = typeof input?.tool_name === 'string' ? input.tool_name : null;
  try {
    const out = await agentHook(event, input);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (e) {
    const file = logHookError(event, tool, `${e.name || 'Error'}: ${e.message}`);
    if (process.env.GOJO_DEBUG === '1') process.stderr.write(`gojo hook ${event}: ${e.message}\n`);
    // Fail closed for the actions the guard exists to stop; session-start,
    // stop and read-only tools never block.
    if (event === 'pre-tool-use' && HOOK_GUARDED_TOOLS.has(tool)) {
      const where = file ? `see ${file}` : `the error log ${hookErrorLog()} could not be written`;
      process.stdout.write(`${JSON.stringify(agent.preToolUseDecision({ reason: `gojo's ${tool} guard failed (${e.message}), so the action is denied to be safe; ${where} and run gojo doctor` }))}\n`);
    }
  }
}

// ── foreach ─────────────────────────────────────────────────────────────────

/** Every main clone of the workspace: declared repositories plus the wiki/artifacts/tasks repositories. */
function mainCloneDirs(ws, domain) {
  const found = [];
  const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
  if (fs.existsSync(root)) {
    for (const group of fs.readdirSync(root).sort()) {
      if (!fs.statSync(path.join(root, group)).isDirectory()) continue;
      for (const repo of fs.readdirSync(path.join(root, group)).sort()) {
        const source = path.join(root, group, repo);
        if (fs.existsSync(path.join(source, '.git'))) found.push({ group, repo, source });
      }
    }
  }
  for (const top of topLevelRepos(ws, domain).values()) if (fs.existsSync(path.join(top.source, '.git'))) found.push(top);
  return found;
}

/** The branch a task works on: --task may be a task id or a plain branch name. */
async function resolveTaskBranch(opts, ref) {
  if (/^t-[0-9a-z]{6}$/.test(ref)) {
    const T = await import('./src/tasks.mjs');
    const ctx = taskContext(opts);
    const task = T.loadTasks(ctx.roots).tasks.find((t) => t.id === ref);
    if (task) return { branch: task.branch || task.id, task };
  }
  return { branch: ref, task: null };
}

async function cmdForeach(opts) {
  const ws = requireWorkspace(opts);
  const command = opts.foreachArgs || [];
  if (!command.length) fail('usage: gojo foreach [--task T] [--repo group/repo]... [--json] -- <command...>');
  const domain = loadDomain(ws);
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  const only = new Set((opts.repoFlags || []).map((r) => agentRepoRef(r)));
  let targets = [];
  if (opts.task) {
    const { branch } = await resolveTaskBranch(opts, opts.task);
    const dir = taskDirectoryName(branch, policy);
    for (const g of groupedWorktrees(ws, domain)) {
      for (const w of g.worktrees) if (w.branch === branch || w.task === dir) targets.push({ group: g.group, repo: g.repo, task: w.task, cwd: path.resolve(ws, w.path), main: false });
    }
    if (!targets.length) fail(`no worktree for task ${opts.task} (${branch}); gojo worktree list shows what exists`);
  } else {
    targets = mainCloneDirs(ws, domain).map((c) => ({ group: c.group, repo: c.repo, task: null, cwd: c.source, main: true }));
  }
  if (only.size) targets = targets.filter((t) => only.has(`${t.group}/${t.repo}`));
  if (!targets.length) fail('no matching repositories');
  const results = [];
  for (const t of targets) {
    const label = `${t.group}/${t.repo}${t.task ? ` (${t.task})` : ''}`;
    const denied = t.main && path.basename(command[0]) === 'git' ? guardDenial(command.slice(1)) : null;
    if (denied) { results.push({ repo: `${t.group}/${t.repo}`, task: t.task, path: t.cwd, status: 1, skipped: `main clone is read-only: ${denied}` }); if (!opts.json) warn(`${label}: main clone is read-only (${denied}); use --task to run in worktrees`); continue; }
    if (!opts.json) process.stdout.write(`==> ${label}\n`);
    const r = spawnSync(command[0], command.slice(1), {
      cwd: t.cwd, encoding: 'utf8', stdio: opts.json ? 'pipe' : 'inherit',
      env: { ...process.env, GOJO_GROUP: t.group, GOJO_REPO: t.repo, ...(t.task ? { GOJO_TASK: t.task } : {}) } });
    results.push({ repo: `${t.group}/${t.repo}`, task: t.task, path: t.cwd, status: r.error ? 127 : (r.status ?? 1), ...(opts.json ? { stdout: r.stdout, stderr: r.stderr } : {}), ...(r.error ? { error: r.error.message } : {}) });
    if (r.error && !opts.json) warn(`${label}: ${r.error.message}`);
  }
  if (opts.json) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  if (results.some((r) => r.status !== 0)) process.exitCode = 1;
}

/** Run `fn` with fail() throwing instead of exiting, so a caller can report one failure and go on. */
function agentRepoRef(ref) {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(String(ref))) fail(`'${ref}' is not a repository reference (use group/repo)`);
  return ref;
}

// ── worktree removal ────────────────────────────────────────────────────────

/** Remove one task worktree; refuses unmanaged, dirty or unpushed work unless forced. Keeps the notes. */
function removeTaskWorktree(source, dest, { force = false } = {}) {
  if (!fs.existsSync(path.join(source, '.git'))) fail(`worktree source is not a Git repository: ${source}`);
  const sourceGitDir = gitOutput(source, ['rev-parse', '--absolute-git-dir'], `could not resolve Git directory for ${source}`);
  const listed = (gitText(source, ['worktree', 'list', '--porcelain']) || '').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => realpathLoose(l.slice(9)));
  if (!listed.includes(realpathLoose(dest))) fail(`${dest} is not a worktree of ${source}`);
  if (isWithin(realpathLoose(dest), realpathLoose(process.cwd()))) fail('the current directory is inside this worktree; leave it before removing it');
  const found = findWorktreeMarker(sourceGitDir, dest);
  const markerFile = found?.file || markerPath(sourceGitDir, dest);
  const marker = found?.marker ?? null;
  if (marker?.created_by !== 'gojo' && !force) fail(`${dest} was not created by gojo; pass --force to remove it anyway`);
  const branch = gitText(dest, ['branch', '--show-current']) || null;
  if (!force) {
    const dirty = gitText(dest, ['status', '--porcelain']);
    if (dirty) fail(`${dest} has uncommitted changes (commit or discard them, or pass --force):\n  ${dirty.split('\n').slice(0, 8).join('\n  ')}`);
    const unpushed = branch ? Number(gitText(source, ['rev-list', '--count', branch, '--not', '--remotes']) || 0) : 0;
    if (unpushed) fail(`branch ${branch} has ${unpushed} commit(s) that are on no remote (push them, or pass --force)`);
  }
  gitOutput(source, ['worktree', 'remove', ...(force ? ['--force'] : []), dest], `git worktree remove failed for ${dest}`);
  fs.rmSync(markerFile, { force: true });
  // Only a branch gojo made, and only when Git itself considers it merged.
  const branchDeleted = Boolean(branch && marker?.created_by === 'gojo' && spawnSync('git', ['-C', source, 'branch', '-d', branch], { encoding: 'utf8' }).status === 0);
  return { destination: dest, branch, branchDeleted };
}

/** `worktree prune`: forget vanished worktrees; with --merged, list (or with --apply remove) finished ones. */
function pruneWorktrees(ws, domain, opts) {
  const report = { pruned: [], merged: [], removed: [], kept: [] };
  for (const c of mainCloneDirs(ws, domain)) {
    const out = spawnSync('git', ['-C', c.source, 'worktree', 'prune', '-v'], { encoding: 'utf8' });
    for (const line of `${out.stdout || ''}${out.stderr || ''}`.split('\n').filter(Boolean)) report.pruned.push(`${c.group}/${c.repo}: ${line}`);
    const gitDir = gitText(c.source, ['rev-parse', '--absolute-git-dir']);
    if (!gitDir) continue;
    const markers = path.join(gitDir, 'gojo-worktrees');
    const live = new Set((gitText(c.source, ['worktree', 'list', '--porcelain']) || '').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => realpathLoose(l.slice(9))));
    for (const name of fs.existsSync(markers) ? fs.readdirSync(markers) : []) {
      const file = path.join(markers, name);
      const marker = readJson(file, null);
      if (marker?.path && !live.has(realpathLoose(marker.path)) && !fs.existsSync(marker.path)) { fs.rmSync(file, { force: true }); report.pruned.push(`${c.group}/${c.repo}: stale marker for ${marker.path}`); continue; }
      if (!opts.merged || !marker?.path || !live.has(realpathLoose(marker.path)) || marker.created_by !== 'gojo') continue;
      const wt = marker.path;
      const label = `${c.group}/${c.repo} ${marker.task}`;
      const tip = gitText(wt, ['rev-parse', 'HEAD']);
      const clean = !gitText(wt, ['status', '--porcelain']);
      // A fresh worktree has no commits of its own: only finished work (commits that reached the base) is a candidate.
      const finished = marker.base_commit && marker.base_ref && tip && tip !== marker.base_commit
        && spawnSync('git', ['-C', wt, 'merge-base', '--is-ancestor', 'HEAD', marker.base_ref], { encoding: 'utf8' }).status === 0;
      if (!clean || !finished) { report.kept.push(`${label}: ${!marker.base_commit ? 'created before merge tracking' : !clean ? 'uncommitted changes' : 'not merged into ' + marker.base_ref}`); continue; }
      report.merged.push(label);
      if (opts.apply) {
        try { softly(() => removeTaskWorktree(c.source, wt)); report.removed.push(label); } catch (e) { report.kept.push(`${label}: ${e.message}`); }
      }
    }
  }
  return report;
}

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

function cmdOrca(opts) {
  const sub = opts.positionals[0];
  if (sub === 'install') return installOrca();
  if (sub === 'start') return cmdOrcaStart();
  if (sub === 'stop') return cmdOrcaStop();
  if (sub === 'status' || !sub) return cmdOrcaStatus();
  return fail(`unknown orca subcommand: ${sub} (install|start|stop|status)`);
}

// ── dispatch ────────────────────────────────────────────────────────────────
// The code each registry command runs, keyed by its canonical name (aliases
// resolve through the registry first). A test checks this matches the
// registry exactly. As commands move into src/commands/<name>.mjs, their
// registry entry gains a load() and the row here goes away.
const HANDLERS = {
  clone: cmdClone, new: cmdNew, init: cmdInit, doctor: doctorDomain, status: cmdStatus,
  worktree: cmdWorktree, sync: syncDomain,
  hooks: cmdHooks, 'agents-md': cmdAgentsMd, hook: cmdHook,
  configure: cmdSetup, plugins: cmdPlugins,
  task: cmdTask, foreach: cmdForeach, herdr: cmdHerdr, orca: cmdOrca,
  wiki: (opts) => cmdWikiOrArtifacts('wiki', opts),
  artifacts: (opts) => cmdWikiOrArtifacts('artifacts', opts),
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
  const handler = entry && (HANDLERS[entry.name] || (entry.load ? (await entry.load()).run : null));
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
