// Changing the files of the shared artifacts clone: from one tree to another, and
// which folders are checked out.
//
// Two things must never happen here. A local file is not overwritten: in a sparse
// checkout Git (merge, read-tree, checkout and reset alike, seen in 2.98) writes a
// new file over an untracked one without a word. And a file that arrived only in
// part is not taken for an edit, because the next publish would send it to
// everyone. So gojo makes new files itself, complete or not at all, and keeps a
// record in .git while Git changes the rest. When something is interrupted, the
// next run that holds the lock puts back what was there (finishInterrupted).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';
import { sleep, softly, warn } from './cli/output.mjs';
import { pidAlive, writeJson } from './core/files.mjs';
import { assertNoSymlinkBelow } from './core/paths.mjs';
import { cloneLock, listed, plain, sparseFolders, treeHere, withTemporaryIndex } from './org-artifacts-clone.mjs';
import { FETCH_TIMEOUT_MS } from './repo-update.mjs';

const BATCH_BYTES = 64 * 1024 * 1024;
const LOCK_GRACE_MS = 3000;
const NONE = '0'.repeat(40);
const GITLINK = '160000';
const same = (a, b) => a?.oid === b?.oid && a?.mode === b?.mode;
const executable = (mode) => mode === '100755';
const lstat = (file) => { try { return fs.lstatSync(file); } catch { return null; } };

// ── the record of a change that is under way ────────────────────────────────

const recordFile = (clone) => path.join(clone, '.git', 'gojo-moving.json');

