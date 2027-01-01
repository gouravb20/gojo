// Harvest: docs a build or a script wrote in a session's scratch worktrees
// (gojo docs --scratch) that belong in its docs folders. gojo docs finish lists
// them; --apply copies them before it commits.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail, softly } from '../cli/output.mjs';
import { markdownLinks } from '../context-check.mjs';
import { gitAnswer, maskTextUrls } from '../core/git.mjs';
import { assertNoSymlinkBelow } from '../core/paths.mjs';
import { CONTEXT_EXTENSIONS, CONTEXT_FILE_BYTES, contextFileProblem, isContextFile, isDocFile, redirectedDoc } from '../docs-rules.mjs';
import { sessionWorktree, starterReadme } from './docs-session.mjs';

const shown = (file) => JSON.stringify(file).slice(1, -1);
const digestOf = (data) => crypto.createHash('sha256').update(data).digest('hex');

function fields(cwd, args) {
  const r = spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) fail(`could not read the scratch worktree ${cwd}: ${maskTextUrls((r.stderr || r.error?.message || '').trim()).slice(-400)}`);
  return (r.stdout || '').split('\0').filter(Boolean);
}

/** `*` and `?` stay inside one folder, `**` crosses folders; the pattern covers the whole repository-relative path. */
export function globRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('**/', i)) { source += '(?:.*/)?'; i += 2; }
    else if (glob.startsWith('**', i)) { source += '.*'; i += 1; }
    else if (glob[i] === '*') source += '[^/]*';
    else if (glob[i] === '?') source += '[^/]';
    else source += glob[i].replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 's');
}

/** The --exclude patterns of one run. `matches` notes which of them are used, so that a mistyped one can be refused. */
export function excludePatterns(globs = []) {
  const patterns = globs.map((glob) => ({ glob, re: globRegExp(glob), used: false }));
  return {
    matches: (...names) => {
      const hits = patterns.filter(({ re }) => names.some((name) => re.test(name)));
      for (const hit of hits) hit.used = true;
      return hits.length > 0;
    },
    unused: () => patterns.filter((pattern) => !pattern.used).map((pattern) => pattern.glob),
  };
}

/** The contents of a regular file up to the size limit, never through a symlink: { data } or { bytes } when it is too large. */
function readRegular(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)); }
  catch (e) { if (['ENOENT', 'ELOOP', 'EMLINK', 'ENOTDIR'].includes(e.code)) return null; throw e; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    return st.size > CONTEXT_FILE_BYTES ? { bytes: st.size } : { data: fs.readFileSync(fd) };
  } finally { fs.closeSync(fd); }
}

/** Where the session's own changes start: its first commit, or later when somebody pulled the declared branch into it. */
function scratchStart(dir, { scratchBase, scratchRef }) {
  const parted = scratchRef && gitAnswer(dir, ['rev-parse', '--verify', '-q', `${scratchRef}^{commit}`]) ? gitAnswer(dir, ['merge-base', 'HEAD', scratchRef]) : null;
  return parted && gitAnswer(dir, ['merge-base', scratchBase, parted]) === scratchBase ? parted : scratchBase;
}

/** New and changed doc files of one scratch worktree, repository-relative; ignored paths and symlinks are left out. */
function changedDocs(dir, repo) {
  const diff = fields(dir, ['diff', '--no-ext-diff', '--name-status', '-z', '--no-renames', scratchStart(dir, repo), '--']);
  const found = new Set(fields(dir, ['ls-files', '-z', '--others', '--exclude-standard']));
  for (let i = 0; i + 1 < diff.length; i += 2) if (diff[i][0] !== 'D') found.add(diff[i + 1]);
  return [...found].filter((file) => !file.endsWith('/') && isDocFile(file) && !fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isSymbolicLink()).sort();
}

const IMAGE = /\.(?:svg|png|jpe?g|gif|webp|avif|bmp|ico|tiff?)$/i;

