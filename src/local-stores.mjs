import fs from 'node:fs';
import { scanLocalFolder } from './adopt.mjs';

/**
 * True only when an intentionally local store contains something a user could lose.
 * Empty directory trees and .DS_Store files are valid; symlinks are never followed.
 */
export function hasUserContent(dir) {
  let stat;
  try { stat = fs.lstatSync(dir); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    return true;
  }
  if (!stat.isDirectory()) return true;
  try {
    const scan = scanLocalFolder(dir);
    return scan.files > 0 || scan.symlinks > 0 || scan.blockers.length > 0;
  } catch {
    // An unreadable or concurrently changed store is not safe to call empty.
    return true;
  }
}
