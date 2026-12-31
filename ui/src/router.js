// Hash routes only: the gateway serves the shell at exactly / and /mcp, so every
// deeper view lives after the #, and no new server path can shadow an MCP route.

/**
 * #/docs[/<workspace>[/repo/<group>/<repo> | /context/<path> | /wiki/<path> | /draft/<session>/<path>]][#<heading>]
 */
function docsRoute(raw) {
  const cut = raw.indexOf('#');
  let parts;
  let heading = null;
  try {
    parts = (cut < 0 ? raw : raw.slice(0, cut)).split('/').filter((part) => part !== '').slice(1).map(decodeURIComponent);
    if (cut >= 0) heading = decodeURIComponent(raw.slice(cut + 1)) || null;
  } catch { return { page: 'notfound' }; }
  const [workspace = null, area, ...rest] = parts;
  const route = { page: 'docs', workspace, repository: null, doc: null, heading };
  if (!area) return route;
  if (area === 'repo' && rest.length >= 2) return { ...route, repository: rest.join('/') };
  if ((area === 'context' || area === 'wiki') && rest.length) return { ...route, doc: { area, session: null, path: rest.join('/') } };
  if (area === 'draft' && rest.length >= 2) return { ...route, doc: { area, session: rest[0], path: rest.slice(1).join('/') } };
  return { page: 'notfound' };
}

const docParts = (doc) => [doc.area, ...(doc.session ? [doc.session] : []), ...doc.path.split('/')].map(encodeURIComponent).join('/');

export function parseRoute(hash, pathname) {
  const raw = String(hash || '').replace(/^#/, '');
  if (!raw) return /^\/mcp\/?$/.test(String(pathname || '')) ? { page: 'mcp' } : { page: 'overview' };
  // the login hand-over (#csrf=…) is stripped on boot; never route on it
  if (raw.startsWith('csrf=')) return { page: 'overview' };
  if (/^\/*docs(?:[/#]|$)/.test(raw)) return docsRoute(raw);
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
  docs: (workspace) => (workspace ? `#/docs/${encodeURIComponent(workspace)}` : '#/docs'),
  doc: (workspace, doc, heading) =>
    `#/docs/${encodeURIComponent(workspace)}/${docParts(doc)}${heading ? `#${encodeURIComponent(heading)}` : ''}`,
  workspace: (name) => `#/workspaces/${encodeURIComponent(name)}`,
};

/** The API path of a document's content (below /_console/api/v1). */
export const docFile = (workspace, doc) => `/docs/${encodeURIComponent(workspace)}/${docParts(doc)}`;
