import { useCallback } from 'react';
import { href } from '../router.js';
import { addMcpCommand, inWorkspace, RESTART } from '../commands.js';
import { useResource } from '../hooks.js';
import { applyToCatalog, applyToWorkspace, ClientMatrix, CLIENTS, KindBadge, useClientToggles } from '../matrix.jsx';
import { Badge, CopyButton, Empty, ErrorNote, Loading, Section, Terminal } from '../ui.jsx';

function ServerState({ server }) {
  return (
    <span className="badges">
      {server.served ? <Badge tone="ok">served</Badge> : <Badge tone="fail">unavailable</Badge>}
      {server.selected === false ? <Badge tone="warn">deselected</Badge> : null}
      {server.configured === false ? <Badge tone="warn">needs credentials</Badge> : null}
    </span>
  );
}

function Tools({ tools }) {
  if (!tools || tools.count === null || tools.count === undefined) return <span className="muted">all upstream tools</span>;
  return <span>{tools.count}{tools.restricted ? <span className="muted"> (allow-list)</span> : null}</span>;
}

function ServersTable({ servers }) {
  return (
    <div className="table-wrap">
      <table className="servers">
        <thead>
          <tr><th scope="col">Server</th><th scope="col">State</th><th scope="col">Tools</th><th scope="col">Endpoint</th></tr>
        </thead>
        <tbody>
          {servers.map((s) => (
            <tr key={s.name}>
              <th scope="row">
                <code>{s.name}</code> <KindBadge kind={s.kind} />
                {s.bundle ? <span className="row-note">bundle {s.bundle.name} {s.bundle.version}{s.bundle.type ? ` (${s.bundle.type})` : ''}</span> : null}
              </th>
              <td>
                <ServerState server={s} />
                {s.unavailable ? <span className="row-note">{s.unavailable}</span> : null}
                {s.required_env && s.required_env.length ? <span className="row-note">variables: {s.required_env.join(', ')}</span> : null}
              </td>
              <td><Tools tools={s.tools} /></td>
              <td className="endpoint">
                <span className="url-line"><code>{s.url}</code> <CopyButton text={s.url} label="Copy URL" /></span>
                {s.legacy_url
                  ? <span className="row-note">deprecated alias {s.legacy_url}</span>
                  : <span className="row-note">no legacy alias (reserved name)</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Pure view of GET /mcp plus, when available, the serving workspace's detail
 * (registered state per client and the workspace path for commands).
 */
export function McpView({ catalog, ws, wsError, onToggle, pending, feedback }) {
  const servers = catalog.servers || [];
  const clients = Array.isArray(catalog.clients) && catalog.clients.length ? catalog.clients : CLIENTS;
  const wsName = catalog.workspace ? catalog.workspace.name : null;
  const path = ws && ws.workspace ? ws.workspace.path : null;
  const detail = new Map(((ws && ws.mcp && ws.mcp.servers) || []).map((s) => [s.name, s]));
  const rows = servers.filter((s) => s.selected !== false && s.clients).map((s) => ({
    name: s.name,
    enabled: s.clients,
    registered: detail.has(s.name) ? detail.get(s.name).registered : null,
    toggleable: Boolean(wsName),
    note: s.served ? null : 'unavailable here',
  }));
  const needCreds = servers.filter((s) => s.configured === false);
  const deselected = servers.filter((s) => s.selected === false);
  const gw = catalog.gateway || {};
  return (
    <div className="page">
      <h1>MCP servers</h1>
      <p className="subtitle">
        Every server is at <code>{gw.endpoint_template || `${gw.base || ''}/mcp/<name>`}</code>
        {gw.auth_required ? ' and needs the gateway token, which gojo writes into each client for you.' : ' (client auth is off).'}
        {wsName ? <span> Serving workspace <a href={href.workspace(wsName)}>{wsName}</a>.</span> : null}
      </p>
      {(catalog.warnings || []).length ? (
        <div className="alert alert-warn"><ul>{catalog.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></div>
      ) : null}

      <Section title="Servers" id="servers">
        {servers.length ? <ServersTable servers={servers} /> : <Empty>The gateway serves no MCP routes.</Empty>}
        {needCreds.length ? (
          <Terminal lines={inWorkspace(path, needCreds.map((s) => addMcpCommand(s.name)))} note="Store the missing credentials (asks for each value)" />
        ) : null}
        {deselected.length ? (
          <Terminal lines={inWorkspace(path, [RESTART])} note={`${deselected.map((s) => s.name).join(', ')} no longer selected; restart the gateway to stop serving ${deselected.length > 1 ? 'them' : 'it'}`} />
        ) : null}
      </Section>

      <Section title="Clients" id="clients">
        {feedback}
        {!wsName ? (
          <p className="muted">The gateway has not written its client manifest yet, so per-client settings are read-only. Run <code>gojo mcp clients</code> in a terminal.</p>
        ) : (
          <p className="muted">Changes apply to workspace <strong>{wsName}</strong>. Claude Code entries live in the workspace; Cursor, Claude Desktop and Codex are shared by every workspace on this machine.</p>
        )}
        {wsError ? <ErrorNote error={wsError} title="Registered state unavailable" /> : null}
        {rows.length ? <ClientMatrix rows={rows} clients={clients} onToggle={wsName ? onToggle : undefined} pending={pending} caption="Enabled per client" /> : <Empty>No selected servers.</Empty>}
      </Section>
    </div>
  );
}

export function McpPage({ client, session, canWrite = false }) {
  const cat = useResource(() => client.catalog(), [client]);
  const wsName = cat.data && cat.data.workspace ? cat.data.workspace.name : null;
  // GET /mcp needs no bridge; the registered column does, so skip it when the gateway has none
  const bridge = !session || !session.features || session.features.bridge !== false;
  const ws = useResource(() => (wsName && bridge ? client.workspace(wsName) : Promise.resolve(null)), [client, wsName, bridge]);
  const updateCatalog = cat.update;
  const updateWs = ws.update;
  const apply = useCallback((answer) => {
    updateCatalog((c) => applyToCatalog(c, answer));
    updateWs((w) => applyToWorkspace(w, answer));
  }, [updateCatalog, updateWs]);
  const toggles = useClientToggles(client, wsName, apply);
  if (cat.error && !cat.data) return <div className="page"><h1>MCP servers</h1><ErrorNote error={cat.error} title="Could not load the catalog" /></div>;
  if (!cat.data) return <div className="page"><h1>MCP servers</h1><Loading /></div>;
  return (
    <McpView
      catalog={cat.data}
      ws={ws.data}
      wsError={ws.error}
      onToggle={canWrite ? toggles.toggle : undefined}
      pending={toggles.pending}
      feedback={toggles.feedback}
    />
  );
}
