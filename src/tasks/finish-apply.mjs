// Apply phase for gojo finish: push the recorded branches and open the linked
// pull requests the read-only plan asked for, then record their links. It never
// force-pushes, merges, removes a worktree or touches a main clone.
import { spawnSync } from 'node:child_process';
import { maskTextUrls } from '../core/git.mjs';
import { writeTaskRecord } from './record.mjs';
import { fail } from '../cli/output.mjs';

const clean = (value) => maskTextUrls(String(value || '').trim()).slice(-600);
const baseName = (ref) => String(ref || '').replace(/^refs\/remotes\/origin\//, '').replace(/^origin\//, '').replace(/^refs\/heads\//, '');

function runTool(run, tool, args, cwd) {
  // az must never install its DevOps extension from a supposedly explicit action.
  const env = { ...process.env, AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no' };
  const result = run(tool, args, { cwd, env, encoding: 'utf8', timeout: 120000 });
  if (result.error) fail(`${tool} ${args.slice(0, 2).join(' ')} failed: ${clean(result.error.message)}`);
  if (result.status !== 0) fail(`${tool} ${args.slice(0, 2).join(' ')} failed: ${clean(result.stderr || result.stdout || `exit ${result.status}`)}`);
  return String(result.stdout || '');
}

function prBody(plan, row, position) {
  const lines = [`Task: ${plan.task.id} (${plan.task.branch})`];
  if (plan.task.title) lines.push('', plan.task.title);
  if (plan.task.workItem?.url) lines.push('', `Work item: ${plan.task.workItem.url}`);
  lines.push('', `Merge order: ${plan.mergeOrder.join(' -> ')}`, `Position: ${position} of ${plan.mergeOrder.length}`);
  if (plan.mergeOrder.length > 1) lines.push('', 'Sibling pull requests are listed below once they are open.');
  return lines.join('\n');
}

function createGithubPr(run, plan, row, base, body) {
  const repo = row.provider.repository;
  const output = runTool(run, 'gh', ['pr', 'create', '--repo', repo, '--head', row.branch, '--base', base,
    '--title', plan.task.title || plan.task.id, '--body', body], row.path);
  const url = output.trim().split('\n').filter(Boolean).at(-1) || '';
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(url)) fail(`gh pr create for ${row.ref} did not return a pull request URL`);
  const [owner, name] = repo.split('/');
  return {
    provider: 'github', id: Number(url.split('/').pop()), url,
    pr: { number: Number(url.split('/').pop()), url, state: 'OPEN', headRefName: row.branch, baseRefName: base,
      headRefOid: row.head, headRepository: { name }, headRepositoryOwner: { login: owner } },
  };
}

function createAzurePr(run, plan, row, base, body) {
  const output = runTool(run, 'az', ['repos', 'pr', 'create', '--repository', row.provider.repository,
    '--source-branch', `refs/heads/${row.branch}`, '--target-branch', `refs/heads/${base}`,
    '--org', `https://dev.azure.com/${row.provider.org}`, '--project', row.provider.project,
    '--title', plan.task.title || plan.task.id, '--description', body, '-o', 'json'], row.path);
  let parsed;
  try { parsed = JSON.parse(output); } catch { fail(`az repos pr create for ${row.ref} returned unreadable JSON`); }
  const id = parsed?.pullRequestId;
  const url = parsed?.url || `https://dev.azure.com/${row.provider.org}/${row.provider.project}/_git/${row.provider.repository}/pullrequest/${id}`;
  if (!Number.isInteger(id) || !url) fail(`az repos pr create for ${row.ref} did not return a pull request id`);
  return {
    provider: 'azure-devops', id, url,
    pr: { pullRequestId: id, url, status: 'active', sourceRefName: `refs/heads/${row.branch}`,
      targetRefName: `refs/heads/${base}`, lastMergeSourceCommit: { commitId: row.head } },
  };
}

function linkPr(run, created, body) {
  if (created.provider === 'github') runTool(run, 'gh', ['pr', 'edit', created.url, '--body', body], created.path);
  else runTool(run, 'az', ['repos', 'pr', 'update', '--id', String(created.id), '--description', body,
    '--org', `https://dev.azure.com/${created.org}`, '--project', created.project, '-o', 'json'], created.path);
}

/**
 * Execute a fresh, unblocked plan. `record` is the task record that will carry
 * the PR links; anything unusable fails before the first push.
 */
export function applyFinishPlan(plan, record, ws, { run = spawnSync } = {}) {
  if (!plan.ok) fail(`refusing to apply a blocked plan:\n  - ${plan.problems.join('\n  - ')}`);
  const created = [];
  const pushed = [];
  const warnings = [];
  const positions = new Map(plan.mergeOrder.map((ref, index) => [ref, index + 1]));
  for (const row of plan.repositories) {
    if (!row.trusted) fail(`${row.ref}: the recorded worktree is not trusted; nothing was applied`);
    const types = new Set(row.actions.map((action) => action.type));
    if (types.has('reconcile')) fail(`${row.ref}: origin/${row.branch} diverged; reconcile before applying`);
    if (types.has('manual-pr')) fail(`${row.ref}: this Git host has no supported PR tool; open the PR manually`);
    if (types.has('push')) {
      const result = run('git', ['-C', row.path, 'push', '-u', 'origin', row.branch], { encoding: 'utf8', timeout: 120000 });
      if (result.error || result.status !== 0) fail(`git push for ${row.ref} failed: ${clean(result.stderr || result.error?.message || `exit ${result.status}`)}`);
      pushed.push(row.ref);
      row.unpushed = 0;
    }
    if (types.has('create-pr')) {
      const base = baseName(row.baseRef);
      if (!base) fail(`${row.ref}: the task record has no base branch, so no PR can be opened`);
      const body = prBody(plan, row, positions.get(row.ref));
      const made = row.provider.kind === 'github'
        ? createGithubPr(run, plan, row, base, body)
        : createAzurePr(run, plan, row, base, body);
      made.ref = row.ref;
      made.path = row.path;
      made.org = row.provider.org;
      made.project = row.provider.project;
      made.body = body;
      made.record = row;
      created.push(made);
    }
  }
  // Link siblings only after every PR exists, so each body can name all of them.
  if (created.length > 1) {
    const lines = created.map((pr) => `- ${pr.ref}: ${pr.url}`);
    for (const pr of created) {
      try {
        linkPr(run, pr, `${pr.body}\n\nSibling pull requests:\n${lines.join('\n')}\n`);
      } catch (e) {
        warnings.push(`${pr.ref}: PR ${pr.id} was created but its sibling links could not be added: ${clean(e.message)}`);
      }
    }
  }
  if (created.length || pushed.length) {
    record.updated = new Date().toISOString();
    for (const pr of created) {
      const saved = record.repos.find((item) => item.ref === pr.ref);
      if (saved) saved.pr = pr.pr;
    }
    writeTaskRecord(ws, record);
  }
  return {
    schema: 1, applied: true, pushed, pullRequests: created.map((pr) => ({ repo: pr.ref, provider: pr.provider, id: pr.id, url: pr.url })),
    warnings, testsRun: false,
  };
}
