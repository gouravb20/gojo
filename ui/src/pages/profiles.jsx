import { href } from '../router.js';
import { profileKey } from './overview.jsx';
import { inWorkspace, shellQuote } from '../commands.js';
import { useResource } from '../hooks.js';
import { Badge, Empty, ErrorNote, Loading, Section, Terminal } from '../ui.jsx';

const KIND_LABEL = {
  bundled: 'ships with gojo',
  workspace: 'defined in a workspace',
  home: 'in your home folder',
  git: 'from a Git source',
};

export function ProfilesView({ profiles, workspaces }) {
  const byName = new Map((workspaces || []).map((w) => [w.name, w]));
  const serving = (workspaces || []).find((w) => w.serving) || (workspaces || []).find((w) => w.default);
  const example = profiles.find((p) => !(p.used_by || []).length);
  return (
    <div className="page">
      <h1>Environments</h1>
      <p className="subtitle">An environment (profile) supplies a workspace's MCP catalog, tools and settings.</p>
      <Section title="Available environments" id="profiles">
        {profiles.length ? (
          <div className="table-wrap">
            <table>
              <thead><tr><th scope="col">Name</th><th scope="col">Source</th><th scope="col">Folder</th><th scope="col">Used by</th></tr></thead>
              <tbody>
                {profiles.map((p, i) => (
                  <tr key={profileKey(p, i)}>
                    <th scope="row">{p.name}{p.serving === true ? <> <Badge tone="ok">gateway serves it</Badge></> : null}</th>
                    <td><Badge tone="muted">{p.kind}</Badge> <span className="muted">{KIND_LABEL[p.kind] || ''}</span></td>
                    <td>{p.dir ? <code>{p.dir}</code> : <span className="muted">not on disk</span>}</td>
                    <td>
                      {(p.used_by || []).length
                        ? (p.used_by || []).map((name) => (
                          <span key={name} className="tag">{byName.has(name) ? <a href={href.workspace(name)}>{name}</a> : name}</span>
                        ))
                        : <span className="muted">no registered workspace</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty>No environments found.</Empty>}
      </Section>
      <Section title="Switch an environment" id="switch">
        <p className="muted">Switching changes the workspace's catalog and needs a sync and a gateway restart, so it runs in a terminal.</p>
        <Terminal
          lines={inWorkspace(serving ? serving.path : null, [`gojo profile use ${example ? shellQuote(example.name) : '<name>'}`, 'gojo sync'])}
          note={`${serving ? `For workspace ${serving.name}` : 'In the workspace folder'}${example ? `, switching to ${example.name} as an example` : ''}`}
        />
      </Section>
    </div>
  );
}

export function ProfilesPage({ client }) {
  const res = useResource(() => client.overview(), [client]);
  if (res.error && !res.data) return <div className="page"><h1>Environments</h1><ErrorNote error={res.error} title="Could not load environments" /></div>;
  if (!res.data) return <div className="page"><h1>Environments</h1><Loading /></div>;
  return <ProfilesView profiles={res.data.profiles || []} workspaces={res.data.workspaces || []} />;
}
