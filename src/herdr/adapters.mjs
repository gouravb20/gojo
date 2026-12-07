// Herdr only opens declared repositories; it neither clones nor creates Git worktrees.
import path from 'node:path';
import fs from 'node:fs';
import { safeDomainPath } from '../core/paths.mjs';
import { normalizeRepo, repositoryEntries } from '../domain/load.mjs';
import { topLevelRepos, worktreeDestination } from '../worktrees/paths.mjs';
import { spawnSync } from 'node:child_process';
import { loadWorktreePolicy, taskDirectoryName } from '../worktrees/policy.mjs';
import { activeProfileDir } from '../domain/profiles.mjs';
import { readJson } from '../core/files.mjs';
import { markerPath } from '../worktrees/lifecycle.mjs';
import { fail, note, warn } from '../cli/output.mjs';
import { stateDir } from '../core/env.mjs';
export function herdrRepoDeclarations(ws, domain) {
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

export function gitInspect(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.replace(/\r?\n$/, '') : null;
}

export function isMainCheckout(source) {
  if (!fs.existsSync(path.join(source, '.git'))) return false;
  const root = gitInspect(source, 'rev-parse', '--show-toplevel');
  const own = gitInspect(source, 'rev-parse', '--absolute-git-dir');
  const common = gitInspect(source, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return Boolean(root && own && common && fs.realpathSync(root) === fs.realpathSync(source)
    && fs.realpathSync(own) === fs.realpathSync(common));
}

export function samePathReal(a, b) {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}

export function herdrExistingTask(ws, domain, repo, task) {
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
export async function herdrClient() {
  const { createHerdrClient } = await import('../herdr.mjs');
  const dir = path.join(stateDir(), 'herdr');
  return createHerdrClient({ lockDir: path.join(dir, 'locks'), stateFile: path.join(dir, 'mapping.json') });
}

export async function herdrPreflight(client) {
  const status = await client.available();
  if (!status?.ok) fail(`herdr is not available: ${status?.reason || 'unknown reason'} (gojo never installs or starts herdr implicitly)`);
}

export function herdrOwnedCwds(repo) {
  const listed = gitInspect(repo.source, 'worktree', 'list', '--porcelain', '-z') || '';
  const cwds = new Set([fs.realpathSync(repo.source)]);
  for (const field of listed.split('\0')) {
    if (field.startsWith('worktree ') && fs.existsSync(field.slice(9))) cwds.add(fs.realpathSync(field.slice(9)));
  }
  return [...cwds];
}

export function herdrSpaceRequest(repo) {
  return { label: `${repo.group}/${repo.repo}`, cwd: fs.realpathSync(repo.source), ownedCwds: herdrOwnedCwds(repo) };
}

export async function herdrOpenTask(client, repo, task, opts) {
  const space = herdrSpaceRequest(repo);
  return client.openTask({
    spaceLabel: space.label, spaceCwd: space.cwd, ownedCwds: space.ownedCwds,
    taskLabel: path.basename(task.destination), cwd: fs.realpathSync(task.destination) }, { focus: opts.focus !== false, recreate: Boolean(opts.recreate) });
}

export function reportHerdr(results, opts) {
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

export function herdrDeclaredRepo(ws, domain, group, repo) {
  const found = herdrRepoDeclarations(ws, domain).get(`${group}/${repo}`);
  if (!found) fail(`${group}/${repo}: not a repository declared in domain.json`);
  if (!isMainCheckout(found.source)) fail(`${group}/${repo}: main checkout missing or not a Git main clone (${found.source}); run gojo sync`);
  return found;
}
