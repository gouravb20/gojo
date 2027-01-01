import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';
import { gojoCheckout, localHeadProblem } from './gojo-branch.mjs';

// `gojo publish`: turn a workspace (domain.json + declared repositories) into a
// Git superproject. Planning is read-only; only applySuperproject mutates, and
// only it can push. The sole planning-time network access is the explicit
// --resolve-remote opt-in (git ls-remote). All subprocesses use argv arrays.

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const DOMAIN_IGNORES = ['/.claude/', '/.worktrees/', '/domain.local.json', '/.gojo/state/', '/.gojo/context/active/', '/.gojo/context/tasks/'];
const ROOT_FILES = new Set([
  'domain.json', 'domain.lock.json', 'domain.schema.json', 'domain.lock.schema.json',
  '.gitignore', '.gitattributes', '.env.example',
]);
const ROOT_DOC = /^(README|LICENSE|LICENCE|CHANGELOG|CONTRIBUTING|RUNBOOK|NOTICE)(\..+)?$/i;
const DEFAULT_ASSET_DIRS = ['docs', '.gojo/mcp', '.gojo/context'];
const LOCAL_STATE_DIRS = ['.gojo/state', '.gojo/context/active', '.gojo/context/tasks'];

const DENIED_SEGMENTS = new Set([
  '.git', '.claude', '.claude-home', '.worktrees', 'node_modules', '__pycache__',
  '.venv', '.idea', '.vscode', '.cache', 'tmp', 'logs',
]);
const DENIED_BASENAMES = new Set([
  '.ds_store', 'domain.local.json', 'secrets.json', '.gojo.json', '.netrc', '.npmrc',
  'credentials', 'credentials.json', 'dockerconfigjson', '.dockerconfigjson', 'thumbs.db',
  'settings.json', 'settings.local.json',
]);
const DENIED_SUFFIX = ['.pem', '.key', '.p12', '.pfx', '.keystore', '.jks', '.kdb', '.log', '.sock'];

const SECRET_PATTERNS = [
  { name: 'private key', re: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/ },
  { name: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'GitLab token', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'OpenAI-style key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'bearer token', re: /\bvlrsso_[A-Za-z0-9_-]{8,}\b/ },
  // Quoted or bare keys, quoted or bare values; obvious placeholders excluded
  // in scanContent. The mask only ever shows the key prefix, never the value.
  { name: 'assigned credential', re: /["']?\b(?:api[_-]?key|api[_-]?secret|secret|token|password|passwd|access[_-]?key)\b["']?\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9_/+\-.=]{7,})["']?/i },
  { name: 'credential URL', re: /[a-z][a-z0-9+.-]*:\/\/[^\s/'":]+:[^\s/'"@]+@/i },
];

/** Text that is not gojo's own, such as what a Git host answered, without anything that looks like a credential. */
export function maskSecrets(text) {
  return SECRET_PATTERNS.reduce((out, { re }) => out.replace(new RegExp(re.source, `${re.flags}g`),
    (match, value) => (typeof value === 'string' ? match.replace(value, () => '<redacted>') : '<redacted>')), String(text ?? ''));
}

const PLACEHOLDER_VALUE = /^(?:example|sample|placeholder|dummy|changeme|change-me|your[-_]|xxx+|test[-_]?|not-a-|redacted|\*+|<|\$\{|todo)/i;

/** Never write through a symlink or a non-regular generated file. */
function generatedPathProblem(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { return null; }
  if (stat.isSymbolicLink()) return 'is a symlink';
  if (!stat.isFile()) return 'is not a regular file';
  return null;
}

/** lstat every existing parent component; symlinked parents are never followed. */
function parentSymlinkProblem(base, rel) {
  const parts = rel.split('/');
  let current = base;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); } catch { return null; } // missing parents are created later
    if (stat.isSymbolicLink()) return `${rel}: parent ${current} is a symlink`;
    if (!stat.isDirectory()) return `${rel}: parent ${current} is not a directory`;
  }
  return null;
}

function generatedFileProblem(root, rel) {
  return parentSymlinkProblem(root, rel) || generatedPathProblem(path.join(root, rel));
}

function writeNoFollow(file, text) {
  const problem = generatedPathProblem(file);
  if (problem) throw new UserError(`${file} ${problem}; refusing to write through it`);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW);
  try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
}

/** Mask userinfo and credential query params for plan/report display. */
function maskRemoteUrl(value) {
  return String(value)
    .replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+@/, '$1***@')
    .replace(/([?&][^=&\s]*(?:token|secret|key|password|sig|credential)[^=&\s]*=)[^&\s]*/gi, '$1***');
}

const mask = (value) => {
  const text = String(value);
  return text.length <= 4 ? '****' : `${text.slice(0, 4)}…(${text.length} chars)`;
};

const git = (ws, args, env = {}) => spawnSync('git', ['-C', ws, ...args], {
  encoding: 'utf8',
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
});

const gitOutput = (ws, args, label) => {
  const r = git(ws, args);
  if (r.status !== 0) throw new UserError(`${label || `git ${args.join(' ')}`}: ${(r.stderr || r.stdout || '').trim()}`);
  return (r.stdout || '').trim();
};

const isGitRepo = (ws) => fs.existsSync(path.join(ws, '.git'));

