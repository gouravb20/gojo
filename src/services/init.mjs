import path from 'node:path';
import fs from 'node:fs';
import { readGojoSettings, rememberUsername, updateGojoSettings, usernameOverride } from '../core/settings.mjs';
import { forgetMissingWorkspaces, workspaceContaining, workspaceEntries } from '../workspaces.mjs';
import { samePlace, workspaceDir } from '../core/workspace.mjs';
import { reservedPlaceProblem, workspaceHome } from '../core/home.mjs';
import { fail, note, say } from '../cli/output.mjs';
import { domainFile, rawDomain } from '../domain/store.mjs';
import { rememberWorkspace, setDefaultWorkspace } from '../domain/workspaces.mjs';
import { gitText } from '../core/git.mjs';
import { gojoCheckout } from '../gojo-branch.mjs';
import { DEFAULT_PROFILE, envProfile, namedProfile } from '../domain/profiles.mjs';
import { readJson, writeJson } from '../core/files.mjs';
import { HERE, posixPath } from '../core/env.mjs';
import { onDiskSpelling } from '../core/paths.mjs';
import { organizationDir, profileOrganization } from '../domain/organization.mjs';
import { ensureDomainSchemas } from '../domain/schema-files.mjs';
import { syncSubmodules } from '../domain/workspace-git.mjs';
import { workspaceIdentity } from '../identity.mjs';
import { updateDomain } from '../host/domain-config.mjs';
import { selectWorkspaceBranch } from '../branches.mjs';
import { promptFirstMcpSelection } from '../mcp/control.mjs';
import { ensureProfileSshKey } from '../ssh/access.mjs';
import { scaffoldContext } from '../context-files.mjs';
import { cloneWorkspaceRepository } from './incoming.mjs';
import { claimWorkspaceName } from './name-claims.mjs';
import { syncDomain } from './sync.mjs';

/** Registry rows whose folder exists. One whose folder is gone is in nobody's way (see forgetMissing). */
const liveEntries = (settings) => workspaceEntries(settings).filter((entry) => fs.existsSync(entry.path));

/** The registry name of the workspace at `dest`: the one asked for, the one it has, else its folder's name. */
export const registryName = (dest, name, settings) => name
  || workspaceEntries(settings).find((entry) => samePlace(entry.path, dest))?.name || path.basename(dest);

/** Refuse a name that another workspace on this machine already has. `hint` says how to choose another one. */
export function assertWorkspaceNameFree(name, dest, { settings = readGojoSettings(), hint = 'use a directory with a different name' } = {}) {
  const clash = liveEntries(settings).find((entry) => entry.name === name && !(dest && samePlace(entry.path, dest)));
  if (clash) fail(`a workspace named '${name}' is already registered at ${clash.path}; ${hint}`);
}

/** Refuse a taken name like assertWorkspaceNameFree, also one that another run is using, and keep it for this run. */
export function claimName(name, dest, { hint = 'use a directory with a different name' } = {}) {
  claimWorkspaceName(name, () => assertWorkspaceNameFree(name, dest, { hint }), hint);
}

/** Refuse a destination inside another workspace, in a place gojo reserves, or with a name another workspace has. */
export function assertWorkspaceDestination(dest, { settings = readGojoSettings(), name, hint } = {}) {
  const entries = liveEntries(settings);
  const outer = workspaceContaining(path.dirname(dest), entries);
  if (outer && !samePlace(outer.path, dest)) {
    fail(`${dest} would be inside the workspace ${outer.path}; run this from outside it, or pass a directory elsewhere`);
  }
  const reserved = reservedPlaceProblem(dest, entries);
  if (reserved) fail(`${dest} ${reserved}; use another directory`);
  assertWorkspaceNameFree(registryName(dest, name, settings), dest, { settings, hint });
}

/**
 * The organization a profile folder belongs to, as a folder name: what the
 * profile declares, else the profile's own name.
 */
