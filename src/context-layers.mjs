// The layers of context for a place in a workspace, and what a session is told
// about them. Session start stays small: paths and summaries, never whole files.
import fs from 'node:fs';
import path from 'node:path';
import { REPOS_FILE, isGeneratedReposFile, walkContext } from './context-files.mjs';
import { gitText } from './core/git.mjs';
import { contextSource, repositoryDocs } from './docs-rules.mjs';
import { openDocsSessions } from './docs-sessions.mjs';
import { slashTrim } from './domain/load.mjs';
import { activeProfileDir } from './domain/profiles.mjs';
import { findWorktreeMarker } from './worktrees/identity.mjs';
import { ensureActiveContextPath } from './worktrees/paths.mjs';
import { loadWorktreePolicy } from './worktrees/policy.mjs';

/** Session start: at most this much. Claude Code cuts additionalContext at 10,000 characters. */
export const SESSION_LINES = 150;
export const SESSION_CHARS = 9500;
const LONGEST_LINE = 4000;

/** Shared text as one plain line: no control, zero-width or direction characters, and no longer than `max`. */
export function plainLine(value, max = 300) {
  const text = String(value ?? '').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trimEnd();
  return text.length > max ? `${text.slice(0, max - 3).trimEnd()}...` : text;
}

const isDir = (dir) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };

