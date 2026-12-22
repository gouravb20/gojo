// `gojo console api <op> --api 1 [--name <workspace>]`: the plumbing the
// gateway's console runs for data and writes. Only the engine calls it, with a
// fixed argv, a scrubbed non-secret environment, a JSON request on stdin and
// the state directory as cwd. It prints exactly one JSON document on stdout
// (NDJSON events for `refresh`); diagnostics go to stderr (scrubbed like
// stdout), which the engine may log but never puts in a response.
//
// Contract (frozen with the engine; see console-decisions.md):
//   ops        overview | workspace | client-set | clients-sync | doctor | refresh
//   stdin      a JSON object, at most 64 KiB: {} for every op except
//              client-set {"server","client","enabled"}; unknown keys are refused
//   stdout     overview, workspace, client-set, clients-sync: the documents of
//              plan section 3.3 (the engine adds its live gateway fields and
//              the cached doctor); doctor: {"schema":1,"doctor":{...}};
//              refresh: NDJSON events (see opRefresh)
//   errors     {"error":{"code","message"}}, exit 2 bad_request|not_found,
//              3 bridge_unavailable (--api mismatch), 1 internal
//
// Writes run as child gojo processes of this same install, stdin closed (a
// prompt or the trust gate fails closed), piped output (never inherited, so
// stdout stays one JSON document), Git and SSH non-interactive, and every line
// cleaned by scrub.mjs before it is printed. Refresh is
//   gojo sync --no-plugins --no-mcp --no-agents --workspace <path>
//   gojo mcp clients --workspace <path>
//   gojo doctor --json --offline --workspace <path>
// and never passes --update-lock, -y, an install flag or a trust flag.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { HERE, winNative } from '../core/env.mjs';
import { invocation } from '../cli/output.mjs';
import { UserError } from '../errors.mjs';
import { nonInteractiveGitEnv } from '../repo-update.mjs';
import {
  BridgeError, SCHEMA, clientIds, clientMatrix, overviewDocument, profileAvailableOffline, selectedRoute, useWorkspace,
  validName, workspaceByName, workspaceDocument,
} from './state.mjs';
import { cleanDeep, cleanLine, cleanText, scrubText, secretValues } from './scrub.mjs';

export const API_VERSION = '1';
export const OPS = ['overview', 'workspace', 'client-set', 'clients-sync', 'doctor', 'refresh'];
export const GOJO_SCRIPT = path.join(HERE, 'gojo.mjs');

export const MAX_REQUEST_BYTES = 64 * 1024;
export const STEP_LINE_LIMIT = 500;
const NOTE_LIMIT = 50;
const CHECK_LIMIT = 500;
const MAX_CHILD_STDOUT = 4 * 1024 * 1024;
const STDIN_TIMEOUT_MS = 10000;

/**
 * Child timeouts, each below the engine's own bridge timeout for the op
 * (toggle/clients 60 s, doctor 120 s, refresh job 600 s), so this process
 * always reports a result before the engine kills it.
 */
export const TIMEOUTS = { toggle: 50000, clients: 50000, doctor: 110000, sync: 400000, refreshClients: 60000, refreshDoctor: 110000 };

const EXIT = { bad_request: 2, not_found: 2, bridge_unavailable: 3, internal: 1 };
const LEVELS = new Set(['ok', 'warn', 'fail', 'skip']);
const REQUEST_KEYS = { 'client-set': ['server', 'client', 'enabled'] };

// ── child processes ─────────────────────────────────────────────────────────
const live = new Set();
let stopping = false; // set by a termination signal: no new child starts after it

const forceKilled = new WeakSet(); // Windows: taskkill once per child, never a reused PID later

/**
 * Stop a child and everything it started: its own process group on POSIX; on
 * Windows the whole tree with taskkill /T /F (child.kill() would end only
 * `node gojo.mjs` and leave its git/ssh holding the pipes open).
 */
function killTree(child, signal) {
  if (!child.pid) return;
  try {
    if (!winNative) { process.kill(-child.pid, signal); return; }
    if (forceKilled.has(child)) return;
    forceKilled.add(child);
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
  } catch { /* already gone */ }
}

export function killChildren(signal = 'SIGTERM') {
  for (const child of live) killTree(child, signal);
}