/** The images a Markdown text shows from files next to it: relative paths, as written and without a query. */
function linkedImages(text) {
  const targets = [...markdownLinks(text), ...[...text.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)].map((m) => m[1] ?? m[2])];
  const files = targets.filter((target) => target && !/^(?:[a-z][a-z0-9+.-]*:|\/|#|\?)/i.test(target)).map((target) => {
    const file = target.replace(/[?#].*$/, '').replace(/\\([^\w\s])/g, '$1');
    try { return decodeURIComponent(file); } catch { return file; }
  });
  return [...new Set(files)].filter((file) => IMAGE.test(file));
}

/**
 * The images a doc from the scratch worktree shows, as { source, target }: the
 * target keeps the doc's link valid, wherever the doc itself went. `left` names
 * the ones that cannot come along, with the reason.
 */
function imagesOf(dir, repo, doc, text) {
  const found = { files: [], left: [] };
  for (const link of linkedImages(text)) {
    const source = path.posix.join(path.posix.dirname(doc.source), link);
    const target = path.posix.join(path.posix.dirname(doc.target), link);
    if (source.startsWith('../') || !fs.existsSync(path.join(dir, source))) continue; // no such file: a broken link
    let real = true;
    try { softly(() => assertNoSymlinkBelow(dir, path.join(dir, source), 'image')); } catch { real = false; }
    if (!real) found.left.push({ source, why: 'it is behind a symbolic link' });
    else if (!isContextFile(source)) found.left.push({ source, why: `only ${CONTEXT_EXTENSIONS.filter((e) => IMAGE.test(e)).join(' and ')} images may be shared` });
    else if (!target.startsWith(`${repo.docs}/`)) found.left.push({ source, why: 'the link leads out of the docs folder' });
    else found.files.push({ source, target });
  }
  return found;
}

/**
 * What the scratch worktrees hold for the docs folders:
 *   files    [{ ref, source, target, state, digest, data? }]
 *            copy      --apply copies it
 *            sent      the docs folder has it already, or had it and was edited since
 *            excluded  left out by --exclude, now or in an earlier run and unchanged since
 *            blocked   a different file is there, or it cannot be sent
 *            An image a harvested doc shows is a file here too, whether it changed or not.
 *   problems what stops --apply
 *   warnings
 */
export function planHarvest(ws, record, exclude = excludePatterns()) {
  const result = { files: [], problems: [], warnings: [] };
  const repos = record.docsRepos.filter((r) => r.scratchBase);
  const worktree = sessionWorktree(ws, record);
  const targets = new Map();
  for (const repo of repos) {
    const dir = path.resolve(ws, repo.code);
    if (!fs.existsSync(path.join(dir, '.git'))) { result.warnings.push(`the scratch worktree of ${repo.ref} is missing, so nothing is copied from it: ${dir}`); continue; }
    const queue = changedDocs(dir, repo).map((source) => ({ source, target: `${repo.docs}/${redirectedDoc(source)}` }));
    const seen = new Set();
    for (let next = 0; next < queue.length; next++) {
      const { source, target, image = false } = queue[next];
      if (image && seen.has(target)) continue;
      seen.add(target);
      // One image can go to two places; the record then needs to tell them apart.
      const key = image ? `${source} -> ${target}` : source;
      const item = { ref: repo.ref, source, target, key, state: 'copy', digest: null };
      const block = (why) => { item.state = 'blocked'; delete item.data; result.problems.push(`${repo.ref}: ${shown(source)} from the scratch worktree ${why}`); };
      const content = readRegular(path.join(dir, source));
      if (!content) continue;
      result.files.push(item);
      item.digest = content.data ? digestOf(content.data) : `${content.bytes} bytes`;
      if (exclude.matches(source) || repo.skipped?.[key] === item.digest) { item.state = 'excluded'; continue; }
      if (!image && content.data && /\.(?:md|markdown)$/i.test(source)) {
        const images = imagesOf(dir, repo, item, content.data.toString('utf8'));
        queue.push(...images.files.map((file) => ({ ...file, image: true })));
        for (const { source: file, why } of images.left) if (!exclude.matches(file)) result.warnings.push(`${repo.ref}: ${shown(source)} shows ${shown(file)}, which is not copied: ${why}`);
      }
      const unfit = contextFileProblem(target, content.bytes || 0);
      if (unfit) { block(`cannot be sent: it ${unfit}; leave it out with --exclude`); continue; }
      // Two spellings of one name are one file on macOS and Windows.
      const place = target.toLowerCase();
      const twin = targets.get(place);
      if (twin && twin.digest !== item.digest) { block(`and ${shown(twin.source)} are both ${target} in the docs folder; leave one out with --exclude`); continue; }
      if (twin) { item.state = 'sent'; continue; }
      targets.set(place, item);
      let there;
      try { there = softly(() => readRegular(assertNoSymlinkBelow(worktree, path.join(worktree, target), 'docs folder'))); }
      catch (e) { block(`cannot be copied: ${e.message}`); continue; }
      const before = repo.harvested?.[key];
      if (!there) {
        if (fs.existsSync(path.join(worktree, target))) block(`cannot be copied: ${target} is a folder`);
        else if (before === item.digest) item.state = 'sent'; // copied once and then deleted from the docs folder
        else item.data = content.data;
        continue;
      }
      const has = there.data ? digestOf(there.data) : null;
      if (has === item.digest || before === item.digest) { item.state = 'sent'; continue; }
      const ours = has && (has === before || (there.data.equals(Buffer.from(starterReadme(repo.ref))) && target === `${repo.docs}/README.md`));
      if (ours) item.data = content.data;
      else block(`differs from ${target}, which is already in the docs folder; merge the two there and leave this one out with --exclude ${JSON.stringify(source)}`);
    }
  }
  return result;
}

export const toCopy = (harvest) => harvest.files.filter((file) => file.state === 'copy');

/**
 * Copy the planned files into the docs folders and note in the record what was
 * copied and what was left out. The bytes are the ones that were checked.
 */
export function applyHarvest(ws, record, harvest) {
  const worktree = sessionWorktree(ws, record);
  for (const { target, data } of toCopy(harvest)) {
    const file = assertNoSymlinkBelow(worktree, path.join(worktree, target), 'docs folder');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  let changed = false;
  for (const repo of record.docsRepos) {
    for (const file of harvest.files.filter((f) => f.ref === repo.ref && f.digest)) {
      const [note, other] = file.state === 'copy' ? ['harvested', 'skipped'] : file.state === 'excluded' ? ['skipped', 'harvested'] : [];
      if (!note || repo[note]?.[file.key] === file.digest) continue;
      repo[note] = { ...repo[note], [file.key]: file.digest };
      if (repo[other]) delete repo[other][file.key];
      changed = true;
    }
  }
  return changed;
}

/** Doc files in the scratch worktree of `ref` that were neither sent nor left out on purpose. */
export const unsentDocs = (harvest, ref) => harvest.files.filter((f) => f.ref === ref && ['copy', 'blocked'].includes(f.state));
