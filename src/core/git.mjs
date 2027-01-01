// Git: running it, validating the sources and refs gojo hands to it (they come
// from shared, possibly untrusted files), and masking credentials in URLs.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, warn } from '../cli/output.mjs';
import { realpathLoose } from './paths.mjs';

// Every repository URL gojo hands to Git comes from shared, possibly untrusted
// files (domain.json, profile plugins.json). Only plain transports are allowed:
// https, ssh, scp-like user@host:path, and local paths/file:// (with a warning).
export const warnedLocalSources = new Set();

/**
 * Mask the secret-bearing parts of a URL before it reaches any output: the
 * userinfo becomes '***' and every query-string value becomes '***'. Error and
 * warning paths must always pass URLs through this.
 */
export function maskGitUrl(url) {
  const s = String(url ?? '');
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) return s; // scp-like and plain paths carry no password
  let u;
  try { u = new URL(s); } catch { return '<unparseable URL>'; }
  if (u.username || u.password) { u.username = '***'; u.password = u.password ? '***' : ''; }
  for (const key of [...new Set(u.searchParams.keys())]) u.searchParams.set(key, '***');
  return u.toString();
}

/** maskGitUrl for every URL-looking token inside free text (e.g. Git stderr). */
export function maskTextUrls(text) {
  return String(text ?? '').replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"`<>]+/g, (m) => maskGitUrl(m));
}

/** maskTextUrls applied to every string in a JSON-like value (plan/report output). */
export function maskDeepUrls(value) {
  if (typeof value === 'string') return maskTextUrls(value);
  if (Array.isArray(value)) return value.map(maskDeepUrls);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeepUrls(v)]));
  }
  return value;
}

// Query parameters that conventionally smuggle credentials (?access_token=…).
export const CREDENTIAL_QUERY_RE = /token|secret|key|password|sig|credential/i;

export function gitSourceProblem(url) {
  if (typeof url !== 'string' || !url.trim()) return 'must be a non-empty string';
  if (url.startsWith('-')) return "must not start with '-'";
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) return 'must not use a Git remote helper (<transport>::)';
  if (/[\s\0-\x1f\x7f]/.test(url)) return 'must not contain whitespace or control characters';
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase();
  if (scheme) {
    if (!['https', 'ssh', 'file'].includes(scheme)) return `transport ${scheme}:// is not allowed (use https, ssh or file)`;
    let parsed;
    try { parsed = new URL(url); } catch { return 'is not a valid URL'; }
    if (scheme === 'file') {
      if (parsed.username || parsed.password) return 'file:// URLs must not embed credentials';
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') return 'file:// URLs must reference a local absolute path, not a remote host';
      if (!parsed.pathname.startsWith('/')) return 'file:// URLs must reference an absolute local path';
      if (parsed.search || parsed.hash) return 'file:// URLs must not carry a query string or fragment';
      return 'file';
    }
    if (parsed.password || (scheme === 'https' && parsed.username)) return 'must not embed credentials';
    for (const key of parsed.searchParams.keys()) {
      if (CREDENTIAL_QUERY_RE.test(key)) return `must not carry credentials in the query string (remove '${key}'; the value is not shown)`;
    }
    if (!parsed.hostname) return 'needs a host';
    return null;
  }
  const scp = /^(?:([A-Za-z0-9._~-]+)@)?([A-Za-z0-9][A-Za-z0-9.-]*):(.+)$/.exec(url);
  if (scp && !/^[A-Za-z]$/.test(scp[2])) { // C:\path is a Windows drive, not a host
    if (scp[3].startsWith('-')) return "path must not start with '-'";
    return null;
  }
  return 'file'; // a local path
}

/**
 * Compare an existing clone's `remote.origin.url` with the URL domain.json
 * declares: trailing '/' and '.git' are ignored, local paths compare by real
 * path (relative declarations resolve against the workspace) and equivalent
 * https/ssh/scp-like forms compare by host and path. A mismatch is reported,
 * never repaired - gojo does not rewrite a remote.
 */