/**
 * The environment of a child: this process's (already the engine's non-secret
 * allowlist), no colour, no prompt from Git, Git Credential Manager or SSH,
 * and none of the variables that would pick another workspace or answer a
 * trust question.
 */
function childEnv(ws) {
  const env = { ...process.env, NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  for (const key of ['FORCE_COLOR', 'GOJO_WORKSPACE', 'GOJO_TRUST', 'GOJO_DEBUG']) delete env[key];
  return nonInteractiveGitEnv(ws, env);
}

/**
 * Run `gojo <args>` from this install. Each output line goes to onLine (raw;
 * the caller cleans it); with keepStdout, stdout is collected instead (JSON).
 * Resolves {exit, signal, stdout, timedOut, error}; never rejects.
 */
export function runGojo(args, { ws, timeoutMs, onLine = () => {}, keepStdout = false }) {
  return new Promise((resolve) => {
    if (stopping) { resolve({ exit: null, signal: null, stdout: '', timedOut: false, error: 'the console request was stopped' }); return; }
    let child;
    try {
      child = spawn(process.execPath, [GOJO_SCRIPT, ...args], {
        cwd: process.cwd(), env: childEnv(ws), stdio: ['ignore', 'pipe', 'pipe'], detached: !winNative, windowsHide: true });
    } catch (e) {
      resolve({ exit: null, signal: null, stdout: '', timedOut: false, error: e.message });
      return;
    }
    live.add(child);
    let stdout = '';
    let error = null;
    const pump = (stream, collect) => {
      const decoder = new StringDecoder('utf8');
      let pending = '';
      const take = (text) => {
        if (collect) { if (stdout.length < MAX_CHILD_STDOUT) stdout += text; return; }
        pending += text;
        let at;
        while ((at = pending.indexOf('\n')) >= 0) { onLine(pending.slice(0, at)); pending = pending.slice(at + 1); }
        if (pending.length > 64 * 1024) { onLine(pending); pending = ''; }
      };
      stream.on('data', (chunk) => take(decoder.write(chunk)));
      stream.on('end', () => {
        take(decoder.end());
        if (!collect && pending) { onLine(pending); pending = ''; }
      });
    };
    pump(child.stdout, keepStdout);
    pump(child.stderr, false);
    let timedOut = false;
    let hardKill = null;
    let release = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      hardKill = setTimeout(() => {
        killTree(child, 'SIGKILL');
        // A process outside the tree (one that left the group or the job) may
        // still hold the pipes: stop reading so 'close' fires and the request ends.
        release = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, 2000);
        release.unref();
      }, 3000);
      hardKill.unref();
    }, timeoutMs);
    child.on('error', (e) => { error = e.message; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (hardKill) clearTimeout(hardKill); // never signal a process group id that may be reused
      if (release) clearTimeout(release);
      live.delete(child);
      resolve({ exit: code, signal, stdout, timedOut, error });
    });
  });
}

/** A short reason for a child that did not exit 0. */
const childFailure = (label, r, seconds) => (r.timedOut ? `${label} timed out after ${seconds} s and was stopped`
  : r.error ? `${label} could not start: ${r.error}`
    : `${label} exited with ${r.exit ?? r.signal}`);

/**
 * Collects cleaned child lines up to a limit. The `==> workspace:` notice a
 * child prints because it runs with --workspace says nothing in the console.
 */
function lineSink(secrets, limit) {
  const lines = [];
  let truncated = false;
  return {
    lines,
    get truncated() { return truncated; },
    /** force: a step's closing reason is kept even past the limit (one line). */
    add(raw, force = false) {
      const line = cleanLine(raw, secrets);
      if (!line.trim() || line.startsWith('==> workspace:')) return null;
      if (lines.length >= limit + (force ? 1 : 0)) { truncated = true; return null; }
      lines.push(line);
      return line;
    } };
}

// ── doctor ──────────────────────────────────────────────────────────────────
const count = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback);

