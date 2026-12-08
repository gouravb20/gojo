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

/** Where a running gateway serves the combined MCP manifest (the engine also answers /.well-known/gojo-mcp-manifest.json). */
export const MANIFEST_URL_PATH = '/manifest.json';
export const gatewayManifestUrl = () => `${gatewayBase()}${MANIFEST_URL_PATH}`;

export const gatewayLogDir = () => path.join(gatewayRunDir(), 'logs');

export const gatewayPidFile = () => path.join(gatewayLogDir(), 'custom-mcps.pid');
