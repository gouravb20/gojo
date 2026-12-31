// This machine's own state inside a workspace: task records and working notes.
// It lives in .gojo/state/ and never enters Git. Before 0.42.0 it was in
// .gojo/context/, next to a name that now means shared, reviewed context: gojo
// still reads what is there and writes only the new place. A record that is in Git
// all the same came from somebody else, and is not read.
import fs from 'node:fs';
import path from 'node:path';
import { untrackedFiles } from '../git-guard.mjs';

export const STATE_ROOT = '.gojo/state';
export const ACTIVE_NOTES = `${STATE_ROOT}/active`;
export const LEGACY_ACTIVE_NOTES = '.gojo/context/active';

export const taskRecordsDir = (ws) => path.join(ws, '.gojo', 'state', 'tasks');
export const legacyTaskRecordsDir = (ws) => path.join(ws, '.gojo', 'context', 'tasks');

/** The record file to read for a slug: the new place, else the old one, else null. */
export function existingTaskRecordFile(ws, slug) {
  return untrackedFiles(ws, [taskRecordsDir(ws), legacyTaskRecordsDir(ws)].map((dir) => path.join(dir, `${slug}.json`))
    .filter((file) => fs.existsSync(file)))[0] || null;
}

/** Every task record file, sorted by name; a record in the new place hides its old copy. */
export function taskRecordFiles(ws) {
  const files = [];
  for (const dir of [legacyTaskRecordsDir(ws), taskRecordsDir(ws)]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { /* none here */ }
    for (const name of names) if (name.endsWith('.json')) files.push(path.join(dir, name));
  }
  const found = new Map(untrackedFiles(ws, files).map((file) => [path.basename(file), file]));
  return [...found.keys()].sort().map((name) => found.get(name));
}
