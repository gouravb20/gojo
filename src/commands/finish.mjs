import { buildFinishPlan, finishPlanLines } from '../tasks/finish-plan.mjs';
import { maskDeepUrls } from '../core/git.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';

/** gojo finish <task>: a read-only plan; the apply phase is deliberately separate. */
export async function run(opts) {
  if (opts.apply || opts.push || opts.cleanup) fail('gojo finish is currently read-only; --apply, --push and --cleanup are not implemented');
  const plan = buildFinishPlan(opts);
  if (opts.json) process.stdout.write(`${JSON.stringify(maskDeepUrls(plan), null, 2)}\n`);
  else {
    const lines = finishPlanLines(plan);
    say(lines[0]);
    for (const line of lines.slice(1)) note(line);
    for (const warning of plan.warnings) warn(warning);
  }
  if (!plan.ok) process.exitCode = 1;
}
