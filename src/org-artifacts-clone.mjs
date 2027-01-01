// The shared clone of an organization's artifacts repository: running Git in it,
// its lock and the claim index. Changing its files is in org-artifacts-move.mjs,
// what a workspace does with it in org-artifacts.mjs, publishing in
// org-artifacts-publish.mjs.
//
// Everything in the clone comes from other people: folder names, the index and
// file contents are untrusted. Problems are thrown as UserError, never fail():
// fail() ends the process, and most callers must carry on.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { UserError } from './errors.mjs';
import { softly } from './cli/output.mjs';
import { withFileLock } from './core/files.mjs';
import { assertGitSource, gitOriginUrl, gitSourceProblem, maskGitUrl, maskTextUrls, normalizeOriginUrl } from './core/git.mjs';
import { ensureIgnoreRules } from './domain/layout.mjs';
import { organizationArtifacts } from './domain/organization.mjs';
import { organizationNameProblem } from './domain/organization-manifest.mjs';
import { cachedGitProfile, isGitProfile, profileDeclaration } from './domain/profiles.mjs';
import { cloneFilterArgs, workspaceIsGitRoot } from './domain/workspace-git.mjs';
import { FETCH_TIMEOUT_MS, gitDiagnostic, nonInteractiveGitEnv } from './repo-update.mjs';

export const CLAIMS_FILE = '.gojo-artifacts.json';
const MAX_CLAIMS_BYTES = 1024 * 1024;
const MAX_OUTPUT = 512 * 1024 * 1024;
export const LOCK_WAIT_MS = 3 * 60 * 1000;

/** Text from the shared repository, safe to print on one line of a terminal. */
// eslint-disable-next-line no-control-regex
export const plain = (text) => maskTextUrls(String(text)).replace(/[\x00-\x1f\x7f-\x9f]/g, '?').slice(0, 200);

/** Names, one per line, the first few of them. */
const LISTED = 10;
export const listed = (items) => `${items.slice(0, LISTED).map((item) => `\n  - ${plain(item)}`).join('')}${items.length > LISTED ? `\n  - ... and ${items.length - LISTED} more` : ''}`;

/** `git status` lists what Finder leaves behind; a folder someone opened must not look changed. */
export const LOCAL_EXCLUDES = ['.DS_Store'];

/** A name as one word of a command that the user can paste into a shell. */
export const shellWord = (text) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);

// ── running Git ─────────────────────────────────────────────────────────────

/**
 * Git in one clone. `prompt: true` lets a user at a terminal answer a passphrase
 * or credential question; everything else runs without any prompt. A blobless
 * clone fetches missing contents in almost any command, so this is not only
 * about `fetch`; `offline: true` turns that off for reads that must stay local.
 */
export function cloneGit(dir, { prompt = false, offline = false } = {}) {
  let env = null;
  const environment = () => {
    if (env) return env;
    env = prompt && process.stdin.isTTY ? { ...process.env } : nonInteractiveGitEnv(fs.existsSync(dir) ? dir : null);
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR']) delete env[key];
    if (offline) { env.GIT_NO_LAZY_FETCH = '1'; env.GIT_OPTIONAL_LOCKS = '0'; }
    return env;
  };
  const run = (args, { index = null, input, timeout, encoding = 'utf8', offline: local = false, maxBuffer = MAX_OUTPUT } = {}) => spawnSync('git', [
    '--literal-pathspecs', '-C', dir, '-c', 'core.quotePath=false', '-c', 'submodule.recurse=false', ...args,
  ], { encoding, input: typeof input === 'string' ? Buffer.from(input) : input, timeout, maxBuffer, env: { ...environment(), ...(index ? { GIT_INDEX_FILE: index } : {}), ...(local ? { GIT_NO_LAZY_FETCH: '1' } : {}) } });
  const text = (args, options) => { const r = run(args, options); return r.status === 0 ? (r.stdout || '').trim() : null; };
  const must = (args, label, options) => {
    const r = run(args, options);
    if (r.status !== 0) throw new UserError(`${label}: ${gitDiagnostic(r.error?.message || r.stderr, maskTextUrls)}`);
    return r.stdout;
  };
  return {
    dir, run, text, must,
    commit: (rev) => text(['rev-parse', '--verify', '-q', `${rev}^{commit}`]),
    isAncestor: (a, b) => run(['merge-base', '--is-ancestor', a, b]).status === 0,
  };
}

