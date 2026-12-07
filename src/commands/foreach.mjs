import path from 'node:path';
import { requireWorkspace } from '../services/status.mjs';
import { fail, warn } from '../cli/output.mjs';
import { loadDomain } from '../domain/load.mjs';
import { loadWorktreePolicy, taskDirectoryName } from '../worktrees/policy.mjs';
import { activeProfileDir } from '../domain/profiles.mjs';
import { agentRepoRef, mainCloneDirs, resolveTaskBranch } from '../worktrees/paths.mjs';
import { groupedWorktrees, guardDenial } from '../worktrees/identity.mjs';
import { spawnSync } from 'node:child_process';
export async function run(opts) {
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
