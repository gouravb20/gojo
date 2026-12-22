import { useEffect, useRef, useState } from 'react';
import { CONSOLE_OPEN, RESTART } from './commands.js';

export function Badge({ tone = 'muted', children }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function YesNo({ value, yes = 'yes', no = 'no', toneYes = 'ok', toneNo = 'muted' }) {
  return value ? <Badge tone={toneYes}>{yes}</Badge> : <Badge tone={toneNo}>{no}</Badge>;
}

export function Section({ title, actions, children, id }) {
  return (
    <section className="card" aria-labelledby={id}>
      <div className="card-head">
        <h2 id={id}>{title}</h2>
        {actions ? <div className="card-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Empty({ children }) {
  return <p className="empty">{children}</p>;
}

export function Loading({ label = 'Loading' }) {
  return <p className="loading" role="status">{label}…</p>;
}

/** ISO timestamp as a stable, unambiguous UTC string. */
export function Time({ iso }) {
  if (!iso) return <span className="muted">never</span>;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return <span>{String(iso)}</span>;
  const text = `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return <time dateTime={d.toISOString()}>{text}</time>;
}

export function Short({ value, size = 12 }) {
  if (!value) return <span className="muted">none</span>;
  const text = String(value);
  return <code title={text}>{text.length > size ? `${text.slice(0, size)}…` : text}</code>;
}

export function CopyButton({ text, label = 'Copy' }) {
  const [state, setState] = useState('idle');
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 2000);
  };
  const shown = state === 'copied' ? 'Copied' : state === 'failed' ? 'Select and copy' : label;
  return (
    <button type="button" className="btn btn-small" onClick={copy} aria-live="polite">{shown}</button>
  );
}

/** A read-only "run this in a terminal" block. */
export function Terminal({ lines, note }) {
  const text = lines.join('\n');
  return (
    <div className="terminal">
      <div className="terminal-head">
        <span>{note || 'Run in a terminal'}</span>
        <CopyButton text={text} />
      </div>
      <pre><code>{lines.map((line, i) => <span key={i} className="cmd">{line}{'\n'}</span>)}</code></pre>
    </div>
  );
}

export function ErrorNote({ error, title }) {
  if (!error) return null;
  const code = error.code || 'error';
  let hint = null;
  if (code === 'unauthorized') hint = <Terminal lines={[CONSOLE_OPEN]} note="Sign in again from a terminal" />;
  else if (code === 'csrf' || code === 'read_only') hint = <Terminal lines={[CONSOLE_OPEN]} note="Sign in again to make changes" />;
  else if (code === 'bridge_unavailable') hint = <Terminal lines={[RESTART]} note="Restart the gateway so it matches this gojo version" />;
  else if (code === 'network') hint = <Terminal lines={['gojo mcp status']} note="Check the gateway" />;
  return (
    <div className="alert alert-fail" role="alert">
      <p><strong>{title || 'Request failed'}</strong> <span className="muted">({code})</span></p>
      <p>{error.message}</p>
      {hint}
    </div>
  );
}

export function Notes({ items, onDismiss }) {
  if (!items || items.length === 0) return null;
  return (
    <div className="alert alert-info" role="status">
      <ul>{items.map((item, i) => <li key={i}>{item}</li>)}</ul>
      {onDismiss ? <button type="button" className="btn btn-small" onClick={onDismiss}>Dismiss</button> : null}
    </div>
  );
}

export const LEVEL_TONE = { ok: 'ok', warn: 'warn', fail: 'fail', skip: 'muted' };

export function DoctorResults({ doctor }) {
  if (!doctor) return <Empty>No doctor run yet. Use Run doctor, or Refresh to sync first.</Empty>;
  const checks = Array.isArray(doctor.checks) ? doctor.checks : [];
  return (
    <div>
      <p className="summary">
        <Badge tone={doctor.ok ? 'ok' : 'fail'}>{doctor.ok ? 'healthy' : 'problems found'}</Badge>{' '}
        {doctor.failures} failures, {doctor.warnings} warnings, {doctor.skipped} skipped{' '}
        <span className="muted">· ran <Time iso={doctor.ran_at} /> (offline checks)</span>
      </p>
      <ul className="checks">
        {checks.map((check, i) => (
          <li key={i} className={`check check-${LEVEL_TONE[check.level] || 'muted'}`}>
            <Badge tone={LEVEL_TONE[check.level] || 'muted'}>{check.level}</Badge>
            <span>{check.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
