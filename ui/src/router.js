// Hash routes only: the gateway serves the shell at exactly / and /mcp, so every
// deeper view lives after the #, and no new server path can shadow an MCP route.

export function parseRoute(hash, pathname) {
  const raw = String(hash || '').replace(/^#/, '');
  if (!raw) return /^\/mcp\/?$/.test(String(pathname || '')) ? { page: 'mcp' } : { page: 'overview' };
  // the login hand-over (#csrf=…) is stripped on boot; never route on it
  if (raw.startsWith('csrf=')) return { page: 'overview' };
  const parts = raw.replace(/^\/+/, '').split('/').filter((part) => part !== '');
  if (parts.length === 0) return { page: 'overview' };
  if (parts.length === 1 && parts[0] === 'mcp') return { page: 'mcp' };
  if (parts.length === 2 && parts[0] === 'mcp') {
    // #/mcp/<server>: the MCP page, scrolled to that server's variables
    let server;
    try { server = decodeURIComponent(parts[1]); } catch { return { page: 'notfound' }; }
    if (server) return { page: 'mcp', server };
  }
  if (parts.length === 1 && parts[0] === 'profiles') return { page: 'profiles' };
  if (parts.length === 2 && parts[0] === 'workspaces') {
    let name;
    try { name = decodeURIComponent(parts[1]); } catch { return { page: 'notfound' }; }
    if (name) return { page: 'workspace', name };
  }
  return { page: 'notfound' };
}

export const href = {
  overview: () => '#/',
  mcp: (server) => (server ? `#/mcp/${encodeURIComponent(server)}` : '#/mcp'),
  profiles: () => '#/profiles',
  workspace: (name) => `#/workspaces/${encodeURIComponent(name)}`,
};