function readRecord(clone) {
  let text;
  try { text = fs.readFileSync(recordFile(clone), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new UserError(`${recordFile(clone)} cannot be read (${error.code})`);
  }
  try { return JSON.parse(text); } catch {
    throw new UserError(`${recordFile(clone)} is damaged. It says which files an interrupted update may have left incomplete: compare the files in ${clone} with the repository (git status there), then delete it`);
  }
}

/** Written completely, and to the disk, before anything changes. */
function writeRecord(git, record) {
  if (fs.existsSync(recordFile(git.dir))) throw new UserError(`an earlier change of ${git.dir} is not finished; run gojo sync`);
  try { writeJson(recordFile(git.dir), { schemaVersion: 1, head: git.commit('HEAD'), ...record }, false); } catch (error) {
    throw new UserError(`could not write in ${path.join(git.dir, '.git')} (${error.code || error.message})`);
  }
}

const clearRecord = (git) => fs.rmSync(recordFile(git.dir), { force: true });

/** The lock files of Git that are there now. Gojo never deletes one: it cannot tell a Git that died from one that runs. */
const gitLocks = (clone) => ['index.lock', path.join('info', 'sparse-checkout.lock')].map((name) => path.join(clone, '.git', name)).filter((file) => lstat(file));

function lockText(clone) {
  const locks = gitLocks(clone);
  if (!locks.length) return null;
  return `Git still runs in the artifacts clone, or was killed there: ${locks.join(' and ')} ${locks.length === 1 ? 'exists' : 'exist'}. If no Git command runs there, delete ${locks.length === 1 ? 'it' : 'them'}, then run gojo sync`;
}

/** Why Git cannot change the clone now, or null. An editor that asks for the status holds a lock for a moment only. */
export function waitForGit(clone, ms = LOCK_GRACE_MS) {
  for (const end = Date.now() + ms; gitLocks(clone).length && Date.now() < end;) sleep(50);
  return lockText(clone);
}

/** For status and doctor: what an interrupted change left behind, or null. Quiet while a gojo is at work. */
export function interruptedText(clone) {
  let owner = null;
  try { owner = JSON.parse(fs.readFileSync(path.join(cloneLock(clone), 'owner'), 'utf8')); } catch { /* not locked */ }
  if (owner && pidAlive(owner.pid)) return null;
  if (gitLocks(clone).length) return lockText(clone);
  return lstat(recordFile(clone)) ? 'an update of the artifacts clone was interrupted; run gojo sync, which puts it right' : null;
}

// ── reading and writing single files ────────────────────────────────────────

/**
 * Each entry ({ path, oid }) with its content, in as few Git processes as fit in
 * memory: as it belongs on disk (line endings, filters), or `raw` as it is stored.
 */
export function* contentsOf(git, entries, { raw = false } = {}) {
  const filters = raw ? [] : ['--filters'];
  const large = { encoding: 'buffer', maxBuffer: Infinity, timeout: FETCH_TIMEOUT_MS }; // one file may be larger than a batch
  const failed = 'could not read files of the artifacts repository';
  if (!entries.length) return;
  const sizes = git.must(['cat-file', '--batch-check=%(objectsize)'], failed, { input: entries.map(({ oid }) => `${oid}\n`).join(''), timeout: FETCH_TIMEOUT_MS }).trim().split('\n').map(Number);
  for (let start = 0; start < entries.length;) {
    let [end, bytes] = [start, 0];
    while (end < entries.length && (end === start || bytes + sizes[end] <= BATCH_BYTES)) bytes += sizes[end++];
    const batch = entries.slice(start, end);
    start = end;
    if (batch.some(({ path: file }) => file.includes('\n'))) { // such a name does not fit in the list for --batch
      for (const entry of batch) yield [entry, git.must(['cat-file', ...(raw ? ['blob'] : ['--filters', `--path=${entry.path}`]), entry.oid], failed, large)];
      continue;
    }
    const out = git.must(['cat-file', '--batch', ...filters], failed, { input: batch.map(({ oid, path: file }) => (raw ? `${oid}\n` : `${oid} ${file}\n`)).join(''), ...large });
    let offset = 0;
    for (const entry of batch) {
      const line = out.indexOf(10, offset);
      const size = Number(/ blob (\d+)$/.exec(out.toString('latin1', offset, line))?.[1] ?? NaN);
      if (!Number.isInteger(size)) throw new UserError(`could not read ${plain(entry.path)} from the artifacts repository`);
      offset = line + 1 + size + 1;
      yield [entry, out.subarray(line + 1, line + 1 + size)];
    }
  }
}

/** What is at a path of the clone: null (nothing), { content, executable }, or { other: true } (a folder, a link, something behind a link). */
function onDisk(git, file) {
  const full = path.join(git.dir, file);
  try { softly(() => assertNoSymlinkBelow(git.dir, path.dirname(full), 'the artifacts folder')); } catch { return { other: true }; }
  const stat = lstat(full);
  if (!stat) return null;
  if (!stat.isFile()) return { other: true };
  try { return { content: fs.readFileSync(full), executable: Boolean(stat.mode & 0o100) }; } catch { return { other: true }; }
}

const startsWith = (whole, part) => part.length < whole.length && whole.subarray(0, part.length).equals(part);

const TEMPORARY = /^(gojo-(new|index|merge)-|\.gojo-moving)/;

/** The content in a file of its own in .git; `use` moves or links it to its place. */
function withContent(git, { mode }, content, use) {
  const tmp = path.join(git.dir, '.git', `gojo-new-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: executable(mode) ? 0o777 : 0o666 });
    return use(tmp);
  } finally { fs.rmSync(tmp, { force: true }); }
}

const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK']);
const IN_THE_WAY = new Set(['EEXIST', 'ENOTDIR', 'EISDIR']);

/** Make a new file. It has its name only once it is complete, and the name must be free: false when something is there. */
function createFile(git, entry, content) {
  const full = path.join(git.dir, entry.path);
  try { softly(() => assertNoSymlinkBelow(git.dir, path.dirname(full), 'the artifacts folder')); } catch { return false; } // a local link must not lead the new file elsewhere
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    return withContent(git, entry, content, (tmp) => {
      try { fs.linkSync(tmp, full); } catch (error) {
        if (!NO_HARD_LINKS.has(error.code)) throw error;
        // A file system without hard links: just as exclusive, and the record covers a file that is cut off.
        fs.writeFileSync(full, content, { flag: 'wx', mode: executable(entry.mode) ? 0o777 : 0o666 });
      }
      return true;
    });
  } catch (error) {
    if (IN_THE_WAY.has(error.code)) return false;
    throw new UserError(`could not write ${plain(entry.path)} (${error.code || error.message})`);
  }
}

/** Remove a file and the folders that are empty then, but not the workspace's folder itself. */
function removeFile(git, file) {
  fs.unlinkSync(path.join(git.dir, file));
  for (let dir = path.posix.dirname(file); dir.includes('/'); dir = path.posix.dirname(dir)) {
    try { fs.rmdirSync(path.join(git.dir, dir)); } catch { return; }
  }
}

// ── trees and the index ─────────────────────────────────────────────────────

/** The files of the index: path -> { mode, oid }. */
const indexEntries = (git) => new Map(git.must(['ls-files', '-s', '-z'], 'could not read the artifacts index').split('\0')
  .map((line) => /^(\d+) ([0-9a-f]+) \d\t([^]+)$/.exec(line)).filter(Boolean).map(([, mode, oid, file]) => [file, { mode, oid }]));

/** The files that HEAD has here (in some folders): path -> { mode, oid }. */
const headEntries = (git, folders = []) => new Map((git.commit('HEAD') ? git.must(['ls-tree', '-r', '-z', '--full-tree', treeHere(git, 'HEAD'), ...(folders.length ? ['--', ...folders] : [])], 'could not read the artifacts') : '').split('\0')
  .map((line) => /^(\d+) \w+ ([0-9a-f]+)\t([^]+)$/.exec(line)).filter(Boolean).map(([, mode, oid, file]) => [file, { mode, oid }]));

/** Set index entries: [path, { mode, oid } or null for none]. Removals go first: a file may have become a folder. */
function setIndex(git, entries, index = null) {
  const lines = [...entries.filter(([, entry]) => !entry), ...entries.filter(([, entry]) => entry)].map(([file, entry]) => `${entry ? `${entry.mode} ${entry.oid}` : `0 ${NONE}`}\t${file}\0`);
  if (lines.length) git.must(['update-index', '-z', '--index-info'], 'could not update the artifacts index', { input: lines.join(''), index });
}

const refresh = (git) => git.run(['update-index', '-q', '--refresh']);

/** What differs between two trees in the files checked out here: [{ path, before, after }], null where there is no file. */
function changedFiles(git, from, to) {
  const folders = new Set(sparseFolders(git));
  const tokens = git.must(['diff-tree', '-r', '-z', '--no-renames', from, to], 'could not compare the artifacts').split('\0');
  const changed = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [mode, newMode, oid, newOid, status] = tokens[i].split(' ');
    const file = tokens[i + 1];
    if (file.includes('/') && !folders.has(file.split('/')[0])) continue;
    changed.push({ path: file, before: status === 'A' ? null : { mode: mode.slice(1), oid }, after: status === 'D' ? null : { mode: newMode, oid: newOid } });
  }
  return changed;
}

const withParents = (file) => { const all = []; for (let p = file.toLowerCase(); p !== '.'; p = path.posix.dirname(p)) all.push(p); return all; };

/**
 * The removed files that take the place of an added one: Report.html where
 * report.html comes (one file on macOS and Windows), x where x/y comes, x/y where x comes.
 */
function placeTakers(removed, added) {
  const names = new Set(added.map((file) => file.toLowerCase()));
  const parents = new Set(added.flatMap(withParents));
  return removed.filter((file) => parents.has(file.toLowerCase()) || withParents(file).some((p) => names.has(p)));
}

// ── moving from one tree to another ─────────────────────────────────────────

/**
 * Move the working files and the index from tree `from` to tree `to`; local
 * changes elsewhere stay. `settle` then moves the branch, as the last step of the
 * same change (it returns whether it could). False, with everything as it was,
 * when a local file is in the way.
 */
export function moveTree(git, from, to, settle = () => true) {
  if (from === to) return settle();
  refresh(git);
  if (git.run(['read-tree', '-m', '-u', '-n', from, to]).status !== 0) return false;
  const changed = changedFiles(git, from, to);
  const known = indexEntries(git);
  const added = changed.filter(({ path: file, before, after }) => !before && after.mode !== GITLINK && !known.has(file));
  // One request for all missing contents (a diff asks for them together, single reads do not), before anything changes.
  const wanted = changed.filter(({ after }) => after).map(({ path: file }) => file.split('/')[0]);
  if (wanted.length && git.run(['diff-tree', '-r', '--numstat', '--no-renames', from, to, '--', ...new Set(wanted)], { timeout: FETCH_TIMEOUT_MS }).status !== 0) return false;

  // Files that go away where new ones come: remove them first, or the new file would not fit (or be removed with the old one).
  const first = placeTakers(changed.filter(({ after }) => !after).map(({ path: file }) => file), added.map(({ path: file }) => file));
  const between = !first.length ? from : withTemporaryIndex(git, (index) => {
    git.must(['read-tree', from], 'could not read the artifacts', { index });
    setIndex(git, first.map((file) => [file, null]), index);
    return git.must(['write-tree', '--missing-ok'], 'could not write the artifacts tree', { index }).trim();
  });

  // The files this move may touch: not those that are as they will be already, and not a new one whose place somebody took before.
  const leaving = new Set(first.flatMap(withParents));
  const mine = changed.filter(({ path: file, before, after }) => ![before?.mode, after?.mode].includes(GITLINK) && !same(known.get(file), after || undefined)
    && (before || leaving.has(file.toLowerCase()) || !lstat(path.join(git.dir, file))));
  writeRecord(git, { kind: 'move', files: mine });
  let problem = null;
  try {
    if (switchTo(git, { from, between, to, added }) && settle()) {
      clearRecord(git);
      return true;
    }
  } catch (error) { problem = error; }
  putBack(git, mine); // when this fails too, the record stays for the next run
  clearRecord(git);
  if (problem) throw problem;
  return false;
}

function switchTo(git, { from, between, to, added }) {
  if (between !== from && git.run(['read-tree', '-m', '-u', from, between]).status !== 0) return false;
  for (const [entry, content] of contentsOf(git, added.map(({ path: file, after }) => ({ path: file, ...after })))) {
    if (!createFile(git, entry, content) && !onDisk(git, entry.path)?.content?.equals(content)) return false;
  }
  if (added.length) {
    setIndex(git, added.map(({ path: file, after }) => [file, after]));
    refresh(git);
  }
  return git.run(['read-tree', '-m', '-u', between, to]).status === 0;
}

/**
 * Put files that a move changed, or was about to change, back to what they were.
 * What gojo and Git may have left: the new version, the first part of it, or
 * nothing. Any other content is somebody's work and stays. Returns the names of
 * those files; for the index they are changes of the version before.
 */
function putBack(git, files) {
  const kept = [];
  const at = (entries, side) => entries.filter((entry) => entry[side]).map((entry) => ({ path: entry.path, ...entry[side], entry }));
  // Contents that never arrived here cannot have been written either.
  const here = (blobs) => {
    if (!blobs.length) return [];
    const lines = git.must(['cat-file', '--batch-check=%(objecttype)'], 'could not read the artifacts', { input: blobs.map(({ oid }) => `${oid}\n`).join(''), offline: true }).split('\n');
    return blobs.filter((_, i) => lines[i] === 'blob');
  };
  /** The files that hold the new version or its first part. */
  const ours = (entries) => {
    const found = new Set();
    for (const [{ path: file, entry }, content] of contentsOf(git, here(at(entries, 'after')))) {
      const now = onDisk(git, file);
      if (now?.content && (now.content.equals(content) || startsWith(content, now.content))) found.add(entry);
    }
    return found;
  };

  // New files first: one may have the place of a file that must come back.
  const added = files.filter(({ before }) => !before);
  const placed = ours(added);
  for (const entry of added) {
    if (placed.has(entry)) removeFile(git, entry.path);
    else if (onDisk(git, entry.path)) kept.push(entry.path);
  }
  const changed = new Set(files.filter(({ before }) => before));
  for (const [{ path: file, mode, entry }, content] of contentsOf(git, at([...changed], 'before'))) {
    const now = onDisk(git, file);
    if (now?.content?.equals(content) && now.executable === executable(mode)) changed.delete(entry);
  }
  const rewrite = ours([...changed]);
  for (const entry of changed) {
    if (rewrite.has(entry)) continue;
    if (onDisk(git, entry.path)) kept.push(entry.path); else rewrite.add(entry);
  }
  for (const [entry, content] of contentsOf(git, at([...rewrite], 'before'))) {
    if (!onDisk(git, entry.path)) { if (!createFile(git, entry, content)) kept.push(entry.path); continue; }
    try { withContent(git, entry, content, (tmp) => fs.renameSync(tmp, path.join(git.dir, entry.path))); } catch (error) {
      throw new UserError(`could not write ${plain(entry.path)} (${error.code || error.message})`);
    }
  }
  const known = indexEntries(git);
  setIndex(git, files.filter(({ path: file, before, after }) => !same(known.get(file), before || undefined) && same(known.get(file), after || undefined)).map(({ path: file, before }) => [file, before]));
  refresh(git);
  return kept;
}

/**
 * Write these versions ({ path, mode, oid }) over what is there, in the index too.
 * What was there is kept in `keepIn`. Nothing needs a record: each file is complete
 * at any moment, and one that is the team's already is no change for a publish.
 */
export function replaceFiles(git, entries, keepIn) {
  // Git leaves names out of an index that lead elsewhere (.git in any spelling, ..). Nothing else checks them here.
  const valid = withTemporaryIndex(git, (index) => {
    setIndex(git, entries.map(({ path: file, mode, oid }) => [file, { mode, oid }]), index);
    return new Set(git.must(['ls-files', '-z'], 'could not read the artifacts index', { index }).split('\0'));
  });
  const odd = entries.filter(({ path: file }) => !valid.has(file));
  if (odd.length) throw new UserError(`nothing was changed: Git does not allow these names:${listed(odd.map(({ path: file }) => file))}`);
  const blocked = entries.filter(({ path: file }) => onDisk(git, file)?.other);
  if (blocked.length) throw new UserError(`nothing was changed: a folder or a link is in the way; move it aside first:${listed(blocked.map(({ path: file }) => file))}`);
  const done = [];
  for (const [entry, content] of contentsOf(git, entries)) {
    const now = onDisk(git, entry.path);
    const full = path.join(git.dir, entry.path);
    let kept = null;
    if (!now) {
      if (!createFile(git, entry, content)) throw new UserError(`could not write ${plain(entry.path)}: something is in the way`);
    } else if (!now.content?.equals(content)) {
      kept = path.join(keepIn, entry.path);
      try {
        fs.mkdirSync(path.dirname(kept), { recursive: true });
        fs.copyFileSync(full, kept, fs.constants.COPYFILE_EXCL);
        withContent(git, entry, content, (tmp) => fs.renameSync(tmp, full));
      } catch (error) { throw new UserError(`could not replace ${plain(entry.path)} (${error.code || error.message})`); }
    }
    done.push({ path: entry.path, kept });
  }
  setIndex(git, entries.map(({ path: file, mode, oid }) => [file, { mode, oid }]));
  refresh(git);
  return done;
}

// ── which folders are checked out ───────────────────────────────────────────

/** Check out exactly these folders (and the top-level files). Throws, with the folders as they were, when that fails. */
export function setSparseFolders(git, folders) {
  const present = sparseFolders(git);
  const wanted = [...new Set(folders)].sort();
  const added = wanted.filter((name) => !present.includes(name));
  const removed = present.filter((name) => !wanted.includes(name));
  if (!added.length && !removed.length) return;
  const existing = added.length ? [...headEntries(git, added).keys()].filter((file) => lstat(path.join(git.dir, file))) : [];
  const record = { kind: 'folders', added, removed, existing };
  writeRecord(git, record);
  try { git.must(['sparse-checkout', 'set', ...wanted], 'could not choose the folders to check out'); } catch (error) {
    putFoldersBack(git, record);
    clearRecord(git);
    throw error;
  }
  clearRecord(git);
}

/**
 * Git writes the choice of folders last: a new folder that is not in it may hold
 * files that are cut off. Take those out, and let Git remove the complete ones.
 * Taking folders out needs no contents, so that is finished instead.
 */
function putFoldersBack(git, { added, removed, existing }) {
  const present = sparseFolders(git);
  const unfinished = added.filter((name) => !present.includes(name));
  const kept = [];
  if (unfinished.length && git.commit('HEAD')) {
    refresh(git);
    const entries = headEntries(git, unfinished);
    const differ = git.must(['diff-index', '-z', '--name-only', treeHere(git, 'HEAD'), '--', ...unfinished], 'could not compare the artifacts').split('\0')
      .filter((file) => entries.has(file) && entries.get(file).mode !== GITLINK && !existing.includes(file) && onDisk(git, file)?.content);
    for (const [{ path: file }, content] of contentsOf(git, differ.map((file) => ({ path: file, ...entries.get(file) })))) {
      if (startsWith(content, onDisk(git, file).content)) removeFile(git, file); else kept.push(file);
    }
    setIndex(git, differ.filter((file) => !kept.includes(file)).map((file) => [file, entries.get(file)]));
  }
  const leaving = removed.filter((name) => present.includes(name));
  if (unfinished.length || leaving.length) {
    git.must(['sparse-checkout', ...(leaving.length ? ['set', ...present.filter((name) => !leaving.includes(name))] : ['reapply'])], 'could not choose the folders to check out');
    for (const name of [...unfinished, ...leaving]) { try { fs.rmdirSync(path.join(git.dir, name)); } catch { /* gone, or it holds local files */ } }
  }
  return kept;
}

// ── after an interruption ───────────────────────────────────────────────────

/**
 * Called first by everything that changes or publishes the clone, with its lock
 * held: undo what a run that was killed, or could not write, left half done.
 * Throws a UserError when that is not possible now; nothing may be published then.
 */
export function finishInterrupted(git) {
  const own = path.join(git.dir, '.git');
  for (const name of fs.readdirSync(own)) if (TEMPORARY.test(name)) fs.rmSync(path.join(own, name), { recursive: true, force: true });
  const record = readRecord(git.dir);
  if (!record) return;
  const locked = waitForGit(git.dir);
  if (locked) throw new UserError(`an update of the artifacts clone was interrupted. ${locked}`);
  let kept;
  try {
    if (record.kind === 'folders') kept = putFoldersBack(git, record);
    else {
      let { files } = record;
      if (git.commit('HEAD') !== record.head) { // the branch had moved already (or somebody moved it since): the files belong to that commit
        const head = headEntries(git);
        files = files.map((entry) => ({ ...entry, before: head.get(entry.path) || null })).filter(({ before }) => before?.mode !== GITLINK);
      }
      kept = putBack(git, files);
    }
  } catch (error) { throw new UserError(`an update of the artifacts clone was interrupted and cannot be put right now: ${error.message}. The next gojo sync tries again`); }
  clearRecord(git);
  if (kept.length) warn(`an update of the artifacts clone was interrupted. Gojo put it right, but left what is changed here; check ${kept.length === 1 ? 'this file' : 'these files'}:${listed(kept)}`);
}
