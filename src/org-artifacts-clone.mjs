// The shared clone of an organization's artifacts repository: running Git in it,
// its lock, its sparse folders and the claim index. What a workspace does with
// it is in org-artifacts.mjs, publishing in org-artifacts-publish.mjs.
//
// Everything in the clone comes from other people: folder names, the index and
// file contents are untrusted. Problems are thrown as UserError, never fail():
// fail() ends the process, and most callers must carry on.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { UserError } from './errors.mjs';
import { softly } from './cli/output.mjs';
import { withFileLock } from './core/files.mjs';
import { assertGitSource, gitOriginUrl, gitSourceProblem, maskGitUrl, maskTextUrls, normalizeOriginUrl } from './core/git.mjs';
import { assertNoSymlinkBelow } from './core/paths.mjs';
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

/** `git status` lists what Finder leaves behind; a folder someone opened must not look changed. */
const LOCAL_EXCLUDES = ['.DS_Store'];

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
  const run = (args, { index = null, input, timeout, encoding = 'utf8' } = {}) => spawnSync('git', [
    '--literal-pathspecs', '-C', dir, '-c', 'core.quotePath=false', '-c', 'submodule.recurse=false', ...args,
  ], { encoding, input: typeof input === 'string' ? Buffer.from(input) : input, timeout, maxBuffer: MAX_OUTPUT, env: index ? { ...environment(), GIT_INDEX_FILE: index } : environment() });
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

/**
 * One gojo at a time per clone. The lock is next to the clone, because it must
 * exist before the clone does. `wait: false` returns null when it is held.
 */
export function withCloneLock(clone, fn, { wait = true } = {}) {
  let entered = false;
  try {
    return softly(() => withFileLock(path.join(path.dirname(clone), '.artifacts'), () => { entered = true; return fn(); }, { timeoutMs: wait ? LOCK_WAIT_MS : 0 }));
  } catch (error) {
    if (!wait && !entered) return null;
    throw error;
  }
}

// ── which repository ────────────────────────────────────────────────────────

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

/** The repository a workspace is a clone of, as repositoryKey, or null when it has no origin (or is no repository). */
export function workspaceKey(ws) {
  if (!workspaceIsGitRoot(ws)) return null;
  const url = gitOriginUrl(ws);
  return url ? repositoryKey(url, ws) : null;
}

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
  if (!stat.isDirectory() || !origin || repositoryKey(origin, shared.clone) !== repositoryKey(shared.repo, ws)) {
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
      git.must(['checkout', '-q', shared.ref, '--'], 'could not check out the artifacts');
    }
    fs.renameSync(tmp, shared.clone); // replaces an empty folder, never one with files
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (error instanceof UserError) throw error;
    throw new UserError(`could not put the clone at ${shared.clone}: ${error.message}`);
  }
}

export function fetchClone(git, shared, { timeout = FETCH_TIMEOUT_MS } = {}) {
  const r = git.run(['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--prune', 'origin'], { timeout });
  if (r.status !== 0) throw new UserError(`could not fetch ${maskGitUrl(shared.repo)}: ${r.error?.code === 'ETIMEDOUT' ? 'timed out' : gitDiagnostic(r.error?.message || r.stderr, maskTextUrls)}`);
  // Read the claims now, so that later reads of them need no network.
  git.run(['cat-file', '-e', `${originRef(shared)}:${CLAIMS_FILE}`]);
}

/** The folders checked out here: this machine's workspaces plus the browsed ones. */
export const sparseFolders = (git) => (git.text(['sparse-checkout', 'list']) || '').split('\n').filter((name) => !organizationNameProblem(name, { reserved: [] }));

export function setSparseFolders(git, folders) {
  git.must(['sparse-checkout', 'set', ...[...new Set(folders)].sort()], 'could not choose the folders to check out');
}

