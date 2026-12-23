// `gojo console api <op> --api 1 [--name <workspace>]`: the plumbing the
// gateway's console runs for data and writes. Only the engine calls it, with a
// fixed argv, a scrubbed non-secret environment, a JSON request on stdin and
// the state directory as cwd. It prints exactly one JSON document on stdout
// (NDJSON events for `refresh`); diagnostics go to stderr (scrubbed like
// stdout), which the engine may log but never puts in a response.
//
// Contract (frozen with the engine; see console-decisions.md):
//   ops        overview | workspace | client-set | clients-sync | doctor | refresh | env-set
//   stdin      a JSON object, at most 64 KiB: {} for every op except
//              workspace {"nonce"?}, client-set {"server","client","enabled"} and
//              env-set {"set"?,"clear"?,"nonce"?}; unknown keys are refused
//   stdout     overview, workspace, client-set, clients-sync: the documents of
//              plan section 3.3 (the engine adds its live gateway fields and
//              the cached doctor); doctor: {"schema":1,"doctor":{...}};
//              refresh: NDJSON events (see opRefresh); env-set: see opEnvSet.
//              With a nonce, workspace and env-set add env_digests, which the
//              engine compares and drops (console-env-plan.md, "Restart truth").
//   errors     {"error":{"code","message"}}, exit 2 bad_request|not_found|
//              untrusted_workspace|denied_variable|unknown_variable|invalid_value|
//              trust_surface_change,
//              3 bridge_unavailable (--api mismatch), 1 internal
//
// A credential value is never printed: env-set adds every incoming value to
// the scrub list before anything is written, and its answer carries names,
// booleans and keyed digests only.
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
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { HERE, stateDir, winNative } from '../core/env.mjs';
import { invocation } from '../cli/output.mjs';
import { UserError } from '../errors.mjs';
import { nonInteractiveGitEnv } from '../repo-update.mjs';
import { readSecrets, updateSecrets } from '../core/secrets.mjs';
import { DENIED_CREDENTIAL_NAMES, isDeniedCredentialName, validateCredentialValue } from '../core/credential-names.mjs';
import { catalog } from '../mcp/catalog.mjs';
import { manifestMcps } from '../mcp/selection.mjs';
import {
  BridgeError, NONCE_RE, SCHEMA, VAR_NAME_RE, clientIds, clientMatrix, envDigests, envServers, envStatus, otherOfflineWorkspaces,
  overviewDocument, profileAvailableOffline, selectedRoute, useWorkspace, validName, workspaceByName, workspaceDocument,
} from './state.mjs';
import { cleanDeep, cleanLine, cleanText, scrubText, secretValues } from './scrub.mjs';

export const API_VERSION = '1';
export const OPS = ['overview', 'workspace', 'client-set', 'clients-sync', 'doctor', 'refresh', 'env-set'];
/** At most this many names (set plus clear) in one env-set request; the engine applies the same limit. */
export const MAX_ENV_NAMES = 16;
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

const EXIT = {
  bad_request: 2, not_found: 2, untrusted_workspace: 2, denied_variable: 2, unknown_variable: 2, invalid_value: 2,
  trust_surface_change: 2,
  bridge_unavailable: 3, internal: 1,
};
const LEVELS = new Set(['ok', 'warn', 'fail', 'skip']);
const REQUEST_KEYS = {
  workspace: ['nonce'],
  'client-set': ['server', 'client', 'enabled'],
  'env-set': ['set', 'clear', 'nonce'],
};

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

/** Every string an env-set request offers as a value, valid or not: scrubbed from the first output on. */
function requestSecretValues(op, request) {
  if (op !== 'env-set' || !request.set || typeof request.set !== 'object' || Array.isArray(request.set)) return [];
  return Object.values(request.set).filter((v) => typeof v === 'string');
}

const plural = (list, one, many) => (list.length === 1 ? one : many);

/**
 * 409 trust_surface_change (rulings C9(c), C14): variable and workspace names
 * only, never a value or its length, and honest that the terminal path needs
 * trust reviewed again too. `affected` maps each culprit to the workspaces
 * whose check it changes ({name, target}); the target alone keeps the C9(c)
 * wording.
 */
