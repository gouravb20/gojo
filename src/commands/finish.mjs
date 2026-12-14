import { buildFinishPlan, finishPlanLines } from '../tasks/finish-plan.mjs';
import { applyFinishPlan } from '../tasks/finish-apply.mjs';
import { cleanupFinishedTask } from '../tasks/finish-cleanup.mjs';
import { loadDomain } from '../domain/load.mjs';
import { readTaskRecord } from '../tasks/record.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { maskDeepUrls } from '../core/git.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';

/** gojo finish <task>: a read-only plan, --apply to push and open PRs, --cleanup to remove merged worktrees. */
export async function run(opts) {
  if (opts.push) fail('gojo finish supports --apply and --cleanup; --push is not implemented');
  if (opts.apply && opts.cleanup) fail('choose one of --apply (push and open PRs) or --cleanup (remove merged worktrees)');
  const plan = buildFinishPlan(opts);
  if (opts.cleanup) {
    const ws = opts.workspacePath || workspaceDir();
    const record = readTaskRecord(ws, opts.positionals[0]);
    if (!record) fail(`no gojo start task record for ${opts.positionals[0]}`);
    const result = cleanupFinishedTask(plan, record, ws, loadDomain(ws));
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
    return;
  }
  if (opts.apply) {
    const ws = opts.workspacePath || workspaceDir();
    const record = readTaskRecord(ws, opts.positionals[0]);
    if (!record) fail(`no gojo start task record for ${opts.positionals[0]}`);
    const result = applyFinishPlan(plan, record, ws);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(maskDeepUrls(result), null, 2)}\n`);
      return;
    }
    say(`task ${plan.task.id} - applied`);
    for (const repo of result.pushed) note(`pushed ${repo}`);
    for (const pr of result.pullRequests) note(`opened ${pr.provider} PR ${pr.id} for ${pr.repo}: ${pr.url}`);
    for (const warning of result.warnings) warn(warning);
    if (!result.pushed.length && !result.pullRequests.length) note('nothing needed publishing');
    note('tests: not run; run them before merging');
    return;
  }
  if (opts.json) process.stdout.write(`${JSON.stringify(maskDeepUrls(plan), null, 2)}\n`);
  else {
    const lines = finishPlanLines(plan);
    say(lines[0]);
    for (const line of lines.slice(1)) note(line);
    for (const warning of plan.warnings) warn(warning);
  }
  if (!plan.ok) process.exitCode = 1;
}
