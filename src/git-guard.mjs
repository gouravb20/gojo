// What stands between a workspace somebody else can write to and Git on this
// machine. A pull can bring any file: a task record in .gojo/state/ although that
// folder is ignored (git add -f), and next to it a folder that Git takes for a
// repository, whose config names commands to run. So gojo trusts neither a record
// the workspace's Git tracks nor the folder a record names.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Git reads no repository that is just a folder of files, runs no program a config
// names for these reads, and fetches no missing object.
const GUARD = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`];

/** Git's output (not trimmed), or null when it fails, in a folder that shared files may have named. For reads only. */
export function guardedGitText(cwd, args) {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[name]; // set inside a Git hook
  const r = spawnSync('git', ['-C', cwd, ...GUARD, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout || '' : null;
}

const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
const text = (file) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; } };

/** The private Git directory of the checkout at `dir`, or null. Reads files only; a link is not followed. */
export function gitDirAt(dir) {
  const own = path.join(dir, '.git');
  let info;
  try { info = fs.lstatSync(own); } catch { return null; }
  if (info.isDirectory()) return own;
  const target = info.isFile() ? /^gitdir: (.+)$/m.exec(text(own) || '')?.[1] : null;
  return target ? path.resolve(dir, target.trim()) : null;
}

/** The Git directory that a checkout and all its linked worktrees share, or null. */
export function commonGitDirAt(dir) {
  const own = gitDirAt(dir);
  const shared = own && text(path.join(own, 'commondir'));
  return shared ? path.resolve(own, shared) : own;
}

/**
 * Whether `dir` is a linked worktree of the workspace's own repository: found from
 * the workspace's Git directory, which no commit can write to, and pointing back at
 * it. Reads files only, so it is safe to ask about any folder.
 */
export function isWorktreeOf(ws, dir) {
  const common = commonGitDirAt(ws);
  const own = common && gitDirAt(dir);
  const place = own && real(own);
  // <common>/worktrees/<name>, whose file "gitdir" names <dir>/.git
  if (!place || path.dirname(place) !== real(path.join(common, 'worktrees'))) return false;
  const back = text(path.join(place, 'gitdir'));
  const at = back && path.basename(back) === '.git' ? real(path.dirname(path.resolve(place, back))) : null;
  return at !== null && at === real(dir);
}

const plain = (p) => p.normalize('NFC').toLowerCase(); // as a file system that ignores case sees it

// The folders of local state, or a link in the place of one. The index holds each path as plain bytes.
const LOCAL_STATE_RE = /\.gojo(?:\0|\/state(?:\0|\/tasks[\0/])|\/context(?:\0|\/tasks[\0/]))/i;

/** Whether the index in `gitDir` certainly lists nothing of LOCAL_STATE_RE. The hooks ask on every call, so no process. */
function indexIsClean(gitDir) {
  try {
    const index = fs.readFileSync(path.join(gitDir, 'index'));
    // Version 4 shortens paths, and a split index keeps them in another file: only Git can say.
    if (index.toString('latin1', 0, 4) !== 'DIRC' || index.readUInt32BE(4) > 3) return false;
    if (fs.readdirSync(gitDir).some((name) => name.startsWith('sharedindex.'))) return false;
    return !LOCAL_STATE_RE.test(index.toString('latin1'));
  } catch (e) { return e.code === 'ENOENT'; } // nothing was ever added
}

/** What the workspace's Git tracks below .gojo/: a Set of plain() paths, or null when Git cannot say. */
function trackedBelowGojo(ws) {
  let top = path.resolve(ws);
  while (!fs.existsSync(path.join(top, '.git'))) {
    if (path.dirname(top) === top) return new Set(); // not in Git at all
    top = path.dirname(top);
  }
  const gitDir = gitDirAt(top);
  if (gitDir && indexIsClean(gitDir)) return new Set();
  const out = guardedGitText(ws, ['ls-files', '-z', '--', ':(icase).gojo']);
  return out === null ? null : new Set(out.split('\0').filter(Boolean).map(plain));
}

/**
 * The files (absolute, inside `ws`) that are this machine's own: not tracked by the
 * workspace's Git, and not reached through a folder or link it tracks. None when Git
 * cannot say. Starts a process only when the index may list some.
 */
export function untrackedFiles(ws, files) {
  if (!files.length) return files;
  const tracked = trackedBelowGojo(ws);
  if (!tracked) return [];
  if (!tracked.size) return files;
  return files.filter((file) => {
    const parts = plain(path.relative(ws, file).split(path.sep).join('/')).split('/');
    return !parts.some((_, i) => tracked.has(parts.slice(0, i + 1).join('/')));
  });
}
