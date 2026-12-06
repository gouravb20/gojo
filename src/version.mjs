import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';

/** Read the version from the same package layout used by npm and Homebrew. */
export function readPackageVersion(here) {
  const file = path.join(here, 'package.json');
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new UserError(`cannot read valid package.json at ${file}; reinstall gojo`);
  }
  if (typeof metadata?.version !== 'string' || !metadata.version.trim()) {
    throw new UserError(`package.json at ${file} has no valid version; reinstall gojo`);
  }
  return metadata.version;
}
