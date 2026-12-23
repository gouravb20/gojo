import { useCallback, useState } from 'react';
import { doctorFrom } from '../api.js';
import { addMcpCommand, inWorkspace, REFRESH_SYNC, RESTART, selectCommands, SETUP, SYNC } from '../commands.js';
import { envServers, isServedWorkspace, missingSettable } from '../env.jsx';
import { href } from '../router.js';
import { jobActive, useJob, useResource } from '../hooks.js';
import { applyToWorkspace, ClientMatrix, CLIENTS, KindBadge, useClientToggles } from '../matrix.jsx';
import { Badge, DoctorResults, Empty, ErrorNote, Loading, Section, Terminal, Time, YesNo } from '../ui.jsx';

const STEP_LABEL = { sync: 'Workspace sync', clients: 'Client registration', doctor: 'Doctor (offline)' };
const STATE_TONE = { queued: 'muted', pending: 'muted', running: 'info', ok: 'ok', succeeded: 'ok', failed: 'fail', skipped: 'muted' };

export function JobView({ job, error }) {
  if (!job && !error) return null;
  return (
    <div className="job" aria-live="polite">
      {job ? (
        <>
          <p className="summary">
            Refresh <code>{job.id}</code>{' '}
            <Badge tone={STATE_TONE[job.state] || 'muted'}>{job.state}</Badge>{' '}
            <span className="muted">started <Time iso={job.started_at} />
              {job.finished_at ? <>, finished <Time iso={job.finished_at} /></> : null}</span>
          </p>
          <ol className="steps">
            {(job.steps || []).map((step) => (
              <li key={step.name} className="step">
                <div className="step-head">
                  <strong>{STEP_LABEL[step.name] || step.name}</strong>{' '}
                  <Badge tone={STATE_TONE[step.state] || 'muted'}>{step.state}</Badge>
                  {step.exit !== null && step.exit !== undefined ? <span className="muted"> exit {step.exit}</span> : null}
                </div>
                {step.lines && step.lines.length ? <pre className="log">{step.lines.join('\n')}</pre> : null}
                {step.truncated ? <p className="muted">Output truncated; run the step in a terminal for the full log.</p> : null}
              </li>
            ))}
          </ol>
        </>
      ) : null}
      <ErrorNote error={error} title="Lost track of the refresh job" />
    </div>
  );
}

/** Lock problems the bridge says Refresh fixes (e.g. a Git profile not fetched yet) vs the rest. */
export function splitLockProblems(lock) {
  const problems = ((lock && lock.problems) || []).filter((p) => typeof p === 'string');
  const byRefresh = (p) => /\bRefresh\b/.test(p);
  return { refreshable: problems.filter(byRefresh), other: problems.filter((p) => !byRefresh(p)) };
}

function StatusCards({ ws }) {
  const path = ws.workspace.path;
  const repos = ws.repositories || [];
  const missing = repos.filter((r) => !r.cloned).length;
  const dirty = repos.filter((r) => r.dirty).length;
  const drift = repos.filter((r) => r.drift).length;
  const lock = ws.lock || {};
  const lockOk = lock.present && lock.ok;
  const { other } = splitLockProblems(lock);
  return (
    <div className="grid-4">
      <div className="stat">
        <span className="stat-label">Setup</span>
        {ws.setup && ws.setup.complete ? <Badge tone="ok">complete</Badge> : <Badge tone="warn">incomplete</Badge>}
      </div>
      <div className="stat">
        <span className="stat-label">Lock</span>
        {!lock.present ? <Badge tone="warn">no lock file</Badge> : lockOk ? <Badge tone="ok">matches</Badge> : <Badge tone="fail">drifted</Badge>}
      </div>
      <div className="stat">
        <span className="stat-label">Repositories</span>
        <span>{repos.length} declared{missing ? `, ${missing} not cloned` : ''}{dirty ? `, ${dirty} dirty` : ''}{drift ? `, ${drift} drifted` : ''}</span>
      </div>
      <div className="stat">
        <span className="stat-label">Active tasks</span>
        <span>{ws.tasks ? ws.tasks.active : 0}</span>
      </div>
      {ws.setup && !ws.setup.complete ? (
        <div className="span-all"><Terminal lines={inWorkspace(path, [SETUP])} note="Finish setting up this workspace" /></div>
      ) : null}
      {lock.present && !lock.ok && other.length ? (
        <div className="span-all alert alert-warn">
          <p><strong>Lock problems</strong></p>
          <ul>{other.map((p, i) => <li key={i}>{p}</li>)}</ul>
          <Terminal lines={inWorkspace(path, [SYNC])} note="A full sync updates repositories, plugins and the gateway" />
        </div>
      ) : null}
    </div>
  );
}

