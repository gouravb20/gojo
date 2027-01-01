// Bundled by ui/test/run.mjs. Each test is synchronous or returns a promise.
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import { ApiError, createClient, doctorFrom } from '../src/api.js';
import { addMcpCommand, inWorkspace, selectCommands, shellQuote } from '../src/commands.js';
import { transientError } from '../src/hooks.js';
import { href, parseRoute } from '../src/router.js';
import { applyToCatalog, applyToWorkspace, CLIENTS, toggleChange } from '../src/matrix.jsx';
import { ReadOnlyBanner, Shell, SignedOut } from '../src/app.jsx';
import { chosenDocument, documents, findDocument, resolveLink } from '../src/doc-paths.js';
import { decodeEntities, DiagramView, Picture } from '../src/markdown.jsx';
import { applyEnvAnswer, envState, isServedWorkspace, isSettable, lockedReason, lockHint, missingSettable, readOnlyReason, saveValue, sharedNote, unknownOutcome, valueProblem, VariablesView } from '../src/env.jsx';
import { CSRF_KEY, forgetCsrf, takeCsrf } from '../src/csrf.js';
import { ErrorNote } from '../src/ui.jsx';
import { DocsTree, DocsView, DocumentBody, NoDocument, VersionNote } from '../src/pages/docs.jsx';
import { McpView } from '../src/pages/mcp.jsx';
import { OverviewView, sameOriginPath } from '../src/pages/overview.jsx';
import { ProfilesView } from '../src/pages/profiles.jsx';
import { JobView, WorkspaceView } from '../src/pages/workspace.jsx';
import { askWorker } from '../src/workers.js';
import { lex } from '../src/workers/markdown.js';
import { draw } from '../src/workers/mermaid.js';

import catalog from './fixtures/catalog.json';
import clientSet from './fixtures/client-set.json';
import clientsSync from './fixtures/clients-sync.json';
import docsList from './fixtures/docs.json';
import docsPage from './fixtures/docs-page.md';
import docsShop from './fixtures/docs-shop.json';
import doctor from './fixtures/doctor.json';
import envSet from './fixtures/env-set.json';
import errorBusy from './fixtures/error-busy.json';
import errorUnauthorized from './fixtures/error-unauthorized.json';
import jobFailed from './fixtures/job-failed.json';
import jobRunning from './fixtures/job-running.json';
import jobSucceeded from './fixtures/job-succeeded.json';
import logout from './fixtures/logout.json';
import overview from './fixtures/overview.json';
import refresh from './fixtures/refresh.json';
import session from './fixtures/session.json';
import wsGojo from './fixtures/workspace-gojo.json';
import wsShop from './fixtures/workspace-shop.json';

export const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const html = (element) => renderToStaticMarkup(element);
const count = (text, needle) => text.split(needle).length - 1;
const clone = (value) => JSON.parse(JSON.stringify(value));

// ---- fixtures follow the frozen API contract (plan section 3) --------------------
const CLIENT_IDS = ['claude-code', 'cursor', 'claude-desktop', 'codex'];
function keys(obj, expected, where) {
  assert.ok(obj && typeof obj === 'object' && !Array.isArray(obj), `${where}: object expected`);
  assert.deepEqual(Object.keys(obj).sort(), [...expected].sort(), `${where}: fields`);
}
function clientMap(obj, where) {
  keys(obj, CLIENT_IDS, where);
  for (const id of CLIENT_IDS) assert.equal(typeof obj[id], 'boolean', `${where}.${id}`);
}
function checkDoctor(d, where) {
  keys(d, ['ran_at', 'ok', 'failures', 'warnings', 'skipped', 'checks'], where);
  for (const [i, c] of d.checks.entries()) {
    keys(c, ['level', 'text'], `${where}.checks[${i}]`);
    assert.ok(['ok', 'warn', 'fail', 'skip'].includes(c.level), `${where}.checks[${i}].level`);
  }
}
function checkEnvRow(r, where, served) {
  keys(r, ['name', 'required', 'stored', 'used_by', 'settable', 'reason', 'present', 'restart_needed'], where);
  assert.match(r.name, /^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
  assert.equal(typeof r.required, 'boolean');
  assert.equal(typeof r.stored, 'boolean');
  assert.equal(typeof r.settable, 'boolean', `${where}.settable (contract C8)`);
  // C9(a)/C13: a reason only on a terminal-only row, and only one of three
  assert.ok(r.settable ? r.reason === null : ['not_selected', 'unsafe_slot', 'bundle_unknown'].includes(r.reason), `${where}.reason`);
  assert.ok(Array.isArray(r.used_by) && r.used_by.every((u) => typeof u === 'string'));
  // the engine fills present/restart_needed only for routes it serves (contract C1); never for another workspace
  for (const k of ['present', 'restart_needed']) assert.ok(served ? typeof r[k] === 'boolean' || r[k] === null : r[k] === null, `${where}.${k}`);
  assert.equal(r.present === null, r.restart_needed === null, `${where}: present and restart_needed are null together`);
}
function checkJob(doc, where) {
  keys(doc, ['schema', 'job'], where);
  assert.equal(doc.schema, 1);
  const j = doc.job;
  keys(j, ['id', 'workspace', 'kind', 'state', 'started_at', 'finished_at', 'steps', 'doctor'], `${where}.job`);
  assert.match(j.id, /^j_[0-9a-f]{8}$/);
  assert.ok(['queued', 'running', 'succeeded', 'failed'].includes(j.state));
  assert.deepEqual(j.steps.map((s) => s.name), ['sync', 'clients', 'doctor']);
  for (const s of j.steps) {
    keys(s, ['name', 'state', 'exit', 'lines', 'truncated'], `${where}.step ${s.name}`);
    assert.ok(['pending', 'running', 'ok', 'failed', 'skipped'].includes(s.state));
  }
  if (j.doctor !== null) checkDoctor(j.doctor, `${where}.job.doctor`);
}

test('fixture session.json matches GET /session (no csrf: S3)', () => {
  keys(session, ['schema', 'expires_at', 'gateway', 'features'], 'session');
  keys(session.gateway, ['version', 'port', 'auth_required', 'engine_sha256'], 'session.gateway');
  keys(session.features, ['console', 'artifacts', 'docs', 'bridge', 'console_login_bounce', 'env_write'], 'session.features');
  assert.ok(!JSON.stringify(session).toLowerCase().includes('csrf'), 'the cookie alone never yields the write token');
});

test('fixture overview.json matches GET /overview', () => {
  keys(overview, ['schema', 'gateway', 'artifacts', 'workspaces', 'profiles'], 'overview');
  keys(overview.gateway, ['running', 'pid', 'started_at', 'port', 'fingerprint', 'auth_required', 'mcp_routes', 'unavailable', 'legacy_aliases', 'profile'], 'overview.gateway');
  keys(overview.artifacts, ['mounted', 'url', 'enabled_pref', 'folder'], 'overview.artifacts');
  for (const w of overview.workspaces) keys(w, ['name', 'path', 'team', 'default', 'serving', 'profile', 'valid', 'artifacts', 'artifacts_url'], `workspace ${w.name}`);
  // 0.39: profiles[].serving is present only while a profile is served (gateway.profile is a string)
  for (const p of overview.profiles) keys(p, ['name', 'kind', 'dir', 'used_by', 'serving'], `profile ${p.name}`);
  assert.equal(overview.workspaces.filter((w) => w.default).length, 1);
  assert.deepEqual(overview.profiles.filter((p) => p.serving).map((p) => p.name), [overview.gateway.profile]);
});

test('fixtures workspace-*.json match GET /workspaces/<name>', () => {
  for (const ws of [wsGojo, wsShop]) {
    const where = `workspace ${ws.workspace.name}`;
    keys(ws, ['schema', 'workspace', 'setup', 'lock', 'repositories', 'tasks', 'mcp', 'doctor'], where);
    keys(ws.workspace, ['name', 'path', 'team', 'branch', 'profile'], `${where}.workspace`);
    keys(ws.setup, ['complete'], `${where}.setup`);
    keys(ws.lock, ['present', 'ok', 'problems'], `${where}.lock`);
    for (const r of ws.repositories) keys(r, ['ref', 'cloned', 'dirty', 'drift'], `${where} repo ${r.ref}`);
    keys(ws.tasks, ['active'], `${where}.tasks`);
    keys(ws.mcp, ['servers', 'unknown', 'restart_needed'], `${where}.mcp`);
    for (const s of ws.mcp.servers) {
      keys(s, ['name', 'kind', 'needed', 'configured', 'missing', 'unavailable', 'enabled', 'registered', 'env'], `${where} server ${s.name}`);
      clientMap(s.enabled, `${s.name}.enabled`);
      clientMap(s.registered, `${s.name}.registered`);
      for (const r of s.env) checkEnvRow(r, `${where} ${s.name}.env ${r.name}`, isServedWorkspace(ws));
    }
    if (ws.doctor !== null) checkDoctor(ws.doctor, `${where}.doctor`);
  }
});

test('fixture catalog.json matches GET /mcp', () => {
  keys(catalog, ['schema', 'gateway', 'workspace', 'clients', 'servers', 'warnings'], 'catalog');
  keys(catalog.gateway, ['base', 'endpoint_template', 'profile', 'auth_required', 'fingerprint', 'engine_sha256'], 'catalog.gateway');
  keys(catalog.workspace, ['name'], 'catalog.workspace');
  assert.deepEqual(catalog.clients, CLIENTS);
  // 0.39: url and endpoint_template are /profile/<p>/mcp/<name> while a profile is served; mcp_url is always /mcp/<name>
  assert.equal(catalog.gateway.endpoint_template, `${catalog.gateway.base}/profile/${catalog.gateway.profile}/mcp/<name>`);
  for (const s of catalog.servers) {
    keys(s, ['name', 'url', 'mcp_url', 'legacy_url', 'kind', 'served', 'unavailable', 'selected', 'configured', 'required_env', 'tools', 'bundle', 'clients'], `server ${s.name}`);
    assert.equal(s.url, `${catalog.gateway.base}/profile/${catalog.gateway.profile}/mcp/${s.name}`);
    assert.equal(s.mcp_url, `${catalog.gateway.base}/mcp/${s.name}`);
    keys(s.tools, ['count', 'restricted'], `${s.name}.tools`);
    if (s.bundle !== null) keys(s.bundle, ['name', 'version', 'type'], `${s.name}.bundle`);
    clientMap(s.clients, `${s.name}.clients`);
  }
  assert.equal(catalog.servers.find((s) => s.name === 'artifacts').legacy_url, null, 'reserved name has no legacy alias');
  assert.deepEqual(catalog.servers.map((s) => s.name), catalog.servers.map((s) => s.name).sort());
});

test('fixtures for writes and jobs match section 3', () => {
  keys(clientSet, ['schema', 'server', 'client', 'enabled', 'registered', 'changed', 'notes'], 'client-set');
  keys(clientsSync, ['schema', 'ok', 'lines'], 'clients-sync');
  keys(refresh, ['schema', 'job'], 'refresh');
  keys(refresh.job, ['id', 'workspace', 'state'], 'refresh.job');
  checkJob(jobRunning, 'job-running');
  checkJob(jobSucceeded, 'job-succeeded');
  checkJob(jobFailed, 'job-failed');
  keys(doctor, ['schema', 'doctor'], 'doctor');
  checkDoctor(doctor.doctor, 'doctor.doctor');
  keys(logout, ['ok'], 'logout');
  for (const e of [errorBusy, errorUnauthorized]) keys(e.error, ['code', 'message'], 'error');
  keys(envSet, ['schema', 'changed', 'mcp', 'restart_command'], 'env-set');
  keys(envSet.changed, ['set', 'cleared'], 'env-set.changed');
  keys(envSet.mcp, ['servers', 'restart_needed'], 'env-set.mcp');
  for (const s of envSet.mcp.servers) {
    keys(s, ['name', 'env'], `env-set server ${s.name}`);
    for (const r of s.env) checkEnvRow(r, `env-set ${s.name}.env ${r.name}`, true);
  }
  assert.equal(envSet.restart_command, 'gojo mcp restart');
});

test('no fixture carries a credential-shaped field', () => {
  // `env` is allowed only as the list of variable rows (names and states, never values)
  const banned = new Set(['headers', 'command', 'args', 'token', 'user_config', 'sha256', 'upstream', 'value', 'values', 'secret', 'env_digests', 'digest']);
  const visit = (value, where) => {
    if (Array.isArray(value)) value.forEach((v, i) => visit(v, `${where}[${i}]`));
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        assert.ok(!banned.has(k), `${where}.${k} must never be served`);
        visit(v, `${where}.${k}`);
      }
    }
  };
  for (const [name, doc] of Object.entries({ session, overview, catalog, wsGojo, wsShop, jobSucceeded, envSet })) visit(doc, name);
});

