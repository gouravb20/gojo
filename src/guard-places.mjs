// Which writes a place in a workspace takes: a docs session's worktree, a main
// clone, a scratch copy, the shared context folder, the organization's artifacts. The file tools and the shell
// check in agent.mjs both ask here. Plain file reads; Git runs only before a
// refusal in the context folder, to ask whether it tracks the file already.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { documentationOnly, isGeneratedReposFile, LEGACY_CONTEXT, REPOS_FILE, walkContext } from './context-files.mjs';
import { docsSessionsFor, redirectText, scratchAt } from './docs-redirect.mjs';
import { CONTEXT_EXTENSIONS, CONTEXT_FILE_BYTES, CONTEXT_REPO_BYTES, contextSource, isContextFile, isDocFile } from './docs-rules.mjs';
import { real, within } from './real-path.mjs';
import { artifactsCloneAt, artifactsOwner, docsWorktreeAt } from './workspace-owner.mjs';

const MIB = 1024 * 1024;
const TREE_FILES = 2000; // of a copied folder; more are not looked at
const posix = (from, to) => path.relative(from, to).split(path.sep).join('/');
const statOr = (file) => { try { return fs.statSync(file); } catch { return null; } };

/** The docs session's worktree that holds `target` (a real path): { ws, name, root }, or null. */
export function docsWorktreeOf(target) {
  for (let dir = target; ; dir = path.dirname(dir)) {
    // The nearest checkout decides; most paths have one a few levels up.
    if (fs.existsSync(path.join(dir, '.git'))) return docsWorktreeAt(dir);
    if (path.dirname(dir) === dir) return null;
  }
}

function rawDomainAt(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'domain.json'), 'utf8')); } catch { return null; }
}

/**
 * Why a session may not write `target` (a real path) in an organization's shared
 * artifacts clone, or null. Only the folder of the session's own workspace is
 * open. `ws` is that workspace, or null for a session in none: such a session may
 * write in the folder of any workspace on this machine, as it may in a workspace.
 */
export function artifactsDenial(ws, cwd, target) {
  const owner = artifactsOwner(target);
  if (!owner) return null;
  const mine = (owners) => owners.length > 0 && (ws ? owners.some((owned) => real(owned) === real(ws)) : !artifactsOwner(cwd));
  if (mine(owner.all)) return null;
  const { folders } = artifactsCloneAt(owner.clone);
  const own = ws && Object.keys(folders).find((folder) => mine(folders[folder]));
  const where = own ? `This session may write only in ${path.join(owner.clone, own)}${path.sep}`
    : ws ? `${ws} has no folder there yet; gojo sync sets it up` : 'Work from the workspace whose files these are';
  return `${target} is in ${owner.clone}, the artifacts clone the organization's workspaces share. ${where}. gojo artifacts publish sends a workspace's own folder to the team.`;
}

/**
 * The checkout a `--git-dir` belongs to: the folder that holds its .git, for a
 * linked worktree and a submodule the one its own files name, else the path itself.
 */
export function checkoutOfGitDir(gitDir) {
  const dir = real(gitDir);
  const read = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return ''; } };
  const linked = read('gitdir').trim();
  if (linked) return path.dirname(path.resolve(dir, linked));
  if (path.basename(dir) === '.git') return path.dirname(dir);
  const worktree = /^\s*worktree\s*=\s*"?([^"\n]+?)"?\s*$/m.exec(read('config'))?.[1];
  return worktree ? path.resolve(dir, worktree) : dir;
}

/** Why `git push` may not run at `dir` when that is a scratch copy of a docs session, or null. */
export function scratchPushDenial(info, dir) {
  const scratch = scratchAt(info, real(dir));
  return scratch && `${scratch.code} is the scratch copy of ${scratch.repo.ref} and is never pushed. The docs written there are sent by gojo docs finish ${scratch.session.id}; a code change goes through a task (gojo start <task> --repos ${scratch.repo.ref}).`;
}