/** Where the notes of the task worktree `here` are, or null when it is not one of gojo's. */
export function taskNotesDir(ws, here) {
  if (here?.kind !== 'worktree' || !here.managed) return null;
  // The marker keeps the exact notes directory name (a nested task name is not a valid agent name).
  const common = gitText(here.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const task = findWorktreeMarker(common, here.path)?.marker?.task || here.task;
  return ensureActiveContextPath(ws, loadWorktreePolicy(ws, activeProfileDir(ws)), here.group, here.repo, task);
}

/**
 * Every layer that applies at `here` (a worktreeIdentity, or null), as
 * [{ layer, path, exists, about, ref? }] with absolute paths, widest first.
 */
export function contextLayers(ws, domain, here) {
  const root = path.resolve(ws);
  const layers = [];
  const add = (layer, dir, about, extra = {}) => layers.push({ layer, path: dir, exists: isDir(dir), about, ...extra });
  const organization = path.join(activeProfileDir(ws), 'context');
  if (isDir(organization)) add('organization', organization, "the organization's own docs, shared with its profile");
  add('workspace', path.join(root, contextSource(domain)), 'reviewed docs about the workspace; documentation only');
  const refs = here?.group ? [`${here.group}/${here.repo}`] : [];
  if (here?.kind === 'docs') {
    for (const repo of openDocsSessions(ws).find((s) => s.id === here.task)?.repos || []) add('repository', repo.docs, `docs about ${repo.ref} in this docs session`, { ref: repo.ref });
  }
  for (const ref of refs) add('repository', path.join(root, repositoryDocs(domain, ref)), `docs about ${ref}; write them with gojo docs ${ref}`, { ref });
  let notes = null;
  try { notes = taskNotesDir(ws, here); } catch { /* a damaged policy is reported by gojo doctor */ }
  if (notes) add('task', notes, 'notes of this task; only on this machine');
  add('outputs', path.join(root, slashTrim(domain.artifacts?.path || 'artifacts')), 'HTML and other generated output');
  add('wiki', path.join(root, slashTrim(domain.wiki?.path || 'wiki')), 'Markdown for people');
  return layers;
}

/** The first lines people wrote in a Markdown file, or [] when it holds only headings and comments. */
function startOf(file, { lines = 25 } = {}) {
  let text = '';
  try { if (fs.lstatSync(file).isFile()) text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const kept = text.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/).map((line) => plainLine(line)).filter((line) => line.trim());
  return kept.some((line) => !/^\s*#/.test(line)) ? kept.slice(0, lines) : [];
}

/** A section with the files below `dir`, or null when there are none. */
function fileSection(title, dir, keep = () => true) {
  const names = walkContext(dir, { limit: 500 }).map((f) => f.rel).filter(keep);
  return names.length ? { title, lines: names.slice(0, 40).map((n) => `  ${plainLine(n, 200)}`), total: names.length, more: `see ${dir}` } : null;
}

/**
 * What session start says about the context: the path of every layer, then, by
 * place, the start of workspace.md, the files that exist and the repositories.
 * [{ title, lines, total, more }], the most useful first. In an open docs session
 * (`docs`) the files are those of its docs folders. Never throws.
 */
export function contextSections(ws, domain, here, docs = []) {
  try {
    const layers = contextLayers(ws, domain, here);
    const width = Math.max(...layers.map((l) => l.layer.length));
    const sections = [{
      title: 'Context for this place (read a file when you need it):',
      lines: layers.map((l) => `  ${l.layer.padEnd(width)}  ${l.path}${path.sep}${l.exists ? '' : ' (nothing yet)'} - ${l.about}`),
    }];
    const source = layers.find((l) => l.layer === 'workspace').path;
    const repositories = layers.filter((l) => l.layer === 'repository');
    const drafts = docs.flatMap((s) => s.repos);
    for (const repo of drafts) sections.push(fileSection(`Already in the docs folder of ${repo.ref} (update these, do not add copies):`, repo.docs));
    for (const repo of repositories.filter((r) => !drafts.some((d) => d.ref === r.ref))) sections.push(fileSection(`Docs about ${repo.ref} (in ${repo.path}${path.sep}):`, repo.path));
    if (!repositories.length && !drafts.length) {
      const start = startOf(path.join(source, 'workspace.md'));
      if (start.length) sections.push({ title: `From ${path.join(source, 'workspace.md')}:`, lines: start.map((l) => `  ${l}`), more: 'read the file for the rest' });
      sections.push(fileSection(`Files in ${source}${path.sep}:`, source, (rel) => !rel.startsWith('repos/')));
      const list = path.join(source, REPOS_FILE);
      if (isGeneratedReposFile(list)) {
        const rows = fs.readFileSync(list, 'utf8').split(/\r?\n/).filter((line) => line.startsWith('|')).map((line) => plainLine(line));
        if (rows.length > 2) sections.push({ title: `From ${list}:`, lines: rows.slice(0, 42), total: rows.length, more: 'read the file for the rest' });
      }
    }
    return sections.filter(Boolean);
  } catch { return []; }
}

/**
 * The text of a session start within its limits: `head` first, then as much of
 * each section as fits, with a line that says where the rest is.
 */
export function fitSession(head, sections = []) {
  const out = [];
  let chars = 0;
  const fits = (line, reserve = 0) => out.length + 1 + (reserve ? 1 : 0) <= SESSION_LINES && chars + line.length + 1 + reserve <= SESSION_CHARS;
  const push = (line) => { out.push(line); chars += line.length + 1; };
  const NOTICE = '(cut here to stay short; run gojo status and gojo context for the rest)';
  for (const raw of head) {
    const line = raw.length > LONGEST_LINE ? `${raw.slice(0, LONGEST_LINE - 3)}...` : raw;
    if (!fits(line, NOTICE.length + 1)) { push(NOTICE); return out.join('\n'); }
    push(line);
  }
  for (const { title, lines, total = lines.length, more = '' } of sections) {
    const rest = (n) => `  ... ${n} more${more ? `: ${more}` : ''}`;
    const reserve = rest(total).length + 1;
    if (!lines.length || !fits(`${title}\n${lines[0]}`, reserve) || out.length + 3 > SESSION_LINES) continue;
    push(title);
    let shown = 0;
    while (shown < lines.length && fits(lines[shown], reserve)) push(lines[shown++]);
    if (shown < total) push(rest(total - shown));
  }
  return out.join('\n');
}
