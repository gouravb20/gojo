// Output helpers and the state of one gojo invocation. Every module that
// prints or fails imports from here; nothing here imports gojo's other code.
import { UserError } from '../errors.mjs';
import { recordWarning } from '../diagnostics.mjs';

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

// ANSI escapes for the few things gojo colors. Color is decoration only: it
// never changes a message, so every consumer of gojo's output sees the same
// text whether color is on or off.
const ESC = '\x1b[';
const CODES = { bold: '1', red: '31', green: '32', yellow: '33', cyan: '36' };

/**
 * Whether to color a stream. Off by default unless the stream is a terminal,
 * so redirected output, pipes and tests stay plain text.
 *   TERM=dumb        never color
 *   FORCE_COLOR=0    never color (any other non-empty value colors even a pipe)
 *   NO_COLOR         never color when set to a non-empty value (no-color.org)
 * FORCE_COLOR wins over NO_COLOR: it is the explicit opt-in for CI logs.
 */
export function useColor(stream = process.stdout) {
  if (process.env.TERM === 'dumb') return false;
  const force = process.env.FORCE_COLOR;
  if (force) return !['0', 'false'].includes(force);
  const noColor = process.env.NO_COLOR;
  if (noColor) return false;
  return Boolean(stream && stream.isTTY);
}

/** Wrap text in ANSI codes for stream (one name or an array), or return it unchanged. */
export function paint(stream, codes, text) {
  if (!useColor(stream)) return text;
  const open = [].concat(codes).map((c) => `${ESC}${CODES[c] || c}m`).join('');
  return `${open}${text}${ESC}0m`;
}

// A note line may start with a status row: doctor and profile validate print
// `ok  ` / `FAIL` / `WARN`. Only that first token is colored; the message after
// it always stays as written.
const STATUS = { ok: 'green', FAIL: ['bold', 'red'], WARN: ['bold', 'yellow'] };

export const say = (m) => process.stdout.write(`${paint(process.stdout, ['bold', 'cyan'], '==>')} ${m}\n`);
export const note = (m) => {
  const match = /^(ok|FAIL|WARN)(?=\s|$)/.exec(m);
  const first = match ? paint(process.stdout, STATUS[match[1]], match[1]) : '';
  process.stdout.write(`  ${first}${match ? m.slice(match[1].length) : m}\n`);
};
/**
 * Print a warning on stderr and record it for --strict / GOJO_STRICT=1
 * (src/diagnostics.mjs). code names the kind of warning; the provenance codes
 * 'local-git-source' and 'local-bundle-source' are informational and never
 * fail strict mode, every other (or missing) code is actionable.
 */
export const warn = (m, code = 'warning') => {
  recordWarning(code, m);
  if (!invocation.quietWarnings) process.stderr.write(`${paint(process.stderr, ['bold', 'yellow'], 'warning:')} ${m}\n`);
};

/** Print the error and exit with code, or throw a UserError while invocation.softErrors is set. */
export const fail = (m, code = 1) => {
  if (invocation.softErrors) throw new UserError(m, { exitCode: code });
  process.stderr.write(`${paint(process.stderr, ['bold', 'red'], 'error:')} ${m}\n`);
  process.exit(code);
};

/**
 * Color the error prefix of a fatal message that reached the top level as a
 * thrown UserError (describeFatal returns plain text), so it is red exactly
 * like an error printed by fail(). The message itself is never colored.
 */
export const fatalText = (text) => String(text).replace(/^(internal error|error):/, (m) => paint(process.stderr, ['bold', 'red'], m));

/** Run fn with fail() throwing instead of exiting; restores the previous mode. */
export function softly(fn) {
  const previous = invocation.softErrors;
  invocation.softErrors = true;
  try { return fn(); } finally { invocation.softErrors = previous; }
}

export const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
