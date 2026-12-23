// MCP server variables (console-env-plan.md, "UI"). The console shows, per server of the
// serving workspace, every variable the server uses and whether it is stored, comes from
// the gateway's environment, or is missing. It can store or clear a value in the user's
// credential store (POST /workspaces/<ws>/env).
//
// Value hygiene: a value exists only in the password field's DOM node and, for the
// duration of one request, in a local variable and the request body. It is never React
// state or props, never in storage, a URL, a log line or an error message, and the field
// is emptied as soon as the gateway has stored it.
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api.js';
import { addMcpCommand, BUNDLE_SYNC, CONSOLE_OPEN, inWorkspace, RESTART } from './commands.js';
import { Badge, Empty, ErrorNote, Terminal } from './ui.jsx';

export const VALUE_MAX = 8192;
// Not a path: GOJO_SECRETS_FILE can move the store (lead ruling on security-review item 3).
export const STORE_LABEL = "gojo's credential store on this machine (~/.gojo.json by default)";
const STORE_SHORT = "gojo's credential store";

/** 'set' (stored) | 'environment' (only in the gateway's environment) | 'unset' */
export function envState(row) {
  if (row.stored) return 'set';
  if (row.present === true) return 'environment';
  return 'unset';
}

export function StateBadge({ row }) {
  const state = envState(row);
  if (state === 'set') return <Badge tone="ok">set</Badge>;
  if (state === 'environment') return <Badge tone="info">from environment</Badge>;
  return <Badge tone={row.required ? 'warn' : 'muted'}>not set</Badge>;
}

export function sharedNote(row) {
  const users = Array.isArray(row.used_by) ? row.used_by.filter((u) => typeof u === 'string') : [];
  return `Stored in ${STORE_LABEL}; shared by: ${users.length ? users.join(', ') : 'no other server'}, and by every workspace that uses this name.`;
}

/** Servers of a workspace document that use at least one variable. */
export function envServers(ws) {
  const servers = (ws && ws.mcp && Array.isArray(ws.mcp.servers)) ? ws.mcp.servers : [];
  return servers.filter((s) => Array.isArray(s.env) && s.env.length);
}

/** The engine computes restart truth only for the workspace this gateway serves. */
export const isServedWorkspace = (ws) => Boolean(ws && ws.mcp && typeof ws.mcp.restart_needed === 'boolean');

/**
 * The console may store or clear this name (Contract change C8): a selected route of the
 * workspace uses it. Anything else (an unselected route's own name) is terminal-only.
 */
export const isSettable = (row) => Boolean(row && row.settable === true);

/** Why a row is terminal-only (C9(a), C13: not_selected | unsafe_slot | bundle_unknown), as one sentence. */
export function lockedReason(reason, server, many = false) {
  const it = many ? 'them' : 'it';
  if (reason === 'not_selected') return `no selected server of this workspace uses ${it}`;
  // C17: command, argument, file, host, routing header or a key: kept general on purpose
  if (reason === 'unsafe_slot') return `the catalog uses ${it} where a value could change what runs or where requests and tokens go, so only the terminal can set ${it}`;
  // C21: the server's .mcpb file is not on this machine; Refresh does not fetch it (lockHint does)
  if (reason === 'bundle_unknown') return `the bundle file of ${server} is not on this machine yet, so the console cannot check where the value goes`;
  return `the gateway does not allow ${it}`;
}

/** What the user can do about a lock, after lockedReason's sentence (cli, C21), or null. */
export function lockHint(reason) {
  if (reason === 'bundle_unknown') return <>Run <code>{BUNDLE_SYNC}</code> in a terminal to fetch this server's bundle, then reload.</>;
  return null;
}
const LOCK_REASONS = ['not_selected', 'unsafe_slot', 'bundle_unknown'];

/** True when every missing variable of a server has a settable row there, so the MCP page can set them all. */
export function missingSettable(server) {
  const missing = server && Array.isArray(server.missing) ? server.missing : [];
  const rows = server && Array.isArray(server.env) ? server.env : [];
  return missing.length > 0 && missing.every((m) => rows.some((r) => r.name === m && isSettable(r)));
}

