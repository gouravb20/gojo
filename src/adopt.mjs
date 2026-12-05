// Adopting a non-empty local folder as a Git clone (artifacts, wiki, tasks).
// Nothing here deletes user data before a verified copy lives in the clone:
// local files are copied into a sibling clone, sha256-verified, and the two
// directories are swapped by rename. fs only; Git and messaging stay in gojo.mjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';

const IGNORED = new Set(['.DS_Store']);

export const hasGitEntry = (dir) => fs.existsSync(path.join(dir, '.git'));

const entriesOf = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => !IGNORED.has(entry.name));

/** A real, non-empty directory (ignoring .DS_Store) that is not a Git checkout yet. */
export function isAdoptableFolder(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !hasGitEntry(dir) && entriesOf(dir).length > 0;
  } catch { return false; }
}

/** Walk without following symlinks. Returns the entry counts and anything that blocks adoption. */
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

const lstatOrNull = (file) => { try { return fs.lstatSync(file); } catch { return null; } };

/**
 * Copy every local entry into `clone` (never overwriting). Rules per relative path:
 * absent in the clone -> copy; identical file -> nothing to do; different content or
 * a file/directory clash -> `<rel>.local` (then `.local-2`, ...). Then verify that
 * every local file has a byte-identical counterpart. Returns the counts and collisions.
 */
export function copyLocalInto(source, clone) {
  const result = { copied: 0, kept: 0, identical: 0, collisions: [] };
  const verify = []; // { from, to, link }
  const taken = new Set();

  const freeName = (rel) => {
    for (let n = 1; ; n += 1) {
      const candidate = `${rel}.local${n === 1 ? '' : `-${n}`}`;
      if (!taken.has(candidate) && !lstatOrNull(path.join(clone, candidate))) { taken.add(candidate); return candidate; }
    }
  };

  const copyFile = (from, to, stat, kept = false) => {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(to, stat.mode & 0o7777);
    fs.utimesSync(to, stat.atime, stat.mtime);
    result.copied += 1;
    if (kept) result.kept += 1;
    verify.push({ from, to });
  };

  // Copy a whole local subtree into a path that does not exist yet.
  const copyTree = (from, to, kept = false) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of entriesOf(from)) {
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(src), dst);
        result.copied += 1;
        if (kept) result.kept += 1;
        verify.push({ from: src, to: dst, link: true });
      } else if (entry.isDirectory()) copyTree(src, dst, kept);
      else copyFile(src, dst, fs.statSync(src), kept);
    }
  };

  const place = (rel, from, entry) => {
    const to = path.join(clone, rel);
    const existing = lstatOrNull(to);
    const collide = () => {
      const alt = freeName(rel);
      result.collisions.push({ rel, to: alt });
      return path.join(clone, alt);
    };
    if (entry.isDirectory()) {
      if (!existing) { copyTree(from, to); return; }
      if (existing.isDirectory()) { for (const child of entriesOf(from)) place(`${rel}/${child.name}`, path.join(from, child.name), child); return; }
      copyTree(from, collide(), true);
      return;
    }
    if (entry.isSymbolicLink()) {
      const target = fs.readlinkSync(from);
      if (!existing) { fs.symlinkSync(target, to); result.copied += 1; verify.push({ from, to, link: true }); return; }
      if (existing.isSymbolicLink() && fs.readlinkSync(to) === target) { result.identical += 1; return; }
      const alt = collide();
      fs.symlinkSync(target, alt);
      result.copied += 1;
      result.kept += 1;
      verify.push({ from, to: alt, link: true });
      return;
    }
    const stat = fs.statSync(from);
    if (!existing) { fs.mkdirSync(path.dirname(to), { recursive: true }); copyFile(from, to, stat); return; }
    if (existing.isFile() && existing.size === stat.size && hashFile(to) === hashFile(from)) { result.identical += 1; return; }
    copyFile(from, collide(), stat, true);
  };

  for (const entry of entriesOf(source)) place(entry.name, path.join(source, entry.name), entry);

  for (const item of verify) {
    const ok = item.link
      ? fs.readlinkSync(item.from) === fs.readlinkSync(item.to)
      : hashFile(item.from) === hashFile(item.to);
    if (!ok) throw new UserError(`verification failed while copying ${item.from}; the local folder was not changed`);
  }
  return result;
}

/**
 * Replace `dest` with `clone` by rename, keeping the original until both renames
 * succeeded. Returns { leftover } when the verified original could not be removed.
 */
export function swapIn(dest, clone) {
  const prev = siblingPath(dest, 'prev');
  fs.renameSync(dest, prev);
  try { fs.renameSync(clone, dest); }
  catch (e) {
    try { fs.renameSync(prev, dest); } catch { /* the original is still at prev */ }
    throw new UserError(`could not move the clone into place (${e.message}); the local folder was not changed`);
  }
  try { fs.rmSync(prev, { recursive: true, force: true }); return { leftover: null }; }
  catch { return { leftover: prev }; }
}

export function removeQuietly(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}
