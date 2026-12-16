import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeRemoteUrl } from './superproject.mjs';
import { UserError } from './errors.mjs';
import { warn } from './cli/output.mjs';

const fail = (message) => { throw new UserError(message); };
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const fileSha256 = (file) => sha256(fs.readFileSync(file));

export const maskRepository = (value) => String(value)
  .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+@/g, '$1***@')
  .replace(/([?&][^=&\s]*(?:token|secret|key|password|sig|credential)[^=&\s]*=)[^&\s]*/gi, '$1***');

const FILE_WARNING = 'local file bundle repositories are trusted inputs; verify their contents and provenance';
// Informational provenance notice: visible, but never a --strict failure.
export const FILE_WARNING_CODE = 'local-bundle-source';

function normalizeRepository(repository, label) {
  const value = repository.trim();
  if (value.startsWith('-')) fail(`${label}.repository must not start with '-'`);
  if (/^ext::/i.test(value)) fail(`${label}.repository must not use the ext transport`);
  if (/^[a-z][a-z0-9+.-]*::/i.test(value)) fail(`${label}.repository must not use remote-helper transports`);

  if (path.isAbsolute(value)) return { repository: value, protocol: 'file', warning: FILE_WARNING };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url;
    try { url = new URL(value); } catch { fail(`${label}.repository is not a valid URL`); }
    for (const key of url.searchParams.keys()) {
      if (/token|secret|key|password|sig|credential/i.test(key)) {
        fail(`${label}.repository carries a credential query parameter '${key}'`);
      }
    }
    if (url.protocol === 'https:') {
      if (!url.hostname || url.username || url.password) fail(`${label}.repository HTTPS URLs must not contain credentials`);
      return { repository: value, protocol: 'https' };
    }
    if (url.protocol === 'ssh:') {
      if (!url.hostname || url.password) fail(`${label}.repository SSH URLs must not contain a password`);
      return { repository: value, protocol: 'ssh' };
    }
    if (url.protocol === 'file:') {
      if (url.username || url.password || (url.hostname && url.hostname !== 'localhost')) {
        fail(`${label}.repository file URLs must be local and contain no credentials`);
      }
      let local;
      try { local = fileURLToPath(url); } catch { fail(`${label}.repository file URL is not a local absolute path`); }
      return { repository: local, protocol: 'file', warning: FILE_WARNING };
    }
    fail(`${label}.repository protocol must be https, ssh, scp-like or file`);
  }
  if (!/\s/.test(value) && !/^[A-Za-z]:[\\/]/.test(value)
      && /^(?:[A-Za-z0-9._-]+@)?(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+):.+$/.test(value)) {
    return { repository: value, protocol: 'scp' };
  }
  fail(`${label}.repository protocol must be https, ssh, scp-like or file`);
}

