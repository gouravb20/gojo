import { buildFinishPlan, finishPlanLines } from '../tasks/finish-plan.mjs';
import { applyFinishPlan } from '../tasks/finish-apply.mjs';
import { cleanupFinishedTask } from '../tasks/finish-cleanup.mjs';
import { finishDocsTask } from '../tasks/finish-docs.mjs';
import { finishDocsSession } from '../tasks/finish-docs-session.mjs';
import { isDocsSession } from '../tasks/docs-session.mjs';
import { loadDomain } from '../domain/load.mjs';
import { readTaskRecord, withTaskApplyLock } from '../tasks/record.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { maskDeepUrls } from '../core/git.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { refreshSourceTrust } from '../services/trust-gate.mjs';

/** gojo finish <task>: a read-only plan, --apply to push and open PRs, --cleanup to remove merged worktrees. */
export async function run(opts) {
  if (opts.push) fail('gojo finish supports --apply and --cleanup; --push is not implemented');
  if (opts.apply && opts.cleanup) fail('choose one of --apply (push and open PRs) or --cleanup (remove merged worktrees)');
  const docsWs = opts.workspacePath || workspaceDir();
  const docsId = opts.positionals?.[0];
  const docsRecord = docsId ? readTaskRecord(docsWs, docsId) : null;
  if (isDocsSession(docsRecord)) return finishDocsSession(opts, docsWs, docsId);
  if (opts.exclude) fail('--exclude only applies to a docs session (gojo docs)');
  if (docsRecord?.docs === true) return finishDocsTask(opts, docsWs, docsId);
  if (opts.apply) return applyWithLock(opts);
  if (opts.cleanup) return cleanupWithLock(opts);
  const plan = buildFinishPlan(opts);
  if (opts.json) process.stdout.write(`${JSON.stringify(maskDeepUrls(plan), null, 2)}\n`);
  else {
    const lines = finishPlanLines(plan);
    say(lines[0]);
    // finishPlanLines already lists every warning under its repository.
    for (const line of lines.slice(1)) note(line);
  }
  if (!plan.ok) process.exitCode = 1;
}

/** Cleanup reads the plan and writes observations under the same per-task lock as apply. */
function cleanupWithLock(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const id = opts.positionals?.[0];
  if (!id) fail('usage: gojo finish <task> --cleanup [--json]');
  if (!readTaskRecord(ws, id)) fail(`no gojo start task record for ${id}`);
  const { plan, result } = withTaskApplyLock(ws, id, () => {
    const plan = buildFinishPlan(opts);
    const record = readTaskRecord(ws, id);
    if (!record) fail(`no gojo start task record for ${id}`);
    return { plan, result: cleanupFinishedTask(plan, record, ws, loadDomain(ws)) };
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(maskDeepUrls(result), null, 2)}\n`);
  } else {
    say(`task ${plan.task.id} - cleanup`);
    for (const repo of result.removed) note(`removed worktree ${repo}${result.branchesDeleted.includes(repo) ? ' and its merged local branch' : ''}`);
    for (const repo of result.alreadyRemoved) note(`${repo}: already cleaned up`);
    for (const item of result.kept) note(`kept ${item.repo}: ${item.reason}`);
    note(result.taskStatus === 'merged' ? 'task is finished; notes are kept' : 'task still has repositories to finish; notes are kept');
  }
  if (result.kept.length) process.exitCode = 1;
}

const TEST_TEXT = {
  passed: (t) => `passed (${t.command})`,
  'not-run': () => 'not declared in domain.json; not run',
  'skipped-cleaned': () => 'skipped; already cleaned up',
};

/**
 * --apply re-plans and applies under the per-task apply lock, so two
 * concurrent runs cannot both decide to push or open the same PR.
 */
async function applyWithLock(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const id = opts.positionals?.[0];
  if (!id) fail('usage: gojo finish <task> --apply [--draft] [--json]');
  if (!readTaskRecord(ws, id)) fail(`no gojo start task record for ${id}; gojo status --json lists tasks.active (legacy gojo task IDs are not supported here)`);
  // A workspace in source mode accepts test commands that arrived through the
  // team branch (a pulled change) before the test gate reads the trust record.
  await refreshSourceTrust(ws, opts);
  const result = withTaskApplyLock(ws, id, () => {
    const plan = buildFinishPlan(opts);
    const record = readTaskRecord(ws, id);
    if (!record) fail(`no gojo start task record for ${id}`);
    return { plan, applied: applyFinishPlan(plan, record, ws) };
  });
  const { plan, applied } = result;
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(maskDeepUrls(applied), null, 2)}\n`);
    return;
  }
  say(`task ${plan.task.id} - applied`);
  for (const repo of applied.pushed) note(`pushed ${repo}`);
  for (const pr of applied.pullRequests) note(`opened ${pr.provider} PR ${pr.id} for ${pr.repo}${pr.draft ? ' (draft)' : ''}: ${pr.url}`);
  for (const test of applied.tests || []) note(`tests ${test.repo}: ${(TEST_TEXT[test.status] || (() => test.status))(test)}`);
  for (const warning of applied.warnings) warn(warning);
  if (!applied.pushed.length && !applied.pullRequests.length) note('nothing needed publishing');
}