/** Canonical form used only for comparing two remote URLs for equality. */
export function normalizeRemoteUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new UserError('remote URL must be non-empty');
  const scp = /^([A-Za-z0-9._-]+)@([A-Za-z0-9._-]+):(.+)$/.exec(raw);
  const text = scp && !raw.includes('://') ? `ssh://${scp[1]}@${scp[2]}/${scp[3]}` : raw;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) return path.resolve(text);
  const url = new URL(text);
  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase();
  url.hash = '';
  let pathname = url.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('.git')) pathname = pathname.slice(0, -4);
  url.pathname = pathname;
  return url.toString().replace(/\/+$/, '');
}

/**
 * Refuse URLs that carry credentials. SSH userinfo (git@host) and local paths
 * are fine; HTTP(S) userinfo, query tokens and embedded passwords are not.
 * Error messages mask the credential and never echo the URL.
 */
export function assertCleanRemoteUrl(value, label = 'remote URL') {
  const raw = String(value || '').trim();
  if (!raw) throw new UserError(`${label} must be non-empty`);
  if (raw.startsWith('-')) throw new UserError(`${label} must not start with '-' (option injection)`);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f"\\]/.test(raw)) throw new UserError(`${label} contains control characters or quotes`);
  if (raw.includes('://') && /\s/.test(raw)) throw new UserError(`${label} contains whitespace`);
  const scp = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:.+$/.test(raw) && !raw.includes('://');
  if (scp) return raw;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) return raw; // local path / bare repo
  const url = new URL(raw);
  if (url.password) throw new UserError(`${label} embeds a password (${mask(url.password)}); use a credential helper instead`);
  if (/^https?:$/.test(url.protocol) && url.username) {
    throw new UserError(`${label} embeds HTTP credentials (${mask(url.username)}); use a credential helper instead`);
  }
  for (const key of url.searchParams.keys()) {
    if (/token|secret|key|password|sig|credential/i.test(key)) {
      throw new UserError(`${label} carries a credential query parameter '${key}'`);
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    const hit = pattern.re.exec(raw);
    if (hit) throw new UserError(`${label} contains ${pattern.name} (${mask(hit[0])})`);
  }
  return raw;
}

function safeRelative(ws, value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new UserError(`${label} must be a non-empty path`);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f"\\]/.test(value)) throw new UserError(`${label} contains control characters, quotes or backslashes`);
  if (path.isAbsolute(value)) throw new UserError(`${label} must be relative to the workspace`);
  const root = path.resolve(ws);
  const resolved = path.resolve(root, value);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) throw new UserError(`${label} escapes the workspace`);
  return path.relative(root, resolved).split(path.sep).join('/');
}

