// This machine's own state inside a workspace: task records and working notes.
// It lives in .gojo/state/ and never enters Git. Before 0.42.0 it was in
// .gojo/context/, next to a name that now means shared, reviewed context: gojo
// still reads what is there and writes only the new place.
import fs from 'node:fs';
import path from 'node:path';

export const STATE_ROOT = '.gojo/state';
export const ACTIVE_NOTES = `${STATE_ROOT}/active`;
export const LEGACY_ACTIVE_NOTES = '.gojo/context/active';

export const taskRecordsDir = (ws) => path.join(ws, '.gojo', 'state', 'tasks');
export const legacyTaskRecordsDir = (ws) => path.join(ws, '.gojo', 'context', 'tasks');

/** The record file to read for a slug: the new place, else the old one, else null. */
export function existingTaskRecordFile(ws, slug) {
  return [taskRecordsDir(ws), legacyTaskRecordsDir(ws)].map((dir) => path.join(dir, `${slug}.json`))
    .find((file) => fs.existsSync(file)) || null;
}

/** Every task record file, sorted by name; a record in the new place hides its old copy. */
export function taskRecordFiles(ws) {
  const found = new Map();
  for (const dir of [legacyTaskRecordsDir(ws), taskRecordsDir(ws)]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { /* none here */ }
    for (const name of names) if (name.endsWith('.json')) found.set(name, path.join(dir, name));
  }
  return [...found.keys()].sort().map((name) => found.get(name));
}