// ---- router, commands -----------------------------------------------------------
test('hash router', () => {
  assert.deepEqual(parseRoute('', '/'), { page: 'overview' });
  assert.deepEqual(parseRoute('', '/mcp'), { page: 'mcp' });
  assert.deepEqual(parseRoute('', '/mcp/'), { page: 'mcp' });
  assert.deepEqual(parseRoute('#/', '/mcp/'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/mcp', '/'), { page: 'mcp' });
  assert.deepEqual(parseRoute('#/profiles', '/'), { page: 'profiles' });
  assert.deepEqual(parseRoute('#/workspaces/old%20sandbox', '/'), { page: 'workspace', name: 'old sandbox' });
  assert.deepEqual(parseRoute('#/workspaces/%E0%A4%A', '/'), { page: 'notfound' });
  assert.deepEqual(parseRoute('#/workspaces/a/b', '/'), { page: 'notfound' });
  assert.deepEqual(parseRoute('#/nope', '/'), { page: 'notfound' });
  assert.equal(href.workspace('a/b#c'), '#/workspaces/a%2Fb%23c');
  assert.deepEqual(parseRoute(href.workspace('a/b#c'), '/'), { page: 'workspace', name: 'a/b#c' });
  // the login hand-over is never a route, even if stripping it failed
  assert.deepEqual(parseRoute('#csrf=abcdefghijklmnopqrstuv', '/'), { page: 'overview' });
});

// ---- write token hand-over (S3) -------------------------------------------------
function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
}
function fakeHistory() {
  const calls = [];
  return { calls, replaceState: (...a) => calls.push(a) };
}
const TOKEN = 'Zx4_kQ-9mN2pL7rT0vW3yA';

test('csrf: #csrf= moves into sessionStorage and leaves the address bar and history', () => {
  const storage = fakeStorage();
  const history = fakeHistory();
  assert.equal(takeCsrf({ hash: `#csrf=${TOKEN}`, pathname: '/', search: '' }, storage, history), TOKEN);
  assert.equal(storage.data.get(CSRF_KEY), TOKEN);
  assert.deepEqual(history.calls, [[null, '', '/']], 'replaceState, not pushState, to the bare path');
  // a later load of the same tab (reload, in-app navigation) keeps write access
  const again = fakeHistory();
  assert.equal(takeCsrf({ hash: '#/mcp', pathname: '/', search: '' }, storage, again), TOKEN);
  assert.equal(takeCsrf({ hash: '', pathname: '/mcp', search: '' }, storage, again), TOKEN);
  assert.equal(again.calls.length, 0, 'a normal hash is left alone');
  forgetCsrf(storage);
  assert.equal(storage.data.has(CSRF_KEY), false);
});

test('csrf: a fresh tab, a junk token or blocked storage is read-only or memory-only', () => {
  assert.equal(takeCsrf({ hash: '', pathname: '/', search: '' }, fakeStorage(), fakeHistory()), null, 'fresh tab');
  assert.equal(takeCsrf({ hash: '#/', pathname: '/', search: '' }, fakeStorage({ [CSRF_KEY]: 'x y' }), fakeHistory()), null, 'stored junk');
  const storage = fakeStorage({ [CSRF_KEY]: TOKEN });
  const history = fakeHistory();
  assert.equal(takeCsrf({ hash: '#csrf=<script>', pathname: '/', search: '' }, storage, history), null);
  assert.equal(history.calls.length, 1, 'stripped whatever it held');
  assert.equal(storage.data.has(CSRF_KEY), false, 'a bad hand-over replaces the old token with none');
  const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(takeCsrf({ hash: `#csrf=${TOKEN}`, pathname: '/', search: '' }, blocked, fakeHistory()), TOKEN, 'still usable for this load');
  assert.equal(takeCsrf({ hash: `#csrf=${TOKEN}`, pathname: '/', search: '' }, null, { replaceState() { throw new Error('no'); } }), TOKEN);
  forgetCsrf(null);
  forgetCsrf(blocked);
});

test('terminal commands are exact and shell-safe', () => {
  assert.equal(shellQuote('/home/dev/work/gojo'), '/home/dev/work/gojo');
  assert.equal(shellQuote('/home/dev/scratch/old sandbox'), "'/home/dev/scratch/old sandbox'");
  assert.equal(shellQuote("it's; rm -rf ~"), "'it'\\''s; rm -rf ~'");
  assert.deepEqual(inWorkspace(null, ['gojo setup']), ['gojo setup']);
  assert.deepEqual(inWorkspace('/w', ['gojo setup']), ['cd /w', 'gojo setup']);
  // gojo mcp use replaces the selection: the command keeps what is already selected
  assert.deepEqual(selectCommands(['github', 'bigquery'], 'slack'), ['gojo mcp use bigquery github slack', 'gojo mcp restart']);
  assert.deepEqual(selectCommands(['github'], 'github'), ['gojo mcp use github', 'gojo mcp restart']);
  assert.equal(addMcpCommand('jira'), 'gojo add-mcp jira');
});

// ---- fetch client ---------------------------------------------------------------
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const answer = await handler(url, init, calls.length);
    if (answer instanceof Error) throw answer;
    const body = answer.body === undefined ? '' : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, text: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('client: a POST carries this tab\'s CSRF, X-Requested-With and JSON, and never fetches the session', async () => {
  const fetch = fakeFetch((url) => (url.endsWith('/session') ? { status: 200, body: session } : { status: 200, body: clientSet }));
  const client = createClient({ fetch, csrf: TOKEN });
  assert.equal(client.canWrite, true);
  const res = await client.setClient('old sandbox', 'big/q', 'cursor', false);
  assert.equal(res.changed, true);
  assert.equal(fetch.calls.length, 1);
  const [post] = fetch.calls;
  assert.equal(post.url, '/_console/api/v1/workspaces/old%20sandbox/mcp/big%2Fq/clients/cursor');
  assert.equal(post.init.method, 'POST');
  assert.equal(post.init.credentials, 'same-origin');
  assert.deepEqual(post.init.headers, {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Requested-With': 'gojo-console',
    'X-Gojo-CSRF': TOKEN,
  });
  assert.equal(post.init.body, '{"enabled":false}');
  assert.equal(post.init.cache, 'no-store');
  await client.session();
  assert.deepEqual(fetch.calls[1].init.headers, { Accept: 'application/json' });
  assert.equal(fetch.calls[1].init.body, undefined);
  assert.equal(client.canWrite, true, 'GET /session does not touch the token');
});

test('client: endpoints and bodies for every call', async () => {
  const fetch = fakeFetch(() => ({ status: 200, body: { schema: 1 } }));
  const client = createClient({ fetch, csrf: TOKEN });
  await client.session();
  await client.overview();
  await client.workspace('gojo');
  await client.catalog();
  await client.job('j_5e1f0a9c');
  await client.runDoctor('gojo');
  await client.syncClients('gojo');
  await client.refresh('gojo');
  await client.logout();
  assert.deepEqual(fetch.calls.map((c) => `${c.init.method} ${c.url} ${c.init.body || ''}`.trim()), [
    'GET /_console/api/v1/session',
    'GET /_console/api/v1/overview',
    'GET /_console/api/v1/workspaces/gojo',
    'GET /mcp',
    'GET /_console/api/v1/jobs/j_5e1f0a9c',
    'POST /_console/api/v1/workspaces/gojo/doctor {}',
    'POST /_console/api/v1/workspaces/gojo/mcp/clients/sync {}',
    'POST /_console/api/v1/workspaces/gojo/refresh {}',
    'POST /_console/api/v1/logout {}',
  ]);
  for (const c of fetch.calls.filter((x) => x.init.method === 'GET')) {
    assert.equal(c.init.headers['X-Gojo-CSRF'], undefined, 'GETs carry no CSRF header');
    assert.equal(c.init.headers.Accept, 'application/json', 'GET /mcp must not ask for HTML');
  }
});

test('client: without a token writes never leave the tab', async () => {
  const fetch = fakeFetch(() => ({ status: 200, body: clientsSync }));
  for (const csrf of [undefined, null, '']) {
    const client = createClient({ fetch, csrf });
    assert.equal(client.canWrite, false);
    await assert.rejects(client.syncClients('gojo'), (e) => e instanceof ApiError && e.code === 'read_only' && /gojo console open/.test(e.message));
    await assert.rejects(client.logout(), (e) => e.code === 'read_only');
  }
  assert.equal(fetch.calls.length, 0);
});

test('client: a csrf rejection goes read-only once, with no session re-fetch and no retry', async () => {
  const rejected = [];
  const fetch = fakeFetch(() => ({ status: 403, body: { error: { code: 'csrf', message: 'missing or invalid CSRF headers' } } }));
  const client = createClient({ fetch, csrf: TOKEN, onCsrfRejected: (e) => rejected.push(e.code) });
  await assert.rejects(client.refresh('gojo'), (e) => e instanceof ApiError && e.code === 'csrf' && e.status === 403);
  assert.deepEqual(fetch.calls.map((c) => `${c.init.method} ${c.url}`), ['POST /_console/api/v1/workspaces/gojo/refresh']);
  assert.deepEqual(rejected, ['csrf']);
  assert.equal(client.canWrite, false);
  await assert.rejects(client.syncClients('gojo'), (e) => e.code === 'read_only');
  assert.equal(fetch.calls.length, 1, 'the next write stays in the tab');
  assert.deepEqual(rejected, ['csrf'], 'reported once');
  // other refusals keep the token
  const origin = createClient({ fetch: fakeFetch(() => ({ status: 403, body: { error: { code: 'forbidden_origin', message: 'no' } } })), csrf: TOKEN });
  await assert.rejects(origin.refresh('gojo'), (e) => e.code === 'forbidden_origin');
  assert.equal(origin.canWrite, true);
  origin.forgetCsrf();
  assert.equal(origin.canWrite, false);
});

test('client: errors map to error.code, not HTTP status', async () => {
  const seen = [];
  const answers = {
    '/_console/api/v1/workspaces/gojo/refresh': { status: 409, body: errorBusy },
    '/_console/api/v1/overview': { status: 500, body: 'Internal error' },
    '/_console/api/v1/workspaces/x': { status: 401, body: errorUnauthorized },
    '/_console/api/v1/jobs/j_00000000': { status: 401 },
  };
  const fetch = fakeFetch((url) => (url.endsWith('/session') ? { status: 200, body: session } : answers[url]));
  const client = createClient({ fetch, csrf: TOKEN, onUnauthorized: (e) => seen.push(e.code) });
  await assert.rejects(client.refresh('gojo'), (e) => e.code === 'busy' && e.status === 409 && /already running/.test(e.message));
  await assert.rejects(client.overview(), (e) => e.code === 'http_500');
  await assert.rejects(client.workspace('x'), (e) => e.code === 'unauthorized' && /gojo console open/.test(e.message));
  await assert.rejects(client.job('j_00000000'), (e) => e.code === 'unauthorized');
  assert.deepEqual(seen, ['unauthorized', 'unauthorized']);
  const down = createClient({ fetch: fakeFetch(() => new TypeError('fetch failed')) });
  await assert.rejects(down.session(), (e) => e.code === 'network');
  const html = createClient({ fetch: fakeFetch(() => ({ status: 200, body: '<!doctype html>' })) });
  await assert.rejects(html.overview(), (e) => e.code === 'bad_response');
});

test('doctor answers are read bare or wrapped', () => {
  assert.equal(doctorFrom(doctor), doctor.doctor);
  assert.equal(doctorFrom(doctor.doctor), doctor.doctor);
  assert.equal(doctorFrom({ schema: 1 }), null);
});

test('toggle answers fold into the workspace and the catalog, keyed by the request', () => {
  const ws = applyToWorkspace(wsGojo, toggleChange('bigquery', 'codex', false, clientSet));
  const bq = ws.mcp.servers.find((s) => s.name === 'bigquery');
  assert.equal(bq.enabled.codex, false, 'the requested cell changes even though the answer names cursor');
  assert.equal(bq.registered.codex, false);
  assert.equal(bq.enabled.cursor, false);
  assert.equal(wsGojo.mcp.servers.find((s) => s.name === 'bigquery').enabled.codex, true, 'input untouched');
  const on = applyToCatalog(catalog, toggleChange('bigquery', 'cursor', true, { ...clientSet, enabled: true, registered: true }));
  assert.equal(on.servers.find((s) => s.name === 'bigquery').clients.cursor, true);
  assert.equal(catalog.servers.find((s) => s.name === 'bigquery').clients.cursor, false, 'input untouched');
  assert.equal(applyToWorkspace(null, toggleChange('x', 'cursor', true, {})), null);
  // an answer without server/client (or with non-boolean state) still updates the requested cell
  assert.deepEqual(toggleChange('alpha', 'cursor', false, { server: null, client: null, enabled: false, registered: false }),
    { server: 'alpha', client: 'cursor', enabled: false, registered: false });
  assert.deepEqual(toggleChange('alpha', 'cursor', true, { schema: 1 }), { server: 'alpha', client: 'cursor', enabled: true, registered: null });
  const keep = applyToWorkspace(wsGojo, toggleChange('bigquery', 'claude-code', false, {}));
  assert.equal(keep.mcp.servers.find((s) => s.name === 'bigquery').registered['claude-code'], true, 'unknown registered keeps the last value');
});

// ---- rendered pages ---------------------------------------------------------------
test('overview page renders gateway, artifacts, workspaces and environments', () => {
  const out = html(<OverviewView overview={overview} session={session} />);
  for (const text of ['Overview', 'running', 'pid 48213', 'http://127.0.0.1:3100/', 'token required', '4 served',
    'missing credentials: JIRA_API_TOKEN', 'gojo 0.37.0', 'Open artifacts', 'default', 'gateway serves it',
    'missing or invalid', '/home/dev/scratch/old sandbox', 'used by gojo', 'not used']) {
    assert.ok(out.includes(text), `overview shows ${text}`);
  }
  assert.ok(out.includes('href="/artifacts/"'));
  // each workspace's own page, whichever one the gateway serves; none without a folder
  assert.ok(out.includes('href="/artifacts/gojo/"') && out.includes('href="/artifacts/shop/"'));
  assert.ok(!out.includes('old-sandbox/"'));
  assert.ok(out.includes('gojo, shop'), 'the card names the workspaces with a folder');
  const unmounted = html(<OverviewView overview={{ ...overview, workspaces: overview.workspaces.map((w) => ({ ...w, artifacts_url: null })) }} session={session} />);
  assert.ok(!unmounted.includes('/artifacts/shop/') && unmounted.includes('<code>docs/out</code>'));
  const evil = html(<OverviewView overview={{ ...overview, workspaces: [{ ...overview.workspaces[0], artifacts_url: 'javascript:alert(1)' }] }} session={session} />);
  assert.ok(!evil.includes('javascript:'));
  assert.ok(out.includes('href="#/workspaces/old-sandbox"'));
  for (const gone of ['Legacy URLs', 'deprecated']) assert.ok(!out.includes(gone), `overview no longer shows ${gone}`);
  assert.ok(out.includes('rel="noopener noreferrer"'));
  const off = html(<OverviewView overview={{ ...overview, artifacts: { mounted: false, url: null, enabled_pref: 'disabled', folder: null } }} session={session} />);
  assert.ok(off.includes('gojo artifacts up'));
  assert.ok(!off.includes('Open artifacts'));
});

test('artifacts link accepts only a same-origin path', () => {
  assert.equal(sameOriginPath('/artifacts/'), '/artifacts/');
  for (const bad of ['javascript:alert(1)', '//evil.example/', '/\\evil', 'https://evil.example/', '', null,
    '/artifacts/?token=abc', '/artifacts/#token=abc']) {
    assert.equal(sameOriginPath(bad), null, String(bad));
  }
});

test('workspace page: status, MCP health, terminal commands, client matrix, doctor', () => {
  const out = html(<WorkspaceView ws={wsGojo} actions={{ onRefresh() {}, onDoctor() {}, onSyncClients() {}, onToggle() {} }} />);
  for (const text of ['gojo', '/home/dev/work/gojo', 'team platform', 'environment base', 'complete', 'matches',
    '4 declared, 1 not cloned, 1 dirty, 1 drifted', 'gojo sync --no-plugins --no-mcp --no-agents',
    'JIRA_API_TOKEN', 'needs credentials', 'cd /home/dev/work/gojo', 'Set variables for jira', 'href="#/mcp/jira"',
    'Restart the gateway to apply',
    'gojo mcp use artifacts bigquery github jira slack', 'gojo mcp use artifacts bigquery github jira sqlite', 'gojo mcp restart',
    'bundle sqlite-mcp needs python &gt;= 3.11', 'confluence', 'not registered yet', 'repository platform/engine-tools has uncommitted changes',
    '0 failures, 1 warnings, 2 skipped', 'Enable bigquery in Cursor', 'Disable bigquery in Claude Code']) {
    assert.ok(out.includes(text), `workspace shows ${text}`);
  }
  // matrix: selected servers only (artifacts, bigquery, github, jira), 14 of 16 cells on
  assert.equal(count(out, 'role="switch"'), 16);
  assert.equal(count(out, 'checked=""'), 14);
  assert.ok(!out.includes('Enable slack in'), 'unselected servers have no toggles');
  assert.ok(!out.includes('disabled=""'), 'nothing is busy');
  assert.ok(!out.includes('gojo add-mcp jira'), 'the served workspace points at the editor, not the terminal');
});

test('workspace page: incomplete setup, lock problems, no doctor yet', () => {
  const out = html(<WorkspaceView ws={wsShop} />);
  for (const text of ['incomplete', 'drifted', 'gojo setup', 'gojo sync', 'locked at 1f2e3d4', 'cd /home/dev/work/shop',
    'gojo add-mcp github', 'No doctor run yet', 'release/2026.12', 'still registered', 'not registered yet']) {
    assert.ok(out.includes(text), `shop shows ${text}`);
  }
  assert.ok(!out.includes('href="#/mcp/github"') && !out.includes('Restart the gateway to apply'), 'a workspace the gateway does not serve keeps the command');
});

test('refresh job progress, success and failure', () => {
  const running = html(<WorkspaceView ws={wsGojo} state={{ job: jobRunning.job }} actions={{ onRefresh() {} }} />);
  assert.ok(running.includes('Refreshing…'));
  assert.match(running, /<button[^>]*disabled=""[^>]*>Refreshing…<\/button>/);
  for (const text of ['j_5e1f0a9c', 'Workspace sync', 'Client registration', 'Doctor (offline)', 'exit 0', 'shop/api: fetched 3 commits', 'pending']) {
    assert.ok(running.includes(text), `running job shows ${text}`);
  }
  const waiting = html(<WorkspaceView ws={wsGojo} state={{ jobPending: true }} actions={{ onRefresh() {} }} />);
  assert.match(waiting, /<button[^>]*disabled=""[^>]*>Refreshing…<\/button>/, 'stays disabled until the first poll answers');
  const idle = html(<WorkspaceView ws={wsGojo} state={{ job: jobSucceeded.job }} actions={{ onRefresh() {} }} />);
  assert.match(idle, /<button type="button" class="btn btn-primary">Refresh<\/button>/, 'enabled again after the job ends');
  const lostTrack = html(<WorkspaceView ws={wsGojo} state={{ job: jobRunning.job, jobError: new ApiError('network', 'gateway gone', 0) }} actions={{ onRefresh() {} }} />);
  assert.match(lostTrack, /<button type="button" class="btn btn-primary">Refresh<\/button>/, 'a job whose polling failed does not wedge Refresh');
  assert.ok(lostTrack.includes('Lost track of the refresh job') && lostTrack.includes('gateway gone'));
  for (const code of ['network', 'busy', 'timeout', 'http_502']) assert.ok(transientError({ code }), code);
  for (const code of ['not_found', 'unauthorized', 'csrf', 'internal']) assert.ok(!transientError({ code }), code);
  const done = html(<JobView job={jobSucceeded.job} />);
  assert.ok(done.includes('succeeded') && done.includes('2026-12-22 10:05 UTC') && done.includes('Codex: 4/4'));
  const failedJob = html(<JobView job={jobFailed.job} />);
  assert.ok(failedJob.includes('failed') && failedJob.includes('exit 1') && failedJob.includes('not trusted') && failedJob.includes('skipped'));
  const truncated = clone(jobSucceeded.job);
  truncated.steps[0].truncated = true;
  assert.ok(html(<JobView job={truncated} />).includes('Output truncated'));
  const lost = html(<JobView job={null} error={new ApiError('not_found', 'no such job', 404)} />);
  assert.ok(lost.includes('no such job') && lost.includes('not_found'));
});

const editorProps = (over = {}) => ({ open: null, busy: false, onOpen() {}, onCancel() {}, onSave() {}, onClear() {}, ...over });
const switches = (out) => out.match(/<input[^>]*role="switch"[^>]*>/g) || [];

test('MCP servers page: endpoints, states, tools, commands and the client matrix', () => {
  const out = html(<McpView catalog={catalog} ws={wsGojo} onToggle={() => {}} env={{ editor: editorProps(), readOnlyReason: null, last: null, error: null }} />);
  for (const gone of ['deprecated alias', 'no legacy alias', 'Legacy URLs', 'http://127.0.0.1:3100/bigquery<']) assert.ok(!out.includes(gone), `no ${gone}`);
  for (const text of ['MCP servers', 'http://127.0.0.1:3100/profile/base/mcp/&lt;name&gt;', 'http://127.0.0.1:3100/profile/base/mcp/bigquery', 'Copy URL',
    'missing credentials: JIRA_API_TOKEN',
    'allow-list', 'all upstream tools', 'bundle bigquery-mcp 1.2.0 (node)', 'variables: JIRA_API_TOKEN, JIRA_URL',
    'cd /home/dev/work/gojo', 'gojo add-mcp jira', 'wiki no longer selected', 'gojo mcp restart', 'deselected',
    'Serving workspace', 'href="#/workspaces/gojo"', 'all workspaces', 'this workspace', 'not registered yet']) {
    assert.ok(out.includes(text), `mcp page shows ${text}`);
  }
  assert.equal(count(out, 'role="switch"'), 16, 'wiki (deselected) has no toggles');
  assert.equal(count(out, 'checked=""'), 14);
  assert.equal(count(out, 'disabled=""'), 1, 'only the terminal-only SLACK_BOT_TOKEN row (C8) is locked');
  assert.ok(out.includes('id="variables"') && out.includes('Or store the missing credentials in a terminal'));
});

test('MCP servers page without a manifest or workspace detail is read-only', () => {
  const bare = { ...catalog, workspace: null };
  const out = html(<McpView catalog={bare} ws={null} onToggle={() => {}} />);
  assert.ok(out.includes('read-only') && out.includes('gojo mcp clients'));
  assert.equal(count(out, 'role="switch"'), count(out, 'disabled=""'), 'every toggle disabled');
  assert.ok(!out.includes('id="variables"'), 'no Variables section without the workspace detail');
  assert.ok(!out.includes('cd /'), 'no workspace path known');
  const noClients = { ...catalog, servers: catalog.servers.map((s) => ({ ...s, clients: null, selected: null, configured: null })) };
  assert.ok(html(<McpView catalog={noClients} ws={null} />).includes('No selected servers'));
  const err = html(<McpView catalog={catalog} ws={null} wsError={new ApiError('bridge_unavailable', 'gojo changed under the gateway', 503)} onToggle={() => {}} />);
  assert.ok(err.includes('Registered state unavailable') && err.includes('gojo mcp restart'));
});

test('environments page', () => {
  const out = html(<ProfilesView profiles={overview.profiles} workspaces={overview.workspaces} />);
  for (const text of ['Environments', 'ships with gojo', 'defined in a workspace', 'in your home folder', 'no registered workspace',
    'href="#/workspaces/gojo"', 'cd /home/dev/work/gojo', 'gojo profile use personal', 'gojo sync']) {
    assert.ok(out.includes(text), `profiles shows ${text}`);
  }
});

test('views tolerate unknown and missing values from the bridge', () => {
  const ws = clone(wsGojo);
  ws.repositories = [{ ref: 'a/b', cloned: true, dirty: null, drift: false }];
  ws.workspace.team = null;
  ws.workspace.branch = null;
  ws.lock = { present: false, ok: false, problems: [] };
  ws.mcp = { servers: [], unknown: [] };
  ws.doctor = null;
  const out = html(<WorkspaceView ws={ws} />);
  assert.ok(out.includes('unknown') && out.includes('no lock file') && out.includes('No MCP servers are selected'));
  assert.ok(!out.includes('team null') && !out.includes('uncommitted changes'));
  const profiles = [{ name: 'shared', kind: 'git', dir: null, used_by: [] }];
  const p = html(<ProfilesView profiles={profiles} workspaces={[]} />);
  assert.ok(p.includes('from a Git source') && p.includes('not on disk') && p.includes('gojo profile use shared'));
  const ov = clone(overview);
  ov.artifacts = { mounted: false, url: null, enabled_pref: null, folder: null };
  ov.gateway.unavailable = {};
  ov.workspaces = [];
  ov.profiles = [];
  const o = html(<OverviewView overview={ov} session={session} />);
  assert.ok(o.includes('No workspaces are registered') && o.includes('default') && o.includes('none has an artifacts folder'));
});

test('a Git profile not on this machine: the problem sits next to Refresh, not in the lock alert', () => {
  const ws = clone(wsGojo);
  const line = 'profile team comes from Git and is not on this machine yet; Refresh (gojo sync) fetches it';
  ws.lock = { present: true, ok: false, problems: [line] };
  ws.mcp = { servers: [], unknown: [] };
  const out = html(<WorkspaceView ws={ws} actions={{ onRefresh() {} }} />);
  assert.equal(count(out, 'comes from Git and is not on this machine yet'), 1, 'shown once');
  assert.ok(out.indexOf('Refresh needed') > out.indexOf('id="refresh"'), 'inside the Refresh section');
  assert.ok(!out.includes('Lock problems'), 'no separate lock alert for it');
  ws.lock.problems.push('shop/api: declared but missing from domain.lock.json');
  const both = html(<WorkspaceView ws={ws} />);
  assert.ok(both.includes('Lock problems') && both.includes('declared but missing') && both.includes('Refresh needed'));
});

test('profiles with the same name from different workspaces render without key clashes', () => {
  const profiles = [
    { name: 'team', kind: 'workspace', dir: '/w/a/.gojo/profiles/team', used_by: ['a'] },
    { name: 'team', kind: 'workspace', dir: '/w/b/.gojo/profiles/team', used_by: ['b'] },
    { name: 'shared', kind: 'git', dir: null, used_by: [] },
  ];
  const out = html(<ProfilesView profiles={profiles} workspaces={[]} />);
  assert.equal(count(out, '<th scope="row">team</th>'), 2);
  const ov = { ...overview, profiles };
  assert.equal(count(html(<OverviewView overview={ov} session={session} />), '<strong>team</strong>'), 2);
  // 0.39 (bridge): a cached Git profile has dir <config>/cache/profiles/<commit>, so two workspaces locked to
  // different commits give two "git" rows with one name, told apart by dir (Profiles page) and used_by
  const git = [
    { name: 'shared', kind: 'git', dir: '/c/cache/profiles/1111aaaa', used_by: ['a'], serving: true },
    { name: 'shared', kind: 'git', dir: '/c/cache/profiles/2222bbbb', used_by: ['b'], serving: false },
  ];
  const gitPage = html(<ProfilesView profiles={git} workspaces={[]} />);
  assert.ok(gitPage.includes('<code>/c/cache/profiles/1111aaaa</code>') && gitPage.includes('<code>/c/cache/profiles/2222bbbb</code>'));
  assert.equal(count(gitPage, 'gateway serves it'), 1);
  const gitOv = html(<OverviewView overview={{ ...overview, profiles: git }} session={session} />);
  assert.ok(gitOv.includes('used by a') && gitOv.includes('used by b'));
});

test('shell navigation, bridge banner and signed-out screens', () => {
  const out = html(<Shell session={session} route={{ page: 'mcp' }} onLogout={() => {}}><p>x</p></Shell>);
  assert.match(out, /<a href="#\/mcp" aria-current="page">MCP servers<\/a>/);
  assert.ok(out.includes('gojo 0.37.0 · port 3100') && out.includes('Log out'));
  assert.ok(!out.includes('cannot run this gojo version'));
  const noBridge = html(<Shell session={{ ...session, features: { ...session.features, bridge: false } }} route={{ page: 'overview' }}><p>x</p></Shell>);
  assert.ok(noBridge.includes('cannot run this gojo version') && noBridge.includes('gojo mcp restart'));
  for (const reason of ['logout', 'expired', 'none']) assert.ok(html(<SignedOut reason={reason} />).includes('gojo console open'));
});

test('read-only tab: banner, disabled Log out, actions and switches', () => {
  const plain = (out) => out.replace(/<[^>]+>/g, '');
  const writable = html(<Shell session={session} route={{ page: 'overview' }} onLogout={() => {}}><p>x</p></Shell>);
  assert.ok(!writable.includes('Read-only'));
  assert.match(writable, /<button type="button" class="btn btn-small">Log out<\/button>/);
  for (const reason of ['missing', 'rejected']) {
    const out = html(<Shell session={session} route={{ page: 'overview' }} onLogout={() => {}} readOnly={reason}><p>x</p></Shell>);
    assert.ok(plain(out).includes('Run gojo console open to make changes.'), reason);
    assert.match(out, /<button type="button" class="btn btn-small" disabled="">Log out<\/button>/, `${reason}: Log out needs a token`);
    assert.ok(out.includes('$ ') || out.includes('class="cmd"'), 'terminal block');
  }
  assert.ok(html(<ReadOnlyBanner reason="rejected" />).includes('newer sign-in'));
  assert.ok(html(<ReadOnlyBanner reason="missing" />).includes('not opened by gojo console open'));
  assert.equal(html(<ReadOnlyBanner reason={null} />), '');
  // pages get no actions in a read-only tab: every button and switch is disabled
  const ws = html(<WorkspaceView ws={wsGojo} actions={{}} />);
  assert.equal(count(ws, 'role="switch"'), 16);
  assert.equal(count(ws, 'disabled=""'), 16 + 3, 'Refresh, Run doctor, Sync clients and every switch');
  const mcp = html(<McpView catalog={catalog} ws={wsGojo} />);
  assert.ok(switches(mcp).length > 0 && switches(mcp).every((tag) => tag.includes('disabled=""')), 'every switch disabled');
  for (const code of ['csrf', 'read_only']) {
    const note = html(<ErrorNote error={new ApiError(code, 'refused', 403)} title="Could not change the client setting" />);
    assert.ok(note.includes('gojo console open') && note.includes('Sign in again to make changes'), code);
  }
});

test('API strings are rendered as text, never as markup', () => {
  const evil = '<script>alert(1)</script>';
  const img = '"><img src=x onerror=alert(1)>';
  const ov = clone(overview);
  ov.workspaces[0].name = evil;
  ov.workspaces[0].path = img;
  ov.gateway.unavailable = { [evil]: img };
  ov.profiles[0].used_by = [evil];
  ov.artifacts.url = 'javascript:alert(1)';
  const ws = clone(wsGojo);
  ws.workspace.name = evil;
  ws.workspace.path = img;
  ws.lock = { present: true, ok: false, problems: [evil] };
  ws.mcp.servers[0].unavailable = img;
  ws.mcp.servers[1].missing = [evil];
  ws.mcp.unknown = [img];
  ws.doctor.checks[0].text = evil;
  const job = clone(jobFailed.job);
  job.steps[0].lines = ['</pre>' + evil, img];
  ws.mcp.servers[3].env[0].used_by = [evil, img];
  const cat = clone(catalog);
  cat.servers[1].unavailable = img;
  cat.servers[1].url = 'javascript:alert(1)';
  cat.warnings = [evil];
  cat.gateway.profile = img;
  ov.gateway.profile = evil;
  ov.profiles[0].serving = true;
  const pages = [
    html(<OverviewView overview={ov} session={session} />),
    html(<WorkspaceView ws={ws} state={{ job, error: new ApiError(evil, img, 500) }} />),
    html(<McpView catalog={cat} ws={ws} onToggle={() => {}} />),
    html(<ProfilesView profiles={ov.profiles} workspaces={ov.workspaces} />),
    html(<VariablesView ws={ws} editor={editorProps({ open: { server: 'jira', name: 'JIRA_API_TOKEN', mode: 'set' } })} error={new ApiError(evil, img, 400)} />),
  ];
  for (const out of pages) {
    assert.ok(!out.includes('<script'), 'no script element');
    assert.ok(!out.includes('<img'), 'no img element');
    assert.ok(!/href="javascript:/i.test(out), 'no javascript: link');
    assert.ok(!/\son[a-z]+=/i.test(out.replace(/onerror=alert\(1\)&gt;/g, '')), 'no event handler attribute');
  }
  assert.ok(pages[0].includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(pages[1].includes('&lt;/pre&gt;&lt;script&gt;'));
  // a hostile workspace name is quoted in shell commands
  assert.ok(pages[1].includes('cd &#x27;&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&#x27;'));
});

// ---- MCP server variables (phase M) ----------------------------------------------
const SENTINEL = 'gojoSENTINEL_ui_7f3a9c';

test('router: #/mcp/<server> opens the MCP page at that server', () => {
  assert.deepEqual(parseRoute('#/mcp/jira', '/'), { page: 'mcp', server: 'jira' });
  assert.deepEqual(parseRoute(href.mcp('a b/c'), '/'), { page: 'mcp', server: 'a b/c' });
  assert.equal(href.mcp(), '#/mcp');
  assert.deepEqual(parseRoute('#/mcp/%E0%A4%A', '/'), { page: 'notfound' });
});

test('client: env writes go to POST /workspaces/<ws>/env with the write headers, one name each', async () => {
  const fetch = fakeFetch(() => ({ status: 200, body: envSet }));
  const client = createClient({ fetch, csrf: TOKEN });
  await client.setEnv('old sandbox', 'JIRA_API_TOKEN', SENTINEL);
  await client.clearEnv('gojo', 'JIRA_URL');
  assert.deepEqual(fetch.calls.map((c) => `${c.init.method} ${c.url}`), [
    'POST /_console/api/v1/workspaces/old%20sandbox/env',
    'POST /_console/api/v1/workspaces/gojo/env',
  ]);
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), { set: { JIRA_API_TOKEN: SENTINEL } });
  assert.deepEqual(JSON.parse(fetch.calls[1].init.body), { clear: ['JIRA_URL'] });
  for (const c of fetch.calls) {
    assert.equal(c.init.headers['X-Gojo-CSRF'], TOKEN);
    assert.equal(c.init.headers['X-Requested-With'], 'gojo-console');
    assert.ok(!c.url.includes(SENTINEL), 'the value never goes in a URL');
  }
  const readOnly = createClient({ fetch: fakeFetch(() => ({ status: 200, body: envSet })) });
  await assert.rejects(readOnly.setEnv('gojo', 'JIRA_API_TOKEN', SENTINEL), (e) => e.code === 'read_only' && !e.message.includes(SENTINEL));
});

test('saveValue: empties the field on every outcome and never echoes the value', async () => {
  const applied = [];
  const ok = { setEnv: async () => envSet };
  const input = { value: SENTINEL };
  await saveValue(ok, 'gojo', 'JIRA_API_TOKEN', input, (a) => applied.push(a));
  assert.equal(input.value, '', 'field emptied');
  assert.deepEqual(applied, [envSet]);
  for (const [code, status] of [['invalid_value', 400], ['busy', 409], ['csrf', 403], ['untrusted_workspace', 403]]) {
    const failing = { setEnv: async () => { throw new ApiError(code, `refused by the gateway (${code})`, status); } };
    const field = { value: SENTINEL };
    await assert.rejects(saveValue(failing, 'gojo', 'JIRA_API_TOKEN', field, () => assert.fail('no apply')),
      (e) => e.code === code && !e.message.includes(SENTINEL));
    assert.equal(field.value, '', `${code}: emptied on failure too (security-review: shortest lifetime)`);
  }
  const weird = { setEnv: async () => { throw new Error(`boom ${SENTINEL}`); } };
  await assert.rejects(saveValue(weird, 'gojo', 'X', { value: SENTINEL }, () => {}), (e) => e instanceof ApiError && !e.message.includes(SENTINEL));
  let called = false;
  const never = { setEnv: async () => { called = true; return envSet; } };
  // the gateway's value rules (C9(d), C11(a)), checked before any request
  const bads = ['', '   ', 'a\nb', 'a\rb', 'a\u0000b', 'a\tb', 'a\u001bb', 'a\u007fb', 'a\u0085b', 'a\u2028b', 'a\u2029b',
    'a\ud800b', 'a\udc00', 'pre${HOME}', '${X}', 'x'.repeat(8193), '\u{1F600}'.repeat(8193)];
  for (const bad of bads) {
    const field = { value: bad };
    await assert.rejects(saveValue(never, 'gojo', 'X', field, () => {}),
      (e) => e.code === 'invalid_value' && (bad.trim().length < 3 || !e.message.includes(bad.trim())), JSON.stringify(bad.slice(0, 12)));
    assert.equal(field.value, '', 'a refused value is emptied too');
  }
  assert.equal(called, false, 'client-side checks stop bad values before any request');
  for (const good of ['ok value', 'tok-123_ABC.xyz', '$HOME', 'a$b{c}', 'x'.repeat(8192), '\u{1F600}'.repeat(8192), 'p\u00e4ss w\u00f6rd \u20ac']) {
    assert.equal(valueProblem(good), null, `accepted: ${good.slice(0, 12)}`);
  }
  assert.match(valueProblem('a\tb'), /control characters/);
  assert.match(valueProblem('${X}'), /reference to another variable/);
});

test('env rows: state, shared note, folding an answer, served signal', () => {
  const rows = Object.fromEntries(wsGojo.mcp.servers.flatMap((s) => s.env.map((r) => [`${s.name}/${r.name}`, r])));
  assert.equal(envState(rows['bigquery/BQ_PROJECT']), 'set');
  assert.equal(envState(rows['github/GITHUB_TOKEN']), 'environment');
  assert.equal(envState(rows['jira/JIRA_API_TOKEN']), 'unset');
  assert.equal(sharedNote(rows['jira/JIRA_URL']), "Stored in gojo's credential store on this machine (~/.gojo.json by default); shared by: jira, slack, and by every workspace that uses this name.");
  assert.equal(isServedWorkspace(wsGojo), true);
  assert.equal(isServedWorkspace(wsShop), false);
  const next = applyEnvAnswer(wsGojo, envSet);
  const token = next.mcp.servers.find((s) => s.name === 'jira').env.find((r) => r.name === 'JIRA_API_TOKEN');
  assert.equal(token.stored, true);
  assert.equal(next.mcp.restart_needed, true);
  assert.deepEqual(next.mcp.servers.find((s) => s.name === 'jira').enabled, wsGojo.mcp.servers.find((s) => s.name === 'jira').enabled, 'other fields kept');
  assert.equal(applyEnvAnswer(null, envSet), null);
  assert.equal(applyEnvAnswer(wsGojo, { schema: 1 }), wsGojo);
  // C8: settable must be literally true; a missing field locks the row
  assert.equal(isSettable(rows['jira/JIRA_API_TOKEN']), true);
  assert.equal(isSettable(rows['slack/SLACK_BOT_TOKEN']), false);
  assert.equal(isSettable({ ...rows['jira/JIRA_API_TOKEN'], settable: undefined }), false);
  assert.equal(isSettable({ ...rows['jira/JIRA_API_TOKEN'], settable: 'true' }), false);
  const server = (name) => wsGojo.mcp.servers.find((s) => s.name === name);
  assert.equal(missingSettable(server('jira')), true);
  assert.equal(missingSettable(server('slack')), false, 'SLACK_BOT_TOKEN is terminal-only');
  assert.equal(missingSettable(server('bigquery')), false, 'nothing missing');
  assert.equal(missingSettable({ ...server('jira'), missing: ['JIRA_API_TOKEN', 'GOJO_RESERVED'] }), false, 'a denied name has no row (C7)');
});

test('Variables: terminal-only rows say why (C9(a), C13) and keep the add-mcp command', () => {
  const ws = clone(wsGojo);
  const jira = ws.mcp.servers.find((s) => s.name === 'jira');
  Object.assign(jira.env.find((r) => r.name === 'JIRA_URL'), { settable: false, reason: 'unsafe_slot' });
  const bq = ws.mcp.servers.find((s) => s.name === 'bigquery');
  for (const r of bq.env) Object.assign(r, { settable: false, reason: 'bundle_unknown' });
  const out = html(<VariablesView ws={ws} editor={editorProps()} />);
  const block = (name) => { const from = out.indexOf(`id="vars-${name}"`); const to = out.indexOf('id="vars-', from + 1); return out.slice(from, to < 0 ? undefined : to); };
  assert.ok(block('jira').includes('The console cannot store <code>JIRA_URL</code> here: the catalog uses it where a value could change what runs or where requests and tokens go, so only the terminal can set it.'));
  assert.equal(lockedReason('unsafe_slot', 'x', true), 'the catalog uses them where a value could change what runs or where requests and tokens go, so only the terminal can set them');
  assert.ok(block('jira').includes('Store the values in a terminal (asks for each value)') && block('jira').includes('gojo add-mcp jira'));
  assert.ok(/JIRA_API_TOKEN<\/code><\/th>(?:(?!<\/tr>).)*<button type="button" class="btn btn-small">Set…/.test(block('jira')), 'the other jira row stays editable');
  // C21 (cli): the bundle file is missing; Refresh does not fetch it, gojo mcp bundle sync does; add-mcp stays the fallback
  assert.ok(block('bigquery').includes('The console cannot store <code>BQ_PROJECT</code>, <code>BQ_LOCATION</code> here: the bundle file of bigquery is not on this machine yet, so the console cannot check where the value goes. Run <code>gojo mcp bundle sync</code> in a terminal to fetch this server&#x27;s bundle, then reload.'));
  assert.ok(block('bigquery').includes('gojo add-mcp bigquery'), 'add-mcp stays as the fallback');
  assert.ok(!out.includes('Refresh or gojo mcp up') && !out.includes('not downloaded yet'), 'no claim that Refresh fetches bundles');
  assert.equal(count(out, 'gojo mcp bundle sync'), 1, 'the bundle hint only under the bundle_unknown names');
  assert.equal(lockHint('unsafe_slot'), null);
  assert.equal(lockHint('not_selected'), null);
  assert.equal(count(block('bigquery'), '>terminal only<'), 2);
  assert.ok(block('slack').includes('Select slack and store its values'));
  assert.equal(lockedReason('not_selected', 'x', true), 'no selected server of this workspace uses them');
  assert.equal(lockedReason('something_new', 'x'), 'the gateway does not allow it', 'an unknown reason still locks the row');
  // no reason from an older bridge: an unselected server still says why; a selected one gets the generic sentence
  const bare = clone(wsGojo);
  for (const s of bare.mcp.servers) for (const r of s.env) delete r.reason;
  Object.assign(bare.mcp.servers.find((s) => s.name === 'github').env[0], { settable: false });
  const b = html(<VariablesView ws={bare} editor={editorProps()} />);
  assert.ok(b.includes('<code>SLACK_BOT_TOKEN</code> here: no selected server of this workspace uses it.') && b.includes('Select slack and store its values'));
  assert.ok(b.includes('<code>GITHUB_TOKEN</code> here: the gateway does not allow it.'));
});

test('Variables: 409 trust_surface_change and 429 rate_limited keep the gateway\'s code and message', async () => {
  const answers = [
    [409, 'trust_surface_change', "storing JIRA_API_TOKEN would change this workspace's trust check, because the value appears in its trusted files; set it in a terminal with gojo add-mcp jira and review trust there"],
    [429, 'rate_limited', 'too many console changes; wait a minute'],
    [409, 'busy', 'another change is running for this workspace'],
  ];
  for (const [status, code, message] of answers) {
    const client = createClient({ fetch: fakeFetch(() => ({ status, body: { error: { code, message } } })), csrf: TOKEN });
    const field = { value: SENTINEL };
    let caught = null;
    await saveValue(client, 'gojo', 'JIRA_API_TOKEN', field, () => assert.fail('no apply')).catch((e) => { caught = e; });
    assert.ok(caught && caught.code === code && caught.message === message && caught.status === status, `${status} ${code}`);
    assert.equal(field.value, '', `${code}: the field is emptied`);
    const out = html(<VariablesView ws={wsGojo} editor={editorProps()} error={caught} />);
    assert.ok(out.includes('Could not change the variable') && out.includes(`(${code})`), `${code} shown`);
    assert.ok(out.includes(message.replace(/'/g, '&#x27;')), `${code}: the gateway's own message is shown`);
    assert.ok(!out.includes(SENTINEL), `${code}: never the value`);
  }
});

test('Variables: a timeout or internal error re-reads the rows (the gateway may have written); csrf, busy and refusals do not', () => {
  for (const code of ['timeout', 'internal', 'http_502']) assert.equal(unknownOutcome(new ApiError(code, 'x', 504)), true, code);
  for (const code of ['csrf', 'busy', 'rate_limited', 'invalid_value', 'unknown_variable', 'trust_surface_change', 'network', 'read_only']) {
    assert.equal(unknownOutcome(new ApiError(code, 'x', 400)), false, code);
  }
  assert.equal(unknownOutcome(null), false);
});

test('Variables: after a write to a route the gateway does not run, no restart and no "already uses"', () => {
  const calm = clone(wsGojo);
  calm.mcp.restart_needed = false;
  for (const s of calm.mcp.servers) for (const r of s.env) if (r.restart_needed) r.restart_needed = false;
  const out = html(<VariablesView ws={calm} editor={editorProps()} last={{ action: 'set', name: 'SLACK_BOT_TOKEN' }} />);
  assert.ok(out.includes('Saved <code>SLACK_BOT_TOKEN</code>. No server this gateway runs uses it.'));
  assert.ok(!out.includes('already uses this value'));
});

test('workspace page: a missing name the editor cannot set keeps the terminal command', () => {
  const ws = clone(wsGojo);
  const jira = ws.mcp.servers.find((s) => s.name === 'jira');
  jira.missing = ['JIRA_API_TOKEN', 'NODE_OPTIONS'];   // a reserved name: no row, so no editor for it (C7)
  const out = html(<WorkspaceView ws={ws} />);
  assert.ok(!out.includes('Set variables for jira'), 'no editor link when some missing name cannot be set there');
  assert.ok(out.includes('gojo add-mcp jira'), 'the terminal command stays');
  const locked = clone(wsGojo);
  for (const r of locked.mcp.servers.find((s) => s.name === 'jira').env) r.settable = false;
  assert.ok(html(<WorkspaceView ws={locked} />).includes('gojo add-mcp jira'));
});

test('Variables: rows, states, restart notice and actions', () => {
  const out = html(<VariablesView ws={wsGojo} editor={editorProps()} readOnlyReason={null} last={null} error={null} />);
  for (const text of ['id="vars-bigquery"', 'id="vars-jira"', 'BQ_PROJECT', 'BQ_LOCATION', 'GITHUB_TOKEN', 'JIRA_URL',
    '>required<', '>optional<', '>set<', '>from environment<', '>not set<', '>restart needed<', '>not served<', '>not selected<',
    'Restart the gateway to apply.', 'gojo mcp restart', 'cd /home/dev/work/gojo', 'Set…', 'Replace…', '>Clear<']) {
    assert.ok(out.includes(text), `variables show ${text}`);
  }
  assert.ok(!out.includes('Saved. '), 'no "Saved." before a save');
  assert.ok(!out.includes('id="vars-artifacts"') && !out.includes('id="vars-sqlite"'), 'servers without variables are skipped');
  // Clear only for stored values: BQ_PROJECT, JIRA_URL (jira) and JIRA_URL (slack)
  assert.equal(count(out, '>Clear<'), 3);
  assert.equal(count(out, 'Replace…'), 3);
  assert.ok(!out.includes('type="password"'), 'no form until asked');
  // C8: SLACK_BOT_TOKEN only has an unselected route (slack), so it is terminal-only; JIRA_URL in
  // the slack block stays editable because jira (selected) uses it too.
  const disabled = out.match(/<button[^>]*disabled=""[^>]*>[^<]*<\/button>/g) || [];
  assert.deepEqual(disabled.map((b) => b.replace(/<[^>]*>/g, '')), ['Set…'], 'only the unselected-only row is locked');
  const slack = out.slice(out.indexOf('id="vars-slack"'));
  assert.ok(/SLACK_BOT_TOKEN<\/code><\/th>.*?disabled=""[^>]*>Set…/.test(slack), 'SLACK_BOT_TOKEN Set… is disabled');
  assert.ok(/JIRA_URL<\/code><\/th>(?:(?!<\/tr>).)*<button type="button" class="btn btn-small">Replace…/.test(slack), 'JIRA_URL in the slack block can still be replaced');
  assert.ok(slack.includes('The console cannot store <code>SLACK_BOT_TOKEN</code> here: no selected server of this workspace uses it.'));
  assert.ok(slack.includes('Select slack and store its values (asks for each value)') && slack.includes('gojo add-mcp slack'));
  assert.equal(count(out, 'The console cannot store'), 1, 'selected servers have no terminal-only note');
  const saved = html(<VariablesView ws={applyEnvAnswer(wsGojo, envSet)} editor={editorProps()} last={{ action: 'set', name: 'JIRA_API_TOKEN' }} />);
  assert.ok(saved.includes('Saved. Restart the gateway to apply.'));
  const removedHeld = html(<VariablesView ws={wsGojo} editor={editorProps()} last={{ action: 'clear', name: 'BQ_PROJECT' }} />);
  assert.ok(removedHeld.includes('Removed <code>BQ_PROJECT</code> from gojo&#x27;s credential store. Restart the gateway to apply.'));
  const calm = clone(wsGojo);
  calm.mcp.restart_needed = false;
  for (const s of calm.mcp.servers) for (const r of s.env) if (r.restart_needed) r.restart_needed = false;
  assert.ok(html(<VariablesView ws={calm} editor={editorProps()} last={{ action: 'set', name: 'BQ_PROJECT' }} />).includes('The running gateway already uses this value.'));
  const cleared = html(<VariablesView ws={calm} editor={editorProps()} last={{ action: 'clear', name: 'GITHUB_TOKEN' }} />);
  assert.ok(cleared.includes('Removed <code>GITHUB_TOKEN</code> from gojo&#x27;s credential store.') && cleared.includes('keeps the value it started with'));
});

test('Variables: the value form is a never-prefilled password field', () => {
  const out = html(<VariablesView ws={wsGojo} editor={editorProps({ open: { server: 'jira', name: 'JIRA_API_TOKEN', mode: 'set' } })} />);
  const field = out.match(/<input[^>]*>/g).filter((t) => t.includes('type="password"'));
  assert.equal(field.length, 1);
  // C9(g)/C12: autocomplete off and every password manager's opt-out, so nothing offers to generate or save it
  for (const attr of ['type="password"', 'autoComplete="off"', 'data-1p-ignore="true"', 'data-lpignore="true"', 'data-bwignore="true"',
    'data-form-type="other"', 'spellCheck="false"', 'autoCapitalize="off"', 'id="value-jira-JIRA_API_TOKEN"']) {
    assert.ok(field[0].toLowerCase().includes(attr.toLowerCase()), `password field has ${attr}`);
  }
  assert.ok(!/\svalue=/.test(field[0]) && !/\sname=/.test(field[0]), 'no value and no name attribute');
  assert.ok(!/maxlength=/i.test(field[0]), 'no maxLength: a long paste is refused with a message, never silently cut');
  assert.ok(!/new-password/.test(out), 'not new-password: that invites a password generator');
  assert.ok(!out.includes('<form'), 'no <form>: nothing can submit the value natively');
  assert.ok(out.includes('Value for <code>JIRA_API_TOKEN</code>') && out.includes('>Save<') && out.includes('>Cancel<'));
  assert.ok(out.includes('Stored in gojo&#x27;s credential store on this machine (~/.gojo.json by default); shared by: jira, and by every workspace that uses this name.'));
  assert.ok(!/~\/\.gojo\.json on this machine/.test(out), 'the store is never named as a fixed path');
  const replace = html(<VariablesView ws={wsGojo} editor={editorProps({ open: { server: 'jira', name: 'JIRA_URL', mode: 'set' } })} />);
  assert.ok(replace.includes('New value for <code>JIRA_URL</code>'));
  const confirm = html(<VariablesView ws={wsGojo} editor={editorProps({ open: { server: 'jira', name: 'JIRA_URL', mode: 'clear' } })} />);
  assert.ok(confirm.includes('Remove <code>JIRA_URL</code> from gojo&#x27;s credential store on this machine (~/.gojo.json by default)? Every server and workspace that uses this name loses it.') && confirm.includes('>Remove JIRA_URL<'));
  assert.ok(!confirm.includes('type="password"'));
  const busy = html(<VariablesView ws={wsGojo} editor={editorProps({ busy: true, open: { server: 'jira', name: 'JIRA_API_TOKEN', mode: 'set' } })} />);
  assert.ok(busy.includes('Saving…'));
  const failed = html(<VariablesView ws={wsGojo} editor={editorProps()} error={new ApiError('unknown_variable', 'no server of gojo uses NOPE', 400)} />);
  assert.ok(failed.includes('Could not change the variable') && failed.includes('no server of gojo uses NOPE'));
  // C26: the gateway's message may not name the variable, so the title names the one the editor sent
  const reserved = 'this variable is reserved for gojo or the system and cannot be set from the console';
  const named = html(<VariablesView ws={wsGojo} editor={editorProps({ open: { server: 'jira', name: 'JIRA_API_TOKEN', mode: 'set' }, errorName: 'JIRA_API_TOKEN' })}
    error={new ApiError('denied_variable', reserved, 400)} />);
  assert.ok(named.includes('<strong>Could not change <code>JIRA_API_TOKEN</code></strong>') && named.includes('(denied_variable)') && named.includes(reserved));
  assert.ok(!named.includes('Could not change the variable'));
  assert.ok(!html(<VariablesView ws={wsGojo} editor={editorProps({ errorName: 'JIRA_API_TOKEN' })} error={null} />).includes('Could not change'), 'no alert without an error');
});

test('Variables read-only: states stay, actions are disabled, the reason is shown', () => {
  const session2 = (over) => ({ ...session, features: { ...session.features, ...over } });
  assert.equal(readOnlyReason({ canWrite: true, session, ws: wsGojo }), null);
  assert.match(readOnlyReason({ canWrite: false, session, ws: wsGojo }), /read-only\. Run gojo console open to make changes/);
  assert.match(readOnlyReason({ canWrite: true, session: session2({ env_write: false }), ws: wsGojo }), /cannot store variables from the console/);
  assert.match(readOnlyReason({ canWrite: true, session: session2({ env_write: undefined }), ws: wsGojo }), /gojo add-mcp/);
  assert.match(readOnlyReason({ canWrite: true, session, ws: wsShop }), /only for the workspace this gateway serves/);
  const reason = readOnlyReason({ canWrite: false, session, ws: wsGojo });
  const out = html(<McpView catalog={catalog} ws={wsGojo} onToggle={() => {}} env={{ editor: null, readOnlyReason: reason, last: null, error: null }} />);
  const actions = (out.match(/<button[^>]*>(Set…|Replace…|Clear)<\/button>/g) || []);
  assert.ok(actions.length > 0 && actions.every((b) => b.includes('disabled=""')), 'every Set/Replace/Clear is disabled');
  assert.ok(out.includes('Run gojo console open to make changes') && out.includes('gojo add-mcp jira'));
  assert.ok(out.includes('>set<') && out.includes('>not set<'));
  assert.ok(!out.includes('Or store the missing credentials in a terminal'));
});

test('no deprecated-alias wording in any rendered page', () => {
  const pages = [
    html(<OverviewView overview={overview} session={session} />),
    html(<McpView catalog={catalog} ws={wsGojo} onToggle={() => {}} />),
    html(<WorkspaceView ws={wsGojo} />),
  ];
  for (const out of pages) for (const gone of ['deprecated alias', 'Legacy URLs', 'no legacy alias']) assert.ok(!out.includes(gone), gone);
});

// ---- 0.39.0: MCP servers at /profile/<pname>/mcp/<name> --------------------------------
test('profile URLs: the MCP page and overview name the served profile; older engines keep /mcp/<name>', () => {
  // the fixtures are 0.39 documents with profile "base" served
  const out = html(<McpView catalog={catalog} ws={wsGojo} onToggle={() => {}} />);
  assert.ok(out.includes('Every server is at <code>http://127.0.0.1:3100/profile/base/mcp/&lt;name&gt;</code>'));
  assert.ok(out.includes('Serving profile <code>base</code>.') && out.includes('Serving workspace'));
  assert.ok(out.includes('<code>http://127.0.0.1:3100/profile/base/mcp/jira</code>'), 'each row shows and copies the canonical URL');
  assert.ok(!out.includes('<code>http://127.0.0.1:3100/mcp/jira</code>'), 'the /mcp/<name> form is not listed per row');
  // a pre-0.39 engine: no gateway.profile or mcp_url, url and the template are /mcp/<name>
  const old = clone(catalog);
  delete old.gateway.profile;
  old.gateway.endpoint_template = `${old.gateway.base}/mcp/<name>`;
  for (const s of old.servers) { s.url = s.mcp_url; delete s.mcp_url; }
  const oldOut = html(<McpView catalog={old} ws={wsGojo} onToggle={() => {}} />);
  assert.ok(oldOut.includes('Every server is at <code>http://127.0.0.1:3100/mcp/&lt;name&gt;</code>') && !oldOut.includes('Serving profile'));
  assert.ok(oldOut.includes('<code>http://127.0.0.1:3100/mcp/jira</code>') && !oldOut.includes('/profile/'));
  // a 0.39 engine serving no profile: profile null reads the same
  const none = clone(old);
  none.gateway.profile = null;
  assert.ok(!html(<McpView catalog={none} ws={wsGojo} onToggle={() => {}} />).includes('Serving profile'));
  const bare = clone(old);
  delete bare.gateway.endpoint_template;
  assert.ok(html(<McpView catalog={bare} ws={wsGojo} onToggle={() => {}} />).includes('Every server is at <code>http://127.0.0.1:3100/mcp/&lt;name&gt;</code>'), 'fallback template');
  // overview: a Profile row only when the engine reports the field
  const page = html(<OverviewView overview={overview} session={session} />);
  assert.ok(page.includes('<dt>Profile</dt><dd><code>base</code> <span class="muted">servers at /profile/base/mcp/&lt;name&gt;</span></dd>'));
  assert.equal(count(page, 'gateway serves it'), 2, 'the serving workspace and the serving profile');
  const ov = clone(overview);
  ov.gateway.profile = null;
  for (const p of ov.profiles) delete p.serving;
  const nonePage = html(<OverviewView overview={ov} session={session} />);
  assert.ok(nonePage.includes('<dt>Profile</dt><dd><span class="muted">none (servers at /mcp/&lt;name&gt;)</span></dd>'));
  assert.equal(count(nonePage, 'gateway serves it'), 1, 'only the serving workspace');
  delete ov.gateway.profile;
  assert.ok(!html(<OverviewView overview={ov} session={session} />).includes('<dt>Profile</dt>'), 'older engine: no row');
  const profilesPage = html(<ProfilesView profiles={overview.profiles} workspaces={overview.workspaces} />);
  assert.ok(profilesPage.includes('<th scope="row">base <span class="badge badge-ok">gateway serves it</span></th>'));
  assert.equal(count(profilesPage, 'gateway serves it'), 1);
  assert.equal(count(html(<ProfilesView profiles={ov.profiles} workspaces={ov.workspaces} />), 'gateway serves it'), 0);
  // engine: serving is true only when name AND real dir match, so a served profile can have zero true rows
  // (cli not passing --profile-dir yet) or, for two rows with the same name and real dir, more than one
  const zero = clone(overview);
  for (const p of zero.profiles) p.serving = false;
  const zeroPage = html(<OverviewView overview={zero} session={session} />);
  assert.ok(zeroPage.includes('<dt>Profile</dt><dd><code>base</code>'), 'the Profile row still names the served profile');
  assert.equal(count(zeroPage, 'gateway serves it'), 1, 'only the serving workspace');
  const two = clone(overview);
  two.profiles.push({ ...two.profiles[0], used_by: [] });
  assert.equal(count(html(<ProfilesView profiles={two.profiles} workspaces={two.workspaces} />), 'gateway serves it'), 2);
});

// ---- Docs view --------------------------------------------------------------------
const API_DOC = { area: 'context', session: null, path: 'repos/shop/api/README.md' };
const DRAFT_DOC = { ...API_DOC, area: 'draft', session: 'api-docs' };
const docRoute = (rest = {}) => ({ page: 'docs', workspace: 'shop', repository: null, doc: null, heading: null, ...rest });
const markdownHtml = (text, doc = API_DOC) =>
  html(<DocumentBody tree={docsShop} workspace="shop" doc={doc} content={{ front: null, tokens: lex(text) }} />);

test('fixtures docs*.json match GET /docs and /docs/<ws>', () => {
  keys(docsList, ['schema', 'workspaces'], 'docs');
  for (const w of docsList.workspaces) keys(w, ['name'], 'docs.workspaces');
  keys(docsShop, ['schema', 'workspace', 'truncated', 'context', 'wiki', 'drafts'], 'docs-shop');
  for (const area of ['context', 'wiki']) {
    keys(docsShop[area], ['path', 'files'], area);
    for (const f of docsShop[area].files) keys(f, ['path', 'size'], `${area} ${f.path}`);
  }
  for (const d of docsShop.drafts) {
    keys(d, ['session', 'files'], 'draft');
    for (const f of d.files) { keys(f, ['path', 'size', 'state'], f.path); assert.ok(['new', 'changed', 'deleted'].includes(f.state)); }
  }
});

test('docs routes: workspace, repository, document, draft and heading, there and back', () => {
  assert.deepEqual(parseRoute('#/docs', '/'), docRoute({ workspace: null }));
  assert.deepEqual(parseRoute('#/docs/shop', '/'), docRoute());
  assert.deepEqual(parseRoute('#/docs/shop/repo/shop/api', '/'), docRoute({ repository: 'shop/api' }));
  assert.deepEqual(parseRoute('#/docs/shop/context/a%20b%23c.md#two%20words', '/'), docRoute({ doc: { area: 'context', session: null, path: 'a b#c.md' }, heading: 'two words' }));
  for (const doc of [API_DOC, DRAFT_DOC, { area: 'wiki', session: null, path: 'a%2f#?/ü.md' }]) {
    assert.deepEqual(parseRoute(href.doc('my shop', doc, 'x#y'), '/'), docRoute({ workspace: 'my shop', doc, heading: 'x#y' }));
  }
  for (const bad of ['#/docs/shop/nope/x', '#/docs/shop/context', '#/docs/shop/draft/x', '#/docs/shop/repo/x', '#/docs/%E0%A4%A']) assert.deepEqual(parseRoute(bad, '/'), { page: 'notfound' }, bad);
  assert.deepEqual(parseRoute('#/docsx', '/'), { page: 'notfound' });
});

test('docs client: plain GETs, encoded paths, a document as text', async () => {
  const seen = [];
  const client = createClient({ fetch: async (url, init) => { seen.push([init.method, url]); return new Response('{"not": parsed', { status: 200 }); } });
  assert.equal(await client.document('/docs/my%20shop/context/a%23b.md'), '{"not": parsed');
  assert.deepEqual(seen, [['GET', '/_console/api/v1/docs/my%20shop/context/a%23b.md']]);
  const refused = createClient({ fetch: async () => new Response('{"error":{"code":"too_large","message":"this file is larger than 1 MiB"}}', { status: 413 }) });
  await assert.rejects(refused.document('/docs/shop/context/x.md'), (e) => e instanceof ApiError && e.code === 'too_large');
});

test('the first document: README of a repository, workspace.md, a draft when nothing is merged', () => {
  assert.equal(chosenDocument(docsShop, docRoute()).path, 'workspace.md');
  const own = chosenDocument(docsShop, docRoute({ repository: 'shop/api' }));
  assert.deepEqual([own.area, own.path], ['context', 'repos/shop/api/README.md']);
  const tree = clone(docsShop);
  tree.context.files = [];
  assert.deepEqual([chosenDocument(tree, docRoute({ repository: 'shop/api' })).session, chosenDocument(tree, docRoute()).path], ['api-docs', 'Home.md']);
  assert.equal(chosenDocument(docsShop, docRoute({ repository: 'shop/nothing' })), null);
  assert.equal(chosenDocument(docsShop, docRoute({ doc: { ...DRAFT_DOC, session: 'closed' } })), null, 'the draft of a closed session');
});

test('a page with many links in a large workspace: the documents are listed once', () => {
  const tree = clone(docsShop);
  let reads = 0;
  const files = Array.from({ length: 3000 }, (_, i) => ({ path: `many/${i}.md`, size: 1 }));
  tree.drafts = [{ session: 's', files: [{ path: 'many/7.md', size: 0, state: 'deleted' }, { path: 'constructor.md', size: 1, state: 'new' }] }];
  Object.defineProperty(tree.context, 'files', { get() { reads += 1; return files; } });
  const from = { area: 'context', session: null, path: 'many/0.md' };
  for (let i = 0; i < 20000; i += 1) assert.equal(resolveLink(tree, from, `${i % 3000}.md`).doc.path, `many/${i % 3000}.md`);
  assert.ok(reads <= 2, `listed ${reads} times`);
  const find = (wanted) => findDocument(documents(tree), wanted);
  assert.deepEqual([find({ area: 'context', path: 'many/7.md' }).deletedIn, find({ area: 'draft', session: 's', path: 'many/7.md' })], [['s'], null]);
});

test('links between docs: relative, from the top, into a folder, in a draft; nothing leaves the docs', () => {
  const to = (target, from = API_DOC) => { const r = resolveLink(docsShop, from, target); return r && (r.external || `${r.doc.session || r.doc.area}:${r.doc.path}${r.heading ? `#${r.heading}` : ''}`); };
  assert.equal(to('overview.md#start'), 'context:repos/shop/api/overview.md#start');
  assert.equal(to('./overview.md?x=1'), 'context:repos/shop/api/overview.md');
  assert.equal(to('../web/'), 'context:repos/shop/web/README.md');
  assert.equal(to('/context/glossary.md'), 'context:glossary.md');
  assert.equal(to('../../../../wiki/Home.md'), 'wiki:Home.md');
  assert.equal(to('../../context/workspace.md', { area: 'wiki', session: null, path: 'guides/release.md' }), 'context:workspace.md');
  assert.equal(to('#part'), 'context:repos/shop/api/README.md#part');
  assert.equal(to('errors.md'), null, 'only a draft has it: a merged document does not lead there');
  assert.equal(to('errors.md', DRAFT_DOC), 'api-docs:repos/shop/api/errors.md');
  assert.equal(to('overview.md', DRAFT_DOC), 'context:repos/shop/api/overview.md', 'the session did not change it');
  assert.equal(to('https://docs.example.com/x'), 'https://docs.example.com/x');
  for (const bad of ['../../../../domain.json', '../../../../../../etc/hosts', 'javascript:alert(1)', ' JAVASCRIPT:alert(1)', 'java\nscript:alert(1)', '\u0001javascript:alert(1)', 'data:text/html,x', 'vbscript:x', 'blob:x', 'file:///etc/hosts', '//evil.example/x', '\\\\evil.example\\x', '/\\evil.example', 'https:///x', '', '%E0%A4%A']) {
    assert.equal(to(bad), null, JSON.stringify(bad));
  }
});

test('Markdown page: raw HTML is text, links and images stay in the docs, scripts never become links', () => {
  const text = docsPage.slice(docsPage.indexOf('# API'));
  const out = markdownHtml(text);
  for (const never of ['<script', '<b ', '<b>', 'src="x"', 'javascript:alert(1)"', 'evil.example/', 'img.example.com/a.png" alt', 'style=', 'src="data:', 'a note']) {
    assert.ok(!out.includes(never), never);
  }
  assert.ok(!/<[a-z][^>]*\son[a-z]+=/i.test(out), 'no event handler attribute');
  assert.deepEqual([...out.matchAll(/<a href="([^"]*)"([^>]*)>/g)].map((m) => [m[1], m[2].trim()]), [
    ['#/docs/shop/context/repos/shop/api/overview.md#start', ''],
    ['#/docs/shop/context/repos/shop/web/README.md', ''],
    ['#/docs/shop/wiki/Home.md', ''],
    ['https://docs.example.com/x', 'target="_blank" rel="noopener noreferrer"'],
    ['mailto:team@example.com', 'target="_blank" rel="noopener noreferrer"'],
    ['#/docs/shop/context/repos/shop/api/README.md#tasks', ''],
    ['#/docs/shop/context/glossary.md', ''],
    ['https://img.example.com/a.png', 'target="_blank" rel="noopener noreferrer"'],
  ]);
  assert.deepEqual([...out.matchAll(/<img [^>]*src="([^"]*)"/g)].map((m) => m[1]), ['/_console/api/v1/docs/shop/context/images/map.svg']);
  assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && out.includes('&lt;b onclick=&quot;alert(3)&quot;&gt;html&lt;/b&gt;'), 'shown as the text it is');
  assert.ok(out.includes('<h1 id="doc-api--friends">API &amp; friends</h1>') && out.includes('<h2 id="doc-tasks">') && out.includes('<h2 id="doc-tasks-1">'));
  assert.ok(out.includes('<code>a &amp;amp; &lt;b&gt;</code>'), 'code is shown as written');
  assert.ok(out.includes('<td class="align-right">1</td>') && out.includes('a<br/>b') && out.includes('<th scope="col" class="align-left">Name</th>'));
  assert.ok(out.includes('aria-label="done"') && out.includes('aria-label="not done"'));
  assert.ok(out.includes('Drawing the diagram') && out.includes('flowchart LR'), 'a diagram waits for its worker, source at hand');
});

test('Markdown: entities, deep nesting and odd input', () => {
  assert.equal(decodeEntities('&lt;b&gt; &#65;&#x42; &nope; &constructor; &#0; &#xD800; &amp;lt;'), '<b> AB &nope; &constructor; \ufffd \ufffd &lt;');
  assert.ok(markdownHtml(`${'> '.repeat(300)}deep`).includes('deep'));
  assert.ok(markdownHtml(`# ${'*a **b '.repeat(200)}`).includes('<h1'));
  assert.ok(markdownHtml('').includes('This document is empty.'));
  assert.ok(markdownHtml('[x]: javascript:alert(1)\n\n[x] <javascript:alert(1)>').includes('dead-link'));
  const plain = html(<DocumentBody tree={docsShop} workspace="shop" doc={API_DOC} content={{ text: '<b>x</b>', problem: 'too deep' }} />);
  assert.ok(plain.includes('shown as plain text: too deep') && plain.includes('&lt;b&gt;x&lt;/b&gt;'));
  const front = html(<DocumentBody tree={docsShop} workspace="shop" doc={API_DOC} content={{ front: 'owner: <b>', tokens: lex('x') }} />);
  assert.ok(front.includes('<summary>Front matter</summary>') && front.includes('owner: &lt;b&gt;'));
});

test('docs tree: groups, drafts marked with their session next to the merged document, current page', () => {
  const docs = documents(docsShop);
  const out = html(<DocsTree docs={docs} workspace="shop" current={findDocument(docs, DRAFT_DOC)} />);
  for (const label of ['Workspace', 'Repositories', 'Wiki']) assert.ok(out.includes(`>${label}</h2>`), label);
  assert.equal(count(out, 'draft, not merged'), 2);
  assert.equal(count(out, 'aria-current="page"'), 1);
  const merged = out.indexOf('href="#/docs/shop/context/repos/shop/api/README.md"');
  const draft = out.indexOf('href="#/docs/shop/draft/api-docs/repos/shop/api/README.md" aria-current="page"');
  assert.ok(merged > 0 && draft > merged && !out.slice(merged + 5, draft).includes('href='), 'the draft follows its merged version');
  assert.ok(/<details open=""><summary>api<\/summary>/.test(out) && /<details><summary>web<\/summary>/.test(out), 'open where the current document is');
  assert.ok(out.startsWith('<nav class="docs-tree" aria-label="Documents">'));
});

test('docs: a document that a session deletes is marked, and stays the merged one', () => {
  const docs = documents(docsShop);
  const doc = findDocument(docs, { area: 'context', path: 'repos/shop/api/overview.md' });
  assert.deepEqual([doc.deletedIn, findDocument(docs, { ...DRAFT_DOC, path: doc.path })], [['api-docs'], null]);
  const out = html(<DocsTree docs={docs} workspace="shop" current={null} />);
  assert.equal(count(out, 'deleted in draft'), 1);
  assert.match(out, /overview\.md<span class="draft-note"> <span class="badge badge-warn">deleted in draft<\/span> api-docs<\/span><\/a>/);
  assert.ok(html(<VersionNote docs={docs} doc={doc} workspace="shop" />).includes('<strong>deleted in draft</strong> · docs session api-docs'));
});

test('docs page: version notes, workspace picker, nothing to show', () => {
  const docs = documents(docsShop);
  const draftNote = html(<VersionNote docs={docs} doc={findDocument(docs, DRAFT_DOC)} workspace="shop" />);
  assert.ok(draftNote.includes('<strong>draft, not merged</strong> · docs session api-docs') && draftNote.includes('href="#/docs/shop/context/repos/shop/api/README.md"'));
  assert.ok(html(<VersionNote docs={docs} doc={findDocument(docs, { ...DRAFT_DOC, path: 'repos/shop/api/errors.md' })} workspace="shop" />).includes('there is no merged version yet'));
  assert.ok(html(<VersionNote docs={docs} doc={findDocument(docs, API_DOC)} workspace="shop" />).includes('href="#/docs/shop/draft/api-docs/repos/shop/api/README.md"'));
  assert.equal(html(<VersionNote docs={docs} doc={findDocument(docs, { area: 'context', path: 'workspace.md' })} workspace="shop" />), '');
  const view = (names, tree = docsShop, route = docRoute()) => html(<DocsView names={names} workspace="shop" tree={tree} route={route} client={{}} />);
  assert.ok(view(['platform', 'shop']).includes('<option value="shop" selected="">shop</option>') && !view(['shop']).includes('<select'));
  assert.ok(view(['shop'], { ...docsShop, truncated: true }).includes('more files than this view lists'));
  assert.ok(html(<NoDocument route={docRoute({ repository: 'shop/new' })} />).includes('gojo docs shop/new'));
  assert.ok(view(['shop'], docsShop, docRoute({ doc: { ...DRAFT_DOC, session: 'closed' } })).includes('its docs session is closed'));
});

test('diagram: an image with a size and its source, or the reason and the source', () => {
  const ok = html(<DiagramView source="a <b>" image={{ src: 'data:image/svg+xml,x', width: 10, height: 20 }} error={null} />);
  assert.ok(ok.includes('<img src="data:image/svg+xml,x" width="10" height="20" alt="Mermaid diagram; its source follows"/>') && ok.includes('a &lt;b&gt;') && !ok.includes('<details open'));
  const bad = html(<DiagramView source="nope" image={null} error="line 1" />);
  assert.ok(bad.includes('could not be drawn: line 1') && bad.includes('<details open=""'));
});

test('Mermaid worker: hostile sources give an SVG without script, HTML or outside reference', async () => {
  const hostile = [
    '%%{init: {"securityLevel":"loose","htmlLabels":true,"themeCSS":"* { background: url(https://evil.example/x) }"}}%%\nflowchart LR\n  a["<img src=x onerror=alert(1)>"] --> b["<script>alert(1)</script>"]\n  click a "javascript:alert(1)"\n  click b call alert(1)',
    'sequenceDiagram\n  participant A as <b onclick="alert(1)">A</b>\n  link A: x @ javascript:alert(1)\n  A->>A: <iframe src="https://evil.example"></iframe>',
    'classDiagram\n  class A\n  link A "https://evil.example" "x"\n  callback A "alert"',
  ];
  for (const source of hostile) {
    let svg = '';
    try { ({ svg } = await draw('t1', source, false)); } catch (error) { assert.ok(error.message); continue; } // refused is fine too
    assert.ok(svg.startsWith('<svg'), svg.slice(0, 80));
    // a web link stays as an <a>, which does nothing in an image; no other address may be left
    const rest = svg.replace(/<a href="https:\/\/evil\.example"[^>]*>/g, '');
    assert.ok(!/<(?:script|foreignObject|iframe|img)\b|<[^>]*\son[a-z]+\s*=|(?:href|src)\s*=\s*"(?!#)|url\(\s*["']?(?:https?:|\/\/)/i.test(rest), source);
  }
  const { svg, width, height } = await draw('t2', 'flowchart LR\n  a --> b', true);
  assert.ok(svg.includes('</svg>') && width > 0 && height > 0);
  await assert.rejects(draw('t3', 'flowchart LR\n  a -->', false));
});

test('an image that is not drawn: the reason and a link to the file, never the image', () => {
  const shown = html(<Picture src="/x/a.svg" alt="Flow" lazy />);
  assert.ok(shown.includes('<img') && shown.includes('loading="lazy"') && !shown.includes('download'));
  const refused = html(<Picture src="/x/a.svg" alt="Flow" problem="its references add more than 10,000 shapes" />);
  assert.ok(!refused.includes('<img') && refused.includes('not drawn: its references add more than 10,000 shapes')
    && refused.includes('href="/x/a.svg?download"') && refused.includes('Download Flow'), refused);
});

test('workers: one job at a time, a stuck or broken one is replaced', async () => {
  const made = [];
  class FakeWorker {
    constructor(url) { this.url = url; this.ended = false; made.push(this); }
    terminate() { this.ended = true; }
    postMessage(data) {
      if (data.text === 'break') queueMicrotask(() => this.onerror({}));
      else if (data.text === 'refuse') queueMicrotask(() => this.onmessage({ data: { id: data.id, error: 'no' } }));
      else if (data.text !== 'hang') queueMicrotask(() => { this.onmessage({ data: { id: -1 } }); this.onmessage({ data: { id: data.id, tokens: [data.text] } }); });
    }
  }
  const saved = { Worker: globalThis.Worker, setTimeout: globalThis.setTimeout };
  globalThis.Worker = FakeWorker;
  try {
    const [a, b] = await Promise.all([askWorker('markdown', { text: 'a' }), askWorker('markdown', { text: 'b' })]);
    assert.deepEqual([a.tokens, b.tokens, made.length, made[0].url], [['a'], ['b'], 1, '/markdown.js'], 'one worker, reused, started when first needed');
    await assert.rejects(askWorker('markdown', { text: 'refuse' }), /no/);
    assert.equal(made.length, 1);
    await assert.rejects(askWorker('markdown', { text: 'break' }), /could not run/);
    assert.ok(made[0].ended);
    globalThis.setTimeout = (fn) => saved.setTimeout(fn, 5);
    await assert.rejects(askWorker('markdown', { text: 'hang' }), /took too long/);
    globalThis.setTimeout = saved.setTimeout;
    assert.ok(made[1].ended);
    assert.deepEqual((await askWorker('markdown', { text: 'c' })).tokens, ['c']);
    assert.equal(made.length, 3);
    const sent = [];
    made[2].postMessage = (data) => { sent.push(data.text); setImmediate(() => made[2].onmessage({ data: { id: data.id, tokens: [] } })); };
    let here = true;
    const jobs = ['shown', 'left', 'left too'].map((text) => askWorker('markdown', { text }, () => here));
    await new Promise((resolve) => { queueMicrotask(() => queueMicrotask(resolve)); });
    here = false; // the page is left while the first one runs
    const ends = await Promise.allSettled([...jobs, askWorker('markdown', { text: 'next page' })]);
    assert.deepEqual([sent, ends.map((e) => e.status)], [['shown', 'next page'], ['fulfilled', 'rejected', 'rejected', 'fulfilled']]);
  } finally { Object.assign(globalThis, saved); }
});

test('shell: Docs in the menu only when the gateway serves it, and no read-only note there', () => {
  const nav = (s, page) => html(<Shell session={s} route={{ page }} onLogout={() => {}} readOnly="read-only-session"><p>x</p></Shell>);
  assert.ok(nav(session, 'docs').includes('href="#/docs" aria-current="page"'));
  assert.ok(!nav({ ...session, features: { ...session.features, docs: undefined } }, 'overview').includes('#/docs'));
  assert.equal(nav(session, 'docs').includes(html(<ReadOnlyBanner reason="read-only-session" />)), false);
  assert.ok(nav(session, 'overview').includes(html(<ReadOnlyBanner reason="read-only-session" />)));
});
