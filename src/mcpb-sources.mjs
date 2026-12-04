import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const fail = (message) => { throw new Error(message); };
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const fileSha256 = (file) => sha256(fs.readFileSync(file));

export function validateBundleSource(raw, label = 'bundle source') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${label} must be an object`);
  if (typeof raw.repository !== 'string' || !raw.repository.trim()) fail(`${label}.repository is required`);
  for (const key of Object.keys(raw)) {
    if (!['repository', 'ref', 'commit', 'path'].includes(key)) fail(`${label}: unsupported key '${key}'`);
  }
  if (raw.ref !== undefined && (typeof raw.ref !== 'string' || !raw.ref.trim())) fail(`${label}.ref must be a non-empty string`);
  if (raw.commit !== undefined && !/^[0-9a-f]{40}$/i.test(raw.commit)) fail(`${label}.commit must be a full 40-character commit SHA`);
  const subdir = raw.path || '.';
  if (typeof subdir !== 'string' || path.isAbsolute(subdir) || subdir.split(/[\\/]/).some((p) => p === '..')) {
    fail(`${label}.path must stay inside the repository`);
  }
  return { repository: raw.repository.trim(), ref: raw.ref || '', commit: (raw.commit || '').toLowerCase(), path: subdir };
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

const git = (repo, args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
const gitOutput = (repo, args, label) => {
  const r = git(repo, args);
  if (r.status !== 0) fail(`${label || `git ${args.join(' ')}`}: ${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout.trim();
};
const resolveCommit = (checkout, source) => {
  if (source.commit) return gitOutput(checkout, ['rev-parse', '--verify', `${source.commit}^{commit}`], `bundle source commit ${source.commit} not found`);
  if (source.ref) {
    for (const candidate of [`origin/${source.ref}`, source.ref]) {
      const r = git(checkout, ['rev-parse', '--verify', `${candidate}^{commit}`]);
      if (r.status === 0) return r.stdout.trim();
    }
    fail(`bundle source ref ${source.ref} not found in ${source.repository}`);
  }
  return gitOutput(checkout, ['rev-parse', '--verify', 'origin/HEAD^{commit}'], 'could not resolve bundle repository default branch');
};

function materializeSource(source, stateDir) {
  const key = sha256(`${source.repository}\0${source.ref}\0${source.path}`).slice(0, 20);
  const checkout = path.join(stateDir, 'bundle-sources', key);
  if (!fs.existsSync(path.join(checkout, '.git'))) {
    fs.rmSync(checkout, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(checkout), { recursive: true });
    const r = spawnSync('git', ['clone', '--no-checkout', source.repository, checkout], { encoding: 'utf8' });
    if (r.status !== 0) fail(`could not clone bundle repository ${source.repository}: ${(r.stderr || '').trim()}`);
  } else {
    gitOutput(checkout, ['fetch', 'origin', '--prune', '--tags'], `could not fetch bundle repository ${source.repository}`);
  }
  const commit = resolveCommit(checkout, source);
  gitOutput(checkout, ['checkout', '--detach', commit], `could not check out bundle source ${commit}`);
  const root = path.resolve(checkout, source.path);
  if (root !== path.resolve(checkout) && !root.startsWith(`${path.resolve(checkout)}${path.sep}`)) fail('bundle source path escapes its repository');
  if (!fs.existsSync(root)) fail(`bundle source path ${source.path} does not exist at ${commit}`);
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.mcpb')) files.push(full);
    }
  };
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink()) fail(`bundle source path ${source.path} is a symlink`);
  if (stat.isFile()) {
    // A source can name one exact bundle instead of a directory to scan.
    if (!root.endsWith('.mcpb')) fail(`bundle source path ${source.path} is not a .mcpb file`);
    files.push(root);
  } else walk(root);
  return { checkout, commit, files: files.sort() };
}

/**
 * Fetch declared repositories and materialize content-addressed .mcpb files.
 * inspectBundle is supplied by the CLI's existing manifest inspector.
 */
export function syncBundleSources({ sources, stateDir, cacheRoot, inspectBundle, bundleFileName, log = () => {} }) {
  const destination = path.join(cacheRoot, 'bundles');
  fs.mkdirSync(destination, { recursive: true });
  const resolutions = [];
  for (const source of sources) {
    const resolved = materializeSource(source, stateDir);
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
    log(`bundle source ${source.repository}@${resolved.commit.slice(0, 12)}: ${bundles.length} bundle(s)`);
  }
  // Never prune older content-addressed bundles here: the catalog may still
  // pin one after the source repository advances. Upgrade is a catalog change.
  return resolutions;
}

export const bundleSearchPath = (environmentDir, cacheRoot) => [environmentDir, cacheRoot].join(path.delimiter);
