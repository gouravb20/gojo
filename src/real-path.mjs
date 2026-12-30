// Real paths for the guard. Plain file system calls that never throw.
import fs from 'node:fs';
import path from 'node:path';

/**
 * Real path of the deepest existing ancestor plus the not-yet-created rest, so a file
 * about to be written compares correctly against already-resolved roots (/var -> /private/var).
 */
export const real = (p) => {
  let rest = '';
  let cur = path.resolve(p);
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), rest); } catch { /* go up */ }
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(p);
    rest = path.join(path.basename(cur), rest);
    cur = parent;
  }
};

export const within = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
