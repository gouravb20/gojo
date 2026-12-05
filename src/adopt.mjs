// Adopting a non-empty local folder as a Git clone (artifacts, wiki, tasks).
// Local files are copied into a sibling clone, verified entry by entry against
// an exact local -> clone mapping, and the two directories are swapped by
// rename. The original folder is KEPT (renamed) and never deleted here.
// fs only; Git and messaging stay in gojo.mjs. Walking and verification use
// lstat semantics only: symlinks are recreated, never followed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';

const IGNORED = new Set(['.DS_Store']);

export const hasGitEntry = (dir) => fs.existsSync(path.join(dir, '.git'));
const entriesOf = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => !IGNORED.has(entry.name));
const lstatOrNull = (file) => { try { return fs.lstatSync(file); } catch { return null; } };

/** Case-fold + NFC key: two names with the same key can be one file on macOS/Windows. */
export const nameKey = (name) => name.normalize('NFC').toLowerCase();

/** A real (not symlinked), non-empty directory (ignoring .DS_Store) that is not a Git checkout yet. */
export function isAdoptableFolder(dir) {
  const stat = lstatOrNull(dir);
  if (!stat || !stat.isDirectory()) return false;
  try { return !hasGitEntry(dir) && entriesOf(dir).length > 0; } catch { return false; }
}

/** A symlink that points at a non-empty folder that is not a Git checkout (adopting would relocate the user's data). */
export function isSymlinkedFolder(dir) {
  const stat = lstatOrNull(dir);
  if (!stat?.isSymbolicLink()) return false;
  try { return isAdoptableFolder(fs.realpathSync(dir)); } catch { return false; }
}

/** Walk by lstat. Returns the entry counts and anything that blocks adoption. */
export function scanLocalFolder(dir) {
  const result = { files: 0, symlinks: 0, directories: 0, blockers: [] };
  const walk = (current, rel) => {
    for (const entry of entriesOf(current)) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name === '.git') { result.blockers.push(`${childRel} is a nested Git repository`); continue; }
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) result.symlinks += 1;
      else if (entry.isDirectory()) { result.directories += 1; walk(full, childRel); }
      else if (entry.isFile()) result.files += 1;
      else result.blockers.push(`${childRel} is not a regular file, directory or symlink`);
    }
  };
  walk(dir, '');
  return result;
}

export const countLocalFiles = (dir) => { const s = scanLocalFolder(dir); return s.files + s.symlinks; };

/** Refuse (before any write) when the folder holds something a copy would corrupt. */
export function preflightLocalFolder(dir, folder) {
  const scan = scanLocalFolder(dir);
  if (scan.blockers.length) {
    throw new UserError(
      `cannot adopt ${folder}/: ${scan.blockers.slice(0, 3).join('; ')}. Nothing was changed. ` +
      `Move ${folder}/ aside (or remove the nested repository), run gojo sync, then copy the files back`,
    );
  }
  return scan;
}

const random = () => crypto.randomBytes(4).toString('hex');

/** A sibling path on the same filesystem, so later renames are atomic. */
export const siblingPath = (dest, kind) => path.join(path.dirname(dest), `.${path.basename(dest)}.gojo-${kind}-${random()}`);

/** Adoption leftovers next to `dest`: `.<name>.gojo-adopt-*` (unfinished) and `.<name>.gojo-prev-*` (original kept). */
export function adoptionLeftovers(dest) {
  const pattern = new RegExp(`^\\.${path.basename(dest).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.gojo-(adopt|prev)-[0-9a-f]+$`);
  let names;
  try { names = fs.readdirSync(path.dirname(dest)); } catch { return []; }
  return names.map((name) => ({ name, match: pattern.exec(name) })).filter((item) => item.match)
    .map((item) => ({ kind: item.match[1], path: path.join(path.dirname(dest), item.name) }));
}