/** The console's doctor object, allowlisted from `gojo doctor --json` (drops workspace and strict). */
export function doctorObject(raw, secrets, ranAt = new Date()) {
  const rows = Array.isArray(raw?.checks) ? raw.checks : [];
  const checks = rows.slice(0, CHECK_LIMIT).map((row) => ({
    level: LEVELS.has(row?.level) ? row.level : 'warn',
    text: cleanText(row?.text, secrets, { max: 2000 }) }));
  const tally = (level) => rows.filter((row) => row?.level === level).length;
  return {
    ran_at: ranAt.toISOString(),
    ok: raw?.ok === true,
    failures: count(raw?.failures, tally('fail')),
    warnings: count(raw?.warnings, tally('warn')),
    skipped: count(raw?.skipped, tally('skip')),
    checks };
}

/** The JSON document in doctor's stdout (pretty-printed; anything before it is ignored). */
function parseDoctorOutput(text) {
  const s = String(text || '');
  try { return JSON.parse(s); } catch { /* look for the document */ }
  const at = s.search(/^\{/m);
  if (at < 0) return null;
  try { return JSON.parse(s.slice(at)); } catch { return null; }
}

async function runDoctor(entry, secrets, { timeoutMs, onLine }) {
  const r = await runGojo(['doctor', '--json', '--offline', '--workspace', entry.path],
    { ws: entry.path, timeoutMs, onLine, keepStdout: true });
  const raw = r.timedOut ? null : parseDoctorOutput(r.stdout);
  return { r, doctor: raw && typeof raw === 'object' && !Array.isArray(raw) ? doctorObject(raw, secrets) : null };
}

// ── ops ─────────────────────────────────────────────────────────────────────
async function opDoctor(entry, secrets) {
  const sink = lineSink(secrets, NOTE_LIMIT);
  const { r, doctor } = await runDoctor(entry, secrets, { timeoutMs: TIMEOUTS.doctor, onLine: (line) => sink.add(line) });
  if (!doctor) {
    const why = childFailure('gojo doctor', r, TIMEOUTS.doctor / 1000);
    throw new BridgeError('internal', `${why}${sink.lines.length ? `: ${sink.lines.at(-1)}` : ''}`);
  }
  return doctor;
}

async function opClientsSync(entry, secrets) {
  const sink = lineSink(secrets, STEP_LINE_LIMIT);
  const r = await runGojo(['mcp', 'clients', '--workspace', entry.path],
    { ws: entry.path, timeoutMs: TIMEOUTS.clients, onLine: (line) => sink.add(line) });
  if (r.exit !== 0) sink.add(childFailure('gojo mcp clients', r, TIMEOUTS.clients / 1000));
  return { schema: SCHEMA, ok: r.exit === 0, lines: sink.lines };
}

async function opClientSet(entry, request, secrets) {
  const ids = clientIds();
  const { server, client, enabled } = request;
  if (typeof enabled !== 'boolean') throw new BridgeError('bad_request', 'enabled must be true or false');
  if (typeof client !== 'string' || !ids.includes(client)) throw new BridgeError('bad_request', `client must be one of ${ids.join(', ')}`);
  // The catalog check below reads the profile; a Git profile not yet on this
  // machine would be cloned in-process. Refresh (gojo sync) fetches it first.
  if (!profileAvailableOffline(entry.path)) throw new BridgeError('bad_request', 'this workspace\'s Git profile is not on this machine yet; run Refresh (gojo sync) first');
  selectedRoute(entry.path, server);
  const was = clientMatrix(entry.path).servers.get(server)?.enabled?.[client] ?? null;
  const sink = lineSink(secrets, NOTE_LIMIT);
  const verb = enabled ? 'enable' : 'disable';
  const r = await runGojo(['mcp', verb, server, '--client', client, '--workspace', entry.path],
    { ws: entry.path, timeoutMs: TIMEOUTS.toggle, onLine: (line) => sink.add(line) });
  const after = clientMatrix(entry.path).servers.get(server);
  const now = after?.enabled?.[client] ?? null;
  if (r.exit !== 0) {
    const why = childFailure(`gojo mcp ${verb}`, r, TIMEOUTS.toggle / 1000);
    // The intent did not change: report the failure. It did change but the
    // client sync failed: the response below says what is registered.
    if (now !== enabled) throw new BridgeError('internal', `${why}${sink.lines.length ? `: ${sink.lines.at(-1)}` : ''}`);
    sink.add(why);
  }
  return {
    schema: SCHEMA, server, client, enabled: now ?? enabled,
    registered: after?.registered?.[client] ?? null, changed: was !== now,
    notes: sink.lines };
}

/**
 * refresh: NDJSON events, in order:
 *   {"event":"start","steps":["sync","clients","doctor"]}
 *   {"event":"step","name":S,"state":"running"}
 *   {"event":"line","step":S,"text":"..."}           at most 500 per step (+ the failure reason)
 *   {"event":"step","name":S,"state":"ok|failed|skipped","exit":N|null,"truncated":bool}
 *   {"event":"doctor","doctor":{...}}                when doctor produced its document
 *   {"event":"done","ok":bool}
 * A failed sync skips the client sync; doctor always runs and fails its step
 * when it reports a failed check. The process exits 0 once `done` is printed.
 */
async function opRefresh(entry, secrets, emit) {
  const steps = ['sync', 'clients', 'doctor'];
  emit({ event: 'start', steps });
  let failed = false;
  const step = async (name, run) => {
    emit({ event: 'step', name, state: 'running' });
    const sink = lineSink(secrets, STEP_LINE_LIMIT);
    const onLine = (raw, force = false) => { const line = sink.add(raw, force); if (line !== null) emit({ event: 'line', step: name, text: line }); };
    let result;
    try { result = await run(onLine); }
    catch (e) { onLine(`internal error: ${e?.message || e}`, true); result = { ok: false, exit: null }; }
    if (!result.ok) failed = true;
    emit({ event: 'step', name, state: result.ok ? 'ok' : 'failed', exit: result.exit ?? null, truncated: sink.truncated });
    return result.ok;
  };
  const child = (name, args, timeoutMs) => async (onLine) => {
    const r = await runGojo(args, { ws: entry.path, timeoutMs, onLine });
    if (r.exit !== 0) onLine(childFailure(`gojo ${name}`, r, timeoutMs / 1000), true);
    return { ok: r.exit === 0, exit: r.exit };
  };
  const synced = await step('sync', child('sync', ['sync', '--no-plugins', '--no-mcp', '--no-agents', '--workspace', entry.path], TIMEOUTS.sync));
  if (synced) await step('clients', child('mcp clients', ['mcp', 'clients', '--workspace', entry.path], TIMEOUTS.refreshClients));
  else emit({ event: 'step', name: 'clients', state: 'skipped', exit: null, truncated: false });
  let doctor = null;
  await step('doctor', async (onLine) => {
    const out = await runDoctor(entry, secrets, { timeoutMs: TIMEOUTS.refreshDoctor, onLine });
    doctor = out.doctor;
    if (!doctor) { onLine(childFailure('gojo doctor', out.r, TIMEOUTS.refreshDoctor / 1000), true); return { ok: false, exit: out.r.exit }; }
    onLine(`doctor: ${doctor.failures} failure(s), ${doctor.warnings} warning(s), ${doctor.skipped} skipped (offline)`, true);
    return { ok: doctor.ok, exit: out.r.exit };
  });
  if (doctor) emit({ event: 'doctor', doctor });
  emit({ event: 'done', ok: !failed });
}

// ── entry point ─────────────────────────────────────────────────────────────
/** The JSON request on stdin: an object, at most 64 KiB; a terminal or an empty stdin means {}. */
async function readRequest(op) {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  let size = 0;
  await new Promise((resolve, reject) => {
    const stop = (err) => { clearTimeout(timer); process.stdin.removeAllListeners('data'); if (err) { process.stdin.destroy(); reject(err); } else resolve(); };
    const timer = setTimeout(() => stop(new BridgeError('bad_request', 'no request on stdin: write one JSON object, then close stdin')), STDIN_TIMEOUT_MS);
    process.stdin.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) { stop(new BridgeError('bad_request', `request is larger than ${MAX_REQUEST_BYTES} bytes`)); return; }
      chunks.push(chunk);
    });
    process.stdin.once('end', () => stop());
    process.stdin.once('error', () => stop());
  });
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let doc;
  try { doc = JSON.parse(text); } catch { throw new BridgeError('bad_request', 'request is not valid JSON'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new BridgeError('bad_request', 'request must be a JSON object');
  const allowed = REQUEST_KEYS[op] || [];
  const extra = Object.keys(doc).filter((key) => !allowed.includes(key));
  if (extra.length) throw new BridgeError('bad_request', `unexpected request field${extra.length > 1 ? 's' : ''} for ${op}: ${extra.slice(0, 5).map((k) => (validName(k) ? k : '?')).join(', ')}`);
  return doc;
}

function asBridgeError(e) {
  if (e instanceof BridgeError) return e;
  if (e instanceof UserError) return new BridgeError('internal', e.message);
  return new BridgeError('internal', `internal error: ${e?.message || e}`);
}

/**
 * `gojo console api <op>`. stdout carries only what emit() writes: every other
 * stdout write during the op (note(), say() deep in a library) goes to stderr.
 * fail() throws instead of exiting for the whole run (softly() would only
 * cover the synchronous part), and the process ends by returning, so a large
 * document is never cut short by process.exit on a pipe.
 */
export async function runApi(opts) {
  let secrets = null;
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  // Diagnostics (and any stray stdout write) go to stderr, which the engine
  // may log: scrubbed as soon as the secret values are known.
  const diagnostics = (chunk, encoding, callback) => {
    const done = typeof encoding === 'function' ? encoding : callback;
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return stderrWrite(secrets ? scrubText(text, secrets) : text, done);
  };
  process.stdout.write = diagnostics;
  process.stderr.write = diagnostics;
  const emit = (value) => stdoutWrite(`${JSON.stringify(value)}\n`);
  const previousSoft = invocation.softErrors;
  invocation.softErrors = true;
  // In-process Git (a profile or status read) must never prompt either.
  Object.assign(process.env, { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
  // Children live in their own process groups: stop them however this process
  // ends (an EPIPE exit when the engine is gone included; only SIGKILL escapes).
  process.on('exit', () => killChildren('SIGKILL'));
  const onSignal = (signal) => {
    stopping = true;
    killChildren('SIGTERM');
    setTimeout(() => { killChildren('SIGKILL'); process.exit(signal === 'SIGINT' ? 130 : 143); }, 1000).unref();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  try {
    const [, op, ...extra] = opts.positionals;
    if (String(opts.api ?? '') !== API_VERSION) {
      throw new BridgeError('bridge_unavailable', `gojo ${opts.api === undefined ? 'needs --api' : `does not speak console API ${opts.api}`} (it speaks ${API_VERSION}); gojo was upgraded under a running gateway: restart it with gojo mcp restart`);
    }
    if (!OPS.includes(op)) throw new BridgeError('bad_request', `unknown console op (one of ${OPS.join(', ')})`);
    if (extra.length) throw new BridgeError('bad_request', 'unexpected argument after the op');
    if (opts.workspacePath) throw new BridgeError('bad_request', '--workspace is not accepted here; name a registered workspace with --name');
    if (op !== 'overview' && opts.name === undefined) throw new BridgeError('bad_request', `${op} needs --name <workspace>`);
    if (opts.name !== undefined && !validName(opts.name)) throw new BridgeError('bad_request', 'workspace name must be one simple name segment');
    const request = await readRequest(op);
    // Fail closed: no known secrets means nothing can be scrubbed, so nothing is printed.
    try { secrets = secretValues(); }
    catch { throw new BridgeError('internal', 'the local credential store is unreadable, so the console withholds output; gojo doctor names the problem'); }
    if (op === 'overview') { emit(cleanDeep(await overviewDocument(), secrets)); return; }
    const entry = workspaceByName(opts.name);
    useWorkspace(entry);
    Object.assign(process.env, nonInteractiveGitEnv(entry.path, process.env));
    if (op === 'workspace') emit(cleanDeep(await workspaceDocument(entry), secrets));
    else if (op === 'doctor') emit(cleanDeep({ schema: SCHEMA, doctor: await opDoctor(entry, secrets) }, secrets));
    else if (op === 'clients-sync') emit(cleanDeep(await opClientsSync(entry, secrets), secrets));
    else if (op === 'client-set') emit(cleanDeep(await opClientSet(entry, request, secrets), secrets));
    else if (op === 'refresh') await opRefresh(entry, secrets, (event) => emit(cleanDeep(event, secrets)));
  } catch (e) {
    const err = asBridgeError(e);
    emit({ error: { code: err.code, message: cleanText(err.message, secrets || [], { max: 500 }) } });
    process.exitCode = EXIT[err.code] ?? 1;
  } finally {
    invocation.softErrors = previousSoft;
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }
}
