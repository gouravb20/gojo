import fs from 'node:fs';
import path from 'node:path';
import { warn } from '../cli/output.mjs';
import { safeDomainPath } from '../core/paths.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { organizationArtifacts } from './organization.mjs';
import { DOMAIN_IGNORES } from './store.mjs';
import { normalizeRepo, repositoryEntries, SHARED_FOLDERS, slashPath } from './load.mjs';
export function ensureIgnoreRules(file, rules) {
  // A tracked symlink (e.g. .gitignore -> ~/.bashrc) must not be appended through.
  try { if (fs.lstatSync(file).isSymbolicLink()) { warn(`${file} is a symbolic link; not editing it`); return; } } catch { /* absent */ }
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = text.split(/\r?\n/);
  const missing = rules.filter((r) => !lines.includes(r));
  if (!missing.length) return;
  if (text && !text.endsWith('\n')) text += '\n';
  if (!text.includes('# gojo: generated local state')) text += '# gojo: generated local state\n';
  text += `${missing.join('\n')}\n`;
  fs.writeFileSync(file, text);
}

export function localWorktreePath(ws, domain) {
  if (!domain?.worktrees?.root) return null;
  const root = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true);
  const rel = path.relative(path.resolve(ws), root);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

export function domainIgnoreRules(domain, ws = workspaceDir()) {
  if (!domain) return DOMAIN_IGNORES;
  // Inventory-only workspaces ignore their clones; in submodule mode the clones
  // are submodules of the workspace and must stay visible to Git, like artifacts.
  const extra = domain.repositories?.submodules === false
    ? repositoryEntries(domain).map(normalizeRepo).filter((r) => r.repo).map((r) => slashPath(r.path))
    : [];
  // Unconfigured artifacts stay machine-local; a configured artifacts
  // submodule must stay visible to Git so its gitlink can be tracked.
  for (const key of SHARED_FOLDERS) if (domain[key] && !domain[key].repo) extra.push(slashPath(domain[key].path));
  // The link to the organization's artifacts folder is a file to Git: '/artifacts/' does not match it.
  if (domain.artifacts && organizationArtifacts(ws, domain)) extra.push(slashPath(domain.artifacts.path).replace(/\/$/, ''));
  const worktree = localWorktreePath(ws, domain);
  if (worktree) extra.push(`/${worktree.replace(/^\/+|\/+$/g, '')}/`);
  return [...new Set([...DOMAIN_IGNORES, ...extra])];
}

export function ensureDomainLayout(ws, domain) {
  for (const dir of [
    safeDomainPath(ws, domain.repositories.root, 'repositories.root'),
    safeDomainPath(ws, domain.context.source, 'context.source'),
    safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true),
    path.join(ws, '.gojo', 'skills'), path.join(ws, '.gojo', 'hooks'), path.join(ws, '.gojo', 'mcp'),
    path.join(ws, '.claude'),
  ]) fs.mkdirSync(dir, { recursive: true });
}

export function removeIgnoreRules(file, rules) {
  // Exact-line removal only, and never through a symlink.
  try { if (fs.lstatSync(file).isSymbolicLink()) return; } catch { return; }
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const kept = lines.filter((line) => !rules.includes(line.replace(/\r$/, '')));
  if (kept.length !== lines.length) fs.writeFileSync(file, kept.join('\n'));
}
