// The files gojo writes in a workspace's shared context folder: README.md and
// the curated files once, and repos.md, generated from domain.json alone so that
// it is byte-identical on every machine.
import fs from 'node:fs';
import path from 'node:path';
import { note, warn } from './cli/output.mjs';
import { readJsonStrict, withFileLock, writeFileAtomic } from './core/files.mjs';
import { assertNoSymlinkBelow } from './core/paths.mjs';
import { CONTEXT_EXTENSIONS, contextSource, repositoryDocs } from './docs-rules.mjs';
import { domainFile } from './domain/store.mjs';

export const REPOS_FILE = 'repos.md';
/** What `context.source` was before 0.42.0: such a workspace gets repos.md only when it asks for it. */
export const LEGACY_CONTEXT = 'docs';

/**
 * Whether the documentation-only rules (types and sizes) hold for `rel`, a path in
 * the context folder. A workspace from before 0.42.0 keeps anything it likes in
 * docs/, so there they hold only below docs/repos/. In a docs session's worktree
 * (`session`) they always hold: everything in it goes into the pull request.
 */
export const documentationOnly = (domain, rel, { session = false } = {}) => session || contextSource(domain) !== LEGACY_CONTEXT || rel.startsWith('repos/');
/** The first line of every repos.md gojo wrote. A file without it belongs to the team and is never touched. */
const GENERATED_RE = /^<!-- gojo:generated\b/;
const GENERATED = '<!-- gojo:generated from domain.json; do not edit, run gojo context update -->';
/** Files that say nothing about what is in the folder. */
const IGNORED = new Set(['.DS_Store', '.gitkeep']);

const trimmed = (p) => String(p).replace(/^\/+|\/+$/g, '');
const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim() || '-';
// Not localeCompare: its order depends on the machine's locale.
export const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Declared repositories as [{ path, ref: 'group/repo' | null, branch, description }], in a fixed order. */
export function declaredContextRepos(domain) {
  const root = `${trimmed(domain?.repositories?.root || 'repos')}/`;
  return (domain?.repositories?.items || []).map((item) => {
    const entry = typeof item === 'string' ? { path: item } : item;
    const where = trimmed(entry.path);
    const rest = where.startsWith(root) ? where.slice(root.length) : '';
    return { path: where, ref: rest.split('/').length === 2 ? rest : null, branch: entry.ref || '', description: entry.description || '' };
  }).sort((a, b) => byCodeUnit(a.path, b.path));
}