export function profileOrganizationFolder(profileDir) {
  const { name, declared, problem } = profileOrganization(profileDir);
  if (name) return name;
  return fail(declared
    ? `the profile's organization ${problem}; correct "organization" in the profile's gojo.json`
    : `the profile declares no organization and its name cannot be used for the folder: ${problem}; set "organization" in the profile's gojo.json`);
}

/** The gojo home of an early gojo can be a workspace itself; nothing new can go inside it. */
export function assertGojoHomeIsNoWorkspace(elsewhere) {
  const outer = workspaceContaining(workspaceHome(), liveEntries(readGojoSettings()));
  if (outer) fail(`a workspace in the gojo home ${workspaceHome()} would be inside the workspace ${outer.path}; choose the place yourself: ${elsewhere}`);
}

/** <gojo home>/<organization>/<name>, checked: it can hold a new workspace. `elsewhere` is the command that names a directory. */
export function organizationWorkspace(organization, name, { hint, elsewhere }) {
  const settings = readGojoSettings();
  const folder = onDiskSpelling(organizationDir(organization));
  if (fs.existsSync(domainFile(folder)) || liveEntries(settings).some((entry) => samePlace(entry.path, folder))) {
    fail(`${folder} is a workspace itself, so it cannot be the folder of the organization '${organization}'; it was not changed. Choose the place yourself: ${elsewhere}`);
  }
  if (fs.existsSync(folder) && !fs.statSync(folder).isDirectory()) fail(`${folder} is a file, so it cannot be the folder of the organization '${organization}'; choose the place yourself: ${elsewhere}`);
  const dest = posixPath(onDiskSpelling(path.join(folder, name)));
  assertWorkspaceDestination(dest, { settings, name, hint });
  return dest;
}

/** Forget registry rows whose folder is gone when a new workspace at `dest` takes their name or place. */
export function forgetMissing(dest, name = path.basename(dest)) {
  const places = [path.dirname(dest)];
  const gone = workspaceEntries(readGojoSettings()).filter((entry) => !fs.existsSync(entry.path)
    && !samePlace(entry.path, dest) && (entry.name === name || places.some((place) => samePlace(entry.path, place))));
  if (!gone.length) return;
  updateGojoSettings((settings) => forgetMissingWorkspaces(settings, { name, places }));
  for (const entry of gone) note(`forgot the workspace '${entry.name}': its folder ${entry.path} is gone`);
}

/** After creating a workspace: it becomes the default only when none works yet, or with --default. */
export function finishRegistration(dest, before, opts) {
  const activate = opts.makeDefault || !before.workspace || !fs.existsSync(domainFile(before.workspace));
  if (activate) { setDefaultWorkspace(dest, { name: opts.name, teamName: rawDomain(dest)?.teamName }); return; }
  const kept = workspaceEntries(before).find((entry) => path.resolve(entry.path) === path.resolve(before.workspace));
  note(`default stays ${kept?.name || path.basename(before.workspace)}; run gojo workspaces use ${registryName(dest, opts.name, readGojoSettings())} (or pass --default)`);
}

