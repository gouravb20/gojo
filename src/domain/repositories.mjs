import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gitOriginUrl, maskGitUrl, normalizeOriginUrl } from '../core/git.mjs';
import { declaredRepositories } from './load.mjs';
import { assertNoSymlinkBelow, safeDomainPath } from '../core/paths.mjs';
import { spawnSync } from 'node:child_process';
import { backupDestination } from '../core/files.mjs';
import { note } from '../cli/output.mjs';
import { guardedGitText } from '../git-guard.mjs';
/**
 * The origin of an existing clone that disagrees with domain.json. `missing`
 * marks a clone with no origin remote (informational: cp'd fixtures and
 * local-only repos have none); anything else is a real mismatch.
 */
export function repositoryOriginProblem(ws, repo, dest) {
  if (!repo.repo) return null; // a path-only declaration has no URL to verify
  const actual = gitOriginUrl(dest);
  const declared = normalizeOriginUrl(repo.repo, ws);
  if (!actual) return { path: repo.path, missing: true, text: 'no origin remote to verify against domain.json' };
  if (normalizeOriginUrl(actual, ws) === declared) return null;
  return { path: repo.path, missing: false, text: `origin ${maskGitUrl(actual)} does not match domain.json (${maskGitUrl(repo.repo)})` };
}

export function existingRepositoryOriginProblems(ws, domain) {
  const problems = [];
  for (const repo of declaredRepositories(domain)) {
    if (!repo.repo) continue;
    const dest = safeDomainPath(ws, repo.path, 'repository path');
    if (repositoryDestinationMissing(dest) || !fs.existsSync(path.join(dest, '.git'))) continue;
    const problem = repositoryOriginProblem(ws, repo, dest);
    if (problem) problems.push(problem);
  }
  return problems;
}

/** Why a non-empty folder that should be a clone is not one, and how to continue. */
export const notClonedMessage = (key, rel) =>
  `${rel}/ has local files but is not a clone of the declared ${key} repository; ` +
  'run gojo sync --update-lock to adopt them (copied into the clone, never overwritten), or move the folder aside';

export function repositoryDestinationMissing(dest) {
  if (!fs.existsSync(dest)) return true;
  // An uninitialized gitlink is an empty placeholder directory, not a clone.
  return fs.statSync(dest).isDirectory() && fs.readdirSync(dest).filter((name) => name !== '.DS_Store').length === 0;
}

export function fileTreeHash(target) {
  const h = crypto.createHash('sha256');
  function walk(p, rel = '') {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { h.update(`L${rel}\0${fs.readlinkSync(p)}\0`); return; }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) walk(path.join(p, name), `${rel}/${name}`);
    } else if (st.isFile()) { h.update(`F${rel}\0`); h.update(fs.readFileSync(p)); }
  }
  walk(target);
  return h.digest('hex');
}

/** Component-wise path order, matching fileTreeHash's depth-first sorted walk. */
export function comparePathSegments(a, b) {
  const aa = a.split('/');
  const bb = b.split('/');
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
    if (aa[i] < bb[i]) return -1;
    if (aa[i] > bb[i]) return 1;
  }
  return aa.length - bb.length;
}

/**
 * Hash of what a fresh clone of this workspace would contain, for lock hashes
 * only. Inside a Git work tree that is exactly Git's view - tracked files plus
 * untracked, non-ignored files (git ls-files --cached --others
 * --exclude-standard) - so machine-local, git-ignored files (__pycache__,
 * .claude, domain.local.json) never enter the lock and a clean clone can
 * reproduce it. Outside Git the tree is walked with the same machine-local
 * skips. Byte format and ordering match fileTreeHash, so locks of clean trees
 * stay valid; fileTreeHash itself must keep hashing every file, because it
 * compares a source tree against a git-ignored destination during sync.
 */
export function lockTreeHash(target) {
  const h = crypto.createHash('sha256');
  const apply = (rel, p) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { h.update(`L/${rel}\0${fs.readlinkSync(p)}\0`); return; }
    if (st.isFile()) { h.update(`F/${rel}\0`); h.update(fs.readFileSync(p)); }
  };
  if (fs.existsSync(target)) {
    // Guarded: the folder can come from a pull, dressed up as a repository of its own, and the
    // session-start hook hashes it before anybody accepted the workspace.
    if (guardedGitText(target, ['rev-parse', '--show-toplevel']) !== null) {
      const listed = guardedGitText(target, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
      if (listed !== null) {
        const rels = listed.split('\0').filter(Boolean).sort(comparePathSegments);
        for (const rel of rels) {
          try { apply(rel, path.join(target, rel)); }
          catch (e) { if (e.code !== 'ENOENT') throw e; } // staged but deleted: not in a clone
        }
        return h.digest('hex');
      }
    }
  }
  const skipDirs = new Set(['.git', '__pycache__']);
  function walk(p, rel = '') {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { h.update(`L${rel}\0${fs.readlinkSync(p)}\0`); return; }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) {
        if (skipDirs.has(name)) continue;
        walk(path.join(p, name), `${rel}/${name}`);
      }
    } else if (st.isFile() && !p.endsWith('.pyc') && !p.endsWith('.DS_Store')) {
      h.update(`F${rel}\0`); h.update(fs.readFileSync(p));
    }
  }
  walk(target);
  return h.digest('hex');
}

/**
 * Replace `dest` (strictly inside `root`) with a copy of `source`, backing up a
 * differing existing copy first. Refuses symlinked components between `root`
 * and `dest`, so a tracked `.claude -> ~/.claude` cannot redirect the removal
 * or the copy. Returns true when something changed.
 */
export function replaceTree(root, source, dest, label) {
  assertNoSymlinkBelow(root, dest, label);
  const exists = fs.existsSync(dest);
  if (exists && fileTreeHash(source) === fileTreeHash(dest)) return false;
  if (exists) {
    const backup = backupDestination(label);
    fs.cpSync(dest, backup, { recursive: true, verbatimSymlinks: true });
    note(`backup: ${backup}`);
    fs.rmSync(dest, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  assertNoSymlinkBelow(root, dest, label); // re-check after creating parents
  fs.cpSync(source, dest, { recursive: true, verbatimSymlinks: true });
  return true;
}