const lockName = (clone) => path.join(path.dirname(clone), '.artifacts');
export const cloneLock = (clone) => `${lockName(clone)}.lock`;

/**
 * One gojo at a time per clone. The lock is next to the clone, because it must
 * exist before the clone does. `wait: false` returns null when it is held.
 */
export function withCloneLock(clone, fn, { wait = true } = {}) {
  let entered = false;
  try {
    return softly(() => withFileLock(lockName(clone), () => { entered = true; return fn(); }, { timeoutMs: wait ? LOCK_WAIT_MS : 0 }));
  } catch (error) {
    if (!wait && !entered) return null;
    throw error;
  }
}

// ── which repository ────────────────────────────────────────────────────────

/** The names of hosts that take SSH on port 443, where a firewall closes port 22. */
const SSH_ON_443 = { 'ssh.github.com': 'github.com', 'altssh.gitlab.com': 'gitlab.com', 'altssh.bitbucket.org': 'bitbucket.org' };

/**
 * One spelling for every address of a repository, used to compare owners: an
 * https URL without user, port or .git, in lower case (or a file URL for a local
 * repository). Null when the address names no repository.
 */
export function repositoryKey(url, base) {
  if (typeof url !== 'string' || url.length > 2000) return null;
  // This compares addresses, it does not use them: a user name (Azure DevOps puts
  // the organization there) or http:// is dropped, not refused.
  if (/^-|^[A-Za-z][A-Za-z0-9+.-]*::|[\s\0]/.test(url.trim())) return null;
  const normal = normalizeOriginUrl(url.trim().replace(/[?#].*$/, ''), base);
  if (normal.startsWith('local:')) return `file://${normal.slice(6)}`;
  const match = /^remote:([^/]+)\/(.+)$/.exec(normal);
  if (!match) return null;
  let host = match[1].replace(/:\d+$/, '').toLowerCase();
  let parts;
  try { parts = match[2].split('/').filter(Boolean).map(decodeURIComponent); } catch { return null; }
  if (['ssh.dev.azure.com', 'vs-ssh.visualstudio.com'].includes(host)) {
    if (parts[0]?.toLowerCase() !== 'v3' || parts.length !== 4) return null;
    parts = [parts[1], parts[2], '_git', parts[3]];
    host = 'dev.azure.com';
  } else if (host.endsWith('.visualstudio.com')) {
    if (parts[0]?.toLowerCase() === 'defaultcollection') parts.shift();
    parts.unshift(host.slice(0, -'.visualstudio.com'.length));
    host = 'dev.azure.com';
  }
  host = SSH_ON_443[host] || host;
  // Bitbucket Server has /scm/ in its HTTPS addresses only.
  if (parts.length > 2 && parts.at(-3).toLowerCase() === 'scm') parts = parts.slice(-2);
  // A project's default repository may be written without the project: org/_git/repo.
  if (host === 'dev.azure.com' && parts.length === 3 && parts[1] === '_git') parts = [parts[0], parts[2], '_git', parts[2]];
  if (!parts.length) return null;
  return `https://${host}/${parts.map(encodeURIComponent).join('/')}`.toLowerCase();
}

/**
 * The shared artifacts of a workspace (organizationArtifacts) when a clone of
 * them is on this machine, else null. For session starts and background jobs:
 * a Git profile that is not cached is not fetched for it, and nothing is thrown.
 */
export function clonedArtifacts(ws, domain = undefined) {
  if (process.platform === 'win32') return null;
  try {
    return softly(() => {
      const declaration = profileDeclaration(ws);
      if (isGitProfile(declaration) && !cachedGitProfile(ws, declaration)) return null;
      const shared = organizationArtifacts(ws, domain);
      return shared && !shared.problem && fs.existsSync(path.join(shared.clone, '.git')) ? shared : null;
    });
  } catch { return null; }
}

const once = new Map(); // a lookup of local settings, once per run
const lookup = (key, find) => { if (!once.has(key)) once.set(key, find()); return once.get(key); };

/** An SSH address with the host that ~/.ssh/config gives for an alias, or null. `ssh -G` prints settings; it does not connect. */
function withRealHost(url) {
  const match = /^(ssh:\/\/)([^@/]*@)?([^:/]+)([:/].*)$/i.exec(url) || (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? null : /^()([^@/]*@)?([^:/]+)(:.+)$/.exec(url));
  if (!match || gitSourceProblem(url) === 'file') return null;
  const [, scheme, user = '', host, rest] = match;
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host) || !/^([A-Za-z0-9._~][A-Za-z0-9._~-]*@)?$/.test(user)) return null;
  const real = lookup(`ssh ${user}${host}`, () => /^hostname (\S+)$/m.exec(spawnSync('ssh', ['-G', `${user}${host}`], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).stdout || '')?.[1]);
  // An IP address or a short name means nothing to other people.
  return real && real.includes('.') && !isIP(real) && real.toLowerCase() !== host.toLowerCase() ? `${scheme}${user}${real}${rest}` : null;
}

const forEverybody = (key) => /^file:/.test(key) || new URL(key).hostname.includes('.');
/** A host that may exist for everybody: git.example.com, but not the alias git.example.com-work. */
const fullName = (key) => !/^file:/.test(key) && /\.([a-z]{2,}|xn--[a-z0-9-]+)$/.test(new URL(key).hostname);

/**
 * Every address (repositoryKey) of the repository that `url` leads to from this
 * computer: a Git `insteadOf` setting or a host alias in ~/.ssh/config may be in
 * between. The first is the one to show to other people, if there is one for them:
 * the address as it is written when its host is a full name, because ~/.ssh/config
 * may send that to a host only this computer uses; for an alias the real host.
 */
export function repositoryKeys(url, base) {
  if (!repositoryKey(url, base)) return [];
  const git = lookup(`url ${base} ${url}`, () => cloneGit(base).text(['ls-remote', '--get-url', url]) || url);
  const [own, other] = forEverybody(repositoryKey(url, base)) ? [url, git] : [git, url];
  const keys = [own, other].flatMap((address) => {
    const key = repositoryKey(address, base);
    const real = withRealHost(address);
    const found = [real && repositoryKey(real, base), key];
    return key && fullName(key) ? found.reverse() : found;
  }).filter(Boolean);
  return [...new Set([...keys.filter(forEverybody), ...keys])];
}

/** Whether two addresses (each with the folder whose settings count for it) are one repository. */
export function sameRepository(a, aBase, b, bBase) {
  const key = repositoryKey(a, aBase);
  if (key && key === repositoryKey(b, bBase)) return true;
  const keys = repositoryKeys(b, bBase);
  return repositoryKeys(a, aBase).some((one) => keys.includes(one));
}

/** The repository a workspace is a clone of, as repositoryKeys; none when it has no origin (or is no repository). */
export function workspaceKeys(ws) {
  if (!workspaceIsGitRoot(ws)) return [];
  const url = gitOriginUrl(ws);
  return url ? repositoryKeys(url, ws) : [];
}

/** Why a folder cannot be claimed with these addresses, or null. */
export const claimProblem = (keys) => (forEverybody(keys[0]) ? null
  : `the origin of this workspace is ${plain(keys[0])}, an address that only this computer understands (its host has no dot), so gojo does not write it into the shared index. Set the full address: git remote set-url origin <url>`);

/** Why `clone` is not a usable clone of the declared repository, or null. No network. */
export function cloneProblem(ws, shared) {
  let stat = null;
  try { stat = fs.lstatSync(path.join(shared.clone, '.git')); } catch { /* absent */ }
  if (!stat) {
    let names = [];
    try { names = fs.readdirSync(shared.clone); } catch { /* absent */ }
    return names.length ? `${shared.clone} exists but is not a clone of the artifacts repository; move it aside, then run gojo sync` : 'not cloned yet; run gojo sync';
  }
  const origin = gitOriginUrl(shared.clone);
  if (!stat.isDirectory() || !origin || !sameRepository(origin, shared.clone, shared.repo, ws)) {
    return `${shared.clone} is not a clone of ${maskGitUrl(shared.repo)}${origin ? ` (its origin is ${maskGitUrl(origin)})` : ''}; publish or copy what you need from it, move it aside, then run gojo sync`;
  }
  return null;
}

// ── clone, fetch and sparse folders ─────────────────────────────────────────

export const originRef = (shared) => `refs/remotes/origin/${shared.ref}`;

const originBranches = (git) => (git.text(['for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes/origin']) || '')
  .split('\n').filter((name) => name && name !== 'HEAD');

/** A repository with branches but not the declared one is a wrong name, not a new repository. */
export function assertDeclaredBranch(git, shared) {
  if (git.commit(originRef(shared))) return;
  const others = originBranches(git);
  if (others.length) throw new UserError(`${maskGitUrl(shared.repo)} has no branch ${shared.ref} (it has ${others.slice(0, 5).map(plain).join(', ')}); correct artifacts.ref in the profile, or create the branch`);
  if (git.commit('HEAD')) throw new UserError(`the branch ${shared.ref} is gone from ${maskGitUrl(shared.repo)}; nothing here was changed. Ask who looks after the repository`);
}

/** Clone without file contents and with only the top-level files checked out. The clone appears under its name only when it is complete. */
export function createClone(ws, shared) {
  const parent = path.dirname(shared.clone);
  fs.mkdirSync(parent, { recursive: true });
  // The lock is held, so an unfinished clone here is from a run that died.
  for (const name of fs.readdirSync(parent)) if (name.startsWith('.artifacts.gojo-clone-')) fs.rmSync(path.join(parent, name), { recursive: true, force: true });
  assertGitSource(shared.repo, 'organization artifacts');
  const local = gitSourceProblem(shared.repo) === 'file' && !/^file:/i.test(shared.repo);
  const url = local ? path.resolve(ws, shared.repo) : shared.repo;
  const tmp = path.join(parent, `.artifacts.gojo-clone-${crypto.randomBytes(4).toString('hex')}`);
  try {
    // core.symlinks=false: a link someone committed is checked out as a small text
    // file, so nothing in this folder can lead a writer or a reader elsewhere.
    cloneGit(parent, { prompt: true }).must(['clone', '-q', '--no-checkout', '--no-tags', ...cloneFilterArgs(), '-c', 'core.symlinks=false', '--', url, tmp],
      `could not clone ${maskGitUrl(shared.repo)}`);
    const git = cloneGit(tmp, { prompt: true });
    assertDeclaredBranch(git, shared); // --branch would fail for an empty repository
    ensureIgnoreRules(path.join(tmp, '.git', 'info', 'exclude'), LOCAL_EXCLUDES);
    git.must(['symbolic-ref', 'HEAD', `refs/heads/${shared.ref}`], 'could not choose the branch');
    git.must(['config', `branch.${shared.ref}.remote`, 'origin'], 'could not configure the clone');
    git.must(['config', `branch.${shared.ref}.merge`, `refs/heads/${shared.ref}`], 'could not configure the clone');
    git.must(['sparse-checkout', 'init', '--cone'], 'could not make the clone sparse');
    const tip = git.commit(originRef(shared));
    if (tip) {
      git.must(['update-ref', `refs/heads/${shared.ref}`, tip], 'could not create the branch');
      git.must(['read-tree', '-m', '-u', treeHere(git, tip)], 'could not check out the artifacts'); // nothing is here yet, so nothing can be in the way
      recordPublished(git, shared);
    }
    fs.renameSync(tmp, shared.clone); // replaces an empty folder, never one with files
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (error instanceof UserError) throw error;
    throw new UserError(`could not put the clone at ${shared.clone}: ${error.message}`);
  }
}

/**
 * What the team ever published, as far as this clone has seen it: normally the
 * newest commit of the branch. After a force push the newest commit no longer
 * says so, because files that came from the old line look like local ones. Then
 * this is a commit of gojo's own with both lines as parents, until the clone has
 * moved to the new line (movedToTip). A ref per branch: a profile may choose another.
 */
const publishedRef = (shared) => `refs/gojo/published/${shared.ref}`;
export const publishedCommit = (git, shared) => git.commit(publishedRef(shared)) || git.commit(originRef(shared));
export const movedToTip = (git, shared, tip) => { git.run(['update-ref', publishedRef(shared), tip]); }; // without it more is remembered than needed, which is safe

/** Whether somebody rewrote the branch and files of the old line may still be here. */
export function branchRewritten(git, shared) {
  const tip = git.commit(originRef(shared));
  return Boolean(tip) && publishedCommit(git, shared) !== tip;
}

export function recordPublished(git, shared) {
  const tip = git.commit(originRef(shared));
  const seen = git.commit(publishedRef(shared));
  if (!tip || seen === tip || (seen && git.isAncestor(tip, seen))) return;
  const failed = 'could not record what was published';
  const next = !seen || git.isAncestor(seen, tip) ? tip
    : git.must(['-c', 'user.name=gojo', '-c', 'user.email=gojo@localhost', 'commit-tree', `${tip}^{tree}`, '-p', seen, '-p', tip, '-m', 'gojo: the branch was rewritten'], failed).trim();
  git.must(['update-ref', publishedRef(shared), next], failed);
}

export function fetchClone(git, shared, { timeout = FETCH_TIMEOUT_MS } = {}) {
  recordPublished(git, shared); // a push that worked moved the origin ref too
  const r = git.run(['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--prune', 'origin'], { timeout });
  if (r.status !== 0) throw new UserError(`could not fetch ${maskGitUrl(shared.repo)}: ${r.error?.code === 'ETIMEDOUT' ? 'timed out' : gitDiagnostic(r.error?.message || r.stderr, maskTextUrls)}`);
  recordPublished(git, shared);
  // Read the claims now, so that later reads of them need no network.
  git.run(['cat-file', '-e', `${originRef(shared)}:${CLAIMS_FILE}`]);
}

/** The folders checked out here: this machine's workspaces plus the browsed ones. */
export const sparseFolders = (git) => (git.text(['sparse-checkout', 'list']) || '').split('\n').filter((name) => !organizationNameProblem(name, { reserved: [] }));

/**
 * Local changes of the clone (or of one folder), as `git status --porcelain` paths.
 * Not a change: a file that is left out here (see clashes), and a name that differs
 * from a tracked one only in how an accent is written, which is the same file on
 * such a disk. `ignored` asks for everything a removal of the folder would delete.
 */
export function localChanges(git, { folder = null, ignored = false } = {}) {
  const out = git.must(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', ...(ignored ? ['--ignored'] : []), ...(folder ? ['--', folder] : [])], 'could not read the artifacts clone');
  const lines = out.split('\0').filter(Boolean).map((line) => ({ code: line.slice(0, 2), file: line.slice(3) }));
  if (!lines.length) return [];
  const { files: left } = clashes(git, 'HEAD');
  const twins = accentTwins(git, lines.filter(({ code }) => code === '??').map(({ file }) => file));
  return lines.filter(({ code, file }) => (left.has(file) ? ignored && code === '??' : !twins.has(file))).map(({ file }) => file);
}

// ── names that are one file on this disk ────────────────────────────────────

/** What this disk does not tell apart (Git tried it out when it made the clone). */
export function diskFold(git) {
  const on = (key) => git.text(['config', '--bool', key]) === 'true';
  const [letters, accents] = [on('core.ignorecase'), on('core.precomposeunicode')];
  return letters || accents ? (name) => { const n = accents ? name.normalize('NFC') : name; return letters ? n.toLowerCase() : n; } : null;
}

const known = new Map(); // per tree: it never changes

/**
 * The files of a commit or tree that cannot be on this disk side by side:
 * report.html and Report.html on macOS and Windows, or a file x and a folder X.
 * { files: Set, pairs: [[a, b]] }. Whichever Git wrote last would replace the
 * other one and look like an edit of it. So gojo leaves such files out here.
 */
export function clashes(git, rev) {
  const tree = git.text(['rev-parse', '--verify', '-q', `${rev}^{tree}`]);
  if (!tree) return { files: new Set(), pairs: [] };
  const key = `${git.dir}\0${tree}`;
  if (known.has(key)) return known.get(key);
  const found = { files: new Set(), pairs: [] };
  const fold = diskFold(git);
  if (fold) {
    const names = git.must(['ls-tree', '-r', '-z', '--name-only', '--full-tree', tree], 'could not read the artifacts').split('\0').filter(Boolean);
    const byName = new Map();
    const clash = (a, b) => { found.pairs.push([a, b]); found.files.add(a).add(b); };
    // Another top-level folder is not checked out next to its twin: see folderClaim.
    const nameOf = (file) => { const [top, ...rest] = file.split('/'); return rest.length ? `${top}/${fold(rest.join('/'))}` : fold(top); };
    for (const file of names) { const name = nameOf(file); if (byName.has(name)) clash(byName.get(name), file); else byName.set(name, file); }
    for (const file of names) {
      const name = nameOf(file);
      for (let end = name.indexOf('/', name.indexOf('/') + 1); end > 0; end = name.indexOf('/', end + 1)) if (byName.has(name.slice(0, end))) clash(byName.get(name.slice(0, end)), file);
    }
  }
  known.set(key, found);
  return found;
}

/** The pairs in some folders as text for the user, or null. */
export function clashText(git, rev, folders) {
  const pairs = clashes(git, rev).pairs.filter(([a]) => !a.includes('/') || folders.includes(a.split('/')[0]));
  return pairs.length ? `the repository has names that are one file on this computer, so gojo leaves these files out here, and does not publish them. Rename one of each pair in the repository:${listed(pairs.map((pair) => pair.join(' and ')))}` : null;
}

/** For names that are not in the index: the index entry that is the same file here, because only an accent is written differently. */
export function accentTwins(git, names) {
  const twins = new Map();
  // eslint-disable-next-line no-control-regex
  const odd = names.filter((name) => /[^\x00-\x7f]/.test(name));
  if (!odd.length || git.text(['config', '--bool', 'core.precomposeunicode']) !== 'true') return twins;
  const tracked = new Map((git.text(['ls-files', '-z']) || '').split('\0').map((name) => [name.normalize('NFC'), name]));
  for (const name of odd) { const twin = tracked.get(name.normalize('NFC')); if (twin && twin !== name) twins.set(name, twin); }
  return twins;
}

// ── trees ───────────────────────────────────────────────────────────────────

/** The tree of a commit; without one, the empty tree. */
export const treeOf = (git, commit) => (commit
  ? git.must(['rev-parse', `${commit}^{tree}`], 'could not read the artifacts').trim()
  : git.must(['hash-object', '-t', 'tree', '-w', '--stdin'], 'could not read the artifacts', { input: '' }).trim());

/** The same without the files that are left out on this disk: what the index and the working files hold. */
export function treeHere(git, rev) {
  const tree = treeOf(git, rev);
  const { files } = clashes(git, tree);
  if (!files.size) return tree;
  return withTemporaryIndex(git, (index) => {
    git.must(['read-tree', tree], 'could not read the artifacts', { index });
    git.must(['update-index', '-z', '--index-info'], 'could not update the artifacts index', { index, input: [...files].map((file) => `0 ${'0'.repeat(40)}\t${file}\0`).join('') });
    return git.must(['write-tree', '--missing-ok'], 'could not write the artifacts tree', { index }).trim();
  });
}

/** Run fn with the path of an index file of its own, for building a tree without touching the real index. */
export function withTemporaryIndex(git, fn) {
  const index = path.join(git.dir, '.git', `gojo-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try { return fn(index); } finally { for (const file of [index, `${index}.lock`]) fs.rmSync(file, { force: true }); }
}

// ── claims: which workspace repository owns a folder ────────────────────────

/** The claim index at `rev`: { doc, problem }. Untrusted input: a malformed one is a problem, never an exception. */
export function readClaims(git, rev) {
  if (!git.commit(rev)) return { doc: {}, problem: null };
  const entry = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(git.text(['ls-tree', rev, '--', CLAIMS_FILE]) || '');
  if (!entry) return { doc: {}, problem: null };
  const bad = (why) => ({ doc: null, problem: `${CLAIMS_FILE} in the artifacts repository ${why}; correct it there` });
  if (!entry[1].startsWith('100')) return bad('is not a file');
  const size = Number(git.text(['cat-file', '-s', entry[3]]));
  if (!Number.isInteger(size)) return { doc: null, problem: `${CLAIMS_FILE} could not be read; run gojo sync` };
  if (size > MAX_CLAIMS_BYTES) return bad('is too large');
  let doc;
  try { doc = JSON.parse(git.run(['cat-file', 'blob', entry[3]]).stdout); } catch { return bad('is not valid JSON'); }
  const object = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!object(doc) || (doc.folders !== undefined && !object(doc.folders))) return bad('must hold an object "folders"');
  return { doc, problem: null };
}

/**
 * Whether the repository with the addresses `keys` may use `folder` at `rev`:
 * { state: 'mine' | 'free' | 'other' | 'invalid', text }. macOS and Windows see
 * Shop and shop as one folder, so names that differ only in case are one claim.
 */
export function folderClaim(git, rev, folder, keys) {
  const { doc, problem } = readClaims(git, rev);
  if (problem) return { state: 'invalid', text: problem };
  const claims = Object.entries(doc.folders || {});
  const names = [...claims.map(([name]) => name), ...topFolders(git, rev)];
  const twin = names.find((name) => name !== folder && name.toLowerCase() === folder.toLowerCase());
  if (twin) return { state: 'other', text: `the artifacts repository already has a folder ${plain(twin)}, which differs from ${folder} only in upper and lower case; use that name or another one in artifacts.folder` };
  const claim = claims.find(([name]) => name === folder);
  if (!claim) return { state: 'free', text: `${folder}/ is not claimed yet; the first gojo artifacts publish claims it` };
  if (keys.includes(repositoryKey(claim[1]))) return { state: 'mine', text: `${folder}/ belongs to this workspace` };
  return { state: 'other', text: keys.length
    ? `${folder}/ belongs to another workspace (${typeof claim[1] === 'string' ? `${plain(claim[1])}; this one is ${plain(keys[0])}` : 'its claim is unreadable'}). If both are one repository, one address may be an alias that is known on one computer only: set the full address with git remote set-url origin <url>. If not, choose another name with artifacts.folder in domain.json`
    : `${folder}/ belongs to ${typeof claim[1] === 'string' ? plain(claim[1]) : 'another workspace'}, and this workspace has no origin to show it is the same one; add its remote (git remote add origin <url>)` };
}

/** The top-level folders of the repository at `rev`. */
export function topFolders(git, rev) {
  if (!git.commit(rev)) return [];
  return (git.text(['ls-tree', '-d', '-z', '--name-only', rev]) || '').split('\0').filter(Boolean);
}

/** The commit whose claims count here without the network: what was last fetched. */
export const latestKnown = (git, shared) => (git.commit(originRef(shared)) ? originRef(shared) : 'HEAD');

/** The text of the index with the claim added; every other entry and setting is kept. */
export function claimsWith(doc, folder, key) {
  const folders = Object.fromEntries([...Object.entries(doc.folders || {}), [folder, key]].sort(([a], [b]) => (a < b ? -1 : 1)));
  return `${JSON.stringify({ schemaVersion: 1, ...doc, folders }, null, 2)}\n`;
}
