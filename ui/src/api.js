// Hand-written client for the console API (docs/reference/console.md, plan section 3).
// Every call is same-origin and cookie-authenticated. Writes carry this tab's CSRF
// token (handed over once in the login redirect's #csrf= fragment, see csrf.js; GET
// /session never returns it) plus X-Requested-With, which forces a CORS preflight that
// the gateway never answers for a foreign origin. Without a token, or once the gateway
// rejects it, the client is read-only: it never fetches or retries a token by itself.

export const API_BASE = '/_console/api/v1';

export class ApiError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

const enc = encodeURIComponent;

/**
 * @param {object} [options]
 * @param {typeof fetch} [options.fetch] fetch implementation (tests pass a fake)
 * @param {string|null} [options.csrf] this tab's write token; null means read-only
 * @param {(error: ApiError) => void} [options.onUnauthorized] called when the session is gone
 * @param {(error: ApiError) => void} [options.onCsrfRejected] called once the gateway refuses the token
 */
export function createClient(options = {}) {
  const doFetch = options.fetch || ((url, init) => globalThis.fetch(url, init));
  const onUnauthorized = options.onUnauthorized || (() => {});
  const onCsrfRejected = options.onCsrfRejected || (() => {});
  let csrf = typeof options.csrf === 'string' && options.csrf ? options.csrf : null;
  let session = null;

  async function request(method, url, body, as = 'json') {
    const headers = { Accept: as === 'text' ? 'text/plain' : 'application/json' };
    const init = { method, headers, credentials: 'same-origin', cache: 'no-store' };
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      headers['X-Requested-With'] = 'gojo-console';
      headers['X-Gojo-CSRF'] = csrf;
      init.body = JSON.stringify(body ?? {});
    }
    let res;
    try {
      res = await doFetch(url, init);
    } catch {
      throw new ApiError('network', 'The gateway did not answer. It may have stopped: check gojo mcp status in a terminal.', 0);
    }
    let data = null;
    const text = await res.text();
    if (res.ok && as === 'text') return text;
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (!res.ok) {
      const err = data && typeof data === 'object' && data.error && typeof data.error === 'object' ? data.error : null;
      const code = err && typeof err.code === 'string' ? err.code : res.status === 401 ? 'unauthorized' : `http_${res.status}`;
      const message = err && typeof err.message === 'string' ? err.message : `The gateway answered HTTP ${res.status}.`;
      const error = new ApiError(code, message, res.status);
      if (code === 'unauthorized') onUnauthorized(error);
      throw error;
    }
    if (data === null || typeof data !== 'object') {
      throw new ApiError('bad_response', 'The gateway sent a response the console cannot read.', res.status);
    }
    return data;
  }

  async function loadSession() {
    session = await request('GET', `${API_BASE}/session`);
    return session;
  }

  async function post(path, body) {
    if (!csrf) throw new ApiError('read_only', 'This tab is read-only. Run gojo console open to make changes.', 0);
    try {
      return await request('POST', `${API_BASE}${path}`, body);
    } catch (error) {
      // Usually a newer sign-in replaced this browser's cookie. Drop the token and go
      // read-only; only a fresh gojo console open hands out a new one.
      if (error instanceof ApiError && error.code === 'csrf' && csrf) {
        csrf = null;
        onCsrfRejected(error);
      }
      throw error;
    }
  }

  return {
    session: loadSession,
    get current() { return session; },
    get canWrite() { return csrf !== null; },
    forgetCsrf() { csrf = null; },
    overview: () => request('GET', `${API_BASE}/overview`),
    workspace: (name) => request('GET', `${API_BASE}/workspaces/${enc(name)}`),
    catalog: () => request('GET', '/mcp'),
    // The Docs view (read-only). A document comes as plain text; the page never renders HTML from it.
    docs: () => request('GET', `${API_BASE}/docs`),
    docsTree: (ws) => request('GET', `${API_BASE}/docs/${enc(ws)}`),
    document: (file) => request('GET', `${API_BASE}${file}`, undefined, 'text'),
    job: (id) => request('GET', `${API_BASE}/jobs/${enc(id)}`),
    runDoctor: (ws) => post(`/workspaces/${enc(ws)}/doctor`, {}),
    setClient: (ws, server, client, enabled) =>
      post(`/workspaces/${enc(ws)}/mcp/${enc(server)}/clients/${enc(client)}`, { enabled: Boolean(enabled) }),
    syncClients: (ws) => post(`/workspaces/${enc(ws)}/mcp/clients/sync`, {}),
    refresh: (ws) => post(`/workspaces/${enc(ws)}/refresh`, {}),
    // Stores or removes MCP server variables in the user's credential store. The value
    // travels only in this request body: never in a URL, storage, a log or an error.
    setEnv: (ws, name, value) => post(`/workspaces/${enc(ws)}/env`, { set: { [name]: value } }),
    clearEnv: (ws, name) => post(`/workspaces/${enc(ws)}/env`, { clear: [name] }),
    logout: () => post('/logout', {}),
  };
}

/** POST /doctor answers with the doctor object, bare or wrapped as {schema, doctor}. */
export function doctorFrom(response) {
  if (response && typeof response === 'object' && response.doctor && typeof response.doctor === 'object') return response.doctor;
  if (response && typeof response === 'object' && Array.isArray(response.checks)) return response;
  return null;
}