function trustSurfaceChange(culprits, setNames, settable, selected, affected) {
  const parts = culprits.map((name) => {
    const route = (settable.get(name)?.routes || []).filter((r) => selected.has(r) && validName(r))[0] || '<route>';
    const stores = setNames.includes(name);
    const list = affected.get(name) || [];
    if (list.every((w) => w.target)) {
      return stores
        ? `storing ${name} would change this workspace's trust check, because the value appears in its trusted files; set it in a terminal with gojo add-mcp ${route} and review trust there (gojo trust --show, then gojo trust)`
        : `clearing ${name} would change this workspace's trust check, because its stored value appears in the workspace's trusted files; remove it from the credential store in a terminal and review trust there (gojo trust --show, then gojo trust)`;
    }
    const labels = list.map((w) => `${validName(w.name) ? w.name : 'an unnamed workspace'}${w.target ? ' (this workspace)' : ''}`);
    const where = `${plural(list, 'workspace', 'workspaces')} ${labels.join(', ')}`;
    const files = `${plural(list, 'that workspace\'s', 'their')} trusted files`;
    const review = `review trust in ${plural(list, 'that workspace', 'each of them')} (gojo trust --show, then gojo trust)`;
    return stores
      ? `storing ${name} would change the trust check of ${where}, because the value appears in ${files}; set it in a terminal with gojo add-mcp ${route} and ${review}`
      : `clearing ${name} would change the trust check of ${where}, because its stored value appears in ${files}; remove it from the credential store in a terminal and ${review}`;
  });
  return new BridgeError('trust_surface_change', parts.join('; '));
}

/**
 * The shape of an env-set request; bad_request otherwise. Names that fail the
 * pattern are never echoed (they could be anything), and no message ever
 * carries a value.
 */
function envRequest(request) {
  const { set = {}, clear = [], nonce } = request;
  if (!set || typeof set !== 'object' || Array.isArray(set)) throw new BridgeError('bad_request', 'set must be an object of NAME: value');
  if (!Array.isArray(clear) || !clear.every((n) => typeof n === 'string')) throw new BridgeError('bad_request', 'clear must be a list of names');
  if (nonce !== undefined && (typeof nonce !== 'string' || !NONCE_RE.test(nonce))) throw new BridgeError('bad_request', 'nonce must be 64 hex characters');
  const setNames = Object.keys(set);
  const names = [...setNames, ...clear];
  if (!names.length) throw new BridgeError('bad_request', 'name at least one variable to set or clear');
  if (names.length > MAX_ENV_NAMES) throw new BridgeError('bad_request', `at most ${MAX_ENV_NAMES} variables per request`);
  if (!names.every((n) => VAR_NAME_RE.test(n))) throw new BridgeError('bad_request', 'a variable name must match [A-Za-z_][A-Za-z0-9_]* (at most 128 characters)');
  if (new Set(clear).size !== clear.length) throw new BridgeError('bad_request', 'a name appears twice in clear');
  // C26: checked before the catalog is read, so no name is known yet; fixed text.
  if (setNames.some((n) => clear.includes(n))) throw new BridgeError('bad_request', 'a name in this request is both set and cleared');
  return { set, setNames, clear, names, nonce };
}

/**
 * env-set: store (or remove) MCP server variables in the local credential
 * store (GOJO_SECRETS_FILE, else ~/.gojo.json), which the gateway reads on its
 * next start. In order: request shape (bad_request), workspace trust
 * (untrusted_workspace; checked against the trust record only: never a prompt,
 * never a new record), deny-list (denied_variable), placement of each name in
 * the catalog (unknown_variable: not used, or C9(a)/C12/C13 unsafe_slot,
 * not_selected, bundle_unknown), values (invalid_value). Then, under the
 * store's lock: trust again (C11b); the catalogs read ONCE, the names checked
 * again against exactly those bytes and their trust surface compared with the
 * record (same parse); and the trust surfaces of this and every other
 * registered workspace readable offline with the proposed store
 * (trust_surface_change, C9c and C14). The store is the only thing written.
 * Answer:
 *   {"schema":1,"changed":{"set":[names],"cleared":[names]},
 *    "mcp":{"servers":[{"name","env":[{name,required,stored,used_by,settable,reason}]}]}}
 * `changed` lists the request's names as applied (clearing a name that was not
 * stored is a no-op that is still listed). The caller adds env_digests.
 */
