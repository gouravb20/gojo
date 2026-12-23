import * as agent from '../agent.mjs';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { claudeConfigDir } from '../plugins/stage.mjs';
import { fail } from '../cli/output.mjs';
import { assertNoSymlinkBelow, realpathLoose } from '../core/paths.mjs';
import { HERE, stateDir } from '../core/env.mjs';
import { UserError } from '../errors.mjs';
import { spawnSync } from 'node:child_process';
import { gitFailureReason } from '../services/adoption.mjs';
import { writeJson } from '../core/files.mjs';
export function hooksFile(scope, ws) {
  return scope === 'user' ? path.join(claudeConfigDir(), 'settings.json') : path.join(ws, '.claude', 'settings.local.json');
}

export function readSettingsFile(file) {
  if (!fs.existsSync(file)) return {};
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* fall through */ }
  fail(`${file} is not a JSON object; fix or remove it before gojo can manage its hooks`);
}

/** Whether gojo's hooks are registered (in any generated form) for every event of one scope. */
export const hooksState = (scope, ws) => { const r = tryReadSettingsFile(hooksFile(scope, ws)); return !r.error && agent.hooksInstalled(r.value); };

/** readSettingsFile without exiting: { value } or { error }. */
export function tryReadSettingsFile(file) {
  if (!fs.existsSync(file)) return { value: {} };
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return { value };
  } catch { /* fall through */ }
  return { error: `${file} is not a JSON object; gojo cannot check or manage its hooks until it is fixed` };
}

/**
 * The hook invocation this installation writes: `gojo hook ` when `gojo` on
 * PATH is this very gojo.mjs, else `<node> <absolute gojo.mjs> hook `, so the
 * hooks run without PATH and a stale gojo elsewhere on PATH cannot shadow them.
 */
export function hookCommandPrefix() {
  const script = realpathLoose(path.join(HERE, 'gojo.mjs'));
  try { return agent.hookCommandPrefix({ nodePath: process.execPath, scriptPath: script, pathValue: process.env.PATH || '' }); }
  catch (e) { throw new UserError(e.message); }
}

export const hookProbeCache = new Map();

/**
 * Can this configured gojo hook command run here, and does what it runs
 * support `hook`? Probes `<command> hook --help` by direct argv (never through
 * a shell): legacy `gojo` through its PATH resolution, absolute forms as given.
 */
export function probeHookCommand(parsed) {
  let argv;
  if (parsed.form === 'legacy') {
    const exe = agent.whichOnPath('gojo', process.env.PATH || '');
    if (!exe) return { ok: false, reason: '`gojo` is not on PATH' };
    argv = [exe, 'hook', '--help'];
  } else {
    for (const [label, file] of [['node', parsed.node], ['gojo.mjs', parsed.script]]) {
      if (!path.isAbsolute(file) || !fs.existsSync(file)) return { ok: false, reason: `${label} ${file} does not exist (moved or upgraded?)` };
    }
    argv = [parsed.node, parsed.script, 'hook', '--help'];
  }
  const key = JSON.stringify(argv);
  if (!hookProbeCache.has(key)) {
    const r = spawnSync(argv[0], argv.slice(1), {
      encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(argv[0]) });
    let result = { ok: true };
    if (r.error) result = { ok: false, reason: `cannot run ${argv[0]}: ${r.error.code || r.error.message}` };
    else if (r.status !== 0 || !/\bhook session-start\|pre-tool-use\|stop\b/.test(r.stdout || '')) {
      const said = gitFailureReason(r.stderr || r.stdout, `exit ${r.status}`).slice(0, 160);
      result = { ok: false, reason: `${parsed.form === 'legacy' ? argv[0] : 'it'} does not support gojo hook (${said})` };
    }
    hookProbeCache.set(key, result);
  }
  return hookProbeCache.get(key);
}