/** Why a Git write (`denied` says what is wrong with it) may not run in `dir`, or null outside an artifacts clone. */
export function artifactsGitDenial(dir, tokens, denied) {
  const owner = artifactsOwner(dir);
  return owner && `${owner.clone} is the artifacts clone the organization's workspaces share: git ${tokens.join(' ')} is not allowed there (${denied}). After the user confirms, gojo artifacts publish commits and pushes the folder of your workspace alone.`;
}

/** Whether Git tracks `file` in the checkout at `root`. */
const tracked = (root, file) => spawnSync('git', ['-C', root, 'ls-files', '--error-unmatch', '--', file], { stdio: 'ignore' }).status === 0;

/**
 * Whether `from` (a file, a folder or a pattern like *.py) holds nothing but files
 * Git tracks in the checkout at `root`. Untracked documentation may be among them.
 */
function allTracked(root, from) {
  const spec = `:(${/[*?[]/.test(path.basename(from)) ? 'glob' : 'literal'})${posix(real(root), from)}`;
  const r = spawnSync('git', ['-C', root, 'ls-files', '-z', '-t', '--cached', '--others', '--', spec], { encoding: 'utf8', maxBuffer: 64 * MIB, stdio: ['ignore', 'pipe', 'ignore'] });
  const files = r.status === 0 ? r.stdout.split('\0').filter(Boolean) : [];
  return files.some((f) => !f.startsWith('? ')) && files.every((f) => !f.startsWith('? ') || isContextFile(f));
}

/**
 * Why a write in the context folder of `root` (a workspace or a docs worktree)
 * is refused, or null. What Git already tracks was there before the rule: it stays
 * editable, and it may move within the folder under the same extension, except
 * into the docs about repositories. `session`: root is a docs worktree; there
 * neither would pass gojo docs finish, so both are refused.
 */
function contextReason(root, raw, place, session = false) {
  const reason = placeReason(root, raw, place, session);
  if (!reason || !place.moved || session) return reason;
  const folder = real(path.join(root, contextSource(raw)));
  const [from, to] = [real(place.moved), posix(folder, place.target)];
  const stays = from !== folder && within(from, folder) && !`${to}/`.startsWith('repos/') && to !== REPOS_FILE;
  const sameType = place.kind === 'tree' || path.extname(from).toLowerCase() === path.extname(to).toLowerCase();
  return stays && sameType && allTracked(root, from) ? null : reason;
}

function placeReason(root, raw, { target, kind, bytes, from }, session) {
  const source = contextSource(raw);
  const folder = real(path.join(root, source));
  if (!within(target, folder) || target === folder || kind === 'mkdir' || kind === 'remove') return null;
  const rel = posix(folder, target);
  const artifacts = `${String(raw?.artifacts?.path || 'artifacts').replace(/^\/+|\/+$/g, '')}/`;
  const elsewhere = `Code belongs in its repository, through a task (gojo start <task> --repos <group/repo>); data, HTML and other output belong in ${artifacts}`;
  if (kind === 'tree') {
    if (!documentationOnly(raw, `${rel}/`, { session })) return null;
    const files = walkContext(from, { limit: TREE_FILES + 1 });
    const bad = files.find((f) => !isContextFile(f.rel));
    if (!bad && files.length > TREE_FILES) return `${path.basename(from)}/ has more than ${TREE_FILES} files, too many to check before they go into ${source}/. Copy its folders one at a time.`;
    return bad ? `${source}/ holds only documentation (${CONTEXT_EXTENSIONS.join(', ')}), and ${path.basename(from)}/${bad.rel} is not. ${elsewhere}.` : null;
  }
  if (rel === REPOS_FILE && (isGeneratedReposFile(target) || (source !== LEGACY_CONTEXT && !fs.existsSync(target)))) {
    return `${source}/${REPOS_FILE} is generated from domain.json; do not edit it. Change the repository in domain.json, then run gojo context update.`;
  }
  if (path.basename(target) === '.gitkeep' || !documentationOnly(raw, rel, { session })) return null;
  if (!isContextFile(target)) {
    if (fs.existsSync(target) && tracked(root, target)) {
      // gojo docs finish sends documentation only, so it would refuse the change.
      return session ? `${source}/${rel} is not documentation (${CONTEXT_EXTENSIONS.join(', ')}). A file of another type that Git already tracks is changed in the workspace itself (${docsWorktreeAt(root)?.ws}), not in a docs session.` : null;
    }
    return `${source}/ holds only documentation (${CONTEXT_EXTENSIONS.join(', ')}), and ${rel} is not. ${elsewhere}.`;
  }
  if (bytes === null || bytes === undefined) return null;
  const now = statOr(target)?.size ?? 0;
  if (bytes <= now) return null; // making a file smaller is always fine
  if (bytes > CONTEXT_FILE_BYTES) return `${source}/${rel} would be ${(bytes / MIB).toFixed(1)} MiB; a file there may have ${CONTEXT_FILE_BYTES / MIB} MiB. Split it, or put generated output in ${artifacts}.`;
  const [top, group, repo, ...below] = rel.split('/');
  if (top !== 'repos' || !below.length) return null;
  const total = walkContext(path.join(folder, top, group, repo)).reduce((sum, f) => sum + f.stat.size, 0) - now + bytes;
  return total > CONTEXT_REPO_BYTES
    ? `${source}/${top}/${group}/${repo}/ would hold ${(total / MIB).toFixed(1)} MiB; the limit is ${CONTEXT_REPO_BYTES / MIB} MiB per repository. Put generated output in ${artifacts}.`
    : null;
}

