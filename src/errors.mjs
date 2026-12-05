/**
 * User-facing failures. Anything thrown as a UserError is reported as
 * `error: <message>`; any other throwable reaching the top level is a bug and
 * is reported as an internal error without a stack unless GOJO_DEBUG=1.
 */
export class UserError extends Error {
  constructor(message, { exitCode = 1 } = {}) {
    super(message);
    this.name = 'UserError';
    this.exitCode = exitCode;
  }
}

/** Pure: turn a fatal throwable into the text to print and the exit code. */
export function describeFatal(err, { debug = false } = {}) {
  if (err instanceof UserError) return { text: `error: ${err.message}`, exitCode: err.exitCode };
  const code = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : '';
  if (code === 'EPIPE') return { text: '', exitCode: 0 };
  if (/^E[A-Z0-9]+$/.test(code)) return { text: `error: ${err.message}`, exitCode: 1 };
  if (debug) return { text: err instanceof Error ? (err.stack || String(err)) : String(err), exitCode: 1 };
  const message = err instanceof Error ? err.message : String(err);
  return { text: `internal error: ${message}; rerun with GOJO_DEBUG=1 for the stack`, exitCode: 1 };
}