/**
 * Health of one scope's gojo hooks: { file, present, complete, current,
 * broken:[{ command, reason }], stale:[command] }. `current` compares with the
 * invocation this installation would write (null when it cannot build one).
 */
export function hooksHealth(scope, ws) {
  const file = hooksFile(scope, ws);
  const read = tryReadSettingsFile(file);
  if (read.error) return { file, present: false, complete: false, current: false, broken: [], stale: [], error: read.error };
  const settings = read.value;
  const commands = agent.gojoHookCommands(settings);
  let prefix = null;
  try { prefix = hookCommandPrefix(); } catch { /* reported by doctor through the probe */ }
  const broken = [];
  const stale = [];
  for (const command of [...new Set(commands.map((c) => c.command))]) {
    const parsed = agent.parseGojoHookCommand(command);
    const probe = probeHookCommand(parsed);
    if (!probe.ok) broken.push({ command, reason: probe.reason });
    else if (prefix && command !== `${prefix}${parsed.event}`) stale.push(command);
  }
  return {
    file, present: commands.length > 0, complete: agent.hooksInstalled(settings),
    current: Boolean(prefix) && agent.hooksInstalled(settings, { commandPrefix: prefix }), broken, stale };
}

/** Install or remove gojo's hook entries; returns true when the file changed. */
export function manageHooks(scope, ws, { remove = false } = {}) {
  const file = hooksFile(scope, ws);
  assertNoSymlinkBelow(scope === 'user' ? claudeConfigDir() : ws, file, 'Claude settings');
  const current = readSettingsFile(file);
  // Removal needs no PATH or node resolution: it drops every generated form.
  const next = remove ? agent.removeHookSettings(current) : agent.mergeHookSettings(current, { commandPrefix: hookCommandPrefix() });
  const ours = (s) => JSON.stringify(Object.keys(agent.HOOK_EVENTS).map((e) => (s.hooks?.[e] || []).filter(agent.isGojoHookEntry)));
  if (ours(current) === ours(next)) return false;
  writeJson(file, next, scope === 'user');
  return true;
}

// Stream the whole of stdin. fs.readFileSync(0) can throw EAGAIN on a
// non-blocking pipe under load, which would silently turn a hook decision into
// "allow"; the async iterator waits for the data instead.
export async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export const hookErrorLog = () => path.join(stateDir(), 'hook-errors.log');

export const HOOK_ERROR_LOG_LINES = 200;

export const HOOK_ERROR_WINDOW_DAYS = 7;

// Tools whose action a broken guard must not let through: file writes and shell commands.
export const HOOK_GUARDED_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'Monitor']);

/**
 * Append one line to the bounded hook error log. Only the event, the tool name
 * and the error message are written - never the hook input, which can hold
 * commands, file contents or credentials. Returns the log path, or null when
 * even the log cannot be written (the hook must still answer).
 */
export function logHookError(event, tool, message) {
  try {
    const file = hookErrorLog();
    const text = String(message || 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 300);
    const line = `${new Date().toISOString()} ${event} tool=${tool || '-'} ${text}`;
    let lines = [];
    try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { /* first entry */ }
    lines.push(line);
    fs.writeFileSync(file, `${lines.slice(-HOOK_ERROR_LOG_LINES).join('\n')}\n`, { mode: 0o600 });
    return file;
  } catch { return null; }
}

/** Hook error log entries newer than the doctor's window, oldest first. */
export function recentHookErrors(now = Date.now()) {
  let lines;
  try { lines = fs.readFileSync(hookErrorLog(), 'utf8').split('\n').filter(Boolean); } catch { return []; }
  const since = now - HOOK_ERROR_WINDOW_DAYS * 86400000;
  return lines.filter((l) => { const t = Date.parse(l.split(' ', 1)[0]); return Number.isFinite(t) && t >= since; });
}

