// Checks of a workspace's shared context folder (gojo context check, and
// gojo docs finish --apply before it commits).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { declaredContextRepos, documentationOnly, REPOS_FILE, reposFileState, walkContext } from './context-files.mjs';
import { CONTEXT_REPO_BYTES, contextFileProblem, contextSource, isContextFile } from './docs-rules.mjs';
import { docsWorktreeAt } from './workspace-owner.mjs';

const MIB = 1024 * 1024;

/** The link targets of a Markdown text, without those in code. */
export function markdownLinks(text) {
  const prose = [];
  let fence = null;
  for (const line of String(text).split(/\r?\n/)) {
    const mark = /^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null;
      continue;
    }
    if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) { fence = mark[1]; continue; }
    prose.push(line.replace(/(`+)(?!`).*?[^`]\1(?!`)/g, ''));
  }
  const body = prose.join('\n').replace(/<!--[\s\S]*?-->/g, '');
  const found = [];
  // [text](target "title") and ![alt](<target with spaces>); one level of parentheses in a target.
  for (const m of body.matchAll(/\]\(\s*(?:<([^<>\n]*)>|((?:[^\s()\\]|\\.|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/g)) found.push(m[1] ?? m[2]);
  // [label]: target
  for (const m of body.matchAll(/^ {0,3}\[(?!\^)[^\]\n]+\]:\s*(?:<([^<>\n]*)>|(\S+))/gm)) found.push(m[1] ?? m[2]);
  return found;
}

/** The path a relative link points at, or null for anything that is not one. */
function linkPath(target) {
  if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/|#|\?)/i.test(target)) return null;
  const file = target.replace(/[?#].*$/, '').replace(/\\([^\w\s])/g, '$1');
  try { return decodeURIComponent(file) || null; } catch { return file; }
}

/** The files below `folder` that Git tracks in the checkout at `root`, as a test for a path relative to root. */
function trackedFiles(root, folder) {
  const r = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--', `:(literal)${folder}`], { encoding: 'utf8', maxBuffer: 64 * MIB, stdio: ['ignore', 'pipe', 'ignore'] });
  const files = new Set((r.status === 0 ? r.stdout : '').split('\0').map((f) => f.normalize()));
  return (file) => files.has(file.normalize());
}

/**
 * Problems under `root` (a workspace, or a docs session's worktree of it), as
 * [{ path, problem, severity }] with paths relative to root. severity is 'error',
 * or 'warning' for a file of another type that Git already tracks: it was there
 * before the rule, and the guard lets it stay. Docs about repositories and docs
 * sessions have no such exception. With `only` (relative paths)
 * just those files are judged, so an older file cannot block an unrelated change;
 * size totals per repository folder still count everything in the folder.
 */
export function contextProblems(root, domain, { only = null } = {}) {
  const source = contextSource(domain);
  const folder = path.join(path.resolve(root), source);
  const chosen = only ? new Set([...only].map((p) => String(p).split(path.sep).join('/'))) : null;
  const judged = (rel) => !chosen || chosen.has(rel);
  const session = Boolean(docsWorktreeAt(path.resolve(root)));
  const problems = [];
  const add = (rel, problem, severity = 'error') => problems.push({ path: rel, problem, severity });
  let tracked = null; // asked only when there is such a file
  try {
    if (fs.lstatSync(folder).isSymbolicLink()) { add(source, 'is a symbolic link; the context folder must be a real folder'); return problems; }
  } catch { return problems; } // no folder, nothing shared
  const declared = new Set(declaredContextRepos(domain).map((r) => r.ref).filter(Boolean));
  const repos = new Map(); // group/repo -> { bytes, judged }
  for (const { rel, stat } of walkContext(folder)) {
    const file = `${source}/${rel}`;
    const [top, group, repo, ...below] = rel.split('/');
    if (top === 'repos' && below.length) {
      const entry = repos.get(`${group}/${repo}`) || { bytes: 0, judged: false };
      entry.bytes += stat.size;
      entry.judged ||= judged(file);
      repos.set(`${group}/${repo}`, entry);
    }
    if (!judged(file)) continue;
    // Files of other kinds in an older workspace's docs/ are its own business.
    const strict = documentationOnly(domain, rel, { session });
    if (!stat.isFile()) { if (strict) add(file, stat.isSymbolicLink() ? 'is a symbolic link; only regular files are shared' : 'is not a regular file'); continue; }
    const problem = strict ? contextFileProblem(file, stat.size) : null;
    if (problem) {
      const older = !session && top !== 'repos' && !isContextFile(rel) && (tracked ||= trackedFiles(path.resolve(root), source))(file);
      add(file, problem, older ? 'warning' : 'error');
      continue;
    }
    if (!/\.(?:md|markdown)$/i.test(rel)) continue;
    const broken = new Set();
    for (const target of markdownLinks(fs.readFileSync(path.join(folder, rel), 'utf8'))) {
      const link = linkPath(target);
      const to = link && path.resolve(folder, path.dirname(rel), link);
      // Only links between the docs: a repository may not be cloned where this runs.
      if (!to || (to !== folder && !to.startsWith(`${folder}${path.sep}`)) || fs.existsSync(to)) continue;
      broken.add(target);
    }
    for (const target of broken) add(file, `broken link: ${target}`);
  }
  for (const [ref, entry] of repos) {
    if (!entry.judged) continue;
    const dir = `${source}/repos/${ref}`;
    if (!declared.has(ref)) add(dir, `domain.json does not declare the repository ${ref}; move or remove its docs`);
    if (entry.bytes > CONTEXT_REPO_BYTES) add(dir, `holds ${(entry.bytes / MIB).toFixed(1)} MiB; the limit is ${CONTEXT_REPO_BYTES / MIB} MiB per repository`);
  }
  const list = `${source}/${REPOS_FILE}`;
  if (judged(list) && reposFileState(root, domain) === 'stale') add(list, 'does not match domain.json; run gojo context update');
  return problems;
}
