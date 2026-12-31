import { useEffect, useState } from 'react';
import { createClient } from './api.js';
import { CONSOLE_OPEN, RESTART } from './commands.js';
import { useLocation } from './hooks.js';
import { href, parseRoute } from './router.js';
import { ErrorNote, Loading, Terminal } from './ui.jsx';
import { DocsPage } from './pages/docs.jsx';
import { McpPage } from './pages/mcp.jsx';
import { OverviewPage } from './pages/overview.jsx';
import { ProfilesPage } from './pages/profiles.jsx';
import { WorkspacePage } from './pages/workspace.jsx';

const NAV = [
  { page: 'overview', label: 'Overview', to: href.overview() },
  { page: 'mcp', label: 'MCP servers', to: href.mcp() },
  { page: 'profiles', label: 'Environments', to: href.profiles() },
  { page: 'docs', label: 'Docs', to: href.docs() },
];

/**
 * Why this tab cannot write: 'missing' (opened without the #csrf= hand-over, e.g. a new
 * tab or a bookmark) or 'rejected' (the gateway refused the token, usually because a newer
 * sign-in replaced this browser's session). Reads keep working on the session cookie.
 */
export function ReadOnlyBanner({ reason }) {
  if (!reason) return null;
  const why = reason === 'rejected'
    ? 'The gateway refused this tab\u2019s write token, usually because a newer sign-in replaced it.'
    : 'This tab was not opened by gojo console open, so it can only show data.';
  return (
    <div className="banner alert alert-info" role="status">
      <p><strong>Read-only.</strong> {why} Run <code>{CONSOLE_OPEN}</code> to make changes.</p>
      <Terminal lines={[CONSOLE_OPEN]} note="Sign in again to make changes" />
    </div>
  );
}

export function Shell({ session, route, onLogout, loggingOut, readOnly = null, children }) {
  const gateway = (session && session.gateway) || {};
  const bridge = !session || !session.features || session.features.bridge !== false;
  const docs = Boolean(session && session.features && session.features.docs);
  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href={href.overview()}>gojo <span>console</span></a>
        <nav aria-label="Console">
          {NAV.filter((item) => item.page !== 'docs' || docs).map((item) => (
            <a key={item.page} href={item.to} aria-current={route.page === item.page ? 'page' : undefined}>{item.label}</a>
          ))}
        </nav>
        <div className="topbar-end">
          {gateway.version ? <span className="muted">gojo {gateway.version} · port {gateway.port}</span> : null}
          {onLogout ? <button type="button" className="btn btn-small" onClick={onLogout} disabled={loggingOut || Boolean(readOnly)}>Log out</button> : null}
        </div>
      </header>
      {!bridge ? (
        <div className="banner alert alert-warn" role="status">
          <p>Workspace data is unavailable: the gateway cannot run this gojo version. Restart it to pick up the installed gojo.</p>
          <Terminal lines={[RESTART]} />
        </div>
      ) : null}
      {/* the Docs view has nothing to change, so nothing to be read-only about */}
      <ReadOnlyBanner reason={route.page === 'docs' ? null : readOnly} />
      <main>{children}</main>
    </div>
  );
}

export function Gate({ title, children }) {
  return (
    <div className="app gate">
      <main className="page narrow">
        <h1>{title}</h1>
        {children}
      </main>
    </div>
  );
}

export function NotFound() {
  return (
    <div className="page">
      <h1>Not found</h1>
      <p>This console page does not exist. <a href={href.overview()}>Back to the overview</a>.</p>
    </div>
  );
}

function Page({ route, client, session, canWrite }) {
  if (route.page === 'overview') return <OverviewPage client={client} session={session} />;
  if (route.page === 'mcp') return <McpPage client={client} session={session} canWrite={canWrite} focus={route.server || null} />;
  if (route.page === 'profiles') return <ProfilesPage client={client} />;
  if (route.page === 'docs') return <DocsPage client={client} route={route} />;
  if (route.page === 'workspace') return <WorkspacePage key={route.name} client={client} name={route.name} canWrite={canWrite} />;
  return <NotFound />;
}

export function SignedOut({ reason }) {
  const title = reason === 'logout' ? 'Signed out' : reason === 'expired' ? 'Session ended' : 'Sign in from a terminal';
  return (
    <Gate title={title}>
      <p>The console opens with a one-time link that only gojo can create. Run this on this machine:</p>
      <Terminal lines={[CONSOLE_OPEN]} />
    </Gate>
  );
}

/**
 * @param {object} props
 * @param {string|null} [props.csrf] write token taken from #csrf= on boot (csrf.js); null = read-only
 * @param {() => void} [props.onForgetCsrf] drops the stored token (sessionStorage)
 */
export function App({ csrf = null, onForgetCsrf = () => {} }) {
  const [boot, setBoot] = useState({ state: 'loading', session: null, error: null });
  const [loggingOut, setLoggingOut] = useState(false);
  const [readOnly, setReadOnly] = useState(csrf ? null : 'missing');
  const [client] = useState(() => createClient({
    csrf,
    onUnauthorized: () => {
      onForgetCsrf();
      setBoot((b) => (b.state === 'ready' ? { state: 'expired', session: null, error: null } : b));
    },
    onCsrfRejected: () => {
      onForgetCsrf();
      setReadOnly('rejected');
    },
  }));
  const loc = useLocation();
  const route = parseRoute(loc.hash, loc.pathname);

  useEffect(() => {
    let live = true;
    client.session().then(
      (session) => { if (live) setBoot({ state: 'ready', session, error: null }); },
      (error) => { if (live) setBoot({ state: 'failed', session: null, error }); },
    );
    return () => { live = false; };
  }, [client]);

  useEffect(() => {
    const titles = { overview: 'Overview', mcp: 'MCP servers', profiles: 'Environments', docs: 'Docs', workspace: route.name };
    document.title = `${titles[route.page] || 'gojo'} · gojo console`;
  }, [route.page, route.name]);

  if (boot.state === 'loading') return <Gate title="gojo console"><Loading label="Connecting to the gateway" /></Gate>;
  if (boot.state === 'expired') return <SignedOut reason="expired" />;
  if (boot.state === 'logout') return <SignedOut reason="logout" />;
  if (boot.state === 'failed') {
    const code = boot.error && boot.error.code;
    if (code === 'unauthorized') return <SignedOut reason="none" />;
    if (code === 'auth_off') {
      return (
        <Gate title="Console disabled">
          <p>The console needs gateway client auth, and it is turned off on this machine (or the gateway listens beyond this computer).</p>
          <ErrorNote error={boot.error} title="Gateway refused the console" />
        </Gate>
      );
    }
    return <Gate title="gojo console"><ErrorNote error={boot.error} title="Could not reach the console API" /></Gate>;
  }

  const logout = async () => {
    setLoggingOut(true);
    try {
      await client.logout();
      client.forgetCsrf();
      onForgetCsrf();
      setBoot({ state: 'logout', session: null, error: null });
    } catch (error) {
      // unauthorized already switched to "Session ended"; anything else keeps the page
      setLoggingOut(false);
      setBoot((b) => (b.state === 'ready' ? { ...b, error } : b));
    }
  };
  return (
    <Shell session={boot.session} route={route} onLogout={logout} loggingOut={loggingOut} readOnly={readOnly}>
      {boot.error ? <ErrorNote error={boot.error} title="Could not log out" /> : null}
      <Page route={route} client={client} session={boot.session} canWrite={!readOnly} />
    </Shell>
  );
}
