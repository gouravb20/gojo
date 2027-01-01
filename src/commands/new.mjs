import path from 'node:path';
import fs from 'node:fs';
import { fail, invocation, note, say } from '../cli/output.mjs';
import { DEFAULT_WORKSPACE_NAME, HERE, posixPath, secretsFile, VERSION } from '../core/env.mjs';
import { ensureDomainSchemas } from '../domain/schema-files.mjs';
import { reservedPlaceProblem, workspaceHome } from '../core/home.mjs';
import { contextSource } from '../docs-rules.mjs';
import { scaffoldContext } from '../context-files.mjs';
import { organizationNameProblem } from '../domain/organization.mjs';
import { assertGojoHomeIsNoWorkspace, claimName, forgetMissing, organizationWorkspace, profileOrganizationFolder } from '../services/init.mjs';
import { armPendingRecovery, assertCopyTreeMissing, assertDomainMatchesIncompleteSetup, clearPendingRecovery, copyTreeMissing, incompleteSetupFile, physicalChildPath, readIncompleteSetup, removeIncompleteSetup, resolveResumeCreationOptions, resumeCommand, tryReadIncompleteSetup, writeIncompleteSetup } from '../new-setup.mjs';
import { assertGitSource } from '../core/git.mjs';
import { onDiskSpelling } from '../core/paths.mjs';
import { samePlace } from '../core/workspace.mjs';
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

/**
 * Where an unfinished `gojo new <name>` can be: directly in the gojo home (made
 * before 0.42.0) or in any organization folder. The marker records the
 * environment, not the place, so the place is looked up.
 */
function unfinishedPlaces(name) {
  const home = workspaceHome();
  let folders = [];
  try { folders = fs.readdirSync(home).filter((entry) => !entry.startsWith('.')).sort(); } catch { /* no gojo home yet */ }
  return [path.join(home, name), ...folders.map((folder) => path.join(home, folder, name))].map(posixPath);
}

/** The workspace `gojo new <name> --resume` means when no --path says so. */
function resumableWorkspace(name) {
  const places = unfinishedPlaces(name);
  const marked = places.filter((dir) => fs.existsSync(incompleteSetupFile(dir)));
  if (marked.length > 1) fail(`several unfinished workspaces are named '${name}'; choose one:\n  ${marked.map((dir) => resumeCommand(name, dir)).join('\n  ')}`);
  return marked[0] || places.find((dir) => fs.existsSync(dir)) || places[0];
}

/** The environment for a new workspace: its name, and the folder it is copied from (--env-from). */
function chosenEnvironment(opts, creation = null) {
  const source = creation?.envFrom || (opts.envFrom ? physicalChildPath(opts.envFrom) : null);
  const profile = creation?.profile || opts.profile || (source ? path.basename(source) : '') ||
    envProfile() || readGojoSettings().defaultProfile || DEFAULT_PROFILE;
  if (!/^[A-Za-z0-9._-]+$/.test(profile) || profile === '.' || profile === '..') fail('environment name must be one simple path segment');
  return { source, profile, sourceAvailable: Boolean(source && fs.existsSync(path.join(source, 'gojo.json'))) };
}

const HINT = 'choose another name: gojo new <name>';
const ELSEWHERE = 'gojo new <name> --path DIR';

/** <gojo home>/<organization>/<name>: the environment is known here, and with it the organization. */
function newWorkspacePlace(name, { source, profile, sourceAvailable }) {
  const problem = organizationNameProblem(name);
  if (problem) fail(`the workspace name '${name}' ${problem}; ${HINT}`);
  if (source && !sourceAvailable) fail(`${source} is not an environment (no gojo.json); nothing was changed`);
  const dir = source || namedProfile(null, profile)?.dir
    || fail(`environment '${profile}' is not available (use --env-from DIR or gojo profile list); nothing was changed`);
  assertGojoHomeIsNoWorkspace(ELSEWHERE);
  return organizationWorkspace(profileOrganizationFolder(dir), name, { hint: HINT, elsewhere: ELSEWHERE });
}

export async function run(opts) {
  const resuming = Boolean(opts.resume);
  if (resuming && opts.workspacePath) fail('--workspace cannot be combined with --resume; use --path to select the incomplete workspace');

  let name = opts.positionals[0] || DEFAULT_WORKSPACE_NAME;
  let ws = opts.path ? posixPath(onDiskSpelling(opts.path)) : '';
  let marker = null;
  let creation;
  let existingDomain = null;

  if (resuming) {
    ws ||= posixPath(onDiskSpelling(resumableWorkspace(name)));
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
    if (!opts.positionals[0]) name = opts.team || DEFAULT_WORKSPACE_NAME;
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
    for (const dir of ws ? [ws] : unfinishedPlaces(name)) {
      const incomplete = tryReadIncompleteSetup(dir);
      if (incomplete) fail(`valid incomplete-setup marker found; run ${resumeCommand(incomplete.name, dir)}`);
    }
    if (ws) {
      const reserved = reservedPlaceProblem(ws);
      if (reserved) fail(`${ws} ${reserved}; use another directory`);
    } else ws = newWorkspacePlace(name, chosenEnvironment(opts));
    if (fs.existsSync(ws) && fs.readdirSync(ws).filter((n) => n !== '.DS_Store').length) {
      fail(`${ws} already exists and is not empty; choose another name or remove it first`);
    }
    claimName(name, ws, { hint: HINT });
  }

  const { source, profile, sourceAvailable } = chosenEnvironment(opts, creation);
  const workspaceEnvironment = path.join(ws, '.gojo', 'profiles', profile, 'gojo.json');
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
    forgetMissing(ws, name);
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
  // A resumed setup that an older gojo started keeps docs/ as it made it.
  if (contextSource(rawDomain(ws)) !== 'docs') scaffoldContext(ws, rawDomain(ws));
  ensureDomainSchemas(ws);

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
    const kept = workspaceEntries(before).find((entry) => samePlace(entry.path, before.workspace));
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
