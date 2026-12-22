import { useCallback, useState } from 'react';
import { Badge, ErrorNote, Notes } from './ui.jsx';

/** The four clients gojo registers, in display order (GET /mcp sends the same list). */
export const CLIENTS = [
  { id: 'claude-code', label: 'Claude Code', scope: 'workspace' },
  { id: 'cursor', label: 'Cursor', scope: 'user' },
  { id: 'claude-desktop', label: 'Claude Desktop', scope: 'user' },
  { id: 'codex', label: 'Codex', scope: 'user' },
];

export const cellKey = (server, clientId) => `${server}/${clientId}`;

function Registration({ enabled, registered }) {
  if (registered === null || registered === undefined) return null;
  if (enabled && registered) return <span className="reg reg-ok">registered</span>;
  if (enabled && !registered) return <span className="reg reg-warn">not registered yet</span>;
  if (!enabled && registered) return <span className="reg reg-warn">still registered</span>;
  return <span className="reg">off</span>;
}

/**
 * Servers x clients. `rows`: [{name, enabled:{id:bool}, registered:{id:bool}|null,
 * toggleable:bool, note?:string}]. Toggling calls onToggle(name, clientId, nextEnabled).
 */
export function ClientMatrix({ rows, clients = CLIENTS, onToggle, pending, caption }) {
  if (!rows.length) return null;
  return (
    <div className="table-wrap">
      <table className="matrix">
        {caption ? <caption>{caption}</caption> : null}
        <thead>
          <tr>
            <th scope="col">Server</th>
            {clients.map((c) => (
              <th scope="col" key={c.id}>
                {c.label}
                <span className="scope">{c.scope === 'workspace' ? 'this workspace' : 'all workspaces'}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name}>
              <th scope="row">
                <code>{row.name}</code>
                {row.note ? <span className="row-note">{row.note}</span> : null}
              </th>
              {clients.map((c) => {
                const enabled = Boolean(row.enabled && row.enabled[c.id]);
                const registered = row.registered ? Boolean(row.registered[c.id]) : null;
                const busy = Boolean(pending && pending.has(cellKey(row.name, c.id)));
                const label = `${enabled ? 'Disable' : 'Enable'} ${row.name} in ${c.label}`;
                return (
                  <td key={c.id}>
                    <label className="switch">
                      <input
                        type="checkbox"
                        role="switch"
                        checked={enabled}
                        disabled={!row.toggleable || busy || !onToggle}
                        onChange={() => onToggle(row.name, c.id, !enabled)}
                      />
                      <span className="sr-only">{label}</span>
                    </label>
                    {busy ? <span className="reg">saving…</span> : <Registration enabled={enabled} registered={registered} />}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The change one toggle made, keyed by what the console asked for (never by the
 * answer's own server/client fields); state comes from the answer when it is a
 * boolean. `registered: null` means unknown, so the last known value stays.
 */
export function toggleChange(server, clientId, requested, res) {
  return {
    server,
    client: clientId,
    enabled: res && typeof res.enabled === 'boolean' ? res.enabled : Boolean(requested),
    registered: res && typeof res.registered === 'boolean' ? res.registered : null,
  };
}

/** POST one toggle at a time per cell; `apply(change)` folds a toggleChange into page data. */
export function useClientToggles(client, workspaceName, apply) {
  const [pending, setPending] = useState(() => new Set());
  const [notes, setNotes] = useState([]);
  const [error, setError] = useState(null);
  const toggle = useCallback(async (server, clientId, enabled) => {
    const key = cellKey(server, clientId);
    setPending((p) => new Set(p).add(key));
    setError(null);
    try {
      const res = await client.setClient(workspaceName, server, clientId, enabled);
      apply(toggleChange(server, clientId, enabled, res));
      if (Array.isArray(res.notes) && res.notes.length) setNotes((n) => [...n, ...res.notes.filter((x) => typeof x === 'string')]);
    } catch (e) {
      setError(e);
    } finally {
      setPending((p) => { const next = new Set(p); next.delete(key); return next; });
    }
  }, [client, workspaceName, apply]);
  const feedback = (
    <>
      <ErrorNote error={error} title="Could not change the client setting" />
      <Notes items={notes} onDismiss={() => setNotes([])} />
    </>
  );
  return { pending, toggle, feedback };
}

/** Fold a toggleChange into a workspace document. */
export function applyToWorkspace(ws, change) {
  if (!ws || !ws.mcp || !Array.isArray(ws.mcp.servers)) return ws;
  return {
    ...ws,
    mcp: {
      ...ws.mcp,
      servers: ws.mcp.servers.map((s) => {
        if (s.name !== change.server) return s;
        const registered = { ...(s.registered || {}) };
        if (change.registered !== null && change.registered !== undefined) registered[change.client] = change.registered;
        return { ...s, enabled: { ...(s.enabled || {}), [change.client]: change.enabled }, registered };
      }),
    },
  };
}

/** Fold a toggleChange into the GET /mcp catalog. */
export function applyToCatalog(catalog, change) {
  if (!catalog || !Array.isArray(catalog.servers)) return catalog;
  return {
    ...catalog,
    servers: catalog.servers.map((s) => (s.name !== change.server ? s : {
      ...s, clients: { ...(s.clients || {}), [change.client]: change.enabled },
    })),
  };
}

export function KindBadge({ kind }) {
  return <Badge tone="info">{kind || 'unknown'}</Badge>;
}
