// Paths taken from shared files must stay inside the workspace: containment,
// symlink and simple-name checks.
import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../cli/output.mjs';

export function safeDomainPath(ws, value, label, allowAbsolute = false) {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} must be a non-empty path`);
  if (allowAbsolute && path.isAbsolute(value)) return path.normalize(value);
  if (path.isAbsolute(value)) fail(`${label} must be relative to the workspace (use domain.local.json for machine paths)`);
  const root = path.resolve(ws);
  const resolved = path.resolve(root, value);
  if (!isWithin(root, resolved)) fail(`${label} escapes the workspace`);
  // Lexical containment is not enough: a tracked symlink inside the workspace
  // (e.g. repos -> ../..) must not redirect writes outside it.
  if (!isWithin(realpathLoose(root), realpathLoose(resolved))) fail(`${label} escapes the workspace through a symbolic link`);
  return resolved;
}

/**
 * Refuse to write at `target` when any existing path component strictly below
 * `root` (including `target` itself) is a symbolic link, and verify that the
 * realpath stays inside `root`. `root` itself may be reached through links.
 */
export function assertNoSymlinkBelow(root, target, label) {
  const base = path.resolve(root);
  const full = path.resolve(target);
  if (!isWithin(base, full)) fail(`${label}: ${full} is outside ${base}`);
  let cur = base;
  for (const part of path.relative(base, full).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); }
    catch (e) { if (e.code === 'ENOENT') break; throw e; }
    if (st.isSymbolicLink()) fail(`${label}: ${cur} is a symbolic link; refusing to write through it`);
  }
  if (!isWithin(realpathLoose(base), realpathLoose(full))) fail(`${label}: ${full} resolves outside ${base}`);
  return full;
}

/** A relative path that stays inside its base: no absolute, no '..', no empty segments. */
export function containedRelative(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\')) return false;
  if (path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((part) => part !== '..' && part !== '') || value === '.';
}

export const SIMPLE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const simpleName = (value) => typeof value === 'string' && SIMPLE_NAME_RE.test(value) && value !== '.' && value !== '..';

export const isWithin = (root, target) => {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
};

/** realpath of `target`, or of its deepest existing ancestor joined with the rest. */
export function realpathLoose(target) {
  let cur = path.resolve(target);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
    catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...rest.reverse());
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export const AGENT_NAME_RE = /^[A-Za-z0-9._-]+$/;
