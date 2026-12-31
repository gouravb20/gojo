// Opening the Docs view of the gateway console (gojo docs view). Like gojo console
// open and gojo artifacts open it needs a running gateway, asks it for a one-time
// sign-in code (single use, 60 seconds) and opens the browser with that code; the
// gateway token never goes into a URL, onto a command line or onto the screen. It
// never starts, stops or restarts a gateway.
import { fail, note, say, warn } from '../cli/output.mjs';
import { gatewayBase } from '../core/env.mjs';

const RESTART = 'gojo mcp restart';

/** Make sure the gateway serves this workspace's docs, then open the view at `ref` (group/repo or null) in the browser. */
export async function openDocsView(ws, ref = null) {
  if (ref !== null && !/^(?!(?:.*\/)?\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)+$/.test(String(ref))) fail(`not a repository: ${JSON.stringify(ref)} (use group/repo)`);
  const { gatewayControl, gwControl, gwInfo, gwRunning, openInBrowser } = await import('../mcp/control.mjs');
  const { gatewayWorkspaceName, workspaceDocs, writeArtifactsMap } = await import('../mcp/artifacts.mjs');
  if (!workspaceDocs(ws)) fail('this workspace has no usable context folder or wiki (context.source and wiki.path in domain.json)');
  const target = gatewayControl();
  if (!gwRunning(target)) fail('the MCP gateway is not running; start it with gojo mcp up (MCP servers) or gojo artifacts up (no MCP servers), then run gojo docs view');
  const info = await gwInfo(target);
  if (!info) fail(`the running gateway did not answer with this client-auth setting; ${RESTART} applies it`);
  if (info.auth_required === false) fail(`the Docs view needs client auth, which is off on this gateway (GOJO_MCP_REQUIRE_TOKEN=0); unset it and run ${RESTART}`);
  if (typeof info.features?.docs !== 'boolean') fail(`the running gateway is too old for the Docs view; run ${RESTART}`);
  if (!info.features.docs) fail('the Docs view is off on this gateway: its console is disabled (GOJO_MCP_CONSOLE=0, a non-loopback bind, or its files failed verification; gojo mcp logs says which)');
  // This workspace, or a docs session, may be new since the gateway started: the engine reads the list again.
  writeArtifactsMap(ws);
  const name = gatewayWorkspaceName(ws);
  const r = await gwControl('/__control/console-login', { dest: 'docs', workspace: name, ...(ref ? { repository: ref } : {}) });
  const reason = typeof r.json?.error?.message === 'string' ? r.json.error.message.slice(0, 300) : '';
  if (r.noToken) fail(`the gateway token is not readable; ${RESTART} creates one`);
  if (r.status !== 200) fail(`the gateway refused a sign-in: ${reason || (r.status ? `HTTP ${r.status}` : r.error || 'no answer')}; gojo mcp logs says why`);
  const code = r.json?.code;
  // Only URL-safe characters: the code goes on an opener's command line (cmd /c start on Windows).
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(code)) fail(`the gateway answered without a usable sign-in code; ${RESTART}, then try again`);
  const base = gatewayBase().replace(/\/+$/, '');
  const url = `${base}/#/docs/${name}${ref ? `/repo/${ref}` : ''}`;
  if (!openInBrowser(`${base}/_console/login?code=${code}`)) {
    warn(`could not open a browser here. The one-time sign-in link is never printed: run gojo docs view in a desktop session on this machine (docs: ${url})`);
    process.exitCode = 1;
    return;
  }
  say(`opened ${url}`);
  note('read-only; signed in for up to 8 hours (30 minutes idle)');
}