async function opEnvSet(entry, request) {
  const ws = entry.path;
  const { set, setNames, clear, names } = envRequest(request);
  // The catalog and the trust surface read the profile: a Git profile not yet
  // on this machine would be cloned in-process. Refresh (gojo sync) fetches it.
  if (!profileAvailableOffline(ws)) throw new BridgeError('bad_request', 'this workspace\'s Git profile is not on this machine yet; run Refresh (gojo sync) first');
  const { assertWorkspaceStillTrusted, trustContext } = await import('../services/trust-gate.mjs');
  const { TrustError, collectTrustSurface, compareTrust, readTrust } = await import('../trust.mjs');
  // The console never trusts anything: that is a decision made in a terminal.
  // Refresh cannot help (its sync fails closed on the trust gate and records
  // nothing); a terminal gojo sync asks, or accepts a team-branch change on
  // its own for a workspace in source-trust mode. Wording agreed with docs.
  const untrusted = (never) => new BridgeError('untrusted_workspace', never
    ? 'this workspace was never trusted on this machine, so the console does not store its variables. In a terminal, run gojo sync and accept the workspace (or review it with gojo trust --show, then run gojo trust), then try again. Refresh in the console does not fix this.'
    : 'this workspace changed since it was trusted, so the console does not store its variables. In a terminal, run gojo sync and accept the change (or review it with gojo trust --show, then run gojo trust), then try again. Refresh in the console does not fix this.');
  // "Never trusted" is compareTrust's 'untrusted' with no recorded digest (no
  // record for this workspace, or no readable store); 'changed', 'unknown'
  // (surface not resolvable) and the rest read as changed.
  const neverTrusted = (comparison) => comparison?.status === 'untrusted' && !comparison.recordedDigest;
  // Checked against the trust record only: never a prompt, never a new record.
  const checkTrust = () => {
    try {
      assertWorkspaceStillTrusted(ws, {});
    } catch (e) {
      if (!(e instanceof TrustError)) throw e;
      throw untrusted(e.trustCode === 'untrusted' && neverTrusted(e.comparison ?? { status: 'untrusted' }));
    }
  };
  checkTrust();
  const denied = names.filter((n) => isDeniedCredentialName(n));
  if (denied.length) {
    // C26: a request's name is echoed only when it is exactly a deny-list entry
    // (never a case variant, prefix or suffix match), else fixed text.
    const subject = denied.every((n) => DENIED_CREDENTIAL_NAMES.has(n))
      ? `${denied.join(', ')} cannot` : 'a name in this request is on the deny-list and cannot';
    throw new BridgeError('denied_variable', `${subject} be set from the console: gojo run exports every stored value into the commands it starts, so shell, interpreter, Git, SSH, TLS, proxy and gojo settings stay terminal-only (gojo add-mcp)`);
  }
  // Placement (C9(a), C12, C13, C20, C21). One bundle reader for the whole
  // request, so each bundle is inspected once; without it every bundle
  // user_config name would be bundle_unknown.
  const { bundleManifestReader } = await import('../mcp/control.mjs');
  const bundleManifest = bundleManifestReader(ws);
  let cat = catalog(ws);
  let selected = new Set(manifestMcps(ws));
  let status = gateNames(names, cat, selected, bundleManifest);
  checkValues(set, setNames, status);
  // The store's lock is held from here to the write, so the checks below see
  // exactly the store that will be changed; throwing aborts without writing.
  const after = updateSecrets((store) => {
    // Ruling C11(b): trust again, immediately before the write.
    checkTrust();
    // Same parse: the names above came from a separate catalog read, so a
    // catalog swapped for that read and restored before the trust check would
    // let a name through on content the trust record never covered. Read each
    // catalog once, check the names against those bytes, and compare the trust
    // surface of the same bytes with the record.
    const record = readTrust({ stateDir: stateDir() });
    const parsed = sameParse(trustContext(ws, {}));
    cat = parsed.cat;
    selected = new Set(parsed.context.selectedRoutes || []);
    status = gateNames(names, cat, selected, bundleManifest);
    const surfaceOf = (context, proposed) => collectTrustSurface({ ...context, secrets: Object.values(proposed) });
    const current = surfaceOf(parsed.context, store);
    const verdict = compareTrust(current, record);
    if (verdict.status !== 'trusted') throw untrusted(neverTrusted(verdict));
    // Ruling C9(c): the trust surface redacts every stored value (4+ characters),
    // so storing or clearing a value that appears in the workspace's trusted
    // files changes the surface and would lock the workspace out of sync, mcp up
    // and this console. Recompute it with the PROPOSED store (read-only) and
    // refuse unless the workspace would still be trusted.
    // Ruling C14: the store is shared by every workspace, so do the same for
    // every other registered workspace that can be read without the network,
    // trusted or not (a value redacted from a surface not yet reviewed would
    // hide that text from the review): refuse if its surface digest moves.
    // Nothing here prompts, fetches or records.
    const applied = (base, toSet, toClear) => {
      const next = { ...base };
      for (const name of toSet) next[name] = set[name];
      for (const name of toClear) delete next[name];
      return next;
    };
    const watched = [{ name: entry.name, target: true, context: parsed.context, before: current.digest }];
    for (const other of otherOfflineWorkspaces(ws)) {
      try {
        const context = trustContext(other.path, {});
        watched.push({ name: other.name, target: false, context, before: surfaceOf(context, store).digest });
      } catch { /* not resolvable on this machine: skipped */ }
    }
    // The workspaces whose check `proposed` would change, out of `among`.
    const moved = (proposed, among) => among.filter((w) => {
      let surface;
      try { surface = surfaceOf(w.context, proposed); } catch { return true; }
      if (w.target && compareTrust(surface, record).status !== 'trusted') return true;
      return surface.digest !== w.before;
    });
    const hit = moved(applied(store, setNames, clear), watched);
    if (hit.length) {
      // Name the variables that do it on their own, each with the workspaces
      // it moves; all of them, with every workspace hit, if only the
      // combination does.
      const affected = new Map();
      for (const n of names) {
        const alone = moved(setNames.includes(n) ? applied(store, [n], []) : applied(store, [], [n]), hit);
        if (alone.length) affected.set(n, alone);
      }
      if (!affected.size) for (const n of names) affected.set(n, hit);
      throw trustSurfaceChange([...affected.keys()], setNames, status, selected, affected);
    }
    for (const name of setNames) store[name] = set[name];
    for (const name of clear) delete store[name];
    return { ...store };
  });
  return {
    doc: { schema: SCHEMA, changed: { set: [...setNames].sort(), cleared: [...clear].sort() }, mcp: { servers: envServers(cat, after, status) } },
    store: after,
  };
}