function Repositories({ repos }) {
  if (!repos.length) return <Empty>This workspace declares no repositories.</Empty>;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th scope="col">Repository</th><th scope="col">Cloned</th><th scope="col">Working tree</th><th scope="col">Lock</th></tr></thead>
        <tbody>
          {repos.map((r) => (
            <tr key={r.ref}>
              <th scope="row"><code>{r.ref}</code></th>
              <td><YesNo value={r.cloned} toneNo="warn" /></td>
              <td>{!r.cloned || r.dirty === null || r.dirty === undefined
                ? <span className="muted">{r.cloned ? 'unknown' : 'n/a'}</span>
                : r.dirty ? <Badge tone="warn">uncommitted changes</Badge> : <Badge tone="ok">clean</Badge>}</td>
              <td>{r.drift ? <Badge tone="warn">drift</Badge> : <Badge tone="ok">matches</Badge>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function McpHealth({ ws, onToggle, pending }) {
  const path = ws.workspace.path;
  const servers = (ws.mcp && ws.mcp.servers) || [];
  const unknown = (ws.mcp && ws.mcp.unknown) || [];
  const selected = servers.filter((s) => s.needed);
  const others = servers.filter((s) => !s.needed);
  const selectedNames = selected.map((s) => s.name);
  const needCreds = selected.filter((s) => !s.configured || (s.missing && s.missing.length));
  // The MCP page edits variables of the workspace this gateway serves only, and only names
  // it can store (C8); anything else (a reserved name, no variable rows) keeps the command.
  const editorHere = isServedWorkspace(ws) && envServers(ws).length > 0;
  const linkCreds = editorHere ? needCreds.filter(missingSettable) : [];
  const termCreds = needCreds.filter((s) => !linkCreds.includes(s));
  const rows = selected.map((s) => ({
    name: s.name, enabled: s.enabled, registered: s.registered, toggleable: true,
    note: s.unavailable ? 'unavailable here' : !s.configured ? 'needs credentials' : null,
  }));
  return (
    <>
      {selected.length ? (
        <div className="table-wrap">
          <table>
            <thead><tr><th scope="col">Server</th><th scope="col">Kind</th><th scope="col">Configured</th><th scope="col">Missing variables</th><th scope="col">Availability</th></tr></thead>
            <tbody>
              {selected.map((s) => (
                <tr key={s.name}>
                  <th scope="row"><code>{s.name}</code></th>
                  <td><KindBadge kind={s.kind} /></td>
                  <td><YesNo value={s.configured} toneNo="warn" /></td>
                  <td>{s.missing && s.missing.length ? s.missing.map((m) => <code key={m} className="tag">{m}</code>) : <span className="muted">none</span>}</td>
                  <td>{s.unavailable ? <span><Badge tone="fail">unavailable</Badge> {s.unavailable}</span> : <Badge tone="ok">available</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty>No MCP servers are selected for this workspace on this machine.</Empty>}

      {linkCreds.length ? (
        <div className="alert alert-warn" role="status">
          <p><strong>Missing variables</strong> can be set on the MCP servers page:</p>
          <ul>
            {linkCreds.map((s) => (
              <li key={s.name}>
                <a href={href.mcp(s.name)}>Set variables for {s.name}</a>
                {s.missing && s.missing.length ? <span className="muted"> ({s.missing.join(', ')})</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {termCreds.length ? (
        <Terminal lines={inWorkspace(path, termCreds.map((s) => addMcpCommand(s.name)))} note="Store the missing credentials (asks for each value)" />
      ) : null}
      {ws.mcp && ws.mcp.restart_needed === true ? (
        <div className="alert alert-warn" role="status">
          <p><strong>Restart the gateway to apply</strong> the stored variables it does not have yet (see <a href={href.mcp()}>MCP servers</a>).</p>
          <Terminal lines={inWorkspace(path, [RESTART])} />
        </div>
      ) : null}

      {rows.length ? (
        <>
          <h3>Clients</h3>
          <p className="muted">Turn a server off for one client without changing the selection. Claude Code entries live in this workspace; the other clients are shared by every workspace on this machine.</p>
          <ClientMatrix rows={rows} clients={CLIENTS} onToggle={onToggle} pending={pending} caption="Enabled per client" />
        </>
      ) : null}

      {others.length ? (
        <>
          <h3>Available, not selected</h3>
          <p className="muted">Selecting a server changes what the gateway serves, so it runs in a terminal and needs a gateway restart.</p>
          {others.map((s) => (
            <details key={s.name} className="disclosure">
              <summary><code>{s.name}</code> <KindBadge kind={s.kind} />{s.unavailable ? <span className="muted"> {s.unavailable}</span> : null}</summary>
              <Terminal lines={inWorkspace(path, selectCommands(selectedNames, s.name))} note={`Select ${s.name} and restart the gateway`} />
              {!s.configured ? <Terminal lines={inWorkspace(path, [addMcpCommand(s.name)])} note="Then store its credentials" /> : null}
            </details>
          ))}
        </>
      ) : null}

      {unknown.length ? (
        <div className="alert alert-warn">
          <p><strong>Declared but not found in any environment catalog:</strong> {unknown.map((n) => <code key={n} className="tag">{n}</code>)}</p>
        </div>
      ) : null}
    </>
  );
}

/**
 * Pure view of GET /workspaces/<name>. `state` carries action progress:
 * {busy: 'doctor'|'sync'|'refresh'|null, error, syncLines, job, jobError, jobPending}.
 */
export function WorkspaceView({ ws, state = {}, actions = {}, pending, feedback }) {
  const info = ws.workspace;
  const { refreshable } = splitLockProblems(ws.lock);
  // a job we lost track of (polling failed) no longer blocks the buttons
  const refreshing = state.busy === 'refresh' || Boolean(state.jobPending) || (jobActive(state.job) && !state.jobError);
  return (
    <div className="page">
      <h1>{info.name}</h1>
      <p className="subtitle">
        <code>{info.path}</code>
        {info.team ? <span> · team {info.team}</span> : null}
        {info.branch ? <span> · branch <code>{info.branch}</code></span> : null}
        {info.profile ? <span> · environment {info.profile}</span> : null}
      </p>

      <StatusCards ws={ws} />

      <Section
        title="Refresh"
        id="refresh"
        actions={(
          <>
            <button type="button" className="btn btn-primary" disabled={refreshing || !actions.onRefresh} onClick={actions.onRefresh}>{refreshing ? 'Refreshing…' : 'Refresh'}</button>
            <button type="button" className="btn" disabled={Boolean(state.busy) || refreshing || !actions.onDoctor} onClick={actions.onDoctor}>{state.busy === 'doctor' ? 'Running…' : 'Run doctor'}</button>
            <button type="button" className="btn" disabled={Boolean(state.busy) || refreshing || !actions.onSyncClients} onClick={actions.onSyncClients}>{state.busy === 'sync' ? 'Syncing…' : 'Sync clients'}</button>
          </>
        )}
      >
        {refreshable.length ? (
          <div className="alert alert-warn" role="status">
            <p><strong>Refresh needed</strong></p>
            <ul>{refreshable.map((p, i) => <li key={i}>{p}</li>)}</ul>
          </div>
        ) : null}
        <p className="muted">
          Refresh runs <code>{REFRESH_SYNC}</code>, registers the clients and runs the offline doctor. It never installs plugins, asks for credentials or restarts the gateway.
        </p>
        <ErrorNote error={state.error} />
        {state.syncLines ? <pre className="log">{state.syncLines.join('\n')}</pre> : null}
        <JobView job={state.job} error={state.jobError} />
      </Section>

      <Section title="MCP servers" id="mcp">
        {feedback}
        <McpHealth ws={ws} onToggle={actions.onToggle} pending={pending} />
      </Section>

      <Section title="Repositories" id="repos">
        <Repositories repos={ws.repositories || []} />
      </Section>

      <Section title="Doctor" id="doctor">
        <DoctorResults doctor={ws.doctor} />
      </Section>
    </div>
  );
}

export function WorkspacePage({ client, name, canWrite = false }) {
  const res = useResource(() => client.workspace(name), [client, name]);
  const { update, reload } = res;
  const [state, setState] = useState({ busy: null, error: null, syncLines: null });
  const [jobId, setJobId] = useState(null);
  const apply = useCallback((answer) => update((ws) => applyToWorkspace(ws, answer)), [update]);
  const toggles = useClientToggles(client, name, apply);
  const onJobDone = useCallback((job) => {
    if (job.doctor) update((ws) => (ws ? { ...ws, doctor: job.doctor } : ws));
    reload();
  }, [update, reload]);
  const job = useJob(client, jobId, { onDone: onJobDone });

  const run = async (busy, fn) => {
    setState((s) => ({ ...s, busy, error: null }));
    try {
      await fn();
      setState((s) => ({ ...s, busy: null }));
    } catch (error) {
      setState((s) => ({ ...s, busy: null, error }));
    }
  };
  // read-only tab: no actions, so every button and switch renders disabled
  const actions = !canWrite ? {} : {
    onDoctor: () => run('doctor', async () => {
      const doctor = doctorFrom(await client.runDoctor(name));
      if (doctor) update((ws) => ({ ...ws, doctor }));
    }),
    onSyncClients: () => run('sync', async () => {
      const answer = await client.syncClients(name);
      setState((s) => ({ ...s, syncLines: Array.isArray(answer.lines) ? answer.lines : [] }));
      reload();
    }),
    onRefresh: () => run('refresh', async () => {
      setState((s) => ({ ...s, syncLines: null }));
      const answer = await client.refresh(name);
      setJobId(answer.job.id);
    }),
    onToggle: toggles.toggle,
  };

  if (res.error && !res.data) {
    return <div className="page"><h1>{name}</h1><ErrorNote error={res.error} title="Could not load this workspace" /></div>;
  }
  if (!res.data) return <div className="page"><h1>{name}</h1><Loading /></div>;
  return (
    <>
      {res.error ? <ErrorNote error={res.error} title="Could not reload this workspace" /> : null}
      <WorkspaceView
        ws={res.data}
        state={{ ...state, job: job.job, jobError: job.error, jobPending: Boolean(jobId) && !job.job && !job.error }}
        actions={actions}
        pending={toggles.pending}
        feedback={toggles.feedback}
      />
    </>
  );
}
