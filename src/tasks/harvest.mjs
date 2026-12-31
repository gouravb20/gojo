// Harvest: docs a build or a script wrote in a session's scratch worktrees
// (gojo docs --scratch) that belong in its docs folders. gojo docs finish lists
// them; --apply copies them before it commits.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail, softly } from '../cli/output.mjs';
import { gitText, maskTextUrls } from '../core/git.mjs';
import { assertNoSymlinkBelow } from '../core/paths.mjs';
import { CONTEXT_FILE_BYTES, contextFileProblem, isDocFile, redirectedDoc } from '../docs-rules.mjs';
import { sessionWorktree, starterReadme } from './docs-session.mjs';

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
  const parted = scratchRef ? gitText(dir, ['merge-base', 'HEAD', scratchRef]) : null;
  return parted && gitText(dir, ['merge-base', scratchBase, parted]) === scratchBase ? parted : scratchBase;
}

/** New and changed doc files of one scratch worktree, repository-relative; ignored paths and symlinks are left out. */
function changedDocs(dir, repo) {
  const diff = fields(dir, ['diff', '--no-ext-diff', '--name-status', '-z', '--no-renames', scratchStart(dir, repo), '--']);
  const found = new Set(fields(dir, ['ls-files', '-z', '--others', '--exclude-standard']));
  for (let i = 0; i + 1 < diff.length; i += 2) if (diff[i][0] !== 'D') found.add(diff[i + 1]);
  return [...found].filter((file) => !file.endsWith('/') && isDocFile(file) && !fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isSymbolicLink()).sort();
}

/**
 * What the scratch worktrees hold for the docs folders:
 *   files    [{ ref, source, target, state, digest, data? }]
 *            copy      --apply copies it
 *            sent      the docs folder has it already, or had it and was edited since
 *            excluded  left out by --exclude, now or in an earlier run and unchanged since
 *            blocked   a different file is there, or it cannot be sent
 *   problems what stops --apply
 *   warnings
 */
export function planHarvest(ws, record, exclude = []) {
  const result = { files: [], problems: [], warnings: [] };
  const repos = record.docsRepos.filter((r) => r.scratchBase);
  if (exclude.length && !repos.length) fail('--exclude only applies to a session with a scratch worktree (gojo docs --scratch)');
  const globs = exclude.map((glob) => ({ glob, re: globRegExp(glob), used: false }));
  const worktree = sessionWorktree(ws, record);
  const targets = new Map();
  for (const repo of repos) {
    const dir = path.resolve(ws, repo.code);
    if (!fs.existsSync(path.join(dir, '.git'))) { result.warnings.push(`the scratch worktree of ${repo.ref} is missing, so nothing is copied from it: ${dir}`); continue; }
    for (const source of changedDocs(dir, repo)) {
      const target = `${repo.docs}/${redirectedDoc(source)}`;
      const item = { ref: repo.ref, source, target, state: 'copy', digest: null };
      const block = (why) => { item.state = 'blocked'; delete item.data; result.problems.push(`${repo.ref}: ${JSON.stringify(source).slice(1, -1)} from the scratch worktree ${why}`); };
      const content = readRegular(path.join(dir, source));
      if (!content) continue;
      result.files.push(item);
      item.digest = content.data ? digestOf(content.data) : `${content.bytes} bytes`;
      const matching = globs.filter(({ re }) => re.test(source));
      for (const glob of matching) glob.used = true;
      if (matching.length || repo.skipped?.[source] === item.digest) { item.state = 'excluded'; continue; }
      const unfit = contextFileProblem(target, content.bytes || 0);
      if (unfit) { block(`cannot be sent: it ${unfit}; leave it out with --exclude`); continue; }
      // Two spellings of one name are one file on macOS and Windows.
      const key = target.toLowerCase();
      const twin = targets.get(key);
      if (twin && twin.digest !== item.digest) { block(`and ${JSON.stringify(twin.source).slice(1, -1)} are both ${target} in the docs folder; leave one out with --exclude`); continue; }
      if (twin) { item.state = 'sent'; continue; }
      targets.set(key, item);
      let there;
      try { there = softly(() => readRegular(assertNoSymlinkBelow(worktree, path.join(worktree, target), 'docs folder'))); }
      catch (e) { block(`cannot be copied: ${e.message}`); continue; }
      const before = repo.harvested?.[source];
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
  for (const { glob, used } of globs) if (!used) result.problems.push(`--exclude ${JSON.stringify(glob)} matches no Markdown or Mermaid file that is new or changed in a scratch worktree`);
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
      if (!note || repo[note]?.[file.source] === file.digest) continue;
      repo[note] = { ...repo[note], [file.source]: file.digest };
      if (repo[other]) delete repo[other][file.source];
      changed = true;
    }
  }
  return changed;
}

/** Doc files in the scratch worktree of `ref` that were neither sent nor left out on purpose. */
export const unsentDocs = (harvest, ref) => harvest.files.filter((f) => f.ref === ref && ['copy', 'blocked'].includes(f.state));