export function gitOriginUrl(dest) {
  const r = spawnSync('git', ['-C', dest, 'config', '--local', '--get', 'remote.origin.url'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return (r.stdout || '').trim() || null;
}

export function normalizeOriginUrl(url, base) {
  let s = String(url || '').trim();
  if (!s) return '';
  let local = null;
  if (/^file:\/\//i.test(s)) { try { local = fileURLToPath(s); } catch { return `raw:${s}`; } }
  else if (gitSourceProblem(s) === 'file') local = s;
  if (local !== null) {
    const p = path.isAbsolute(local) ? local : path.join(base || process.cwd(), local);
    return `local:${realpathLoose(p)}`;
  }
  s = s.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/.exec(s);
  if (scheme) {
    let host = scheme[2].replace(/^[^@]*@/, '').toLowerCase(); // drop userinfo
    if (scheme[1].toLowerCase() === 'ssh') host = host.replace(/:22$/, '');
    return `remote:${host}${(scheme[3] || '').replace(/\/+$/, '')}`;
  }
  const scp = /^(?:[A-Za-z0-9._~-]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):(.+)$/.exec(s);
  if (scp && !/^[A-Za-z]$/.test(scp[1])) return `remote:${scp[1].toLowerCase()}/${scp[2].replace(/^\/+/, '').replace(/\/+$/, '')}`;
  return `raw:${s}`;
}

export function assertGitSource(url, label) {
  const problem = gitSourceProblem(url);
  if (problem === 'file') {
    if (!warnedLocalSources.has(url)) {
      warnedLocalSources.add(url);
      warn(`${label} uses a local/file repository (${maskGitUrl(url)}); fine for tests and mirrors, not for shared workspaces`, 'local-git-source');
    }
    return url;
  }
  if (problem) fail(`${label}: repository URL ${problem}`);
  return url;
}

/** A branch/tag name gojo passes to Git: no option-looking or path-escaping values. */
export function gitRefProblem(ref) {
  if (typeof ref !== 'string' || !ref) return 'must be a non-empty string';
  if (ref.startsWith('-')) return "must not start with '-'";
  if (!/^[A-Za-z0-9._\/@+-]+$/.test(ref) || ref.includes('..') || ref.includes('@{') || ref.endsWith('/') || ref.endsWith('.lock')) {
    return 'is not a valid Git ref name';
  }
  return null;
}

export const COMMIT_RE = /^[0-9a-f]{40,64}$/;

/**
 * Run git without blocking, so several clones or fetches can run at once.
 * Resolves (never rejects) with the exit status and the end of stderr.
 */
export function gitAsync(args) {
  return new Promise((resolve) => {
    let stderr = '';
    const child = spawn('git', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', (error) => resolve({ status: null, stderr: error.message }));
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

export function assertCommit(commit, label) {
  if (typeof commit !== 'string' || !COMMIT_RE.test(commit)) fail(`${label}: '${commit}' is not a full commit id`);
  return commit;
}

export function gitOutput(repo, args, label) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (r.status !== 0) fail(`${label}: ${(r.stderr || r.stdout || '').trim().slice(-400)}`);
  return (r.stdout || '').trimEnd();
}

export function repositoryHead(repo) {
  return gitOutput(repo, ['rev-parse', '--verify', 'HEAD'], `could not resolve repository HEAD in ${repo}`);
}

export function repositoryDirty(repo) {
  return gitOutput(repo, ['status', '--porcelain'], `could not inspect repository state in ${repo}`).length > 0;
}

/**
 * A question Git answers with its output, or with exit 1 for "there is none".
 * Every other end (killed, no memory, a broken repository) is no answer, and a
 * decision must not take it for "none": the command ends and says so.
 */
export function gitAnswer(cwd, args) {
  const r = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0) return (r.stdout || '').trim();
  if (r.status === 1 && !r.error) return null;
  return fail(`git ${args[0]} gave no answer, so its result is unknown and nothing was decided on it: ${maskTextUrls((r.stderr || r.error?.message || `exit ${r.status ?? r.signal}`).trim()).slice(-400)}`);
}

export function gitText(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : null;
}
