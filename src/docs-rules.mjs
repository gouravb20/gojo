// What may be in a workspace's shared context, and where the docs about one
// repository go. One definition for the guard, gojo context check and gojo docs.
import path from 'node:path';

/** Text formats a docs session redirects out of a repository's code folder. */
export const DOC_EXTENSIONS = ['.md', '.markdown', '.mmd', '.mermaid'];
/** Everything the context folder may hold: documentation, never code. */
export const CONTEXT_EXTENSIONS = [...DOC_EXTENSIONS, '.svg', '.png'];
export const CONTEXT_FILE_BYTES = 1024 * 1024;
export const CONTEXT_REPO_BYTES = 8 * 1024 * 1024;

const extension = (file) => path.extname(String(file)).toLowerCase();
export const isDocFile = (file) => DOC_EXTENSIONS.includes(extension(file));
export const isContextFile = (file) => CONTEXT_EXTENSIONS.includes(extension(file));

/** Why a file may not be in the context folder, or null. `bytes` is optional. */
export function contextFileProblem(file, bytes = 0) {
  if (!isContextFile(file)) return `only documentation belongs here (${CONTEXT_EXTENSIONS.join(', ')})`;
  if (bytes > CONTEXT_FILE_BYTES) return `is larger than ${CONTEXT_FILE_BYTES / 1024 / 1024} MiB`;
  return null;
}

const trimmed = (p) => String(p).replace(/^\/+|\/+$/g, '');

/** The context folder of a workspace, from its raw or loaded domain.json. */
export const contextSource = (domain) => trimmed(domain?.context?.source || 'docs');

/** Workspace-relative folder with the docs about one repository (`group/repo`). */
export const repositoryDocs = (domain, ref) => `${contextSource(domain)}/repos/${ref}`;

/**
 * The path below a repository's docs folder for a file someone wants to write at
 * `relative` in the repository itself: the same path, without a leading docs/.
 */
export function redirectedDoc(relative) {
  const parts = String(relative).split(/[\\/]+/).filter((part) => part && part !== '.');
  if (parts.length > 1 && parts[0].toLowerCase() === 'docs') parts.shift();
  return parts.join('/');
}
