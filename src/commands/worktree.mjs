import fs from 'node:fs';
import path from 'node:path';
import { workspaceDir } from '../core/workspace.mjs';
import { herdrClient, herdrOpenTask, herdrPreflight, herdrRepoDeclarations, isMainCheckout, reportHerdr } from '../herdr/adapters.mjs';
import { loadDomain } from '../domain/load.mjs';
import { loadWorktreePolicy, taskDirectoryName } from '../worktrees/policy.mjs';
import { activeProfileDir } from '../domain/profiles.mjs';
import { baseChoiceNote, createTaskWorktree, ensureActiveContextPath, pruneWorktrees, removeTaskWorktree, topLevelRepos, worktreeDestination, worktreeParts, worktreeSource } from '../worktrees/paths.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { docsWorktrees, groupedWorktrees, guardDenial, identityShellLines, worktreeIdentity } from '../worktrees/identity.mjs';
import { ensureActiveContext } from '../worktrees/lifecycle.mjs';
import { realpathLoose } from '../core/paths.mjs';
import { WORKSPACE_REF } from '../docs-sessions.mjs';
import { shellQuote } from '../new-setup.mjs';
import { openSessionRecords, sessionWorktree } from '../tasks/docs-session.mjs';
export async function run(opts) {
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
    note(`base:    ${result.baseRef} (${result.baseCommit})`);
    if (result.commit !== result.baseCommit) note(`starts:  ${opts.base} (${result.commit})`);
    const choice = baseChoiceNote(`${group}/${repo}`, result);
    if (choice) note(choice);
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
    const groups = [...groupedWorktrees(ws, domain), ...docsWorktrees(ws, domain)];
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
    const dest = worktreeDestination(ws, domain, group, repo, task, taskDirectoryName(task, policy));
    // Git removes ignored docs without a word, and only gojo docs finish knows what was sent.
    const session = `${group}/${repo}` === WORKSPACE_REF && !opts.force ? openSessionRecords(ws).find((record) => realpathLoose(sessionWorktree(ws, record)) === realpathLoose(dest)) : null;
    if (session) fail(`${dest} belongs to the open docs session ${session.id}; when its docs are merged, or it has none, gojo docs finish ${shellQuote(session.id)} --cleanup removes it. --force removes it now, with the docs that were not sent`);
    const result = removeTaskWorktree(source, dest, { force: Boolean(opts.force) });
    say(`removed worktree ${result.destination}`);
    note(result.branch ? (result.branchDeleted ? `branch ${result.branch} deleted${opts.force ? '' : ' (all its commits are on origin)'}` : `branch ${result.branch} kept (delete it with git branch -D when you no longer need it)`) : 'no branch');
    note(`notes kept in ${ensureActiveContextPath(ws, policy, group, repo, taskDirectoryName(task, policy))}`);
    return;
  }
  if (sub === 'prune') {
    const report = pruneWorktrees(ws, domain, policy, opts);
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
