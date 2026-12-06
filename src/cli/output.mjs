// Output helpers and the state of one gojo invocation. Every module that
// prints or fails imports from here; nothing here imports gojo's other code.
import { UserError } from '../errors.mjs';

/**
 * Per-invocation state. One object rather than separate `let`s, because an
 * ES module cannot assign to a binding it imports.
 *   quietWarnings  gojo hook: stderr stays empty so a hook never adds noise
 *   softErrors     fail() throws a UserError instead of exiting (see softly)
 *   guarded        a worktree guard call: runs per tool call, stays quiet
 *   options        the parsed options of this invocation
 *   workspaceOverride  --workspace (or the workspace being created): this
 *                  invocation only, never persisted
 *   resolvedWorkspace  cache of core/workspace.mjs resolveWorkspace(); cleared
 *                  whenever the settings registry is written
 */
export const invocation = {
  quietWarnings: false, softErrors: false, guarded: false, options: {},
  workspaceOverride: '', resolvedWorkspace: null,
};

export const say = (m) => process.stdout.write(`==> ${m}\n`);
export const note = (m) => process.stdout.write(`  ${m}\n`);
export const warn = (m) => { if (!invocation.quietWarnings) process.stderr.write(`warning: ${m}\n`); };

/** Print the error and exit with code, or throw a UserError while invocation.softErrors is set. */
export const fail = (m, code = 1) => {
  if (invocation.softErrors) throw new UserError(m, { exitCode: code });
  process.stderr.write(`error: ${m}\n`);
  process.exit(code);
};

/** Run fn with fail() throwing instead of exiting; restores the previous mode. */
export function softly(fn) {
  const previous = invocation.softErrors;
  invocation.softErrors = true;
  try { return fn(); } finally { invocation.softErrors = previous; }
}

export const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
