// The organization-neutral engine ships with gojo (HERE/mcp/engine.py); the
// routes, policy and credentials contract come from the active profile's
// mcp-catalog.json. One host gateway serves every workspace:
//   engine      ~/.local/share/gojo/gateway/engine.py   (installed copy)
//   runtime     ~/.local/share/gojo/mcp/logs/           (never a workspace)
// Credentials reach the gateway only through its launch environment, and only
// those of the routes the workspace selects (domain.json mcp.servers).
// Keeping runtime state out of the workspace means deleting a workspace can
// never orphan the gateway, and `mcp down` can always find what it started.
import path from 'node:path';
import { cfg, gatewayBase, HERE, stateDir } from '../core/env.mjs';
export const GATEWAY_SCRIPT = 'engine.py';

export const mcpMode = () => 'host';

export const mcpPort = () => Number(cfg('GOJO_MCP_PORT', '3100'));

export const engineSource = () => path.join(HERE, 'mcp', GATEWAY_SCRIPT);

export const gatewayHome = () => path.join(stateDir(), 'gateway');

export const gatewayRunDir = () => path.join(stateDir(), 'mcp');

/**
 * Route addresses (0.39): /profile/<profile>/mcp/<name> is canonical; /mcp/<name>
 * and the deprecated single-segment /<name> alias still reach the same route.
 * A profile segment is a simple name of at most 64 characters, the engine's
 * PROFILE_URL_RE (--profile-name refuses anything else); every character is
 * RFC 3986 unreserved, so it goes into URLs and client configs unescaped.
 */
export const PROFILE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The path of route `name`: the profile form when `profile` is given, else /mcp/<name>. */
export const gatewayRoutePath = (name, profile = null) => (profile ? `/profile/${profile}/mcp/${name}` : `/mcp/${name}`);

/**
 * Which address form the raw path `pathname` is for route `name`, matched
 * exactly like the engine's _owned_route_url: { form: 'profile', profile },
 * { form: 'mcp' }, { form: 'legacy' } (/<name>), or null. Nothing is decoded or
 * normalized and a trailing slash is not ignored, so a dot segment, a %-escape
 * or another spelling never matches.
 */
export function gatewayRouteForm(pathname, name) {
  const p = String(pathname);
  if (p === `/mcp/${name}`) return { form: 'mcp', profile: null };
  if (p === `/${name}`) return { form: 'legacy', profile: null };
  const parts = p.split('/');
  if (parts.length === 5 && parts[0] === '' && parts[1] === 'profile' && PROFILE_SEGMENT_RE.test(parts[2])
    && parts[3] === 'mcp' && parts[4] === name) return { form: 'profile', profile: parts[2] };
  return null;
}

const LOOPBACK_AUTHORITY_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?$/;

/**
 * { host, port, path } of a URL spelled the way gojo writes gateway URLs:
 * lowercase http, a loopback host (no userinfo), an optional port, a path and
 * no query or fragment (not even an empty one); null for anything else, and
 * for a path the URL parser would change (dot segments, re-encoding). Read
 * from the raw string, so it agrees with the engine's raw-string matching.
 */
export function gatewayUrlParts(value) {
  if (typeof value !== 'string') return null;
  const m = /^http:\/\/([^/?#]*)(\/[^?#]*)$/.exec(value);
  const authority = m && LOOPBACK_AUTHORITY_RE.exec(m[1]);
  if (!authority) return null;
  try { if (new URL(value).pathname !== m[2]) return null; } catch { return null; }
  return { host: authority[1], port: authority[2] || '80', path: m[2] };
}

/** Where a running gateway serves the combined MCP manifest (the engine also answers /.well-known/gojo-mcp-manifest.json). */
export const MANIFEST_URL_PATH = '/manifest.json';
export const gatewayManifestUrl = () => `${gatewayBase()}${MANIFEST_URL_PATH}`;

export const gatewayLogDir = () => path.join(gatewayRunDir(), 'logs');

export const gatewayPidFile = () => path.join(gatewayLogDir(), 'custom-mcps.pid');