/**
 * Rulings C9(a), C12, C13: refuse every name credentialNameStatus does not let
 * the console set, with unknown_variable: not used by the catalog, or used
 * where a value could choose a program, a file, a host or an option
 * (unsafe_slot), only by routes this workspace does not select (not_selected,
 * C8), or by a bundle whose file is not on this machine (bundle_unknown).
 * Each message names the reason and the terminal command; never a value.
 * Returns the status map, which the answer's rows reuse.
 */
function gateNames(names, cat, selected, bundleManifest) {
  const status = envStatus(cat, selected, bundleManifest);
  const unknown = names.filter((n) => !status.has(n));
  if (unknown.length) {
    // C26: a name the catalog does not use is the client's own string: never echoed.
    throw new BridgeError('unknown_variable', 'a name in this request is not used by any MCP server of this workspace\'s catalog');
  }
  const refused = names.filter((n) => status.get(n).settable !== true);
  if (!refused.length) return status;
  throw new BridgeError('unknown_variable', refused.map((n) => {
    const { reason } = status.get(n);
    const routes = (status.get(n).routes || []).filter(validName);
    const picked = routes.filter((r) => selected.has(r));
    const route = picked[0] || routes[0] || '<route>';
    if (reason === 'not_selected') {
      return `${n} is used only by ${plural(routes, 'a route', 'routes')} this workspace does not select (${routes.join(', ')}); run gojo add-mcp ${route} in a terminal`;
    }
    if (reason === 'bundle_unknown') {
      const bundle = picked.find((r) => cat[r] && typeof cat[r].user_config === 'object') || route;
      return `${n} is passed to the ${bundle} bundle, and the ${bundle} bundle file is not on this machine; run gojo mcp bundle sync in a terminal, then reload (or gojo add-mcp ${bundle})`;
    }
    // unsafe_slot, and anything the helper adds later: fail closed with the strictest wording.
    return `${n} is used where a value could choose a program, a file, a host or an option (${routes.join(', ')}); set it in a terminal with gojo add-mcp ${route}`;
  }).join('; '));
}

/**
 * invalid_value for the first value cli's validator refuses (C9(d), C11(a)).
 * Runs after gateNames, so every name is a catalog variable name; C26: a name
 * `status` does not hold is still never echoed.
 */
