import path from 'node:path';
import fs from 'node:fs';
import { readGojoSettings, rememberUsername, usernameOverride } from '../core/settings.mjs';
import { workspaceContaining, workspaceEntries } from '../workspaces.mjs';
import { samePlace, workspaceDir } from '../core/workspace.mjs';
import { fail, note, say } from '../cli/output.mjs';
import { domainFile, rawDomain } from '../domain/store.mjs';
import { rememberWorkspace, setDefaultWorkspace } from '../domain/workspaces.mjs';
import { assertGitSource, gitRefProblem, gitText, maskTextUrls } from '../core/git.mjs';
import { gojoCheckout } from '../gojo-branch.mjs';
import { DEFAULT_PROFILE, envProfile, namedProfile } from '../domain/profiles.mjs';
import { readJson, writeJson } from '../core/files.mjs';
import { cfg, HERE } from '../core/env.mjs';
import { ensureDomainSchemas } from '../domain/schema-files.mjs';
import { spawnSync } from 'node:child_process';
import { syncSubmodules } from '../domain/workspace-git.mjs';
import { branchSegment, workspaceIdentity } from '../identity.mjs';
import { updateDomain } from '../host/domain-config.mjs';
import { selectWorkspaceBranch } from '../branches.mjs';
import { promptFirstMcpSelection } from '../mcp/control.mjs';
import { ensureProfileSshKey } from '../ssh/access.mjs';
import { syncDomain } from './sync.mjs';
/** Refuse a destination inside another workspace or a name another path already owns. */
export function assertWorkspaceDestination(dest, before = readGojoSettings()) {
  const outer = workspaceContaining(path.dirname(dest), workspaceEntries(before));
  if (outer && !samePlace(outer.path, dest)) {
    fail(`${dest} would be inside the workspace ${outer.path}; run this from outside it, or pass a directory elsewhere`);
  }
  const clash = workspaceEntries(before).find((entry) => entry.name === path.basename(dest) && !samePlace(entry.path, dest));
  if (clash) fail(`a workspace named '${path.basename(dest)}' is already registered at ${clash.path}; use a directory with a different name`);
}

/** After creating a workspace: it becomes the default only when none works yet, or with --default. */
export function finishRegistration(dest, before, opts) {
  const activate = opts.makeDefault || !before.workspace || !fs.existsSync(domainFile(before.workspace));
  if (activate) { setDefaultWorkspace(dest, { teamName: rawDomain(dest)?.teamName }); return; }
  const kept = workspaceEntries(before).find((entry) => path.resolve(entry.path) === path.resolve(before.workspace));
  note(`default stays ${kept?.name || path.basename(before.workspace)}; run gojo workspaces use ${path.basename(dest)} (or pass --default)`);
}

/** Repository name from a Git URL or scp-style path: the last segment without `.git`. */
export function repoNameFromGitUrl(url) {
  const tail = String(url).replace(/[?#].*$/, '').replace(/\/+$/, '').split(/[/:\\]/).pop() || '';
  return tail.replace(/\.git$/, '');
}

export const INIT_SKIP_DIRS = new Set(['node_modules', 'wiki', 'artifacts', 'tasks', 'docs', 'repos', '.worktrees']);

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

export async function initDomain(opts) {
  const repo = opts.positionals[0];
  if (!repo && !opts.scaffold) fail('usage: gojo init <workspace-repository> | gojo init --scaffold [--team NAME]');
  const ws = opts.workspacePath || workspaceDir();
  if (repo) {
    // The team branch is the only one fetched: the workspace is shared through
    // <team>, and everything else comes from it locally.
    const cloneBranch = opts.branch || (opts.team ? branchSegment(opts.team, 'teamName') : '');
    if (opts.branch) {
      const problem = gitRefProblem(opts.branch);
      if (problem) fail(`--branch ${problem}`);
    }
    if (fs.existsSync(ws) && fs.readdirSync(ws).length) {
      if (!fs.existsSync(path.join(ws, '.git'))) fail(`${ws} is not empty and is not a Git workspace`);
      note(`using existing workspace ${ws}`);
    } else {
      fs.mkdirSync(path.dirname(ws), { recursive: true });
      say(`cloning workspace ${repo}${cloneBranch ? ` (branch ${cloneBranch} only)` : ''}`);
      assertGitSource(repo, 'workspace repository');
      const args = ['clone'];
      if (cloneBranch) args.push('--branch', cloneBranch, '--single-branch');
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
    scaffold.profile = opts.initProfile || envProfile() || readGojoSettings().defaultProfile || DEFAULT_PROFILE;
    if (opts.initRepos?.length) scaffold.repositories.items = opts.initRepos;
    writeJson(domainFile(ws), scaffold, false);
    ensureDomainSchemas(ws);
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
  rememberWorkspace(ws, { activate: false });
}