/** Local changes of the clone (or of one folder), as `git status --porcelain` paths. */
export function localChanges(git, { folder = null, ignored = false } = {}) {
  const out = git.must(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', ...(ignored ? ['--ignored'] : []), ...(folder ? ['--', folder] : [])], 'could not read the artifacts clone');
  return out.split('\0').filter(Boolean).map((line) => line.slice(3));
}

// ── moving the working files from one tree to another ───────────────────────

/** The tree of a commit; without one, the empty tree. */
export const treeOf = (git, commit) => (commit
  ? git.must(['rev-parse', `${commit}^{tree}`], 'could not read the artifacts').trim()
  : git.must(['hash-object', '-t', 'tree', '-w', '--stdin'], 'could not read the artifacts', { input: '' }).trim());

/** Run fn with the path of an index file of its own, for building a tree without touching the real index. */
export function withTemporaryIndex(git, fn) {
  const index = path.join(git.dir, '.git', `gojo-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try { return fn(index); } finally { for (const file of [index, `${index}.lock`]) fs.rmSync(file, { force: true }); }
}

/** What differs between two trees in the files checked out here: [{ path, status, mode, oid }] (mode and oid of `to`). */
function changedFiles(git, from, to) {
  const folders = new Set(sparseFolders(git));
  const tokens = git.must(['diff-tree', '-r', '-z', '--no-renames', from, to], 'could not compare the artifacts').split('\0');
  const changed = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [, mode, , oid, status] = tokens[i].split(' ');
    const file = tokens[i + 1];
    if (!file.includes('/') || folders.has(file.split('/')[0])) changed.push({ path: file, status, mode, oid });
  }
  return changed;
}

/**
 * The removed files that take the place of an added one: Report.html where
 * report.html comes (one file on macOS and Windows), x where x/y comes, x/y where x comes.
 */
function placeTakers(removed, added) {
  const withParents = (file) => { const all = []; for (let p = file.toLowerCase(); p !== '.'; p = path.posix.dirname(p)) all.push(p); return all; };
  const names = new Set(added.map((file) => file.toLowerCase()));
  const parents = new Set(added.flatMap(withParents));
  return removed.filter((file) => parents.has(file.toLowerCase()) || withParents(file).some((p) => names.has(p)));
}

/** The contents of blobs as they belong on disk (line endings, filters), in one Git process. */
function checkoutContents(git, entries) {
  const out = git.must(['cat-file', '--batch', '--filters'], 'could not read the new artifacts', { input: entries.map(({ oid, path: file }) => `${oid} ${file}\n`).join(''), encoding: 'buffer', timeout: FETCH_TIMEOUT_MS });
  let offset = 0;
  return entries.map(({ path: file }) => {
    const end = out.indexOf(10, offset);
    const size = Number(/ blob (\d+)$/.exec(out.toString('latin1', offset, end))?.[1] ?? NaN);
    if (!Number.isInteger(size)) throw new UserError(`could not read ${plain(file)} from the artifacts repository`);
    offset = end + 1 + size + 1;
    return out.subarray(end + 1, end + 1 + size);
  });
}

/**
 * Move the working files and the index from tree `from` to tree `to`; local
 * changes elsewhere stay. False, with nothing changed, when a local file is in
 * the way.
 *
 * In a sparse checkout Git (merge, read-tree, checkout and reset alike, seen in
 * 2.98) writes a new file over an untracked one without a word. So gojo creates
 * the new files itself, which fails when the name is taken, and puts them in the
 * index: Git then sees tracked files, and those it does check before writing.
 */
export function moveTree(git, from, to) {
  if (from === to) return true;
  git.run(['update-index', '-q', '--refresh']);
  if (git.run(['read-tree', '-m', '-u', '-n', from, to]).status !== 0) return false;
  const changed = changedFiles(git, from, to);
  const known = new Set(git.must(['ls-files', '-z'], 'could not read the artifacts index').split('\0'));
  const added = changed.filter(({ path: file, status, mode }) => status === 'A' && mode !== '160000' && !known.has(file));
  // A line break in a name cannot go through `cat-file --batch`; such a file waits, which only a hand-made commit can cause.
  if (added.some(({ path: file }) => file.includes('\n'))) return false;
  // One request for all missing contents (a diff asks for them together, single reads do not), before anything changes.
  const wanted = changed.filter(({ status }) => status !== 'D').map(({ path: file }) => file.split('/')[0]);
  if (wanted.length && git.run(['diff-tree', '-r', '--numstat', '--no-renames', from, to, '--', ...new Set(wanted)], { timeout: FETCH_TIMEOUT_MS }).status !== 0) return false;

  // Files that go away where new ones come: remove them first, or the new file would not fit (or be removed with the old one).
  const first = placeTakers(changed.filter(({ status }) => status === 'D').map(({ path: file }) => file), added.map(({ path: file }) => file));
  if (first.length) {
    const between = withTemporaryIndex(git, (index) => {
      git.must(['read-tree', from], 'could not read the artifacts', { index });
      git.must(['update-index', '-z', '--index-info'], 'could not update the artifacts index', { index, input: first.map((file) => `0 ${'0'.repeat(40)}\t${file}\0`).join('') });
      return git.must(['write-tree', '--missing-ok'], 'could not write the artifacts tree', { index }).trim();
    });
    if (!moveTree(git, from, between)) return false;
    if (moveTree(git, between, to)) return true;
    moveTree(git, between, from);
    return false;
  }

  const placed = [];
  const undo = () => {
    if (placed.length) git.run(['update-index', '-z', '--index-info'], { input: placed.map(({ path: file }) => `0 ${'0'.repeat(40)}\t${file}\0`).join('') });
    for (const { path: file, content } of placed.reverse()) {
      const full = path.join(git.dir, file);
      try { if (fs.readFileSync(full).equals(content)) fs.unlinkSync(full); } catch { /* gone, or no longer ours */ }
    }
    return false;
  };
  try {
    const contents = added.length ? checkoutContents(git, added) : [];
    for (const [i, { path: file, mode }] of added.entries()) {
      const full = path.join(git.dir, file);
      try {
        softly(() => assertNoSymlinkBelow(git.dir, path.dirname(full), 'the artifacts folder')); // a local link must not lead the new file elsewhere
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const fd = fs.openSync(full, 'wx', mode === '100755' ? 0o777 : 0o666);
        placed.push({ path: file, content: contents[i] });
        try { fs.writeFileSync(fd, contents[i]); } finally { fs.closeSync(fd); }
      } catch {
        let same = false;
        try { same = fs.lstatSync(full).isFile() && fs.readFileSync(full).equals(contents[i]); } catch { /* a folder, or a file where a folder must come */ }
        if (!same || placed.at(-1)?.path === file) return undo();
      }
    }
    if (added.length) {
      git.must(['update-index', '-z', '--index-info'], 'could not update the artifacts index', { input: added.map(({ path: file, mode, oid }) => `${mode} ${oid}\t${file}\0`).join('') });
      git.run(['update-index', '-q', '--refresh']);
    }
    return git.run(['read-tree', '-m', '-u', from, to]).status === 0 || undo();
  } catch (error) {
    undo();
    throw error;
  }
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
 * Whether the repository `key` may use `folder` at `rev`:
 * { state: 'mine' | 'free' | 'other' | 'invalid', text }. macOS and Windows see
 * Shop and shop as one folder, so names that differ only in case are one claim.
 */
export function folderClaim(git, rev, folder, key) {
  const { doc, problem } = readClaims(git, rev);
  if (problem) return { state: 'invalid', text: problem };
  const claims = Object.entries(doc.folders || {});
  const names = [...claims.map(([name]) => name), ...topFolders(git, rev)];
  const twin = names.find((name) => name !== folder && name.toLowerCase() === folder.toLowerCase());
  if (twin) return { state: 'other', text: `the artifacts repository already has a folder ${plain(twin)}, which differs from ${folder} only in upper and lower case; use that name or another one in artifacts.folder` };
  const claim = claims.find(([name]) => name === folder);
  if (!claim) return { state: 'free', text: `${folder}/ is not claimed yet; the first gojo artifacts publish claims it` };
  if (key && repositoryKey(claim[1]) === key) return { state: 'mine', text: `${folder}/ belongs to this workspace` };
  return { state: 'other', text: key
    ? `${folder}/ belongs to another workspace (${typeof claim[1] === 'string' ? plain(claim[1]) : 'its claim is unreadable'}); choose another name with artifacts.folder in domain.json`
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
