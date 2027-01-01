// The organization's artifacts repository: one shared, blobless, sparse clone per
// organization, one folder per workspace, shared through Git only.
// Where everything is: organizationArtifacts() in domain/organization.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';
import { note, softly, warn } from './cli/output.mjs';
import { writeJson } from './core/files.mjs';
import { maskGitUrl } from './core/git.mjs';
import { assertNoSymlinkBelow, realpathLoose, safeDomainPath } from './core/paths.mjs';
import { readGojoSettings } from './core/settings.mjs';
import { samePlace } from './core/workspace.mjs';
import { artifactsFolder, isArtifactsLink, isFormerArtifactsLink, organizationArtifacts, organizationArtifactsDir, organizationNameProblem, profileOrganization } from './domain/organization.mjs';
import { activeProfileDir, cachedGitProfile, homeProfileDir, isGitProfile, profileDeclaration, workspaceProfilesRoot } from './domain/profiles.mjs';
import { rawDomain } from './domain/store.mjs';
import { hooksFile, tryReadSettingsFile } from './hooks/infra.mjs';
import {
  clashes, clashText, clonedArtifacts, cloneGit, cloneProblem, createClone, diskFold, fetchClone, folderClaim, latestKnown, listed, localChanges, originRef, plain, sameRepository,
  branchRewritten, movedToTip, publishedCommit, shellWord, sparseFolders, topFolders, treeHere, withCloneLock, workspaceKeys, assertDeclaredBranch,
} from './org-artifacts-clone.mjs';
import { finishInterrupted, interruptedText, moveTree, setSparseFolders, waitForGit } from './org-artifacts-move.mjs';
import { artifactsCloneAt, writeArtifactsOwners } from './workspace-owner.mjs';
import { workspaceEntries } from './workspaces.mjs';

/** A junction needs a test on a real Windows machine before gojo makes one, so nothing is linked there yet. */
export const WINDOWS_TEXT = 'organization artifacts are not available on Windows yet; artifacts stay in this workspace, on this machine';
const windows = () => process.platform === 'win32';
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const lstat = (file) => { try { return fs.lstatSync(file); } catch { return null; } };

// ── what gojo did in a workspace, so that it can undo exactly that ──────────

