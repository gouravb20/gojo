// Bundled by ui/test/run.mjs. Each test is synchronous or returns a promise.
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import { ApiError, createClient, doctorFrom } from '../src/api.js';
import { addMcpCommand, inWorkspace, selectCommands, shellQuote } from '../src/commands.js';
import { transientError } from '../src/hooks.js';
import { href, parseRoute } from '../src/router.js';
import { applyToCatalog, applyToWorkspace, CLIENTS, toggleChange } from '../src/matrix.jsx';
import { ReadOnlyBanner, Shell, SignedOut } from '../src/app.jsx';
import { CSRF_KEY, forgetCsrf, takeCsrf } from '../src/csrf.js';
import { ErrorNote } from '../src/ui.jsx';
import { McpView } from '../src/pages/mcp.jsx';
import { OverviewView, sameOriginPath } from '../src/pages/overview.jsx';
import { ProfilesView } from '../src/pages/profiles.jsx';
import { JobView, WorkspaceView } from '../src/pages/workspace.jsx';

import catalog from './fixtures/catalog.json';
import clientSet from './fixtures/client-set.json';
import clientsSync from './fixtures/clients-sync.json';
import doctor from './fixtures/doctor.json';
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
  keys(session.features, ['console', 'artifacts', 'bridge', 'console_login_bounce'], 'session.features');
  assert.ok(!JSON.stringify(session).toLowerCase().includes('csrf'), 'the cookie alone never yields the write token');
});

test('fixture overview.json matches GET /overview', () => {
  keys(overview, ['schema', 'gateway', 'artifacts', 'workspaces', 'profiles'], 'overview');
  keys(overview.gateway, ['running', 'pid', 'started_at', 'port', 'fingerprint', 'auth_required', 'mcp_routes', 'unavailable', 'legacy_aliases'], 'overview.gateway');
  keys(overview.artifacts, ['mounted', 'url', 'enabled_pref', 'folder'], 'overview.artifacts');
  for (const w of overview.workspaces) keys(w, ['name', 'path', 'team', 'default', 'serving', 'profile', 'valid'], `workspace ${w.name}`);
  for (const p of overview.profiles) keys(p, ['name', 'kind', 'dir', 'used_by'], `profile ${p.name}`);
  assert.equal(overview.workspaces.filter((w) => w.default).length, 1);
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
    keys(ws.mcp, ['servers', 'unknown'], `${where}.mcp`);
    for (const s of ws.mcp.servers) {
      keys(s, ['name', 'kind', 'needed', 'configured', 'missing', 'unavailable', 'enabled', 'registered'], `${where} server ${s.name}`);
      clientMap(s.enabled, `${s.name}.enabled`);
      clientMap(s.registered, `${s.name}.registered`);
    }
    if (ws.doctor !== null) checkDoctor(ws.doctor, `${where}.doctor`);
  }
});

test('fixture catalog.json matches GET /mcp', () => {
  keys(catalog, ['schema', 'gateway', 'workspace', 'clients', 'servers', 'warnings'], 'catalog');
  keys(catalog.gateway, ['base', 'endpoint_template', 'auth_required', 'fingerprint', 'engine_sha256'], 'catalog.gateway');
  keys(catalog.workspace, ['name'], 'catalog.workspace');
  assert.deepEqual(catalog.clients, CLIENTS);
  for (const s of catalog.servers) {
    keys(s, ['name', 'url', 'legacy_url', 'kind', 'served', 'unavailable', 'selected', 'configured', 'required_env', 'tools', 'bundle', 'clients'], `server ${s.name}`);
    assert.equal(s.url, `${catalog.gateway.base}/mcp/${s.name}`);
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
});

test('no fixture carries a credential-shaped field', () => {
  const banned = new Set(['env', 'headers', 'command', 'args', 'token', 'user_config', 'sha256', 'upstream']);
  const visit = (value, where) => {
    if (Array.isArray(value)) value.forEach((v, i) => visit(v, `${where}[${i}]`));
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        assert.ok(!banned.has(k), `${where}.${k} must never be served`);
        visit(v, `${where}.${k}`);
      }
    }
  };
  for (const [name, doc] of Object.entries({ session, overview, catalog, wsGojo, wsShop, jobSucceeded })) visit(doc, name);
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
    'missing credentials: JIRA_API_TOKEN', 'deprecated', 'gojo 0.37.0', 'Open artifacts', 'default', 'gateway serves it',
    'missing or invalid', '/home/dev/scratch/old sandbox', 'used by gojo', 'not used']) {
    assert.ok(out.includes(text), `overview shows ${text}`);
  }
  assert.ok(out.includes('href="/artifacts/"'));
  assert.ok(out.includes('href="#/workspaces/old-sandbox"'));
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
    'JIRA_API_TOKEN', 'needs credentials', 'cd /home/dev/work/gojo', 'gojo add-mcp jira',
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
});

