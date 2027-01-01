#!/usr/bin/env node
// Local preview of the console without a gateway: serves the built bundle from
// mcp/console/ and answers the console API from ui/test/fixtures/*.json, with the
// gateway's CSP, Host, Origin and CSRF rules so client mistakes show up here first.
// Node standard library only; binds 127.0.0.1 on an ephemeral port by default.
//
//   node ui/build.mjs && node ui/dev-server.mjs [--port N] [--signed-out] [--latency MS] [--no-env-write]
//
// Toggles, client sync, doctor and refresh jobs change in-memory copies of the
// fixtures (refresh of workspace "shop" fails, like an untrusted workspace). Variables
// (POST .../env) change only the in-memory env rows: no value is kept or logged.
// Sign-in works like the gateway's: GET /_console/login (any code) mints a fresh write
// token and answers a script-free page whose meta refresh lands on /#csrf=<token>; GET
// /session never returns it, so a tab opened at / directly is read-only. POST
// /_console/api/v1/logout signs out and drops the token.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.join(path.dirname(UI), 'mcp', 'console');
const FIXTURES = path.join(UI, 'test', 'fixtures');
const API = '/_console/api/v1';
const CLIENT_IDS = ['claude-code', 'cursor', 'claude-desktop', 'codex'];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const args = process.argv.slice(2);
const opt = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const port = Number(opt('--port') ?? 0);
const latency = Number(opt('--latency') ?? 0);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be 0..65535');
if (port === 3100) throw new Error('port 3100 belongs to the real gojo gateway; pick another or omit --port');

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
const session = fixture('session');
if (args.includes('--no-env-write')) session.features.env_write = false;
// a small stand-in for the gateway's deny-list (src/core/credential-names.mjs is the real one)
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ENV_DENY = /^(PATH|HOME|USER|SHELL|NODE_OPTIONS|PYTHONPATH|(LD|DYLD|GIT|SSH|GOJO|CLAUDE|CODEX|ANTHROPIC|XDG|LC)_.*)$/;
const mintCsrf = () => crypto.randomBytes(16).toString('base64url');
const state = {
  signedOut: args.includes('--signed-out'),
  csrf: null,
  overview: fixture('overview'),
  catalog: fixture('catalog'),
  workspaces: Object.fromEntries(fs.readdirSync(FIXTURES)
    .filter((f) => /^workspace-.+\.json$/.test(f))
    .map((f) => { const doc = JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8')); return [doc.workspace.name, doc]; })),
  jobs: new Map(),
};

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
// like the gateway: the Docs view's workers may request nothing, a docs file is sandboxed
const WORKER_CSP = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const DOCS_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8' };

function send(res, status, body, headers = {}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : `${JSON.stringify(body)}\n`);
  const type = Buffer.isBuffer(body) || typeof body === 'string' ? {} : { 'Content-Type': 'application/json; charset=utf-8' };
  res.writeHead(status, { ...SECURITY_HEADERS, ...type, ...headers, 'Content-Length': data.length });
  res.end(data);
}
const error = (res, status, code, message) => send(res, status, { error: { code, message } });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) { reject(Object.assign(new Error('body too large'), { code: 'too_large' })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function shell(res) {
  const file = path.join(BUNDLE, 'index.html');
  if (!fs.existsSync(file)) return send(res, 503, 'mcp/console/index.html is missing: run node ui/build.mjs\n', { 'Content-Type': 'text/plain; charset=utf-8' });
  return send(res, 200, fs.readFileSync(file), { 'Content-Type': TYPES['.html'] });
}

function asset(res, name) {
  const dir = path.join(BUNDLE, 'assets');
  // exact-name lookup in the directory listing: no path is ever built from the request
  const match = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => f === name) : undefined;
  if (!match) return error(res, 404, 'not_found', 'no such asset');
  return send(res, 200, fs.readFileSync(path.join(dir, match)), {
    'Content-Type': TYPES[path.extname(match)] || 'application/octet-stream',
    'Cache-Control': 'public, max-age=31536000, immutable',
    ...(/^(?:markdown|mermaid)-[A-Za-z0-9]+\.js$/.test(match) ? { 'Content-Security-Policy': WORKER_CSP } : {}),
  });
}

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

function jobView(job) {
  const elapsed = Date.now() - job.created;
  let doc;
  if (elapsed < 700) {
    doc = fixture('job-running');
    doc.job.state = 'queued';
    doc.job.steps = doc.job.steps.map((s) => ({ ...s, state: 'pending', exit: null, lines: [] }));
  } else if (elapsed < 3000) {
    doc = fixture('job-running');
  } else {
    doc = fixture(job.fail ? 'job-failed' : 'job-succeeded');
    if (!job.finished) {
      job.finished = true;
      if (doc.job.doctor && state.workspaces[job.workspace]) state.workspaces[job.workspace].doctor = doc.job.doctor;
    }
  }
  doc.job.id = job.id;
  doc.job.workspace = job.workspace;
  return doc;
}

/** The Docs view: workspace shop from the fixtures; every text is the same sample page. */
function docs(res, parts) {
  if (!parts.length) return send(res, 200, fixture('docs'));
  const tree = fixture('docs-shop');
  if (parts[0] === 'platform') return send(res, 200, { ...tree, workspace: { name: 'platform' }, context: { path: 'context', files: [] }, wiki: { path: 'wiki', files: [] }, drafts: [] });
  if (parts[0] !== 'shop') return error(res, 404, 'not_found', 'no workspace with docs has that name');
  if (parts.length === 1) return send(res, 200, tree);
  const headers = (type) => ({ 'Content-Type': type, 'Content-Security-Policy': DOCS_CSP });
  const [files, rest] = parts[1] === 'draft'
    ? [(tree.drafts.find((d) => d.session === parts[2]) || { files: [] }).files, parts.slice(3)]
    : [['context', 'wiki'].includes(parts[1]) ? tree[parts[1]].files : [], parts.slice(2)];
  const file = files.find((f) => f.path === rest.join('/'));
  if (!file) return error(res, 404, 'not_found', 'no such document');
  if (file.path.endsWith('/too-much.svg')) return error(res, 422, 'not_drawn', 'its references add more than 10,000 shapes');
  if (file.path.endsWith('.svg')) return send(res, 200, '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="teal"/></svg>', headers('image/svg+xml'));
  if (file.path.endsWith('.mmd')) return send(res, 200, 'flowchart LR\n  a --> b\n', headers('text/plain; charset=utf-8'));
  return send(res, 200, fs.readFileSync(path.join(FIXTURES, 'docs-page.md'), 'utf8'), headers('text/plain; charset=utf-8'));
}

async function api(req, res, route, host) {
  if (state.signedOut) return error(res, 401, 'unauthorized', 'no valid console session; run gojo console open');
  let parts;
  try { parts = route.split('/').filter(Boolean).map((p) => decodeURIComponent(p)); } catch {
    return error(res, 400, 'bad_request', 'bad path encoding');
  }
  if (req.method === 'GET') {
    if (route === '/session') return send(res, 200, session);
    if (route === '/overview') return send(res, 200, state.overview);
    if (parts[0] === 'docs') return docs(res, parts.slice(1));
    if (parts[0] === 'workspaces' && parts.length === 2) {
      const ws = state.workspaces[parts[1]];
      return ws ? send(res, 200, ws) : error(res, 404, 'not_found', `no workspace named ${parts[1]}`);
    }
    if (parts[0] === 'jobs' && parts.length === 2) {
      const job = state.jobs.get(parts[1]);
      return job ? send(res, 200, jobView(job)) : error(res, 404, 'not_found', 'no such job');
    }
    return error(res, 404, 'not_found', 'no such endpoint');
  }
  if (req.method !== 'POST') return error(res, 404, 'not_found', 'no such endpoint');

  // the same write rules as the gateway
  if (!/^application\/json(\s*;|$)/i.test(req.headers['content-type'] || '')) return error(res, 403, 'csrf', 'Content-Type must be application/json');
  if (req.headers['x-requested-with'] !== 'gojo-console') return error(res, 403, 'csrf', 'missing X-Requested-With: gojo-console');
  if (!state.csrf || req.headers['x-gojo-csrf'] !== state.csrf) return error(res, 403, 'csrf', 'missing or wrong X-Gojo-CSRF');
  if (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`) return error(res, 403, 'forbidden_origin', 'foreign Origin');
  let body;
  try { body = JSON.parse((await readBody(req)) || 'null'); } catch (e) {
    return e.code === 'too_large' ? error(res, 413, 'too_large', 'body over 64 KiB') : error(res, 400, 'bad_request', 'body is not JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return error(res, 400, 'bad_request', 'body must be a JSON object');

  if (route === '/logout') { state.signedOut = true; state.csrf = null; return send(res, 200, fixture('logout')); }
  if (parts[0] !== 'workspaces' || parts.length < 3) return error(res, 404, 'not_found', 'no such endpoint');
  const ws = state.workspaces[parts[1]];
  if (!ws) return error(res, 404, 'not_found', `no workspace named ${parts[1]}`);
  const action = parts.slice(2).join('/');

  if (action === 'env') return envSet(res, ws, body);

  if (action === 'doctor') {
    const doc = fixture('doctor');
    doc.doctor.ran_at = now();
    ws.doctor = doc.doctor;
    return send(res, 200, doc);
  }
  if (action === 'mcp/clients/sync') {
    for (const s of ws.mcp.servers) if (s.needed) s.registered = { ...s.enabled };
    return send(res, 200, fixture('clients-sync'));
  }
  if (action === 'refresh') {
    const running = [...state.jobs.values()].find((j) => j.workspace === ws.workspace.name && !j.finished);
    if (running && Date.now() - running.created < 3000) return error(res, 409, 'busy', 'a refresh is already running for this workspace');
    const id = `j_${crypto.randomBytes(4).toString('hex')}`;
    state.jobs.set(id, { id, workspace: ws.workspace.name, created: Date.now(), fail: ws.workspace.name === 'shop', finished: false });
    return send(res, 202, { schema: 1, job: { id, workspace: ws.workspace.name, state: 'queued' } });
  }
  if (parts.length === 6 && parts[2] === 'mcp' && parts[4] === 'clients') {
    const [server, client] = [parts[3], parts[5]];
    if (!NAME.test(server) || !CLIENT_IDS.includes(client)) return error(res, 400, 'bad_request', 'bad server or client');
    if (typeof body.enabled !== 'boolean') return error(res, 400, 'bad_request', 'enabled must be a boolean');
    const row = ws.mcp.servers.find((s) => s.name === server && s.needed);
    if (!row) return error(res, 400, 'bad_request', `${server} is not a selected route of ${ws.workspace.name}`);
    const changed = row.enabled[client] !== body.enabled;
    row.enabled = { ...row.enabled, [client]: body.enabled };
    const sample = fixture('client-set');
    const keepHandMade = !body.enabled && server === sample.server && client === sample.client;
    row.registered = { ...row.registered, [client]: body.enabled };
    if (state.catalog.workspace && state.catalog.workspace.name === ws.workspace.name) {
      const entry = state.catalog.servers.find((s) => s.name === server);
      if (entry && entry.clients) entry.clients = { ...entry.clients, [client]: body.enabled };
    }
    return send(res, 200, {
      schema: 1, server, client, enabled: body.enabled, registered: row.registered[client], changed,
      notes: keepHandMade ? sample.notes : [],
    });
  }
  return error(res, 404, 'not_found', 'no such endpoint');
}

function envSet(res, ws, body) {
  if (!session.features.env_write) return error(res, 403, 'forbidden', 'this gateway cannot store variables from the console');
  if (Object.keys(body).some((k) => k !== 'set' && k !== 'clear')) return error(res, 400, 'bad_request', 'the body is {"set": {...}, "clear": [...]}');
  const set = body.set === undefined ? {} : body.set;
  const clear = body.clear === undefined ? [] : body.clear;
  if (!set || typeof set !== 'object' || Array.isArray(set) || !Array.isArray(clear)) return error(res, 400, 'bad_request', 'set must be an object and clear a list');
  const names = [...Object.keys(set), ...clear];
  if (names.length < 1 || names.length > 16) return error(res, 400, 'bad_request', 'name 1 to 16 variables');
  if (clear.some((n) => typeof n !== 'string') || new Set(names).size !== names.length) return error(res, 400, 'bad_request', 'a name may appear once');
  if (ws.workspace.name === 'shop') return error(res, 403, 'untrusted_workspace', 'workspace shop is not trusted on this machine; run gojo sync in it first');
  const running = [...state.jobs.values()].find((j) => j.workspace === ws.workspace.name && !j.finished && Date.now() - j.created < 3000);
  if (running) return error(res, 409, 'busy', 'another change is running for this workspace');
  const rows = ws.mcp.servers.flatMap((s) => s.env || []);
  for (const n of names) {
    if (!ENV_NAME.test(n) || ENV_DENY.test(n)) return error(res, 400, 'denied_variable', `${String(n).slice(0, 128)} cannot be set from the console`);
    if (!rows.some((r) => r.name === n)) return error(res, 400, 'unknown_variable', `no server of ${ws.workspace.name} uses ${n}`);
    // C8: only names a selected route uses
    if (!rows.some((r) => r.name === n && r.settable === true)) {
      const route = ws.mcp.servers.find((s) => (s.env || []).some((r) => r.name === n));
      return error(res, 400, 'unknown_variable', `${n} is used only by ${route.name}, which is not selected in ${ws.workspace.name}; run gojo add-mcp ${route.name} in a terminal`);
    }
  }
  for (const n of Object.keys(set)) {
    const v = set[n];
    // C9(d), C11(a): no control character (tab included), DEL, C1, U+2028/9, unpaired surrogate or "${"
    if (typeof v !== 'string' || v.length < 1 || [...v].length > 8192 || !v.trim() || v.includes('${')
      || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v) || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(v)) {
      return error(res, 400, 'invalid_value', `the value of ${n} is not allowed (1 to 8192 characters, no control characters, no "\${")`);
    }
  }
  const served = state.catalog.workspace && state.catalog.workspace.name === ws.workspace.name;
  for (const r of rows) {
    if (Object.prototype.hasOwnProperty.call(set, r.name)) { r.stored = true; r.restart_needed = served ? true : null; }
    if (clear.includes(r.name)) { r.stored = false; r.restart_needed = served ? false : null; }
  }
  ws.mcp.restart_needed = served ? rows.some((r) => r.restart_needed === true) : null;
  return send(res, 200, {
    schema: 1,
    changed: { set: Object.keys(set), cleared: clear },
    mcp: { servers: ws.mcp.servers.map((s) => ({ name: s.name, env: s.env || [] })), restart_needed: ws.mcp.restart_needed },
    restart_command: 'gojo mcp restart',
  });
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  res.on('finish', () => console.log(`${req.method} ${req.url.replace(/code=[^&]*/, 'code=<redacted>')} ${res.statusCode} ${Date.now() - started}ms`));
  try {
    const actual = server.address().port;
    const host = req.headers.host || '';
    if (host !== `127.0.0.1:${actual}` && host !== `localhost:${actual}`) return error(res, 403, 'forbidden_origin', 'bad Host');
    if (latency > 0) await new Promise((r) => setTimeout(r, latency));
    const url = new URL(req.url, `http://${host}`);
    const p = url.pathname;
    const wantsHtml = /text\/html/.test(req.headers.accept || '');
    if (req.method === 'GET' && (p === '/' || p === '/mcp' || p === '/mcp/')) {
      if (wantsHtml) return shell(res);
      if (state.signedOut) return error(res, 401, 'unauthorized', 'no valid console session');
      return p === '/' ? send(res, 200, { status: 'ok', dev: true, console: '/' }) : send(res, 200, state.catalog);
    }
    if (req.method === 'GET' && p.startsWith('/_console/assets/')) return asset(res, p.slice('/_console/assets/'.length));
    if (req.method === 'GET' && p === '/_console/login') {
      // like a new gateway session: the previous tab's token stops working
      state.signedOut = false;
      state.csrf = mintCsrf();
      const page = '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">'
        + `<meta http-equiv="refresh" content="0;url=/#csrf=${state.csrf}"><title>gojo console</title></head>`
        + '<body><p>Signing in to the gojo console\u2026</p></body></html>\n';
      return send(res, 200, page, { 'Content-Type': TYPES['.html'] });
    }
    if (p.startsWith(`${API}/`)) return await api(req, res, p.slice(API.length), host);
    return error(res, 404, 'not_found', 'no such path');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) error(res, 500, 'internal', 'dev server error');
  }
});

server.listen(port, '127.0.0.1', () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log(`gojo console dev server: ${base}/_console/login?code=dev  (signs in with a write token; ${base}/ alone is read-only; fixtures from ui/test/fixtures, Ctrl-C to stop)`);
});