/** For a write in the read-only main clone of `ref`: where docs about it go. */
function mainCloneHint(info, ref, { target, kind }, dir) {
  const sessions = docsSessionsFor(info, ref);
  if (sessions.length && kind === 'write' && isContextFile(target)) return `${redirectText(sessions, ref, posix(dir, target))}. `;
  if (sessions.length) return `Docs about it go to ${sessions.map((s) => s.repos.find((r) => r.ref === ref).docs).join(' or ')}. `;
  return kind === 'write' && isDocFile(target) ? `To write docs about it for the team: gojo docs ${ref}. ` : '';
}

/**
 * Why a write is refused, or null. `info` is agent.findWorkspace of the session,
 * `clone` agent.mainCloneOf the target. The write:
 *   target  real path        kind  'write', 'mkdir', 'remove' or 'tree' (a folder copied from `from`)
 *   bytes   the size of the file afterwards, or null when unknown
 *   moved   the path it is moved from, when it is a move
 *   did     how a shell command is named in the answer ('' for a file tool)
 */
export function writeDenial(info, clone, { target, kind = 'write', bytes = null, from = null, moved = null, did = '' }) {
  const docs = docsWorktreeOf(target);
  if (docs) {
    const raw = rawDomainAt(docs.root) || info?.raw;
    const folder = path.join(docs.root, contextSource(raw));
    if (within(target, real(folder))) return contextReason(docs.root, raw, { target, kind, bytes, from, moved }, true);
    return target === docs.root && kind === 'remove'
      ? `${docs.root} is the worktree of docs session ${docs.name}; gojo docs finish ${docs.name} --cleanup removes it after the merge.`
      : `${docs.root} is the worktree of docs session ${docs.name}: only ${folder}${path.sep} may change there, because everything in it goes into the docs pull request. Code changes go through a task (gojo start <task> --repos <group/repo>).`;
  }
  if (clone) {
    const ref = `${clone.group}/${clone.repo}`;
    const hint = mainCloneHint(info, ref, { target, kind }, clone.dir);
    return `${ref} is a read-only main clone${did ? `: ${did} there` : ''}. ${hint}${hint ? 'For code changes, create' : 'Create'} a task worktree first: gojo worktree create ${clone.group} ${clone.repo} <task>`;
  }
  if (kind === 'write' && isDocFile(target)) {
    const scratch = scratchAt(info, target);
    if (scratch) return `${scratch.code} is the scratch copy of ${scratch.repo.ref}, which is thrown away. ${redirectText([scratch.session], scratch.repo.ref, posix(scratch.code, target))}.`;
  }
  return contextReason(info.ws, info.raw, { target, kind, bytes, from, moved });
}

/** Why `git mv` may not put a file or folder at `place`, or null: only the rules of the context folder. */
export const gitMoveDenial = (info, place) => contextReason(info.ws, info.raw, place);
