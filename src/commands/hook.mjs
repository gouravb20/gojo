import * as agent from '../agent.mjs';
import { fail, invocation } from '../cli/output.mjs';
import { HOOK_GUARDED_TOOLS, hookErrorLog, logHookError, readAllStdin } from '../hooks/infra.mjs';
import { agentHook, countGuardBlock } from '../hooks/session-start.mjs';
export async function run(opts) {
  const event = opts.positionals[0];
  if (!['session-start', 'pre-tool-use', 'stop', 'subagent-start'].includes(event)) fail('usage: gojo hook session-start|pre-tool-use|stop|subagent-start (Claude Code passes the event as JSON on stdin)');
  invocation.quietWarnings = true;
  invocation.softErrors = true; // a hook never takes the session down
  let input = {};
  try {
    if (!process.stdin.isTTY) input = JSON.parse((await readAllStdin()) || '{}');
  } catch (e) {
    // The parser's message quotes the input, so it is not logged. Without a
    // tool name there is nothing to guard: allow.
    logHookError(event, null, `unparseable hook input (${e.name})`);
    return;
  }
  const tool = typeof input?.tool_name === 'string' ? input.tool_name : null;
  try {
    const out = await agentHook(event, input);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (e) {
    const file = logHookError(event, tool, `${e.name || 'Error'}: ${e.message}`);
    if (process.env.GOJO_DEBUG === '1') process.stderr.write(`gojo hook ${event}: ${e.message}\n`);
    // Fail closed for the actions the guard exists to stop; session-start,
    // stop and read-only tools never block.
    if (event === 'pre-tool-use' && HOOK_GUARDED_TOOLS.has(tool)) {
      // Count it for gojo metrics: time, tool and the fixed category only.
      // countGuardBlock never throws, so the denial below always follows.
      const cwd = typeof input?.cwd === 'string' ? input.cwd : process.cwd();
      const args = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
      countGuardBlock(tool, args, cwd, { reason: 'guard failed' });
      // stateDir() creates its directory and can throw; the deny must still be written.
      let where = file ? `see ${file}` : 'the hook error log could not be written';
      if (!file) { try { where = `the error log ${hookErrorLog()} could not be written`; } catch { /* keep the generic text */ } }
      process.stdout.write(`${JSON.stringify(agent.preToolUseDecision({ reason: `gojo's ${tool} guard failed (${e.message}), so the action is denied to be safe; ${where} and run gojo doctor` }))}\n`);
    }
  }
}
