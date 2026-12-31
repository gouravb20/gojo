// Add or remove a declared repository without hand-editing domain.json. The
// command only rewrites the manifest, and the list of repositories in the shared
// context generated from it; `gojo sync` clones and locks the repository.
import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { loadDomain, normalizeRepo, reservedDestinationProblem, slashTrim } from '../domain/load.mjs';
import { AGENT_NAME_RE, isWithin, realpathLoose, safeDomainPath } from '../core/paths.mjs';
import { assertGitSource, gitRefProblem, gitText, maskGitUrl, maskTextUrls } from '../core/git.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { fetchOrigin, formatUpdateRow, indexLocked, needsAttention } from '../repo-update.mjs';
import { applyGojoBranch, applyUntrack, commitOf, hasDocs, planGojoBranch, planUntrack } from '../gojo-branch.mjs';
import { acquireFollowLock, followedItems, quietGitlinks, runFollowUpdate, updateRepositories } from '../repo-follow.mjs';
import { cfg } from '../core/env.mjs';
import { remoteLocation, resolveRemoteRef } from '../services/adoption.mjs';
import { updateDomain } from '../host/domain-config.mjs';
import { refreshReposFile } from '../context-files.mjs';
import { domainFile } from '../domain/store.mjs';
import { spawnSync } from 'node:child_process';
import { workspaceIsGitRoot } from '../domain/workspace-git.mjs';
import { gitmodulesNamesForPaths } from '../superproject.mjs';
export async function run(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const sub = opts.positionals[0] || 'list';
  const domain = loadDomain(ws);
  const rootRel = String(domain.repositories.root || 'repos').replace(/^\/+|\/+$/g, '');
  const items = [...(domain.repositories.items || []), ...(domain.repositories.wiki || [])].map(normalizeRepo);
  if (sub === 'list' && opts.json) {
    const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
    const rows = items.sort((a, b) => a.path.localeCompare(b.path)).map((item) => {
      const dest = safeDomainPath(ws, item.path, 'repository path');
      const parts = path.relative(root, dest).split(path.sep);
      return {
        path: item.path, group: parts.length === 2 ? parts[0] : null, name: parts[parts.length - 1], url: item.repo ? maskGitUrl(item.repo) : null,
        ref: item.ref || null, description: item.description || null, cloned: fs.existsSync(path.join(dest, '.git')) };
    });
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }
  if (sub === 'update') {
    const only = opts.positionals[1] ? slashTrim(opts.positionals[1]) : null;
    const chosen = items.filter((item) => !only || slashTrim(item.path) === only || slashTrim(item.path) === `${rootRel}/${only}`);
    if (!chosen.length) fail(only ? `${only} is not a declared repository (gojo repo list)` : 'no repositories declared');
    // One row per repository, in declaration order: { path, status, reason, from, to }.
    // Fetches run in parallel; fast-forwards are serial. A whole-workspace run
    // of a following workspace also records its result for status and doctor.
    const followed = followedItems(domain);
    const wholeFollowed = !only && followed.length > 0;
    let rows;
    if (wholeFollowed) {
      // A pinned clone only moves when it is named: gojo repo update <path>.
      const result = await runFollowUpdate(ws, domain, { source: process.env.GOJO_FOLLOW_SOURCE || 'manual', items: chosen.filter((item) => !item.pinned), mask: maskTextUrls });
      if (!result.ran) { if (!opts.quiet) note(`${result.reason}; try again in a minute`); return; }
      const byPath = new Map(result.rows.map((r) => [r.path, r]));
      rows = chosen.map((item) => byPath.get(item.path) || { path: item.path, status: 'pinned', reason: `gojo repo update ${slashTrim(item.path)} moves it`, from: null, to: null });
    } else {
      rows = await updateRepositories(ws, chosen, { mask: maskTextUrls });
    }
    const attention = rows.filter(needsAttention).length;
    if (opts.quiet) return;
    if (attention) process.exitCode = 1; // main clones are read-only: any skip is an anomaly
    if (opts.json) { process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`); return; }
    for (const r of rows) note(formatUpdateRow(r));
    // A workspace that follows origin does not need its lock re-pinned after every update.
    if (rows.some((r) => r.status === 'updated' && !followed.some((f) => f.path === r.path))) {
      note('next: gojo sync --update-lock (pins the new commits; ask before committing a shared lock)');
    }
    if (attention) note(`${attention} ${attention === 1 ? 'repository needs' : 'repositories need'} attention (gojo repo update --json for details)`);
    return;
  }
  if (sub === 'branch') {
    const names = opts.positionals.slice(1).map(slashTrim);
    if (opts.all && names.length) fail('name repositories or pass --all, not both');
    if (opts.apply && !opts.all && !names.length) fail('gojo repo branch --apply needs repository names or --all');
    // The wiki is documentation already: it gets no gojo branch.
    const candidates = (domain.repositories.items || []).map(normalizeRepo).filter((item) => item.repo && item.ref !== 'wiki');
    const matches = (item, name) => slashTrim(item.path) === name || slashTrim(item.path) === `${rootRel}/${name}`;
    for (const name of names) if (!candidates.some((item) => matches(item, name))) fail(`${name} is not a declared repository that can have a gojo branch (gojo repo list)`);
    const chosen = candidates.filter((item) => !names.length || names.some((name) => matches(item, name)));
    const release = opts.apply ? acquireFollowLock(ws) : () => {};
    if (!release) fail('another gojo update is running; try again in a minute');
    const rows = [];
    try {
      for (const item of chosen) {
        const dest = safeDomainPath(ws, item.path, 'repository path');
        let plan;
        if (!fs.existsSync(path.join(dest, '.git'))) plan = { action: 'skip', reason: 'not cloned; run gojo sync' };
        else if (indexLocked(dest)) plan = { action: 'skip', reason: 'another Git process is using it (index.lock)' };
        else {
          try {
            // A declared branch created after the clone was made has never been fetched.
            const unknown = !opts.untrack && item.ref && !commitOf(dest, `refs/remotes/origin/${item.ref}`);
            const fetched = unknown && opts.apply ? fetchOrigin(dest, { mask: maskTextUrls }) : { ok: true };
            if (!fetched.ok) plan = { action: 'error', reason: fetched.reason };
            else if (opts.untrack) plan = opts.apply ? applyUntrack(dest) : planUntrack(dest);
            else plan = opts.apply ? applyGojoBranch(dest, item.ref) : planGojoBranch(dest, item.ref);
            if (unknown && !opts.apply && plan.action === 'skip' && plan.reason === `origin/${item.ref} missing`) plan = { ...plan, reason: `${plan.reason}; --apply fetches it` };
          } catch (e) { plan = { action: 'error', reason: maskTextUrls(e.message) }; }
        }
        rows.push({ path: item.path, base: item.ref || null, action: plan.action, reason: plan.reason || null });
      }
      // A gojo clone always differs from the workspace's recorded commit: keep that out of status.
      if (opts.apply && !opts.untrack) quietGitlinks(ws, rows.filter((r) => ['create', 'switch', 'retarget', 'none'].includes(r.action)));
    } finally { release(); }
    const bad = rows.filter((r) => r.action === 'skip' || r.action === 'error');
    if (opts.apply && bad.length) process.exitCode = 1;
    if (opts.json) { process.stdout.write(`${JSON.stringify({ applied: Boolean(opts.apply), repositories: rows }, null, 2)}\n`); return; }
    const words = opts.apply
      ? { create: 'created a local gojo branch', switch: 'back on its local gojo branch', retarget: 'its gojo branch now follows the declared ref', untrack: 'back on its reference branch; the gojo branch is kept' }
      : { create: 'would create a local gojo branch', switch: 'would return to its local gojo branch', retarget: 'would make its gojo branch follow the declared ref', untrack: 'would return to its reference branch' };
    for (const r of rows) note(`${r.path}: ${words[r.action] || (r.action === 'none' ? 'nothing to do' : `${r.action === 'error' ? 'error' : 'skipped'} (${r.reason})`)}`);
    say(opts.apply ? 'done; nothing was pushed, and domain.json and the lock are unchanged' : 'dry run; add --apply with repository names or --all. Nothing is ever pushed');
    return;
  }
  if (sub === 'list') {
    if (!items.length) note('no repositories declared (gojo repo add <url>)');
    for (const item of items.sort((a, b) => a.path.localeCompare(b.path))) {
      process.stdout.write(`${item.path}${item.repo ? `  ${maskGitUrl(item.repo)}` : '  (local directory)'}${item.ref ? `  [${item.ref}]` : ''}\n`);
    }
    return;
  }
  if (sub === 'add') {
    let target = opts.positionals[1];
    if (!target) fail('usage: gojo repo add <git-url | group/repo> [--ref BRANCH] [--path PATH] [--group G]');
    if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(target) && !target.includes(':')) {
      // A group/repo shorthand derives the URL like gojo init does.
      const [group, repo] = target.split('/');
      const base = opts.base || cfg('GOJO_REPO_BASE', '') || (domain.repositories.base ? String(domain.repositories.base) : '');
      if (!base) fail(`${target}: pass a full Git URL, or set repositories.base in domain.json to clone group/repo from it`);
      target = `${String(base).replace(/\/+$/, '')}/${group}/${repo}`;
    }
    assertGitSource(target, 'repository');
    let pathRel = opts.path ? String(opts.path).replace(/^\/+|\/+$/g, '') : '';
    if (!pathRel) {
      // <root>/<group>/<repo> straight from the URL: for Azure DevOps the group
      // is the project and the organization prefix is ignored. --group wins;
      // unrecognized URLs fall back to the team name.
      const located = remoteLocation(target);
      if (located?.invalid) fail(`${maskGitUrl(target)}: cannot derive a directory from this Azure DevOps URL (project or repository name is not a plain name); pass --path ${rootRel}/<group>/<repo>`);
      const m = /[:/]([^/:]+?)(?:\.git)?\/?$/.exec(target);
      const name = located?.repo || (m ? m[1] : '');
      if (!name || !AGENT_NAME_RE.test(name)) fail(`${target}: cannot derive a repository name; pass --path ${rootRel}/<group>/<repo>`);
      const groupDir = opts.group || located?.group || (domain.teamName ? String(domain.teamName) : '');
      pathRel = groupDir ? `${rootRel}/${groupDir}/${name}` : `${rootRel}/${name}`;
    }
    const resolved = safeDomainPath(ws, pathRel, 'repository path');
    const worktreeRoot = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true);
    const reserved = reservedDestinationProblem(ws, resolved, worktreeRoot);
    if (reserved) fail(`repository path ${pathRel} ${reserved}`);
    const other = [...(domain.wiki?.repo ? [{ path: domain.wiki.path }] : []), ...(domain.artifacts?.repo ? [{ path: domain.artifacts.path }] : []),
      ...items, { path: domain.context.source }]
      .map((item) => normalizeRepo(item).path)
      .find((p) => {
        const a = realpathLoose(safeDomainPath(ws, p, 'comparison path'));
        return a === realpathLoose(resolved) || isWithin(a, realpathLoose(resolved)) || isWithin(realpathLoose(resolved), a);
      });
    if (other) fail(`repository path ${pathRel} overlaps ${other}`);
    if (items.some((item) => normalizeRepo(item).path.replace(/^\/+|\/+$/g, '') === pathRel)) fail(`${pathRel} is already declared`);
    if (opts.ref) { const p = gitRefProblem(opts.ref); if (p) fail(`--ref ${p}`); }
    // Every check above is local; only now look at the remote (develop, then master, then main).
    const ref = await resolveRemoteRef(target, opts.ref, ['develop', 'master', 'main'], pathRel);
    const entry = { path: pathRel, repo: target, ref };
    updateDomain(ws, (current) => {
      current.repositories ||= { root: rootRel };
      current.repositories.items ||= [];
      if (current.repositories.items.some((item) => normalizeRepo(item).path === pathRel)) fail(`${pathRel} is already declared`);
      current.repositories.items.push(entry);
      current.repositories.items.sort((a, b) => normalizeRepo(a).path.localeCompare(normalizeRepo(b).path));
      return current;
    });
    say(`declared ${pathRel} → ${maskGitUrl(target)} (${ref})`);
    refreshReposFile(ws);
    note(`${ref} is the branch the clone follows, tasks start from and pull requests target; to change it, edit ref in domain.json`);
    note(domain.repositories.submodules === false
      ? 'next: gojo sync --update-lock   (clones it and pins the commit in domain.lock.json; this workspace keeps repositories as inventory-only gitlinks)'
      : 'next: gojo sync --update-lock   (clones it, registers it as a workspace submodule and pins the commit in domain.lock.json)');
    return;
  }
  if (sub === 'remove') {
    const target = opts.positionals[1];
    if (!target) fail('usage: gojo repo remove <path|group/repo> [--force]');
    const norm = (p) => String(p).replace(/^\/+|\/+$/g, '');
    const match = (item) => { const p = normalizeRepo(item).path; return norm(p) === norm(target) || (norm(p).endsWith(`/${norm(target)}`)); };
    const hits = items.filter(match);
    if (!hits.length) fail(`${target} is not declared in ${domainFile(ws)}`);
    if (hits.length > 1) fail(`${target} matches ${hits.length} repositories (${hits.map((h) => normalizeRepo(h).path).join(', ')}); pass the full path`);
    const pathRel = normalizeRepo(hits[0]).path;
    const dest = safeDomainPath(ws, pathRel, 'repository path');
    if (fs.existsSync(path.join(dest, '.git')) && !opts.force) {
      const dirty = spawnSync('git', ['-C', dest, 'status', '--porcelain'], { encoding: 'utf8' }).stdout || '';
      if (dirty.trim()) fail(`${pathRel} has uncommitted changes; commit them or pass --force`);
    }
    updateDomain(ws, (current) => {
      const keep = (item) => !match(item);
      current.repositories.items = (current.repositories.items || []).filter(keep);
      if (current.repositories.wiki) current.repositories.wiki = current.repositories.wiki.filter(keep);
      current.repositories.items.sort((a, b) => normalizeRepo(a).path.localeCompare(normalizeRepo(b).path));
      return current;
    });
    say(`removed ${pathRel} from ${domainFile(ws)}`);
    refreshReposFile(ws);
    if (fs.existsSync(dest)) note(`clone: left on disk at ${dest}; delete it yourself if you want the space back`);
    if (fs.existsSync(path.join(dest, '.git')) && hasDocs(dest)) warn(`${pathRel} has team docs on its local gojo branch and they exist nowhere else; copy gojo-docs/ before deleting the clone`);
    if (workspaceIsGitRoot(ws) && (gitText(ws, ['ls-files', '--stage', '--', slashTrim(pathRel)]) || '').startsWith('160000 ')) {
      note(`submodule: ${pathRel} is still registered; ${domain.repositories.submodules === false ? 'gojo publish' : 'gojo sync'} unregisters it`);
      const modulesFile = path.join(ws, '.gitmodules');
      const [moduleName] = fs.existsSync(modulesFile) ? gitmodulesNamesForPaths(fs.readFileSync(modulesFile, 'utf8'), [slashTrim(pathRel)]) : [];
      const absorbed = path.join(ws, '.git', 'modules', moduleName || slashTrim(pathRel));
      if (fs.existsSync(absorbed)) note(`git data: ${absorbed} outlives the clone; delete it too if you want that space back`);
    }
    if (fs.existsSync(path.join(dest, '.git'))) {
      const linked = (gitText(dest, ['worktree', 'list', '--porcelain']) || '').split(/\n\n+/)
        .map((block) => /^worktree (.+)$/m.exec(block)?.[1])
        .filter((wt) => wt && realpathLoose(wt) !== realpathLoose(dest) && fs.existsSync(wt));
      if (linked.length) {
        note(`worktrees: ${linked.length} linked task worktree${linked.length === 1 ? '' : 's'} keep working until removed; remove each with git -C ${dest} worktree remove <path>`);
        for (const wt of linked) note(`  ${wt}`);
      }
    }
    note('next: gojo sync --update-lock   (drops its domain.lock.json entry and unregisters the gitlink)');
    return;
  }
  return fail(`unknown repo subcommand: ${sub} (list|add|remove|update|branch)`);
}