function checkValues(set, setNames, status) {
  for (const name of setNames) {
    const value = set[name];
    let reason = validateCredentialValue(value);
    if (reason === null || reason === undefined) continue;
    reason = String(reason);
    // Backstop: the helper's reasons never quote a value; a short value (not
    // scrubbed below 4 characters) must not slip out through one either.
    if (typeof value === 'string' && value && reason.includes(value)) reason = 'not an allowed value';
    throw new BridgeError('invalid_value', `${status.has(name) ? name : 'a value in this request'}: ${reason}`);
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The trust context with every catalog read once: each source's parsed
 * document goes into the context (collectTrustSurface takes spec.doc instead
 * of reading the file again), and the same documents give the catalog the
 * names are checked against, merged as resolveCatalog merges them (a later
 * source wins a plain name; an outranked route keeps its alias). Servers are
 * taken from a document the way the trust surface takes them.
 */
function sameParse(context) {
  const specs = (Array.isArray(context.catalogs) ? context.catalogs : []).map((spec) => {
    let text;
    try { text = fs.readFileSync(spec.file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { ...spec, doc: {} };
      throw new BridgeError('internal', 'an MCP catalog of this workspace cannot be read; gojo doctor names it');
    }
    let doc;
    try { doc = JSON.parse(text); } catch { throw new BridgeError('bad_request', 'an MCP catalog of this workspace is not valid JSON; gojo doctor names it'); }
    if (!isPlainObject(doc)) throw new BridgeError('bad_request', 'an MCP catalog of this workspace is not a JSON object; gojo doctor names it');
    return { ...spec, doc };
  });
  const cat = {};
  for (const spec of specs) {
    const servers = isPlainObject(spec.doc.servers) ? spec.doc.servers
      : Object.fromEntries(Object.entries(spec.doc).filter(([k]) => k !== 'hooks'));
    const aliases = isPlainObject(spec.aliases) ? spec.aliases : {};
    for (const [name, def] of Object.entries(servers)) cat[Object.hasOwn(aliases, name) && aliases[name] ? aliases[name] : name] = def;
  }
  return { context: { ...context, catalogs: specs }, cat };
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
  // C26: the client's own keys are never echoed; name the accepted ones instead.
  if (extra.length) throw new BridgeError('bad_request', `unexpected request field for ${op} (accepted: ${allowed.length ? allowed.join(', ') : 'none'})`);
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
      // C26: the requested version is not echoed either.
      throw new BridgeError('bridge_unavailable', `gojo ${opts.api === undefined ? 'needs --api' : 'does not speak the requested console API'} (it speaks ${API_VERSION}); gojo was upgraded under a running gateway: restart it with gojo mcp restart`);
    }
    if (!OPS.includes(op)) throw new BridgeError('bad_request', `unknown console op (one of ${OPS.join(', ')})`);
    if (extra.length) throw new BridgeError('bad_request', 'unexpected argument after the op');
    if (opts.workspacePath) throw new BridgeError('bad_request', '--workspace is not accepted here; name a registered workspace with --name');
    if (op !== 'overview' && opts.name === undefined) throw new BridgeError('bad_request', `${op} needs --name <workspace>`);
    if (opts.name !== undefined && !validName(opts.name)) throw new BridgeError('bad_request', 'workspace name must be one simple name segment');
    const request = await readRequest(op);
    if (request.nonce !== undefined && (typeof request.nonce !== 'string' || !NONCE_RE.test(request.nonce))) {
      throw new BridgeError('bad_request', 'nonce must be 64 hex characters');
    }
    // Values a write is about to store are scrubbed before anything else can
    // print: from here on every stdout document, error and stderr line.
    const incoming = requestSecretValues(op, request);
    secrets = secretValues({ secrets: {}, token: null, extra: incoming });
    // Fail closed: no known secrets means nothing can be scrubbed, so nothing is printed.
    let store;
    try { store = readSecrets(); secrets = secretValues({ secrets: store, extra: incoming }); }
    catch { throw new BridgeError('internal', 'the local credential store is unreadable, so the console withholds output; gojo doctor names the problem'); }
    if (op === 'overview') { emit(cleanDeep(await overviewDocument(), secrets)); return; }
    const entry = workspaceByName(opts.name);
    useWorkspace(entry);
    Object.assign(process.env, nonInteractiveGitEnv(entry.path, process.env));
    // Digests are computed from the uncleaned rows and attached after cleaning:
    // a keyed hash reveals no value, and scrubbing could cut into one.
    const withDigests = (raw, snapshot) => {
      const doc = cleanDeep(raw, secrets);
      if (request.nonce !== undefined) doc.env_digests = envDigests(raw.mcp?.servers, snapshot, request.nonce);
      return doc;
    };
    if (op === 'workspace') emit(withDigests(await workspaceDocument(entry, { store }), store));
    else if (op === 'env-set') { const out = await opEnvSet(entry, request); emit(withDigests(out.doc, out.store)); }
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
