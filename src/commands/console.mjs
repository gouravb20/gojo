// gojo console [open|url]: the browser console of the running gateway.
//
// open  asks the running gateway for a one-time sign-in code (POST
//       /__control/console-login with the Bearer token), opens
//       http://127.0.0.1:<port>/_console/login?code=<code> in the browser, and
//       prints only the clean console URL. The code is single use and expires
//       after 60 s; the browser trades it for an HttpOnly session cookie that
//       never holds the gateway token. Neither the code nor the token is printed.
// url   prints the console URL and whether the gateway runs. No credential.
// api   hidden plumbing for the gateway (src/console/ops.mjs).
import { fail, note, say, warn } from '../cli/output.mjs';
import { gatewayBase } from '../core/env.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const START_HINT = 'start it with gojo mcp up (MCP servers) or gojo artifacts up (artifacts only)';
const RESTART_HINT = 'the running gateway predates the console; gojo mcp restart applies it';
const AUTH_OFF_HINT = 'the console needs client auth, which is off on this gateway (GOJO_MCP_REQUIRE_TOKEN=0); unset it and run gojo mcp restart';

/** The gateway's origin (no trailing slash); the console is served on a loopback gateway only. */
function consoleOrigin() {
  let url;
  try { url = new URL(gatewayBase()); } catch { return fail(`GOJO_MCP_GATEWAY is not a URL: ${gatewayBase()}`); }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (url.protocol !== 'http:' || !LOOPBACK.has(host)) fail(`the console is served only by a loopback gateway (this one is ${url.origin})`);
  return url.origin;
}

/** Why the running gateway serves no console, or null when it does. */
function consoleUnavailable(info) {
  if (!info) return 'the gateway did not answer its status request (gojo mcp status, gojo mcp logs)';
  if (info.auth_required === false) return AUTH_OFF_HINT;
  if (!info.features || typeof info.features !== 'object' || !Object.hasOwn(info.features, 'console')) return RESTART_HINT;
  if (info.features.console !== true) return 'the console is disabled on this gateway (GOJO_MCP_CONSOLE=0, a non-loopback bind, or its files failed verification; gojo mcp logs says which)';
  return null;
}

async function consoleOpen() {
  // openInBrowser is the shared opener (the same one gojo artifacts open uses).
  const { gatewayControl, gatewayToken, gwInfo, gwRequest, gwRunning, openInBrowser } = await import('../mcp/control.mjs');
  const origin = consoleOrigin();
  const t = gatewayControl();
  if (!gwRunning(t)) fail(`the gateway is not running; ${START_HINT}, then run gojo console open`);
  const unavailable = consoleUnavailable(await gwInfo(t));
  if (unavailable) fail(unavailable);
  const token = gatewayToken();
  if (!token) fail('the gateway token is not readable; gojo mcp restart creates one');
  const r = await gwRequest(t, 'POST', '/__control/console-login', '{}', 10, { Authorization: `Bearer ${token}` });
  let body = null;
  try { body = JSON.parse(r.text); } catch { /* not JSON: an older engine or another listener */ }
  // The engine names why it refused (console disabled, client auth off); an
  // engine without the endpoint answers a bare 404/405.
  const reason = typeof body?.error?.message === 'string' ? body.error.message.slice(0, 300) : '';
  if (r.status === 403) fail(body?.error?.code === 'auth_off' || !reason ? AUTH_OFF_HINT : `the gateway refused a console sign-in: ${reason}`);
  if (r.status === 404 || r.status === 405) fail(reason && body?.error?.code !== 'not_found' ? `the console is unavailable: ${reason}` : RESTART_HINT);
  if (r.status !== 200) fail(`the gateway refused a console sign-in (${r.status ? `HTTP ${r.status}` : r.error || 'no answer'}); gojo mcp logs says why`);
  const code = body?.code;
  // Only URL-safe characters: the code goes on an opener's command line (cmd /c start on Windows).
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(code)) fail('the gateway answered without a usable sign-in code; gojo mcp restart, then try again');
  const url = `${origin}/`;
  if (!(await openInBrowser(`${origin}/_console/login?code=${code}`))) {
    warn(`could not open a browser here. The one-time sign-in link is never printed: run gojo console open in a desktop session on this machine (console: ${url})`);
    process.exitCode = 1;
    return;
  }
  say(`opened ${url}`);
  note('signed in for up to 8 hours (30 minutes idle); gojo mcp restart signs every browser out');
}

async function consoleUrl() {
  const { gatewayControl, gwInfo, gwRunning } = await import('../mcp/control.mjs');
  const origin = consoleOrigin();
  const t = gatewayControl();
  const running = gwRunning(t);
  say(`${origin}/`);
  if (!running) { note(`gateway: not running; ${START_HINT}`); return; }
  const unavailable = consoleUnavailable(await gwInfo(t));
  note(unavailable ? `gateway: running; console unavailable: ${unavailable}` : 'gateway: running; gojo console open signs a browser in');
}

/** gojo console [open|url] (and the hidden `console api <op>`). */
export async function run(opts) {
  const [sub = 'open'] = opts.positionals;
  if (sub === 'api') return (await import('../console/ops.mjs')).runApi(opts);
  if (opts.api !== undefined) fail('--api is only valid with gojo console api');
  if (sub === 'open') return consoleOpen();
  if (sub === 'url') return consoleUrl();
  return fail(`unknown console subcommand: ${sub} (open|url)`);
}