export function validateBundleSource(raw, label = 'bundle source') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${label} must be an object`);
  if (typeof raw.repository !== 'string' || !raw.repository.trim()) fail(`${label}.repository is required`);
  for (const key of Object.keys(raw)) {
    if (!['repository', 'ref', 'commit', 'path'].includes(key)) fail(`${label}: unsupported key '${key}'`);
  }
  if (raw.ref !== undefined && (typeof raw.ref !== 'string' || !raw.ref.trim() || raw.ref.trim().startsWith('-'))) {
    fail(`${label}.ref must be a non-empty string that does not start with '-'`);
  }
  if (raw.commit !== undefined && !/^[0-9a-f]{40}$/i.test(raw.commit)) fail(`${label}.commit must be a full 40-character commit SHA`);
  const subdir = raw.path || '.';
  if (typeof subdir !== 'string' || path.isAbsolute(subdir) || subdir.split(/[\\/]/).some((p) => p === '..')) {
    fail(`${label}.path must stay inside the repository`);
  }
  return {
    ...normalizeRepository(raw.repository, label),
    ref: raw.ref || '',
    commit: (raw.commit || '').toLowerCase(),
    path: subdir,
  };
}

export function bundleSourceProblems(raw, label = 'bundleSources') {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return [`${label} must be an array`];
  const problems = [];
  raw.forEach((source, i) => {
    try { validateBundleSource(source, `${label}[${i}]`); } catch (e) { problems.push(e.message); }
  });
  return problems;
}

export function declaredBundleSources(ws, environmentManifest, domain) {
  const declarations = [
    ...(environmentManifest?.bundleSources || []).map((raw) => ({ raw, owner: 'environment' })),
    ...(domain?.mcp?.bundleSources || []).map((raw) => ({ raw, owner: 'workspace' })),
  ];
  const seen = new Set();
  const result = [];
  for (const { raw, owner } of declarations) {
    const source = validateBundleSource(raw, `${owner} bundleSources[${result.length}]`);
    const key = `${source.repository}\0${source.ref}\0${source.commit}\0${source.path}`;
    if (!seen.has(key)) { seen.add(key); result.push({ ...source, owner }); }
  }
  return result;
}

export function bundleCacheRoot(stateDir, ws, environmentDir) {
  const key = sha256(`${path.resolve(ws)}\0${path.resolve(environmentDir)}`).slice(0, 16);
  return path.join(stateDir, 'bundle-files', key);
}

/** Identity of one declared source: the marker key and the checkout-cache key shape. */
export function bundleSourceKey(source) {
  return sha256(`${source.repository}\0${source.ref || ''}\0${source.commit || ''}\0${source.path || '.'}`).slice(0, 20);
}

/** A source counts as synced once sync wrote its marker under <cacheRoot>/sources. Never pruned. */
export function bundleSourceSynced(cacheRoot, source) {
  return fs.existsSync(path.join(cacheRoot, 'sources', `${bundleSourceKey(source)}.json`));
}

// The soft path (new/setup) no longer runs inside the SSH pre-flight, so
// its git calls must never stop for a password, passphrase or host-key prompt:
// non-interactive and bounded. The loud `mcp bundle sync` keeps the defaults.
export const GIT_TIMEOUT_MS = 120000;
export const bundleGitEnv = () => {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -oBatchMode=yes -oConnectTimeout=15';
  return env;
};
export const nonInteractiveGitOptions = () => ({ timeout: GIT_TIMEOUT_MS, env: bundleGitEnv() });
const gitFailure = (r, gitOptions) => (gitOptions?.timeout && (r.error?.code === 'ETIMEDOUT' || r.signal)
  ? `timed out after ${Math.round(gitOptions.timeout / 1000)}s`
  : (r.stderr || r.stdout || '').trim());
const git = (repo, args, gitOptions = {}) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', ...gitOptions });
const gitOutput = (repo, args, label, gitOptions) => {
  const r = git(repo, args, gitOptions);
  if (r.status !== 0) fail(`${maskRepository(label || `git ${args.join(' ')}`)}: ${maskRepository(gitFailure(r, gitOptions))}`);
  return r.stdout.trim();
};
const resolveCommit = (checkout, source, gitOptions) => {
  if (source.commit) return gitOutput(checkout, ['rev-parse', '--verify', '--end-of-options', `${source.commit}^{commit}`], `bundle source commit ${source.commit} not found`, gitOptions);
  if (source.ref) {
    for (const candidate of [`origin/${source.ref}`, source.ref]) {
      const r = git(checkout, ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`], gitOptions);
      if (r.status === 0) return r.stdout.trim();
    }
    fail(`bundle source ref ${source.ref} not found in ${maskRepository(source.repository)}`);
  }
  return gitOutput(checkout, ['rev-parse', '--verify', '--end-of-options', 'origin/HEAD^{commit}'], 'could not resolve bundle repository default branch', gitOptions);
};