// ── Guard-block counter ────────────────────────────────────────────────────
// One line per PreToolUse denial, per workspace, for `gojo metrics`: the time,
// the tool name and a fixed category - never the command, path, reason or any
// other hook input. Local only (0600, under the gojo state directory), bounded
// to the newest GUARD_BLOCK_LIMIT entries, and never sent anywhere.

export const GUARD_BLOCK_LIMIT = 1000;

const GUARD_TOOLS = new Set([...HOOK_GUARDED_TOOLS, 'Read']);

/** Every category a block can carry; gojo metrics reports them in this order. */
export const GUARD_BLOCK_CATEGORIES = ['main-clone-write', 'main-clone-git', 'main-clone-remove', 'credentials', 'env-export', 'destructive', 'guard-failure', 'other'];

/** The counter file of one workspace: keyed by a hash of its real path, so no path is stored. */
export function guardBlockFile(ws, { dir = stateDir() } = {}) {
  const key = crypto.createHash('sha256').update(realpathLoose(ws)).digest('hex').slice(0, 16);
  return path.join(dir, 'guard-blocks', `${key}.jsonl`);
}

/** A fixed category for a guard denial; the reason itself is never stored. */
export function guardCategory(reason) {
  const text = String(reason || '');
  if (/^destructive command: /.test(text)) return 'destructive';
  if (/credentials file/.test(text)) return 'credentials';
  if (/gojo env --export/.test(text)) return 'env-export';
  if (/does not let an agent remove or move/.test(text)) return 'main-clone-remove';
  if (/read-only main clone: git /.test(text)) return 'main-clone-git';
  if (/read-only main clone/.test(text)) return 'main-clone-write';
  if (/guard failed/.test(text)) return 'guard-failure';
  return 'other';
}

/**
 * Count one guard block. Never throws and never blocks the hook's answer:
 * the decision is already made, and a counter that cannot be written is
 * simply skipped. Returns the counter file, or null when nothing was written.
 */
export function recordGuardBlock(ws, { tool, category }, { now = () => new Date(), fsImpl = fs, dir } = {}) {
  try {
    const file = guardBlockFile(ws, dir ? { dir } : {});
    const entry = {
      at: now().toISOString(),
      tool: GUARD_TOOLS.has(tool) ? tool : 'other',
      category: GUARD_BLOCK_CATEGORIES.includes(category) ? category : 'other',
    };
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    let stat = null;
    try { stat = fsImpl.lstatSync(file); } catch { /* first entry */ }
    if (stat && !stat.isFile()) return null; // a symlink or anything odd: do not follow it
    // O_APPEND keeps concurrent hooks from interleaving within a line.
    fsImpl.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    if (stat && (stat.mode & 0o077)) fsImpl.chmodSync(file, 0o600);
    // Trim rarely: only once the file holds twice the limit.
    if (stat && stat.size > GUARD_BLOCK_LIMIT * 2 * 80) {
      const lines = fsImpl.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (lines.length > GUARD_BLOCK_LIMIT) {
        const tmp = `${file}.${process.pid}.tmp`;
        fsImpl.writeFileSync(tmp, `${lines.slice(-GUARD_BLOCK_LIMIT).join('\n')}\n`, { mode: 0o600 });
        fsImpl.renameSync(tmp, file);
      }
    }
    return file;
  } catch { return null; }
}

/** Every readable guard-block entry of one workspace, oldest first: [{ at, tool, category }]. */
export function readGuardBlocks(ws, { fsImpl = fs, dir } = {}) {
  let text;
  try { text = fsImpl.readFileSync(guardBlockFile(ws, dir ? { dir } : {}), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.at === 'string' && Number.isFinite(Date.parse(e.at))) {
        out.push({ at: new Date(Date.parse(e.at)).toISOString(), tool: GUARD_TOOLS.has(e.tool) ? e.tool : 'other', category: GUARD_BLOCK_CATEGORIES.includes(e.category) ? e.category : 'other' });
      }
    } catch { /* a torn line is skipped */ }
  }
  return out.slice(-GUARD_BLOCK_LIMIT);
}