/** Repository name from a Git URL or scp-style path: the last segment without `.git`. */
export function repoNameFromGitUrl(url) {
  const tail = String(url).replace(/[?#].*$/, '').replace(/\/+$/, '').split(/[/:\\]/).pop() || '';
  return tail.replace(/\.git$/, '');
}

export const INIT_SKIP_DIRS = new Set(['node_modules', 'wiki', 'artifacts', 'tasks', 'docs', 'context', 'repos', '.worktrees']);

/** Git checkouts already in the directory (one or two levels deep), for `gojo init`. */
export function detectLocalRepos(ws) {
  const found = [];
  const isCheckout = (dir) => { try { return fs.statSync(path.join(dir, '.git')).isDirectory(); } catch { return false; } };
  const consider = (rel) => {
    const dir = path.join(ws, rel);
    const origin = gitText(dir, ['remote', 'get-url', 'origin']) || '';
    const branch = gojoCheckout(dir)?.base || gitText(dir, ['symbolic-ref', '-q', '--short', 'HEAD']) || '';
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
export function detectInitProfile(ws, opts) {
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
  const fallback = envProfile() || readGojoSettings().defaultProfile || '';
  if (fallback) {
    if (!namedProfile(ws, fallback)) fail(`environment '${fallback}' (your default) is not available (gojo profile list)`);
    return { value: fallback, why: 'your default environment' };
  }
  return { value: DEFAULT_PROFILE, why: 'no environment in this directory; using the bundled base' };
}

/** Clone (when a repository is given) and set up a workspace in one place: gojo init, and its deprecated URL form. */
export async function initDomain(opts) {
  const repo = opts.positionals[0];
  if (!repo && !opts.scaffold) fail('usage: gojo init <workspace-repository> | gojo init --scaffold [--team NAME]');
  const ws = opts.workspacePath || workspaceDir();
  const reserved = reservedPlaceProblem(ws);
  if (reserved) fail(`${ws} ${reserved}; use another directory`);
  let cloned = false;
  if (repo) {
    if (fs.existsSync(ws) && fs.readdirSync(ws).length) {
      if (!fs.existsSync(path.join(ws, '.git'))) fail(`${ws} is not empty and is not a Git workspace`);
      note(`using existing workspace ${ws}`);
    } else {
      await cloneWorkspaceRepository(repo, ws, opts);
      cloned = true;
    }
  }
  await setUpWorkspace(ws, { ...opts, cloned });
}

/**
 * Everything after the files of a workspace are in their final place: missing
 * submodules of a fresh clone (`opts.cloned`), a scaffolded domain.json
 * (`opts.scaffold`), branches, keys, trust and the first sync, registration.
 */
export async function setUpWorkspace(ws, opts) {
  // Never pre-checkout gitlinks: an inventory-only superproject (52
  // gitlinks + .gitmodules) would materialize every submodule. Even in
  // submodule mode the domain decides, so initialize after reading it.
  if (opts.cloned && rawDomain(ws)?.repositories?.submodules !== false) syncSubmodules(ws);
  if (!fs.existsSync(domainFile(ws))) {
    if (!opts.scaffold) fail(`${domainFile(ws)} is missing; add it or rerun with --scaffold`);
    fs.mkdirSync(ws, { recursive: true });
    const scaffold = readJson(path.join(HERE, 'domain.example.json'), null);
    if (!scaffold) fail('packaged domain.example.json is invalid');
    scaffold.profile = opts.initProfile || envProfile() || readGojoSettings().defaultProfile || DEFAULT_PROFILE;
    if (opts.initRepos?.length) scaffold.repositories.items = opts.initRepos;
    // A folder that already has docs/ keeps it as the shared context, untouched.
    const keepsDocs = fs.existsSync(path.join(ws, 'docs'));
    if (keepsDocs) scaffold.context = { ...scaffold.context, source: 'docs' };
    writeJson(domainFile(ws), scaffold, false);
    ensureDomainSchemas(ws);
    if (!keepsDocs) scaffoldContext(ws, scaffold);
    note(`created ${domainFile(ws)} with profile ${scaffold.profile}; review the repository declarations`);
  }
  // An explicit --user is remembered, as gojo new does, so the first sync (the
  // tasks branch) and later commands use the same name as the branch below.
  if (opts.user) note(`username=${rememberUsername(opts.user)}`);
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
    const state = selectWorkspaceBranch(ws, domain, { username: usernameOverride(opts) });
    note(`branches: common ${state.commonBranch}, user ${state.userBranch}; now on ${state.target}`);
  }
  // The cloned domain and its environment may name hosts the clone URL did not
  // (a GitHub plugin or marketplace repository, other Git hosts): make sure a
  // key of the type each needs exists before the sync fetches from them.
  await ensureProfileSshKey(ws, opts);
  await promptFirstMcpSelection(ws, { interactive: !opts.yes });
  await syncDomain({ ...opts, deferPluginsWithoutApm: true });
  forgetMissing(ws, opts.name);
  rememberWorkspace(ws, { name: opts.name, activate: false });
}