/** The text of repos.md: repository, purpose, declared branch and docs folder. From domain.json only. */
export function renderReposFile(domain) {
  const rows = declaredContextRepos(domain).map((r) => `| \`${cell(r.path)}\` | ${cell(r.description)} | ${cell(r.branch)} | ${r.ref ? `\`${repositoryDocs(domain, r.ref)}/\`` : '-'} |`);
  return [
    GENERATED,
    '# Repositories',
    '',
    'The purpose is the `description` of the repository in `domain.json`.',
    '',
    '| Repository | Purpose | Branch | Docs |',
    '|---|---|---|---|',
    ...(rows.length ? rows : ['| _(none declared)_ | | | |']),
    '',
  ].join('\n');
}

const reposFile = (ws, domain) => path.join(path.resolve(ws), contextSource(domain), REPOS_FILE);

/** Whether `file` is a repos.md that gojo generated. Cheap: the guard asks. */
export function isGeneratedReposFile(file) {
  try { return fs.lstatSync(file).isFile() && GENERATED_RE.test(fs.readFileSync(file, 'utf8')); } catch { return false; }
}

/** 'missing' | 'current' | 'stale' | 'foreign' (written by people, or not a regular file). */
export function reposFileState(ws, domain) {
  const file = reposFile(ws, domain);
  try { fs.lstatSync(file); } catch { return 'missing'; }
  if (!isGeneratedReposFile(file)) return 'foreign';
  // Git may check text out with CRLF on Windows.
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') === renderReposFile(domain) ? 'current' : 'stale';
}

/** Write repos.md when it differs; returns the workspace-relative path written, or null. A file gojo did not generate stays. */
export function writeReposFile(ws, domain) {
  const state = reposFileState(ws, domain);
  if (state === 'current' || state === 'foreign') return null;
  const file = assertNoSymlinkBelow(ws, reposFile(ws, domain), REPOS_FILE);
  writeFileAtomic(file, renderReposFile(domain));
  return `${contextSource(domain)}/${REPOS_FILE}`;
}

/** Whether a change of domain.json also updates repos.md: not in a workspace from before 0.42.0 that never asked for the file. */
export const keepsReposFile = (ws, domain) => contextSource(domain) !== LEGACY_CONTEXT || isGeneratedReposFile(reposFile(ws, domain));

/**
 * Bring repos.md in line with domain.json as it is on disk, under the lock every
 * writer of domain.json takes, so two parallel changes cannot leave an older
 * list. Returns the path written, or null.
 */
export function refreshReposFile(ws, { force = false } = {}) {
  const file = domainFile(ws);
  return withFileLock(file, () => {
    const domain = readJsonStrict(file, null);
    if (!domain || (!force && !keepsReposFile(ws, domain))) return null;
    if (reposFileState(ws, domain) === 'foreign') {
      warn(`${contextSource(domain)}/${REPOS_FILE} was not generated by gojo, so it is left alone; rename it and run gojo context update to get the generated list`);
      return null;
    }
    const written = writeReposFile(ws, domain);
    if (written) note(`updated ${written} (commit it together with domain.json)`);
    return written;
  });
}

/** The curated files of a new workspace. Comments tell people what to write; nothing shows them to agents. */
function curatedFiles(source) {
  return {
    'README.md': `# What belongs here

Documentation about this workspace, for agents and people. It is shared through
the workspace repository and reviewed in pull requests.

| File | What it holds |
|---|---|
| \`workspace.md\` | purpose, owners, how the repositories fit together |
| \`repos.md\` | the repositories; generated from \`domain.json\`, never edited |
| \`architecture.md\` | architecture across repositories, as Mermaid diagrams |
| \`decisions/\` | architecture decision records, one file each |
| \`glossary.md\` | domain terms |
| \`repos/<group>/<repo>/\` | docs about one repository; write them with \`gojo docs <group/repo>\` |

Only documentation: ${CONTEXT_EXTENSIONS.map((e) => `\`${e}\``).join(', ')}, up to 1 MiB per
file. Code belongs in its repository, and generated output in the artifacts
folder. \`gojo context check\` checks \`${source}/\`.
`,
    'workspace.md': `# Workspace

<!-- Agents read the start of this file in every session at the workspace root. Keep it short. -->

## Purpose

## Owners

## How the repositories fit together
`,
    'architecture.md': `# Architecture

<!-- Architecture across repositories, as Mermaid diagrams. Docs about one repository go to repos/<group>/<repo>/. -->
`,
    'glossary.md': `# Glossary

| Term | Meaning |
|---|---|
`,
    'decisions/README.md': `# Decisions

One file per decision, named \`0001-short-title.md\`, with the context, the
decision and its consequences. A new decision replaces an old one by linking to
it; the old file stays.
`,
  };
}

/** For a new workspace: README.md, workspace.md, architecture.md, glossary.md, decisions/ and repos.md. Never overwrites. */
export function scaffoldContext(ws, domain) {
  const source = contextSource(domain);
  const written = [];
  for (const [name, text] of Object.entries(curatedFiles(source))) {
    const file = assertNoSymlinkBelow(ws, path.join(path.resolve(ws), source, ...name.split('/')), name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { fs.writeFileSync(file, text, { flag: 'wx' }); } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
    written.push(`${source}/${name}`);
  }
  if (reposFileState(ws, domain) === 'missing') written.push(writeReposFile(ws, domain));
  return written;
}

/**
 * Everything below `dir` that is not a folder, as [{ rel, stat }] with `/` in
 * rel, in a fixed order. Links are reported and never followed. Stops at `limit`.
 */
export function walkContext(dir, { limit = 20000 } = {}) {
  const found = [];
  const walk = (at, prefix) => {
    let names = [];
    try { names = fs.readdirSync(at).sort(byCodeUnit); } catch { return; }
    for (const name of names) {
      if (found.length >= limit) return;
      if (IGNORED.has(name) || name === '.git') continue;
      let stat;
      try { stat = fs.lstatSync(path.join(at, name)); } catch { continue; }
      if (stat.isDirectory()) walk(path.join(at, name), `${prefix}${name}/`);
      else found.push({ rel: `${prefix}${name}`, stat });
    }
  };
  let top;
  try { top = fs.lstatSync(dir); } catch { return found; }
  if (top.isDirectory()) walk(dir, '');
  return found;
}
