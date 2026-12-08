import path from 'node:path';
import fs from 'node:fs';
import { fail, invocation, note, say } from '../cli/output.mjs';
import { cfg, DEFAULT_WORKSPACE_NAME, HERE, posixPath, secretsFile, VERSION } from '../core/env.mjs';
import { workspaceHome } from '../core/home.mjs';
import { armPendingRecovery, assertCopyTreeMissing, assertDomainMatchesIncompleteSetup, clearPendingRecovery, copyTreeMissing, physicalChildPath, readIncompleteSetup, removeIncompleteSetup, resolveResumeCreationOptions, resumeCommand, tryReadIncompleteSetup, writeIncompleteSetup } from '../new-setup.mjs';
import { assertGitSource } from '../core/git.mjs';
import { branchSegment, currentUsername, normalizeUsername, platformName, workspaceIdentity } from '../identity.mjs';
import { domainFile, rawDomain } from '../domain/store.mjs';
import { askText } from '../cli/prompt.mjs';
import { readGojoSettings, rememberUsername, settingsUsername } from '../core/settings.mjs';
import { DEFAULT_PROFILE, envProfile, namedProfile } from '../domain/profiles.mjs';
import { assertNoClaudeHomeShim } from '../host/guards.mjs';
import { bundledSkillNames, bundledSkillsDir } from '../host/skills.mjs';
import { readJson, writeJson } from '../core/files.mjs';
import { ensureWorkspaceGit } from '../domain/workspace-git.mjs';
import { rememberWorkspace, setDefaultWorkspace } from '../domain/workspaces.mjs';
import { workspaceEntries } from '../workspaces.mjs';
import { promptFirstMcpSelection } from '../mcp/control.mjs';
import { syncDomain } from '../services/sync.mjs';
import { syncBundleSourcesForSetup } from '../mcp/bundles.mjs';
export async function run(opts) {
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
    if (opts.team) opts.team = branchSegment(opts.team, 'team name');
    // Without a name of your own the team names the workspace directory too,
    // so creating a workspace for a team and cloning it land in the same place.
    if (!opts.positionals[0]) {
      name = opts.team || DEFAULT_WORKSPACE_NAME;
      ws = posixPath(opts.path ? path.resolve(opts.path) : path.join(workspaceHome(), name));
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
    envProfile() || readGojoSettings().defaultProfile || DEFAULT_PROFILE;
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
  note('next: gojo setup, then gojo doctor');
}