const inside = (candidate, root) => {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

function assertCachedOrigin(checkout, source, gitOptions) {
  // The stored value, not `git remote get-url`: the latter applies the user's
  // insteadOf/pushInsteadOf rewrites, so a legitimate clone would look foreign.
  const actual = gitOutput(checkout, ['config', '--local', '--get', 'remote.origin.url'], 'could not read cached bundle source origin', gitOptions);
  let matches = false;
  try {
    const cached = normalizeRepository(actual, 'cached bundle source origin');
    const declared = normalizeRepository(source.repository, 'declared bundle source');
    matches = normalizeRemoteUrl(cached.repository) === normalizeRemoteUrl(declared.repository);
  } catch (error) {
    fail(`could not validate cached bundle source origin: ${maskRepository(error.message)}`);
  }
  if (!matches) fail(`cached bundle source origin does not match declared repository ${maskRepository(source.repository)}`);
}

function materializeSource(source, stateDir, gitOptions = {}) {
  const key = sha256(`${source.repository}\0${source.ref}\0${source.path}`).slice(0, 20);
  const checkout = path.join(stateDir, 'bundle-sources', key);
  fs.mkdirSync(path.dirname(checkout), { recursive: true });
  if (fs.existsSync(checkout) && fs.lstatSync(checkout).isSymbolicLink()) fail(`bundle source checkout is a symlink: ${checkout}`);
  if (!fs.existsSync(path.join(checkout, '.git'))) {
    fs.rmSync(checkout, { recursive: true, force: true });
    const r = spawnSync('git', ['clone', '--no-checkout', '--', source.repository, checkout], { encoding: 'utf8', ...gitOptions });
    if (r.status !== 0) fail(`could not clone bundle repository ${maskRepository(source.repository)}: ${maskRepository(gitFailure(r, gitOptions))}`);
  } else {
    // Cache keys are only lookup hints: never fetch from an unverified clone.
    assertCachedOrigin(checkout, source, gitOptions);
    gitOutput(checkout, ['fetch', 'origin', '--prune', '--tags'], `could not fetch bundle repository ${maskRepository(source.repository)}`, gitOptions);
  }
  const commit = resolveCommit(checkout, source, gitOptions);
  gitOutput(checkout, ['checkout', '--detach', commit, '--'], `could not check out bundle source ${commit}`, gitOptions);
  const checkoutReal = fs.realpathSync(checkout);
  if (!inside(checkoutReal, fs.realpathSync(path.dirname(checkout)))) fail('bundle source checkout resolves outside its cache');
  const root = path.resolve(checkoutReal, source.path);
  if (!inside(root, checkoutReal)) fail('bundle source path escapes its repository');
  if (!fs.existsSync(root)) fail(`bundle source path ${source.path} does not exist at ${commit}`);
  if (fs.lstatSync(root).isSymbolicLink()) fail(`bundle source path ${source.path} is a symlink`);
  const rootReal = fs.realpathSync(root);
  if (!inside(rootReal, checkoutReal)) fail(`bundle source path ${source.path} escapes its repository through a symlinked parent`);
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.mcpb')) files.push(full);
    }
  };
  const stat = fs.statSync(rootReal);
  if (stat.isFile()) {
    // A source can name one exact bundle instead of a directory to scan.
    if (!rootReal.endsWith('.mcpb')) fail(`bundle source path ${source.path} is not a .mcpb file`);
    files.push(rootReal);
  } else walk(rootReal);
  return { checkout: checkoutReal, commit, files: files.sort() };
}

/**
 * Fetch declared repositories and materialize content-addressed .mcpb files.
 * inspectBundle is supplied by the CLI's existing manifest inspector.
 */
export function syncBundleSources({ sources, stateDir, cacheRoot, inspectBundle, bundleFileName, log = () => {}, onWarning, onSourceError, nonInteractive = false }) {
  const gitOptions = nonInteractive ? nonInteractiveGitOptions() : {};
  const destination = path.join(cacheRoot, 'bundles');
  const markers = path.join(cacheRoot, 'sources');
  fs.mkdirSync(destination, { recursive: true });
  const resolutions = [];
  for (const rawSource of sources) {
    try {
      const input = { repository: rawSource.repository, path: rawSource.path };
      if (rawSource.ref) input.ref = rawSource.ref;
      if (rawSource.commit) input.commit = rawSource.commit;
      const source = { ...rawSource, ...validateBundleSource(input) };
      if (source.warning) {
        const message = `${source.warning} (${maskRepository(source.repository)})`;
        if (onWarning) onWarning(message, source, FILE_WARNING_CODE);
        else warn(message, FILE_WARNING_CODE);
      }
      const resolved = materializeSource(source, stateDir, gitOptions);
      const bundles = [];
      for (const file of resolved.files) {
        const info = inspectBundle(file);
        if (info.sha256 !== fileSha256(file)) fail(`${file}: bundle digest changed while reading it`);
        const name = bundleFileName(info);
        const target = path.join(destination, name);
        if (!fs.existsSync(target) || fileSha256(target) !== info.sha256) {
          const tmp = `${target}.tmp-${process.pid}`;
          fs.copyFileSync(file, tmp);
          fs.renameSync(tmp, target);
        }
        bundles.push({ name, sha256: info.sha256 });
      }
      resolutions.push({ ...source, commit: resolved.commit, checkout: resolved.checkout, bundles });
      fs.mkdirSync(markers, { recursive: true });
      fs.writeFileSync(path.join(markers, `${bundleSourceKey(source)}.json`), `${JSON.stringify({ commit: resolved.commit, at: new Date().toISOString() })}\n`);
      log(`bundle source ${maskRepository(source.repository)}@${resolved.commit.slice(0, 12)}: ${bundles.length} bundle(s)`);
    } catch (error) {
      if (!onSourceError) throw error;
      onSourceError(rawSource, error);
    }
  }
  // Never prune older content-addressed bundles here: the catalog may still
  // pin one after the source repository advances. Upgrade is a catalog change.
  return resolutions;
}

export const bundleSearchPath = (environmentDir, cacheRoot) => [environmentDir, cacheRoot].join(path.delimiter);
