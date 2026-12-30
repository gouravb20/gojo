// Positional arity shared by the real CLI and the documentation contract test.
// The registry intentionally checks only stray arguments: a command's own
// handler remains responsible for missing arguments and unknown subcommands.
import { findCommand } from '../commands/registry.mjs';
import { fail } from './output.mjs';

const STRAY_HINTS = {
  'mcp clients status': 'use gojo mcp status (read-only) to check the gateway',
};

/**
 * The first positional problem, or null. With strictSubcommands, an unknown
 * subcommand is a problem too (useful for docs, where there is no handler to
 * supply the authoritative error). `rest` is the raw argument list, retained
 * for the worktree guard passthrough.
 */
export function positionalProblem(cmd, positionals, { rest = positionals, strictSubcommands = false } = {}) {
  const entry = cmd ? findCommand(cmd) : null;
  if (!entry) return cmd ? { kind: 'unknown-command', label: cmd, strays: [cmd] } : null;
  if (cmd === 'worktree' && rest[0] === 'guard') return null;
  let rule = entry.arity;
  let used = 0;
  let label = cmd;
  while (rule && typeof rule === 'object') {
    const sub = positionals[used];
    if (sub === undefined) return null;
    // '*': the command also takes this many plain arguments (gojo docs shop/api).
    if (!Object.hasOwn(rule, sub) && Object.hasOwn(rule, '*')) { rule = rule['*']; break; }
    if (!Object.hasOwn(rule, sub)) {
      return strictSubcommands ? { kind: 'unknown-subcommand', label, strays: [sub] } : null;
    }
    rule = rule[sub];
    label += ` ${sub}`;
    used += 1;
  }
  const strays = positionals.slice(used + (Number.isFinite(rule) ? rule : positionals.length));
  return strays.length ? { kind: 'stray', label, strays } : null;
}

/** The CLI's historical stray-argument error, using the shared calculation. */
export function checkArity(cmd, opts, rest, helpFor = () => '') {
  if (!cmd || !findCommand(cmd)) return; // the dispatcher owns unknown-command errors
  const problem = positionalProblem(cmd, opts.positionals, { rest });
  if (!problem) return;
  const [first, ...others] = problem.strays;
  const hint = STRAY_HINTS[`${problem.label} ${first}`];
  const more = others.length ? ` (+${others.length} more)` : '';
  const help = helpFor(cmd) ? `gojo ${cmd} --help` : 'gojo --help';
  fail(`unexpected argument '${first}'${more} for gojo ${problem.label}${hint ? `; ${hint}` : ` (see ${help})`}`);
}
