// Places that belong to a workspace although the nearest domain.json says
// otherwise: the worktree of the workspace repository a docs session writes in
// (it has a domain.json of its own), and the workspace's folder in its
// organization's artifacts clone (outside the workspace). Plain file reads only:
// the guard runs this before every tool call.
import fs from 'node:fs';
import path from 'node:path';

const DOCS_MARKER = 'gojo-docs-session.json';
const FOLDERS_FILE = 'gojo-workspaces.json';

const json = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const realOr = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

/** The private Git directory of a linked worktree, or null. Reads .git only; no process. */
function linkedGitDir(dir) {
  try {
    const target = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(dir, '.git'), 'utf8'))?.[1];
    return target ? path.resolve(dir, target.trim()) : null;
  } catch { return null; } // a directory (main clone) or nothing
}

/**
 * Mark `worktree` as the docs worktree of session `name` of workspace `ws`. The
 * marker is in the worktree's private Git directory: no commit can carry one and
 * `git worktree remove` deletes it.
 */
export function markDocsWorktree(worktree, { ws, name }) {
  const gitDir = linkedGitDir(worktree);
  if (!gitDir) throw new Error(`${worktree} is not a linked worktree`);
  fs.writeFileSync(path.join(gitDir, DOCS_MARKER), `${JSON.stringify({ schemaVersion: 1, workspace: realOr(ws), name }, null, 2)}\n`);
}

/** { ws, name, root } when `dir` is the top of a docs session's worktree, else null. */
export function docsWorktreeAt(dir) {
  const gitDir = linkedGitDir(dir);
  const marker = gitDir && json(path.join(gitDir, DOCS_MARKER));
  if (typeof marker?.workspace !== 'string' || !path.isAbsolute(marker.workspace) || typeof marker.name !== 'string') return null;
  if (!fs.existsSync(path.join(marker.workspace, 'domain.json'))) return null;
  return { ws: marker.workspace, name: marker.name, root: dir };
}

/**
 * Record which workspaces on this machine have each folder of an organization's
 * artifacts clone: { <folder>: [<workspace path>, ...] }. Two clones of one
 * workspace repository share their folder; the first is the one synced last.
 */
export function writeArtifactsOwners(clone, folders) {
  const file = path.join(clone, '.git', FOLDERS_FILE);
  const text = `${JSON.stringify({ schemaVersion: 1, folders }, null, 2)}\n`;
  let before = null;
  try { before = fs.readFileSync(file, 'utf8'); } catch { /* first time */ }
  if (before !== text) fs.writeFileSync(file, text);
}

/** { clone, folders: { <folder>: [<workspace path>, ...] } } when `dir` is the top of an artifacts clone, else null. */
export function artifactsCloneAt(dir) {
  const found = json(path.join(dir, '.git', FOLDERS_FILE));
  if (!found?.folders || typeof found.folders !== 'object') return null;
  return { clone: dir, folders: Object.fromEntries(Object.entries(found.folders).map(([folder, paths]) => [folder, [paths].flat().filter((p) => typeof p === 'string')])) };
}

/**
 * Where `target` is inside an organization's artifacts clone, by real path:
 * { clone, folder, ws, all }, with folder and ws null when it is in no workspace's
 * folder. `all` are the workspaces that have the folder, `ws` is the one a command
 * in it acts on. Null when it is in no artifacts clone at all.
 */
export function artifactsOwner(target) {
  // The target may not exist yet: resolve its deepest existing ancestor.
  let dir = path.resolve(target);
  const rest = [];
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) { rest.unshift(path.basename(dir)); dir = path.dirname(dir); }
  const abs = path.join(realOr(dir), ...rest);
  for (let at = abs; ; at = path.dirname(at)) {
    const clone = artifactsCloneAt(at);
    if (clone) {
      const folder = path.relative(at, abs).split(path.sep)[0] || null;
      const all = folder && Object.hasOwn(clone.folders, folder) ? clone.folders[folder] : [];
      return { clone: at, folder: all.length ? folder : null, ws: all[0] || null, all };
    }
    if (path.dirname(at) === at) return null;
  }
}

/**
 * For a walk up from `start` that reached `dir`: the workspace path when `dir`
 * belongs to another workspace, null when it is an artifacts clone and `start`
 * is in no workspace's folder of it, and undefined for every ordinary directory.
 */
export function ownerAt(dir, start) {
  const docs = docsWorktreeAt(dir);
  if (docs) return docs.ws;
  return artifactsCloneAt(dir) ? artifactsOwner(start)?.ws || null : undefined;
}
