import { href } from '../router.js';
import { ARTIFACTS_UP, RESTART } from '../commands.js';
import { useResource } from '../hooks.js';
import { servedProfile } from './mcp.jsx';
import { Badge, Empty, ErrorNote, Loading, Section, Short, Terminal, Time, YesNo } from '../ui.jsx';

function GatewayCard({ gateway, session }) {
  const unavailable = Object.entries(gateway.unavailable || {});
  return (
    <Section title="Gateway" id="gateway">
      <dl className="kv">
        <dt>State</dt>
        <dd>{gateway.running ? <Badge tone="ok">running</Badge> : <Badge tone="fail">stopped</Badge>}
          {gateway.pid ? <span className="muted"> pid {gateway.pid}</span> : null}</dd>
        <dt>Address</dt>
        <dd><code>http://127.0.0.1:{gateway.port}/</code></dd>
        <dt>Started</dt>
        <dd><Time iso={gateway.started_at} /></dd>
        <dt>Client auth</dt>
        <dd>{gateway.auth_required ? <Badge tone="ok">token required</Badge> : <Badge tone="warn">off</Badge>}</dd>
        <dt>MCP routes</dt>
        <dd>{gateway.mcp_routes} served{' · '}<a href={href.mcp()}>MCP servers</a></dd>
        {'profile' in gateway ? (
          <>
            <dt>Profile</dt>
            <dd>{servedProfile(gateway) ? <><code>{servedProfile(gateway)}</code> <span className="muted">servers at /profile/{servedProfile(gateway)}/mcp/&lt;name&gt;</span></>
              : <span className="muted">none (servers at /mcp/&lt;name&gt;)</span>}</dd>
          </>
        ) : null}
        <dt>Engine</dt>
        <dd>{session && session.gateway ? <span>gojo {session.gateway.version} </span> : null}
          <Short value={session && session.gateway ? session.gateway.engine_sha256 : null} /></dd>
        <dt>Fingerprint</dt>
        <dd><Short value={gateway.fingerprint} /></dd>
      </dl>
      {unavailable.length ? (
        <div className="alert alert-warn">
          <p><strong>Not served on this machine</strong></p>
          <ul>{unavailable.map(([name, reason]) => <li key={name}><code>{name}</code>: {reason}</li>)}</ul>
        </div>
      ) : null}
      {!gateway.running ? <Terminal lines={[RESTART]} note="Start the gateway again" /> : null}
    </Section>
  );
}

/** Profiles are unique by kind+dir, not by name (two workspaces may each define "team"). */
export const profileKey = (p, i) => `${p.kind}|${p.dir || ''}|${p.name}|${i}`;

/** Only a same-origin absolute path may become a link (never a scheme or //host). */
// A same-origin path only, without query or fragment: the session cookie authorizes
// /artifacts/, so a link never carries a token.
export const sameOriginPath = (url) => (typeof url === 'string' && /^\/(?![/\\])[^?#]*$/.test(url) ? url : null);

function ArtifactsCard({ artifacts, workspaces }) {
  const url = sameOriginPath(artifacts.url);
  const withFolder = workspaces.filter((ws) => ws.artifacts);
  return (
    <Section title="Artifacts" id="artifacts">
      <dl className="kv">
        <dt>Mounted</dt>
        <dd><YesNo value={artifacts.mounted} /></dd>
        <dt>Preference</dt>
        <dd>{artifacts.enabled_pref || <span className="muted">default</span>}</dd>
        <dt>Workspaces</dt>
        <dd>{withFolder.length ? withFolder.map((ws) => ws.name).join(', ') : <span className="muted">none has an artifacts folder</span>}</dd>
      </dl>
      {artifacts.mounted && url
        ? <p><a className="btn" href={url} target="_blank" rel="noopener noreferrer">Open artifacts</a></p>
        : <Terminal lines={[ARTIFACTS_UP]} note="Serve every workspace's artifacts folder" />}
    </Section>
  );
}

/** A workspace's artifacts: a link while they are served, else the folder, else none. */
function ArtifactsCell({ ws }) {
  const url = sameOriginPath(ws.artifacts_url);
  if (url) return <a href={url} target="_blank" rel="noopener noreferrer" aria-label={`Open the artifacts of ${ws.name}`}>Open</a>;
  return ws.artifacts ? <code>{ws.artifacts}</code> : <span className="muted">none</span>;
}

function WorkspacesTable({ workspaces }) {
  if (!workspaces.length) return <Empty>No workspaces are registered. Run gojo setup in a terminal.</Empty>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th scope="col">Name</th><th scope="col">Path</th><th scope="col">Team</th><th scope="col">Environment</th><th scope="col">Artifacts</th><th scope="col">State</th></tr>
        </thead>
        <tbody>
          {workspaces.map((ws) => (
            <tr key={ws.name}>
              <th scope="row"><a href={href.workspace(ws.name)}>{ws.name}</a></th>
              <td><code>{ws.path}</code></td>
              <td>{ws.team || <span className="muted">none</span>}</td>
              <td>{ws.profile || <span className="muted">none</span>}</td>
              <td><ArtifactsCell ws={ws} /></td>
              <td>
                <span className="badges">
                  {ws.default ? <Badge tone="info">default</Badge> : null}
                  {ws.serving ? <Badge tone="ok">gateway serves it</Badge> : null}
                  {ws.valid ? null : <Badge tone="fail">missing or invalid</Badge>}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ProfilesSummary({ profiles }) {
  if (!profiles.length) return <Empty>No environments found.</Empty>;
  return (
    <ul className="plain">
      {profiles.map((p, i) => (
        <li key={profileKey(p, i)}>
          <strong>{p.name}</strong> <Badge tone="muted">{p.kind}</Badge>{' '}
          {p.serving === true ? <><Badge tone="ok">gateway serves it</Badge>{' '}</> : null}
          <span className="muted">{p.used_by && p.used_by.length ? `used by ${p.used_by.join(', ')}` : 'not used'}</span>
        </li>
      ))}
    </ul>
  );
}

export function OverviewView({ overview, session }) {
  return (
    <div className="page">
      <h1>Overview</h1>
      <div className="grid-2">
        <GatewayCard gateway={overview.gateway} session={session} />
        <ArtifactsCard artifacts={overview.artifacts} workspaces={overview.workspaces || []} />
      </div>
      <Section title="Workspaces" id="workspaces">
        <WorkspacesTable workspaces={overview.workspaces || []} />
      </Section>
      <Section title="Environments" id="profiles-summary" actions={<a href={href.profiles()}>All environments</a>}>
        <ProfilesSummary profiles={overview.profiles || []} />
      </Section>
    </div>
  );
}

export function OverviewPage({ client, session }) {
  const res = useResource(() => client.overview(), [client]);
  if (res.error && !res.data) return <div className="page"><h1>Overview</h1><ErrorNote error={res.error} title="Could not load the overview" /></div>;
  if (!res.data) return <div className="page"><h1>Overview</h1><Loading /></div>;
  return (
    <>
      {res.error ? <ErrorNote error={res.error} title="Could not reload the overview" /> : null}
      <OverviewView overview={res.data} session={session} />
    </>
  );
}