/** Fold a POST /env answer into a workspace document: env rows (and any state the bridge sent) by server name. */
export function applyEnvAnswer(ws, answer) {
  if (!ws || !ws.mcp || !Array.isArray(ws.mcp.servers) || !answer || !answer.mcp) return ws;
  const fresh = new Map((Array.isArray(answer.mcp.servers) ? answer.mcp.servers : [])
    .filter((s) => s && typeof s.name === 'string').map((s) => [s.name, s]));
  return {
    ...ws,
    mcp: {
      ...ws.mcp,
      restart_needed: 'restart_needed' in answer.mcp ? answer.mcp.restart_needed : ws.mcp.restart_needed,
      servers: ws.mcp.servers.map((s) => {
        const f = fresh.get(s.name);
        if (!f) return s;
        const next = { ...s };
        for (const key of ['env', 'configured', 'missing']) if (key in f) next[key] = f[key];
        return next;
      }),
    },
  };
}

// The gateway's value rules (Contract changes C9(d), C11(a)): no C0/C1 control (tab, CR and
// LF included), DEL, U+2028/U+2029 or unpaired surrogate, and no "${".
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** Client-side checks (the gateway checks again). Messages never echo the value. */
export function valueProblem(value) {
  if (typeof value !== 'string' || !value.trim()) return 'Enter a value. To remove a stored value, use Clear.';
  // counted in code points, as the gateway does; no maxLength on the field, so a long paste is refused, never cut
  if ([...value].length > VALUE_MAX) return `A value can be at most ${VALUE_MAX} characters.`;
  if (BAD_CHARS.test(value) || LONE_SURROGATE.test(value)) return 'A value cannot contain line breaks, tabs or other control characters.';
  if (value.includes('${')) return 'A value cannot contain “${”: gojo would read it as a reference to another variable.';
  return null;
}

/**
 * Store the value typed into `input` (a password field). The field is emptied before
 * anything else, whatever the outcome: the value lives on only in a local variable for
 * the one request (never retried). Errors carry the gateway's message (or a fixed one),
 * never the value.
 */
export async function saveValue(client, wsName, name, input, apply) {
  const value = input.value;
  input.value = '';
  const problem = valueProblem(value);
  if (problem) throw new ApiError('invalid_value', problem, 0);
  let answer;
  try {
    answer = await client.setEnv(wsName, name, value);
  } catch (e) {
    throw e instanceof ApiError ? e : new ApiError('error', 'The request failed.', 0);
  }
  apply(answer);
  return answer;
}

/** Failures after which the gateway may or may not have written (it marks the names, C9(b)): re-read the rows. */
export const unknownOutcome = (e) => Boolean(e && (['timeout', 'internal'].includes(e.code) || /^http_5\d\d$/.test(e.code || '')));

function ValueForm({ server, row, busy, onSave, onCancel }) {
  const input = useRef(null);
  // focus on open and again after a failed attempt (the field was disabled while saving)
  useEffect(() => { if (!busy && input.current) input.current.focus(); }, [busy]);
  // cancel, navigation or a re-render that drops the form: empty the field on the way out
  useEffect(() => {
    const node = input.current;
    return () => { if (node) node.value = ''; };
  }, []);
  const id = `value-${server}-${row.name}`;
  const submit = () => onSave(row.name, input.current);
  return (
    <div className="var-edit">
      <label htmlFor={id}>{row.stored ? 'New value for' : 'Value for'} <code>{row.name}</code></label>
      <div className="var-edit-line">
        {/* C9(g)/C12: no browser or password manager may offer to generate, fill or save it */}
        <input
          id={id}
          ref={input}
          type="password"
          autoComplete="off"
          data-1p-ignore="true"
          data-lpignore="true"
          data-bwignore="true"
          data-form-type="other"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          disabled={busy}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); submit(); }
            if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
          }}
        />
        <button type="button" className="btn btn-primary btn-small" onClick={submit} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" className="btn btn-small" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
      <p className="row-note">{sharedNote(row)}</p>
    </div>
  );
}

function ClearConfirm({ row, busy, onConfirm, onCancel }) {
  return (
    <div className="var-edit" role="group" aria-label={`Clear ${row.name}`}>
      <p>Remove <code>{row.name}</code> from {STORE_LABEL}? Every server and workspace that uses this name loses it.</p>
      <div className="var-edit-line">
        <button type="button" className="btn btn-small btn-danger" onClick={() => onConfirm(row.name)} disabled={busy}>{busy ? 'Removing…' : `Remove ${row.name}`}</button>
        <button type="button" className="btn btn-small" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </div>
  );
}