const recordFile = (ws) => path.join(ws, '.gojo', 'state', 'artifacts.json');
function readRecord(ws) {
  const value = softly(() => { try { return JSON.parse(fs.readFileSync(recordFile(ws), 'utf8')); } catch { return null; } });
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function writeRecord(ws, record) {
  const file = recordFile(ws);
  softly(() => assertNoSymlinkBelow(ws, file, 'gojo state'));
  if (JSON.stringify(readRecord(ws)) !== JSON.stringify(record)) writeJson(file, record, false);
}

// ── the folders of this machine's workspaces ────────────────────────────────

/**
 * The folder another workspace has in this organization's repository: a name,
 * null when it has none, undefined when that cannot be told without the network
 * (its Git profile is not on this machine).
 */
function folderOf(other, ws, shared) {
  try {
    return softly(() => {
      const raw = rawDomain(other);
      if (!raw || raw.artifacts?.repo) return null;
      const declaration = profileDeclaration(other);
      const dir = isGitProfile(declaration) ? cachedGitProfile(other, declaration)?.dir : activeProfileDir(other);
      if (!dir) return undefined;
      const organization = profileOrganization(dir);
      const same = organization.name && organizationArtifactsDir(organization.name) === shared.clone && organization.artifacts
        && sameRepository(organization.artifacts.repo, other, shared.repo, ws);
      return same ? artifactsFolder(raw) : null;
    });
  } catch { return undefined; }
}

/**
 * { <folder>: [<workspace path>, ...] } for the registered workspaces of this
 * organization, and the workspace that already has this one's folder, if any. Two
 * clones of one workspace repository share their folder: the one synced last is first.
 */
function machineFolders(ws, shared) {
  const before = artifactsCloneAt(shared.clone)?.folders || {};
  const claimed = new Map();
  for (const entry of workspaceEntries(readGojoSettings())) {
    if (samePlace(entry.path, ws)) continue;
    let folder = folderOf(entry.path, ws, shared);
    if (folder === undefined) folder = Object.keys(before).find((name) => before[name].some((p) => samePlace(p, entry.path)));
    if (folder) claimed.set(folder, [...(claimed.get(folder) || []), entry.path]);
  }
  const oneRepository = (a, b) => { const keys = workspaceKeys(a); return workspaceKeys(b).some((key) => keys.includes(key)); };
  const folders = {};
  for (const [folder, paths] of claimed) {
    const place = (p) => { const i = (before[folder] || []).findIndex((known) => samePlace(known, p)); return i < 0 ? Infinity : i; };
    const [first, ...others] = paths.sort((a, b) => place(a) - place(b) || 0);
    folders[folder] = [first, ...others.filter((other) => oneRepository(first, other))];
  }
  const twin = Object.keys(folders).find((name) => name.toLowerCase() === shared.folder.toLowerCase());
  let conflict = null;
  if (twin && (twin !== shared.folder || !oneRepository(ws, folders[twin][0]))) [conflict] = folders[twin];
  if (!conflict) folders[shared.folder] = [path.resolve(ws), ...(folders[shared.folder] || [])];
  return { folders, conflict };
}

// ── the link ────────────────────────────────────────────────────────────────

/** Say which files in a folder this workspace leaves were never published. They stay where they are, and no publish takes them. */
function unpublishedLeft(dir) {
  const clone = dir && artifactsCloneAt(path.dirname(dir));
  if (!clone) return;
  const changes = localChanges(cloneGit(clone.clone, { offline: true }), { folder: path.basename(dir) });
  if (changes.length) warn(`${count(changes.length, 'file')} in ${dir} ${changes.length === 1 ? 'was' : 'were'} never published, and this workspace does not use that folder any more. Move what you still need:${listed(changes)}`);
}

/**
 * Remove a link gojo made that no longer leads to this workspace's folder. Only
 * the link: never what it leads to. Returns where it led, or null when it stays.
 */
function dropStaleLink(ws, relative, recorded, dir = null) {
  let file;
  try { file = path.join(softly(() => safeDomainPath(ws, path.dirname(relative), 'artifacts.path')), path.basename(relative)); } catch { return null; }
  if (!lstat(file)?.isSymbolicLink()) return null;
  const text = fs.readlinkSync(file);
  let parent;
  try { parent = fs.realpathSync(path.dirname(file)); } catch { return null; }
  // Gojo's own link: the one it recorded, one to a folder of an organization's artifacts
  // clone, or one to this workspace's folder while the clone is gone.
  const target = path.resolve(parent, text);
  const ours = (recorded && text === recorded) || (dir && target === realpathLoose(dir)) || artifactsCloneAt(path.dirname(target));
  if (!ours) return null;
  fs.unlinkSync(file);
  return target;
}

/**
 * Before domain.json is loaded: a pulled change (another folder, another
 * organization, artifacts.repo) leaves the old link behind, and a link that
 * leads anywhere else makes every command refuse the workspace. Never throws.
 */
export function repairArtifactsLink(ws) {
  if (windows()) return;
  try {
    const raw = softly(() => rawDomain(ws));
    if (!raw) return;
    const relative = String(raw.artifacts?.path || 'artifacts');
    const record = readRecord(ws);
    const old = typeof record.link === 'string' ? record.link : null;
    const current = softly(() => isArtifactsLink(ws, raw));
    const dir = softly(() => organizationArtifacts(ws, raw))?.dir;
    const left = !current && dropStaleLink(ws, relative, old === relative ? record.target : null, dir);
    if (left) {
      note(`${relative}: removed the link to an artifacts folder this workspace no longer uses`);
      if (left !== dir) unpublishedLeft(left);
    }
    if (old && old !== relative && dropStaleLink(ws, old, record.target)) note(`${old}: removed the link to the artifacts folder (artifacts.path is ${relative} now)`);
  } catch { /* loading the domain reports what is wrong */ }
}

/** Take gojo's link out of the way, for a workspace that gets an artifacts repository of its own. True when it was one. */
export function unlinkArtifacts(ws, raw) {
  if (!softly(() => isArtifactsLink(ws, raw))) return false;
  const link = path.join(path.resolve(ws), String(raw.artifacts?.path || 'artifacts'));
  const dir = realpathLoose(link);
  fs.unlinkSync(link);
  unpublishedLeft(dir);
  return true;
}

/** Text when the artifacts link is still the one of the last sync and domain.json or the environment says something else now, or null. */
export function formerLinkText(ws, shared, raw) {
  if (!softly(() => isFormerArtifactsLink(ws, raw))) return null;
  const rel = String(raw.artifacts?.path || 'artifacts');
  return `${rel} still leads to ${realpathLoose(path.resolve(ws, rel))}, but ${shared?.dir ? `this workspace's folder is ${shared.dir} now` : 'this workspace does not use that folder any more'}; run gojo sync before you write there`;
}

/** What is at the artifacts path: { state, text }. state: link | former | absent | empty | local | tracked | foreign. Read-only. */
export function linkState(ws, shared, raw) {
  const rel = path.relative(path.resolve(ws), shared.link).split(path.sep).join('/');
  if (softly(() => isArtifactsLink(ws, raw))) return { state: 'link', text: `${rel} -> ${shared.dir}` };
  const former = formerLinkText(ws, shared, raw);
  if (former) return { state: 'former', text: former };
  const stat = lstat(shared.link);
  // Submodule or ordinary files: the workspace repository has its own idea of this path.
  const tracked = cloneGit(ws, { offline: true }).text(['ls-files', '-z', '--', rel]);
  if (tracked) return { state: 'tracked', text: `${rel} is tracked by the workspace repository, so gojo does not replace it. To use the organization's artifacts: copy what you want to share to ${shared.dir}/, remove ${rel} from the workspace repository (git rm -r --cached ${rel}), move it aside, then run gojo sync` };
  if (!stat) return { state: 'absent', text: `${rel} is not linked to ${shared.dir} yet; run gojo sync` };
  if (stat.isSymbolicLink() && path.resolve(realpathLoose(path.dirname(shared.link)), fs.readlinkSync(shared.link)) === realpathLoose(shared.dir)) {
    return { state: 'absent', text: `${rel} leads to ${shared.dir}, which is missing; run gojo sync` };
  }
  if (stat.isSymbolicLink()) return { state: 'foreign', text: `${rel} is a link gojo did not make, so gojo leaves it. Remove the link, then run gojo sync` };
  if (!stat.isDirectory()) return { state: 'foreign', text: `${rel} is not a folder, so gojo leaves it. Move it aside, then run gojo sync` };
  if (fs.readdirSync(shared.link).some((name) => name !== '.DS_Store')) {
    return { state: 'local', text: `${rel}/ has local files, so gojo does not replace it; they stay on this machine and are not shared. Move what you want to share to ${shared.dir}/, move the rest aside, remove ${rel}/, then run gojo sync` };
  }
  return { state: 'empty', text: `${rel}/ is an empty local folder; run gojo sync to link it to ${shared.dir}` };
}

/**
 * Lead <workspace>/artifacts to the workspace's folder in the shared clone.
 * Replaces nothing but an empty folder: `rmdir` fails on any other. The one
 * place that makes the link; a Windows junction would go here.
 */
function linkArtifacts(ws, shared, raw) {
  const { state, text } = linkState(ws, shared, raw);
  if (state === 'link') return { linked: true, text };
  if (!['absent', 'empty'].includes(state)) return { linked: false, text };
  const relative = path.relative(path.resolve(ws), shared.link);
  const parent = softly(() => safeDomainPath(ws, path.dirname(relative), 'artifacts.path'));
  fs.mkdirSync(parent, { recursive: true });
  try {
    if (state === 'empty') {
      fs.rmSync(path.join(shared.link, '.DS_Store'), { force: true });
      fs.rmdirSync(shared.link);
    } else if (lstat(shared.link)?.isSymbolicLink()) fs.unlinkSync(shared.link); // dangling, and gojo's own: see linkState
    // Older workspaces are not next to the organization's folder: compute the way there, from real paths.
    fs.symlinkSync(path.relative(fs.realpathSync(parent), fs.realpathSync(shared.dir)), shared.link);
  } catch (error) {
    // Someone wrote there meanwhile: what they wrote stays.
    return { linked: false, text: `${relative} could not be linked to ${shared.dir} (${error.code || error.message}); run gojo sync again` };
  }
  if (!softly(() => isArtifactsLink(ws, raw))) {
    fs.unlinkSync(shared.link);
    return { linked: false, text: `${relative} could not be linked to ${shared.dir}` };
  }
  note(`${relative} -> ${shared.dir}`);
  return { linked: true, text: `${relative} -> ${shared.dir}` };
}

/**
 * Claude Code accepts edits without a question only in its working folders, and
 * the shared folder is outside the workspace. Adds its real path to the
 * workspace's local settings, or (dir null) takes out the one gojo added before.
 * Returns the entry gojo is responsible for.
 */
function allowDirectory(ws, dir, added) {
  const file = hooksFile('workspace', ws);
  try { softly(() => assertNoSymlinkBelow(ws, file, 'Claude settings')); } catch (error) { warn(`${error.message}; the artifacts folder was not added to Claude's working folders`); return added; }
  const read = tryReadSettingsFile(file);
  const permissions = read.value?.permissions;
  const list = permissions?.additionalDirectories;
  const object = (value) => value === undefined || (value && typeof value === 'object' && !Array.isArray(value));
  if (read.error || !object(permissions) || (list !== undefined && !Array.isArray(list))) {
    if (dir) warn(`${file} is not as Claude Code writes it, so the artifacts folder was not added to its working folders; add ${dir} to permissions.additionalDirectories yourself`);
    return added;
  }
  const kept = (list || []).filter((item) => item !== added || item === dir);
  const mine = dir && (added === dir || !kept.includes(dir)) ? dir : null;
  const next = dir && !kept.includes(dir) ? [...kept, dir] : kept;
  if (JSON.stringify(next) !== JSON.stringify(list || [])) {
    const value = { ...read.value, permissions: { ...permissions, additionalDirectories: next } };
    if (!next.length) delete value.permissions.additionalDirectories;
    if (!Object.keys(value.permissions).length) delete value.permissions;
    writeJson(file, value, false);
  }
  return mine;
}

/** Keep `artifacts/` usable as a local folder when the shared one cannot be. Never touches anything that is there. */
function localArtifacts(shared) {
  if (!lstat(shared.link)) { try { fs.mkdirSync(shared.link, { recursive: true }); } catch { /* reported by whoever writes there */ } }
}

// ── bringing the clone up to date ───────────────────────────────────────────

/** The local files that stand where the newest commit has something new. No network, no writes. */
export function inTheWay(git, tip) {
  const names = (args) => (git.text(args) || '').split('\0').filter(Boolean);
  const fold = diskFold(git) || ((name) => name);
  const parents = (name) => { const all = []; for (let up = path.posix.dirname(name); up !== '.'; up = path.posix.dirname(up)) all.push(up); return all; };
  const folders = new Set(sparseFolders(git));
  const { files: left } = clashes(git, tip);
  const coming = (git.commit('HEAD') ? names(['diff-tree', '-r', '-z', '--name-only', '--no-renames', 'HEAD', tip]) : names(['ls-tree', '-r', '-z', '--name-only', '--full-tree', tip]))
    .filter((file) => !left.has(file) && (!file.includes('/') || folders.has(file.split('/')[0]))).map(fold);
  const [files, above] = [new Set(coming), new Set(coming.flatMap(parents))];
  // Changed since it came here, or not known to Git at all: ignored files too.
  const local = [...names(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff']), ...names(['ls-files', '-z', '--others'])];
  return [...new Set(local)].filter((file) => files.has(fold(file)) || above.has(fold(file)) || parents(fold(file)).some((up) => files.has(up)));
}

const some = (files) => `${files.slice(0, 3).map(plain).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''} ${files.length === 1 ? 'is' : 'are'} in the way`;

/** Why teammates' commits are not in the clone, and what brings them in; null when a sync would do. No network, no writes. */
export function waitingText(git, shared) {
  const tip = git.commit(originRef(shared));
  const head = git.commit('HEAD');
  if (!tip || tip === head) return null;
  const interrupted = interruptedText(git.dir);
  if (interrupted) return interrupted;
  if (git.text(['symbolic-ref', '-q', 'HEAD']) !== `refs/heads/${shared.ref}`) return `the clone is not on ${shared.ref}; run gojo sync`;
  const changes = localChanges(git);
  // A publish merges the files of its own folder, but never takes one that Git ignores. So each kind has its own way out.
  const way = inTheWay(git, tip);
  const own = (file) => file.startsWith(`${shared.folder}/`);
  const ignored = way.filter((file) => own(file) && !changes.includes(file));
  if (ignored.length) return `${some(ignored)}, and Git ignores ${ignored.length === 1 ? 'it' : 'them'}; gojo artifacts take ${ignored.slice(0, 3).map(shellWord).join(' ')} brings the team's version and keeps a copy of yours, then run gojo artifacts publish`;
  const others = way.filter((file) => !own(file));
  if (others.length) {
    const folders = artifactsCloneAt(git.dir)?.folders || {};
    const publishable = others.every((file) => changes.includes(file) && folders[file.split('/')[0]]?.length);
    const them = others.length === 1 ? 'it' : 'them';
    return `${some(others)} in ${git.dir}; ${publishable ? `publish ${them} from ${others.length === 1 ? 'its' : 'their'} own workspace, or move ${them} aside` : `move ${them} aside`}, then run gojo sync`;
  }
  if (changes.length) return `unpublished local changes in ${[...new Set(changes.map((file) => (file.includes('/') ? `${file.split('/')[0]}/` : file)))].map(plain).join(', ')}; gojo artifacts publish brings them together`;
  if (head && !git.isAncestor(head, tip) && !git.isAncestor(head, publishedCommit(git, shared))) return 'the clone has commits that somebody made there by hand; gojo artifacts publish brings them together';
  return null;
}

const NOT_DOWNLOADED = 'the new files could not be downloaded; gojo sync tries again';

/**
 * Move the clone to what was fetched, only when nothing local is in the way:
 * { updated, rewritten } or { reason }. A file that is written between the check and the
 * move is not overwritten either (see moveTree), an ignored one included.
 */
function fastForward(git, shared) {
  const tip = git.commit(originRef(shared));
  const head = git.commit('HEAD');
  const rewritten = branchRewritten(git, shared);
  if (!tip || (tip === head && !rewritten)) return { updated: 0 };
  if (git.text(['symbolic-ref', '-q', 'HEAD']) !== `refs/heads/${shared.ref}`) return { reason: waitingText(git, shared) };
  // A commit of the old line of a rewritten branch is not a local one.
  if (head && !git.isAncestor(head, tip) && !git.isAncestor(head, publishedCommit(git, shared))) return { reason: waitingText(git, shared) };
  if (localChanges(git).length) return { reason: waitingText(git, shared) || `unpublished local changes, and ${shared.ref} was rewritten in the repository; gojo artifacts publish brings them together` };
  const locked = waitForGit(git.dir);
  if (locked) return { reason: locked };
  const settle = () => git.run(['update-ref', '-m', 'gojo: fast-forward', 'HEAD', tip, head || '0'.repeat(tip.length)]).status === 0;
  if (!moveTree(git, treeHere(git, head), treeHere(git, tip), settle)) return { reason: waitingText(git, shared) || NOT_DOWNLOADED };
  movedToTip(git, shared, tip);
  return { updated: Number(git.text(['rev-list', '--count', ...(head ? [`${head}..${tip}`] : [tip])])) || 0, rewritten };
}

export const rewrittenText = (shared) => `${shared.ref} was rewritten in the repository (force-pushed); files that were taken out of it are removed here too`;

/** Git removes a folder whose last file is gone; a link must not lead nowhere because of that. */
export function keepFolders(clone) {
  for (const name of Object.keys(artifactsCloneAt(clone)?.folders || {})) {
    if (organizationNameProblem(name, { reserved: [] })) continue;
    try { fs.mkdirSync(path.join(clone, name)); } catch { /* there already */ }
  }
}

/** A clone made for another branch of the same repository follows the profile, when nothing would be lost. */
function chooseBranch(git, shared) {
  const wanted = `refs/heads/${shared.ref}`;
  if (git.text(['symbolic-ref', '-q', 'HEAD']) === wanted) return;
  const head = git.commit('HEAD');
  const published = !head || git.text(['for-each-ref', '--contains', head, 'refs/remotes/origin']);
  if (localChanges(git).length || !published) throw new UserError(`the clone at ${shared.clone} is not on ${shared.ref} and has unpublished work; publish or copy it, then run gojo sync`);
  const target = git.commit(wanted) || git.commit(originRef(shared));
  if (!target && head) throw new UserError(`the clone at ${shared.clone} is not on ${shared.ref}, and that branch does not exist yet`);
  const settle = () => (!target || git.run(['update-ref', wanted, target]).status === 0) && git.run(['symbolic-ref', 'HEAD', wanted]).status === 0;
  const locked = waitForGit(git.dir);
  if (locked) throw new UserError(locked);
  if (target ? !moveTree(git, treeHere(git, head), treeHere(git, target), settle) : !settle()) throw new UserError(`could not switch the clone at ${shared.clone} to ${shared.ref}: a local file is in the way`);
}

/**
 * Make this machine match: clone, sparse folders, ownership file, link and
 * additionalDirectories. Called by gojo sync. Problems are warned about, never thrown.
 */
export async function syncOrganizationArtifacts(ws, domain, { agents = true } = {}) {
  try {
    const shared = organizationArtifacts(ws, domain);
    const record = readRecord(ws);
    if (!shared) {
      if (record.directory) allowDirectory(ws, null, record.directory);
      if (Object.keys(record).length) writeRecord(ws, {});
      return null;
    }
    let result;
    try {
      if (windows()) throw new UserError(WINDOWS_TEXT);
      if (shared.problem) throw new UserError(shared.problem);
      result = withCloneLock(shared.clone, () => prepareClone(ws, shared, domain));
    } catch (error) {
      localArtifacts(shared);
      if (windows()) note(WINDOWS_TEXT);
      else warn(`organization artifacts: ${error.message}`);
      return { linked: false, problem: error.message };
    }
    const link = { linked: result.linked, text: result.text };
    if (!link.linked) { localArtifacts(shared); warn(`organization artifacts: ${link.text}`); }
    const real = link.linked ? fs.realpathSync.native(shared.dir) : null;
    const directory = agents ? allowDirectory(ws, real, record.directory || null) : record.directory || null;
    writeRecord(ws, {
      ...(link.linked ? { link: path.relative(path.resolve(ws), shared.link).split(path.sep).join('/'), target: fs.readlinkSync(shared.link) } : {}),
      ...(directory ? { directory } : {}),
    });
    return { ...link, updated: result.updated };
  } catch (error) {
    warn(`organization artifacts: ${error.message}`);
    return { linked: false, problem: error.message };
  }
}

function prepareClone(ws, shared, domain) {
  const { folders, conflict } = machineFolders(ws, shared);
  const problem = cloneProblem(ws, shared);
  let updated = 0;
  if (problem && !/^not cloned/.test(problem)) throw new UserError(problem);
  const git = cloneGit(shared.clone, { prompt: true });
  if (problem) {
    note(`cloning the ${shared.organization} artifacts (only the folders used here)`);
    createClone(ws, shared);
  } else {
    finishInterrupted(git);
    // Without the network the folder still works; the next run brings it up to date.
    try {
      fetchClone(git, shared);
      assertDeclaredBranch(git, shared);
    } catch (error) { warn(`organization artifacts: ${error.message}`); }
    chooseBranch(git, shared);
    const result = fastForward(git, shared);
    updated = result.updated || 0;
    if (result.rewritten) note(`organization artifacts: ${rewrittenText(shared)}`);
    if (updated) note(`organization artifacts: ${count(updated, 'new commit')} from teammates`);
    const behind = result.reason && commitsBehind(git, shared);
    if (result.reason) note(`organization artifacts: ${behind ? `${count(behind, 'new commit')} from teammates, not here yet` : 'not up to date'}: ${result.reason}`);
  }
  const rev = latestKnown(git, shared);
  const claim = folderClaim(git, rev, shared.folder, workspaceKeys(ws));
  if (claim.state === 'invalid') {
    // An index nobody can read says nothing about who owns what: everything stays as it was.
    const link = linkState(ws, shared, domain);
    if (link.state !== 'link') return { linked: false, updated, text: claim.text };
    warn(`organization artifacts: ${claim.text}`);
    return { linked: true, updated, text: link.text };
  }
  // Wanting a folder is not owning it: one that another repository claimed belongs to no workspace here.
  for (const [folder, owners] of Object.entries(folders)) {
    if (folderClaim(git, rev, folder, workspaceKeys(owners[0])).state === 'other') delete folders[folder];
  }
  const present = sparseFolders(git);
  if (Object.keys(folders).some((name) => !present.includes(name))) setSparseFolders(git, [...present, ...Object.keys(folders)]);
  const left = clashText(git, 'HEAD', Object.keys(folders));
  if (left) warn(`organization artifacts: ${left}`);
  const before = artifactsCloneAt(shared.clone)?.folders || {};
  writeArtifactsOwners(shared.clone, folders);
  if (conflict) return { linked: false, updated, text: `the folder ${shared.folder} is already used by the workspace at ${conflict}; set another artifacts.folder in domain.json` };
  if (claim.state === 'other') return { linked: false, updated, text: claim.text };
  const last = before[shared.folder]?.[0];
  if (last && !samePlace(last, ws)) note(`${shared.folder}/ is used from ${last} too, another clone of this workspace; commands run in the folder now act on this one`);
  keepFolders(shared.clone);
  // A file (or a link, checked out as a file) with the folder's name is not ours to replace.
  if (!lstat(shared.dir)?.isDirectory()) return { linked: false, updated, text: `${shared.folder} in the artifacts repository is not a folder; choose another name with artifacts.folder in domain.json` };
  return { ...linkArtifacts(ws, shared, domain), updated };
}

/** The shared artifacts of a workspace when its clone is usable now, else null. No network. */
export function readyArtifacts(ws, domain = undefined) {
  const shared = clonedArtifacts(ws, domain);
  try { return shared && !cloneProblem(ws, shared) ? shared : null; } catch { return null; }
}

/** Fetch, and fast-forward when the clone has no local changes. For session start and autoupdate; never throws. */
export async function updateOrganizationArtifacts(ws) {
  try {
    const shared = readyArtifacts(ws);
    if (!shared) return null; // gojo sync makes the clone; a background job does not
    return withCloneLock(shared.clone, () => {
      const git = cloneGit(shared.clone);
      finishInterrupted(git);
      fetchClone(git, shared);
      const result = fastForward(git, shared);
      keepFolders(shared.clone);
      return { clone: shared.clone, updated: result.updated || 0, ...(result.rewritten ? { rewritten: true } : {}), ...(result.reason ? { reason: result.reason } : {}) };
    }, { wait: false }) || { clone: shared.clone, updated: 0, reason: 'another gojo is using the clone' };
  } catch (error) { return { updated: 0, reason: error.message }; }
}

/** How many commits teammates published that are not in the clone yet. No network. */
export function commitsBehind(git, shared) {
  if (!git.commit(originRef(shared))) return 0;
  const from = git.commit('HEAD');
  return Number(git.text(['rev-list', '--count', ...(from ? [`${from}..${originRef(shared)}`] : [originRef(shared)])])) || 0;
}

/** One line for gojo status and session start ("artifacts: 2 new commits from teammates ..."), or null. No network, no writes. */
export function artifactsStatusLine(ws, domain) {
  try {
    const raw = domain || softly(() => rawDomain(ws));
    const former = formerLinkText(ws, softly(() => organizationArtifacts(ws, raw)), raw);
    if (former) return `artifacts: ${former}`;
    const shared = readyArtifacts(ws, domain);
    if (!shared) return null;
    const git = cloneGit(shared.clone, { offline: true });
    const behind = commitsBehind(git, shared);
    if (!behind) return null;
    return `artifacts: ${count(behind, 'new commit')} from teammates, not here yet (${waitingText(git, shared) || 'gojo sync brings them in'})`;
  } catch { return null; }
}

// ── browsing another workspace's folder ─────────────────────────────────────

/** The clone, ready to change, or a UserError that says what to do. */
export function requireArtifacts(ws, domain) {
  const shared = softly(() => organizationArtifacts(ws, domain));
  if (!shared) {
    throw new UserError(domain?.artifacts?.repo
      ? `this workspace has its own artifacts repository (artifacts.repo): commit and push from ${domain.artifacts.path}/`
      : "this workspace's environment declares no artifacts repository for its organization, so artifacts stay on this machine");
  }
  if (windows()) throw new UserError(WINDOWS_TEXT);
  const problem = shared.problem || cloneProblem(ws, shared);
  if (problem) throw new UserError(`organization artifacts: ${problem}`);
  return shared;
}

export function browseArtifacts(ws, domain, folder, { remove = false } = {}) {
  const wrong = organizationNameProblem(folder, { reserved: [] });
  if (wrong) throw new UserError(`the folder ${wrong}`);
  const shared = requireArtifacts(ws, domain);
  return withCloneLock(shared.clone, () => {
    const git = cloneGit(shared.clone, { prompt: true });
    finishInterrupted(git);
    keepFolders(shared.clone);
    const present = sparseFolders(git);
    const dir = path.join(shared.clone, folder);
    if (remove) {
      const owner = artifactsCloneAt(shared.clone)?.folders[folder]?.[0];
      if (folder === shared.folder || owner) throw new UserError(`${folder}/ is the folder of ${folder === shared.folder ? 'this workspace' : `the workspace at ${owner}`}; it stays`);
      if (!present.includes(folder)) return { folder, dir, state: 'not-browsed' };
      // Ignored files count: removing the folder would delete them too.
      const changes = localChanges(git, { folder, ignored: true });
      if (changes.length) throw new UserError(`${folder}/ has ${count(changes.length, 'local file')} that ${changes.length === 1 ? 'is' : 'are'} not in the repository (${changes.slice(0, 3).map(plain).join(', ')}); move them away first`);
      setSparseFolders(git, present.filter((name) => name !== folder));
      try { fs.rmdirSync(dir); } catch { /* gone already */ }
      return { folder, dir, state: 'removed' };
    }
    if (present.includes(folder) && lstat(dir)?.isDirectory()) return { folder, dir, state: 'present' };
    fetchClone(git, shared);
    const folders = topFolders(git, latestKnown(git, shared));
    if (!folders.includes(folder)) throw new UserError(`the ${shared.organization} artifacts have no folder ${folder}${folders.length ? ` (${folders.slice(0, 20).map(plain).join(', ')}${folders.length > 20 ? ', ...' : ''})` : ''}`);
    setSparseFolders(git, [...present, folder]);
    const { reason } = fastForward(git, shared);
    return { folder, dir, state: lstat(dir)?.isDirectory() ? 'added' : 'waiting', reason };
  });
}

// ── reporting ───────────────────────────────────────────────────────────────

/** What gojo artifacts status and gojo doctor say about the shared clone. No network, no writes. */
export function describeArtifacts(ws, domain) {
  const shared = softly(() => organizationArtifacts(ws, domain));
  if (!shared) return null;
  const problem = (windows() && WINDOWS_TEXT) || shared.problem || cloneProblem(ws, shared);
  if (problem) return { shared, problem };
  const git = cloneGit(shared.clone, { offline: true });
  const owners = artifactsCloneAt(shared.clone)?.folders || {};
  const present = sparseFolders(git);
  const all = localChanges(git);
  const users = Object.hasOwn(owners, shared.folder) ? owners[shared.folder] : [];
  const keys = workspaceKeys(ws);
  return {
    shared, problem: null, interrupted: interruptedText(shared.clone), present, users, hasOrigin: keys.length > 0,
    link: linkState(ws, shared, domain),
    claim: folderClaim(git, latestKnown(git, shared), shared.folder, keys),
    onBranch: git.text(['symbolic-ref', '-q', 'HEAD']) === `refs/heads/${shared.ref}`,
    changes: all.filter((file) => file.startsWith(`${shared.folder}/`)),
    stranded: all.filter((file) => file.includes('/') && file.split('/')[0] !== shared.folder && !Object.hasOwn(owners, file.split('/')[0])),
    behind: commitsBehind(git, shared),
    waiting: waitingText(git, shared),
    left: clashText(git, 'HEAD', [shared.folder]),
    browsed: present.filter((name) => !Object.hasOwn(owners, name) && name !== shared.folder),
  };
}

/** Environments of this workspace's organization that would put another repository (or branch) at the same place. */
export function conflictingEnvironments(ws, shared) {
  const roots = [workspaceProfilesRoot(ws), path.dirname(homeProfileDir('any'))];
  const found = [];
  for (const root of roots) {
    let names = [];
    try { names = fs.readdirSync(root).sort(); } catch { continue; }
    for (const name of names) {
      const dir = path.join(root, name);
      if (!fs.existsSync(path.join(dir, 'gojo.json'))) continue;
      let other;
      try { other = softly(() => profileOrganization(dir)); } catch { continue; }
      if (!other.name || !other.artifacts || organizationArtifactsDir(other.name) !== shared.clone) continue;
      const same = sameRepository(other.artifacts.repo, ws, shared.repo, ws) && other.artifacts.ref === shared.ref;
      if (!same) found.push(`${name} (${maskGitUrl(other.artifacts.repo)}, ${plain(other.artifacts.ref)})`);
    }
  }
  return found;
}

/** Doctor's rows for organization artifacts: [{ level: 'ok' | 'warn' | 'fail', text }], or null when the workspace does not use them. */
export function artifactsDoctorRows(ws, domain) {
  const facts = describeArtifacts(ws, domain);
  if (!facts) {
    const former = formerLinkText(ws, null, domain);
    return former && [{ level: 'fail', text: `artifacts: ${former}` }];
  }
  const { shared } = facts;
  const rows = [];
  const add = (level, text) => rows.push({ level, text: `artifacts: ${text}` });
  const others = shared.organization ? conflictingEnvironments(ws, shared) : [];
  if (others.length) add('fail', `environments of ${shared.organization} declare different artifacts repositories: this one uses ${maskGitUrl(shared.repo)} (${shared.ref}), but ${others.join('; ')}. One organization has one; make them agree`);
  if (windows()) { add('warn', WINDOWS_TEXT); return rows; }
  if (facts.problem) { add('fail', facts.problem); return rows; }
  if (facts.interrupted) add('fail', facts.interrupted);
  if (facts.claim.state === 'other' || facts.claim.state === 'invalid') add('fail', facts.claim.text);
  if (facts.link.state === 'link') add('ok', facts.link.text);
  else add(['absent', 'empty', 'former'].includes(facts.link.state) ? 'fail' : 'warn', facts.link.text); // the rest is the user's to move
  if (!facts.onBranch) add('fail', `the clone at ${shared.clone} is not on ${shared.ref}; run gojo sync`);
  if (!facts.present.includes(shared.folder)) add('fail', `${shared.folder}/ is not checked out in ${shared.clone}; run gojo sync`);
  if (!facts.users.length) add('warn', `gojo does not know yet that ${shared.folder}/ belongs to this workspace, so commands run inside it find no workspace; run gojo sync`);
  else if (!facts.users.some((user) => samePlace(user, ws))) add('warn', `${shared.folder}/ is used by the workspace at ${facts.users[0]}; gojo sync here adds this one when both are clones of one repository`);
  if (!facts.hasOrigin) add('warn', 'this workspace has no origin, so it cannot claim its folder and gojo artifacts publish refuses; add the remote of the workspace repository');
  if (facts.changes.length && !facts.interrupted) add('warn', `${count(facts.changes.length, 'unpublished file')} in ${shared.folder}/; gojo artifacts publish shares them`);
  if (facts.stranded.length && !facts.interrupted) add('warn', `${count(facts.stranded.length, 'file')} in the clone at ${shared.clone} cannot be published, because no workspace on this machine has the folder. Move what you still need:${listed(facts.stranded)}`);
  if (facts.left) add('warn', facts.left);
  if (facts.behind && !facts.interrupted) add(facts.waiting ? 'warn' : 'ok', `${count(facts.behind, 'new commit')} from teammates, not here yet: ${facts.waiting || 'gojo sync brings them in'}`);
  return rows;
}

