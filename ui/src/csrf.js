// The write token (CSRF) reaches the page exactly once: the login page's meta refresh
// lands on /#csrf=<token>. The session cookie alone never yields it (GET /session does
// not return it), so a stolen cookie can read but not write. The token lives in this
// tab's sessionStorage only; a fresh tab, or a tab whose token was rejected, is read-only
// until the user runs `gojo console open` again. Nothing re-fetches it automatically.

export const CSRF_KEY = 'gojo-console-csrf';
const TOKEN = /^[A-Za-z0-9_-]{16,256}$/;

/**
 * Boot step, before the first render: move a `#csrf=` fragment into sessionStorage and
 * strip it from the address bar (and history) with replaceState. Returns the token this
 * tab may use, or null for read-only.
 */
export function takeCsrf(loc, storage, history) {
  const hash = String((loc && loc.hash) || '');
  if (hash.startsWith('#csrf=')) {
    const token = hash.slice('#csrf='.length);
    // strip it whatever it holds: a fragment must never keep a token in history
    try { history.replaceState(null, '', `${loc.pathname}${loc.search || ''}`); } catch { /* keep going */ }
    if (TOKEN.test(token)) {
      try { storage.setItem(CSRF_KEY, token); } catch { /* storage off: memory only for this load */ }
      return token;
    }
    forgetCsrf(storage);
    return null;
  }
  try {
    const kept = storage.getItem(CSRF_KEY);
    return kept && TOKEN.test(kept) ? kept : null;
  } catch {
    return null;
  }
}

export function forgetCsrf(storage) {
  try { storage.removeItem(CSRF_KEY); } catch { /* nothing stored */ }
}