function deniedReason(rel) {
  if (LOCAL_STATE_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`))) return 'task records and active context are machine-local';
  const segments = rel.split('/');
  for (const segment of segments) {
    if (DENIED_SEGMENTS.has(segment)) return `${segment}/ is never published`;
  }
  const base = segments.at(-1);
  const lower = base.toLowerCase();
  if (DENIED_BASENAMES.has(lower)) return `${base} is never published`;
  if (lower.startsWith('secrets')) return `${base} is never published`;
  if (lower.includes('.bak')) return `${base}: backup files are never published`;
  if (/^\.env(\..+)?$/.test(lower) && lower !== '.env.example') return 'environment files may hold credentials';
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(lower)) return 'SSH private keys are never published';
  if (DENIED_SUFFIX.some((s) => lower.endsWith(s))) return `${base}: file type is never published`;
  if (/\.(sqlite|db|dump|bak|backup)$/.test(lower)) return `${base}: local state is never published`;
  return null;
}

function looksBinary(buffer) {
  const length = Math.min(buffer.length, 8000);
  for (let i = 0; i < length; i++) if (buffer[i] === 0) return true;
  return false;
}

function scanContent(rel, buffer, findings, declaredUrls = []) {
  if (looksBinary(buffer)) return;
  const text = buffer.toString('utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const pattern of SECRET_PATTERNS) {
      const hit = pattern.re.exec(lines[i]);
      if (!hit) continue;
      if (pattern.name === 'assigned credential' && hit[1] && PLACEHOLDER_VALUE.test(hit[1])) continue;
      // A function call (api_key = os.getenv(...), token = rest.pop(0)) or an
      // environment reference (const apiKey = process.env.FOO_KEY) names where
      // a credential is read from; the literal text is not the credential.
      if (pattern.name === 'assigned credential' && hit[1]) {
        if (/^(?:process\.env|os\.environ)\./i.test(hit[1])) continue;
        if (lines[i][hit.index + hit[0].length] === '(') continue;
      }
      // Declared repository URLs are handled separately (placeholder in
      // .gitmodules + warning); don't double-report them as content secrets.
      if (declaredUrls.some((u) => u.includes(hit[0]))) continue;
      findings.push(`${rel}:${i + 1}: ${pattern.name} (${mask(hit[0])})`);
    }
  }
}

/** The secret scan of gojo publish for one file's content: findings as `<file>:<line>: <what> (<masked>)`. */
export function secretFindings(rel, buffer) {
  const findings = [];
  scanContent(rel, buffer, findings);
  return findings;
}

const NOT_CREDENTIALS = new Set(['.ds_store', 'thumbs.db', 'domain.local.json', 'settings.json', 'settings.local.json']);
const NOT_KEYS = new Set(['.log', '.sock']);

/** Why a file is refused for its name alone (keys, environment files, credential stores), or null. */
export function credentialFileReason(rel) {
  const lower = rel.split('/').at(-1).toLowerCase();
  if (/^\.env(\..+)?$/.test(lower) && lower !== '.env.example') return 'environment files may hold credentials';
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(lower) && !lower.endsWith('.pub')) return 'SSH private keys are never published';
  const named = DENIED_BASENAMES.has(lower) && !NOT_CREDENTIALS.has(lower);
  return named || DENIED_SUFFIX.some((suffix) => !NOT_KEYS.has(suffix) && lower.endsWith(suffix)) ? 'files that hold credentials are never published' : null;
}

/** Recursively collect publishable files below dir into out (relative paths). */
function collectTree(ws, rel, out, findings) {
  const abs = path.join(ws, rel);
  let entries;
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const childRel = `${rel}/${entry.name}`;
    const childAbs = path.join(ws, childRel);
    const denied = deniedReason(childRel);
    if (denied) {
      if (entry.isDirectory() || entry.isFile()) findings.skipped.push(`${childRel}: ${denied}`);
      continue;
    }
    let stat;
    try { stat = fs.lstatSync(childAbs); } catch { continue; }
    if (stat.isSymbolicLink()) { findings.blocking.push(`${childRel}: symlinks are not published`); continue; }
    if (stat.isDirectory()) { collectTree(ws, childRel, out, findings); continue; }
    if (!stat.isFile()) { findings.skipped.push(`${childRel}: not a regular file`); continue; }
    if (stat.size > MAX_FILE_BYTES) {
      findings.blocking.push(`${childRel}: ${stat.size} bytes exceeds the 10 MiB publish cap`);
      continue;
    }
    out.add(childRel);
  }
}

function gatherFiles(ws, assetPaths, repoPaths, declaredUrls = []) {
  const files = new Set();
  const findings = { blocking: [], skipped: [], secrets: [] };
  for (const rel of ROOT_FILES) {
    const abs = path.join(ws, rel);
    if (!fs.existsSync(abs)) continue;
    if (fs.lstatSync(abs).isSymbolicLink()) { findings.blocking.push(`${rel}: symlinks are not published`); continue; }
    files.add(rel);
  }
  for (const name of fs.readdirSync(ws)) {
    if (!ROOT_DOC.test(name)) continue;
    if (fs.lstatSync(path.join(ws, name)).isFile()) files.add(name);
  }
  const dirs = new Set([...DEFAULT_ASSET_DIRS, ...assetPaths]);
  for (const asset of dirs) {
    const rel = safeRelative(ws, asset, 'asset path');
    if (repoPaths.some((p) => rel === p || rel.startsWith(`${p}/`) || p.startsWith(`${rel}/`))) {
      findings.blocking.push(`${rel}: declared assets must not overlap declared repositories`);
      continue;
    }
    if (deniedReason(rel)) { findings.skipped.push(`${rel}: excluded local state`); continue; }
    if (!fs.existsSync(path.join(ws, rel))) continue;
    if (fs.lstatSync(path.join(ws, rel)).isSymbolicLink()) { findings.blocking.push(`${rel}: symlinks are not published`); continue; }
    if (fs.lstatSync(path.join(ws, rel)).isFile()) files.add(rel);
    else collectTree(ws, rel, files, findings);
  }
  const sorted = [...files].sort();
  for (const rel of sorted) {
    const stat = fs.lstatSync(path.join(ws, rel));
    if (stat.size > MAX_FILE_BYTES) {
      files.delete(rel);
      findings.blocking.push(`${rel}: ${stat.size} bytes exceeds the 10 MiB publish cap`);
      continue;
    }
    scanContent(rel, fs.readFileSync(path.join(ws, rel)), findings.secrets, declaredUrls);
  }
  return { files: sorted.filter((f) => files.has(f)), findings };
}

const currentBranch = (ws) => git(ws, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout?.trim() || '';
const validBranchName = (name) => spawnSync('git', ['check-ref-format', `refs/heads/${name}`], { encoding: 'utf8' }).status === 0;

function resolveRemoteCommit(url, ref) {
  const candidates = ref ? [`refs/heads/${ref}`, ref] : ['HEAD'];
  for (const candidate of candidates) {
    const r = spawnSync('git', ['ls-remote', '--', url, candidate], {
      encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (r.status !== 0) throw new UserError(`git ls-remote failed: ${(r.stderr || '').trim()}`);
    const line = (r.stdout || '').split(/\r?\n/).find(Boolean);
    if (line) return line.split(/\s+/)[0];
  }
  throw new UserError(`could not resolve ${ref || 'HEAD'} at the declared remote`);
}

/** A declared repo must become a gitlink, never a directory of tracked files. */
function trackedNonGitlink(ws, rel) {
  const r = git(ws, ['ls-files', '--stage', '--', rel, `${rel}/`]);
  if (r.status !== 0) return false;
  return (r.stdout || '').split(/\r?\n/).filter(Boolean).some((line) => !line.startsWith('160000 '));
}

const gitmodulesText = (repos) => repos.map((r) => {
  let section = `[submodule "${r.path}"]\n\tpath = ${r.path}\n\turl = ${r.url}\n`;
  if (r.ref && !/^[0-9a-f]{40,64}$/i.test(r.ref)) section += `\tbranch = ${r.ref}\n`;
  return section;
}).join('');

/** Split an existing .gitmodules into per-submodule sections keyed by path. */
function parseGitmodules(text) {
  const sections = [];
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const header = /^\[submodule "(.+)"\]\s*$/.exec(line);
    if (header) { current = { name: header[1], path: '', lines: [line] }; sections.push(current); continue; }
    if (!current) continue;
    const p = /^\s*path\s*=\s*(.+?)\s*$/.exec(line);
    if (p) current.path = p[1];
    if (line.trim()) current.lines.push(line);
  }
  return sections.map((s) => ({ ...s, text: `${s.lines.join('\n')}\n` }));
}

const trimSlashes = (value) => String(value).replace(/^\/+|\/+$/g, '');

/**
 * Gitlinks under the repositories root that no declaration claims, from the
 * text of `git ls-files --stage`. Gitlinks elsewhere (wiki, artifacts, tasks,
 * foreign submodules) are never candidates.
 */
export function undeclaredGitlinks(indexText, repositoriesRoot, declaredPaths) {
  const root = trimSlashes(repositoriesRoot);
  const declared = new Set([...declaredPaths].map(trimSlashes));
  return String(indexText).split(/\r?\n/)
    .map((line) => /^160000 [0-9a-f]+ \d\t(.+)$/.exec(line)?.[1])
    .filter((rel) => rel && (rel === root || rel.startsWith(`${root}/`)) && !declared.has(rel))
    .sort();
}

/** Names of the .gitmodules sections whose path is one of `paths`. */
export function gitmodulesNamesForPaths(text, paths) {
  const wanted = new Set(paths);
  return parseGitmodules(text).filter((section) => wanted.has(section.path)).map((section) => section.name);
}

/**
 * Read-only publish plan. Never initialises Git, writes files or pushes. The
 * single exception is opts.resolveRemote, which explicitly asks the network
 * for the commit of repositories that have no lock entry.
 */
export function planSuperproject(opts = {}) {
  const {
    ws, declared = [], repositoriesRoot = 'repos', lock = null, assetPaths = [],
    submodulesMode = true, teamName = null, branchTarget = null, origin,
    forceOrigin = false, skipUncloned = false, resolveRemote = false, ignoreRules = null,
  } = opts;
  if (!ws) throw new UserError('planSuperproject requires ws');
  const blocking = [];
  const warnings = [];
  const notes = [];
  const skippedRepositories = [];
  const root = path.resolve(ws);
  if (!fs.existsSync(path.join(root, 'domain.json'))) blocking.push('domain.json is missing; run gojo new first');
  if (!lock) blocking.push('domain.lock.json is missing; run gojo sync --update-lock first');

  let originUrl = '';
  if (origin && String(origin).trim()) {
    try { originUrl = assertCleanRemoteUrl(origin, 'origin URL'); }
    catch (e) { blocking.push(e.message); }
  }
  if (originUrl && (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(originUrl) || originUrl.startsWith('file://'))) {
    warnings.push('origin is a local path/URL; consumers on other machines cannot use it');
  }

  const declaredRepos = declared.map((d) => (typeof d === 'string' ? { path: d } : d)).filter((r) => r?.repo);
  const repoPaths = declaredRepos.map((r) => safeRelative(root, r.path, 'repository path'));
  const repos = [];
  const lockEntries = lock?.repositories || {};
  for (const repo of declaredRepos) {
    const rel = safeRelative(root, repo.path, 'repository path');
    const entry = { path: rel, url: repo.repo, commit: null, cloned: false, dirty: false, source: 'lock', ref: repo.ref || null };
    if (entry.ref && !/^[A-Za-z0-9._/-]+$/.test(entry.ref)) {
      blocking.push(`${rel}: unsafe ref (only letters, digits, dot, slash, underscore and dash are allowed)`);
      continue;
    }
    try { assertCleanRemoteUrl(repo.repo, `${rel} URL`); }
    catch (e) {
      // Blocking, and the raw URL never enters the plan, .gitmodules or output.
      blocking.push(`${rel}: declared repository URL carries credentials (${e.message}); remove them from domain.json`);
      continue;
    }
    const dest = path.join(root, rel);
    const cloned = isGitRepo(dest);
    entry.cloned = cloned;
    // pin 'head' (the artifacts submodule) publishes the clone's current
    // commit: it is never locked, so there is no lock entry to agree with.
    const pinHead = repo.pin === 'head';
    if (pinHead) entry.pin = 'head';
    const locked = pinHead ? null : lockEntries[rel]?.commit || null;
    if (isGitRepo(root) && trackedNonGitlink(root, rel)) {
      blocking.push(`${rel}: tracked as normal files, not a gitlink; untrack it before publishing`);
    }
    if (cloned) {
      let head = '';
      // pinRef (the tasks clone, which sits on a user branch) publishes the
      // shared branch tip instead of the checked-out commit.
      const headSpec = repo.pinRef ? `refs/heads/${repo.pinRef}` : 'HEAD';
      try { head = (repo.pinRef ? null : gojoCheckout(dest)?.commit) || gitOutput(dest, ['rev-parse', '--verify', headSpec], `${rel}: could not resolve ${repo.pinRef || 'HEAD'}`); }
      catch (e) { blocking.push(e.message); }
      const local = repo.pinRef ? null : localHeadProblem(dest);
      if (local) blocking.push(`${rel}: ${local}`);
      entry.dirty = Boolean(git(dest, ['status', '--porcelain']).stdout?.trim());
      if (entry.dirty) warnings.push(`${rel}: uncommitted changes are not part of the gitlink`);
      if (head) {
        // Read the stored value: `git remote get-url` applies insteadOf rewrites.
        let cloneUrl = '';
        try { cloneUrl = assertCleanRemoteUrl(git(dest, ['config', '--local', '--get', 'remote.origin.url']).stdout?.trim() || '', `${rel}: clone origin URL`); }
        catch (e) { blocking.push(e.message); }
        if (cloneUrl) {
          let same = false;
          try { same = normalizeRemoteUrl(cloneUrl) === normalizeRemoteUrl(repo.repo); }
          catch { same = cloneUrl === repo.repo; }
          if (!same) blocking.push(`${rel}: clone origin URL differs from the declared domain.json URL`);
        }
        if (!git(dest, ['for-each-ref', '--contains', head, 'refs/remotes']).stdout?.trim()) {
          warnings.push(`${rel}: HEAD is not on any remote-tracking branch (local refs may be stale; publish does not fetch)`);
        }
      }
      if (head && locked && head !== locked) {
        blocking.push(`${rel}: cloned HEAD ${head.slice(0, 12)} differs from domain.lock.json ${locked.slice(0, 12)}; run gojo sync --update-lock first`);
      }
      entry.commit = locked || head;
      entry.source = 'head';
    } else if (locked) {
      entry.commit = locked;
      entry.source = 'lock';
    }
    if (pinHead) {
      if (!cloned) {
        entry.source = 'skip';
        skippedRepositories.push(rel);
        notes.push(`${rel}: not cloned here; any existing gitlink is kept`);
      }
    } else if (!locked) {
      if (resolveRemote) {
        try {
          entry.commit = resolveRemoteCommit(repo.repo, repo.ref);
          entry.source = 'remote';
          warnings.push(`${rel}: no lock entry; resolved ${entry.commit.slice(0, 12)} from the declared remote`);
        } catch (e) { blocking.push(`${rel}: ${e.message}`); }
      } else if (skipUncloned && !cloned) {
        entry.source = 'skip';
        skippedRepositories.push(rel);
        notes.push(`${rel}: skipped (uncloned, no lock entry)`);
      } else {
        blocking.push(`${rel}: no domain.lock.json entry; run gojo sync --update-lock first${cloned ? '' : ', or pass --skip-uncloned / --resolve-remote'}`);
      }
    }
    if (entry.source !== 'skip' && !entry.commit) blocking.push(`${rel}: no commit to pin`);
    if (entry.source !== 'skip') repos.push(entry);
  }
  // Reconcile against the existing index: update/add declared gitlinks, drop
  // managed gitlinks that are no longer declared, never touch foreign ones.
  const declaredPaths = new Set(repos.map((r) => r.path));
  const skippedPaths = new Set(skippedRepositories);
  const underRoot = (p) => p === repositoriesRoot || p.startsWith(`${repositoriesRoot}/`);
  const existingGitlinks = !isGitRepo(root) ? [] : (git(root, ['ls-files', '--stage']).stdout || '')
    .split(/\r?\n/).filter((l) => l.startsWith('160000 '))
    .map((l) => { const m = /^160000 ([0-9a-f]+) \d\t(.+)$/.exec(l); return m ? { sha: m[1], path: m[2] } : null; }).filter(Boolean);
  const removals = [];
  for (const gl of existingGitlinks) {
    if (declaredPaths.has(gl.path) || skippedPaths.has(gl.path)) continue;
    if (underRoot(gl.path)) removals.push(gl.path);
    else warnings.push(`${gl.path}: gitlink outside repositories.root is left unchanged`);
  }
  for (const entry of repos) {
    const existing = existingGitlinks.find((g) => g.path === entry.path);
    entry.action = !existing ? 'add' : existing.sha === entry.commit ? 'keep' : 'update';
  }
  // Generated files are never written through symlinks or non-regular paths,
  // including symlinked PARENT directories such as .git/info.
  const gitmodulesProblem = generatedFileProblem(root, '.gitmodules');
  if (gitmodulesProblem) blocking.push(`.gitmodules ${gitmodulesProblem}; refusing to write through it`);
  const gitignoreProblem = generatedFileProblem(root, '.gitignore');
  if (gitignoreProblem) blocking.push(`.gitignore ${gitignoreProblem}; refusing to write through it`);
  let gitMetaStat = null;
  try { gitMetaStat = fs.lstatSync(path.join(root, '.git')); } catch { /* no repo yet */ }
  if (gitMetaStat?.isSymbolicLink()) blocking.push('.git is a symlink; refusing to publish through it');
  if (gitMetaStat?.isDirectory()) {
    const excludeProblem = generatedFileProblem(root, '.git/info/exclude');
    if (excludeProblem) blocking.push(`.git/info/exclude ${excludeProblem}; refusing to write through it`);
  }
  const keptSections = [];
  if (!gitmodulesProblem && fs.existsSync(path.join(root, '.gitmodules'))) {
    const candidates = parseGitmodules(fs.readFileSync(path.join(root, '.gitmodules'), 'utf8'))
      .filter((s) => s.path && !declaredPaths.has(s.path) && (skippedPaths.has(s.path) || !underRoot(s.path)));
    for (const section of candidates) {
      // Tainted sections are reported AND dropped, never carried into the plan.
      let bad = false;
      const urlLine = /^\s*url\s*=\s*(.+?)\s*$/m.exec(section.text);
      if (urlLine) {
        try { assertCleanRemoteUrl(urlLine[1], `${section.path} retained .gitmodules URL`); }
        catch (e) { blocking.push(e.message); bad = true; }
      }
      const findings = [];
      scanContent(`.gitmodules (${section.path})`, Buffer.from(section.text), findings);
      if (findings.length) {
        bad = true;
        for (const finding of findings) blocking.push(`secret scan: ${finding}`);
      }
      if (!bad) keptSections.push(section);
    }
  }

  for (const key of Object.keys(lockEntries)) {
    if (!repoPaths.includes(key)) warnings.push(`${key}: lock entry is not declared in domain.json; not published`);
  }

  const gathered = gatherFiles(root, assetPaths, repoPaths, declaredRepos.map((r) => String(r.repo)));
  blocking.push(...gathered.findings.blocking);
  for (const finding of gathered.findings.secrets) blocking.push(`secret scan: ${finding}`);
  warnings.push(...gathered.findings.skipped.map((s) => `excluded ${s}`));

  const init = !isGitRepo(root);
  const branch = init ? '' : currentBranch(root);
  if (!init && !branch) blocking.push('workspace is on a detached HEAD; check out a branch first (gojo publish never switches branches)');
  const startBranch = init ? (teamName || 'main') : branch;
  if (init && !validBranchName(startBranch)) blocking.push(`invalid initial branch name: ${startBranch}`);
  const target = branchTarget || startBranch;
  if (!validBranchName(target)) blocking.push(`invalid branch name: ${target}`);
  if (branchTarget && branch && branchTarget !== branch) {
    notes.push(`publishing current branch '${branch}' to remote branch '${branchTarget}' (no local branch switch)`);
  }

  // Stored config, not `git remote get-url`: that applies the user's
  // insteadOf/pushInsteadOf rewrites and would flag a correct remote.
  const storedConfig = (key, all) => (init ? [] : (git(root, ['config', '--local', ...(all ? ['--get-all'] : ['--get']), key]).stdout || '').split('\n').map((line) => line.trim()).filter(Boolean));
  let existingOrigin = storedConfig('remote.origin.url', false)[0] || '';
  const storedPush = storedConfig('remote.origin.pushurl', true);
  const existingPush = existingOrigin ? storedPush[0] || '' : '';
  if (existingOrigin) {
    try { existingOrigin = assertCleanRemoteUrl(existingOrigin, 'existing origin URL'); } catch (e) { blocking.push(e.message); }
    for (const pushUrl of storedPush) {
      let clean = '';
      try { clean = assertCleanRemoteUrl(pushUrl, 'existing origin push URL'); } catch (e) { blocking.push(e.message); continue; }
      let samePush = false;
      try { samePush = normalizeRemoteUrl(clean) === normalizeRemoteUrl(existingOrigin); }
      catch { samePush = clean === existingOrigin; }
      if (!samePush) blocking.push('origin pushurl differs from its URL; fix the remote before publishing');
    }
  }
  const displayExisting = existingOrigin ? maskRemoteUrl(existingOrigin) : '';
  let originAction = 'none';
  if (existingOrigin) {
    if (!originUrl) originAction = 'keep';
    else {
      let same = false;
      try { same = normalizeRemoteUrl(existingOrigin) === normalizeRemoteUrl(originUrl); }
      catch { same = existingOrigin === originUrl; }
      if (same) originAction = 'keep';
      else if (forceOrigin) originAction = 'replace';
      else {
        originAction = 'conflict';
        blocking.push('origin already points at a different URL; pass --force-origin to replace it');
      }
    }
  } else if (originUrl) originAction = 'add';

  // Fail closed: never publish on top of a dirty index or tracked denylisted
  // paths (history is never rewritten by gojo publish).
  const trackedFiles = !init ? (git(root, ['ls-files', '-z']).stdout || '').split('\0').filter(Boolean) : [];
  if (!init) {
    if (git(root, ['diff', '--cached', '--quiet']).status !== 0) {
      blocking.push('index has staged changes; commit or reset them before publishing');
    }
    for (const p of trackedFiles.filter((f) => deniedReason(f)).slice(0, 5)) {
      blocking.push(`${p}: denylisted path is already tracked (${deniedReason(p)}); untrack it before publishing`);
    }
  }
  const identityName = git(root, ['config', 'user.name']).stdout?.trim() || process.env.GIT_AUTHOR_NAME || '';
  const identityEmail = git(root, ['config', 'user.email']).stdout?.trim() || process.env.GIT_AUTHOR_EMAIL || '';
  if (!identityName || !identityEmail) {
    blocking.push('set git user.name/user.email before publishing (neither is resolvable; nothing was mutated)');
  }

  const rules = ignoreRules || [...new Set([...DOMAIN_IGNORES, ...repos.map((r) => `/${r.path}/`)])];
  const files = [...gathered.files];
  const gitmodules = repos.length || keptSections.length
    ? `${gitmodulesText(repos)}${keptSections.map((s) => s.text).join('')}`
    : (fs.existsSync(path.join(root, '.gitmodules')) ? '' : null);
  if (gitmodules !== null && !files.includes('.gitmodules')) files.push('.gitmodules');
  if (!files.includes('.gitignore')) files.push('.gitignore');
  files.sort();

  // The final .gitmodules (including retained foreign sections) is scanned too.
  if (gitmodules) {
    const findings = [];
    scanContent('.gitmodules', Buffer.from(gitmodules), findings, declaredRepos.map((r) => String(r.repo)));
    for (const finding of findings) blocking.push(`secret scan: ${finding}`);
  }
  // Tracked files outside the allowlist stay in the published tree, so both
  // their INDEX blob (what the commit retains, even when the working copy is
  // clean or deleted) and their working-tree contents must be scanned.
  const declaredUrls = declaredRepos.map((r) => String(r.repo));
  const fileSet = new Set(files);
  const gitlinkPaths = new Set(existingGitlinks.map((g) => g.path));
  for (const f of trackedFiles) {
    if (fileSet.has(f) || gitlinkPaths.has(f)) continue;
    const findings = [];
    const size = git(root, ['cat-file', '-s', `:${f}`]);
    if (size.status !== 0) {
      blocking.push(`${f}: could not read its index blob for secret scanning`);
    } else if (Number(size.stdout.trim()) > MAX_FILE_BYTES) {
      blocking.push(`${f}: tracked blob exceeds the 10 MiB publish cap`);
    } else {
      const blob = spawnSync('git', ['-C', root, 'cat-file', 'blob', `:${f}`], {
        encoding: 'buffer', maxBuffer: MAX_FILE_BYTES + 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      if (blob.status !== 0 || !blob.stdout) blocking.push(`${f}: could not read its index blob for secret scanning`);
      else scanContent(f, blob.stdout, findings, declaredUrls);
    }
    let stat;
    try { stat = fs.lstatSync(path.join(root, f)); } catch { stat = null; }
    if (stat?.isSymbolicLink()) blocking.push(`${f}: tracked symlink outside the publish allowlist`);
    else if (stat?.isFile() && stat.size <= MAX_FILE_BYTES) {
      scanContent(f, fs.readFileSync(path.join(root, f)), findings, declaredUrls);
    }
    for (const finding of new Set(findings)) blocking.push(`secret scan: ${finding}`);
  }
  const refspec = `HEAD:refs/heads/${target}`;
  const lockSha = (lock?.domainSha256 || '').slice(0, 8) || 'unknown';
  const commitMessage = `gojo publish: ${repos.length} repositories, lock ${lockSha}`;

  const plannedSteps = [];
  if (init) plannedSteps.push(`git init -b ${startBranch}`);
  plannedSteps.push('write/merge .gitignore and .git/info/exclude');
  if (gitmodules !== null) plannedSteps.push('write .gitmodules');
  plannedSteps.push(`stage ${files.length} allowlisted files`);
  for (const repo of repos) plannedSteps.push(`git update-index --add --cacheinfo 160000,${repo.commit || '(unresolved)'},${repo.path} [${repo.action}]`);
  for (const removed of removals) plannedSteps.push(`git rm --cached -q -- ${removed} (no longer declared; clone left on disk)`);
  if (submodulesMode) {
    for (const repo of repos.filter((r) => r.cloned)) plannedSteps.push(`git submodule init -- ${repo.path}`);
  }
  plannedSteps.push(`git commit -m "${commitMessage}" (only when something is staged)`);
  if (originAction === 'add') plannedSteps.push('git remote add origin <requested URL>');
  if (originAction === 'replace') plannedSteps.push('git remote set-url origin <requested URL>');

  return {
    ws: root, workspace: root, ok: blocking.length === 0, blocking, warnings, notes,
    files, repos, removals, skippedRepositories, plannedSteps,
    origin: { requested: originUrl || displayExisting, url: originUrl || displayExisting, existing: displayExisting || null, action: originAction },
    init, currentBranch: branch || null, startBranch, targetBranch: target, refspec,
    submodulesMode, skipUncloned, resolveRemote, commitMessage,
    gitmodules,
    ignoreRules: rules,
  };
}

export function formatPlan(plan) {
  const lines = [];
  lines.push(`Workspace: ${plan.workspace}`);
  lines.push(`Mode: ${plan.submodulesMode ? 'submodules (gitlinks + .gitmodules)' : 'inventory-only gitlinks'}`);
  lines.push(`Start branch: ${plan.init ? `${plan.startBranch} (git init)` : plan.currentBranch}`);
  lines.push(`Remote target: ${plan.refspec}`);
  lines.push(`Origin: ${plan.origin.action}${plan.origin.requested ? ` ${plan.origin.requested}` : ''}${plan.origin.existing ? ` (existing: ${plan.origin.existing})` : ''}`);
  lines.push('Steps:');
  for (const step of plan.plannedSteps) lines.push(`  ${step}`);
  lines.push(`Files: ${plan.files.length}`);
  for (const file of plan.files) lines.push(`  ${file}`);
  lines.push(`Repositories: ${plan.repos.length}`);
  for (const repo of plan.repos) {
    lines.push(`  ${repo.path}`);
    lines.push(`    url: ${repo.url}`);
    lines.push(`    commit: ${repo.commit || '(unresolved)'} [${repo.source}${repo.cloned ? ', cloned' : ', uncloned'}${repo.dirty ? ', dirty' : ''}]`);
  }
  for (const skipped of plan.skippedRepositories) lines.push(`  skipped: ${skipped}`);
  for (const note of plan.notes) lines.push(`Note: ${note}`);
  for (const warning of plan.warnings) lines.push(`Warning: ${warning}`);
  for (const problem of plan.blocking) lines.push(`BLOCKING: ${problem}`);
  lines.push(plan.ok ? 'Dry run: no changes made; use --apply to write locally, --push to publish.' : 'Plan is blocked; fix the items above first.');
  return lines.join('\n');
}

function ensureIgnoreRules(file, rules) {
  const problem = generatedPathProblem(file);
  if (problem) throw new UserError(`${file} ${problem}; refusing to write through it`);
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = text.split(/\r?\n/);
  const missing = rules.filter((r) => !lines.includes(r));
  if (!missing.length) return;
  if (text && !text.endsWith('\n')) text += '\n';
  if (!text.includes('# gojo: generated local state')) text += '# gojo: generated local state\n';
  text += `${missing.join('\n')}\n`;
  writeNoFollow(file, text);
}

/**
 * Serialize apply runs per workspace. A stale lock (dead pid) is reclaimed;
 * a live one is never stolen.
 */
function acquirePublishLock(gitDir) {
  const lockDir = path.join(gitDir, 'gojo-publish.lock');
  if (fs.existsSync(lockDir)) {
    const pid = Number(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8').trim());
    let alive = false;
    if (pid) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
    if (alive) throw new UserError(`another gojo publish is running (pid ${pid}); try again when it finishes`);
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'pid'), String(process.pid));
  return () => fs.rmSync(lockDir, { recursive: true, force: true });
}

/**
 * Local mutations only, unless push=true: init if needed, ignore rules,
 * .gitmodules, allowlisted files, gitlinks, one commit, origin configuration.
 * Push is exactly HEAD:refs/heads/<target>; no force, tags, -u or recursion.
 */
export function applySuperproject(ws, plan, { push = false, message = null } = {}) {
  if (!plan || plan.workspace !== path.resolve(ws)) throw new UserError('plan does not match the workspace');
  if (plan.blocking.length) throw new UserError(`publish is blocked:\n${plan.blocking.map((b) => ` - ${b}`).join('\n')}`);
  const root = plan.workspace;
  let branch = plan.currentBranch || plan.startBranch;
  let commit = null;
  let committed = false;
  let pushed = false;
  let release;
  const report = () => ({ commit, sha: commit, committed, branch, targetBranch: plan.targetBranch, pushed, origin: plan.origin.requested, repositories: plan.repos.length, files: plan.files.length });
  try {
    if (push && !plan.origin.requested) throw new UserError('no origin configured; pass --origin before using --push');
    if (plan.init) gitOutput(root, ['init', '-b', plan.startBranch, '.'], 'git init failed');
    branch = currentBranch(root);
    if (!branch) throw new UserError('workspace is on a detached HEAD; check out a branch first');
    if (!plan.init && branch !== plan.currentBranch) throw new UserError(`branch changed since planning (${plan.currentBranch} -> ${branch}); re-run the plan`);
    release = acquirePublishLock(path.join(root, '.git'));
    // Revalidate generated paths (including parents) at mutation time.
    for (const rel of ['.gitignore', '.gitmodules']) {
      const problem = generatedFileProblem(root, rel);
      if (problem) throw new UserError(`${rel} ${problem}; refusing to write through it`);
    }
    ensureIgnoreRules(path.join(root, '.gitignore'), plan.ignoreRules);
    const gitDir = path.join(root, '.git');
    if (fs.lstatSync(gitDir).isDirectory()) {
      const excludeProblem = generatedFileProblem(root, '.git/info/exclude');
      if (excludeProblem) throw new UserError(`.git/info/exclude ${excludeProblem}; refusing to write through it`);
      fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
      ensureIgnoreRules(path.join(gitDir, 'info', 'exclude'), plan.ignoreRules);
    }
    if (plan.gitmodules !== null) writeNoFollow(path.join(root, '.gitmodules'), plan.gitmodules);

    const paths = [...plan.files];
    for (let i = 0; i < paths.length; i += 200) {
      // -f is safe here: the list is the scanned allowlist, nothing else.
      gitOutput(root, ['add', '-f', '--', ...paths.slice(i, i + 200)], 'git add failed');
    }
    for (const repo of plan.repos) {
      gitOutput(root, ['update-index', '--add', '--cacheinfo', `160000,${repo.commit},${repo.path}`], `gitlink for ${repo.path} failed`);
    }
    for (const removed of plan.removals || []) {
      gitOutput(root, ['rm', '--cached', '-q', '--', removed], `removing gitlink ${removed} failed`);
    }

    // Fail closed: the staged set must stay inside the allowlist + gitlinks.
    const allowed = new Set([...plan.files, '.gitignore', '.gitmodules', ...plan.repos.map((r) => r.path), ...(plan.removals || [])]);
    const stagedNames = (git(root, ['diff', '--cached', '--name-only', '-z']).stdout || '').split('\0').filter(Boolean);
    const outside = stagedNames.filter((p) => !allowed.has(p));
    if (outside.length) {
      git(root, ['reset', '-q']);
      throw new UserError(`refusing to commit paths outside the publish allowlist: ${outside.join(', ')}`);
    }
    const indexSet = new Set((git(root, ['ls-files', '-z']).stdout || '').split('\0').filter(Boolean));
    const missing = plan.files.filter((f) => !indexSet.has(f));
    if (missing.length) {
      git(root, ['reset', '-q']);
      throw new UserError(`allowlisted files were not staged: ${missing.join(', ')}`);
    }

    if (plan.submodulesMode) {
      for (const repo of plan.repos.filter((r) => r.cloned)) {
        gitOutput(root, ['submodule', 'init', '--', repo.path], `git submodule init failed for ${repo.path}`);
      }
    }

    commit = git(root, ['rev-parse', '--verify', 'HEAD']).status === 0 ? gitOutput(root, ['rev-parse', 'HEAD']) : null;
    if (git(root, ['diff', '--cached', '--quiet']).status !== 0) {
      gitOutput(root, ['commit', '-m', message || plan.commitMessage], 'git commit failed');
      committed = true;
      commit = gitOutput(root, ['rev-parse', 'HEAD']);
    }

    if (plan.origin.action === 'add') gitOutput(root, ['remote', 'add', '--', 'origin', plan.origin.requested], 'git remote add failed');
    else if (plan.origin.action === 'replace') gitOutput(root, ['remote', 'set-url', '--', 'origin', plan.origin.requested], 'git remote set-url failed');

    if (push) {
      gitOutput(root, ['-c', 'push.recurseSubmodules=no', 'push', '--no-follow-tags', 'origin', plan.refspec], 'git push failed');
      pushed = true;
    }
    return report();
  } catch (error) {
    // In a failed apply, report only commits made by this invocation.
    if (!committed) commit = null;
    if (error instanceof Error) error.publishReport = report();
    throw error;
  } finally {
    release?.();
  }
}