/** What the last successful write did, as the user should read it (names only, never values). */
function Outcome({ ws, last, path }) {
  const restart = ws.mcp.restart_needed === true;
  const rows = envServers(ws).flatMap((s) => s.env);
  if (restart) {
    return (
      <div className="alert alert-warn" role="status">
        <p>
          <strong>
            {last && last.action === 'set' ? 'Saved. ' : null}
            {last && last.action === 'clear' ? <>Removed <code>{last.name}</code> from {STORE_SHORT}. </> : null}
            Restart the gateway to apply.
          </strong>{' '}
          The running gateway does not have the values marked “restart needed”.
        </p>
        <Terminal lines={inWorkspace(path, [RESTART])} />
      </div>
    );
  }
  if (!last) return null;
  // C1: rows of routes this gateway does not run have no restart truth (present null)
  const served = rows.some((r) => r.name === last.name && typeof r.present === 'boolean');
  if (last.action === 'set') {
    return (
      <div className="alert alert-info" role="status">
        <p>Saved <code>{last.name}</code>. {served ? 'The running gateway already uses this value.' : 'No server this gateway runs uses it.'}</p>
      </div>
    );
  }
  const stillRunning = rows.some((r) => r.name === last.name && r.present === true);
  return (
    <div className="alert alert-info" role="status">
      <p>Removed <code>{last.name}</code> from {STORE_SHORT}.{stillRunning ? ' The running gateway keeps the value it started with until you restart it.' : ''}</p>
      {stillRunning ? <Terminal lines={inWorkspace(path, [RESTART])} /> : null}
    </div>
  );
}

/**
 * Pure view. Rows that are not settable (C8) are states only, with the terminal command
 * under their server. `editor` is null when the variables are read-only here, else
 * {open: {server, name, mode: 'set'|'clear'} | null, busy, errorName, onOpen, onCancel, onSave, onClear};
 * errorName is the variable the failed request named, so `error` is titled with it (C26).
 * `last` is the last successful write: {action: 'set'|'clear', name}.
 */