function hashFile(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(1 << 16);
    for (let n = fs.readSync(fd, buffer, 0, buffer.length, null); n > 0; n = fs.readSync(fd, buffer, 0, buffer.length, null)) {
      hash.update(buffer.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

/** Directory listing keyed by case-fold + NFC; values are the actual names. */
function listing(dir) {
  const map = new Map();
  for (const name of fs.readdirSync(dir)) {
    const key = nameKey(name);
    map.set(key, [...(map.get(key) || []), name]);
  }
  return map;
}

/**
 * Copy every local entry into `clone` without overwriting anything, then verify.
 * Per entry: absent in the clone -> copy; identical file -> nothing to do;
 * different content, a type clash or a case/normalization variant of an existing
 * name -> `<name>.local` (then `.local-2`, ...), chosen so it never collides with
 * a clone entry or a local sibling that is not copied yet.
 * Returns { copied, kept, identical, collisions, mapping }, where `mapping` is the
 * exact list of { kind, from, to } pairs that was verified.
 */
export function copyLocalInto(source, clone) {
  const result = { copied: 0, kept: 0, identical: 0, collisions: [], mapping: [] };

  const record = (kind, from, to, kept) => {
    result.mapping.push({ kind, from, to });
    if (kind !== 'dir') { result.copied += 1; if (kept) result.kept += 1; }
  };

  const copyFile = (from, to, kept) => {
    const stat = fs.lstatSync(from);
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(to, stat.mode & 0o7777);
    fs.utimesSync(to, stat.atime, stat.mtime);
    record('file', from, to, kept);
  };

  // Copy a local subtree into a path that does not exist yet (nothing to clash with).
  const copyTree = (from, to, kept) => {
    fs.mkdirSync(to);
    record('dir', from, to, kept);
    for (const entry of entriesOf(from)) {
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dst); record('symlink', src, dst, kept); }
      else if (entry.isDirectory()) copyTree(src, dst, kept);
      else copyFile(src, dst, kept);
    }
  };

  const merge = (localDir, cloneDir, prefix) => {
    const names = listing(cloneDir);
    const entries = entriesOf(localDir);
    const reserved = new Set(entries.map((entry) => nameKey(entry.name)));
    const claim = (name) => { const key = nameKey(name); names.set(key, [...(names.get(key) || []), name]); };
    const free = (name) => {
      for (let n = 1; ; n += 1) {
        const candidate = `${name}.local${n === 1 ? '' : `-${n}`}`;
        const key = nameKey(candidate);
        if (!names.has(key) && !reserved.has(key)) return candidate;
      }
    };
    const collide = (name) => {
      const alt = free(name);
      result.collisions.push({ rel: `${prefix}${name}`, to: `${prefix}${alt}` });
      claim(alt);
      return alt;
    };

    for (const entry of entries) {
      const name = entry.name;
      const from = path.join(localDir, name);
      const present = names.get(nameKey(name));
      const exact = present?.includes(name) ? path.join(cloneDir, name) : null;
      const existing = exact ? lstatOrNull(exact) : null;
      if (present && !exact) { // same name under another case / normalization form
        const alt = collide(name);
        const to = path.join(cloneDir, alt);
        if (entry.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(from), to); record('symlink', from, to, true); }
        else if (entry.isDirectory()) copyTree(from, to, true);
        else copyFile(from, to, true);
        continue;
      }
      if (!existing) {
        const to = path.join(cloneDir, name);
        claim(name);
        if (entry.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(from), to); record('symlink', from, to, false); }
        else if (entry.isDirectory()) copyTree(from, to, false);
        else copyFile(from, to, false);
        continue;
      }
      if (entry.isDirectory() && existing.isDirectory()) {
        result.mapping.push({ kind: 'dir', from, to: exact });
        merge(from, exact, `${prefix}${name}/`);
        continue;
      }
      if (entry.isSymbolicLink() && existing.isSymbolicLink() && fs.readlinkSync(from) === fs.readlinkSync(exact)) {
        result.identical += 1;
        result.mapping.push({ kind: 'symlink', from, to: exact });
        continue;
      }
      if (entry.isFile() && existing.isFile() && fs.lstatSync(from).size === existing.size && hashFile(exact) === hashFile(from)) {
        result.identical += 1;
        result.mapping.push({ kind: 'same', from, to: exact });
        continue;
      }
      const alt = collide(name);
      const to = path.join(cloneDir, alt);
      if (entry.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(from), to); record('symlink', from, to, true); }
      else if (entry.isDirectory()) copyTree(from, to, true);
      else copyFile(from, to, true);
    }
  };

  merge(source, clone, '');

  for (const { kind, from, to } of result.mapping) {
    const stat = lstatOrNull(to);
    let ok = Boolean(stat);
    if (ok && kind === 'dir') ok = stat.isDirectory();
    else if (ok && kind === 'symlink') ok = stat.isSymbolicLink() && fs.readlinkSync(from) === fs.readlinkSync(to);
    else if (ok && (kind === 'file' || kind === 'same')) {
      ok = stat.isFile() && hashFile(from) === hashFile(to);
      if (ok && kind === 'file') ok = (fs.lstatSync(from).mode & 0o111) === (stat.mode & 0o111);
    }
    if (!ok) throw new UserError(`verification failed for ${from}; the local folder was not changed`);
  }
  return result;
}

/**
 * Replace `dest` with `clone` by rename. The original folder is kept at the returned
 * `prev` path (renamed, never deleted here); if the second rename fails the first is undone.
 */
export function swapIn(dest, clone) {
  const prev = siblingPath(dest, 'prev');
  fs.renameSync(dest, prev);
  try { fs.renameSync(clone, dest); }
  catch (e) {
    try { fs.renameSync(prev, dest); } catch { /* the original is still at prev */ }
    throw new UserError(`could not move the clone into place (${e.message}); the local folder was not changed`);
  }
  return { prev };
}

export function removeQuietly(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}
