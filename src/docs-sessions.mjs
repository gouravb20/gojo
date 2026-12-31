// Open docs sessions (gojo docs), read from the task records without loading the
// domain: the guard and the session hooks run this on every call.
import fs from 'node:fs';
import path from 'node:path';
import { taskRecordFiles } from './domain/local-state.mjs';

/** The pseudo repository a docs session's record names: the workspace repository itself. */
export const WORKSPACE_REF = '_workspace/repository';
export const DOCS_KIND = 'docs';

/**
 * Every docs session whose worktree exists:
 *   { id, branch, baseRef, worktree, scratch, repos: [{ ref, docs, code }] }
 * with absolute paths. `baseRef` is the branch it started from (origin/main), or null. `docs` is the folder for the docs about that repository;
 * `code` is where its code is read: the main clone, or the scratch worktree.
 */
export function openDocsSessions(ws) {
  const key = path.resolve(ws);
  if (once?.has(key)) return once.get(key);
  const found = readSessions(ws);
  once?.set(key, found);
  return found;
}

let once = null;

/**
 * Run `fn` with the task records of a workspace read at most once, however often
 * openDocsSessions is called in it: the guard asks for every path of a command.
 * `fn` is synchronous, and does not start, change or end a session itself.
 */
export function readDocsSessionsOnce(fn) {
  if (once) return fn();
  once = new Map();
  try { return fn(); } finally { once = null; }
}

/** A record somebody damaged by hand is skipped: it may not stop every write in the workspace. */
function readSessions(ws) {
  const found = [];
  for (const file of taskRecordFiles(ws)) {
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (record?.kind !== DOCS_KIND || record.status === 'merged' || !Array.isArray(record.docsRepos) || !Array.isArray(record.repos)) continue;
    if (typeof record.id !== 'string' || typeof record.branch !== 'string') continue;
    const home = record.repos.find((r) => r?.ref === WORKSPACE_REF);
    if (typeof home?.path !== 'string' || home.cleanedAt) continue;
    const worktree = path.resolve(ws, home.path);
    if (!fs.existsSync(worktree)) continue;
    const repos = record.docsRepos.filter((r) => typeof r?.ref === 'string' && typeof r.docs === 'string' && typeof r.code === 'string')
      .map((r) => ({ ref: r.ref, docs: path.join(worktree, r.docs), code: path.resolve(ws, r.code) }));
    found.push({ id: record.id, branch: record.branch, baseRef: typeof home.baseRef === 'string' ? home.baseRef : null, worktree, scratch: record.scratch === true, repos });
  }
  return found;
}