export function VariablesView({ ws, editor, readOnlyReason, last, error }) {
  const servers = envServers(ws);
  const path = ws && ws.workspace ? ws.workspace.path : null;
  if (!servers.length) return <Empty>No server of this workspace uses variables.</Empty>;
  return (
    <>
      {editor ? (
        <p className="muted">Values are stored for your user on this machine, never in the workspace. The console never shows a stored value; you can replace or clear it.</p>
      ) : (
        <p className="muted">{readOnlyReason}</p>
      )}
      <ErrorNote error={error} title={error && editor && editor.errorName ? <>Could not change <code>{editor.errorName}</code></> : 'Could not change the variable'} />
      <Outcome ws={ws} last={last} path={path} />
      {servers.map((s) => {
        // terminal-only rows, grouped by reason: one sentence per reason, one command per server
        const locked = new Map();
        for (const row of s.env) {
          if (isSettable(row)) continue;
          // without a known reason, an unselected server still explains itself
          const why = LOCK_REASONS.includes(row.reason) ? row.reason : s.needed === false ? 'not_selected' : 'other';
          locked.set(why, [...(locked.get(why) || []), row.name]);
        }
        const selectFirst = locked.has('not_selected');
        return (
        <div key={s.name} className="vars" id={`vars-${s.name}`}>
          <h3><code>{s.name}</code>{s.needed === false ? <> <Badge tone="muted">not selected</Badge></> : null}</h3>
          <div className="table-wrap">
            <table className="vars-table">
              <thead>
                <tr><th scope="col">Variable</th><th scope="col">Required</th><th scope="col">State</th><th scope="col"><span className="sr-only">Actions</span></th></tr>
              </thead>
              <tbody>
                {s.env.map((row) => {
                  const open = editor && editor.open && editor.open.server === s.name && editor.open.name === row.name ? editor.open.mode : null;
                  const busy = Boolean(editor && editor.busy);
                  const locked = !editor || busy || Boolean(open) || !isSettable(row);
                  return (
                    <Fragment key={row.name}>
                      <tr>
                        <th scope="row"><code>{row.name}</code></th>
                        <td>{row.required ? 'required' : <span className="muted">optional</span>}</td>
                        <td>
                          <span className="badges">
                            <StateBadge row={row} />
                            {row.restart_needed === true ? <Badge tone="warn">restart needed</Badge> : null}
                            {row.present === null || row.present === undefined ? <Badge tone="muted">not served</Badge> : null}
                            {isSettable(row) ? null : <Badge tone="muted">terminal only</Badge>}
                          </span>
                        </td>
                        <td className="var-actions">
                          <button type="button" className="btn btn-small" disabled={locked}
                            onClick={locked ? undefined : () => editor.onOpen(s.name, row.name, 'set')}>{row.stored ? 'Replace…' : 'Set…'}</button>
                          {row.stored ? (
                            <button type="button" className="btn btn-small" disabled={locked}
                              onClick={locked ? undefined : () => editor.onOpen(s.name, row.name, 'clear')}>Clear</button>
                          ) : null}
                        </td>
                      </tr>
                      {open ? (
                        <tr className="var-form-row">
                          <td colSpan={4}>
                            {open === 'set'
                              ? <ValueForm server={s.name} row={row} busy={busy} onSave={editor.onSave} onCancel={editor.onCancel} />
                              : <ClearConfirm row={row} busy={busy} onConfirm={editor.onClear} onCancel={editor.onCancel} />}
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          {locked.size ? (
            <>
              {[...locked].map(([why, names]) => (
                <p key={why} className="row-note">
                  The console cannot store {names.map((n, i) => <Fragment key={n}>{i ? ', ' : null}<code>{n}</code></Fragment>)} here:
                  {' '}{lockedReason(why, s.name, names.length > 1)}.
                  {lockHint(why) ? <> {lockHint(why)}</> : null}
                </p>
              ))}
              <Terminal lines={inWorkspace(path, [addMcpCommand(s.name)])}
                note={selectFirst ? `Select ${s.name} and store its values (asks for each value)` : 'Store the values in a terminal (asks for each value)'} />
            </>
          ) : null}
        </div>
        );
      })}
    </>
  );
}

/** Why the variables cannot be edited here, or null when they can. */
export function readOnlyReason({ canWrite, session, ws }) {
  if (!isServedWorkspace(ws)) return 'Variables can be changed only for the workspace this gateway serves.';
  if (!session || !session.features || session.features.env_write !== true) {
    return 'This gateway cannot store variables from the console. Store them in a terminal with gojo add-mcp <name>, or restart the gateway (gojo mcp restart) to update it.';
  }
  if (!canWrite) return `This tab is read-only. Run ${CONSOLE_OPEN} to make changes, or store values in a terminal with gojo add-mcp <name>.`;
  return null;
}

/**
 * Editor state and the two writes. `apply(answer)` folds a POST /env answer into the page data;
 * `refresh()` re-reads the workspace after a failure whose outcome is unknown (timeout, internal).
 */
export function useEnvEditor(client, wsName, apply, refresh) {
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // C26: gateway messages may not name the variable; the alert takes the name this editor sent
  const [errorName, setErrorName] = useState(null);
  const [last, setLast] = useState(null);
  const onOpen = useCallback((server, name, mode) => { setOpen({ server, name, mode }); setError(null); setErrorName(null); setLast(null); }, []);
  const onCancel = useCallback(() => { setOpen(null); setError(null); setErrorName(null); }, []);
  const onSave = useCallback(async (name, input) => {
    if (!input) return;
    setBusy(true);
    setError(null);
    setErrorName(null);
    try {
      await saveValue(client, wsName, name, input, apply);
      setOpen(null);
      setLast({ action: 'set', name });
    } catch (e) {
      setError(e);
      setErrorName(name);
      if (unknownOutcome(e) && refresh) refresh();
    } finally {
      setBusy(false);
    }
  }, [client, wsName, apply, refresh]);
  const onClear = useCallback(async (name) => {
    setBusy(true);
    setError(null);
    setErrorName(null);
    try {
      const answer = await client.clearEnv(wsName, name);
      apply(answer);
      setOpen(null);
      setLast({ action: 'clear', name });
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError('error', 'The request failed.', 0);
      setError(err);
      setErrorName(name);
      if (unknownOutcome(err) && refresh) refresh();
    } finally {
      setBusy(false);
    }
  }, [client, wsName, apply, refresh]);
  return { open, busy, error, errorName, last, onOpen, onCancel, onSave, onClear };
}