test('workspace page: incomplete setup, lock problems, no doctor yet', () => {
  const out = html(<WorkspaceView ws={wsShop} />);
  for (const text of ['incomplete', 'drifted', 'gojo setup', 'gojo sync', 'locked at 1f2e3d4', 'cd /home/dev/work/shop',
    'gojo add-mcp github', 'No doctor run yet', 'release/2026.12', 'still registered', 'not registered yet']) {
    assert.ok(out.includes(text), `shop shows ${text}`);
  }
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

test('MCP servers page: endpoints, states, tools, commands and the client matrix', () => {
  const out = html(<McpView catalog={catalog} ws={wsGojo} onToggle={() => {}} />);
  for (const text of ['MCP servers', 'http://127.0.0.1:3100/mcp/&lt;name&gt;', 'http://127.0.0.1:3100/mcp/bigquery', 'Copy URL',
    'deprecated alias http://127.0.0.1:3100/bigquery', 'no legacy alias (reserved name)', 'missing credentials: JIRA_API_TOKEN',
    'allow-list', 'all upstream tools', 'bundle bigquery-mcp 1.2.0 (node)', 'variables: JIRA_API_TOKEN, JIRA_URL',
    'cd /home/dev/work/gojo', 'gojo add-mcp jira', 'wiki no longer selected', 'gojo mcp restart', 'deselected',
    'Serving workspace', 'href="#/workspaces/gojo"', 'all workspaces', 'this workspace', 'not registered yet']) {
    assert.ok(out.includes(text), `mcp page shows ${text}`);
  }
  assert.equal(count(out, 'role="switch"'), 16, 'wiki (deselected) has no toggles');
  assert.equal(count(out, 'checked=""'), 14);
  assert.ok(!out.includes('disabled=""'));
});

test('MCP servers page without a manifest or workspace detail is read-only', () => {
  const bare = { ...catalog, workspace: null };
  const out = html(<McpView catalog={bare} ws={null} onToggle={() => {}} />);
  assert.ok(out.includes('read-only') && out.includes('gojo mcp clients'));
  assert.equal(count(out, 'role="switch"'), count(out, 'disabled=""'), 'every toggle disabled');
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
  assert.ok(o.includes('No workspaces are registered') && o.includes('default') && o.includes('none set'));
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
  assert.equal(count(mcp, 'role="switch"'), count(mcp, 'disabled=""'));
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
  const cat = clone(catalog);
  cat.servers[1].unavailable = img;
  cat.servers[1].url = 'javascript:alert(1)';
  cat.warnings = [evil];
  const pages = [
    html(<OverviewView overview={ov} session={session} />),
    html(<WorkspaceView ws={ws} state={{ job, error: new ApiError(evil, img, 500) }} />),
    html(<McpView catalog={cat} ws={ws} onToggle={() => {}} />),
    html(<ProfilesView profiles={ov.profiles} workspaces={ov.workspaces} />),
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
