// The heal loop: agents propose fixes to the workspace's own guidance, a person
// decides. gojo's part is small and local. It asks once per session whether a
// lesson is worth recording, and says how many proposals wait for a decision.
// Writing, reviewing and applying proposals is the gojo-heal skill's job.
//
// The folder is the switch: a workspace without one is never asked.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './core/env.mjs';
import { realpathLoose } from './core/paths.mjs';

/** Shared through Git first; `.claude/heal` is honoured where a workspace already has one. */
export const HEAL_DIRS = ['.gojo/heal', '.claude/heal'];

const SESSION_DAYS = 30;

const isRealDir = (dir) => { try { return fs.lstatSync(dir).isDirectory(); } catch { return false; } };

/** The workspace's heal folder (absolute), or null when the loop is off. */
export function healDir(ws) {
  return HEAL_DIRS.map((rel) => path.join(ws, ...rel.split('/'))).find(isRealDir) || null;
}

/** How many proposals wait for a decision. Only a count: their names and text are shared content. */
export function pendingProposals(dir) {
  const folder = path.join(dir, 'proposals');
  if (!isRealDir(folder)) return 0;
  try {
    return fs.readdirSync(folder, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.md$/i.test(e.name) && !/^(readme\.md$|\.)/i.test(e.name)).length;
  } catch { return 0; }
}

/** { path, pending } for `gojo status`, or null when the loop is off. */
export function healStatus(ws) {
  const dir = healDir(ws);
  return dir ? { path: path.relative(ws, dir).split(path.sep).join('/'), pending: pendingProposals(dir) } : null;
}

// ── Session markers ────────────────────────────────────────────────────────
// Empty files named <hash of the session id>.<started|edited|asked>. Creating
// one with O_EXCL is atomic, so parallel hooks need no lock. They hold no
// session id, path or content.

const markerDir = () => path.join(stateDir(), 'heal-sessions');

function marker(session, kind) {
  if (typeof session !== 'string' || !session) return null;
  return path.join(markerDir(), `${crypto.createHash('sha256').update(session).digest('hex').slice(0, 32)}.${kind}`);
}

/** Create a marker. true: created now; false: it was there already; null: it cannot be written. */
function mark(session, kind) {
  const file = marker(session, kind);
  if (!file) return null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    return true;
  } catch (e) { return e.code === 'EEXIST' ? false : null; }
}

const markedAt = (session, kind) => { try { return fs.lstatSync(marker(session, kind)).mtimeMs; } catch { return null; } };

function pruneMarkers(now = Date.now()) {
  for (const name of fs.readdirSync(markerDir())) {
    const file = path.join(markerDir(), name);
    try { if (now - fs.lstatSync(file).mtimeMs > SESSION_DAYS * 86400000) fs.unlinkSync(file); } catch { /* another hook removed it */ }
  }
}

/** Remember when a session began. A resumed or compacted session keeps its first start. Never throws. */
export function healSessionStart(ws, session) {
  try { if (healDir(ws) && mark(session, 'started')) pruneMarkers(); } catch { /* best effort */ }
}

/** Remember that a session edited a file of this workspace; its own proposals do not count. Never throws. */
export function healSessionEdit(ws, session, target) {
  try {
    const dir = healDir(ws);
    if (!dir) return;
    const file = realpathLoose(target);
    if (file === realpathLoose(dir) || file.startsWith(`${realpathLoose(dir)}${path.sep}`)) return;
    mark(session, 'edited');
  } catch { /* best effort */ }
}

/**
 * The end-of-turn question, or null. Asked at most once per session, and only
 * when the session changed something: it edited a workspace file, or
 * `changedAt` (the newest change or commit of its worktree, in ms) is later
 * than its start. When "asked" cannot be recorded it does not ask, so it can
 * never repeat. Never throws.
 */
export function healQuestion(ws, session, changedAt = 0) {
  try {
    const dir = healDir(ws);
    if (!dir || !marker(session, 'asked') || markedAt(session, 'asked') !== null) return null;
    const started = markedAt(session, 'started');
    // First seen here (the loop was just switched on, or the session started elsewhere).
    if (started === null) mark(session, 'started');
    const changed = markedAt(session, 'edited') !== null || (started !== null && changedAt > started);
    if (!changed || mark(session, 'asked') !== true) return null;
    return `Heal check (gojo asks once per session). If anything here showed that this workspace's skills, agents, commands or docs are wrong, missing or misleading - including a correction from the user that other people would need too - use the gojo heal skill to leave a proposal in ${path.join(dir, 'proposals')}, now or later in this session. Do not change the guidance itself, and never target the generated repos.md. Otherwise just finish; there is no need to mention this check.`;
  } catch { return null; }
}
